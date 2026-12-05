# Specs — 本项目的单一事实来源

本目录用 **SDD（Spec-Driven Development）** 存放每个模块的可执行契约。代码是规格的实现，测试是规格的证明。

## 与 PLAN.md 的关系

| 文档 | 回答什么 | 变更节奏 |
|---|---|---|
| `PLAN.md` | 全局设计与决策（为什么这样做） | 少 |
| `specs/NN-<module>.md` | 单个模块的精确契约（做什么、边界在哪、怎么算通过） | 每阶段 |

两者冲突时**以 spec 为准**，并在同一次改动里回写 PLAN，避免分叉。

## 状态机

每个 spec 头部标注状态，只允许按序前进：

```
draft ──评审──> approved ──写测试(红)──> test-red ──实现(绿)──> implemented ──回归──> verified
```

- `draft`：正在写，不可据此实现
- `approved`：契约冻结，可以开始写测试
- `test-red`：验收用例已写成失败测试（TDD 的第一步）
- `implemented`：测试转绿
- `verified`：连同回归与手工验收一起通过（阶段收尾）

**规则：没有 `approved` 的 spec，不写实现代码。**

## TDD 循环（每个模块）

1. 从 spec 的「验收用例」表里取一条 TC
2. 写一条 `node:test` 用例，运行 → **必须红**（失败原因必须是"未实现"，而不是测试写错）
3. 写最小实现让它变绿
4. 下一条 TC，重复
5. 全部绿后跑全量回归 + `node --check` + BOM 检查

**禁止**：先写实现再补测试（P1 骨架是例外，见 §豁免）。

## 测试分层

```
test/
├── manifest.test.mjs     清单自检（exports/files/locale/icon/BOM）——静态
├── tree.test.mjs         目录结构自检——静态
└── unit/
    └── <module>.test.mjs 模块级单元测试——TDD 主战场
```

**硬约束：`test/unit/` 必须能在零 npm 依赖下运行。** 仓库不装任何依赖，因此：

- 纯逻辑（key 计算、路径布局、配置归一、信封解析、状态判断）→ 直接测
- 含 I/O 的模块（store/mirror/prune/provision）→ **依赖注入**：把 `fs`、`runtime`、`clock` 作为参数传入，测试注入假实现
- 需要外部二进制（python）→ 注入 `runner`，测试传假 runner；真实调用只在阶段验收时手工跑

这条约束反过来塑造了架构：**纯核心 + 注入 I/O**。若发现某模块无法在零依赖下测试，说明它把策略和 I/O 混在了一起，应先拆分再写测试。

## 环境分层硬约束（用户要求）

**开发期环境可以复杂，插件运行环境必须尽可能瘦。**

- 运行环境只装运行必需的包（显式白名单，不照搬上游 `install_requires`）
- 装完必须清理包内 `tests/`、`__pycache__/`、venv 自带 `pip`，清理后再探测一次
- 开发期才需要的依赖（文档工具、测试框架、调试器、profiling）**不得**进入运行清单
- 开发期确实需要更全环境时，在仓库内建临时 venv（用完删除），或临时 `slimEnvironment:false` 定位问题
- 细则见 `PLAN.md` §14

## 脚本命名硬约束（真机踩坑）

Python 运行脚本时会把**脚本所在目录**插入 `sys.path[0]`。因此 `src/packages/*/python/*.py`
**不得与标准库模块同名**——我们曾用 `inspect.py` 命名工具脚本，导致 numpy 内部
`import inspect` 拿到我们的文件（`cleandoc` 缺失），表现为"所有依赖 numpy 的模块都导入失败"。

两层防护：
1. 运行期：子进程设 `PYTHONSAFEPATH=1`（`src/bridge/node-io.js`）
2. 命名期：`test/stdlib-names.test.mjs` 禁止脚本与标准库同名

## 索引

| Spec | 模块 | 阶段 | 状态 |
|---|---|---|---|
| [01-envelope](01-envelope.md) | `bridge/envelope` | P2 | implemented |
| [02-config](02-config.md) | `config` | P2（回溯补齐 P1） | implemented |
| [04-env-provision](04-env-provision.md) | `env/*` | P2 | implemented（真机验证） |
| [05-tool-workspace](05-tool-workspace.md) | `tools/workspace` | P2 | implemented |
| [07-tool-diagnose](07-tool-diagnose.md) | `tools/diagnose` | P3-a | implemented（真机验证） |
| [03-artifact-store](03-artifact-store.md) | `artifacts/*` | P3-c | implemented（真机验证） |
| [08-tool-plot](08-tool-plot.md) | `tools/plot` | P3-d | implemented（8 种图真机验证） |
| [06-tool-inspect](06-tool-inspect.md) | `tools/inspect` | P4 | implemented（真机验证） |
| [09-tool-convert](09-tool-convert.md) | `tools/convert` | P4 | implemented（真机验证） |
| [10-env-data](10-env-data.md) | `env` + 数据层配置 | P8-1 | implemented（锁文件真机装 105 包） |
| [11-tool-dataset](11-tool-dataset.md) | `tools/dataset` | P8-2 | implemented（真机冒烟） |
| [12-catalog-series](12-catalog-series.md) | `tools/catalog` + `tools/series` | P8-3 | implemented（真机冒烟） |
| [13-tool-qc](13-tool-qc.md) | `tools/qc` | P9-a | implemented（rev2，两路审阅后重写） |
| [14-onboarding](14-onboarding.md) | `data/onboarding`（guide 常量） | P9-b | 常驻提示部分已被 16 取代 |
| [15-hydromodel](15-hydromodel.md) | `packages/hydromodel`（4 工具） | P11 | implemented（rev8：按模型调用次数定档位） |
| [16-skill](16-skill.md) | `skills/*`（插件自带 skill） | P11 | implemented |

## 豁免

**P1 骨架**在 spec 体系建立前已完成（先码后测）。处理方式：不推倒重来，而是在 P2 开工时用 02-config 与后续 spec **回溯补齐契约与单元测试**，并把当时发现的两个缺陷（`dshPath` 不可用、`Config` 未导出）固化成回归用例。此后不再有例外。

## 模板

```markdown
# NN — <模块名>

> 状态：draft | approved | test-red | implemented | verified
> 阶段：P?
> 依赖：<其他 spec 编号>
> 对应实现：<文件路径>

## 1. 背景与范围
## 2. 接口契约（函数签名 / 输入 / 输出）
## 3. 行为规则（顺序、优先级、边界）
## 4. 错误与失败码
## 5. 配置项
## 6. 验收用例（TC 表：ID / 前置 / 动作 / 期望）
## 7. 未决问题
```