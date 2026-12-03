# 09 — 工具 `hydro_convert`：流量/径流深的量纲换算

> 状态：implemented（真机已用 hydroutils 0.2.0 验证两个方向 + 往返误差 4e-16）
> 阶段：P4（与 06-tool-inspect 同批）
> 依赖：01-envelope · 01b-invoke · 04-env-provision · 02-config · 03-artifact-store（产物落盘）
> 对应实现：`src/packages/hydroutils/tools/convert.{logic,js}` · `python/convert.py`
> 承接测试：`test/unit/convert.logic.test.mjs` · `test/python/test_convert.py`

## 1. 背景与范围

`m^3/s`（体积流量）与 `mm/d`（径流深速率）是水文里最容易搞混的一对单位：
一个需要流域面积、方向还容易反。用户把 CAMELS 的 `mm/d` 与实测站的 `m^3/s`
直接一起算指标，结果全是负的 NSE —— 这不是算法问题，是量纲问题。

`hydro_convert` 只做一件事：**把一份序列换成另一个量纲，并给出所用的换算因子**。

**边界**：

| 不做 | 原因 |
|---|---|
| 不算指标 | 指标归 `hydro_diagnose`（specs/07） |
| 不画图 | 图归 `hydro_plot`（specs/08） |
| 不猜单位 | `sourceUnit` 与 `input.unit` 都没有 → `INVALID_INPUT`，绝不"按量级猜一个" |
| 不静默降级 | 面积对不齐、单位不支持 → 报错并给出可执行建议，不用均值/近似顶上 |

> **设计决定（P4 收敛，D2 修订）：命中复用必须保证"返回的统计 == path 指向的内容"。**
> 本工具是逐元素线性变换（几千行 O(n)），而产物类 `convert` 在
> `artifacts/classes.js` 里的定位就是"纯中间产物，重算便宜，保留期最短（7 天）"。
> 因此 `reuse:true` 命中时**仍然重新计算，并把结果重写进同一个槽位（`commit` 带 `force`）**：
> 小数据的 `inline`、统计与落盘文件三者永远一致，`artifactId` 保持稳定。
>
> **禁止**"重算一遍、却把 `path` 指向旧文件"：一旦输入指纹误判（典型：`mtime-size`
> 策略下内容变了而大小与 mtime 没变），用户会同时看到新 `inline` 与旧 CSV 内容，
> 同一响应自相矛盾（用户实测的 P0）。重写槽位是保证一致性的最简实现，也自动修复
> 被误判的旧槽位。若哪天换算是昂贵操作（如跨数据集重采样），再改成"命中即从产物
> 读回统计"的方案——但**绝不允许**混用。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `input` | DataSpec \| DataSpec[] | ✅ | — | 单份或多份序列（多份共用同一个 `targetUnit`） |
| `targetUnit` | string | ✅ | — | 目标单位（别名归一后必须受支持，见 §2.3） |
| `sourceUnit` | string | — | 取 `input.unit` | 源单位。两份都给且归一后不同 → `UNIT_MISMATCH` |
| `area` | number \| DataSpec | 跨量纲时必填 | — | 流域面积：常数或逐时步序列 |
| `areaUnit` | string | — | `'km^2'` | 面积单位，必须是**面积量纲**（§2.4） |
| `dataset` | string | — | — | 产物标签（仅用于产物库组织与回显） |
| `reuse` | boolean | — | `true` | 命中同 key 产物时复用其 `artifactId`，并**重算后覆盖同一槽位**（保证 path 与统计一致，见 §1 设计决定） |
| `force` | boolean | — | `false` | 为 `true` 时跳过复用查找、重新提交产物 |

`DataSpec`（与 specs/07 §2.1 同构）：`{ path?, inline?, column?, timeColumn?, basinId?, unit? }`，
`path` / `inline` / `dataset` 三选一（`dataset` 形态见 [12](12-catalog-series.md) §2.3）。

### 2.2 返回

```js
{
  converted: [
    {
      path: '…/convert/series-9f1c2d3e/series.csv',   // 落盘后的文件绝对路径（未落盘时缺省）
      artifactId: 'demo/001/convert/series-9f1c2d3e', // 未落盘时缺省
      basinId: '001',                                 // 仅当调用方给了 basinId 时回显
      unit: 'mm/d',                                   // 归一后的目标单位（规范写法）
      samples: 1826,                                  // 输入数据行数
      min: 0, max: 412.7, mean: 15.83,                // 换算后**有限值**的统计；无有限值时 null
      inline: [0.864, 1.728, …],                      // 仅当 samples ≤ 200（INLINE_ECHO_LIMIT）
    },
  ],
  sourceUnit: 'm^3/s',      // 归一后的源单位（多输入必须一致，见 R6）
  targetUnit: 'mm/d',
  factor: 0.0864,           // 换算后 = 换算前 × factor；逐时步面积可变时 null
  datasetInput: 'Demo Selfmade', // 调用方传的 dataset 原值（被哈希时靠它认人；未给则省略）
  warnings: [],
}
```

写死的口径：

- **`factor`**：`target = source × factor`。用 `conv(1.0)` 实测得到（因子由上游给，插件
  不维护自己的换算表）；`null` 仅出现在"面积逐时步变化"时，此时附 warning 说明。
- **`samples`** = 输入**数据行数**（含缺测行）。缺测原样保留为 `NaN` 写进产物，不参与
  `min/max/mean`，并写 warning 披露个数。
- **`inline`** 只在 `samples ≤ INLINE_ECHO_LIMIT`（默认 200）时出现（大数据只落产物，避免把
  几十万个数塞进模型上下文）。
- `converted` **顺序与 `input` 数组一致**；`input` 是单对象时结果仍是长度 1 的数组。

### 2.3 支持的单位（规范写法）与别名

支持的**规范写法**（其余一律 `UNIT_MISMATCH`）：

| 族 | 规范写法 | 量纲 |
|---|---|---|
| 体积流量 | `m^3/s` · `ft^3/s` · `l/s` · `gal/s` | L³/T |
| 深度速率 | `mm/d` · `mm/h` · `mm/<N>h` · `mm/<N>d`（N≥1） · `in/d` · `in/h` | L/T |
| 绝对深度 | `mm` · `in` | L |

**别名归一（R1，大小写不敏感、忽略空白）**：

| 别名 | 规范 |
|---|---|
| `m3/s`, `m³/s`, `m^3s-1`, `m3s-1`, `cms`, `cumec`, `cumecs`, `m^3/sec` | `m^3/s` |
| `ft3/s`, `ft³/s`, `ft^3s-1`, `cfs` | `ft^3/s` |
| `l/s`, `ls-1`, `l/s-1`, `lps` | `l/s` |
| `gal/s`, `gals`, `gal/s-1` | `gal/s` |
| `mm/day`, `mmd-1`, `mm/d-1`, `mm·d-1`, `mm/day-1`, `mm_per_day` | `mm/d` |
| `mm/hr`, `mm/hour`, `mmh-1`, `mm/h-1` | `mm/h` |
| `mm/3hr`, `mm/3hrs` | `mm/3h`（N 通用） |
| `in/day`, `ind-1`, `in/d-1` | `in/d` |
| `in/hr`, `in/hour`, `inh-1` | `in/h` |
| `mm`, `millimeter(s)` | `mm` |
| `in`, `inch`, `inches` | `in` |

**`mm` ≠ `mm/d`（写死）**：绝对深度（"这一时段累计了多少毫米"）与深度速率
（"每天多少毫米"）是两个量纲，能不能互换取决于**时间步长**，因此处理方式完全不同
（R3）。把它们当同一单位是"单位搞反"最典型的来源，测试必须覆盖。

`cm`/`m` 深度与 `cm/d`/`m/d` 等**不在支持集合内**（上游 `hydro_units` 只认
`mm`/`in`）→ `UNIT_MISMATCH`，hint 给出支持的规范单位列表。

**同族绝对深度由插件自己算（边界条款 B1）**：上游 `streamflow_unit_conv` 对绝对深度
**一律 `ValueError`**（连 `mm→mm` 恒等都抛），因为它的语义是"流量 ↔ 径流深"。
因此 `mm ↔ in` 的同族换算**不经过上游**，直接用常数 `1 in = 25.4 mm` 本地计算：

| 源 → 目标 | 换算 | `factor` |
|---|---|---|
| `mm → mm`、`in → in` | 恒等 | `1` |
| `in → mm` | `× 25.4` | `25.4` |
| `mm → in` | `÷ 25.4` | `1/25.4` |

- 其它绝对深度单位（`cm`/`m`）不在支持集合 → 仍 `UNIT_MISMATCH`，**不猜因子**。
- 往返一致性自检（R8）同样走本地反算，不调用上游。
- `mm` ↔ 速率/体积仍按 R3 补步长后交给上游。

### 2.4 面积单位与面积形态

面积单位（别名归一后）：`km^2`（`km2`/`km²`）· `m^2`（`m2`/`m²`）· `ha` · `mi^2`
（`mi2`/`mi²`）· `ft^2`（`ft2`/`ft²`）· `acre`（`acres`）。其余 → `INVALID_INPUT`，
message 明确"面积必须是面积量纲"。

`area` 的两种形态：

| 形态 | 语义 |
|---|---|
| `number` | 常数面积（单位由 `areaUnit` 决定）；必须 `> 0` 且有限 |
| `DataSpec` | 逐时步面积：读到**恰好 1 个**有限值 → 当常数；读到与输入**等长** → 按位置逐时步对应（两侧都有时间且等长时写 warning 提醒按位置对齐）；其余（长度不匹配、无法对齐）→ `INVALID_INPUT` |

**不静默降级**：面积对不齐时**不**用均值顶上（那会把水量算错一个量级），明确报错。

### 2.7 工具描述必含「输入怎么填」

`CONVERT_DESCRIPTION` 必须给出可直接照抄的 DataSpec 示例（内联与文件各一条），
理由同 specs/07 §2.4：只说"给 DataSpec"会让模型卡在对象里放什么。

```json
{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }
```
```json
{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }
```

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | 单位字符串先**别名归一**再判断；归一后不在 §2.3 集合内 → `UNIT_MISMATCH`，details 带 `supported` 与 `dimension` |
| R2 | `targetUnit` 必填；`sourceUnit` 缺省取 `input.unit`；两者都缺 → `INVALID_INPUT`（hint 明确"显式传 sourceUnit"） |
| R3 | **绝对深度补全**：`sourceUnit='mm'`（或 `in`）而目标是速率/体积时，用 `detect_time_interval` 从**输入的时间列**取得步长，把 `mm` 视作 `mm/<step>`；`targetUnit='mm'` 而源是速率/体积时同理。缺时间列或步长无法表达成 `<N>h`/`<N>d`（如 30 分钟）→ `INVALID_INPUT`（hint：给 `timeColumn`，或先把数据聚合到日/小时） |
| R4 | **跨量纲必须给面积**：源与目标一为体积流量、一为深度（速率或绝对）时，缺 `area` → `INVALID_INPUT`，hint 明确需要 `area`（常量或序列）并说明单位默认 `km^2`。**两个方向都需要**（不只是"目标是体积单位"） |
| R5 | 同一族内换算（体积↔体积、速率↔速率、绝对深度↔绝对深度）**不需要**面积与步长；绝对深度同族由插件本地换算（25.4 因子），不经上游 |
| R6 | 多输入时每个输入的**有效源单位必须归一后相同**（否则 `sourceUnit`/`factor` 无法用一个值表达）→ 不同则 `UNIT_MISMATCH`，details 给出每个输入的归一源单位 |
| R7 | `sourceUnit` 与 `input.unit` 同时给出且归一后不同 → `UNIT_MISMATCH`（不做"以哪个为准"的猜测） |
| R8 | **换算一致性自检（防"单位搞反"）**：把结果用相反方向再换算回来，逐元素相对误差必须 `≤ 1e-9`（分母 `max(\|orig\|,\|back\|,1e-30)`）；超过 → `INTERNAL`，details 带 `factor`、`maxRelError`、`index`、`sourceUnit`/`targetUnit`。这是本工具的核心校验，**不得**用"只查 factor 是否有限"之类弱检查替代 |
| R9 | 缺测（NaN/空值/`inf`，定义同 specs/07 R7/R18）**原样保留**：不参与统计，写 warning 披露个数；**不得**把缺测悄悄丢掉（位置对齐会错行） |
| R10 | 全部值都缺测 → `DATA_PARSING_FAILED`（没有可换算的内容），message 含缺测数与建议 |
| R11 | 产物：`artifacts.newStaging()` → Python 写入 `series.csv` → `artifacts.commit({class:'convert', kind:'series', force, …})` → `artifacts.mirror(meta)`（`convert` 类不镜像，`mirror` 返回空即可）。`reuse && !force` 且 `artifacts.find` 命中 → **不采信旧 `path`**：仍然 staging → 计算 → `commit({force:true})` 覆盖同一槽位，`artifactId` 保持稳定，warning 必须点明「使用了已有产物（输入指纹相同），已重算并覆盖，path 与统计一致」。`force:true` 跳过 `find` 并把 `force` 传给 `commit`。**`path` 的补全**：`commit` 返回的 meta 不含目录，因此用 `find` 返回的 `location.dir`（未命中时也有）拼 `series.csv`；两者都没有才退化为只给 `artifactId` + warning |
| R11b | **dataset 原值回显**：`dataset` 会被规范化（非法字符/超长 → `ds-<hash8>`），顶层返回值额外给 `datasetInput`（调用方原值，未给则省略），便于在 `hydro_workspace list` 里认出自己的项目（W8） |
| R13 | **回显上限 200**（rev3，真机事故）：`inline` 是"逐点值回显"，与 `config.maxInlineSamples`（**输入**允许长度，默认 4096）是两件事。3652 个样本被原样塞回响应 = 单次 52 KB，只会吃上下文。超过上限 → 只返回统计/`factor`/产物，并 warning 说明逐点值去产物 CSV 取 |
| R12 | **产物层未接线时降级**：`deps.artifacts` 缺失或不完整 → 不落盘、`path`/`artifactId` 缺省、写 warning（"产物库未接线，本次仅返回统计与 inline"）；若此时数据又超过 `maxInlineSamples`（既落不了盘也带不回）→ `INTERNAL` 并说明原因 |
| R13 | 路径边界（R15 of specs/07）与编码（R16）、字段数超表头（R17）完全沿用：相对路径以会话工作目录为基准，`realpath` 后必须落在工作区内；CSV 按 `utf-8-sig`；字段数超表头 → `DATA_PARSING_FAILED` |
| R14 | `maxInputBytes` 闸对输入与面积文件都生效 |
| R15 | 环境未就绪 → `ENV_NOT_READY` + hints 指向 `hydro_workspace({action:'ensure'})` |
| R16 | 计算与文件写入都在 Python 侧；JS 只做参数/单位校验、路径解析、编排（staging/commit/mirror）与结果整形 |
| R17 | **同一语义只出一条 warning**：逐时步面积导致 `factor` 为 `null` 时，JS 侧不得再补一条"factor 为 null"的重复文案（Python 已给出精确说明）。规则：`pickFactor` 发现已有 warning 提及 `factor` 时不再追加（用户实测的 W9） |
| R18 | **`path` 指向目录** → `INVALID_INPUT`，message 明确"path 指向的是目录"，提示给出目录里的具体文件（与 specs/06 R20 一致，用户实测的 W10） |

### 3.1 Python 侧依赖分层（specs/README 环境分层 + PLAN §14.2）

| 依赖 | 何时 import | 说明 |
|---|---|---|
| `json` `math` `os` `sys` `csv` `datetime` | 顶层（标准库） | 顶层只用标准库 |
| `numpy` | 仅真正调用上游换算时惰性 import | 注入假换算函数时不需要（单测在系统 python3.9 跑） |
| `hydroutils.hydro_units` | **仅真正换算/探测步长时惰性 import**，且允许注入 | 缺包 → `ENV_NOT_READY`，不自己装环境 |

## 4. 错误

| 条件 | code | retryable |
|---|---|---|
| `input`/`targetUnit` 形状错、`inline` 越界、`area` 非正、`areaUnit` 非面积量纲 | `INVALID_INPUT` | false |
| 缺 `sourceUnit`（两处都没有）、缺 `area`（跨量纲）、缺时间信息（绝对深度补全） | `INVALID_INPUT` | false |
| 面积序列长度不匹配/无法对齐 | `INVALID_INPUT` | false |
| 不支持的单位、`sourceUnit` 与 `input.unit` 冲突、多输入源单位不一致 | `UNIT_MISMATCH` | false |
| 数据全缺测、文件解析失败、超 `maxInputBytes` | `DATA_PARSING_FAILED` | false |
| 环境未就绪 / 缺 hydroutils | `ENV_NOT_READY` | false |
| 往返自检失败、产物提交失败、接线缺失 | `INTERNAL` | false |
| 路径越界 | `INVALID_INPUT` | false |
| 绝对深度同族换算（`mm↔in`、含恒等） | 成功 | 插件本地算（B1）；**不得**因上游 `ValueError` 报 `UNIT_MISMATCH` |

### 4.1 边界条款（本轮裁决）

| 编号 | 条款 | 守护用例 |
|---|---|---|
| B1 | **绝对深度同族必须能用**：`mm→mm`、`in→mm`、`mm→in` 由插件本地算（恒等 / 25.4），不调用上游；`cm`/`m` 明确拒绝。 | TC-P4-16b/16c、TC-09-26* |
| B2 | **`force`/`reuse:false` 的 `path` 必须可用**：`commit` 返回的 meta 带 `dir`（不写进 `meta.json`），convert 用 `meta.dir + files[0].name` 拼 `path`；不得因为"没有 `find` 的 location"而只回 artifactId。 | TC-09-14b3 |
| B3 | **`retention` 负数/非有限值**：产物库直接 `INVALID_INPUT`，不退化成类默认 30 天（见 [03](03-artifact-store.md) §3.5 边界条款 B9）。 | TC-P4-07c、TC-03-20h |

## 5. 配置项

`maxInlineSamples`（默认 4096，决定是否回 `inline`）· `allowDataOutsideWorkspace` · `maxInputBytes` · 产物类策略取自 `artifacts/classes.js` 的 `convert`（`ttlDays:7`、`keepPerKey:2`、`mirror:false`）。

## 6. 验收用例

### A. JS 侧（`test/unit/convert.logic.test.mjs`，注入假 env / invoke / artifacts）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-09-01 | 别名写法（`mm/day`、`m3/s`、`cms`、`MM/D`、`m³/s`、`CFS`） | 归一 | 全部归一为规范写法；`mm` 与 `mm/d` **不**等价 |
| TC-09-02 | `input` 缺失 / 空数组 / 元素既无 path 也无 inline / `path`+`inline` 都给 | 调用 | `INVALID_INPUT`；不调用 Python |
| TC-09-03 | `targetUnit` 缺失 / 非字符串 / 空串 | 调用 | `INVALID_INPUT`，message 含 `targetUnit` |
| TC-09-04 | `sourceUnit` 与 `input.unit` 都缺 | 调用 | `INVALID_INPUT`，hint 要求显式传 `sourceUnit` |
| TC-09-05 | `sourceUnit` 与 `input.unit` 冲突 / 多输入源单位不一致 | 调用 | `UNIT_MISMATCH`，details 给出两侧或多个归一结果 |
| TC-09-06 | `targetUnit:'degC'` / `'cm/d'` / `'m'` | 调用 | `UNIT_MISMATCH`，details.supported 含 `m^3/s` 与 `mm/d` |
| TC-09-07 | `m^3/s → mm/d` 缺 `area` / `mm/d → m^3/s` 缺 `area` | 调用 | `INVALID_INPUT`，hint 含 `area` 且提示默认单位 `km^2` |
| TC-09-08 | `area:0` / `area:-1` / `area:NaN` / `area:'1000'` / `area:{path}` 长度不匹配 | 调用 | `INVALID_INPUT`，字段级定位 |
| TC-09-09 | `areaUnit:'m3'` / `'kg'` / `areaUnit:'km2'` / `'ha'` | 调用 | 非面积量纲 → `INVALID_INPUT`；别名 `km2`/`ha` 归一为规范写法并下发 |
| TC-09-10 | 同族换算（`m^3/s→l/s`、`mm/d→mm/h`、`mm→in`） | 调用 | 不需要 `area`，请求体不带 area 字段 |
| TC-09-11 | 假 invoke 成功 | 调用 | 结果整形：`converted[]` 字段齐全、`factor`/`sourceUnit`/`targetUnit` 回显、`samples ≤ 200` 时带 `inline`、否则不带 |
| TC-09-17 | 300 个样本 | 调用 | 不返回 `inline`，warning 说明「超过回显上限」，统计字段仍在（R13） |
| TC-09-12 | 环境未就绪 / 正在准备 | 调用 | `ENV_NOT_READY` + hints（准备中说明无需操作） |
| TC-09-13 | 相对路径 / 越界路径 / 无工作目录服务 | 调用 | 相对路径解析成绝对并下发 `workspaceRoot`；越界 `INVALID_INPUT`；服务缺失 `INTERNAL` |
| TC-09-14 | 假 artifacts：`newStaging`→invoke（带 `artifactDir`）→`commit`→`mirror` | 调用 | 调用顺序与参数正确（`class:'convert'`、`kind:'series'`、`payloads` 含 `series.csv`）；`commit` 的 meta 决定输出的 `path`/`artifactId` |
| TC-09-15 | `reuse` 命中 / `force:true` / `artifacts` 未接线 / `commit` 抛错 | 调用 | **命中也要重算并 `commit({force:true})` 覆盖同一槽位**（D2：禁止新统计配旧 path），warning 点明"输入指纹相同 + 已覆盖"；`force` 跳过 find；未接线 → warning + 无 `path`；`commit` 抛错 → `INTERNAL` |
| TC-09-15e | 逐时步面积（Python 已写"逐时步变化"warning） | 调用 | 语义重叠的 warning **只出现一条**（不得既有"逐时步变化"又有"factor 为 null"） |
| TC-09-16 | Python 抛 `UNIT_MISMATCH`/`INTERNAL`；缺 `invokePython`/`paths`；读 `CONVERT_DESCRIPTION` | 调用 + 静态断言 | 错误原样透传、非 HydroToolError → `INTERNAL`、接线缺失 → `INTERNAL`；description 含边界、必需参数、`area` 说明与 `ensure` |
| TC-09-16c | 读 `CONVERT_DESCRIPTION` | 静态断言 | 同时含 `inline` 与 `path` 两种 DataSpec 示例；不含内部代号 |
| TC-09-16d | `dataset:'Demo Selfmade'`（非法 id） | 调用 | 返回值含 `datasetInput==='Demo Selfmade'`；未传 dataset 时**没有**该键（W8） |

### B. Python 侧（`test/python/test_convert.py`，注入假换算函数，不依赖 hydroutils）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-09-17 | `volume→depth` / `depth→volume` / `depth→depth` / `volume→volume` | 注入假 conv | 数值正确、`factor` 等于 `conv(1.0)`、统计量（min/max/mean）按换算后值计算 |
| TC-09-18 | 面积单位为 `km^2`/`m^2`/`ha`，面积为常数/逐时步 | 注入假 conv | 透传 `area`/`areaUnit`；逐时步面积时 `factor` 为 `null` + warning |
| TC-09-19 | 往返自检：正常（误差 0）/ 注入不对称恒等破坏 | 调用 | 正常通过；破坏时 `INTERNAL` 且 details 含 `maxRelError`/`index` |
| TC-09-20 | 绝对深度 `mm` + 日/小时时间列；无时间列；30 分钟步长 | 调用 | 补全为 `mm/d`/`mm/3h` 后换算成功；无时间列与亚小时步长 → `INVALID_INPUT` |
| TC-09-21 | 缺测（NaN / 空单元格 / `1e999`）与全缺测 | 调用 | 缺测原样保留（产物 CSV 里是 `nan`）、统计忽略、warning 披露个数；全缺测 → `DATA_PARSING_FAILED` |
| TC-09-22 | `outputDir` 存在 / 不存在 | 调用 | 存在时写 `series.csv`（表头 `time,value` 或 `value`）并回 `artifacts`；不传 `outputDir` 时**一个文件都不写** |
| TC-09-23 | 面积 `DataSpec`：1 个值 / 等长 / 长度不匹配 | 调用 | 常数/逐时步/`INVALID_INPUT`（不静默降级） |
| TC-09-24 | 路径越界 / 无 `workspaceRoot` / GBK / 字段数超表头 / `maxInputBytes` | 调用 | 与 specs/07 同规则：`INVALID_INPUT`（越界/缺 root）、`DATA_PARSING_FAILED`（编码/字段数/超限） |
| TC-09-25 | 静态比对 | 读两侧源码 | JS 与 Python 的规范单位表、别名表、面积单位表**逐项一致**（防双写漂移） |
| TC-09-27 | `path` 指向目录 | 调用 | `INVALID_INPUT`，message 含"目录"，不出现"（无扩展名）不受支持"（W10） |

## 7. 未决问题

- Q1：是否支持"按月份天数"换算（`mm/month` ↔ `mm/d`）？需要每月天数表，且语义含糊（当月天数已知才行）。当前不支持；若用户常提，加 `monthDays` 显式参数而不自动推。
- Q2：`cm`/`m` 深度族是否要扩？上游只认 `mm`/`in`；扩展意味着插件自己维护因子表，与 PLAN §7.5「换算因子由上游给出」冲突。倾向"先在 `hydro_convert` 之外把单位统一到 mm"。
- Q3：多输入是否允许**不同**目标单位？当前共用 `targetUnit`（`sourceUnit`/`factor` 才是标量）。若需要，输出结构要改成逐项 `targetUnit`。
- Q4：命中复用不重算（§1 设计决定）是否会让用户以为"改了输入但没生效"？当前用 `force:true` 解决；若实测容易误解，改为在结果里回显 `reused:true`。
