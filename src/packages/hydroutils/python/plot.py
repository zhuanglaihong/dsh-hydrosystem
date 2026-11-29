"""hydroutils / plot —— 水文图脚本（P1 骨架，未实现）。

信封协议（PLAN §3.2，唯一锁死的 JS ↔ Python 契约）
================================================================
请求：本脚本以 ``argv[1]`` 接收一个 JSON 文件的绝对路径，内容形如::

    {"schemaVersion": 1, "operation": "plot",
     "params": {"kind": "timeseries",
                "series": [{"input": {"path": "/abs/001.csv", "column": "q"},
                            "label": "001"}],
                "dpi": 150, "format": "png"},
     "artifactDir": "/abs/path"}

响应：stdout **只输出一行 JSON**，不得夹杂任何其它输出::

    成功 {"ok": true, "data": {"images": [ … ]},
          "artifacts": [{"name": "figure.png", "path": "/abs/path/figure.png",
          "kind": "image", "bytes": 102400}], "warnings": []}
    失败 {"ok": false, "error": {"code": "INVALID_INPUT", "message": "…",
          "retryable": false, "details": {…}}}

退出码：``0`` 成功 / ``2`` 输入错误 / ``1`` 执行失败。
诊断：日志、警告、第三方库输出一律写 **stderr**，stdout 必须保持干净
——matplotlib 的字体告警尤其容易污染 stdout，必须重定向到 stderr。

上游映射：`plot_ts` / `plot_rainfall_runoff` / `plot_scatter_with_11line` /
`plot_boxes_matplotlib` / `plot_ecdfs_matplot` / `plot_heat_map` / `cal_fdc` /
`plot_map_carto`（后者需要可选依赖 cartopy）。本操作**只出图，绝不算指标**。

产物写入边界：图片只能写进请求里给定的 ``artifactDir``（JS 侧已原子创建该目录）。

本文件只用标准库（json、sys），**不 import hydroutils**：P1 阶段要求
不引入任何运行时依赖，保证脚本在任何解释器上都能做语法检查与协议冒烟测试。

独立手工调试：``<venv>/bin/python plot.py request.json``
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
    """执行一次 plot 请求。

    对应参数：``kind``、``series``、``layout``、``separate``、标题轴标签、``dpi``、
    ``format``、``timeRange``。
    P1 阶段只校验参数存在性，不导入 matplotlib、不写任何图片。

    Returns:
        int: 退出码。缺少请求文件参数返回 2；骨架未实现返回 1。
    """
    if len(sys.argv) < 2:
        _emit_failure(
            "INVALID_INPUT",
            "缺少请求文件参数：用法 plot.py <request.json>",
            {"operation": "plot"},
        )
        return 2

    # P3/P4 在此实现：中文回退 → 按 kind 映射上游 → 布局决策 → 写图到 artifactDir。
    _emit_failure(
        "INTERNAL",
        "not implemented",
        {"operation": "plot", "stage": "P1-skeleton"},
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())