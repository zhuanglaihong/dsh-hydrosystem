# 12 — 工具 `hydro_catalog` + `hydro_series` + DataSpec 第三形态

> 状态：draft（rev2，已按 SDD 审阅意见 + 0.3.0 wheel 源码核对修订）
> 阶段：P8-3
> 依赖：10-env-data · 11-tool-dataset
> 对应实现：`src/packages/hydrodataset/tools/{catalog,series}.{js,logic.js}` · `python/hydrodataset_ops.py`

## 1. 背景与范围

本阶段完成数据层的读取能力，并打通与**现有 4 个**数据消费工具（`hydro_inspect` / `hydro_diagnose` / `hydro_plot` / `hydro_convert`）的联动。`hydro_workspace` 不消费 DataSpec，不在联动范围。

三大交付：
1. **hydro_catalog**：7 个 action，只读元数据（流域 ID、属性、面积、雨量、站点/拓扑/水库信息），**不落产物**。
2. **hydro_series**：5 个 action，取时序，落产物（新产物类 `series`）。
3. **DataSpec 第三形态**：让 4 个消费工具直接吃数据集引用，不必先导出 CSV。

### 1.1 上游事实（本节是 rev2 的核心修订，全部核对自 0.3.0 wheel）

| 事实 | 影响 |
|---|---|
| `read_ts_xrdataset(gage_id_lst, t_range, var_lst)`：`var_lst=None` → **返回 None**；`gage_id_lst=None`/`t_range=None` → **TypeError**（`for gid in None` / `slice(None,None)` 的下标） | 三个参数在插件层**全部必填且非空**，绝不透传 None/[] |
| `gage_id_lst=[]` → 返回**空 Dataset**，不是"全部" | 插件**没有**"空=全部"的语义；要全部必须显式调 `read_object_ids()` 物化 |
| `read_ts_xrdataset` 返回 `dict[time_unit, xr.Dataset]` | 多时间步长时不能默默取第一个，必须让调用方指定 |
| `read_attr_xrdataset(gage_id_lst, var_lst)`：`var_lst` 为 None/空 → **返回 None** | `attributes` action 必须校验 `variables` 非空 |
| `read_area(gage_id_lst)` = `read_attr_xrdataset(gage_id_lst, ["area"])` | 依赖 `attributes.csv` 有 `area` 列 |
| `read_mean_prcp(gage_id_lst, unit='mm/d')` 硬读属性列 `pre_mm_syr`，且**按除以 365/8760 等做单位换算**并写 `attrs['units']` | 自制数据（只有 `basin_id`+`area`）必 `KeyError`；单位换算必须显式声明而非静默 |
| `SelfMadeHydroDataset(uri, time_unit)` 的 `time_unit` 是 **list** | 插件侧一律传 `[unit]` |
| `Grdc.read_streamflow_xrdataset(station_id_lst, time_range)`：任一为 None → **返回 None** | 必填校验 + 空结果判定 |
| `StationHydroDataset.read_station_ts_xrdataset(station_id_lst, t_range, var_lst)`：维度名是 **`station`**（不是 `basin`）；`var_lst is None` 的检查**被注释掉** | 插件必须显式传 `var_lst`；取维度用 `station` |
| `SelfMadeForecastDataset.read_forecast_xrdataset(gage_id_lst, t_range, var_lst)`：三个位置参数**必填**，返回带 `lead_step` 维 | 三参必填；`lead_step` 要摊平或声明 |
| `RsvrInflowReader.read_rsvr_inflow()` **无任何参数**，遍历全部 STCD，1980 前数据被截断 | 不支持按水库/时间过滤；只能在返回结果上事后切 |
| `MultiDatasetReader` **存在**（`hydrodataset/multi_dataset_reader.py`，由 `__init__.py` 导出），但 **0.3.0 的 `read_data` 是坏的**：它把 `read_ts_xrdataset` 返回的 `dict[unit, Dataset]` 当 Dataset 用（`ts_data.sel(basin=sid)` → AttributeError），异常又被 `except: print` 吞掉 → **恒返回 `{}`**；且维度名硬编码 `basin`（station 类会失败）；且不限定 dataset（扫全部已注册数据集） | `read_multi` **不复用 `MultiDatasetReader.read_data`**，改为自实现：逐个已登记数据集调各自 reader 的 `read_ts_xrdataset`，按 basin 维 concat。见 Q1 |
| `MultiDatasets(uri: list, download=False, datasets=None, regions=None)` 是另一回事：面向公开数据集的**多区域**编排（`DATASETS`/`REGIONS` 白名单），方法为 `read_target_cols`/`read_relevant_cols`/`read_constant_cols` | 不用于自建数据集；留到 P8-4 公开数据集阶段按需接入 |
| `floodevent.read_ts_xrdataset_augmented(gage_id_lst, t_range, var_lst, time_unit='3h')` 返回 Dict | `read_ts` 对 floodevent 走它，`time_unit` 默认 3h |

## 2. 接口契约

### 2.1 hydro_catalog（7 action，全部只读、不落产物）

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'object_ids' \| 'attributes' \| 'area' \| 'mean_prcp' \| 'station_info' \| `tg_info` \| `crd_info`` | ✅ | — | 操作 |
| `dataset` | string | ✅ | — | 已登记的数据集 id |
| `gage_ids` | string[] | attributes / area / mean_prcp 可选 | 省略=全部（**由插件显式物化**） | 流域 ID |
| `variables` | string[] | attributes **必填** | — | 属性变量名 |
| `unit` | string | mean_prcp 可选 | `mm/d` | 目标单位（上游支持 mm/d,mm/h,mm/3h,mm/8d,mm/M） |
| `limit` | number | object_ids 可选 | 无 | 截断数量 |

**action 适用性**（不适用 → `INVALID_INPUT` 并列出该数据集支持的操作）：

| action | 适用 reader | 不适用时 |
|---|---|---|
| `object_ids` | 全部 | — |
| `attributes` | 有 `attributes.csv` 的（selfmade/longterm/public 的多数） | `INVALID_INPUT` |
| `area` | 属性表含 `area` 列 | `INVALID_INPUT`（说明缺列） |
| `mean_prcp` | 属性表含 `pre_mm_syr` 列 | `INVALID_INPUT`（说明缺 `pre_mm_syr`） |
| `station_info` | station 类 | `INVALID_INPUT` |
| `tg_info` | tghydro | `INVALID_INPUT` |
| `crd_info` | crd | `INVALID_INPUT` |

**返回**：

```js
// object_ids
{ action:'object_ids', dataset, ids: string[], total: number, truncated: boolean,
  idKind: 'basin' | 'station' | 'reservoir', hints: [] }

// attributes（不落产物）
{ action:'attributes', dataset, gage_ids: string[], variables: string[],
  data: Array<{ basinId: string, attrs: Record<string, number|string> }>,
  units: Record<string,string>, hints: [] }

// area
{ action:'area', dataset, data: Array<{ basinId: string, area_km2: number }>, hints: [] }

// mean_prcp
{ action:'mean_prcp', dataset, unit: string,
  data: Array<{ basinId: string, mean_prcp: number }>,
  converted: true,            // 显式声明：上游做过单位换算（attrs['units'] 已设）
  hints: [] }

// station_info
{ action:'station_info', dataset, stations: Array<{id,name,lat,lon,basin_id}>, total, hints: [] }

// tg_info
{ action:'tg_info', dataset, nodes: { total:number, types: Record<string,number> }, hints: [] }

// crd_info
{ action:'crd_info', dataset, reservoirs: Array<{id,name,capacity_m3:number|null}>, total, hints: [] }
```

> `object_ids` 一定要带 `idKind`：`station` 类 reader 的 `read_object_ids()` 返回的是 **basin id**，站点 id 要走 `read_station_object_ids()`。不声明 `idKind`，用户会拿 basin id 去调 `read_station_ts` 然后取不到数据。

### 2.2 hydro_series（5 action，落产物）

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'read_ts' \| 'read_multi' \| 'read_forecast' \| 'read_station_ts' \| `read_grdc` \| `read_rsvr_inflow`` | ✅ | — | 操作 |
| `dataset` | string | read_ts / read_forecast / read_station_ts / read_grdc / read_rsvr_inflow 必填 | — | 数据集 id |
| `datasets` | string[] | read_multi 必填 | — | 多个数据集 id |
| `gage_ids` | string[] | read_ts / read_multi **必填非空** | — | 流域 ID |
| `station_ids` | string[] | read_station_ts / read_grdc **必填非空** | — | 站点 ID（内部映射为 `station_id_lst`） |
| `timeRange` | `[string,string]` | **全部 action 必填** | — | `[YYYY-MM-DD, YYYY-MM-DD]` |
| `variables` | string[] | **必填非空**（read_rsvr_inflow 除外） | — | 变量名 |
| `timeUnit` | string | 数据集有多个时间步长时必填 | 单步长时自动取 | `1h/3h/1D/8D/1M` |
| `basins` | string[] | read_rsvr_inflow 可选 | — | 事后过滤的水库 id（上游无此参数） |

**关键规则**：

- **`timeRange` 必填、`gage_ids`/`station_ids` 必填非空。** 没有"省略=全部"的语义——那会让一次调用对 CAMELS 671×35 年做全量拉取，而上游 cache 稀疏时是"整段切片 + 逐 batch 建缓存"的密集 IO，会 OOM 或跑几十分钟。
- **规模守卫**：`basins × 时间步数 × 变量数 > 1e8` → `INVALID_INPUT`，message 给出实际乘积并建议缩小。阀值来自配置 `maxSeriesCells`（默认 1e8）。
- **多时间步长**：`read_ts` 返回的是 `dict[time_unit, Dataset]`。若数据集只有 1 个 unit → 自动取；>1 个且没给 `timeUnit` → `INVALID_INPUT` 列出可用 units。

**返回**：

```js
// read_ts / read_station_ts / read_grdc
{
  action: 'read_ts', dataset, timeUnit,
  gage_ids: string[], timeRange: [string,string], variables: string[],
  summary: {
    basins: number, timeSteps: number, timeRange: [string,string],
    dim: 'basin' | 'station',                 // station 类为 'station'
    variables: Array<{ name, unit, min, max, missingPct }>,
  },
  artifactId: string,
  artifacts: [{ path, class:'series', kind:'read-ts', key, bytes }],
  hints: string[],
}

// read_forecast（多 lead_step 维）
{
  action:'read_forecast', dataset, timeUnit,
  summary: { basins, timeSteps, leadSteps: number, timeRange, dim:'basin', variables:[...] },
  artifactId, artifacts, hints,
}

// read_multi
{
  action:'read_multi', datasets: string[], variables: string[], timeRange,
  summary: { basins, timeSteps, timeRange, byDataset: Record<string,{basins,timeSteps}> },
  artifactId, artifacts, hints,
}

// read_rsvr_inflow（无上游过滤）
{
  action:'read_rsvr_inflow', dataset,
  summary: { reservoirs: number, timeRange: [string,string], dim:'STCD',
             truncatedBefore1980: boolean },
  artifactId, artifacts, hints,
}
```

**产物**：`artifacts/<dataset>/<basin|_multi>/series/<key8>/data.nc` + `meta.json`（meta 必含每个变量的原始单位，从 `attrs['units']` 读）。

### 2.3 DataSpec 第三形态（数据集引用）

在既有 `{path}` / `{inline}` 之外新增：

```jsonc
{
  "dataset": "my-basin-set",     // 必填：已登记的数据集 id
  "basinId": "b1",               // 必填：流域/站点 id（沿用既有字段名 basinId，与 plot/convert 一致）
  "variable": "streamflow",      // 必填：变量名
  "timeRange": ["2020-01-01","2020-12-31"],  // 可选；省略则用登记表 timeRange
  "unit": "mm/d"                 // 只给 hydro_convert / diagnose 用；省略则从登记表 variables 取
}
```

**字段命名**：用 `basinId`（不是 `basin`）——与既有 `hydro_plot`/`hydro_convert`/`hydro_inspect` 的 DataSpec 字段完全一致，避免同一个概念两个名字。

**解析规则**：
1. `hydro_series.read_ts` 同进程调用（不走子进程、不走 HTTP），范围 = `timeRange` 或登记表 `timeRange`。
2. **登记表 `timeRange` 为 null 时不允许静默全量** → `INVALID_INPUT`，message 要求「先跑 `hydro_dataset status` 填充时间范围，或显式给 timeRange」。
3. 解析结果写入会话缓存（`<cacheRoot>/series/<key>.nc`，按 dataset+basinId+variable+timeRange 的 content-key），供同一次会话内多次消费复用。
4. 复用键（`fingerprintInputs` 第三分支）：`{dataset, basinId, variable, timeRange, unit}` + 底层 `data.nc` 的长度与 mtime。**不复用**当源数据文件变化（避免"新统计配旧文件"的老问题）。

**对现有工具的连带改动**（必须做，否则 schema 校验直接拒收）：

| 文件 | 改动 |
|---|---|
| `src/packages/hydroutils/tools/inspect.logic.js` | `DATA_SPEC_STRING_FIELDS` 增加 `dataset`/`variable`/`basinId` 已存在；新增 `dataset` 分支解析 |
| `.../diagnose.logic.js` / `plot.logic.js` / `convert.logic.js` | 同上 |
| `src/packages/hydroutils/tools/*.js` | DataSpec 的 `oneOf` 增加第三分支（**注意：分支内不写 `required`**，见 `test/tool-schema-dsl.test.mjs` 的约束；必填在 `execute` 里校验） |
| `src/artifacts/store.js` `fingerprintInputs` | 新增第三分支（现在 `else` 会抛 `INVALID_INPUT: inputs[0] 需要 path 或 inline 之一`） |
| `src/artifacts/classes.js` | 新增 `series` 类 |

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `dataset` 未登记 → `INVALID_INPUT`（提示先 `hydro_dataset register_local`） |
| R2 | action 不适用于该 reader → `INVALID_INPUT`，列出支持的 action |
| R3 | `gage_ids`/`station_ids` **空数组或省略** → `INVALID_INPUT`。**不存在"空=全部"**；要全部请先调 `catalog {action:'object_ids'}` 显式取 id 列表（R14） |
| R4 | `timeRange` 缺失/格式错/长度≠2/起晚于止 → `INVALID_INPUT` |
| R5 | 规模守卫：`basins × steps × vars > maxSeriesCells` → `INVALID_INPUT` |
| R6 | `variables` 为空或省略 → `INVALID_INPUT`（上游 `var_lst=None` 会返回 None，静默变成空结果） |
| R7 | `mean_prcp` 先检查属性表是否有 `pre_mm_syr` 列；没有 → `INVALID_INPUT`（不要让它 KeyError 冒成 INTERNAL）。返回带 `converted:true` 显式声明上游做过单位换算 |
| R8 | 时序产物必须落库并带 content-key 复用；`meta.json` 必须记录每个变量原始单位 |
| R9 | `read_ts` 对 floodevent reader → 调 `read_ts_xrdataset_augmented`（默认 time_unit=3h） |
| R10 | DataSpec 第三形态解析：`timeRange` 省略 → 必须能从登记表 `timeRange` 取到确切范围；取不到 → `INVALID_INPUT`（R11） |
| R11 | 登记表 `timeRange` 为 null 且 DataSpec 未给 `timeRange` → `INVALID_INPUT`，提示先 `status` 或显式给 |
| R12 | 引用的变量在数据集里不存在 → `INVALID_INPUT`，列出可用变量 |
| R13 | `read_rsvr_inflow` 不支持上游过滤；`basins` 是**事后过滤**，且返回值必带 `truncatedBefore1980` 声明 |
| R14 | `object_ids` 省略 = 全部（**由插件调 `read_object_ids()` 物化后再用**，绝不把 None/[] 透传给上游）。这条只适用于 catalog，不适用于 series |
| R15 | **并发安全**（`isConcurrencySafe`）：catalog 全部 `true`（只读、不落产物）；series 全部 `false`（写产物） |
| R16 | 多时间步长数据集且未给 `timeUnit` → `INVALID_INPUT` 列出可用 units（不静默取第一个） |
| R17 | `read_multi` **自实现**：逐个已登记数据集调 `read_ts_xrdataset`，再按 `basin` 维 `xr.concat`（`compat='override'`），按 `{id}@{dataset}` 作为 basin 标签避免撞名。**不调 `MultiDatasetReader.read_data`**（0.3.0 该方法恒返回 `{}`，见 §1.1） |

## 4. 错误与 hints

| 场景 | code | hints |
|---|---|---|
| 数据集未登记 | `INVALID_INPUT` | 「数据集 <id> 未登记；先调 hydro_dataset register_local，或 hydro_dataset list 查看已有」 |
| action 不支持 | `INVALID_INPUT` | 「<dataset>（<kind>）不支持 <action>；支持：object_ids, attributes, area」 |
| gage_ids 空/省略 | `INVALID_INPUT` | 「gage_ids 必填且不能为空。取全部请先调 hydro_catalog {action:'object_ids'}」 |
| timeRange 缺失 | `INVALID_INPUT` | 「timeRange 必填，格式 [起始日, 结束日]，如 ["2020-01-01","2020-12-31"]」 |
| 规模超限 | `INVALID_INPUT` | 「范围过大：<N> 个流域 × <M> 步 × <K> 变量 = <P>（上限 <max>）。请缩小时间范围或流域数」 |
| variables 缺失 | `INVALID_INPUT` | 「variables 必填；可用变量见 hydro_dataset status 的 variables 字段」 |
| 属性表缺 pre_mm_syr | `INVALID_INPUT` | 「该数据集属性表没有 pre_mm_syr（年均降水）列，无法计算 mean_prcp；可用属性列：basin_id, area」 |
| 变量不存在 | `INVALID_INPUT` | 「变量 <v> 不存在；可用变量：streamflow」 |
| 多时间步长未指定 | `INVALID_INPUT` | 「该数据集有多个时间步长：1D, 3h。请指定 timeUnit」 |
| 时段内无数据 | 不抛错 | 返回空 summary + warning「时段 <range> 内无数据（数据集范围 <dsRange>）」 |
| 上游 open/read 失败 | `UPSTREAM_ERROR` | 「读取数据集 <id> 失败：<上游错误>」 |

## 5. 配置项

`datasetsDir` · `registryDir` · `artifactsDir` · `registryDir` · `cacheRoot` · `maxSeriesCells`（新增，默认 1e8）· `retentionSeriesDays`（新增，默认 30）

## 6. 验收用例

### 6.1 hydro_catalog（注入 fake io + fake python runner）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-12-01 | 已登记自制数据集（3 basin） | `object_ids {dataset}` | `ids` 3 个、`total:3`、`idKind:'basin'` |
| TC-12-02 | 同上，`limit:2` | `object_ids` | `total:3`、`ids.length:2`、`truncated:true` |
| TC-12-03 | 同上 | `attributes {gage_ids:['b1'], variables:['area']}` | 返回 b1 属性 + `units`；**不产生 artifactId 字段** |
| TC-12-04 | 同上，`variables` 省略 | `attributes` | `INVALID_INPUT`（R6） |
| TC-12-05 | 同上 | `area` | 每 basin 一个 `area_km2` |
| TC-12-06 | 属性表无 `area` 列 | `area` | `INVALID_INPUT`，说明缺列 |
| TC-12-07 | 自制数据集（无 `pre_mm_syr`） | `mean_prcp` | `INVALID_INPUT`（R7），不是 INTERNAL |
| TC-12-08 | 属性表有 `pre_mm_syr` | `mean_prcp {unit:'mm/h'}` | 返回数据 + `converted:true` + `unit:'mm/h'` |
| TC-12-09 | selfmade | `station_info` | `INVALID_INPUT` + 列出支持 action |
| TC-12-10 | 未登记 | `object_ids {dataset:'no-such'}` | `INVALID_INPUT`（R1） |

### 6.2 hydro_series

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-12-11 | 已登记（3 basin，365 天，单 unit 1D） | `read_ts {gage_ids:['b1'], timeRange:['2020-01-01','2020-01-31'], variables:['streamflow']}` | 返回 summary（31 步、dim:'basin'）+ 产物路径；meta 含 `unit` |
| TC-12-12 | 同上 | 同参数再调 | 产物复用（无第二次落盘），`artifactId` 相同 |
| TC-12-13 | 同上，`timeRange` 覆盖 1990 年 | `read_ts` | 不抛错；空 summary + warning |
| TC-12-14 | 同上，`gage_ids:[]` | `read_ts` | `INVALID_INPUT`（R3），**且 0 次下游调用** |
| TC-12-15 | 同上，`timeRange` 省略 | `read_ts` | `INVALID_INPUT`（R4） |
| TC-12-16 | 同上，`variables` 省略 | `read_ts` | `INVALID_INPUT`（R6） |
| TC-12-17 | 数据集有 2 个 unit，未给 timeUnit | `read_ts` | `INVALID_INPUT` 列出 units（R16） |
| TC-12-18 | 671 basin × 35 年 × 8 变量（超 1e8） | `read_ts` | `INVALID_INPUT`；message 含乘积（R5） |
| TC-12-19 | selfmade | `read_forecast` | `INVALID_INPUT`（R2） |
| TC-12-20 | 已登记 grdc | `read_grdc` 缺 `time_range` | `INVALID_INPUT`（不透传 None，避免上游返回 None） |
| TC-12-21 | 已登记 station | `read_station_ts` | 返回 `dim:'station'`，不是 `basin` |
| TC-12-22 | 已登记 rsvrinflow | `read_rsvr_inflow {}` | 成功；`truncatedBefore1980` 有值；提示不支持上游过滤 |
| TC-12-23 | 两个数据集 | `read_multi {datasets:[a,b], ...}` | 成功；`byDataset` 有两条 |

### 6.3 DataSpec 第三形态

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-12-24 | 已登记 + 登记表 timeRange 已填 | `hydro_inspect {input:{dataset, basinId:'b1', variable:'streamflow'}}` | 体检结果与直接给 path 一致（rows/interval/columns） |
| TC-12-25 | 同上 | `hydro_diagnose {observed:{dataset..b1}, simulated:{dataset..b2}}` | 返回 NSE/KGE/RMSE |
| TC-12-26 | 同上 | `hydro_plot {kind:'timeseries', series:[{dataset,basinId,variable}]}` | 出图成功 |
| TC-12-27 | 同上 | `hydro_convert {input:{dataset,basinId,variable}, targetUnit:'mm/h'}` | 成功；`sourceUnit` 取自登记表 `variables` |
| TC-12-28 | 登记表 timeRange 为 null，DataSpec 未给 timeRange | `hydro_inspect` | `INVALID_INPUT`（R11），不是静默全量 |
| TC-12-29 | 变量不存在 | `hydro_inspect {input:{...,variable:'temperature'}}` | `INVALID_INPUT` 列出可用变量 |
| TC-12-30 | 同一 DataSpec 连调两次 inspect | — | 第二次命中会话缓存（下游读盘次数断言为 0） |
| TC-12-31 | 源 data.nc 被改（长度+mtime 变） | 再调 inspect | **不复用**，重新解析（防"新统计配旧文件"） |
| TC-12-32 | schema 一致性 | 把 6.1–6.3 的真实返回喂各工具 `output.schema` | 全部通过 |

### 6.4 真机验收（P8-3 阶段末 smoke）

| ID | 动作 | 期望 |
|---|---|---|
| TC-12-33 | 真机 `read_ts` 读自制数据集 → 喂 `hydro_diagnose` | 指标能算出来，与直接读 CSV 的结果一致 |
| TC-12-34 | 真机 `read_ts` 读公开数据集（若已有本地数据） | 成功；`dataLayer` 状态一致 |

## 7. 未决问题

- Q1（已决定，rev2）：`read_multi` 走**自实现**路径：逐个已登记数据集调 `read_ts_xrdataset` → `xr.concat(dim='basin')`，basin 标签改写成 `{id}@{dataset}`。**不用 `MultiDatasetReader.read_data`**——它在 0.3.0 里把 `dict[unit,Dataset]` 当 Dataset 用，异常被吞，恒返回 `{}`；也不用 `MultiDatasets`（那是公开数据集多区域编排，白名单会直接 `NotImplementedError`）。若上游未来修好 `read_data`，再用真机对比决定是否切换。
- Q2：`read_rsvr_inflow` 上游无参数、遍历全表，数据量大时可能很慢。首版直接调，观察真机耗时。
- Q3：floodevent 的 `read_ts_xrdataset_augmented` 返回含事件元数据的 Dict，`meta.json` 需要额外标注字段（实现时定）。