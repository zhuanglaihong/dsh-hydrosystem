# 数据统一管理方案（修订：双空间版）

> 目标：用一个模型管住两类数据——**公开数据集**（hydrodataset 的 CAMELS/Caravan 等）与**自制数据集**（hydrodatasource 的长序列/场次洪水/站点等），做到"一个入口、一套目录、一份索引、不复制、不乱"。
> 依据：两包源码通读 + `_with_hds_extras` / `ResolverContext` 的上游机制。
> **2026-11-30 修订**：数据集从插件空间（`$DSH_HOME/data/hydrosystem/`）移到静态仓库（`$DSH_HOME/hydrosystem/dataset/`），与 venv 分离。详见 `docs/ARCHITECTURE.md` §3。

---

## 1. 结论先行

| 问题 | 决定 |
|---|---|
| 数据放哪？ | **静态仓库** `$DSH_HOME/hydrosystem/dataset/`（与 venv 分离，不随插件卸载消失） |
| 公开与自制怎么摆？ | **同一个数据根下混放**，公开按上游 registry path、自制按 `<id>/`，靠"登记表 + resolver"区分 |
| 怎么统一访问？ | **全部走 `open_dataset(id)`**，自制数据集经 `extra_registry_dicts` 注入注册表 |
| 插件会不会复制数据？ | **不复制**。`register` 只登记路径 / 下载到数据根 |
| 已有数据在机器别处？ | 登记时记录绝对路径，`open_dataset` 直接指向，零拷贝 |
| 用户自己的数据怎么变成标准格式？ | 插件提供**模板文档 + 骨架目录 + 校验**，agent 自行判断如何转换（不提供万能转换器） |

---

## 2. 为什么"一个数据根 + 登记表"

上游已经给了这套模型，我们**顺着它**而不是另造一套：

1. `hydrodataset` 的 `_DEFAULT_REGISTRY`：`dataset_id → {reader, path}`，`path` 是**相对 `local.root` 的子目录**。
2. `hydrodatasource` 的 `_HDS_READER_ALIASES`（11 个 reader 别名）与样板注册。
3. `ResolverContext(storage, registry, extra_registry_dicts, extra_reader_aliases)` 是统一注入点。
4. `open_dataset(id, *, source, ctx, **reader_kwargs)` 是唯一读取入口。

**推论**：只要给一个 `local.root`（数据根），`open_dataset("camels_us")` 和 `open_dataset("我的长序列")` 走的是**同一条代码路径**。

---

## 3. 目录树（权威版）

```
# 静态仓库 —— 数据（用户资产，不随卸载消失）
$DSH_HOME/hydrosystem/
├── dataset/                           ← 数据根（local.root）
│   ├── CAMELS_US/                      ← camels_us（公开，上游 path="."，内部拼 CAMELS_US）
│   │   ├── camels_clim.txt …
│   │   └── basin_timeseries_v1p2_metForcing_obsFlow/…
│   ├── CARAVAN/Caravan/Caravan/        ← caravan（公开，上游 path 三段嵌套）
│   │   ├── attributes/{region}/…
│   │   ├── timeseries/{netcdf,csv}/{region}/…
│   │   └── shapefiles/{region}/…
│   ├── …其余 25 个公开数据集，各自原生布局
│   │
│   ├── <selfmade-longterm-1>/          ← 自制：长序列（reader="longterm" 或 "selfmade"）
│   │   ├── attributes/attributes.csv   # 必须 basin_id + area 两列
│   │   └── timeseries/1D/<basin>.csv   # 文件名==basin_id，首列==time
│   ├── <selfmade-event-1>/             ← 自制：场次洪水（reader="floodevent"）
│   └── <selfmade-station-1>/           ← 自制：站点（reader="station"）
│
├── artifacts/                          ← 图表与指标产物
├── calibrate/                          ← 率定结果（P11）
└── registry/datasets/<id>.json         ← 每数据集一份登记表（用户意图，卸载不能丢）

# 插件空间 —— 运行时状态（可重建）
$DSH_HOME/state/hydrosystem/locations.json        ← 所有路径的唯一权威表
$DSH_HOME/state/hydrosystem/runtime.json          ← venv 解释器与状态
$DSH_HOME/data/hydrosystem/venv/                  ← 自管环境（装错可重建）

# 缓存（上游 nc 缓存，可重建）
~/.cache/hydrodataset/
```

**四个根，三种性质**：

| 根 | 位置 | 性质 | 会不会丢 |
|---|---|---|---|
| `datasetsDir` | `$DSH_HOME/hydrosystem/dataset` | 用户数据（共享、可超大） | **不随插件卸载消失** |
| `registryDir` | `$DSH_HOME/hydrosystem/registry` | 数据集登记表（用户意图） | **不随插件卸载消失**；丢了无法从目录名推回 reader/timeUnit |
| `artifactsDir` | `$DSH_HOME/hydrosystem/artifacts` | 图表/指标产物（可 prune） | 可重算 |
| `stateRoot` / `dataRoot` | `$DSH_HOME/{state,data}/hydrosystem` | locations/runtime/venv | 可重建 |

---

## 4. 登记表结构（每数据集一份 `<stateRoot>/datasets/<id>.json`）

```jsonc
{
  "id": "camels_us",               // 唯一 id（公开=上游 id；自制=用户命名）
  "kind": "public",                // public | selfmade | event | station | forecast | longterm | tg
  "reader": "camels_us",           // reader 别名（对应 READER_ALIASES / _HDS_READER_ALIASES）
  "path": ".",                     // registry path（相对 datasetsDir；自制 = "<id>"）
  "uri": null,                     // 绝对路径。为 null 时 = datasetsDir/path；为绝对路径时直接用它（登记但不复制）
  "source": "local",               // local | download（下载来的）
  "timeUnit": ["1D"],
  "variables": {                   // 变量 → 原始单位（关键：不静默换算）
    "streamflow": "m^3/s",
    "precipitation": "mm/d"
  },
  "basins": ["01013500", "…"],     // 就绪后回填
  "basinCount": 671,
  "timeRange": ["1980-01-01", "2014-12-31"],
  "license": "Open (USGS/CU Boulder)",
  "preparedAt": "2026-11-30T...",
  "ready": true                     // is_data_ready() 的结果缓存
}
```

---

## 5. 统一访问：resolution 链路

```
插件工具 hydro_series / hydro_catalog
   │ 输入 dataset_id + basinId + variable + timeRange
   ▼
Python 侧（一次启动构造好 ctx）
   1. 读登记表目录 → 生成 extra_registry_dicts
   2. ctx = ResolverContext(
        storage = {"local": {"root": datasetsDir}, "default_source": "local"},
        extra_registry_dicts = [HDS_DATASETS 已有 + 自制登记表],
        extra_reader_aliases = _HDS_READER_ALIASES)
   3. reader = open_dataset(dataset_id, source="local", ctx=ctx, **reader_kwargs)
   4. 调 reader.read_*_xrdataset(...)
```

**好处**：公开与自制**零代码分支**——`open_dataset` 对两类都工作。

**单位处理（不静默换算）**：读取时把 `xr.Dataset` 里每个变量的 `attrs["units"]` 读出，与登记表比对，不一致就**记 warning 而不是悄悄换算**；真正换算交给 `hydro_convert`。

---

## 6. 数据下载

- `hydro_dataset register` 支持 `action: "download"`，下载 CAMELS-US / Caravan 等已知公开数据集。
- **下载前必须经用户确认**（数据集体积极大：Caravan 11.7 GiB、CAMELS-US 10–20 GB、HYSETS 30 GB+）；**超过 1 GiB 必须把体积与预计耗时原样告诉用户**，不要替他决定。
- 下载目标：`$DSH_HOME/hydrosystem/dataset/<数据集名>/`。
- 下载完成后自动登记 → `hydro_dataset list` 可见。

---

## 7. 自制数据：模板 + agent 自行转换（不提供万能工具）

见 `docs/SELF-MADE-DATASET.md`。流程：

1. 用户告诉 agent"我有数据在 /path/to/my/data"。
2. Agent 读 `docs/SELF-MADE-DATASET.md` 了解 SelfMadeHydroDataset 的目录和文件格式要求。
3. Agent 用自己的工具（bash/python/pandas/openpyxl）把数据转换成标准布局：
   ```
   <output>/
   ├── attributes/attributes.csv    # 必须 basin_id + area 两列
   └── timeseries/1D/<basin>.csv    # 首列 "time"，其余列 = 变量名
   ```
4. Agent 用 `hydro_inspect` 验证转换结果。
5. Agent 用 `hydro_dataset register --id mydata --path <output>` 登记。

**插件不做的事**：不猜列名、不猜时间格式、不猜分隔符、不猜单位。这些 agent 自己判断。

---

## 8. 缓存目录

上游 `HydroDataset.__init__` 里 `cache_path=None` 会调 `get_cache_dir()`（读 `~/hydro_setting.yml`，缺省 `~/.cache/hydrodataset`）。接受上游默认，不强制搬到 `cacheRoot`。

---

## 9. 三个数据工具（用户已确认）

| 工具 | 做什么 | 主要操作 |
|---|---|---|
| **hydro_dataset** | 管理登记（register/list/status/remove + download + create-template） | 登记本地目录 / 下载公开数据 / 生成骨架 / 列出已登记 / 查看状态 / 移除登记 |
| **hydro_catalog** | 查元数据（"有哪些流域、属性是什么"） | read_object_ids / read_attr_xrdataset / read_area / read_mean_prcp / station / tg / crd |
| **hydro_series** | 取时序（"某流域某时段流量/降水"） | read_ts_xrdataset / read_station_ts / read_grdc / read_forecast / rsvrinflow；`read_multi` 自实现（不用上游 `MultiDatasetReader.read_data`，见 `docs/UPSTREAM-API.md` §1.2 的已知缺陷） |

> `hydro_qc`（清洗）和 `hydro_events`（事件切分）延后，用户裁定"数据清洗之后再说，事件切分后续再加入"。

---

## 10. 交付顺序

1. **P8-1**：`hydrosystemRoot` 配置 + locations.json（双空间路径）+ `~/hydro_setting.yml` 接管 + doctor 自检 + 全量装（118MB）
2. **P8-2**：登记表读写 + `hydro_dataset`（register/list/status/remove；register 支持 3 种子操作：本地目录 / download / create-template）
3. **P8-3**：`hydro_catalog` + `hydro_series`（统一 `open_dataset` 链路 + 产物落盘）+ `docs/SELF-MADE-DATASET.md`
