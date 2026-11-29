# 水文分析工具集

dsh-hydrosystem 在 DSH agent 里加了 5 个水文工具，底层是 Python 包 hydroutils 0.2.0。它读取径流与降水序列，在任何计算之前先说清数据有什么问题；把模拟序列与观测序列对照打分；画出本来要手工拼的水文图；并把每次结果存进一个库，后续同样输入的调用直接复用而不重算。

当前版本是 P1 骨架：包可以安装、能显示元数据与图标、会校验配置，但下面列出的 5 个工具尚未实现。下文按计划描述它们应有的行为，便于对照计划评估；今天实际可用的范围见「限制」表。

## 工具

| 工具 | 作用 |
| --- | --- |
| `hydro_workspace` | 环境与产物管理。动作：`status`（环境就绪状态、解释器来源与版本、可选能力、产物计数）、`ensure`（准备私有 Python 环境）、`list`（按数据集/流域/类型/图种筛选产物）、`prune`（按保留期清理，支持 dryRun）。是唯一会写环境状态或删产物的工具。 |
| `hydro_inspect` | 只读体检：时间步长、时间单调性、重复时间戳、各列缺测比例、全常量列、负值径流、极端值。不算指标、不画图、不落产物。 |
| `hydro_diagnose` | 把模拟序列与观测序列按时间对齐，返回 NSE、KGE、RMSE、Bias、ubRMSE、Corr、R²、FHV、FLV。只出数，绝不出图。 |
| `hydro_plot` | 绘制 `timeseries`、`rainfall_runoff`、`scatter`（观测-模拟对照并带 1:1 线）、`box`、`ecdf`、`heatmap`、`fdc`、`map`。只出图，绝不算指标。 |
| `hydro_convert` | 在流量、径流深、水量等单位之间换算，可传入流域面积。只改数值的量纲，不做别的。 |

## 用法

1. 从 DSH 插件市场安装，或把 npm 包加入某个 profile。安装后即使不启用，也能在插件详情里看到标题、描述与图标。
2. 首次调用 `hydro_workspace` 的 `ensure` 动作准备环境：在 `$DSH_HOME/data/hydrosystem/venv/` 下建私有虚拟环境，安装锁定版本的上游包，校验可导入，记录版本。约需 3–8 分钟、下载数百 MB；之后同一环境的调用是秒级。不会向 DSH 自带的 Python 运行时安装任何包。
3. 数据用文件路径传入（CSV、JSON、NPZ），可带列名、时间列与单位。只有小序列才用内联数组，默认上限 4096 个点；更长的序列必须走文件。
4. 用可选的 `dataset` 与 `basinId` 给结果归位。未传 `dataset` 时，由输入文件的父目录名加短哈希派生，并登记进一个小型数据集注册表，使产物目录名稳定可读。
5. 产物按「工具、工具版本、归一化参数、输入指纹、环境指纹」共同定址。同样输入再调一次会返回已有产物而不重算；`force: true` 强制重建；输入文件或依赖版本变化时旧产物自动失效。
6. 产物落在全局库 `$DSH_HOME/data/hydrosystem/artifacts/`，依次按数据集、流域、类型组织。图类产物同时复制到工作区的 `.dsh-hydrosystem/plots/` 方便直接打开；权威副本始终是全局库。

## 产物位置

| 位置 | 内容 |
| --- | --- |
| `$DSH_HOME/data/hydrosystem/artifacts/<dataset>/<basin>/plot/` | 每张图一个目录，含 `figure.png` 与 `meta.json` |
| `$DSH_HOME/data/hydrosystem/artifacts/<dataset>/<basin>/diagnose/` | 每次诊断一个 `metrics-<key>.json` |
| `$DSH_HOME/data/hydrosystem/artifacts/<dataset>/<basin>/convert/` | 换算后的序列 CSV |
| `$DSH_HOME/data/hydrosystem/artifacts/<dataset>/_multi/` | 跨多个流域的产物 |
| `$DSH_HOME/data/hydrosystem/venv/` | 插件自己的 Python 环境 |
| `$DSH_HOME/state/hydrosystem/` | `runtime.json`、日志、文件锁、清理状态 |
| `<workspace>/.dsh-hydrosystem/plots/` | 图类产物的镜像 |

## 限制

| 限制 | 影响 |
| --- | --- |
| 当前是 P1 骨架版本 | 5 个工具尚未实现、也未被注册。调用不会产生结果，`ensure` 也还不会创建环境。 |
| 环境在首次使用时才准备 | `ensure` 需要网络，耗时数分钟；离线机器无法完成。失败按类别（网络、权限、编译、版本）报告，而不是丢一段原始日志。 |
| cartopy 是可选的重依赖 | 它依赖 GEOS 与 PROJ，可能装不上。缺失时 `map` 图种会从能力列表里剔除；其余 7 种图与全部计算工具照常工作，`status` 会明确报告该项能力缺失。 |
| 图内的中文标签需要字体 | 标签使用 SimHei。字体缺失时（macOS 默认如此）标签回退为英文，并返回一条 warning，而不是直接失败。 |
| 绘图拒绝混合单位 | 单位不一致的序列不会叠加到一张图上，需要先换算单位。 |
| 诊断与绘图职责不重叠 | `hydro_diagnose` 不出图，`hydro_plot` 不打分；用错工具不会有兜底行为。 |
| 产物会过期 | 图保留 30 天、指标 90 天、换算结果 7 天，过期后可能被自动清理；把某类的保留期设为 `null` 可关闭该类的自动删除。 |
| 本包不包含 | 率定、模型运行、洪水事件提取、预报过程线修正、专家 preset 与专属 UI 都不在本包内；计划把它们排到后续阶段或独立包。 |

## 环境要求

DSH `>=0.2.2-rc.1 <0.3.0`，Node.js `>=22`。Python 环境由插件自行创建：优先用 DSH 自带的解释器（3.12）作基底，探测不到时使用系统 `python3`。

## 许可证

MIT。
