# 架构速览

> 面向开发者的一页纸地图。完整设计（决策依据、工具规格、环境流程、阶段计划、风险）在仓库根目录的 `PLAN.md`，本文只做摘要；两者冲突时以 `PLAN.md` 为准。

## 1. 三层契约

```text
┌─ L1 工具层  src/packages/<hydro_pkg>/tools/*.js
│    defineTool：参数校验 → 调 L2 → 结果转 ContentBlock
│    约束：不出现 execFile、不拼路径、不知道 python 如何启动
├─ L2 桥接层  src/bridge/ + src/artifacts/
│    契约：invoke({ operation, params, timeoutMs, signal })
│    唯一知道：如何起 python、如何传参、如何取回产物
│    产物层唯一知道：如何计算 key、如何落盘、如何复用与清理
└─ L3 脚本层  src/packages/<hydro_pkg>/python/<operation>.py
     每个操作一个脚本：读请求 → 调上游包 → 输出固定信封
```

三层的意义：换水文包只动 L1 与 L3 的目录，L2 不变；L1 不感知 Python，L2 不感知水文语义。

## 2. JS ↔ Python 信封

这是唯一锁死的契约，比任何模块边界都重要。

请求（bridge 写入临时文件）：

```json
{ "schemaVersion": 1, "operation": "diagnose", "params": { }, "artifactDir": "/abs/path" }
```

成功响应（stdout 单行 JSON）：

```json
{
  "ok": true,
  "data": { },
  "artifacts": [{ "name": "figure.png", "path": "/abs/path/figure.png", "kind": "image", "bytes": 12345 }],
  "warnings": []
}
```

失败响应：

```json
{ "ok": false, "error": { "code": "INVALID_INPUT", "message": "…", "retryable": false, "details": { } } }
```

硬性规则：

- **stdout 只输出一行 JSON**；诊断、警告、第三方库日志一律走 **stderr**。
- 退出码：`0` 成功、`2` 输入错误、`1` 执行失败。
- 脚本可独立手工调试：`venv/bin/python diagnose.py request.json`。
- 错误码：`ENV_NOT_READY` / `INVALID_INPUT` / `DATA_PARSING_FAILED` / `UNIT_MISMATCH` / `UPSTREAM_ERROR` / `TIMEOUT` / `INTERNAL`。
- **路径约定**：Python 侧只把产物写进请求里给定的 `artifactDir`，不自行决定位置——路径策略全部由 JS 侧产物层掌控。

## 3. 目录结构与模块职责

```text
dsh-hydrosystem/
├── package.json                 # name/exports/files/dsh.bundle/dsh.engines
├── cordis.patch.yml             # Loader 行（先 1 行，后续加 preset 行）
├── src/
│   ├── index.js                 # apply(ctx, config)：只做聚合与配置解析
│   ├── config.js                # Config（schemastery）
│   │
│   ├── bridge/                  # Python 调用
│   │   ├── invoke.js            # execFile 封装：超时 / exec.signal / 信封解析
│   │   ├── envelope.js          # 请求写入、响应校验、错误映射
│   │   └── errors.js            # 错误码 → 模型可读文案
│   │
│   ├── artifacts/               # 产物库（核心，多包共用）
│   │   ├── keys.js              # content-key 计算与归一化
│   │   ├── layout.js            # 数据集/流域/类型 路径解析
│   │   ├── store.js             # 原子写入、复用查找、meta 读写
│   │   ├── classes.js           # 产物类注册表（TTL/镜像策略）
│   │   ├── mirror.js            # 工作区镜像
│   │   └── prune.js             # 保留期清理
│   │
│   ├── datasets/                # 数据集注册表（为后续数据构建包预留）
│   │   └── registry.js          # id 校验、注册、解析、自动派生
│   │
│   ├── env/                     # 插件自有 Python 环境
│   │   ├── locate.js            # 基底解释器探测（自带 → 系统）
│   │   ├── provision.js         # venv 创建 + pip install + 校验（含文件锁）
│   │   └── runtime-state.js     # runtime.json 读写
│   │
│   ├── packages/
│   │   └── hydroutils/
│   │       ├── index.js         # register(ctx, deps)
│   │       ├── tools/           # 5 个工具，一工具一文件
│   │       │   ├── workspace.js
│   │       │   ├── inspect.js
│   │       │   ├── diagnose.js
│   │       │   ├── plot.js
│   │       │   └── convert.js
│   │       └── python/          # 5 个脚本，与工具同名
│   │           ├── probe.py
│   │           ├── inspect_data.py
│   │           ├── diagnose.py
│   │           ├── plot.py
│   │           └── convert.py
│   │
│   ├── presets/                 # 【后续】hydro-expert
│   └── client/                  # 【后续】专属 UI
│
├── locale/{en,zh}.json
├── icon.svg
├── docs/{DETAIL.md, DETAIL.zh.md}
├── test/
└── .github/workflows/release.yml
```

装配顺序（`src/index.js` 的 `apply`）：先注册 `workspace` 工具，保证环境不可用时 agent 仍有一个可调用的诊断入口；再按 `enabledPackages` 逐个调用各包的 `register()`。所有注册都包在 `ctx.effect()` 内并返回清理函数，禁用插件时整体释放。

## 4. 四个物理位置

```text
$DSH_HOME/
├── profiles/<profile>/node_modules/dsh-hydrosystem/   ← ① 插件代码（包管理器所有，不可写）
├── data/hydrosystem/
│   ├── venv/                                          ← ② 插件安装的软件
│   └── artifacts/                                     ← ③ 产物库（核心）
├── state/hydrosystem/                                 ← ④ 日志、runtime.json、锁、清理状态
└── cache/hydrosystem/tmp/                             ← 临时请求/中间文件（可重建）
```

工作区（可选镜像）：

```text
<workspace>/.dsh-hydrosystem/plots/<dataset>/<basin>/<kind>-<key8>.png
```

| 类别 | 位置 | 谁管 | 插件可否写 |
| --- | --- | --- | --- |
| 插件代码 | `profiles/<p>/node_modules/dsh-hydrosystem/` | profile 包管理器 | 不可 |
| venv | `$DSH_HOME/data/hydrosystem/venv/` | 插件 | 可 |
| 产物库 | `$DSH_HOME/data/hydrosystem/artifacts/` | 插件 | 可 |
| 日志/状态 | `$DSH_HOME/state/hydrosystem/` | 插件 | 可 |
| 镜像 | `<workspace>/.dsh-hydrosystem/` | 插件 | 可 |

**原则：插件代码目录只读语义。** 包管理器会在升级时整体替换该目录，任何写进插件代码目录的东西都会丢；一切运行时状态放 `$DSH_HOME`，并按 DSH 的分类规范归位——`dshHomePath('data'|'state'|'cache', 'hydrosystem')` 分别对应已装软件、状态、可重建缓存（patch 上下文实测不支持 `dshPath`，故用 `dshHomePath`）。三个路径都由 `cordis.patch.yml` 注入，可被用户 profile patch 覆盖；缺省时 `src/config.js` 会自行推导同样的默认值。

## 5. 产物库

```text
artifacts/
├── <dataset>/                   数据集维度
│   ├── <basin>/                 流域维度
│   │   ├── plot/timeseries-<key8>/{figure.png, meta.json}
│   │   ├── diagnose/metrics-<key8>.json
│   │   └── convert/<key8>.csv
│   └── _multi/                  跨流域聚合产物
└── _adhoc/<sourceHash8>/        未命名数据集（按输入文件路径派生）
```

定位：全局库是唯一权威副本，工作区只放镜像（默认只镜像图）。原因是工作区在不同对话之间不固定、可能是远程或临时目录，放工作区就无法跨对话复用。

content-key：

```text
contentKey = sha256( toolName + toolVersion + normalizedParams
                   + sorted(inputFingerprints) + envFingerprint )
```

- `normalizedParams` 剔除不影响结果的字段；`inputFingerprints` 默认 `size + sha256`（内容哈希），显式 `hashStrategy: 'mtime-size'` 时改用 `size + mtime`（超大文件的省时选项）；`envFingerprint` 由 hydroutils 版本 + 插件版本 + Python 版本组成，依赖升级会让旧产物自动失效。
- 复用流程：算 key → 目标目录存在且 `meta.json` 的 `contentKey` 一致且文件校验通过则命中返回 → 否则写入 `cacheRoot/tmp/<uuid>/`、校验、原子 rename 到目标目录、写 `meta.json`。先写临时目录再 rename，杜绝半成品被后续复用。
- `reuse: true`（默认）命中即返回，`force: true` 忽略已有产物重建。
- 产物类注册表决定镜像与保留策略：`plot` 镜像、30 天；`diagnose` 不镜像、90 天；`convert` 不镜像、7 天。`ttlDays: null` 表示永不自动删除，留给率定结果、模型权重这类"丢了就是丢用户工作"的产物。

产物记录（`meta.json`）至少包含：`artifactId`、`class`、`kind`、`dataset`、`basins`、`scope`、`createdAt`、`producer`、`contentKey`、`params`、`inputs`、`env`、`files`、`ttlDays`。

## 6. 并发与清理

| 场景 | 机制 |
| --- | --- |
| 多会话并发调同一工具 | 每次调用独立 `tmp/<uuid>/`，产物按 key 原子 rename；同 key 并发时后到者复用先到者结果 |
| 多会话同时触发 `ensure` | 文件锁 `state/hydrosystem/ensure.lock`；后到者返回"安装进行中" |
| 清理与写入并发 | 清理只处理超期目录；正在写入的目录在 tmp 下，不受影响 |

清理在插件激活后异步执行一次（`ctx.effect` 内启动，不阻塞加载），也可由 `hydro_workspace({ action: 'prune' })` 触发；只删 `artifacts/` 下符合自身布局的目录，状态记入 `state/hydrosystem/prune-state.json`，失败静默、下次再试。

## 7. 扩展点

| 未来动作 | 改动范围 | 不动 |
| --- | --- | --- |
| 加第二个水文包 | 新建 `src/packages/<name>/`，`index.js` 加一行注册 | bridge / artifacts / env / 发布配置 |
| 新增产物类型 | `artifacts/classes.js` 加一类 + 对应工具写入 | 存储布局、复用逻辑、清理策略 |
| 加 preset | `cordis.patch.yml` 加一行 + 新建 `src/presets/` | 全部工具代码 |
| 加 UI | `package.json` 加 `./client` + `dsh.client`，新建 `src/client/` | 全部 Host 代码 |

完整设计、决策记录与阶段验收标准见 `PLAN.md`。
