#!/usr/bin/env python3
"""异常词表与阈值的单一来源。

为什么单独一个文件：`hydro_inspect` 与 `hydro_qc` 会对同一份数据给出"有没有异常"
的结论。两处各写一份哨兵元组、各定一套阈值，迟早出现"体检说没事、质检说有 3 个哨兵"
这种让用户无法信任的矛盾（specs/13 §2.6 的 P1-7 就是这么被审阅抓出来的）。

本模块只放**常量与纯函数**：不 import 第三方包、不读写文件，因此可以被两个脚本在
模块顶层安全加载（`PYTHONSAFEPATH=1` 下禁止隐式兄弟模块导入，见 `load_vocab()`）。
"""

#: 缺测哨兵值。既覆盖 USGS 的 `-999`，也覆盖常见的 int16/int32 极值填充。
SENTINELS = (-9999.0, 9999.0, -999.0, -32768.0, 32768.0, 99999.0)

#: 低于这个值的流量/水位基本不可能是真实观测（除深海负水位等极端场景，由
#: `allowNegative` 显式放开）。与 `SENTINELS` 并存：`-9001` 不在词表里也命中。
SENTINEL_FLOOR = -9000.0

#: 极端值检测需要的最小有限值个数（不足时 p99.9 没有统计意义）。
MIN_FINITE_FOR_EXTREMES = 1000

#: 判定"间隔不齐"的相对容差：`|step - median| / median > 该值` 才算不同间隔。
IRREGULAR_TOLERANCE = 1e-6

#: 负值的严重度。inspect 只提示（可能是"向下为正"的约定），qc 的 `range` 检测
#: 默认也按 major 处理，但词表里记录这一分级供两个工具解释口径。
NEGATIVE_SEVERITY = 'info'

#: 时间序列允许的最小长度（少于 2 点无法判断步长）。
MIN_POINTS_FOR_INTERVAL = 2


def load_vocab(script_file):
    """从脚本同目录加载本模块。

    `PYTHONSAFEPATH=1` 会把脚本目录从 `sys.path` 移除（防止脚本名遮蔽标准库），
    因此兄弟模块不能用普通的 `import anomaly_vocab`。这里按文件路径显式加载，
    并给它一个下划线前缀的私有模块名，避免与任何真实包重名。
    """
    import importlib.util
    import os

    path = os.path.join(os.path.dirname(os.path.abspath(script_file)), 'anomaly_vocab.py')
    spec = importlib.util.spec_from_file_location('_anomaly_vocab', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def is_sentinel(value, floor=SENTINEL_FLOOR):
    """值是否是缺测哨兵。"""
    if value is None:
        return False
    if value in SENTINELS:
        return True
    return value <= floor


def classify_sentinel(value, floor=SENTINEL_FLOOR):
    """返回哨兵说明，非哨兵返回 None。"""
    if value is None:
        return None
    if value in SENTINELS:
        return 'known_sentinel'
    if value <= floor:
        return 'below_floor'
    return None