# test/robustness-p4

**本轮新增（产物库 + plot / inspect / convert）的真实场景健壮性测试。**

## 与既有测试的分工

| 既有 | 覆盖 |
|---|---|
| `test/unit/artifacts.*.test.mjs` | 内存假 io 上的 TC-03-13…20 分支 |
| `test/unit/{plot,inspect,convert}.logic.test.mjs` | JS 纯逻辑的形状/整形 |
| `test/python/test_{plot,inspect,convert}.py` | 干净数据的核心流程（假 renderer / 假换算） |
| **本目录** | **真实磁盘 + 真实子进程**：并发、外部改坏产物、跨设备、超宽表、字体回退、会话切换等真实坑 |

## 跑法

```bash
node --test test/robustness-p4/          # 只跑本轮
node --test test/                       # 全仓库（本目录并行跑，互不干扰）
```

- 无 npm 依赖：`node:test` + node 内置 + 仓库内模块。
- 真机 Python 用生产 venv（`~/.dsh/data/hydrosystem/venv/bin/python`）；缺失时相关用例 **skip**，
  不会假装通过。可用 `P4_VENV_PYTHON` / `P4_PYTHON` 覆盖解释器。
- 纯标准库场景（inspect 的 CSV、字体回退夹具）用系统 `python3`。
- `MPLCONFIGDIR` / `PYTHONPYCACHEPREFIX` 指向 `test/robustness-p4/.tmp/p<pid>/`，
  每个测试进程独占一个桶（`node --test` 会并行跑文件），`after()` 里整桶删除。

## 红 / 绿口径

- `[RED]`：**复现缺陷**。断言写的是 spec 要求的行为，当前实现不满足 → 这条红就说明有问题。
  本轮 10 条 `[RED]` 已全部转绿（TC-P4-02b/03a/04/14/15d/16b/16c/18b/19/20）。
- `[PIN]`：spec 未定义的灰色地带，把当前行为固化下来防漂移，并作为"补 spec"的依据。
  本轮把 3 条 `[PIN]` 升级为 `[BOUNDARY]`（旧行为被裁决推翻）：TC-P4-05c（镜像越界）、
  TC-P4-07c（retention 负数）、TC-P4-15c（重复列名）；它们现在守护 specs/03/06 的边界条款。
- `[BOUNDARY]`：规格已裁决的边界行为（见各 spec 的"边界条款"小节）。
- 其余为回归护栏。

编号 `TC-P4-01 … TC-P4-20` 对应任务清单的 A/B/C/D 四组场景。
