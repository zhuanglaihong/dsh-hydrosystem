# 15 — 率定能力域：`hydro_model` / `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate`

> 状态：implemented（rev8：并入 reviewer-hm-a 的 12 条 P0 / 18 条 P1，用实测替换「统一 mm/d」的错误假设；rev6 多流域批量与并行度；rev7 率定档位；rev8 档位预算改为「模型调用次数」，不再按墙钟）
> 阶段：P11 前期（率定）
> 依赖：03-artifact-store · 04-env-provision · 11-tool-dataset · 12-catalog-series · 13-tool-qc · 14-onboarding
> 对应实现：`src/packages/hydromodel/{index.js, models.js, tools/{model,model.logic,run.logic,run-schemas,run-tool,calibrate,simulate,evaluate}.js, python/{model_info,model_run}.py}`
> 上游包：`hydromodel 0.4.0`（Requires-Python >=3.11；venv 3.12.12）
> 设计：`docs/HYDROMODEL-DESIGN.md`（§8 为已拍板决策）

## 1. 背景与范围

### 1.1 为什么需要

数据域（P8/P9）已能「读数据、查元数据、质检、算指标、画图」。用户的真实流程是**模型率定**：

> 数据准备 → 模型选择（有哪些模型 / 哪些率定算法）→ 选流域、选时期 → 率定（有专门参数文件）
> → 保留率定结果 → 最佳参数在验证期运行 → 算 NSE 等指标。

这条链在现有 9 个工具里没有对应物，必须加一个「率定」能力域。

### 1.2 范围（4 个工具，9 → 13）

| 工具 | 做什么 | 不做什么 |
|---|---|---|
| `hydro_model` | 只读目录：列出模型（含**可否率定**及原因）、3 种算法、目标函数；查某模型参数与物理范围；率定依赖体检 | 不改任何东西、不落产物 |
| `hydro_calibrate` | 给定模型+算法+流域+时段率定，产出最佳参数 + 验证期指标 | 不选模型、不篡改输入数据、**不做后台任务**（v2 再说） |
| `hydro_simulate` | 用一组**物理参数**（或引用一次率定）在任意时段跑出流量序列 | 不算「行不行」 |
| `hydro_evaluate` | 对一次率定产物做展期评估，输出指标 | 不重新率定 |

**明确不做**：

| 不做 | 理由 |
|---|---|
| 直接复用上游 `calibrate/simulate/evaluate` 高层 API | 内部经 `UnifiedDataLoader` → `open_dataset`（`hydromodel/datasets/unified_data_loader.py:83`），是 B 域已裁决要绕开的脆弱路径；且 `unified_simulate.simulate()` 多 basin 时静默只取 `p_and_e[:, :1, :]` |
| 走 `~/hydro_setting.yml` 生态桥定位数据 | B 域已把生态桥降级为「只服务上游 CLI」 |
| 一次率定多流域 | 上游就是逐 basin 串行（`unified_calibrate.py:466-519` 注释 "Calibrate each basin separately"）；第一版单流域 |
| 暴露 `semi_xaj` / `unit_hydrograph` / `categorized_unit_hydrograph` / `xaj_slw` | 前三个无参数范围表或签名不同构；`xaj_slw` 返回 m³/s 单数组，需专门逆换算（§1.3 事实 9） |
| v1 提供 `status` 轮询 / 后台任务 / 进度文件 | 同步执行下一次调用就返回，`taskId` 与进度文件没有消费者（rev3 修正 rev2 的自相矛盾） |

### 1.3 上游事实（逐条核对 `hydromodel 0.4.0` sdist + venv 实测，2026-12-04）

| # | 事实 | 证据 | 对设计的影响 |
|---|---|---|---|
| 1 | `MODEL_DICT` 共 **14** 个注册名：`xaj, xaj_mz, gr1a, gr2m, gr3j, gr4j, gr5j, gr6j, hymod, semi_xaj, dhf, xaj_slw, unit_hydrograph, categorized_unit_hydrograph` | `models/model_dict.py:227-242`（实测 `len=14`） | `hydro_model list` 清单从上游取，不硬编码 |
| 1b | `MODEL_DICT["xaj"] is MODEL_DICT["xaj_mz"]`（同一函数对象），区别只在调用时传 `name="xaj_mz"` | 实测；`models/xaj.py:689-696` | 调用模型**必须统一注入 `name=<model>`**（否则 `xaj_mz` 静默走 CSL 路由，实测 q mean = **4.64e67**，不报错） |
| 2 | `MODEL_PARAM_DICT` **只有 11/14** 个模型有参数范围；缺 `semi_xaj` / `unit_hydrograph` / `categorized_unit_hydrograph` | `models/model_config.py:311-583` | 只有这 11 个在上游层面「可率定」；再排除 `xaj_slw`（事实 9）→ 插件暴露 **10** 个 |
| 2b | 缺表模型失败形态不一致：`describe_model("semi_xaj")` → `{available:True, parameters:None}`（`.get` 兜底**不抛错**）；`get_model_param_config` → `KeyError`；`resolve_model_param_config` → `ParamRangeConfigError` | 实测；`model_dict.py:259-270` | **绝不能**用 `describe_model().available` 判断可率定性 |
| 3 | 参数表存**物理范围**；标定器在 **[0,1]** 空间搜索；模型内 `normalized_params="auto"` 会**再判一次**格式 | `model_config.py:311-583`；`unified_calibrate.py:240`；`models/param_utils.py:13-53` | 三层语义必须在契约里拆开（§3.3） |
| 3b | `auto` 判据是「所有参数落在 `[-1e-6, 1+1e-6]` 就当归一值」，对全 ≤1 的物理参数判错：`gr1a` 物理 `x1=0.5` 被判 normalized=True（实测） | `param_utils.py:13-53` | **绝不依赖 auto**：物理参数显式 `False`，率定结果回放显式 `True` |
| 4 | 用户面目标函数 6 个：`RMSE / NSE / KGE / LOGNSE / MSE / MAE`；NSE→`neg_nashsutcliffe`、KGE→`neg_kge`、LOGNSE→`neg_lognashsutcliffe`（**取负**，优化器最小化）；RMSE/MSE/MAE 直接最小化 | `model_dict.py:47-54`、`:162-224` | `losses` 必须逐条带 `maximize` 布尔，不能用单一 `max` 字段表达 |
| 4b | `list_losses()` 返回 **dict**：`{user_objectives:[6], registered_losses:[22 个 spotpy_*], maximize_losses:[...]}` | 实测 | 返回体按 dict 取；对用户只暴露 6 个，其余进 hints |
| 4c | **`resolve_loss_config` 认的键是 `obj_func`，不是 `name`**：传 `{"name":"NSE"}` 会静默回落到 `RMSE`（实测返回 `{name:'NSE', requested_obj_func:'RMSE', resolved_obj_func:'RMSE'}`）；传 `{"obj_func":"NSE"}` 才得到 `neg_nashsutcliffe`。上游 calibrator 自己拼的是 `{"type":"time_series","obj_func": training_cfgs.loss}` | `model_dict.py:162-172`；`unified_calibrate.py:424-433` | 插件必须构造 `{"type":"time_series","obj_func":loss}`，并加一条「NSE 真的变成 neg_nashsutcliffe」的断言 |
| 4d | 上游 calibrator 取 `self.loss_config["type"]` 才走 `LOSS_DICT[obj_func]`；`type` 不是 `"time_series"` 时走另一分支 | `unified_calibrate.py:354-358` | `type` 必须显式给 |
| 5 | 算法 3 种及默认参数：`SCE_UA` rep=1000/ngs=1000/kstop=500/peps=0.1/pcento=0.1/seed=1234；`GA` pop_size=80/n_generations=50/cx_prob=0.7/mut_prob=0.2/seed=1234；`scipy` method=SLSQP/max_iterations=500/ftol=1e-6/gtol=1e-5 | `unified_calibrate.py:854-859`、`:1046-1059`、`:638-641` | 默认值照抄，但 SCE-UA 的 rep/ngs 关系要改写（§3.5） |
| 5b | **算法无上游注册表**（`if/elif` 字符串分支，`unified_calibrate.py:583-614`）；`check_dependencies()` 只探 deap/spotpy/scipy/xarray | 源码 + 实测 | `algorithms` 只能硬编码 3 条；`hydro_model check` 必须自己探 numba |
| 5c | `hydromodel/__init__.py:28-47` 用 try/except 包住 `list_models` 等 5 个导出 → **缺 spotpy 时它们静默消失**；`:19-24` 还会 reconfigure stdout/stderr；`:88` 会触碰 `hydro_file.get_cache_dir()`（用户 home 缓存） | 源码 | Python 脚本一律 `from hydromodel.models.model_dict import …` 直连子模块，**不走上层包** |
| 6 | 结果契约键：`best_params`(**归一值**，被 `:291` 覆盖) / `best_params_normalized` / `best_params_denormalized` / `objective_value` / `loss_config` / `convergence` / `algorithm_info` / `parameter_format` / `param_range_source` / `param_range_source_path` | `model_config.py:272-308` | 物理参数**只能**取 `best_params_denormalized`；返回体命名不要被 `best_params` 误导 |
| 6b | `denormalize_parameter_dict` 公式 `lower + v*(upper-lower)`；`param_range` 是 `OrderedDict`，**顺序即给定顺序**，与 `param_name` 严格一一对应校验 | `model_config.py:249-263`、`:46-105` | 向量化必须按 `param_name` 列表顺序，**禁止 `sorted()`** |
| 7 | **模型内部契约 = 「深度/时间步」（runoff depth, mm per time step）**；`xaj_slw` 是唯一返回 m³/s 的模型 | `unified_simulate.py:283-290` 注释原文："every other model — and the observations, loss, and evaluation — works in runoff depth (mm per time step)" | 单位基准不是「mm/d」，见 §1.4 |
| 7b | `time_interval_hours`：`xaj` 内部默认 **24**（`models/xaj.py:685`），影响 KI/KG 等按 24h 标定的参数折算；`unified_simulate.py:294` 的默认 **3.0** 只用于 `xaj_slw` 的逆换算 | 源码 | 非日步长必须显式传步长小时数，否则静默错 |
| 8 | 模型签名不同构（`inspect.signature` 实测）：**`xaj`/`xaj_mz` 的第二参叫 `params`**，而 **`gr1a/gr2m/gr3j/gr4j/gr5j/gr6j`/`hymod`/`dhf`/`xaj_slw` 叫 `parameters`**；gr 系列 `warmup_length` **无默认值**，hymod 默认 30，xaj/dhf/xaj_slw 默认 365；`semi_xaj` 是 7 个位置参数；`unit_hydrograph` 首参叫 `inputs`、`params`；`categorized_unit_hydrograph` 的 `params` 是 dict | 实测 `inspect.signature(MODEL_DICT[name])` | 适配表必须按模型给**不同的关键字名**（`params` 与 `parameters` 二选一），不能统一传一个 |
| 8b | `MODEL_PARAM_DICT` 在 **`hydromodel.models.model_config`**，不在 `model_dict`（从 `model_dict` 导入会 ImportError，实测） | 实测 | import 路径别写错 |
| 9 | 多数模型返回 `(q, es|et|ets)` 二元组；`xaj_slw` 返回单数组且**单位 m³/s**（内部 `cp = basin_area/time_interval/3.6`） | `xaj_slw.py:543`；`unified_simulate.py:283-302` | v1 **不暴露 `xaj_slw`**（需专门逆换算 + 额外依赖 basin_area/main_river_length） |
| 9b | **`dhf` 额外要求 `main_river_length` 与 `basin_area`**：只给 `basin_area` 时实测 `ValueError: main_river_length (l) and basin_area (f) must be provided for DHF model` | 实测 | `dhf` 需要两个入参；登记表只有 `area`，`main_river_length` 要用户给 → 缺则 `INVALID_INPUT` 并说明 |
| 10 | 上游评估用 `hydro_stat.stat_error`；本项目 `hydro_diagnose` 用的是 **`stat_error_i`**（两者对 NaN 处理不同；上游返回数组形式） | `unified_evaluate.py:19/314/377`；`src/packages/hydroutils/python/diagnose.py:902` | 插件统一用 **`stat_error_i`**（与 diagnose 同口径），并加一条对齐测试 |
| 11 | 缺测对目标函数行为不一致：`RMSE` 硬抛 `ValueError("RMSE is nan or there are nan values...")`；`neg_nashsutcliffe` 静默给有限值（被 `nansum` 掩盖）；`neg_kge`/`neg_lognashsutcliffe`/`spotpy_mae` → NaN | 实测 | 率定前必须强制质检（§3.2） |
| 12 | 模型内部把负降水/负 PET 静默截 0（`np.maximum(..., 0.0)`），无警告（实测负降水与全零输出完全一致） | `models/xaj.py:185-187` | 负值必须在插件层拦截 |
| 13 | `paramRangeFile` 给了文件就 **strict=True** 不回退默认；`min == max` 也报错 | `model_config.py:135-173`、`:27-43` | 映射 `INVALID_INPUT` + 带上游原文 |
| 14 | `SMS_3/LAG_3/MSK/SMS3_LAG3_Pipeline` 不在 `MODEL_DICT`，但模块可 import、可调用（模块级 `from numba import jit`；`models/__init__.py:13-16` 无条件导入它们） | 源码 + 实测 | ①对用户说「不在可用清单」；②**任何 `hydromodel.models.*` 都会连带导入 numba 与这四个模块** → import 电池必须测这条真实路径 |
| 15 | 训练期被 warmup 吃光的退化：`xaj` → `IndexError: index -2 is out of bounds for axis 0 with size 0`；`hymod` → `UnboundLocalError: cannot access local variable 'et'` | 实测 | 入口拦截（§3.4） |
| 16 | 目标函数可能算出 `inf`（`qobs` 常数 → NSE 分母 0），`json.dump` 会写出非法 JSON `Infinity` | 实测 | 落盘前 `math.isfinite`，否则 `null` + `diverged:true` |
| 17 | spotpy SCE-UA 会把采样写进 `dbname`（目录，内含 CSV）并向 **stdout** 打印进度 | `unified_calibrate.py:943-952` | 写临时目录 + `shutil.rmtree`；stdout 重定向到 stderr 后再走信封 |

### 1.4 单位链路（rev3 重写：上游的真实契约不是「统一 mm/d」）

**脚本层完全不处理单位。** `scripts/run_xaj_calibration.py`（sdist 不含 `scripts/`，取自 GitHub `master`）：

```python
config = load_config_from_file(args.config)         # yaml.safe_load，4 段 dict
validate_and_show_config(config, True, "XAJ Model")  # 补默认值 + 校验
calibrate(config)                                    # 单位的事全在 loader 里
```

**数据流与单位判定**（`hydromodel/datasets/unified_data_loader.py`）：

```
UnifiedCalibrator.__init__        unified_calibrate.py:101
├─ UnifiedDataLoader(data_config)  :139
├─ p_and_e, qobs = load_data()     :140   → _load_continuous_data()
│    read_ts_xrdataset(gage_id_lst, t_range, var_lst)   :190
│    → dict[time_unit, Dataset]，只取第一个
│    → _check_and_convert_units()                        :202 / :686
│    → _xrdataset_to_ndarray()  → p_and_e[time,basin,2], qobs[time,basin,1]
└─ true_obs = qobs[warmup_length:]  :174   ← 从头部切掉
```

`_check_and_convert_units` 的真实规则：

| # | 规则 | 证据 |
|---|---|---|
| U1 | `prcp_unit = attrs.get("units","mm/d")`、`flow_unit = attrs.get("units","m3/s")`；标准化后（小写、`day→d`、`hour→h`）**仅当两者不同**才换算 | `:712-724` |
| U2 | 换算目标 = **降水的单位**（`target_unit=prcp_unit`），不是固定 mm/d | `:773` |
| U3 | 换算需要 `datasource.read_area()`；**没有就只 print 一行 `Warning: Cannot convert units`，流量原样保留 m³/s**，率定照跑 | `:723`、`:795-802`（实测：值 1.0、units 仍 m³/s、无异常） |
| U4 | **PET 单位从不检查、从不换算** | 全函数只取 prcp/flow 两个 var |
| U5 | 流量 attrs 缺 `units` → `streamflow_unit_conv` 抛 `ValueError: No unit information found in data. Please provide source_unit parameter.` | 实测 |
| U6 | 换算值与步长自洽：area=1 km²、流量 1 m³/s 时 → `mm/d` 86.4、`mm/day` 86.4、`mm/h` 3.6、`mm/3h` 10.8、`mm/1d` 86.4（**`mm/3h`、`mm/1d` 这类区间单位 hydroutils 0.2.0 两个方向都能算**，上游 `test/test_unit_conversion.py` 里「pint 不能解析」的注释已过期） | 实测 |
| U7 | 语义基准 = **深度/时间步**（`unified_simulate.py:283-290` 注释），日值数据下才是 mm/d | 源码注释 |

**结论（写进契约）**：

- 插件内部统一口径 = **「深度/时间步」**，日值即 `mm/d`；**不宣称「统一 mm/d」**。
- 插件交给模型的数据**两侧单位字符串相同**（`prcp.units == flow.units == pet.units`），于是 U1 的换算分支**根本不执行** → 不需要 `read_area`、不碰 pint、没有 U3 的静默降级（实测 `read_area` 调用次数 0、值不变）。
- 我们自己负责 m³/s → 深度/时间步（用登记表 `area`），**失败就 `INVALID_INPUT`，绝不走 U3 那条 warning 路径**。
- 非日步长：两侧都写 `mm/3h` 这类区间单位（U6 已验证正确），并在 `model_cfgs.params.time_interval_hours` 显式传步长小时数（事实 7b）。

### 1.5 数值退化事实（率定前必须挡住的输入）

| 输入 | 上游行为 | 插件必须做 |
|---|---|---|
| `len(period) == warmupLength` | `xaj` → `IndexError`；`hymod` → `UnboundLocalError` | 入口校验（§3.4） |
| `len(train) - warmup == 1` | 出 1 个点，指标无意义 | 同上 |
| `qobs` 全 0 / 常数 | NSE 分母 0 → 目标函数 `inf` → 非法 JSON | 入口 `std(qobs)==0` → `INVALID_INPUT`；落盘前 `isfinite` 检查 |
| `prcp` 含 NaN | 输出全 NaN；NSE 被 `nansum` 掩盖 | 率定前强制 QC |
| `prcp` 含负值 | 静默截 0 | 率定前强制 QC（range 检查） |
| `p_and_e` 缺 PET | `IndexError: index 1 is out of bounds for axis 2 with size 1` | 入口校验三变量齐全 |
| PET 与 prcp 不同量纲 | 上游不查（U4） | 插件换算到同一「深度/时间步」并记录 `petUnit` |
| 流量无 `units` 属性 | `ValueError`（U5） | 插件自己赋值，不依赖上游 attrs |
| 非日步长未传 `time_interval_hours` | 内部按 24 折算 KI/KG，静默错 | 按步长显式传 |

### 1.6 装完实测（2026-12-04，venv Python 3.12.12 / macOS arm64）

| 项 | 实测值 |
|---|---|
| 安装命令 | `uv pip install --python <venv> --no-deps hydromodel==0.4.0 numba==0.68.1 llvmlite==0.50.0 spotpy==1.6.7` |
| 版本 | numba **0.68.1**（要求 `llvmlite>=0.50.0dev0,<0.51`、`numpy<2.6`）、llvmlite **0.50.0**、spotpy **1.6.7**（要求 `numpy>=2.0`）、hydromodel **0.4.0** |
| venv 体积 | 486MB → **585MB**（+99MB）；其中 llvmlite 130MB、spotpy 22MB、numba 10MB、hydromodel 1MB |
| 可瘦身部分 | `numba/tests`、`llvmlite/tests` 可删（约 −6MB）；**`spotpy/examples` 不能删**——`spotpy/__init__.py:44` 有 `from . import examples`，删了直接 `ImportError: cannot import name 'examples'`（实测） |
| 依赖泄漏 | `pyarrow`/`sklearn`/`bmipy`/`rich`/`muskingumcunge`/`deap` 全部 ImportError（干净） |
| import 税 | `from hydromodel.models.model_dict import ...` **1.46s**（含 spotpy/numba） |
| 模型清单 | `len(MODEL_DICT)=14`、`len(MODEL_PARAM_DICT)=11`、`len(LOSS_DICT)=22` |
| 单次模拟（12692 步 = 35 年日值、1 流域，JIT 已热） | `xaj` **882ms**、`gr6j` 271ms、`hymod` 95ms、`gr4j` **1.8ms** |
| 首调（含 JIT 编译） | xaj 29ms、gr4j 248ms、gr3j 473ms、hymod 1084ms（hymod 首调最贵） |
| numba 可用性 | `@numba.jit(nopython=True)` 正常编译并返回 6.0 |
| 参数元数据警告 | 不注入 `model_param_config` 时模型会打 `RuntimeWarning: Parameter metadata for model 'xaj' was not provided. Falling back to MODEL_PARAM_DICT defaults.` → 用 `inject_model_param_config` 消掉 |

**成本推算**：xaj 882ms/次 × SCE-UA `rep=1000` ≈ **15 分钟**（30 分钟超时够用但紧）；gr4j 1.8ms/次 × 1000 ≈ **2 秒**。

## 2. 接口契约

> 参数一律「action + 平铺可选参数」，条件必填在 logic 层校验（P8-2 既定写法）。
> 输出 schema：**多 action 工具**用 root `oneOf` + `const` 判别；**单 action 工具**用单个 `type:'object'` 根 + 属性级 `required:true`（DSH 守卫要求 `oneOf` 至少两个分支，rev3 修正）。分支内 `additionalProperties:false`、不写 `required`；禁 `minItems`、禁对象型 `additionalProperties`。

### 2.1 `hydro_model`（只读，`isConcurrencySafe` 恒 true）

- `action` ∈ `list` / `describe` / `check`（3 个分支 → root `oneOf`）。
- `list` →
  ```json
  {"action":"list",
   "models":[{"id":"xaj","nParams":15,"calibratable":true,"excludedReason":null,"summary":"…"}],
   "algorithms":[{"id":"SCE_UA","name":"SCE-UA","params":{…},"summary":"…"}],
   "losses":[{"id":"NSE","maximize":true,"resolved":"neg_nashsutcliffe"}],
   "hints":[…]}
  ```
  - `models` 从 `MODEL_DICT` **注册期求值**后写成 enum/schema 字面量（DSH enum 不接受运行时值）；TC-15-01 兜住上游漂移。
  - `calibratable` = 有参数表 **且** 签名同构 **且** 输出单位是深度（→ `xaj_slw` 为 false）；`excludedReason` ∈ `null | "no-param-range" | "incompatible-signature" | "output-unit-m3s"`。
  - `nParams`：无参数表时为 `null`（nullable integer）。
  - `algorithms` **硬编码** 3 条，`params` 为默认值对象（`additionalProperties:true`）。
  - `losses` 逐条 `{id, maximize, resolved}`（事实 4/4b）；`registered_losses` 的 22 条只进 hints。
- `describe`：参数 `model` 是**自由 string**（logic 校验，便于对 `semi_xaj` 演示 `calibratable:false`；只有 calibrate/simulate 用 enum）→
  `{action:"describe", model, calibratable, excludedReason, parameters:[{name,min,max}], hints}`；`calibratable:false` 时 `parameters: []` + hint 说明原因。
- `check` → `{action:"check", ready, imports:[{name, ok, optional}], missing:[...], hints}`。
  - `ready = 所有 optional:false 的项 ok`；`deap` 是 `optional:true`（缺失只影响 GA）。
  - 逐项探测 `hydromodel.models.model_dict`、`hydromodel.models.model_config`、`numba`、`spotpy`、`scipy`、`hydroutils`（事实 5c/14：不能只信 `check_dependencies()`，也不能走上层包）。
- 不落产物。

### 2.2 `hydro_calibrate`（率定，`isConcurrencySafe` 默认 false，见 §3.8）

- `action` 只有一个值 `calibrate` → **单 object 根 schema**（无 `oneOf`）。**v1 无 `status`**（后台轮询列 v2）。
- 参数：`model`(enum，只含 **10** 个可率定)、`algorithm`(enum 默认 `SCE_UA`)、`dataset`(必填)、`basinId`(单流域) / `basins`(**多流域数组，与 `basinId` 二选一**，见 §3.8)、`parallel`(多流域并行度 `"auto"`(默认)/`"off"`/整数)、`allowConcurrentCalls`(默认 false，允许 agent 级并发调用)、`trainPeriod`+`testPeriod`(必填，`[start,end]`)、`warmupLength`(默认 **365**)、`loss`(enum 默认 `NSE`)、`algorithmParams`(子对象)、`paramRangeFile`(可选，完整范围文件)、`paramRanges`(可选，**部分覆盖** `{参数名: [下限, 上限]}`，未列出的参数保持 `MODEL_PARAM_DICT` 默认值；与 `paramRangeFile` 同时给时逐项覆盖文件里的同名参数)、`basinArea`(可选；单位换算与 `dhf` 用)、`mainRiverLength`(可选；**仅 `dhf` 必填**，登记表不存这个量，缺则 `INVALID_INPUT`)、`qc`(bool 默认 true)、`force`/`reuse`。
- **warmup 语义（唯一口径，rev3 修正 rev2 的矛盾）**：
  - 上游是「从 period 里**切掉**头部 warmup 天」（`:174`）；
  - 插件改为**向前多取**：实际读取从 `trainPeriod[0] − warmupLength` 开始，因此 **`trainPeriod` 里的每一天都是有效训练数据**；
  - 时长校验因此只看 **`len(trainPeriod) ≥ MIN_TRAIN_DAYS(365)`**；同时要求实际取得的 warmup 天数 `≥ MIN_WARMUP_DAYS(30)`；若数据起点晚于 `trainPeriod[0] − warmupLength`，取可用天数并置 `warmupShortened:true` + warning（不足 30 天 → `INVALID_INPUT`）。
  - 返回体给 `warmupWindow:{requested,effective,shortened}` 与 `evalWindow:{start,end,days}`。
- 入口校验：`len(testPeriod) ≥ 30`（展期太短无统计意义）；`qobs` 常数/全零 → `INVALID_INPUT`；`qc:true` 先质检（§3.2）。
- 返回：
  ```json
  {"action":"calibrate","state":"done","model":"xaj","algorithm":"SCE_UA","basinId":"01052500",
   "bestParams":{"K":0.31,…},"bestParamsNormalized":{"K":0.62,…},"bestParamsRaw":{…},
   "objectiveValue":-0.87,"diverged":false,
   "metrics":{"NSE":0.80,"KGE":null,…},
   "warmupWindow":{"requested":365,"effective":365,"shortened":false},
   "evalWindow":{"start":"2010-01-01","end":"2014-12-31","days":1826},
   "artifactId":"camels_us/01052500/calibration/xaj-sce_ua-1a2b3c4d",
   "artifacts":[…],"reused":false,"warnings":[],"hints":[]}
  ```
  - `bestParams` = **物理值**（取 `best_params_denormalized`，事实 6）；`bestParamsNormalized` 是 [0,1]；`bestParamsRaw` 是上游原样嵌套（可选字段，可为 `null`）。
  - `metrics` 固定 9 键全集（`NSE/KGE/RMSE/Bias/ubRMSE/Corr/R2/FHV/FLV`），未请求的置 `null`（与 `diagnose.py:61` 一致）。
  - `objectiveValue` 非有限 → `null` + `diverged:true`（事实 16）。
- 产物类 `calibration`，槽位 `artifacts/<dataset>/<basin>/calibration/<model>-<algorithm>-<key8>/`：
  - `calibration.json`（上游结果键 + `warmup_window` + `eval_window` + `units`）
  - `calibration_config.yaml`（全量入参回显，可用于「率定→再评估」续接）
  - `simulated_series.csv`（验证期 `time,qsim,qobs`，可直接喂 `hydro_plot`/`hydro_diagnose`）
  - SCE-UA 采样数据库**写临时目录、用完 `shutil.rmtree`**，不进产物（事实 17）。

**参数范围的三种用法**（真机驱动，rev6）：

| 想做的事 | 怎么传 | 进复用键的东西 |
|---|---|---|
| 全用模型默认范围 | 都不传 | 无（老产物仍可命中） |
| 换一份完整范围文件 | `paramRangeFile` | 文件内容 sha256 |
| 只改几个参数，其余默认 | `paramRanges: {x1: [200, 800]}` | `paramRanges` 逐项值 |
| 文件 + 微调 | 两者同时给 | 两者都进键 |

两条实现约束（都是真机事故）：

1. **部分覆盖必须由插件合并**：上游 `read_model_param_dict(file, strict=True)` 要求
   `param_name` 与 `param_range` 完全对齐，少一个就抛 `ParamRangeConfigError`。所以
   Python 侧先用 `MODEL_PARAM_DICT` 补全、写出完整临时文件，再交给上游。
2. **`param_range_file` 必须真的进 `training_cfgs`**：上游
   `UnifiedCalibrator.__init__` 只从 `training_cfgs['param_range_file']` 读它
   （`unified_calibrate.py:179`），取不到就静默用默认范围。曾经我们只把文件用于事后
   「参数贴边」提示、没接进 config，于是**用户改的范围是一张废纸**——已修，并有
   `TC-15-52…55`（JS）与 `ParamRangeMergeTest`（Python，含"上游读合并文件后确实拿到新界"）守护。


### 2.3 `hydro_simulate`（模拟，`isConcurrencySafe:false`）

- `action` 只有一个值 `simulate` → **单 object 根 schema**。
- 参数：`model`(enum 10)、`dataset`+`basinId`(必填)、`period`(必填)、`warmupLength`(**默认 365**，rev3 修正「取模型默认值」——`gr*` 根本没有默认值)、`parameters`(对象，物理参数) 与 `fromCalibration`(artifactId) **二选一**、`unit`(enum `mm/d`|`m^3/s`，默认 `mm/d`；语义为「深度/时间步」)、`basinArea`(`unit==="m^3/s"` 时必填或从属性表取)、`force`/`reuse`。
- 参数语义（事实 3b/6b）：`parameters` 是物理值 → `normalized_params=False`；`fromCalibration` 读归一值 → 显式 `True`（**只走这一条并写测试**）。向量化按 `MODEL_PARAM_DICT[model].param_name` 顺序，禁 `sorted()`。
- 返回：`{action:"simulate", model, basinId, unit, qsim:[…]|null, summary:{min,max,mean,nValid}, artifactId, artifacts:[…], reused, warnings, hints}`。
  - `qsim` 仅当点数 ≤ `INLINE_ECHO_LIMIT`(200) 时给，否则 `null` + warning「逐点值读产物 CSV」（与 convert 同规则）。
- 产物类 `simulation`，槽位 `artifacts/<dataset>/<basin>/simulation/<model>-<key8>/`，载荷 `simulated.csv`（`time,qsim,qobs`）。

### 2.4 `hydro_evaluate`（评估，`isConcurrencySafe:false`）

- `action` 只有一个值 `evaluate` → **单 object 根 schema**。
- 参数：`fromCalibration`(artifactId，必填)、`period`(默认率定的 `testPeriod`；**不引入 `validPeriod`**)、`metrics`(enum 数组，默认 `[NSE,KGE,RMSE]`)、`dataset`+`basinId`(**条件必填**：优先取参数；未给则从 `fromCalibration` 的 `calibration_config.yaml` 恢复；恢复失败 → `INVALID_INPUT` 并说明缺什么)。
- 返回：`{action:"evaluate", model, basinId, period:{start,end,days}, metrics:{…9 键…}, nValid, nMissing, artifactId, warnings, hints}`。
- 内部：读 `calibration.json` 的 `best_params_denormalized` → 按 §3.1 物化该 period 的 `p_and_e`/`qobs` → 跑模型 → **`hydro_stat.stat_error_i`**（与 diagnose 同口径，事实 10）。
- 不落独立产物；`nValid/nMissing` 必须真实统计，不允许把缺测当 0。

## 3. 行为规则

### 3.1 数据通道：我供数据（路线 2，已拍板）

- 走已验收的数据层：`READER_ALIASES[reader] → cls(uri=绝对路径)`，读 `precipitation` / `potential_evapotranspiration` / `streamflow`。
- 变量名按 **标准化变量名**（与 `hydro_series` 一致：`streamflow`，不是 `flow`），并在 hint 里给出该数据集的可用变量清单。
- 输出 `p_and_e`（`[time,1,2]`：prcp、pet）+ `qobs`（`[time,1,1]`），三者单位字符串**一致**（§1.4 结论）。
- 边界：变量缺失 / 时段无交集 / 全缺测 / 量纲不对 → `INVALID_INPUT` / `UNIT_MISMATCH`（复用数据域错误码）。

### 3.2 质检前置（`qc:true` 默认）

- 复用 `hydro_qc` 的检测词表与阈值（`missing/constant/spike/sentinel/range/time`）；负值用 `range` + `minValue:0`，**不自造 `negative` 项**。
- 任一 `severity==="major"`（或 `qc:false` 时用户显式跳过）：
  - `qc:true` → `INVALID_INPUT`，hint 给**完整闭环**：`hydro_qc {action:"clean"}` → 用 `hydro_dataset create_template` + `register_local` 把清洗结果登记成数据集 → 重跑率定（不能只写「去 clean」——clean 产物是 CSV/artifactId，直接喂不进 calibrate，rev3 修正）。
  - `qc:false` → 继续，但 warning 明确「部分目标函数会静默掩盖缺测（事实 11）」，并记录 `qcSkipped:true`。

### 3.3 模型调用适配表

| 事项 | 做法 |
|---|---|
| 统一注入 `name=<model>` | 否则 `xaj_mz` 静默走 CSL（事实 1b） |
| `warmup_length` | gr 系列**无默认值**，必须显式传 |
| `normalized_params` | 显式 `True`/`False`，**绝不用 `"auto"`**（事实 3b） |
| 参数向量化 | 按 `param_name` 顺序 → `np.array([[v1,…]])`；禁 `sorted()`（事实 6b） |
| 关键字名 | `xaj`/`xaj_mz` 用 `params=`；`gr*`/`hymod`/`dhf`/`xaj_slw` 用 `parameters=`（事实 8，实测） |
| `param_config` | `inject_model_param_config`，否则每模型打一条 RuntimeWarning 回落默认（§1.6） |
| 返回值归一 | 多数返回 `(q, aux)` 取第一个元素；`xaj_slw` 不暴露 |
| `time_interval_hours` | 按数据集步长显式传（日值 24），不依赖默认（事实 7b） |
| `param_config` 注入 | `inject_model_param_config`，避免 `RuntimeWarning: Falling back to MODEL_PARAM_DICT defaults` |
| 模型清单 | 只有 10 个进入 enum（§1.3 事实 2/9） |
| `basin_area` | `dhf` 需要；缺 → `INVALID_INPUT`（不是单位问题，是模型算错） |

### 3.4 warmup 与时长校验（唯一口径）

| 量 | 定义 |
|---|---|
| `requestedWarmup` | 入参 `warmupLength`（默认 365） |
| `effectiveWarmup` | `min(requestedWarmup, 数据起点到 trainPeriod[0] 的天数)` |
| 校验 1 | `len(trainPeriod) ≥ 365`（因为 warmup 在 period 之外） |
| 校验 2 | `effectiveWarmup ≥ 30`，否则 `INVALID_INPUT` |
| 校验 3 | `len(testPeriod) ≥ 30` |
| 记录 | `warmupWindow{requested,effective,shortened}` 进返回体与 `calibration.json` |

### 3.5 率定循环与 SCE-UA

- 复用 `MODEL_DICT` / `MODEL_PARAM_DICT` / `resolve_loss_config` / `resolve_model_param_config` / `denormalize_parameter_dict` / `attach_parameter_contract`。
- 算法参数名与上游 `_calibrate_with_*` 一致；GA 缺 `deap` → `ENV_NOT_READY`（不崩）。
- **SCE-UA 约束**：`npg=2·n_param+1`、`npt=npg·ngs`，burn-in 先评估 `npt` 个个体、`rep` 用完即停 → 必须满足 **`(2·n_param+1)·ngs ≤ rep`**；否则退化为纯抽样（不报错）。xaj(15)：`ngs=20 → rep≥620`；gr4j(4)：`ngs=20 → rep≥180`。默认值按模型规模给，不照抄上游 1000/1000。
- 成本参考（存根测，非 numba 实测）：xaj 单次模拟 787 ms、gr4j 23 ms → xaj 1000 次 ≈ 13 分钟、gr4j ≈ 25 秒；真 numba 需重测。
- spotpy 会往 stdout 打进度 → 插件把 stdout 重定向到 stderr，信封 stdout 只留单行 JSON（事实 17）。

### 3.5a 指标偏低时的两条提示（rev4，真机驱动）

率定/模拟失败之外还有第三种情况：**跑通了但数字很难看**，用户没有任何线索。rev4 固定两条：

| 触发 | 提示 | 依据 |
|---|---|---|
| 指标 NSE < 0.3 | 两条并列原因：①模型族没有积雪模块；②喀斯特/大裂隙/强地下蓄水流域超出桶模型结构。并给判据「先拿一份已知不错的模拟序列用 hydro_diagnose 作对照」 | 01052500（frac_snow 0.35）率出 NSE 0.047；02202600（frac_snow 0.0005）0.505；02235200（喀斯特泉，Bias +0.52）上游原生 `open_dataset` 通路 objective 0.5026（= NSE −0.50），与插件一致 |
| 最佳参数贴在量程边界（距上限或下限 ≤ 量程 5%） | 「最佳参数贴在边界上：x1 到了上限 1200…通常说明该流域需要的调蓄能力超出模型可表达的范围」 | 02235200 上 gr4j 最优 `x1 1155/1200`、`x3 287/300`；对 1500 组随机参数扫全空间，全局最好 NSE 也只有 −3.83，说明不是优化器没找到，而是范围外才可能更好 |
| 验证期观测均值 / 训练期观测均值 ∉ [0.7, 1.3] | 「两个时期不是同一个气候态…指标偏低反映数据非平稳性」 | 02202600 训练期 0.742 mm/d、验证期 0.359 mm/d（48%），NSE 0.539 → 0.029 |

- 训练期观测均值写进 `calibration.json` 的 `trainObsMean`；`obsMean` 由 `op_simulate` 内部回传给 `op_evaluate` 用（不进输出 schema）。
- **`frac_snow` 读不到是常态**：CAMELS 的 reader 把静态变量收敛到 23 个标准名，`frac_snow` 不在其中（`read_attr_xrdataset` 直接 `ValueError: 'frac_snow' is not a recognized standard static variable`）。所以「积雪比例」这条只在**自制数据集把 frac_snow 写进 attributes.csv** 时生效，其余情况靠上面的 NSE 阈值兜底。
- **`objective_value` 的符号**：上游 SCE-UA 最小化的是「负的目标函数」，所以 NSE 场景下 `objective_value = −NSE`。真机上 02235200 的 `objective 0.4638` 对应 NSE **−0.4638**，不要读成「NSE 0.46」。原生通路对照（`/tmp/probe_native.py`）给出 `0.5026`，同样应读作 NSE −0.50 —— 两者一致，说明数据通道没有偏差，是模型结构在喀斯特流域的上限。
- 两条都只是 warning，绝不阻断。

### 3.5b 复用提示与观测负流量（rev5，真机驱动）

**复用提示**：复用只认「完全相同的输入」（§3.6 的 key）。差一个字段就重新率定是**设计选择**——训练期换一天，最优参数就不同，拿旧结果冒充会静默错。但用户看不到这件事，所以 rev5 补两条提示：

| 场景 | 提示 |
|---|---|
| 精确命中 | 「命中已有率定产物（artifactId），输入完全一致，跳过率定。想强制重算就传 force:true。」复用时过滤掉上一次的「已删除采样中间库」记录，避免误以为这次也跑了。 |
| 同数据集/流域/模型算法，但 key 不同 | 「库里已有一份同流域同模型的率定产物（artifactId），但**目标函数**不同，所以这次重新率定。」差异字段用中文名列出（数据集/流域/模型/算法/目标函数/预热天数/训练期/测试期/是否先质检/算法参数/参数范围文件/登记表版本）。 |

两条实现约束：①`meta.params` 里**没有 `dataset`**（数据集属于槽位路径），比较它必然「不同」→ 必须排除，否则给出假提示；②刚提交的产物会出现在 `list` 里 → 必须按 artifactId 排除「自己」。

**观测负流量**：真机发现 CAMELS `02235200` 1981–2004 期 809 个负值**全部精确等于 `-28.288483`**（`01013500` 也出现同一个值 92 次）——这是数据集的**缺测填充值**，不是真实流量；它占 9.2%，把均值拉到 -1.09，率定被旧守卫整体拒绝。

rev5 的处理顺序：

1. **先在原始单位上识别填充值**：负值里出现次数最多、且次数 ≥ `max(5, 0.5%·n)`、且值 ≤ -10 的常数 → 置 `NaN` + warning。量级条件不可省（连续 5 天 -0.2 是真实负流量的常见形态）。
2. **必须在单位折算之前做**：同一个 -28.2885 m³/s 折算成径流深后是 -8.21，按折算后的量级判定就会漏检（真机踩过）。
3. 清洗后仍有负值：均值 ≤0 或占比 >20% → `INVALID_INPUT`，`details` 给 `negativeCount/negativeShare/meanFlow`，hint 指明两条路（`hydro_qc {action:"check"}` / `hydro_inspect` 核查；确认真实负流量则传 `allowNegativeFlow:true`，负值按 0 处理）。小比例负值只 warning。
4. `allowNegativeFlow` 是 `hydro_calibrate` / `hydro_simulate` 的显式开关，默认 false。

### 3.8 多流域批量率定与并行度（rev6，真机实测驱动）

**为什么要有两条路**：单流域路径保持不变（返回体逐字段与 rev5 一致），批量是纯增量——
老产物、老测试、老用法都不动，出问题时把 `basins` 改回 `basinId` 就退回原状。

**三种调用方式**（从安全到激进）：

| 方式 | 怎么传 | 行为 |
| --- | --- | --- |
| 单流域（原路径） | `basinId:"01013500"` | 与 rev5 完全一致，一次 Python 进程 |
| 多流域并行（默认） | `basins:["a","b","c"]` | 一次调用内开 `workers` 个进程，逐流域入库 |
| 多流域串行（回退） | `basins:[…], parallel:"off"` | 逐个跑，任意时刻只有一个进程 |
| 显式并行度 | `basins:[…], parallel:4` | 开 4 个进程（1–32） |
| agent 级并发（兜底） | 各自调用 + `allowConcurrentCalls:true` | DSH 允许同一轮并发多次调用本工具 |

**并行度规则**（`resolveWorkers()`，纯函数、可单测）：

```
workers = max(1, min(流域数, 核数-1, floor((可用内存-2GB)/512MB), 8))
```

- `核数-1`：留一个核给 DSH 宿主（真机 15 核 → 14）。
- `512MB/进程`：实测单次率定峰值 RSS **424MB**（gr4j，10 年日值）；48GB 机器上内存不是瓶颈，但小机器会先撞内存。
- `上限 8`：实测 8 并发仍有 5.5× 加速，但单次 CPU 时间从 14.9s 涨到 21.2s（+43%，发热/内存带宽）；
  实测 5 流域：串行 **20s** → auto（`workers:5`）**5s**，**结果逐字段完全相同**（含 bestParams 与 9 项指标）——
  并行不改变数值，只改变墙钟。
- 宿主未提供核数/内存时退回 `workers=1`（宁可慢，不要算错）。

**失败隔离**：某个流域失败（流域不存在、全是负值、数据太短、模型不适用）**不影响其它流域**。
逐条返回 `items[].ok=false` + `items[].error:{code,message}`，整体 `state` 取 `done`/`partial`/`failed`，
顶层给一条汇总 warning。这里刻意不做「一个失败就整批回滚」：率定是长任务，丢掉 9 个成功结果去报 1 个失败是反的。

**参数冲突**：`basinId` 与 `basins` 同时给是错误（不是合并）——用户很容易以为会追加，
结果少了/多了流域比起一个明确的报错难查得多。

**SCE-UA 预算"合法≠够用"**（真机踩到，`speuBudgetWarning`）：`rep=200/ngs=10/kstop=5` 满足
`(2n+1)·ngs ≤ rep`，但只够跑 2 轮，上游返回的其实是"初始种群里最好的那个"——两个完全不同的流域
（`02152100` 与 `02464000`）返回了**一模一样**的四参数（同种子 → 同初始种群）。现在：
- `speuBudgetWarning` 在 `轮数 < 3` 时给 warning（说明轮数、每轮评估数、建议 `rep`）；
- `defaultAlgorithmParams` 的默认 `rep` 改为 `min(5000, max(1000, 3×每轮))`（gr4j 1000、xaj 1860），
  不再只满足"能跑一轮"。
- 实测对照（`02464000`，5 年训练）：`rep=200` → NSE 0.3257（与另一流域同参数）；
  `rep=1000` → 0.5564；`rep=3000` → 0.6298。

### 3.9 率定档位：fast / precise / custom（rev8：按模型调用次数）

**为什么不用「跑 30 分钟」定档位**：同一份 `rep` 在不同机器上墙钟差好几倍，同一条流域
5 年与 20 年的单次模拟也差 6 倍。用时间当预算，等于让"机器快慢"和"数据长短"决定
优化究竟走了几步——结果不可复现，也没法在流域之间比较。所以预算单位改成**模型调用次数**
（NOFC，number of objective function calls）。

**这不是权宜之计，是算法与文献的既有口径**：

- SCE-UA 的停止条件本来就包含「评估次数上限」：每轮（洗牌）消耗 `(2n+1)×ngs` 次评估，
  停止于「连续 `kstop` 轮相对改进 < `peps`」或达到次数上限（Duan et al. 1992/1994；
  停止准则归纳见 Madsen & Kristensen 2003）。
- 算法比较研究普遍以 NOFC 为预算单位：Ersoy et al. 2025（Earth Science Informatics 18:2）
  用 500/1000/2500/… 档位横比 14 种算法 × 7 个概念模型，并引用 Piotrowski et al. 2019
  的结论——评估次数超过一定量后收益递减、验证期甚至略退化。
- `10³–10⁴` 次是公认的"有限预算"带：DDS（Tolson & Shoemaker 2007, WRR）明确为
  「模型实际上算不起 1 万次以上」的场景而设计，测试区间 1000–10000 次。
- 可直接对照的社区默认：SPOTPY 官方 SCE-UA 教程对 5 参数的 HYMOD 用
  `rep=5000, ngs=7, kstop=3, peps=0.1`。

**换算公式**（`model_run.py` 的 `_complex_count` / `_plan_algorithm`）：

```
每轮评估数 perLoop = (2n+1) × ngs,   ngs = max(2, min(n+1, 4))
预算      budget   = clamp(loops × perLoop, min_evals, max_evals)
预计墙钟  predictedSeconds = budget × t_eval      # 只用于预告，不参与判决
```

| 档 | 轮数 `loops` | 下限 | 上限 | `kstop/peps` | 实际预算（n=4 / n=15） |
|---|---|---|---|---|---|
| `fast`（默认） | 50 | 1000 | 20000 | 4 / 0.2 | 1800 / 6200 次 |
| `precise` | 200 | 2000 | 100000 | 10 / 0.05 | 7200 / 24800 次 |
| `custom` | 不换算 | — | — | 用户给的 | `algorithmParams` 原样下发 |

- 为什么用「轮」作中间量：轮是算法意义上的单位（一次洗牌 = 一次全局信息交换），
  参数维数一变不用重调常数；`kstop/peps` 本来就按轮计。次数则随维数自然缩放——
  高维模型每轮本来就贵，不该再给同样的次数上限。
- `fast` 取 50 轮而不是 30 轮：文献里 SCE-UA 在 5 参数模型上常用 5000 次（≈65 轮），
  30 轮偏省；50 轮 + `peps=0.2` 在实测里拿到 99.7% 的质量且评估数少 23%（见下）。
- **主停法是收敛判据**，次数上限是保险：实测把 `rep` 从 4800 加到 9600，墙钟几乎不变
  （20.2s → 20.5s），说明算法在 ~4800 次时已被 `kstop/peps` 自己停住。
  外层超时只是第三道保护，且由 `budget × t_eval` **派生**出来，不是反过来推预算。
- `ngs = max(2, min(n+1, 4))` **不是"最优值"，是固定策略**：ngs 属于搜索设计，
  取大则每轮评估多、洗牌次数少。取 4 让 15 参数模型每轮 31×4=124 次，
  而不是 31×20=620 次把预算烧在一轮上。想改就显式 `preset:'custom' + algorithmParams.ngs`。

**如实报账**（返回体 `evaluationBudget`；注意 `predictedSeconds` 只覆盖模型求值本身，
不含读数据、进程启动与产物落盘，别当总墙钟）：`preset` / `loops` / `perLoop` /
`plannedEvaluations` / `evalSeconds` / `predictedSeconds` / `evaluations`（真实调用次数）/
`converged` / `algorithmParams`（实际下发的那套）。评估次数由 `_count_model_calls()` 统计——
三条算法路径最终都落在 `UnifiedCalibrator.simulate`（`:298`），给该方法套一层计数即可，
比数 spotpy 的中间 CSV 更可靠（GA/scipy 不写中间文件）。

**为什么次数比分钟有用**：它是机器无关的「这个流域 + 这个模型有多难」的度量；
乘上 `evalSeconds` 才是本机要等多久。所以同一个流域第二次率定可以直接用历史
`evaluations × evalSeconds` 预估，而不是凭经验猜。

**实测（gr4j、5 年训练、`02464000`）**：

| 档位 | `rep` | 真实评估 | 收敛 | NSE | 墙钟 |
|---|---|---|---|---|---|
| fast（`kstop=4, peps=0.2`） | 1800（预算上限内） | 642 | 是 | 0.6284 | 8.6 s |
| precise（`kstop=10, peps=0.05`） | 7200（预算上限内） | 839 | 是 | 0.6306 | 10.7 s |

同一预算下 `ngs` 的取法（`rep=1800` 固定，单个流域）：`ngs=2 → 0.6254/5.1s`、
`3 → 0.6162/5.8s`、`5 → 0.6233/9.4s`、`10 → 0.6171/13.9s`、`20 → 0.5937/15.5s`——
小 ngs 更快且不更差，但**只在一个流域上测过**，只当策略依据、不当普遍结论。

`preset` 进 content-key：`fast` 与 `precise` 的产物互不复用（否则会拿低预算结果冒充高预算结果）。

### 3.6 产物与 content-key

- content-key（决定 `reused`，rev3 新增，缺它会「换了 loss 还命中旧结果」）：
  ```
  key = sha256(canonicalJson({
    dataset, basinId, model, algorithm,
    algorithmParams(键排序后), loss, warmupLength,
    trainPeriod, testPeriod, qc,
    paramRangeFileSha256|paramsProvidedSha256,
    datasetRecordUpdatedAt
  }))
  ```
- `force:true` 跳过复用并覆盖同 key 目录；`reuse:false` 只读不写。
- 产物类（`src/artifacts/classes.js`，需注册并同步该文件 `:31-39` 的注释）：

| 类 | mirror | ttlDays | keepPerKey | 说明 |
|---|---|---|---|---|
| `calibration` | false | null（永久） | 1 | 用户「率定结果保留」；同 key 覆盖 |
| `simulation` | false | 30 | 3 | 中间产物，可被 plot/diagnose 引用 |

- 存储只用一套：artifacts 库（`dataset/basin/class/kind-key8`）。`src/config.normalize.js` 已有的 `calibrateDir` **不用于产物**；`docs/ARCHITECTURE.md:129/144/154-162` 里「静态仓库 `calibrate/` + run-id」是旧设想，rev3 明确废弃并同步改文档。

### 3.7 环境：装进现有 venv + 瘦身 + **可选能力**（rev3 改硬门禁为可选）

| 包 | 是否必需 | 依据 |
|---|---|---|
| `hydromodel==0.4.0` | 必需 | 本身 |
| `spotpy` | **必需** | `model_dict.py:15` 模块级导入 |
| `numba`(+`llvmlite`) | **必需** | `models/__init__.py:13-16` 无条件导入 `dhf` 与 `SMS_3/LAG_3/MSK/SMS3_LAG3_Pipeline`，它们模块级 `from numba import jit` |
| `deap` | 可选（仅 GA） | `unified_calibrate.py:29-35` try/except；**不进锁文件**，这样 TC-15-16 的「缺 deap」分支才测得到 |
| `pyarrow`/`scikit-learn`/`bmipy`/`rich`/`muskingumcunge`/`ipykernel`/`pytest*` | **不装** | 实测 import 闭包中全部缺席 |

- 体积（**已装实测**，§1.6）：486MB → **585MB（+99MB）**；构成 llvmlite 130MB / spotpy 22MB / numba 10MB / hydromodel 1MB。目标 **≤ 620MB**（旧写「433MB 基线 / ≤540MB」是纸面推算，与真实 venv 不符，已按实测更正）。
- 安装（实测可用版本，**必须带 pin**：`--no-deps` 时 pip/uv 不会替你解 llvmlite 与 numba 的配对关系）：
  ```bash
  uv pip install --python <venv>/bin/python --no-deps \
    hydromodel==0.4.0 numba==0.68.1 llvmlite==0.50.0 spotpy==1.6.7
  # 不要裸装 hydromodel —— 会拉 pyarrow/sklearn/rich/bmipy/muskingumcunge
  ```
  `numba==0.68.1` ↔ `llvmlite>=0.50.0dev0,<0.51` ↔ `numpy<2.6`（本项目 numpy 2.5.5 正好在窗口内）；`spotpy` 只要 `numpy>=2.0`。
- prune 只能删 `numba/tests`、`llvmlite/tests`；**`spotpy/examples` 必须保留**（`spotpy/__init__.py:44` 顶层 `from . import examples`，删了 import 就废，实测）。
- **不把 `hydromodel` 加进 `REQUIRED_IMPORTS`**（rev3 修正）：否则所有存量用户 venv 会被判损坏、触发 +100MB 重装。改为**可选能力**：`probeCapabilities` 增加 `calibrate:true/false`；缺则**跳过注册 4 个工具**、`hydro_model check` 报 `ready:false`、`hydro_workspace status` 给一条「率定能力未安装」提示（先例：cartopy 缺失时 map 图种被移除）。
- 锁文件：`numba`/`llvmlite` 目前在 `test/unit/lock-sync.test.mjs:67-82` 的 **banned** 名单里，必须移除并加注释说明唯一理由；同步更新 `src/env/lock.js:10-13` 注释；`node scripts/sync-lock.mjs` 重新生成。

## 4. 错误与失败码

| 场景 | 码 | 附注 |
|---|---|---|
| 模型不可率定 / 不存在 | `INVALID_INPUT` | `details.available` 给清单；`excludedReason` 说明原因 |
| `dataset`/`basinId`/period 缺失或非法 | `INVALID_INPUT` | 条件必填在 logic 层 |
| 训练期/展期太短、warmup 不足 | `INVALID_INPUT` | 消息含实际天数与缺口 |
| `qobs` 常数 / 全零 | `INVALID_INPUT` | 说明「目标函数会变 inf」 |
| 质检不过 | `INVALID_INPUT` | hint 给 clean → 登记 → 重跑的完整链 |
| 单位跨族 / 缺 area 无法换算 | `UNIT_MISMATCH` / `INVALID_INPUT` | hint 指路 `hydro_convert` |
| `paramRangeFile` 非法（min>max、键不匹配） | `INVALID_INPUT` | 带上游原文与 `ParamRangeConfigError` |
| 率定依赖缺失（numba/spotpy） | `ENV_NOT_READY` | `details.missing` |
| GA 但缺 deap | `ENV_NOT_READY` | hint「只影响 GA，SCE_UA 可用」 |
| 超时（默认 30 分钟） | `TIMEOUT` | 提示减小 `rep`/`ngs` 或缩短训练期 |
| 上游模型抛异常 | `UPSTREAM_ERROR` | 保留 traceback 摘要，`retryable:false` |
| `objectiveValue` 非有限 | 不报错 | `objectiveValue:null` + `diverged:true` |
| `fromCalibration` 产物不存在/被 prune | `INVALID_INPUT` | hint 重跑率定（simulation 30 天会被清） |

## 5. 配置项与接线

### 5.1 新增配置（`src/config.js` + `src/config.normalize.js` + `prune.js` 生效链路）

| 键 | 默认 | 说明 |
|---|---|---|
| `calibrateTimeoutMs` | `1_800_000`（30 分钟） | 率定子进程超时 |
| `retentionCalibrationDays` | `null`（永久） | → `retention.calibration` |
| `retentionSimulationDays` | `30` | → `retention.simulation` |

必须同时改 `src/config.normalize.js` 的 `retention` 对象与 `src/artifacts/prune.js` 的「产物类 → 天数」映射，只加 config 键不生效。

### 5.2 接线清单

- `src/packages/hydromodel/`（新能力域）；`src/index.js` `PACKAGE_REGISTRARS` 加 `hydromodel`；`DEFAULT_ENABLED_PACKAGES` 加 `hydromodel`。
- `src/artifacts/classes.js` 注册 `calibration`/`simulation` 并改 `:31-39` 注释。
- `test/tool-schema-dsl.test.mjs` `DEFINITION_FACTORIES` 加 4 个工具（并满足「漏登记」守卫）。
- `src/data/onboarding.js` 的 `GUIDE_INTENTS` 加「率定」意图（`workspace.logic.js:861-866` 只做 map，数据源在 onboarding）；**`ASK_USER_CATEGORIES` 保持 4 类不扩**（`test/unit/onboarding.test.mjs:40` 有 `length===4` 硬断言，注释写明「四类不要随意扩张」）；模型/算法的不确定性放进 guide 的 `hints` 而非 askUser 类目。
- `hydro_workspace {action:"status"}` 的 dataLayer 增加「率定能力」项。
- 测试硬断言同步：`test/unit/workspace.schema.test.mjs`（tools 9→13）、`test/unit/tool-guidance.test.mjs`（FACTORIES 9→13、用例名）、`test/tree.test.mjs`（包目录清单）、`test/unit/onboarding.test.mjs`（guide 工具数）。
- 元数据/文档：`locale/{en,zh}.json` 的 `meta.description`（现写「约 420 MB」且不含率定）、`docs/DETAIL.zh.md`「9 个水文工具」、`docs/ARCHITECTURE.md:60/227/129/144/154-162`、`package.json` description/keywords、`PLAN.md` P11 状态。

## 6. 验收用例（TC）

| id | 用例 | 期望 |
|---|---|---|
| TC-15-01 | `hydro_model list` | 14 个模型、**10 个 `calibratable:true`**、4 个 false 且 `excludedReason` 分别正确；3 个算法；6 个 loss 带 `maximize` |
| TC-15-02 | `describe {model:"xaj"}` | 15 个参数 + [min,max] |
| TC-15-03 | `describe {model:"不存在"}` | `INVALID_INPUT` + 可用清单 |
| TC-15-04 | `describe {model:"semi_xaj"}` | `calibratable:false` + `excludedReason:"no-param-range"`（**不得**因 `available:true` 放行） |
| TC-15-05 | `describe {model:"xaj_slw"}` | `calibratable:false` + `excludedReason:"output-unit-m3s"` |
| TC-15-06 | `check` 缺 numba | `ready:false` + `imports` 里 `numba.ok:false`，`missing` 含 `numba` |
| TC-15-07 | `check` 缺 deap | `ready:true` + `deap.optional:true` + warning |
| TC-15-08 | calibrate 缺 `dataset`/`basinId`/period | `INVALID_INPUT` |
| TC-15-09 | `len(trainPeriod)==364` | `INVALID_INPUT`，消息含实际天数 |
| TC-15-10 | 数据起点晚于 warmup 窗口 | `effectiveWarmup` 变小 + `warmupShortened:true` + warning |
| TC-15-11 | 数据只覆盖 20 天前置 | `INVALID_INPUT`（`effectiveWarmup<30`） |
| TC-15-12 | `qobs` 全常数 | `INVALID_INPUT`（不进率定） |
| TC-15-13 | `qc:true` 且含缺测 | `INVALID_INPUT` + hint 同时含 `hydro_qc` 与 `register_local`（两步闭环） |
| TC-15-14 | `qc:false` | 继续 + `qcSkipped:true` + warning 说明目标函数差异 |
| TC-15-15 | `loss:"NSE"` | 下发 `resolved_obj_func:"neg_nashsutcliffe"`，`maximize:true` |
| TC-15-16 | `algorithm:"GA"` 缺 deap | `ENV_NOT_READY`，不崩 |
| TC-15-17 | `paramRangeFile` min>max | `INVALID_INPUT` + 上游原文 |
| TC-15-18 | SCE-UA `(2n+1)·ngs > rep` | `INVALID_INPUT`（不静默退化） |
| TC-15-19 | simulate 传物理 `parameters` | 模型收到 `normalized_params=False`、`name`、`warmup_length`、`time_interval_hours` |
| TC-15-20 | simulate `{fromCalibration}` | 参数按 `param_name` 顺序向量化，结果与率定期验证序列一致 |
| TC-15-21 | simulate `unit:"m^3/s"` 无 area | `INVALID_INPUT` |
| TC-15-22 | 非日步长（`1h`）数据集 | `time_interval_hours:1`，单位两侧一致（不走上游换算分支） |
| TC-15-23 | evaluate 不给 `dataset` | 从 `calibration_config.yaml` 恢复；恢复失败 → `INVALID_INPUT` |
| TC-15-24 | evaluate 指标 | 与 `hydro_diagnose` 同口径（`stat_error_i`），`nValid/nMissing` 真实 |
| TC-15-25 | 同参数重跑 | `reused:true`，不重新率定 |
| TC-15-26 | **只改 `loss`** 重跑 | `reused:false`（content-key 含 loss） |
| TC-15-27 | `force:true` | 重算并覆盖同 key 目录 |
| TC-15-28 | 4 个工具 schema | 全过 DSH 值 schema DSL；单 action 工具用 object 根（无 `oneOf`） |
| TC-15-29 | 装完 import 电池 | `from hydromodel.models.model_dict import MODEL_DICT` → 14；不触发 pyarrow/sklearn/bmipy/rich |
| TC-15-30 | `pip list --format=freeze` | **不含** `pyarrow`/`scikit-learn`/`bmipy`/`rich`/`muskingumcunge`/`ipykernel`/`pytest` |
| TC-15-31 | venv 体积 | `du -sh` ≤ 540MB（基线 433MB + 100MB 余量） |
| TC-15-32 | 缺 hydromodel 的存量环境 | 4 个工具不注册、`hydro_model check` `ready:false`、`hydro_workspace status` 提示；**不判环境损坏** |
| TC-15-46 | 复用命中时输出含「跳过率定」与 force 提示，且不起子进程 | JS 单测 |
| TC-15-47 | 近似但不等的旧产物 → 提示「目标函数不同」并重新率定，不念未变字段 | JS 单测 |
| TC-15-48 | `allowNegativeFlow` 透传（不传时不下发） | JS 单测 |
| TC-15-49 | 近似提示不把自己当近似产物、不报「数据集不同」 | JS 单测 |
| TC-15-50 | 重复的负常数被识别为填充值（≥5 次、≤-10、且发生在单位折算前） | Python 单测 |
| TC-15-51 | 负值占比 >20% 且未开 allowNegativeFlow → INVALID_INPUT 且 details 含三项统计 | Python 单测 |
| TC-15-33 | loss 配置形状 | 下发 `{"type":"time_series","obj_func":"NSE"}`；断言上游解析出 `neg_nashsutcliffe`（**不是** 静默回落 RMSE——传 `{"name":"NSE"}` 会回落，事实 4c） |
| TC-15-34 | `model:"dhf"` 缺 `mainRiverLength` | `INVALID_INPUT`，消息含 `main_river_length`（事实 9b） |
| TC-15-57 | `resolveWorkers` 五种输入（流域数/核数/内存/上限/串行回退） | JS 单测 |
| TC-15-58 | `basinId`+`basins` 冲突、空数组、空串、超 32、非法 `parallel` 全部拦住 | JS 单测 |
| TC-15-59 | 批量：逐流域入库、结果按输入顺序、`summary` 计数正确 | JS 单测 |
| TC-15-60 | 批量：单流域失败不影响其它，`state:partial` 且 `items[].error` 如实 | JS 单测 |
| TC-15-61 | `parallel:"off"` 串行（并发峰值恒为 1） | JS 单测 |
| TC-15-62 | auto 真的并行且并发度不超过 `workers` | JS 单测 |
| TC-15-63 | 单流域路径返回体与 rev5 完全一致（无 `mode`） | JS 单测 |
| TC-15-64 | batch 输出（成功项 + 失败项 + summary）通过真实 schema | JS 单测 |
| TC-15-65 | 预算只够 <3 轮时给 `speuBudgetWarning`；默认预算不触发 | JS 单测 |
| TC-15-66 | 批量是「谁空谁上」的动态调度，不是整批等最慢的那个 | JS 单测 |
| TC-15-67 | 不给 preset 时默认 fast，且不下发 `algorithmParams`（由 Python 换算） | JS 单测 |
| TC-15-68 | 只给 `algorithmParams` 不给 preset → 按 custom 处理（用户参数不被档位覆盖） | JS 单测 |
| TC-15-69 | `preset:"custom"` 但没给 `algorithmParams` → INVALID_INPUT 且不起子进程 | JS 单测 |
| TC-15-70 | 未知 preset → INVALID_INPUT | JS 单测 |
| TC-15-71 | `preset` 进复用键：fast 与 precise 的产物互不命中 | JS 单测 |
| TC-15-72 | `evaluationBudget` 在单流域与批量两个分支都透传 | JS 单测 |
| TC-15-73 | 带 `evaluationBudget` 的单流域输出通过真实 schema | JS 单测 |
| TC-15-74 | 老产物没有档位账本时 `preset`/`evaluationBudget` 为 null 仍合 schema | JS 单测 |
| TC-15-75 | 档位预算按轮数换算：gr4j 50 轮 = 1800 次、xaj 50 轮 = 6200 次；precise 分别为 7200 / 24800；低维被下限夹到 1000、高维被上限夹到 100000 | Python 单测 |
| TC-15-76 | `predictedSeconds = plannedEvaluations × evalSeconds`；量不出单次耗时时为 null（预算不变） | Python 单测 |
| TC-15-75 | `_complex_count` = max(2, min(n+1,4))；fast 按 `t_eval` 换算、慢模型被时间截住、precise 封顶 10 万、GA/scipy 各自折算、custom 原样、`t_eval=0` 回落上限 | Python 单测 |
| TC-15-35 | 模 型关键字名 | `xaj` 收到 `params=`、`gr4j` 收到 `parameters=`（同一个适配表分派，事实 8） |

## 7. 未决问题

1. **`warmup` 向前多取的实现位置**：是在数据物化层多读 `warmupLength` 天（推荐），还是在模型调用层把 `warmup_length` 传 0 并自己切分？前者改动小，但要确认 `p_and_e` 与 `qobs` 同步多读、且 `evalWindow` 不被污染。
2. **`basinArea` 来源**：登记表 `area` vs 属性表实时读；`dhf` 还可能需要 `main_river_length`（当前登记表不存）。
3. ~~**多流域**~~：rev6 已实现（§3.8）——插件层按 basin 分组并行调用，上游仍是逐 basin 串行；content-key 天然按 basin 分槽。上游自带的跨 basin 合并率定仍未使用（`calibrate()` 对多 basin 也是逐条跑）。
4. **import 税**：每次调用 1.29s（存根测）；`simulate` 单次 xaj 0.787s，import 开销 4–5 倍。是否上常驻 worker 留待真机体感决定。
5. **`stat_error_i` 与上游 `stat_error` 的数值差异**：需要一条对齐测试量化（尤其 FHV/FLV），若差异不可忽略则改用它并在 diagnose 同步。
6. **真机验收脚本**：xaj/gr4j 在 CAMELS `01052500` 上跑多久、`rep` 取多少——等装完环境先做单次计时（用户启动）。

## 8. 实施顺序

1. 本 spec rev3 → 两路审阅（已用 reviewer-hm-a/b）→ `approved`。
2. 环境瘦身安装 + `du -sh` 实测 + 锁文件定版（**等用户点头**）。
3. `hydro_model`（零数据依赖）→ TDD → 审阅。
4. `hydro_calibrate`：数据物化（含单位契约）+ 质检前置 + 适配表 + 率定循环 + `calibration` 产物。
5. `hydro_simulate` + `hydro_evaluate`。
6. 独立审阅 + 边界破坏 → 真机率定验收（CAMELS `01052500`，xaj + gr4j）→ 交用户审阅。
   **真机验收由用户启动**（2026-12-04 明确要求）。