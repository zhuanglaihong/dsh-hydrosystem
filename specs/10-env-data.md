# 10 — 数据层环境与配置：hydrosystemRoot + locations.json + hydro_setting.yml + 全量装

> 状态：implemented（rev3）（rev2，已按 SDD 审阅意见修订）
> 阶段：P8-1
> 依赖：02-config · 04-env-provision · 05-tool-workspace
> 对应实现：`src/config.js` · `src/config.normalize.js`（新）`src/data/locations.js` · `src/data/settings-bridge.js` · `src/env/provision.js` · `src/artifacts/layout.js` · `src/artifacts/classes.js` · `src/packages/hydroutils/tools/workspace.logic.js`

## 1. 背景与范围

数据层（hydrodataset + hydrodatasource）需要的不只是装包，还需要三样东西：

1. **配置**：新增 `hydrosystemRoot`，指向**静态仓库** `$DSH_HOME/hydrosystem/`（持久用户资产，卸载插件不消失）。
2. **locations.json**：唯一权威路径表，记录两个空间的所有目录。放插件空间（可重建），启动读一次后内存缓存。
3. **~/hydro_setting.yml**：生态桥。上游包 `hydrodataset.configs.settings` 会读它，所以必须让它的 `storage.local.root` 指向我们的数据目录。
4. **全量装**：按 `packaging/requirements.lock.txt` 装完新增依赖。
5. **doctor**：扩展现有 `hydro_workspace status` 返回，增加 `dataLayer` 字段。

**"doctor" 不是新概念**——就是 `hydro_workspace status` 的返回里多几个字段，让 agent 一眼看到数据层是否就绪，而不是等调工具时吃 `ENV_NOT_READY`。

### 1.1 双空间规则（本 spec 的判断依据）

| | 插件空间 `$DSH_HOME/{data,state,cache}/hydrosystem/` | 静态仓库 `$DSH_HOME/hydrosystem/` |
|---|---|---|
| 性质 | 可重建的派生状态（像内存） | 不可重建的用户资产（像硬盘） |
| 内容 | venv、runtime.json、locations.json、锁、日志、缓存 | dataset/、artifacts/、calibrate/、**registry/** |
| 卸载插件 | 消失 | 保留 |
| 判断标准 | **丢了能否自动重建？** 能 → 插件空间 | 不能（或重建要重跑昂贵计算）→ 静态仓库 |

> **本 spec 相对 rev1 的关键裁决**：数据集登记表从 `stateRoot/datasets/` 移到静态仓库 `<hydrosystemRoot>/registry/datasets/`。理由见 11-tool-dataset §1.1——登记表记录的是**用户意图**（"这个目录是我的数据集"），卸载后无法从任何地方推出来，属于"丢了不能重建"，因此必须在静态仓库。

## 2. 接口契约

### 2.1 新增配置项

```js
// src/config.js —— schemastery 新增
hydrosystemRoot: {
  type: 'string',
  description: '静态仓库根（数据集/产物/率定结果/登记表）——不随插件卸载消失',
  // 不设 default：由 normalizeConfig 推导，避免 patch 层缺 dshHomePath 时失效
}
```

**派生路径**（`src/config.normalize.js`，`defaultRoots()` 扩展）：

```js
export function defaultRoots(env = process.env, owner = 'hydrosystem') {
  const home = resolveDshHome(env)
  const hydrosystemRoot = join(home, owner)          // ← 新增：$DSH_HOME/hydrosystem
  return {
    dataRoot: join(home, 'data', owner),
    stateRoot: join(home, 'state', owner),
    cacheRoot: join(home, 'cache', owner),
    hydrosystemRoot,
    datasetsDir: join(hydrosystemRoot, 'dataset'),   // ← 新增
    registryDir: join(hydrosystemRoot, 'registry'),  // ← 新增
    calibrateDir: join(hydrosystemRoot, 'calibrate'),// ← 新增
    artifactsDir: join(hydrosystemRoot, 'artifacts'),// ← 新增（产物从 dataRoot 迁出）
  }
}
```

`normalizeConfig()` 返回体新增 5 个字段，全部走 `pickPath(config.X, roots.X)`（用户显式配置优先）。

### 2.2 locations.json（路径权威表）

**位置**：`<stateRoot>/locations.json`（插件空间——它是可重建的派生缓存）

**生成时机**：`apply()` 内、配置归一之后。不存在则按 config 生成；存在则读取校验。

```jsonc
{
  "schemaVersion": 1,
  "generatedAt": "2026-11-30T12:00:00Z",

  // ── 静态仓库（持久用户资产）──
  "hydrosystemRoot": "...",
  "datasetsDir":     "...",
  "registryDir":     "...",
  "calibrateDir":    "...",
  "artifactsDir":    "...",

  // ── 插件空间（可重建）──
  "dataRoot":  "...",
  "stateRoot": "...",
  "cacheRoot": "...",

  // ── 生态桥 ──
  "settings": {
    "path": "~/hydro_setting.yml",
    "source": "generated",       // 仅这两值：generated | user（见 R5/R6）
    "syncedAt": "2026-11-30T12:00:00Z"
  }
}
```

**读取策略**：启动读一次 → 模块级缓存 → `getLocations()` 返回缓存引用（调用方不得修改）。之后所有工具走缓存，不重复读盘。

**一致性判定**（`settings.synced` 的来源，TDD 可断言）：

```
synced = (yml 存在) && (yml 可解析) && (yml.storage.local.root === locations.datasetsDir)
```

不满足 `synced` 时不改动 yml（尊重用户），只在 `dataLayer.hints` 里说明差异。

### 2.3 ~/hydro_setting.yml（生态桥）

**为什么需要它**：上游 `hydrodataset/configs/settings.py` 的 `get_local_root()` / `get_storage_config()` 默认读 `~/hydro_setting.yml`。我们不写这个文件，上游就会去找它自己的默认目录，和我们的 `datasetsDir` 对不上。

**时机**：locations.json 就绪后：
- 不存在 → 生成（`source: "generated"`）。
- 存在 → **读取，绝不覆盖**（`source: "user"`）。用户可能已经指向真实数据盘。
- 存在但无法解析 → 不覆盖、不抛错，`source: "user"` + `dataLayer.hints` 警告。

**生成模板**：

```yaml
# hydrosystem 自动生成 —— 可手动修改（修改后插件不会覆盖）
storage:
  local:
    root: <datasetsDir>
  default_source: local
  cache: <cacheRoot>
```

**键层级是硬事实，不是审美**（按 hydrodataset 0.3.0 `configs/settings.py` 核对）：
- `storage.local.root` —— `get_local_root()` 读的就是这里，**必须是绝对路径**，否则上游抛 `ValueError("storage.local.root must be an absolute path. Got: …")`。写盘前必须断言 `path.isAbsolute(datasetsDir)`。
- `storage.default_source` —— `get_default_source()` 读的是 **`storage` 顶层**的 `default_source`（`storage.get("default_source", "local")`）；写进 `storage.local` 下会被静默忽略。
- `storage.cache` —— `get_cache_dir()` 读这里；缺省回退 `~/.cache/hydrodataset`。

### 2.3a 何时不用生态桥

**插件自己完全不读这份 yml。** 所有数据集（公开 / 自制 / 外部）一律「从 `READER_ALIASES` 取模块与类 → `cls(uri=<绝对路径>)`」直接构造（specs/11 §2.5），既不经 `_validate_relative_path`、也不经 `resolve_data_path`。

它存在的唯一理由是**生态桥**：用户在终端跑 `hydrodataset` CLI、或自己的脚本里 `open_dataset("camels_us")` 时，上游会读 `~/hydro_setting.yml` 的 `storage.local.root` 去找数据。插件把同一份路径写进去，两边的"数据在哪"才一致。

由此得出两条判据：
1. `dataLayer.ready` **不计入** `settings.synced`——桥没同步，插件照常工作，只是上游 CLI 找不到数据。
2. `settings.synced:false` 只出 hint，不阻塞任何工具，也**绝不覆盖**用户已有的 yml（用户可能故意指向别处）。

### 2.4 全量装

**触发**：只有 `hydro_workspace {action:'ensure'}`（显式）与**插件激活时的后台 autoProvision**（已有机制，specs/04 §3.5）。**工具调用路径不自行安装**——遵循 specs/04 R9 与 `src/packages/hydroutils/index.js` 的既有约定：interpreter 未就绪 → `ENV_NOT_READY`，不静默安装。

> rev1 里写的"首次调任意数据工具时 lazy provision"与 specs/04 冲突，已删除。

**动作**：在既有 venv 上 `uv pip install --no-deps -r packaging/requirements.lock.txt`，复用既有锁/进度/超时机制，装完递归 prune（既有函数）。

**版本门槛（重要）**：hydrodataset 0.3.0 与 hydrodatasource 0.3.0 的 `Requires-Python` 都是 **>=3.10**。因此：
- 运行 venv 必须是 Python ≥3.10（当前 3.12.12 ✓）。
- 若基底解释器 <3.10 → `ENV_NOT_READY`，message 说明「数据层依赖需要 Python ≥3.10，当前基底是 X.Y」。
- `test/python/*.py` 的**信封脚本语法**仍须兼容 3.9（CI 用 3.9 跑），但**导入数据层包的测试**必须在 venv（3.12）下跑或 skip。

**验收 import**：

```python
import hydrodataset
import aqua_fetch
from hydrodatasource.reader import data_source
```

任一失败 → `ENV_NOT_READY` + 具体错误（不是 `INTERNAL`）。

### 2.5 doctor：`hydro_workspace status` 新增 `dataLayer`

```js
{
  // ... 现有字段完全不变 ...
  dataLayer: {
    ready: boolean,            // locations 合法 && imports 全通（**不含 yml synced**，见 §2.3a）
    locations: {
      exists: boolean,
      valid: boolean,          // schemaVersion 匹配 && 所有路径字段是非空绝对路径
      source: 'generated' | 'user',
    },
    settings: {
      exists: boolean,
      synced: boolean,         // 见 §2.2 一致性判定
      source: 'generated' | 'user',
    },
    imports: {                 // 仅当 venv 就绪时才探测；否则三项皆 null
      hydrodataset: boolean | null,
      aqua_fetch: boolean | null,
      hydrodatasource_reader: boolean | null,   // = `from hydrodatasource.reader import data_source`
    },
    datasetDirBytes: number | null,   // datasetsDir 递归体积；目录不存在 → null
    registeredDatasets: number,       // registryDir/datasets/*.json 数量
    orphanDirs: string[],             // datasetsDir 下有目录但无登记表（见 R12）
    hints: string[],
  }
}
```

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `hydrosystemRoot` 未配置时自动推导 `$DSH_HOME/hydrosystem`，不抛错 |
| R2 | `locations.json` 不存在时自动生成，不抛错 |
| R3 | `locations.json` 的 `schemaVersion` 不匹配 → 备份为 `locations.json.broken-<ts>` + 重新生成 + `dataLayer.hints` 警告（**不抛错**） |
| R4 | `locations.json` 合法 → 内存缓存，同一进程内不重复读盘 |
| R5 | `~/hydro_setting.yml` **已存在时绝不覆盖**，`settings.source` 恒为 `"user"` |
| R6 | `~/hydro_setting.yml` 不存在时生成，`settings.source = "generated"` |
| R7 | 全量装复用既有 provision 的锁/进度/超时机制，不新写一套 |
| R8 | 全量装后必须跑 §2.4 的 import 验证；失败 → `ENV_NOT_READY`（不是 `INTERNAL`） |
| R9 | 运行 venv 的 Python < 3.10 → `ENV_NOT_READY`，message 明确要求 3.10+ |
| R10 | **`artifactsDir` 生效需要三处真实改动**（rev1 误写为"零改动"）：①`src/artifacts/layout.js` 的 `artifactRoot()` 改为 `config.artifactsDir ?? join(config.dataRoot,'artifacts')`（保留回退，既有只给 dataRoot 的测试继续通过）；②`src/artifacts/store.js` 的 `LayoutConfigLike` 类型加可选的 `artifactsDir`，装配校验门槛同时接受两者；③`src/config.js` 加 `hydrosystemRoot`，`config.normalize.js` 产出 5 个派生目录。**`src/artifacts/store.js` 的其它逻辑、mirror、prune、keys 零改动** |
| R11 | 所有路径运算用 `path.join`/`path.resolve`，禁止字符串拼接 |
| R12 | `orphanDirs`：`datasetsDir` 下存在目录、但 `registryDir/datasets/<id>.json` 不存在 → 列进 `dataLayer.orphanDirs`（只提示，不自动登记）。这是卸载重装后帮用户找回数据集的唯一线索 |
| R13 | `dataLayer` 在 venv 未就绪时**仍然返回**（`ready:false`、`imports` 三项为 `null`），不抛错 |
| R14 | 任何对 `~/hydro_setting.yml` 的写入都必须先确认它不存在（R5），不做"先备份再覆盖" |

## 4. 错误与 hints

| 场景 | code | hints 示例 |
|---|---|---|
| `hydrosystemRoot` 目录创建失败 | `INTERNAL` | 「无法创建静态仓库目录 <path>（权限不足），请检查磁盘权限或修改 hydrosystemRoot 配置」 |
| `locations.json` 损坏 / schemaVersion 不匹配 | 不抛错 | 备份重建；hint「locations.json 已损坏（<原因>），已备份为 <file> 并重建」 |
| `hydro_setting.yml` 存在但解析失败 | 不抛错 | hint「hydro_setting.yml 存在但无法解析，已按你的文件保留（不会覆盖）；同步状态见 settings.synced」 |
| `hydro_setting.yml` 存在但 `storage.local.root` 与 `datasetsDir` 不一致 | 不抛错 | hint「hydro_setting.yml 指向 <它的路径>，与插件数据目录 <datasetsDir> 不同；插件以你的配置为准」+ `synced:false` |
| 全量装网络失败 | `ENV_NOT_READY` | 「pip 安装失败（网络错误），请检查网络后调用 hydro_workspace ensure 重试」 |
| 全量装后 import 失败 | `ENV_NOT_READY` | 「依赖已安装但导入失败：<错误>。可能是版本冲突，请检查 requirements.lock.txt」 |
| 基底 Python <3.10 | `ENV_NOT_READY` | 「数据层依赖（hydrodataset/hydrodatasource 0.3.0）需要 Python ≥3.10，当前基底为 <X.Y>；请安装 3.10+ 后重试」 |
| 旧产物在 `dataRoot/artifacts`，新配置指向 `hydrosystemRoot/artifacts` | 不抛错 | hint「产物目录已改为 <新路径>；旧目录 <旧路径> 中的产物不会自动迁移（可重算或手动复制）」 |

## 5. 配置项

新增：`hydrosystemRoot` · `datasetsDir` · `registryDir` · `calibrateDir` · `artifactsDir`
既有：`dataRoot` · `stateRoot` · `cacheRoot`

同时新增（供 12-catalog-series 用）：
`retentionSeriesDays`（默认 30）——见 specs/02-config.md 与 specs/03-artifact-store.md 的 `series` 类。

### 5.1 `artifactsDir` 迁移的完整影响面

| 位置 | 改动 | 是否必须 |
|---|---|---|
| `cordis.patch.yml` | 不变（只注入 dataRoot/stateRoot/cacheRoot） | — |
| `src/config.js` | 加 `hydrosystemRoot` 字段 + `retentionSeriesDays` | ✅ |
| `src/config.normalize.js` | `defaultRoots()` 加 5 字段；`normalizeConfig()` 返回它们 | ✅ |
| `src/artifacts/layout.js` | `artifactRoot()` 优先 `config.artifactsDir`，回退 `join(dataRoot,'artifacts')` | ✅ |
| `src/artifacts/store.js` | `LayoutConfigLike` 加可选 `artifactsDir`；装配校验接受两者 | ✅ |
| `src/artifacts/classes.js` | 新增 `series` 类 | ✅ |
| `src/artifacts/{mirror,prune,keys}.js` | 零改动（都通过 `artifactRoot()`/注入值取路径） | — |
| 旧产物 | 不自动迁移，只 hint | — |
| `specs/02-config.md` | `dataRoot` 描述里的"venv + artifacts"要改成"venv"；补 5 个新字段 | ✅ |
| `specs/03-artifact-store.md` | 补 `series` 类与 `retentionSeriesDays` | ✅ |
| `src/packages/hydroutils/tools/workspace.js` | `STATUS_BRANCH` 增加 `dataLayer`（含 `dataLayerSchema()`，`additionalProperties:false` 会拒绝未声明字段） | ✅ |
| `src/packages/hydroutils/tools/workspace.logic.js` | `statusAction` 调 `deps.data.collect()`，hints 并入 | ✅ |
| `test/unit/workspace.schema.test.mjs` | 新增「真实 status 返回（含 dataLayer:null 与 dataLayer:object 两态）喂真 schema」 | ✅ |
| `specs/05-tool-workspace.md` | status 返回契约补 `dataLayer`；类枚举补 `series`；`concurrencySafe`→`isConcurrencySafe` | ✅ |
| `src/env/provision.js` | 改为按锁文件全量装 + 多模块 import 验证（P0-2：只装 hydroutils 会让 `import hydrodataset` 失败） | ✅ |

## 6. 验收用例

### 6.1 单元测试（零 IO / 可注入 io，先红后绿）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-10-01 | `env` 无 `DSH_HOME` | `defaultRoots(env)` | 返回 8 个根：data/state/cache 在 `~/.dsh/...`，hydrosystemRoot=`~/.dsh/hydrosystem`，datasets/registry/calibrate/artifacts 在其下 |
| TC-10-02 | `normalizeConfig({})` | — | 5 个新字段全部为绝对路径且以 hydrosystemRoot 为前缀；`artifactsDir` **不**包含 `data` |
| TC-10-03 | `normalizeConfig({hydrosystemRoot:'/custom/hydro'})` | — | datasetsDir=`/custom/hydro/dataset`，registryDir=`/custom/hydro/registry`，calibrateDir=`/custom/hydro/calibrate`，artifactsDir=`/custom/hydro/artifacts` |
| TC-10-04 | 注入 fake io：locations 不存在 | `ensureLocations({config,io})` | 写出合法 JSON；返回 `source:'generated'`；二次调用不再写盘（缓存命中） |
| TC-10-05 | locations 的 schemaVersion=999 | `ensureLocations` | 旧文件被重命名为 `locations.json.broken-*`；新文件 schemaVersion=1；hints 含损坏说明 |
| TC-10-06 | locations JSON 非法 | `ensureLocations` | 同上（备份 + 重建），不抛错 |
| TC-10-07 | yml 存在且内容为用户自定义（root=/my/data） | `ensureSettingsBridge({config,io})` | **不写文件**（写入次数断言为 0）；返回 `source:'user'`、`synced:false`（与 datasetsDir 不同） |
| TC-10-08 | yml 存在且 root 恰等于 datasetsDir | 同上 | `source:'user'`、`synced:true` |
| TC-10-09 | yml 不存在 | 同上 | 生成文件，内容含 `storage.local.root: <datasetsDir>`；`source:'generated'`、`synced:true` |
| TC-10-10 | yml 存在但内容是 `{{{` | 同上 | 不写文件、不抛错；`source:'user'`、`synced:false`；hints 含"无法解析" |
| TC-10-11 | `artifactRoot({dataRoot:'/d', artifactsDir:'/h/artifacts'})` | — | 返回 `/h/artifacts` |
| TC-10-12 | `artifactRoot({dataRoot:'/d'})`（无 artifactsDir） | — | 回退返回 `/d/artifacts`（向后兼容） |
| TC-10-13 | `artifactRoot({})` | — | 抛 `INTERNAL`（既有行为不回归） |
| TC-10-14 | fake io：datasetsDir 下有两个目录，registryDir 只有一个登记表 | `collectDataLayer` | `orphanDirs` 只含那个没登记的目录名 |
| TC-10-15 | venv 未就绪（interpreter=''） | `collectDataLayer` | `imports` 三项皆 `null`；`ready:false`；不抛错 |
| TC-10-16 | 用户已有 `~/hydro_setting.yml` 指向别处，三项 import 全通 | `collectDataLayer` | `settings.synced:false` 只出 hint；**`ready:true`**（桥不同步不否决数据层） |
| TC-10-17 | 三项 import 有一项失败 | `collectDataLayer` | `ready:false`；hint 点名失败模块，且**不得**断言"已装"（导入失败推不出是否装过） |

### 6.2 真机阶段验收（不是零 IO 单测，写在 smoke 里）

| ID | 动作 | 期望 |
|---|---|---|
| TC-10-16 | `hydro_workspace {action:'ensure'}`（全量装） | 装完 `import hydrodataset / aqua_fetch / hydrodatasource.reader.data_source` 全通；`status.dataLayer.ready:true` |
| TC-10-17 | 全量装后跑既有回归 | `node --test test/` 全绿；`python3 test/python/*.py` 全 OK（信封脚本不受影响） |
| TC-10-18 | 全量装后 | `python -c "from hydroutils.hydro_stat import nse"` 正常（pandas 2.3.3 无回归） |
| TC-10-19 | 调 `hydro_plot` | 产物写入 `$DSH_HOME/hydrosystem/artifacts/`（不是 `data/hydrosystem/artifacts/`） |

## 7. 未决问题

- Q1：旧 `dataRoot/artifacts` 中的产物不自动迁移（可重算）。若后续有用户抱怨，P10 再加 `hydro_workspace migrate` 命令。
- Q2：`~` 展开统一用 Node 的 `os.homedir()`（不走 `$HOME`），与 DSH 自身一致。
- Q3：`hydro_setting.yml` 与 `datasetsDir` 不一致时以用户配置为准，但我们**不跟着改** `datasetsDir`——即用户改了 yml 指向别处，插件的数据集仍登记在 `datasetsDir`，可能造成"上游读 A、我们登记 B"的分裂。首版接受这个分裂并只给 hint；若真机上出现混乱，改法是让 `datasetsDir` 直接取自 yml（yml 变成权威）。**这条留待 P8-2 真机验证后定。**