# 05 — 工具 `hydro_workspace`：环境与产物管理的唯一入口

> 状态：approved
> 阶段：P2（先实现 status / ensure；list / prune / datasets 随后）
> 依赖：02-config · 04-env-provision
> 对应实现：`src/packages/hydroutils/tools/workspace.logic.js` · `workspace.js`
> （纯 JS 控制面：环境/产物/数据集的管理都在 JS 侧完成，不需要 Python 脚本）

## 1. 背景与范围

插件有五个工具，其中四个需要可用的 Python 环境。如果环境不可用时连一个能调用的入口都没有，模型只能反复看到 `ENV_NOT_READY` 而无从自救。

因此 `hydro_workspace` **必须最先注册**，且**永远能用**：它不依赖 hydroutils，只依赖环境层与产物层。它是插件的"控制台"。

范围：五个动作的入参与出参契约。不含具体安装/清理算法（见 04 与 03）。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'status' \| 'ensure' \| 'list' \| 'prune' \| 'datasets' \| 'guide'` | ✅ | — | 动作 |
| `dataset` | string | — | — | `list`/`prune` 过滤 |
| `basin` | string | — | — | `list` 过滤 |
| `class` | `'plot' \| 'diagnose' \| 'convert' \| 'series'` | — | — | `list`/`prune` 过滤（与 `src/artifacts/classes.js` 的注册表同源，新增类必须同步此处与 `workspace.js` 的枚举） |
| `kind` | string | — | — | `list` 过滤 |
| `limit` | integer | — | 20 | `list` 每页条数（1–200） |
| `offset` | integer | — | 0 | `list` 分页 |
| `dryRun` | boolean | — | false | `prune` 只报告不删除 |

### 2.2 返回（按 action）

```js
// status —— 永远成功，即使环境坏掉
{
  action: 'status',
  ready: boolean,
  env: {
    python: string|null, version: string|null,
    base: { python: string, version: string, source: 'config'|'bundled'|'system' }|null,
    own: boolean,              // venv 是否位于本插件 dataRoot 内
  },
  hydroutils: { version: string }|null,
  capabilities: { plotKinds: string[], missing: string[], chineseFont: boolean, unknown?: true },
  provisioning: { active: boolean, stage: string|null, percent: number, etaSeconds: number|null } | null,
  artifacts: { total: number, bytes: number, byDataset: Record<string, number> },
  // 数据层体检（specs/10 §2.5）。环境层不可用时为 null，不是抛错。
  dataLayer: {
    ready: boolean,                     // locations 合法 && imports 三项全通（不含 yml synced）
    locations: { exists: boolean, valid: boolean, source: 'generated'|'user' } | null,
    settings:  { exists: boolean, synced: boolean, source: 'generated'|'user' } | null,
    imports:   { hydrodataset: boolean|null, aqua_fetch: boolean|null, hydrodatasource_reader: boolean|null },
    datasetDirBytes: number|null,       // 目录不存在 → null（"不知道"不等于 0 字节）
    registeredDatasets: string[],
    orphanDirs: string[],               // datasetsDir 下有目录但没登记（卸载重装后找回数据的线索）
    hints: string[],
  } | null,
  hints: string[],
}

// ensure —— 幂等
{
  action: 'ensure',
  ready: boolean, busy?: true,
  changed: { venvCreated: boolean, packagesInstalled: string[], reused: boolean },
  elapsedMs: number,
  env: <同 status.env>, hydroutils: <同 status>, capabilities: <同 status.capabilities>,
  warnings: string[], hints: string[],
}

// list
{
  action: 'list',
  items: Array<{
    artifactId: string, dataset: string, basins: string[], class: string, kind: string,
    createdAt: string, path: string, bytes: number,
  }>,
  total: number, offset: number, limit: number,
  skippedCorrupt?: number,   // 有 N 个产物元数据损坏、已跳过（0/无损坏时省略）
  hints: string[],
}

// prune
{ action: 'prune', dryRun: boolean, removed: string[], kept: number, bytesFreed: number, hints: string[] }

// guide —— 能力清单：让模型"查菜单"而不是"试出来"（选择题的选项来源）
{
  action: 'guide',
  tools: Array<{ name, purpose, actions: string[], startWith: string }>,   // 9 个工具
  readers: Array<{ reader, kind, actions: { catalog: string[], series: string[] } }>, // 全部 reader 别名
  workflow: string[],                    // 典型顺序（register_local → status → object_ids → read_ts → 分析）
  intents: Array<{ intent, chain: string[], reply: string }>,  // 模糊意图 → 推荐动作链（specs/14 §2.3）
  canSay: string[],                      // 可直接转述给用户的示例话术（不含工具名）
  askUserInsteadOfGuessing: string[],    // 四类可问用户的信息 + 五条具体场景（每选项须附说明）
  hints: string[],
}

// datasets —— 列出已登记的**数据源**（登记表见 specs/11 §2.4；P8-2 起生效）
{ action: 'datasets', items: Array<{ id, kind, reader, path, basinCount: number|null, timeRange: [string,string]|null }>, total: number, hints: string[] }
```

### 2.3 模型可读描述（description 必含）

1. 一句话定位：管理插件的运行环境与产物库。
2. 每个 action 各自何时用（**一句一个**），含 `guide`（说明它列全部工具与 reader 能力，不确定时先看它）。
3. 明确：`ensure` 首次约需数分钟且需网络；`status` 不会修改任何东西。
4. 明确：产物按数据集/流域组织在 `$DSH_HOME`，不在工作区；工作区只有图的镜像。
5. 面向模型的文案（description 与 hints）**不得出现内部代号**（里程碑编号、规格章节号、
   实现术语如"槽位"）；用户看不懂的缩写一律换成可执行的说法。
7. **每条工具描述都要写"不确定先查 guide、要用户拍板就列选项"**（用户 m05322）：
   模型只看得见 `name` + `description` + `parameters`。descriptions 里没有这条，
   模型就会替用户猜一个值，用户看到的是"参数不对"而不是"这里有三个选项"。
   这条文案由 `src/data/guidance.js` 的 `DECISION_GUIDE` 统一下发，9 个工具各引用一次；
   `test/unit/tool-guidance.test.mjs` 保证没人漏写。
6. **`datasets` 的描述必须与实现一致**：P8-2 之前没有数据集登记表，该 action 恒返回
   空列表；描述要写明这一点并建议用 `{action:'list'}` 查看实际产物，
   **不得**承诺"已登记数据集"（用户实测的 W7）。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `action` 缺失或非法 → `INVALID_INPUT`，错误里列出合法值 |
| R2 | `status` **必须永不抛错**：环境层任何异常都降级为 `ready:false` + `hints`，保证模型永远有反馈 |
| R3 | `ensure` 幂等：已 ready 时直接返回 `reused:true`、`changed.venvCreated:false` |
| R4 | `ensure` 遇锁 → `ready:false, busy:true` + hint「稍后重试」，不排队、不阻塞 |
| R5 | `list` 按 `createdAt` 倒序；过滤条件全部为 AND |
| R6 | `prune` 默认 `dryRun:false`；必须先算清单再删，删除失败的单条记 warning 不中断 |
| R7 | `prune` 对 `ttlDays===null` **或 `0`** 的类一律跳过（`0` 与 `null` 同义：永不自动删除）。判据来自 `config.retention`；`deps.artifacts.prune` 收到的 `retention` 必须是**已过滤**后的值 |
| R8 | `datasets` 在登记表为空时返回 `items: []` + hints，不报错。hint 必须是用户能懂的话（如"还没有登记任何数据集；产物按数据集目录存放，可用 `{action:'list'}` 查看"），**不得出现内部里程碑代号或规格编号** |
| R8b | `datasets` 与 `hydro_dataset({action:'list'})` **必须读同一份登记表**、字段一一对应（`id/kind/reader/path/basinCount/timeRange`）。两套结果会让 agent 看到互相矛盾的真相（specs/11 §2.7） |
| R9 | 任何 action 都不得修改用户原始数据文件 |
| R10 | `isConcurrencySafe`（字段名必须与 `defineTool` 的参数一致）：`status`/`list`/`datasets` 为 true；`ensure`/`prune` 为 false |
| R11 | **`list` 不得静默漏报**：meta 不可读的产物跳过不报错，但必须计入 `skippedCorrupt`，并在 hints 说明「有 N 个产物元数据损坏，已跳过；可用 prune 隔离」。**不得**在这种情况下给"先运行 diagnose 或 plot"之类的误导性提示（用户实测的 D6） |

## 4. 错误与 hints

| 场景 | code | hints 示例 |
|---|---|---|
| 环境未准备（status） | 不抛错 | 「调用 hydro_workspace({action:'ensure'}) 准备环境（约 3–8 分钟，需网络）」 |
| 环境未准备（其他工具） | `ENV_NOT_READY` | 同上，附 `python --version` 缺失说明 |
| **环境正在准备中**（`provisioning.active===true`） | 不抛错（status）/ `ENV_NOT_READY`（其他工具） | 「环境正在准备（约剩 N 秒），无需操作，稍后重试」——**不得**再要求用户发起 prepare/ensure |
| ensure 失败 | 透传 04 的分类 | 网络→镜像建议；编译→指向 logs |
| list 无结果 | 成功返回空 + hint | 「当前过滤条件下没有产物；产物目前来自 plot 与 convert（指标结果不落产物，只返回数值）」——**不得**写"先运行 diagnose"，diagnose 不落产物 |
| list 有损坏产物 | 成功 + `skippedCorrupt` | 「有 N 个产物元数据损坏，已跳过；可用 prune 隔离（或加 force:true 重建）」——**不得**给"先运行 diagnose 或 plot" |
| prune 无可删 | 成功 + hint | 「没有超期产物（保留策略：plot 30 天 / diagnose 90 天 / convert 7 天）」 |

## 5. 配置项

`dataRoot` · `stateRoot` · `cacheRoot` · `pythonPath` · `pipIndexUrl` · `hydroutilsVersion` · `retention.*`

## 6. 验收用例

分两层：**工具层**用注入的假 env/artifacts 依赖，验证契约；**端到端**在阶段验收时真机跑一次。

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-05-01 | 环境未准备 | `status` | 返回 `ready:false`，`env.python===null`，hints 含 `ensure` 字样 |
| TC-05-02 | 环境就绪 | `status` | `ready:true`、`env.own===true`、`capabilities.plotKinds` 非空 |
| TC-05-03 | 环境层抛异常 | `status` | **不抛错**；`ready:false`，hints 含异常摘要 |
| TC-05-04 | 已就绪 | `ensure` | `reused:true`，`changed.venvCreated===false`，耗时 < 200ms（假实现） |
| TC-05-05 | 锁被占 | `ensure` | `busy:true`，`ready:false`，hints 含"稍后" |
| TC-05-06 | — | `action:'nope'` | `INVALID_INPUT`，message 列出五个合法 action |
| TC-05-07 | 3 个产物，两个 dataset | `list` | `total===3`，按 createdAt 倒序，字段齐全 |
| TC-05-08 | 同上 | `list {dataset:'a'}` | 只返回 a，`total` 为过滤后数量 |
| TC-05-09 | 分页 | `list {limit:2, offset:2}` | 返回第 3 条起，`offset/limit` 回显 |
| TC-05-10 | 有超期产物 | `prune {dryRun:true}` | `removed` 列出但**不删除**（文件仍在） |
| TC-05-11 | 同上 | `prune` | 超期项被删，`bytesFreed>0`，未超期项 `kept` |
| TC-05-12 | 存在 `ttlDays:null` 的类 | `prune` | 该类产物**一件都不删** |
| TC-05-13 | 注册表为空 | `datasets` | `items:[]` + 提示，不报错 |
| TC-05-14 | 并发安全标记 | 检查工具定义 | `status/list/datasets/guide` 为 true，`ensure/prune` 为 false |
| TC-05-15 | `dataLayer` 进 schema | 把 `dataLayer:null` 与 `dataLayer:{...}` 两种真实 status 返回喂 `output.schema` | 两者都通过；`additionalProperties:false` 不得拒收（曾因漏声明字段导致整包校验失败，见 `test/tool-schema-dsl.test.mjs`） |
| TC-05-15 | 描述质量 | 读 description | 含全部 action 名，且每人一句用途 |
| TC-05-16 | 产物库有 2 个 meta.json 损坏、1 个正常 | `list` | 正常项照常返回；`skippedCorrupt===2`；hints 含"损坏"与 `prune`；**不含**"运行 diagnose"（D6） |
| TC-05-17 | 读 `WORKSPACE_DESCRIPTION` | 静态断言 | `datasets` 一行写明"当前版本没有注册表"并建议用 `list`；**不出现**"已登记数据集"（W7） |
| TC-05-19 | 真实 `guide` 输出 | 喂 `output.schema` | 通过；`tools` 恰 9 条；`readers` 覆盖全部别名；每项都有 `actions.catalog/series` 数组 |
| TC-05-22 | `guide` 携带 `intents` / `canSay` | 单测对比 `data/onboarding.js` | 两项与常量逐项相等；`intents[].reply` 不含 `hydro_`；`askUserInsteadOfGuessing` 含四类且要求附说明（`test/unit/onboarding.test.mjs` TC-14-08） |
| TC-05-21 | 9 个工具描述 | `createXToolDefinition().description` | 每个都含 `hydro_workspace({action:"guide"})`、`列给用户选`、`不要自己猜`（`test/unit/tool-guidance.test.mjs`） |
| TC-05-20 | `guide` 的 reader 能力与实现同源 | 单测对比 `actionsForReader()` | 两者逐项相等（不许两处各写一份表）；`grdc/crd/rsvrinflow` 不给 `object_ids`，`station` 不给 `read_ts` |

## 7. 未决问题

- Q1：`ensure` 是否需要流式进度（长任务给模型中间反馈）？当前同步返回；若实测安装超过 2 分钟且用户体感差，P4 再评估是否改为后台 job + 轮询。
- Q2：`list` 的分页在 JSON 输出里是否冗余（产物通常 <100）？保留但默认 20，避免大库时输出爆炸。