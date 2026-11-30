# 数据统一管理方案

> 目标：用一个模型管住两类数据——**公开数据集**（hydrodataset 的 CAMELS/Caravan 等）与**自制数据集**（hydrodatasource 的长序列/场次洪水/站点等），做到"一个入口、一套目录、一份索引、不复制、不乱"。
> 依据：两包源码通读 + `_with_hds_extras` / `ResolverContext` 的上游机制。

---

## 1. 结论先行

| 问题 | 决定 |
|---|---|
| 数据放插件目录还是 DSH 下？ | **独立 `datasetsDir`**，默认 `$DSH_HOME/data/hydrosystem/dataset`，可配置到任意绝对路径（含已有数据目录） |
| 公开与自制怎么摆？ | **同一个数据根下混放**，公开按上游 registry path、自制按 `<id>/`，靠"登记表 + resolver"区分，不靠物理子目录区分 |
| 怎么统一访问？ | **全部走 `open_dataset(id)`**，自制数据集经 `extra_registry_dicts` 注入注册表 |
| 插件会不会复制数据？ | **不复制**。`prepare` 只登记路径 / 未来下载到数据根 |

---

## 2. 为什么"一个数据根 + 登记表"，而不是"公开/自制两个目录"

上游已经给了这套模型，我们**顺着它**而不是另造一套：

1. `hydrodataset` 的 `_DEFAULT_REGISTRY`：`dataset_id → {reader, path}`，`path` 是**相对 `local.root` 的子目录**（`camels_us` 是 `.`，`caravan` 是 `CARAVAN/Caravan/Caravan`）。
2. `hydrodatasource` 的 `_HDS_READER_ALIASES`（11 个 reader 别名）与 `HDS_DATASETS`（用 `extra_registry_dicts` 把 `songliao_event` 注册进去的**样板**）。
3. `ResolverContext(storage, registry, extra_registry_dicts, extra_reader_aliases)` 是统一注入点。
4. `open_dataset(id, *, source, ctx, **reader_kwargs)` 是唯一读取入口，`resolve_data_path` 是 id→路径。

**推论**：只要给一个 `local.root`（数据根），把公开数据集按上游原样放进去、把自制数据集也放进去并注册，`open_dataset("camels_us")` 和 `open_dataset("我的长序列")` 走的是**同一条代码路径**。

"公开 vs 自制"是**语义**（kind 字段），不是物理分区——物理分区会逼我们改上游写死的 registry path（camels_us 的 `.` + 代码内部拼 `CAMELS_US/`），反而乱。

---

## 3. 目录树（权威版）

```
# ① 数据根（local.root）—— 用户数据，独立于插件软件/产物
<datasetsDir>/                          ← 默认 $DSH_HOME/data/hydrosystem/dataset，可配置
├── CAMELS_US/                           ← camels_us（公开，上游 path="."，内部拼 CAMELS_US）
│   ├── camels_clim.txt …
│   └── basin_timeseries_v1p2_metForcing_obsFlow/…
├── CARAVAN/Caravan/Caravan/             ← caravan（公开，上游 path 三段嵌套）
│   ├── attributes/{region}/…
│   ├── timeseries/{netcdf,csv}/{region}/…
│   └── shapefiles/{region}/…
├── …其余 25 个公开数据集，各自原生布局
│
├── <selfmade-longterm-1>/               ← 自制：长序列（reader="longterm" 或 "selfmade"）
│   ├── attributes/attributes.csv        # 必须 basin_id + area 两列
│   └── timeseries/1D/<basin>.csv        # 文件名==basin_id，首列==time
├── <selfmade-event-1>/                  ← 自制：场次洪水（reader="floodevent"）
│   ├── attributes/…
│   └── timeseries/…
└── <selfmade-station-1>/                ← 自制：站点（reader="station"）

# ② 登记表（插件权威索引，落在 stateRoot，非上游概念）
<stateRoot>/datasets/<id>.json           ← $DSH_HOME/state/hydrosystem/datasets/<id>.json
# 内容见 §4

# ③ 产物（已有产物库，不改）
<dataRoot>/artifacts/<dataset>/<basin>/{series|attrs|qc|events}/<key8>/

# ④ 缓存（上游 nc 缓存，接受默认 ~/.cache/hydrodataset，可重建）
~/.cache/hydrodataset/
```

**三个根，三种性质，绝不混**：

| 根 | 位置 | 性质 | 会不会丢 |
|---|---|---|---|
| `datasetsDir` | `$DSH_HOME/data/hydrosystem/dataset` | 用户数据（共享、可超大） | 重装插件**不丢**；需用户自行备份 |
| `stateRoot` | `$DSH_HOME/state/hydrosystem` | 登记表 + 运行时状态 | 可重建（prepare 重扫） |
| `dataRoot` | `$DSH_HOME/data/hydrosystem` | venv + 产物 | 可重建 / 可 prune |

---

## 4. 登记表结构（每数据集一份 `<stateRoot>/datasets/<id>.json`）

```jsonc
{
  "id": "camels_us",               // 唯一 id（公开=上游 id；自制=用户命名）
  "kind": "public",                // public | selfmade | event | station | forecast | longterm | tg
  "reader": "camels_us",           // reader 别名（对应 READER_ALIASES / _HDS_READER_ALIASES）
  "path": ".",                     // registry path（相对 datasetsDir；自制 = "<id>"）
  "uri": null,                     // 对外登记的是 path；resolve 后才是绝对路径
  "source": "local",               // local | download（未来）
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

**登记表是插件自己的层，上游没有**——它解决四件事：① 自制数据集的名字→路径映射；② 变量与**原始单位**的权威记录；③ 就绪/未就绪状态；④ 给 `hydro_dataset list` 提供结构化数据（而不是读上游的别名 dict）。

---

## 5. 统一访问：resolution 链路

```
插件工具 hydro_series / hydro_catalog
   │ 输入 dataset_id + basin + variable + t_range
   ▼
Python 侧（一次启动构造好 ctx）
   1. 读登记表目录 → 生成 extra_registry_dicts =
        { "<自制id>": {"reader": "<别名>", "path": "<id>"}, … }
   2. ctx = ResolverContext(
        storage = {"local": {"root": datasetsDir}, "default_source": "local"},
        extra_registry_dicts = [HDS_DATASETS 已有 + 自制登记表],
        extra_reader_aliases = _HDS_READER_ALIASES)
   3. reader = open_dataset(dataset_id, source="local", ctx=ctx, **reader_kwargs)
        # camels_us → 上游 _DEFAULT_REGISTRY 命中，path="."，uri=datasetsDir
        # 自制 id → extra_registry_dicts 命中，path="<id>"，uri=datasetsDir/<id>
   4. 调 reader.read_*_xrdataset(...)
```

**好处**：公开与自制**零代码分支**——`open_dataset` 对两类都工作；新增一个自制数据集 = 往登记表加一份 json，不需要改代码。

**单位处理（不静默换算）**：读取时把 `xr.Dataset` 里每个变量的 `attrs["units"]` 读出（上游已写，如 CAMELS-US `m^3/s`、Caravan `mm/day`），与登记表比对，不一致就**记 warning 而不是悄悄换算**；真正换算交给 `hydro_convert`。这样 NSE 永远不会在错误单位上算出。

---

## 6. 缓存目录的取舍

上游 `HydroDataset.__init__` 里 `cache_path=None` 会调 `get_cache_dir()`（读 `~/hydro_setting.yml`，缺省 `~/.cache/hydrodataset`），**不走 ResolverContext 的 storage**。因此：

- **接受缓存落在 `~/.cache/hydrodataset`**（上游默认）。理由：缓存可重建、本来就在用户 cache 目录、不折腾上游。
- 不强制改缓存位置；将来若确需隔离，再显式给支持 `cache_path` 的那 6 个 reader 传参，其余保持默认。

---

## 7. 与现有配置的关系（避免与 0.2.0 已上线的东西冲突）

| 现有（0.2.0） | 本次新增 | 关系 |
|---|---|---|
| `dataRoot` = venv + artifacts | `datasetsDir` = 数据 | 数据**独立**出来，避免被"重装/prune"波及 |
| `stateRoot` = runtime/logs/locks | 登记表 `stateRoot/datasets/` | 顺带长在 state 里 |
| `cacheRoot` = 临时请求 | 上游 nc 缓存在 `~/.cache/hydrodataset` | 不占用我们 cacheRoot |

新增配置项：`datasetsDir`（默认 `$DSH_HOME/data/hydrosystem/dataset`，`defaultRoots()` 补一行），进 `src/config.js` schema + `cordis.patch.yml`。

---

## 8. 交付顺序（继续沿用 §16 P8-1..P8-6）

1. **P8-1**：`datasetsDir` 配置 + 锁文件全量装（≈118 MB）+ doctor 自检
2. **P8-2**：登记表读写 + `hydro_dataset`（register/list/status/remove；`register` 只登记本地目录，先不做下载）
3. **P8-3**：`hydro_catalog` + `hydro_series`（统一 `open_dataset` 链路 + 产物落盘）
4. **P8-4**：公开数据集（CAMELS-US / Caravan）接入验证
5. **P8-5**：`hydro_qc`
6. **P8-6**：`hydro_events`

---

## 9. 三个仍待你拍板的点（累积更新）

1. **`datasetsDir` 默认值**：接受 `$DSH_HOME/data/hydrosystem/dataset`（独立于插件），还是就用 `$DSH_HOME/data/hydrosystem/datasets`（插件内）？
2. **数据侧工具数量**：5 个（dataset / catalog / series / qc / events）还是合并成 4 个？
3. **缓存目录**：接受上游默认 `~/.cache/hydrodataset`，还是强制搬到 `cacheRoot`？