# 07 — 工具 `hydro_diagnose`：观测与模拟的指标诊断

> 状态：implemented（真机已用 hydroutils 0.2.0 验证）
> 阶段：P3（第一个真实水文工具）
> 依赖：01-envelope · 01b-invoke · 04-env-provision · 02-config
> 对应实现：`src/packages/hydroutils/tools/diagnose.{logic,js}` · `python/diagnose.py`
> 承接测试：`test/unit/diagnose.logic.test.mjs` · `test/python/test_diagnose.py`

## 1. 背景与范围

用户最常提的需求是"这组模拟流量准不准"。本工具接收两组序列（观测、模拟），
对齐后计算水文常用指标。

**边界**：只出数字，不画图、不落产物、不读目录、不做单位换算。

> **设计决定（P3-a 收敛）**：指标体积很小（几百字节），重算成本可忽略，
> 因此本阶段**不写产物库**，直接内联返回。产物持久化与"按流域复用"随画图一起做
> （图才是重算昂贵、值得缓存的东西）。这条决定同时把 P3 拆成 P3-a（本工具）与
> P3-b（产物库 + 画图）。

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `observed` | DataSpec | ✅ | — | 观测序列 |
| `simulated` | DataSpec | ✅ | — | 模拟序列 |
| `metrics` | string[] | — | `['NSE','KGE','RMSE']` | 见 §2.3 |
| `missingPolicy` | `'error'\|'drop'` | — | `'error'` | 缺测处理 |
| `timeRange` | `[string,string]` | — | — | `YYYY-MM-DD`，两端含 |
| `dataset` | string | — | — | 仅作标签回显；本阶段不用于存储 |

`DataSpec`：

```js
{
  path?: string,        // 文件路径（相对会话工作目录）
  inline?: number[],    // 内联数组（长度 2..maxInlineSamples）
  column?: string,      // CSV 列名 / JSON 键名
  timeColumn?: string,  // 时间列名；缺省自动识别 time/date/日期
  basinId?: string,     // 流域标识，仅回显
  unit?: string         // 计量单位，用于一致性检查
}
```

`path` 与 `inline` **二选一**（都给 → `INVALID_INPUT`）。

### 2.2 返回

```js
{
  metrics: { NSE: 0.78, KGE: 0.81, RMSE: 12.3 },   // 仅请求的子集；值可为 null
  nValid: 1826,        // 参与计算的样本数（对齐并剔除缺测后）
  nMissing: 12,        // 被剔除的缺测数（error 策略下若 >0 则失败）
  nDropped: 3,         // 因时间无交集或 timeRange 被丢弃的样本数（必须披露）
  dataset: 'demo',     // 仅当调用方给了 dataset 时回显
  observed: { basinId: '001', unit: 'mm/d', samples: 1841 },
  simulated: { basinId: '001', unit: 'mm/d', samples: 1839 },
  warnings: []
}
```

**`samples` 定义（必须写死）**：该侧**文件实际读到的数据行数**（不含表头、不含 timeRange 过滤），
不是对齐后的长度。两侧数字通常不同，差异本身就是信息。

**`nDropped` 口径（写死）**：时间对齐阶段按**侧**累计（观测未配对行 + 模拟未配对行），
`timeRange` 阶段按**对齐后的样本**累计。两侧各自丢了多少是不同信息，不做合并简化。

**小样本下的 `null` 是上游真实行为**：`stat_error_i` 用 `round(0.98*n)` 切分位，
n=8 时 `FHV` 切片为空 → NaN → 按下方规则降级为 `null`。这不是缺陷，验收时不要据此判定失败；
需要 9 个指标全有限时请提供 ≥20 个样本。

**`metrics` 值可为 `null`**：JSON 不能有 `NaN` 字面量，无法计算的指标（如观测全零时的 KGE）
一律降级为 `null`，并在 `warnings` 说明原因。下游不得假定"值一定是数字"。

### 2.3 支持的指标

`NSE` · `KGE` · `RMSE` · `Bias` · `ubRMSE` · `Corr` · `R2` · `FHV` · `FLV`

（取自 `hydroutils.hydro_stat.stat_error_i` 的返回键；内部统一调用它一次，再按需取子集。）

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | 必须恰好两份序列（observed 与 simulated）；任一缺失 → `INVALID_INPUT` |
| R2 | `path`/`inline` 二选一；`inline` 长度必须在 `[2, config.maxInlineSamples]` 内，元素必须为有限数 |
| R3 | 文件支持 `.csv` / `.json` / `.npz`；其余扩展名 → `INVALID_INPUT` 并列出支持类型 |
| R4 | CSV 需能定位数值列：`column` 指定，或文件恰有 2 列（一列时间、一列数值）时自动识别；否则 `INVALID_INPUT` 提示需要 `column` |
| R5 | 两侧都能提供时间时**按时间对齐**（取交集）；交集为空 → `DATA_PARSING_FAILED`。仅一侧有时间时按位置对齐并写 warning |
| R6 | `timeRange` 过滤在**对齐之后**执行，按日期字符串比较 |
| R7 | 缺测定义：任一侧为 NaN/空值。`error` 策略下 `nMissing > 0` → `DATA_PARSING_FAILED`（message 含缺测数量与建议 `missingPolicy:'drop'`）；`drop` 策略下剔除并在 `nMissing` 汇报 |
| R8 | `nValid < 2` → `DATA_PARSING_FAILED`（无法算相关系数） |
| R9 | 两侧都给了 `unit` 且不相等 → `UNIT_MISMATCH`，提示先换算 |
| R10 | `metrics` 必须全部在支持集合内；含未知项 → `INVALID_INPUT`，列出合法值 |
| R11 | 环境未就绪 → `ENV_NOT_READY`，hints 指向 `hydro_workspace({action:'ensure'})`。**不得**让 Python 侧去装环境 |
| R12 | 计算由 Python 侧完成；JS 侧只做参数归一、调用、结果整形 |
| R13 | **重复时间戳**：同一侧同名时间出现 >1 次时，`missingPolicy:'error'` → `DATA_PARSING_FAILED`（message 点名日期与次数）；`'drop'` → 保留首次出现并写 warning（含丢弃数）。**禁止**把另一侧同一时间的值复用多次 |
| R14 | **丢弃必报**：因时间无交集或 `timeRange` 丢弃的样本数必须写入 `nDropped`；`nDropped > 0` 时附带 warning |
| R15 | **路径边界**：`path` 相对路径以**会话工作目录**为基准；解析后的绝对路径必须落在该目录内。绝对路径仅当 `config.allowDataOutsideWorkspace: true` 时允许。越界（`..`、符号链接逃逸）→ `INVALID_INPUT`，并提示把数据放进工作区或显式开启该开关 |
| R16 | **编码**：CSV/JSON 一律按 `utf-8-sig` 读取（容忍 BOM）。解码失败 → `DATA_PARSING_FAILED`，message 必须可直接执行（例如"Excel 导出的 CSV 常为 GBK，请另存为 UTF-8 后重试"） |
| R17 | **数值列完整性**：数据行分隔出的字段数 **多于**表头列数时视为解析异常（常见原因：未加引号的千分位逗号）→ `DATA_PARSING_FAILED`，禁止静默截断 |
| R18 | **非有限值即缺测**：`inf`/`-inf`（含 `1e999`）与 NaN 同等对待，计入 `nMissing` |
| R19 | **合理性质检（非致命）**：负流量、两侧量级差 > 1e6（典型单位错配）写入 `warnings`，不改变指标 |

## 4. 错误

| 条件 | code | retryable |
|---|---|---|
| 参数形状错（都缺/都给/超长/inline 非数字） | `INVALID_INPUT` | false |
| 未知指标 / 不支持的文件类型 / 缺 column | `INVALID_INPUT` | false |
| 文件读不到、解析失败、列不存在 | `DATA_PARSING_FAILED` | false |
| 时间交集为空、有效样本 < 2 | `DATA_PARSING_FAILED` | false |
| 缺测超策略 | `DATA_PARSING_FAILED` | false |
| 单位不一致 | `UNIT_MISMATCH` | false |
| 环境未就绪 | `ENV_NOT_READY` | false |
| 路径越界工作区 | `INVALID_INPUT` | false |
| 重复时间戳（error 策略） | `DATA_PARSING_FAILED` | false |
| 字段数超过表头、编码错误、文件过大 | `DATA_PARSING_FAILED` | false |
| 数据退化导致上游除零（常量/全零观测） | `DATA_PARSING_FAILED` | false |

## 5. 配置项

`maxInlineSamples`（默认 4096）· `allowDataOutsideWorkspace`（默认 false）· `maxInputBytes`（默认 256 MiB）· 其余沿用环境层。

## 6. 验收用例

### A. JS 侧（`test/unit/diagnose.logic.test.mjs`，注入假 invoke/env）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-07-01 | 正常内联两组 | 调用 | 返回 `metrics` 只含请求的三项；`nValid/nMissing` 正确 |
| TC-07-02 | 只给 observed | 调用 | `INVALID_INPUT`，message 指出缺少 simulated |
| TC-07-03 | 同时给 path 与 inline | 调用 | `INVALID_INPUT` |
| TC-07-04 | inline 长度 1 | 调用 | `INVALID_INPUT`，提示长度范围 |
| TC-07-05 | inline 含字符串 | 调用 | `INVALID_INPUT` |
| TC-07-06 | 未知指标 `FOO` | 调用 | `INVALID_INPUT`，message 含支持列表 |
| TC-07-07 | metrics 省略 | 调用 | 默认 NSE/KGE/RMSE |
| TC-07-08 | 两侧单位不同 | 调用 | `UNIT_MISMATCH` |
| TC-07-09 | 环境未就绪（env 适配器报 not ready） | 调用 | `ENV_NOT_READY`，hints 含 ensure |
| TC-07-10 | 假 invoke 返回成功信封 | 调用 | 结果整形：只保留请求的指标键，附加 observed/simulated 摘要 |
| TC-07-11 | Python 返回数据解析类错误 | 调用 | 透传 `DATA_PARSING_FAILED` 与 details |
| TC-07-12 | path 指向 `.xlsx` | 调用 | `INVALID_INPUT`，列出 csv/json/npz |

### B. Python 侧（`test/python/test_diagnose.py`，注入假 stat 函数，不依赖 hydroutils）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-07-13 | 等长无缺测 | 核心计算 | 返回全部 9 个键；请求子集时只回子集 |
| TC-07-14 | 两侧带时间且顺序不同 | 对齐 | 按时间对齐后结果与顺序无关 |
| TC-07-15 | 时间无交集 | 对齐 | 抛数据错误（退出码 2） |
| TC-07-16 | 存在 NaN 且 error 策略 | 调用 | 失败，message 含缺测数 |
| TC-07-17 | 存在 NaN 且 drop 策略 | 调用 | 成功，`nMissing` 等于剔除数 |
| TC-07-18 | 有效样本 1 | 调用 | 失败（样本不足） |
| TC-07-19 | CSV 单列 + 显式 column | 加载 | 正确读出 |
| TC-07-20 | 请求非法指标 | 调用 | 失败并列出支持项 |
| TC-07-21 | 重复时间戳 + error | 对齐 | 失败，message 含日期与次数 |
| TC-07-22 | 重复时间戳 + drop | 对齐 | 成功，保留首条 + warning |
| TC-07-23 | 两侧行数不同、时间部分重叠 | 计算 | `nDropped` 等于丢弃数，`samples` 为各侧真实行数 |
| TC-07-24 | `../outside/x.csv` | 调用 | `INVALID_INPUT`（越界），不读文件 |
| TC-07-25 | 相对路径 + 工作区 cwd | 调用 | 解析为工作区内绝对路径并读到 |
| TC-07-26 | GBK 编码 CSV | 调用 | `DATA_PARSING_FAILED`，message 含"另存为 UTF-8" |
| TC-07-27 | 行内未加引号的 `1,234` | 调用 | `DATA_PARSING_FAILED`（字段数超表头） |
| TC-07-28 | 含 `inf` | 计算 | 计入 `nMissing` |
| TC-07-29 | 观测全零 / 常量序列 | 计算 | 不报上游故障；相应指标为 null + warning |
| TC-07-30 | JS 与 Python 的 `SUPPORTED_METRICS` | 静态比对 | 两侧列表完全一致 |

Python 侧测试要求：用标准库 `unittest`，`python3 test/python/test_diagnose.py` 必须能直接用**系统 python3（3.9）**跑通——因此
- 脚本模块顶层**不得** import hydroutils；只在真正计算时惰性 import，且允许注入假实现
- 语法必须兼容 Python 3.9（不用 `X | Y` 注解、不用 `match`）

## 7. 未决问题

- Q1：是否支持多流域批量（一次传入多组）？当前一次一组，批量由模型多次调用。P3-b 视用户反馈再定。
- Q2：`FHV/FLV` 等指标对零流量数据敏感，是否需要单独的除零策略？当前沿用上游行为，先观察。 
- Q3：时间列格式除 `YYYY-MM-DD` 外是否支持带时分秒？当前按日期前缀比较；非 ISO 时间（如 `1/2/2018`）在 `timeRange` 下会静默失配 —— 需在 R6 补"无法解析的时间戳报错"。
- Q4：`-9999` 等缺测哨兵当前**不**自动识别（避免误伤真实值）。若要支持，改为配置项 `missingSentinels`。
- Q5：大输入仅有 `maxInputBytes` 一道闸；流式读取留待 P3-b 视实测再定。