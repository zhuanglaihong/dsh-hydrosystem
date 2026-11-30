# 12 — 工具 `hydro_catalog` + `hydro_series` + DataSpec.dataset 联动

> 状态：draft
> 阶段：P8-3
> 依赖：10-env-data · 11-tool-dataset
> 对应实现：`src/packages/hydrodataset/tools/catalog.logic.js` · `catalog.js` · `series.logic.js` · `series.js` + `python/hydrodataset_ops.py`

## 1. 背景与范围

本阶段完成数据层的读取能力，并打通与现有工具（inspect/diagnose/plot/convert）的联动。

三大交付：
1. **hydro_catalog**：7 个 action，查元数据（流域 ID、属性、面积、雨量、站点/水位站/水库信息）。
2. **hydro_series**：6 个 action，取时序（单数据集、跨多数据集、预报、站点、GRDC、水库入流）。
3. **DataSpec.dataset**：让现有 5 个工具的输入接受数据集引用，不再必须先导出 CSV。

底层统一走 `open_dataset(id)` → `ResolverContext`，公开数据集和自制数据集**零代码分支**。

## 2. 接口契约

### 2.1 hydro_catalog

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'object_ids' \| 'attributes' \| 'area' \| 'mean_prcp' \| 'station_info' \| 'tg_info' \| 'crd_info'` | ✅ | — | 操作 |
| `dataset` | string | ✅ | — | 数据集 id |
| `gage_ids` | string[] | attributes/area/mean_prcp 可选 | 全部 | 流域 ID 列表 |
| `variables` | string[] | attributes 可选 | 全部可用 | 属性变量名 |
| `unit` | string | mean_prcp 可选 | 上游默认 | 雨量单位 |
| `limit` | number | object_ids 可选 | 全部 | 截断数量 |

**action 适用性**——大多数 action 只在特定 reader 类型下有效：

| action | 适用 reader | 不适用时 |
|---|---|---|
| `object_ids` | 全部 | — |
| `attributes` | 全部（hydrodataset 27 个 reader + selfmade/longterm） | station/tghydro/crd → `INVALID_INPUT` |
| `area` | 全部支持 `read_area()` 的 reader | 不支持 → `INVALID_INPUT` |
| `mean_prcp` | 全部支持 `read_mean_prcp()` 的 reader | 不支持 → `INVALID_INPUT` |
| `station_info` | station | 其他 → `INVALID_INPUT` + "此数据集不支持站点查询" |
| `tg_info` | tghydro | 其他 → `INVALID_INPUT` |
| `crd_info` | crd | 其他 → `INVALID_INPUT` |

#### 返回

```js
// object_ids
{ action: 'object_ids', dataset: string, ids: string[], total: number,
  truncated: boolean, hints: string[] }

// attributes
{ action: 'attributes', dataset: string, gage_ids: string[], variables: string[],
  data: Array<{ basin: string, attrs: Record<string, number|string> }>,
  units: Record<string, string>,       // 变量→原始单位
  artifactId: string, artifacts: [{ path, class, kind, key, bytes }],
  hints: string[] }

// area
{ action: 'area', dataset: string,
  data: Array<{ basin: string, area_km2: number }>, hints: string[] }

// mean_prcp
{ action: 'mean_prcp', dataset: string, unit: string,
  data: Array<{ basin: string, mean_prcp: number }>, hints: string[] }

// station_info
{ action: 'station_info', dataset: string,
  stations: Array<{ id, name, lat, lon, basin_id }>, total: number, hints: string[] }

// tg_info
{ action: 'tg_info', dataset: string,
  nodes: { total, types: Record<string,number> }, hints: string[] }

// crd_info
{ action: 'crd_info', dataset: string,
  reservoirs: Array<{ id, name, capacity_m3: number|null }>, total: number, hints: string[] }
```

### 2.2 hydro_series

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'read_ts' \| 'read_multi' \| 'read_forecast' \| 'read_station_ts' \| 'read_grdc' \| 'read_rsvr_inflow'` | ✅ | — | 操作 |
| `dataset` | string | 除 read_multi 外必填 | — | 数据集 id |
| `datasets` | string[] | read_multi 必填 | — | 多个数据集 id |
| `gage_ids` | string[] | read_ts/read_multi/read_grdc 必填 | — | 流域/站点 ID |
| `station_ids` | string[] | read_station_ts 必填 | — | 站点 ID |
| `rsvr_ids` | string[] | read_rsvr_inflow 必填 | — | 水库 ID |
| `t_range` | string[] | ✅ | — | [起始日, 结束日]，YYYY-MM-DD |
| `variables` | string[] | read_ts/read_multi/read_station_ts 可选 | 全部 | 变量名 |

**action 适用性**：

| action | 适用 reader | 内部调用的上游方法 |
|---|---|---|
| `read_ts` | 大部分（hydrodataset 27 个 + selfmade/longterm/grdc/gages/floodevent） | `read_ts_xrdataset()` 或 `read_timeseries()`（自动选） |
| `read_multi` | 跨数据集 | `MultiDatasetReader.read_data()` |
| `read_forecast` | forecast | `read_forecast_xrdataset()` |
| `read_station_ts` | station | `read_station_ts_xrdataset()` |
| `read_grdc` | grdc | `read_streamflow_xrdataset()` |
| `read_rsvr_inflow` | rsvrinflow | `read_rsvr_inflow()` |

#### 返回

```js
// read_ts（最常用）
{
  action: 'read_ts', dataset: string, gage_ids: string[], t_range: string[], variables: string[],
  summary: {
    basins: number, timeSteps: number, timeRange: string[],
    variables: Array<{ name: string, unit: string, min: number, max: number, missingPct: number }>
  },
  artifactId: string, artifacts: [{ path, class: 'series', kind, key, bytes }],
  hints: string[]
}

// read_multi
{
  action: 'read_multi', datasets: string[], gage_ids: string[], t_range: string[],
  summary: { /* 同上 */, byDataset: Record<string, { basins: number, timeSteps: number }> },
  artifactId: string, artifacts: [...], hints: string[]
}

// read_forecast / read_station_ts / read_grdc / read_rsvr_inflow
{ action, dataset, summary: {...}, artifactId, artifacts, hints }
```

**产物**：时序结果落 `artifacts/<dataset>/<basin>/series/<key8>/data.nc`（xarray netCDF）+ `meta.json`。可被 `hydro_diagnose` / `hydro_plot` / `hydro_convert` 直接食用。

### 2.3 DataSpec.dataset（联动现有 5 个工具）

在现有 `DataSpec` 的 `{path}` 和 `{inline}` 之外，新增第三种形态：

```jsonc
// 形态三：数据集引用（新增）
{
  "dataset": "camels_us",          // 数据集 id
  "basin": "01013500",             // 流域 id
  "variable": "streamflow",        // 变量名
  "t_range": ["2000-01-01", "2010-12-31"]  // 可选，默认全部
}
```

**实现**：`hydro_inspect` / `diagnose` / `plot` / `convert` 的 logic 层在解析 DataSpec 时，先判断是否有 `dataset` 字段 → 有则内部调 `hydro_series.read_ts`（同一进程内调用，不走 HTTP）→ 拿到 xarray Dataset → 当成文件数据一样处理。

**用户可见变化**：这 4 个工具的 `input`/`observed`/`simulated`/`series` 参数的 schema 中，DataSpec 的 `oneOf` 增加一个分支（`{dataset, basin, variable, t_range?}`）。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | 所有 catalog/series action 在 `dataset` 未登记时 → `INVALID_INPUT`（"数据集 <id> 未登记，请先调用 hydro_dataset register"） |
| R2 | action 不适用于此 reader 类型 → `INVALID_INPUT`，message 列出该数据集支持的 action |
| R3 | `gage_ids` 为空数组 → 返回全部（和上游行为一致） |
| R4 | `t_range` 格式错误 → `INVALID_INPUT`（"时间范围格式必须为 [YYYY-MM-DD, YYYY-MM-DD]"） |
| R5 | 时序结果必须落产物库，带 content-key 复用 |
| R6 | 产物 `meta.json` 必须记录每个变量的原始单位（从 xarray attrs 读）——不静默换算 |
| R7 | read_ts 对 floodevent reader → 调用 `read_ts_xrdataset_augmented()`（事件增强版） |
| R8 | `DataSpec.dataset` 在内部解析时，`t_range` 未给 → 使用数据集全时段（从登记表读 `timeRange`） |
| R9 | `DataSpec.dataset` 引用的数据集未登记 → `INVALID_INPUT` |
| R10 | `DataSpec.dataset` 引用的变量不存在 → `INVALID_INPUT`，列出可用变量 |
| R11 | 并发安全：所有 catalog action 为 true（只读）；series action 为 false（写产物） |

## 4. 错误与 hints

| 场景 | code | hints 示例 |
|---|---|---|
| 数据集未登记 | `INVALID_INPUT` | 「数据集 <id> 未登记，可用 hydro_dataset register 登记或 hydro_dataset list 查看已登记」 |
| action 不支持 | `INVALID_INPUT` | 「<dataset>（类型 <kind>）不支持 <action>，可用操作：object_ids, attributes, area, mean_prcp」 |
| gage_id 不存在 | 不抛错，返回空 + warning | 「流域 <id> 在此数据集中不存在，已跳过」 |
| t_range 无数据 | 不抛错，返回空 + warning | 「时段 <range> 内无数据，数据集时间范围为 <range>」 |
| Python 端 open_dataset 失败 | `UPSTREAM_ERROR` | 「无法打开数据集 <id>：<上游错误>」 |
| DataSpec.dataset 变量不存在 | `INVALID_INPUT` | 「变量 <var> 不存在，可用变量：streamflow, precipitation, temperature」 |

## 5. 配置项

`datasetsDir` · `artifactsDir` · `stateRoot`（来自 10-env-data）

## 6. 验收用例

### hydro_catalog

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-12-01 | 已登记自制数据集（3 basin） | `catalog {action:'object_ids', dataset:'test-selfmade'}` | 返回 ids:['basin1','basin2','basin3'] |
| TC-12-02 | 同上 | `catalog {action:'attributes', dataset:'test-selfmade', gage_ids:['basin1']}` | 返回 basin1 的属性 + 单位 |
| TC-12-03 | 同上 | `catalog {action:'area', dataset:'test-selfmade'}` | 返回每个 basin 的面积 |
| TC-12-04 | 同上 | `catalog {action:'station_info', dataset:'test-selfmade'}` | `INVALID_INPUT`，「此数据集（selfmade）不支持站点查询，可用操作：object_ids, attributes, area」 |
| TC-12-05 | 未登记 | `catalog {action:'object_ids', dataset:'no-such'}` | `INVALID_INPUT`，「未登记」 |
| TC-12-06 | 已登记，`limit:2` | `catalog {action:'object_ids', dataset:'test-selfmade', limit:2}` | `total:3`，`ids.length:2`，`truncated:true` |

### hydro_series

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-12-07 | 已登记自制数据集（3 basin，365 天） | `series {action:'read_ts', dataset:'test-selfmade', gage_ids:['basin1'], t_range:['2020-01-01','2020-01-31']}` | 返回 31 步时序摘要 + 产物路径；产物 meta 含 unit |
| TC-12-08 | 同上 | `series {action:'read_ts', dataset:'test-selfmade', gage_ids:['basin1','basin2'], t_range:['2020-01-01','2020-01-31']}` | 两个 basin 的时序 |
| TC-12-09 | 同上，t_range 超出数据范围 | `series {action:'read_ts', ..., t_range:['1990-01-01','1990-01-31']}` | 不抛错，返回空 + warning「时段内无数据」 |
| TC-12-10 | 同上 | `series {action:'read_forecast', dataset:'test-selfmade', ...}` | `INVALID_INPUT`，「此数据集不支持预报」 |
| TC-12-11 | 已执行 TC-12-07 | 相同参数再次调用 | 产物复用（content-key 命中），不重新读数据 |

### DataSpec.dataset 联动

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-12-12 | 已登记自制数据集 + 已调 read_ts（产物存在） | `hydro_inspect {input:{dataset:'test-selfmade', basin:'basin1', variable:'streamflow'}}` | 返回体检结果（rows/timerange/columns），与直接给 path 一致 |
| TC-12-13 | 同上 | `hydro_diagnose {observed:{dataset:'test-selfmade', basin:'basin1', variable:'streamflow'}, simulated:{...basin:'basin2', variable:'streamflow'}}` | 返回 NSE/KGE/RMSE |
| TC-12-14 | 同上 | `hydro_plot {kind:'timeseries', series:[{dataset:'test-selfmade', basin:'basin1', variable:'streamflow'}]}` | 出图成功 |
| TC-12-15 | 变量不存在 | `hydro_inspect {input:{dataset:'test-selfmade', basin:'basin1', variable:'temperature'}}` | `INVALID_INPUT`，「变量 temperature 不存在，可用变量：streamflow」 |

## 7. 未决问题

- Q1：`read_multi` 的性能——跨多个数据集批量取数，底层是逐数据集调 `read_ts_xrdataset` 再 merge。大数据集（CAMELS 671 basin × 2）可能慢，首版不做优化，观察真机表现。
- Q2：`DataSpec.dataset` 的 `t_range` 不填时，默认全时段——对 CAMELS（1980–2014，35 年）可能很大，需不需要强制截断？首版不截断，由 agent 判断是否需要。
- Q3：floodevent reader 的 `read_ts_xrdataset_augmented()` 返回格式与常规不同（含事件元数据），产物 meta 需额外标注。