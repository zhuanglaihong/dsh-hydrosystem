# 更新日志

本文件只记「面向使用者」的变化。设计细节在 `specs/`，架构与取舍在 `docs/`。

## 未发布

### 侧边栏面板（骨架）

- 插件现在带一个自己的页面：左侧边栏多一个「水」图标，点开是三个标签页——**数据**、**模型率定**、**产物**。
- 这一版只有界面，数据是写死的示例，用来先定形态；真实数据通道（只读接口）接在下一步。
- 名字是「水文工作台」；侧栏图标与页头 logo 用同一个水流纹（三条起伏水纹，不再用汉字）。
- 顶部四层：品牌块（logo + 标题 + 一句说明）／右侧控制组（中英切换、环境状态、三格统计）／主导航／各模块的筛选胶囊。筛选是真的能点，中英切换会记住选择。
- 数据页改成「数据根信息条 + 左表右详情」；右上角两个入口：**添加已有数据集**（填目录路径、类型、读取器）与**下载公开数据集**（列出候选与体积，超过 1 GB 会先确认）。这两个动作现在还没接接口，对话框会把 agent 真正要调的动作写出来。
- 下载对话框改为列出全部 **27 个公开数据集**（按 CAMELS / CAMELSH / Caravan / LamaH / 其他分组）；体积只写有出处的：caravan 12,515,557,400 B（Zenodo 实测）、CAMELS-US 与 LamaH-CE 10–20 GB、CAMELS-AUS/BR 1–5 GB、CAMELS-CL/COL < 1 GB、HYSETS > 30 GB，其余标「体积待查」。现在只有 caravan 能一键下载，其余标明「需外部下载」并指向添加对话框。
- 添加对话框支持**把文件夹拖进来**（优先 `File.path`，新 Electron 走 `webUtils.getPathForFile`；拿不到绝对路径时只留文件夹名并让用户补全，不猜路径），类型默认「自动判断」，读取器收进可折叠的「读取器是什么？」并用人话解释。
- 数据根的「占用」改为「待统计」：这个数要递归扫描真实目录，没接接口前不写数字。
- 与水文无关的会话不受影响：客户端代码只在打开面板时渲染。

### 水文知识改为插件自带 skill

- 新增 `hydro-expert` skill（`src/skills/`）：宿主在会话开始只给出**一行目录**，模型判断任务匹配后才加载正文。
  正文覆盖工具分工、数据布局硬要求、单位口径、缺测处理、率定档位与能力边界。
- **移除常驻系统提示**：以前装了这个插件，所有会话都会被注入一段水文说明。现在与水文无关的会话不再付这笔 token。
- 移除未使用的 `src/presets/`；README/ARCHITECTURE 描述同步。

## 0.1.1 — 2026-12-06

### 新增能力域：模型率定（hydromodel 0.4.0）

四个新工具，工具总数 9 → 13：

- `hydro_model`：`list` / `describe` / `check`，只读。14 个注册模型里 10 个可率定
  （`semi_xaj`、`unit_hydrograph`、`categorized_unit_hydrograph` 没有参数范围，`xaj_slw` 输出 m³/s 与插件口径不符，都在 `list` 里写明原因）。
- `hydro_calibrate`：SCE-UA / GA / scipy 三种算法，`preset` 三档（`fast` 默认 / `precise` / `custom`）。
  **档位按「模型调用次数」定，不按墙钟**：`预算 = 轮数 × (2n+1) × 复合形数`，随参数维数缩放；
  返回体带账本（`loops` / `perLoop` / `plannedEvaluations` / `evaluations` / `converged` / `predictedSeconds`）。
- `hydro_calibrate` 支持 `basins` 多流域并行（默认按核数与可用内存自动定并发度，`parallel: "off"` 回到串行），
  单流域失败不影响其它流域。
- `hydro_simulate`：用参数或 `fromCalibration` 跑流量序列。
- `hydro_evaluate`：在验证期评估，只给 `fromCalibration` 时会自动从率定产物恢复模型 / 数据集 / 时段。

### 新增工具：`hydro_qc`（数据质检与修复）

`check` 报告七类问题（缺测 / 恒定填充 / 恒定零 / 尖峰 / 哨兵值 / 越界 / 时间轴），`clean` 支持
`mask` / `interpolate` / `smooth` 三种修复档，产物可直接喂回 `hydro_inspect` / `hydro_diagnose`。

### 数据层

- **缺测填充值在读入层统一处理**：`-999` 这类标记（含被单位换算后变成 `-28.2885` 的情况）在 `hydro_series`
  与数据形态取数时就按缺测处理并在 `hints` 里说明来源，不再伪装成负流量进入体检 / 质检 / 率定。
- 率定里对观测与强迫分别处理：观测缺测成对剔除（`nValid` 报告），降水缺测按 0、PET 缺测线性插值并告警。
- `hydro_dataset`：自制数据集就绪判定改为「单一只读函数 + 缺件一次报全」；目录层级支持自动纠正（如 CAMELS 的
  `CAMELS_US` 上溯）并在结果里说明。
- 单位一致性：同量纲自动换算（`m³/s` ↔ `l/s` ↔ `cfs`、`mm/h` ↔ `mm/d` …），跨量纲（体积流量 ↔ 径流深）要求流域面积，
  不再静默混用。

### 工程

- **三平台 CI 全绿**：Node 22 / 24 × macOS / Linux / Windows，Python 3.12 × 三平台，外加一个按锁文件装全闭包的 job。
- 修掉一批 Windows 真缺陷：信封脚本 stdout 编码（中文会 `UnicodeEncodeError` 把 JSON 冲掉）、产物提交 rename 到
  已存在目录的 `EPERM`、测试里大量写死的 POSIX 路径。
- 依赖：105 个基础包约 486 MB；装上率定用的 numba / llvmlite / spotpy 后约 585 MB。

### 注意

`PLUGIN_VERSION` 参与产物复用键。本版把版本从 0.1.0 提到 0.1.1，因此 0.1.0 时期的产物不会被复用（按设计，避免跨版本混用结果）。

## 0.1.0 — 2026-12-05

首个可用版本：环境自动准备、双空间数据管理、产物库与复用、以及核验与可视化能力域。

- 五个工具：`hydro_workspace` / `hydro_inspect` / `hydro_diagnose` / `hydro_plot`（8 种图）/ `hydro_convert`。
- `hydro_dataset` / `hydro_catalog` / `hydro_series` 三个数据工具（38 个 reader 别名入口）。
- 自制数据集：`create_template` 生成骨架，`register_local` 只登记路径不复制数据。
