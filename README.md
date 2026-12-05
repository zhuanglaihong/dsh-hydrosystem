# dsh-hydrosystem

**Hydrology toolkit for DeepSeek Harness** — data inspection, simulation diagnostics, hydro-meteorological plots, unit conversion, and a reusable artifact library.

面向 DeepSeek Harness 的水文工具集：数据体检、数据质检、模拟效果诊断、水文图绘制、单位换算，外加数据集管理、时序读取、目录查询，以及模型率定/模拟/评估，共 13 个工具；产物按「数据集 / 流域 / 类型」组织，可跨对话、跨工作区复用。

- 版本：`0.1.1`
- 状态：**hydroutils + hydrodataset + hydrodatasource + hydromodel 四个包已接入，13 个工具全部可用**（见文末「当前状态」）
- 要求：DSH `>=0.2.2-rc.1 <0.3.0`，Node.js `>=22`
- 许可证：MIT

## 安装

```bash
dsh plugin --profile <profile> add dsh-hydrosystem
```

也可以从 DSH 插件市场的安装入口安装：在插件管理里搜索 `dsh-hydrosystem`，安装后启用即可。两种方式装的是同一个 npm 包，装完后插件管理页会显示标题、描述与图标。

插件的运行时文件都在 `$DSH_HOME` 下的两个空间里（见「目录」一节），不会往你的仓库里写东西；禁用插件后，注册的工具与资源会一并释放，**但你的数据集与产物不会被删**。

## 首次使用：不用记工具名

**你只需要说出想做什么**，比如：

- 「帮我看看这份数据的质量，有问题先别改」
- 「算一下这个模拟的 NSE 和 KGE，再画一条 2005–2014 的过程线」
- 「把这份 m³/s 的流量换成 mm/d，面积 383.82 km²」
- 「把 CAMELS-US 里 01052500 的日流量读出来，做个流量历时曲线」

模型会自己选工具、自己排顺序。插件自带一份水文操作手册（按需加载的 skill），所以**不需要**
在新对话里先让 agent 跑 `guide`，也不需要记住任何工具名或参数名。

真正无法从上下文推断的只有四类，模型会用**选项**问你（每个选项附一句说明，例如体积、
耗时、结果差别）：用哪个数据集或文件、要不要下载公开数据集、画哪种图或算哪些指标、
取哪段时间。

### 环境是自动准备的

首次使用前插件会自己装 Python 环境（约 **1–2 分钟**，**需要网络**，按锁文件 **105 个包
约 426 MB**，实测 75 秒）。**不需要你手动执行任何命令**：插件激活时就在后台准备，
`hydro_workspace {action:"status"}` 能看到进度；只有报 `ENV_NOT_READY` 时才需要
`{action:"ensure"}` 催一次。

- 环境建在 `$DSH_HOME/data/hydrosystem/venv/`。基底解释器按平台探测（macOS 上优先独立 Python，因为 DSH 自带的 Python 是 hardened runtime，装不了二进制 wheel）。
- 必须是 Python ≥ 3.10：`hydrodataset` / `hydrodatasource` 0.3.0 的 `Requires-Python` 就是 `>=3.10`，低于此版本会在 `ensure` 阶段直接被拒并说明原因。
- 安装失败会按网络 / 权限 / 编译 / 版本分类给出提示。网络受限时可通过 `pipIndexUrl` 指定镜像。

## 工具一览

| 工具 | 作用 |
| --- | --- |
| `hydro_workspace` | 环境与产物管理：`status` 环境与产物概览、`ensure` 准备环境、`list` 按数据集/流域/类型筛选产物、`prune` 按保留期清理、`datasets` 列已登记数据集、`guide` 列全部工具与每个数据源能调哪些动作（不确定时先看它）。唯一会写环境、删产物的工具。 |
| `hydro_inspect` | 数据体检：时间步长、时间单调性、重复时间戳、缺测比例、全常量列、负值径流、极端值。只读，不算指标、不画图、不落产物。 |
| `hydro_diagnose` | 模拟效果诊断：把模拟序列与观测序列对齐后给出 NSE、KGE、RMSE、Bias、ubRMSE、Corr、R²、FHV、FLV。只出数，不出图。 |
| `hydro_plot` | 水文图：`timeseries`、`rainfall_runoff`、`scatter`、`box`、`ecdf`、`heatmap`、`fdc`、`map`（`map` 需 cartopy）。只出图，不算指标。 |
| `hydro_convert` | 单位换算：流量、径流深、水量等量纲互换，可传入流域面积。只改量纲，不算指标、不画图。 |
| `hydro_dataset` | 数据集管理：`register_local` 登记本地数据目录（不复制）、`download` 下载（首版 caravan）、`create_template` 生成自制数据骨架、`list`/`status`/`remove`。 |
| `hydro_catalog` | 元数据查询：`object_ids`、`attributes`、`area`、`mean_prcp`、`station_info`、`tg_info`、`crd_info`。七个动作全部只读，不落产物。 |
| `hydro_series` | 时序读取：`read_ts`、`read_multi`、`read_forecast`、`read_station_ts`、`read_grdc`、`read_rsvr_inflow`，产物落「series」类，按参数复用。 |
| `hydro_qc` | 数据质检与修复：`check` 只报告（缺测 / 恒定填充 / 恒定零 / 尖峰 / 哨兵值 / 越界 / 时间轴），`clean` 按 `fix`（`mask` / `interpolate` / `smooth`）修复并落「qc」类产物，可直接喂回 `hydro_inspect` / `hydro_diagnose`。 |
| `hydro_model` | 模型目录：`list` 有哪些模型与目标函数、`describe` 看某模型的参数名与取值范围、`check` 体检率定依赖（numba / spotpy / scipy / deap）。只读。 |
| `hydro_calibrate` | 率定：选模型、算法（SCE-UA / GA / scipy）、流域与训练/测试期，按 `preset`（`fast` 默认 / `precise` / `custom`）定预算，返回最优参数、九项指标与「评估次数 / 是否收敛」账本。支持 `basins` 多流域并行。 |
| `hydro_simulate` | 用一组参数（或 `fromCalibration` 的率定结果）在指定时段跑模型，输出模拟序列与指标。 |
| `hydro_evaluate` | 用率定结果在验证期评估：只给 `fromCalibration` 时自动从率定产物恢复模型 / 数据集 / 时段。 |

数据有三种传法（**三选一**）：文件路径（CSV / JSON / NPZ）、小规模内联数组（默认上限 4096 点）、或直接指数据集
`{dataset, basinId, variable, timeRange?, unit?, label?}` —— 第三种由插件物化成两列 CSV 再交给工具，不需要你手动导出
（`label` 只是绘图图例名，不是数据字段）。

典型流程：

```
hydro_dataset register_local → hydro_catalog object_ids → hydro_series read_ts
  → hydro_diagnose / hydro_plot（也可以直接给 {dataset, basinId, variable}）
```

## 目录

插件把「会被删掉的」和「你的资产」分成两个空间：

```text
$DSH_HOME/data/hydrosystem/      # 插件空间（卸载即删，可重建）：venv、运行时状态、缓存
$DSH_HOME/state/hydrosystem/
$DSH_HOME/cache/hydrosystem/
$DSH_HOME/hydrosystem/           # 静态仓库（卸载不删，重装后接着用）
├── dataset/                     # 数据集（登记的是路径，不复制数据）
├── registry/datasets/<id>.json  # 登记表
├── artifacts/                   # 产物库
└── calibrate/                   # 率定结果（后续阶段）
```

路径权威表是 `$DSH_HOME/state/hydrosystem/locations.json`；`hydro_workspace({action:'status'})` 的
`dataLayer` 字段会报告它们是否存在、是否可用。

## 产物库

产物库是全局的、按维度组织的目录树：

```text
$DSH_HOME/hydrosystem/artifacts/
└── <dataset>/                     数据集
    ├── <basin>/                   流域
    │   ├── plot/timeseries-<key8>/{figure.png, meta.json}
    │   ├── diagnose/metrics-<key8>.json
    │   ├── series/read-ts-<key8>/data.csv
    │   ├── convert/<key8>.csv
    │   ├── qc/clean-<key8>/{data.csv, report.json}
    │   └── calibration/<model>-<algorithm>-<key8>/{calibration.json, simulated_series.csv, …}
    └── _multi/                    跨流域聚合产物
```

- `dataset`：调用时显式传入优先；未传则由输入文件父目录名 + 哈希派生，并登记到数据集注册表，保证目录名稳定可读。
- `basin`：单流域产物归入该流域；跨多流域的产物归入 `_multi`，全部流域记在 `meta.json` 里。
- 复用：产物目录名里的 `key8` 来自
  `sha256(工具名 + 工具版本 + 归一化参数 + 输入指纹 + 环境指纹)`。
  同参数再调一次会直接命中已有产物并返回（不重画、不重算）；`force: true` 强制重建；输入文件或依赖版本变了会自动失效。
- 镜像：图类产物会复制到当前工作区的 `.dsh-hydrosystem/plots/<dataset>/<basin>/<kind>-<key8>.png`，便于直接打开查看。镜像失败只记一条 warning，不影响主流程。
- 保留期：图 30 天、指标 90 天、时序 30 天、换算 7 天、质检 90 天、模拟 30 天；
  率定产物（`calibration`）**永不按时间过期**（一次率定可能几十分钟到几小时），只按 `keepPerKey` 保留最新的一份，
  要清理请显式用 `hydro_workspace({action:'prune'})`。

## 配置项

在 profile 的 `cordis.patch.yml` 里覆盖（用户 patch 层在插件升级后依然保留）：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `hydrosystemRoot` | `$DSH_HOME/hydrosystem` | 静态仓库根（数据集 / 登记表 / 产物 / 率定），卸载不删 |
| `datasetsDir` | `<hydrosystemRoot>/dataset` | 数据集目录；`~/.dsh/hydrosystem/hydro_setting.yml` 的 `storage.local.root` 指向它 |
| `artifactsDir` | `<hydrosystemRoot>/artifacts` | 产物库根 |
| `dataRoot` | `$DSH_HOME/data/hydrosystem` | 插件空间：venv 的根；由 bundle patch 用 `dshHomePath('data','hydrosystem')` 注入 |
| `stateRoot` | `$DSH_HOME/state/hydrosystem` | `runtime.json`、日志、文件锁、清理状态 |
| `cacheRoot` | `$DSH_HOME/cache/hydrosystem` | 临时请求与中间文件，可随时删 |
| `pythonPath` | `null` | 高级项：指定外部 Python 解释器，覆盖自管环境 |
| `pipIndexUrl` | `null` | pip 索引镜像；空表示用默认源 |
| `hydroutilsVersion` | `'0.2.0'` | 锁定的上游 hydroutils 版本 |
| `installTimeoutMs` | `900000` | 单次 `ensure` 超时（15 分钟） |
| `maxInlineSamples` | `4096` | 允许内联数组的最大样本数，超出需改用文件路径 |
| `maxInspectColumns` | `500` | `hydro_inspect` 返回的最大列数；超出时截断并用 `columnsTruncated`/`columnsTotal` 声明 |
| `maxSeriesCells` | `100000000` | 时序读取的规模守卫（对象数 × 步数 × 变量数），超出直接拒绝而不是让上游 OOM |
| `hashStrategy` | `'sha256'` | 输入指纹策略；默认内容哈希（正确性优先），超大文件可显式改 `'mtime-size'` |
| `mirror.plots` | `true` | 是否把图类产物镜像到工作区 |
| `mirrorDir` | `<workspace>/.dsh-hydrosystem` | 镜像根目录；空表示默认位置 |
| `retention.plot` | `30` | 图类产物保留天数；`null` 表示永不自动删除 |
| `retention.diagnose` | `90` | 指标类产物保留天数 |
| `retention.convert` | `7` | 换算产物保留天数 |
| `enabledPackages` | `['hydroutils','hydrodataset']` | 启用的能力域；`hydroutils` 提供核验可视化 5 工具，`hydrodataset` 提供数据管理 3 工具 |
| `enabledTools` | `null`（全部） | 只启用部分工具时的白名单 |

上表是 `PLAN.md` 第 8 节定义的配置面。当前 `src/config.js` 的 Config schema 用等价的扁平字段（`mirrorPlots`、`retentionPlotDays`、`retentionDiagnoseDays`、`retentionConvertDays`），实现阶段收口前，写 profile patch 时以 `src/config.js` 的字段名为准。

## 当前状态

**13 个工具全部可用；P8（数据层）、P9-a（质检）、P9-b（模型率定）已完成。**

- A 域（核验可视化）：`hydro_workspace` / `hydro_inspect` / `hydro_diagnose` / `hydro_plot` / `hydro_convert`。
- B 域（数据管理）：`hydro_dataset` / `hydro_catalog` / `hydro_series`。
- 依赖全部按 `packaging/requirements.lock.txt` 锁定（105 个基础包 / 约 486 MB；加上率定模块的 numba+llvmlite+spotpy 后约 585 MB），`node scripts/sync-lock.mjs` 生成运行期清单。
- 上游包的已知缺陷在 `docs/UPSTREAM-API.md` 里逐条记录（例如 `MultiDatasetReader.read_data` 在 0.3.0 恒返回 `{}`），插件都绕开或自实现了。

数据清洗已有 `hydro_qc`（检查 7 类问题、4 档修复）；模型率定已有 `hydro_model` / `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate`（14 个注册模型，10 个可率定；多个流域用 `basins` 数组一次跑完，按本机核数自动并行；率定有 `fast` / `precise` / `custom` 三档，默认 `fast` 按 30 分钟预算自动换算，返回体如实报「真实评估次数 / 是否收敛」）。尚未做的：洪水事件识别（`hydro_events`）、深度学习（`torchhydro`）。

开发相关：

- `PLAN.md` —— 完整设计：架构、产物库、环境管理、工具规格、阶段计划、风险
- `docs/ARCHITECTURE.md` —— 架构速览
- `docs/REUSE.md` —— **产物复用规则**：什么算「同样的输入」、七类产物的复用键与保留策略、怎么强制重算与清理
- 源码是纯 JavaScript + JSDoc + `// @ts-check`，无构建步骤；`npm run check` 只做语法检查，`npm run pack:check` 核对发布清单

## 许可证

MIT，见 `LICENSE`。
