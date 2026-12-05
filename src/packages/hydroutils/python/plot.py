#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""hydroutils / plot —— 水文图脚本（specs/08）。

信封协议（specs/01-envelope §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：以 ``argv[1]`` 接收一个 JSON 文件路径，内容形如::

    {"schemaVersion": 1,
     "operation": "plot",
     "params": {"kind": "timeseries",
                "layout": "auto",              # auto | overlay | facet
                "dpi": 150, "format": "png",
                "legend": true, "chineseFont": true,
                "series": [{"input": {"path": "/abs/001.csv", "column": "q"},
                            "label": "001", "style": "--",
                            "latColumn": "lat", "lonColumn": "lon"}],
                "rainfall": {"input": {...}},   # kind=rainfall_runoff
                "flows": [{"input": {...}, "label": "q"}],
                "title": "…", "xlabel": "…", "ylabel": "…",
                "timeRange": ["2020-01-01", "2020-12-31"],
                "workspaceRoot": "/abs/session-workdir",
                "allowDataOutsideWorkspace": false,
                "maxInputBytes": 268435456},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**，不得夹杂任何其它输出::

    成功 {"ok": true, "schemaVersion": 1,
          "data": {"layout": "overlay",
                   "images": [{"name": "figure.png", "path": "/abs/path/figure.png",
                               "width": 900, "height": 450, "bytes": 51200,
                               "kind": "image"}]},
          "artifacts": [{"name": "figure.png", "path": "/abs/path/figure.png",
                         "kind": "image", "bytes": 51200}],
          "warnings": []}
    失败 {"ok": false, "error": {"code": "INVALID_INPUT", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入或参数错误 / ``1`` 执行失败。
诊断：日志、警告、第三方库输出一律写 **stderr**，stdout 必须保持干净
——matplotlib 的字体告警尤其容易污染 stdout，必须重定向到 stderr。

设计约束
========
1. **模块顶层只 import 标准库**（json/math/os/re/sys/struct/csv）：脚本必须能在
   系统 python3.9（无 matplotlib、无 hydroutils）下做语法检查与假 renderer 单测。
2. 语法兼容 **Python 3.9**：不用 ``X | Y`` 注解、不用 ``match``。
3. **``MPLCONFIGDIR`` 必须在导入 matplotlib 之前设置**：本机沙箱禁止写
   ``~/.matplotlib``，不设置会让 matplotlib 在导入期反复尝试建缓存（慢且脏）。
   调用方（JS / 冒烟脚本）可以注入自己的目录；未注入时这里指到系统临时目录。
4. ``matplotlib.use('Agg')``：无显示环境必须用非交互后端。
5. 图片**只能写进请求里给定的 ``artifactDir``**（JS 侧已原子创建该目录）。
6. 本操作**只出图，绝不算指标**（指标请用 diagnose）。

独立手工调试：``<venv>/bin/python plot.py request.json``
"""

import errno
import json
import math
import os
import re
import struct
import sys

# 产物层"写不进去"的 errno（specs/08 §4 边界条款 B14）：归 INTERNAL 而不是上游故障。
_ARTIFACT_IO_ERRNOS = frozenset(
    code for code in (
        getattr(errno, 'EACCES', None),
        getattr(errno, 'EPERM', None),
        getattr(errno, 'ENOSPC', None),
        getattr(errno, 'EROFS', None),
        getattr(errno, 'EDQUOT', None),
        getattr(errno, 'EMFILE', None),
        getattr(errno, 'ENFILE', None),
    ) if code is not None
)

# 支持的 kind，顺序与 specs/08 §2.1 / PLAN §7.4 一致；必须与 JS 侧
# `plot.logic.js` 的 PLOT_KINDS 完全相同（TC-08-34 静态比对）。
SUPPORTED_KINDS = [
    'timeseries',
    'rainfall_runoff',
    'scatter',
    'box',
    'ecdf',
    'heatmap',
    'fdc',
    'map',
]

# 布局（specs/08 §2.4）。
PLOT_LAYOUTS = ('auto', 'overlay', 'facet')

# 输出格式。
PLOT_FORMATS = ('png', 'svg')

# DPI 默认值与范围。
DEFAULT_DPI = 150
MIN_DPI = 50
MAX_DPI = 600

# 单次调用的序列数上限（与 JS 侧 MAX_SERIES 一致）。
MAX_SERIES = 12

# 量级差异阈值：超过就把 auto 布局改为 facet（specs/08 §2.4）。
MAGNITUDE_RATIO = 10.0

# 支持的输入类型与大小上限（与 diagnose 同一套）。
SUPPORTED_EXTENSIONS = ('.csv', '.json', '.npz')
DEFAULT_MAX_INPUT_BYTES = 268435456

# 时间列名的自动识别提示词。
TIME_COLUMN_HINTS = (
    'time', 'date', 'datetime', 'date_time', 'timestamp', 'day',
    '日期', '时间', '时间戳', '观测时间',
)

# 中文字体候选（与 python/probe.py 的 CHINESE_FONT_CANDIDATES 一致）。
CHINESE_FONT_CANDIDATES = (
    'SimHei',
    'Microsoft YaHei',
    'PingFang SC',
    'Heiti SC',
    'Noto Sans CJK SC',
    'WenQuanYi Zen Hei',
    'Arial Unicode MS',
    'Songti SC',
    'STHeiti',
    'Hiragino Sans GB',
)

# 各 kind 的英文默认标签（中文字体不可用时的回退值，specs/08 R11）。
DEFAULT_LABELS = {
    'timeseries': {'title': 'Time series', 'xlabel': 'Time', 'ylabel': 'Value'},
    'rainfall_runoff': {'title': 'Rainfall-runoff', 'xlabel': 'Time', 'ylabel': 'Discharge'},
    'scatter': {'title': 'Observed vs simulated', 'xlabel': 'Observed', 'ylabel': 'Simulated'},
    'box': {'title': 'Distribution', 'xlabel': '', 'ylabel': 'Value'},
    'ecdf': {'title': 'Empirical CDF', 'xlabel': 'Value', 'ylabel': 'Cumulative probability'},
    'heatmap': {'title': 'Heatmap', 'xlabel': 'Sample', 'ylabel': 'Series'},
    'fdc': {'title': 'Flow duration curve', 'xlabel': 'Exceedance probability (%)', 'ylabel': 'Flow'},
    'map': {'title': 'Map', 'xlabel': 'Longitude', 'ylabel': 'Latitude'},
}

# 判定为「输入/参数错误」的错误码，统一退出码 2。
_INPUT_ERROR_CODES = ('INVALID_INPUT', 'DATA_PARSING_FAILED', 'UNIT_MISMATCH')

# 信封协议版本。
ENVELOPE_SCHEMA_VERSION = 1

# 可镜像/可回传的图片类型（与 JS 侧 mirror.js 一致）。
IMAGE_EXTENSIONS = ('.png', '.svg')

# 中日韩字符范围（判断标签是否需要中文字体）。
_CJK_PATTERN = re.compile('[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]')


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
        sys.stderr.write('plot: ' + str(text) + '\n')
        sys.stderr.flush()
    except Exception:  # noqa: BLE001 - 诊断通道绝不影响结果
        pass


# ----------------------------------------------------------------------
# matplotlib / hydroutils 的惰性加载
# ----------------------------------------------------------------------


def _ensure_mpl_config_dir():
    """在真正导入 matplotlib **之前**确保 MPLCONFIGDIR 指向可写目录。

    matplotlib 默认写 ``~/.matplotlib``；沙箱/容器里常不可写，会在导入期
    反复重试并刷 warning。调用方可以用环境变量注入自己的目录（冒烟脚本就把
    它指到仓库内临时目录，跑完删除），这里只在未设置时兜底。

    Returns:
        str: 实际生效的 MPLCONFIGDIR。
    """
    configured = _optional_text(os.environ.get('MPLCONFIGDIR'))
    if configured != '':
        return configured
    import tempfile

    fallback = os.path.join(tempfile.gettempdir(), 'dsh-hydro-mpl')
    try:
        os.makedirs(fallback, exist_ok=True)
    except OSError:
        fallback = tempfile.gettempdir()
    os.environ['MPLCONFIGDIR'] = fallback
    return fallback


def _prepare_matplotlib():
    """设置 Agg 后端并返回 matplotlib 主模块（导入前已设好 MPLCONFIGDIR）。"""
    _ensure_mpl_config_dir()
    import matplotlib

    try:
        matplotlib.use('Agg', force=True)
    except TypeError:  # matplotlib < 3.6 没有 force 参数
        matplotlib.use('Agg')
    return matplotlib


_CARTOPY_STUB_INSTALLED = False


def _install_cartopy_stub():
    """cartopy 缺失时装一个最小 stub，让其余 7 种 kind 仍可 import hydro_plot。

    背景：``hydroutils.hydro_plot`` 在**模块顶层**就 ``import cartopy.crs`` /
    ``NaturalEarthFeature``。缺 cartopy 时整个模块都导入失败，连 timeseries 都画不了。
    这里注入空壳模块只是为了 import 成功；``map`` 走自绘路径，从不调用上游
    ``plot_map_carto``（它还需要联网下载 shapefile，见 specs/08 §7-Q1）。
    """
    global _CARTOPY_STUB_INSTALLED
    if _CARTOPY_STUB_INSTALLED:
        return
    import types

    cartopy = types.ModuleType('cartopy')
    crs = types.ModuleType('cartopy.crs')
    feature = types.ModuleType('cartopy.feature')

    class _PlateCarree(object):  # noqa: D401 - 只是占位类
        pass

    class _UnavailableFeature(object):
        def __init__(self, *args, **kwargs):
            raise RuntimeError(
                'cartopy 数据不可用：绘制地图底图需要完整的 cartopy（本插件不联网下载）。'
            )

    crs.PlateCarree = _PlateCarree
    feature.NaturalEarthFeature = _UnavailableFeature
    cartopy.crs = crs
    cartopy.feature = feature
    sys.modules['cartopy'] = cartopy
    sys.modules['cartopy.crs'] = crs
    sys.modules['cartopy.feature'] = feature
    _CARTOPY_STUB_INSTALLED = True


def _cartopy_available():
    """cartopy 是否真的可用（不是 stub）。"""
    if _CARTOPY_STUB_INSTALLED:
        return False
    try:
        import cartopy.crs  # noqa: F401
        return True
    except Exception:  # noqa: BLE001 - 缺包/缺依赖都算不可用
        return False


def _load_plot_lib():
    """惰性导入 ``hydroutils.hydro_plot``（模块顶层不 import，specs/08 §6 B）。"""
    _prepare_matplotlib()
    try:
        import hydroutils.hydro_plot as hydro_plot
    except Exception as error:  # noqa: BLE001 - 缺包或缺 cartopy
        text = str(error).lower()
        if 'cartopy' not in text:
            raise HydroError(
                'ENV_NOT_READY',
                '无法导入 hydroutils.hydro_plot：%s。' % (error,),
                {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境后重试。'},
                exit_code=1,
            )
        _diag('cartopy 缺失：装 stub 以便绘制其余 kind（map 不可用）。')
        _install_cartopy_stub()
        try:
            import hydroutils.hydro_plot as hydro_plot
        except Exception as retry_error:  # noqa: BLE001
            raise HydroError(
                'ENV_NOT_READY',
                '无法导入 hydroutils.hydro_plot：%s。' % (retry_error,),
                {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境后重试。'},
                exit_code=1,
            )
    return hydro_plot


def _detect_chinese_font():
    """探测可用的中文字体；找不到返回 None。"""
    _ensure_mpl_config_dir()
    try:
        from matplotlib import font_manager
    except Exception:  # noqa: BLE001 - 没有 matplotlib 就没字体
        return None
    try:
        installed = set()
        for font in font_manager.fontManager.ttflist:
            name = getattr(font, 'name', None)
            if isinstance(name, str):
                installed.add(name)
    except Exception:  # noqa: BLE001 - 字体表读不到不算错误
        return None
    for candidate in CHINESE_FONT_CANDIDATES:
        if candidate in installed:
            return candidate
    return None


def _apply_chinese_font(font_name):
    """把中文字体写进 rcParams（找不到就不改，由调用方回退英文）。"""
    if not font_name:
        return
    import matplotlib.pyplot as plt

    plt.rcParams['font.sans-serif'] = [font_name, 'DejaVu Sans']
    plt.rcParams['axes.unicode_minus'] = False


# ----------------------------------------------------------------------
# 序列加载
# ----------------------------------------------------------------------


def load_series(spec, root=None, allow_outside=False, max_bytes=None):
    """读取一份序列，返回 ``(times, values)``。

    Args:
        spec: DataSpec（``path`` / ``inline`` 二选一，可带 ``column`` / ``timeColumn``）。
        root: 会话工作目录（相对路径基准 + 边界校验根）。
        allow_outside: 是否允许绝对路径落在 ``root`` 之外。
        max_bytes: 输入文件大小上限。

    Returns:
        tuple: ``(times, values)``；``times`` 为字符串列表或 ``None``，
        ``values`` 为浮点列表，缺测以 ``float('nan')`` 表示。
    """
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', 'DataSpec 必须是对象，收到 %r。' % (spec,))
    inline = spec.get('inline')
    path = spec.get('path')
    if inline is not None and path is not None:
        raise HydroError('INVALID_INPUT', 'DataSpec 的 path 与 inline 只能二选一。')
    if inline is not None:
        return None, _load_inline(inline)
    if path is None:
        raise HydroError('INVALID_INPUT', 'DataSpec 需要 path 或 inline 之一。')

    resolved = _resolve_path(_require_string(path, 'path'), root, allow_outside)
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
            '不支持的文件类型 %r；只支持 %s。' % (extension or '（无扩展名）', ' / '.join(SUPPORTED_EXTENSIONS)),
            {'supported': list(SUPPORTED_EXTENSIONS), 'path': path},
        )
    _assert_file_size(resolved, max_bytes)
    if extension == '.csv':
        return _load_csv(resolved, spec)
    if extension == '.json':
        return _load_json(resolved, spec)
    return _load_npz(resolved, spec)


def load_column(spec, column, root=None, allow_outside=False, max_bytes=None):
    """按列名单独读一列（``map`` 的 lat/lon 用），返回浮点列表。"""
    if not isinstance(spec, dict):
        raise HydroError('INVALID_INPUT', 'DataSpec 必须是对象。')
    if spec.get('inline') is not None:
        raise HydroError(
            'INVALID_INPUT',
            'kind=map 需要经纬度列，inline 数据无法表达；请用 path 指向带 %r 列的 CSV。' % column,
        )
    path = _require_string(spec.get('path'), 'path')
    resolved = _resolve_path(path, root, allow_outside)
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
    if extension == '.csv':
        rows = _read_csv_rows(resolved)
        names = [_text(cell) for cell in rows[0]]
        index = _index_of(names, _require_string(column, 'column'), 'CSV 表头')
        values = []
        for row in rows[1:]:
            values.append(_cell_to_value(row[index] if index < len(row) else '', '%s 第 %d 行' % (column, len(values) + 2)))
        return values
    if extension == '.json':
        data = _read_json(resolved)
        if not isinstance(data, dict) or column not in data:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'JSON 中不存在列 %r（可用：%s）。' % (column, '、'.join(sorted(data.keys())) if isinstance(data, dict) else '（非对象）'),
                {'column': column},
            )
        series = data[column]
        if not isinstance(series, list):
            raise HydroError('DATA_PARSING_FAILED', 'JSON 列 %r 不是数组。' % column)
        return [_cell_to_value(item, 'JSON %s 第 %d 项' % (column, index + 1)) for index, item in enumerate(series)]
    if extension == '.npz':
        try:
            import numpy
        except Exception as error:  # noqa: BLE001 - 缺 numpy 属环境问题
            raise HydroError(
                'ENV_NOT_READY',
                '读取 .npz 需要 numpy：%s。' % error,
                {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境。'},
                exit_code=1,
            )
        with numpy.load(resolved, allow_pickle=False) as archive:
            if column not in archive.files:
                raise HydroError(
                    'DATA_PARSING_FAILED',
                    'npz 中不存在数组 %r（可用：%s）。' % (column, '、'.join(archive.files)),
                )
            return [float(item) for item in numpy.asarray(archive[column]).ravel().tolist()]
    raise HydroError('INVALID_INPUT', '不支持的文件类型 %r。' % extension)


def _load_inline(raw):
    """内联数组：元素必须是数字（bool 不算）。"""
    if not isinstance(raw, list):
        raise HydroError('INVALID_INPUT', 'inline 必须是数字数组。')
    values = []
    for index, item in enumerate(raw):
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise HydroError('INVALID_INPUT', 'inline 第 %d 个元素不是数字：%r。' % (index, item))
        values.append(float(item))
    return values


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
    """把 ``path`` 解析为绝对路径并校验边界（与 specs/07 R15 同规则）。"""
    if root is None or str(root).strip() == '':
        if os.path.isabs(path):
            return os.path.realpath(path)
        raise HydroError(
            'INVALID_INPUT',
            '无法解析相对路径 %r：请求未提供 workspaceRoot（会话工作目录）。' % path,
            {'path': path, 'hint': '请让调用方传入 workspaceRoot，或使用绝对路径。'},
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
            'hint': '把数据放进会话工作区（相对路径按它解析），或开启 config.allowDataOutsideWorkspace。',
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
        '输入文件 %s 有 %d 字节，超过 maxInputBytes=%d；请先切片/降采样。' % (path, size, limit),
        {
            'path': path,
            'bytes': int(size),
            'maxInputBytes': int(limit),
            'hint': '用 timeRange 或其它工具先切片，或调高 config.maxInputBytes。',
        },
    )


def _read_csv_rows(path):
    """读取 CSV 为二维字符串列表；结尾空行删除，中间空行保留（代表缺测）。"""
    import csv

    try:
        with open(path, 'r', encoding='utf-8-sig', newline='') as handle:
            rows = [list(row) for row in csv.reader(handle)]
    except UnicodeDecodeError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解码 CSV %s（%s）：文件不是 UTF-8。Excel 导出的 CSV 常为 GBK，'
            '请另存为 UTF-8 后重试。' % (path, error),
            {'path': path, 'encoding': 'utf-8', 'hint': 'Excel 另存为“CSV UTF-8”后重试。'},
        )
    except OSError as error:
        raise HydroError('DATA_PARSING_FAILED', '无法读取 CSV %s：%s。' % (path, error), {'path': path})
    while rows and not any(_text(cell) != '' for cell in rows[-1]):
        rows.pop()
    if not rows:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 为空：%s。' % path, {'path': path})
    if len(rows[0]) == 0:
        raise HydroError('DATA_PARSING_FAILED', 'CSV 表头为空：%s。' % path, {'path': path})
    return rows


def _load_csv(path, spec):
    """CSV 读取：``column`` 指定数值列，或两列（时间+数值）自动识别。"""
    rows = _read_csv_rows(path)
    names = [_text(cell) for cell in rows[0]]
    column = spec.get('column')
    time_column = spec.get('timeColumn')

    if column is not None:
        value_index = _index_of(names, _require_string(column, 'column'), 'CSV 表头')
        if time_column is not None:
            time_index = _index_of(names, _require_string(time_column, 'timeColumn'), 'CSV 表头')
        else:
            time_index = _detect_time_column(names, exclude=value_index)
        data_rows = rows[1:]
    elif len(names) == 2:
        detected = _detect_time_column(names)
        if detected is not None:
            time_index = detected
            value_index = 1 - detected
            data_rows = rows[1:]
        elif _is_numeric_row(rows[0]):
            # 无表头：第一行就是数据
            time_index = 0
            value_index = 1
            data_rows = rows
        else:
            raise HydroError(
                'INVALID_INPUT',
                '无法从两列 CSV 自动识别时间列与数值列（表头：%s）；请用 column 指定数值列。'
                % '、'.join(names),
                {'columns': names, 'hint': '传 column:"列名"；时间列可用 timeColumn 指定。'},
            )
    else:
        raise HydroError(
            'INVALID_INPUT',
            'CSV 有 %d 列，无法自动识别数值列；请用 column 指定列名（表头：%s）。'
            % (len(names), '、'.join(names) if names else '（空）'),
            {'columns': names, 'hint': '传 column:"列名" 指定要绘制的数值列。'},
        )

    times = []
    values = []
    for offset, row in enumerate(data_rows):
        values.append(_cell_to_value(row[value_index] if value_index < len(row) else '', '第 %d 行' % (offset + 2)))
        times.append(_text(row[time_index]) if time_index is not None and time_index < len(row) else '')
    return (times if time_index is not None else None), values


def _read_json(path):
    """读取 JSON（UTF-8，容忍 BOM）。"""
    try:
        with open(path, 'r', encoding='utf-8-sig') as handle:
            return json.load(handle)
    except UnicodeDecodeError as error:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '无法解码 JSON %s（%s）：文件不是 UTF-8。' % (path, error),
            {'path': path, 'hint': '另存为 UTF-8 后重试。'},
        )
    except (OSError, ValueError) as error:
        raise HydroError('DATA_PARSING_FAILED', '无法读取 JSON %s：%s。' % (path, error), {'path': path})


def _load_json(path, spec):
    """JSON 读取：``{列名: 数组}`` / 纯数组 / 记录数组（配 column）。"""
    data = _read_json(path)
    column = spec.get('column')
    time_column = spec.get('timeColumn')

    if isinstance(data, dict):
        if column is not None:
            column = _require_string(column, 'column')
            if column not in data:
                raise HydroError(
                    'DATA_PARSING_FAILED',
                    'JSON 中不存在键 %r（可用：%s）。' % (column, '、'.join(sorted(data.keys()))),
                    {'available': sorted(data.keys())},
                )
            series = data[column]
            value_label = column
        elif len(data) == 1:
            series = data[list(data.keys())[0]]
            value_label = list(data.keys())[0]
        else:
            raise HydroError(
                'INVALID_INPUT',
                'JSON 有多个键（%s），请用 column 指定。' % '、'.join(sorted(data.keys())),
                {'keys': sorted(data.keys())},
            )
        if not isinstance(series, list):
            raise HydroError('DATA_PARSING_FAILED', 'JSON 键 %r 的值不是数组。' % value_label)
        values = [_cell_to_value(item, 'JSON %s 第 %d 项' % (value_label, index + 1)) for index, item in enumerate(series)]
        times = None
        if time_column is not None:
            time_column = _require_string(time_column, 'timeColumn')
            if time_column not in data:
                raise HydroError('DATA_PARSING_FAILED', 'JSON 中不存在时间键 %r。' % time_column)
            raw_times = data[time_column]
            if not isinstance(raw_times, list) or len(raw_times) != len(values):
                raise HydroError('DATA_PARSING_FAILED', 'JSON 时间列长度与数值列长度不一致。')
            times = [_text(item) for item in raw_times]
        return times, values

    if isinstance(data, list):
        if column is not None:
            column = _require_string(column, 'column')
            values = []
            times = [] if time_column is not None else None
            for index, record in enumerate(data):
                if not isinstance(record, dict):
                    raise HydroError('DATA_PARSING_FAILED', 'JSON 数组第 %d 项不是对象。' % (index + 1))
                if column not in record:
                    raise HydroError('DATA_PARSING_FAILED', 'JSON 数组第 %d 项缺少键 %r。' % (index + 1, column))
                values.append(_cell_to_value(record[column], 'JSON 第 %d 项' % (index + 1)))
                if times is not None:
                    times.append(_text(record.get(_require_string(time_column, 'timeColumn'), '')))
            return times, values
        if any(isinstance(item, dict) for item in data):
            raise HydroError('INVALID_INPUT', 'JSON 数组元素是对象，需要用 column 指定键名。')
        return None, [_cell_to_value(item, 'JSON 第 %d 项' % (index + 1)) for index, item in enumerate(data)]

    raise HydroError('DATA_PARSING_FAILED', 'JSON 顶层必须是数组或对象，收到 %s。' % type(data).__name__)


def _load_npz(path, spec):
    """``.npz`` 读取：numpy 只在这里惰性 import。"""
    try:
        import numpy
    except Exception as error:  # noqa: BLE001 - 缺 numpy 属环境问题
        raise HydroError(
            'ENV_NOT_READY',
            '读取 .npz 需要 numpy：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境，或改用 .csv/.json。'},
            exit_code=1,
        )
    column = spec.get('column')
    time_column = spec.get('timeColumn')
    try:
        with numpy.load(path, allow_pickle=False) as archive:
            files = list(archive.files)
            if column is not None:
                column = _require_string(column, 'column')
                if column not in files:
                    raise HydroError('DATA_PARSING_FAILED', 'npz 中不存在数组 %r（可用：%s）。' % (column, '、'.join(files)))
                array = numpy.asarray(archive[column])
            elif len(files) == 1:
                array = numpy.asarray(archive[files[0]])
            else:
                raise HydroError('INVALID_INPUT', 'npz 含多个数组（%s），请用 column 指定。' % '、'.join(files))
            times = None
            if time_column is not None:
                time_column = _require_string(time_column, 'timeColumn')
                if time_column not in files:
                    raise HydroError('DATA_PARSING_FAILED', 'npz 中不存在时间数组 %r。' % time_column)
                times = [_text(item) for item in numpy.asarray(archive[time_column]).ravel().tolist()]
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - numpy 异常类型随版本变化
        raise HydroError('DATA_PARSING_FAILED', '无法读取 npz %s：%s。' % (path, error), {'path': path})
    values = [_cell_to_value(item, 'npz 第 %d 项' % (index + 1)) for index, item in enumerate(array.ravel().tolist())]
    if times is not None and len(times) != len(values):
        raise HydroError('DATA_PARSING_FAILED', 'npz 时间数组长度与数值数组不一致。')
    return times, values


# ----------------------------------------------------------------------
# 布局与标签
# ----------------------------------------------------------------------


def resolve_layout(kind, requested, series_values):
    """解析最终布局（specs/08 §2.4）。

    Args:
        kind: 图种。
        requested: ``auto`` / ``overlay`` / ``facet``。
        series_values: 每条序列的数值列表（用来算量级差）。

    Returns:
        tuple: ``(layout, warnings)``；``layout`` 是 ``overlay`` 或 ``facet``。
    """
    warnings = []
    if kind == 'rainfall_runoff':
        # 只有一条流量时走上游 plot_rainfall_runoff：单面板 + 次坐标轴，降水倒挂。
        # 多条流量才需要分面（上游只画单面板）。
        count = len(series_values)
        if count <= 1:
            return 'overlay', warnings
        if requested != 'facet':
            warnings.append(
                'kind=rainfall_runoff 有 %d 条流量序列，按流域分面（共享时间轴）。' % count
            )
        return 'facet', warnings

    count = len(series_values)
    if count <= 1:
        return 'overlay', warnings
    if requested == 'facet':
        return 'facet', warnings
    if requested == 'overlay':
        return 'overlay', warnings
    if count > 4:
        return 'facet', warnings

    ratio = _magnitude_ratio(series_values)
    if ratio > MAGNITUDE_RATIO:
        warnings.append(
            '序列量级相差 %.3g 倍（>%g），auto 布局改用 facet（叠加会压扁小量级序列）。'
            % (ratio, MAGNITUDE_RATIO)
        )
        return 'facet', warnings
    return 'overlay', warnings


def _magnitude_ratio(values_list):
    """各序列「最大绝对值」之间的比值；不足两条可比序列时返回 1.0。"""
    maxima = []
    for values in values_list:
        peaks = [abs(float(value)) for value in values if _is_finite(value)]
        if not peaks:
            continue
        peak = max(peaks)
        if peak > 0:
            maxima.append(peak)
    if len(maxima) < 2:
        return 1.0
    return max(maxima) / min(maxima)


def _contains_cjk(text):
    """文本是否含中日韩字符。"""
    return bool(_CJK_PATTERN.search(text or ''))


def _resolve_labels(kind, params, cjk_available):
    """解析标题与轴标签，并在字体缺失时回退英文（specs/08 R11）。

    Returns:
        tuple: ``(labels, warnings)``；``labels`` 含 ``title/xlabel/ylabel/legend``。
    """
    defaults = DEFAULT_LABELS.get(kind, {'title': '', 'xlabel': '', 'ylabel': ''})
    labels = {}
    warnings = []
    fallback_used = False
    for field in ('title', 'xlabel', 'ylabel'):
        raw = _optional_text(params.get(field))
        if raw == '':
            labels[field] = defaults.get(field, '')
            continue
        if not cjk_available and _contains_cjk(raw):
            labels[field] = defaults.get(field, '')
            fallback_used = True
            continue
        labels[field] = raw
    if fallback_used:
        warnings.append('中文字体不可用：标题/轴标签已回退为英文（避免图上出现方块）。')
    labels['legend'] = params.get('legend') is not False
    return labels, warnings


# ----------------------------------------------------------------------
# 图片尺寸
# ----------------------------------------------------------------------


def _image_dimensions(path, fmt):
    """从写出的图片文件头读回尺寸（PNG 解析 IHDR，SVG 解析 width/height）。"""
    if fmt == 'svg':
        return _svg_dimensions(path)
    return _png_dimensions(path)


def _png_dimensions(path):
    """PNG：IHDR 的 width/height（大端 4 字节）。"""
    try:
        with open(path, 'rb') as handle:
            head = handle.read(33)
    except OSError as error:
        raise HydroError('UPSTREAM_ERROR', '无法读取图片 %s：%s。' % (path, error), exit_code=1)
    if len(head) < 24 or head[:8] != b'\x89PNG\r\n\x1a\n' or head[12:16] != b'IHDR':
        raise HydroError('UPSTREAM_ERROR', '写出的文件不是合法 PNG：%s。' % path, exit_code=1)
    width, height = struct.unpack('>II', head[16:24])
    return int(width), int(height)


def _svg_dimensions(path):
    """SVG：解析根元素上的 width/height（可带单位，取数值部分）。"""
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as handle:
            head = handle.read(8192)
    except OSError as error:
        raise HydroError('UPSTREAM_ERROR', '无法读取图片 %s：%s。' % (path, error), exit_code=1)
    width = _svg_attribute(head, 'width')
    height = _svg_attribute(head, 'height')
    if width <= 0 or height <= 0:
        raise HydroError(
            'UPSTREAM_ERROR',
            'SVG 根元素缺少可解析的 width/height：%s。' % path,
            {'hint': '上游绘图库可能写成了 viewBox-only 的 SVG；改用 format:"png" 或升级 matplotlib。'},
            exit_code=1,
        )
    return width, height


def _svg_attribute(text, name):
    """取 SVG 属性中的数值部分（如 ``width="800pt"`` → 800）。"""
    match = re.search(r'\b%s\s*=\s*"([0-9]+(?:\.[0-9]+)?)' % name, text)
    if match is None:
        return 0
    try:
        return int(round(float(match.group(1))))
    except ValueError:
        return 0


# ----------------------------------------------------------------------
# 渲染器
# ----------------------------------------------------------------------


class MatplotlibRenderer(object):
    """真机渲染器：需要 matplotlib + hydroutils（惰性导入）。

    只有 ``render(job)`` 是公开接口；测试用假 renderer 替换它，因此本类的绘图
    细节由 ``scripts/smoke-plot.mjs`` 在真机 venv 上覆盖。
    """

    def __init__(self, plot_lib=None):
        self._plot_lib = plot_lib
        self._font = None

    # -- 公共入口 ----------------------------------------------------

    def render(self, job):
        """按 ``job['kind']`` 画一张图并写到 ``job['outPath']``。"""
        lib = self._lib()
        self._prepare_font(job)
        kind = job['kind']
        dispatch = {
            'timeseries': self._render_timeseries,
            'rainfall_runoff': self._render_rainfall_runoff,
            'scatter': self._render_scatter,
            'box': self._render_box,
            'ecdf': self._render_ecdf,
            'heatmap': self._render_heatmap,
            'fdc': self._render_fdc,
            'map': self._render_map,
        }
        method = dispatch.get(kind)
        if method is None:
            raise HydroError('INVALID_INPUT', '未知的 kind %r。' % (kind,))
        method(job, lib)

    # -- 基础设施 ----------------------------------------------------

    def _lib(self):
        if self._plot_lib is None:
            self._plot_lib = _load_plot_lib()
        return self._plot_lib

    def _prepare_font(self, job):
        if job.get('chineseFont') is not True:
            return
        font = _detect_chinese_font()
        if font is not None:
            _apply_chinese_font(font)
            job['font'] = font

    def _save(self, fig, job):
        import matplotlib.pyplot as plt

        fig.savefig(job['outPath'], dpi=job['dpi'])
        plt.close(fig)

    def _pyplot(self):
        import matplotlib.pyplot as plt

        return plt

    def _numpy(self):
        import numpy

        return numpy

    @staticmethod
    def _time_axis(series):
        times = series.get('times')
        if times is None:
            return list(range(len(series['values'])))
        converted = _datetime_axis(times)
        return converted if converted is not None else list(times)

    def _style_time_axes(self, ax, axis_values, dated):
        """把时间轴刻度和网格压回可读状态（上游默认给的是"每个点一个刻度"）。

        上游 ``plot_ts`` 只做 ``plt.xticks(fontsize=16)`` / ``plt.grid()``：刻度密度
        交给默认 Locator。x 若是字符串（分类轴），matplotlib 就给**每个数据点**一个
        刻度——730 天日值 = 730 个日期标签 + 730 条竖直网格线，整张图被灰线糊住、
        标签互相重叠（真机 CAMELS 两年日值即如此，用户反馈"横坐标重叠 + 背景发灰"）。
        """
        import matplotlib.dates as mdates

        if dated:
            locator = mdates.AutoDateLocator(minticks=3, maxticks=7)
            ax.xaxis.set_major_locator(locator)
            ax.xaxis.set_major_formatter(mdates.DateFormatter(_date_format_for(axis_values)))
        ax.tick_params(axis='x', labelsize=9)
        ax.tick_params(axis='y', labelsize=10)
        ax.xaxis.label.set_size(11)
        ax.yaxis.label.set_size(11)
        if ax.get_title():
            ax.title.set_size(12)
        legend = ax.get_legend()
        if legend is not None:
            for text in legend.get_texts():
                text.set_size(9)
        # 网格：浅灰细线、压在数据下面；默认 #b0b0b0 会盖过 1.2pt 的曲线。
        ax.set_axisbelow(True)
        ax.grid(True, color='0.85', linewidth=0.6)

    @staticmethod
    def _finite(value):
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))

    def _clean_values(self, series):
        numpy = self._numpy()
        return numpy.asarray([float(value) for value in series['values'] if self._finite(value)], dtype=float)

    # -- 各 kind -----------------------------------------------------

    def _render_timeseries(self, job, lib):
        plt = self._pyplot()
        numpy = self._numpy()
        series = job['series']
        dash = [item.get('style') == '--' for item in series]
        if job['layout'] == 'facet' and len(series) > 1:
            fig, axes = plt.subplots(len(series), 1, figsize=job['figSize'], sharex=True, squeeze=False)
            for index, item in enumerate(series):
                ax = axes[index][0]
                lib.plot_ts(
                    [self._time_axis(item)],
                    [numpy.asarray(item['values'], dtype=float)],
                    ax=ax,
                    leg_lst=[item['label']] if job['legend'] else None,
                    title=None,
                    xlabel=None,
                    ylabel=job['ylabel'] or item.get('unit') or None,
                    linewidth=1.2,
                    dash_lines=[dash[index]],
                )
            axes[-1][0].set_xlabel(job['xlabel'])
            if job['title']:
                fig.suptitle(job['title'])
            for index in range(len(series)):
                axis_values = self._time_axis(series[index])
                self._style_time_axes(axes[index][0], axis_values, not isinstance(axis_values, list))
        else:
            # 关键：t 统一为「每条序列一条时间数组」，并显式传 dash_lines，
            # 绕开上游 plot_ts 的 len(t) / len(y) 不一致陷阱（specs/08 R13）。
            series_axis = [self._time_axis(item) for item in series]
            fig, _ax = lib.plot_ts(
                series_axis,
                [numpy.asarray(item['values'], dtype=float) for item in series],
                leg_lst=[item['label'] for item in series] if job['legend'] else None,
                title=job['title'] or None,
                xlabel=job['xlabel'] or None,
                ylabel=job['ylabel'] or None,
                fig_size=job['figSize'],
                linewidth=1.2,
                dash_lines=dash,
            )
            self._style_time_axes(_ax, series_axis[0], not isinstance(series_axis[0], list))
        self._save(fig, job)

    def _render_rainfall_runoff(self, job, lib):
        numpy = self._numpy()
        rainfall = job['rainfall'] or {}
        flows = job['flows'] or []
        p = numpy.asarray([float(value) for value in rainfall.get('values', [])], dtype=float)
        if p.size == 0 or not numpy.any(numpy.isfinite(p)):
            raise HydroError('DATA_PARSING_FAILED', 'rainfall 序列没有有效数值，无法绘制降水-径流图。')
        times = self._time_axis(rainfall) if rainfall.get('times') is not None else list(range(len(p)))

        if len(flows) == 1:
            # 上游陷阱：plot_rainfall_runoff 内部 `tt = t[k] if type(t) is list else t`，
            # 因此单流量时必须传**数组**而不是 list，否则 tt 会退化成第一个日期（形状 1）。
            fig, _ax = lib.plot_rainfall_runoff(
                numpy.asarray(times),
                p,
                [numpy.asarray(flows[0]['values'], dtype=float)],
                leg_lst=[flows[0]['label']],
                title=job['title'] or None,
                xlabel=job['xlabel'] or None,
                ylabel=job['ylabel'] or None,
                prcp_ylabel='prcp(mm/day)',
                prcp_interval=_prcp_interval(p),
            )
            self._style_time_axes(_ax, times, not isinstance(times, list))
            self._save(fig, job)
            return

        # 上游只支持单面板；多流量序列自绘多面板（共享 x，降水倒挂）。
        plt = self._pyplot()
        fig, axes = plt.subplots(len(flows), 1, figsize=job['figSize'], sharex=True, squeeze=False)
        max_pre = float(numpy.nanmax(p))
        interval = _prcp_interval(p)
        for index, item in enumerate(flows):
            ax = axes[index][0]
            q = numpy.asarray(item['values'], dtype=float)
            ax.plot(times, q, color='k', linewidth=1.0, label=item['label'])
            ax.set_ylabel(job['ylabel'] or item.get('unit') or 'Discharge')
            ax2 = ax.twinx()
            ax2.fill_between(times, 0, -p, step='mid', color='b', alpha=0.5)
            ax2.set_ylim(-max_pre * 5, 0)
            ticks = numpy.arange(0, max_pre, interval)
            ax2.set_yticks(-1 * ticks)
            ax2.set_yticklabels(['%g' % value for value in ticks])
            ax2.set_ylabel('prcp(mm/day)', fontsize=8, loc='top')
            if job['legend']:
                ax.legend(loc='upper left', fontsize=9)
            ax.grid(True)
        axes[-1][0].set_xlabel(job['xlabel'] or 'Time')
        if job['title']:
            fig.suptitle(job['title'])
        dated = not isinstance(times, list)
        for index in range(len(flows)):
            self._style_time_axes(axes[index][0], times, dated)
        self._save(fig, job)

    @staticmethod
    def _style_scalar_axes(ax):
        """把数值轴从上游的「每 0.1 一个刻度 + 灰底」压回可读状态。

        上游 ``plot_scatter_with_11line`` 里是 ``plt.xticks(np.arange(x0, x1, 0.1))``：
        数据范围 0–15 时会画 150 个刻度标签并互相重叠，还把 axes 底色设成 whitesmoke。
        真机 CADELS 观测/模拟散点即如此（与用户此前反馈的"横坐标重叠 + 背景发灰"同源）。
        """
        from matplotlib.ticker import MaxNLocator

        ax.set_facecolor('white')
        for axis in (ax.xaxis, ax.yaxis):
            axis.set_major_locator(MaxNLocator(nbins=6))
        ax.tick_params(labelsize=10)
        ax.grid(True, color='0.85', linewidth=0.6)
        for side in ('left', 'bottom'):
            ax.spines[side].set_visible(True)
            ax.spines[side].set_linewidth(0.8)

    def _render_scatter(self, job, lib):
        numpy = self._numpy()
        series = job['series']
        pairs = []
        for index in range(0, len(series) - 1, 2):
            left = numpy.asarray(series[index]['values'], dtype=float)
            right = numpy.asarray(series[index + 1]['values'], dtype=float)
            length = min(left.size, right.size)
            pairs.append((left[:length], right[:length], series[index]['label'], series[index + 1]['label']))
        if not pairs:
            raise HydroError('INVALID_INPUT', 'kind=scatter 需要成对的序列（观测与模拟）。')

        if len(pairs) == 1:
            left, right, _left_label, _right_label = pairs[0]
            low, high = _value_range([left, right])
            fig, _ax = lib.plot_scatter_with_11line(
                left,
                right,
                xlim=[low, high],
                ylim=[low, high],
                xlabel=job['xlabel'] or None,
                ylabel=job['ylabel'] or None,
            )
            self._style_scalar_axes(_ax)
            self._save(fig, job)
            return

        plt = self._pyplot()
        fig, axes = plt.subplots(1, len(pairs), figsize=job['figSize'], squeeze=False)
        for index, (left, right, left_label, right_label) in enumerate(pairs):
            ax = axes[0][index]
            low, high = _value_range([left, right])
            ax.scatter(left, right, s=10, c='tab:blue')
            ax.plot([low, high], [low, high], 'k--', linewidth=1)
            ax.set_xlim(low, high)
            ax.set_ylim(low, high)
            ax.set_xlabel(left_label)
            ax.set_ylabel(right_label)
            self._style_scalar_axes(ax)
        if job['title']:
            fig.suptitle(job['title'])
        fig.tight_layout()
        self._save(fig, job)

    def _render_box(self, job, lib):
        numpy = self._numpy()
        series = job['series']
        data = []
        labels = []
        for item in series:
            values = numpy.asarray([float(value) for value in item['values'] if self._finite(value)], dtype=float)
            if values.size == 0:
                raise HydroError('DATA_PARSING_FAILED', '序列 %s 没有有效数值，无法画箱线图。' % item['label'])
            data.append([values])
            labels.append(item['label'])
        fig = lib.plot_boxes_matplotlib(
            data,
            label1=labels,
            label2=None,
            figsize=job['figSize'],
            ylabel=[job['ylabel'] or item.get('unit') or 'Value' for item in series],
            show_median=True,
        )
        if job['title']:
            fig.suptitle(job['title'])
        self._save(fig, job)

    def _render_ecdf(self, job, lib):
        numpy = self._numpy()
        series = job['series']
        xs = []
        ys = []
        legends = []
        for item in series:
            values = numpy.asarray([float(value) for value in item['values'] if self._finite(value)], dtype=float)
            if values.size == 0:
                raise HydroError('DATA_PARSING_FAILED', '序列 %s 没有有效数值，无法画 ECDF。' % item['label'])
            sorted_values = numpy.sort(values)
            cumulative = numpy.arange(1, sorted_values.size + 1) / float(sorted_values.size)
            xs.append(sorted_values.tolist())
            ys.append(cumulative.tolist())
            legends.append(item['label'])

        low, high = _value_range([numpy.asarray(x, dtype=float) for x in xs])
        span = high - low
        if span <= 0:
            low, high = low - 0.5, high + 0.5
            span = 1.0
        fig, _ax = lib.plot_ecdfs_matplot(
            xs,
            ys,
            legends=legends if job['legend'] else None,
            colors=_color_string(len(xs)),
            dash_lines=[item.get('style') == '--' for item in series],
            x_str=job['xlabel'],
            y_str=job['ylabel'],
            x_interval=max(span / 8.0, 1e-6),
            y_interval=0.1,
            x_lim=(low, high),
            y_lim=(0.0, 1.0),
            show_legend=job['legend'],
            fig_size=job['figSize'],
        )
        if job['title']:
            fig.suptitle(job['title'])
        self._save(fig, job)

    def _render_heatmap(self, job, lib):
        numpy = self._numpy()
        series = job['series']
        lengths = [len(item['values']) for item in series]
        width = min(lengths) if lengths else 0
        if width == 0:
            raise HydroError('DATA_PARSING_FAILED', 'heatmap 的序列没有数据。')
        # 长度不一致的 warning 由 _execute 统一给出（与渲染器解耦，见 _disclose_shape_risks）。
        matrix = numpy.asarray(
            [[float(item['values'][column]) for column in range(width)] for item in series],
            dtype=float,
        )
        try:
            import pandas
        except Exception as error:  # noqa: BLE001 - 缺 pandas 属环境问题
            raise HydroError(
                'ENV_NOT_READY',
                'heatmap 需要 pandas：%s。' % error,
                {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境。'},
                exit_code=1,
            )
        frame = pandas.DataFrame(
            matrix,
            index=[item['label'] for item in series],
            columns=[str(index) for index in range(width)],
        )
        annotate = width <= 12 and len(series) <= 12
        lib.plot_heat_map(
            frame,
            fig_size=job['figSize'],
            annot=annotate,
            fmt='.2f',
            xticklabels=width <= 30,
            yticklabels=True,
        )
        fig = self._pyplot().gcf()
        if job['title']:
            fig.suptitle(job['title'])
        self._save(fig, job)

    def _render_fdc(self, job, lib):
        numpy = self._numpy()
        series = job['series']
        cal_fdc = _resolve_cal_fdc(lib)
        rows = []
        for item in series:
            values = numpy.asarray([float(value) if self._finite(value) else numpy.nan for value in item['values']], dtype=float)
            rows.append(values)
        width = max(len(row) for row in rows) if rows else 0
        padded = numpy.full((len(rows), max(width, 1)), numpy.nan)
        for index, row in enumerate(rows):
            padded[index, : len(row)] = row
        quantiles = 100
        curves = cal_fdc(padded, quantile_num=quantiles)
        # 横轴用百分数（0–100），与水文惯例和轴标签一致。
        # 早期实现是 0–0.99 的小数却配了「超过概率 (%)」的标签，读图像 100 倍偏差。
        exceedance = numpy.arange(quantiles) / float(quantiles) * 100.0

        plt = self._pyplot()
        if job['layout'] == 'facet' and len(series) > 1:
            fig, axes = plt.subplots(len(series), 1, figsize=job['figSize'], sharex=True, squeeze=False)
            for index, item in enumerate(series):
                ax = axes[index][0]
                ax.plot(exceedance, curves[index], color=_color_string(1), linewidth=1.2)
                ax.set_ylabel(job['ylabel'] or item.get('unit') or 'Flow')
                ax.grid(True)
            axes[-1][0].set_xlabel(job['xlabel'])
        else:
            fig, ax = plt.subplots(figsize=job['figSize'])
            colors = _color_string(len(series))
            for index, item in enumerate(series):
                ax.plot(exceedance, curves[index], color=colors[index], linewidth=1.2, label=item['label'])
            ax.set_xlabel(job['xlabel'])
            ax.set_ylabel(job['ylabel'])
            ax.grid(True)
            if job['legend'] and len(series) > 1:
                ax.legend(fontsize=9)
        if job['title']:
            fig.suptitle(job['title'])
        fig.tight_layout()
        self._save(fig, job)

    def _render_map(self, job, lib):
        numpy = self._numpy()
        if not _cartopy_available():
            raise HydroError(
                'INVALID_INPUT',
                'kind=map 需要 cartopy，但当前环境缺少它。',
                {'hint': '调用 hydro_workspace({action:"ensure"}) 重装环境以装上 cartopy。'},
            )
        import cartopy.crs as ccrs

        plt = self._pyplot()
        item = job['series'][0]
        values = numpy.asarray(item['values'], dtype=float)
        latitude = numpy.asarray(item.get('lat') or [], dtype=float)
        longitude = numpy.asarray(item.get('lon') or [], dtype=float)
        if latitude.size != values.size or longitude.size != values.size:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'map 的经纬度列长度与数值列不一致（lat=%d, lon=%d, value=%d）。'
                % (latitude.size, longitude.size, values.size),
                {'hint': '确认 latColumn/lonColumn 指向的列与 column 指向的数值列行数相同。'},
            )
        fig = plt.figure(figsize=job['figSize'])
        ax = fig.add_subplot(1, 1, 1, projection=ccrs.PlateCarree())
        lon_min, lon_max = float(numpy.min(longitude)), float(numpy.max(longitude))
        lat_min, lat_max = float(numpy.min(latitude)), float(numpy.max(latitude))
        pad_lon = max((lon_max - lon_min) * 0.05, 0.5)
        pad_lat = max((lat_max - lat_min) * 0.05, 0.5)
        try:
            ax.set_extent(
                [lon_min - pad_lon, lon_max + pad_lon, lat_min - pad_lat, lat_max + pad_lat],
                crs=ccrs.PlateCarree(),
            )
            ax.gridlines(draw_labels=True, linewidth=0.3)
        except Exception:  # noqa: BLE001 - 网格/范围失败不影响散点
            pass
        scatter = ax.scatter(
            longitude,
            latitude,
            c=values,
            s=24,
            cmap='jet',
            transform=ccrs.PlateCarree(),
        )
        fig.colorbar(scatter, ax=ax, shrink=0.75)
        if job['title']:
            ax.set_title(job['title'])
        # 底图（海岸线/行政界）需要联网下载 NaturalEarth 数据：本插件明确不联网。
        job.setdefault('warnings', []).append(
            'map 未绘制海岸线/行政界（需要 NaturalEarth 底图数据；本插件不联网下载），仅显示投影散点与经纬网。'
        )
        self._save(fig, job)


_DATE_LIKE = re.compile(r'^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2})?')


def _datetime_axis(times):
    """日期字符串 → ``numpy.datetime64`` 数组；不是日期就返回 ``None``。

    为什么必须转：matplotlib 把**字符串** x 值当分类轴，一个数据点一个刻度。
    730 天日值就会得到 730 个日期标签 + 730 条竖直网格线（图面发灰、标签重叠）。
    转成 datetime64 之后才走真正的日期轴，交给 AutoDateLocator 控制密度。
    """
    if times is None or len(times) == 0:
        return None
    first = times[0]
    if not isinstance(first, str) or not _DATE_LIKE.match(first.strip()):
        return None
    try:
        import numpy

        return numpy.asarray([str(item) for item in times]).astype('datetime64[ns]')
    except Exception:  # noqa: BLE001 - 解析不了就退回原始值
        return None


def _date_format_for(axis_values):
    """按时间跨度挑日期标签格式（避免只显示 "Jul" 这种没年份的标签）。"""
    if not isinstance(axis_values, __import__('numpy').ndarray) or axis_values.size < 2:
        return '%Y-%m-%d'
    import numpy

    span = float((axis_values.max() - axis_values.min()) / numpy.timedelta64(1, 'D'))
    if span < 2:
        return '%m-%d %H:%M'
    if span < 120:
        return '%m-%d'
    if span < 1100:
        return '%Y-%m'
    return '%Y'


def _prcp_interval(precipitation):
    """降水轴刻度间隔：按量级挑一个"整"数，避免刻度挤成一团。"""
    peaks = [float(value) for value in precipitation if math.isfinite(float(value))]
    if not peaks:
        return 20
    peak = max(peaks)
    for candidate in (5, 10, 20, 50, 100, 200, 500):
        if peak / candidate < 8:
            return candidate
    return max(int(peak / 6), 1)


def _value_range(arrays):
    """若干数组的公共数值范围（用于 1:1 散点与 ECDF 的坐标轴）。"""
    numpy = _lazy_numpy()
    values = []
    for array in arrays:
        cleaned = numpy.asarray([float(value) for value in numpy.ravel(array) if numpy.isfinite(float(value))], dtype=float)
        if cleaned.size > 0:
            values.append(cleaned)
    if not values:
        return 0.0, 1.0
    low = float(min(float(numpy.min(item)) for item in values))
    high = float(max(float(numpy.max(item)) for item in values))
    if not math.isfinite(low) or not math.isfinite(high):
        return 0.0, 1.0
    if high <= low:
        return low - 0.5, high + 0.5
    pad = (high - low) * 0.02
    return low - pad, high + pad


def _lazy_numpy():
    """延迟拿 numpy（渲染路径专用）。"""
    import numpy

    return numpy


def _resolve_cal_fdc(plot_lib):
    """取上游 ``cal_fdc``（在 hydro_stat 里；上游只算不画）。"""
    candidate = getattr(plot_lib, 'cal_fdc', None)
    if callable(candidate):
        return candidate
    try:
        from hydroutils.hydro_stat import cal_fdc
    except Exception as error:  # noqa: BLE001 - 缺包属环境问题
        raise HydroError(
            'ENV_NOT_READY',
            '无法导入 hydroutils.hydro_stat.cal_fdc：%s。' % error,
            {'hint': '调用 hydro_workspace({action:"ensure"}) 准备环境后重试。'},
            exit_code=1,
        )
    return cal_fdc


def _color_string(count):
    """上游调色板字符串（r/b/k/g/c/m/y），长度覆盖 ``count``。"""
    palette = 'rbkgcmy'
    repeats = int(math.ceil(max(count, 1) / float(len(palette))))
    return (palette * repeats)[: max(count, 1)]


# ----------------------------------------------------------------------
# 编排
# ----------------------------------------------------------------------


def _fig_size(kind, layout, count):
    """按 kind / 布局 / 序列数给一个可读的画布尺寸（英寸）。"""
    if kind == 'map':
        return (6.5, 6.5)
    if kind == 'heatmap':
        return (8.0, max(3.5, 0.7 * count + 2.0))
    if kind == 'scatter' and count > 2:
        return (4.0 * int(math.ceil((count - 1) / 2.0)), 4.0)
    if layout == 'facet' and count > 1:
        return (9.0, max(2.6 * count, 3.5))
    return (9.0, 4.5)



def _unit_scale(meta):
    """本图目标单位的换算系数（方案 A：同族自动换算，跨族在 JS 侧已拒绝）。

    ``unitScale`` 由 JS 侧 ``unit-plan.js`` 算出并随序列下发；缺失或非法一律 1.0，
    绝不因为一个坏字段把整张图打回。
    """
    raw = meta.get("unitScale") if isinstance(meta, dict) else None
    try:
        scale = float(raw)
    except (TypeError, ValueError):
        return 1.0
    if scale != scale or scale in (float("inf"), float("-inf")) or scale <= 0:
        return 1.0
    return scale


def _apply_unit_scale(values, scale):
    """把序列值乘上换算系数；缺测（None/NaN）原样保留。"""
    if scale == 1.0:
        return values
    scaled = []
    for value in values:
        if value is None:
            scaled.append(None)
            continue
        try:
            scaled.append(value * scale)
        except TypeError:
            scaled.append(value)
    return scaled


def _series_input(item):
    """从 series 项里取出 ``(DataSpec, 元数据)``，兼容 ``{input: …}`` 与扁平写法。"""
    if not isinstance(item, dict):
        raise HydroError('INVALID_INPUT', 'series 的每一项必须是对象，收到 %r。' % (item,))
    if isinstance(item.get('input'), dict):
        return item['input'], item
    return item, {}


def _load_one(payload, field, root, allow_outside, max_bytes, time_range, cjk_available, warnings):
    """读一条序列并组装渲染用结构（时间过滤就地生效）。"""
    spec, meta = _series_input(payload)
    try:
        times, values = load_series(spec, root, allow_outside, max_bytes)
    except HydroError as error:
        error.details.setdefault('field', field)
        raise
    if not values:
        raise HydroError(
            'DATA_PARSING_FAILED',
            '%s 没有读到任何数据。' % field,
            {'field': field, 'hint': '确认文件非空且 column 指向数值列。'},
        )
    times = _apply_time_range(times, values, time_range, field, warnings)
    values = _apply_unit_scale(values, _unit_scale(meta))
    label = _optional_text(meta.get('label'))
    if label == '':
        label = _optional_text(spec.get('basinId'))
    if label == '':
        label = field
    if not cjk_available and _contains_cjk(label):
        label = field
        warnings.append('序列标签含中文但没有中文字体，已改用英文标签。')
    return {
        'label': label,
        'times': times,
        'values': values,
        'unit': _optional_text(spec.get('unit')),
        'style': _optional_text(meta.get('style')),
        'latColumn': _optional_text(meta.get('latColumn')) or 'lat',
        'lonColumn': _optional_text(meta.get('lonColumn')) or 'lon',
    }


def _load_map_series(payload, root, allow_outside, max_bytes, time_range, cjk_available, warnings):
    """``kind=map`` 专用：数值列 + 经纬度列一起读、一起按 timeRange 过滤。"""
    spec, meta = _series_input(payload)
    lat_column = _optional_text(meta.get('latColumn')) or 'lat'
    lon_column = _optional_text(meta.get('lonColumn')) or 'lon'
    try:
        times, values = load_series(spec, root, allow_outside, max_bytes)
        latitudes = load_column(spec, lat_column, root, allow_outside, max_bytes)
        longitudes = load_column(spec, lon_column, root, allow_outside, max_bytes)
    except HydroError as error:
        error.details.setdefault('field', 'series[0]')
        raise
    if len(latitudes) != len(values) or len(longitudes) != len(values):
        raise HydroError(
            'DATA_PARSING_FAILED',
            'map 的经纬度列长度与数值列不一致（lat=%d, lon=%d, value=%d）。'
            % (len(latitudes), len(longitudes), len(values)),
            {'hint': '确认 latColumn/lonColumn 指向的列与 column 指向的数值列行数相同。'},
        )
    values = _apply_unit_scale(values, _unit_scale(meta))
    if time_range is not None:
        if times is None:
            raise HydroError(
                'INVALID_INPUT',
                'map 没有时间列，无法应用 timeRange。',
                {'field': 'series[0]', 'hint': '给该序列指定 timeColumn，或去掉 timeRange。'},
            )
        start, end = time_range
        keep = [start <= _date_prefix(stamp) <= end for stamp in times]
        kept = sum(1 for flag in keep if flag)
        if kept == 0:
            raise HydroError(
                'DATA_PARSING_FAILED',
                'timeRange [%s, %s] 过滤后 map 没有样本。' % (start, end),
                {'hint': '放宽 timeRange，或确认时间列确实落在该区间内。'},
            )
        if kept != len(values):
            warnings.append('timeRange [%s, %s] 从 map 丢弃了 %d 个样本。' % (start, end, len(values) - kept))
        times = [stamp for stamp, flag in zip(times, keep) if flag]
        values = [value for value, flag in zip(values, keep) if flag]
        latitudes = [value for value, flag in zip(latitudes, keep) if flag]
        longitudes = [value for value, flag in zip(longitudes, keep) if flag]

    label = _optional_text(meta.get('label')) or _optional_text(spec.get('basinId')) or 'series-1'
    if not cjk_available and _contains_cjk(label):
        label = 'series-1'
        warnings.append('序列标签含中文但没有中文字体，已改用英文标签。')
    return {
        'label': label,
        'times': times,
        'values': values,
        'lat': latitudes,
        'lon': longitudes,
        'unit': _optional_text(spec.get('unit')),
        'style': _optional_text(meta.get('style')),
        'latColumn': lat_column,
        'lonColumn': lon_column,
    }


def _apply_time_range(times, values, time_range, field, warnings):
    """按 ``timeRange`` 过滤（就地把 ``values`` 换成过滤后的列表），返回新的 ``times``。"""
    if time_range is None:
        return times
    if times is None:
        raise HydroError(
            'INVALID_INPUT',
            '%s 没有时间列，无法应用 timeRange。' % field,
            {'field': field, 'hint': '给该序列指定 timeColumn，或去掉 timeRange。'},
        )
    start, end = time_range
    kept_times = []
    kept_values = []
    for stamp, value in zip(times, values):
        if start <= _date_prefix(stamp) <= end:
            kept_times.append(stamp)
            kept_values.append(value)
    if not kept_values:
        raise HydroError(
            'DATA_PARSING_FAILED',
            'timeRange [%s, %s] 过滤后 %s 没有样本。' % (start, end, field),
            {'field': field, 'hint': '放宽 timeRange，或确认时间列确实落在该区间内。'},
        )
    dropped = len(values) - len(kept_values)
    if dropped > 0:
        warnings.append('timeRange [%s, %s] 从 %s 丢弃了 %d 个样本。' % (start, end, field, dropped))
    values[:] = kept_values
    return kept_times


def run_plot(params, artifact_dir, renderer=None, plot_lib=None):
    """执行一次绘制，返回 ``{data, artifacts, warnings}``（不碰 stdout）。

    Args:
        params: 请求参数（形状见模块 docstring）。
        artifact_dir: 图片落地目录（必须绝对路径）。
        renderer: 可注入的渲染器（测试用假实现）；缺省用 :class:`MatplotlibRenderer`。
        plot_lib: 可注入的 ``hydroutils.hydro_plot``；缺省惰性导入。

    Returns:
        dict: ``{data: {layout, images}, artifacts: [...], warnings: [...]}``。

    Raises:
        HydroError: 参数/数据/上游错误。
    """
    if not isinstance(params, dict):
        raise HydroError('INVALID_INPUT', '请求体缺少 params 对象。')
    if not isinstance(artifact_dir, str) or not os.path.isabs(artifact_dir):
        raise HydroError(
            'INVALID_INPUT',
            'artifactDir 必须是绝对路径，收到 %r。' % (artifact_dir,),
            {'hint': '由 JS 侧传 staging 目录的绝对路径。'},
        )

    kind = _normalize_kind(params.get('kind'))
    requested_layout = _normalize_layout(params.get('layout'))
    fmt = _normalize_format(params.get('format'))
    dpi = _normalize_dpi(params.get('dpi'))
    time_range = _normalize_time_range(params.get('timeRange'))
    root = _optional_text(params.get('workspaceRoot')) or None
    allow_outside = params.get('allowDataOutsideWorkspace') is True
    _set_extra_allowed_roots(params.get('allowedRoots'))
    max_bytes = _normalize_max_bytes(params.get('maxInputBytes'))
    # 中文能力由 JS 侧的环境探测给出；真机渲染时再确认一次字体确实存在
    # （fake renderer 的测试环境没有 matplotlib，此时以 JS 的能力为准）。
    warnings = []
    cjk_available = params.get('chineseFont') is True
    if cjk_available and renderer is None:
        cjk_available = _detect_chinese_font() is not None
        if not cjk_available:
            warnings.append('环境报告有中文字体，但 matplotlib 未找到可用中文字体：已回退英文标签。')

    series = []
    rainfall = None
    flows = []

    if kind == 'rainfall_runoff':
        if params.get('rainfall') is None:
            raise HydroError('INVALID_INPUT', 'kind=rainfall_runoff 需要 rainfall。', {'field': 'rainfall'})
        if params.get('flows') is None:
            raise HydroError('INVALID_INPUT', 'kind=rainfall_runoff 需要 flows。', {'field': 'flows'})
        rainfall = _load_one(params['rainfall'], 'rainfall', root, allow_outside, max_bytes, time_range, cjk_available, warnings)
        flow_payloads = params['flows']
        if not isinstance(flow_payloads, list):
            flow_payloads = [flow_payloads]
        if len(flow_payloads) > MAX_SERIES:
            raise HydroError('INVALID_INPUT', 'flows 最多 %d 条，收到 %d 条。' % (MAX_SERIES, len(flow_payloads)))
        for index, payload in enumerate(flow_payloads):
            flows.append(_load_one(payload, 'flow-%d' % (index + 1), root, allow_outside, max_bytes, time_range, cjk_available, warnings))
    else:
        payloads = params.get('series')
        if not isinstance(payloads, list) or len(payloads) == 0:
            raise HydroError('INVALID_INPUT', 'series 至少需要 1 条序列。', {'field': 'series'})
        if len(payloads) > MAX_SERIES:
            raise HydroError('INVALID_INPUT', 'series 最多 %d 条，收到 %d 条。' % (MAX_SERIES, len(payloads)), {'field': 'series'})
        if kind == 'map':
            series = [_load_map_series(payloads[0], root, allow_outside, max_bytes, time_range, cjk_available, warnings)]
        else:
            series = [
                _load_one(payload, 'series-%d' % (index + 1), root, allow_outside, max_bytes, time_range, cjk_available, warnings)
                for index, payload in enumerate(payloads)
            ]
        if kind in ('scatter', 'heatmap') and len(series) < 2:
            raise HydroError('INVALID_INPUT', 'kind=%s 需要至少 2 条序列。' % kind, {'field': 'series'})

    if kind == 'rainfall_runoff':
        _assert_flow_time_axes(rainfall, flows)
    _disclose_shape_risks(kind, series, warnings)

    values_list = [item['values'] for item in (flows if kind == 'rainfall_runoff' else series)]
    layout, layout_warnings = resolve_layout(kind, requested_layout, values_list)
    warnings.extend(layout_warnings)
    labels, label_warnings = _resolve_labels(kind, params, cjk_available)
    warnings.extend(label_warnings)

    figure_name = 'figure.%s' % fmt
    out_path = os.path.join(artifact_dir, figure_name)
    try:
        os.makedirs(artifact_dir, exist_ok=True)
    except OSError as error:
        raise HydroError(
            'INTERNAL',
            '无法创建产物目录 %s：%s。' % (artifact_dir, error),
            {'artifactDir': artifact_dir,
             'hint': '产物库目录不可写（权限/磁盘/只读文件系统）：检查目录权限与磁盘空间后重试。'},
            exit_code=1,
        )

    job = {
        'kind': kind,
        'layout': layout,
        'format': fmt,
        'dpi': dpi,
        'figSize': _fig_size(kind, layout, len(values_list)),
        'title': labels['title'],
        'xlabel': labels['xlabel'],
        'ylabel': labels['ylabel'],
        'legend': labels['legend'],
        'chineseFont': cjk_available,
        'outPath': out_path,
        'series': series,
        'rainfall': rainfall,
        'flows': flows,
        'warnings': [],
    }

    active_renderer = renderer
    if active_renderer is None:
        active_renderer = MatplotlibRenderer(plot_lib=plot_lib)
    try:
        active_renderer.render(job)
    except HydroError:
        raise
    except Exception as error:  # noqa: BLE001 - matplotlib/上游异常类型不可控
        raise _classify_render_error(error, kind, artifact_dir)
    warnings.extend(job.get('warnings') or [])

    if not os.path.isfile(out_path):
        raise HydroError(
            'UPSTREAM_ERROR',
            '渲染器没有写出图片 %s。' % out_path,
            {'artifactDir': artifact_dir, 'hint': '这是渲染器实现问题。'},
            exit_code=1,
        )
    width, height = _image_dimensions(out_path, fmt)
    size = int(os.path.getsize(out_path))
    names = _sorted_dir_names(artifact_dir)
    images = []
    artifacts = []
    for name in names:
        path = os.path.join(artifact_dir, name)
        if not os.path.isfile(path):
            continue
        if os.path.splitext(name)[1].lower() not in IMAGE_EXTENSIONS:
            continue
        image_width, image_height = (width, height) if path == out_path else _image_dimensions(path, os.path.splitext(path)[1].lower().lstrip('.'))
        bytes_count = int(os.path.getsize(path))
        images.append({
            'name': name,
            'path': path,
            'width': image_width,
            'height': image_height,
            'bytes': bytes_count,
            'kind': 'image',
            'layout': layout,
        })
        artifacts.append({'name': name, 'path': path, 'kind': 'image', 'bytes': bytes_count})

    return {'data': {'layout': layout, 'images': images}, 'artifacts': artifacts, 'warnings': warnings}


def _classify_render_error(error, kind, artifact_dir):
    """把渲染异常分成"产物写不进去"（INTERNAL）与"上游绘图故障"（UPSTREAM_ERROR）。

    背景（specs/08 §4 边界条款 B14）：``fig.savefig`` 失败最常见的原因是**产物目录
    不可写**（EACCES/EROFS/ENOSPC）。把它报成 ``UPSTREAM_ERROR`` 会让模型去
    ``ensure`` 重装环境，而真正要修的是目录权限——诊断方向完全错。
    """
    if isinstance(error, OSError):
        number = getattr(error, 'errno', None)
        if number in _ARTIFACT_IO_ERRNOS:
            return HydroError(
                'INTERNAL',
                '无法把图写进产物目录 %s：%s。' % (artifact_dir, error),
                {
                    'artifactDir': artifact_dir,
                    'errno': number,
                    'exception': type(error).__name__,
                    'hint': '产物库不可写（权限/磁盘满/只读文件系统）：检查目录权限与磁盘空间后重试；'
                            '不要用 ensure 重装环境，那不是问题所在。',
                },
                exit_code=1,
            )
    return HydroError(
        'UPSTREAM_ERROR',
        '绘图失败：%s。' % error,
        {
            'kind': kind,
            'hint': '可能是字体/后端/cartopy 数据问题；先跑到这里的 request 可复现，'
                    '必要时用 hydro_workspace({action:"ensure"}) 修环境。',
            'exception': type(error).__name__,
        },
        exit_code=1,
    )


def _assert_flow_time_axes(rainfall, flows):
    """校验径流序列与降水序列**共用同一条时间轴**（specs/08 边界条款 B10）。

    上游把 ``rainfall`` 的时间轴直接用于 ``flows``；如果两者长度不同或时间戳不同，
    画出来的流量会挂到别人的日期上（错位但"看起来正常"，最危险的一类错误）。
    宁可 ``INVALID_INPUT`` 也不静默错位。
    """
    rainfall = rainfall or {}
    rain_values = rainfall.get('values') or []
    rain_times = rainfall.get('times')
    rain_len = len(rain_values)
    for index, flow in enumerate(flows or []):
        values = flow.get('values') or []
        times = flow.get('times')
        label = flow.get('label') or ('flow-%d' % (index + 1))
        field = 'flows[%d]' % index
        if len(values) != rain_len:
            raise HydroError(
                'INVALID_INPUT',
                '降水与径流序列长度不一致（rainfall=%d 个样本，%s=%d 个样本）；'
                '本工具不会用降水的时间轴去画流量。'
                % (rain_len, label, len(values)),
                {
                    'field': field,
                    'rainfallSamples': rain_len,
                    'flowSamples': len(values),
                    'hint': '把降水与径流切片到同一时间段后重试（或用 timeRange 过滤），'
                            '不要指望上游替你对齐。',
                },
            )
        if rain_times is not None and times is not None:
            if list(times) != list(rain_times):
                first = _first_timestamp_diff(rain_times, times)
                raise HydroError(
                    'INVALID_INPUT',
                    '降水与径流的时间戳不一致（%s 与 rainfall 在第 %d 个样本起不同：%r vs %r）。'
                    % (label, first + 1, rain_times[first], times[first]),
                    {
                        'field': field,
                        'index': first,
                        'rainfallTimestamp': str(rain_times[first]),
                        'flowTimestamp': str(times[first]),
                        'hint': '两条序列必须共用同一条时间轴；按时间对齐后再画（或用 timeRange 过滤到同一区间）。',
                    },
                )
        elif rain_times is not None or times is not None:
            raise HydroError(
                'INVALID_INPUT',
                '降水与径流的时间轴无法核对：%s 有 %s 时间列。'
                % (label, '降水但没有' if times is None else '自己有时间列而降水没有'),
                {
                    'field': field,
                    'hint': '两条序列要么都给时间列（推荐），要么都是纯数值（无时间轴）。',
                },
            )


def _disclose_shape_risks(kind, series, warnings):
    """把"静默丢数据"的形状风险显式披露（specs/08 边界条款 B10）。

    放在工具层而不是渲染器里：假渲染器（单测）与真实渲染器都能拿到同一条 warning，
    且换渲染实现时不会把披露逻辑弄丢。
    """
    if kind == 'scatter' and len(series) % 2 == 1:
        orphan = series[-1]
        warnings.append(
            'kind=scatter 收到 %d 条序列（奇数）：最后一条「%s」没有配对序列，不会出现在图里；'
            '请补齐为偶数条（观测/模拟成对）。'
            % (len(series), orphan.get('label') or 'series-%d' % len(series))
        )
    if kind == 'heatmap' and len(series) >= 2:
        lengths = [len(item.get('values') or []) for item in series]
        width = min(lengths) if lengths else 0
        if len(set(lengths)) > 1:
            warnings.append(
                'heatmap 的序列长度不一致（%s），已截断到最短的 %d 列；'
                '想保留全部样本请先把序列对齐到同一时间轴。'
                % ('、'.join(str(value) for value in lengths), width)
            )


def _first_timestamp_diff(left, right):
    """两条时间序列第一个不同的下标（长度已在外层校验）。"""
    for index in range(min(len(left), len(right))):
        if left[index] != right[index]:
            return index
    return 0


def _sorted_dir_names(directory):
    """目录下的文件名（排序后返回，保证信封稳定）。"""
    try:
        return sorted(os.listdir(directory))
    except OSError:
        return []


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


def main(argv=None, renderer=None):
    """执行一次 plot 请求。

    Args:
        argv: 参数列表，缺省用 ``sys.argv``；``argv[1]`` 是请求 JSON 的路径。
        renderer: 可选注入的渲染器（测试用假实现）。

    Returns:
        int: 退出码（0 成功 / 2 输入错误 / 1 执行失败）。
    """
    _reconfigure_stdio()
    arguments = list(sys.argv if argv is None else argv)
    try:
        payload = _execute(arguments, renderer)
    except HydroError as error:
        _emit_failure(error.code, error.message, error.details, error.retryable)
        _diag('失败（%s）：%s' % (error.code, error.message))
        return error.exit_code
    except Exception as error:  # noqa: BLE001 - 兜底：绝不让 traceback 污染 stdout
        _emit_failure('INTERNAL', '绘图执行失败：%s。' % error, {'stage': 'unexpected'})
        _diag('未预期异常：%r' % (error,))
        return 1

    _emit({
        'ok': True,
        'schemaVersion': ENVELOPE_SCHEMA_VERSION,
        'data': payload['data'],
        'artifacts': payload['artifacts'],
        'warnings': payload['warnings'],
    })
    _diag('完成：layout=%s images=%d' % (payload['data']['layout'], len(payload['data']['images'])))
    return 0


def _execute(argv, renderer):
    """读取请求、跑完整流程并返回 ``{data, artifacts, warnings}``（不碰 stdout）。"""
    if len(argv) < 2:
        raise HydroError('INVALID_INPUT', '缺少请求文件参数：用法 plot.py <request.json>。')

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

    artifact_dir = request.get('artifactDir')
    if not isinstance(artifact_dir, str) or not os.path.isabs(artifact_dir):
        raise HydroError(
            'INVALID_INPUT',
            '请求缺少 artifactDir（必须是非空绝对路径）。',
            {'hint': '由 JS 侧传 staging 目录的绝对路径。'},
        )
    return run_plot(params, artifact_dir, renderer=renderer)


# ----------------------------------------------------------------------
# 参数归一
# ----------------------------------------------------------------------


def _normalize_kind(raw):
    """kind 归一：必须命中 8 种之一。"""
    if not isinstance(raw, str) or raw.strip() == '':
        raise HydroError(
            'INVALID_INPUT',
            'kind 必须是非空字符串；支持：%s。' % '、'.join(SUPPORTED_KINDS),
            {'field': 'kind', 'allowed': list(SUPPORTED_KINDS)},
        )
    value = raw.strip()
    if value not in SUPPORTED_KINDS:
        raise HydroError(
            'INVALID_INPUT',
            '未知的 kind %r；支持：%s。' % (value, '、'.join(SUPPORTED_KINDS)),
            {'field': 'kind', 'allowed': list(SUPPORTED_KINDS)},
        )
    return value


def _normalize_layout(raw):
    """layout 归一（缺省 auto）。"""
    if raw is None:
        return 'auto'
    value = raw.strip().lower() if isinstance(raw, str) else ''
    if value not in PLOT_LAYOUTS:
        raise HydroError(
            'INVALID_INPUT',
            'layout 必须是 %s 之一，收到 %r。' % (' / '.join(PLOT_LAYOUTS), raw),
            {'field': 'layout', 'allowed': list(PLOT_LAYOUTS)},
        )
    return value


def _normalize_format(raw):
    """format 归一（缺省 png）。"""
    if raw is None:
        return 'png'
    value = raw.strip().lower().lstrip('.') if isinstance(raw, str) else ''
    if value not in PLOT_FORMATS:
        raise HydroError(
            'INVALID_INPUT',
            'format 必须是 %s 之一，收到 %r。' % (' / '.join(PLOT_FORMATS), raw),
            {'field': 'format', 'allowed': list(PLOT_FORMATS)},
        )
    return value


def _normalize_dpi(raw):
    """dpi 归一：50–600 的整数。"""
    if raw is None:
        return DEFAULT_DPI
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise HydroError('INVALID_INPUT', 'dpi 必须是 %d–%d 的整数，收到 %r。' % (MIN_DPI, MAX_DPI, raw), {'field': 'dpi'})
    value = int(raw)
    if value != raw or value < MIN_DPI or value > MAX_DPI:
        raise HydroError(
            'INVALID_INPUT',
            'dpi 必须是 %d–%d 的整数，收到 %r。' % (MIN_DPI, MAX_DPI, raw),
            {'field': 'dpi', 'min': MIN_DPI, 'max': MAX_DPI, 'default': DEFAULT_DPI},
        )
    return value


def _normalize_time_range(raw):
    """timeRange 归一为 ``(start, end)``；缺省返回 None。"""
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        raise HydroError('INVALID_INPUT', 'timeRange 必须是 [起始日, 结束日] 两个字符串。', {'field': 'timeRange'})
    start = _require_string(raw[0], 'timeRange[0]')
    end = _require_string(raw[1], 'timeRange[1]')
    if start > end:
        raise HydroError('INVALID_INPUT', 'timeRange 起止顺序颠倒：%s 晚于 %s。' % (start, end), {'field': 'timeRange'})
    return start, end


def _normalize_max_bytes(raw):
    """maxInputBytes 归一：正数才采用，否则回落默认值。"""
    if raw is None or isinstance(raw, bool):
        return DEFAULT_MAX_INPUT_BYTES
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_MAX_INPUT_BYTES
    return value if value > 0 else DEFAULT_MAX_INPUT_BYTES


# ----------------------------------------------------------------------
# 小工具
# ----------------------------------------------------------------------


def _require_string(value, field):
    """取非空字符串，否则 INVALID_INPUT。"""
    if not isinstance(value, str) or value.strip() == '':
        raise HydroError('INVALID_INPUT', '%s 必须是非空字符串。' % field, {'field': field})
    return value.strip()


def _optional_text(value):
    """可选字符串：非字符串/空值归一为 ``''``。"""
    if not isinstance(value, str):
        return ''
    return value.strip()


def _text(value):
    """单元格转字符串（用于时间与列名比较）。"""
    if value is None:
        return ''
    return str(value).strip()


def _is_finite(value):
    """是否是有限数值。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _is_numeric_row(row):
    """整行是否都像数字（用于判断 CSV 有没有表头）。"""
    cells = [cell for cell in row if _text(cell) != '']
    if not cells:
        return False
    for cell in cells:
        if isinstance(cell, bool):
            return False
        if isinstance(cell, (int, float)):
            continue
        try:
            float(_text(cell))
        except (TypeError, ValueError):
            return False
    return True


def _cell_to_value(cell, label):
    """单元格转浮点：空值 → NaN（缺测），非数字文本 → DATA_PARSING_FAILED。"""
    if cell is None:
        return float('nan')
    if _is_finite(cell):
        return float(cell)
    text = _text(cell)
    if text == '':
        return float('nan')
    try:
        return float(text)
    except (TypeError, ValueError):
        raise HydroError(
            'DATA_PARSING_FAILED',
            '%s 不是数字：%r。' % (label, cell),
            {'value': str(cell), 'hint': '数值列里出现文本；检查 column 是否指错，或先用 hydro_convert 清洗。'},
        )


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


def _date_prefix(value):
    """取日期前缀用于 timeRange 比较（按字符串前缀）。"""
    text = _text(value)
    if len(text) >= 10 and text[4] == '-' and text[7] == '-':
        return text[:10]
    return text


if __name__ == '__main__':
    raise SystemExit(main())
