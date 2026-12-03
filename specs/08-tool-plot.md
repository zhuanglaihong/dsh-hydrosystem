# 08 — 工具 `hydro_plot`：水文图（8 种 kind）

> 状态：implemented（TC-08-01…34 全绿；`scripts/smoke-plot.mjs` 真机跑通 8 种 kind）
> 阶段：P3-d
> 依赖：[01-envelope](01-envelope.md) · [01b-bridge-invoke](01b-bridge-invoke.md) · [03-artifact-store](03-artifact-store.md) · [04-env-provision](04-env-provision.md) · [07-tool-diagnose](07-tool-diagnose.md)（写法与分层范本）
> 对应实现：`src/packages/hydroutils/tools/plot.{logic,js}` · `python/plot.py`
> 承接测试：`test/unit/plot.logic.test.mjs` · `test/python/test_plot.py` · `scripts/smoke-plot.mjs`（真机）

## 1. 背景与范围

"把这些序列画出来"是最常见的水文需求。本工具接收一到多份序列，出**图**，并把图存进
全局产物库（[03](03-artifact-store.md)），命中即复用、不重画。

**边界（PLAN §7.4）**：**只出图，绝不算指标**。需要指标请用 `hydro_diagnose`；
同量纲内的不同单位**自动换算**（方案 A，见 §2.4）；跨量纲（体积流量 ↔ 深度速率）
**拒绝**并指路 `hydro_convert`——两者相差一个流域面积，插件不能替用户猜。

### 1.1 分层

| 文件 | 职责 | 约束 |
|---|---|---|
| `plot.logic.js` | 参数校验/归一、单位校验、布局预判、分流域编排、复用/提交/镜像、结果整形 | **零 DSH import、零 IO**（I/O 全经 `deps`） |
| `plot.js` | `defineTool` 注册层：参数 DSL、输出 schema、`isConcurrencySafe:true` | 只做包装 |
| `python/plot.py` | 读序列、按 kind 调上游/自绘、写图到 `artifactDir`、回传尺寸与 warnings | 惰性 import、`Agg`、`MPLCONFIGDIR` |
| `scripts/smoke-plot.mjs` | 真机 8 种 kind + 复用 + 镜像验收 | 不入发布物 |

### 1.2 上游映射（PLAN §7.4）

| kind | 上游 | 本工具的处理 |
|---|---|---|
| `timeseries` | `plot_ts` | 统一 `t` 形态（每序列一条时间数组）+ 显式 `dash_lines` |
| `rainfall_runoff` | `plot_rainfall_runoff` | 单流量序列走上游；多流量序列自绘多面板（上游不支持多面板） |
| `scatter` | `plot_scatter_with_11line` | 1:1 线；多序列分面板 |
| `box` | `plot_boxes_matplotlib` | 每序列一个箱线组 |
| `ecdf` | `plot_ecdfs_matplot` | 先算 ECDF（`x` 升序、`y` 单调），再交给上游 |
| `heatmap` | `plot_heat_map` | 多序列 → `pandas.DataFrame`（行=序列） |
| `fdc` | `cal_fdc` + 自绘 | 上游只算不画，横轴为超越概率 |
| `map` | `plot_map_carto`（**改为自绘**，见 §7-Q1） | 需要 cartopy：投影 + 散点 + 经纬网 + colorbar |

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `kind` | enum | — | `timeseries`·`rainfall_runoff`·`scatter`·`box`·`ecdf`·`heatmap`·`fdc`·`map` |
| `series` | DataSpec[] | — | 竖直类 kind 的序列（1..12 条）；`rainfall_runoff` **不用** |
| `rainfall` | DataSpec | — | `kind=rainfall_runoff` 必需 |
| `flows` | DataSpec \| {input,label}[] | — | `kind=rainfall_runoff` 必需（1..12 条）；与 `series` 同形 |
| `layout` | `auto`\|`overlay`\|`facet` | `auto` | 布局（`auto` 由 Python 按数据解析） |
| `separate` | boolean | `false` | 每流域单独出图 |
| `title` / `xlabel` / `ylabel` | string | — | 图面文字 |
| `legend` | boolean | `true` | 是否画图例 |
| `dpi` | integer | `150` | 50–600 |
| `format` | `png`\|`svg` | `png` | 输出格式 |
| `timeRange` | `[string,string]` | — | `YYYY-MM-DD`，两端含 |
| `dataset` | string | — | 数据集 id（见 [03](03-artifact-store.md) §2.2） |
| `reuse` | boolean | `true` | 命中即返回，不重画 |
| `force` | boolean | `false` | 忽略已有产物，强制重建 |

`DataSpec`：同 [07](07-tool-diagnose.md) §2.1（`path`/`inline`/`dataset` 三选一 + `column`/`timeColumn`/
`basinId`/`unit`）。`series` 的每一项在 DataSpec 之上**额外允许**：

```js
{
  label?: string,       // 图例名；缺省用 basinId 或 "series-N"
  style?: string,       // 线段样式（"-" / "--" / ":" / "-."）
  latColumn?: string,   // kind=map：纬度列（默认 "lat"）
  lonColumn?: string,   // kind=map：经度列（默认 "lon"）
}
```

### 2.2 返回

```js
{
  images: [{                      // **永远数组**
    path: '/…/artifacts/demo/001/plot/timeseries-a1b2c3d4/figure.png',
    artifactId: 'demo/001/plot/timeseries-a1b2c3d4',
    kind: 'timeseries',
    basinIds: ['001'],
    width: 1200, height: 600, bytes: 102400,
    workspacePath: '/ws/.dsh-hydrosystem/plot/demo/001/timeseries-a1b2c3d4.png', // 镜像成功才有
    layout: 'overlay',
    reused: false,                // 本次是否复用已有产物
  }],
  dataset: 'demo',
  datasetInput: 'Demo Selfmade', // 调用方传的**原值**（dataset 被哈希成 ds-xxxxxxxx 时靠它认人；未传则省略）
  layout: 'overlay',              // 本次（或复用命中时记录的）最终布局
  warnings: [],
}
```

- `images` **永远数组**：`separate` 与多流域会产生多条；0 张时返回 `[]` + warning。
- `path` 是全局产物库内的绝对路径（权威副本）；`workspacePath` 是镜像副本（可缺）。
- `width`/`height` 由 Python 从写出的文件头读回（PNG 解析 IHDR，SVG 解析 `width`/`height`），
  不是"图尺寸 × dpi"的估算。

### 2.3 支持的 `kind` 与数据形状

| kind | 数据要求 | 说明 |
|---|---|---|
| `timeseries` | `series` ≥1 | 时间轴取 `timeColumn`；无时间列时用序号 |
| `rainfall_runoff` | `rainfall` + `flows` ≥1 | 双轴、降水倒挂；**单条流量 → `overlay`（一屏双轴）**，≥2 条 → `facet`（每流域一面板，共享时间轴） |
| `scatter` | `series` ≥1 | 单序列时 x=序号？**否**：单序列按「序列值为 y、同类序列 x」无意义，故 `scatter` 要求 **≥2 条**（第 1 条为观测、第 2 条为模拟）或单条序列带 `timeColumn` 时按前后半段配对？——见 §7-Q2，当前实现：≥2 条时取前两条配对，>2 条时逐对分面板 |
| `box` | `series` ≥1 | 每序列一组 |
| `ecdf` | `series` ≥1 | 每序列一条 ECDF 曲线 |
| `heatmap` | `series` ≥2 | 行=序列、列=按位置对齐的样本；长度不一致 → 截断到最短 + warning |
| `fdc` | `series` ≥1 | 每序列一条流量历时曲线（超越概率 0…1） |
| `map` | `series` = 1，需 `latColumn`/`lonColumn` | 需要 cartopy；缺 cartopy 时该 kind 不在可用列表 |

### 2.4 布局规则（必须与 PLAN §7.4 一致）

| 条件 | 行为 |
|---|---|
| ≤4 条序列、单位一致、量级比 ≤10 | `overlay` |
| >4 条，或最大/最小量级比 >10 | `facet`（共享 x 轴；Python 按数据解析） |
| `kind='rainfall_runoff'` | 单条流量恒 `overlay`（上游 `plot_rainfall_runoff` 只支持单面板 + 次坐标轴）；≥2 条流量强制 `facet`（即使传 `overlay`，也 facet + warning） |
| `separate: true` | 每流域独立**文件**（JS 侧拆分，每个一次提交） |
| 单位不一致 | **拒绝**：`UNIT_MISMATCH`，提示先 `hydro_convert` |

- `auto` 的**条数规则在 JS 侧预判**（>4 → 传 `facet`），**量级规则在 Python 侧**（要读数据）；
  Python 返回的 `data.layout` 是最终值并写进 `meta.extra.layout`。
- content-key 用**请求的** `layout`（`auto` 保持 `auto`），因此同一请求的键稳定；
  解析结果记在 `meta.extra`，不影响复用判定。
- **方案 A（同族换算，2026-12-03 用户拍板）**：`src/packages/hydroutils/tools/unit-plan.js`
  是唯一事实来源（`CANONICAL_UNITS` / `unitFamilyOf` / `conversionFactor` / `planUnitConversion`）。
  图内单位**以第一条显式声明的序列为准**（不擅自归一成 m^3/s 或 mm/d），其余同族序列
  下发 `unitScale` 由 Python 折算后再画，并把 `input.unit` 改写成目标单位（否则纵轴标签会各写各的）。
- 跨量纲 → `UNIT_MISMATCH`，消息里点名两侧单位与量纲，并给出两条出路
  （`hydro_convert` 带 `area`，或让每条序列写同一单位）。
- 单位别名归一的**单一事实来源是 `convert.logic.js`**（`normalizeUnit` / `unitKind`）：
  plot 不再维护自己的别名表，避免"convert 认得 `mm/h`、plot 不认得"的漂移（边界条款 B1）。
  覆盖 `mm/h`、`in/h`、`mm/3h`、`gal/s` 等 convert 支持的写法。
- 两侧都是**已知**单位且不同 → `UNIT_MISMATCH`；
  **已知 + 未收录混用 → 也拒绝**（`UNIT_MISMATCH`）：未知单位可能差 1000 倍，
  静默叠加会画出错图；只有"全部未收录且写法不同"才降级为 warning。

### 2.5 输出与复用

- 产物类 `plot`：`ttlDays 30`、`keepPerKey 2`、`mirror: true`。
- 槽位：`<dataset>/<basin|_multi>/plot/<kind>-<key8>/figure.<ext>`。
- **复用语义（写死）**：`reuse !== false && !force` 时先 `artifacts.find`；命中 → **只按 `meta`
  整形返回**（**不启动 Python**、不用任何本次重算值配旧 `path`，`reused: true`）。
  `force: true` → 跳过查找并替换槽位。
- **提交失败必须给自救路径**：`artifacts.commit` 抛错时归一为 `INTERNAL`，`details.hint`
  必须含「加 `force:true` 重建，或运行 `hydro_workspace({action:'prune'})` 清理损坏的产物目录」
  （用户实测的 W6：之前只抛"提交失败"四个字，用户完全不知道下一步）。
- **命中也要镜像**：复用路径同样调用 `artifacts.mirror(meta, { workspaceRoot })`，
  把 `workspacePath` 填回 `images[]`；否则第二个会话在工作区看不到图
  （[03](03-artifact-store.md) §3.4 边界条款 B10）。镜像失败只 warn，不影响复用。
  命中但 `meta.files` 没有可用的图片文件名 → 补一条 warning（不静默返回空 `images`）。
- **`datasetInput` 回显原值**：`dataset` 会被规范化（非法字符/超长 → `ds-<hash8>`），
  返回值额外给 `datasetInput`（调用方原值，未传则省略），便于在 `hydro_workspace list`
  里认出自己的项目（用户实测的 W8）。
- **dataset 只解析一次**：`separate` 拆的是"图"，不是"数据集"；dataset 在循环外按
  **全部输入**解析一次，`find`/`commit` 都下发同一个 id，返回值同时给
  `dataset` 与 `datasets[]`（设计上长度为 1；若确实跨多个 dataset 给 `[]`，
  绝不只报最后一个——边界条款 B3）。
- content-key 计入 `legend`、`title`、`xlabel`、`ylabel`、`series[].label`、
  `series[].style`、`basins`，见 [03](03-artifact-store.md) §2.3。**只改标题也会换 key
  并重新渲染**——旧实现把标题类当"纯表现字段"剔除，结果新标题被静默吞掉
  （`reused:true`、字节数不变），这是用户实测发现的 P0。
- 镜像：交给 [03](03-artifact-store.md) §3.4；失败只进 `warnings`。

### 2.6 依赖注入（接线契约）

```js
deps = {
  config,                     // ResolvedConfig（dataRoot/stateRoot/cacheRoot/hashStrategy/mirrorPlots…）
  env: { status() },          // capabilities.plotKinds / chineseFont
  invokePython(options),      // ⚠️ 必须支持 options.artifactDir（本次 staging 目录）
  paths: { python, script },  // getter（venv 可能后于注册才就绪）
  workspaceRoot: string|null, // 可为空：为空时回退 workingDirectory.ensure
  workingDirectory: { ensure(agent, signal) }, // 可选，与 diagnose 同形
  artifacts: { resolve, find, newStaging, commit, mirror, list, prune },
}
```

- `artifacts` 由 `createArtifactStore({ config, io })` 组装（见 [03](03-artifact-store.md) §2.6）；
  **`mirror` 需要按次传 `workspaceRoot`**：`artifacts.mirror(meta, { workspaceRoot })`。
- `workingDirectory` 缺失且 `workspaceRoot` 为空时：只影响"用了 path"与镜像；
  纯 inline 调用仍可出图（不镜像）。

与 [03](03-artifact-store.md) §2.6 的门面一一对应；本工具**不直接接触** `io` 与 `node:fs`。

### 2.7 工具描述必含「输入怎么填」

`PLOT_DESCRIPTION` 必须给出可直接照抄的 DataSpec 示例（内联与文件各一条；`series` 是数组，
要让人看出"数组里放 DataSpec"）：

```json
{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }
```
```json
{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }
```

对应 TC-08-22b。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `kind` 必填，必须在 8 种之内；未知 → `INVALID_INPUT` 并列出全部 kind |
| R2 | `kind !== 'rainfall_runoff'` 需要 `series`（1..12 条）；`rainfall_runoff` 需要 `rainfall` + `flows`，给 `series` 只 warning（忽略） |
| R3 | DataSpec 校验同 [07](07-tool-diagnose.md) R2/R3/R13（`path`/`inline`/`dataset` 三选一、长度上限、扩展名、重复时间戳由 Python 处理） |
| R4 | `path` 相对路径以 `deps.workspaceRoot` 解析；`workspaceRoot === null` 且用了 path → `INTERNAL`（接线缺失，不猜 cwd） |
| R5 | `layout` 必须在 `auto/overlay/facet`；`format` 必须在 `png/svg`；`dpi` ∈ [50,600]（默认 150） |
| R6 | 单位一致性见 §2.4；`rainfall_runoff` 的 flows 之间必须同单位，rainfall 单独（长度单位缺失 → warning） |
| R7 | `separate:true` → 按 `basinId` 分组；**无 `basinId` 时每条序列自成一组，但组内 `basins` 为 `[]`、槽位仍用 `_multi`**，不得虚构 `s1…sN` 这类占位流域名，每组一次提交 |
| R8 | `separate:false` → 一张图：所有序列同一 `basinId` 时归属该流域；未给 `basinId` 或给了多个不同值时 `basins` 为**实际给出的** id 列表（一个都没有就是 `[]`），槽位用 `_multi`。**绝不虚构标识**：`images[].basinIds` 只回显调用方真的给过的 `basinId` |
| R9 | 环境未就绪 → `ENV_NOT_READY` + `hydro_workspace({action:'ensure'})` 提示；**不得**让 Python 装环境 |
| R10 | `kind` 不在 `env.capabilities.plotKinds` 内 → `INVALID_INPUT`，details 给 `available` 与"如何恢复"（`map` → 装 cartopy/重跑 ensure；全部为空 → `ENV_NOT_READY`） |
| R11 | 中文字体：`capabilities.chineseFont === false` 时，**含中日韩字符**的 `title/xlabel/ylabel/label` 回退英文默认值 + warning（绝不画方块）。即使字体可用，也只在探测到 CJK 字体时才启用中文 rcParams |
| R12 | `timeRange` 过滤在 Python 侧、读完数据后执行；过滤后为空 → `DATA_PARSING_FAILED` |
| R13 | 上游 `plot_ts` 陷阱：`t` **必须**统一为"每条序列一条时间数组"，并显式传 `dash_lines`（`len == len(y)`），否则多序列 + 日期列表会取错时间轴 / `IndexError`。`plot_rainfall_runoff` 同理：内部 `tt = t[k] if type(t) is list else t`，**单流量时必须传数组**（传 list 会退化成第一个日期，形状 1 vs n） |
| R14 | 上游 NaN 行为：`plot_ts` 遇到 NaN 会把**整条序列**改画散点（`"*"`）。工具描述必须写明；JS 侧不拦 NaN（是否缺测由 [07](07-tool-diagnose.md) 决定） |
| R15 | `map` 需要 cartopy；**不联网下载 NaturalEarth 底图**（见 §7-Q1），缺底图时只画投影散点 + 经纬网 + colorbar，并在 warnings 说明 |
| R16 | Python 侧错误透传（`INVALID_INPUT`/`DATA_PARSING_FAILED`/`UPSTREAM_ERROR`），JS 不吞 |
| R17 | 产物提交后立即镜像；镜像 warning 追加到返回值，**不影响** `images` |
| R18 | 一次调用最多 12 条序列（上游调色板长度上限）+ 12 张图（`separate` 分组上限）；超出 `INVALID_INPUT` |
| R19 | **时间轴刻度必须由工具接管**：日期字符串一律先转 `datetime64` 再交给上游（字符串会被 matplotlib 当**分类轴**，一个数据点一个刻度）；随后 `AutoDateLocator(minticks=3, maxticks=7)` + 按跨度自适应 `DateFormatter`（<2 天 `%m-%d %H:%M`、<120 天 `%m-%d`、<1100 天 `%Y-%m`、否则 `%Y`）；网格改浅灰细线（`color='0.85', linewidth=0.6`）且压在数据下方；刻度字号 9/10、轴标签 11、图例 9、标题 12。依据：真机 730 天日值曾出现 **730 个日期标签重叠 + 730 条竖网格线把图糊成 50% 灰** |

## 4. 错误

| 条件 | code | retryable |
|---|---|---|
| `kind` 缺失/非法、`series` 形状错、`dpi`/`format`/`layout` 非法 | `INVALID_INPUT` | false |
| `scatter` 序列数 <2、`heatmap` 序列数 <2 | `INVALID_INPUT` | false |
| 序列数超 12 | `INVALID_INPUT` | false |
| 单位不一致 | `UNIT_MISMATCH` | false |
| `map` 不可用（缺 cartopy） | `INVALID_INPUT` | false |
| 环境未就绪 / 能力列表为空 | `ENV_NOT_READY` | false |
| 文件读不到、解析失败、时间交集为空、`timeRange` 过滤后为空 | `DATA_PARSING_FAILED` | false |
| 上游绘图抛错（含字体、cartopy 数据） | `UPSTREAM_ERROR` | false |
| **产物目录写不进去**（`PermissionError` / `OSError` 的 `EACCES`/`EPERM`/`ENOSPC`/`EROFS`/`EDQUOT`） | `INTERNAL` | false，`hint` 说明"产物库不可写" |
| `rainfall_runoff` 的流量与降水长度不一致 / 时间戳不一致 | `INVALID_INPUT` | false |
| 接线缺失（无 `invokePython`/`paths`/`workspaceRoot`） | `INTERNAL` | false |
| 产物层提交/读写失败 | `INTERNAL` | false |

### 4.1 边界条款（本轮裁决）

| 编号 | 条款 | 守护用例 |
|---|---|---|
| B1 | **单位表以 convert 为单一事实来源**；已知 + 未知混用 → `UNIT_MISMATCH`（不再只 warning）。 | TC-08-39/39b |
| B2 | **不得静默丢数据**：`scatter` 奇数条 → warning 点名孤儿序列；`heatmap` 长度不一致 → warning 说明截断到最短列；`rainfall_runoff` 多流量序列必须校验与降水**等长且时间戳相同**，否则 `INVALID_INPUT`，禁止用降水时间轴画流量。 | TC-08-35a/b/c/d、TC-08-38 |
| B3 | **`separate` 不得分裂 dataset**：dataset 在循环外按全部输入解析一次；`datasets[]` 与 `dataset` 一致，跨多个时给 `[]`。 | TC-08-37 |
| B4 | **渲染失败分类**：产物目录不可写（errno ∈ `EACCES/EPERM/ENOSPC/EROFS/EDQUOT`）→ `INTERNAL` + 可执行 hint；其余渲染异常才是 `UPSTREAM_ERROR`。 | TC-P4-14、TC-08-35e |

## 5. 配置项

`maxInlineSamples` · `allowDataOutsideWorkspace` · `maxInputBytes` · `hashStrategy` ·
`mirrorPlots` · `mirrorDir` · `retention.plot` · 环境层 `capabilities`。

## 6. 验收用例

### A. JS 侧（`test/unit/plot.logic.test.mjs`，注入假 env/invoke/artifacts）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-08-01 | `kind` 缺失 / `kind:'pie'` | 调用 | `INVALID_INPUT`，message 含 8 种 kind |
| TC-08-02 | `series: []` / 非数组 | 调用 | `INVALID_INPUT`，提示 1..12 条 |
| TC-08-03 | DataSpec 同时给 `path` 与 `inline` | 调用 | `INVALID_INPUT` |
| TC-08-04 | `layout:'grid'` | 调用 | `INVALID_INPUT`，列出 auto/overlay/facet |
| TC-08-05 | `dpi: 20` / `dpi: 900` / 省略 | 调用 | 前两者 `INVALID_INPUT`；省略按 150 下发 |
| TC-08-06 | `format:'pdf'` / `'svg'` | 调用 | 前者 `INVALID_INPUT`；后者下发生效 |
| TC-08-07 | 两序列 `m3/s` 与 `mm/d` | 调用 | `UNIT_MISMATCH`，hint 指向 `hydro_convert` |
| TC-08-08 | `mm/d` 与 `mm/day` | 调用 | 通过（别名归一） |
| TC-08-09 | 环境未就绪 | 调用 | `ENV_NOT_READY` + ensure 提示，且**未调用** Python |
| TC-08-10 | `capabilities.plotKinds` 无 `map`，请求 `map` | 调用 | `INVALID_INPUT`，hint 含 cartopy |
| TC-08-11 | `rainfall_runoff` 缺 `rainfall` / 缺 `flows` | 调用 | `INVALID_INPUT` |
| TC-08-12 | `rainfall_runoff` + 单条流量 + `layout:'overlay'` | 调用 | 请求 `layout` 保持 `overlay`、返回 `layout:'overlay'`、无 facet warning（早期实现无条件下发 facet，与「一屏双轴」的实际渲染矛盾） |
| TC-08-12b | `rainfall_runoff` + 2 条流量 + `layout:'overlay'` | 调用 | 强制改 `facet`、warning 说明「按流域分面」 |
| TC-08-13 | 2 条同单位序列，`layout` 省略 | 调用 | 下发 `layout:'auto'`；结果 `layout` 取 Python 的 `data.layout` |
| TC-08-14 | 5 条序列，`layout` 省略 | 调用 | JS 预判为 `facet` 下发（条数规则） |
| TC-08-15 | 3 条不同 `basinId` + `separate:true` | 调用 | 3 次提交、3 张图、`basinIds` 各自单流域、`artifactId` 互不相同 |
| TC-08-16 | 已有产物命中（假 `find` 返回 meta） | 调用 | **不调用** `invokePython`；返回同 `artifactId`/尺寸；`reused:true` |
| TC-08-17 | 未命中 | 调用 | `newStaging` → `invokePython(artifactDir=staging.dir)` → `commit(payloads)` → `mirror`；`images` 为数组 |
| TC-08-18 | `force:true` | 调用 | 跳过 `find`，仍调用 Python，且 `commit` 带 `force:true` |
| TC-08-19 | 只改 `title` | 调用 | 传给 `find` 的 params **含** title（两次 key 不同，视为未命中、重新渲染） |
| TC-08-20 | Python 返回 `DATA_PARSING_FAILED` | 调用 | 原样透传错误码与 details |
| TC-08-21 | 用 `path` 但 `workspaceRoot:null` | 调用 | `INTERNAL`（接线问题，不猜 cwd） |
| TC-08-22 | 静态检查 `PLOT_DESCRIPTION` | 读常量 | 含 8 种 kind、NaN 散点说明、中文回退、map 需 cartopy、复用语义 |
| TC-08-22b | 静态检查 `PLOT_DESCRIPTION` | 读常量 | 同时含 `inline` 与 `path` 两种 DataSpec 示例；不含内部代号 |
| TC-08-23 | `images` 永远数组：Python 返回 0 个 artifact | 调用 | `images: []` + warning，不抛错 |
| TC-08-24 | `commit` 返回的 meta 无 width/height（老产物） | 调用 | 尺寸降级为 `null`，不抛错 |
| TC-08-41 | 序列都不给 `basinId`（`separate:false` / `separate:true`） | 调用 | `images[].basinIds` 为 `[]`；`commit`/`find` 的 `basins` 为 `[]`（槽位 `_multi`）；**不出现 `s1`/`s2`** |
| TC-08-42 | `dataset:'Demo Selfmade'`（非法 id，会被哈希） | 调用 | 返回 `dataset==='ds-<hash8>'`，同时 `datasetInput==='Demo Selfmade'`（W8） |
| TC-08-43 | 假 `artifacts.commit` 抛错 | 调用 | `INTERNAL`；`details.hint` 同时含 `force:true` 与 `prune`（D6/W6 自救路径） |
| TC-08-44 | 读 `hydro_plot` 工具定义（description + 全部参数说明） | 静态断言 | **不含**"不参与复用键"/"纯表现字段"；`title`/`label`/`style` 的说明不再声称不影响复用（D1） |

### B. Python 侧（`test/python/test_plot.py`，注入假 renderer，不依赖 matplotlib/hydroutils）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-08-25 | 非法 `kind` / 非法 `format` / `dpi` 越界 | `main` | `ok:false` + `INVALID_INPUT`，退出码 2 |
| TC-08-26 | 2 条同量级序列、`layout:'auto'` | `resolve_layout` | `overlay` |
| TC-08-27 | 量级比 >10（同单位）、5 条序列 | `resolve_layout` | 两者都 `facet` |
| TC-08-28 | `kind='rainfall_runoff'` + 单条流量 + `layout:'overlay'` | `resolve_layout` | `overlay`、无 warning |
| TC-08-28b | `kind='rainfall_runoff'` + 多条流量 + `layout:'overlay'` | `resolve_layout` | `facet` + warning（含「分面」） |
| TC-08-29 | `chineseFont:false` + 中文标题 | 渲染请求 | renderer 收到英文回退标签 + warning |
| TC-08-30 | CSV（含 timeColumn）+ `timeRange` | 加载 | `times` 过滤生效、`values` 正确；缺列 → `DATA_PARSING_FAILED` |
| TC-08-31 | 假 renderer 写一个 PNG 头 | `main` | 信封含 `images[{name,path,width,height,bytes}]` + `artifacts` 条目；stdout 单行 |
| TC-08-32 | SVG 输出 | `main` | `width`/`height` 从 SVG 头读出；`artifacts[].kind='image'` |
| TC-08-33 | 模块顶层 import | 静态检查 | 顶层**不得** import hydroutils/matplotlib；`MPLCONFIGDIR` 在 import 前设置 |
| TC-08-34 | JS 与 Python 的 `PLOT_KINDS` | 静态比对 | 两个列表完全一致（顺序同 PLAN §7.4） |
| TC-08-45 | `_datetime_axis` 三种输入 | 单测 | 日期字符串 → `datetime64`；`['a','b']`/`[1,2,3]`/`[]` → `None`；已转换数组再传入 → `None` 且**不抛** `truth value of an array is ambiguous` |
| TC-08-46 | 730 点日值真实渲染（venv） | 渲染 + 像素统计 | x 轴刻度 ≤ 7（`DateFormatter` 生效）；灰(150–230) 像素占比 < 15%（原 50%）；网格 `0.85` 且在数据下方 |

> Python 侧测试用**假 renderer**（注入 `renderer=` 参数），因此系统 python3（3.9）在没有
> matplotlib/hydroutils 的环境里也能跑；真实绘制由 `scripts/smoke-plot.mjs` 真机覆盖。

## 7. 未决问题

- **Q1（`map` 底图）**：上游 `plot_map_carto` 会通过 `NaturalEarthFeature`/`coastlines()`
  下载 shapefile 到 `~/.local/share/cartopy`。这与两条硬约束冲突（不联网下载数据；
  沙箱下不可写）。**当前实现**：`map` 自绘 cartopy 投影 + 散点 + 经纬网 + colorbar，
  完全不联网，并在 warnings 注明"未绘制海岸线/行政界"。若将来允许联网或随包带底图，
  可切回上游并只在底图缺失时降级。
- **Q2（`scatter` 的单序列语义）**：观测-模拟散点需要两条序列。当前要求 ≥2 条（前两条配对），
  >2 条逐对分面板。是否需要支持"单文件两列（obs,sim）"的写法，待用户反馈。
- **Q3（单位表重复）**：**已裁决**（本轮）。`plot.logic.js` **不再**维护自己的别名表，
  改为复用 `convert.logic.js` 的 `normalizeUnit` / `unitKind`（单位表的单一事实来源，
  见 §2.4 与 §4.1 边界条款 B1）。`diagnose.logic.js` 仍有一份独立表（写作用域外）；
  后续应让它也改指 convert 的表，届时三处收敛为一处。
- **Q4（`separate` 与 `facet` 的组合）**：`separate:true` 时每个流域一张图，`layout` 对单序列
  无意义（恒为 `overlay`）。当前保留用户传值但 Python 对单序列强制 `overlay`。
- **Q5（`facet` 的图形形状）**：面板数与 `fig_size` 的自动换算目前是"每面板 4×3 英寸"的经验值；
  是否需要让用户显式给 `figSize`，待真实使用反馈。
