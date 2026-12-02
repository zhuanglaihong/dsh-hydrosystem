# 03 — 产物库 `artifacts/*`：布局、content-key、复用、镜像与清理

> 状态：implemented（TC-03-01…20 全绿；plot 的真机链路见 [08](08-tool-plot.md)）
> 阶段：P3-c
> 依赖：[01-envelope](01-envelope.md) · [02-config](02-config.md) · [04-env-provision](04-env-provision.md)
> 对应实现：`src/artifacts/{classes,keys,layout,store,mirror,prune}.js`
> 承接测试：`test/unit/artifacts.keys.test.mjs` · `artifacts.layout.test.mjs` · `artifacts.store.test.mjs` · `artifacts.mirror.test.mjs` · `artifacts.prune.test.mjs`

## 1. 背景与范围

产物（图、指标、换算结果）必须**跨对话、跨工作区复用**，因此权威副本只能放在全局库
（`PLAN.md` §5.1）。本模块提供这件事的全部机制：算键、选目录、判命中、原子写、镜像、清理。

**边界**：

- 本模块**不含水文算法**，也不认识任何具体工具的参数语义（`plot` 的 `dpi`、`convert` 的
  `targetUnit` 由各工具自己归一后交进来）。
- 本模块**不做业务校验**：非法参数由工具层拒绝；这里只拒绝会破坏存储安全的东西
  （路径穿越、未注册的产物类、损坏的 meta）。
- 本模块**不启动 Python**。写入的载荷文件由调用方（工具层 + Python）先写好 staging 目录。

### 1.1 分层（specs/README「纯核心 + 注入 I/O」）

| 文件 | 性质 | 说明 |
|---|---|---|
| `classes.js` | 纯数据 | 产物类注册表（已有） |
| `keys.js` | 纯逻辑 + 注入 io | content-key、参数归一、文件指纹 |
| `layout.js` | 纯逻辑 | 路径布局、段净化、`artifactId` 解析 |
| `store.js` | 注入 io | 查找/提交/meta/list + 门面 `createArtifactStore` |
| `mirror.js` | 注入 io | 工作区镜像（失败只 warn） |
| `prune.js` | 注入 io | 保留期清理 |

**io 契约**（与 env 层同形，全部经注入，单测传内存假实现）：

```js
{
  fs: {
    exists(path): Promise<boolean>,
    mkdir(path): Promise<void>,              // 递归
    readFile(path): Promise<string>,         // UTF-8
    writeFile(path, text): Promise<void>,
    readdir(path): Promise<string[]>,
    stat(path): Promise<{ size, isFile, isDirectory, mtimeMs }>,
    rm(path): Promise<void>,                 // 递归 + force
    rename(from, to): Promise<void>,
    readFileBytes?(path): Promise<Uint8Array>, // 可选：sha256 指纹更精确
    copyFile?(from, to): Promise<void>,        // 可选：镜像/EXDEV 回退优先用它
  },
  run?(argv, opts): Promise<{ code, stdout, stderr }>, // 仅 copyFile 缺失时的复制回退
  now(): number,
  platform?: string,
  logger?: { info?, warn?, debug? },
}
```

`copyFile` 与 `readFileBytes` 是**可选能力**：生产 `createNodeIo()` 当前不提供
（`src/bridge/*` 不在本阶段写作用域内），因此产物层必须自带回退：

- 复制回退顺序：`io.fs.copyFile` → `io.run(['cp','-p','--',from,to])`（POSIX）/
  `powershell Copy-Item`（win32）→ 报错（镜像场景降级为 warning）。
- 内容哈希回退顺序：`io.fs.readFileBytes` → `io.fs.readFile`（UTF-8 文本）。
  对 `.csv`/`.json`（UTF-8 文本）等价；对 `.npz` 属已知局限，见 §7-Q2。

## 2. 接口契约

### 2.1 目录布局

```
<artifactsDir>/
└── <dataset>/                        数据集段（1 或 2 级）
    ├── <basin>/                      流域段；跨流域聚合固定为 _multi
    │   └── <class>/                  产物类（plot / diagnose / convert / series）
    │       └── <kind>-<key8>/       统一槽位：一个产物 = 一个目录
    │           ├── figure.png       载荷（名字由生产者决定）
    │           └── meta.json        固定记录
    └── _adhoc/<hash8>/               未命名数据集的兼容形态（布局支持，写入路径不用）
```

- `key8` = content-key 十六进制部分前 8 位（小写）。
- 槽位目录名固定 `<kind>-<key8>`。**`key8` 只有 32 bit，不同 content-key 可能撞到同一目录**
  （生日界约 7.7 万个 key 就有 50% 碰撞概率）。因此目录名**不是**唯一性保证：
  - 复用判定必须比对完整 `meta.contentKey`（§3.1）；
  - 提交遇到"目录已存在"时也必须复核 `contentKey`（§3.2），不能只看目录在不在。
- 撞车时的语义：先到者的产物被隔离（挪到 `tmp/trash-*`）后安装本次产物，
  因此**当前槽位永远属于最后成功提交者**，绝不会静默返回语义不同的旧产物。
- `artifactId` = 相对 `artifacts/` 的稳定标识：
  `demo/001/plot/timeseries-a1b2c3d4`；`_adhoc` 数据集为 `_adhoc/9f8e7d6c/plot/...`（5 段）。

### 2.2 `dataset` 解析

| 输入 | 结果 | `type` |
|---|---|---|
| 显式 `dataset` 且匹配 `^[a-z0-9][a-z0-9._-]{0,63}$` | 原样使用 | `explicit` |
| 显式 `dataset` 但不匹配（大写、中文、超长、`/`、`..`） | `ds-<hash8>`（hash8 = 该字符串 sha256 前 8 位） | `explicit` |
| 未给 `dataset` | `auto-<父目录名>-<hash8>` | `auto` |

- `auto` 的 `hash8` = 排序后的输入指纹（§2.4）序列化结果的 sha256 前 8 位；
  同一个文件 → 同一个 dataset id，因此**跨对话复用**成立。
- `<父目录名>` = 所有输入文件父目录名的 basename；全部相同则用它，否则用 `mixed`；
  再经 `sanitizeSegment`。
- `dataset` **不参与 content-key**（它只决定目录位置，不决定文件内容）。

### 2.3 content-key

```
contentKey = "sha256:" + sha256([
  toolName,                       // 由 class 推导：plot→hydro_plot、diagnose→hydro_diagnose、convert→hydro_convert、series→hydro_series
  toolVersion,                    // = 插件版本（工具行为随插件发布变化）
  kind,                           // 产物种类
  canonicalJson(normalizedParams),
  sortedFingerprintLines,         // 每条一行，字典序排序
  envFingerprintLine,             // "hydroutils=…;plugin=…;python=…[;capabilities=…]"
].join("\n"))
```

- `key8` 取十六进制前 8 位；完整键写入 `meta.contentKey`，复用判定用完整值。
- `normalizedParams` 规则见下表（**必须与 `keys.normalizeParams` 一致**）：

| 字段 | 处理 | 理由 |
|---|---|---|
| `reuse` `force` `signal` `dryRun` | **剔除** | 控制字段，不影响产物内容 |
| `dataset` | **剔除** | 只决定目录 |
| `workspaceRoot` `allowDataOutsideWorkspace` `maxInputBytes` | **剔除** | 执行环境而非结果；变化不影响图 |
| `title` `xlabel` `ylabel`（class=`plot`） | **计入** | 它们直接改变图上像素；只改标题也必须重画（边界条款 B11） |
| `legend`（class=`plot`） | **计入** | 画不画图例会改变像素（边界条款 B11） |
| `series[].label` `series[].style` `series[].basinId`（class=`plot`） | **计入** | 改图例文字/线型/默认标签 → 改像素（边界条款 B11） |
| `dpi` `format` `layout` `separate` `timeRange`（class=`plot`） | **计入** | 改变像素/格式/布局/数据切片 |
| 其余字段 | 计入 | 默认从严 |

- **表现字段清单为空**：没有"不影响像素"的视觉参数——`title`/`xlabel`/`ylabel`/`legend`/
  `series[].label`/`series[].style`/`dpi`/`format`/`layout`/`separate`/`timeRange`
  全部改变输出文件内容，因此**全部进 content-key**。唯一被剔除的是控制字段
  （`reuse`/`force`/`signal`/`dryRun`/`dataset`）与执行环境字段。这样"只换标题再画"
  会得到新键并重新渲染，不会静默返回带旧标题的图。
- 归一化动作：键名排序、`undefined` 视为缺省、`null` 保留、数值统一
  （`-0 → 0`；`NaN`/`±Infinity` → `INVALID_INPUT`）、数组**保序**（顺序是语义）、
  对象深度排序。
- 数组保序是刻意的：`series` 的先后决定图例与配色，换顺序应得到不同 key。

### 2.4 输入指纹

```js
{ path, column?, timeColumn?, unit?, basinId?, bytes, mtime?, sha256?, inline? }
```

`unit` 也进指纹：同一份文件按不同单位解读会改变图上标注与单位校验结论（工具层把
`DataSpec.unit` 一并交进来，产物层无须理解其语义）。

`basinId` 也进指纹：它决定图例默认名与产物归属的流域（`_multi` 还是单流域），
换一个 `basinId` 就是另一张图（边界条款 B11）。

- `sha256`（**默认**，`config.hashStrategy`）：`bytes + sha256`（内容哈希），不依赖 mtime。
  数据工具里正确性优先：内容变了但大小与 mtime 没变时，`mtime-size` 会误判为同一输入并
  返回旧产物（用户实测的 P0）。
- `mtime-size`：`bytes + mtime`（ISO 8601，毫秒精度）。**只作为超大文件的显式选项**：
  不读文件内容，因此存在上述误判风险。
- 内联数组：`{ inline: "sha256:<hash>", bytes: 0 }`，hash 为数组规范化 JSON 的 sha256。
- 指纹**排序后**参与 content-key（传参顺序无关）；每条指纹内部键也排序。
- 文件不存在 / 不可读 → `INVALID_INPUT`（message 带路径与建议）。

### 2.5 `meta.json`

```json
{
  "schemaVersion": 1,
  "artifactId": "demo/001/plot/timeseries-a1b2c3d4",
  "class": "plot",
  "kind": "timeseries",
  "dataset": "demo",
  "basins": ["001"],
  "scope": "single-basin",
  "createdAt": "2026-11-29T17:20:00.000Z",
  "producer": { "tool": "hydro_plot", "pluginVersion": "0.1.0" },
  "contentKey": "sha256:…64hex…",
  "params": { "kind": "timeseries", "layout": "auto", "dpi": 150, "format": "png" },
  "inputs": [{ "path": "…/001.csv", "column": "q", "bytes": 18234, "mtime": "…" }],
  "env": { "hydroutils": "0.2.0", "plugin": "0.1.0", "python": "3.12.12", "capabilities": "cartopy=true,chineseFont=true" },
  "files": [{ "name": "figure.png", "bytes": 102400, "sha256": "…" }],
  "ttlDays": 30,
  "extra": { "width": 1200, "height": 600, "layout": "overlay" }
}
```

- `files` 由提交时扫描 staging 目录得出（`meta.json` 自身不计入）；`sha256` 可选。
- `extra` 由调用方透传（图尺寸、解析后的布局等），**不得**覆盖结构字段
  （`schemaVersion/artifactId/class/kind/dataset/basins/scope/contentKey/files/ttlDays`）。
- `schemaVersion` 不认识 → 视为不可复用（`readMeta` 返回 `null`）。

### 2.6 门面 API（`store.createArtifactStore(options)`）

```js
const artifacts = createArtifactStore({ config, io, pluginVersion?, envFingerprint?, workspaceRoot?, logger? })
```

| 方法 | 签名 | 说明 |
|---|---|---|
| `resolve` | `({ dataset, inputs }) => Promise<{ id, type }>` | §2.2 的 dataset 解析；`inputs` 是 DataSpec 数组 |
| `find` | `({ class, kind, dataset, basins, params, inputs }) => Promise<{ hit, meta?, dir? }>` | 命中判定（§3.1） |
| `newStaging` | `() => Promise<{ dir }>` | 建 `<cacheRoot>/tmp/<uuid>` |
| `commit` | `({ stagingDir, class, kind, dataset, basins, params, inputs, payloads, extra, force? }) => Promise<meta>` | 原子落盘（§3.2） |
| `mirror` | `(meta, options?: {workspaceRoot?}) => Promise<{ mirrored, workspacePath?, paths?, warnings }>` | 工作区镜像（§3.4）；`workspaceRoot` 可按次覆盖（会话工作区在注册后才确定） |
| `list` | `(filter) => Promise<{ items, total, skippedCorrupt }>` | 只过滤 + 计数，不分页（`filter.limit` 给了才截断）。meta 不可读的槽位**跳过不报错**，但必须计入 `skippedCorrupt`（工具层据此提示"有 N 个产物元数据损坏，已跳过；可用 prune 隔离"） |
| `prune` | `(filter) => Promise<{ deleted, removed, skipped, kept, bytesFreed, dryRun, warnings }>` | `deleted` 与 `removed` 同为 artifactId 列表（兼容 workspace 的两种读法） |

- `inputs` 一律是 **DataSpec 数组**（`path`/`inline`/`column`/`timeColumn`），指纹由门面自己算
  —— 工具层的纯逻辑层因此不需要任何 I/O。
- `payloads` 接受 `string[]` 或 `{ name, bytes? }[]`；用于**校验** Python 声明的产物确实落在
  staging 里（防止"返回成功但没写文件"）。
- `envFingerprint` 可注入（测试用）；缺省读 `<stateRoot>/runtime.json`，读不到时退回
  `{ hydroutils: config.hydroutilsVersion, plugin, python: '' }`。
- `mirror` 的 `options.workspaceRoot` 是对 `createArtifactStore({ workspaceRoot })` 的
  **按次覆盖**：接线层在注册时通常还不知道会话工作区，工具层每次调用时传入即可。
  这是对 §2.6 契约的兼容超集（不传时退回门面创建时的值）。

### 2.7 低层函数（门面的实现，测试直接覆盖）

`readMeta(dir, io)` · `writeMeta(dir, meta, io)` · `findReusable({ config, io, location, contentKey, force })`
· `commitArtifact({ config, io, location, meta, stagingDir, payloads?, force? })`
· `listArtifacts(filter)` · `pruneArtifacts(input)` · `mirrorArtifact(input)`。

- `commitArtifact` / 门面 `commit` 返回的 meta 带 `dir`（槽位绝对路径）。`dir` **不写入**
  `meta.json`（磁盘记录必须与位置无关），只用于"提交后立刻拼载荷 path"：
  `force:true` / `reuse:false` 时没有 `find` 返回的 location，调用方（如 convert）
  必须靠 `meta.dir + files[0].name` 得到 `path`（边界条款 B5）。

### 2.8 产物类注册表（唯一来源 `src/artifacts/classes.js` 的 `ARTIFACT_CLASSES`）

| class | mirror | ttlDays | keepPerKey | 配置覆盖 | 用途 |
|---|---|---|---|---|---|
| `plot` | true | 30 | 2 | `retentionPlotDays` | 图（唯一镜像类） |
| `diagnose` | false | 90 | 5 | `retentionDiagnoseDays` | 指标 |
| `convert` | false | 7 | 2 | `retentionConvertDays` | 量纲换算中间产物 |
| **`series`** | false | 30 | 5 | `retentionSeriesDays` | **时序数据（`data.nc`）；不镜像（体积大，且用户真实数据在数据集目录，产物只是切片）** |
| **`qc`** | false | 90 | 5 | `retentionQcDays` | **质检结果（`data.csv` 干净序列 + `report.json` 机读报告）；不镜像（与 diagnose 同级保留，用户可能在多轮分析里反复回看）** |

规则（rev2 强调）：`classPolicy()` 对**未注册的类抛错**，所以新增 `series` 必须同步改 `classes.js`，否则 `hydro_series` 第一次落盘就会 `INTERNAL`。这是审阅抓到的 P0。载荷类型：`series` 落 `data.nc` + `meta.json`，**不参与** §3.4 的「只复制图片类载荷」——因为 `mirror:false` 直接跳过镜像。

## 3. 行为规则

### 3.1 复用（命中条件）

`find` 按以下顺序判定，四项**全部满足**才算命中（`force: true` 直接跳过）：

1. 槽位目录存在且是目录；
2. `meta.json` 可读、`schemaVersion` 认识、`meta.contentKey === 期望值`；
3. `meta.files` **至少 1 项**（空 `files` 说明提交时没扫到载荷，不可复用）；
4. 每一项的 `bytes` 是**有限数**且等于磁盘实际大小，文件存在且是普通文件。

任何一项不符 → 未命中（不删任何东西，交给 `prune`）。
未命中不报错：这是正常路径，调用方随后重建并提交。

> 第 3/4 条是"真实载荷"要求（边界条款 B1）：`find` 只读 meta 会被外部改动骗过
> （删图留 meta、把 `bytes` 写成 `null`），返回一个"声称文件还在"的旧记录。

### 3.2 原子写入（提交）

```
staging/<payload files>            ← 由工具层 + Python 写好
  → 扫描 staging 得出 files[]
  → 写入 staging/meta.json
  → mkdir 目标父目录
  → rename(staging → 槽位)          ← 原子
```

目标已被占用（`EEXIST`/`ENOTEMPTY`/`ENOTDIR`）时按**复核结果**分三种收敛（边界条款 B2/B3）：

1. **另一会话真的先落地**：目录 + `meta.json` 可读 + `contentKey` 相等 + 每个
   `files[].name` 存在且字节数一致 → 删除本次 staging，返回先到者的 meta
   （并发下两次调用得到同一 artifactId）。**不得**只 `readMeta()` 就返回。
2. **半成品/损坏槽位**（meta 可读但 key 不符、或载荷缺失/大小不符）：把槽位
   隔离（rename 到 `<cacheRoot>/tmp/trash-<uuid>`）后重试 rename，让重建
   **自愈**——用户不必先手动 prune。重试前若另一会话抢先落地，再复核一次。
3. **meta 不可读且槽位里有载荷**：我们不知道目录里是什么，**绝不替用户删数据**
   → `INTERNAL` + `hint` 给出自救路径：「加 `force:true` 重建，或运行
   `hydro_workspace({action:'prune'})` 隔离损坏槽位」。只残留 `meta.json.tmp`/空目录时走第 2 条自愈。

- `rename` 因跨设备失败（`EXDEV`）：回退为「**mkdir 目标目录** → 逐文件复制 →
  最后写 meta → 删 staging」。目录必须自己建（`copyFile` 不会替调用方建），
  复制失败时**目标半成品与 staging 都要清理**（边界条款 B4）。
  若同目录内 `meta.json.tmp → meta.json` 也 `EXDEV`，退化为直接覆盖写
  `meta.json`（它仍是最后写入的文件，`findReusable` 不会看到半个产物）。
- `force: true`：跳过复用查找，并把已存在的槽位**原子挪走**（rename 到
  `<cacheRoot>/tmp/trash-<uuid>`，随后尽力删除）再安装新目录。这是"忽略已有产物、强制重建"的
  落地方式；因此 `force` 不会让同一 key 出现两份目录。

### 3.3 并发

- 每次提交独立 staging（`<cacheRoot>/tmp/<uuid>`），互不干扰；
- 同 key 并发：后到者的 `rename` 失败 → 先**复核**（目录 + contentKey + 载荷），
  通过才复用先到者结果（§3.2），**不报错**；复核不过就自愈重建或报 `INTERNAL`；
- 清理只处理超期槽位；正在写入的目录在 tmp 下，不受影响。

### 3.4 工作区镜像

- 只镜像 `ARTIFACT_CLASSES[class].mirror === true` 的类（当前只有 `plot`）；
  `config.mirrorPlots === false` 或 `workspaceRoot === null` → 跳过（返回 `mirrored:false`，不 warn）。
- **`workspaceRoot` 必须已存在**：先 `stat`，不存在/不是目录 → 跳过 + warning，
  **不得** `mkdir -p` 重建整棵工作区树（边界条款 B6）。
- 路径：`<workspaceRoot>/<mirrorDir ?? '.dsh-hydrosystem'>/<class>/<dataset>/<basin>/<kind>-<key8>.<ext>`
  - `dataset` 里的 `/`（`_adhoc/<hash8>`）压成 `-`，保证单级；
  - `basin`：`scope === 'multi-basin'` 或 `basins.length > 1` → **固定 `_multi`**，
    不得用 `basins[0]`（边界条款 B8）；
  - 只复制图片类载荷（`.png/.jpg/.jpeg/.svg/.webp/.pdf`）；多个图片时 `paths` 全给，
    `workspacePath` 取第一张。
- **路径边界**：`mirrorDir` 解析（含 `realpath`）后必须仍落在 `workspaceRoot` 内；
  相对路径含 `..`、绝对路径落到工作区外、或经符号链接逃出 → 跳过 + warning，
  绝不写到工作区之外（边界条款 B7）。工作区内的绝对 `mirrorDir` 仍然允许。
- 幂等：目标存在且大小一致 → 跳过（不重写）。
- 目录首次创建时写入 `<镜像根>/.gitignore`，内容 `*\n!.gitignore\n`
  —— **不碰用户仓库根的 `.gitignore`**（理由见 §7-Q3）。
- **复用命中也要镜像**：plot 走复用路径（`reused:true`）时同样调用 `mirror`，
  把 `workspacePath` 填回 `images[]`；否则第二个会话拿到的仍是全局路径、
  自己的工作区里看不到图（边界条款 B10）。
- **失败只 warn**：任何 I/O 错误都进 `warnings`，绝不让工具调用失败。

### 3.5 清理

- 时机：`hydro_workspace({action:'prune'})`（激活后的一次性异步清理由接线层决定）。
- 策略来源：`filter.retention`（配置覆盖，已剔除 `null`/`0`）优先，否则
  `classPolicy(class).ttlDays`；`ttlDays` 为 `null` 或 `0` → **永不删**（计 `skipped`）。
- `retention` 的每个值必须是 `null`（永不删）或**有限且 ≥0** 的天数。负数 /
  `NaN` / `±Infinity` → `INVALID_INPUT`，**绝不**退化成"类默认 30 天"去删产物
  （边界条款 B9——把用户明确拒绝的配置解释成更短保留期属于静默破坏数据）。
- 顺序：先 `keepPerKey`（按 **`dataset + basin + contentKey`** 分组，保留 `createdAt` 最新的 N 份），
  再 `ttlDays`（超期删除）。后者不会误删刚重建的产物。
  - 分组键必须含 dataset 与 basin：同一个 content-key 可能出现在**不同项目**里（同样的
    参数、同样的输入指纹，各自的项目目录不同）。只按 contentKey 分组会把别的项目的
    产物当"冗余副本"删掉——用户实测的 P1 事故。
  - 同一 (dataset, basin, contentKey) 内才是真正的历史版本，才允许 keepPerKey 收敛。
- 安全：只处理 `<artifactsDir>/` 下、`parseArtifactId` 能解析的 4~5 段目录。
- **meta 不可读分两种**（边界条款 B4）：
  - `meta.json` 存在但损坏 → 计入 `skipped` + warning，**原地保留**（用户可能手工修）；
  - `meta.json` 缺失但目录里有载荷（半成品）→ **隔离**到
    `<cacheRoot>/tmp/quarantine/<artifactId>-<ts>`（不删除，可人工取回），
    计入 `skipped` + warning；`dryRun` 只报告路径不移动。
- 返回 `deleted[]`（含 artifactId/class/bytes/reason）、`skipped`、`kept`、`bytesFreed`、
  `warnings`；`dryRun:true` 只计算不删。
- 状态文件 `<stateRoot>/prune-state.json`（`{ lastRunAt, deleted, bytesFreed }`）best-effort 写入，
  写失败只 warn。

### 3.6 边界条款（本轮裁决）

这些条款是"实现细节之外还必须成立"的行为；对应 `test/robustness-p4/` 的 TC-P4-*。

| 编号 | 条款 | 守护用例 |
|---|---|---|
| B1 | **真实载荷才算命中**：`meta.files` 至少 1 项、`bytes` 为有限数且等于磁盘大小。空 `files` / `bytes:null` / 文件被删 / 大小不符 → miss。 | TC-P4-02a/02b、TC-03-14 |
| B2 | **key8 撞车必须复核**：`key8` 只有 32 bit，目录同名不代表同一产物；复用与提交回退都比对完整 `contentKey`。 | TC-03-16d |
| B3 | **半成品槽位自愈**：meta 可读但 key/载荷不符 → 隔离旧槽位后重建；meta 不可读且有载荷 → `INTERNAL` + 自救提示（`force:true` 重建或 `hydro_workspace({action:'prune'})` 隔离），绝不删用户数据。 | TC-P4-02b/03a/03c、TC-03-16e |
| B4 | **跨设备回退**：`copyFile` 不建目录，回退必须先 `mkdir`；失败路径同时清理目标半成品与 staging。`prune` 把"有载荷无 meta"隔离到 `tmp/quarantine/`。 | TC-P4-04、TC-03-16b、TC-03-20g |
| B5 | **`commit` 返回 `dir`**：不写进 `meta.json`；`force`/`reuse:false` 时调用方靠它拼 `path`。 | TC-09-14b3 |
| B6 | **不复活已删除的工作区**：镜像前 `stat(workspaceRoot)`，不存在 → 跳过 + warning。 | TC-P4-19 |
| B7 | **镜像路径不得逃出工作区**：`realpath` + 包含性校验；`..`/越界绝对路径 → 跳过 + warning。 | TC-P4-05c |
| B8 | **跨流域镜像段用 `_multi`**：`scope==='multi-basin'` 或 `basins.length>1`，不得用 `basins[0]`。 | TC-P4-20 |
| B9 | **`retention` 边界**：只接受 `null` 或有限非负天数；负数/`NaN`/`Infinity` → `INVALID_INPUT`，不退化成类默认。 | TC-P4-07c、TC-03-20h |
| B10 | **复用命中也要镜像**：命中路径同样 `mirror` 并把 `workspacePath` 填回 `images[]`；命中但无图片文件名 → warning。 | TC-P4-18b、TC-08-36 |
| B11 | **改像素的字段进 key**：`legend`、`title`、`xlabel`、`ylabel`、`series[].label`、`series[].style`、`basinId` 全部计入 content-key；**不存在"纯表现字段"**（只改标题也必须重画）。 | TC-08-40、TC-03-04c、TC-03-04d |

> 冲突时以本清单为准：例如 TC-P4-05c / TC-P4-07c 原本是 `[PIN]`（固化旧行为），
> 现已按 B7/B9 改成边界断言。

## 4. 错误

| 条件 | code | 说明 |
|---|---|---|
| 未注册的产物类 | `INTERNAL` | `classPolicy` 抛错：类名拼错必须尽早暴露 |
| content-key 形状非法（非 hex8） | `INVALID_INPUT` | 布局拒绝 |
| 段内含 `/` `\` 控制字符 / `.` / `..` | `INVALID_INPUT` | 拒绝而不是净化（防穿越） |
| `scope` 与 `basin` 不一致 | `INVALID_INPUT` | `multi-basin` ⇔ `_multi` |
| 输入文件不存在 / 不可读 | `INVALID_INPUT` | message 带路径与建议 |
| 参数含 `NaN`/`±Infinity` | `INVALID_INPUT` | JSON 无法表达，也不能进 key |
| staging 缺失 / 载荷与声明不符 | `INTERNAL` | 桥接/实现违约，不是用户输入问题 |
| 目标槽位存在、meta 不可读且槽位里有载荷（并发回退） | `INTERNAL` | 不覆盖用户数据；`hint` 指向 prune（会隔离到 `tmp/quarantine/`） |
| `retention.<class>` 为负数 / `NaN` / `±Infinity` | `INVALID_INPUT` | 不退化成类默认；`null`/`0` 表示永不删 |
| 镜像 `mirrorDir` 越出会话工作区 | 不报错 | 跳过 + warning（镜像失败绝不影响主流程） |

## 5. 配置项

`artifactsDir`（默认 `<hydrosystemRoot>/artifacts`，回退 `<dataRoot>/artifacts`） · `dataRoot` · `stateRoot` · `cacheRoot` · `hashStrategy`（`mtime-size`|`sha256`） ·
`mirrorPlots` · `mirrorDir` · `retention.{plot,diagnose,convert,series,qc}`（`0` = 永不删）。

## 6. 验收用例

### A. keys（`test/unit/artifacts.keys.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-03-01 | 同一调用两次、键序不同 | `computeContentKey` | 得到同一个 `sha256:<64hex>` |
| TC-03-02 | inputs 顺序颠倒 / 数组参数换序 | `computeContentKey` | 前者同 key；后者不同 key（数组保序） |
| TC-03-03 | 参数含 `reuse` `force` `signal` `dryRun` `dataset` | `normalizeParams` | 全部剔除 |
| TC-03-04 | class=plot 参数含 `title/xlabel/ylabel/legend/dpi/format/layout` | `normalizeParams` | **全部保留**（标题类也改像素，必须进 key） |
| TC-03-05 | 参数含 `NaN` / `Infinity` | `normalizeParams` | `INVALID_INPUT`，message 指出字段 |
| TC-03-06 | 只改 hydroutils 版本 / 只改 toolName | `computeContentKey` | 两种改动都换 key |
| TC-03-07 | 文件存在（mtime-size / sha256）、文件不存在 | `fingerprintFile` | 前者含 `bytes+mtime`、不含 `sha256`；后者含 `sha256`；缺失抛 `INVALID_INPUT` |

### B. layout（`test/unit/artifacts.layout.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-03-08 | 各种脏输入 | `sanitizeSegment` | 小写化、非法字符→`-`、折叠、首尾修剪、空→`_`、超长截断带 hash8 |
| TC-03-09 | 段含 `/`、`\`、`..`、控制字符 | `sanitizeSegment` / `resolveArtifactDir` | `INVALID_INPUT`（拒绝而非净化） |
| TC-03-10 | 单流域 | `resolveArtifactDir` | `dir = <artifactsDir>/demo/001/plot/timeseries-<key8>`；artifactId 正确 |
| TC-03-11 | 多流域 + scope 不一致 | `resolveArtifactDir` | `_multi` 正常；`scope` 不符 → `INVALID_INPUT` |
| TC-03-12 | 正常 id / 非法 id / `_adhoc` 两段 | `parseArtifactId` | 往返一致；非法返回 `null`；`_adhoc` 解析为两段 dataset |

### C. store（`test/unit/artifacts.store.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-03-13 | 显式 dataset / 非法 dataset / 未给 | `createArtifactStore().resolve` | 原样 / `ds-<hash8>` / `auto-<parent>-<hash8>`；`type` 正确 |
| TC-03-14 | 槽位 + meta + 载荷齐全 | `findReusable` | 返回 meta；内容键不符/文件大小不符/`force` → `null` |
| TC-03-15 | staging 有载荷 | `commitArtifact` | 载荷与 `meta.json` 一起落到槽位；`files[]` 与字节数正确 |
| TC-03-16 | 目标已存在 / `rename` 抛 `EXDEV` | `commitArtifact` | 已存在 → 保留先到者并删 staging；`EXDEV` → 复制回退成功 |
| TC-03-17 | 损坏/缺失/未来 schemaVersion | `readMeta`/`writeMeta` | 返回 `null` 不抛错；写入是 `meta.json.tmp` + rename |
| TC-03-18 | 两个产物、一个超期 | `listArtifacts` | 按 `createdAt` 倒序、按 dataset/basin/class/kind 过滤、`olderThanDays` 生效 |

### D. mirror（`test/unit/artifacts.mirror.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-03-19 | plot 类 + 工作区；diagnose 类；`workspaceRoot:null` | `mirrorArtifact` | plot 复制到 `.dsh-hydrosystem/plot/...` 且写自忽略 `.gitignore`；diagnose 跳过；null 跳过；目标已存在同尺寸 → 幂等；复制失败只 `warnings` |

### E. prune（`test/unit/artifacts.prune.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-03-20 | 超期 plot / `ttlDays:null` / meta 损坏 / 布局外目录 / 同 key 多份 | `pruneArtifacts` | 超期删除并计 `bytesFreed`；null 与损坏跳过；布局外不删；`keepPerKey` 只留最新 N 份；`dryRun` 不删 |
| TC-03-20i | 5 个**不同 dataset**（或不同 basin）共用同一 `contentKey` | `pruneArtifacts` | **一件都不删**：`keepPerKey` 分组键含 dataset+basin（用户实测的 D5：跨项目同 key 被当冗余副本删掉） |

> 说明：门面层（`createArtifactStore`）的 `resolve/find/commit/list/prune` 分支在
> TC-03-13…18 中一并覆盖；`plot` 的工具级串联（staging → Python → commit → mirror）在
> [08-tool-plot](08-tool-plot.md) 的 TC-08-16…18 覆盖。

### F. 产物类注册表（`test/unit/artifacts.classes.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-03-21 | — | `classPolicy('series')` | 返回 `{mirror:false, ttlDays:30, keepPerKey:5}`（rev2 新增：不注册会让 hydro_series 首次落盘就 INTERNAL） |
| TC-03-22 | — | `classPolicy('no-such-class')` | 抛错，message 含已注册类列表（含 `series`） |
| TC-03-23 | `retention.series=0` | `pruneArtifacts` 对 series 产物 | 永不删除（`0` 语义与其它类一致） |

## 7. 未决问题

- **Q1**：`_adhoc/<hash8>` 两级 dataset 目前**只在布局层支持**（`parseArtifactId`/`resolveArtifactDir`），
  工具路径统一产出 `auto-<parent>-<hash8>` 单级形态。是否要切回两级，待数据集注册表
  （[11-tool-dataset](11-tool-dataset.md)）定稿时再定。
- **Q2**：`sha256` 策略在缺少 `io.fs.readFileBytes` 时对 `.npz` 退化为 UTF-8 文本指纹
  （内容哈希仍稳定，但理论上存在碰撞）。默认策略 `sha256` 在正常 CSV/JSON 上不受影响。修法：给
  `src/bridge/node-io.js` 加 `readFileBytes`（属接线层写作用域）。
- **Q3**：镜像的 `.gitignore` 写在 `<镜像根>/.gitignore`（自忽略），**不**改用户仓库根的
  `.gitignore`。`PLAN.md` §5.6 的措辞可读成"写根 `.gitignore`"，这里选择更保守的做法以免
  污染用户仓库；如需改成追加根 `.gitignore`，只改 `mirror.js` 一处。
- **Q4**：`force: true` 用"挪走旧目录再装新的"实现（同 key 只有一份）。`keepPerKey` 因此主要
  防御历史残留与并发。若将来需要保留重建历史，应改为在槽位内建 `r1/r2` 子目录，属于布局变更。
- **Q5**：`envFingerprint` 额外带上 `capabilities`（字体/cartopy）——能力变化会让旧图失效。
  `PLAN.md` §5.3 只写了三要素，这里是有意扩展，理由：中文字体从无到有会改变图上文字。
