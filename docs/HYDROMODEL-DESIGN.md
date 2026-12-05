# hydromodel 率定能力域 · 接入设计

> 状态：已拍板（用户 2026-12-04 通过结构化选择确认，全部采用推荐项）。
> 下一步：本设计落成 `specs/15-hydromodel.md`（SDD 规格 + R/TC 表）→ 独立审阅子智能体 → TDD 实现。
> 本阶段不写正式代码。

## 1. 目标与范围

在现有 9 个工具之上，新增「模型率定」能力域，覆盖用户描述的使用流程：

> 数据准备 → 模型选择（有哪些模型 / 哪些率定算法）→ 选流域、选时期 → 率定（有专门参数文件）
> → 保留率定结果 → 最佳参数在验证期运行 → 算 NSE 等指标。

对应到上游包：`hydromodel 0.4.0`（已读源码，见 §2）。它和现有数据域（`hydroutils`/`hydrodataset`）
是同一家（OuyangWenyu 团队），率定结果里的指标计算 `hydro_stat.stat_error` 正是我 `hydro_diagnose`
已经在用的同一个函数——所以「验证期算 NSE」这条链路和已有工具天然打通。

## 2. 读到的上游事实（推导设计的依据）

来源：`/tmp/hydromodel-src/hydromodel-0.4.0/`（PyPI sdist），关键文件 `hydromodel/{models,trainers,datasets,configs}`。

- **公开入口**：`list_models()` / `list_losses()` / `describe_model(name)` / `check_dependencies()`，
  以及惰性导出的 `calibrate(config)` / `simulate(config)` / `evaluate(config, param_dir)`。
- **模型 `MODEL_DICT` 共 14 个名字**：`xaj`、`xaj_mz`（新安江两个写法）、`gr1a/gr2m/gr3j/gr4j/gr5j/gr6j`、
  `hymod`、`semi_xaj`、`dhf`（大伙房 18 参数）、`xaj_slw`（26 参数）、`unit_hydrograph`、`categorized_unit_hydrograph`。
- **参数文件 `MODEL_PARAM_DICT`**（`models/model_config.py`）：每个模型给出参数名列表 + `param_range`（率定在
  normalized [0,1] 内跑，物理上下限存这里）；支持外部 `param_range_file`（YAML）覆盖默认范围。参数示例：gr4j 4 个
  （x1[100,1200]/x2[-5,3]/x3[20,300]/x4[1.1,2.9]）、xaj 15 个、hymod 5 个。
- **目标函数 `LOSS_DICT`**：用户面 `RMSE/NSE/KGE/LOGNSE/MSE/MAE`，NSE/KGE 等「越高越好」的会自动取负
  （优化器最小化），即内部是 `neg_nashsutcliffe` / `neg_kge`。`resolve_loss_config()` 负责这个归一。
- **率定算法 3 种**（`trainers/unified_calibrate.py` 的 `_calibrate_with_*`）：
  - `SCE_UA`：spotpy 采样器，参数 `rep/ngs/kstop/peps/pcento/random_seed`；
  - `GA`：DEAP，参数 `pop_size/n_generations/cx_prob/mut_prob/random_seed`；
  - `scipy`：`scipy.optimize.minimize`，参数 `method(SLSQP)/max_iterations/ftol/gtol`。
- **三段配置**（`configs/config_manager.py`，`data_cfgs` / `model_cfgs` / `training_cfgs` + 可选 `evaluation_cfgs`）：
  数据集、流域列表、warmup(365)、变量（`precipitation`/`potential_evapotranspiration`/`streamflow`）、
  train/valid/test 三时段、算法与参数、损失、`param_range_file`、输出目录等。
- **结果契约**：`calibrate()` 返回每流域 `{best_params, best_params_normalized, best_params_denormalized,
  objective_value, loss_config}`，落 `calibration_results.json` + `calibration_config.yaml` + `param_range.yaml`；
  `evaluate()` 读这份 json → 在验证期跑模型 → 算指标 → 落 `basins_metrics.csv` + NetCDF。
- **单位**：模型内部全程 mm/day（深度速率），输出可选按流域面积转 m³/s——与我「方案 A（保持原生单位+同族换算）」
  一致，率定数据在进入模型前统一按 mm/d 准备即可。
- **关键集成点（决定设计的数据通道）**：`calibrate/simulate/evaluate` 内部都经过 `UnifiedDataLoader` → 调
  `hydrodatasource.configs.data_resolver.open_dataset(dataset, source, **reader_kwargs)`。这个 `open_dataset`
  正是我 B 域已经裁决要绕开的脆弱路径（27 条注册表里有 25 条 path 是 `"."`、self-made 布局冲突，之前真机踩过坑）。

## 3. 你的流程 → 工具映射

| 你的步骤 | 工具（提议名） | 一句话说明 |
|---|---|---|
| 有哪些模型 / 算法 | `hydro_model` | 只读目录：列出 14 个模型、3 种算法、目标函数、依赖是否就绪 |
| 选流域 / 时期 | （复用数据域） | `hydro_dataset` / `hydro_catalog` / `hydro_series` 已能选流域看数据 |
| 率定 | `hydro_calibrate` | 给模型 + 算法 + 流域 + 时段 → 同步跑（v1），产出最佳参数；**支持 `basins[]` 多流域并行**（`parallel` = auto/off/整数） |
| 最佳参数在验证期运行 | `hydro_simulate` | 用一组参数（或引用某次率定）在新时段跑出流量序列 |
| 算 NSE 等指标 | `hydro_evaluate`（薄）/ 复用 `hydro_diagnose` | 对率定产物做验证期评估；或把模拟序列喂 diagnose |

总工具数 9 → 13。四类「该怎么选」的不确定项（模型、算法、流域、时期）继续走「给选项 + 每项附说明」的既有机制
（`hydro_model` 提供模型/算法的选项与说明，`hydro_catalog` 提供流域选项，时段给范围）。

## 4. 工具拆分（每个工具的 action / 参数 / 返回 / 产物）

### 4.1 `hydro_model`（只读目录，并发安全）
- `action: "list"` → 14 个模型（id、参数个数、一句话描述）、3 种算法（id、适用性说明）、目标函数列表；
- `action: "describe"` → 给定 `model`（自由 string，便于演示不可率定的模型），返回参数名 + 默认范围；
  不可率定时返回 `calibratable:false` + `excludedReason`，不给参数；
- `action: "check"` → 率定依赖体检。**不能只调 `check_dependencies()`**（它只探 deap/spotpy/scipy/xarray），
  要逐项探 `hydromodel.models.model_dict`、`model_config`、`numba`、`spotpy`、`scipy`、`hydroutils`，
  返回 `imports:[{name,ok,optional}]`；`deap` 是 optional（仅 GA 需要）。
- 不落产物，`isConcurrencySafe: true`。它是「选择题」的数据源，agent 靠它把选模型的意图转成具体 `model` 参数。

### 4.2 `hydro_calibrate`（率定，核心，长任务）
- 参数：`model`（枚举，来自 list）、`algorithm`（SCE_UA/GA/scipy）、`dataset` + `basinId`（复用 DataSpec 数据集形态）、
  `trainPeriod` / `testPeriod`、`warmupLength`、`loss`（NSE/KGE/RMSE...）、算法参数子对象、`paramRangeFile`（可选，完整范围文件）、`paramRanges`（可选，只覆盖几个参数，其余用默认）、`basinArea`（可选，换算用）。
- 返回（v1 同步，无 `taskId`/`status`）：`state:"done"` + `bestParams`（**物理值**）+ `bestParamsNormalized` + `objectiveValue`
  + `metrics`（验证期 9 键全 nullable）+ `warmupWindow`/`evalWindow` + `artifactId` + `reused`（详见 spec §2.2）。
- **warmup 语义（rev3 修正）**：上游是从 period 头部切掉 warmup 天；插件改为**向前多取**，因此 `trainPeriod` 里每一天
  都是有效训练数据，校验只看 `len(trainPeriod) ≥ 365` 且 `effectiveWarmup ≥ 30`（见 spec §3.4）。
- 产物类 `calibration`：`artifacts/<dataset>/<basin>/calibration/<model>-<algorithm>-<key8>/`，载荷 `calibration.json`（参数+指标）+ 配置回显 + 验证期 `qsim.csv`（供后续 plot/diagnose）。

### 4.2a 多流域并行（已实现）

- `basins:["a","b","c"]` 走批量：插件层开 `workers` 个 Python 进程，逐流域入库、逐流域出指标；
  `parallel:"off"` 回到逐条串行（回退路径），`parallel:4` 显式指定进程数。
- 并行度 `workers = max(1, min(流域数, 核数-1, floor((可用内存-2GB)/512MB), 8))`：
  实测单进程峰值 424MB、15 核、8 并发后单次 CPU +43%（发热/带宽），所以留一个核、封顶 8。
- 真机实测（5 流域 × 5 年训练，gr4j，rep=200）：串行 20s → 并行 5s，**结果逐字段完全相同**。
- agent 级并发默认关闭；确实需要时传 `allowConcurrentCalls:true`（会让 DSH 允许同一轮并发调用）。

### 4.3 `hydro_simulate`（用参数跑模拟）
- 参数：`model`、`parameters`（一组具体值，或 `fromCalibration: <artifactId>` 引用率定结果）、`dataset`+`basinId`、
  `period`、`warmupLength`（默认 365——gr 系列没有上游默认值）、`unit`（「深度/时间步」或换算 m³/s，后者需 area）。
- 返回：`qsim`（序列） + `artifactId`；产物类 `simulation`（ttl 30d），产物 CSV 可直接喂 `hydro_plot` / `hydro_diagnose`。

### 4.4 `hydro_evaluate`（验证期评估，薄）
- 参数：`fromCalibration: <artifactId>`（或一组参数）、`period`、`metrics`。
- 返回：`metrics`（NSE/KGE/RMSE/Bias...）。本质是 `hydro_simulate` + `hydro_diagnose` 的率定上下文快捷方式，
  内部同样用 `hydro_stat.stat_error`，与 diagnose 同源同口径。

说明：4.4 是否独立成工具是决策 D1 的一部分（见下）；若拍板「评估复用 diagnose」，则总工具 12 个、4.4 删掉。

## 5. 四个关键技术决策（待你拍板）

### D1 数据通道：怎么喂数据给模型
- **路线 1（复用上游高层 API）**：直接调 `hydromodel.calibrate(config)`，把数据集路径/流域写进 `data_cfgs.uri`。
  省事，但内部走 `open_dataset`——即 B 域已经踩过坑、特意绕开的脆弱路径，self-made 自定义目录大概率读不通。
- **路线 2（我供数据，复用核心，推荐）**：我的数据层（已验收）把降水/蒸散发/流量物化成 mm/d 数组，喂给模型函数 +
  参数表 + 目标函数；率定循环用 spotpy/deap 标准算法自己写（约 40 行，参考上游实现）。彻底绕开 `open_dataset` 和
  `~/hydro_setting.yml` 生态桥，数据正确性、单位方案 A、路径边界、产物复用完全由我已验证的那套保证。
- **推荐路线 2**，理由：B 域已经为 `open_dataset` 付过一次学费，不想在率定里再付一次；率定对数据正确性最敏感
  （错一个单位/错一个时刻，NSE 就不可信）。

### D2 环境：hydromodel 装进哪个环境
- hydromodel 声明的依赖有 24 项，但**路线 2 的真实 import 闭包只用到 5 个新包**（实测见下）。
- **路线 A（同 venv，已拍板）**：`pip install --no-deps hydromodel==0.4.0` + 只补 `numba` / `spotpy`（可选 `deap` 仅 GA 用）。
  体积增量 **wheel 合计 51MB → 落地约 +80–100MB**（llvmlite 40.5 + spotpy 7.0 + numba 2.8 + deap 0.1 + moocore ~1），装完以 `du -sh` 实测为准。
- **不装**：`pyarrow` / `scikit-learn` / `bmipy` / `rich` / `muskingumcunge` / `ipykernel` / `pytest*`——实测 import 闭包（2117 模块）里全部缺席。
- **不可裁**：`numba`（`models/__init__.py` 的 SMS_3/LAG_3 等模块级 `from numba import jit`，任何 `hydromodel.models.*` 都会跑到）、`spotpy`（`model_dict.py:15` 模块级导入，`LOSS_DICT` 就在那里）。
- **路线 B（二级 venv）**：省不掉多少体积（已证明只差 ~100MB），却要两套解释器/探针，否决。
- 用户额外要求（2026-12-04）：「装的时候注意瘦身，只装实际需要的部分，尽可能小」→ 已写进 `specs/15-hydromodel.md` §4。

### D3 长任务：率定要跑多久、agent 怎么等
- 率定是分钟~小时级（SCE-UA rep × 15 参数 × 35 年日序列）。现有工具调用是「同步子进程 + 超时」。
- **第一版（推荐先做，已定）**：同步执行 + 超时 30 分钟；**不写进度文件、不返回 `taskId`**（同步调用没有消费者，
  rev3 明确删掉 rev2 的自相矛盾）；先用小 `rep` 真机实测出单个流域 xaj/gr4j 的真实耗时，再决定是否需要后台化。
- **第二版（若耗时真超 30 分钟）**：后台任务 + `hydro_calibrate {action:"status", taskId}` 轮询 + 产物幂等（复用
  `startAutoProvision` 已验证的后台/进度/幂等模式）。**status 只在 v2 出现，v1 的 4 个工具里没有它。**
- **推荐**：先第一版，实测耗时后再定是否上第二版（避免一上来就背任务表/轮询的复杂度）。

### D4 结果保留策略
- `calibration` 类：`mirror:false`、`ttlDays:null`（永久保留，呼应你「率定结果保留」），`keepPerKey:1`（重跑同 key 覆盖）。
- `simulation` 类：`ttlDays:30`、可被 plot/diagnose 引用。
- 这个基本没争议，列出来只为让你确认「率定结果永久保留、不镜像到工作区」。

## 6. 与现有插件的接线（改动面）

- `src/packages/hydromodel/`：新能力域目录（`tools/{model,calibrate,simulate,evaluate}.{js,logic.js}` + `python/calibrate.py`…）。
- `src/index.js`：`PACKAGE_REGISTRARS` 加 `hydromodel`；`src/config.normalize.js` 的 `DEFAULT_ENABLED_PACKAGES` 加 `hydromodel`。
- `src/env/lock.js` + `requirements.lock.txt`：追加 hydromodel「够用闭包」；`REQUIRED_IMPORTS` 加 `hydromodel` 能力入口。
- `src/artifacts/classes.js`：加 `calibration` / `simulation` 两类。
- `src/data/guidance.js` / `onboarding.js` / `workspace.logic.js`（guide）：工具 9→13、加「率定」意图链（模型选择→率定→验证期评估）。
- `hydro_workspace {action:"status"}`：dataLayer 体检加「率定环境是否就绪」。
- 测试：4 个工具的 `.logic.test` + `.schema.test` + `tool-schema-dsl`（DEFINITION_FACTORIES）+ `python/test_calibrate.py`。

## 7. 实施顺序（拍板后，按既有 SDD+TDD 纪律）

1. 事实表定稿 → `specs/15-hydromodel.md`（R/TC 表）。
2. 环境：真机 import 电池测 hydromodel「够用闭包」，定锁文件与 venv 最终体积（报数据）。
3. `hydro_model`（只读目录）先做——它零数据依赖、并发安全、最快落地，且是其它三个工具的参数来源。
4. `hydro_calibrate`（核心）+ 数据通道（D1 路线 2 的物化脚本）+ 长任务（D3）。
5. `hydro_simulate` + `hydro_evaluate`（可并行）。
6. 独立审阅子智能体 + 边界破坏子智能体 → 真机率定验收（CAMELS `01052500`，首批 xaj + gr4j）→ 交用户审阅。

## 8. 决断记录（已拍板，2026-12-04；rev2 按 reviewer-hm-b 实测订正）

- **D1 数据通道**：✅ **路线 2** —— 我供数据 + 复用上游模型 / 参数表 / 目标函数，绕开 `open_dataset`。
  口径是**「深度/时间步」（runoff depth，日值即 mm/d）**，不是「统一 mm/d」——依据见 spec §1.4（上游
  `_check_and_convert_units` 把流量换算成**降水的单位**，且 PET 从不检查；`xaj_slw` 之外所有模型都以深度计）。
- **D2 环境**：✅ **路线 A** —— 装进现有 venv，**必需只有 3 个**：`hydromodel==0.4.0` + `numba`（连带 llvmlite）+ `spotpy`；
  `deap` 仅 GA 需要且**不进锁文件**（这样「缺 deap」的分支才测得到），`moocore` 按需。增量约 **+80–100MB**
  （wheel 合计 51MB，落地目标 ≤540MB），装完 `du -sh` 实测。不装 pyarrow/sklearn/bmipy/rich/muskingumcunge/ipykernel/pytest。
- **D3 长任务**：✅ **第一版同步 + 超时 30min**（无 taskId / 无进度文件）；SCE-UA 必须满足 `(2·n_param+1)·ngs ≤ rep`
  （否则 burn-in 用光 `rep`，退化为纯抽样且不报错）。
- **D4 结果保留**：✅ `calibration` 永久 / `mirror:false` / `keepPerKey:1`；`simulation` 30 天。
- **D5 工具数**：✅ **4 个工具**（`hydro_model` / `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate`）。
- **D6 首批真机验收**：✅ **xaj + gr4j**（CAMELS `01052500`），**由用户启动**。
- **D7 可率定模型范围**（rev3 修订）：14 个注册模型 → **10 个可率定**。排除 4 个：`semi_xaj` / `unit_hydrograph` /
  `categorized_unit_hydrograph`（无参数范围表、签名不同构，且 `describe_model` 会谎报 `available:true`）、
  `xaj_slw`（返回单数组且单位是 m³/s，需要专门逆换算与额外输入）。每个排除项都要带 `excludedReason`。

- **D8 环境门禁**（rev3 修订）：率定是**可选能力**，**不进 `REQUIRED_IMPORTS`**。若把 `hydromodel` 加进必检清单，
  所有存量用户的 venv 会被判「损坏」并触发 +100MB 重装（这正是我在 P8 修过的假绿问题的反面）。做法：
  `probeCapabilities` 增加 `calibrate:true/false`，缺则**跳过注册这 4 个工具**、`hydro_model check` 报
  `ready:false`、`hydro_workspace status` 给一条「率定能力未安装」提示。先例：cartopy 缺失时 map 图种被移除。