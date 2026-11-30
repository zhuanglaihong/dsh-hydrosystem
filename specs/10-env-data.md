# 10 — 数据层环境与配置：hydrosystemRoot + locations.json + hydro_setting.yml + 全量装

> 状态：draft
> 阶段：P8-1
> 依赖：02-config · 04-env-provision · 05-tool-workspace
> 对应实现：`src/config.normalize.js` · `src/env/provision.js` · `src/packages/hydroutils/tools/workspace.logic.js`

## 1. 背景与范围

本阶段把数据层（hydrodataset + hydrodatasource）所需的基础设施搭好：

1. **配置**：新增 `hydrosystemRoot` 字段，指向静态仓库 `$DSH_HOME/hydrosystem/`。
2. **locations.json**：唯一权威路径表，记录静态仓库 + 插件空间的所有目录，启动读一次后内存缓存。
3. **~/hydro_setting.yml**：生态桥，保证上游 Python 包 import 时读得到正确路径。
4. **全量装**：按 `packaging/requirements.lock.txt` 装完 118MB 新依赖。
5. **doctor（自检）**：扩展现有 `hydro_workspace status` 输出，增加数据层状态字段。

**"doctor"不是什么新概念——就是把 `hydro_workspace status` 的返回里多加几个字段**，让 agent 能一眼看到数据层是否就绪，而不是等调工具时吃 `ENV_NOT_READY`。

## 2. 接口契约

### 2.1 新增配置项：`hydrosystemRoot`

```js
// src/config.js 新增字段
hydrosystemRoot: {
  type: 'string',
  description: '静态仓库根目录（数据集、产物、率定结果）——不随插件卸载消失',
  default: undefined,  // 由 normalizeConfig 按 DSH_HOME 推导
}
```

**默认值推导**（`config.normalize.js`）：

```js
// 优先级：用户显式配置 > $DSH_HOME 环境变量推导
if (!config.hydrosystemRoot) {
  const dshHome = env.DSH_HOME || defaultRoots().dataRoot.replace(/\/data\/hydrosystem$/, '');
  config.hydrosystemRoot = path.join(dshHome, 'hydrosystem');
}
// 派生路径
config.datasetsDir  = path.join(config.hydrosystemRoot, 'dataset');
config.calibrateDir = path.join(config.hydrosystemRoot, 'calibrate');
config.artifactsDir = path.join(config.hydrosystemRoot, 'artifacts');  // ← 注意：产物从 dataRoot 迁出
```

> `artifactsDir` 默认值从 `<dataRoot>/artifacts` 改为 `<hydrosystemRoot>/artifacts`。
> 现有 `src/artifacts/` 代码已通过依赖注入使用 `artifactsDir`，只需改 config 默认值即可，不动 artifact-store 内部逻辑。

### 2.2 locations.json（路径权威表）

**文件位置**：`$DSH_HOME/state/hydrosystem/locations.json`

**生成时机**：插件启动时（`apply()` 内，配置归一化之后），若文件不存在则按 config 默认值生成；已存在则读取校验。

```jsonc
{
  "schemaVersion": 1,
  "generatedAt": "2026-11-30T12:00:00Z",

  // ── 静态仓库（持久用户资产）──
  "hydrosystemRoot": "$DSH_HOME/hydrosystem",
  "datasetsDir":     "$DSH_HOME/hydrosystem/dataset",
  "calibrateDir":    "$DSH_HOME/hydrosystem/calibrate",
  "artifactsDir":    "$DSH_HOME/hydrosystem/artifacts",

  // ── 插件空间（动态，cordis.patch.yml 管）──
  "dataRoot":        "$DSH_HOME/data/hydrosystem",
  "stateRoot":       "$DSH_HOME/state/hydrosystem",
  "cacheRoot":       "$DSH_HOME/cache/hydrosystem",

  // ── 生态桥 ──
  "settings": {
    "path": "~/hydro_setting.yml",
    "source": "generated",     // "generated" | "user"
    "syncedAt": "2026-11-30T12:00:00Z"
  }
}
```

**读取策略**：启动时 `JSON.parse(fs.readFileSync(...))` 一次 → 存入模块级 `let _cached` → 导出 `getLocations()` 函数（返回缓存引用，不得修改）。之后所有工具通过 `getLocations()` 取路径，不重复读盘。

### 2.3 ~/hydro_setting.yml（生态桥）

**时机**：`locations.json` 就绪后，检查 `~/hydro_setting.yml`：
- 不存在 → 按 locations 生成一份，写入 `storage.local.root` 和 `storage.cache`。
- 存在 → 读取，**不覆盖**（用户在外部改了要尊重），回写 `locations.json` 的 `settings.source = "user"`。

**生成模板**：

```yaml
# hydrosystem 自动生成 — 可手动修改
storage:
  local:
    root: <datasetsDir>       # $DSH_HOME/hydrosystem/dataset
    default_source: local
  cache: <cacheDir>            # $DSH_HOME/cache/hydrosystem
```

### 2.4 全量装（扩展 venv）

**触发**：`hydro_workspace ensure` 或首次调任意数据工具时的 lazy provision。

**逻辑**：现有 `src/env/provision.js` 已经支持 lock 文件安装。P8-1 只需：
1. 确保 `packaging/requirements.lock.txt` 里的 85 个包（含新增 hydrodataset/hydrodatasource/geopandas 等）全部装进现有 venv。
2. 装完后递归 prune（已有函数，复用）。
3. 记录新版本到 `runtime.json`。

**验收**：`python -c "import hydrodataset; import aqua_fetch; from hydrodatasource.reader import data_source"` 全部成功。

### 2.5 doctor（扩展 `hydro_workspace status`）

在现有 `status` 返回中新增 `dataLayer` 字段：

```js
// hydro_workspace status 新增字段
{
  // ... 现有字段不变 ...
  dataLayer: {
    ready: boolean,              // locations.json 存在且合法 + hydro_setting.yml 同步完成 + 数据层 import 全通
    locations: {
      exists: boolean,
      valid: boolean,            // schemaVersion 匹配 + 所有路径可解析
      source: "generated" | "user" | "corrupt"
    },
    settings: {
      exists: boolean,
      synced: boolean,           // 与 locations.json 一致
      source: "generated" | "user"
    },
    imports: {                   // 仅 ready=false 且有 venv 时才做 import 探测
      hydrodataset: boolean | null,
      aqua_fetch: boolean | null,
      hydrodatasource_reader: boolean | null
    },
    totalBytes: number | null,   // datasetsDir 的磁盘占用（null = 目录不存在）
    registeredDatasets: number,  // stateRoot/datasets/ 下的登记表数量
    hints: string[]
  }
}
```

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `hydrosystemRoot` 未配置时自动推导（`$DSH_HOME/hydrosystem`），不抛错 |
| R2 | `locations.json` 不存在时自动生成，不抛错 |
| R3 | `locations.json` 存在但 `schemaVersion` 不匹配 → 备份旧文件 + 重新生成 + warning |
| R4 | `locations.json` 存在且合法 → 内存缓存，后续调用不重复读盘 |
| R5 | `~/hydro_setting.yml` 存在时**绝不覆盖**（用户可能手动改了） |
| R6 | `~/hydro_setting.yml` 不存在时按 locations 生成 |
| R7 | 全量装在已有 venv 上执行：`uv pip install --no-deps -r requirements.lock.txt`。复用现有 provision 的锁/进度机制 |
| R8 | 全量装后必须跑 `python -c "import hydrodataset, aqua_fetch; from hydrodatasource.reader import data_source"` 验证。失败 → `ENV_NOT_READY` + 具体 import 错误 |
| R9 | `status` 的 `dataLayer` 字段在 env 未就绪时仍然返回（`ready:false` + hints），不抛错 |
| R10 | `artifactsDir` 默认值改为 `<hydrosystemRoot>/artifacts`。现有 artifact-store 代码通过依赖注入使用 config 值，不硬编码路径，因此零改动 |
| R11 | 所有路径运算使用 `path.join()` / `path.resolve()`，不用字符串拼接 |

## 4. 错误与 hints

| 场景 | code | hints 示例 |
|---|---|---|
| `hydrosystemRoot` 目录创建失败（权限） | `INTERNAL` | 「无法创建静态仓库目录 <path>（权限不足），请检查磁盘权限或修改 hydrosystemRoot 配置」 |
| `locations.json` 损坏（JSON 解析失败） | 不抛错（降级） | 自动备份损坏文件 + 重新生成；hints 含「locations.json 已损坏，已自动重建」 |
| `~/hydro_setting.yml` 存在但格式异常 | 不抛错 | warning：「hydro_setting.yml 存在但无法解析，将使用插件默认路径；可手动修正后重启」 |
| 全量装失败（网络） | `ENV_NOT_READY` | 「pip 安装失败（网络错误），请检查网络连接后调用 hydro_workspace ensure 重试」 |
| 全量装后 import 失败 | `ENV_NOT_READY` | 「依赖已安装但导入失败：<具体错误>。可能是版本冲突，请检查 requirements.lock.txt」 |
| artifactsDir 迁移：旧产物在 dataRoot/artifacts，新配置指向 hydrosystemRoot/artifacts | 不抛错 | hint：「产物目录已迁移到 <新路径>。旧目录 <旧路径> 中的产物仍可手动复制或删除」 |

## 5. 配置项

`hydrosystemRoot` · `datasetsDir` · `calibrateDir` · `artifactsDir` · `dataRoot` · `stateRoot` · `cacheRoot`

### 5.1 `artifactsDir` 迁移影响

- **cordis.patch.yml**：不变（只管 dataRoot/stateRoot/cacheRoot）。
- **src/config.js**：新增 `hydrosystemRoot` 字段 + `artifactsDir` 默认值改为 `<hydrosystemRoot>/artifacts`。
- **src/config.normalize.js**：`defaultRoots()` 新增 `hydrosystemRoot` 推导。
- **src/artifacts/store.js**：已通过 `createArtifactStore({ config, io })` 注入，`config.artifactsDir` 变了自动跟随，零改动。
- **已有安装**：旧产物在 `dataRoot/artifacts`，新产物写到 `hydrosystemRoot/artifacts`。不自动迁移（量小可重算），hint 提示差异。

## 6. 验收用例

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-10-01 | 干净环境（无 `$DSH_HOME/hydrosystem`，无 `stateRoot/locations.json`，无 `~/hydro_setting.yml`） | 插件启动 | 三文件均自动生成；`status.dataLayer.ready:true`（若 venv 已就绪）或 `ready:false` + hints |
| TC-10-02 | `locations.json` 存在且合法 | 启动 | 内存缓存命中，不重复创建 |
| TC-10-03 | `locations.json` schemaVersion=999 | 启动 | 备份为 `locations.json.broken-<ts>` + 重新生成 + warning |
| TC-10-04 | `~/hydro_setting.yml` 存在，内容为用户自定义 | 启动 | **不覆盖**，`locations.json` 的 `settings.source` 回写为 `"user"` |
| TC-10-05 | `~/hydro_setting.yml` 不存在 | 启动 | 自动生成，指向 datasetsDir 和 cacheDir |
| TC-10-06 | venv 已就绪（hydroutils 可用），全量装未执行 | `hydro_workspace ensure` | 执行 `pip install --no-deps -r packaging/requirements.lock.txt`；装完后 `import hydrodataset` / `aqua_fetch` / `data_source` 全通 |
| TC-10-07 | 全量装已完成 | `hydro_workspace status` | `dataLayer.ready:true`，`dataLayer.imports` 三项全 `true` |
| TC-10-08 | venv 未就绪（无 Python） | `hydro_workspace status` | `dataLayer.ready:false`，`dataLayer.locations.exists` 仍为 true（locations 不依赖 Python） |
| TC-10-09 | `hydrosystemRoot` 用户显式配置为 `/custom/hydro` | 启动 | 所有派生路径（datasetsDir/calibrateDir/artifactsDir）均基于 `/custom/hydro` |
| TC-10-10 | 全量装后，已有测试回归 | `node --test test/` | 642 JS 全绿；`python3 test/python/*.py` 187 OK |
| TC-10-11 | 全量装后 | `python -c "import hydroutils; from hydroutils.hydro_stat import nse"` | NSE 功能正常（pandas 2.3.3 无回归） |
| TC-10-12 | `artifactsDir` 新值 `<hydrosystemRoot>/artifacts` | 调 `hydro_plot` | 产物正确写入 `$DSH_HOME/hydrosystem/artifacts/` 而非 `data/hydrosystem/artifacts/` |

## 7. 未决问题

- Q1：`artifactsDir` 迁移后，旧 `dataRoot/artifacts` 中的产物是否需要自动迁移？当前决定：不自动迁移（量小可重算），只给 hint。若用户有大量旧产物，P10 再加迁移命令。
- Q2：`~/hydro_setting.yml` 的路径解析：`~` 在不同平台上用 `os.homedir()` 还是 `$HOME`？统一用 Node `os.homedir()`。