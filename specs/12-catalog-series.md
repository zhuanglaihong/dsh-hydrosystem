# 12 — 工具 `hydro_catalog` + `hydro_series` + DataSpec 第三形态

> 状态：implemented（rev6：两路独立审阅后的收尾修复——reader↔action 适用矩阵、`truncatedBefore1980` 披露、显式 `timeUnit` 不得静默改写、日历日期校验、`expectedUnit` 单位一致性、`summary.objects` 字段统一）
> 阶段：P8-3
> 依赖：10-env-data · 11-tool-dataset
> 对应实现：`src/packages/hydrodataset/tools/{catalog,series}.{js,logic.js}` · `src/packages/hydrodataset/python/dataset_ops.py` · `src/data/{series-resolver,materialize}.js`

## 1. 背景与范围

本阶段完成数据层的读取能力，并打通与**现有 4 个**数据消费工具（`hydro_inspect` / `hydro_diagnose` / `hydro_plot` / `hydro_convert`）的联动。`hydro_workspace` 不消费 DataSpec，不在联动范围。

三大交付：
1. **hydro_catalog**：7 个 action，只读元数据（流域 ID、属性、面积、雨量、站点/拓扑/水库信息），**不落产物**。
2. **hydro_series**：6 个 action，取时序，落产物（新产物类 `series`）。
3. **DataSpec 第三形态**：让 4 个消费工具直接吃数据集引用，不必先导出 CSV。

### 1.1 上游事实（本节是 rev2 的核心修订，全部核对自 0.3.0 wheel）

| 事实 | 影响 |
|---|---|
| **`read_ts_xrdataset` 的返回形态按 reader 家族分两种**（rev3 修正，rev2 曾错写成全称）:① `hydrodatasource` 的 reader（selfmade / longterm / floodevent / forecast / station / rsvrinflow）返回 `dict[time_unit, xr.Dataset]`（`hydrodatasource/reader/data_source.py:751-821`）；② `hydrodataset` 的 27 个公开 reader（camels_us / caravan / camelsh / estreams / grdc_caravan / hysets …）返回**单个 `xr.Dataset`**（`hydrodataset/camels.py:1242`、`caravan.py:1252-1297`、`camelsh.py:523`、`estreams.py:404`、`grdc_caravan.py:741`、`hysets.py:474`，均委托 `hydro_dataset.py:727-731`） | 实现层必须有归一函数 `toUnitMap(result, unitHint)`：`dict` 原样、`Dataset` → `{unitHint 或 'native': ds}`。**绝不允许** 直接 `result[timeUnit]`——对公开数据集会 `TypeError: Dataset indices must be integers` |
| `read_ts_xrdataset` 的参数默认值也分家族：`hydrodatasource` 侧 `var_lst=None` → **返回 None**、`gage_id_lst=None`/`t_range=None` → **TypeError**；`hydrodataset` 基类侧 `var_lst=None` → **取全部变量**、`t_range=None` → **用 `default_t_range`（默认全时段）**、`gage_id_lst=None` → 走 `.sel(basin=None)` 或"返回全部 basin"（各 reader 不同） | 插件层**仍然三个参数全部必填且非空**——但理由是"不能依赖家族差异极大的默认值"，不是"上游一定抛错"。这条收敛由插件保证，故 R1/R3 的校验必须写在 JS 侧 |
| `gage_id_lst=[]` → 返回**空 Dataset**（selfmade 是真空 `xr.Dataset()`；camels 是 `.sel(basin=[])` 出的 0 长度但带 data_vars 的 Dataset），不是"全部" | 插件**没有**"空=全部"的语义；要全部必须显式调 `read_object_ids()` 物化 |
| `read_attr_xrdataset(gage_id_lst, var_lst)`：`var_lst` 为 None/空 → **返回 None**（三个实现完全一致） | `attributes` action 必须校验 `variables` 非空 |
| `read_area(gage_id_lst)` = `read_attr_xrdataset(gage_id_lst, ["area"])` | 依赖 `attributes.csv` 有 `area` 列 |
| **`read_mean_prcp` 的两套实现完全不同**（rev3 修正，rev2 把 hds 的实现当成了通用事实）:① `hydrodatasource`（`data_source.py:860-895`）硬读 `pre_mm_syr`，按 `/365`(mm/d)、`/8760`(mm/h)、`/(8760/3)`、`/(365/8)`、`/12` 换算，并写 `attrs['units']`；② `hydrodataset` 基类（`hydro_dataset.py:803-839`）读 **`p_mean`**，mm/h 是 **`/24`**，且**从不写 attrs**；`camels.py:867` 读 `p_mean`；`caravan.py:1305-1310` 直接 `return read_attr_xrdataset(gage_id_lst, ["p_mean"])`，**`unit` 参数被完全忽略、零换算** | `mean_prcp` action **按 reader 家族分派列名与换算表**（见 §2.1a）；取不到列 → `INVALID_INPUT` 并说明该数据集该用哪个 action。`converted` 字段必须如实报告（caravan 恒 `false`） |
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
| `gageIds` | string[] | attributes / area / mean_prcp 可选 | 省略=全部（**由插件显式物化**） | 流域 ID |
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

**与真实上游方法的对应**（逐个核对 0.3.0 wheel，不臆造接口）：

| action | 上游方法 | 说明 |
|---|---|---|
| `object_ids` | `read_object_ids()`（`data_source.py:204`） | station 类 reader 返回的是 **basin id**；要站点 id 走 `read_station_object_ids()`（`:1445`），本工具不暴露 |
| `attributes` | `read_attr_xrdataset(gage_id_lst, var_lst)`（`:841`） | 列名先由 `get_attributes_cols()`（`:425`）过滤：**未登记在 units info 的属性列会被静默丢弃** |
| `area` | `read_area(gage_id_lst)`（`:856`） | 等价于 `read_attr_xrdataset(ids, ['area'])` + 固定单位 `km^2` |
| `mean_prcp` | `read_mean_prcp(gage_id_lst, unit)`（`:860`） | 家族差异见 R7 |
| `station_info` | `read_station_info()`（`:1416`） | 仅 `station` reader；返回 (basin-station 映射, basin 汇总) 两个 DataFrame，本工具并成 `stations[]` |
| `tg_info` | `read_graph_data(as_numpy=True)`（`:2181`） | 仅 `tghydro`；**必须 `as_numpy=True`**（默认走 torch，未装 torch 会 ImportError） |
| `crd_info` | `read_reservoir_info()`（`reservoir_datasets.py:40`） | 仅 `crd` |

**返回**：

```js
// object_ids
{ action:'object_ids', dataset, ids: string[], total: number, truncated: boolean,
  idKind: 'basin' | 'station' | 'reservoir', hints: [] }

// attributes（不落产物）
{ action:'attributes', dataset, gageIds: string[], variables: string[],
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
{ action:'station_info', dataset, stations: Array<{id,name,lat,lon,basinId}>, total, hints: [] }

// tg_info
{ action:'tg_info', dataset, nodes: { total:number, types: Record<string,number> }, hints: [] }

// crd_info
{ action:'crd_info', dataset, reservoirs: Array<{id,name,capacity_m3:number|null}>, total, hints: [] }
```

> `object_ids` 一定要带 `idKind`：`station` 类 reader 的 `read_object_ids()` 返回的是 **basin id**，站点 id 要走 `read_station_object_ids()`。不声明 `idKind`，用户会拿 basin id 去调 `read_station_ts` 然后取不到数据。

### 2.2 hydro_series（6 action，落产物）

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `read_ts` / `read_multi` / `read_forecast` / `read_station_ts` / `read_grdc` / `read_rsvr_inflow` | ✅ | — | 操作（共 6 个） |
| `dataset` | string | read_ts / read_forecast / read_station_ts / read_grdc / read_rsvr_inflow 必填 | — | 数据集 id |
| `datasets` | string[] | read_multi 必填 | — | 多个数据集 id |
| `gageIds` | string[] | read_ts / read_multi **必填非空**；read_rsvr_inflow 忽略 | — | 流域 ID |
| `stationIds` | string[] | read_station_ts / read_grdc **必填非空** | — | 站点 ID（内部映射为 `station_id_lst`） |
| `timeRange` | `[string,string]` | **除 `read_rsvr_inflow` 外全部 action 必填** | — | `[YYYY-MM-DD, YYYY-MM-DD]` |
| `variables` | string[] | **除 read_rsvr_inflow 外必填非空** | — | 变量名 |
| `timeUnit` | string | 数据集有多个时间步长时必填 | 单步长时自动取 | `1h/3h/1D/8D/1M` |
| `basins` | string[] | read_rsvr_inflow 可选 | — | 事后过滤的水库 id（上游无此参数） |

**关键规则**：

- **`timeRange` 必填、`gageIds`/`stationIds` 必填非空。** 没有"省略=全部"的语义——那会让一次调用对 CAMELS 671×35 年做全量拉取，而上游 cache 稀疏时是"整段切片 + 逐 batch 建缓存"的密集 IO，会 OOM 或跑几十分钟。
- **规模守卫**：`basins × 时间步数 × 变量数 > 1e8` → `INVALID_INPUT`，message 给出实际乘积并建议缩小。阀值来自配置 `maxSeriesCells`（默认 1e8）。
- **多时间步长**：`read_ts` 返回的是 `dict[time_unit, Dataset]`。若数据集只有 1 个 unit → 自动取；>1 个且没给 `timeUnit` → `INVALID_INPUT` 列出可用 units。

> **为什么 `read_rsvr_inflow` 豁免 `timeRange`**：上游 `RsvrInflowReader.read_rsvr_inflow(self)`（`hydrodatasource/reader/rsvr_inflow_reader.py:38`）**没有任何参数**，它内部取 `rsvr_info["STCD"]` 全集、并用全局最早 `start_date` 出全时段（早于 1980 就整体改到 `1980-01-01`）。要求调用方给 `timeRange` 是假装能过滤，实际只会误导。返回体里用 `summary.timeRange` 如实报告真实覆盖段，并用 `truncatedBefore1980` 声明截断。`basins` 参数的事后过滤走内存 `sel`，不是上游能力。

**返回**：

```js
// read_ts / read_station_ts / read_grdc
{
  action: 'read_ts', dataset, timeUnit,
  gageIds: string[], timeRange: [string,string], variables: string[],
  summary: {
    objects: number, timeSteps: number, timeRange: [string,string],
    dim: 'basin' | 'station',                 // station 类为 'station'
    variables: Array<{ name, unit, min, max, missingPct }>,
    leadSteps?: number,                       // 仅 read_forecast
    truncatedBefore1980?: boolean,            // 仅 read_rsvr_inflow
  },
  artifactId: string,
  artifacts: [{ name, path, class:'series', kind:'read-ts', bytes, timeUnit }],
  hints: string[],
}

// read_forecast（多 lead_step 维）—— 与上面四个单数据集读取同名同形：
// 额外只有 summary.leadSteps，仍带 gageIds / timeRange / variables。
{
  action:'read_forecast', dataset, timeUnit,
  gageIds: string[], timeRange: [string,string], variables: string[],
  summary: { objects, timeSteps, leadSteps: number, timeRange, dim:'basin', variables:[...] },
  artifactId, artifacts, hints,
}

// read_multi
{
  action:'read_multi', datasets: string[], variables: string[], timeRange,
  summary: { objects, timeSteps, timeRange, dim },
  byDataset: Record<string, { basins, timeSteps }>,
  artifactId, artifacts, hints,
}

// read_rsvr_inflow（无上游过滤）
{
  action:'read_rsvr_inflow', dataset, timeUnit,
  summary: { objects: number, timeSteps, timeRange: [string,string], dim:'STCD',
             variables:[...], truncatedBefore1980: boolean },
  artifactId, artifacts, hints,
}
```

**产物槽位**：`artifacts/<dataset>/<basin|_multi>/series/<action>-<key8>/`，载荷 **`data.csv`** + `meta.json`。

> **为什么是 CSV 而不是 `.nc`（rev3 裁决，reviewer-A P0-3）**：4 个消费工具（inspect/diagnose/plot/convert）的 Python 侧只认 `.csv/.json/.npz`（`inspect.logic.js:45` 的 `SUPPORTED_EXTENSIONS`）。落 `.nc` 就必须同时改 4 个 Python 脚本的读取层，还额外引入「维度名 basin/station 在不同 reader 下不同」的分支——那是把复杂度摊到 4 个地方。改落 CSV 只需在**一个**地方（series 写产物时）把 Dataset 摊平成 `time,<basin>,<var>` 长/宽表，下游全部代码零改动，用户还能直接用 Excel 打开。
> `meta.json` 必须记录：每个变量的原始单位（从 `attrs['units']` 读，读不到记 `null` 并 hint）、`dim`（`basin`/`station`/`STCD`）、`timeUnit`、行数、真实覆盖时间段、以及 `upstreamReturnShape`（`dict`/`dataset`，便于排障）。

**载荷列布局**（**长格式**：一行一个「对象 × 时刻」；rev4 校正——早期写成"宽表"与下面的列定义自相矛盾，实现一直是长格式）：

| 列 | 说明 |
|---|---|
| `time` | ISO 8601 时间戳（与 `hydro_inspect` 的时间列识别规则一致） |
| `basin` 或 `station` 或 `STCD` | 对象 id，列名跟随上游 `dim` |
| 每个变量一列 | 多变量时并列；forecast 的 `lead_step` 摊平成 `<var>_lead<N>` 列 |

多时间步长时**每个 unit 一个文件**：`data-<unit>.csv`（例如 `data-1D.csv`、`data-3h.csv`），避免不同步长混在一张表里。

> 长格式的两个已确认后果（真机 2026-12-03）：①对象 id 列名跟随上游 `dim`，值保持**原始字符串**（`01052500` 不会变成 `1052500`）；②同一张表里多个对象意味着同一时刻出现多行，`hydro_diagnose` 这类要求"一条时间序列"的工具不能直接吃，需用 dataset 形态（`{dataset,basinId,variable,timeRange}`）或先按 id 过滤——文档必须在 series 的 hints 里说清楚。

### 2.3 DataSpec 第三形态（数据集引用）

在既有 `{path}` / `{inline}` 之外新增：

```jsonc
{
  "dataset": "my-basin-set",     // 必填：已登记的数据集 id
  "basinId": "b1",               // 必填：流域/站点 id（沿用既有字段名 basinId，与 plot/convert 一致）
  "variable": "streamflow",      // 必填：变量名
  "timeRange": ["2020-01-01","2020-12-31"],  // 可选；省略则用登记表 timeRange
  "unit": "mm/d"                 // 可选：只给 hydro_convert / hydro_diagnose 用；省略则从登记表 variables 取
}
```

**字段命名**：用 `basinId`（不是 `basin`）——与既有 `hydro_plot`/`hydro_convert`/`hydro_inspect` 的 DataSpec 字段完全一致，避免同一个概念两个名字。

**解析机制（rev3 定稿：物化成 CSV，再当普通 path 处理）**

```
DataSpec{dataset,basinId,variable} 
  → resolver 读登记表 + 调 series 层取该 (dataset,basinId,variable,timeRange) 的时序
  → 写 <cacheRoot>/series/<sha256 前 16 位>.csv   （两列：time,value；value 已按 unit 标注）
  → DataSpec 就地改写为 {path, column:'value', timeColumn:'time', unit}
  → 交给既有的 inspect/diagnose/plot/convert 逻辑，后续代码完全不知道 dataset 的存在
```

四条硬性理由：

1. **下游零改动**：4 个工具的所有校验、fingerprint、产物 key、Python 侧读取都是围绕 `{path}` 写的。改写后它们走的就是最熟的那条路。
2. **不需要给 `fingerprintInputs` 加第三分支**（rev2 提的方案）：改写发生在 `execute` 里、`commit` 之前，`fingerprintInputs` 永远只看到 `path`。
3. **`.nc` 不进 `SUPPORTED_EXTENSIONS`**：工具契约保持「只吃 CSV/JSON/NPZ」，不因为内部有个新功能就扩大用户可见的文件类型面。
4. **可复现**：CSV 文件用内容哈希命名并原子写入，同一个 `(dataset,basinId,variable,timeRange,unit)` 在同一次会话内重复消费命中同一文件，不重复扫源数据。

**解析规则**：

| 规则 | 说明 |
|---|---|
| P1 | `dataset` 未登记 → `INVALID_INPUT`，message 提示先 `hydro_dataset register_local` / `list` |
| P2 | `basinId` 不在该数据集 → `INVALID_INPUT` 并给前 5 个可用 id（`catalog object_ids` 的截断预览）+ 总数 |
| P3 | `variable` 不存在于该数据集 → `INVALID_INPUT` 并列出 `timeseries/*_units_info.json` 里声明的变量 |
| P4 | `timeRange` 缺失且登记表 `timeRange` 为 null → `INVALID_INPUT`（**绝不静默全量**：CAMELS 全时段会 OOM） |
| P5 | `timeRange` 超出登记表覆盖范围 → 按交集截取 + `warning`，全无交集 → `INVALID_INPUT` |
| P6 | `unit` 与登记表单位不同 → **不静默换算**：`hydro_convert` 本来就能显式换算，让用户先 convert 再消费 |
| P7 | 取数失败（reader 抛错/返回 None）→ `UPSTREAM_ERROR`，`details` 带 reader 别名与原始异常首行 |
| P8 | 物化 CSV 里出现全缺测/空序列 → `INVALID_INPUT`（"该区间没有数据"比"指标算不出来"更好懂） |

**对现有工具的连带改动**（必须做，否则新形态被 schema 拒绝或走到 `INVALID_INPUT`）：

| 文件 | 改动 |
|---|---|
| `src/packages/hydroutils/tools/inspect.logic.js` / `diagnose.logic.js` / `plot.logic.js` / `convert.logic.js` | 各自的 DataSpec 校验函数增加第三分支：检测到 `dataset` 字段 → 调 `resolveDatasetSpec()` → 用改写后的 `{path,...}` 继续原有流程。**参数 schema 不用改**：现有 DataSpec 是普通 `properties`（`path`/`inline` 等并列，必填在 `execute` 里校验），不存在 `oneOf` 第三分支要加 |
| `src/data/series-resolver.js`（新建） | `resolveDatasetSpec({spec, data, artifacts, io, config})` → `{path, column, timeColumn, unit, warnings}`；内部复用 series 层的取数函数，不得复制一份 Python 脚本 |
| `src/artifacts/classes.js` | `series` 类（已在 rev2 注册）|

> **`path` 与 `dataset` 同时给** → `INVALID_INPUT`（明确二选一，不猜优先级）。`inline` 与 `dataset` 同时给 → 同样 `INVALID_INPUT`。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `dataset` 未登记 → `INVALID_INPUT`（提示先 `hydro_dataset register_local`） |
| R2 | action 不适用于该 reader → `INVALID_INPUT`，列出支持的 action |
| R3 | `gageIds`/`stationIds` **空数组或省略** → `INVALID_INPUT`。**不存在"空=全部"**；要全部请先调 `catalog {action:'object_ids'}` 显式取 id 列表（R14） |
| R4 | `timeRange` 缺失/格式错/长度≠2/起晚于止 → `INVALID_INPUT` |
| R5 | 规模守卫：`basins × steps × vars > maxSeriesCells` → `INVALID_INPUT` |
| R6 | `variables` 为空或省略 → `INVALID_INPUT`（上游 `var_lst=None` 会返回 None，静默变成空结果） |
| R7 | `mean_prcp` 的可用列**按 reader 家族**判断：`selfmade/longterm/forecast/station/tghydro/floodevent` 走 `SelfMadeHydroDataset.read_mean_prcp`（读 `pre_mm_syr`，做 `/365`、`/8760`、`/(8760/3)`、`/(365/8)`、`/12` 换算并写 `attrs['units']`）；公开数据集走基类/子类实现（多读 `p_mean`，`mm/h` 是 `/24`，**从不写 attrs**）；`caravan`（`caravan.py:1305-1310`）**完全忽略 unit、零换算**。因此：先取 `get_attributes_cols()`，`pre_mm_syr` 与 `p_mean` 都没有 → `INVALID_INPUT`（列出可用列），不让它 KeyError 冒成 INTERNAL；返回体的 `converted` **必须如实反映真实行为**（读 `attrs['units']` 判定，caravan 恒 false） |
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
| R18 | **`read_multi` 的 `byDataset` 必须放在返回体顶层**（`{action, ..., byDataset}`），不能塞进 `summary`：JS 侧 `series.logic.js` 的 `shapeResult` 读的是 `data.byDataset`，放进 `summary` 会被静默丢掉（真机返回 `{}` 而不是空对象）。 |
| R19 | **DataSpec 第三形态的默认时间窗**：`input.timeRange` 省略时取登记表的 `timeRange`（R18/R19 见 specs/11）；两处都没有 → `INVALID_INPUT`，不得静默读全量（CAMELS 全量会 OOM）。`materializeKey` 用**生效后**的区间参与哈希，避免"省略"与"显式给同一区间"重复物化。 |
| R20 | 物化 CSV 落在 `<cacheRoot>/series/<key16>.csv`，同键 `.json` 副文件记 `unit`/`rows`；该目录是可信根，消费工具的边界检查必须豁免它（否则物化文件会被判越界）。豁免必须**两侧都做**：JS 侧 `isSpecPathAllowed()`，且把同一目录作为 `allowedRoots` 传给 Python（每个脚本各自 `realpath` 复核，漏传就报「path 越界」——真机事故）。白名单只认显式列出的目录，不放宽整个 `cacheRoot`。 |
| R20b | 产物归属：数据集形态喂进来的语料，`hydro_plot` / `hydro_convert` 的产物应落在 `<artifactsDir>/<dataset>/…`。未显式给 `dataset` 参数时，若所有 DataSpec 都指向同一数据集，就取该名字；混用多个数据集则回退原派生逻辑（`auto-<父目录>-<hash8>`）。 |
| R26 | **物化告警必须传达到用户**：Python 在裁剪区间（请求超出数据集覆盖范围）时返回 `warnings`，信封层的告警不能到此为止。实现用 `WeakMap` 把告警挂在解析后的 DataSpec 上（**不能**给返回对象加字段：`assertDataSpec` 对未知字段报 `INVALID_INPUT`），四个消费工具通过 `datasetNotes(spec)` 取到并并入自己的 `warnings`。 |
| R27 | **dataset 形态也要能起图例名**：`{dataset, basinId, variable, label?}` 的 `label` 是表现字段，不是 DataSpec 的一部分。实现同 R26 用 `WeakMap` 侧挂（`datasetLabel(spec)`），**不得**变成解析结果的自有字段——`assertDataSpec` 会按未知字段拒绝。真机事故：`hydro_plot` 用 dataset 形态起名时报「input 的 dataset 形态只接受 dataset / basinId / variable / timeRange / unit，不认识 "label"」。 |
| R22 | **reader ↔ action 必须显式配对**：`read_forecast` 只对 `forecast`、`read_station_ts` 只对 `station`、`read_grdc` 只对 `grdc`、`read_rsvr_inflow` 只对 `rsvrinflow`；不匹配 → `INVALID_INPUT` 并点名适用的 reader。否则用户拿到 `AttributeError: 'X' object has no attribute 'read_station_ts_xrdataset'` 这种既看不懂也改不了的 INTERNAL。 |
| R23 | **显式 `timeUnit` 不在数据集的 `unit_map` 里时不得静默改用别的步长**：调用方与产物 meta 记着 requested，实际写另一段步长的数据会造成两处不一致。必须 `INVALID_INPUT` 并列出可用值。 |
| R24 | **日历日期必须校验**：`2024-02-30` 能过"月 1..12 / 日 1..31"这层，随后 pandas 抛 `TypeError: cannot do slice indexing on DatetimeIndex` → INTERNAL。必须按闰年规则算出当月天数并在 JS 侧拒绝。 |
| R25 | **`input.unit` 是声明不是事实**：与登记表/上游实测不一致 → `UNIT_MISMATCH`（JS 侧比对登记单位，Python 侧用 `expectedUnit` 与 `attrs['units']` 复核）。不允许"贴上用户写的单位继续算"，convert 会按错单位乘因子，差 14 倍且没有 warning。 |
| R21 | `_format_times_series` 之类的时间格式化必须返回**list**：`DatetimeIndex.strftime()` 返回 Index，`if times:` 会抛 `The truth value of a Index is ambiguous`（真机在 diagnose 里必崩）。 |

## 4. 错误与 hints

| 场景 | code | hints |
|---|---|---|
| 数据集未登记 | `INVALID_INPUT` | 「数据集 <id> 未登记；先调 hydro_dataset register_local，或 hydro_dataset list 查看已有」 |
| action 不支持 | `INVALID_INPUT` | 「<dataset>（<kind>）不支持 <action>；支持：object_ids, attributes, area」 |
| gageIds 空/省略 | `INVALID_INPUT` | 「gageIds 必填且不能为空。取全部请先调 hydro_catalog {action:'object_ids'}」 |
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
| TC-12-03 | 同上 | `attributes {gageIds:['b1'], variables:['area']}` | 返回 b1 属性 + `units`；**不产生 artifactId 字段** |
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
| TC-12-11 | 已登记（3 basin，365 天，单 unit 1D） | `read_ts {gageIds:['b1'], timeRange:['2020-01-01','2020-01-31'], variables:['streamflow']}` | 返回 summary（31 步、dim:'basin'）+ 产物路径；meta 含 `unit` |
| TC-12-12 | 同上 | 同参数再调 | 产物复用（无第二次落盘），`artifactId` 相同 |
| TC-12-13 | 同上，`timeRange` 覆盖 1990 年 | `read_ts` | 不抛错；空 summary + warning |
| TC-12-14 | 同上，`gageIds:[]` | `read_ts` | `INVALID_INPUT`（R3），**且 0 次下游调用** |
| TC-12-15 | 同上，`timeRange` 省略 | `read_ts` | `INVALID_INPUT`（R4） |
| TC-12-16 | 同上，`variables` 省略 | `read_ts` | `INVALID_INPUT`（R6） |
| TC-12-17 | 数据集有 2 个 unit，未给 timeUnit | `read_ts` | `INVALID_INPUT` 列出 units（R16） |
| TC-12-35 | 省略 `timeRange` | 物化 | 用登记表范围起 Python（断言 `params.timeRange`） |
| TC-12-36 | 登记表也没有 `timeRange` | 物化 | `INVALID_INPUT` + hint 指 `timeRange` / `status`，且**不起子进程** |
| TC-12-37 | `read_multi` 返回体 | schema | `byDataset` 在顶层，进 `summary` 会被丢掉 |
| TC-12-44 | 已登记 station 数据集 | `read_ts` vs `read_station_ts` | 前者可用；用 `read_grdc` 必须 `INVALID_INPUT` 并点名适用 reader（R22） |
| TC-12-45 | 1D 数据集 | `read_ts {timeUnit:'1h'}` | `INVALID_INPUT` 列出可用步长，**不得**静默返回 1D 数据（R23） |
| TC-12-46 | — | `input.timeRange:['2024-02-30','2024-03-01']` | `INVALID_INPUT`「不是合法日期」（R24）；`2024-02-29` 合法 |
| TC-12-47 | 单位 mm/d 的数据集 | `{dataset, basinId, variable, unit:'mm/h'}` | `UNIT_MISMATCH`，且不起 Python 子进程（R25） |
| TC-12-48 | 数据集覆盖 2020-01 整月 | `{dataset, basinId, variable, timeRange:['2020-01-01','2020-12-31']}` | 物化成功；`datasetNotes(spec)` 含「已裁剪」；consumers 的 `warnings` 里看得到（R26） |
| TC-12-49 | 已登记数据集 | `hydro_series {action:'read_grdc', dataset:<selfmade>}` | `INVALID_INPUT` 点名 reader 与 `supportedActions`（R22）；`hydro_dataset status` 的 `supportedActions` 与实际能调的 action 一致 |
| TC-12-50 | 数据集覆盖 2020-01 整月 | `plot series:[{dataset,basinId,variable,label:'上游站'}]` | 图例显示「上游站」；`datasetLabel(spec)` 可取到，且 `label` **不出现**在解析后的 DataSpec 自有字段里（否则 `assertDataSpec` 判未知字段）（R27） |
| TC-12-38 | `_format_times_series` 三种入参 | 单测 | Series / DatetimeIndex / 空数组都返回 `list` |
| TC-12-39 | 物化单 id 单变量 | 单测 | CSV 为 `time,value` 两列，缺测写空单元格 |
| TC-12-40 | 物化缓存在会话工作区之外 | 四工具真机 | `allowedRoots` 同时下发给 Python；白名单内的路径通过、白名单外仍拒（R20） |
| TC-12-41 | 数据集形态喂 plot/convert | 单测 + 真机 | 产物落在 `<artifactsDir>/<dataset>/…`；混用多数据集时回退 `auto-*`（R20b） |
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
| TC-12-30 | 同一 DataSpec 连调两次 inspect | — | 第二次命中会话缓存（物化 CSV 只写一次，写盘次数断言为 1） |
| TC-12-31 | 物化 CSV 被外部清掉后再调 inspect | 再调 inspect | 重新物化成功（缓存按内容哈希命名，不靠 mtime 猜新鲜度） |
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