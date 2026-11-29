#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""robustness-p4 夹具：模拟"环境声明有中文字体，但 matplotlib 探测不到"。

为什么需要它
============
``python/plot.py`` 的 ``run_plot`` 在 ``chineseFont: true`` 且 ``renderer is None``
时会再自查一次字体（``_detect_chinese_font()``）。本机（macOS）有 PingFang SC，
所以这条分支在真机上不会被触发；而它恰恰是"环境能力快照过期 / matplotlib 字体
缓存过期"时必然走到的路径，specs/08 R11 要求此时**回退英文 + warning**。

本夹具按文件路径加载 plot.py，只做两件事（不修改产品代码）：
  1. 把 ``_detect_chinese_font`` 替换成恒返回 ``None``（模拟探测失败）；
  2. 把 ``MatplotlibRenderer`` 替换成只写最小 PNG 的假渲染器（不依赖 matplotlib）。
然后调用 ``run_plot`` 并把结果打成一行 JSON。

用法::

    python3 -B plot_font_driver.py <request.json>

- stdout 一行 JSON：``{"ok": true, "data": ..., "warnings": [...]}``
  或 ``{"ok": false, "error": {"type": ..., "message": ...}}``；
- 退出码 0 / 1。

本文件不是产品代码，也不被 ``node --test`` 收集（不是 .mjs）。
"""

import importlib.util
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
SCRIPT_PATH = os.path.join(
    REPO_ROOT, 'src', 'packages', 'hydroutils', 'python', 'plot.py'
)


def _load_plot_module():
    """按文件路径加载被测脚本（模块名与文件名解耦）。"""
    spec = importlib.util.spec_from_file_location('plot_font_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeRenderer(object):
    """写一个只有 PNG 头合法的最小图片；记录收到的 job 供断言。"""

    jobs = []

    def __init__(self, *args, **kwargs):
        pass

    def render(self, job):
        self.__class__.jobs.append(job)
        payload = (
            b'\x89PNG\r\n\x1a\n'
            + b'\x00\x00\x00\x0dIHDR'
            + struct.pack('>II', 640, 480)
            + b'\x08\x02\x00\x00\x00'
            + b'\x00\x00\x00\x00'
        )
        with open(job['outPath'], 'wb') as handle:
            handle.write(payload)


def main(argv=None):
    arguments = list(sys.argv if argv is None else argv)
    if len(arguments) < 2:
        print(json.dumps({'ok': False, 'error': {'type': 'Usage', 'message': '需要 <request.json>'}}))
        return 1

    plot = _load_plot_module()
    plot._detect_chinese_font = lambda: None  # 模拟字体探测失败
    plot.MatplotlibRenderer = _FakeRenderer

    try:
        with open(arguments[1], 'r', encoding='utf-8') as handle:
            request = json.load(handle)
        params = request['params']
        artifact_dir = request['artifactDir']
        payload = plot.run_plot(params, artifact_dir)
    except BaseException as error:  # noqa: BLE001 - 夹具要把任何异常都变成一行 JSON
        print(json.dumps({
            'ok': False,
            'error': {'type': type(error).__name__, 'message': str(error)},
        }, ensure_ascii=False))
        return 1

    print(json.dumps({
        'ok': True,
        'data': payload['data'],
        'warnings': payload['warnings'],
        'jobs': [
            {
                'title': job.get('title'),
                'xlabel': job.get('xlabel'),
                'ylabel': job.get('ylabel'),
                'chineseFont': job.get('chineseFont'),
                'layout': job.get('layout'),
            }
            for job in _FakeRenderer.jobs
        ],
    }, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())