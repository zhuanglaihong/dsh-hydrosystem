# 更新日志

本文件只记「面向使用者」的变化。设计细节在 `specs/`，架构与取舍在 `docs/`。

## 未发布

### 面板接上真实数据（第七轮）

- 面板不再显示写死的示例：数据列表、环境状态、产物计数、数据目录体积，全部来自宿主实时快照。
- 新增三个本机端点（只接受本机 DSH 页面发起、需要登录态；跨站请求一律拒绝）：
  - `GET /hydrosystem/api/snapshot`：环境 + 路径 + 登记表 + 产物汇总 + 任务列表；
  - `POST /hydrosystem/api/register`：登记一个已有目录（与 `hydro_dataset register_local` 完全同一段逻辑）；
  - `POST /hydrosystem/api/download`：起后台下载任务（与 `hydro_dataset download` 同一段逻辑）；
  - `GET /hydrosystem/api/job?id=…`：任务进度。
- 确认框的「确定」现在真的开始干活：下载显示进度条（按真实落盘字节算百分比），完成后自动登记并刷新台账；登记成功后列表里立刻出现这一行，并标明还缺什么。
- 下载超时单独一项配置（默认 6 小时）：CAMELS-US 13.6 GiB 在慢网下会超过安装超时，之前会被判成失败。
- 没连上宿主时显示「面板还没连上宿主」，不再拿示例数据冒充真实数据。

### 数据页（第六轮）

- 「数据集类型 / 数据类型」两个标签本身就是下划线链接，点标签弹说明；去掉另起一行的「这是什么？」。
- 数据类型下拉只留 6 项（自动判断 / 自制数据集 / 长序列 / 场次洪水 / 测站 / 降雨），站网、GRDC、水库入流、预报、CRD 五个选项与其说明一并删除。
- 顶部模块名统一两个字：数据 / 模型 / 产物。
- 待执行态改成确认框：一行说明「会由 DSH Agent 调用工具执行…」、目标目录（带数据集名）、提示词框，最后一行「是否现在开始下载？」+ 取消 / 确定。


### 数据页文案与交互（第五轮）

- 文案改成书面语：目录说明改为「仅记录路径，不复制文件。」，拖拽区改为两行——「将数据文件夹拖拽至此处」／「或点击此处选择文件夹」。
- **时间步长不再让用户选**：一个数据集目录里可能同时有 3h 和 1D，插件按目录里实际存在的步长登记，界面上不再出现步长按钮。
- 「这是什么？」说明链接固定在「数据集类型」标签下方，下划线样式。
- 点不开系统文件夹选择框时会**显示宿主的原始报错**（这行是关键线索），同时打开插件自带的目录浏览器，不再「点了没反应」。

### 侧边栏面板（骨架）

- 插件现在带一个自己的页面：左侧边栏多一个「水」图标，点开是三个标签页——**数据**、**模型率定**、**产物**。
- 这一版只有界面，数据是写死的示例，用来先定形态；真实数据通道（只读接口）接在下一步。
- 名字是「水文工作台」；侧栏图标与页头 logo 用同一个水流纹（三条起伏水纹，不再用汉字）。
- 顶部四层：品牌块（logo + 标题 + 一句说明）／右侧控制组（中英切换、环境状态、三格统计）／主导航／各模块的筛选胶囊。筛选是真的能点，中英切换会记住选择。
- 数据页改成「数据根信息条 + 左表右详情」；右上角两个入口：**添加已有数据集**与**下载公开数据集**（超过 1 GB 会先确认）。这两个动作现在还没接接口，对话框会把 agent 真正要调的动作原样写出来（参数名与 `hydro_dataset` 一致）。
- 下载对话框列出全部 **27 个公开数据集**（按 CAMELS / CAMELSH / Caravan / LamaH / 其他分组），体积全部取自发布页的**实测字节数**（`node scripts/probe-dataset-sizes.mjs` 可复跑）：21 个查到精确值（CAMELS-US 13.6 GiB、LamaH-CE 15.2 GiB、HYSETS 22.8 GiB、GRDC-Caravan 15.3 GiB、EStreams 10.7 GiB…），1 个只能拿到近似值（LamaH-Ice 用 HydroShare 页面标的 9.3 GB，显示成 `≈`），剩 6 个上游只给论文、没有体积接口（CAMELS-CL / CAMELS-COL / CAMELS-FR / CAMELS-GB / CAMELS-SE / CAMELSH-KR），界面写「以发布页为准」。悬停可看来源记录号。
- 体积这次是真的查过了：**21 个精确字节数、1 个近似（LamaH-Ice 页面只标 9.3 GB）、剩 6 个上游没有体积接口**（CAMELS-CL / COL / FR / GB / SE / CAMELSH-KR，显示「以发布页为准」并给链接）。`node scripts/probe-dataset-sizes.mjs` 可复跑（Zenodo 需带 UA、dataverse 用 Range 读 `content-range`、GEUS 的文件 id 会漂所以按 persistentId 现列）。
- **27 个公开数据集里 23 个现在能一键下载，下载完整后自动登记**（以前只有 caravan）。不再依赖上游的下载器——`hydrodataset` 只给 5 个类实现了 `download_data_source`，其它一律「请自己下」。插件改为直接读各平台的公开 API 取文件清单：Zenodo（21 个）、figshare（CAMELS-NZ）、dataverse（CAMELS-DK、SIMBI）、HydroShare（LamaH-Ice）、OSF（HYSETS）、CEH 直链（CAMELS-GB）。下载支持**断点续传**（HTTP Range），压缩包解压后自动剥掉单层顶层目录、删压缩包省磁盘，结束后立刻按真实目录 `register_local`——不会出现「下完了但台账里没有」。剩下 4 个（CAMELS-CL / FR / SE / COL）上游只给论文或申请入口、机器无法下载，界面上照给发布页链接但不放假按钮。
- **发布页链接挂到数据集名字上**（下划线形式），右侧统一只留「下载」按钮，不再把两种动作混在一列里比。
- 添加对话框两条路并存：**把文件夹拖进来**，或者**点一下弹系统目录选择框**（走宿主的 `uiWorkspace.pickDirectory`）。修掉一个真 bug：以前是在插件加载时把该服务取一次存下来，而那时服务可能还没就绪，存到的 `undefined` 让点击静默失败；现在**每次点击时现取**，拿不到就退回拖拽/手填，不假装弹出过。
- **不再让用户填数据集名字**：id 自动从目录名生成（目录里带公开数据集别名如 `CAMELS_US` 时直接认出来并给一句提示）。要改名就点数据列表里的**显示名**——只改这台机器上的叫法，存在 localStorage，磁盘上的文件夹名一个字节都不动。
- 数据集类型多了**自动判断**并作为默认项（拿不准就不必先选）；数据类型也有自动判断（落到通用自制布局 `attributes/ + timeseries/<步长>/`）。选了需要步长的类型时会多出一个**时间步长**下拉（1h/3h/1D/8D/1M）。
- 两个「这是什么？」从折叠说明改成**弹出小窗**：每种类型一行、各配一句自己的解释，不再是挤在一起的一段文字。
- 对话框里给出的登记片段**和真实工具参数逐条对齐**（修掉三个会直接失败的写法）：`register_local` 没有 `kind` 参数、公开数据集的 `reader` 必须留空、`selfmade`/`longterm`/`floodevent` 必须带 `timeUnit`。
- 数据根的「占用」改为「待统计」：这个数要递归扫描真实目录，没接接口前不写数字。
- 详情面板的「读取器」一栏改名「数据类型」；公开数据集仍显示它自己的别名（那是它唯一的类型）。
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
