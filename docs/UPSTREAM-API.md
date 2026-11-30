# 上游接口清单与"可包装性"评估

> 目标：判断 `hydrodataset` / `hydrodatasource` 的每个现成接口，**能不能直接包成插件工具交给 agent 调用**。
> 依据：两包源码逐文件通读（78 个 py 文件，AST 解析 import 图），版本 0.3.0 / 0.3.0。
> 本文只描述**上游有什么**；我们的工具怎么设计见 `PLAN.md` §16–§17。

## 0. 可包装性分级标准

| 级别 | 含义 | 判断依据 |
|---|---|---|
| **A 直接包装** | 签名稳定、返回结构化数据（`xr.Dataset` / `DataFrame` / `dict` / `ndarray`）、无网络、无文件副作用 | 参数简单的纯读操作 |
| **B 需适配** | 能用但有阻碍：文件式 I/O（要造临时目录/CSV）、返回 matplotlib 图、依赖特定 CSV 头格式、需要联网或凭据、返回 torch 张量 | 需要一层胶水 |
| **C 不暴露** | 内部机制或抽象方法：缓存构建、`__init__` 副作用、只被部分子类实现的方法、私有工具 | 暴露了会误导模型 |

**通用转换层（所有 A 级接口都要经过）**：上游返回 `xr.Dataset`，而工具必须返回 JSON + 产物文件。
因此每个读接口都要配一层"xarray → 产物（CSV/NPZ + meta）+ 摘要（维度、变量、单位、时间范围）"。这层是**必须自己写**的，上游没有。

---

## 1. hydrodataset：Python API

### 1.1 解析与配置（4 个，全部 A 级）

| 接口 | 签名 | 功能 | 返回 | 级别 |
|---|---|---|---|---|
| `open_dataset` | `(dataset_id, *, source=None, ctx=None, **reader_kwargs)` | **唯一读取入口**：解析路径 + 动态导入 reader 类 + 实例化 | reader 实例 | **A** |
| `resolve_data_path` | `(dataset_id, *, source=None, ctx=None)` | 只做 id → 本地绝对路径 / `s3://` URI | `str` | **A** |
| `get_local_root` | `(settings=None)` | 本地数据根（`~/hydro_setting.yml` 的 `storage.local.root`） | `Path\|None` | **A** |
| `get_cache_dir` | `(settings=None)` | 缓存目录（缺配置回退 `~/.cache/hydrodataset`） | `Path` | **A** |
| `get_storage_config` / `get_s3_config` / `get_default_source` | `(settings=None)` | 存储块 / S3 块 / 默认 source | `dict` / `'local'` | A |
| `ResolverContext` | `(project_root, storage, registry, extra_registry_dicts, extra_reader_aliases)` | 冻结 dataclass，用于注入自定义注册表/别名 | — | B（我们只需要 `extra_*`，不必暴露） |
| `READER_ALIASES` | `Dict[str, Dict[str, str]]`（27 条） | 别名 → `{module, class, category}` | dict | **A**（`hydro_dataset list` 的数据源） |

### 1.2 跨数据集批量（`MultiDatasetReader`，A 级）

| 接口 | 签名 | 功能 | 返回 | 级别 |
|---|---|---|---|---|
| `MultiDatasetReader.__init__` | `(cache_dir=None, datasets=None, source='local')` | 编排多个数据集；`datasets=None` 时自动取全部已注册 | — | A |
| `.collect_all_ids` | `(force_refresh=False)` | 逐数据集 `read_object_ids()`，结果缓存到 `multi_dataset_ids.json` | `Dict[dataset_id, List[basin_id]]` | A |
| `.get_global_unique_ids` | `(id_mapping=None)` | 跨数据集去重，返回唯一 id 与重复 id | `(unique: dict, duplicates: dict)` | A |
| `.read_data` | `(gage_ids, t_range, variables=None)` | 按站号**扫描全部数据集**取数，key 形如 `"{id}@{dataset_id}"` | `Dict[str, DataFrame]` | A（异常只打印不抛，需外层补校验） |

> 注意：`datasets=None` 时它用 `Path.cwd()` 找注册表，**受当前工作目录影响**——工具里必须显式传 `datasets` 列表。
>
> ⚠️ **0.3.0 已知缺陷（实测源码核对）**：`read_data` 里 `ts_data = ds.read_ts_xrdataset(...)` 拿到的是
> `dict[time_unit, xr.Dataset]`，但紧接着写 `ts_data.sel(basin=sid).to_dataframe()`——dict 没有 `.sel`，
> 必抛 `AttributeError`；该异常又被 `except Exception as e: print(...)` 吞掉，所以 **`read_data` 恒返回 `{}`**，
> 且只打印不抛错（"静默空结果"）。另外维度名硬编码为 `basin`，station 类数据集（维度 `station`）同样失败。
> **插件不依赖它**：`hydro_series read_multi` 自实现（逐个数据集 `read_ts_xrdataset` + `xr.concat`）。

### 1.3 Reader 通用方法（A 级为主）

基类 `HydroDataset(uri, cache_path=None)`。`uri` 必须是**已存在目录或 `s3://`**，否则抛错；构造时会 `mkdir`。

| 接口 | 签名 | 功能 | 返回 | 级别 |
|---|---|---|---|---|
| `read_object_ids` | `()` | 流域/站点 id 列表 | `np.ndarray[str]` | **A** |
| `read_attr_xrdataset` | `(gage_id_lst=None, var_lst=None, to_numeric=True)` | 静态属性（流域维度）；`var_lst=None` 返回 `None`；缺站只 warn | `xr.Dataset` | **A** |
| `read_ts_xrdataset` | `(gage_id_lst=None, t_range=None, var_lst=None, sources=None)` | 时序（`basin × time`）；自动建缓存 | `xr.Dataset` | **A**（⚠️ `gage_id_lst=None` 会 TypeError，必须显式传） |
| `read_area` | `(gage_id_lst)` | 流域面积 | `xr.Dataset` | **A** |
| `read_mean_prcp` | `(gage_id_lst, unit='mm/d')` | 多年平均降水 | `xr.Dataset` | **A** |
| `get_available_static_features` | `()` | 可用静态变量名 | `list` | **A** |
| `get_available_dynamic_features` | `()` | 可用动态变量名（含数据源） | `dict` | **A** |
| `available_static_features` / `available_dynamic_features` | 属性 | 同上，属性形式 | `list` / `dict` | A |
| `get_name` | `()` | 数据集名 | `str` | A |
| `is_data_ready` | `()` | 本地文件是否齐全 | `bool` | **A**（`hydro_dataset status` 的核心） |
| `default_t_range` | 属性 | 默认时间范围 | `[start, end]` | A |
| `cache_attributes_xrdataset` / `cache_timeseries_xrdataset` | `()` | 构建 nc 缓存 | — | **C**（内部机制，工具按需触发即可） |
| `read_target_cols` / `read_relevant_cols` / `read_constant_cols` / `read_other_cols` 等 13 个抽象方法 | — | 老旧接口，**只有 `caravan.py` / `camels_pe.py` 实现** | — | **C**（其余 25 个 reader 调用即 `NotImplementedError`） |
| `download_data_source` | `()` | 下载 | — | **B**（只有部分 reader 实现；Caravan 构造期会自动下载！） |

### 1.4 CLI 与其对应的真实 API

CLI 是 Typer 薄壳，**不含数据逻辑**，每条命令都对应上面的 API。我们**不 shell 调 CLI**（打印给人看，不是结构化数据），只借用它证明"上游认为这些是独立操作"。

| CLI 命令 | 对应 API | 我们怎么用 |
|---|---|---|
| `list` | `READER_ALIASES`（CLI 实际读私有 `_DEFAULT_REGISTRY`） | 读 `READER_ALIASES` |
| `resolve <ds>` | `resolve_data_path()` | 同名 API |
| `info <ds>` | `open_dataset()` + `default_t_range` + `read_object_ids()` + `get_available_*` | 组合调用 |
| `ids <ds>` | `read_object_ids()` | 同名 API |
| `read-ts <ds> -g -v -t -o` | `read_ts_xrdataset()` + `to_netcdf`/`to_csv` | 同名 API + 我们自己的产物落盘 |
| `read-attr <ds> --vars -o` | `read_attr_xrdataset()` | 同名 API |
| `config` | `load_settings` / getters | 同名 API |

---

## 2. hydrodatasource：11 个 reader 别名

统一入口仍是 `open_dataset(dataset_id, ...)`；别名如下（`_HDS_READER_ALIASES`）。

### 2.1 `selfmade` — `SelfMadeHydroDataset(uri=None, time_unit=None, **kwargs)`

`kwargs`：`version`（只影响 timeseries 目录名与缓存前缀）、`offset_to_utc`、`trange4cache`。
`uri` 直接指向数据目录（不是父目录）；构造时**就会读一次属性文件**，缺文件/缺列直接抛错。

| 接口 | 签名 | 功能 | 返回 | 级别 |
|---|---|---|---|---|
| `read_site_info` | `()` | 站点表（**硬取 `basin_id` + `area` 两列**，缺则 KeyError） | `DataFrame` | **A** |
| `read_object_ids` | `(object_params=None)` | 流域 id | `np.ndarray` | **A** |
| `read_timeseries` | `(object_ids=None, t_range_list=None, relevant_cols=None, **kwargs)` | 原始时序（`[n_basin, n_time, n_var]`），含隐式清洗：降水负值截零、ERA5 ET 取负、MODIS ET ×0.1 | `dict[str, np.ndarray]` | **A**（行为不透明，需在文档里写清） |
| `read_attributes` | `(object_ids=None, constant_cols=None)` | 属性；两者皆空返回**原始 DataFrame** | `DataFrame` / `np.ndarray` | **A** |
| `read_ts_xrdataset` | `(gage_id_lst=None, t_range=None, var_lst=None)` | 时序为标准 xarray（`basin × time`，变量带 `units` attr） | `dict[unit, xr.Dataset]` | **A**（首选） |
| `read_attr_xrdataset` | `(gage_id_lst=None, var_lst=None)` | 属性 xarray | `xr.Dataset` | **A** |
| `read_area` / `read_mean_prcp` | `(gage_id_lst[, unit])` | 面积 / 多年平均降水 | `xr.Dataset` | **A** |
| `get_attributes_cols` / `get_timeseries_cols` | `()` | 可选变量名（会被 `units_info.json` 过滤） | `np.ndarray` / `dict` | **A** |
| `set_data_source_describe` | `()` | 目录结构（`DATA_DIR/TS_DIRS/ATTR_DIR/…`） | `OrderedDict` | B（诊断用，不必暴露） |
| `cache_*` / `cache_xrdataset` | — | 建缓存 | — | **C** |

### 2.2 `longterm` — `LongTermDataset`（继承 selfmade）

| 接口 | 功能 | 返回 | 级别 |
|---|---|---|---|
| `read_global_data(object_ids, t_range_list, var_lst)` | 读 `<uri>/attributes/global_data.csv` 并按流域 tile 成时序 | `dict` / `xr.Dataset` | **A** |
| `cache_global_dataset(...)` | 建缓存（写 `global_data.nc`） | — | C |

### 2.3 `forecast` — `SelfMadeForecastDataset`

| 接口 | 功能 | 返回 | 级别 |
|---|---|---|---|
| `read_forecast_xrdataset(gage_id_lst, t_range, var_lst, **kwargs)` | 预报数据，维度多一个 `lead_step` | `dict[unit, xr.Dataset]` | **A** |
| `read_forecast(object_ids, t_range_list, relevant_cols)` | 按流域返回 `date/forecast_date/*cols` 表 | `dict[basin, DataFrame\|None]` | **A** |
| `cache_forecast_xrdataset(...)` | 建缓存 | — | C |

### 2.4 `station` — `StationHydroDataset`

| 接口 | 功能 | 返回 | 级别 |
|---|---|---|---|
| `read_station_info()` | 站点元信息 + 流域-站点映射 | `(mapping_df, summary_df)` | **A** |
| `read_station_object_ids()` | 站点 id | `np.ndarray` | **A** |
| `read_basin_stations(basin_id)` | 某流域下的站点 | `DataFrame` | **A** |
| `read_basin_adjacency(basin_id)` | 站点邻接矩阵 | `DataFrame` | **A** |
| `read_station_timeseries(...)` / `read_station_ts_xrdataset(...)` | 站点时序（`station × time`） | `dict[unit, ndarray\|Dataset]` | **A** |
| `read_station_info_xrdataset()` | 上述信息的 xarray 版 | `(mapping_ds, summary_ds)` | A |
| `read_adjacency_xrdataset(basin_id)` | 邻接矩阵 xarray | `xr.Dataset` | A |
| `get_stations_by_basin(basin_id)` | 流域站点列表 | `list[str]` | A |
| `cache_all_station_data()` / `cache_station_*` / `cache_adjacency_*` | 建缓存 | — | C |

### 2.5 `tghydro` — `TgHydroDatasource`

⚠️ 构造末尾**立即构图**（networkx），文件不全时构造即失败。

| 接口 | 功能 | 返回 | 级别 |
|---|---|---|---|
| `read_graph_data(object_ids=None, as_numpy=False, include_optional=True)` | 河网有向图（`edge_index`/`node_ids`/`node_mask`/`upstream_indices`） | dict；默认返回 **torch 张量** | **B**（必须传 `as_numpy=True`，否则要装 torch） |
| `classify_nodes(basin_names=None)` | 源头节点 / 汇流节点分类 | `(source, confluence, mask)` | **A** |
| `read_intermediate_timeseries(...)` / `read_ts_xrdataset(prefer_intermediate=…, combine=…)` | 中间态（区间汇流）数据，或与基础数据合流 | `dict` / `xr.Dataset` | **B**（模式组合多，需在 schema 里收敛） |
| `read_attr_xrdataset(...)` | 属性，注入 `source` 变量区分 base/intermediate | `xr.Dataset` | B |
| `cache_intermediate_*` | 建缓存 | — | C |

### 2.6 其他专用 reader

| 别名 | 接口 | 功能 | 返回 | 级别 |
|---|---|---|---|---|
| `grdc` | `read_site_info()` | 站点与面积（要求 shp 恰有一个、有 `grdc_no` 列且升序） | `DataFrame` | **A** |
| `grdc` | `read_grdc_daily_data(...)` | 日流量 + 元信息（时间必须带 `Z` 的 UTC 串） | `(DataFrame, metadata)` | B（格式苛刻） |
| `grdc` | `read_streamflow_xrdataset(station_id_lst, time_range)` | 标准流量 xarray | `xr.Dataset` | **A** |
| `gages` | `read_site_info()` / `get_constant_cols()` / `read_attr_all()` / `read_relevant_cols()` / `read_target_cols()` | GAGES-II 站点、属性、7 个 forcing、流量 | `DataFrame` / `np.array` | **A** |
| `gages` | `prepare_usgs_data()` | 从 USGS 下载 | — | **B**（联网，本期不做） |
| `floodevent` | `extract_flood_events(df, include_peak_obs=True)` | 从单流域序列抽洪水场次 | `list[dict]` | **A** |
| `floodevent` | `load_1basin_flood_events(...)` / `read_ts_xrdataset_augmented(...)` | 读单流域事件 / 含"增强场次"的时序 | list / Dataset | B（依赖特定 CSV 头格式） |
| `floodevent` | `discover_augmented_files()` / `get_user_contributions_summary()` | 发现增强场次文件 / 用户贡献汇总 | list / DataFrame | A |
| `floodevent` | `check_event_data_nan(...)` | 事件数据缺测检查 | — | A |
| `rainfall` | `read_station_info()` / `read_basin_station_info(basin)` / `read_basin_rainfall(basin_ids)` / `read_basin_stations_rainfall(basin)` | 站点降雨与面雨量 | DataFrame / DataArray / Dataset | **A** |
| `rainfall` | `read_basin_rainfall_statistics()` | **`pass`，未实现** | — | **C** |
| `rsvrinflow` | `read_rsvr_info()` / `read_1rsvr_inflow(id)` / `read_rsvr_inflow()` | 水库信息与入库流量 | DataFrame / `xr.Dataset` | **A** |
| `crd` | `.reservoir_info`（构造即读） | 全球水库库容（**只有空间信息，无时序**） | `GeoDataFrame` | **B**（返回 GeoDataFrame，需转表） |

---

## 3. cleaner 层（全部 B 级：文件式接口）

共同点：`__init__(data_folder, ...)` 里 `data_folder` 是**单个 CSV 路径**（或目录），读成 `origin_df`，`anomaly_process()` 把结果写回 `<原文件名>_<方法名>.csv`。**不接 xarray**。

| 类 | 构造 | 方法 | 功能 |
|---|---|---|---|
| `StreamflowCleaner` | `(data_folder, window_size=14, stride=1, cutoff_frequency=0.035, time_step=1.0, iterations=3, sampling_rate=1.0, order=5, cwt_row=2)` | `.anomaly_process(methods=[…], output_file=…)` | 11 种平滑：`moving_average` / `kalman`（手写 KF）/ `moving_average_diff` / `robfit` / `lowpass` / `FFT` / `wavelet`（Morlet）/ `rolling_mean` / `EMA` / `ewma`；**所有方法都做总量守恒缩放**，末尾还原原始缺测位置 |
| `WaterlevelCleaner` | `(data_folder, grad_max=200, window_size=24)` | `.anomaly_process(methods=['moving_grad','roll'])` | 滑动众数补缺 + 汛期/非汛期双阈值梯度过滤 |
| `RainfallCleaner` | `(data_folder, output_folder)` | `.data_check_yearly()` / `.data_check_hourly_extreme()` / `._consistency_check()` / `._gradient_limit_check()` | 与 ERA5-Land 年降水比对、小时极值、长期恒定低值、梯度突变；各产出一个 CSV |
| `RainfallAnalyzer` | `(data_folder, output_folder, lower_bound=0, upper_bound=3000)` | 面雨量生成 + 出图 | 泰森面雨量 + 图 + 日志（**出图，B**） |
| `ReservoirInflowBacktrack` | `(data_folder, output_folder)` | `.rsvr_inflow_clean()` | 库容异常剔除 → Z–W 曲线拟合 → 水量平衡反推入库 → 负值窗口平抑 → 插值补缺 |

**适配方式**：我们写"序列 → 临时 CSV → cleaner → 读回 → 落 qc 产物 + 报告"，并把方法名/参数收敛成工具 schema（不能把 11 个方法名原样抛给模型）。

---

## 4. processor 层（A 级，最简单可用）

| 接口 | 签名 | 功能 | 返回 | 级别 |
|---|---|---|---|---|
| `rainfall_runoff_event_identify` | `(rain: Series, flow: Series, rain_min=0.02, max_window=100, multiple=24, flow_threshold=0.02)` | DMCA-ESR 11 步事件划分 | `DataFrame`（8 列：起止时刻、历时、雨量、径流量、径流系数） | **A** |
| `get_rr_events` | `(rain_df, flow_df, basin_area, max_window=100, max_flow_min=None)` | 批量版，按流量单位自动推 `multiple` | `dict[basin, DataFrame]` | **A** |
| `plot_rr_events` | `(rr_events, rain, flow, save_dir=None)` | 逐事件画双轴图 | — | **B**（出图，归 `hydro_plot`） |
| `calculate_thiesen_polygons` | `(stations, basin)` | 泰森多边形（Voronoi + clip） | `GeoDataFrame` | **A** |
| `basin_mean_func` | `(df, weights_dict=None)` | 面积权重加权/算术平均（含缺测回退规则） | `Series` | **A** |
| `stations_within_basin` | `(basin_gdf, station_gdf, buffer_m=0, basin_crs_epsg=3857)` | 流域内站点筛选 | `GeoDataFrame` | **A** |

---

## 5. 明确不包装的接口（C 级）与原因

| 接口 | 原因 |
|---|---|
| 所有 `cache_*_xrdataset()` | 内部缓存机制；工具读到不存在时上游会自动建，暴露反而让模型乱点 |
| `set_data_source_describe()` | 返回目录结构仅为诊断，对 agent 无意义 |
| `HydroDataset` 的 13 个抽象读方法（`read_target_cols` 等） | 25/27 个 reader 未实现，调用即 `NotImplementedError`；是遗留接口 |
| `download_data_source()` | 部分 reader 在**构造期**自动下载（Caravan）；显式暴露会误触发大流量下载 |
| `prepare_usgs_data()` | 联网 + 硬编码时间范围，本期不做 |
| `access_fs.spec_path` / `read_valid_data` | 内部读取原语 |
| `calculate_basin_offsets` / `cal_area_from_shp` / `minio_file_list` | 内部工具函数 |
| `RainfallReader.read_basin_rainfall_statistics()` | 上游空实现（`pass`） |
| `TgHydroDatasource` 的 torch 分支 | 需装 torch；用 `as_numpy=True` 绕过 |
| 所有 `__init__` 副作用 | 构造即读文件/即构图/即下载；包装时必须先做前置校验，不能把构造异常直接抛给模型 |

---

## 6. 结论：能直接用多少，要自己写多少

| 类别 | 数量（约） | 说明 |
|---|---|---|
| **A 级：可直接包成工具** | 40+ 个读取接口 | 读取、目录、属性、时序、事件、泰森、DMCA-ESR 都是现成的 |
| **B 级：需一层胶水** | 12 个 | 5 个 cleaner（文件式）、torch 图、GeoDataFrame、出图函数、联网下载 |
| **C 级：不应暴露** | 20+ 个 | 缓存构建、抽象方法、内部原语 |

**必然要自己写的 4 层胶水**：
1. `xr.Dataset` / `DataFrame` → 产物文件 + JSON 摘要（上游无产物概念）
2. 数据集登记表与就绪校验（上游只有 `datasets.yml` + resolver）
3. 单位归一与记录（上游单位写在各 reader 的 attrs 里，命名不统一）
4. cleaner 的"序列 ↔ 临时 CSV"适配

**结论**：**读取类能力基本不用自己写**，直接调 API 再套一层产物/摘要即可；真正要写代码的是**编排、单位、产物、错误分类**这四类"插件职责"，不是数据逻辑本身。