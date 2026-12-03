# 06 — 工具 `hydro_inspect`：输入数据体检

> 状态：implemented（真机已用 hydroutils 0.2.0 跑通；真实 CSV 见 `node --test` 与冒烟记录）
> 阶段：P4（与 09-tool-convert 同批）
> 依赖：01-envelope · 01b-invoke · 04-env-provision · 02-config · 07-tool-diagnose（同源规则）
> 对应实现：`src/packages/hydroutils/tools/inspect.{logic,js}` · `python/inspect_data.py`
> 承接测试：`test/unit/inspect.logic.test.mjs` · `test/python/test_inspect.py`

## 1. 背景与范围

模型拿到一份陌生数据（用户丢来一个 CSV、或自己刚导出的序列）时的第一个问题不是
"准不准"，而是"这份数据能不能用"：行数多少、步长是日还是小时、时间有没有重复/倒退、
哪一列全空、有没有负流量、有没有一堆 1e9 的异常点。

`hydro_inspect` 就是回答这个问题的工具：**只读、只描述、不改数据**。

**边界**：

| 不做 | 原因 |
|---|---|
| 不算指标 | 指标归 `hydro_diagnose`（specs/07） |
| 不画图 | 图归 `hydro_plot`（specs/08） |
| 不落产物 | 体检结论是"看一眼"，不是需要复用的昂贵结果；产物库只服务图/指标/换算 |
| 不改写输入 | 只读打开文件，不写回、不产生副本 |
| 不做单位换算 | 换算归 `hydro_convert`（specs/09）；本工具只把看到的单位**回显** |
| **不做修复** | 逐条问题点与修复策略归 `hydro_qc`（specs/13）：`inspect` 回答"这份数据能不能用"，`qc` 回答"哪些点有问题、怎么处理、处理后长什么样" |

> **设计决定（P4 收敛）**：体检结果是"描述"而不是"结论"，因此不设 `dataset`/
> `reuse`/`force`——它没有可复用的东西，也就没有缓存与失效问题。这让它成为
> agent 调用其余工具前最便宜的一次探测（一次子进程，无产物 IO）。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `input` | DataSpec | ✅ | — | 要体检的数据（`path` / `inline` / `dataset` 三选一） |
| `format` | `'auto'\|'csv'\|'json'\|'npz'` | — | `'auto'` | `auto` 按扩展名推断；显式给出时**无视扩展名** |
| `timeColumn` | string | — | 自动识别 | 时间列列名 |
| `valueColumns` | string[] | — | 自动 | 指定"数值列"；见 §2.4 |
| `delimiter` | string | — | 自动 | 仅 CSV 有效；单字符（`"\t"` 与 `"\\t"` 都接受） |
| `unit` | string | — | — | 仅回显到数值列，不参与任何计算 |

`DataSpec`（本工具只用到其中一部分）：

```js
{
  path?: string,        // 文件路径（相对会话工作目录）
  inline?: number[],    // 内联数组：单列数值（长度 2..maxInlineSamples）
  basinId?: string,     // 仅回显（写入 warnings 之外的摘要不需要，故本工具只校验不输出）
  column?: string,      // 兼容字段：等价于 valueColumns:[column]（顶层优先）
  timeColumn?: string,  // 兼容字段：顶层 timeColumn 优先
  unit?: string,        // 兼容字段：顶层 unit 优先
}
```

**字段优先级（R2）**：顶层的 `timeColumn` / `unit` / `valueColumns` **优先**于
`input` 内的同名兼容字段；`input.column` 只用于补 `valueColumns` 的缺省。

### 2.2 返回

```js
{
  rows: 1826,                                   // 数据行数（不含表头）
  timeRange: { start: '2018-01-01', end: '2022-12-31' } | null,   // 原始文本，取最小/最大值所在行
  interval: '1d' | '3h' | '30m' | null,         // 时间步长（最常见间隔）
  columnsTotal: 2,                              // 真实列数（截断前）
  columnsTruncated: false,                      // columns 是否被 maxInspectColumns 截断
  columns: [
    { name: 'date', type: 'time',   missingPct: 0 },                     // 非数值列不带 min/max
    { name: 'q',    type: 'number', unit: 'mm/d', missingPct: 0.55, min: 0, max: 412.7 },
  ],
  anomalies: [
    { code: 'DUPLICATE_TIMESTAMPS', count: 2, message: '…', examples: ['2019-03-01'] },
  ],
  warnings: [],
}
```

写死的口径：

- **`rows`** = 数据行数，不含表头；**`columnsTotal` 是真实列数**（未截断时 `columns.length === columnsTotal`）。**行数/列数/字段数**
  三者的一致性由 R13/R14 处理（CSV 字段数超表头是硬错误，少于表头是 `RAGGED_ROWS`）。
- **`missingPct`** = 缺测行数 / `rows` × 100，保留 2 位小数（0–100）。缺测定义与
  specs/07 R7/R18 **完全一致**：空单元格、`NaN`、`±inf`（含 `1e999`），以及**数值列里
  非空但无法解析成数字的 token**（`n/a`/`NA`/`null`/`—`/`-` 等）。两者都计入 `missingPct`，
  后者的样本同时报 `UNPARSEABLE_CELLS`，并把列名与示例值写进 `warnings`。
- **`min` / `max` 只对数值列下发**（`type === 'number'`）= 该列**有限值**的最小/最大值。
  **该列一个有限值都没有时不得伪造数字**：给 `null` 或省略这两个键（两者都表示"没有可用
  数值"）；**绝不允许**出现 `0`——0 行数据或整列缺测时给 0 会被读成"零流量站点"
  （用户实测的 P1 事故）。`type` 为 `time`/`string` 时同样**省略这两个键**。
  与此同时必须给出 `ALL_MISSING_COLUMN`（整列无可用数值）与 `warnings` 说明
  "该列没有任何可解析数值"，`rows:0`（只有表头）时另有一条显式 warning。
- **`timeRange`** 取**原始文本**（不重新格式化），`start` 是解析后最小时间所在行的原值，
  `end` 是最大时间所在行的原值。没有时间列时 `null`。
- **`interval`** 是**最常见**的正间隔（不是平均、不是最小）：表格数据里偶发缺一天
  不应把整体步长带偏。格式：`<N>d` / `<N>h` / `<N>m` / `<N>s`（能整除时用大单位）。
- **`anomalies`** 是结构化异常，**有序**：先时间轴类（§2.3 表内自上而下），
  再列类（按列在文件中出现的顺序），最后是行/列一致性类（`RAGGED_ROWS` →
  `COLUMN_LENGTH_MISMATCH`）。每条至少含 `code` 与 `message`；`count` 一律
  **截断取整**（1.9 → 1），不四舍五入（计数不能凭空造出量）。
- **`warnings`** 是"影响解读、但不算异常"的说明（无时间列、样本不足无法判极端值、
  上游步长探测不可用而走了内置实现等）。**不得**把异常写进 warnings 来降级。
  **同类 warning 必须按 code 聚合**：同一类问题只出一条，带 `count`（受影响列/值的数量）
  与最多 5 个示例（列名或值）。逐列一条 warning 在 10 万列宽表上会产生近 10 万条重复文本
  （用户实测的 P1 事故），必须避免。
- **列数上限（`maxInspectColumns`，默认 500）**：`columns` 只返回**前 N 列**，并给
  `columnsTruncated: true` 与 `columnsTotal: <真实列数>`；未截断时 `columnsTruncated: false`、
  `columnsTotal === columns.length`。行级/时间轴级 anomaly 与 warnings 仍覆盖全表（聚合后
  体积可控），**列级 anomaly 只为返回的那 N 列生成**，避免响应体积随列数爆炸。
  截断必须**显式声明**，绝不允许悄悄少列（旧实现对一个 10 万列 CSV 返回 23 MB、
  近 10 万条重复 warning，用户实测的 P1 事故）。

### 2.3 anomaly 词表（固定，不可扩展同义项）

| code | 触发条件 | 附属字段 |
|---|---|---|
| `EMPTY_TIMESTAMP` | 时间列存在空单元格 | `count`, `examples`（行号） |
| `UNPARSEABLE_TIME_COLUMN` | 时间列的**非空值整列都不可解析**（`count` = 不可解析个数） | `count`, `examples` |
| `NON_MONOTONIC_TIME` | 相邻时间**倒退**（后一行早于前一行） | `count`, `examples` |
| `DUPLICATE_TIMESTAMPS` | 同一时间戳出现 >1 次 | `count`, `examples`（时间值） |
| `IRREGULAR_INTERVAL` | 相邻间隔 ≠ 最常见间隔的个数 > 0 | `count`, `examples`（间隔值） |
| `CONSTANT_COLUMN` | 数值列的有限值**全部相等**且至少 2 个 | `column` |
| `ALL_MISSING_COLUMN` | 数值列**没有任何有限值**（整列缺测 / `rows:0`） | `column`, `count` |
| `UNPARSEABLE_CELLS` | 数值列里出现**非空但无法解析成数字**的单元格 | `column`, `count`, `examples` |
| `SUSPECT_SENTINEL` | 数值列出现常见 nodata 哨兵值（`±9999`、`-999`、`-32768`、`32768`）；**无论样本量多少都报，不改变统计** | `column`, `count`, `examples`（命中的值） |
| `NEGATIVE_VALUES` | 数值列出现负值（径流不应为负） | `column`, `count`, `examples` |
| `EXTREME_VALUES` | 存在 > p99.9 或 < p0.1 的值（见 R11） | `column`, `count`, `examples` |
| `RAGGED_ROWS` | CSV 数据行字段数**少于**表头列数 | `count`, `examples`（行号） |
| `COLUMN_LENGTH_MISMATCH` | JSON `{列名: 数组}` 各列长度不一致 | `count`, `columnNames` |

**字段数多于表头不是 anomaly**：那是解析事故（未加引号的千分位逗号），按 R14 直接
`DATA_PARSING_FAILED`，与 specs/07 R17 同一规则。

### 2.4 `valueColumns` 与列分类

每列先分类（`type`）：

| type | 判定 |
|---|---|
| `time` | 指定的时间列（`timeColumn` 或自动识别到的列） |
| `number` | **可解析**的非空单元格数 ≥ 不可解析数（至少 1 个可解析）；空单元格算缺测，不算"不能解析" |
| `string` | 其余（全部不可解析，或不可解析的比可解析的多） |

`valueColumns`（数值列）缺省 = 所有 `type==='number'` 的列。

- 指定了 `valueColumns` 时：`CONSTANT_COLUMN`/`ALL_MISSING_COLUMN`/`UNPARSEABLE_CELLS`/
  `SUSPECT_SENTINEL`/`NEGATIVE_VALUES`/`EXTREME_VALUES` **只在这些列上判**；找不到列名 → `INVALID_INPUT`（列出实际列名）。
- **显式点名的列必须是数值列**：`type` 为 `time`/`string` → `INVALID_INPUT`，
  details 给 `offending`（点名的列与类型）与 `available`（真正的数值列）。
  此前是静默忽略——用户以为"只看 q 列"，实际什么都没判（边界条款 B2）。
- 未指定时：在上面这些"数值列"上判。**`string` 列一律不判负值/极端值**
  （文本列没有数值语义）。
- **脏 token 不降级整列**（边界条款 B1）：数值列里混进 `n/a`/`---` 这类不可解析值时，
  保留 `type:'number'`，`min`/`max` 用可解析值计算，脏单元格**按缺测处理**（计入
  `missingPct`，与 specs/07 R7「无法解析即缺测」同一规则），并报 `UNPARSEABLE_CELLS`
  （含列名与计数），同时把列名与示例值写进 `warnings`。否则"最该被体检的列"会失去所有数值结论。
- **缺测哨兵提示（`SUSPECT_SENTINEL`）**：`±9999`、`-999`、`-32768`、`32768` 是水文/气象
  数据里常见的 nodata 占位值。命中时**不改统计**（min/max/missingPct 原样），只报 anomaly
  并在 `warnings` 聚合提示"这些值可能是缺测，请确认"；**不设样本量门槛**——少量数据里
  一个 `-9999` 同样可疑。
- **重复列名 → `INVALID_INPUT`**（边界条款 B3）：同名两列按名字取列必然有歧义，
  静默取第一列会让结论落到错的列上。details 给 `duplicates` 与原始 `columns`。

### 2.5 工具描述必含「输入怎么填」

`INSPECT_DESCRIPTION` 必须给出可直接照抄的 DataSpec 示例（内联与文件各一条）：

```json
{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }
```
```json
{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }
```

描述是模型唯一必读的文档：只说"给一个 DataSpec"会让模型卡在 `input` 里到底放什么。
对应 TC-06-14b。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `input` 必填；必须是对象；`path`/`inline`/`dataset` **三选一**（≥2 个或 0 个 → `INVALID_INPUT`）。`dataset` 分支由 `src/data/series-resolver.js` 物化成 CSV 后转成 `path` 通路，见 [12](12-catalog-series.md) §2.3 |
| R2 | 列/单位参数的优先级见 §2.1：顶层 > `input` 内兼容字段 |
| R3 | `format` 必须 ∈ `auto/csv/json/npz`；`inline` 与显式 `format` 同时给 → `INVALID_INPUT`（内联数组没有"格式"概念，静默忽略会让用户以为格式生效了） |
| R4 | `delimiter` 必须是单字符（`"\\t"` 先解成 tab）；给了 `delimiter` 但格式不是 CSV → `INVALID_INPUT` |
| R5 | `valueColumns` 必须是非空字符串数组；元素重复只保留一次；未知列名 → `INVALID_INPUT`，details 带 `available` |
| R6 | `inline` 长度必须在 `[2, config.maxInlineSamples]`，元素必须是有限数（JSON 无法表达 NaN/inf，出现即 `INVALID_INPUT`） |
| R7 | CSV 默认按 `utf-8-sig` 读取（容忍 BOM）；解码失败 → `DATA_PARSING_FAILED`，message 可直接执行（"Excel 导出的 CSV 常为 GBK，请另存为 UTF-8"） |
| R8 | **路径边界**：相对路径以**会话工作目录**为基准；解析（含 `realpath`）后必须落在工作区内。越界 → `INVALID_INPUT` 并提示放进来或开 `config.allowDataOutsideWorkspace`。工作目录服务缺失 → `INTERNAL`（不猜进程 cwd） |
| R9 | `maxInputBytes` 闸：文件超限 → `DATA_PARSING_FAILED`，提示切片/降采样 |
| R10 | **时间轴体检**（有时间列时全做）：空时间 / 倒退 / 重复 / 步长 / 不规则间隔。时间值用内置解析器解析（`YYYY-MM-DD`、`YYYY-MM-DD HH:MM[:SS]`、`YYYY-MM-DDTHH:MM[:SS][Z]`、`YYYY/MM/DD`，以及 **Unix 时间戳：10 位秒 / 13 位毫秒**）；**解析不了的时间**不参与步长判断，也不参与 `timeRange`，并在 `warnings` 说明个数。**整列非空值都不可解析**时另报 `UNPARSEABLE_TIME_COLUMN`（message 提示"若是 Unix 时间戳请先转成日期字符串"，兼容不支持 epoch 的调用方）。检测到 `03/01/2020` 这类**日/月都可解释**的非 ISO 日期时给 `warnings` 要求改用 ISO（**不猜**日优先还是月优先，也不静默按某种顺序解析） |
| R11 | **极端值**：要求**有限值个数 ≥ 1000**（否则 p99.9 没有实际意义）。分位数用 nearest-rank（`sorted[ceil(q*n)-1]`），且**上/下两侧各自**判断是否有意义：上侧要求 `p99.9 < max`，下侧要求 `p0.1 > min`；只有满足的一侧参与判定（大量同值 + 少数尖峰的数据只有上侧有意义，不能被下侧拖累而整体跳过）。**两侧都退化**时才跳过该列并在 `warnings` 说明原因。**不得**用 3σ 之类的替代判据 |
| R12 | **步长探测**优先用上游探测器（惰性 import）；不可用/抛错/返回非法值（如 `0h`，半小时数据会被上游四舍五入成 0）时**降级为内置实现**（相邻差分的众数）。**面向用户的 warning 只写"步长探测已降级为内置实现"**，不得出现上游函数名、内部返回值（`'0h'`）、pytz/堆栈等实现细节（用户实测的 W4：这些对调用方是噪音）；细节只进 stderr 诊断 |
| R13 | **CSV 字段数多于表头** → `DATA_PARSING_FAILED`（点名行号、字段数、常见原因"千分位逗号没加引号"）；**少于**表头 → `RAGGED_ROWS`（缺失单元格按缺测计），不报错。数值单元格**非空但无法解析**同样按缺测计（与 specs/07 R17 一致），不报错 |
| R14 | **JSON `{列名: 数组}`**：各列长度不一致 → `COLUMN_LENGTH_MISMATCH`（按**最长**列对齐，短列缺的行按缺测计，差值累计进 anomaly 的 `count`）；数组元素为对象时必须给 `column`，且按第一项的键**展开成多列**（`column` 用来指明数值列，不是只读那一列） |
| R15 | **非有限值与无法解析的 token 都是缺测**（同 specs/07 R7/R18）：`inf`/`-inf`/`1e999`、NaN，以及非空但无法解析成数字的单元格（`n/a` 等），一律计入 `missingPct` |
| R16 | **不落产物、不写文件**：`artifactDir` 在正常执行中必须保持为空（有专门用例守护） |
| R17 | 环境未就绪 → `ENV_NOT_READY` + hints 指向 `hydro_workspace({action:'ensure'})`；**不得**让 Python 侧去装环境 |
| R18 | 计算由 Python 侧完成；JS 侧只做参数归一、路径解析、调用与结果整形（与 specs/07 R12 同构） |
| R19 | **列数上限**由 `config.maxInspectColumns`（默认 500）控制，JS 侧随请求下发 `maxColumns`；Python 侧截断 `columns` 并回 `columnsTotal`/`columnsTruncated`。截断只影响 `columns` 与列级 anomaly，**不得**影响 `rows`、时间轴体检或聚合后的 warnings |
| R21 | **对象 id 列按文本读**（rev4，真机事故）：列名命中 `basin` / `basin_id` / `gage_id` / `station` / `station_id` / `STCD` / `id` / `object_id`（大小写不敏感）时，列类型固定为 `string`，不参与数值统计，也不报 `CONSTANT_COLUMN`。依据：`hydro_series` 落下的 `basin` 列是 `"01052500"`，按数字读会报成 `1052500`（前导零丢失、与真实 id 对不上），单流域序列还会被误报常数列 |
| R20 | **`path` 指向目录** → `INVALID_INPUT`，message 明确"path 指向的是目录"，提示给出目录里的具体文件。**不得**报"文件类型（无扩展名）不受支持"（用户实测的 W10：误导性错误） |

### 3.1 Python 侧依赖分层（specs/README 环境分层 + 14.2）

| 依赖 | 何时 import | 说明 |
|---|---|---|
| `json` `math` `os` `sys` `csv` `datetime` | 顶层（标准库） | `csv`/`datetime` 惰性 import 亦可，但都是标准库，不加任何运行期依赖 |
| `numpy` | **仅 `.npz` 时惰性 import** | 缺 numpy → `ENV_NOT_READY`（`.npz` 需要它） |
| `hydroutils` | **仅步长探测时惰性 import，且失败即降级** | 因此本脚本在系统 python3.9（无 hydroutils/numpy）下可跑全部单测 |

脚本名 `inspect_data.py`（**不能**叫 `inspect.py`，见 specs/README「脚本命名硬约束」）。

## 4. 错误

| 条件 | code | retryable |
|---|---|---|
| `input` 缺失/形状错/path+inline 同时给/都不给 | `INVALID_INPUT` | false |
| `format`/`delimiter`/`valueColumns`/`unit` 形状错 | `INVALID_INPUT` | false |
| 未知列名（`valueColumns`/`timeColumn`） | `INVALID_INPUT` | false |
| `valueColumns` 点名了非数值列 | `INVALID_INPUT` | false |
| 重复列名 | `INVALID_INPUT` | false |
| `path` 指向目录（不是文件） | `INVALID_INPUT` | false |
| 输出超过桥接层上限（64 MiB） | `INTERNAL`（`EOUTPUTLIMIT` 透传说明） | false |
| 路径越界 | `INVALID_INPUT` | false |
| 文件读不到 / 编码错 / 字段数超表头 / 超 `maxInputBytes` / 空文件 | `DATA_PARSING_FAILED` | false |
| 环境未就绪（含 `.npz` 缺 numpy） | `ENV_NOT_READY` | false |
| 接线缺失（`invokePython`/`paths`/工作目录服务） | `INTERNAL` | false |

### 4.1 边界条款（本轮裁决）

| 编号 | 条款 | 守护用例 |
|---|---|---|
| B1 | **脏 token 不得让整列失去数值语义**：可解析数 ≥ 不可解析数时保持 `number`，用可解析值算 `min/max/missingPct`，并报 `UNPARSEABLE_CELLS`。 | TC-06-31/31b |
| B2 | **`valueColumns` 显式点名非数值列 → `INVALID_INPUT`**（含时间列），不得静默忽略。 | TC-06-31c/31d |
| B3 | **重复列名 → `INVALID_INPUT`**，details 给 `duplicates`。 | TC-P4-15c、TC-06-31e |
| B4 | **输出体积有界且显式**：`columns` 受 `maxInspectColumns` 截断并给 `columnsTruncated`/`columnsTotal`；warnings 按 code 聚合（每条最多 5 个示例）。桥接层 64 MiB stdout 上限仍保留：极端情况下超限必须抛明确错误（`EOUTPUTLIMIT`），**不得静默截断** stdout。 | TC-P4-15d、TC-06-33a、TC-06-32 |
| B5 | **哨兵值只提示不改统计**：`±9999`/`-999`/`-32768`/`32768` 命中 → `SUSPECT_SENTINEL` + 聚合 warning；`min`/`max`/`missingPct` 不变。 | TC-06-35 |
| B6 | **时间列 epoch 与歧义**：10/13 位数字按 Unix 秒/毫秒解析；`03/01/2020` 这类日/月歧义格式只告警要求 ISO，不猜顺序；整列不可解析报 `UNPARSEABLE_TIME_COLUMN`。 | TC-06-34a/34b/34c |
| B7 | **`path` 指向目录 → `INVALID_INPUT` + "指向的是目录"**，不得退化成"扩展名不受支持"。 | TC-06-36 |

## 5. 配置项

`maxInlineSamples`（默认 4096）· `maxInspectColumns`（默认 500，正整数）· `allowDataOutsideWorkspace`（默认 false）· `maxInputBytes`（默认 256 MiB）。

## 6. 验收用例

分两层：**JS 侧**用注入的假 `invokePython`/`env`；**Python 侧**用标准库 `unittest`
直接跑脚本（系统 python3.9，无 hydroutils/numpy，步长探测用注入的假实现）。

### A. JS 侧（`test/unit/inspect.logic.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-06-01 | 合法 path + format/valueColumns/delimiter/unit | 调用 | 结果严格是 §2.2 六个键；`interval`/`rows`/`columns` 原样整形；请求体 `operation:'inspect'` 且只带已知字段 |
| TC-06-02 | `input` 缺失 / 非对象 / 空对象 | 调用 | `INVALID_INPUT`；不调用 Python、不读环境 |
| TC-06-03 | `path`/`inline`/`dataset` 任意两个同时给 / 都不给 | 调用 | `INVALID_INPUT`，message 含"三选一"或"需要 path" |
| TC-06-03b | 只给 `dataset` + `basinId` + `variable` | 调用 | 成功；内部先物化 CSV 再体检；`input.path` 指向 `<cacheRoot>/series/<key>.csv`，`warning` 说明已物化 |
| TC-06-04 | `inline` 长度 1 / 超 `maxInlineSamples` | 调用 | `INVALID_INPUT`，提示长度范围与改用 `path` |
| TC-06-05 | `inline` 含字符串 / `NaN` / `Infinity` | 调用 | `INVALID_INPUT`（不得悄悄替换成缺测） |
| TC-06-06 | `format:'xlsx'` / `inline` + `format:'csv'` | 调用 | `INVALID_INPUT`，列出 `auto/csv/json/npz` |
| TC-06-07 | `delimiter:';;'` / 非 CSV 给 `delimiter` / `valueColumns:'q'` | 调用 | `INVALID_INPUT`，字段级定位（`details.field`） |
| TC-06-08 | 环境未就绪 / 正在准备 | 调用 | `ENV_NOT_READY`；hints 含 `hydro_workspace`+`ensure`（准备中则说明无需操作） |
| TC-06-09 | 相对路径 / 绝对路径 / 越界路径 / 无工作目录服务 | 调用 | 相对路径解析成绝对并下发 `workspaceRoot`；越界与越权 `INVALID_INPUT`；服务缺失 `INTERNAL` |
| TC-06-10 | 假 invoke 抛 `DATA_PARSING_FAILED` / `ENV_NOT_READY` | 调用 | code/message/details 原样透传；非 `HydroToolError` 归一为 `INTERNAL` |
| TC-06-11 | 假 invoke 返回缺字段/脏字段 | 调用 | 整形健壮：`columns` 缺 `missingPct` 补 0、超范围夹到 0–100、`min`/`max` 非有限→`null`、`timeRange` 形状不对→`null`、`anomalies` 未知 code 保留原文并补进 warnings |
| TC-06-12 | 正常调用 | 调用 | **不触碰产物层**：`deps.artifacts` 任何方法都不被调用；请求体不含 `dataset`/`reuse`/`force` |
| TC-06-13 | 缺 `invokePython` / 缺 `paths` | 调用 | `INTERNAL` 并说明是接线问题 |
| TC-06-14 | 读 `INSPECT_DESCRIPTION` | 静态断言 | 含"只读/不算指标/不画图/不落产物"、必需参数 `input`、`format`/`valueColumns`/`timeColumn`、`ensure` 自救提示 |
| TC-06-14b | 读 `INSPECT_DESCRIPTION` | 静态断言 | 同时含 `inline` 与 `path` 两种 DataSpec 示例；不含内部代号 |
| TC-06-32 | 假 invoke 的 data 带 `maxColumns` 超限结果（`columnsTruncated:true`、`columnsTotal:100000`） | 调用 | 整形透传 `columnsTotal`/`columnsTruncated`；请求体 `params.maxColumns===config.maxInspectColumns` |
| TC-06-33 | 假 invoke 返回 `columns:[{type:'number',min:null,max:null}]`（0 行/整列无值） | 调用 | **不出现** `min:0`/`max:0`：结果为 `null` 或缺键（回归：`Number(null)===0` 曾把"无数据"变成"零流量"） |
| TC-06-38 | `inline` 长度恰为 4096 / 4097（默认上限） | 调用 | 4096 成功（进入 invoke）；4097 `INVALID_INPUT`（闸门在 JS 侧，不依赖 Python 报错） |

### B. Python 侧（`test/python/test_inspect.py`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-06-15 | 日步长 CSV / 3h CSV / 1 行 / 无时间列 | `main` | `interval` 为 `1d`/`3h`/`null`；`timeRange` 取原文本首尾；`rows` 正确；无时间列时 `timeRange`/`interval` 为 `null` + warning |
| TC-06-16 | 时间列含重复 / 倒退 / 空值 / 间隔不齐 | `main` | 依次产出 `DUPLICATE_TIMESTAMPS`/`NON_MONOTONIC_TIME`/`EMPTY_TIMESTAMP`/`IRREGULAR_INTERVAL`，`count` 准确且有序 |
| TC-06-17 | 多列数据（正常列 + 常量列 + 全缺测列 + 文本列） | `main` | `columns` 分类正确（`number`/`string`/`time`）；`missingPct` 精确到 2 位；`CONSTANT_COLUMN`/`ALL_MISSING_COLUMN` 命中，文本列不误判 |
| TC-06-18 | 含负值 / 含极端值（n≥1000）/ n<1000 | `main` | `NEGATIVE_VALUES` 带 `count`+`examples`；n≥1000 时 `EXTREME_VALUES` 命中且阈值与 nearest-rank 一致；n<1000 时不报并写 warning |
| TC-06-31f | 时间列 / 文本列 / 数值列 | `main` | 只有 `number` 列带 `min`/`max`；`time`/`string` 列**没有**这两个键（更不能出现 `0`） |
| TC-06-19 | 含 `inf`/`1e999` / 空单元格 / CSV 少字段 | `main` | 三者都计入 `missingPct`；CSV 少字段产出 `RAGGED_ROWS` 且 `rows` 不变 |
| TC-06-20 | CSV 字段数多于表头 | `main` | `DATA_PARSING_FAILED`，message 含行号与"千分位/引号"提示（退出码 2） |
| TC-06-21 | GBK 编码 CSV / 带 BOM 的 CSV | `main` | GBK → `DATA_PARSING_FAILED` 且 message 含"另存为 UTF-8"；BOM → 正常 |
| TC-06-22 | `../outside/x.csv` / 无 `workspaceRoot` / `allowDataOutsideWorkspace` | `main` | 越界与缺 root 都是 `INVALID_INPUT`；显式放开后成功 |
| TC-06-23 | JSON `{列名: 数组}` 长度不一致 / 纯数组 / 数组元素是对象 | `main` | 长度不一致 → `COLUMN_LENGTH_MISMATCH`；纯数组 → 一列 `number`；对象数组缺 `column` → `INVALID_INPUT` |
| TC-06-24 | 注入假 `interval_fn`：返回 `1d` / 抛错 / 返回 `0h` | `main` | 分别采用、降级内置并 warning、降级内置并 warning |
| TC-06-25 | `delimiter:';'` / `"\\t"` / 自动探测 | `main` | 三种都能正确切分；自动探测按 §R4 的多数分隔符规则 |
| TC-06-26 | `inline` 输入 / 显式 `valueColumns` 含未知列 | `main` | inline → 单列 `number`、无 `timeRange`；未知列 → `INVALID_INPUT` 且 details 带可用列名 |
| TC-06-27 | 成功调用一次 | 检查临时目录 | `artifactDir` 内**一个文件都不多**（不落产物）；stdout 恰好一行 JSON；模块顶层未 import hydroutils/numpy/pandas |
| TC-06-28 | `.npz`（有 numpy 才跑） | `main` | 多数组时给 `column` 能读；缺 numpy → `ENV_NOT_READY` |
| TC-06-33a | 3 列 × 20000 个数值列（或直接调 `inspect_table` 传 `maxColumns:500`） | `main` | `columns.length===500`、`columnsTruncated===true`、`columnsTotal` 为真实列数；warnings 里同类问题**只有一条**且带 `count` |
| TC-06-33b | 只有表头（`rows:0`） | `main` | 每列没有 `min`/`max`；有 `ALL_MISSING_COLUMN` 与"只有表头/没有数据行"warning；**不得**出现 `min:0` |
| TC-06-33c | 整列缺测（有行但全空） | `main` | 无 `min`/`max`；`ALL_MISSING_COLUMN` + "没有任何可解析数值" warning |
| TC-06-34a | 时间列为 10 位 Unix 秒 / 13 位毫秒 | `main` | 能按 epoch 解析：`interval`/`timeRange` 正常，不报 `UNPARSEABLE_TIME_COLUMN` |
| TC-06-34b | 时间列混入 `03/01/2020`（日/月都可解释） | `main` | warning 要求改用 ISO `YYYY-MM-DD`；**不**按某种顺序静默解析 |
| TC-06-34c | 时间列整列不可解析（如 `not-a-date`） | `main` | `UNPARSEABLE_TIME_COLUMN` anomaly；message 含"Unix 时间戳"与"转成日期字符串" |
| TC-06-35 | 数值列含 `-9999`/`9999`/`-999`/`-32768`（样本 < 1000） | `main` | `SUSPECT_SENTINEL`（带 `column`/`count`/命中值）；`min`/`max` 不被改写；warnings 聚合提示 |
| TC-06-36 | `path` 指向目录（带 `.csv` 后缀） | `main` | `INVALID_INPUT`，message 含"目录"，不出现"（无扩展名）不受支持" |
| TC-06-36b | 无扩展名的路径（JS 侧闸门，零 I/O） | 调用 | 拒收文案必须提到"path 可能指向目录" |
| TC-06-38 | `basin` 列是 `"01052500"`（单流域序列） | `main` | 列类型 `string`、无 `min`/`max`、**不报** `CONSTANT_COLUMN`；同表的数值列统计不变（R21） |
| TC-06-38b | `STCD` 列是 `"00123"` | `main` | 同样按 `string` 处理，不误报常数列（R21） |
| TC-06-37 | 注入抛错的上游探测器（`ValueError('boom')`）与返回 `'0h'` 的探测器 | `main` | warnings 只出现"降级为内置实现"，**不含** `detect_time_interval`/`0h`/`pytz`/`Traceback` |

## 7. 未决问题

- Q1：是否需要"逐窗口体检"（把长序列切成若干段分别体检）？当前整份一次出结论；若实测长序列掩盖了局部脏数据，再评估。
- Q2：`p99.9` 之外是否要报"平台期/断流段"（连续 0 值段）？水文上有意义，但与"极值/负值"不是一类，留给后续版本。
- Q3（已决定）：`-9999`/`±9999`/`-999`/`-32768` 等缺测哨兵**只提示不改统计**（`SUSPECT_SENTINEL`），不自动当缺测剔除——真实值也可能是这些数，改统计属于静默篡改数据。用户实测要求"无论样本量多少都要提示"。
- Q4：`anomalies` 是否需要 `severity`（error/warn）？当前用"anomaly vs warnings"两档；如果模型反馈"异常太多分不清主次"，再加 `severity`。
