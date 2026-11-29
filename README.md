# dsh-hydrosystem

**Hydrology toolkit for DeepSeek Harness** — data inspection, simulation diagnostics, hydro-meteorological plots, unit conversion, and a reusable artifact library.

面向 DeepSeek Harness 的水文工具集：把水文气象时间序列的数据体检、模拟效果诊断、水文图绘制、单位换算收成 5 个工具，产物按「数据集 / 流域 / 类型」组织，可跨对话、跨工作区复用。

- 版本：`0.1.0`
- 状态：**P1 骨架阶段，5 个工具尚未实现**（见文末「当前状态」）
- 要求：DSH `>=0.2.2-rc.1 <0.3.0`，Node.js `>=22`
- 许可证：MIT

## 安装

```bash
dsh plugin --profile <profile> add dsh-hydrosystem
```

也可以从 DSH 插件市场的安装入口安装：在插件管理里搜索 `dsh-hydrosystem`，安装后启用即可。两种方式装的是同一个 npm 包，装完后插件管理页会显示标题、描述与图标。

插件的全部运行时文件都在 `$DSH_HOME` 下（见「产物库」一节），不会往你的仓库里写东西；禁用插件后，它注册的工具与资源会一并释放。

## 首次使用

首次调用水文工具前，先准备插件自己的 Python 环境：

```js
hydro_workspace({ action: 'ensure' })
```

- 约需 **3–8 分钟**，**需要网络**：首次会下载数百 MB 依赖。
- 环境建在 `$DSH_HOME/data/hydrosystem/venv/`。基底解释器优先用 DSH 自带的 Python（3.12），探测不到时回退系统 `python3`；不会向 DSH 自带运行时安装任何包。
- 装好后用 `hydro_workspace({ action: 'status' })` 确认，返回 `ready: true`；之后同参数调用是秒级。
- 安装失败会按网络 / 权限 / 编译 / 版本分类给出提示。网络受限时可通过 `pipIndexUrl` 指定镜像。

## 工具一览

| 工具 | 作用 |
| --- | --- |
| `hydro_workspace` | 环境与产物管理：`status` 环境与产物概览、`ensure` 准备环境、`list` 按数据集/流域/类型筛选产物、`prune` 按保留期清理。唯一会写环境、删产物的工具。 |
| `hydro_inspect` | 数据体检：时间步长、时间单调性、重复时间戳、缺测比例、全常量列、负值径流、极端值。只读，不算指标、不画图、不落产物。 |
| `hydro_diagnose` | 模拟效果诊断：把模拟序列与观测序列对齐后给出 NSE、KGE、RMSE、Bias、ubRMSE、Corr、R²、FHV、FLV。只出数，不出图。 |
| `hydro_plot` | 水文图：`timeseries`、`rainfall_runoff`、`scatter`、`box`、`ecdf`、`heatmap`、`fdc`、`map`（`map` 需 cartopy）。只出图，不算指标。 |
| `hydro_convert` | 单位换算：流量、径流深、水量等量纲互换，可传入流域面积。只改量纲，不算指标、不画图。 |

数据以文件路径（CSV / JSON / NPZ）为主传参，只有小序列才建议内联数组（默认上限 4096 点）。

## 产物库

产物库是全局的、按维度组织的目录树：

```text
$DSH_HOME/data/hydrosystem/artifacts/
└── <dataset>/                     数据集
    ├── <basin>/                   流域
    │   ├── plot/timeseries-<key8>/{figure.png, meta.json}
    │   ├── diagnose/metrics-<key8>.json
    │   └── convert/<key8>.csv
    └── _multi/                    跨流域聚合产物
```

- `dataset`：调用时显式传入优先；未传则由输入文件父目录名 + 哈希派生，并登记到数据集注册表，保证目录名稳定可读。
- `basin`：单流域产物归入该流域；跨多流域的产物归入 `_multi`，全部流域记在 `meta.json` 里。
- 复用：产物目录名里的 `key8` 来自
  `sha256(工具名 + 工具版本 + 归一化参数 + 输入指纹 + 环境指纹)`。
  同参数再调一次会直接命中已有产物并返回（不重画、不重算）；`force: true` 强制重建；输入文件或依赖版本变了会自动失效。
- 镜像：图类产物会复制到当前工作区的 `.dsh-hydrosystem/plots/<dataset>/<basin>/<kind>-<key8>.png`，便于直接打开查看。镜像失败只记一条 warning，不影响主流程。
- 保留期：图 30 天、指标 90 天、换算 7 天；过期产物会被自动清理。

## 配置项

在 profile 的 `cordis.patch.yml` 里覆盖（用户 patch 层在插件升级后依然保留）：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `dataRoot` | `$DSH_HOME/data/hydrosystem` | venv 与产物库的根；由 bundle patch 用 `dshHomePath('data','hydrosystem')` 注入；缺省时代码自动推导 |
| `stateRoot` | `$DSH_HOME/state/hydrosystem` | `runtime.json`、日志、文件锁、清理状态 |
| `cacheRoot` | `$DSH_HOME/cache/hydrosystem` | 临时请求与中间文件，可随时删 |
| `pythonPath` | `null` | 高级项：指定外部 Python 解释器，覆盖自管环境 |
| `pipIndexUrl` | `null` | pip 索引镜像；空表示用默认源 |
| `hydroutilsVersion` | `'0.2.0'` | 锁定的上游 hydroutils 版本 |
| `installTimeoutMs` | `900000` | 单次 `ensure` 超时（15 分钟） |
| `maxInlineSamples` | `4096` | 允许内联数组的最大样本数，超出需改用文件路径 |
| `maxInspectColumns` | `500` | `hydro_inspect` 返回的最大列数；超出时截断并用 `columnsTruncated`/`columnsTotal` 声明 |
| `hashStrategy` | `'sha256'` | 输入指纹策略；默认内容哈希（正确性优先），超大文件可显式改 `'mtime-size'` |
| `mirror.plots` | `true` | 是否把图类产物镜像到工作区 |
| `mirrorDir` | `<workspace>/.dsh-hydrosystem` | 镜像根目录；空表示默认位置 |
| `retention.plot` | `30` | 图类产物保留天数；`null` 表示永不自动删除 |
| `retention.diagnose` | `90` | 指标类产物保留天数 |
| `retention.convert` | `7` | 换算产物保留天数 |
| `enabledPackages` | `['hydroutils']` | 启用的水文包；后续加水文包时在此追加 |
| `enabledTools` | `null`（全部） | 只启用部分工具时的白名单 |

上表是 `PLAN.md` 第 8 节定义的配置面。当前 `src/config.js` 的 Config schema 用等价的扁平字段（`mirrorPlots`、`retentionPlotDays`、`retentionDiagnoseDays`、`retentionConvertDays`），实现阶段收口前，写 profile patch 时以 `src/config.js` 的字段名为准。

## 当前状态

**P1 骨架阶段，工具尚未实现。**

仓库里目前只有可安装的骨架：`package.json`、`cordis.patch.yml`、配置 schema 与空的 `apply()`、locale 展示元数据、图标和文档。5 个工具都还没有注册——调用它们不会返回结果，`hydro_workspace({ action: 'ensure' })` 也还不会创建环境。后续按 `PLAN.md` 的阶段表推进，验收标准写在同一条目里。

开发相关：

- `PLAN.md` —— 完整设计：架构、产物库、环境管理、工具规格、阶段计划、风险
- `docs/ARCHITECTURE.md` —— 架构速览
- 源码是纯 JavaScript + JSDoc + `// @ts-check`，无构建步骤；`npm run check` 只做语法检查，`npm run pack:check` 核对发布清单

## 许可证

MIT，见 `LICENSE`。
