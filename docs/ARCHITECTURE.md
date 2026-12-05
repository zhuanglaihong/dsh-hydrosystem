# 系统架构 V2：多能力域的水文插件

> 面向后续 `hydrodataset` / `hydrodatasource`（数据）以及 `hydromodel`（率定）、`torchhydro`（LSTM 训练/推理）的整体架构。
> 本文是**顶层地图**；各能力域的规格在 `specs/`、阶段计划与决策记录在 `PLAN.md`、数据组织在 `docs/DATA-MANAGEMENT.md`、上游接口分级在 `docs/UPSTREAM-API.md`。冲突时以 `PLAN.md` 为准。

---

## 0. 一句话架构

**一个 npm 包，一个 venv，一条数据总线，N 个能力域。** 每个能力域 = 一个上游水文包 + 一组工具 + 一份依赖清单，共享同一套基础设施（环境、桥接、产物、数据、配置）。

**设计哲学**：见 §0.1。



### 0.1 设计哲学：插件不持有用户资产

这条原则来自用户的直接裁定（m01134），贯穿整个架构：

> "环境和模型等如果动态更新的话是不是插件空间下更好一点，就像计算机的硬盘和CPU内存一样"

**插件空间**（动态资产，由 `cordis.patch.yml` 管理）：
- 性质：像 CPU/内存——工作时有，卸载即消失。
- 内容：Python venv、运行时状态、日志、锁、临时缓存。
- 保障：全部可重建（venv 用 lock 文件，状态用默认值，缓存可清空）。
- DSH 卸载时：会被清理。

**静态仓库**（持久资产，由插件 config 的 `hydrosystemRoot` 管理）：
- 性质：像硬盘——数据是用户的，插件只是读写工具。
- 内容：数据集、图表/指标产物、率定结果。
- 保障：完全不依赖插件生命周期。DSH 卸载时不会被触碰。
- 重新安装插件：`locations.json` 重新生成，指向同一个目录，所有数据接着用。

类比：Word 卸载了，你的 .docx 文件还在硬盘上。DSH 插件也是这个道理——
venv 是 Word 的程序文件，产物和数据集是你的文档。

```
┌────────────────────────────────────────────────────────────┐
│ L2 治理     自带 skill（按需加载的知识） · 专属 UI（面板/产物浏览） │
├────────────────────────────────────────────────────────────┤
│ L1 能力域   hydroutils(5工具) · hydrodataset+source(5工具)   │
│             hydromodel(率定)  · torchhydro(LSTM 训练/推理)    │
├────────────────────────────────────────────────────────────┤
│ L0 基础设施                                                  │
│   配置面(Config+datasetsDir+locations)                       │
│   环境自管(venv+requirements.lock+能力探测+doctor)             │
│   桥接层(JSPY 信封+错误码+超时)   产物库(keys/layout/store/mirror)│
│   数据层(登记表+resolver 统一接入+DataSpec 三形态+单位记录)      │
└────────────────────────────────────────────────────────────┘
```

---

## 1. 能力域划分（Domain）

| 域 | 上游包 | 装什么依赖 | 提供什么（工具） | 状态 |
|---|---|---|---|---|
| **A 核验与可视化** | `hydroutils` 0.2.0 | 已装（numpy/pandas/xarray/scipy/matplotlib/cartopy…） | `hydro_inspect` `hydro_diagnose` `hydro_plot` `hydro_convert` `hydro_workspace`（5） | ✅ v0.1.0 |
| **B 数据管理** | `hydrodataset` 0.3.0 + `hydrodatasource` 0.3.0 | 已装（锁文件 105 包，venv 约 426 MB；清单元数据/测试后） | `hydro_dataset` `hydro_catalog` `hydro_series`（3，qc/events 延后） | ✅ P8（P8-1/2/3 已合并） |
| **C 模型率定** | `hydromodel`（版本待调研） | 待定 | 参数率定 / 目标函数 / 不确定性 | ⬜ P11 |
| **D 深度学习** | `torchhydro`（版本待调研） | `torch`（**可能 1–2 GB，需单独决策**） | LSTM 训练 / 推理 / 预测 | ⬜ P12 |

**域的独立性**：

- 每个域 = `src/packages/<name>/`（`tools/*.js` + `python/*.py`）+ 一行注册（`src/index.js` 的 `PACKAGE_REGISTRARS`，现有 `{hydroutils, hydrodataset}` 就是这个数组的起点）。
- 加一个域：新建目录 + 加注册函数，**不动** bridge / artifacts / env / 发布配置。
- 一个域卸载：从注册表删一行 + 锁文件删对应依赖。

---

## 2. 分层（L0 基础设施一次到位，L1 每域自包含）

### L0 基础设施（所有域共用，只写一次）

| 模块 | 职责 | 已有？ |
|---|---|---|
| 配置面 | `Config` schema（含 `datasetsDir`）+ `resolveConfig` + locations 视图 | 部分（需加 datasetsDir） |
| 环境自管 | venv 定位/准备/瘦身 + `requirements.lock.txt` + 能力探测 + **doctor 自检** | 已有（需加 doctor） |
| 桥接层 | JS↔Python 信封 + 错误码 + 超时 + 后台验证 | ✅ 完整 |
| 产物库 | keys/layout/store/mirror/prune，按 dataset/basin/class 组织 | ✅ 完整 |
| 数据层 | 登记表（`registry/datasets/<id>.json`）+ 直接构造 reader + `DataSpec` 三形态 + 单位记录 | ✅ P8 |

### L1 能力域（每域）

```
src/packages/<hydro_pkg>/
├── index.js                # register(ctx, deps)：装配工具 + 依赖注入（域独立）
├── tools/<name>.js         # defineTool：参数 schema → 调 logic → 转结果
├── tools/<name>.logic.js   # 纯逻辑，零 DSH 零 IO（可单测）
└── python/<op>.py          # 脚本层：读信封 → 调上游包 → 输出信封
```

### L2 治理

- **skill**：`hydro-expert` = 插件自带的操作手册，宿主在会话开始给出**一行目录**，模型判断任务匹配后才加载正文（specs/16）。不再使用 preset，也不注入常驻系统提示——用户不干水文时不付这笔 token。
- **UI**：设置页（环境状态 + locations + 产物浏览），客户端插件，不依赖 Host 进程。

---

## 3. 目录与路径：插件空间（动态） + 静态仓库（持久资产）

**"就像计算机的硬盘和 CPU 内存"——用户原话正是设计原则。**

| 类比 | 实际 | 路径 | 管什么 | 谁管 |
|---|---|---|---|---|
| 硬盘 | **静态仓库** | `$DSH_HOME/hydrosystem/` | 数据集 / 率定结果 / 产物（图表、指标）——**不随插件卸载消失的用户资产** | 插件（config + locations.json） |
| CPU/内存 | **插件空间** | `$DSH_HOME/{data,state,cache}/hydrosystem/` | venv（软件，可重建）/ 运行时状态 / 临时缓存 ——**动态的，丢了能重来** | cordis.patch.yml（DSH 标准分类） |

```
# ① 插件空间（cordis.patch.yml 管理 —— 动态，像 CPU/内存）
$DSH_HOME/
├── data/hydrosystem/
│   └── venv/                      ← Python 环境（requirements.lock 重装即得）
├── state/hydrosystem/
│   ├── locations.json             ← ⭐ 唯一权威表：记录下面所有路径
│   ├── runtime.json               ← 解释器来源 / 状态
│   ├── datasets/<id>.json         ← 数据集登记表（可重建）
│   ├── logs/                      ← 日志
│   └── locks/                     ← 并发锁
└── cache/hydrosystem/             ← 临时文件 + matplotlib/pycache（可安全清空）

# ② 静态仓库（插件 config 管理 —— 持久，像硬盘）
$DSH_HOME/hydrosystem/             ← 水文专属仓库（一个命名空间管所有持久资产）
├── artifacts/                     ← 图表和指标产物（可 prune；按 dataset/basin/class 组织）
├── dataset/                       ← 数据集（用户资产，登记不复制）
│   ├── CAMELS_US/ …                       # 公开（下载的）
│   ├── CARAVAN/Caravan/Caravan/ …         # 公开（下载的）
│   └── <自制>/ …                          # 自制（用户放的或 agent 构建的）
└── calibrate/                     ← 率定结果（未来 P11；按 basin/model/run 三级）

# ③ 生态桥
~/hydro_setting.yml                ← ⭐ 上游包 import 时读它（用户 home，天然不随 DSH 卸载消失）
```

**"会不会消失"**：

| 内容 | 位置 | 卸载后？ | 保障 |
|---|---|---|---|
| venv | 插件空间 data/ | 会消失 | lock 重装 |
| 运行时状态 | 插件空间 state/ | 会消失 | 可重建 |
| 缓存 | 插件空间 cache/ | 会消失 | 可重建 |
| **数据集** | 静态仓库 dataset/ | **不会**（在 `$DSH_HOME` 而非 `data/` 下） | 登记不复制 |
| **产物** | 静态仓库 artifacts/ | **不会** | 可重算也可保留 |
| **率定结果** | 静态仓库 calibrate/ | **不会** | ttlDays:null 永不自动删 |
| hydro_setting.yml | 用户 home ~/ | **不会** | 用户 home |

### 3.1 为什么 venv 留在插件空间（data/），不移到静态仓库

1. **性质**：venv 是"软件"不是"数据"——丢了用 lock 文件重装，和 npm install 一样。
2. **体积**：211MB，但每次上游版本升级都会变，不适合和"永不删的用户数据集"放一起。
3. **将来 torch**（1–2GB）：更需要独立二级 venv，不污染静态仓库也不污染主 venv。
4. **DSH 机制**：cordis.patch.yml 的 `dataRoot` 天生就是给插件放软件的地方。

### 3.2 率定结果的目录组织（未来 P11，原则现在定）

按**流域 → 模型 → 率定批次**三级隔离，agent 读取路径明确：

```
$DSH_HOME/hydrosystem/calibrate/
└── <basin>/                         # 第一维：流域
    └── <model>/                     # 第二维：模型（gr4j / xaj / ihm / lstm …）
        └── <run-id>/                # 第三维：一次率定（时间戳+目标函数或 seed）
            ├── params.json          # 率定参数
            ├── metrics.json         # 目标函数值（NSE/KGE/…）
            ├── report.json          # 诊断报告
            ├── run.log              # 日志
            └── figures/             # 过程图（可选）
```

- `run-id` 形如 `<YYYYmmdd-HHMMSS>-<seed|obj>`，同参数不重复率定。
- 记录进 meta.json，`ttlDays:null`（**永不自动删**——率定代价高，不是可 prune 的产物）。

## 4. 统一管理表：locations.json（唯一权威，启动读一次，之后内存缓存）

**"插件自己要一个表，但不要每次都从外部读"——对，memory cache。**

`$DSH_HOME/state/hydrosystem/locations.json` 是**唯一权威表**，管理上面两个空间的所有路径：

```jsonc
{
  // ── 静态仓库（$DSH_HOME/hydrosystem/）──
  "hydrosystemRoot": "$DSH_HOME/hydrosystem",
  "datasetsDir":     "$DSH_HOME/hydrosystem/dataset",
  "calibrateDir":    "$DSH_HOME/hydrosystem/calibrate",
  "artifactsDir":    "$DSH_HOME/hydrosystem/artifacts",

  // ── 插件空间（cordis.patch.yml 管理）──
  "dataRoot":        "$DSH_HOME/data/hydrosystem",
  "stateRoot":       "$DSH_HOME/state/hydrosystem",
  "cacheRoot":       "$DSH_HOME/cache/hydrosystem",

  // ── 生态桥 ──
  "settings": { "path": "~/hydro_setting.yml", "source": "generated|user", "syncedAt": "..." }
}
```

**流程**：
1. 插件启动 → 读 `locations.json`（没有就按默认生成）→ **内存缓存**，之后工具调用不重复读盘。
2. 检查 `~/hydro_setting.yml`：不存在则按 locations 生成一份；已存在则尊重用户值、回写 `settings.source='user'`。
3. 上游 Python 脚本 import 时读 `~/hydro_setting.yml`（它们 import 时就要），我们保证它存在且指向正确。

**两个空间的关系**：静态仓库 (`$DSH_HOME/hydrosystem/`) 是数据存放地；插件空间 (`data/state/cache/hydrosystem/`) 是软件与运行时。`locations.json` 是连接两者的唯一地图——任何工具或脚本要知道"数据在哪、产物在哪、venv 在哪"，只读这一份。

> 不 symlink（跨平台不可靠），"数据在别处"用登记路径（`dataset/` 下可以是任意绝对路径的引用，不复制）。

## 5. 工具 vs 规则（哪些给 agent，哪些写死）

**明确划分，避免把内部机制暴露成工具。**

| 类别 | 条目 | 给 agent？ |
|---|---|---|
| **工具 = agent 的可变操作面**（每次调用参数可变） | 现有 5 个（核验可视化）+ 数据 3 个 + 未来率定/训练工具 | ✅ 是 |
| **规则 = 插件写死的约束，agent 通过工具间接遵守** | | ❌ 不单独给工具 |

**写死的规则清单（agent 不需知道细节，只需在工具报错时看到可执行提示）**：

| 规则 | 内容 | agent 怎么感知 |
|---|---|---|
| 单位不静默换算 | 读数据只记录原始单位（`m^3/s` / `mm/day` 不统一），换算必须显式走 `hydro_convert` | 读出的产物 meta 里带 `unit` |
| 数据不复制 | `register` 只登记路径，不拷贝 | `hydro_dataset register` 的语义 |
| 访问统一 | 所有数据集走 `open_dataset(id)`，自制经 `extra_registry_dicts` 注入 | 无需感知（工具内部） |
| 缓存内部触发 | `cache_*_xrdataset` 读到缓存缺失时自动建 | 无需感知 |
| 就绪校验 | `is_data_ready()` 是 `hydro_dataset status` 的内部步骤 | `status` 返回 `ready:bool` |
| 并发与锁 | 产物库/锁/复用 | 无需感知 |
| 错误分类 | `INVALID_INPUT` / `DATA_PARSING_FAILED` / `UNIT_MISMATCH` … | 工具报错里的 code |

**数据侧 3 个工具**（`hydro_dataset` / `hydro_catalog` / `hydro_series`）+ 清洗 `hydro_qc`，加上 A 域 5 个共 9 个。事件切分 (`hydro_events`) 延后。

## 6. 数据下载与自制数据构建（新增）

### 6.1 数据下载

- `hydro_dataset register` 支持 `action: "download"` 下载已知公开数据集（CAMELS-US、Caravan 等）。
- **下载前必须经用户确认**——数据集体积可能极大（Caravan 首版 11.7 GiB、CAMELS-US 10–20 GB、HYSETS 30 GB+）；**超过 1 GiB 必须把体积与预计耗时原样告诉用户**。
- 下载目标：`$DSH_HOME/hydrosystem/dataset/<数据集名>/`。

### 6.2 "用户已有机器的数据"——登记不解复制

用户在某处已有数据（比如 `/Volumes/Data/CAMELS_US/`），不要复制过来：

```
hydro_dataset register --id camels_us --path /Volumes/Data/CAMELS_US
```

→ 登记表记录 `uri: "/Volumes/Data/CAMELS_US"`，`open_dataset` 时直接指向它，零拷贝。

### 6.3 "用户自己的数据"——模板 + agent 自行转换，不写万能工具

**插件不提供"万能格式转换器"**（把任意 CSV/Excel 变成标准格式）——那是不可能穷举的。插件只提供**确定性接口 + 模板**，让 agent（大模型）自己判断怎么转换：

1. **模板文档**（`docs/SELF-MADE-DATASET.md`）：写清楚 SelfMadeHydroDataset 要求的目录结构、文件格式、命名规则。
2. **骨架目录**：`hydro_dataset create-template --out /path/` 生成一个空壳（正确的目录树 + 示例 attributes.csv），用户往里面填数据。
3. **校验**：用 `hydro_inspect` 验证转换后是否合法。
4. **登记**：`hydro_dataset register --id mydata --path /path/`。

整个过程是：**用户给数据 → agent 读模板 → agent 用自己的工具（bash/python/pandas）转换 → agent 用 hydro_inspect 验证 → agent 用 hydro_dataset register 登记**。插件只负责第 3、4 步的确定性，其余交给 agent 的通用能力。

## 7. 数据层（P8，对 A/C/D 域同样服务）

详见 `docs/DATA-MANAGEMENT.md`，要点：

- **DataSpec 三形态**：`{path}` / `{inline}` / `{dataset, basinId, variable, timeRange?, unit?, label?}` —— 第三种让 `hydro_inspect/diagnose/plot/convert` 直接吃数据集（内部物化成 `<cacheRoot>/series/<key>.csv`，列 `time,value`）。
- **登记表**：`$DSH_HOME/hydrosystem/registry/datasets/<id>.json`（**静态仓库**——记录的是用户意图，卸载插件不能丢；kind/reader/path/timeUnits/variables(原始单位)/basinCount/timeRange/license/ready）。
- **统一 resolver 接入**：自制数据集经 `extra_registry_dicts` 注入，`open_dataset(id)` 对公开与自制零分支。
- **单位**：读时记录原始单位到产物 meta，不换算。

## 8. 依赖与版本（一个 venv 到底，但 C/D 域要单独决策）

- **一份 `packaging/requirements.lock.txt`**（85 包，已含 P8 增量），安装 `--no-deps` 照单执行，插件不声明宽松区间。
- **B 域增量**：`pandas==2.3.3`（钉版）+ `geopandas/pyogrio/networkx/polars/s3fs/fsspec/intake/ujson/zarr/kerchunk/numcodecs/tqdm/pyyaml/h5py/h5netcdf/aqua-fetch` ≈ **118 MB** → 环境总量约 373 MB。
- **C 域（hydromodel）**：依赖较轻（大概率 scipy/numpy 已有），P11 前调研。
- **D 域（torchhydro）**：`torch` 本体即可 1–2 GB，与"环境瘦"冲突。**P12 前置决策**：独立二级 venv（torch venv）+ 桥接层按需调用。

## 9. 分阶段路线图（SDD/TDD 门禁贯穿）

| 阶段 | 内容 | 验收门禁 |
|---|---|---|
| ✅ P1–P4 | 骨架/环境/指标/产物/画图/体检/换算/跨平台（v0.1.0） | 已过 |
| **P8-1** 环境与锁 | `hydrosystemRoot` 配置 + locations.json（双层路径）+ `~/hydro_setting.yml` 接管 + doctor 自检 + 全量装（118MB） | 全新安装后 `import hydrodataset`/`aqua_fetch`/`hydrodatasource.reader.data_source` 全通；**现有 642 JS + 187 Python 在 pandas 2.3.3 下回归通过** |
| **P8-2** 数据集管理 | 登记表读写 + `hydro_dataset`（register/list/status/remove；register 支持本地目录 + download + create-template） | 自建布局登记→读取→断言流域数/变量/单位 |
| **P8-3** 读取 | `hydro_catalog` + `hydro_series` + `DataSpec.dataset` + 自制数据模板文档 | series 产物直喂 diagnose/plot |
| P9 下载与验证 | 公开数据集下载（需用户确认）+ 端到端验证 | — |
| P10 发布打磨 | 市场页/图标/三平台 CI（已完成，v0.1.1） | — |
| P11 率定与知识 | hydromodel 4 工具（已完成）+ 自带 skill（specs/16） | 先调研依赖再开 |
| P12 UI | 状态条 + 侧边栏专用面板 | 只读路由 + 宿主 slot |
| P13 torchhydro | LSTM 训练/推理 | **先定二级 venv 方案**再开 |

> 清洗 (`hydro_qc`) 和事件切分 (`hydro_events`) 延后——用户裁定"数据清洗之后再说，事件切分后续再加入"。

## 10. 每阶段的开发流程（复用已验的 SDD/TDD 门禁）

> 这是 hydroutils 阶段验证有效的流程（抓到了 5 个"测试全绿也发现不了"的 P0），后续每个阶段同样执行。

1. **SDD 规格**：写 `specs/NN-*.md`（能力边界、参数、输出、错误码、验收），子智能体独立审阅 → `approved`。
2. **TDD 测试**：先写测试（红），覆盖边界与错误路径；单测零 IO 零进程，真机项放 robustness/smoke。
3. **实现**：`logic.js`（纯逻辑）+ `python/`（脚本）+ `tools/`（注册），零 npm 依赖，Python 3.9 兼容。
4. **模块级验收**：`node --test` + `python3 -m unittest` 全绿。
5. **独立审阅 + 边界破坏**：两个互不共享上下文的子智能体，一个做代码审阅（含变异测试），一个做真实场景边界测试。
6. **真机验证**：真实 venv + 真实产物库跑 smoke。
7. **提交**：附「缺陷→测试→规格同步」的记录。

## 11. 能力域划分（Domain）

| 域 | 上游包 | 装什么依赖 | 提供什么（工具） | 状态 |
|---|---|---|---|---|
| **A 核验与可视化** | `hydroutils` 0.2.0 | 已装（numpy/pandas/xarray/scipy/matplotlib/cartopy…） | `hydro_inspect` `hydro_diagnose` `hydro_plot` `hydro_convert` `hydro_workspace`（5） | ✅ v0.1.0 |
| **B 数据管理** | `hydrodataset` 0.3.0 + `hydrodatasource` 0.3.0 | 已装（105 包锁文件，venv 约 426 MB） | `hydro_dataset` `hydro_catalog` `hydro_series`（3） | ✅ P8 |
| **C 模型率定** | `hydromodel`（版本待调研） | 待定 | 参数率定 / 目标函数 / 不确定性 | ⬜ P11 |
| **D 深度学习** | `torchhydro`（版本待调研） | `torch`（**可能 1–2 GB，需单独决策**） | LSTM 训练 / 推理 / 预测 | ⬜ P12 |

**域的独立性**：加域 = `src/packages/<name>/` + `PACKAGE_REGISTRARS` 加一行注册，不动 bridge/artifacts/env。

## 12. 本轮修订清单

- 目录：插件空间（动态，cordis.patch.yml）+ 静态仓库（持久，`$DSH_HOME/hydrosystem/`）——两空间明确分离
- locations.json 记录全部路径（静态仓库 + 插件空间 + 生态桥），启动读一次后内存缓存
- 工具：3 个数据工具（dataset/catalog/series），QC 和 events 延后
- 新增：数据下载（需用户确认）+ 自制数据模板（agent 自行转换，插件不提供万能转换器）
- 率定结果 basin/model/run 三级，ttlDays:null 永不自动删
