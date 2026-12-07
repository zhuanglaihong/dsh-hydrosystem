#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydroutils / inspect —— 输入数据体检（specs/06）。

信封协议（specs/01-envelope §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：以 ``argv[1]`` 接收一个 JSON 文件路径，内容形如::

    {"schemaVersion": 1,
     "operation": "inspect",
     "params": {"input": {"path": "/abs/q.csv", "column": "q"},
                "format": "auto",
                "timeColumn": "date",
                "valueColumns": ["q"],
                "delimiter": ",",
                "unit": "mm/d",
                "workspaceRoot": "/abs/session-workdir",
                "allowDataOutsideWorkspace": false,
                "maxInputBytes": 268435456},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**，不得夹杂任何其它输出::

    成功 {"ok": true, "schemaVersion": 1,
          "data": {"rows": 1826,
                   "timeRange": {"start": "2018-01-01", "end": "2022-12-31"},
                   "interval": "1d",
                   "columns": [{"name": "q", "type": "number", "missingPct": 0.55,
                                "min": 0.0, "max": 412.7}],
                   "anomalies": [], "warnings": []},
          "artifacts": [], "warnings": []}
    失败 {"ok": false, "error": {"code": "DATA_PARSING_FAILED", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入或参数错误 / ``1`` 执行失败。
诊断：日志、警告一律写 **stderr**；stdout 必须保持干净。

设计约束（specs/06 §3.1）
========================
1. **只读**：本操作不落产物（``artifacts`` 恒为空），不写 ``artifactDir``，不改输入文件。
2. 顶层只用标准库（json/math/os/re/sys/datetime/csv/io）；**numpy 仅在读 ``.npz``
   时惰性 import**，``hydroutils`` **仅在步长探测时惰性 import 且失败即降级**。
   因此本文件可以在系统 python3.9（无 hydroutils、无 numpy）下直接跑单测。
3. 语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``。
4. 缺测/编码/字段数/路径边界规则与 ``diagnose.py`` **完全一致**（specs/07 R7/R15–R18）：
   之所以没有共享模块，是因为脚本以 ``PYTHONSAFEPATH=1`` 运行（``sys.path[0]`` 不含
   脚本目录，见 specs/README「脚本命名硬约束」），跨脚本 import 不可靠。

独立手工调试：``<venv>/bin/python inspect_data.py request.json``
"""

import json
import math
import os
import re
import sys
from datetime import datetime, timezone

# 支持的格式（specs/06 §2.1）；与 JS 侧 `inspect.logic.js` 的 SUPPORTED_FORMATS 一致。
SUPPORTED_FORMATS = ['auto', 'csv', 'json', 'npz']

# 支持的文件扩展名（format=auto 时按它推断）。
SUPPORTED_EXTENSIONS = ('.csv', '.json', '.npz')

# anomaly 词表（specs/06 §2.3），顺序即输出顺序；必须与 JS 侧 ANOMALY_CODES 完全相同。
ANOMALY_ORDER = [
    'EMPTY_TIMESTAMP',
    'UNPARSEABLE_TIME_COLUMN',
    'NON_MONOTONIC_TIME',
    'DUPLICATE_TIMESTAMPS',
    'IRREGULAR_INTERVAL',
    'CONSTANT_COLUMN',
    'ALL_MISSING_COLUMN',
    'UNPARSEABLE_CELLS',
    'SUSPECT_SENTINEL',
    'NEGATIVE_VALUES',
    'EXTREME_VALUES',
    'RAGGED_ROWS',
    'COLUMN_LENGTH_MISMATCH',
]

# 列类型枚举（specs/06 §2.4）。
COLUMN_TYPES = ('number', 'time', 'string')

# 时间列名的自动识别提示词。
TIME_COLUMN_HINTS = (
    'time', 'date', 'datetime', 'date_time', 'timestamp', 'day', 'ts',
    'unix_time', 'epoch',
    '日期', '时间', '时间戳', '观测时间',
)

# 极端值判定所需的最小样本数（specs/06 R11）：少于它时 p99.9 没有实际意义。
EXTREME_MIN_SAMPLES = 1000

# 分位数（nearest-rank）：p99.9 / p0.1
EXTREME_UPPER_QUANTILE = 0.999
EXTREME_LOWER_QUANTILE = 0.001

# 每个 anomaly 最多带几个示例（避免把输出撑爆）。
MAX_EXAMPLES = 5

# `columns` 默认最多返回多少列（specs/02 maxInspectColumns；D4）。
DEFAULT_MAX_INSPECT_COLUMNS = 500

# 常见 nodata 哨兵值（W5）：只提示，绝不改统计——真实值也可能是这些数。
SENTINEL_VALUES = (-9999.0, 9999.0, -999.0, -32768.0, 32768.0)

# 日/月都可解释的非 ISO 日期（如 03/01/2020）：只告警，不按某种顺序猜。
_AMBIGUOUS_DATE_RE = re.compile(r'^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$')

# Unix 时间戳：10 位秒 / 13 位毫秒（W2）。
_EPOCH_SECONDS_RE = re.compile(r'^\d{10}$')
_EPOCH_MILLIS_RE = re.compile(r'^\d{13}$')

# 输入文件大小上限（默认 256 MiB，specs/06 §5）。
DEFAULT_MAX_INPUT_BYTES = 268435456

# 判定为「输入/参数错误」的错误码，统一退出码 2（specs/01 §3.2 R9）。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

# 信封协议版本（specs/01 §2）。
ENVELOPE_SCHEMA_VERSION = 1

# 时间戳形状：YYYY-MM-DD[ T]HH:MM[:SS[.fff]][Z] / YYYY/MM/DD …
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
    """输出失败信封（specs/01 §3.2 R8）。"""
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
        sys.stderr.write('inspect: ' + str(text) + '\n')
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - 诊断通道绝不影响结果
        pass


# ----------------------------------------------------------------------
# 时间解析与步长
# ----------------------------------------------------------------------


def parse_timestamp(text):
    """把时间文本解析成 ``datetime``；解析不了返回 ``None``（不抛错）。

    支持 ``YYYY-MM-DD``、``YYYY-MM-DD HH:MM[:SS]``、``YYYY-MM-DDTHH:MM[:SS][Z]``、
    ``YYYY/MM/DD …``。解析不了的时间**不参与**步长判断与 timeRange（specs/06 R10），
    但会让体检写一条 warning 披露个数。

    Args:
        text: 原始时间文本。

    Returns:
        datetime.datetime or None
    """
    if text is None:
        return None
    value = str(text).strip()
    if value == '':
        return None
    # W2：Unix 时间戳（10 位秒 / 13 位毫秒）是现实里最常见的"时间列"，
    # 直接支持比让用户先转字符串更有用。统一按 UTC 解析，避免依赖本机时区。
    if _EPOCH_SECONDS_RE.match(value) or _EPOCH_MILLIS_RE.match(value):
        seconds = float(value) if _EPOCH_SECONDS_RE.match(value) else float(value) / 1000.0
        try:
            return datetime.fromtimestamp(seconds, timezone.utc).replace(tzinfo=None)
        except (OverflowError, OSError, ValueError):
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
        # 2020-13-45 这类"像时间但不是"的值：按不可解析处理
        return None


def format_seconds(seconds):
    """把秒数格式化成 ``<N>d`` / ``<N>h`` / ``<N>m`` / ``<N>s``（能整除时用大单位）。"""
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
    """探测时间步长（specs/06 R12）：优先上游，失败/非法则内置实现。

    口径：**最常见**的**正**间隔（不是平均、不是最小）。负间隔属于时间倒退，
    由 ``NON_MONOTONIC_TIME`` 单独报，不参与步长统计。

    Args:
        times: 原始时间文本列表（可以含空值/不可解析值，会被跳过）。
        interval_fn: 可注入的探测函数（测试用）；缺省走
            :func:`_resolve_interval_fn`（惰性 import hydroutils）。

    Returns:
        dict or None: ``{'interval': '1d', 'seconds': 86400, 'source': 'builtin',
        'irregular': 0}``；少于 2 个可解析时间时返回 ``None``。
    """
    valid = [(index, parse_timestamp(text)) for index, text in enumerate(times)]
    valid = [(index, stamp) for index, stamp in valid if stamp is not None]
    warnings_source = []
    if len(valid) < 2:
        return None

    fn = interval_fn if interval_fn is not None else _resolve_interval_fn()
    if fn is not None:
        try:
            raw = fn([_text(times[index]) for index, _stamp in valid])
            seconds = _interval_seconds(raw)
        except Exception as error:  # noqa: BLE001 - 上游异常一律降级
            seconds = None
            warnings_source.append('上游 detect_time_interval 失败（%s）' % error)
        if seconds is not None:
            diffs = _positive_diffs([stamp for _index, stamp in valid])
            irregular = _count_irregular(diffs, seconds)
            return {
                'interval': format_seconds(seconds),
                'seconds': seconds,
                'source': 'upstream',
                'irregular': irregular,
                'fallback': warnings_source,
            }
        if not warnings_source:
            warnings_source.append('上游 detect_time_interval 返回了非法值（%r）' % (raw,))
    else:
        warnings_source.append('未安装 hydroutils，无法使用上游 detect_time_interval')

    # 内置实现：相邻正差分的众数
    diffs = _positive_diffs([stamp for _index, stamp in valid])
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
    return {
        'interval': format_seconds(best),
        'seconds': best,
        'source': 'builtin',
        'irregular': _count_irregular(diffs, best),
        'fallback': warnings_source,
    }


def _interval_seconds(raw):
    """把上游返回的 ``'1d'`` / ``'3h'`` 解析成秒；非法返回 ``None``。"""
    if not isinstance(raw, str):
        return None
    match = re.match(r'^(\d+)([hd])$', raw.strip())
    if match is None:
        return None
    count = int(match.group(1))
    if count <= 0:
        # '0h' 是上游对半小时数据的真实返回（四舍五入），此时必须降级
        return None
    return count * 86400 if match.group(2) == 'd' else count * 3600


def _positive_diffs(stamps):
    """相邻时间戳的正间隔（秒）列表。"""
    diffs = []
    for index in range(1, len(stamps)):
        diff = (stamps[index] - stamps[index - 1]).total_seconds()
        if diff > 0:
            diffs.append(int(diff))
    return diffs


def _count_irregular(diffs, mode_seconds):
    """与最常见间隔不同的正间隔个数。"""
    return sum(1 for diff in diffs if diff != mode_seconds)


def _resolve_interval_fn():
    """惰性导入上游探测器；不可用时返回 ``None``（由内置实现兜底）。"""
    try:
        from hydroutils.hydro_units import detect_time_interval
    except Exception:  # noqa: BLE001 - 缺包/缺依赖都属于"不可用"
        return None
    return detect_time_interval


# ----------------------------------------------------------------------
# 数据加载
# ----------------------------------------------------------------------


def load_table(spec, fmt, delimiter=None, root=None, allow_outside=False, max_bytes=None):
    """按格式把输入读成"列式表"，供体检使用。

    Args:
        spec: DataSpec（``path`` 与 ``inline`` 二选一，可带 ``column``）。
        fmt: 解析后的格式（``csv`` / ``json`` / ``npz``）；``inline`` 时为 ``None``。
        delimiter: CSV 分隔符（``None`` 表示自动探测）。
        root: 会话工作目录（相对路径的基准 + 边界校验的根）。
        allow_outside: 是否允许绝对路径落在 ``root`` 之外。
        max_bytes: 输入文件大小上限。

    Returns:
        dict: ``{'names': [列名…],
                  'columns': [[单元格…]…],
                  'rows': 数据行数,
                  'ragged': {'count': n, 'examples': [行号…]},
                  'lengthMismatch': {'count': n, 'columnNames': [列名…]}}``

        单元格保留原始值（CSV 是字符串，JSON/NPZ 是原生值）；缺测由体检阶段统一判定。

    Raises:
        HydroError: 形状错（INVALID_INPUT）、路径越界（INVALID_INPUT）、
            读取/解析失败（DATA_PARSING_FAILED）。
    """
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', 'DataSpec 必须是对象，收到 %r。' % (spec,))

    inline = spec.get('inline')
    path = spec.get('path')
    if inline is not None and path is not None:
        raise HydroError('INVALID_INPUT', 'DataSpec 的 path 与 inline 只能二选一。')
    if inline is not None:
        return _load_inline_table(spec)

    if path is None:
        raise HydroError('INVALID_INPUT', 'DataSpec 需要 path 或 inline 之一。')
    if not isinstance(path, str) or path.strip() == '':
        raise HydroError('INVALID_INPUT', 'path 必须是非空字符串。')

    resolved = _resolve_path(path.strip(), root, allow_outside)
    # W10：目录当文件时，报"指向的是目录"而不是"（无扩展名）不受支持"——
    # 后者会让用户以为是自己文件格式的问题，完全看不出真实原因。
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
    if fmt in (None, '', 'auto'):
        if extension not in SUPPORTED_EXTENSIONS:
            raise HydroError(
                'INVALID_INPUT',
                '不支持的文件类型 %r；只支持 %s，或显式传 format 指定真实格式。'
                % (extension or '（无扩展名）', ' / '.join(SUPPORTED_EXTENSIONS)),
                {'supported': list(SUPPORTED_EXTENSIONS), 'path': path},
            )
        fmt = extension[1:]
    if fmt not in SUPPORTED_FORMATS:
        raise HydroError(
            'INVALID_INPUT',
            'format 必须是 %s 之一，收到 %r。' % (' / '.join(SUPPORTED_FORMATS), fmt),
            {'allowed': list(SUPPORTED_FORMATS)},
        )

    _assert_file_size(resolved, max_bytes)
    if fmt == 'csv':
        return _read_csv_table(resolved, delimiter)
    if fmt == 'json':
        return _read_json_table(resolved, spec)
    return _read_npz_table(resolved, spec)


def _load_inline_table(spec):
    """内联数组：只有一列数值，没有时间轴。"""
    raw = spec.get('inline')
    if not isinstance(raw, list):
        raise HydroError('INVALID_INPUT', 'inline 必须是数字数组。')
    values = []
    for index, item in enumerate(raw):
        if item is None:
            # JSON null 表示缺测（与文件里的空单元格等价）
            values.append(float('nan'))
            continue
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise HydroError(
                'INVALID_INPUT',
                'inline 第 %d 个元素不是数字：%r。' % (index, item),
            )
        values.append(float(item))
    name = _optional_text(spec.get('column')) or 'value'
    return _empty_table([name], [values], len(values))


def _empty_table(names, columns, rows):
    """组装统一的表结构（ragged/lengthMismatch 默认空）。"""
    return {
        'names': list(names),
        'columns': list(columns),
        'rows': int(rows),
        'ragged': {'count': 0, 'examples': []},
        'lengthMismatch': {'count': 0, 'columnNames': []},
    }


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
    """把 ``path`` 解析为绝对路径并校验边界（specs/06 R8，与 specs/07 R15 同规则）。"""
    if root is None or str(root).strip() == '':
        if os.path.isabs(path):
            return os.path.realpath(path)
        raise HydroError(
            'INVALID_INPUT',
            '无法解析相对路径 %r：请求未提供 workspaceRoot（会话工作目录）。' % path,
            {
                'path': path,
                'hint': '由调用方（JS 工具层）从 workingDirectory 服务取得工作目录后随请求下发。',
            },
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
    """输入文件大小闸：超限 → DATA_PARSING_FAILED + 切片/降采样提示。"""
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
        {
            'path': path,
            'bytes': int(size),
            'maxInputBytes': int(limit),
            'hint': '先切片/降采样，或调高 config.maxInputBytes 后重试。',
        },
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
            {
                'path': path,
                'encoding': 'utf-8',
                'hint': 'Excel 默认导出 GBK/GB18030；另存为 UTF-8 编码后重试。',
            },
        )
    except OSError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法读取 %s %s：%s。' % (what, path, error),
            {'path': path},
        )


def _read_csv_table(path, delimiter=None):
    """CSV → 列式表（specs/06 R7/R13）。

    - 表头 = 第一行；数据行字段数**多于**表头 → ``DATA_PARSING_FAILED``（千分位逗号）；
    - 字段数**少于**表头 → 缺的单元格按空值计，并记 ``RAGGED_ROWS``；
    - 分隔符缺省时按表头行自动探测 ``,`` ``;`` ``\\t`` ``|``。
    """
    import csv
    import io

    text = _read_text(path, 'CSV')
    if text.strip() == '':
        raise HydroError('DATA_PARSING_FAILED', 'CSV 为空：%s。' % path, {'path': path})

    separator = _resolve_delimiter(text, delimiter, path)
    rows = [list(row) for row in csv.reader(io.StringIO(text), delimiter=separator)]
    while rows and not any(_text(cell) != '' for cell in rows[-1]):
        rows.pop()
    if not rows:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 为空：%s。' % path, {'path': path})

    names = [_text(cell) for cell in rows[0]]
    if not any(name != '' for name in names):
        raise HydroError(
            'DATA_PARSING_FAILED',
            'CSV 表头为空：%s。' % path,
            {'path': path, 'hint': '第一行必须是列名；无表头数据请先补一行列名。'},
        )

    width = len(names)
    data_rows = rows[1:]
    columns = [[] for _ in names]
    ragged_examples = []
    for offset, row in enumerate(data_rows):
        if len(row) > width:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'CSV 第 %d 行有 %d 个字段，多于表头的 %d 列（内容：%s）；'
                '常见原因是数字里的千分位逗号没有加引号（如 1,234）。'
                % (offset + 1, len(row), width, '、'.join(_text(cell) for cell in row)),
                {
                    'row': offset + 1,
                    'fields': len(row),
                    'headerColumns': width,
                    'hint': '把 1,234 写成 1234 或加引号 "1,234"。',
                },
            )
        if len(row) < width and len(ragged_examples) < MAX_EXAMPLES:
            ragged_examples.append(str(offset + 1))
        for index in range(width):
            columns[index].append(row[index] if index < len(row) else '')

    table = _empty_table(names, columns, len(data_rows))
    ragged_count = sum(1 for row in data_rows if len(row) < width)
    table['ragged'] = {'count': ragged_count, 'examples': ragged_examples}
    return table


def _resolve_delimiter(text, delimiter, path):
    """确定 CSV 分隔符：显式优先（``\\t`` 解成 tab），否则按表头行多数票。"""
    import csv

    if delimiter is not None:
        value = '\t' if delimiter == '\\t' else delimiter
        if not isinstance(value, str) or len(value) != 1:
            raise HydroError(
                'INVALID_INPUT',
                'delimiter 必须是单个字符（制表符可写 "\\\\t"），收到 %r。' % (delimiter,),
                {'field': 'delimiter'},
            )
        return value

    first_line = ''
    for line in text.splitlines():
        if line.strip() != '':
            first_line = line
            break
    if first_line == '':
        return ','

    try:
        dialect = csv.Sniffer().sniff(first_line, delimiters=',;\t|')
        return dialect.delimiter
    except Exception:  # noqa: BLE001 - Sniffer 失败是常态，退回逗号
        counts = {candidate: first_line.count(candidate) for candidate in (',', ';', '\t', '|')}
        best = max(counts, key=lambda item: counts[item])
        return best if counts[best] > 0 else ','


def _read_json_table(path, spec):
    """JSON → 列式表（specs/06 R14）。

    支持 ``{列名: 数组}``、纯数字数组、``[{列名: 值}, …]``；各列长度不一致时记
    ``COLUMN_LENGTH_MISMATCH`` 并按最长列对齐（短列缺的行按缺测计）。
    """
    raw = _read_text(path, 'JSON')
    try:
        data = json.loads(raw)
    except ValueError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解析 JSON %s：%s。' % (path, error),
            {'path': path, 'hint': '确认文件是合法 JSON；Excel 导出的 CSV 不是 JSON。'},
        )

    if isinstance(data, dict):
        names = [str(key) for key in data.keys()]
        if not names:
            raise HydroError('DATA_PARSING_FAILED', 'JSON 对象为空：%s。' % path, {'path': path})
        columns = []
        for name in names:
            series = data[name]
            if not isinstance(series, list):
                raise HydroError(
                    'DATA_PARSING_FAILED',
                    'JSON 键 %r 的值不是数组（收到 %s）。' % (name, type(series).__name__),
                    {'key': name},
                )
            columns.append(list(series))
        return _table_from_columns(names, columns)

    if isinstance(data, list):
        if len(data) == 0:
            raise HydroError('DATA_PARSING_FAILED', 'JSON 数组为空：%s。' % path, {'path': path})
        if any(isinstance(item, dict) for item in data):
            return _table_from_records(data, spec, path)
        name = _optional_text(spec.get('column')) or 'value'
        return _empty_table([name], [list(data)], len(data))

    raise HydroError(
        'DATA_PARSING_FAILED',
        'JSON 顶层必须是数组或对象，收到 %s。' % type(data).__name__,
        {'path': path},
    )


def _table_from_columns(names, columns):
    """由等价的列数组构造表，并算出列长不一致的情况。"""
    lengths = [len(column) for column in columns]
    rows = max(lengths) if lengths else 0
    mismatch_count = sum(rows - length for length in lengths)
    mismatch_names = [name for name, length in zip(names, lengths) if length != rows]
    table = _empty_table(names, columns, rows)
    table['lengthMismatch'] = {
        'count': mismatch_count,
        'columnNames': mismatch_names,
    }
    return table


def _table_from_records(records, spec, path):
    """``[{列名: 值}, …]``：需要 ``column`` 指明数值列（specs/06 R14）。"""
    column = _optional_text(spec.get('column'))
    first = records[0]
    if not isinstance(first, dict):
        raise HydroError('DATA_PARSING_FAILED', 'JSON 数组第 1 项不是对象。', {'path': path})
    if column == '':
        raise HydroError(
            'INVALID_INPUT',
            'JSON 数组的元素是对象，必须用 column 指定要体检的键名。',
            {
                'available': [str(key) for key in first.keys()],
                'hint': '传 input:{path:…, column:"q"}；或把数据存成 {列名: 数组}。',
            },
        )
    if column not in first:
        raise HydroError(
            'DATA_PARSING_FAILED',
            'JSON 数组的元素里不存在键 %r（可用键：%s）。'
            % (column, '、'.join(str(key) for key in first.keys())),
            {'column': column, 'available': [str(key) for key in first.keys()]},
        )
    names = [str(key) for key in first.keys()]
    columns = []
    for name in names:
        columns.append([record.get(name) if isinstance(record, dict) else None for record in records])
    return _table_from_columns(names, columns)


def _read_npz_table(path, spec):
    """``.npz`` → 列式表：numpy **只在这里惰性 import**。"""
    try:
        import numpy
    except Exception as error:  # noqa: BLE001 - 解释器缺 numpy 属于环境问题
        raise HydroError(
            'ENV_NOT_READY',
            '读取 .npz 需要 numpy，但当前解释器无法 import numpy：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境，或改用 .csv/.json。'},
            exit_code=1,
        )

    try:
        with numpy.load(path, allow_pickle=False) as archive:
            files = list(archive.files)
            if not files:
                raise HydroError('DATA_PARSING_FAILED', 'npz 里没有任何数组：%s。' % path, {'path': path})
            names = list(files)
            columns = []
            for name in names:
                array = numpy.asarray(archive[name])
                if array.ndim > 1:
                    raise HydroError(
                        'DATA_PARSING_FAILED',
                        'npz 数组 %r 是 %d 维，体检只支持一维序列。' % (name, array.ndim),
                        {'array': name, 'ndim': int(array.ndim)},
                    )
                columns.append(array.ravel().tolist())
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - numpy 的异常类型随版本变化
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法读取 npz %s：%s。' % (path, error),
            {'path': path},
        )
    return _table_from_columns(names, columns)


# ----------------------------------------------------------------------
# 体检
# ----------------------------------------------------------------------


def inspect_table(table, params, interval_fn=None):
    """对列式表做体检，返回 ``{'data', 'warnings'}``（specs/06 §2.2）。

    本轮（D3/D4/W5）的三条硬约束：

    1. **没有有限值的数值列不得伪造 0**：``min``/``max`` 给 ``None``（或缺键），
       并报 ``ALL_MISSING_COLUMN`` + warning；
    2. **列数上限**：``columns`` 只返回前 ``maxColumns``（默认 500）列，并用
       ``columnsTotal``/``columnsTruncated`` 显式声明；
    3. **warnings 按 code 聚合**：逐列一条 warning 在 10 万列宽表上会刷屏。
    """
    names = table['names']
    columns = table['columns']
    rows = table['rows']
    warnings = []
    # code -> {'columns': [...], 'total': int, 'examples': [...]}
    groups = {}

    _assert_unique_names(names)
    time_index = _resolve_time_index(names, params)
    requested_values = _resolve_value_indices(names, params)
    unit = _effective_unit(params)
    types = [_column_type(index, column, time_index, names[index])
             for index, column in enumerate(columns)]
    _assert_value_columns_are_numeric(names, types, requested_values)
    # 未指定 valueColumns 时，负值/极端值/常量只在"自动识别出的数值列"上判（§2.4）
    value_indices = requested_values
    if value_indices is None:
        value_indices = set(index for index, kind in enumerate(types) if kind == 'number')

    # 每行的位置标签：优先用时间列原文（用户要的是「哪一天」），没有时间列就退化成行号。
    # 异常只报计数时用户无法定位，这一列标签就是为「例如 1972-03-19=412.3」准备的。
    row_labels = _row_labels(columns[time_index] if time_index is not None else None, rows)

    profile_columns = []
    column_anomalies = []
    for index, name in enumerate(names):
        cells = _pad_cells(columns[index], rows)
        finite = _finite_values(cells) if types[index] == 'number' else []
        # 数值列的缺测 = 非有限/空；其它列（time/string）只数空单元格
        missing = (rows - len(finite)) if types[index] == 'number' else _missing_count(cells)
        missing_pct = round(missing * 100.0 / rows, 2) if rows > 0 else 0.0

        profile = {
            'name': name,
            'type': types[index],
            'missingPct': missing_pct,
        }
        # min/max 只对数值列下发；没有有限值时**只能是 None**（绝不能是 0——
        # 0 会被读成"零流量站点"，用户实测的 P1）。time/string 列干脆不带这两个键。
        if types[index] == 'number':
            profile['min'] = min(finite) if finite else None
            profile['max'] = max(finite) if finite else None
        if unit != '' and types[index] == 'number' and index in value_indices:
            profile['unit'] = unit
        profile_columns.append(profile)

        if index in value_indices and types[index] == 'number':
            column_anomalies.extend(_column_anomalies(name, finite, rows, cells, groups, row_labels))

    # rows=0（只有表头）：任何列都没有可解析数值，必须显式说明，否则用户只看到
    # rows:0 与 min:null 会读成"零流量站点"（用户实测的 D3）。
    if rows == 0:
        warnings.append(
            '文件只有表头、没有数据行（rows=0）：所有列都没有可解析数值，min/max 已省略；'
            '请确认数据是否被截断。'
        )
        column_anomalies.append({
            'code': 'ALL_MISSING_COLUMN',
            'count': 0,
            'message': '文件只有表头（rows=0）：没有任何数据行，所有列都没有可解析数值。',
        })

    time_anomalies, time_range, interval_info = _time_report(
        columns[time_index] if time_index is not None else None,
        rows,
        warnings,
        interval_fn,
    )
    if time_index is None:
        warnings.append('未识别到时间列：已跳过时间轴体检（步长/单调性/重复时间戳）。'
                        '可以用 timeColumn 指定时间列。')

    warnings.extend(_render_warning_groups(groups))

    # D4：只返回前 maxColumns 列，并显式声明；列级 anomaly 同样只保留这些列。
    max_columns = _normalize_max_columns(params.get('maxColumns'))
    columns_total = len(profile_columns)
    columns_truncated = columns_total > max_columns
    if columns_truncated:
        profile_columns = profile_columns[:max_columns]
        kept = set(item['name'] for item in profile_columns)
        column_anomalies = [
            anomaly for anomaly in column_anomalies
            if 'column' not in anomaly or anomaly.get('column') in kept
        ]

    anomalies = _assemble_anomalies(
        time_anomalies,
        column_anomalies,
        table['ragged'],
        table['lengthMismatch'],
        warnings,
    )

    data = {
        'rows': int(rows),
        'timeRange': time_range,
        'interval': interval_info['interval'] if interval_info is not None else None,
        'columnsTotal': int(columns_total),
        'columnsTruncated': bool(columns_truncated),
        'columns': profile_columns,
        'anomalies': anomalies,
    }
    return {'data': data, 'warnings': warnings}


def _normalize_max_columns(raw):
    """``maxColumns`` 归一：正整数才采用，否则回落 500（0 会截成"零列"）。"""
    if raw is None or isinstance(raw, bool):
        return DEFAULT_MAX_INSPECT_COLUMNS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_MAX_INSPECT_COLUMNS
    return value if value >= 1 else DEFAULT_MAX_INSPECT_COLUMNS


def _group_record(groups, code, column=None, total=1, examples=None):
    """把一条"同类问题"记进聚合桶（D4：同类 warning 只出一条）。"""
    entry = groups.setdefault(code, {'columns': [], 'total': 0, 'examples': []})
    if column is not None and column not in entry['columns']:
        entry['columns'].append(column)
    entry['total'] += int(total)
    for value in examples or []:
        text = str(value)
        if text not in entry['examples'] and len(entry['examples']) < MAX_EXAMPLES:
            entry['examples'].append(text)
    return entry


def _render_warning_groups(groups):
    """把聚合桶渲染成"一条一条"的用户可读 warning。

    单列时保留精确文案（列名 + 示例）；多列时给"共 N 列 + 前几个列名"，
    既不刷屏也不丢信息。
    """
    rendered = []
    for code in ('UNPARSEABLE_CELLS', 'ALL_MISSING_COLUMN', 'SUSPECT_SENTINEL',
                 'EXTREME_VALUES', 'EXTREME_VALUES_DEGENERATE'):
        entry = groups.get(code)
        if not entry or entry['total'] <= 0:
            continue
        columns = entry['columns']
        examples = entry['examples']
        if len(columns) == 1:
            name = repr(columns[0])
            if code == 'UNPARSEABLE_CELLS':
                rendered.append(
                    '列 %s 有 %d 个无法解析的值（示例：%s），已按缺测处理并计入 missingPct。'
                    % (name, entry['total'], '、'.join(examples))
                )
            elif code == 'ALL_MISSING_COLUMN':
                rendered.append('列 %s 没有任何可解析数值（全部缺测），min/max 已省略。' % name)
            elif code == 'SUSPECT_SENTINEL':
                rendered.append(
                    '列 %s 命中疑似缺测哨兵值 %s（共 %d 个），未从统计中剔除，请确认是否应视为缺测。'
                    % (name, '、'.join(examples), entry['total'])
                )
            elif code == 'EXTREME_VALUES':
                rendered.append(
                    '列 %s 只有 %d 个有限值（< %d），p99.9/p0.1 没有实际意义，已跳过极端值检测。'
                    % (name, entry['total'], EXTREME_MIN_SAMPLES)
                )
            else:
                rendered.append(
                    '列 %s 的 p99.9/p0.1 与极值重合（不是真正的分位点），已跳过极端值检测。'
                    % name
                )
            continue

        shown = '、'.join(repr(item) for item in columns[:MAX_EXAMPLES])
        scope = '共 %d 列' % len(columns)
        if code == 'UNPARSEABLE_CELLS':
            rendered.append(
                '%s（%s）存在无法解析的值，共 %d 个（示例：%s），已按缺测处理并计入 missingPct。'
                % (scope, shown, entry['total'], '、'.join(examples))
            )
        elif code == 'ALL_MISSING_COLUMN':
            rendered.append('%s（%s）没有任何可解析数值，min/max 已省略。' % (scope, shown))
        elif code == 'SUSPECT_SENTINEL':
            rendered.append(
                '%s（%s）命中疑似缺测哨兵值（示例：%s），共 %d 个；未从统计中剔除，请确认。'
                % (scope, shown, '、'.join(examples), entry['total'])
            )
        elif code == 'EXTREME_VALUES':
            rendered.append(
                '%s（%s）的有限值都少于 %d，p99.9/p0.1 没有实际意义，已跳过极端值检测。'
                % (scope, shown, EXTREME_MIN_SAMPLES)
            )
        else:
            rendered.append(
                '%s（%s）的 p99.9/p0.1 与极值重合（不是真正的分位点），已跳过极端值检测。'
                % (scope, shown)
            )
    return rendered


def _assert_unique_names(names):
    """重复列名 → INVALID_INPUT（specs/06 边界条款 B17）。

    同名两列时"按名字取列"必然有歧义：静默取第一列会让体检结论落到错的列上，
    还会让 ``valueColumns`` 的语义变成"碰运气"。宁可让用户先改名。
    """
    seen = {}
    duplicates = []
    for index, name in enumerate(names):
        text = _text(name)
        if text == '':
            continue
        if text in seen:
            if text not in duplicates:
                duplicates.append(text)
        else:
            seen[text] = index
    if duplicates:
        raise HydroError(
            'INVALID_INPUT',
            '列名重复：%s；请先把重复列改名（同名两列无法按名字稳定取列）。'
            % '、'.join(repr(name) for name in duplicates),
            {
                'field': 'input',
                'duplicates': duplicates,
                'columns': [_text(name) for name in names],
                'hint': '导出时给每列唯一表头（如 q_1 / q_2），或删掉重复列后重试。',
            },
        )


def _assert_value_columns_are_numeric(names, types, requested):
    """显式 ``valueColumns`` 指向非数值列 → INVALID_INPUT（边界条款 B18）。

    之前是静默忽略：用户以为"只看 q 列"，实际 q 不是数值列 → 没做任何数值体检，
    也没有任何提示。
    """
    if not requested:
        return
    offenders = []
    for index in sorted(requested):
        if index < len(types) and types[index] != 'number':
            offenders.append({'column': _text(names[index]), 'type': types[index]})
    if offenders:
        raise HydroError(
            'INVALID_INPUT',
            'valueColumns 只接受数值列，但这些列不是数值列：%s。'
            % '、'.join('%r(%s)' % (item['column'], item['type']) for item in offenders),
            {
                'field': 'valueColumns',
                'offending': offenders,
                'available': [_text(names[index]) for index, kind in enumerate(types) if kind == 'number'],
                'hint': '去掉这些列，或先把单元格清洗成数字（无法解析的非空值会让列降级为 string）。',
            },
        )


def _resolve_time_index(names, params):
    """确定时间列下标：显式 timeColumn 优先，其次按列名启发式。"""
    time_column = _optional_text(params.get('timeColumn'))
    spec = params.get('input') if isinstance(params.get('input'), dict) else {}
    if time_column == '':
        time_column = _optional_text(spec.get('timeColumn'))
    if time_column != '':
        return _index_of(names, time_column)
    return _detect_time_column(names)


def _resolve_value_indices(names, params):
    """确定"数值列"下标集合。

    Returns:
        set: 显式 ``valueColumns``（或兼容字段 ``column``）解析出的下标；
            **返回 ``None`` 表示"未指定"**——此时由 :func:`inspect_table` 按
            列类型自动取所有 ``number`` 列（specs/06 §2.4）。
    """
    raw = params.get('valueColumns')
    spec = params.get('input') if isinstance(params.get('input'), dict) else {}
    requested = None
    if isinstance(raw, (list, tuple)) and len(raw) > 0:
        requested = [_require_string(item, 'valueColumns') for item in raw]
    elif raw is not None:
        raise HydroError('INVALID_INPUT', 'valueColumns 必须是非空字符串数组。',
                         {'field': 'valueColumns'})
    else:
        column = _optional_text(spec.get('column'))
        if column != '':
            requested = [column]

    if requested is None:
        return None

    indices = []
    for name in requested:
        index = _index_of(names, name)
        if index not in indices:
            indices.append(index)
    return set(indices)


def _effective_unit(params):
    """生效单位：顶层 unit 优先，其次 input.unit；都没有返回空串。"""
    unit = _optional_text(params.get('unit'))
    if unit != '':
        return unit
    spec = params.get('input') if isinstance(params.get('input'), dict) else {}
    return _optional_text(spec.get('unit'))


#: 对象标识列（流域/站点 id）。这类列即使在 CSV 里是一串数字，也必须按文本读：
#: 真机事故（2026-12-03）——`hydro_series` 落下的 `basin` 列值是 `"01052500"`，
#: 体检把它当数字后报告成 `1052500`（前导零丢失，与真实 id 对不上），
#: 又因为单流域序列该列恒定而误报 `CONSTANT_COLUMN`。
#: 上游 xarray 里这些维度就是 object/字符串，插件这边不能悄悄改语义。
OBJECT_ID_COLUMNS = frozenset({
    'basin', 'basin_id', 'basinid', 'gage_id', 'gageid',
    'station', 'station_id', 'stationid', 'stcd', 'id', 'object_id',
})


def is_object_id_column(name):
    """列名是否是对象标识列（大小写不敏感）。"""
    return str(name).strip().lower() in OBJECT_ID_COLUMNS


def _column_type(index, cells, time_index, name=None):
    """列类型（specs/06 §2.4 + 边界条款 B16）：time > number > string。

    空单元格算缺测、不参与判定（否则整列空值会被判成 string，掩盖"全缺测列"）。

    **脏 token 不再一票否决**：数值列里混进一个 `"n/a"`/`"---"` 时，整列丢失
    数值语义（min/max/missingPct 全没了）是最糟的结果——那正是"需要体检"的列。
    判定规则：可解析的非空单元格不少于不可解析的 → 仍是 ``number``，
    脏单元格计入 ``UNPARSEABLE_CELLS`` 异常（见 :func:`_column_anomalies`）。
    """
    if time_index is not None and index == time_index:
        return 'time'
    if name is not None and is_object_id_column(name):
        return 'string'
    parseable = 0
    unparseable = 0
    for cell in cells:
        if _is_missing_cell(cell):
            continue
        if _to_float(cell) is None:
            unparseable += 1
        else:
            parseable += 1
    if parseable == 0:
        return 'number' if unparseable == 0 else 'string'
    return 'number' if parseable >= unparseable else 'string'


def _pad_cells(cells, rows):
    """把列补齐到 ``rows``（JSON 列长不一致时缺的行按空值计）。"""
    padded = list(cells)
    while len(padded) < rows:
        padded.append('')
    return padded


def _finite_values(cells):
    """单元格里的有限数值（缺测/`inf`/文本都跳过）。"""
    values = []
    for cell in cells:
        if _is_missing_cell(cell):
            continue
        value = _to_float(cell)
        if value is None or not math.isfinite(value):
            continue
        values.append(value)
    return values


def _missing_count(cells):
    """缺测单元格数（文本列只数空值）。"""
    return sum(1 for cell in cells if _is_missing_cell(cell))


def _row_labels(time_cells, rows):
    """每行的位置标签：时间列原文，缺失/不可解析时退化为「第 N 行」。"""
    labels = []
    for offset in range(rows):
        text = ''
        if time_cells is not None and offset < len(time_cells):
            text = _cell_text(time_cells[offset]).strip()
        labels.append(text if text != '' else '第 %d 行' % (offset + 1))
    return labels


def _located_examples(labels, positions, values):
    """把「第几个值」翻成「哪一行/哪一天 = 什么值」，最多 MAX_EXAMPLES 条。"""
    examples = []
    for position, value in zip(positions, values):
        if len(examples) >= MAX_EXAMPLES:
            break
        label = labels[position] if labels is not None and position < len(labels) else '第 %d 行' % (position + 1)
        examples.append('%s=%s' % (label, _format_value(value)))
    return examples


def _value_positions(cells):
    """与 ``_finite_values`` 同序的「值在列里的位置」，用来把异常指回具体行。"""
    positions = []
    for offset, cell in enumerate(cells):
        if _to_float(cell) is not None:
            positions.append(offset)
    return positions


def _column_anomalies(name, finite, rows, cells, groups, labels=None):
    """单列的异常：全缺测 / 常量 / 脏 token / 哨兵 / 负值 / 极端值（specs/06 §2.3）。

    warning 不在这里直接写：按 code 记进 ``groups``，由
    :func:`_render_warning_groups` 统一渲染（D4：同类只出一条）。
    """
    anomalies = []
    if rows > 0 and not finite:
        anomalies.append({
            'code': 'ALL_MISSING_COLUMN',
            'column': name,
            'count': int(rows),
            'message': '列 %r 全部缺测（%d 行）。' % (name, rows),
        })
        _group_record(groups, 'ALL_MISSING_COLUMN', column=name, total=rows)
        return anomalies

    dirty = [_cell_text(cell) for cell in cells
             if not _is_missing_cell(cell) and _to_float(cell) is None]
    if dirty:
        examples = [text for text in dirty[:MAX_EXAMPLES]]
        anomalies.append({
            'code': 'UNPARSEABLE_CELLS',
            'column': name,
            'count': len(dirty),
            'message': '列 %r 有 %d 个非空单元格无法解析成数字（已从 min/max 统计中排除，仍按缺测计入 missingPct）。'
                       % (name, len(dirty)),
            'examples': examples,
        })
        # 与 specs/07 R7 统一：无法解析即缺测。
        _group_record(groups, 'UNPARSEABLE_CELLS', column=name, total=len(dirty), examples=examples)

    if len(finite) >= 2 and min(finite) == max(finite) and not is_object_id_column(name):
        anomalies.append({
            'code': 'CONSTANT_COLUMN',
            'column': name,
            'count': int(rows),
            'message': '列 %r 的有限值全部等于 %r（常数列）。' % (name, finite[0]),
        })

    # W5：常见 nodata 哨兵只提示、不改统计（真实值也可能恰好是这些数）。
    positions = _value_positions(cells)
    sentinel_hits = [value for value in finite if value in SENTINEL_VALUES]
    sentinel_positions = [positions[k] for k, value in enumerate(finite) if value in SENTINEL_VALUES]
    if sentinel_hits:
        unique = []
        for value in sentinel_hits:
            text = _format_value(value)
            if text not in unique:
                unique.append(text)
        anomalies.append({
            'code': 'SUSPECT_SENTINEL',
            'column': name,
            'count': len(sentinel_hits),
            'message': '列 %r 有 %d 个疑似缺测哨兵值（%s）：统计未改动，请确认这些值是否应视为缺测。'
                       % (name, len(sentinel_hits), '、'.join(unique[:MAX_EXAMPLES])),
            'examples': _located_examples(labels, sentinel_positions, sentinel_hits),
        })
        _group_record(groups, 'SUSPECT_SENTINEL', column=name, total=len(sentinel_hits), examples=unique)

    negatives = [value for value in finite if value < 0]
    negative_positions = [positions[k] for k, value in enumerate(finite) if value < 0]
    if negatives:
        anomalies.append({
            'code': 'NEGATIVE_VALUES',
            'column': name,
            'count': len(negatives),
            'message': '列 %r 含 %d 个负值：径流/流量类序列通常非负，请确认正负号约定与单位。'
                       % (name, len(negatives)),
            'examples': _located_examples(labels, negative_positions, negatives),
        })

    extreme = _extreme_anomaly(name, finite, groups, labels, positions)
    if extreme is not None:
        anomalies.append(extreme)
    return anomalies


def _extreme_anomaly(name, finite, groups, labels=None, positions=None):
    """极端值判定（specs/06 R11）：nearest-rank 分位数 + 最小样本数闸。"""
    count = len(finite)
    if count == 0:
        return None
    if count < EXTREME_MIN_SAMPLES:
        _group_record(groups, 'EXTREME_VALUES', column=name, total=count)
        return None

    ordered = sorted(finite)
    low = _quantile(ordered, EXTREME_LOWER_QUANTILE)
    high = _quantile(ordered, EXTREME_UPPER_QUANTILE)
    # 两侧**各自**判断"分位数是否有实际意义"：上侧要 p99.9 < max，下侧要 p0.1 > min。
    # 只有一侧退化的数据（例如大量同值 + 少数尖峰）仍然值得报出另一侧。
    upper_meaningful = high < ordered[-1]
    lower_meaningful = low > ordered[0]
    if not upper_meaningful and not lower_meaningful:
        # 与"样本太少"分开记：常量/大量同值时样本可能很多，报"少于 1000"是假话。
        _group_record(groups, 'EXTREME_VALUES_DEGENERATE', column=name, total=count)
        return None
    extreme_positions = []
    extreme_values = []
    for k, value in enumerate(finite):
        if (upper_meaningful and value > high) or (lower_meaningful and value < low):
            extreme_values.append(value)
            if positions is not None and k < len(positions):
                extreme_positions.append(positions[k])
    return {
        'code': 'EXTREME_VALUES',
        'column': name,
        'count': len(extreme_values),
        'message': '列 %r 有 %d 个值超出 [p0.1=%.6g, p99.9=%.6g]。'
                   % (name, len(extreme_values), low, high),
        'examples': _located_examples(labels, extreme_positions, extreme_values)
                    if extreme_positions else [_format_value(value) for value in extreme_values[:MAX_EXAMPLES]],
    }


def _quantile(ordered, quantile):
    """nearest-rank 分位数：``sorted[ceil(q*n)-1]``。"""
    index = int(math.ceil(quantile * len(ordered))) - 1
    index = min(max(index, 0), len(ordered) - 1)
    return ordered[index]


def _time_report(cells, rows, warnings, interval_fn):
    """时间轴体检（specs/06 R10 / W1 / W2 / W4）。

    - Unix 秒/毫秒由 :func:`parse_timestamp` 直接支持；
    - 整列都不可解析 → ``UNPARSEABLE_TIME_COLUMN``（并提示 epoch 可能）；
    - 日/月都可解释的非 ISO 日期（``03/01/2020``）→ 要求改用 ISO，**不猜**顺序；
    - 上游步长探测器不可用 → 只写"已降级为内置实现"，内部细节进 stderr。
    """
    if cells is None:
        return [], None, None

    padded = _pad_cells(cells, rows)
    empty_rows = []
    unparsable_values = []
    ambiguous = []
    valid = []
    for index, cell in enumerate(padded):
        text = _cell_text(cell)
        if text == '':
            empty_rows.append(index + 1)
            continue
        ambiguous_match = _AMBIGUOUS_DATE_RE.match(text)
        if ambiguous_match is not None:
            first, second = int(ambiguous_match.group(1)), int(ambiguous_match.group(2))
            if 1 <= first <= 12 and 1 <= second <= 12:
                ambiguous.append(text)
        stamp = parse_timestamp(text)
        if stamp is None:
            unparsable_values.append(text)
            continue
        valid.append((index, stamp, text))

    if unparsable_values:
        warnings.append(
            '时间列有 %d 个值无法解析（例如非 ISO 日期），已从步长与 timeRange 中排除。'
            % len(unparsable_values)
        )
    if ambiguous:
        warnings.append(
            '时间列有 %d 个日/月都可解释的日期（示例：%s），当前不解析；'
            '请改用 ISO 格式 YYYY-MM-DD，避免日/月顺序歧义。'
            % (len(ambiguous), '、'.join(ambiguous[:MAX_EXAMPLES]))
        )

    anomalies = []
    if empty_rows:
        anomalies.append({
            'code': 'EMPTY_TIMESTAMP',
            'count': len(empty_rows),
            'message': '时间列有 %d 个空值（行号见 examples）。' % len(empty_rows),
            'examples': [str(value) for value in empty_rows[:MAX_EXAMPLES]],
        })

    # 整列非空值都解析不了：只给"无法解析"的个数太容易被忽略，必须是一条 anomaly。
    if not valid and unparsable_values:
        anomalies.append({
            'code': 'UNPARSEABLE_TIME_COLUMN',
            'count': len(unparsable_values),
            'message': '时间列的非空值整列都无法解析（示例：%s）。若是 Unix 时间戳'
                       '（10 位秒 / 13 位毫秒）请先转成日期字符串，或确认 timeColumn 是否指错列。'
                       % '、'.join(unparsable_values[:MAX_EXAMPLES]),
            'examples': unparsable_values[:MAX_EXAMPLES],
        })

    backwards = 0
    for index in range(1, len(valid)):
        if valid[index][1] < valid[index - 1][1]:
            backwards += 1
    if backwards > 0:
        anomalies.append({
            'code': 'NON_MONOTONIC_TIME',
            'count': backwards,
            'message': '时间列有 %d 处倒退（后一行早于前一行），按时间对齐前需要先排序。' % backwards,
        })

    counts = {}
    order = []
    for _index, stamp, text in valid:
        if text not in counts:
            counts[text] = 0
            order.append(text)
        counts[text] += 1
    duplicates = [(text, counts[text]) for text in order if counts[text] > 1]
    if duplicates:
        extra = sum(count - 1 for _text_value, count in duplicates)
        anomalies.append({
            'code': 'DUPLICATE_TIMESTAMPS',
            'count': extra,
            'message': '时间列有 %d 个重复时间戳（多出 %d 行）。' % (len(duplicates), extra),
            'examples': [value for value, _count in duplicates[:MAX_EXAMPLES]],
        })

    interval_info = detect_interval([text for _index, _stamp, text in valid], interval_fn)
    # W4：面向用户的文案只说"降级为内置实现"；上游函数名/非法返回值 '0h'/堆栈只进 stderr。
    for line in (interval_info or {}).get('fallback', []):
        _diag('步长探测降级详情：%s' % line)
    if (interval_info or {}).get('fallback'):
        warnings.append('步长探测已降级为内置实现（上游探测器不可用或返回值不合法）。')
    if interval_info is not None and interval_info['irregular'] > 0:
        anomalies.append({
            'code': 'IRREGULAR_INTERVAL',
            'count': interval_info['irregular'],
            'message': '有 %d 个间隔不是最常见的 %s。'
                       % (interval_info['irregular'], interval_info['interval']),
        })

    if not valid:
        return anomalies, None, interval_info

    ordered = sorted(valid, key=lambda item: (item[1], item[0]))
    time_range = {'start': ordered[0][2], 'end': ordered[-1][2]}
    return anomalies, time_range, interval_info


def _assemble_anomalies(time_anomalies, column_anomalies, ragged, length_mismatch, warnings):
    """按 specs/06 §2.3 的固定顺序装配 anomalies。"""
    anomalies = []
    for code in ANOMALY_ORDER:
        if code in ('CONSTANT_COLUMN', 'ALL_MISSING_COLUMN', 'NEGATIVE_VALUES', 'EXTREME_VALUES'):
            continue
        for anomaly in time_anomalies:
            if anomaly['code'] == code:
                anomalies.append(anomaly)

    for anomaly in column_anomalies:
        anomalies.append(anomaly)

    if ragged.get('count', 0) > 0:
        anomalies.append({
            'code': 'RAGGED_ROWS',
            'count': int(ragged['count']),
            'message': '有 %d 行字段数少于表头（缺的单元格按缺测计）。' % ragged['count'],
            'examples': list(ragged.get('examples', [])),
        })
    if length_mismatch.get('count', 0) > 0:
        names = list(length_mismatch.get('columnNames', []))
        anomalies.append({
            'code': 'COLUMN_LENGTH_MISMATCH',
            'count': int(length_mismatch['count']),
            'message': '列长度不一致（%s），多出的行按缺测计。' % '、'.join(names),
            'columnNames': names,
        })
    return anomalies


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


def main(argv=None, interval_fn=None):
    """执行一次 inspect 请求。

    Args:
        argv: 参数列表，缺省用 ``sys.argv``；``argv[1]`` 是请求 JSON 的路径。
        interval_fn: 可选注入的步长探测器（测试用）；缺省走惰性 hydroutils + 内置降级。

    Returns:
        int: 退出码（0 成功 / 2 输入错误 / 1 执行失败）。
    """
    _reconfigure_stdio()
    arguments = list(sys.argv if argv is None else argv)
    try:
        payload = _execute(arguments, interval_fn)
    except HydroError as error:
        _emit_failure(error.code, error.message, error.details, error.retryable)
        _diag('失败（%s）：%s' % (error.code, error.message))
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让 traceback 污染 stdout
        _emit_failure('INTERNAL', '数据体检执行失败：%s。' % error, {'stage': 'unexpected'})
        _diag('未预期异常：%r' % (error,))
        return 1

    # warnings 放在 data 里（specs/06 §2.2 的输出字段），信封层的 warnings 留空以免重复
    data = dict(payload['data'])
    data['warnings'] = payload['warnings']
    _emit({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': data,
        'artifacts': [],
        'warnings': [],
    })
    _diag('完成：rows=%d columns=%d anomalies=%d'
          % (payload['data']['rows'], len(payload['data']['columns']),
             len(payload['data']['anomalies'])))
    return 0


def _execute(argv, interval_fn):
    """读请求、跑完整体检并返回 ``{data, warnings}``（不碰 stdout）。"""
    if len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 inspect_data.py <request.json>。')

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

    fmt = params.get('format', 'auto')
    if not isinstance(fmt, str) or fmt.strip().lower() not in SUPPORTED_FORMATS:
        raise HydroError(
            'INVALID_INPUT',
            'format 必须是 %s 之一，收到 %r。' % (' / '.join(SUPPORTED_FORMATS), fmt),
            {'allowed': list(SUPPORTED_FORMATS)},
        )
    fmt = fmt.strip().lower()
    uses_inline = isinstance(spec.get('inline'), list)
    if uses_inline and fmt not in ('auto',):
        raise HydroError(
            'INVALID_INPUT',
            'input.inline 与 format:%s 不能同时使用：内联数组没有"格式"概念。' % fmt,
            {'field': 'format'},
        )

    delimiter = params.get('delimiter')
    if delimiter is not None and not isinstance(delimiter, str):
        raise HydroError('INVALID_INPUT', 'delimiter 必须是单个字符。', {'field': 'delimiter'})

    workspace_root = _optional_text(params.get('workspaceRoot'))
    allow_outside = params.get('allowDataOutsideWorkspace') is True
    _set_extra_allowed_roots(params.get('allowedRoots'))
    max_bytes = _normalize_max_bytes(params.get('maxInputBytes'))

    uses_path = isinstance(spec.get('path'), str)
    if uses_path and workspace_root == '':
        raise HydroError(
            'INVALID_INPUT',
            '请求未提供 workspaceRoot（会话工作目录），无法安全解析并校验 path 边界。',
            {
                'hint': '由调用方（JS 工具层）从 workingDirectory 服务取得工作目录后随请求下发；'
                        '直接调试脚本时请手工写入 workspaceRoot。',
            },
        )
    root = workspace_root if workspace_root != '' else None

    table = load_table(
        spec,
        None if uses_inline else fmt,
        delimiter,
        root,
        allow_outside,
        max_bytes,
    )
    if uses_inline:
        # 内联数组没有格式，也没有分隔符语义
        delimiter = None
    return inspect_table(table, params, interval_fn)


# ----------------------------------------------------------------------
# 小工具
# ----------------------------------------------------------------------


def _index_of(names, target):
    """在列名里找下标；找不到 → INVALID_INPUT（并列出可用列名）。"""
    for index, name in enumerate(names):
        if name == target:
            return index
    raise HydroError(
        'INVALID_INPUT',
        '列 %r 不存在（可用列：%s）。' % (target, '、'.join(names) or '（空）'),
        {'column': target, 'available': list(names)},
    )


def _detect_time_column(names):
    """按列名启发式识别时间列；返回下标或 ``None``。"""
    for index, name in enumerate(names):
        lowered = _text(name).lower()
        if lowered == '':
            continue
        if lowered in TIME_COLUMN_HINTS:
            return index
        for hint in ('time', 'date', '日期', '时间'):
            if hint in lowered:
                return index
    return None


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
    """单元格转字符串（用于列名与时间比较）。"""
    if value is None:
        return ''
    return str(value).strip()


def _cell_text(cell):
    """单元格的文本形态；``None`` 归一为空串。"""
    if cell is None:
        return ''
    return str(cell).strip()


def _is_missing_cell(cell):
    """缺测单元格：``None`` 或空串（``inf`` 在数值阶段另算）。"""
    if cell is None:
        return True
    if isinstance(cell, float) and math.isnan(cell):
        return True
    return _cell_text(cell) == ''


def _is_number_text(cell):
    """单元格能否解析成浮点数（空值不算）。"""
    if _cell_text(cell) == '':
        return False
    return _to_float(cell) is not None


def _to_float(cell):
    """单元格转 float；不可解析返回 ``None``（不抛错）。"""
    if isinstance(cell, bool):
        return None
    if isinstance(cell, (int, float)):
        return float(cell)
    text = _cell_text(cell)
    if text == '':
        return None
    try:
        return float(text)
    except (TypeError, ValueError):
        return None


def _format_value(value):
    """数值的紧凑文本（示例用）：整数不带小数点，其余用 repr。"""
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e15:
        return str(int(value))
    return repr(value)


if __name__ == '__main__':
    raise SystemExit(main())
