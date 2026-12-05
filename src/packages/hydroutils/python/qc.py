#!/usr/bin/env python3
"""`hydro_qc` 的信封脚本：质检（check）与修复（clean）。

约定（与其它脚本一致）：
- 请求从 argv[1] 指定的 JSON 文件读；stdout 只写**一行** JSON 信封；
- 诊断信息与上游自己的 print 全部走 stderr（执行期间把 sys.stdout 改道）；
- 第三方包（numpy/pandas/hydrodatasource）一律**函数内惰性 import**，这样参数校验、
  路径检查这些"不依赖科学栈"的路径在任何解释器上都能跑，也便于单测。

检测与修复的口径全部写在 specs/13-tool-qc.md；本文件只做实现。
"""

import csv
import json
import math
import os
import sys
import tempfile
from datetime import datetime, timezone

ENVELOPE_SCHEMA_VERSION = 1

#: 解析后允许的最大行数（specs/13 R10）。写在 Python 侧，因为只有读完之后
#: 才知道真实行数；JS 侧只做"inline 长度"和"文件字节数"这类廉价前置检查。
QC_MAX_ROWS = 5_000_000

#: 单个检测项最多记录多少条 issue（超出只计数）。
ISSUE_SAMPLE_LIMIT = 200

#: 点型样本（尖峰/哨兵/越界）最多记录多少个。
POINT_SAMPLE_LIMIT = 200

#: 这些错误码对应"用户参数或数据不对"，退出码 2；其余按 1。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

_CHECK_IDS = ('missing', 'constant_fill', 'constant_zero', 'spike', 'sentinel', 'range', 'time')
_USER_CHECK_IDS = ('missing', 'constant', 'spike', 'sentinel', 'range', 'time')

_DEFAULT_PARAMETERS = {
    'spikeSigma': 6,
    # 真机事故（2026-12-03，CAMELS `01052500` 12692 天）：只用「偏离局部中位数
    # 超过 6 倍稳健尺度」这一条，会把 **157 个真实洪峰**判成尖峰（实测 1.2%）。
    # 日流量是重度右偏的重尾序列，洪峰天然就是"偏离中位数好几倍"的点；传感器
    # 毛刺的真正特征不是"偏离"，而是**相对两侧邻居的倍数**——真实涨落在一天内
    # 不会变成邻居的 4 倍，毛刺会。所以再加一条幅度比要求（见 `_detect_spikes`）。
    'spikeRatio': 4,
    'constantRun': 10,
    'constantZeroRun': 30,
    'maxMissingRun': 3,
    'maxGapSteps': 3,
    'allowNegative': False,
    'minValue': None,
    'maxValue': None,
    'maxInterpolateSteps': 3,
    'smoothPrefill': True,
    'smoothResample': 'reject',
}


# --------------------------------------------------------------------------- #
# 信封
# --------------------------------------------------------------------------- #
class HydroError(Exception):
    """带错误码的失败。退出码由错误码决定（见 `_INPUT_ERROR_CODES`）。"""

    def __init__(self, code, message, details=None, retryable=False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details
        self.retryable = retryable

    @property
    def exit_code(self):
        return 2 if self.code in _INPUT_ERROR_CODES else 1

    def to_payload(self):
        payload = {'code': self.code, 'message': self.message, 'retryable': self.retryable}
        if isinstance(self.details, dict) and self.details:
            payload['details'] = self.details
        return payload


def _diag(message):
    sys.stderr.write('[hydro_qc] %s\n' % message)


def _emit(payload, stream=None):
    target = stream if stream is not None else sys.stdout
    target.write(json.dumps(payload, ensure_ascii=False, default=_json_default) + '\n')
    target.flush()


def _emit_failure(error, stream=None):
    _emit({'ok': False, 'error': error.to_payload()}, stream)


def _json_default(value):
    """把 numpy / datetime 之类的标量降级成 JSON 可表示的形态。"""
    if isinstance(value, (datetime,)):
        return value.isoformat()
    item = getattr(value, 'item', None)
    if callable(item):
        try:
            return item()
        except Exception:  # noqa: BLE001 - 降级失败就走 str()
            pass
    return str(value)


def _read_request(argv):
    if not argv or len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数（argv[1]）。')
    path = argv[1]
    if not os.path.isfile(path):
        raise HydroError('INVALID_INPUT', '请求文件不存在：%s' % path)
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            request = json.load(handle)
    except (OSError, ValueError) as error:
        raise HydroError('INVALID_INPUT', '请求文件不是合法 JSON：%s' % error)
    if not isinstance(request, dict):
        raise HydroError('INVALID_INPUT', '请求体必须是 JSON 对象。')
    # 信封形态：{schemaVersion, operation, params, artifactDir}（与 inspect/plot 一致）。
    # 早期版本这里直接把整个文件当 params，导致 js 侧一切正常地传参进来也读不到 action。
    if 'params' not in request:
        raise HydroError('INVALID_INPUT', '请求体缺少 params 字段（信封格式不符）。',
                         {'keys': sorted(request.keys())})
    params = request.get('params')
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', '请求体的 params 必须是 JSON 对象。')
    merged = dict(params)
    if 'artifactDir' not in merged and isinstance(request.get('artifactDir'), str):
        merged['artifactDir'] = request['artifactDir']
    return merged


# --------------------------------------------------------------------------- #
# 参数
# --------------------------------------------------------------------------- #
def _parameters(params):
    """合并默认值并做区间校验（specs/13 R17）。"""
    merged = dict(_DEFAULT_PARAMETERS)
    raw = params.get('parameters')
    if isinstance(raw, dict):
        for key in _DEFAULT_PARAMETERS:
            if key in raw:
                merged[key] = raw[key]

    for key, minimum in (('constantRun', 2), ('constantZeroRun', 2),
                         ('maxMissingRun', 2), ('maxGapSteps', 2)):
        value = merged[key]
        if not _is_int(value) or value < minimum:
            raise HydroError('INVALID_INPUT', '%s 必须是 >= %d 的整数。' % (key, minimum),
                             {'allowed': '整数 >= %d' % minimum})

    sigma = merged['spikeSigma']
    if not _is_number(sigma) or not math.isfinite(float(sigma)) or float(sigma) <= 0:
        raise HydroError('INVALID_INPUT', 'spikeSigma 必须是有限正数。',
                         {'allowed': '(0, +inf)'})

    ratio = merged['spikeRatio']
    if not _is_number(ratio) or not math.isfinite(float(ratio)) or float(ratio) <= 1:
        raise HydroError('INVALID_INPUT', 'spikeRatio 必须是 > 1 的有限数。',
                         {'allowed': '(1, +inf)',
                          'why': '它是"尖峰值 / 两侧邻居"的倍数下限；<= 1 等于关掉幅度判据。'})

    steps = merged['maxInterpolateSteps']
    if not _is_int(steps) or steps < 0:
        raise HydroError('INVALID_INPUT', 'maxInterpolateSteps 必须是 >= 0 的整数。',
                         {'allowed': '整数 >= 0'})

    low, high = merged['minValue'], merged['maxValue']
    if low is not None and not _is_number(low):
        raise HydroError('INVALID_INPUT', 'minValue 必须是数字或 null。')
    if high is not None and not _is_number(high):
        raise HydroError('INVALID_INPUT', 'maxValue 必须是数字或 null。')
    if low is not None and high is not None and float(low) > float(high):
        raise HydroError('INVALID_INPUT', 'minValue 不能大于 maxValue。',
                         {'allowed': 'minValue <= maxValue'})

    if not isinstance(merged['allowNegative'], bool):
        raise HydroError('INVALID_INPUT', 'allowNegative 必须是布尔值。')
    if not isinstance(merged['smoothPrefill'], bool):
        raise HydroError('INVALID_INPUT', 'smoothPrefill 必须是布尔值。')
    if merged['smoothResample'] not in ('reject', 'median'):
        raise HydroError('INVALID_INPUT', "smoothResample 只能是 'reject' 或 'median'。")
    return merged


def _checks_requested(params):
    raw = params.get('checks')
    if raw is None:
        return list(_USER_CHECK_IDS)
    if not isinstance(raw, list) or not raw:
        raise HydroError('INVALID_INPUT', 'checks 必须是非空数组。',
                         {'allowed': list(_USER_CHECK_IDS)})
    names = []
    for item in raw:
        if item not in _USER_CHECK_IDS:
            raise HydroError('INVALID_INPUT', '未知检测项 %r。' % (item,),
                             {'allowed': list(_USER_CHECK_IDS)})
        if item not in names:
            names.append(item)
    return names


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


# --------------------------------------------------------------------------- #
# 读数据
# --------------------------------------------------------------------------- #
def _read_series(params):
    """把请求里的 DataSpec 读成等长的 (times, values)。

    - `path`：CSV，时间列与数值列由请求指定（缺省时自动识别）；
    - `inline`：只有数值、没有时间轴 → times 为 None；
    - `dataset`：**由 JS 物化成 path 之后再进来**，这里不认 dataset。
    """
    spec = params.get('input')
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', 'input 必须是对象（DataSpec）。')
    form = spec.get('form')
    if form == 'inline':
        values = spec.get('inline')
        if not isinstance(values, list):
            raise HydroError('INVALID_INPUT', 'input.inline 必须是数字数组。')
        parsed = []
        for index, item in enumerate(values):
            if item is None:
                parsed.append(float('nan'))
                continue
            number = _to_float(item)
            if number is None:
                raise HydroError('INVALID_INPUT', 'input.inline[%d] 不是数字：%r' % (index, item))
            parsed.append(number)
        if not parsed:
            raise HydroError('DATA_PARSING_FAILED', '输入是空数组（0 行）。')
        return {'form': 'inline', 'times': None, 'values': parsed,
                'sourcePath': None, 'timeColumn': None, 'column': None}

    if form != 'path':
        raise HydroError('INVALID_INPUT',
                         "input.form 只能是 'path' / 'inline'（dataset 形态由插件物化后传 path）。")
    path = spec.get('path')
    if not isinstance(path, str) or not path:
        raise HydroError('INVALID_INPUT', 'input.path 必须是非空字符串。')
    if os.path.isdir(path):
        raise HydroError('INVALID_INPUT', 'input.path 指向目录，不是数据文件：%s' % path)
    _assert_readable_path(path, params)
    _assert_size_within_limit(path, params)
    rows = _read_csv(path, spec.get('timeColumn'), spec.get('column'))
    return rows


def _allowed_roots(params):
    roots = []
    workspace = params.get('workspaceRoot')
    if isinstance(workspace, str) and workspace:
        roots.append(workspace)
    for item in params.get('allowedRoots') or []:
        if isinstance(item, str) and item:
            roots.append(item)
    return roots


def _real(path):
    try:
        return os.path.realpath(path)
    except OSError:
        return os.path.abspath(path)


def _assert_readable_path(path, params):
    """路径边界（specs/13 R18）。

    JS 侧已做过一次**词法**校验。这里再用 realpath 复核一次，因为符号链接可以
    让词法上"在工作区内"的路径实际指向外部——那是两回事。
    """
    if params.get('allowDataOutsideWorkspace') is True:
        return
    roots = _allowed_roots(params)
    if not roots:
        return
    target = _real(path)
    for root in roots:
        base = _real(root)
        if target == base or target.startswith(base + os.sep):
            return
    raise HydroError('INVALID_INPUT',
                     'input.path 越界：%s 不在允许的目录内。' % path,
                     {'path': path, 'resolvedPath': target, 'readableRoots': roots,
                      'hint': '把数据放进会话工作区，或显式开启 config.allowDataOutsideWorkspace。'})


def _assert_size_within_limit(path, params):
    limit = params.get('maxInputBytes')
    if not isinstance(limit, (int, float)) or limit <= 0:
        return
    try:
        size = os.path.getsize(path)
    except OSError:
        return
    if size > limit:
        raise HydroError('INVALID_INPUT',
                         'input.path 有 %d 字节，超过上限 %d 字节。' % (size, int(limit)),
                         {'bytes': size, 'limit': int(limit),
                          'hint': '用 timeRange 裁剪区间，或先拆分文件。'})


def _read_csv(path, time_column, value_column):
    try:
        handle = open(path, 'r', encoding='utf-8-sig', newline='')
    except OSError as error:
        raise HydroError('DATA_PARSING_FAILED', '无法读取 input.path：%s' % error,
                         {'path': path, 'reason': getattr(error, 'strerror', None)})
    with handle:
        try:
            reader = csv.DictReader(handle)
            header = reader.fieldnames
            if not header:
                raise HydroError('DATA_PARSING_FAILED', 'CSV 没有表头：%s' % path)
            rows = list(reader)
        except UnicodeDecodeError:
            # 与上游 HydroData 一致：UTF-8 失败时按 GBK 重读（国内年鉴数据常见）。
            handle.close()
            return _read_csv_gbk(path, time_column, value_column)

    if len(rows) > QC_MAX_ROWS:
        raise HydroError('INVALID_INPUT',
                         '解析后 %d 行超过上限 %d 行。' % (len(rows), QC_MAX_ROWS),
                         {'rows': len(rows), 'limit': QC_MAX_ROWS,
                          'hint': '用 timeRange 裁剪区间后再质检。'})

    resolved_time = _pick_time_column(header, time_column)
    resolved_value = _pick_value_column(header, resolved_time, value_column)

    times = []
    values = []
    bad_times = []
    for index, row in enumerate(rows):
        raw_time = row.get(resolved_time)
        moment = _parse_time(raw_time)
        if moment is None:
            if len(bad_times) < 5:
                bad_times.append(raw_time)
            continue
        times.append(moment)
        values.append(_to_float(row.get(resolved_value)))

    if bad_times:
        raise HydroError('DATA_PARSING_FAILED',
                         '时间列 %r 有无法解析的值（如 %r）。' % (resolved_time, bad_times[0]),
                         {'timeColumn': resolved_time, 'samples': bad_times,
                          'allowed': ['YYYY-MM-DD', 'YYYY-MM-DD HH:MM',
                                      'YYYY-MM-DDTHH:MM:SS', '10/13 位 epoch']})
    if not times:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 没有可用的数据行（时间列全为空？）。',
                         {'path': path})

    return {'form': 'path', 'times': times, 'values': values, 'sourcePath': path,
            'timeColumn': resolved_time, 'column': resolved_value}


def _read_csv_gbk(path, time_column, value_column):
    with open(path, 'r', encoding='gbk', errors='replace', newline='') as handle:
        reader = csv.DictReader(handle)
        header = reader.fieldnames or []
        rows = list(reader)
    if len(rows) > QC_MAX_ROWS:
        raise HydroError('INVALID_INPUT',
                         '解析后 %d 行超过上限 %d 行（GBK 编码）。' % (len(rows), QC_MAX_ROWS))
    resolved_time = _pick_time_column(header, time_column)
    resolved_value = _pick_value_column(header, resolved_time, value_column)
    times = []
    values = []
    for row in rows:
        moment = _parse_time(row.get(resolved_time))
        if moment is None:
            continue
        times.append(moment)
        values.append(_to_float(row.get(resolved_value)))
    if not times:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 没有可用的数据行。', {'path': path})
    return {'form': 'path', 'times': times, 'values': values, 'sourcePath': path,
            'timeColumn': resolved_time, 'column': resolved_value}


def _pick_time_column(header, requested):
    if isinstance(requested, str) and requested:
        if requested not in header:
            raise HydroError('INVALID_INPUT',
                             '时间列 %r 不在 CSV 表头里。' % requested,
                             {'columns': header})
        return requested
    for name in header:
        if name.strip().lower() in ('time', 'date', 'datetime', 'tm', 'timestamp'):
            return name
    raise HydroError('INVALID_INPUT', '无法识别时间列，请显式给 input.timeColumn。',
                     {'columns': header,
                      'allowed': ['time', 'date', 'datetime', 'tm', 'timestamp']})


def _pick_value_column(header, time_column, requested):
    if isinstance(requested, str) and requested:
        if requested not in header:
            raise HydroError('INVALID_INPUT',
                             '数值列 %r 不在 CSV 表头里。' % requested,
                             {'columns': header})
        return requested
    candidates = [name for name in header if name != time_column]
    if len(candidates) == 1:
        return candidates[0]
    raise HydroError('INVALID_INPUT',
                     '无法自动识别数值列（CSV 有 %d 个非时间列）。' % len(candidates),
                     {'columns': header, 'hint': '请显式给 input.column。'})


def _to_float(token):
    """数值解析。`n/a`/`NA`/`null`/`—`/`-` 这类无法解析的 token 按缺测处理。"""
    if token is None:
        return None
    if isinstance(token, (int, float)):
        value = float(token)
        return None if math.isnan(value) else value
    text = str(token).strip()
    if not text:
        return None
    lowered = text.lower()
    if lowered in ('na', 'n/a', 'nan', 'null', 'none', 'nil', '—', '--', '-'):
        return None
    if text.endswith('%'):
        text = text[:-1]
    try:
        return float(text.replace(',', ''))
    except ValueError:
        return None


def _parse_time(token):
    if token is None:
        return None
    if isinstance(token, datetime):
        return token
    text = str(token).strip()
    if not text:
        return None
    if text.isdigit():
        number = int(text)
        if len(text) == 13:
            return datetime.fromtimestamp(number / 1000.0, tz=timezone.utc).replace(tzinfo=None)
        if len(text) == 10:
            return datetime.fromtimestamp(number, tz=timezone.utc).replace(tzinfo=None)
        return None
    normalized = text.replace('T', ' ')
    for pattern in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M', '%Y-%m-%d',
                    '%Y/%m/%d %H:%M:%S', '%Y/%m/%d'):
        try:
            return datetime.strptime(normalized, pattern)
        except ValueError:
            continue
    return None


# --------------------------------------------------------------------------- #
# 时间轴
# --------------------------------------------------------------------------- #
def _interval_seconds(times):
    """相邻时间点间隔的中位数（秒）。少于 2 点返回 None。"""
    if times is None or len(times) < 2:
        return None
    steps = []
    for index in range(1, len(times)):
        delta = (times[index] - times[index - 1]).total_seconds()
        if delta > 0:
            steps.append(delta)
    if not steps:
        return None
    steps.sort()
    return steps[len(steps) // 2]


def _interval_label(seconds):
    if seconds is None:
        return None
    if seconds < 60:
        return '%ds' % int(round(seconds))
    if seconds < 3600:
        return '%dm' % int(round(seconds / 60.0))
    if seconds < 86400:
        return '%dh' % int(round(seconds / 3600.0))
    days = seconds / 86400.0
    if abs(days - round(days)) < 1e-9:
        return '%dd' % int(round(days))
    return '%dd' % int(round(days))


def _format_time(moment):
    if moment is None:
        return ''
    if moment.hour == 0 and moment.minute == 0 and moment.second == 0:
        return moment.strftime('%Y-%m-%d')
    return moment.strftime('%Y-%m-%d %H:%M:%S')


# --------------------------------------------------------------------------- #
# 检测
# --------------------------------------------------------------------------- #
def detect(series, parameters, checks, warnings):
    """返回 {'checks': [...], 'rowKind': [...], 'interval': str|None}。

    `rowKind[i]` 是该行**已去重**后的归属（`sentinel` / `constant_fill` /
    `range` / `spike` / None），供修复阶段统计 `masked` 唯一行数。
    """
    import numpy as np  # 惰性：参数校验路径不需要它

    values = series['values']
    times = series['times']
    total = len(values)
    row_kind = [None] * total
    warnings = list(warnings)

    interval_seconds = _interval_seconds(times)
    interval = _interval_label(interval_seconds)

    vocab = _vocab()

    # ---- 1. 逐点类检测（按优先级从低到高覆盖）----
    sentinel_mask = [False] * total
    range_mask = [False] * total
    spike_mask = [False] * total

    if 'sentinel' in checks:
        for index, value in enumerate(values):
            if value is not None and vocab.is_sentinel(value):
                sentinel_mask[index] = True

    if 'range' in checks:
        low = parameters['minValue']
        high = parameters['maxValue']
        allow_negative = parameters['allowNegative']
        for index, value in enumerate(values):
            if value is None or not math.isfinite(value):
                continue
            if not allow_negative and value < 0:
                range_mask[index] = True
            elif low is not None and value < float(low):
                range_mask[index] = True
            elif high is not None and value > float(high):
                range_mask[index] = True

    scale = 0.0
    if 'spike' in checks:
        import pandas as pd

        frame = pd.Series([v if v is not None and math.isfinite(v) else np.nan
                           for v in values], dtype='float64')
        median = frame.rolling(window=11, center=True, min_periods=3).median()
        # 稳健尺度必须基于**相对局部中位数的残差**，不能用原始值的全局 MAD：
        # 一条 92 点的恒定填充会把全局中位数直接拉到 -28，MAD 跟着变大，
        # 于是真正的尖峰被"吸收"掉（实测：40 的尖峰在含 92 点 -28 的序列上漏检）。
        residuals = (frame - median).abs()
        # **局部**稳健尺度：窗口内偏差的中位数。为什么不用全局尺度——一条 92 点
        # 恒定填充会把全局 MAD 抬得很大，真尖峰被吸收；而用局部尺度又会在"恒定段
        # 边界"误报（窗口横跨两个水平位，偏差看起来很大）。折中做法：局部尺度 +
        # 全局尺度兜底，边界处局部尺度自然变大，孤立尖峰处自然很小。
        local_scale = residuals.rolling(window=11, center=True, min_periods=3).median() * 1.4826
        fallback = _robust_scale(residuals.tolist())
        sigma = float(parameters['spikeSigma'])
        ratio_limit = float(parameters['spikeRatio'])
        flagged = 0
        for index, value in enumerate(values):
            if value is None or not math.isfinite(value):
                continue
            center = median.iloc[index]
            if center is None or not math.isfinite(float(center)):
                continue
            point_scale = local_scale.iloc[index]
            scale_here = float(point_scale) if point_scale is not None and math.isfinite(float(point_scale)) else 0.0
            if scale_here <= 0:
                scale_here = fallback
            if scale_here <= 0:
                continue
            deviation = abs(value - float(center))
            if deviation <= sigma * scale_here:
                continue
            # 还要"相对自身邻居突出"：恒定填充段的边界点在滑动窗里同样偏离中位数，
            # 但它两侧的邻居和它一样偏离（那是台阶，不是尖峰）。孤立尖峰则相反——
            # 邻居贴着中位数，只有自己跳出去。
            neighbours = []
            for step in (-1, 1):
                cursor = index + step
                while 0 <= cursor < len(values) and (
                        values[cursor] is None or not math.isfinite(values[cursor])):
                    cursor += step
                if 0 <= cursor < len(values):
                    neighbours.append(abs(float(values[cursor]) - float(center)))
            if not neighbours:
                continue
            if not all(item <= deviation * 0.5 for item in neighbours):
                continue
            # 第三条（也是真机事故后加的关键一条）：**幅度比**。
            # 真实洪峰是重尾序列的正常高值：它比 11 天中位数高好几倍，但相对两侧
            # 邻居只高 1.x 倍。传感器毛刺相反——一天之内跳到邻居的 4 倍以上。
            # 只做"偏离中位数"的判定会把 1.2% 的真实洪峰误报（实测 157/12692）。
            raw_neighbours = []
            for step in (-1, 1):
                cursor = index + step
                while 0 <= cursor < len(values) and (
                        values[cursor] is None or not math.isfinite(values[cursor])):
                    cursor += step
                if 0 <= cursor < len(values):
                    raw_neighbours.append(float(values[cursor]))
            if len(raw_neighbours) < 2:
                continue
            value_f = float(value)
            top = max(raw_neighbours)
            bottom = min(raw_neighbours)
            if value_f >= top:
                magnitude_ratio = value_f / top if top > 0 else float('inf')
            else:
                magnitude_ratio = bottom / value_f if value_f > 0 else 0.0
            if magnitude_ratio < ratio_limit:
                continue
            spike_mask[index] = True
            flagged += 1
        if flagged == 0 and fallback <= 0 and local_scale.abs().max() <= 0:
            warnings.append('SPIKE_SCALE_DEGENERATE：序列离散度为零，尖峰检测已跳过。')
        # 白噪声上"局部尖峰"与"真实极值"在统计上不可分：3M 个 IID gamma 样本实测
        # spikeRatio=4 会误报 8770 个（0.29%），把 ratio 提到 12 仍有 339 个。
        # 水文序列是自相关的（滞后一天通常 r>0.9），所以这条判据在真实数据上有效
        # （CAMELS 12692 天实测 0 误报）；但对"几乎无自相关"的序列必须明说不适用。
        if _lag1_autocorr(values) is not None and _lag1_autocorr(values) < 0.2:
            warnings.append(
                'SPIKE_WHITE_NOISE：序列几乎没有自相关（滞后一步 r=%.2f），'
                '局部尖峰判据在这种数据上误报率高（实测白噪声约 0.3%%），'
                '建议提高 spikeSigma/spikeRatio，或本次不勾选 spike。'
                % _lag1_autocorr(values))

    constant_masks = {'constant_fill': [False] * total, 'constant_zero': [False] * total}
    if 'constant' in checks:
        constant_masks = _constant_masks(values, parameters)

    # 优先级：sentinel > constant_fill > range > spike（高优先级后写，覆盖低优先级）。
    # 为什么 constant_fill 高于 range：CAMELS 的 92 天填充恰好是负值，若让 range 抢先，
    # 用户会看到"92 个负值"而不是"一个 92 点的恒定段"，修复建议也会指向错误的方向。
    # constant_zero 优先级最低（info 级，而且从不参与修复），但要能计数。
    for kind, mask in (('constant_zero', constant_masks['constant_zero']),
                       ('spike', spike_mask), ('range', range_mask),
                       ('constant_fill', constant_masks['constant_fill']),
                       ('sentinel', sentinel_mask)):
        for index, hit in enumerate(mask):
            if hit:
                row_kind[index] = kind

    # ---- 2. 组装报告 ----
    entries = []
    if 'missing' in checks:
        entries.append(_missing_entry(values, series['times'], parameters))
    if 'constant' in checks:
        entries.append(_run_entry('constant_fill', '非零恒定段', 'major', row_kind, values))
        entries.append(_run_entry('constant_zero', '连续零值段', 'info', row_kind, values))
    if 'spike' in checks:
        entries.append(_point_entry('spike', '尖峰', 'major', row_kind, series['times'], values))
    if 'sentinel' in checks:
        entries.append(_point_entry('sentinel', '缺测哨兵', 'major', row_kind,
                                    series['times'], values))
    if 'range' in checks:
        entries.append(_point_entry('range', '值域越界', 'major', row_kind,
                                    series['times'], values))
    if 'time' in checks:
        entries.append(_time_entry(times, interval_seconds, parameters))

    return {'checks': entries, 'rowKind': row_kind, 'interval': interval,
            'intervalSeconds': interval_seconds, 'warnings': warnings}


def _lag1_autocorr(values):
    """滞后一步的自相关系数；样本不足或方差为 0 时返回 None。"""
    import numpy as np  # 惰性

    finite = np.asarray([value for value in values if value is not None and np.isfinite(value)], dtype=float)
    if finite.size < 32:
        return None
    centered = finite - finite.mean()
    denominator = float(np.dot(centered, centered))
    if denominator <= 0:
        return None
    return float(np.dot(centered[:-1], centered[1:]) / denominator)


def _constant_masks(values, parameters):
    """连续相同值的两段掩码：非零段（constant_fill）与零值段（constant_zero）。"""
    total = len(values)
    fill = [False] * total
    zero = [False] * total
    fill_run = int(parameters['constantRun'])
    zero_run = int(parameters['constantZeroRun'])

    index = 0
    while index < total:
        value = values[index]
        if value is None or not math.isfinite(value):
            index += 1
            continue
        end = index + 1
        while end < total and values[end] is not None and math.isfinite(values[end]) \
                and values[end] == value:
            end += 1
        length = end - index
        if value == 0:
            if length >= zero_run:
                for offset in range(index, end):
                    zero[offset] = True
        elif length >= fill_run:
            for offset in range(index, end):
                fill[offset] = True
        index = end
    return {'constant_fill': fill, 'constant_zero': zero}


def _runs(mask):
    """布尔掩码 → [(start, end_exclusive)]。"""
    runs = []
    index = 0
    total = len(mask)
    while index < total:
        if not mask[index]:
            index += 1
            continue
        end = index + 1
        while end < total and mask[end]:
            end += 1
        runs.append((index, end))
        index = end
    return runs


def _missing_entry(values, times, parameters):
    threshold = int(parameters['maxMissingRun'])
    mask = [value is None or not math.isfinite(value) for value in values]
    runs = [run for run in _runs(mask) if run[1] - run[0] >= threshold]
    samples = [_interval_sample(times, start, end) for start, end in runs[:ISSUE_SAMPLE_LIMIT]]
    return {
        'id': 'missing',
        'label': '缺测段',
        'severity': 'major',
        'count': len(runs),
        'hitsByCheck': sum(end - start for start, end in runs),
        'samples': samples,
        'truncated': len(runs) > ISSUE_SAMPLE_LIMIT,
    }


def _run_entry(check_id, label, severity, row_kind, values):
    mask = [kind == check_id for kind in row_kind]
    runs = _runs(mask)
    # 时间样本由调用方补齐（这里只给下标）。
    return {
        'id': check_id,
        'label': label,
        'severity': severity,
        'count': len(runs),
        'hitsByCheck': sum(end - start for start, end in runs),
        'samples': [],   # 由 _fill_run_samples 填
        'truncated': len(runs) > ISSUE_SAMPLE_LIMIT,
        '_runs': runs[:ISSUE_SAMPLE_LIMIT],
    }


def _fill_run_samples(entries, times):
    for entry in entries:
        runs = entry.pop('_runs', None)
        if runs is None:
            continue
        entry['samples'] = [_interval_sample(times, start, end) for start, end in runs]


def _point_entry(check_id, label, severity, row_kind, times, values):
    hits = [index for index, kind in enumerate(row_kind) if kind == check_id]
    samples = []
    for index in hits[:POINT_SAMPLE_LIMIT]:
        samples.append({'at': _format_time(times[index] if times else None),
                        'value': _clean_number(values[index])})
    return {
        'id': check_id,
        'label': label,
        'severity': severity,
        'count': len(hits),
        'hitsByCheck': len(hits),
        'samples': samples,
        'truncated': len(hits) > POINT_SAMPLE_LIMIT,
    }


def _time_entry(times, interval_seconds, parameters):
    samples = []
    count = 0
    if times is None or len(times) < 2:
        return {'id': 'time', 'label': '时间轴异常', 'severity': 'major',
                'count': 0, 'hitsByCheck': 0, 'samples': [],
                'truncated': False, 'note': 'no_time_axis'}
    tolerance = interval_seconds * 1e-6 if interval_seconds else 0.0
    max_gap = interval_seconds * int(parameters['maxGapSteps']) if interval_seconds else None
    irregular = 0
    for index in range(1, len(times)):
        delta = (times[index] - times[index - 1]).total_seconds()
        if delta <= 0:
            count += 1
            if len(samples) < ISSUE_SAMPLE_LIMIT:
                samples.append({'start': _format_time(times[index]),
                                'end': _format_time(times[index]), 'length': 2})
            continue
        if max_gap is not None and delta > max_gap:
            count += 1
            if len(samples) < ISSUE_SAMPLE_LIMIT:
                samples.append({'start': _format_time(times[index - 1]),
                                'end': _format_time(times[index]), 'length': 2})
            continue
        if interval_seconds and abs(delta - interval_seconds) > tolerance:
            irregular += 1
    return {
        'id': 'time',
        'label': '时间轴异常',
        'severity': 'major' if count > 0 else 'info',
        'count': count,
        'hitsByCheck': count,
        'samples': samples,
        'truncated': count > ISSUE_SAMPLE_LIMIT,
        'irregularCount': irregular,
    }


def _interval_sample(times, start, end):
    if times is None:
        return {'start': str(start + 1), 'end': str(end), 'length': end - start}
    return {'start': _format_time(times[start]), 'end': _format_time(times[end - 1]),
            'length': end - start}


def _clean_number(value):
    if value is None or not math.isfinite(value):
        return None
    return round(float(value), 10)


def _robust_scale(values):
    """稳健离散度：MAD → IQR/1.349 → (p90-p10)/2.5631 → 0（放弃）。"""
    import numpy as np

    finite = np.asarray([v for v in values if v is not None and math.isfinite(v)], dtype='float64')
    if finite.size < 3:
        return 0.0
    center = float(np.median(finite))
    mad = float(np.median(np.abs(finite - center)))
    scale = 1.4826 * mad
    if scale > 0:
        return scale
    q25, q75 = np.percentile(finite, [25, 75])
    scale = (float(q75) - float(q25)) / 1.349
    if scale > 0:
        return scale
    p10, p90 = np.percentile(finite, [10, 90])
    scale = (float(p90) - float(p10)) / 2.5631
    return float(scale) if scale > 0 else 0.0


# --------------------------------------------------------------------------- #
# 修复
# --------------------------------------------------------------------------- #
def apply_fix(series, detection, params, parameters, checks, warnings):
    """返回 (times, values, summary, upstream, volume, resampled, warnings)。"""
    import math as _math

    times = series['times']
    original = list(series['values'])
    row_kind = detection['rowKind']
    fix = params.get('fix')

    values = list(original)
    summary = {'rowsIn': len(original), 'rowsOut': len(original),
               'masked': 0, 'interpolated': 0, 'smoothPrefilled': 0,
               'missingBefore': 0, 'missingAfter': 0}
    upstream = {'cleaner': None, 'method': None}
    resampled = None
    interpolated_volume = None

    if fix in ('mask', 'interpolate', 'smooth'):
        # constant_zero 是 info 级观察项：只报告，不置空（干旱流域整段 0 是真实数据）。
        masked_rows = [index for index, kind in enumerate(row_kind)
                       if kind is not None and kind != 'constant_zero']
        for index in masked_rows:
            values[index] = None
        summary['masked'] = len(masked_rows)

    if fix == 'interpolate' and times is not None:
        values, filled = _interpolate(values, times, int(parameters['maxInterpolateSteps']))
        summary['interpolated'] = filled
        if filled > 0:
            warnings.append('已对 %d 个短缺口做时间线性插值；更长的缺口保留为空。' % filled)

    if fix == 'smooth':
        values, upstream, resampled, extra = _smooth(original, values, times, params, parameters)
        summary['smoothPrefilled'] = extra.get('prefilled', 0)
        interpolated_volume = extra.get('interpolatedVolume')
        warnings.extend(extra.get('warnings', []))

    summary['missingBefore'] = sum(1 for v in original
                                   if v is None or not _math.isfinite(v))
    summary['missingAfter'] = sum(1 for v in values
                                 if v is None or not _math.isfinite(v))

    # 三个口径必须分开报（specs/13 §2.5）：观察值、平滑前（含预填）、输出。
    volume = {
        'observed': _nan_sum(original),
        'interpolated': interpolated_volume if fix == 'smooth' else _nan_sum(values),
        'output': _nan_sum(values),
    }
    if fix == 'smooth':
        before = volume['interpolated']
        after = volume['output']
        if before is not None and after is not None:
            delta = float(before) - float(after)
            if delta > max(1e-9, abs(float(before)) * 1e-9):
                warnings.append('原始缺测位置在平滑输出中仍为空，因此 output 小于 interpolated'
                                '（少 %d 个点）。' % summary['missingBefore'])
    return times, values, summary, upstream, volume, resampled, warnings


def _prefill_reference(original, values):
    return values


def _nan_sum(values):
    total = 0.0
    seen = False
    for value in values:
        if value is None:
            continue
        number = float(value)
        if math.isfinite(number):
            total += number
            seen = True
    return round(total, 10) if seen else None


def _interpolate(values, times, limit):
    """对长度 <= limit 的缺测段做时间线性插值；更长保留 None。"""
    import numpy as np

    series = [np.nan if v is None else float(v) for v in values]
    array = np.asarray(series, dtype='float64')
    filled = 0
    index = 0
    total = len(array)
    while index < total:
        if not math.isnan(array[index]):
            index += 1
            continue
        end = index + 1
        while end < total and math.isnan(array[end]):
            end += 1
        length = end - index
        if length <= limit and index > 0 and end < total:
            left = array[index - 1]
            right = array[end]
            for offset in range(length):
                ratio = (offset + 1) / float(length + 1)
                array[index + offset] = left + (right - left) * ratio
            filled += length
        index = end
    return [None if math.isnan(v) else float(v) for v in array], filled


def _smooth(original, values, times, params, parameters):
    """调上游 StreamflowCleaner；返回 (values, upstream, resampled, extra)。"""
    import numpy as np
    import pandas as pd

    warnings = []
    extra = {}
    method = params.get('smoothMethod')
    if not method:
        raise HydroError('INVALID_INPUT', "fix:'smooth' 需要 smoothMethod。")
    if method not in _SMOOTH_WHITELIST:
        raise HydroError('INVALID_INPUT', 'smoothMethod=%r 不可用。' % method,
                         {'allowed': list(_SMOOTH_WHITELIST)})
    if times is None:
        raise HydroError('INVALID_INPUT',
                         "inline 形态没有时间轴，不能做平滑；请用 path 或 dataset 形态。")

    seconds = _interval_seconds(times)
    interval = _interval_label(seconds)
    if method == 'EMA' and seconds is not None and (seconds < 3600 or seconds > 86400):
        raise HydroError('INVALID_INPUT',
                         'EMA 只在日尺度上可信（窗口以小时标定），当前步长 %s 会退化成常数。' % interval,
                         {'interval': interval, 'allowed': '1h <= interval <= 1D',
                          'hint': '改用 moving_average / kalman / lowpass / FFT。'})

    # 等间隔检查（specs/13 R11）
    gaps = _max_gap_ratio(times, seconds)
    resampled = None
    if gaps is not None and gaps > int(parameters['maxGapSteps']):
        if parameters['smoothResample'] != 'median':
            raise HydroError('INVALID_INPUT',
                             '时间轴存在断档（中位间隔 %s，最大间隔 %s 倍），平滑需要等步长。'
                             % (interval, round(gaps, 2)),
                             {'interval': interval, 'maxGapRatio': round(gaps, 3),
                              'hint': "先重采样到中位间隔，或传 smoothResample:'median'。"})
        times, values, resampled = _resample_median(times, values, seconds)
        warnings.append('已按中位间隔 %s 重采样（%d → %d 行）。'
                        % (interval, resampled['rowsBefore'], resampled['rowsAfter']))

    # smoothPrefill：把 mask 出来的点按插值补齐，否则上游会把它们还原成空洞
    prefilled = 0
    if parameters['smoothPrefill']:
        values, prefilled = _interpolate(values, times, int(parameters['maxInterpolateSteps']))
        extra['prefilled'] = prefilled

    if sum(1 for v in values if v is not None and math.isfinite(v)) < 3:
        raise HydroError('INVALID_INPUT', '有效数据点少于 3 个，无法平滑。')

    finite = [float(v) for v in values if v is not None and math.isfinite(float(v))]
    if not parameters['allowNegative'] and min(finite) < 0:
        raise HydroError('INVALID_INPUT',
                         '平滑前序列仍含负值；上游的总量平衡会把整条序列翻成负流量。',
                         {'hint': "先 action:'clean', fix:'mask' 把负值/哨兵置为缺测，再平滑。"})
    total_sum = float(sum(finite))
    if total_sum <= 0:
        raise HydroError('INVALID_INPUT',
                         '平滑前序列总量 <= 0；上游的总量平衡无法计算缩放因子。',
                         {'hint': "先 action:'clean', fix:'mask' 清理异常值。"})

    # 开头缺口：上游 interpolate() 默认 forward，会把开头补成 0
    if values and (values[0] is None or not math.isfinite(values[0])):
        warnings.append('LEADING_GAP_ZERO_FILL：序列开头有缺测，上游插值会把它们当 0，'
                        '平滑结果的前几个点会偏低。')

    interpolated_volume = round(total_sum, 10)
    extra['interpolatedVolume'] = interpolated_volume

    frame = pd.DataFrame({
        'TM': [t.strftime('%Y-%m-%d %H:%M:%S') for t in times],
        'INQ': [float('nan') if v is None else float(v) for v in values],
    })

    from hydrodatasource.cleaner.streamflow_cleaner import StreamflowCleaner  # 惰性

    temp_path, temp_dir = _write_temp_frame(frame)
    try:
        cleaner = StreamflowCleaner(temp_path)
        cleaner.anomaly_process([method])
        processed = cleaner.processed_df[method]
        out = processed.tolist()
    finally:
        _cleanup_temp(temp_path, temp_dir)

    out_values = [None if v is None or (isinstance(v, float) and math.isnan(v)) else float(v)
                  for v in out]
    warnings.append('上游平滑在方法内部做了总量平衡（会把数值整体缩放），'
                    'observed / interpolated / output 三个口径已分别给出。')
    return out_values, {'cleaner': 'StreamflowCleaner', 'method': method}, resampled, {
        'prefilled': prefilled, 'interpolatedVolume': interpolated_volume,
        'warnings': warnings, 'summary': {},
    }


_SMOOTH_BLACKLIST = {
    'ewma': '上游 0.3.0 的调用与签名不匹配，必抛 TypeError',
    'rolling_mean': '与 moving_average 重复，且不参与总量平衡，总量会漂移',
    'wavelet': '输出恒为非负幅值包络，无法表示负流量/负水位',
    'moving_average_diff': '输出是趋势强度指标（与输入相关性 0.02），不是平滑后的序列',
    'robfit': '全局二次曲线拟合，多年序列会被拟成一条抛物线',
}
_SMOOTH_WHITELIST = ('moving_average', 'kalman', 'lowpass', 'FFT', 'EMA')


def _max_gap_ratio(times, seconds):
    if seconds is None or not times or len(times) < 2:
        return None
    worst = 0.0
    for index in range(1, len(times)):
        delta = (times[index] - times[index - 1]).total_seconds()
        if delta > worst:
            worst = delta
    return worst / seconds if seconds else None


def _resample_median(times, values, seconds):
    """按中位间隔重采样 + 线性插值，返回 (times, values, info)。"""
    from datetime import timedelta

    rows_before = len(times)
    step = timedelta(seconds=seconds)
    index_map = {moment: index for index, moment in enumerate(times)}
    new_times = []
    new_values = []
    cursor = times[0]
    last = times[-1]
    while cursor <= last:
        new_times.append(cursor)
        if cursor in index_map:
            new_values.append(values[index_map[cursor]])
        else:
            new_values.append(None)
        cursor = cursor + step
    filled, _count = _interpolate(new_values, new_times, 10 ** 9)
    return new_times, filled, {'from': _interval_label(seconds), 'to': _interval_label(seconds),
                               'rowsBefore': rows_before, 'rowsAfter': len(new_times)}


def _write_temp_frame(frame):
    """上游 `Cleaner.__init__` 要的是 **CSV 文件路径**（内部 `os.path.isfile` 判定），
    不是目录；这里落一个临时文件并返回 (文件路径, 目录)。"""
    directory = tempfile.mkdtemp(prefix='hydro-qc-')
    path = os.path.join(directory, 'qc_input.csv')
    frame.to_csv(path, index=False)
    return path, directory


def _cleanup_temp(path, directory):
    import shutil
    try:
        if os.path.exists(path):
            os.unlink(path)
        shutil.rmtree(directory, ignore_errors=True)
    except OSError:
        pass


def _load_vocab_module():
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'anomaly_vocab.py')
    spec = importlib.util.spec_from_file_location('_anomaly_vocab', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# 模块级只加载一次（纯常量模块，无副作用）
_VOCAB_MODULE = _load_vocab_module()


def _vocab():
    return _VOCAB_MODULE


# --------------------------------------------------------------------------- #
# 落产物
# --------------------------------------------------------------------------- #
def _write_outputs(artifact_dir, times, values, report):
    files = []
    data_path = os.path.join(artifact_dir, 'data.csv')
    _atomic_write(data_path, _render_csv(times, values))
    files.append({'name': 'data.csv', 'bytes': os.path.getsize(data_path)})

    report_path = os.path.join(artifact_dir, 'report.json')
    _atomic_write(report_path, json.dumps(report, ensure_ascii=False, indent=2,
                                          default=_json_default) + '\n')
    files.append({'name': 'report.json', 'bytes': os.path.getsize(report_path)})
    return files


def _render_csv(times, values):
    lines = ['time,value']
    for index, value in enumerate(values):
        moment = _format_time(times[index]) if times else str(index + 1)
        cell = '' if value is None or not math.isfinite(float(value)) else repr(float(value))
        lines.append('%s,%s' % (moment, cell))
    return '\n'.join(lines) + '\n'


def _atomic_write(path, text):
    directory = os.path.dirname(path)
    handle, temp_path = tempfile.mkstemp(prefix='.qc-', suffix='.partial', dir=directory)
    try:
        with os.fdopen(handle, 'w', encoding='utf-8') as stream:
            stream.write(text)
        os.replace(temp_path, path)
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


# --------------------------------------------------------------------------- #
# 两个 action
# --------------------------------------------------------------------------- #
def _apply_time_range(series, time_range):
    if not time_range:
        return series
    if not isinstance(time_range, list) or len(time_range) != 2:
        raise HydroError('INVALID_INPUT', 'timeRange 必须是 [起始, 结束] 两个日期。')
    start = _parse_time(time_range[0])
    end = _parse_time(time_range[1])
    if start is None or end is None:
        raise HydroError('INVALID_INPUT', 'timeRange 里的日期无法解析。', {'timeRange': time_range})
    if start > end:
        raise HydroError('INVALID_INPUT', 'timeRange 的起点晚于终点。', {'timeRange': time_range})
    if series['times'] is None:
        raise HydroError('INVALID_INPUT', 'inline 形态没有时间轴，不能用 timeRange 裁剪。')
    times = []
    values = []
    for index, moment in enumerate(series['times']):
        if start <= moment <= end:
            times.append(moment)
            values.append(series['values'][index])
    if not times:
        raise HydroError('INVALID_INPUT',
                         'timeRange 与数据没有交集（数据范围 %s ~ %s）。'
                         % (_format_time(series['times'][0]), _format_time(series['times'][-1])),
                         {'dataRange': [_format_time(series['times'][0]),
                                        _format_time(series['times'][-1])]})
    clipped = dict(series)
    clipped['times'] = times
    clipped['values'] = values
    return clipped


def _time_range_of(series):
    if series['times'] is None or not series['times']:
        return {'start': None, 'end': None}
    return {'start': _format_time(series['times'][0]), 'end': _format_time(series['times'][-1])}


def _verdict(checks, fix):
    major = False
    for entry in checks:
        if entry.get('severity') == 'major' and entry.get('count', 0) > 0:
            major = True
            break
    if fix in ('mask', 'interpolate', 'smooth'):
        return 'fixed'
    return 'dirty' if major else 'clean'


def run_check(params):
    parameters = _parameters(params)
    checks = _checks_requested(params)
    series = _apply_time_range(_read_series(params), params.get('timeRange'))
    if series['times'] is None:
        # 与 JS 层一致：inline 没有时间轴，修复后的产物没有可信的时间列。
        raise HydroError('INVALID_INPUT',
                         'inline 形态没有时间轴，不能修复；请用 path 或 dataset 形态（csv 两列 time,value）。')
    warnings = []
    detection = detect(series, parameters, checks, warnings)
    _fill_run_samples(detection['checks'], series['times'])
    return {
        'action': 'check',
        'rows': len(series['values']),
        'timeRange': _time_range_of(series),
        'interval': detection['interval'],
        'checks': detection['checks'],
        'verdict': _verdict(detection['checks'], None),
        'warnings': detection['warnings'],
        'sourcePath': series['sourcePath'],
    }


def run_clean(params):
    parameters = _parameters(params)
    checks = _checks_requested(params)
    fix = params.get('fix') or 'mask'
    if fix not in ('mask', 'interpolate', 'smooth'):
        raise HydroError('INVALID_INPUT', "clean 的 fix 只能是 mask / interpolate / smooth。")
    if fix == 'smooth':
        method = params.get('smoothMethod')
        if not method:
            raise HydroError('INVALID_INPUT', "fix:'smooth' 需要 smoothMethod。",
                             {'allowed': list(_SMOOTH_WHITELIST)})
        if method in _SMOOTH_BLACKLIST:
            raise HydroError('INVALID_INPUT', 'smoothMethod=%r 不可用：%s。'
                             % (method, _SMOOTH_BLACKLIST[method]),
                             {'allowed': list(_SMOOTH_WHITELIST)})

    artifact_dir = params.get('artifactDir')
    if not isinstance(artifact_dir, str) or not artifact_dir:
        raise HydroError('INVALID_INPUT', 'clean 需要 artifactDir（由插件提供）。')
    os.makedirs(artifact_dir, exist_ok=True)

    series = _apply_time_range(_read_series(params), params.get('timeRange'))
    if series['times'] is None:
        # 与 JS 层一致：inline 没有时间轴，修复后的产物没有可信的时间列。
        raise HydroError('INVALID_INPUT',
                         'inline 形态没有时间轴，不能修复；请用 path 或 dataset 形态（csv 两列 time,value）。')
    warnings = []
    detection = detect(series, parameters, checks, warnings)

    if fix in ('smooth', 'interpolate') and series['times'] is None:
        raise HydroError('INVALID_INPUT',
                         '%s 需要时间轴；inline 形态请改用 path 或 dataset 形态。' % fix)

    out_times, out_values, summary, upstream, volume, resampled, warnings = apply_fix(
        series, detection, params, parameters, checks, warnings)
    _fill_run_samples(detection['checks'], series['times'])

    if summary['missingAfter'] == len(out_values):
        warnings.append('输入全部缺测，修复后仍为空。')

    order = list(range(len(out_values)))
    if out_times is not None:
        order.sort(key=lambda index: out_times[index])
    ordered_times = None if out_times is None else [out_times[index] for index in order]
    ordered_values = [out_values[index] for index in order]

    report = {
        'schemaVersion': 1,
        'action': 'clean',
        'fix': fix,
        'smoothMethod': params.get('smoothMethod'),
        'input': params.get('input'),
        'parameters': dict(parameters, checks=checks),
        'checks': detection['checks'],
        'summary': summary,
        'upstream': upstream,
        'volume': volume,
        'resampled': resampled,
        'sourcePath': series['sourcePath'],
        'createdAt': datetime.now(timezone.utc).isoformat(),
    }
    files = _write_outputs(artifact_dir, ordered_times, ordered_values, report)

    return {
        'action': 'clean',
        'rows': len(ordered_values),
        'timeRange': _time_range_of({'times': ordered_times, 'values': ordered_values}),
        'interval': detection['interval'],
        'checks': detection['checks'],
        'fix': fix,
        'verdict': _verdict(detection['checks'], fix),
        'summary': summary,
        'upstream': upstream,
        'volume': volume,
        'resampled': resampled,
        'sourcePath': series['sourcePath'],
        'warnings': warnings,
        'files': files,
        'report': report,
    }


def _reconfigure_stdio():
    """把 stdout/stderr 固定成 UTF-8。

    Windows 上子进程 stdout 默认走 locale 编码（cp1252/cp936），信封里的中文
    会直接 UnicodeEncodeError；桥接层虽然设了 PYTHONIOENCODING，用户手工跑脚本
    时没有这个保护，所以在入口自己兜一层。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding='utf-8')
        except (ValueError, OSError):  # 已被替换成不支持 reconfigure 的流
            pass


def main(argv=None):
    _reconfigure_stdio()
    argv = list(sys.argv if argv is None else argv)
    envelope_stream = sys.stdout
    sys.stdout = sys.stderr   # 上游会 print，不能污染信封
    try:
        params = _read_request(argv)
        action = params.get('action')
        if action == 'check':
            data = run_check(params)
        elif action == 'clean':
            data = run_clean(params)
        else:
            raise HydroError('INVALID_INPUT', "action 必须是 'check' 或 'clean'。",
                             {'allowed': ['check', 'clean'],
                              'hint': "check 只报告；clean 报告并修复（会落 qc 产物）。"})
    except HydroError as error:
        sys.stdout = envelope_stream
        _emit_failure(error, envelope_stream)
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 任何未预期异常都要变成信封
        sys.stdout = envelope_stream
        _emit_failure(HydroError('INTERNAL', '%s: %s' % (type(error).__name__, error)),
                      envelope_stream)
        return 1
    sys.stdout = envelope_stream
    _emit({'ok': True, 'data': data, 'warnings': data.get('warnings', [])}, envelope_stream)
    return 0


if __name__ == '__main__':
    sys.exit(main())