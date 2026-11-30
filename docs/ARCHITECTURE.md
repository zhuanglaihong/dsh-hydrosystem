# 系统架构 V2：多能力域的水文插件

> 面向后续 `hydrodataset` / `hydrodatasource`（数据）以及 `hydromodel`（率定）、`torchhydro`（LSTM 训练/推理）的整体架构。
> 本文是**顶层地图**；各能力域的规格在 `specs/`、阶段计划与决策记录在 `PLAN.md`、数据组织在 `docs/DATA-MANAGEMENT.md`、上游接口分级在 `docs/UPSTREAM-API.md`。冲突时以 `PLAN.md` 为准。

---

## 0. 一句话架构

**一个 npm 包，一个 venv，一条数据总线，N 个能力域。** 每个能力域 = 一个上游水文包 + 一组工具 + 一份依赖清单，共享同一套基础设施（环境、桥接、产物、数据、配置）。

```
┌────────────────────────────────────────────────────────────┐
│ L2 治理     hydro-expert preset · 专属 UI（设置页/产物浏览）  │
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
| **A 核验与可视化** | `hydroutils` 0.2.0 | 已装（numpy/pandas/xarray/scipy/matplotlib/cartopy…） | `hydro_inspect` `hydro_diagnose` `hydro_plot` `hydro_convert` `hydro_workspace` | ✅ v0.1.0 |
| **B 数据管理** | `hydrodataset` 0.3.0 + `hydrodatasource` 0.3.0 | +约 118 MB（见 §7） | `hydro_dataset` `hydro_catalog` `hydro_series` `hydro_qc` `hydro_events` | 🔶 P8（本计划） |
| **C 模型率定** | `hydromodel`（版本待调研） | 待定 | 参数率定 / 目标函数 / 不确定性 | ⬜ P11 |
| **D 深度学习** | `torchhydro`（版本待调研） | `torch`（**可能 1–2 GB，需单独决策**） | LSTM 训练 / 推理 / 预测 | ⬜ P12 |

**域的独立性**：

- 每个域 = `src/packages/<name>/`（`tools/*.js` + `python/*.py`）+ 一行注册（`src/index.js` 的 `PACKAGE_REGISTRARS`，现有 `{hydroutils}` 就是这个数组的起点）。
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
| 数据层 | 登记表 + `open_dataset` 统一接入 + `DataSpec` 三形态 + 单位记录 | ⬜ P8 新建 |

### L1 能力域（每域）

```
src/packages/<hydro_pkg>/
├── index.js                # register(ctx, deps)：装配工具 + 依赖注入（域独立）
├── tools/<name>.js         # defineTool：参数 schema → 调 logic → 转结果
├── tools/<name>.logic.js   # 纯逻辑，零 DSH 零 IO（可单测）
└── python/<op>.py          # 脚本层：读信封 → 调上游包 → 输出信封
```

### L2 治理

- **preset**：`hydro-expert` = persona + skill + 工具子集（按域裁剪，例如"CAL 期只用 A+B+C 域"）。
- **UI**：设置页（环境状态 + locations + 产物浏览），客户端插件，不依赖 Host 进程。

---

## 3. 目录与路径：统一 hydrosystem 仓库（核心修订）

**回答"数据放哪、会不会乱、会不会随插件卸载消失"。**

原则：`$DSH_HOME/data/hydrosystem` 就是**水文专属仓库**（DSH 的 data 分类 + hydrosystem 命名空间），
所有水文资产都收在这个命名空间下，**不再**在 data 下拆出平行的 `datasetsDir`/`calibrateDir` 目录。

```
$DSH_HOME/
├── data/hydrosystem/            ← 水文专属仓库（一个命名空间管所有 data 属性资产）
│   ├── venv/                    ← ① 软件（requirements.lock 重装即得）
│   ├── artifacts/               ← ② 产物库（可 prune；按 dataset/basin/class 组织）
│   ├── dataset/                 ← ③ 数据集（用户资产，登记不复制）
│   │   ├── CAMELS_US/ …                    # 公开
│   │   ├── CARAVAN/Caravan/Caravan/ …      # 公开
│   │   └── <自制>/ …                       # 自制
│   └── calibrate/               ← ④ 率定结果（未来 P11；按 basin/model/run 三级）
├── state/hydrosystem/           ← state 分类：runtime.json · locations.json · 登记表 · 日志 · 锁
└── cache/hydrosystem/           ← cache 分类：临时 + 上游 nc 缓存（可重建）

~/hydro_setting.yml              ← ⭐ 生态统一配置表（用户 home，天然不随 DSH 卸载消失）
```

**性质与"会不会消失"**：

| 级 | 内容 | 会随卸载消失？ | 保障 |
|---|---|---|---|
| ③ 数据集 | `data/hydrosystem/dataset/` | 取决于 DSH 卸载器对 `$DSH_HOME/data` 的处理 | dataRoot 可配置 + 登记不复制 → 真的怕丢就指到 DSH 外 |
| ④ 率定结果 | `data/hydrosystem/calibrate/` | 同上 | 同上；ttlDays:null 永不自动删 |
| ①② | venv + artifacts | 会，无所谓 | lock 重装 / 可重算 |
| ⭐ 配置表 | `~/hydro_setting.yml` | **不随 DSH 卸载消失** | 用户 home |

### 3.1 率定结果的目录组织（未来 P11，原则现在定）

按**流域 → 模型 → 率定批次**三级隔离：

```
data/hydrosystem/calibrate/
└── <basin>/                         # 第一维：流域
    └── <model>/                     # 第二维：模型（gr4j / xaj / ihm / lstm …）
        └── <run-id>/                # 第三维：一次率定（时间戳+目标函数或 seed）
            ├── params.json          # 率定参数
            ├── metrics.json         # 目标函数值（NSE/KGE/…）
            ├── report.json          # 诊断报告
            ├── run.log              # 日志
            └── figures/             # 过程图（可选）
```

- `run-id` 形如 `<YYYYmmdd-HHMMSS>-<seed|obj>`；或复用产物库 content-key 保证同参数不重复率定。
- 记录进 meta.json，`ttlDays:null`（**永不自动删**——率定代价高，不是可 prune 的产物）。

## 4. 统一管理表：双层（插件权威 + 生态桥）

**回答"插件要不要自己的表，每次从外部读麻烦不麻烦"——要，且运行时只读自己的表。**

双层设计：

```
运行时权威（一等公民，只在启动/配置变更时读一次，之后内存缓存）
  $DSH_HOME/state/hydrosystem/locations.json
  {
    "dataRoot":     "$DSH_HOME/data/hydrosystem",
    "datasetsDir":  "$DSH_HOME/data/hydrosystem/dataset",
    "calibrateDir": "$DSH_HOME/data/hydrosystem/calibrate",
    "artifactsDir": "$DSH_HOME/data/hydrosystem/artifacts",
    "cacheDir":     "$DSH_HOME/cache/hydrosystem",
    "settings": { "path": "~/hydro_setting.yml", "source": "generated|user", "syncedAt": "..." }
  }

生态桥（上游包 import 时读它，我们只在启动时同步一次）
  ~/hydro_setting.yml
  storage:
    local:  { root: "<datasetsDir>" }      # 指向 data/hydrosystem/dataset
    cache:  "<cacheDir>"                    # 指向 cache/hydrosystem
```

**流程**：插件启动 → 读 `locations.json`（没有就按默认生成）→ 检查 `~/hydro_setting.yml`：
**不存在** 则按住 locations 生成一份；**已存在** 则尊重用户值、回写 locations 的 `settings.source='user'`。
之后工具调用**只读 locations.json**（内存缓存），不重复碰 `~/hydro_setting.yml`。
上游 Python 脚本运行时读 `~/hydro_setting.yml`（它们 import 时就要），我们只要保证它存在且指向正确即可。

**为什么保留 `~/hydro_setting.yml` 而不只用 locations.json**：hydromodel / torchhydro 等上游包 import 时
硬读 `DEFAULT_SETTING_PATH = ~/hydro_setting.yml`，我们改不了它们的源码，所以必须维护这份生态桥。

> 上游目录不是硬编码死目录：`DEFAULT_SETTING_PATH` / `get_cache_dir()` 兜底 / `LOCAL_ROOT` 兜底
> 都能经 `~/hydro_setting.yml` 覆盖。所以不 symlink（跨平台不可靠、多机同步会断），
> "数据在别处"用登记路径（`local.root` / `SelfMadeHydroDataset(uri=…)` 指向任意目录）解决。

## 5. 工具 vs 规则（哪些给 agent，哪些写死）

**明确划分，避免把内部机制暴露成工具。**

| 类别 | 条目 | 给 agent？ |
|---|---|---|
| **工具 = agent 的可变操作面**（每次调用参数可变） | 现有 5 个 + 数据 5 个 + 未来率定/训练工具 | ✅ 是 |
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

**决策**：数据侧 **5 个工具**（`hydro_dataset` / `hydro_catalog` / `hydro_series` / `hydro_qc` / `hydro_events`），总数 10。这 5 个正好对应上游的能力分层（管理 / 元数据 / 时序 / 清洗器 / 处理器），没有把"内部机制"升格成工具。

---

## 6. 数据层（P8 新建，对 A/C/D 域同样服务）

详见 `docs/DATA-MANAGEMENT.md`，要点：

- **DataSpec 三形态**：`{path}` / `{inline}` / `{dataset, basin, variable}` —— 第三种让 `hydro_inspect/diagnose/plot/convert` 直接吃数据集，这些工具零改动。
- **登记表**：`$DSH_HOME/state/hydrosystem/datasets/<id>.json`（kind/reader/path/variables(原始单位)/basins/timeRange/license/ready）。
- **统一 resolver 接入**：自制数据集经 `extra_registry_dicts` 注入，`open_dataset(id)` 对公开与自制零分支。
- **单位**：读时记录原始单位到产物 meta，不换算。

---

## 7. 依赖与版本（一个 venv 到底，但 C/D 域要单独决策）

- **一份 `packaging/requirements.lock.txt`**（85 包，已含 P8 增量），安装 `--no-deps` 照单执行，插件不声明宽松区间。
- **B 域增量**：`pandas==2.3.3`（钉版）+ `geopandas/pyogrio/networkx/polars/s3fs/fsspec/intake/ujson/zarr/kerchunk/numcodecs/tqdm/pyyaml/h5py/h5netcdf/aqua-fetch/pywavelets/openpyxl` ≈ **118 MB** → 环境总量约 373 MB。
- **C 域（hydromodel）**：依赖较轻（大概率 scipy/numpy 已有），P11 前调研。
- **D 域（torchhydro）**：`torch` 本体即可 1–2 GB，与"环境瘦"冲突。**P12 前置决策**：是塞进主 venv（简单但巨大），还是独立二级 venv（torch venv）+ 桥接层按需调用（符合"瘦"但要多一套 manage）。倾向后者，P12 再定。

---

## 8. 分阶段路线图（SDD/TDD 门禁贯穿）

| 阶段 | 内容 | 验收门禁 |
|---|---|---|
| ✅ P1–P4 | 骨架/环境/指标/产物/画图/体检/换算/跨平台（v0.1.0） | 已过 |
| **P8-1** 环境与锁 | `datasetsDir` 配置 + locations.json + `~/hydro_setting.yml` 接管 + doctor 自检 + 全量装 | 全新安装后 `import hydrodataset`/`aqua_fetch`/`hydrodatasource.reader.data_source` 全通；**现有 642 JS + 187 Python 在 pandas 2.3.3 下回归通过** |
| **P8-2** 数据集管理 | 登记表读写 + `hydro_dataset`（register/list/status/remove；register 只登记本地目录） | 自建布局登记→读取→断言流域数/变量/单位 |
| **P8-3** 读取 | `hydro_catalog` + `hydro_series` + `DataSpec.dataset` | series 产物直喂 diagnose/plot |
| **P8-4** 公开数据集 | CAMELS-US（含 aqua 系）+ Caravan 接入验证 | 小样本读取 + 单位正确 |
| **P8-5** 清洗 | `hydro_qc`（5 个 cleaner，文件进出适配） | 平滑/去异常前后对比 |
| **P8-6** 事件与聚合 | `hydro_events`（DMCA-ESR / 泰森 / 洪水场次） | 合成序列切事件与手算核对 |
| P9 下载与缓存 | register 支持下载（**联网，需你明确授权，数据集极大**） | — |
| P10 发布打磨 | 市场页/图标/三平台 CI/专家 preset/UI | — |
| P11 hydromodel | 率定工具 | 先调研依赖再开 |
| P12 torchhydro | LSTM 训练/推理 | **先定二级 venv 方案**再开 |

---

## 9. 每阶段的开发流程（复用已验的 SDD/TDD 门禁）

> 这是 hydroutils 阶段验证有效的流程（抓到了 5 个"测试全绿也发现不了"的 P0），后续每个阶段同样执行。

1. **SDD 规格**：写 `specs/NN-*.md`（能力边界、参数、输出、错误码、验收），子智能体独立审阅 → `approved`。
2. **TDD 测试**：先写测试（红），覆盖边界与错误路径；单测零 IO 零进程，真机项放 robustness/smoke。
3. **实现**：`logic.js`（纯逻辑）+ `python/`（脚本）+ `tools/`（注册），零 npm 依赖，Python 3.9 兼容。
4. **模块级验收**：`node --test` + `python3 -m unittest` 全绿。
5. **独立审阅 + 边界破坏**：两个互不共享上下文的子智能体，一个做代码审阅（含变异测试），一个做真实场景边界测试。
6. **真机验证**：真实 venv + 真实产物库跑 smoke。
7. **提交**：附「缺陷→测试→规格同步」的记录。

---

## 10. 本轮修订的落点

- 路径四级体系 + `~/hydro_setting.yml` 接管 + `locations.json`（新）
- `datasetsDir` 默认 `$DSH_HOME/data/hydrosystem/dataset`、模型 `$DSH_HOME/data/hydrosystem/calibrate`（带 hydro 标记）
- 工具 vs 规则清单（新）
- 能力域 D（torchhydro）的二级 venv 预决策（P12）
- 分阶段 P8–P12 + SDD/TDD 门禁重申