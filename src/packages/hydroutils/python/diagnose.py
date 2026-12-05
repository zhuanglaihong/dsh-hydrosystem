#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydroutils / diagnose —— 观测与模拟的指标诊断（specs/07）。

信封协议（specs/01-envelope §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：以 ``argv[1]`` 接收一个 JSON 文件路径，内容形如::

    {"schemaVersion": 1,
     "operation": "diagnose",
     "params": {"observed": {"path": "/abs/obs.csv", "column": "q"},
                "simulated": {"path": "/abs/sim.csv", "column": "q"},
                "metrics": ["NSE", "KGE", "RMSE"],
                "missingPolicy": "error",
                "timeRange": ["2018-01-01", "2019-12-31"],
                "workspaceRoot": "/abs/session-workdir",
                "allowDataOutsideWorkspace": false,
                "maxInputBytes": 268435456},
     "artifactDir": "/abs/path"}

``workspaceRoot`` 是**会话工作目录**（JS 侧从 workingDirectory 服务拿到），相对
``path`` 以它为基准解析，解析结果经 ``realpath`` 后必须仍落在它内部（R15）；
``allowDataOutsideWorkspace`` 为 true 时才允许绝对路径落在工作区之外。
``maxInputBytes`` 是输入文件大小上限，超限直接要求切片/降采样（§5）。

响应：stdout **只输出一行 JSON**，不得夹杂任何其它输出::

    成功 {"ok": true, "schemaVersion": 1,
          "data": {"metrics": {"NSE": 0.78},
                   "nValid": 1826, "nMissing": 0, "nDropped": 3,
                   "dataset": "demo",
                   "observed": {"basinId": "001", "unit": "mm/d", "samples": 1841},
                   "simulated": {"basinId": "001", "unit": "mm/d", "samples": 1839}},
          "artifacts": [], "warnings": []}
    失败 {"ok": false, "error": {"code": "DATA_PARSING_FAILED", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入或参数错误 / ``1`` 执行失败。
诊断：日志、警告一律写 **stderr**；stdout 必须保持干净。

设计约束
========
1. **模块顶层不得 import hydroutils / numpy / pandas**（specs/07 §6 B）。
   ``stat_error_i`` 只在真正计算时惰性导入，且允许通过 ``stat_fn`` 注入假实现，
   因此本文件可以在系统 python3.9（无 hydroutils、无 numpy）下直接跑单测。
2. 语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``。
3. 只用标准库（csv/json/math/os/sys）；numpy 仅在读 ``.npz`` 与把样本转成
   ``stat_error_i`` 需要的 ndarray 时惰性 import。
4. 本操作**只出数，不落产物**：不发任何文件到 ``artifactDir``（specs/07 §1）。

独立手工调试：``<venv>/bin/python diagnose.py request.json``
"""

import json
import math
import os
import sys

# 支持的指标，顺序与 specs/07 §2.3 一致；必须与 JS 侧
# `diagnose.logic.js` 的 SUPPORTED_METRICS 完全相同。
SUPPORTED_METRICS = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']

# 省略 metrics 时的默认值（specs/07 §2.1）。
DEFAULT_METRICS = ['NSE', 'KGE', 'RMSE']

# 缺测策略（specs/07 §2.1）。
MISSING_POLICIES = ('error', 'drop')

# 支持的输入类型（specs/07 R3）。
SUPPORTED_EXTENSIONS = ('.csv', '.json', '.npz')

# 输入文件大小上限（specs/07 §5，默认 256 MiB）；超限直接要求切片/降采样。
DEFAULT_MAX_INPUT_BYTES = 268435456

# 两侧量级差异警戒阈值（specs/07 R19）：比值超过它就提示可能单位错配。
MAGNITUDE_RATIO_WARNING = 1e6

# 时间列名的自动识别提示词（specs/07 §2.1 的 timeColumn 缺省自动识别）。
TIME_COLUMN_HINTS = (
    'time', 'date', 'datetime', 'date_time', 'timestamp', 'day',
    '日期', '时间', '时间戳', '观测时间',
)

# 判定为「输入/参数错误」的错误码，统一退出码 2（specs/01 §3.2 R9）。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

# 信封协议版本（specs/01 §2）。
ENVELOPE_SCHEMA_VERSION = 1


class HydroError(Exception):
    """脚本内部的分类错误；``main`` 会把它转成失败信封与对应退出码。

    ``code`` 必须取自 specs/01 §4 的错误码集合，``exit_code`` 默认按
    「输入错误 2 / 执行失败 1」推导。
    """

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
    """诊断信息只走 stderr（specs/01 §3.2 R6）；写失败不影响主流程。"""
    try:
        sys.stderr.write('diagnose: ' + str(text) + '\n')
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - 诊断通道绝不影响结果
        pass


# ----------------------------------------------------------------------
# 序列加载
# ----------------------------------------------------------------------


def load_series(spec, root=None, allow_outside=False, max_bytes=None, problems=None):
    """读取一份序列，返回 ``(times, values)``。

    Args:
        spec: DataSpec（``path`` 与 ``inline`` 二选一，可带 ``column`` /
            ``timeColumn``）。
        root: 会话工作目录（相对路径的基准 + 边界校验的根）。``None`` 时表示
            「直接调用库、不做边界校验」——请求信封路径**必须**带 workspaceRoot
            （见 :func:`_execute`），因此这条降级不会出现在工具调用里。
        allow_outside: 是否允许绝对路径落在 ``root`` 之外（R15）。
        max_bytes: 输入文件大小上限；``None`` 用 :data:`DEFAULT_MAX_INPUT_BYTES`。
        problems: 可选列表；非空但**无法解析成数字**的数值单元格（``n/a`` / ``NA``
            / ``null`` / ``—`` / ``-`` 等）会被追加为
            ``{'column', 'label', 'value'}``，同时该位置按缺测（NaN）返回。
            调用方（:func:`_execute`）据此决定 missingPolicy 与 warnings。

    Returns:
        tuple: ``(times, values)``。``times`` 为字符串列表或 ``None``（没有时间列）；
        ``values`` 为浮点列表，缺测（NaN / inf / 空值 / 无法解析的 token）以
        ``float('nan')`` 表示。

    Raises:
        HydroError: 形状不合法（INVALID_INPUT）、路径越界（INVALID_INPUT）或
            读取/解析失败（DATA_PARSING_FAILED）。
    """
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', 'DataSpec 必须是对象，收到 %r。' % (spec,))

    inline = spec.get('inline')
    path = spec.get('path')
    if inline is not None and path is not None:
        raise HydroError('INVALID_INPUT', 'DataSpec 的 path 与 inline 只能二选一。')
    if inline is not None:
        return _load_inline(inline)
    if path is not None:
        return _load_file(spec, root, allow_outside, max_bytes, problems)
    raise HydroError('INVALID_INPUT', 'DataSpec 需要 path 或 inline 之一。')


def _load_inline(raw):
    """内联数组：元素必须是数字（bool 不算），缺测请改用文件表达。"""
    if not isinstance(raw, list):
        raise HydroError('INVALID_INPUT', 'inline 必须是数字数组。')
    values = []
    for index, item in enumerate(raw):
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise HydroError(
                'INVALID_INPUT',
                'inline 第 %d 个元素不是数字：%r。' % (index, item),
            )
        values.append(float(item))
    return None, values


def _load_file(spec, root, allow_outside=False, max_bytes=None, problems=None):
    """按扩展名分派到 csv / json / npz 读取器（R3 / R15）。"""
    raw_path = spec.get('path')
    if not isinstance(raw_path, str) or raw_path.strip() == '':
        raise HydroError('INVALID_INPUT', 'path 必须是非空字符串。')
    path = _resolve_path(raw_path.strip(), root, allow_outside)
    # W10：目录当文件时给出"指向的是目录"的明确提示，而不是误导性的"扩展名不受支持"。
    if os.path.isdir(path):
        raise HydroError(
            'INVALID_INPUT',
            'path 指向的是目录：%s。请给出目录里的具体数据文件（.csv / .json / .npz）。' % raw_path,
            {
                'path': raw_path,
                'resolvedPath': path,
                'hint': '把 path 改成目录里的某个文件，而不是目录本身。',
            },
        )
    extension = os.path.splitext(path)[1].lower()
    if extension not in SUPPORTED_EXTENSIONS:
        raise HydroError(
            'INVALID_INPUT',
            '不支持的文件类型 %r；只支持 %s。' % (extension or '（无扩展名）', ' / '.join(SUPPORTED_EXTENSIONS)),
            {'supported': list(SUPPORTED_EXTENSIONS), 'path': raw_path},
        )
    _assert_file_size(path, max_bytes)
    if extension == '.csv':
        return _load_csv(path, spec, problems)
    if extension == '.json':
        return _load_json(path, spec, problems)
    return _load_npz(path, spec, problems)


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
    """把 ``path`` 解析为绝对路径并校验边界（specs/07 R15）。

    规则：
      - 相对路径以 ``root``（会话工作目录）为基准；
      - 解析后一律取 ``realpath``，再做前缀包含性判断，因此 ``..`` 与符号链接
        逃逸都会被识别；
      - 绝对路径只有在 ``allow_outside`` 为真时才允许落在 ``root`` 之外；
      - ``root`` 缺失时无法校验边界：相对路径报错（不猜测基准），绝对路径也报错
        （不猜测是否越界）。请求信封路径总会带 workspaceRoot，故生产调用不受影响。

    Args:
        path: 原始路径（可相对）。
        root: 会话工作目录；``None`` 表示不校验（仅库内直调）。
        allow_outside: 是否允许越界。

    Returns:
        str: 解析并校验后的绝对路径。

    Raises:
        HydroError: `INVALID_INPUT`（相对路径无基准 / 越界）。
    """
    if root is None or str(root).strip() == '':
        if os.path.isabs(path):
            return os.path.realpath(path)
        raise HydroError(
            'INVALID_INPUT',
            '无法解析相对路径 %r：请求未提供 workspaceRoot（会话工作目录）。' % path,
            {
                'path': path,
                'hint': '请把数据放进会话工作区并使用相对路径，或让调用方传入 workspaceRoot。',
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
    """``path`` 是否就是 ``root`` 或位于其下（两者都应是已 realpath 的绝对路径）。"""
    if path == root:
        return True
    prefix = root if root.endswith(os.sep) else root + os.sep
    return path.startswith(prefix)


def _assert_file_size(path, max_bytes=None):
    """输入文件大小闸（specs/07 §5）：超限 → DATA_PARSING_FAILED + 切片/降采样提示。"""
    limit = _normalize_max_bytes(max_bytes)
    try:
        size = os.path.getsize(path)
    except OSError:
        # 读不到/不存在的文件交给读取器报更具体的错（含路径回显）。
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
            'hint': '先用 timeRange 或其它工具把序列切片/降采样，或调高 config.maxInputBytes。',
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


def _load_csv(path, spec, problems=None):
    """CSV 读取（specs/07 R4）：``column`` 指定数值列，或两列（时间+数值）自动识别。"""
    rows = _read_csv_rows(path)
    names = [_text(cell) for cell in rows[0]]
    column = spec.get('column')
    time_column = spec.get('timeColumn')

    if column is not None:
        column = _require_string(column, 'column')
        value_index = _index_of(names, column, 'CSV 表头')
        time_index = None
        if time_column is not None:
            time_index = _index_of(names, _require_string(time_column, 'timeColumn'), 'CSV 表头')
        else:
            time_index = _detect_time_column(names, exclude=value_index)
        return _read_rows_by_index(rows[1:], value_index, time_index, column, len(names), problems)

    # 未指定 column：只允许两列，且要能识别出时间列
    if len(names) != 2:
        raise HydroError(
            'INVALID_INPUT',
            'CSV 有 %d 列，无法自动识别数值列；请用 column 指定列名（表头：%s）。'
            % (len(names), '、'.join(names) if names else '（空）'),
            {'columns': names, 'hint': '传 column:"列名" 指定要计算的数值列。'},
        )

    detected = _detect_time_column(names)
    if detected is not None:
        value_index = 1 - detected
        return _read_rows_by_index(rows[1:], value_index, detected, names[value_index], len(names), problems)

    # 无表头但第一行形如「时间, 数值」：第一行也是数据
    if _looks_numeric_row(rows[0]) or (_looks_like_time(rows[0][0]) and _is_number(rows[0][1])):
        return _read_rows_by_index(rows, 1, 0, '第 2 列', len(rows[0]), problems)

    raise HydroError(
        'INVALID_INPUT',
        '无法从两列 CSV 自动识别时间列与数值列（表头：%s）；请用 column 指定数值列。'
        % '、'.join(names),
        {'columns': names, 'hint': '传 column:"列名"；时间列可用 timeColumn 指定。'},
    )


def _read_csv_rows(path):
    """读取 CSV 全文为二维字符串列表；删除尾部空行，中间空行保留（代表缺测）。"""
    import csv  # 惰性 import：模块顶层只依赖 json/math/os/sys

    try:
        with open(path, 'r', encoding='utf-8-sig', newline='') as handle:
            rows = [list(row) for row in csv.reader(handle)]
    except UnicodeDecodeError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解码 CSV %s（%s）：文件不是 UTF-8。Excel 导出的 CSV 常为 GBK，'
            '请先用 Excel/Numbers 另存为 UTF-8（或 CSV UTF-8）后重试。' % (path, error),
            {
                'path': path,
                'encoding': 'utf-8',
                'hint': 'Excel 默认导出 GBK/GB18030；另存为 UTF-8 编码的 CSV 后重试。',
            },
        )
    except OSError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法读取 CSV %s：%s。' % (path, error),
            {'path': path},
        )
    while rows and not any(_text(cell) != '' for cell in rows[-1]):
        rows.pop()
    if not rows:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 为空：%s。' % path, {'path': path})
    return rows


def _read_rows_by_index(data_rows, value_index, time_index, value_label,
                        header_len=None, problems=None):
    """按列下标把数据行转成 ``(times, values)``；缺单元格视为缺测。

    R17：数据行分隔出的字段数**多于**表头列数时视为解析异常（典型原因：未加引号
    的千分位逗号 ``1,234`` 被拆成两格），直接报错而不是静默截断；**少于**表头
    视为缺测（空值）。单元格非空但无法解析成数字时同样按缺测处理并记录到
    ``problems``（R7）。
    """
    values = []
    times = [] if time_index is not None else None
    for offset, row in enumerate(data_rows):
        if header_len is not None and len(row) > header_len:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'CSV 第 %d 行有 %d 个字段，多于表头的 %d 列（内容：%s）；'
                '常见原因是数字里的千分位逗号没有加引号（如 1,234）。'
                % (offset + 1, len(row), header_len, '、'.join(_text(cell) for cell in row)),
                {
                    'row': offset + 1,
                    'fields': len(row),
                    'headerColumns': header_len,
                    'hint': '把 1,234 写成 1234 或加引号 "1,234"，也可以用 hydro_convert 清洗后再统计。',
                },
            )
        if value_index >= len(row):
            values.append(float('nan'))
        else:
            values.append(_cell_to_value(
                row[value_index],
                '%s 第 %d 行' % (value_label, offset + 1),
                problems,
                value_label,
            ))
        if times is not None:
            times.append(_text(row[time_index]) if time_index < len(row) else '')
    return times, values


def _load_json(path, spec, problems=None):
    """JSON 读取（specs/07 R4 / R16）：数组，或 ``{列名: 数组}``；统一 utf-8-sig。"""
    try:
        with open(path, 'r', encoding='utf-8-sig') as handle:
            data = json.load(handle)
    except UnicodeDecodeError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解码 JSON %s（%s）：文件不是 UTF-8。请另存为 UTF-8 后重试。' % (path, error),
            {
                'path': path,
                'encoding': 'utf-8',
                'hint': '用编辑器把它另存为 UTF-8 编码（无 BOM 或带 BOM 均可）后重试。',
            },
        )
    except (OSError, ValueError) as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法读取 JSON %s：%s。' % (path, error),
            {'path': path},
        )

    column = spec.get('column')
    time_column = spec.get('timeColumn')
    if column is not None:
        column = _require_string(column, 'column')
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
            value_label = column
        elif len(names) == 1:
            series = data[names[0]]
            value_label = names[0]
        else:
            raise HydroError(
                'INVALID_INPUT',
                'JSON 有多个键（%s），无法确定数值列；请用 column 指定。' % '、'.join(names),
                {'keys': names, 'hint': '传 column:"键名"；时间列可用 timeColumn 指定。'},
            )
        if not isinstance(series, list):
            raise HydroError(
                'DATA_PARSING_FAILED',
                'JSON 键 %r 的值不是数组。' % value_label,
                {'key': value_label},
            )
        values = [
            _cell_to_value(item, 'JSON %s 第 %d 项' % (value_label, index + 1), problems, value_label)
            for index, item in enumerate(series)
        ]
        times = _json_times(data, time_column, column if column is not None else value_label, values)
        return times, values

    if isinstance(data, list):
        if column is not None:
            return _load_records(data, column, time_column, problems)
        if any(isinstance(item, dict) for item in data):
            raise HydroError(
                'INVALID_INPUT',
                'JSON 数组元素是对象，需要用 column 指定键名。',
                {'hint': '把序列存成纯数字数组，或用 {列名: 数组} 形式。'},
            )
        values = [
            _cell_to_value(item, 'JSON 第 %d 项' % (index + 1), problems)
            for index, item in enumerate(data)
        ]
        return None, values

    raise HydroError(
        'DATA_PARSING_FAILED',
        'JSON 顶层必须是数组或对象，收到 %s。' % type(data).__name__,
    )


def _load_records(records, column, time_column, problems=None):
    """``[{列名: 值}, …]`` 形式的 JSON 数组。"""
    values = []
    times = [] if time_column is not None else None
    for index, record in enumerate(records):
        if not isinstance(record, dict):
            raise HydroError(
                'DATA_PARSING_FAILED',
                'JSON 数组第 %d 项不是对象。' % (index + 1),
            )
        if column not in record:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'JSON 数组第 %d 项缺少键 %r。' % (index + 1, column),
                {'column': column},
            )
        values.append(_cell_to_value(record[column], 'JSON 第 %d 项' % (index + 1), problems, column))
        if times is not None:
            if time_column not in record:
                raise HydroError(
                    'DATA_PARSING_FAILED',
                    'JSON 数组第 %d 项缺少时间键 %r。' % (index + 1, time_column),
                )
            times.append(_text(record[time_column]))
    return times, values


def _json_times(data, time_column, value_key, values):
    """从 ``{列名: 数组}`` 里取时间列；未指定时按列名启发式识别。"""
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


def _load_npz(path, spec, problems=None):
    """``.npz`` 读取：numpy **只在这里惰性 import**（specs/07 §6 B）。"""
    try:
        import numpy
    except Exception as error:  # noqa: BLE001 - 解释器缺 numpy 属于环境问题
        raise HydroError(
            'ENV_NOT_READY',
            '读取 .npz 需要 numpy，但当前解释器无法 import numpy：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境，或改用 .csv/.json。'},
            exit_code=1,
        )

    column = spec.get('column')
    time_column = spec.get('timeColumn')
    if column is not None:
        column = _require_string(column, 'column')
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
                    raise HydroError(
                        'DATA_PARSING_FAILED',
                        'npz 中不存在时间数组 %r。' % time_column,
                    )
                times = [_text(item) for item in numpy.asarray(archive[time_column]).ravel().tolist()]
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - numpy 的异常类型随版本变化
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法读取 npz %s：%s。' % (path, error),
            {'path': path},
        )

    values = [
        _cell_to_value(item, 'npz 第 %d 项' % (index + 1), problems, column or '')
        for index, item in enumerate(array.ravel().tolist())
    ]
    if times is not None and len(times) != len(values):
        raise HydroError(
            'DATA_PARSING_FAILED',
            'npz 时间数组长度（%d）与数值数组长度（%d）不一致。' % (len(times), len(values)),
        )
    return times, values


# ----------------------------------------------------------------------
# 对齐、缺测与计算
# ----------------------------------------------------------------------


def align(obs, sim, missing_policy='error'):
    """对齐两份序列（specs/07 R5 / R13）。

    兼容入口：只返回 ``(pairs, warnings)``；需要丢弃数时用 :func:`align_detail`。

    Args:
        obs: ``(times, values)``，来自 :func:`load_series`。
        sim: 同上。
        missing_policy: ``error`` 或 ``drop``，决定重复时间戳的处理（R13）。

    Returns:
        tuple: ``(pairs, warnings)``。``pairs`` 的元素是 ``(time, obs, sim)``，
        位置对齐时 ``time`` 为 ``None``。

    Raises:
        HydroError: 两侧都有时间但交集为空，或 error 策略下出现重复时间戳。
    """
    pairs, warnings, _dropped = align_detail(obs, sim, missing_policy)
    return pairs, warnings


def align_detail(obs, sim, missing_policy='error'):
    """对齐两份序列并披露丢弃数（specs/07 R5 / R13 / R14）。

    重复时间戳（R13）：
      - ``error`` 策略 → ``DATA_PARSING_FAILED``，message 点名日期与次数；
      - ``drop`` 策略 → 每个时间保留**首次出现**，丢弃其余并写 warning。
    禁止把另一侧同一时间的值复用给多条观测（旧实现的静默错配）。

    Returns:
        tuple: ``(pairs, warnings, n_dropped)``。``n_dropped`` 只统计**时间对齐**
        造成的丢弃：两侧因重复时间戳与无交集而未能参与配对的行数之和；
        ``timeRange`` 的丢弃由调用方另计。**按位置对齐不产生 n_dropped**——
        长度不等直接报 ``INVALID_INPUT``（R5），不会发生截断。

    Raises:
        HydroError: 两侧都有时间但交集为空（DATA_PARSING_FAILED）；error 策略下
            存在重复时间戳（DATA_PARSING_FAILED）。
    """
    obs_times, obs_values = obs
    sim_times, sim_values = sim
    warnings = []
    n_dropped = 0

    if obs_times is not None and sim_times is not None:
        obs_times, obs_values, obs_dups, obs_warnings = _dedupe_side(
            obs_times, obs_values, '观测', missing_policy)
        sim_times, sim_values, sim_dups, sim_warnings = _dedupe_side(
            sim_times, sim_values, '模拟', missing_policy)
        warnings.extend(obs_warnings)
        warnings.extend(sim_warnings)
        n_dropped += obs_dups + sim_dups

        sim_by_time = {}
        for index, stamp in enumerate(sim_times):
            if index >= len(sim_values):
                break
            sim_by_time[stamp] = sim_values[index]
        pairs = []
        for index, stamp in enumerate(obs_times):
            if index >= len(obs_values):
                break
            if stamp in sim_by_time:
                pairs.append((stamp, obs_values[index], sim_by_time[stamp]))
        unmatched = (len(obs_times) - len(pairs)) + (len(sim_times) - len(pairs))
        n_dropped += unmatched
        if not pairs:
            raise HydroError(
                'DATA_PARSING_FAILED',
                '两侧时间列没有交集（观测 %d 个时间点、模拟 %d 个），无法对齐。'
                % (len(obs_times), len(sim_times)),
                {'hint': '检查两份数据的时间列格式与时区/单位是否一致。'},
            )
        if unmatched > 0:
            warnings.append(
                '按时间对齐丢弃了 %d 行无交集样本（观测 %d 行、模拟 %d 行，交集 %d 个）。'
                % (unmatched, len(obs_times), len(sim_times), len(pairs))
            )
        return pairs, warnings, n_dropped

    if (obs_times is None) != (sim_times is None):
        warnings.append('仅一侧提供时间列，已按位置对齐；两侧都提供 timeColumn 可避免错位。')

    # P0-b（specs/07 R5）：按位置对齐时长度不等是**错误**，绝不截断。
    # 截断会悄悄丢掉多出来的样本，却仍然给出一个看起来正常的 NSE —— 这正是
    # 用户说的"算指标时静默丢数据很危险"。
    if len(obs_values) != len(sim_values):
        raise HydroError(
            'INVALID_INPUT',
            '按位置对齐要求两侧长度相等，实际观测 %d 个样本、模拟 %d 个样本。'
            '请补 timeColumn 按时间对齐，或先把数据裁到等长后重试。'
            % (len(obs_values), len(sim_values)),
            {
                'observedSamples': len(obs_values),
                'simulatedSamples': len(sim_values),
                'hint': '给两份数据都指定 timeColumn 可按时间取交集；'
                        '若确实没有时间列，请先把两侧裁到同样的行数。',
            },
        )

    pairs = [(None, left, right) for left, right in zip(obs_values, sim_values)]
    return pairs, warnings, 0


def _dedupe_side(times, values, side, missing_policy):
    """处理一侧的重复时间戳（specs/07 R13）。

    Returns:
        tuple: ``(times, values, n_dropped, warnings)``。``n_dropped`` 是丢弃的行数。

    Raises:
        HydroError: ``missing_policy == 'error'`` 且存在重复（DATA_PARSING_FAILED）。
    """
    counts = {}
    kept_times = []
    kept_values = []
    for index, stamp in enumerate(times):
        if index >= len(values):
            break
        if _text(stamp) == '':
            raise HydroError(
                'DATA_PARSING_FAILED',
                '%s侧时间列存在空值（第 %d 行），无法按时间对齐。' % (side, index + 1),
                {
                    'side': side,
                    'row': index + 1,
                    'hint': '补全时间列后重试；若不需要按时间对齐，去掉 timeColumn。',
                },
            )
        if stamp in counts:
            counts[stamp] += 1
            continue
        counts[stamp] = 1
        kept_times.append(stamp)
        kept_values.append(values[index])

    duplicates = [(stamp, count) for stamp, count in counts.items() if count > 1]
    if not duplicates:
        return kept_times, kept_values, 0, []

    dropped = sum(count - 1 for _stamp, count in duplicates)
    detail = '、'.join('%s（%d 次）' % (stamp, count) for stamp, count in duplicates[:5])
    if len(duplicates) > 5:
        detail += ' 等 %d 个时间' % len(duplicates)

    if missing_policy == 'error':
        raise HydroError(
            'DATA_PARSING_FAILED',
            '%s侧时间列存在重复时间戳：%s。missingPolicy:"error" 下无法确定与另一侧的配对关系，'
            '请先去重/聚合到唯一时间；确认保留首条时改传 missingPolicy:"drop"。'
            % (side, detail),
            {
                'side': side,
                'duplicates': [{'time': stamp, 'count': count} for stamp, count in duplicates],
                'hint': '按时间聚合（如日均）或删除重复行后重试；drop 策略会保留首条并披露丢弃数。'
                '若这份数据来自 hydro_series 的多流域产物（宽表，同一时间每个流域一行），'
                '单流域评估请改用 DataSpec 的 dataset 形态（dataset + basinId + variable）。',
            },
        )

    return kept_times, kept_values, dropped, [
        '%s侧时间列存在重复时间戳 %s；missingPolicy:"drop" 下保留首条、丢弃 %d 行。'
        % (side, detail, dropped)
    ]


def filter_time_range(pairs, time_range):
    """按 ``timeRange`` 过滤已对齐的样本（specs/07 R6，两端含）。"""
    start = _require_string(time_range[0], 'timeRange[0]')
    end = _require_string(time_range[1], 'timeRange[1]')
    for pair in pairs:
        if pair[0] is None:
            raise HydroError(
                'INVALID_INPUT',
                'timeRange 需要时间列，但当前对齐结果没有时间信息。',
                {'hint': '给 observed/simulated 指定 timeColumn，或去掉 timeRange。'},
            )
    kept = [pair for pair in pairs if start <= _date_prefix(pair[0]) <= end]
    if not kept:
        raise HydroError(
            'DATA_PARSING_FAILED',
            'timeRange [%s, %s] 过滤后没有可计算的样本。' % (start, end),
            {'hint': '放宽 timeRange，或确认时间列确实落在该区间内。'},
        )
    return kept


def split_missing(pairs):
    """按缺测定义拆分样本（specs/07 R7 / R18）：任一侧 NaN/inf/空值即视为缺测。

    Returns:
        tuple: ``(valid_pairs, n_missing)``。
    """
    valid = []
    missing = 0
    for pair in pairs:
        if _is_missing(pair[1]) or _is_missing(pair[2]):
            missing += 1
        else:
            valid.append((pair[0], float(pair[1]), float(pair[2])))
    return valid, missing


def quality_warnings(pairs):
    """合理性质检（specs/07 R19，**非致命**）：负流量、两侧量级差 > 1e6。

    只提示、不改变指标，因此放在计算之前调用，warning 与成功结果一起返回。
    """
    if not pairs:
        return []
    warnings = []
    obs_negative = sum(1 for pair in pairs if pair[1] < 0)
    sim_negative = sum(1 for pair in pairs if pair[2] < 0)
    if obs_negative or sim_negative:
        warnings.append(
            '数据含负值（观测 %d 个、模拟 %d 个）：流量类序列通常非负，请确认单位与正负号约定。'
            % (obs_negative, sim_negative)
        )
    obs_max = max(abs(pair[1]) for pair in pairs)
    sim_max = max(abs(pair[2]) for pair in pairs)
    if obs_max > 0 and sim_max > 0:
        ratio = max(obs_max, sim_max) / min(obs_max, sim_max)
        if ratio > MAGNITUDE_RATIO_WARNING:
            warnings.append(
                '两侧量级差异异常（观测最大 %.3g、模拟最大 %.3g，相差 %.3g 倍）：'
                '疑似单位错配（如 mm/d 与 m3/s），先确认单位是否一致。' % (obs_max, sim_max, ratio)
            )
    return warnings


def compute(pairs, metrics, stat_fn=None):
    """计算指标并取子集（specs/07 §2.3）。

    上游 ``stat_error_i(targ_i, pred_i)`` 的第一行就按 ndarray 索引（``np.where``），
    因此这里先经 ``numpy.asarray(values, dtype=float)`` 再传参（P0-A）。

    Args:
        pairs: ``(time, obs, sim)`` 列表（缺测已剔除）。
        metrics: 指标名列表（大小写不敏感）。
        stat_fn: 可选注入；缺省才惰性 ``from hydroutils.hydro_stat import stat_error_i``。

    Returns:
        dict: 只含请求的指标键，顺序同请求。

    Raises:
        HydroError: 指标非法（INVALID_INPUT）、有效样本 < 2（DATA_PARSING_FAILED）、
            数据退化导致上游除零/越界（DATA_PARSING_FAILED）、
            其他上游失败或缺键（UPSTREAM_ERROR）。
    """
    selected = _normalize_metrics(metrics)
    obs_values = [pair[1] for pair in pairs]
    sim_values = [pair[2] for pair in pairs]
    n_valid = len(obs_values)
    if n_valid < 2:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '有效样本不足（%d 个），至少需要 2 个才能计算相关系数类指标。' % n_valid,
            {'nValid': n_valid, 'hint': '检查文件内容或放宽 timeRange；缺测多时可传 missingPolicy:"drop" 后先确认样本量。'},
        )

    fn = stat_fn if stat_fn is not None else _resolve_stat_fn()
    obs_input, sim_input = _stat_inputs(obs_values, sim_values)
    try:
        full = fn(obs_input, sim_input)
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - 上游异常类型不可控，按类型分流
        raise _classify_stat_error(error)

    if not isinstance(full, dict):
        raise HydroError(
            'UPSTREAM_ERROR',
            'stat_error_i 返回值不是字典（收到 %s）。' % type(full).__name__,
            exit_code=1,
        )

    result = {}
    for name in selected:
        if name not in full:
            raise HydroError(
                'UPSTREAM_ERROR',
                'stat_error_i 未返回指标 %s（可用键：%s）。' % (name, '、'.join(sorted(full.keys()))),
                exit_code=1,
            )
        try:
            result[name] = float(full[name])
        except (TypeError, ValueError):
            raise HydroError(
                'UPSTREAM_ERROR',
                '指标 %s 的值不是数字：%r。' % (name, full[name]),
                exit_code=1,
            )
    return result


# 由「数据条件」触发的上游异常（specs/07 R19）：常量/全零序列上的除零、空切片等。
_DATA_CONDITION_ERRORS = (ZeroDivisionError, FloatingPointError, OverflowError, ValueError, IndexError)


def _classify_stat_error(error):
    """把上游异常分成「数据退化」（输入问题）与「上游故障」（执行问题）。"""
    if isinstance(error, _DATA_CONDITION_ERRORS):
        return HydroError(
            'DATA_PARSING_FAILED',
            '数据退化导致指标无法计算：%s。' % error,
            {
                'hint': '观测可能是常量或全零（相关系数/相对误差无定义）；检查数据，'
                        '或改用对常量不敏感的指标（如 RMSE/Bias）。',
                'exception': type(error).__name__,
            },
        )
    return HydroError(
        'UPSTREAM_ERROR',
        'stat_error_i 执行失败：%s。' % error,
        {'hint': '确认 hydroutils 版本与输入数据；必要时重新 ensure。'},
        exit_code=1,
    )


def _stat_inputs(obs_values, sim_values):
    """把成对样本转成上游期望的 ndarray（specs/07 P0-A）。

    真实 ``stat_error_i`` 第一行就 ``np.where(...)[0]``，传 list 会
    ``TypeError: only integer scalar arrays can be converted to a scalar index``。
    因此统一 ``numpy.asarray(..., dtype=float)`` 后再传。

    numpy 只在这里惰性 import：system python3（3.9，无 numpy）跑单测时，
    若注入的是假 ``stat_fn``，退回 list 不影响测试；真实上游必须 numpy
    （:func:`_resolve_stat_fn` 已先行校验）。
    """
    try:
        import numpy
    except Exception:  # noqa: BLE001 - 缺 numpy 只在「注入假实现」时允许
        return list(obs_values), list(sim_values)
    return numpy.asarray(obs_values, dtype=float), numpy.asarray(sim_values, dtype=float)


def _resolve_stat_fn():
    """惰性导入真实实现（模块顶层不 import hydroutils，specs/07 §6 B）。"""
    try:
        import numpy  # noqa: F401 - stat_error_i 需要 ndarray 语义，缺 numpy 也算环境未就绪
        from hydroutils.hydro_stat import stat_error_i
    except Exception as error:  # noqa: BLE001 - 缺包/缺依赖都归为环境问题
        raise HydroError(
            'ENV_NOT_READY',
            '无法导入 hydroutils.hydro_stat.stat_error_i：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境后重试。'},
            exit_code=1,
        )
    return stat_error_i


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


def main(argv=None, stat_fn=None):
    """执行一次 diagnose 请求。

    Args:
        argv: 参数列表，缺省用 ``sys.argv``；``argv[1]`` 是请求 JSON 的路径。
        stat_fn: 可选注入的统计函数（测试用）；缺省走 hydroutils。

    Returns:
        int: 退出码（0 成功 / 2 输入错误 / 1 执行失败）。
    """
    _reconfigure_stdio()
    arguments = list(sys.argv if argv is None else argv)
    try:
        payload = _execute(arguments, stat_fn)
    except HydroError as error:
        _emit_failure(error.code, error.message, error.details, error.retryable)
        _diag('失败（%s）：%s' % (error.code, error.message))
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让 traceback 污染 stdout
        _emit_failure('INTERNAL', '诊断执行失败：%s。' % error, {'stage': 'unexpected'})
        _diag('未预期异常：%r' % (error,))
        return 1

    _emit({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': payload['data'],
        'artifacts': [],
        'warnings': payload['warnings'],
    })
    _diag(
        '完成：nValid=%d nMissing=%d nDropped=%d'
        % (payload['data']['nValid'], payload['data']['nMissing'], payload['data']['nDropped'])
    )
    return 0


def _execute(argv, stat_fn):
    """读写请求、跑完整流程并返回 ``{data, warnings}``（不碰 stdout）。"""
    if len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 diagnose.py <request.json>。')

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

    observed_spec = params.get('observed')
    simulated_spec = params.get('simulated')
    if not isinstance(observed_spec, dict):
        raise HydroError('INVALID_INPUT', '缺少必需参数 observed（或不是对象）。')
    if not isinstance(simulated_spec, dict):
        raise HydroError('INVALID_INPUT', '缺少必需参数 simulated（或不是对象）。')

    metrics = _normalize_metrics(params.get('metrics'))
    missing_policy = params.get('missingPolicy', 'error')
    if not isinstance(missing_policy, str) or missing_policy.strip().lower() not in MISSING_POLICIES:
        raise HydroError(
            'INVALID_INPUT',
            'missingPolicy 必须是 error 或 drop，收到 %r。' % (missing_policy,),
            {'allowed': list(MISSING_POLICIES)},
        )
    missing_policy = missing_policy.strip().lower()
    time_range = _normalize_time_range(params.get('timeRange'))

    # R15：会话工作目录由 JS 侧传入；只要有 path 就必须提供，否则无法校验边界
    # （「服务缺失时降级为报错而非猜测”同样适用于 Python 侧）。
    workspace_root = _optional_text(params.get('workspaceRoot'))
    allow_outside = params.get('allowDataOutsideWorkspace') is True
    _set_extra_allowed_roots(params.get('allowedRoots'))
    max_bytes = _normalize_max_bytes(params.get('maxInputBytes'))
    uses_path = isinstance(observed_spec.get('path'), str) or isinstance(simulated_spec.get('path'), str)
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

    # 无法解析的数值 token（n/a / NA / null / — / - …）按缺测处理（R7）：
    # 先收集，再按 missingPolicy 决定「报错并给出可执行建议」还是「剔除 + warning」。
    observed_problems = []
    simulated_problems = []
    observed = load_series(observed_spec, root, allow_outside, max_bytes, observed_problems)
    simulated = load_series(simulated_spec, root, allow_outside, max_bytes, simulated_problems)
    # 方案 A：同族单位在 JS 侧算好系数，读完数据立刻折算到比较单位——
    # 否则 obs m^3/s 与 sim mm/d 会算出 NSE -0.616，看着像"模型差"而不是"单位错"。
    observed = _scale_series(observed, _unit_scale(params, 'observedScale'))
    simulated = _scale_series(simulated, _unit_scale(params, 'simulatedScale'))
    unparseable = (
        summarize_unparseable('观测', observed_problems)
        + summarize_unparseable('模拟', simulated_problems)
    )
    if unparseable and missing_policy == 'error':
        raise _unparseable_error(unparseable)

    pairs, warnings, n_dropped = align_detail(observed, simulated, missing_policy)
    if time_range is not None:
        kept = filter_time_range(pairs, time_range)
        dropped_by_range = len(pairs) - len(kept)
        if dropped_by_range > 0:
            n_dropped += dropped_by_range
            warnings.append(
                'timeRange [%s, %s] 过滤丢弃了 %d 个对齐样本（未参与计算）。'
                % (time_range[0], time_range[1], dropped_by_range)
            )
        pairs = kept

    valid_pairs, n_missing = split_missing(pairs)
    if unparseable:
        warnings.extend(_unparseable_warnings(unparseable))

    if missing_policy == 'error' and n_missing > 0:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '存在 %d 个缺测（任一侧为 NaN/空值/inf），missingPolicy:"error" 下不计算。'
            % n_missing,
            {
                'nMissing': n_missing,
                'nValid': len(valid_pairs),
                'nDropped': n_dropped,
                'hint': '确认缺测是预期的，改传 missingPolicy:"drop" 剔除缺测后再算。',
            },
        )

    warnings.extend(quality_warnings(valid_pairs))

    metrics_result = compute(valid_pairs, metrics, stat_fn)

    sanitized = {}
    for name in metrics:
        value = metrics_result[name]
        if math.isnan(value) or math.isinf(value):
            sanitized[name] = None
            warnings.append(_null_metric_reason(name, valid_pairs))
        else:
            sanitized[name] = value

    data = {
        'metrics': sanitized,
        'nValid': len(valid_pairs),
        'nMissing': n_missing,
        'nDropped': n_dropped,
        # samples 口径（specs/07 §2.2）：该侧**文件真实行数**（不含表头、
        # 不含 timeRange 过滤）、也不是对齐后的长度。
        'observed': _side_block(observed_spec, len(observed[1])),
        'simulated': _side_block(simulated_spec, len(simulated[1])),
    }
    dataset = _optional_text(params.get('dataset'))
    if dataset != '':
        data['dataset'] = dataset

    return {'data': data, 'warnings': warnings}


def _null_metric_reason(name, valid_pairs):
    """指标为 null 的原因（D7）：必须具体到"为什么算不出来"，不能只说不是有限数值。

    Args:
        name: 指标名（NSE/KGE/FHV…）。
        valid_pairs: 参与计算的 ``(time, obs, sim)`` 列表。

    Returns:
        str: 面向用户的 warning。
    """
    n_valid = len(valid_pairs)
    observed = [pair[1] for pair in valid_pairs]
    simulated = [pair[2] for pair in valid_pairs]
    observed_constant = len(set(observed)) <= 1
    simulated_constant = len(set(simulated)) <= 1
    degenerate = observed_constant or simulated_constant

    if name in ('FHV', 'FLV'):
        # 上游 stat_error_i 用 round(0.98*n) 切分位：n 太小时切片为空 → NaN。
        return (
            '指标 %s 为 null：样本太少（nValid=%d），取不到 2%% 分位'
            '（上游按 round(0.98*n) 切片，小样本时切片为空）。' % (name, n_valid)
        )
    if name == 'NSE':
        if observed_constant:
            return '指标 NSE 为 null：观测为常量序列（方差为 0），NSE 的分母为 0。'
    elif name == 'KGE':
        if degenerate:
            side = '观测' if observed_constant else '模拟'
            return '指标 KGE 为 null：%s为常量序列（方差为 0），KGE 的分母无意义。' % side
    elif name in ('Corr', 'R2'):
        if degenerate:
            return '指标 %s 为 null：任一侧方差为 0，相关系数无定义。' % name
    return '指标 %s 为 null：上游返回非有限值（样本不足或序列退化），无法计算。' % name



def _unit_scale(params, key):
    """把一侧序列折算到比较单位的系数（方案 A 由 JS 侧算好下发）。

    缺失/非法一律 1.0：绝不因为一个坏字段把整个诊断打回。
    """
    raw = params.get(key)
    try:
        scale = float(raw)
    except (TypeError, ValueError):
        return 1.0
    if scale != scale or scale in (float("inf"), float("-inf")) or scale <= 0:
        return 1.0
    return scale


def _scale_series(series, scale):
    """``(times, values)`` 里把 values 乘上系数；缺测原样保留。"""
    if scale == 1.0:
        return series
    times, values = series
    scaled = []
    for value in values:
        if value is None:
            scaled.append(None)
            continue
        try:
            scaled.append(value * scale)
        except TypeError:
            scaled.append(value)
    return (times, scaled)


def _side_block(spec, samples):
    """一侧的回显块（specs/07 §2.2）：basinId / unit 原样回显，samples 为该侧真实行数。"""
    return {
        'basinId': _optional_text(spec.get('basinId')),
        'unit': _optional_text(spec.get('unit')),
        'samples': int(samples),
    }


# ----------------------------------------------------------------------
# 小工具
# ----------------------------------------------------------------------


def _normalize_metrics(raw):
    """metrics 归一：默认值、大小写不敏感、去重、保持顺序；非法即 INVALID_INPUT。"""
    if raw is None:
        return list(DEFAULT_METRICS)
    if not isinstance(raw, (list, tuple)):
        raise HydroError('INVALID_INPUT', 'metrics 必须是字符串数组。')
    if len(raw) == 0:
        raise HydroError(
            'INVALID_INPUT',
            'metrics 至少需要一项；省略即默认 %s。' % '/'.join(DEFAULT_METRICS),
            {'allowed': list(SUPPORTED_METRICS)},
        )

    selected = []
    for item in raw:
        canonical = _canonical_metric(item)
        if canonical is None:
            raise HydroError(
                'INVALID_INPUT',
                '未知指标 %r；支持的指标：%s。' % (item, '、'.join(SUPPORTED_METRICS)),
                {'allowed': list(SUPPORTED_METRICS)},
            )
        if canonical not in selected:
            selected.append(canonical)
    return selected


def _canonical_metric(value):
    """指标名大小写不敏感映射；未知返回 None。"""
    if not isinstance(value, str):
        return None
    lowered = value.strip().lower()
    if lowered == '':
        return None
    for name in SUPPORTED_METRICS:
        if name.lower() == lowered:
            return name
    return None


def _normalize_time_range(raw):
    """timeRange 归一为 ``(start, end)``；缺省返回 None。"""
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        raise HydroError('INVALID_INPUT', 'timeRange 必须是 [起始日, 结束日] 两个字符串。')
    start = _require_string(raw[0], 'timeRange[0]')
    end = _require_string(raw[1], 'timeRange[1]')
    if start > end:
        raise HydroError(
            'INVALID_INPUT',
            'timeRange 起止顺序颠倒：起始日 %s 晚于结束日 %s。' % (start, end),
        )
    return (start, end)


def _require_string(value, field):
    """取非空字符串，否则 INVALID_INPUT。"""
    if not isinstance(value, str) or value.strip() == '':
        raise HydroError('INVALID_INPUT', '%s 必须是非空字符串。' % field)
    return value.strip()


def _optional_text(value):
    """可选字符串：非字符串/空值一律归一为 ``''``。"""
    if not isinstance(value, str):
        return ''
    return value.strip()


def _text(value):
    """单元格转字符串（用于时间与列名比较）。"""
    if value is None:
        return ''
    return str(value).strip()


def _is_number(value):
    """是否为数字（bool 不算）。"""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _cell_to_value(cell, label, problems=None, column=None):
    """把单元格转浮点数：空值与**无法解析的非空 token** 一律视为缺测（R7）。

    统一规则（与 ``inspector`` 的 ``missingPct`` 口径一致）：``n/a`` / ``NA`` /
    ``null`` / ``—`` / ``-`` 等非空但不能解析成数字的 token 记作 ``NaN``，并把
    ``{'column', 'label', 'value'}`` 追加到 ``problems``，由调用方按 missingPolicy
    决定「报错并给出可执行建议」还是「剔除并计入 nMissing + warning」。

    不再直接抛 ``DATA_PARSING_FAILED``：同一份脏数据在 inspect 里是缺测、在
    diagnose 里却报错，是用户实测发现的 P0 矛盾。
    """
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
        if problems is not None:
            problems.append({
                'column': _text(column),
                'label': label,
                'value': text,
            })
        return float('nan')


# 每条 warnings/错误文案里最多展示几个示例值（避免长消息刷屏）。
UNPARSEABLE_EXAMPLE_LIMIT = 3


def summarize_unparseable(side, problems):
    """按列聚合一侧的「无法解析」记录（保持首次出现的顺序）。

    Args:
        side: ``'观测'`` 或 ``'模拟'``，用于文案。
        problems: :func:`load_series` 收集到的记录列表。

    Returns:
        list: ``[{'side', 'column', 'count', 'examples'}]``；没有记录时为空列表。
    """
    grouped = {}
    order = []
    for item in problems or []:
        column = _text(item.get('column'))
        if column not in grouped:
            grouped[column] = {'side': side, 'column': column, 'count': 0, 'examples': []}
            order.append(column)
        entry = grouped[column]
        entry['count'] += 1
        value = _text(item.get('value'))
        if value not in entry['examples'] and len(entry['examples']) < UNPARSEABLE_EXAMPLE_LIMIT:
            entry['examples'].append(value)
    return [grouped[column] for column in order]


def _unparseable_label(entry):
    """一条聚合记录的「哪里」文案：``观测侧数值列 q`` / ``观测侧数值列``。"""
    column = entry.get('column') or ''
    side = entry.get('side') or '输入数据'
    if column == '':
        return '%s侧数值列' % side
    return '%s侧数值列 %s' % (side, column)


def _unparseable_warnings(entries):
    """drop 策略下披露无法解析的 token（列名 + 示例值 + 已计入 nMissing）。"""
    warnings = []
    for entry in entries:
        examples = '、'.join(str(value) for value in entry['examples'])
        warnings.append(
            '%s 有 %d 个无法解析的值（示例：%s），已按缺测处理并计入 nMissing。'
            % (_unparseable_label(entry), entry['count'], examples)
        )
    return warnings


def _unparseable_error(entries):
    """error 策略下的可执行错误：总数 + 示例 + 两条出路。"""
    total = sum(entry['count'] for entry in entries)
    first = entries[0]
    examples = '、'.join(str(value) for value in first['examples'])
    return HydroError(
        'DATA_PARSING_FAILED',
        '%s 存在 %d 个无法解析的数值（示例：%s）。可以改成空值，'
        '或用 missingPolicy:\'drop\' 跳过。'
        % (_unparseable_label(first), total, examples),
        {
            'nUnparseable': total,
            'unparseable': entries,
            'hint': '把 n/a、—、- 这类占位符改成空单元格；确认可以丢弃时改传 '
                    'missingPolicy:"drop"（会剔除并计入 nMissing）。',
        },
    )


def _is_missing(value):
    """缺测定义（specs/07 R7 / R18）：None、NaN 与 ±inf 都算缺测。"""
    if value is None:
        return True
    try:
        return not math.isfinite(float(value))
    except (TypeError, ValueError):
        return True


def _index_of(names, target, where):
    """在表头里找列名下标；找不到 → DATA_PARSING_FAILED。"""
    for index, name in enumerate(names):
        if name == target:
            return index
    raise HydroError(
        'DATA_PARSING_FAILED',
        '%s 中不存在列 %r（可用列：%s）。' % (where, target, '、'.join(names) or '（空）'),
        {'column': target, 'available': list(names)},
    )


def _detect_time_column(names, exclude=None):
    """按列名启发式识别时间列；返回下标或 None。"""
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


def _looks_numeric_row(row):
    """整行都像数字（用于判断 CSV 是否有表头）。"""
    cells = [cell for cell in row if _text(cell) != '']
    return len(cells) > 0 and all(_is_number_or_numeric_text(cell) for cell in cells)


def _is_number_or_numeric_text(cell):
    """单元格能否解析成浮点数。"""
    if _is_number(cell):
        return True
    try:
        float(_text(cell))
        return True
    except (TypeError, ValueError):
        return False


def _looks_like_time(text):
    """形如 ``YYYY-MM-DD`` / ``YYYY-MM-DD HH:MM`` 的时间字符串。"""
    value = _text(text)
    return len(value) >= 10 and value[4] == '-' and value[7] == '-'


def _date_prefix(value):
    """取日期前缀用于 timeRange 比较（specs/07 Q3：按字符串前缀）。"""
    text = _text(value)
    if len(text) >= 10 and text[4] == '-' and text[7] == '-':
        return text[:10]
    return text


if __name__ == '__main__':
    raise SystemExit(main())