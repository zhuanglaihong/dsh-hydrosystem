# 数据工具接口详表（hydro_dataset / hydro_catalog / hydro_series）

> 本文是三个数据工具的完整参数表。工具描述（给 agent 看的那段话）会从这里精简。
> **`hydro_catalog` 只读、不落产物**（返回元数据本身）；**`hydro_series` 落产物库**
> （`$DSH_HOME/hydrosystem/artifacts/<dataset>/<basin>/series/`），产物可被
> `hydro_inspect`/`diagnose`/`plot`/`convert` 直接食用。
>
> 上游接口对应：`docs/UPSTREAM-API.md`。

---

## 1. hydro_dataset —— 数据集管理

**一句话**：登记、查看、移除数据集的注册信息。数据本身不动。

### 1.1 register_local（登记一个数据集）

三种子模式，由 `action` 参数决定：

#### A. 登记已有本地目录

```yaml
action: "register_local"
id: string              # 数据集唯一标识（公开的用上游 id，自制的自己起名）
path: string            # 数据目录的绝对路径（不复制，只记录）
reader: string          # reader 别名（selfmade / longterm / floodevent / station 等）
                        #   公开数据集自动推断，不用填
timeUnit: string        # 可选：1h / 3h / 1D / 8D / 1M
                        #   自制/长序列必填；公开自动读上游 registry
```

- 如果是公开数据（如 `camels_us`），`reader` 和 `timeUnit` 从上游 `_DEFAULT_REGISTRY` 自动填，只需给 `id` + `path`。
- 如果是自制数据，需要显式给 `reader` + `timeUnit`。
- `path` 指向数据实际位置，**不复制**。登记表记录 `uri` 就是这个路径。

#### B. 下载公开数据集

```yaml
action: "download"
dataset: string         # 上游数据集 id；首版只支持 caravan
confirm: boolean         # 必须显式 true，否则只返回体积与 requiresUserConsent
```

- 首版只自动下载 `caravan`（**≈11.7 GiB**，见下方体积表）。`camels_us` 等会返回 `INVALID_INPUT` 并提示用
  aqua-fetch 在外部下载后 `register_local` 登记（体积 10–20 GB，且各有许可约束）。

- **下载前必须经用户确认**；**超过 1 GiB 必须把体积与预计耗时原样告诉用户**。
- 下载目标：`$DSH_HOME/hydrosystem/dataset/<数据集名>/`。
- 下载完成后自动调 `register_local` 登记。

#### 数据集体积表（实测，不是估算）

| 数据集 | 体积 | 说明 |
|---|---|---|
| `caravan`（本插件首版下载的就是它） | **11.7 GiB**（12,515,557,400 B） | `hydrodataset 0.3.0` 固定下载 Zenodo record `7944025` 的 `Caravan.zip`（v0.3）；2026-12-03 用 Zenodo API 实测 |
| Caravan 1.6（上游尚未接入） | netCDF 24.78 GB / CSV 28.95 GB | 同一个数据集的官方最新版，供对照 |
| `camels_us` | 10–20 GB | 上游文档给的量级；本机官方包 72 GB（含未压缩的中间产物） |
| `lamah_ce` | 10–20 GB | 同上 |
| `camels_aus` / `camels_br` | 1–5 GB | 同上 |
| `camels_cl` / `camels_col` | < 1 GB | 同上 |
| `hysets` | 30 GB+ | 同上 |

**规则**：超过 1 GiB 的下载，插件返回体里 `largeDownload: true`，提示语要求把「体积 + 预计耗时」原样告诉用户；
按 10 MB/s 估算，11.7 GiB 约 20 分钟起（真实耗时取决于网络）。

#### C. 生成自制数据模板骨架

```yaml
action: "create_template"
path: string            # 生成位置（绝对路径）
timeUnit: string        # 1h / 3h / 1D / 8D / 1M
basins: string[]        # 可选：预创建的 basin_id 列表
variables: string[]     # 可选：预创建的变量名列
```

- 生成标准目录树 + `attributes/attributes.csv` 表头 + 空 `timeseries/<unit>/` +
  `timeseries/<unit>_units_info.json`（**必须**，缺了上游读不出来；默认 `{"flow": "<步长对应单位>"}`）。
- `basins` 里的 id 只能用字母、数字、下划线（含 `-` 会被上游缓存正则漏掉 → 静默读成空数据集）。
- 用户往里填数据后，用 `register_local` 登记，用 `hydro_inspect` 校验。

### 1.2 list（列出所有已登记数据集）

```yaml
# 无必填参数
kind: string            # 可选过滤：public / selfmade / station / event / …
```

返回每条的：id、kind、reader、timeUnits、ready、path、hints（ready 为 false 时说明缺什么）。

`ready` 是**调用时现算**的（目录、attributes 表头、units info、列名、每个 basin 的 CSV），
不是登记那一刻的快照——目录被删掉的数据集会立刻显示为未就绪。

`ready:false` 时 `missing` **一次列出全部缺件**（units info + 每个缺 CSV 的 basin），
不会"补一处又冒一处"。若直接拿未就绪数据集去读，`hydro_series` 也会在构造上游 reader 前
先报 `数据集目录还没就绪：缺少 …`（并给出 `create_template` 的补救路径），
而不是上游那句没有信息量的 `StopIteration:`。

### 1.3 status（查看某个数据集的就绪状态）

```yaml
id: string              # 必填
```

返回：id、ready（bool）、basinCount、timeRange、variables（含原始单位）、path、缺失项列表、
`supportedActions`（`{catalog, series}`：这个数据源能调哪些动作，是"选择题"的选项来源）。

不要靠"调一次看报错"来发现某个动作不可用——先看 `supportedActions`；不确定该用哪个工具时先看
`hydro_workspace({action:'guide'})`。

### 1.4 remove（移除登记）

```yaml
id: string              # 必填
```

- 只删登记表条目，**不动数据文件**。

---

## 2. hydro_catalog —— 元数据查询

**一句话**：查某个数据集里有什么（流域/站点 ID、静态属性、面积、雨量）。

所有 action 第一个参数都是 `dataset`（数据集 id）。

### 2.1 object_ids（列出流域/站点 ID）

```yaml
dataset: string         # 必填
limit: number           # 可选，默认全部（数据集可能上百个站点，给 agent 截断）
```

返回：basin_id 列表 + 总数。

### 2.2 attributes（读取静态属性）

```yaml
dataset: string         # 必填
variables: string[]     # **必填**，要读的属性列（如 ["area","p_mean"]）
gageIds: string[]       # 可选，省略 = 全部对象（插件会先物化 id 列表）
```

返回：每个对象的属性值 + `units`（来自上游 attrs）。

`variables` 必填的理由：属性表列数因数据集而异（CAMELS 8 列、自制数据 2 列），
"默认全部"会让 agent 拿到一堆它没要的列。未知列会在读之前就被拒并列出可用列名。

**不落产物**：catalog 七个 action 全部只读，返回体里没有 `artifactId`。

### 2.3 area（读取流域面积）

```yaml
dataset: string         # 必填
gageIds: string[]      # 可选，默认全部
```

返回：每个流域的面积（km²）。

### 2.4 mean_prcp（读取多年平均面雨量）

```yaml
dataset: string         # 必填
gageIds: string[]      # 可选
unit: string            # 可选，默认 mm/d；可用 mm/d / mm/h / mm/3h / mm/8d / mm/M
```

### 2.5 station_info（站点元数据——仅 station 类数据集）

```yaml
dataset: string         # 必填
```

返回：站点表（经纬度、名称、所属流域）。

### 2.6 tg_info（水位站图数据——仅 tghydro 类数据集）

```yaml
dataset: string         # 必填
```

返回：节点分类、图结构摘要。

### 2.7 crd_info（水库信息——仅 crd 类数据集）

```yaml
dataset: string         # 必填
```

返回：`reservoirs[]`（id、名称、库容），不是 GeoDataFrame——上游返回的表格由插件转成 JSON。

---

## 3. hydro_series —— 时序读取

**一句话**：取出某个流域在某段时间的时序数据。

所有 action 的第一个参数都是 `dataset`。输出是 xarray Dataset 的摘要 + 产物路径。

### 3.1 read_ts（读取时序——最常用）

```yaml
dataset: string         # 必填
gageIds: string[]      # 必填非空（没有"空=全部"，要全部先调 hydro_catalog object_ids）
timeRange: string[]       # 必填，[起始日, 结束日]，YYYY-MM-DD
variables: string[]     # 必填非空（上游 var_lst=None 会返回 None，静默变空结果）
timeUnit: string        # 数据集有多个时间步长时必填（1h/3h/1D/8D/1M）
```

- 适用于绝大多数数据集（CAMELS/Caravan/自制/长序列/GRDC/gages 等）。
- 内部调 `reader.read_ts_xrdataset()`；`floodevent` 类走 `read_ts_xrdataset_augmented()`。
- **不用 `read_timeseries()`**：它返回 `dict[unit, ndarray]` 且带隐式清洗，语义与产物 meta 不一致。
- 规模守卫：`流域数 × 时间步数 × 变量数 > 1e8` 直接拒绝（CAMELS 全量会 OOM）。
- 产物是**长格式** CSV（一行一个「对象 × 时刻」）：`<对象id列>, time, 变量…`，对象 id 列名跟随上游
  `dim`（`basin`/`station`/`STCD`），值是**原始字符串**（`01052500` 不会变成 `1052500`）。
- 产物可直喂 `hydro_inspect`、`hydro_qc`、`hydro_plot`、`hydro_convert`；
  `hydro_diagnose` 要的是"一条时间序列"，多对象产物需按 id 过滤，或直接用 dataset 形态
  （`{dataset, basinId, variable, timeRange}`）——插件会在内部物化单对象 CSV。

### 3.2 read_multi（跨多数据集批量取）

```yaml
datasets: string[]      # 必填，多个数据集 id
gageIds: string[]      # 必填非空
timeRange: string[]     # 必填
variables: string[]     # 必填非空
```

- **自实现**：逐个已登记数据集调 `read_ts_xrdataset`，再按 `basin` 维 concat，basin 标签写成 `{id}@{dataset}` 避免撞名。
- **不调上游 `MultiDatasetReader.read_data`**：0.3.0 里该方法把 `read_ts_xrdataset` 返回的 `dict[unit, Dataset]` 当 Dataset 用（`.sel` 必抛 AttributeError），异常又被 `except: print` 吞掉，**恒返回 `{}`**。详见 `docs/UPSTREAM-API.md` §1.2。
- 适合"同一个流域在 CAMELS 和 Caravan 里都有，我想一起看"的场景。

### 3.3 read_forecast（预报数据——仅 forecast 类数据集）

```yaml
dataset: string         # 必填
gageIds: string[]      # 必填非空
timeRange: string[]     # 必填（预报发布时间的范围）
variables: string[]     # 必填非空（上游 var_lst=None 直接返回 None）
```

- 返回体多一个 `summary.leadSteps`，宽表里每个 lead 步是一列（`flow_lead_step0` …）。
- 因为带额外维度，**不能**用 DataSpec 的 `{dataset}` 形态物化（插件会拒绝并提示用 path 形态）。

### 3.4 read_station_ts（站点时序——仅 station 类数据集）

```yaml
dataset: string         # 必填
stationIds: string[]   # 必填，站点 ID（不是流域 ID）
timeRange: string[]       # 必填
variables: string[]     # 可选
```

### 3.5 read_grdc（GRDC 日流量——仅 grdc 类数据集）

```yaml
dataset: string         # 必填
stationIds: string[]    # 必填（GRDC 用站号，不是 gageIds）
timeRange: string[]     # 必填
```

返回体里 `idField: "stationIds"`。GRDC 只有流量一个变量，`variables` 不接受。

### 3.6 read_rsvr_inflow（水库入流——仅 rsvrinflow 类数据集）

```yaml
dataset: string         # 必填（其余参数一律不需要）
basins: string[]        # 可选，事后按水库 id 过滤
```

上游 `read_rsvr_inflow()` **不接受任何参数**：它读全表、取全局最早起始日期，早于 1980 就
整体后移到 1980-01-01。因此这里**不需要** `timeRange` / `variables` / id 列表，返回体的
`summary.truncatedBefore1980` 会如实告知是否发生了后移。

---

## 4. 与现有 5 工具的联动

四个消费工具（inspect / diagnose / plot / convert）的 `DataSpec` 支持**三选一**：
`{path}` / `{inline}` / `{dataset}`。三个都给或都不给都是 `INVALID_INPUT`。

```jsonc
// 1. 文件路径
{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }

// 2. 内联数组（小样本）
{ "inline": [1.2, 1.5, 2.0], "unit": "mm/d" }

// 3. 数据集引用——从已登记数据集直接取，不用先导出 CSV
{ "dataset": "camels_us", "basinId": "01013500", "variable": "streamflow",
  "timeRange": ["2000-01-01", "2010-12-31"] }   // timeRange 可省：用登记表扫到的范围
```

第三形态的工作方式：插件把「一个对象 + 一个变量」物化成两列 CSV
（`<cacheRoot>/series/<key>.csv`，列 `time,value`），再交给原有通路；同一组参数只物化一次，
下次直接命中。因此**四个工具的行为、单位、缺测语义完全不变**，只是数据来源多了一种。

典型工作流：

```
hydro_dataset register_local → hydro_catalog object_ids → hydro_series read_ts
  → hydro_inspect {input:{dataset,basinId,variable}} → hydro_diagnose {observed:{dataset,...}}
```

不用中间手动导出 CSV 再导入。注意：`hydro_series` 的产物是**长格式**（一行一个「对象 × 时刻」），
拿它直接喂 `hydro_diagnose` 会因为同一时刻多行而报错——单流域诊断请用 `{dataset, basinId, variable}`
形态（插件内部物化成单对象 CSV）。

`hydro_convert` 的 `inline` 回显只在小序列（≤ 200 个样本）时出现；更长的序列只返回统计与产物文件
（逐点值读产物 CSV）。这样一次换算不会因为回吐几千个数把对话上下文撑爆。

---


## 4.5 单位标准（方案 A，2026-12-03）

**一句话**：数据保留自己的原生单位；同量纲内插件自动换算，跨量纲一律拒绝并指路。

| 场景 | 行为 |
| --- | --- |
| 一次调用里所有序列单位一致 | 原样使用，不动数据 |
| 同量纲、不同单位（`mm/d` + `mm/h`、`m^3/s` + `l/s`） | **自动换算**到"第一条显式声明的序列"的单位；图上纵轴只有一种单位，图例标注该单位 |
| 跨量纲（`m^3/s` ↔ `mm/d`） | `UNIT_MISMATCH` + 指路 `hydro_convert`（体积流量 ↔ 深度速率差一个流域面积，不能猜） |
| 已知 + 未收录单位混用 | `UNIT_MISMATCH`（未收录可能是 `mm` 也可能是 `in`，差 25 倍） |
| 全部未声明单位 | 不阻断；多个不同写法给 warning |

为什么不定一个"默认单位"（比如统一 m³/s）：水文数据原生的单位就是它的语义（CAMELS 观测是 cfs，
Caravan 是 mm/day），静默归一会让用户对着图核不上自己的原始文件。要换单位请显式用 `hydro_convert`。

实现：`src/packages/hydroutils/tools/unit-plan.js`（纯函数，零 IO），plot 与 diagnose 共用；
Python 侧按请求里的 `unitScale` 折算（`plot.py` 的 `_apply_unit_scale`、`diagnose.py` 的 `_scale_series`）。

## 4.6 大文件实测（2026-12-03，venv Python 3.12，macOS arm64）

合成 1 分钟步长序列 **3,000,000 行 / 81.5 MB**（含 300 个 `-999`、无恒定段）：

| 工具 | 耗时 | 峰值内存 | 结果 |
| --- | --- | --- | --- |
| `hydro_inspect` | **12.4 s** | 2.70 GB | `rows 3000000`、`interval 1m`、两列；warning 指出 `-999` 疑似哨兵 |
| `hydro_qc {action:"check"}` | **15.9 s** | 1.22 GB | 7 项检查全部完成，`sentinel 300` |

结论与边界：
- 「跑通」= 真跑完（不是被上限拒掉），返回体只有统计与样例，不会把 300 万点塞回对话。
- 内存约 **文件体积的 15–33 倍**（纯 Python 逐行解析 + 逐点列表），所以 `maxInputBytes` 默认 256 MiB
  是有意义的护栏；更大的文件请先降采样或分段。
- 行数上限 `QC_MAX_ROWS` / `INSPECT_MAX_ROWS` = 5,000,000（超出 → `INVALID_DATA`，不静默截断）。
- 纯白噪声上「局部尖峰」判据会误报（实测 3M 个 IID 样本 `spikeRatio=4` 误报 8770 个 ≈0.29%），
  因此 `qc` 会给出 `SPIKE_WHITE_NOISE` warning：水文序列是自相关的（滞后一天通常 r>0.9），
  这条判据在真实数据上有效（CAMELS 12692 天实测 0 误报），但对无自相关序列必须明说不适用。

## 5. 参数总结（一张表看清）

| 工具 | action | 必填参数 | 可选参数 | 适用数据集 |
|---|---|---|---|---|
| **hydro_dataset** | register_local | id（+ 自制还需 path, reader, timeUnit） | — | 全部 |
| | download | dataset, confirm | — | caravan |
| | create_template | path, timeUnit | basins, variables | 自制 |
| | list | — | kind | 全部 |
| | status | id | — | 全部 |
| | remove | id | — | 全部 |
| **hydro_catalog** | object_ids | dataset | limit | 全部 |
| | attributes | dataset, variables | gageIds | 有属性表 |
| | area | dataset | gageIds | 属性表含 area |
| | mean_prcp | dataset | gageIds, unit | 属性表含 `pre_mm_syr`（自制/长序列类，年累计）或 `p_mean`（公开数据集类，原生 mm/d）；列名发现顺序 `get_attributes_cols()` → `read_attributes()` → `_load_attr_dataset().data_vars` |
| | station_info | dataset | — | station |
| | tg_info | dataset | — | tghydro |
| | crd_info | dataset | — | crd |
| **hydro_series** | read_ts | dataset, gageIds, timeRange, variables | timeUnit | 大部分 |
| | read_multi | datasets, gageIds, timeRange, variables | timeUnit | 跨数据集 |
| | read_forecast | dataset, gageIds, timeRange, variables | timeUnit | forecast |
| | read_station_ts | dataset, stationIds, timeRange, variables | timeUnit | station |
| | read_grdc | dataset, stationIds, timeRange | — | grdc |
| | read_rsvr_inflow | dataset | basins | rsvrinflow |

> `hydro_series` 的六个 action 共用两个开关：`force`（true = 忽略已有产物重新计算）
> 与 `reuse`（false = 不查已有产物）。默认命中同参数产物时直接返回并标 `reused: true`。
>
> **reader 适用矩阵**：`read_ts` 适用于 selfmade / longterm / station / tghydro / forecast /
> floodevent 等有 `read_ts_xrdataset` 的类；`read_forecast` 只对 forecast、`read_station_ts`
> 只对 station、`read_grdc` 只对 grdc、`read_rsvr_inflow` 只对 rsvrinflow。用错时返回
> `INVALID_INPUT` 并在 hint 里点名该 action 适用的 reader。
>
> **`mean_prcp` 不是一回事的三种实现**（真机核对过源码）：
>
> - 自制/长序列类（`hydrodatasource`）：读 `pre_mm_syr`（年累计），**每个单位都做除法**（`mm/d` ÷365、`mm/h` ÷8760…）并写回 `attrs['units']` → `converted` 恒 `true`。
> - 公开数据集类（`hydrodataset`，CAMELS/LamaH/HYSETS…）：读 `p_mean`（**原生就是 mm/d**）。上游 `read_mean_prcp` 在 `mm/d`/`mm/day` 分支直接 `return data_ds`（注释 "No conversion needed"），只有 `mm/h`（`/24`）、`mm/3h`（`/8`）、`mm/8d`（`*8`）才变换；`mm/M` 直接 `ValueError` → 插件转成 `UNIT_MISMATCH` 并给出 `supportedUnits`。
> - `caravan` 族：完全忽略 `unit` 参数，零换算 → `converted` 恒 `false`。
>
> 所以 `converted` 按**家族 + 请求单位**判定（不是"attrs 里有 units 就算换算过"）：caravan → `false`；hydrodataset 家族 → `unit not in ('mm/d','mm/day')`；SelfMade 家族 → `true`。`converted:false` 的提示会区分"请求的就是原生单位"与"上游忽略了你的单位"两种情形。
>
> 列名发现顺序（`_attribute_columns`）：`get_attributes_cols()`（hydrodatasource 有）→ `read_attributes()`（部分家族有）→ **`_load_attr_dataset().data_vars`**（hydrodataset 家族只能靠这条；缺了它 CAMELS 的 `p_mean` 明明读得出来却会报"没有降水列"）。
