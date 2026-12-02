# 水文分析工具集

dsh-hydrosystem 在 DSH agent 里加了 8 个水文工具，底层是 Python 包 hydroutils 0.2.0、hydrodataset 0.3.0 与 hydrodatasource 0.3.0。它管理数据集（登记、查元数据、读时序），在任何计算之前说清数据有什么问题，把模拟与观测对照打分，画出本来要手工拼的水文图，并把每次结果存进一个库，后续同样输入的调用直接复用而不重算。

三个 Python 包按锁文件安装（105 个包、约 426 MB），版本固定、行为可复现。

## 工具

| 工具 | 作用 |
| --- | --- |
| `hydro_workspace` | 环境与产物管理。动作：`status`（环境就绪状态、解释器来源与版本、可选能力、产物计数）、`ensure`（准备私有 Python 环境）、`list`（按数据集/流域/类型/图种筛选产物）、`prune`（按保留期清理，支持 dryRun）、`datasets`（列出已登记的数据集）、`guide`（列出全部工具、每个数据源能调哪些动作、典型流程——不确定该用什么时先看它）。是唯一会写环境状态或删产物的工具。 |
| `hydro_inspect` | 只读体检：时间步长、时间单调性、重复时间戳、各列缺测比例、全常量列、负值径流、极端值。不算指标、不画图、不落产物。 |
| `hydro_diagnose` | 把模拟序列与观测序列按时间对齐，返回 NSE、KGE、RMSE、Bias、ubRMSE、Corr、R²、FHV、FLV。只出数，绝不出图。 |
| `hydro_plot` | 绘制 `timeseries`、`rainfall_runoff`、`scatter`（观测-模拟对照并带 1:1 线）、`box`、`ecdf`、`heatmap`、`fdc`、`map`。只出图，绝不算指标。 |
| `hydro_convert` | 在流量、径流深、水量等单位之间换算，可传入流域面积。只改数值的量纲，不做别的。 |
| `hydro_dataset` | 数据集管理。动作：`register_local`（登记本地目录，不复制数据）、`download`（下载公开数据集，首版只 caravan）、`create_template`（生成自制数据骨架）、`list`、`status`、`remove`（只删登记，不动数据）。 |
| `hydro_catalog` | 元数据查询。动作：`object_ids`、`attributes`、`area`、`mean_prcp`、`station_info`、`tg_info`、`crd_info`。七个动作全部只读，不落产物。 |
| `hydro_series` | 时序读取。动作：`read_ts`、`read_multi`、`read_forecast`、`read_station_ts`、`read_grdc`、`read_rsvr_inflow`。结果落「series」类产物，同参数再调用直接复用。 |

## 用法

1. 从 DSH 插件市场安装，或把 npm 包加入某个 profile。安装后即使不启用，也能在插件详情里看到标题、描述与图标。
2. 环境由插件自己在后台准备：在 `$DSH_HOME/data/hydrosystem/venv/` 下建私有虚拟环境，按锁文件安装 105 个包（约 426 MB，实测 75 秒），逐项校验能否导入，再记录版本。通常不需要手动触发；`hydro_workspace({action:'status'})` 能看到进度与结果。也可以显式调用 `ensure` 手动重建。不会向 DSH 自带的 Python 运行时安装任何包。
3. 数据有三种传法（三选一）：文件路径（CSV、JSON、NPZ，可带列名、时间列与单位）；小序列用内联数组（默认上限 4096 个点）；或者直接指数据集 `{dataset, basinId, variable, timeRange?}`（绘图时可加 `label` 起图例名），由插件物化成两列 CSV 再交给工具，不需要手动导出。
4. 用可选的 `dataset` 与 `basinId` 给结果归位。未传 `dataset` 时，由输入文件的父目录名加短哈希派生，并登记进一个小型数据集注册表，使产物目录名稳定可读。
5. 产物按「工具、工具版本、归一化参数、输入指纹、环境指纹」共同定址。同样输入再调一次会返回已有产物而不重算；`force: true` 强制重建；输入文件或依赖版本变化时旧产物自动失效。
6. 产物落在全局库 `$DSH_HOME/hydrosystem/artifacts/`，依次按数据集、流域、类型组织。图类产物同时复制到工作区的 `.dsh-hydrosystem/plots/` 方便直接打开；权威副本始终是全局库。

## 产物位置

| 位置 | 内容 |
| --- | --- |
| `$DSH_HOME/hydrosystem/dataset/` | 数据集（登记的是路径，不复制数据） |
| `$DSH_HOME/hydrosystem/registry/datasets/<id>.json` | 数据集登记表 |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/plot/` | 每张图一个目录，含 `figure.png` 与 `meta.json` |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/series/` | 每次时序读取一个 `data.csv` |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/diagnose/` | 每次诊断一个 `metrics-<key>.json` |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/convert/` | 换算后的序列 CSV |
| `$DSH_HOME/hydrosystem/artifacts/<dataset>/_multi/` | 跨多个流域的产物 |
| `$DSH_HOME/data/hydrosystem/venv/` | 插件自己的 Python 环境 |
| `$DSH_HOME/state/hydrosystem/` | `runtime.json`、日志、文件锁、清理状态 |
| `<workspace>/.dsh-hydrosystem/plots/` | 图类产物的镜像 |

## 限制

| 限制 | 影响 |
| --- | --- |
| 环境需要网络 | 首次准备约 420 MB；离线机器无法完成。失败按类别（网络、权限、编译、版本）报告，而不是丢一段原始日志。 |
| 需要 Python ≥ 3.10 | `hydrodataset` / `hydrodatasource` 0.3.0 的 `Requires-Python` 就是 `>=3.10`；低于此版本的基底解释器会被拒绝并说明原因。 |
| 自制数据有硬性布局 | `attributes/attributes.csv` 必须有 `basin_id` 与 `area` 列；`timeseries/<步长>/<流域>.csv` 首列必须叫 `time`、列名必须与 `timeseries/<步长>_units_info.json` 里的键完全一致；流域 id 只能用字母数字下划线。`create_template` 会生成正确的骨架，`register_local` / `status` 会逐项检查并说明缺什么。 |
| cartopy 是可选的重依赖 | 它依赖 GEOS 与 PROJ，可能装不上。缺失时 `map` 图种会从能力列表里剔除；其余 7 种图与全部计算工具照常工作，`status` 会明确报告该项能力缺失。 |
| 图内的中文标签需要字体 | 标签使用 SimHei。字体缺失时（macOS 默认如此）标签回退为英文，并返回一条 warning，而不是直接失败。 |
| 绘图拒绝混合单位 | 单位不一致的序列不会叠加到一张图上，需要先换算单位。 |
| 诊断与绘图职责不重叠 | `hydro_diagnose` 不出图，`hydro_plot` 不打分；用错工具不会有兜底行为。 |
| 产物会过期 | 图保留 30 天、指标 90 天、时序 30 天、换算结果 7 天，过期后可能被自动清理；把某类的保留期设为 `null` 可关闭该类的自动删除。 |
| 本包不包含 | 率定、模型运行、洪水事件提取、预报过程线修正、专家 preset 与专属 UI 都不在本包内；计划把它们排到后续阶段或独立包。 |

## 环境要求

DSH `>=0.2.2-rc.1 <0.3.0`，Node.js `>=22`。Python 环境由插件自行创建：基底解释器按平台探测（macOS 上优先独立 Python，因为 DSH 自带的解释器是 hardened runtime，装不了二进制 wheel），需要 ≥ 3.10。

## 许可证

MIT。
