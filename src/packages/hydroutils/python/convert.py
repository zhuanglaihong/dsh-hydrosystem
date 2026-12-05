#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydroutils / convert —— 流量/径流深的量纲换算（specs/09）。

信封协议（specs/01-envelope §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：以 ``argv[1]`` 接收一个 JSON 文件路径，内容形如::

    {"schemaVersion": 1,
     "operation": "convert",
     "params": {"input": {"path": "/abs/q.csv", "column": "q", "unit": "m^3/s"},
                "targetUnit": "mm/d",
                "sourceUnit": "m^3/s",
                "area": 1000,
                "areaUnit": "km^2",
                "maxInlineSamples": 4096,
                "outputDir": "/abs/staging",
                "workspaceRoot": "/abs/session-workdir",
                "allowDataOutsideWorkspace": false,
                "maxInputBytes": 268435456},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**，不得夹杂任何其它输出::

    成功 {"ok": true, "schemaVersion": 1,
          "data": {"converted": [{"unit": "mm/d", "samples": 1826, "nMissing": 0,
                                  "min": 0.0, "max": 412.7, "mean": 15.8,
                                  "factor": 0.0864, "inline": [0.864, …]}],
                   "sourceUnit": "m^3/s", "targetUnit": "mm/d"},
          "artifacts": [{"name": "series.csv", "path": "/abs/staging/series.csv",
                         "kind": "csv", "bytes": 18234}],
          "warnings": []}
    失败 {"ok": false, "error": {"code": "UNIT_MISMATCH", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入或参数错误 / ``1`` 执行失败。
诊断：日志、警告一律写 **stderr**；stdout 必须保持干净。

设计约束（specs/09 §3.1）
========================
1. **只改量纲**：不算指标、不画图。换算因子由上游 ``streamflow_unit_conv`` 给，
   插件不维护自己的换算表（只维护"别名 → 规范写法"的归一表）。
2. 顶层只用标准库；``numpy`` 与 ``hydroutils`` **只在真正换算时惰性 import**，
   且都允许注入（``conv_fn``），因此本文件可在系统 python3.9（无 numpy、无
   hydroutils）下直接跑单测。
3. **往返一致性自检**（specs/09 R8，防"单位搞反"）：把结果反算回源单位，逐元素
   相对误差必须 ≤ 1e-9；不满足即以 ``INTERNAL`` 失败并附诊断。
4. 语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``。

独立手工调试：``<venv>/bin/python convert.py request.json``
"""

import json
import math
import os
import re
import sys
from datetime import datetime

# 别名 → 规范写法（specs/09 §2.3）。
# **必须与 JS 侧 convert.logic.js 的 UNIT_ALIAS_PAIRS 逐项一致**（TC-09-25 静态比对）。
UNIT_ALIAS_PAIRS = [
    ('mm/d', 'mm/d'),
    ('mm/day', 'mm/d'),
    ('mmd-1', 'mm/d'),
    ('mm/d-1', 'mm/d'),
    ('mm·d-1', 'mm/d'),
    ('mm/day-1', 'mm/d'),
    ('mm/h', 'mm/h'),
    ('mm/hr', 'mm/h'),
    ('mm/hour', 'mm/h'),
    ('mmh-1', 'mm/h'),
    ('mm/h-1', 'mm/h'),
    ('in/d', 'in/d'),
    ('in/day', 'in/d'),
    ('ind-1', 'in/d'),
    ('in/d-1', 'in/d'),
    ('in/h', 'in/h'),
    ('in/hr', 'in/h'),
    ('in/hour', 'in/h'),
    ('inh-1', 'in/h'),
    ('m^3/s', 'm^3/s'),
    ('m3/s', 'm^3/s'),
    ('m3s-1', 'm^3/s'),
    ('m^3s-1', 'm^3/s'),
    ('cms', 'm^3/s'),
    ('cumec', 'm^3/s'),
    ('cumecs', 'm^3/s'),
    ('m^3/sec', 'm^3/s'),
    ('ft^3/s', 'ft^3/s'),
    ('ft3/s', 'ft^3/s'),
    ('ft^3s-1', 'ft^3/s'),
    ('cfs', 'ft^3/s'),
    ('l/s', 'l/s'),
    ('ls-1', 'l/s'),
    ('l/s-1', 'l/s'),
    ('lps', 'l/s'),
    ('gal/s', 'gal/s'),
    ('gal/s-1', 'gal/s'),
    ('gals', 'gal/s'),
    ('mm', 'mm'),
    ('millimeter', 'mm'),
    ('millimeters', 'mm'),
    ('in', 'in'),
    ('inch', 'in'),
    ('inches', 'in'),
]

UNIT_ALIASES = dict(UNIT_ALIAS_PAIRS)

# 支持的规范单位（体积流量 / 深度速率 / 绝对深度）。
SUPPORTED_UNITS = ['m^3/s', 'ft^3/s', 'l/s', 'gal/s', 'mm/d', 'mm/h', 'in/d', 'in/h', 'mm', 'in']

VOLUME_UNITS = frozenset(['m^3/s', 'ft^3/s', 'l/s', 'gal/s'])
DEPTH_UNITS = frozenset(['mm', 'in'])

# 绝对深度 → 毫米的换算因子（specs/09 R5 / 边界条款 B19）。
#
# 为什么插件自己算：上游 ``streamflow_unit_conv`` **对绝对深度一律 ValueError**
# （连 ``mm → mm`` 恒等都抛），因为它的语义是"流量 ↔ 径流深"，深度到深度不是它的职责。
# 同族深度互换只需要一个常数（1 in = 25.4 mm），不需要面积与步长。
DEPTH_TO_MM = {'mm': 1.0, 'in': 25.4}

# 深度速率模式：上游只认 mm/<N>h|d（自定义周期）与 in/h、in/d。
DEPTH_RATE_PATTERN = re.compile(r'^(mm|in)/(\d*)(?:h|hr|hrs|hour|hours|d|day|days)$')

# 面积单位（specs/09 §2.4）；必须与 JS 侧 AREA_UNIT_PAIRS 逐项一致。
AREA_UNIT_PAIRS = [
    ('km^2', 'km^2'),
    ('km2', 'km^2'),
    ('m^2', 'm^2'),
    ('m2', 'm^2'),
    ('ha', 'ha'),
    ('hectare', 'ha'),
    ('hectares', 'ha'),
    ('mi^2', 'mi^2'),
    ('mi2', 'mi^2'),
    ('ft^2', 'ft^2'),
    ('ft2', 'ft^2'),
    ('acre', 'acre'),
    ('acres', 'acre'),
]

AREA_UNITS = dict(AREA_UNIT_PAIRS)
DEFAULT_AREA_UNIT = 'km^2'

# 往返自检的容差（specs/09 R8）。
ROUNDTRIP_TOLERANCE = 1e-9

# 支持的文件类型（specs/09 R13，与 specs/07 R3 一致）。
SUPPORTED_EXTENSIONS = ('.csv', '.json', '.npz')

# 输入文件大小上限（默认 256 MiB）。
DEFAULT_MAX_INPUT_BYTES = 268435456

# 默认内联返回上限（接线上 JS 会覆盖）。
DEFAULT_MAX_INLINE_SAMPLES = 4096

# 时间列名的自动识别提示词（用于绝对深度补全时找时间列）。
TIME_COLUMN_HINTS = (
    'time', 'date', 'datetime', 'date_time', 'timestamp', 'day',
    '日期', '时间', '时间戳', '观测时间',
)

# 判定为「输入/参数错误」的错误码，统一退出码 2。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

ENVELOPE_SCHEMA_VERSION = 1

_TIMESTAMP_RE = re.compile(
    r'^(\d{4})[-/](\d{1,2})[-/](\d{1,2})'
    r'(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?'
    r'Z?$'
)


class HydroError(Exception):
    """脚本内部的分类错误；``main`` 会把它转成失败信封与对应退出码。"""

    def __init__(self, code, message, details=None, retryable=False, exit_code=None):
        super(HydroError, self).__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}
        self.retryable = bool(retryable)
        if exit_code is None:
            exit_code = 2 if code in _INPUT_ERROR_CODES else 1
        self.exit_code = int(exit_code)


# ----------------------------------------------------------------------
# 信封输出
# ----------------------------------------------------------------------


def _emit(payload):
    """把应答信封写到 stdout：单行 JSON、UTF-8、保留中文、禁止 NaN 字面量。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + '\n')
    sys.stdout.flush()


def _emit_failure(code, message, details=None, retryable=False):
    """输出失败信封。"""
    error = {
        'code': code,
        'message': message,
        'retryable': bool(retryable),
        'details': details or {},
    }
    _emit({'ok': False, 'error': error})


def _diag(text):
    """诊断信息只走 stderr；写失败不影响主流程。"""
    try:
        sys.stderr.write('convert: ' + str(text) + '\n')
        sys.stderr.flush()
    except Exception:  # noqa: BLE001
        pass


# ----------------------------------------------------------------------
# 单位归一（与 JS 侧逐条对应）
# ----------------------------------------------------------------------


def _unit_text(raw):
    """单位文本归一：小写、去空白、``³``→``3``、``²``→``2``。"""
    if not isinstance(raw, str):
        return None
    text = raw.strip().lower().replace(' ', '').replace('\u00b3', '3').replace('\u00b2', '2')
    text = re.sub(r'\s+', '', text)
    return text or None


def normalize_unit(raw):
    """把任意写法归一成规范单位；不认识返回 ``None``。

    ``mm``（绝对深度）与 ``mm/d``（深度速率）绝不会互相归一。
    """
    text = _unit_text(raw)
    if text is None:
        return None
    aliased = UNIT_ALIASES.get(text)
    if aliased is not None:
        return aliased

    match = DEPTH_RATE_PATTERN.match(text)
    if match is None:
        return None
    base, digits = match.group(1), match.group(2)
    count = 1 if digits == '' else int(digits)
    if count < 1:
        return None
    if base == 'in' and count != 1:
        # 上游自定义周期只处理 mm/<N>X，in/3h 这类写法它不认
        return None
    suffix = 'd' if text.endswith('d') or 'day' in text else 'h'
    if count == 1:
        return '%s/%s' % (base, suffix)
    return '%s/%d%s' % (base, count, suffix)


def unit_kind(raw):
    """单位所属量纲：``volume`` / ``depth_rate`` / ``depth``；不认识返回 ``None``。"""
    canonical = normalize_unit(raw)
    if canonical is None:
        return None
    if canonical in VOLUME_UNITS:
        return 'volume'
    if canonical in DEPTH_UNITS:
        return 'depth'
    if DEPTH_RATE_PATTERN.match(canonical):
        return 'depth_rate'
    return None


def normalize_area_unit(raw):
    """面积单位归一；不是面积量纲返回 ``None``。"""
    text = _unit_text(raw)
    if text is None:
        return None
    return AREA_UNITS.get(text)


def expand_depth_unit(unit, step_seconds):
    """把绝对深度（``mm`` / ``in``）按步长补成"每步的速率"（specs/09 R3）。

    ``mm`` + 1 天 → ``mm/d``；``mm`` + 3 小时 → ``mm/3h``；步长无法表达成
    ``<N>h`` / ``<N>d``（如 30 分钟）时返回 ``None``。

    Args:
        unit: 规范写法（``mm`` / ``in``）。
        step_seconds: 时间步长（秒）。

    Returns:
        str or None
    """
    canonical = normalize_unit(unit)
    if canonical not in DEPTH_UNITS:
        return None
    try:
        seconds = int(round(float(step_seconds)))
    except (TypeError, ValueError):
        return None
    if seconds <= 0:
        return None

    if canonical == 'in':
        if seconds == 86400:
            return 'in/d'
        if seconds == 3600:
            return 'in/h'
        return None

    if seconds % 86400 == 0:
        count = seconds // 86400
        return 'mm/d' if count == 1 else 'mm/%dd' % count
    if seconds % 3600 == 0:
        count = seconds // 3600
        return 'mm/h' if count == 1 else 'mm/%dh' % count
    return None


# ----------------------------------------------------------------------
# 时间解析与步长（与 inspect_data.py 同一口径）
# ----------------------------------------------------------------------


def parse_timestamp(text):
    """时间文本 → ``datetime``；解析不了返回 ``None``。"""
    if text is None:
        return None
    value = str(text).strip()
    if value == '':
        return None
    match = _TIMESTAMP_RE.match(value)
    if match is None:
        return None
    year, month, day, hour, minute, second = match.groups()
    try:
        return datetime(
            int(year), int(month), int(day),
            int(hour or 0), int(minute or 0), int(second or 0),
        )
    except ValueError:
        return None


def format_seconds(seconds):
    """秒数 → ``<N>d`` / ``<N>h`` / ``<N>m`` / ``<N>s``。"""
    value = int(round(float(seconds)))
    if value <= 0:
        return None
    if value % 86400 == 0:
        return '%dd' % (value // 86400)
    if value % 3600 == 0:
        return '%dh' % (value // 3600)
    if value % 60 == 0:
        return '%dm' % (value // 60)
    return '%ds' % value


def detect_interval(times, interval_fn=None):
    """探测步长（秒）：优先上游，失败/非法则内置实现。"""
    valid = [parse_timestamp(text) for text in times]
    valid = [stamp for stamp in valid if stamp is not None]
    if len(valid) < 2:
        return None

    fn = interval_fn if interval_fn is not None else _resolve_interval_fn()
    if fn is not None:
        try:
            seconds = _interval_seconds(fn([text for text in times if parse_timestamp(text) is not None]))
        except Exception:  # noqa: BLE001 - 上游异常一律降级
            seconds = None
        if seconds is not None:
            return {'interval': format_seconds(seconds), 'seconds': seconds, 'source': 'upstream'}

    diffs = []
    for index in range(1, len(valid)):
        diff = int((valid[index] - valid[index - 1]).total_seconds())
        if diff > 0:
            diffs.append(diff)
    if not diffs:
        return None
    counts = {}
    order = []
    for diff in diffs:
        if diff not in counts:
            counts[diff] = 0
            order.append(diff)
        counts[diff] += 1
    best = order[0]
    for diff in order:
        if counts[diff] > counts[best]:
            best = diff
    return {'interval': format_seconds(best), 'seconds': best, 'source': 'builtin'}


def _interval_seconds(raw):
    """上游返回值 ``'1d'``/``'3h'`` → 秒；非法（含 ``'0h'``）返回 ``None``。"""
    if not isinstance(raw, str):
        return None
    match = re.match(r'^(\d+)([hd])$', raw.strip())
    if match is None:
        return None
    count = int(match.group(1))
    if count <= 0:
        return None
    return count * 86400 if match.group(2) == 'd' else count * 3600


def _resolve_interval_fn():
    """惰性导入上游探测器；不可用返回 ``None``。"""
    try:
        from hydroutils.hydro_units import detect_time_interval
    except Exception:  # noqa: BLE001
        return None
    return detect_time_interval


# ----------------------------------------------------------------------
# 序列加载（规则与 specs/07 R4/R15–R17 一致）
# ----------------------------------------------------------------------


def load_series(spec, root=None, allow_outside=False, max_bytes=None):
    """读取一份序列，返回 ``(times, values)``；缺测以 ``float('nan')`` 表示。"""
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', 'DataSpec 必须是对象，收到 %r。' % (spec,))

    inline = spec.get('inline')
    path = spec.get('path')
    if inline is not None and path is not None:
        raise HydroError('INVALID_INPUT', 'DataSpec 的 path 与 inline 只能二选一。')
    if inline is not None:
        return _load_inline(inline)
    if path is None:
        raise HydroError('INVALID_INPUT', 'DataSpec 需要 path 或 inline 之一。')
    if not isinstance(path, str) or path.strip() == '':
        raise HydroError('INVALID_INPUT', 'path 必须是非空字符串。')

    resolved = _resolve_path(path.strip(), root, allow_outside)
    # W10：目录当文件时给出明确提示，而不是误导性的"扩展名不受支持"。
    if os.path.isdir(resolved):
        raise HydroError(
            'INVALID_INPUT',
            'path 指向的是目录：%s。请给出目录里的具体数据文件（.csv / .json / .npz）。' % path,
            {
                'path': path,
                'resolvedPath': resolved,
                'hint': '把 path 改成目录里的某个文件，而不是目录本身。',
            },
        )
    extension = os.path.splitext(resolved)[1].lower()
    if extension not in SUPPORTED_EXTENSIONS:
        raise HydroError(
            'INVALID_INPUT',
            '不支持的文件类型 %r；只支持 %s。'
            % (extension or '（无扩展名）', ' / '.join(SUPPORTED_EXTENSIONS)),
            {'supported': list(SUPPORTED_EXTENSIONS), 'path': path},
        )
    _assert_file_size(resolved, max_bytes)
    if extension == '.csv':
        return _load_csv(resolved, spec)
    if extension == '.json':
        return _load_json(resolved, spec)
    return _load_npz(resolved, spec)


def _load_inline(raw):
    """内联数组：元素必须是数字（``None`` 视为缺测）。"""
    if not isinstance(raw, list):
        raise HydroError('INVALID_INPUT', 'inline 必须是数字数组。')
    values = []
    for index, item in enumerate(raw):
        if item is None:
            values.append(float('nan'))
            continue
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise HydroError('INVALID_INPUT', 'inline 第 %d 个元素不是数字：%r。' % (index, item))
        values.append(float(item))
    return None, values


# 请求级"额外允许根"：插件自己物化的序列放在 ``<cacheRoot>/series/``，
# 那是插件缓存、必然在会话工作区之外。JS 侧把这个目录作为 ``allowedRoots``
# 传进来，这里只承认**明确列出**的目录（不做前缀放宽，避免开成任意路径口子）。
_EXTRA_ALLOWED_ROOTS = ()


def _set_extra_allowed_roots(values):
    """设置本次请求额外允许的根目录（JS 侧 ``allowedRoots``）。"""
    global _EXTRA_ALLOWED_ROOTS
    roots = []
    for item in values or ():
        if isinstance(item, str) and item.strip():
            roots.append(os.path.realpath(item.strip()))
    _EXTRA_ALLOWED_ROOTS = tuple(roots)


def _resolve_path(path, root, allow_outside=False):
    """绝对化 + 边界校验（specs/09 R13 / specs/07 R15）。"""
    if root is None or str(root).strip() == '':
        if os.path.isabs(path):
            return os.path.realpath(path)
        raise HydroError(
            'INVALID_INPUT',
            '无法解析相对路径 %r：请求未提供 workspaceRoot（会话工作目录）。' % path,
            {'path': path, 'hint': '由调用方从 workingDirectory 服务取得工作目录后随请求下发。'},
        )
    base = os.path.realpath(str(root))
    absolute = path if os.path.isabs(path) else os.path.join(base, path)
    resolved = os.path.realpath(absolute)
    if _is_within(resolved, base) or allow_outside:
        return resolved
    if any(_is_within(resolved, item) for item in _EXTRA_ALLOWED_ROOTS):
        return resolved
    raise HydroError(
        'INVALID_INPUT',
        'path 越界：%r 解析为 %s，不在会话工作区 %s 内。' % (path, resolved, base),
        {
            'path': path,
            'resolvedPath': resolved,
            'workspaceRoot': base,
            'hint': '把数据放进会话工作区（相对路径按它解析），'
                    '或显式开启 config.allowDataOutsideWorkspace 后重试。',
        },
    )


def _is_within(path, root):
    """``path`` 是否就是 ``root`` 或位于其下。"""
    if path == root:
        return True
    prefix = root if root.endswith(os.sep) else root + os.sep
    return path.startswith(prefix)


def _assert_file_size(path, max_bytes=None):
    """输入文件大小闸。"""
    limit = _normalize_max_bytes(max_bytes)
    try:
        size = os.path.getsize(path)
    except OSError:
        return
    if size <= limit:
        return
    raise HydroError(
        'DATA_PARSING_FAILED',
        '输入文件 %s 有 %d 字节，超过 maxInputBytes=%d；请先切片/降采样后再试。'
        % (path, size, limit),
        {'path': path, 'bytes': int(size), 'maxInputBytes': int(limit),
         'hint': '先切片/降采样，或调高 config.maxInputBytes 后重试。'},
    )


def _normalize_max_bytes(raw):
    """maxInputBytes 归一：正数才采用，否则回落默认值。"""
    if raw is None or isinstance(raw, bool):
        return DEFAULT_MAX_INPUT_BYTES
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_MAX_INPUT_BYTES
    return value if value > 0 else DEFAULT_MAX_INPUT_BYTES


def _read_text(path, what):
    """按 utf-8-sig 读文本；解码失败给出可直接执行的 UTF-8 提示。"""
    try:
        with open(path, 'r', encoding='utf-8-sig', newline='') as handle:
            return handle.read()
    except UnicodeDecodeError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解码 %s %s（%s）：文件不是 UTF-8。Excel 导出的 CSV 常为 GBK，'
            '请先用 Excel/Numbers 另存为 UTF-8（或 CSV UTF-8）后重试。' % (what, path, error),
            {'path': path, 'encoding': 'utf-8',
             'hint': 'Excel 默认导出 GBK/GB18030；另存为 UTF-8 编码后重试。'},
        )
    except OSError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法读取 %s %s：%s。' % (what, path, error),
            {'path': path},
        )


def _load_csv(path, spec):
    """CSV 读取：``column`` 指定数值列，或两列（时间+数值）自动识别。"""
    import csv
    import io

    text = _read_text(path, 'CSV')
    if text.strip() == '':
        raise HydroError('DATA_PARSING_FAILED', 'CSV 为空：%s。' % path, {'path': path})

    separator = _detect_delimiter(text)
    rows = [list(row) for row in csv.reader(io.StringIO(text), delimiter=separator)]
    while rows and not any(_text(cell) != '' for cell in rows[-1]):
        rows.pop()
    if not rows:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 为空：%s。' % path, {'path': path})

    names = [_text(cell) for cell in rows[0]]
    column = spec.get('column')
    time_column = spec.get('timeColumn')

    if column is not None:
        value_index = _index_of(names, _require_string(column, 'column'))
        time_index = None
        if time_column is not None:
            time_index = _index_of(names, _require_string(time_column, 'timeColumn'))
        else:
            time_index = _detect_time_column(names, exclude=value_index)
        return _rows_to_series(rows[1:], value_index, time_index, len(names))

    if time_column is not None:
        time_index = _index_of(names, _require_string(time_column, 'timeColumn'))
        candidates = [index for index in range(len(names)) if index != time_index]
        if len(candidates) != 1:
            raise HydroError(
                'INVALID_INPUT',
                'CSV 有 %d 个数值列，无法确定要换算哪一列；请用 column 指定（表头：%s）。'
                % (len(candidates), '、'.join(names)),
                {'columns': names, 'hint': '传 column:"列名"。'},
            )
        return _rows_to_series(rows[1:], candidates[0], time_index, len(names))

    if len(names) != 2:
        raise HydroError(
            'INVALID_INPUT',
            'CSV 有 %d 列，无法自动识别数值列；请用 column 指定列名（表头：%s）。'
            % (len(names), '、'.join(names) if names else '（空）'),
            {'columns': names, 'hint': '传 column:"列名"。"'},
        )
    detected = _detect_time_column(names)
    if detected is None:
        raise HydroError(
            'INVALID_INPUT',
            '无法从两列 CSV 自动识别时间列与数值列（表头：%s）；请用 column 指定数值列。'
            % '、'.join(names),
            {'columns': names, 'hint': '传 column:"列名"；时间列可用 timeColumn 指定。'},
        )
    return _rows_to_series(rows[1:], 1 - detected, detected, len(names))


def _detect_delimiter(text):
    """按表头行多数票探测分隔符（``,`` ``;`` tab ``|``）。"""
    first_line = ''
    for line in text.splitlines():
        if line.strip() != '':
            first_line = line
            break
    counts = {candidate: first_line.count(candidate) for candidate in (',', ';', '\t', '|')}
    best = max(counts, key=lambda item: counts[item])
    return best if counts[best] > 0 else ','


def _rows_to_series(data_rows, value_index, time_index, width):
    """按列下标转成 ``(times, values)``；字段数超表头 → DATA_PARSING_FAILED。"""
    values = []
    times = [] if time_index is not None else None
    for offset, row in enumerate(data_rows):
        if len(row) > width:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'CSV 第 %d 行有 %d 个字段，多于表头的 %d 列（内容：%s）；'
                '常见原因是数字里的千分位逗号没有加引号（如 1,234）。'
                % (offset + 1, len(row), width, '、'.join(_text(cell) for cell in row)),
                {'row': offset + 1, 'fields': len(row), 'headerColumns': width,
                 'hint': '把 1,234 写成 1234 或加引号 "1,234"。'},
            )
        if value_index >= len(row):
            values.append(float('nan'))
        else:
            values.append(_cell_to_value(row[value_index], '第 %d 行' % (offset + 1)))
        if times is not None:
            times.append(_text(row[time_index]) if time_index < len(row) else '')
    return times, values


def _load_json(path, spec):
    """JSON 读取：``{列名: 数组}``、纯数组、``[{…}, …]``。"""
    raw = _read_text(path, 'JSON')
    try:
        data = json.loads(raw)
    except ValueError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解析 JSON %s：%s。' % (path, error),
            {'path': path, 'hint': '确认文件是合法 JSON。'},
        )

    column = spec.get('column')
    if column is not None:
        column = _require_string(column, 'column')
    time_column = spec.get('timeColumn')
    if time_column is not None:
        time_column = _require_string(time_column, 'timeColumn')

    if isinstance(data, dict):
        names = list(data.keys())
        if column is not None:
            if column not in data:
                raise HydroError(
                    'DATA_PARSING_FAILED',
                    'JSON 中不存在键 %r（可用键：%s）。' % (column, '、'.join(names)),
                    {'available': names},
                )
            series = data[column]
        elif len(names) == 1:
            series = data[names[0]]
        else:
            raise HydroError(
                'INVALID_INPUT',
                'JSON 有多个键（%s），无法确定数值列；请用 column 指定。' % '、'.join(names),
                {'keys': names, 'hint': '传 column:"键名"。'},
            )
        if not isinstance(series, list):
            raise HydroError('DATA_PARSING_FAILED', 'JSON 键 %r 的值不是数组。' % names[0],
                             {'key': names[0]})
        values = [_cell_to_value(item, 'JSON 第 %d 项' % (index + 1))
                  for index, item in enumerate(series)]
        times = _json_times(data, time_column, column if column is not None else names[0], values)
        return times, values

    if isinstance(data, list):
        if any(isinstance(item, dict) for item in data):
            if column is None:
                raise HydroError(
                    'INVALID_INPUT',
                    'JSON 数组的元素是对象，必须用 column 指定键名。',
                    {'hint': '传 column:"q"；或把数据存成 {列名: 数组}。'},
                )
            values = []
            times = [] if time_column is not None else None
            for index, record in enumerate(data):
                if not isinstance(record, dict):
                    raise HydroError('DATA_PARSING_FAILED',
                                     'JSON 数组第 %d 项不是对象。' % (index + 1))
                if column not in record:
                    raise HydroError(
                        'DATA_PARSING_FAILED',
                        'JSON 数组第 %d 项缺少键 %r。' % (index + 1, column),
                        {'column': column},
                    )
                values.append(_cell_to_value(record[column], 'JSON 第 %d 项' % (index + 1)))
                if times is not None:
                    if time_column not in record:
                        raise HydroError(
                            'DATA_PARSING_FAILED',
                            'JSON 数组第 %d 项缺少时间键 %r。' % (index + 1, time_column),
                        )
                    times.append(_text(record[time_column]))
            return times, values
        values = [_cell_to_value(item, 'JSON 第 %d 项' % (index + 1))
                  for index, item in enumerate(data)]
        return None, values

    raise HydroError('DATA_PARSING_FAILED', 'JSON 顶层必须是数组或对象，收到 %s。'
                     % type(data).__name__)


def _json_times(data, time_column, value_key, values):
    """从 ``{列名: 数组}`` 里取时间列。"""
    if time_column is not None:
        if time_column not in data:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'JSON 中不存在时间键 %r（可用键：%s）。' % (time_column, '、'.join(data.keys())),
            )
        series = data[time_column]
    else:
        names = [name for name in data.keys() if name != value_key]
        index = _detect_time_column(names)
        if index is None:
            return None
        series = data[names[index]]
    if not isinstance(series, list):
        raise HydroError('DATA_PARSING_FAILED', 'JSON 时间列不是数组。')
    if len(series) != len(values):
        raise HydroError(
            'DATA_PARSING_FAILED',
            'JSON 时间列长度（%d）与数值列长度（%d）不一致。' % (len(series), len(values)),
        )
    return [_text(item) for item in series]


def _load_npz(path, spec):
    """``.npz`` 读取：numpy 只在这里惰性 import。"""
    try:
        import numpy
    except Exception as error:  # noqa: BLE001
        raise HydroError(
            'ENV_NOT_READY',
            '读取 .npz 需要 numpy，但当前解释器无法 import numpy：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境，或改用 .csv/.json。'},
            exit_code=1,
        )

    column = spec.get('column')
    if column is not None:
        column = _require_string(column, 'column')
    time_column = spec.get('timeColumn')
    if time_column is not None:
        time_column = _require_string(time_column, 'timeColumn')

    try:
        with numpy.load(path, allow_pickle=False) as archive:
            files = list(archive.files)
            if column is not None:
                if column not in files:
                    raise HydroError(
                        'DATA_PARSING_FAILED',
                        'npz 中不存在数组 %r（可用：%s）。' % (column, '、'.join(files)),
                        {'available': files},
                    )
                array = numpy.asarray(archive[column])
            elif len(files) == 1:
                array = numpy.asarray(archive[files[0]])
            else:
                raise HydroError(
                    'INVALID_INPUT',
                    'npz 含多个数组（%s），请用 column 指定。' % '、'.join(files),
                    {'keys': files, 'hint': '传 column:"数组名"。'},
                )
            times = None
            if time_column is not None:
                if time_column not in files:
                    raise HydroError('DATA_PARSING_FAILED',
                                     'npz 中不存在时间数组 %r。' % time_column)
                times = [_text(item) for item in numpy.asarray(archive[time_column]).ravel().tolist()]
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001
        raise HydroError('DATA_PARSING_FAILED', '无法读取 npz %s：%s。' % (path, error),
                         {'path': path})

    values = [_cell_to_value(item, 'npz 第 %d 项' % (index + 1))
              for index, item in enumerate(array.ravel().tolist())]
    if times is not None and len(times) != len(values):
        raise HydroError(
            'DATA_PARSING_FAILED',
            'npz 时间数组长度（%d）与数值数组长度（%d）不一致。' % (len(times), len(values)),
        )
    return times, values


# ----------------------------------------------------------------------
# 换算
# ----------------------------------------------------------------------


def convert_values(values, source_unit, target_unit, area, area_unit, conv_fn=None):
    """调用上游换算，返回 ``(converted_values, factor_or_None)``。

    Args:
        values: 输入数值列表（缺测为 NaN）。
        source_unit: 生效源单位（可能已被 :func:`expand_depth_unit` 补全）。
        target_unit: 生效目标单位。
        area: 面积数组（``None`` 表示同族换算，不需要面积）。
        area_unit: 面积单位（规范写法）。
        conv_fn: 可注入的换算函数（签名同 ``streamflow_unit_conv``）。

    Returns:
        tuple: ``(converted, factor)``。``factor`` 在面积为逐时步变化时为 ``None``。

    Raises:
        HydroError: 上游报单位不兼容（``UNIT_MISMATCH``）或环境缺包（``ENV_NOT_READY``）。
    """
    scale = depth_scale(source_unit, target_unit)
    if scale is not None:
        converted = [value * scale if _is_finite(value) else value for value in values]
        return converted, scale

    fn = conv_fn if conv_fn is not None else _resolve_conv_fn()
    data = _as_input(values)
    area_arg = _as_input(area) if area is not None else _as_input([1.0])

    try:
        converted = fn(data, area_arg, target_unit, source_unit, area_unit)
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - 上游异常类型不可控
        raise _classify_upstream_error(error, source_unit, target_unit)

    converted_list = _to_float_list(converted)
    if len(converted_list) != len(values):
        raise HydroError(
            'UPSTREAM_ERROR',
            '换算结果长度（%d）与输入（%d）不一致。' % (len(converted_list), len(values)),
            {'sourceUnit': source_unit, 'targetUnit': target_unit},
            exit_code=1,
        )

    # factor：用 1.0 实测；逐时步面积无法用单一因子表达
    factor = None
    if area is None or _is_constant(area):
        probe_area = None if area is None else [float(area[0])]
        try:
            probe = fn(_as_input([1.0]), _as_input(probe_area or [1.0]),
                       target_unit, source_unit, area_unit)
            factor = _to_float_list(probe)[0]
        except HydroError:
            raise
        except Exception:  # noqa: BLE001 - 探针失败不影响主结果
            factor = None
    return converted_list, factor


def roundtrip_error(values, converted, source_unit, target_unit, area, area_unit, conv_fn=None):
    """往返自检（specs/09 R8）：把结果反算回源单位，返回 ``(max_rel, index)``。

    只比较两侧都有限的样本（缺测不参与）。相对误差分母取
    ``max(|orig|, |back|, 1e-30)``，避免 0 附近除零把误差放大成假故障。
    """
    scale = depth_scale(source_unit, target_unit)
    if scale is not None and scale != 0:
        back = [value / scale if _is_finite(value) else value for value in converted]
    else:
        fn = conv_fn if conv_fn is not None else _resolve_conv_fn()
        area_arg = _as_input(area) if area is not None else _as_input([1.0])
        back = _to_float_list(fn(_as_input(converted), area_arg, source_unit, target_unit, area_unit))

    max_rel = 0.0
    max_index = None
    for index, (original, restored) in enumerate(zip(values, back)):
        if not _is_finite(original) or not _is_finite(restored):
            continue
        denominator = max(abs(original), abs(restored), 1e-30)
        rel = abs(restored - original) / denominator
        if rel > max_rel:
            max_rel = rel
            max_index = index
    return max_rel, max_index


def _classify_upstream_error(error, source_unit, target_unit):
    """把上游异常分成"单位不兼容"（可行动）与"环境/上游故障"。"""
    message = str(error)
    lowered = message.lower()
    if 'incompatible' in lowered or 'not defined in the unit registry' in lowered \
            or 'cannot convert' in lowered or 'not compatible' in lowered:
        return HydroError(
            'UNIT_MISMATCH',
            '无法把 %s 换算成 %s：%s。' % (source_unit, target_unit, message),
            {
                'sourceUnit': source_unit,
                'targetUnit': target_unit,
                'hint': '确认两个单位属于同一量纲（或先用 area 把体积流量与径流深关联起来）。',
            },
        )
    return HydroError(
        'UPSTREAM_ERROR',
        'streamflow_unit_conv 执行失败：%s。' % message,
        {'sourceUnit': source_unit, 'targetUnit': target_unit,
         'hint': '确认 hydroutils 版本与输入数据；必要时重新 ensure。'},
        exit_code=1,
    )


def _resolve_conv_fn():
    """惰性导入 ``streamflow_unit_conv``（模块顶层不 import hydroutils）。"""
    try:
        from hydroutils.hydro_units import streamflow_unit_conv
    except Exception as error:  # noqa: BLE001 - 缺包/缺依赖都归为环境问题
        raise HydroError(
            'ENV_NOT_READY',
            '无法导入 hydroutils.hydro_units.streamflow_unit_conv：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境后重试。'},
            exit_code=1,
        )
    return streamflow_unit_conv


def depth_scale(source_unit, target_unit):
    """同族绝对深度（mm ↔ in）的换算因子；不是两者都属绝对深度时返回 ``None``。

    其它绝对深度单位（如 cm/m）不在此表中，也不在 ``SUPPORTED_UNITS`` 里：
    它们会在 :func:`_require_unit` 阶段以 ``UNIT_MISMATCH`` 明确拒绝，
    而不是被猜成某个因子（specs/09 边界条款 B19）。

    Returns:
        float or None: ``value_target = value_source * scale``。
    """
    source = normalize_unit(source_unit)
    target = normalize_unit(target_unit)
    if source not in DEPTH_UNITS or target not in DEPTH_UNITS:
        return None
    return DEPTH_TO_MM[source] / DEPTH_TO_MM[target]


def _as_input(values):
    """把数值列表转成上游能接受的 ndarray（缺 numpy 时退回 list，供注入的假实现使用）。"""
    try:
        import numpy
    except Exception:  # noqa: BLE001
        return list(values)
    return numpy.asarray(values, dtype=float)


def _to_float_list(values):
    """把上游返回（ndarray 或 list）转成浮点列表。"""
    result = []
    for value in list(values):
        try:
            result.append(float(value))
        except (TypeError, ValueError):
            result.append(float('nan'))
    return result


def _is_constant(values):
    """面积是否整段相同（常数 vs 逐时步）。"""
    if not values:
        return False
    first = values[0]
    for value in values[1:]:
        if not _is_finite(value) or value != first:
            return False
    return True


# ----------------------------------------------------------------------
# 入口
# ----------------------------------------------------------------------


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


def main(argv=None, conv_fn=None, interval_fn=None):
    """执行一次 convert 请求。

    Args:
        argv: 参数列表，缺省用 ``sys.argv``；``argv[1]`` 是请求 JSON 的路径。
        conv_fn: 可注入的换算函数（测试用），签名同 ``streamflow_unit_conv``。
        interval_fn: 可注入的步长探测器（测试用）。

    Returns:
        int: 退出码（0 成功 / 2 输入错误 / 1 执行失败）。
    """
    _reconfigure_stdio()
    arguments = list(sys.argv if argv is None else argv)
    try:
        payload = _execute(arguments, conv_fn, interval_fn)
    except HydroError as error:
        _emit_failure(error.code, error.message, error.details, error.retryable)
        _diag('失败（%s）：%s' % (error.code, error.message))
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让 traceback 污染 stdout
        _emit_failure('INTERNAL', '单位换算执行失败：%s。' % error, {'stage': 'unexpected'})
        _diag('未预期异常：%r' % (error,))
        return 1

    _emit({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': payload['data'],
        'artifacts': payload['artifacts'],
        'warnings': payload['warnings'],
    })
    _diag('完成：samples=%d nMissing=%d factor=%r'
          % (payload['data']['converted'][0]['samples'],
             payload['data']['converted'][0]['nMissing'],
             payload['data']['factor']))
    return 0


def _execute(argv, conv_fn=None, interval_fn=None):
    """读请求、跑完整换算并返回 ``{data, artifacts, warnings}``（不碰 stdout）。"""
    if len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 convert.py <request.json>。')

    request_path = argv[1]
    try:
        with open(request_path, 'r', encoding='utf-8') as handle:
            request = json.load(handle)
    except (OSError, ValueError) as error:
        raise HydroError(
            'INVALID_INPUT',
            '无法读取请求文件 %s：%s。' % (request_path, error),
            {'path': request_path},
        )
    if not isinstance(request, dict):
        raise HydroError('INVALID_INPUT', '请求体必须是 JSON 对象。')

    params = request.get('params')
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', '请求体缺少 params 对象。')

    spec = params.get('input')
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', '缺少必需参数 input（或不是对象）。')

    target_raw = params.get('targetUnit')
    if not isinstance(target_raw, str) or target_raw.strip() == '':
        raise HydroError('INVALID_INPUT', '缺少必需参数 targetUnit（目标单位）。',
                         {'field': 'targetUnit'})
    target_unit = _require_unit(target_raw, 'targetUnit')

    source_raw = params.get('sourceUnit')
    if source_raw is None:
        source_raw = spec.get('unit')
    if not isinstance(source_raw, str) or source_raw.strip() == '':
        raise HydroError(
            'INVALID_INPUT',
            '缺少源单位：请显式传 sourceUnit（或在 DataSpec 里给 unit）。',
            {'field': 'sourceUnit',
             'hint': '显式传 sourceUnit（例如 "m^3/s" 或 "mm/d"）；本工具不按量级猜单位。'},
        )
    source_unit = _require_unit(source_raw, 'sourceUnit')
    spec_unit = spec.get('unit')
    if spec_unit is not None:
        normalized_spec_unit = _require_unit(spec_unit, 'input.unit')
        if source_raw is not None and params.get('sourceUnit') is not None \
                and normalized_spec_unit != source_unit:
            raise HydroError(
                'UNIT_MISMATCH',
                'sourceUnit (%s) 与 input.unit (%s) 不一致。' % (source_unit, normalized_spec_unit),
                {'sourceUnit': source_unit, 'inputUnit': normalized_spec_unit},
            )

    area_unit_raw = params.get('areaUnit', DEFAULT_AREA_UNIT)
    if area_unit_raw is None:
        area_unit_raw = DEFAULT_AREA_UNIT
    area_unit = normalize_area_unit(area_unit_raw)
    if area_unit is None:
        raise HydroError(
            'INVALID_INPUT',
            'areaUnit %r 不是面积单位：面积必须是面积量纲。' % (area_unit_raw,),
            {'field': 'areaUnit', 'allowed': list(AREA_UNITS.keys()),
             'hint': '支持 km^2（默认）/ m^2 / ha / mi^2 / ft^2 / acre。'},
        )

    workspace_root = _optional_text(params.get('workspaceRoot'))
    allow_outside = params.get('allowDataOutsideWorkspace') is True
    _set_extra_allowed_roots(params.get('allowedRoots'))
    max_bytes = _normalize_max_bytes(params.get('maxInputBytes'))
    max_inline = _normalize_max_inline(params.get('maxInlineSamples'))
    output_dir = _optional_text(params.get('outputDir'))

    uses_path = isinstance(spec.get('path'), str)
    area_spec = params.get('area')
    uses_area_path = isinstance(area_spec, dict) and isinstance(area_spec.get('path'), str)
    if (uses_path or uses_area_path) and workspace_root == '':
        raise HydroError(
            'INVALID_INPUT',
            '请求未提供 workspaceRoot（会话工作目录），无法安全解析并校验 path 边界。',
            {'hint': '由调用方（JS 工具层）从 workingDirectory 服务取得工作目录后随请求下发。'},
        )
    root = workspace_root if workspace_root != '' else None

    times, values = load_series(spec, root, allow_outside, max_bytes)
    if len(values) == 0:
        raise HydroError('DATA_PARSING_FAILED', '输入序列为空，没有可换算的内容。', {'samples': 0})

    # 绝对深度的补全（R3）：需要时间步长
    source_unit, target_unit, warnings = _expand_units(
        source_unit, target_unit, times, interval_fn)

    # 面积（R4/R5）
    needs_area = (unit_kind(source_unit) == 'volume') != (unit_kind(target_unit) == 'volume')
    area_values = None
    if needs_area:
        area_values = _load_area(area_spec, root, allow_outside, max_bytes, len(values))
    elif area_spec is not None:
        warnings.append('本次换算不需要流域面积，已忽略 area。')

    converted, factor = convert_values(
        values, source_unit, target_unit, area_values, area_unit, conv_fn)
    if factor is None and area_values is not None:
        warnings.append('面积为逐时步变化，无法给出单一 factor（换算本身逐行正确）。')

    # R8：往返一致性自检
    max_rel, max_index = roundtrip_error(
        values, converted, source_unit, target_unit, area_values, area_unit, conv_fn)
    if max_rel > ROUNDTRIP_TOLERANCE:
        raise HydroError(
            'INTERNAL',
            '换算往返自检失败（最大相对误差 %.6g > %.0e）：疑似单位方向搞反。'
            % (max_rel, ROUNDTRIP_TOLERANCE),
            {
                'maxRelError': max_rel,
                'index': max_index,
                'sourceUnit': source_unit,
                'targetUnit': target_unit,
                'factor': factor,
                'hint': '这是算法级错误，不是参数问题：请检查单位表与上游换算方向，不要据此数据做分析。',
            },
            exit_code=1,
        )

    finite = [value for value in converted if _is_finite(value)]
    n_missing = len(converted) - len(finite)
    if finite:
        min_value = min(finite)
        max_value = max(finite)
        mean_value = sum(finite) / float(len(finite))
    else:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '全部 %d 行都是缺测，没有可换算的内容。' % len(converted),
            {'samples': len(converted), 'nMissing': n_missing,
             'hint': '检查数据源或先用 hydro_inspect 体检；缺测请补全后再换算。'},
        )
    if n_missing > 0:
        warnings.append('输入含 %d 个缺测（NaN/空值/inf）：已原样保留在产物里，不参与统计。'
                        % n_missing)

    item = {
        'unit': target_unit,
        'samples': len(converted),
        'nMissing': n_missing,
        'min': min_value,
        'max': max_value,
        'mean': mean_value,
    }
    if len(converted) <= max_inline:
        item['inline'] = [value if _is_finite(value) else None for value in converted]

    artifacts = []
    if output_dir != '':
        artifacts = [_write_series_csv(output_dir, times, converted)]

    data = {
        'converted': [item],
        'sourceUnit': source_unit,
        'targetUnit': target_unit,
        'factor': factor,
    }
    return {'data': data, 'artifacts': artifacts, 'warnings': warnings}


def _expand_units(source_unit, target_unit, times, interval_fn):
    """按 specs/09 R3 把绝对深度补成"每步速率"，返回 ``(source, target, warnings)``。"""
    warnings = []
    source_kind = unit_kind(source_unit)
    target_kind = unit_kind(target_unit)
    needs_interval = (source_kind == 'depth') != (target_kind == 'depth')
    if not needs_interval:
        return source_unit, target_unit, warnings

    interval = detect_interval(times or [], interval_fn)
    if interval is None:
        raise HydroError(
            'INVALID_INPUT',
            '绝对深度（mm/in）与速率/体积互换需要时间步长，但无法从输入确定步长：'
            '请在输入里给 timeColumn（或把时间列命名为 date/time），并保证至少 2 个可解析时间。',
            {
                'field': 'input.timeColumn',
                'hint': '传 input:{path:…, timeColumn:"date", unit:"mm"}；'
                        '没有时间信息时请显式给带周期的单位（如 mm/d）。',
            },
        )

    seconds = interval['seconds']
    if source_kind == 'depth':
        expanded = expand_depth_unit(source_unit, seconds)
        if expanded is None:
            raise HydroError(
                'INVALID_INPUT',
                '步长 %s 无法表达成 <N>h / <N>d，无法把 %s 补成群速率；'
                '请先把数据聚合到日或小时再换算。' % (interval['interval'], source_unit),
                {'field': 'input.unit', 'interval': interval['interval'],
                 'hint': '聚合到日/小时后重试，或直接把单位写成 mm/d（明确每个时间步的含义）。'},
            )
        warnings.append('绝对深度 %s 按 %s 步长补全为 %s。' % (source_unit, interval['interval'], expanded))
        source_unit = expanded
    if unit_kind(target_unit) == 'depth':
        expanded = expand_depth_unit(target_unit, seconds)
        if expanded is None:
            raise HydroError(
                'INVALID_INPUT',
                '步长 %s 无法表达成 <N>h / <N>d，无法把目标单位 %s 补成群速率；'
                '请改用带周期的目标单位（如 mm/d）。' % (interval['interval'], target_unit),
                {'field': 'targetUnit', 'interval': interval['interval'],
                 'hint': '目标单位请写成 mm/d、mm/h 这类带周期的形式。'},
            )
        warnings.append('目标单位 %s 按 %s 步长展开为 %s。' % (target_unit, interval['interval'], expanded))
        target_unit = expanded
    return source_unit, target_unit, warnings


def _load_area(area_spec, root, allow_outside, max_bytes, samples):
    """读取/校验面积（R4）：常数、单值序列、或与输入等长的逐时步序列。"""
    if area_spec is None:
        raise HydroError(
            'INVALID_INPUT',
            '跨量纲换算缺少 area（流域面积）：体积流量与径流深之间必须知道面积。',
            {
                'field': 'area',
                'hint': '传 area:1000（单位由 areaUnit 决定，默认 km^2），'
                        '或传 area:{path:"area.csv", column:"area"} 给逐时步面积。',
            },
        )

    if isinstance(area_spec, bool):
        raise HydroError('INVALID_INPUT', 'area 必须是数字或 DataSpec。', {'field': 'area'})
    if isinstance(area_spec, (int, float)):
        value = float(area_spec)
        if not _is_finite(value) or value <= 0:
            raise HydroError(
                'INVALID_INPUT',
                'area 必须是正的有限数，收到 %r。' % (area_spec,),
                {'field': 'area'},
            )
        return [value]

    if not isinstance(area_spec, dict):
        raise HydroError('INVALID_INPUT', 'area 必须是数字或 DataSpec。', {'field': 'area'})

    _times, area_values = load_series(area_spec, root, allow_outside, max_bytes)
    finite = [value for value in area_values if _is_finite(value)]
    if not finite:
        raise HydroError('INVALID_INPUT', 'area 序列全部缺测，无法用于换算。', {'field': 'area'})
    if any(value <= 0 for value in finite):
        raise HydroError('INVALID_INPUT', 'area 的每个值都必须 > 0（面积）。', {'field': 'area'})

    if len(finite) == 1:
        return [finite[0]]
    if len(area_values) == samples:
        return list(area_values)
    raise HydroError(
        'INVALID_INPUT',
        'area 有 %d 个值，与输入的 %d 行不匹配；面积要么是单个常数，要么与输入逐行等长。'
        % (len(area_values), samples),
        {
            'field': 'area',
            'areaSamples': len(area_values),
            'inputSamples': samples,
            'hint': '给单个常数面积，或给与输入等长的逐时步面积；不做均值等静默降级。',
        },
    )


def _write_series_csv(output_dir, times, converted):
    """把换算结果写进 staging 目录，返回信封里的 ``artifacts`` 条目。"""
    try:
        os.makedirs(output_dir, exist_ok=True)
    except OSError as error:
        raise HydroError(
            'INTERNAL',
            '无法创建产物目录 %s：%s。' % (output_dir, error),
            {'hint': '检查产物库（$DSH_HOME/data/hydrosystem）是否可写。'},
            exit_code=1,
        )

    path = os.path.join(output_dir, 'series.csv')
    has_time = times is not None
    lines = ['time,value' if has_time else 'value']
    for index, value in enumerate(converted):
        text = 'nan' if not _is_finite(value) else repr(float(value))
        if has_time:
            stamp = _text(times[index]) if index < len(times) else ''
            lines.append('%s,%s' % (stamp, text))
        else:
            lines.append(text)
    payload = '\n'.join(lines) + '\n'
    try:
        with open(path, 'w', encoding='utf-8', newline='') as handle:
            handle.write(payload)
    except OSError as error:
        raise HydroError(
            'INTERNAL',
            '无法写入 %s：%s。' % (path, error),
            {'hint': '检查产物库是否可写。'},
            exit_code=1,
        )
    return {
        'name': 'series.csv',
        'path': path,
        'kind': 'csv',
        'bytes': os.path.getsize(path),
    }


# ----------------------------------------------------------------------
# 小工具
# ----------------------------------------------------------------------


def _require_unit(raw, field):
    """单位字符串归一；不认识 → UNIT_MISMATCH（specs/09 R1）。"""
    canonical = normalize_unit(raw)
    if canonical is not None:
        return canonical
    raise HydroError(
        'UNIT_MISMATCH',
        '%s 的单位 %r 不受支持；支持 %s（以及 mm/<N>h、mm/<N>d 与常见别名）。'
        % (field, raw, ' / '.join(SUPPORTED_UNITS)),
        {
            'field': field,
            'unit': raw,
            'supported': list(SUPPORTED_UNITS),
            'hint': '注意 mm（绝对深度）与 mm/d（深度速率）不是同一单位。',
        },
    )


def _normalize_max_inline(raw):
    """maxInlineSamples 归一：正数才采用。"""
    if raw is None or isinstance(raw, bool):
        return DEFAULT_MAX_INLINE_SAMPLES
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_MAX_INLINE_SAMPLES
    return value if value > 0 else DEFAULT_MAX_INLINE_SAMPLES


def _require_string(value, field):
    """取非空字符串，否则 INVALID_INPUT。"""
    if not isinstance(value, str) or value.strip() == '':
        raise HydroError('INVALID_INPUT', '%s 必须是非空字符串。' % field, {'field': field})
    return value.strip()


def _optional_text(value):
    """可选字符串：非字符串/空值一律归一为 ``''``。"""
    if not isinstance(value, str):
        return ''
    return value.strip()


def _text(value):
    """单元格转字符串。"""
    if value is None:
        return ''
    return str(value).strip()


def _is_number(value):
    """是否为数字（bool 不算）。"""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is_finite(value):
    """有限数判定。"""
    try:
        return math.isfinite(float(value))
    except (TypeError, ValueError):
        return False


def _cell_to_value(cell, label):
    """单元格转浮点数：空值 → NaN（缺测），非数字文本 → DATA_PARSING_FAILED。"""
    if cell is None:
        return float('nan')
    if _is_number(cell):
        return float(cell)
    text = str(cell).strip()
    if text == '':
        return float('nan')
    try:
        return float(text)
    except ValueError:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '%s 不是数字：%r。' % (label, cell),
            {'value': str(cell),
             'hint': '数值列里出现文本；检查列名是否指错，或先用 hydro_inspect 体检。'},
        )


def _index_of(names, target):
    """在表头里找列名下标；找不到 → DATA_PARSING_FAILED。"""
    for index, name in enumerate(names):
        if name == target:
            return index
    raise HydroError(
        'DATA_PARSING_FAILED',
        '表头中不存在列 %r（可用列：%s）。' % (target, '、'.join(names) or '（空）'),
        {'column': target, 'available': list(names)},
    )


def _detect_time_column(names, exclude=None):
    """按列名启发式识别时间列；返回下标或 ``None``。"""
    for index, name in enumerate(names):
        if exclude is not None and index == exclude:
            continue
        lowered = _text(name).lower()
        if lowered == '':
            continue
        if lowered in TIME_COLUMN_HINTS:
            return index
        for hint in ('time', 'date', '日期', '时间'):
            if hint in lowered:
                return index
    return None


if __name__ == '__main__':
    raise SystemExit(main())
