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

> **设计决定（P4 收敛）**：体检结果是"描述"而不是"结论"，因此不设 `dataset`/
> `reuse`/`force`——它没有可复用的东西，也就没有缓存与失效问题。这让它成为
> agent 调用其余工具前最便宜的一次探测（一次子进程，无产物 IO）。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `input` | DataSpec | ✅ | — | 要体检的数据（`path` 与 `inline` 二选一） |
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
  columns: [
    { name: 'date', type: 'time',   missingPct: 0,    min: null, max: null },
    { name: 'q',    type: 'number', unit: 'mm/d', missingPct: 0.55, min: 0, max: 412.7 },
  ],
  anomalies: [
    { code: 'DUPLICATE_TIMESTAMPS', count: 2, message: '…', examples: ['2019-03-01'] },
  ],
  warnings: [],
}
```

写死的口径：

- **`rows`** = 数据行数，不含表头；`columns.length` 就是列数。**行数/列数/字段数**
  三者的一致性由 R13/R14 处理（CSV 字段数超表头是硬错误，少于表头是 `RAGGED_ROWS`）。
- **`missingPct`** = 缺测行数 / `rows` × 100，保留 2 位小数（0–100）。缺测定义与
  specs/07 R7/R18 **完全一致**：空单元格、`NaN`、`±inf`（含 `1e999`）。
- **`min` / `max`** = 该列**有限值**的最小/最大值；无有限值时 `null`。`type` 为
  `time`/`string` 时恒为 `null`（不把字符串排序当数值）。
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
- **没有列数上限**：`columns` 的长度就是输入列数（宽表是合法输入）。因此**输出体积**
  可以很大（10 万列的体检信封约 19 MB）。桥接层的 stdout 上限为 **64 MiB**，
  **超限必须抛明确错误**（"Python 输出超过 N MiB，请缩小输入或减少列"），
  **绝不允许静默截断**——截断后信封变成半个 JSON，下游只能报"无法解析信封"，
  完全看不出真实原因（边界条款 B4）。

### 2.3 anomaly 词表（固定，不可扩展同义项）

| code | 触发条件 | 附属字段 |
|---|---|---|
| `EMPTY_TIMESTAMP` | 时间列存在空单元格 | `count`, `examples`（行号） |
| `NON_MONOTONIC_TIME` | 相邻时间**倒退**（后一行早于前一行） | `count`, `examples` |
| `DUPLICATE_TIMESTAMPS` | 同一时间戳出现 >1 次 | `count`, `examples`（时间值） |
| `IRREGULAR_INTERVAL` | 相邻间隔 ≠ 最常见间隔的个数 > 0 | `count`, `examples`（间隔值） |
| `CONSTANT_COLUMN` | 数值列的有限值**全部相等**且至少 2 个 | `column` |
| `ALL_MISSING_COLUMN` | 数值列**全部缺测** | `column`, `count` |
| `UNPARSEABLE_CELLS` | 数值列里出现**非空但无法解析成数字**的单元格 | `column`, `count`, `examples` |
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
  `NEGATIVE_VALUES`/`EXTREME_VALUES` **只在这些列上判**；找不到列名 → `INVALID_INPUT`（列出实际列名）。
- **显式点名的列必须是数值列**：`type` 为 `time`/`string` → `INVALID_INPUT`，
  details 给 `offending`（点名的列与类型）与 `available`（真正的数值列）。
  此前是静默忽略——用户以为"只看 q 列"，实际什么都没判（边界条款 B2）。
- 未指定时：在上面这些"数值列"上判。**`string` 列一律不判负值/极端值**
  （文本列没有数值语义）。
- **脏 token 不降级整列**（边界条款 B1）：数值列里混进 `n/a`/`---` 这类不可解析值时，
  保留 `type:'number'`，`min`/`max` 用可解析值计算，脏单元格计入 `missingPct`，
  并报 `UNPARSEABLE_CELLS`（含列名与计数）。否则"最该被体检的列"会失去所有数值结论。
- **重复列名 → `INVALID_INPUT`**（边界条款 B3）：同名两列按名字取列必然有歧义，
  静默取第一列会让结论落到错的列上。details 给 `duplicates` 与原始 `columns`。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `input` 必填；必须是对象；`path`/`inline` **二选一**（都给或都不给 → `INVALID_INPUT`） |
| R2 | 列/单位参数的优先级见 §2.1：顶层 > `input` 内兼容字段 |
| R3 | `format` 必须 ∈ `auto/csv/json/npz`；`inline` 与显式 `format` 同时给 → `INVALID_INPUT`（内联数组没有"格式"概念，静默忽略会让用户以为格式生效了） |
| R4 | `delimiter` 必须是单字符（`"\\t"` 先解成 tab）；给了 `delimiter` 但格式不是 CSV → `INVALID_INPUT` |
| R5 | `valueColumns` 必须是非空字符串数组；元素重复只保留一次；未知列名 → `INVALID_INPUT`，details 带 `available` |
| R6 | `inline` 长度必须在 `[2, config.maxInlineSamples]`，元素必须是有限数（JSON 无法表达 NaN/inf，出现即 `INVALID_INPUT`） |
| R7 | CSV 默认按 `utf-8-sig` 读取（容忍 BOM）；解码失败 → `DATA_PARSING_FAILED`，message 可直接执行（"Excel 导出的 CSV 常为 GBK，请另存为 UTF-8"） |
| R8 | **路径边界**：相对路径以**会话工作目录**为基准；解析（含 `realpath`）后必须落在工作区内。越界 → `INVALID_INPUT` 并提示放进来或开 `config.allowDataOutsideWorkspace`。工作目录服务缺失 → `INTERNAL`（不猜进程 cwd） |
| R9 | `maxInputBytes` 闸：文件超限 → `DATA_PARSING_FAILED`，提示切片/降采样 |
| R10 | **时间轴体检**（有时间列时全做）：空时间 / 倒退 / 重复 / 步长 / 不规则间隔。时间值用内置解析器解析（`YYYY-MM-DD`、`YYYY-MM-DD HH:MM[:SS]`、`YYYY-MM-DDTHH:MM[:SS][Z]`、`YYYY/MM/DD`）；**解析不了的时间**不参与步长判断，也不参与 `timeRange`，并在 `warnings` 说明个数 |
| R11 | **极端值**：要求**有限值个数 ≥ 1000**（否则 p99.9 没有实际意义）。分位数用 nearest-rank（`sorted[ceil(q*n)-1]`），且**上/下两侧各自**判断是否有意义：上侧要求 `p99.9 < max`，下侧要求 `p0.1 > min`；只有满足的一侧参与判定（大量同值 + 少数尖峰的数据只有上侧有意义，不能被下侧拖累而整体跳过）。**两侧都退化**时才跳过该列并在 `warnings` 说明原因。**不得**用 3σ 之类的替代判据 |
| R12 | **步长探测**优先用 `hydroutils.hydro_units.detect_time_interval`（惰性 import）；不可用/抛错/返回非法值（如 `0h`，半小时数据会被上游四舍五入成 0）时**降级为内置实现**（相邻差分的众数），并写 warning 说明来源 |
| R13 | **CSV 字段数多于表头** → `DATA_PARSING_FAILED`（点名行号、字段数、常见原因"千分位逗号没加引号"）；**少于**表头 → `RAGGED_ROWS`（缺失单元格按缺测计），不报错 |
| R14 | **JSON `{列名: 数组}`**：各列长度不一致 → `COLUMN_LENGTH_MISMATCH`（按**最长**列对齐，短列缺的行按缺测计，差值累计进 anomaly 的 `count`）；数组元素为对象时必须给 `column`，且按第一项的键**展开成多列**（`column` 用来指明数值列，不是只读那一列） |
| R15 | **非有限值即缺测**（同 specs/07 R18）：`inf`/`-inf`/`1e999` 与 NaN 同等对待，计入 `missingPct` |
| R16 | **不落产物、不写文件**：`artifactDir` 在正常执行中必须保持为空（有专门用例守护） |
| R17 | 环境未就绪 → `ENV_NOT_READY` + hints 指向 `hydro_workspace({action:'ensure'})`；**不得**让 Python 侧去装环境 |
| R18 | 计算由 Python 侧完成；JS 侧只做参数归一、路径解析、调用与结果整形（与 specs/07 R12 同构） |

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
| B4 | **输出体积上限 64 MiB**：宽表是合法输入（无列数上限），超限必须抛明确错误，**不得静默截断** stdout（树里旧实现截在 8 MiB，19 MB 的合法信封被截成半个 JSON）。 | TC-P4-15d |

## 5. 配置项

`maxInlineSamples`（默认 4096）· `allowDataOutsideWorkspace`（默认 false）· `maxInputBytes`（默认 256 MiB）。
**不新增**任何配置项（体检没有可调的策略）。

## 6. 验收用例

分两层：**JS 侧**用注入的假 `invokePython`/`env`；**Python 侧**用标准库 `unittest`
直接跑脚本（系统 python3.9，无 hydroutils/numpy，步长探测用注入的假实现）。

### A. JS 侧（`test/unit/inspect.logic.test.mjs`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-06-01 | 合法 path + format/valueColumns/delimiter/unit | 调用 | 结果严格是 §2.2 六个键；`interval`/`rows`/`columns` 原样整形；请求体 `operation:'inspect'` 且只带已知字段 |
| TC-06-02 | `input` 缺失 / 非对象 / 空对象 | 调用 | `INVALID_INPUT`；不调用 Python、不读环境 |
| TC-06-03 | `path` 与 `inline` 同时给 / 都不给 | 调用 | `INVALID_INPUT`，message 含"二选一"或"需要 path" |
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

### B. Python 侧（`test/python/test_inspect.py`）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-06-15 | 日步长 CSV / 3h CSV / 1 行 / 无时间列 | `main` | `interval` 为 `1d`/`3h`/`null`；`timeRange` 取原文本首尾；`rows` 正确；无时间列时 `timeRange`/`interval` 为 `null` + warning |
| TC-06-16 | 时间列含重复 / 倒退 / 空值 / 间隔不齐 | `main` | 依次产出 `DUPLICATE_TIMESTAMPS`/`NON_MONOTONIC_TIME`/`EMPTY_TIMESTAMP`/`IRREGULAR_INTERVAL`，`count` 准确且有序 |
| TC-06-17 | 多列数据（正常列 + 常量列 + 全缺测列 + 文本列） | `main` | `columns` 分类正确（`number`/`string`/`time`）；`missingPct` 精确到 2 位；`CONSTANT_COLUMN`/`ALL_MISSING_COLUMN` 命中，文本列不误判 |
| TC-06-18 | 含负值 / 含极端值（n≥1000）/ n<1000 | `main` | `NEGATIVE_VALUES` 带 `count`+`examples`；n≥1000 时 `EXTREME_VALUES` 命中且阈值与 nearest-rank 一致；n<1000 时不报并写 warning |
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

## 7. 未决问题

- Q1：是否需要"逐窗口体检"（把长序列切成若干段分别体检）？当前整份一次出结论；若实测长序列掩盖了局部脏数据，再评估。
- Q2：`p99.9` 之外是否要报"平台期/断流段"（连续 0 值段）？水文上有意义，但与"极值/负值"不是一类，留给后续版本。
- Q3：`-9999` 等缺测哨兵仍**不**自动识别（同 specs/07 Q4，避免误伤真实值）。
- Q4：`anomalies` 是否需要 `severity`（error/warn）？当前用"anomaly vs warnings"两档；如果模型反馈"异常太多分不清主次"，再加 `severity`。
