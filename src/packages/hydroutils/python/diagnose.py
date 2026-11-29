"""hydroutils / diagnose —— 模拟效果指标脚本（P1 骨架，未实现）。

信封协议（PLAN §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：本脚本以 ``argv[1]`` 接收一个 JSON 文件的绝对路径，内容形如::

    {"schemaVersion": 1, "operation": "diagnose",
     "params": {"observed": {"path": "/abs/obs.csv", "column": "q"},
                "simulated": {"path": "/abs/sim.csv", "column": "q"},
                "metrics": ["NSE", "KGE", "RMSE"]},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**，不得夹杂任何其它输出::

    成功 {"ok": true, "data": {"metrics": {"NSE": …}, "nValid": …, "nMissing": …},
          "artifacts": [{"name": "metrics.json", "path": "/abs/path/metrics.json",
          "kind": "json", "bytes": 1234}], "warnings": []}
    失败 {"ok": false, "error": {"code": "UNIT_MISMATCH", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入错误 / ``1`` 执行失败。
诊断：日志、警告、第三方库输出一律写 **stderr**，stdout 必须保持干净。

上游映射：``hydroutils`` 的 ``stat_error_i``。本操作**只出数，绝不出图**；
指标数值落在 ``artifactDir`` 内的 ``metrics.json``，同时原样放进 ``data`` 返回。

本文件只用标准库（json、sys），**不 import hydroutils**：P1 阶段要求
不引入任何运行时依赖，保证脚本在任何解释器上都能做语法检查与协议冒烟测试。

独立手工调试：``<venv>/bin/python diagnose.py request.json``
"""

import json
import sys


def _emit(payload: dict) -> None:
    """把应答信封写到 stdout（单行 JSON，UTF-8，保留中文）。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _emit_failure(code: str, message: str, details: dict = None, retryable: bool = False) -> None:
    """输出失败信封。code 必须取自 PLAN §3.2 的错误码集合。"""
    error = {"code": code, "message": message, "retryable": retryable, "details": details or {}}
    _emit({"ok": False, "error": error})


def main() -> int:
    """执行一次 diagnose 请求。

    对应参数：``observed`` / ``simulated``（DataSpec）、``metrics``、
    ``timeRange``、``missingPolicy``。
    P1 阶段只校验参数存在性，不做任何计算。

    Returns:
        int: 退出码。缺少请求文件参数返回 2；骨架未实现返回 1。
    """
    if len(sys.argv) < 2:
        _emit_failure(
            "INVALID_INPUT",
            "缺少请求文件参数：用法 diagnose.py <request.json>",
            {"operation": "diagnose"},
        )
        return 2

    # P3 在此实现：读两路序列 → 时间对齐 → 校验单位 → stat_error_i → 写 metrics.json。
    _emit_failure(
        "INTERNAL",
        "not implemented",
        {"operation": "diagnose", "stage": "P1-skeleton"},
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())