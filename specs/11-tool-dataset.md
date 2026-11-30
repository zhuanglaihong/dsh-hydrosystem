# 11 — 工具 `hydro_dataset`：数据集登记管理

> 状态：draft（rev2，已按 SDD 审阅意见修订）
> 阶段：P8-2
> 依赖：10-env-data
> 对应实现：`src/packages/hydrodataset/tools/dataset.{js,logic.js}` · `src/data/registry.js`

## 1. 背景与范围

`hydro_dataset` 是数据层的入口：agent 用它登记数据集，之后 `hydro_catalog` / `hydro_series` 才能读取。**它只管理登记表，不动数据文件。**

### 1.1 登记表放哪儿（rev2 关键裁决）

登记表放**静态仓库**：`<hydrosystemRoot>/registry/datasets/<id>.json`。

rev1 把它放在 `stateRoot/datasets/`（插件空间，卸载即消失）是设计漏洞：数据本身在静态仓库会保留，但「这个目录是我的数据集、用哪个 reader、时间步长是什么」这个**用户意图**会随卸载一起消失，且无法从任何地方推回来（自制数据的 reader/timeUnit 无法只从目录名推断）。按 §10-1.1 的判断标准（丢了能否自动重建），它属于静态仓库。

配套兜底：`hydro_workspace status` 的 `dataLayer.orphanDirs` 会列出「`datasetsDir` 下存在但未登记」的目录（specs/10 R12），给用户重新登记的线索。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'register_local' \| 'download' \| 'create_template' \| 'list' \| 'status' \| 'remove'` | ✅ | — | 操作（6 个） |
| `id` | string | register_local / status / remove 必填；download 用作目标数据集 id | — | 数据集唯一标识，须匹配 `^[a-z0-9][a-z0-9._-]{0,63}$` |
| `path` | string | register_local / create_template 必填 | — | 数据目录绝对路径（**不复制**，只记录） |
| `reader` | string | 自制数据集 register_local 必填 | — | reader 别名，如 `selfmade` / `longterm` / `station` / `floodevent` |
| `timeUnit` | string | 自制数据集 register_local / create_template 必填 | — | `1h` / `3h` / `1D` / `8D` / `1M`（**单值**，内部转成 `[unit]` 数组） |
| `dataset` | string | action=download 必填 | — | 要下载的公开数据集 id |
| `kind` | string | list 可选 | — | 过滤：`public` / `selfmade` / `station` / `event` / `forecast` |
| `basins` | string[] | create_template 可选 | — | 预写入 `attributes.csv` 的 basin_id 行 |
| `variables` | string[] | create_template 可选 | — | 预建的上游变量文件名（如 `streamflow.csv`，可省） |

> **为什么 `timeUnit` 是单值而不是数组**：上游 `SelfMadeHydroDataset(uri, time_unit)` 要求 **list**（传 str 会逐字符迭代 → `ValueError`）。但让 agent 填 `["1D"]` 是没必要的噪声——输入收单值，落盘与调用时转 `["1D"]`。登记表里字段名是 `timeUnits: string[]`，与上游一致。

### 2.2 action 语义

#### register_local（登记已有本地目录）

- `path` 必须存在且是目录（R1）。
- 若 `id` 命中公开数据集别名（`hydrodataset.configs.data_resolver.READER_ALIASES` 的 27 条之一）→ `kind:"public"`，`reader` 自动取该 id，`timeUnit` 不需要。
- 否则视为自制/外部数据集：
  - `id` 未命中公开别名 且 未给 `reader` → `INVALID_INPUT`（R2）。
  - `reader` ∈ `selfmade|longterm|station|tghydro|grdc|gages|forecast|rainfall|crd|rsvrinflow|floodevent` 之一；自制目录结构的数据集用 `selfmade`，此时 `timeUnit` 必填。
- **只验证轻量就绪**（`ready` 的语义见 §2.3），不扫描 basin 数量、不读时间范围（那是 `status` 的职责，对 CAMELS 671 个流域逐文件扫描太慢）。
- 同 `id` 已登记 → 覆盖 + warning「已更新已有登记」（R3）。

#### download（下载公开数据集）

- 首版只支持 `caravan`（上游 `Caravan.__init__` 会自动下载）。
- **必须先经用户确认**：工具本身不弹确认，规则是 agent 调用前必须向用户说明体积与许可；工具在返回里显式给出 `estimatedBytes` 与 `requiresUserConsent:true`，并拒绝在 `confirm:true` 未给出时执行（R6）。
- 下载目标：`<datasetsDir>/<id>/`，完成后自动写登记表。
- **CAMELS 系列不在本工具范围**：camels_us 等需要 aqua-fetch 单独下载，本工具只负责 `register_local` 指向已下载目录（R7）。

#### create_template（生成自制数据骨架）

在 `path` 下生成 SelfMadeHydroDataset 标准结构：

```
<path>/
├── attributes/attributes.csv          # 表头 basin_id,area（basins 给定时预填行）
└── timeseries/<timeUnit>/             # 空目录
```

`<path>` 必须**不存在**（R8，避免覆盖用户数据）。

#### list（列出已登记数据集）

扫 `registryDir/datasets/*.json`。`kind` 过滤是 AND 语义。登记表目录不存在 → 空列表（R9）。某份 JSON 损坏 → 跳过 + `skippedCorrupt++`（R10）。

#### status（查看就绪状态）

读登记表 + 做一次完整就绪检查（目录存在、`attributes/attributes.csv` 可读且有 `basin_id`/`area` 列、`timeseries` 存在），并**填充** `basinCount` 与 `timeRange`（从 attributes 行数与 timeseries 首末时间）。

#### remove（移除登记）

只删登记表，**不动数据文件**（R5）。

### 2.3 返回

```js
// register_local
{
  action: 'register_local',
  registered: {
    id, kind,            // 'public' | 'selfmade' | 'station' | ...
    reader,              // 实际使用的 reader 别名
    path,                // 绝对路径（原样记录）
    timeUnits,           // string[]，公开数据集为 null
    ready,               // 轻量就绪：path 是目录 && （自制时 attributes.csv 可读）
    basinCount: null,    // register 阶段不扫描 → 恒 null
    timeRange: null,     // 同上
  },
  warnings: string[],
  hints: string[],
}

// download
{
  action: 'download',
  dataset: string,
  downloaded: { path, bytes, files, durationMs },
  registered: { /* 同 register_local */ },
  requiresUserConsent: boolean,
  estimatedBytes: number | null,
  hints: string[],
}

// create_template
{
  action: 'create_template',
  path, timeUnit,
  structure: string[],        // 创建的相对路径列表
  rows: number,               // attributes.csv 里预填的 basin 行数
  hints: string[],
}

// list
{
  action: 'list',
  items: Array<{ id, kind, reader, timeUnits, ready, path, hints }>,
  total: number,
  skippedCorrupt: number,
  hints: string[],
}

// status
{
  action: 'status',
  dataset: {
    id, kind, reader, path, timeUnits,
    variables: Record<string, string>,   // 变量名 → 单位（从 timeseries/<unit>_units_info.json 读）
    basinCount: number | null,
    timeRange: [string, string] | null,
    ready: boolean,
    missing: string[],                   // 缺失项，如 ['attributes/attributes.csv']
    license: string | null,
    preparedAt: string | null,
  },
  hints: string[],
}

// remove
{ action: 'remove', removed: string, dataUntouched: true, hints: string[] }
```

### 2.4 登记表格式（`<registryDir>/datasets/<id>.json`）

```jsonc
{
  "schemaVersion": 1,
  "id": "my-basin-set",
  "kind": "selfmade",              // public | selfmade | station | event | forecast | ...
  "reader": "selfmade",
  "path": "/Users/me/data/my-basin-set",   // 绝对路径，原样记录
  "timeUnits": ["1D"],             // 与上游 time_unit 同名同型（list）
  "variables": { "streamflow": "mm/d" },
  "basinCount": null,
  "timeRange": null,
  "license": null,
  "preparedAt": "2026-11-30T12:00:00Z",
  "createdAt": "...",
  "updatedAt": "..."
}
```

`basinCount` / `timeRange` / `variables` 由 `status` 填充；`register_local` 不填（保持 null）。

### 2.5 与上游 resolver 的绝对路径冲突（rev2 新增，实现必读）

上游 `hydrodataset.configs.data_resolver._validate_relative_path` **禁止绝对路径**、`..`、`://`，且 `_resolve_local()` 恒为 `storage.local.root / relative_path`。但 `SelfMadeHydroDataset(uri=...)` 的 docstring 明确接受「Absolute URI pointing directly to the data directory」。

因此本插件对两类数据集走**两条不同入口**，避开发明不存在的机制：

| 数据集 | 入口 | 说明 |
|---|---|---|
| 公开内置数据集（27 个别名） | `open_dataset(id, ctx=ResolverContext(project_root=…, storage={'local':{'root': datasetsDir}}))` | 走注册表的相对路径，合规 |
| 已登记的本地/自制数据集 | **直接构造 reader 类**：`SelfMadeHydroDataset(uri=<绝对 path>, time_unit=timeUnits)` 等 | 绕开 registry 的绝对路径禁令；`uri` 本来就接受绝对路径 |

登记表里存**绝对路径**（用户视角最直观、零拷贝），转换在读取层做，不在登记层做。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `register_local` 的 `path` 不存在 / 不是目录 → `INVALID_INPUT` |
| R2 | 自制数据集缺 `reader` → `INVALID_INPUT` + 可用 reader 列表；缺 `timeUnit`（reader=selfmade/longterm/station/floodevent 时）→ `INVALID_INPUT` |
| R3 | `id` 已登记 → 覆盖写 + warning「已更新已有登记」 |
| R4 | `id` 不匹配 `^[a-z0-9][a-z0-9._-]{0,63}$` → `INVALID_INPUT`（不静默规范化，避免两个不同输入撞成同一个 id） |
| R5 | `remove` 只删登记表，不删数据；未登记的 id → `INVALID_INPUT` |
| R6 | `download` 在 `confirm !== true` 时**不执行下载**，返回 `INVALID_INPUT` + 体积估算 + 许可提示（下载前必须用户确认） |
| R7 | `download` 对非 caravan 的 id → `INVALID_INPUT`，message 说明 CAMELS 类需 aqua-fetch 在外部下载后用 `register_local` 登记 |
| R8 | `create_template` 的 `path` 已存在 → `INVALID_INPUT`（不覆盖） |
| R9 | `list` 在登记表目录不存在时返回 `items:[], total:0`，不抛错 |
| R10 | `list` 遇到损坏 JSON → 跳过 + `skippedCorrupt++` + hints 含文件名 |
| R11 | 登记表目录不可写 → `INTERNAL`（磁盘权限是环境问题，不是输入问题） |
| R12 | **并发安全**（字段名 `isConcurrencySafe`，与既有工具一致）：`list`=true、`status`=true；`register_local`=false、`download`=false、`create_template`=false、`remove`=false |
| R13 | `download` 为长任务：超时用 `installTimeoutMs` 同量级（默认 900s），进度写 `<stateRoot>/download-progress.json` |
| R14 | `status` 对 `ready:false` 必须给 `missing` 数组，不能只说"未就绪" |

## 4. 错误与 hints

| 场景 | code | hints |
|---|---|---|
| path 不存在 | `INVALID_INPUT` | 「路径 <path> 不存在，请提供已有数据目录的绝对路径」 |
| path 是文件 | `INVALID_INPUT` | 「路径 <path> 是文件，数据集登记需要一个目录」 |
| id 非法 | `INVALID_INPUT` | 「数据集 id 只能用小写字母/数字/点/下划线/连字符，且以字母或数字开头，如 my-basin-set」 |
| 自制缺 reader | `INVALID_INPUT` | 「自制数据集需要指定 reader（selfmade/longterm/station/...），完整列表见工具描述」 |
| 自制缺 timeUnit | `INVALID_INPUT` | 「reader=selfmade 需要指定时间步长（1h/3h/1D/8D/1M）」 |
| download 未确认 | `INVALID_INPUT` | 「下载 <id> 约 <N> MB，需要用户确认后传 confirm:true 才会执行」 |
| download 非 caravan | `INVALID_INPUT` | 「<id> 不支持自动下载。CAMELS 系列请先用 aqua-fetch 下载，再用 register_local 登记目录」 |
| download 网络失败 | `UPSTREAM_ERROR` | 「下载失败（<错误>），请检查网络后重试」 |
| remove 未登记 | `INVALID_INPUT` | 「数据集 <id> 未登记；可用集见 hydro_dataset list」 |
| create_template 已存在 | `INVALID_INPUT` | 「目录 <path> 已存在，请选择空目录或新路径（本工具不覆盖已有数据）」 |
| 登记表不可写 | `INTERNAL` | 「无法写入登记表目录 <path>，请检查磁盘权限」 |

## 5. 配置项

`hydrosystemRoot` · `datasetsDir` · `registryDir` · `stateRoot`（来自 10-env-data）

## 6. 验收用例

### 6.1 单元测试（注入 fake io，先红后绿）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-11-01 | fake io：path 是存在的目录，含 attributes/attributes.csv 与 timeseries/1D/ | `register_local {id:'t1', path, reader:'selfmade', timeUnit:'1D'}` | 写入 `<registryDir>/datasets/t1.json`；`timeUnits:['1D']`（数组）；`ready:true`；`basinCount:null` |
| TC-11-02 | 同上，重复登记 | 同参数 | 覆盖写；`warnings` 含「已更新已有登记」 |
| TC-11-03 | path 不存在 | `register_local` | `INVALID_INPUT` |
| TC-11-04 | path 是文件 | `register_local` | `INVALID_INPUT` |
| TC-11-05 | `id:'Bad ID!'` | `register_local` | `INVALID_INPUT`（不静默规范化） |
| TC-11-06 | `id` 是公开别名 `camels_us`（无 reader/timeUnit） | `register_local` | 成功；`kind:'public'`、`reader:'camels_us'`、`timeUnits:null` |
| TC-11-07 | 自制数据但缺 reader | `register_local` | `INVALID_INPUT` + 列出可用 reader |
| TC-11-08 | reader=selfmade 但缺 timeUnit | `register_local` | `INVALID_INPUT` |
| TC-11-09 | 无任何登记 | `list` | `items:[], total:0` |
| TC-11-10 | 已登记 3 个（2 selfmade、1 public） | `list {kind:'selfmade'}` | `total:2` |
| TC-11-11 | 3 个登记表中 1 个 JSON 损坏 | `list` | `total:2`、`skippedCorrupt:1`、hints 含文件名 |
| TC-11-12 | 已登记 t1 | `status {id:'t1'}` | `basinCount` 与 `timeRange` 被填充；`ready:true` |
| TC-11-13 | 已登记 t1 但 attributes.csv 被删 | `status {id:'t1'}` | `ready:false`；`missing` 含 `attributes/attributes.csv` |
| TC-11-14 | 未登记 | `status {id:'ghost'}` | `INVALID_INPUT` |
| TC-11-15 | 已登记 t1 | `remove {id:'t1'}` | 登记表删除；`dataUntouched:true`；path 目录仍存在（fake io 断言无删除调用） |
| TC-11-16 | 未登记 | `remove {id:'ghost'}` | `INVALID_INPUT` |
| TC-11-17 | path 不存在（新建） | `create_template {path, timeUnit:'1D', basins:['b1','b2']}` | 创建 `attributes/attributes.csv`（表头 `basin_id,area` + 2 行）与 `timeseries/1D/`；`rows:2` |
| TC-11-18 | path 已存在 | `create_template` | `INVALID_INPUT` |
| TC-11-19 | caravan，`confirm` 未给 | `download {dataset:'caravan'}` | `INVALID_INPUT` + `estimatedBytes` + 「需确认」；**无任何网络调用**（fake run 断言调用次数 0） |
| TC-11-20 | `dataset:'camels_us'` | `download` | `INVALID_INPUT` + hint 提到 aqua-fetch |
| TC-11-21 | 登记表目录不可写（fake io 抛 EACCES） | `register_local` | `INTERNAL` |
| TC-11-22 | schema 一致性 | 把 TC-11-01/09/12/17/19 的真实返回喂 `output.schema` | 全部通过（防 schema 与 logic 脱节） |

### 6.2 真机验收（P8-2 阶段末 smoke）

| ID | 动作 | 期望 |
|---|---|---|
| TC-11-23 | 真机 `create_template` → 填 2 个 basin 的 csv → `register_local` → `status` | `ready:true`、`basinCount:2`、`timeRange` 非空 |
| TC-11-24 | `list` | 含该数据集；`hydro_workspace status` 的 `dataLayer.registeredDatasets` 同步 +1 |
| TC-11-25 | `remove` 后 `list` | 登记消失；数据目录仍在磁盘 |

## 7. 未决问题

- Q1：`download` 首版只支持 caravan。CAMELS 系列经 aqua-fetch 在外部下载后 `register_local`。若用户希望插件内一键下载 CAMELS，P9 再做（要处理 aqua-fetch 的 API 与 2GB+ 体积）。
- Q2：`status` 扫描 `basinCount`/`timeRange` 对 CAMELS（671 basin）的耗时未实测。若太慢，改为只读 `attributes.csv` 行数（O(1)）+ timeseries 首末文件的时间列首末行（O(2)），不逐文件遍历。
- Q3：登记表要不要支持 `fingerprint`（内容指纹）用于"数据变了"的提示？首版不做（成本高、收益低），靠 `status` 的 `updatedAt` 与用户自查。