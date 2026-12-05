#!/usr/bin/env python3
"""hydroutils 环境能力探测脚本（specs/04 §3.4）。

契约（唯一锁死的 JS ↔ Python 接口）
=====================================
调用：``<venv>/bin/python probe.py [modules_json]``

* ``modules_json`` 可选，为 JSON 数组（模块名列表）；缺省用内置列表。
* stdout **只输出一行 JSON**，不得夹杂任何其它输出::

      {"available": {"hydroutils": "0.2.0", "matplotlib": "3.9.2"},
       "missing": ["cartopy"], "chineseFont": false}

  - ``available``：成功 import 的模块 → 版本（``importlib.metadata`` 查不到时为 null）
  - ``missing``：import 失败的模块
  - ``chineseFont``：matplotlib 能否找到常用中文字体（matplotlib 不可用时 false）

* 退出码恒为 ``0``：脚本自身崩溃时退化为
  ``{"available": {}, "missing": [全部], "chineseFont": false}``，
  由 JS 侧据此判定 ``capabilities.unknown``（探测失败 ≠ 安装失败）。

设计约束
========
* **只用标准库**（json / sys / importlib.metadata）：本脚本跑在刚建好的 venv 里，
  在 hydroutils 装好之前就必须能工作。
* 逐个模块 try/except，一个模块挂掉不影响其它模块的结果。
* 所有第三方库在 import 期间可能往 stdout 打印，因此探测期间把 stdout
  临时指向 stderr，保证最终只有一行 JSON。

独立手工调试：``<venv>/bin/python probe.py '["hydroutils","matplotlib"]'``
"""

import json
import sys

from importlib import metadata


# 缺省探测的模块清单（与 JS 侧 env/provision.js 的 PROBE_MODULES 一致）。
DEFAULT_MODULES = (
    "hydroutils",
    "matplotlib",
    "seaborn",
    "cartopy",
    "scipy",
    "xarray",
    "pint",
    "HydroErr",
    "tzfpy",
)

# 模块名 → 发行包名。大小写不一致的必须显式映射，否则 metadata.version 找不到。
DIST_NAMES = {
    "hydroutils": "hydroutils",
    "HydroErr": "hydroerr",
    "hydroerr": "hydroerr",
    "tzfpy": "tzfpy",
}

# 常用中文字体（macOS / Windows / Linux 各取常见项）。
CHINESE_FONT_CANDIDATES = (
    "SimHei",
    "Microsoft YaHei",
    "PingFang SC",
    "Heiti SC",
    "Noto Sans CJK SC",
    "WenQuanYi Zen Hei",
    "Arial Unicode MS",
)


def _emit(payload):
    """把结果写到 stdout（单行 JSON，UTF-8，保留中文）。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _parse_modules(argv):
    """解析可选的 argv[1] 模块列表；非法输入回退到内置列表。"""
    if len(argv) > 1:
        raw = argv[1].strip()
        if raw:
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = None
            if isinstance(parsed, list):
                names = [item.strip() for item in parsed if isinstance(item, str) and item.strip()]
                if names:
                    return names
    return list(DEFAULT_MODULES)


def _dist_version(module_name):
    """查发行包版本；查不到返回 None（不抛错）。"""
    dist_name = DIST_NAMES.get(module_name) or DIST_NAMES.get(module_name.lower()) or module_name
    try:
        version = metadata.version(dist_name)
    except BaseException:
        return None
    return version if isinstance(version, str) and version else None


def _importable(module_name):
    """能 import 即视为可用（不关心内部告警）。"""
    try:
        __import__(module_name)
        return True
    except BaseException:
        return False


def _has_chinese_font():
    """matplotlib 是否能找到任一中文字体；matplotlib 不可用一律 False。"""
    try:
        from matplotlib import font_manager
    except BaseException:
        return False
    try:
        installed = set()
        for entry in font_manager.fontManager.ttflist:
            name = getattr(entry, "name", None)
            if isinstance(name, str):
                installed.add(name.lower())
    except BaseException:
        return False
    for candidate in CHINESE_FONT_CANDIDATES:
        if candidate.lower() in installed:
            return True
    return False


def _probe(modules):
    """逐个模块探测，返回契约里的三字段字典。"""
    available = {}
    missing = []
    for name in modules:
        if _importable(name):
            available[name] = _dist_version(name)
        else:
            missing.append(name)
    return {
        "available": available,
        "missing": missing,
        "chineseFont": _has_chinese_font(),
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


def main(argv):
    """入口：无论发生什么都要输出合法 JSON 并以 0 退出。"""
    _reconfigure_stdio()
    modules = list(DEFAULT_MODULES)
    # 第三方库 import 期间可能往 stdout 打印，先临时改道到 stderr。
    real_stdout = sys.stdout
    try:
        modules = _parse_modules(argv)
        sys.stdout = sys.stderr
        payload = _probe(modules)
    except BaseException:
        payload = {"available": {}, "missing": list(modules), "chineseFont": False}
    finally:
        sys.stdout = real_stdout

    _emit(payload)
    sys.exit(0)


if __name__ == "__main__":
    main(sys.argv)