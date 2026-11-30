# 11 — 工具 `hydro_dataset`：数据集注册管理

> 状态：draft
> 阶段：P8-2
> 依赖：10-env-data（全量装 + locations.json）
> 对应实现：`src/packages/hydrodataset/tools/dataset.logic.js` · `dataset.js`

## 1. 背景与范围

`hydro_dataset` 是数据层的入口工具——agent 用它登记数据集，之后 `hydro_catalog` 和 `hydro_series` 才能读取。它只管理**登记表**，不动数据文件。

登记表 = `$DSH_HOME/state/hydrosystem/datasets/<id>.json`，每数据集一份。格式已在 `docs/DATA-MANAGEMENT.md` §4 定稿。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'register' \| 'list' \| 'status' \| 'remove'` | ✅ | — | 操作 |
| `id` | string | register/status/remove 时必填 | — | 数据集唯一标识 |
| `path` | string | register_local 时必填 | — | 数据目录绝对路径（不复制） |
| `reader` | string | register_local 自制数据必填 | — | reader 别名（selfmade/longterm/floodevent/station/…） |
| `timeUnit` | string | register_local 自制数据必填 | — | 1h / 3h / 1D / 8D / 1M |
| `dataset` | string | action=download 时必填 | — | 要下载的公开数据集 id（如 camels_us） |
| `source` | string | download 可选 | "local" | — |
| `kind` | string | list 可选 | — | 过滤：public / selfmade / station / event / … |
| `basins` | string[] | create_template 可选 | — | 预创建的 basin_id 列表 |
| `variables` | string[] | create_template 可选 | — | 预创建的变量名列 |

### 2.2 action 语义

#### register_local（登记已有本地目录）

- 如果 `id` 是已知公开数据集（在 `_DEFAULT_REGISTRY` 里），`reader` 和 `timeUnit` 自动推断，用户不用填。
- 如果 `id` 不在公开注册表里 → 自制数据集，`reader` + `timeUnit` 必填。
- `path` 必须是绝对路径且存在（目录）。不复制数据，只记录 `uri`。
- 登记表写入 `stateRoot/datasets/<id>.json`，字段见 DATA-MANAGEMENT.md §4。

#### download（下载公开数据集）

- 前置：`id` 必须是已知可下载的数据集（camels_us / caravan / …）。
- **必须经用户确认**——触发下载前 agent 应明确告知体积和许可。
- 下载目标：`$DSH_HOME/hydrosystem/dataset/<数据集名>/`。
- 下载完成后自动调 `register_local` 登记。

#### create_template（生成自制数据骨架）

- 在 `path` 下生成 SelfMadeHydroDataset 标准目录结构：
  ```
  <path>/
  ├── attributes/attributes.csv    # basin_id,area（带表头）
  └── timeseries/<timeUnit>/       # 空目录
  ```
- `attributes.csv` 如果给了 `basins`，预先填入 basin_id 行（area 留空或填 0）。

#### list（列出所有已登记数据集）

- 扫描 `stateRoot/datasets/*.json`，解析每份登记表。
- `kind` 过滤是 AND 语义。
- 返回每条的摘要：id、kind、reader、basinCount、timeRange、ready、source。

#### status（查看某个数据集的就绪状态）

- 读登记表 + 调 `is_data_ready()`（检查数据目录是否存在、attributes.csv 是否可读、时序文件是否存在）。
- 返回完整登记表内容 + ready 布尔值 + 缺失项列表。

#### remove（移除登记）

- 只删 `stateRoot/datasets/<id>.json`，**不动数据文件**。
- 如果数据集不存在 → `INVALID_INPUT`。

### 2.3 返回

```js
// register
{
  action: 'register',
  registered: { id, kind, reader, path, timeUnit, basins: string[] | null, basinCount: number | null,
                timeRange: string[] | null, ready: boolean },
  warnings: string[]
}

// list
{
  action: 'list',
  items: Array<{ id, kind, reader, basinCount: number|null, timeRange: string[]|null, ready: boolean, source: string }>,
  total: number, hints: string[]
}

// status
{
  action: 'status',
  dataset: { id, kind, reader, path, uri: string, timeUnit, variables: Record<string,string>,
             basins: string[]|null, basinCount: number|null, timeRange: string[]|null,
             ready: boolean, missing: string[], license: string|null, preparedAt: string|null },
  hints: string[]
}

// remove
{ action: 'remove', removed: string, hints: string[] }

// create_template
{ action: 'create_template', path: string, structure: string[], hints: string[] }
```

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `register_local` 的 `path` 必须存在且为目录 → 否则 `INVALID_INPUT`（"path 不存在或不是目录"） |
| R2 | `register_local` 对已登记的 `id` → 更新登记表（覆盖），返回 warning「已更新已有登记」 |
| R3 | `register_local` 不验证数据完整性（那是 `status` 的职责），只登记路径 |
| R4 | `download` 在无网络时不静默失败 → `UPSTREAM_ERROR` + 明确网络提示 |
| R5 | `remove` 对未登记的 id → `INVALID_INPUT`（"数据集 <id> 未登记"） |
| R6 | `remove` 不删数据文件，只删登记表。提示「数据文件原封未动」 |
| R7 | `list` 在登记表目录不存在时返回 `items:[]`，不抛错（首次安装尚无数据集） |
| R8 | `list` 某份登记表 JSON 损坏 → 跳过、`skippedCorrupt++`、hints 含损坏文件名 |
| R9 | `create_template` 的 `path` 已存在 → 不覆盖，返回 `INVALID_INPUT`（"目录已存在，请选择空目录或新路径"） |
| R10 | 并发安全：`register`/`remove` 为 false（写登记表），`list`/`status` 为 true |

## 4. 错误与 hints

| 场景 | code | hints 示例 |
|---|---|---|
| path 不存在 | `INVALID_INPUT` | 「路径 <path> 不存在，请提供已有数据目录的绝对路径」 |
| path 是文件不是目录 | `INVALID_INPUT` | 「路径 <path> 是文件，数据集登记需要一个目录」 |
| 自制数据缺 reader | `INVALID_INPUT` | 「自制数据集需要指定 reader（如 selfmade/longterm/station），可用 reader 列表见工具描述」 |
| 自制数据缺 timeUnit | `INVALID_INPUT` | 「自制数据集需要指定时间步长（1h/3h/1D/8D/1M）」 |
| download 不支持的数据集 | `INVALID_INPUT` | 「<id> 不支持自动下载，支持下载的数据集：camels_us, caravan, …」 |
| download 网络失败 | `UPSTREAM_ERROR` | 「下载失败（<具体错误>），请检查网络后重试」 |
| 登记表目录不可写 | `INTERNAL` | 「无法写入登记表目录 <path>，请检查磁盘权限」 |

## 5. 配置项

`stateRoot` · `datasetsDir` · `hydrosystemRoot`（来自 10-env-data）

## 6. 验收用例

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-11-01 | 干净 stateRoot，存在合法自制数据目录 `/tmp/test-ds`（含 attributes.csv + timeseries/1D/） | `register {action:'register_local', id:'test-selfmade', path:'/tmp/test-ds', reader:'selfmade', timeUnit:'1D'}` | 登记成功；`stateRoot/datasets/test-selfmade.json` 存在；返回 `ready:true` |
| TC-11-02 | 同上，再次 register 同 id | `register_local` 同参数 | 返回 warning「已更新已有登记」 |
| TC-11-03 | 无任何登记 | `list` | `items:[]`，`total:0`，hints 含「尚无已登记数据集」 |
| TC-11-04 | 已登记 3 个 | `list` | `total:3`，按 id 排序 |
| TC-11-05 | 已登记 3 个，1 个 kind=selfmade | `list {kind:'selfmade'}` | `total:1` |
| TC-11-06 | 已登记 test-selfmade | `status {id:'test-selfmade'}` | 返回完整字段：id/kind/reader/path/variables/basinCount/ready |
| TC-11-07 | path 不存在 | `register_local {id:'ghost', path:'/no/such/dir', ...}` | `INVALID_INPUT`，「路径不存在」 |
| TC-11-08 | path 是文件 | `register_local {id:'file', path:'/tmp/somefile.txt', ...}` | `INVALID_INPUT`，「path 指向文件」 |
| TC-11-09 | 未登记 id | `remove {id:'no-such'}` | `INVALID_INPUT`，「未登记」 |
| TC-11-10 | 已登记 | `remove {id:'test-selfmade'}` | 登记表删除，数据文件仍存在 |
| TC-11-11 | — | `create_template {path:'/tmp/hydro-template', timeUnit:'1D', basins:['basin1','basin2']}` | 目录创建，`attributes/attributes.csv` 含 `basin_id,area` + 两行 basin1/basin2 |
| TC-11-12 | 已存在 `/tmp/hydro-template` | `create_template {path:'/tmp/hydro-template', ...}` | `INVALID_INPUT`，「目录已存在」 |

## 7. 未决问题

- Q1：`download` 的确切数据集列表——取决于上游 `hydrodataset` 哪些 reader 支持自动下载（Caravan `__init__` 自动下，CAMELS 需 aqua-fetch，其他需手动）。首版先只支持 caravan，其他随 P9 加。
- Q2：要不要支持 `register` 时自动扫描 basin 数量和时间范围？当前不自动扫描（太慢，CAMELS 有 671 个 basin），留给 `status` 按需执行。