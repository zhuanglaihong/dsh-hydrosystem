# 13 — 工具 `hydro_qc`：时序质检与修复

> 状态：implemented（rev2：按两路独立审阅意见重写；6 类检测、重叠口径、退化兜底、平滑语义均已定死；TC-13-44…46 为真机复用回落修复）
> 阶段：P9-a（数据质检）
> 依赖：03-artifact-store · 04-env-provision · 06-tool-inspect · 12-catalog-series
> 对应实现：`src/packages/hydroutils/tools/qc.{js,logic.js}` · `src/packages/hydroutils/python/qc.py` · `src/packages/hydroutils/python/anomaly_vocab.py`

## 1. 背景与范围

### 1.1 为什么需要

现有分工里缺一段：

| 工具 | 做什么 | 不做什么 |
|---|---|---|
| `hydro_inspect` | 体检**报告**（行数、步长、缺测率、异常提示） | 不改数据，不决定怎么处理 |
| `hydro_diagnose` | 算指标 | 不管输入数据合不合格 |
| `hydro_plot` | 画图 | 同上 |
| **`hydro_qc`（本 spec）** | **定位具体问题点 → 按明确策略修复 → 产出可继续用的序列** | 不做建模、不猜业务意图 |

真实动机来自真机验收（`docs/ACCEPTANCE-P8.md` 第 8 节）：CAMELS-US 官方包在 **2014-10-01 之后**有 92 天常数 `-28.288483`（上游填充约定），USGS 原始文件用 `-999.0` 表示缺测。这两类问题 `hydro_inspect` 只能"提示有负值/极端值"，用户拿不到干净序列，也不知道到底动过哪些点。

### 1.2 范围

- **检测 6 类**（用户面 `checks` 取值）：`missing` / `constant` / `spike` / `sentinel` / `range` / `time`。
  `constant` 在报告里**拆成两个 id**：`constant_fill`（非零恒定段，严重，可 mask）与 `constant_zero`（连续零值段，仅提示）。理由见 §2.3。
- **修复 4 档**：`none` / `mask` / `interpolate` / `smooth`。
- **原文件只读**：任何分支都不改写 `input.path`（上游 `RainfallCleaner(modify=True)` 会原地改源 CSV，本工具不沿用）。
- **落 `qc` 产物**：`clean` 的产出是可被其它工具直接消费的两列 CSV + 一份机读报告。

明确**不做**（各有理由）：

| 不做 | 理由 |
|---|---|
| `RainfallCleaner` / `RainfallAnalyzer` | 入口形状是"目录 + basin 名 + 上一步产物 `kexin.csv`"（`data_check_time_series`），不是"一份序列"；构造只读 `stations/stations.csv`（`:41`→`:59`），`songliao_2000_2024.csv` 在 `data_check_yearly()` 里延迟读（`:109`）；`RainfallAnalyzer.__init__` 还会 `os.makedirs(output_plot)`；`modify=True` 会原地改用户文件 |
| `ReservoirInflowBacktrack` | 用库容/水位曲线做水量平衡反推，属建模而非质检 |
| `WaterlevelCleaner` 单独暴露 | `moving_grad` 是**绝对梯度阈值**（默认 `grad_max=200`），实测对 9.9 量级跳变永不触发（`grad_max=20` 仍无动作，`grad_max=5` 才掩 2 点）；`roll` 只补缺测；输出列名是 `str(methods)` 字面量（`"['moving_grad']"`）。等有真实水位数据再定阈值（Q2） |

### 1.3 上游事实（逐条核对 0.3.0 源码 + venv 实测，2026-12-02）

| 事实 | 证据 | 影响 |
|---|---|---|
| `Cleaner.__init__(data_folder)` 直接 `pd.read_csv`（`UnicodeDecodeError` 回退 GBK），`save_data()` / `anomaly_process()` 是 `pass` | `hydrodatasource/cleaner/cleaner.py:23-50` | 上游只提供 DataFrame 通道，落盘由插件负责 |
| `StreamflowCleaner` 要求列 `INQ` 与 `TM`，按 `TM` 排序；**输出行序仍是输入行序**（`sort_values` 保留 index） | `streamflow_cleaner.py:390-402`、实测倒序输入 | 插件必须自己按时间升序落盘 |
| 平滑前 `interpolate().fillna(0)`，并且 `interpolate` 默认 `limit_direction='forward'` → **开头缺口不插值、直接变 0** | `:404`、实测 `[NaN×5,3,4,…]` → `[0,0,0,0,0,3,4,…]` | 开头缺口会污染首窗；smooth 前必须单独检测并 warning |
| 结束时 `processed_df.loc[origin_df["INQ"].isna()] = np.nan` —— 只把**原始缺测**还成 NaN | `:443` | 若把尖峰 mask 成 NaN 再 smooth，这些位置会**留空洞**（实测 `nan=1 @ [100]`）→ 本工具用 `smoothPrefill` 先补（§2.4） |
| `data_balanced`：`factor = sum(origin)/sum(smoothed)`，`origin` 是 `interpolate().fillna(0)` 的序列 | `:45-59` | 平滑会**整体缩放**；且若输入含负值/总量≤0，factor 为负 → 整条翻负（实测 1 个 `-999` → `nansum=-550`，输出 `min=-7.1/-32.9`）→ 必须前置硬断言（§2.4） |
| 10 个方法里 **9 个**末尾调 `data_balanced`；`rolling_mean` **不调** | `:423-429` | 黑名单理由据此改写（P1-1） |
| `anomaly_process(['a','b'])` 是**链式叠加**：前一个的输出喂给下一个，最终只写 `processed_df[methods[0]]` | `:406-434`、`:440` | 插件只传单方法（`smoothMethod` 单值），避免"以为在比方法、其实在叠加" |
| `StreamflowCleaner` 模块**顶层** `import pywt` | `streamflow_cleaner.py:12` | 锁文件剔掉 `pywavelets` 时整个类不可用（`ModuleNotFoundError: No module named 'pywt'`） |
| `ewma` 上游签名 `ewma(self, streamflow)`，但派发用 `self.ewma(streamflow_data=...)` | `:385-388` vs `:433-434` | 必抛 `TypeError: ... unexpected keyword argument 'streamflow_data'` → 黑名单 |
| `rolling_mean` 走 `rolling_with_stride` + 重置索引 + `fillna`，**不参与 data_balanced** | `:125-137`、`:423-429` | 干净数据上可用（sum 444.79→444.18），但①与 `moving_average` 重复；②不缩放 → 总量会漂移。黑名单（理由改写，见 §2.4） |
| `wavelet` 输出是 `np.abs(pywt.cwt(...))` | `:263-275` | 恒 ≥0（无法表示负流量）+ 是幅值包络而非趋势 → 黑名单 |
| `moving_average_diff` 输出是 `abs(正向MA − 反向MA)` | `:139-163` | 是**趋势强度指标**：实测 corr(输出,输入)=**0.018**、尖峰 42.69→0.91。`data_balanced` 会把总量拉回原值，所以 sum/mean 看着正常 → "静默的假成功" → 黑名单 |
| `robfit` 是全局二次曲线拟合 | 实测 200 点上 corr 0.395、max 42.69→4.10 | 多年序列会被拟成一条抛物线 → 黑名单 |
| `lowpass(cutoff=0.035, sampling_rate=1.0)` / `FFT(fftfreq(n, d=1.0))` / `EMA(DateOffset(hours=half_window))` 的参数以**样本数/小时**为单位，默认按 `1D + m³/s` 标定 | `:200`、`:217`、`:337-383`；实测同一条 200 点序列换步长：1 秒 → EMA 输出 min=max=mean=2.069（整条被压成常数） | 白名单方法只在"日尺度"语义下可信；`interval` 异常时必须提示（§2.4） |
| 白名单 5 个方法在 200 点日值上的实测（输入 sum 444.79 / min 0.93 / max 42.69 / 10 NaN） | `moving_average` 444.95/0.94/5.76/corr 0.378；`kalman` 444.62/0.84/27.45/0.925；`lowpass` 445.90/0.86/5.75/0.390；`FFT` 448.18/0.78/5.88/0.386；`EMA` 432.98/0.90/3.47/0.190 | 全部都会压制尖峰（kalman 保留最多），总量偏差 −2.6%~+1.7% → 必须如实报 volume（§2.5） |
| 缺测还原正确：10 个原始 NaN 在所有方法输出里仍是 NaN | 实测 | 平滑不会给原始缺测造值 |

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'check' \| 'clean'` | ✅ | — | `check` 只报告不落产物；`clean` 报告+修复+落 `qc` 产物 |
| `input` | DataSpec | ✅ | — | 三选一：`{path,…}` / `{inline,…}` / `{dataset,basinId,variable,timeRange?,unit?,label?}`（与 4 个消费工具同一契约，见 specs/12 §2.3） |
| `checks` | string[] | ❌ | 全部 6 项 | 子集；未知项 → `INVALID_INPUT` 列出可用值。`constant` 一处展开成报告里的 `constant_fill` + `constant_zero` |
| `fix` | `'none' \| 'mask' \| 'interpolate' \| 'smooth'` | ❌ | `check`→`none`；`clean`→`mask` | §2.4。`check` 传非 `none` → `INVALID_INPUT` |
| `smoothMethod` | string | `fix='smooth'` 时 | — | 白名单 5 个（§2.4）。**条件必填在 logic 层校验**，不写 `required`（DSH 参数表无条件下必填） |
| `timeRange` | `[string,string]` | ❌ | — | **三种形态都生效**：`path`/`inline` 在 Python 里按行过滤；`dataset` 形态与 `input.timeRange` 合并（两者都给且不同 → `INVALID_INPUT`） |
| `spikeSigma` | number | ❌ | `6` | 稳健 z 阈值；必须有限且 >0 |
| `constantRun` | number | ❌ | `10` | 非零恒定段长度阈值；正整数 ≥2 |
| `constantZeroRun` | number | ❌ | `30` | 连续零值段阈值（仅提示）；正整数 ≥2 |
| `maxMissingRun` | number | ❌ | `3` | 连续缺测长度阈值；正整数 ≥2 |
| `maxGapSteps` | number | ❌ | `3` | 相邻间隔 > 中位间隔的该倍数 → 断档；正整数 ≥2 |
| `allowNegative` | boolean | ❌ | `false` | 是否允许负值（水位类可 `true`） |
| `minValue` / `maxValue` | number | ❌ | — | 额外值域；`minValue > maxValue` → `INVALID_INPUT` |
| `maxInterpolateSteps` | number | ❌ | `3` | 插值上限；非负整数（0 = 不补） |
| `smoothPrefill` | boolean | ❌ | `true` | smooth 前把 mask 出来的点按 §2.4 规则补回（否则上游会把它们还原成空洞） |
| `smoothResample` | `'reject' \| 'median'` | ❌ | `'reject'` | 不等间隔时：`reject` 直接报错；`median` 先按中位间隔重采样再平滑 |
| `force` / `reuse` | boolean | ❌ | `reuse:true` | 产物复用开关 |

### 2.2 action 与返回体

**`check`**（不落产物，`isConcurrencySafe: true`）：

```json
{
  "action": "check",
  "input": { "form": "dataset", "dataset": "camels_us", "basinId": "01013500", "variable": "streamflow", "timeRange": ["2014-10-01", "2015-03-31"], "unit": "m^3/s" },
  "rows": 182,
  "timeRange": { "start": "2014-10-01", "end": "2015-03-31" },
  "interval": "1d",
  "checks": [
    { "id": "constant_fill", "label": "连续恒定段", "severity": "major", "count": 1, "hitsByCheck": 1,
      "samples": [{ "start": "2014-10-02", "end": "2015-01-01", "length": 92 }] },
    { "id": "constant_zero", "label": "连续零值段", "severity": "info", "count": 0, "hitsByCheck": 0, "samples": [] },
    { "id": "sentinel", "label": "缺测哨兵", "severity": "major", "count": 0, "hitsByCheck": 0, "samples": [] }
  ],
  "verdict": "dirty",
  "warnings": [],
  "hints": ["检出 1 处非零恒定段（92 个点）。可用 action:'clean', fix:'mask' 置为缺测。"]
}
```

`input` 回显**按形态投影**（不透传解析器的内部字段）：`path` → `{form,path}`；`inline` → `{form,inline,unit?}`；`dataset` → `{form,dataset,basinId,variable,timeRange?,unit?}`。`column/timeColumn/cached` 等不进回显。

**`clean`**（落 `qc` 产物，`isConcurrencySafe: false`）：在 `check` 字段基础上增加

```json
{
  "fix": "mask",
  "summary": { "rowsIn": 182, "rowsOut": 182, "masked": 92, "interpolated": 0, "missingBefore": 0, "missingAfter": 92 },
  "upstream": { "cleaner": null, "method": null },
  "volume": { "observed": 12345.6, "interpolated": 12345.6, "output": 11890.2, "balanceFactor": 1.0 },
  "artifactId": "camels_us/01013500/qc/clean-1a2b3c4d",
  "artifacts": [{ "name": "data.csv", "path": "/…/data.csv", "class": "qc", "kind": "clean", "bytes": 12345, "timeUnit": "1D" }],
  "reused": false
}
```

`verdict`：`clean`（无 major issue）/ `dirty`（有 major 未修）/ `fixed`（`clean` 已执行修复）。`info` 级 issue（如 `constant_zero`）不影响 verdict。

### 2.3 检测项（6 类 / 7 个报告 id）

| 报告 id | 名称 | 严重度 | 判定 | 默认阈值 |
|---|---|---|---|---|
| `missing` | 缺测段 | major | 连续 `NaN` 长度 ≥ `maxMissingRun` | 3 |
| `constant_fill` | 非零恒定段 | major | 连续相同**非零**值长度 ≥ `constantRun`（CAMELS 的 92 天 `-28.288483` 落这里） | 10 |
| `constant_zero` | 连续零值段 | info | 连续 `0` 长度 ≥ `constantZeroRun` | 30 |
| `spike` | 尖峰 | major | 滚动中位窗（`window=11`, centered）得 `med`；`scale` 见下；`|x − med| > spikeSigma × scale` | 6σ |
| `sentinel` | 缺测哨兵 | major | 值 ∈ `SENTINELS`（`-999, -9999, -32768, 9999, 99999, 32768`）或 `x ≤ -9000` | — |
| `range` | 值域越界 | major | `x < 0`（除非 `allowNegative`）或 `x < minValue` 或 `x > maxValue` | — |
| `time` | 时间轴异常 | major / info | 重复时间戳（major）、时间倒退（major）、间隔 > `maxGapSteps × 中位间隔`（major）、其它 ≠ 中位间隔（info，与 inspect `IRREGULAR_INTERVAL` 同一口径） | 3× |

**`spike` 的 `scale` 退化兜底**（rev2 必修，否则干燥流域全被抹掉）：`scale = 1.4826 × MAD(全局)`；若 `scale ≤ 0` → `IQR/1.349`；仍 `≤ 0` → `(p90 − p10)/2.5631`；仍 `≤ 0` → **跳过 spike 检测**并 `warnings` 追加 `SPIKE_SCALE_DEGENERATE`（"序列离散度为零，尖峰检测已跳过"）。`med` 用滚动中位，`scale` 用全局稳健尺度——这两者是**不同范围**，spec 明确写死，避免两义。

**重叠口径**（rev2 必修，否则 count/masked 无意义）：同一行可能同时命中多类，按优先级 **`sentinel` > `range` > `spike` > `constant_fill`** 归入最高级，每行只出现在一个 issue 里。`count` = 该 id 的 issue 条数；`hitsByCheck` = 该 id 原始命中点数（去重前，便于核对）；`summary.masked` = **被置为 NaN 的唯一行数**。

### 2.4 修复档

| `fix` | 动作 | 落产物 |
|---|---|---|
| `none` | 只报告（`check` 唯一合法值） | 否 |
| `mask` | 把 `spike`/`sentinel`/`range`/`constant_fill` 命中点置 `NaN`；`missing`/`constant_zero`/`time` 不改值 | ✅（`clean` 默认） |
| `interpolate` | 先 `mask`，再对长度 ≤ `maxInterpolateSteps` 的缺测段做**按时间线性**插值；更长保留 NaN + warning | ✅ |
| `smooth` | 先 `mask`（+ `smoothPrefill` 预填），再调 `StreamflowCleaner.anomaly_process([smoothMethod])` | ✅ |

`smooth` 前置硬校验（rev2 必修，防"整条翻负"）：

1. `smoothPrefill=true` 时，mask 出来的点先按 `maxInterpolateSteps` 做时间线性插值；**只有原始缺测**会留给上游还原成 NaN。报告 `summary.smoothPrefilled`。
2. 预填后断言 `nanmin ≥ 0`（除非 `allowNegative`）且 `nansum > 0`；违反 → `INVALID_INPUT`「输入含负值/总量≤0，上游缩放会把整条序列翻成负流量，请先 mask」。
3. 首段缺口（时间轴开头的 NaN）单独 `warnings` 追加 `LEADING_GAP_ZERO_FILL`（上游 `interpolate()` 默认 forward 会把开头补成 0）。
4. 等间隔要求：`interval` 存在且 `irregularMajor`（> `maxGapSteps × 中位`）→ `smoothResample='reject'` 时 `INVALID_INPUT`，hint 写「先重采样到中位间隔（或传 smoothResample:'median'）」，**不要**写"先 interpolate"（插值补不出缺行）。`'median'` 时按中位间隔重采样 + 线性插值，报告 `resampled:{from,to,rowsBefore,rowsAfter}`。

`smoothMethod` **白名单 5 个**：`moving_average` · `kalman` · `lowpass` · `FFT` · `EMA`。

| 黑名单 | 拒绝原因（面向用户，不含内部函数名） |
|---|---|
| `ewma` | 上游 0.3.0 调用与签名不匹配，必抛 `TypeError` |
| `rolling_mean` | 与 `moving_average` 重复，且不参与总量平衡 → 总量会漂移 |
| `wavelet` | 输出恒为非负幅值包络，无法表示负流量/负水位 |
| `moving_average_diff` | 输出是趋势强度指标（与输入相关性 0.02），不是平滑后的序列 |
| `robfit` | 全局二次曲线拟合，多年序列会被拟成一条抛物线 |

`interval < 1h` 或 `interval > 1D` 时用 `EMA` → `INVALID_INPUT`「EMA 的窗口以小时为单位标定，当前步长 <步长> 下会退化成常数，请改用 moving_average / kalman」，其余 4 个方法给 `warnings`（参数按日尺度标定）。

### 2.5 产物

| 项 | 值 |
|---|---|
| 产物类 | `qc`：`{ mirror:false, ttlDays:90, keepPerKey:5 }`（specs/03 §2.8） |
| 槽位 | `<artifactsDir>/<dataset|auto-<parent>-<hash8>>/<basin|_multi>/qc/clean-<key8>/`（与 `layout.js`/`store.js` 现有派生规则一致） |
| 文件 | `data.csv`（两列 `time,value`，按时间升序，缺测写空单元格）+ `report.json` + `meta.json` |

`report.json`：

```json
{
  "schemaVersion": 1,
  "action": "clean",
  "fix": "smooth",
  "smoothMethod": "moving_average",
  "input": { "form": "dataset", "dataset": "camels_us", "basinId": "01013500", "variable": "streamflow", "timeRange": ["2010-01-01","2011-12-31"], "unit": "m^3/s" },
  "parameters": { "checks": ["missing","constant","spike","sentinel","range","time"], "spikeSigma": 6, "constantRun": 10, "constantZeroRun": 30, "maxMissingRun": 3, "maxGapSteps": 3, "allowNegative": false, "minValue": null, "maxValue": null, "maxInterpolateSteps": 3, "smoothPrefill": true, "smoothResample": "reject" },
  "checks": [ { "id": "constant_fill", "severity": "major", "count": 1, "hitsByCheck": 92,
                "issues": [{ "start": "…", "end": "…", "length": 92 }], "truncated": false } ],
  "summary": { "rowsIn": 730, "rowsOut": 730, "masked": 92, "interpolated": 0, "smoothPrefilled": 92, "missingBefore": 3, "missingAfter": 95 },
  "upstream": { "cleaner": "StreamflowCleaner", "method": "moving_average" },
  "volume": { "observed": 444.7866, "interpolated": 457.367, "output": 444.9524, "balanceFactor": 1.0283 },
  "resampled": null,
  "sourcePath": "/abs/original/path-or-null",
  "createdAt": "2026-12-02T00:00:00.000Z"
}
```

`volume` 三个口径必须分开（rev2 修 P1-3）：`observed` = 原始非 NaN 之和；`interpolated` = 平滑前（含预填）之和；`output` = 输出非 NaN 之和；`balanceFactor` = 上游自己的缩放因子。hint 分两句解释"缩放"与"插值补量"，不得混为一谈。

`issues` 每条最多 200 项（`truncated:true`），`samples` 同样上限。

### 2.6 与 `hydro_inspect` 的分工与一致性

- `inspect`：面向"这份数据能用吗"——行数/步长/范围/列类型/缺测率/异常提示，**永不改数据**。
- `qc`：面向"哪些点有问题、按什么策略处理"——逐条 issue、可修复、有产物。
- **词表与阈值单一来源**：新增 `src/packages/hydroutils/python/anomaly_vocab.py`，导出 `SENTINELS`、`MIN_FINITE_FOR_EXTREMES`、`irregular_threshold` 等；`inspect_data.py` 与 `qc.py` 都 import 它。守护测试：同一份 CSV 过两个工具，哨兵计数与 `interval` 必须一致。
- `time` 与 inspect `IRREGULAR_INTERVAL` 的关系：qc 把它拆成 `info`（普通不等间隔，与 inspect 同口径）与 `major`（> `maxGapSteps × 中位` 的断档）。两 spec 互相引用。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `input` 三形态**三选一**；0 或 ≥2 → `INVALID_INPUT` |
| R2 | `checks` 未知项 / 空数组 → `INVALID_INPUT`，列出 6 个可用值 |
| R3 | `fix` 与 `action` 自洽：`check` 只接受 `none`；`clean` 接受 `mask`/`interpolate`/`smooth` |
| R4 | `fix='smooth'` 缺 `smoothMethod` → `INVALID_INPUT`；黑名单 → `INVALID_INPUT` + 该方法的拒绝原因 |
| R5 | **原文件只读**：任何分支都不得写 `input.path`；JS 单测断言源文件 mtime + sha256 不变 |
| R6 | `clean` 必须落 `qc` 产物，`data.csv` 可被其它工具直接消费 |
| R7 | `verdict`：无 major → `clean`；有 major 且未修 → `dirty`；`clean` 执行后 → `fixed`（长缺口留 NaN 也仍 `fixed`，hints 说明） |
| R8 | 时间轴必须可解析（ISO / 10 或 13 位 epoch）；失败 → `DATA_PARSING_FAILED` 并指出前几个坏值 |
| R9 | 单位：`input.unit` 只是声明；`dataset` 形态与登记表不符 → `UNIT_MISMATCH`（specs/12 R25）。qc 不做换算 |
| R10 | 规模守卫：`inline` 长度 > `maxInlineSamples`(4096) → `INVALID_INPUT`（JS 侧，起子进程前）；解析后行数 > `QC_MAX_ROWS = 5_000_000` → `INVALID_INPUT`（Python 侧，报告实际行数）；`path` 文件大小 > `config.maxInputBytes`（默认 256 MiB）→ `INVALID_INPUT`（JS 侧，`io.fs.stat`） |
| R11 | `smooth` 的等间隔要求与 `smoothResample` 语义见 §2.4 |
| R12 | 并发：`check` → `true`；`clean` → `false` |
| R13 | 复用：`clean` 的 content-key 由 `params` 决定（`{form, checks, fix, smoothMethod, 全部阈值, timeRange, smoothPrefill, smoothResample}` + `sourceSignature`），`inputs: []`（与 `series` 工具一致；不逐文件哈希）。`check` 无产物无复用 |
| R14 | **平滑必须如实报告**：`volume.{observed,interpolated,output}` 三个口径必须来自真实计算（观测 nan-sum / 插值后总量 / 落盘总量）；`warnings` 里分别说明"缩放"与"原始缺测留空"（output<interpolated）。**不再输出 `balanceFactor`**：上游 `data_balanced` 的 factor 在真实调用里恒为 1（实测 before=after），报告一个观测不到的比值只会误导 |
| R15 | 全缺测输入：`check` 正常给 `missing`；`clean` 允许执行但 `warnings` 必须写明"输入全部缺测，修复后仍为空"，且不得落 0 行产物而不提示 |
| R16 | 报告不得泄漏上游内部实现名；`upstream.cleaner`/`method` 是公开 API 名，允许出现 |
| R17 | 阈值校验（rev2）：三个 count 类正整数 ≥2；`spikeSigma` 有限 >0；`maxInterpolateSteps` 非负整数；`minValue ≤ maxValue`；违反 → `INVALID_INPUT` 并给合法区间 |
| R18 | 路径边界：`path` 形态必须过 `isSpecPathAllowed()`（工作区 + `readableRoots`），越界 → `INVALID_INPUT`（与 4 个消费工具同一条） |
| R19 | 排序与顺序：检测在**输入原序**上做（`time` 倒序检测依赖原序）；产物按时间升序落盘 |
| R20 | **尖峰判据必须相对邻居**（rev3，真机事故）：除"偏离滚动中位 > `spikeSigma`×稳健尺度"外，还必须满足"相对两侧邻居的幅度比 ≥ `spikeRatio`"（默认 4，必须为有限数且 >1）。依据：CAMELS `01052500` 1980-2015 共 12692 天，只按偏离判定会报 **157 个尖峰**（1.2%），全是真实洪水峰（峰值/邻居 ≈1.2–1.5，而传感器毛刺 ≈10+）；加幅度比后真实数据 0 误报，而单点毛刺仍被检出 |
| R21 | `input.column` / `input.timeColumn` 必须出现在**参数表**里（rev3，真机事故）：Python 侧一直支持，但参数表没暴露 → DSH 在进 logic 前丢掉，多列 CSV 用户没有任何合法写法，只能看到「无法自动识别数值列」 |
| R22 | dataset 形态的下发判据是**有没有物化后的 `path`**，不能用 `spec.form === 'path'`（rev3，真机事故）：`series-resolver` 的 `buildResolved` 同时返回 `path` 与 `dataset`、`form` 仍是 `'dataset'`，旧判据会落到 inline 分支并下发 `inline:null`，使 dataset 形态在 `hydro_qc` 里完全不可用 |

## 4. 错误与 hints

| 场景 | code | hints |
|---|---|---|
| 输入形态冲突/缺失 | `INVALID_INPUT` | 「input 必须是 path / inline / dataset 之一」 |
| `checks` 未知 | `INVALID_INPUT` | 「未知检测项 <id>；可用：missing, constant, spike, sentinel, range, time」 |
| `check` 传修复档 | `INVALID_INPUT` | 「action:'check' 只报告；要修复请用 action:'clean', fix:'mask'」 |
| `smooth` 缺方法 | `INVALID_INPUT` | 「fix:'smooth' 需要 smoothMethod；可用：moving_average, kalman, lowpass, FFT, EMA」 |
| 黑名单方法 | `INVALID_INPUT` | 「smoothMethod='wavelet' 不可用：输出恒为非负幅值包络，无法表示负流量」 |
| EMA + 非日尺度 | `INVALID_INPUT` | 「EMA 只在日尺度上可信（窗口以小时标定），当前步长 1h 会退化成常数」 |
| 负值/总量≤0 + smooth | `INVALID_INPUT` | 「输入含负值或总量≤0，上游缩放会翻转符号；先 mask 再平滑」 |
| 不等间隔 + smooth(reject) | `INVALID_INPUT` | 「时间轴存在 7d 断档（中位 1d），smooth 需要等步长；先重采样或传 smoothResample:'median'」 |
| 时间轴不可解析 | `DATA_PARSING_FAILED` | 前 3 个坏值 + 前 3 个可用格式 |
| 行数/字节超限 | `INVALID_INPUT` | 「解析后 6000000 行超过上限 5000000；请用 timeRange 裁剪」 |
| 单位声明不符 | `UNIT_MISMATCH` | 「input.unit 与数据集登记的变量单位不一致…」 |
| 路径越界 | `INVALID_INPUT` | 「path 不在会话工作区或产物/缓存可信根内…」 |
| 上游平滑失败 | `UPSTREAM_ERROR` | 带 method 与上游异常首行；`retryable:true` |
| 空数据 0 行 | `DATA_PARSING_FAILED` | 与 `inspect` 一致 |

## 5. 配置与环境

### 5.1 新增/变更

| 项 | 变更 |
|---|---|
| 产物类 `qc` | `src/artifacts/classes.js` 新增 `qc: { mirror:false, ttlDays:90, keepPerKey:5 }` |
| `retentionQcDays` | `src/config.js` 新增（`z.natural()`，默认 90）+ `src/config.normalize.js` 归一进 `retention.qc` |
| 工具注册 | qc 落 **hydroutils 包**（与 `inspect` 同域，直接复用 `dataspec-params.js` / `dataspec-roots.js`，不引入跨包 import）：`src/packages/hydroutils/index.js` 注册 `hydro_qc`；工具总数 8 → 9，`hydroutils` 5 → 6 |
| 守门 | `test/tool-schema-dsl.test.mjs` 的 `DEFINITION_FACTORIES` 加 qc；`test/unit/artifacts.classes.test.mjs` 的精确集合加 `qc`；`hydro_workspace` 的 `class` 枚举加 `qc`（`workspace.js` 两处 + specs/05）；guide 的 `tools` 8 → 9 |
| `REQUIRED_IMPORTS` | `src/env/provision.js` 加 `hydrodatasource.cleaner.streamflow_cleaner`（能力域入口必须被 import 校验覆盖） |

### 5.2 依赖：锁文件已含 `pywavelets`

`packaging/requirements.lock.txt` 与 `src/env/lock.js` 已含 `pywavelets==1.10.0`（提交 `cb6526d`，105 包）。原因：`streamflow_cleaner.py:12` 顶层 `import pywt`，缺它整个 `StreamflowCleaner` 不可用。

### 5.3 锁文件摘要进指纹（已落地，需保持）

`src/env/runtime-state.js` 已导出 `LOCK_DIGEST` 并纳入 `computeFingerprint()`（`lock=<digest>` 材料行）；`specs/04` §3.3 与 TC-04-35 已同步。任何锁文件变更 → 指纹不匹配 → 自动重建，不再出现"锁加了包但老环境被复用 → 新工具 `ModuleNotFoundError` 而 status 仍 ready"的假绿。

## 6. 验收用例

### 6.1 JS 侧（`test/unit/qc.logic.test.mjs`）

**纯校验/错误路径用 `createFakeIo()` + 不上子进程**；**clean/复用/产物路径用真 tmpdir + 真 `createArtifactStore` + 假 invoke**（假 Python 必须真把 `data.csv` 写进 artifactDir，否则 commit 报无载荷，见 `test/support/series-harness.mjs` 的教训）。

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-13-01 | 假 Python 返回 1 处 `constant_fill` | `check {input:{path}}` | `verdict:'dirty'`、`checks` 含该条、**0 次 writeFile** |
| TC-13-02 | 假 Python 返回全 0 | `check` | `verdict:'clean'`、`warnings:[]` |
| TC-13-03 | — | `check {fix:'mask'}` | `INVALID_INPUT`（R3），不起子进程 |
| TC-13-04 | — | `checks:['spike','nope']` | `INVALID_INPUT` 列出 6 项（R2） |
| TC-13-05 | 假 Python 写 data.csv | `clean {fix:'mask'}` | 落 `qc` 产物、`artifactId` 顶层字段、`verdict:'fixed'` |
| TC-13-06 | 同上同参数再调 | `clean` | `reused:true`，第二次 0 次 `invoke`（R13） |
| TC-13-07 | `fix:'smooth'` 无 `smoothMethod` | `clean` | `INVALID_INPUT`（R4） |
| TC-13-08 | `smoothMethod:'ewma'` | `clean` | `INVALID_INPUT`，message 含「签名不匹配」 |
| TC-13-09 | `smoothMethod:'rolling_mean'` | `clean` | `INVALID_INPUT`，message 含「总量会漂移」 |
| TC-13-10 | `smoothMethod:'moving_average_diff'` | `clean` | `INVALID_INPUT`，message 含「趋势强度」 |
| TC-13-11 | 三形态都不给 | `check` | `INVALID_INPUT`（R1） |
| TC-13-12 | `path` + `dataset` 同给 | `check` | `INVALID_INPUT`（R1） |
| TC-13-13 | dataset 形态登记 mm/d，`input.unit:'mm/h'` | `check` | `UNIT_MISMATCH`，不起子进程（R9） |
| TC-13-14 | `inline` 4097 项 | `check` | `INVALID_INPUT` + 「inline 上限 4096」，**不起子进程**（R10） |
| TC-13-14b | path 文件 `stat.size` > `maxInputBytes` | `check` | `INVALID_INPUT` + 指出字节上限（R10） |
| TC-13-14c | 假 Python 报「解析后 6000000 行」 | `clean` | `INVALID_INPUT` 冒泡，不落产物 |
| TC-13-15 | 假 Python 返回 `volume`（factor 1.0383） | `clean {fix:'smooth'}` | 返回体与 report 都有四个数，`warnings` 含「缩放」；`observed≠interpolated` 时另有一条「插值补量」 |
| TC-13-16 | 假 Python 报时间不可解析 | `check` | `DATA_PARSING_FAILED`（R8） |
| TC-13-17 | 假 Python 报全缺测 | `check`/`clean` | `check` → `dirty`；`clean` → warning「全部缺测」（R15） |
| TC-13-18 | 并发标记 | — | `check` → true；`clean` → false（R12） |
| TC-13-19 | 每种 action 的真实输出 | schema | 喂 `createQcToolDefinition().output.schema` 全通过（含 `upstream`/`volume` 全 null 的 check 分支） |
| TC-13-20 | 真实定义 | DSL | `assertDshParameterMap`/`assertDshSchema` 通过，且已登记进 `DEFINITION_FACTORIES` |
| TC-13-21 | 阈值非法（`constantRun:1`、`spikeSigma:0`、`minValue>maxValue`） | `check` | `INVALID_INPUT`，message 含合法区间（R17） |
| TC-13-22 | 越界 path | `check` | `INVALID_INPUT`「path 不在…」（R18） |
| TC-13-23 | dataset 形态 + 顶层 `timeRange` 与 `input.timeRange` 冲突 | `check` | `INVALID_INPUT` |
| TC-13-24 | `timeRange:{start,end}` 与 `samples` 两种形状 | schema | 点型/区间型 `samples` 都能通过，混用非法形状被拒 |

### 6.2 Python 侧（`test/python/test_qc.py`，注入假 cleaner）

| ID | 动作 | 期望 |
|---|---|---|
| TC-13-25 | `detect()` 喂 10 点缺测 + 92 点常数 + 1 个 `-999` | `missing`/`constant_fill`/`sentinel` 各 1 条；`-999` 只归 `sentinel`（重叠去重） |
| TC-13-26 | 尖峰 1 处 | 命中 1 处；阈值 20σ → 不命中 |
| TC-13-27 | MAD=0（150 个 0 + 50 正） | `scale` 走 IQR 兜底，**不得把 50 个正值全判尖峰**；全零序列 → 跳过 + `SPIKE_SCALE_DEGENERATE` |
| TC-13-28 | `time`：重复 + 7 天断档 + 1 个 2 天间隔 | 断档 `major`；2 天间隔 `info`（与 inspect 同口径） |
| TC-13-29 | `mask` | 命中点变空单元格；`summary.masked` = 唯一行数；`hitsByCheck` 单独报 |
| TC-13-30 | `interpolate` + 长缺口 | 短缺口补、长缺口留空 + warning |
| TC-13-31 | `smooth` 假 cleaner | 断言列改名 `TM`/`INQ`、method 名、`volume` 四数回填、`smoothPrefilled` 计数 |
| TC-13-32 | 负值输入 + `smooth` | `INVALID_INPUT`「会翻转符号」 |
| TC-13-33 | 原文件只读 | 跑完 `clean` 后源文件字节与 mtime 不变 |
| TC-13-34 | 报告截断 | 5000 个尖峰 → `issues` 200 条 + `truncated:true` |
| TC-13-35 | 不等间隔 + `smooth` | `reject` → `INVALID_INPUT`；`median` → 重采样并报 `resampled` |
| TC-13-36 | 模块卫生 | 顶层不 import numpy/pandas/hydrodatasource（惰性 import） |
| TC-13-37 | 与 inspect 一致 | 同一 CSV 过 `inspect_data.py` 与 `qc.py`：哨兵计数、`interval` 一致 |
| TC-13-38 | 边界：0 行 / 单点 / 全 NaN / 全部相同 / 时间乱序 | 各自按 §1.3 表与 §6.4 定义返回，不出现裸异常 |
| TC-13-44 | 复用命中还原完整结论 | `report.json` 不含 `rows/timeRange/interval/verdict`，复用必须从产物快照还原，不得回落成 `rows:0` / `verdict:clean` |
| TC-13-45 | 老产物（无快照）复用 | 从 `extra.interval` 与 `checks` 反推 `interval` / `verdict`，与上次结论一致 |
| TC-13-46 | warnings 不复制进 hints | 信封 `warnings` 只落 `result.warnings`；`hints` 只放"该怎么做"，同一句话不出现两次 |
| TC-13-47 | 参数表暴露 `input.column`/`input.timeColumn`（R21） | 请求里两列都到位，不被参数表吞掉 |
| TC-13-48 | 真实洪水过程线不报尖峰（R20） | 120 天，40–46 行涨到 12–18（峰值/邻居 1.2–1.5）→ `spike.count == 0` |
| TC-13-49 | 孤立毛刺仍检出（R20） | 一天跳到 30、邻居 ~3 → `spike.count == 1` |
| TC-13-50 | dataset 形态下发 path（R22） | `input.form == 'path'` 且 `input.path` 是物化路径 |

### 6.3 真机验收（阶段末 smoke）

| ID | 动作 | 期望 |
|---|---|---|
| TC-13-39 | 真机 `check` 读 CAMELS `01013500` **2014-10-01 ~ 2015-03-31** | 检出 `constant_fill`（约 92 点，`-28.288483`）；`verdict:'dirty'` |
| TC-13-40 | 真机 `clean {fix:'mask'}` | 落 `qc` 产物；`masked` 与 unique 行数一致；源数据 mtime/哈希不变 |
| TC-13-41 | 产物喂 `hydro_inspect` | `rows` 一致、`missingPct` 上升、可读（可信根已覆盖 artifactsDir） |
| TC-13-42 | 真机 `clean {fix:'smooth', smoothMethod:'moving_average'}` | 成功；`volume` 四个数有真实值；`report.json` 完整 |
| TC-13-43 | 锁文件变更后 `ensure` | 自动重建（§5.3），不复用旧环境 |

## 7. 未决问题

- **Q1（已决定）**：`smooth` 只放 5 个实测可用且语义正确的方法；`ewma`/`rolling_mean`/`wavelet`/`moving_average_diff`/`robfit` 进黑名单并给用户可读原因。
- **Q2（暂缓）**：`WaterlevelCleaner` 未暴露；若将来接入真实水位数据且确认阈值，可作为 `warnings` 级附加检测。
- **Q3（已决定）**：`qc` 产物 `mirror:false`（数据可能很大，产物库 90 天保留）。
- **Q4（已决定）**：`interpolate` 用 `method='time'`（按时间线性），等间隔时与按行线性等价。