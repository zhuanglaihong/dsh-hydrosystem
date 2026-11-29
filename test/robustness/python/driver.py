#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""robustness 夹具：在**系统 python3（3.9）**下跑 ``diagnose.py`` 的完整主流程。

为什么需要它
============
``test/robustness/diagnose.robustness.test.mjs`` 要验证的是"脏数据/坏路径/极端
数值下 JS ↔ Python 的真实行为"，而 ``diagnose.logic.js`` 本身不读文件——数据
解析全部发生在 ``python/diagnose.py``。所以 Node 侧必须能把**真脚本**跑起来。

但真脚本计算指标时要求 hydroutils + numpy，本机 / CI 的零依赖环境没有它们。
本夹具因此只做一件事：按 ``test/python/test_diagnose.py`` 同样的方式注入假
``stat_fn``，其余（CSV 读取、对齐、缺测、timeRange、信封、退出码）全部走真实现。

用法
====
    PYTHONPYCACHEPREFIX=<tmp>/pycache python3 -B driver.py <request.json>

- ``stdout`` 就是 ``diagnose.py`` 的**一行信封 JSON**（夹具不额外打印任何东西）；
- 退出码原样透传（0 成功 / 2 输入错误 / 1 执行失败）；
- 通过环境变量 ``DIAG_FAKE_STAT`` 选择注入的假统计函数：
    ``normal``（默认）  —— 与 test/python/test_diagnose.py 的 fake_stat 等价；
    ``nan``             —— Corr/R2/NSE 返回 NaN，模拟真实 hydroutils 在常量序列
                           上的除零结果（numpy 语义：nan 而不是抛错）；
    ``zero_division``   —— FHV/FLV 在观测和为零时抛 ZeroDivisionError，模拟
                           上游"硬失败"路径；
    ``missing_key``     —— 少回一个键，模拟上游版本差异。

本文件**不是**产品代码，也不被 ``node --test test/`` 收集（不是 .mjs）。
"""

import importlib.util
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
SCRIPT_PATH = os.path.join(
    REPO_ROOT, 'src', 'packages', 'hydroutils', 'python', 'diagnose.py'
)


def _load_script_module():
    """按文件路径加载被测脚本（模块名与文件名解耦，避免污染 sys.modules）。"""
    spec = importlib.util.spec_from_file_location('diagnose_under_test', SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fake_stat_normal(obs, sim):
    """确定性假 stat_error_i：算法与 test/python 的同名夹具一致，便于交叉核对。"""
    n = float(len(obs))
    mean_obs = sum(obs) / n
    mean_sim = sum(sim) / n
    bias = mean_sim - mean_obs
    sse = sum((s - o) ** 2 for o, s in zip(obs, sim))
    rmse = math.sqrt(sse / n)
    var_obs = sum((o - mean_obs) ** 2 for o in obs) / n
    var_sim = sum((s - mean_sim) ** 2 for s in sim) / n
    cov = sum((o - mean_obs) * (s - mean_sim) for o, s in zip(obs, sim)) / n
    corr = cov / math.sqrt(var_obs * var_sim) if var_obs > 0 and var_sim > 0 else 0.0
    nse = 1.0 - sse / (var_obs * n) if var_obs > 0 else 0.0
    if var_obs > 0 and mean_obs != 0:
        kge = 1.0 - math.sqrt(
            (corr - 1.0) ** 2
            + (math.sqrt(var_sim / var_obs) - 1.0) ** 2
            + (mean_sim / mean_obs - 1.0) ** 2
        )
    else:
        kge = 0.0
    return {
        'NSE': nse,
        'KGE': kge,
        'RMSE': rmse,
        'Bias': bias,
        'ubRMSE': math.sqrt(max(var_obs + var_sim - 2.0 * cov, 0.0)),
        'Corr': corr,
        'R2': corr * corr,
        'FHV': 0.10,
        'FLV': 0.05,
    }


def fake_stat_nan(obs, sim):
    """模拟 numpy 在除零/常量序列上的结果：NaN 而不是异常。"""
    base = fake_stat_normal(obs, sim)
    base.update({'NSE': float('nan'), 'Corr': float('nan'), 'R2': float('nan'), 'KGE': float('nan')})
    return base


def fake_stat_zero_division(obs, sim):
    """模拟上游"硬失败"：观测总和为 0 时 FHV/FLV 除零。"""
    if sum(obs) == 0:
        raise ZeroDivisionError('float division by zero')
    return fake_stat_normal(obs, sim)


def fake_stat_missing_key(obs, sim):
    """模拟上游版本少回一个键（e.g. 旧版没有 FLV）。"""
    base = fake_stat_normal(obs, sim)
    base.pop('FLV', None)
    return base


STAT_FACTORIES = {
    'normal': fake_stat_normal,
    'nan': fake_stat_nan,
    'zero_division': fake_stat_zero_division,
    'missing_key': fake_stat_missing_key,
}


def main(argv=None):
    arguments = list(sys.argv if argv is None else argv)
    if len(arguments) < 2:
        sys.stderr.write('driver.py: 缺少 request.json 路径\n')
        return 2

    name = os.environ.get('DIAG_FAKE_STAT', 'normal').strip() or 'normal'
    stat_fn = STAT_FACTORIES.get(name)
    if stat_fn is None:
        sys.stderr.write('driver.py: 未知 DIAG_FAKE_STAT=%r\n' % name)
        return 2

    diagnose = _load_script_module()
    # main 自己负责把信封写到 stdout 并返回退出码；这里不做任何额外输出。
    return diagnose.main([SCRIPT_PATH, arguments[1]], stat_fn=stat_fn)


if __name__ == '__main__':
    sys.dont_write_bytecode = True
    raise SystemExit(main())