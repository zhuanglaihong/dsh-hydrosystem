# 13 — 工具 `hydro_qc`：时序质检与修复

> 状态：draft（rev1，待两路独立审阅）
> 阶段：P9-a（数据质检）
> 依赖：03-artifact-store · 04-env-provision · 06-tool-inspect · 12-catalog-series
> 对应实现：`src/packages/hydrodataset/tools/qc.{js,logic.js}` · `src/packages/hydrodataset/python/qc.py`

## 1. 背景与范围

### 1.1 为什么需要

现有分工里缺一段：

| 工具 | 做什么 | 不做什么 |
|---|---|---|
| `hydro_inspect` | 体检**报告**（行数、步长、缺测率、异常提示） | 不改数据，不决定怎么处理 |
| `hydro_diagnose` | 算指标 | 不管输入数据合不合格 |
| `hydro_plot` | 画图 | 同上 |
| **`hydro_qc`（本 spec）** | **发现具体问题点 → 按明确策略修复 → 产出可继续用的序列** | 不做建模、不猜业务意图 |

真实动机来自真机验收（`docs/ACCEPTANCE-P8.md` 第 8 节）：CAMELS-US 官方包在 2014-10-01 之后有 **92 天常数 `-28.288483`**（上游填充约定），USGS 原始文件用 `-999.0` 表示缺测。这两类问题 `hydro_inspect` 只能"提示有负值/极端值"，用户拿不到一份干净的序列，也不知道到底动过哪些点。

### 1.2 范围

- **检测 6 类**：缺测、连续恒定段、尖峰、缺测哨兵、值域越界、时间轴异常。
- **修复 4 档**：`none`（只报告）/ `mask`（标记为缺测）/ `interpolate`（短缺口线性插值）/ `smooth:<method>`（调上游平滑算法）。
- **原文件只读**：任何情况下都不改写 `input.path` 指向的文件（上游 `RainfallCleaner(modify=True)` 会原地改源 CSV，见 §1.3，本工具不沿用这个做法）。
- **落 `qc` 产物**：`clean` 的产出是可被其它工具直接消费的两列 CSV + 一份机读报告。

明确**不做**（各有理由，不是漏项）：

| 不做 | 理由 |
|---|---|
| `RainfallCleaner` / `RainfallAnalyzer` | 构造即读死路径 `songliao_2000_2024.csv` 与 `stations/stations.csv`；`data_check_time_series` 依赖上一步产物 `kexin.csv`；`modify=True` **原地改写用户源 CSV**。它是"某一份国内年鉴数据的处理流水线"，不是通用质检器 |
| `ReservoirInflowBacktrack` | 用库容/水位曲线做水量平衡反推，属建模而非质检 |
| `WaterlevelCleaner` 单独暴露 | 实测其 `moving_grad` 在默认 `grad_max=200` 下对 9.9 的水位尖峰**无动作**（梯度 7.9 < 阈值），`roll` 只补缺测。等有真实水位数据再说（Q2） |

### 1.3 上游事实（逐条核对 0.3.0 源码 + venv 实测，2026-12-02）

| 事实 | 证据 | 影响 |
|---|---|---|
| `Cleaner.__init__(data_folder)` 直接 `pd.read_csv`（`UnicodeDecodeError` 时回退 GBK），`save_data()` 是 `pass`，`anomaly_process()` 也是 `pass` | `hydrodatasource/cleaner/cleaner.py:23-50` | 上游**只提供一个 DataFrame 通道**，不写文件；落盘由插件负责 |
| `StreamflowCleaner` 要求列 `INQ`（`q`/`inq` 会被自动改名）与 `TM`（`tm` 同样），按 `TM` 排序 | `streamflow_cleaner.py:390-402` | 输入必须能映射到这两列；本工具接受任意 `column`/`timeColumn` 并在调用前改名 |
| 平滑前先 `interpolate().fillna(0)`，结束时把**原本缺测**的位置恢复成 NaN | `:404`、`:443` | 缺测点不会由平滑"造值"，但也意味着总量会变小（见下一条） |
| 每个方法末尾都调 `data_balanced`：`factor = sum(origin)/sum(smoothed)`，把总量拉回原值；`sum(smoothed)==0` 时是除零 | `:45-59` | 平滑会**整体缩放**数值；必须把 `factor` 报给用户，不能装作"只是去噪" |
| `anomaly_process` 只把结果写进 `processed_df[methods[0]]`，多传的方法静默丢弃 | `:440` | 一次只能问一个方法；插件的 `smoothMethod` 因此是单值 |
| `StreamflowCleaner` 模块**顶层** `import pywt` | `streamflow_cleaner.py:12` | 锁文件里剔掉 `pywavelets` 时**整个类都 import 不了**（实测 `ModuleNotFoundError: No module named 'pywt'`），不是"只有 wavelet 不可用" |
| `ewma` 上游签名是 `ewma(self, streamflow)`，但 `anomaly_process` 用 `self.ewma(streamflow_data=...)` 调 | `:385-388` vs `:433-434` | **该方法 0.3.0 必抛** `TypeError: StreamflowCleaner.ewma() got an unexpected keyword argument 'streamflow_data'` → 进黑名单 |
| `rolling_mean` 走 `rolling_with_stride` + 重置索引 + `fillna` 再接 `data_balanced` | `:125-137`、`:423-429` | 实测输出 `min=-68.9`、`sum=18.48`（原始 `sum=91.10`），数值不可用 → 进黑名单 |
| `wavelet` 输出是 CWT 幅值（`np.abs(pywt.cwt(...)[cwt_row])`） | `:263-275` | 与流量不同量纲（实测 `max` 从 40 变 11.6），喂给 diagnose/plot 会被误读 → 进黑名单 |
| 其余 7 个方法（`moving_average` / `kalman` / `moving_average_diff` / `robfit` / `lowpass` / `FFT` / `EMA`）实测可跑 | 见 §6.3 真机用例记录 | 作为 `smooth` 的白名单 |
| 实测：原始 200 点（含 1 个 `+40` 尖峰、10 点缺测、1 个 `-999`）过 `moving_average` 后 `nan@origin_missing=10`、`sum 91.10 → 85.90` | 本轮 venv 实测 | 这就是"必须报告 `volumeFactor` 与丢量"的依据 |

## 2. 接口契约

### 2.1 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `'check' \| 'clean'` | ✅ | — | `check` 只报告不落产物；`clean` 报告 + 修复 + 落 `qc` 产物 |
| `input` | DataSpec | ✅ | — | 三选一：`{path,...}` / `{inline,[...],unit?}` / `{dataset,basinId,variable,timeRange?,unit?,label?}`（与 4 个消费工具同一契约，见 specs/12 §2.3） |
| `checks` | string[] | ❌ | 全部 6 项 | 要跑的检测项子集；未知项 → `INVALID_INPUT` 列出可用值 |
| `fix` | `'none' \| 'mask' \| 'interpolate' \| 'smooth'` | ❌ | `check` → `none`；`clean` → `mask` | 修复档（§2.4）。`check` 传非 `none` → `INVALID_INPUT`（否则"check 却改了数据"） |
| `smoothMethod` | string | `fix='smooth'` 时必填 | — | 白名单 7 个（§2.4） |
| `timeRange` | `[string,string]` | ❌ | — | 只对 `path`/`inline` 形态做裁剪；`dataset` 形态请在 `input.timeRange` 里给（就地物化） |
| `spikeSigma` | number | ❌ | `6` | 尖峰判定的稳健 z 阈值（§2.3） |
| `constantRun` | number | ❌ | `10` | 连续多少个相同值算"恒定段" |
| `maxMissingRun` | number | ❌ | `3` | 连续多少个缺测算"缺口" |
| `maxGapSteps` | number | ❌ | `3` | 相邻间隔超过中位间隔的多少倍算"断档" |
| `allowNegative` | boolean | ❌ | `false` | 允不允许负值（水位类可置 `true`） |
| `minValue` / `maxValue` | number | ❌ | — | 额外值域约束（如降雨 `minValue:0`） |
| `maxInterpolateSteps` | number | ❌ | `3` | `fix='interpolate'` 时最多补多长的缺口；更长的保留 NaN 并 warning |
| `force` / `reuse` | boolean | ❌ | `reuse:true` | 产物复用开关（同其它产物型工具） |

### 2.2 action 与返回体

**`check`**（不落产物，`isConcurrencySafe: true`）：

```json
{
  "action": "check",
  "input": { "form": "dataset", "dataset": "camels_us", "basinId": "01013500", "variable": "streamflow" },
  "rows": 730,
  "timeRange": { "start": "2010-01-01", "end": "2011-12-31" },
  "interval": "1d",
  "checks": [
    { "id": "constant", "label": "连续恒定段", "count": 1, "samples": [{ "start": "2011-01-01", "end": "2011-04-02", "length": 92 }] },
    { "id": "sentinel", "label": "缺测哨兵", "count": 0, "samples": [] }
  ],
  "verdict": "dirty",
  "hints": ["检出 1 处连续恒定段（92 个点，2011-01-01 ~ 2011-04-02）。可用 action:'clean', fix:'mask' 处理。"]
}
```

**`clean`**（落 `qc` 产物，`isConcurrencySafe: false`）：

```json
{
  "action": "clean",
  "input": { "form": "path", "path": "/…/flow.csv" },
  "rows": 730,
  "timeRange": { "start": "2010-01-01", "end": "2011-12-31" },
  "interval": "1d",
  "checks": [ … 同 check … ],
  "fix": "mask",
  "summary": { "rowsIn": 730, "rowsOut": 730, "masked": 92, "interpolated": 0, "missingBefore": 3, "missingAfter": 95 },
  "upstream": { "cleaner": null, "method": null, "volumeBefore": null, "volumeAfter": null, "volumeFactor": null },
  "artifact": { "class": "qc", "kind": "clean", "artifactId": "camels_us/01013500/qc/clean-1a2b3c4d", "files": ["data.csv", "report.json"] },
  "artifacts": [{ "name": "data.csv", "path": "/…/data.csv", "class": "qc", "kind": "clean", "bytes": 12345, "timeUnit": "1D" }],
  "reused": false,
  "hints": []
}
```

`verdict` 取值：`clean`（无问题）/ `dirty`（有问题但未修）/ `fixed`（已修，仅 `clean` 有）。

### 2.3 检测项定义

| id | 名称 | 判定 | 默认阈值 | 可关 |
|---|---|---|---|---|
| `missing` | 缺测段 | 连续 `NaN` 长度 ≥ `maxMissingRun` | 3 | ✅ |
| `constant` | 连续恒定段 | 连续相同值长度 ≥ `constantRun`（**含** `0` 与哨兵值；CAMELS 的 92 天填充就落在这里） | 10 | ✅ |
| `spike` | 尖峰 | 中心滚动中位数窗 `window=11`：`|x − med| > spikeSigma × 1.4826 × MAD` | 6σ | ✅ |
| `sentinel` | 缺测哨兵 | 值 ∈ `{-999, -9999, -32768, 9999, 99999}` 或 `x ≤ -9000` | — | ✅ |
| `range` | 值域越界 | `x < 0`（除非 `allowNegative`）或 `x < minValue` 或 `x > maxValue` | — | ✅ |
| `time` | 时间轴异常 | 重复时间戳 / 时间倒退 / 相邻间隔 > `maxGapSteps × 中位间隔` | 3× | ✅ |

判定必须**确定性**：同样的输入 + 同样的参数 → 同样的 issue 集合（不引入随机数、不依赖时钟）。

### 2.4 修复档

| `fix` | 动作 | 落产物 | 说明 |
|---|---|---|---|
| `none` | 只报告 | 否（`check` 唯一合法值） | — |
| `mask` | 把 `spike`/`sentinel`/`range` 命中的点置 `NaN`；`constant`/`missing`/`time` **不改值**（改了就是伪造数据） | ✅ | `clean` 默认档 |
| `interpolate` | 先 `mask`，再对长度 ≤ `maxInterpolateSteps` 的缺测段做**时间线性插值**；更长的保留 NaN + warning | ✅ | 必须显式选，不默认开 |
| `smooth` | 先 `mask`（+ 可选 `interpolate`），再调上游 `StreamflowCleaner.anomaly_process([smoothMethod])` | ✅ | 需 `smoothMethod`；白名单与黑名单见下 |

`smoothMethod` 白名单（实测可跑且量纲一致）：`moving_average` · `kalman` · `moving_average_diff` · `robfit` · `lowpass` · `FFT` · `EMA`。

黑名单（`INVALID_INPUT` + 具体原因，不允许"试着跑跑看"）：

| method | 拒绝原因 |
|---|---|
| `ewma` | 上游 0.3.0 调用签名不匹配，必抛 `TypeError` |
| `rolling_mean` | 实测输出量级错误（`sum` 从 91 变 18.5、出现 `-68.9`） |
| `wavelet` | 输出是 CWT 幅值，与流量不同量纲 |

`smooth` 的前置条件：时间轴必须**等间隔**（上游的滚动/滤波都假设等步长）。不等间隔 → `INVALID_INPUT` + hint「先用 fix:'interpolate' 或自行重采样」。

### 2.5 产物

| 项 | 值 |
|---|---|
| 产物类 | `qc`（新增，见 specs/03 §2.8：`{ mirror:false, ttlDays:90, keepPerKey:5 }`） |
| 槽位 | `<artifactsDir>/<dataset|_local>/<basin|_multi>/qc/clean-<key8>/` |
| `kind` | `clean`（`check` 不落产物，无 kind） |
| 文件 | `data.csv`（两列 `time,value`，缺测写空单元格）+ `report.json` + `meta.json`（产物库通用） |

`report.json` 字段（机读，供后续工具/人查）：

```json
{
  "schemaVersion": 1,
  "action": "clean",
  "fix": "smooth",
  "smoothMethod": "moving_average",
  "input": { "form": "dataset", "dataset": "camels_us", "basinId": "01013500", "variable": "streamflow", "unit": "m^3/s" },
  "parameters": { "spikeSigma": 6, "constantRun": 10, "maxMissingRun": 3, "maxGapSteps": 3, "allowNegative": false, "minValue": null, "maxValue": null, "maxInterpolateSteps": 3 },
  "checks": [ { "id": "constant", "count": 1, "issues": [ { "start": "…", "end": "…", "length": 92 } ] } ],
  "summary": { "rowsIn": 730, "rowsOut": 730, "masked": 92, "interpolated": 0, "missingBefore": 3, "missingAfter": 95 },
  "upstream": { "cleaner": "StreamflowCleaner", "method": "moving_average", "volumeBefore": 12345.6, "volumeAfter": 11890.2, "volumeFactor": 1.0383 },
  "sourcePath": "/abs/original/path-or-null",
  "createdAt": "2026-12-02T00:00:00.000Z"
}
```

`issues` 每条最多记 200 项（超出的只计数并在 `truncated:true` 声明），避免 10 万点尖峰把报告撑爆。

### 2.6 与 `hydro_inspect` 的分工

- `inspect`：面向"这份数据能用吗"——行数/步长/时间范围/列类型/缺测率/极端值提示，**永不改数据**，不落产物。
- `qc`：面向"哪些点有问题、按什么策略处理"——逐条 issue、可修复、有产物。
- 文档与工具描述里必须写明这条分工，避免模型用 `inspect` 找问题再自己写修复（`docs/TOOLS-DATA.md` §5）。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `input` 三形态**三选一**：`path` / `inline` / `dataset`。0 个或 ≥2 个 → `INVALID_INPUT`（与 4 个消费工具同一判定） |
| R2 | `checks` 未知项 / 空数组 → `INVALID_INPUT`，列出 `missing, constant, spike, sentinel, range, time` |
| R3 | `fix` 与 `action` 必须自洽：`check` 只接受 `none`；`clean` 接受 `mask`/`interpolate`/`smooth`。违反 → `INVALID_INPUT` |
| R4 | `fix='smooth'` 缺 `smoothMethod` → `INVALID_INPUT`；黑名单方法 → `INVALID_INPUT` 并给出该方法的拒绝原因（§2.4 表） |
| R5 | **原文件只读**：`clean` 只往产物库写；任何分支都不得 `writeFile` 到 `input.path`（真机用例会比对 mtime + 内容哈希） |
| R6 | `clean` 必须落 `qc` 产物，且 `data.csv` 能被其它工具直接消费（两列 `time,value`，返回体给可用 path） |
| R7 | `verdict` 与 `fix` 必须自洽：`check` 无 issue → `clean`；`check` 有 issue → `dirty`；`clean` 成功修复 → `fixed`（即使仍有长缺口留 NaN，也算 `fixed` 并在 `hints` 说明） |
| R8 | 时间轴必须可解析：ISO 日期/时间（与 inspect 一致），10/13 位 epoch 支持；解析失败 → `DATA_PARSING_FAILED` 并指出前几个坏值 |
| R9 | 单位：`input.unit` 只是**声明**；`dataset` 形态与登记表不符 → `UNIT_MISMATCH`（沿用 specs/12 R25）。qc 不做任何单位换算 |
| R10 | 规模守卫：行数 > `5_000_000` → `INVALID_INPUT`（写死常量，不新增配置项），hint 建议先 `timeRange` 裁剪 |
| R11 | `smooth` 要求等间隔时间轴；不等间隔 → `INVALID_INPUT`（§2.4 末） |
| R12 | **并发安全**：`check` → `true`；`clean` → `false`（写产物） |
| R13 | 复用：`clean` 的 content-key 含（输入指纹、`checks`、`fix`、`smoothMethod`、全部阈值、`timeRange`）；同参数命中 → `reused:true` 不跑 Python。`check` 无产物、无复用 |
| R14 | **上游平滑必须如实报告缩放**：`volumeBefore/volumeAfter/volumeFactor` 必须来自真机计算结果；`volumeFactor` 不得写死 1。上游把原始缺测位置恢复成 NaN 会导致 `volumeAfter < volumeBefore`，这一丢量必须出现在 `report.json` 与 `warnings` 里 |
| R15 | 全缺测输入：`check` 正常给 `missing` issue（不报错）；`clean` 允许执行，但 `warnings` 必须写明"输入全部缺测，修复后仍为空"，且不得落一个 0 行产物而不提示 |
| R16 | 报告不得泄漏上游内部实现名（如 `_load_attr_dataset`、`MultiDatasetReader`）；`upstream.cleaner` / `method` 是**公开 API 名**，允许出现 |

## 4. 错误与 hints

| 场景 | code | hints |
|---|---|---|
| 输入形态冲突/缺失 | `INVALID_INPUT` | 「input 必须是 path / inline / dataset 之一」 |
| `checks` 未知 | `INVALID_INPUT` | 「未知检测项 <id>；可用：missing, constant, spike, sentinel, range, time」 |
| `check` 传了修复档 | `INVALID_INPUT` | 「action:'check' 只报告；要修复请用 action:'clean', fix:'mask'」 |
| `smooth` 缺方法 | `INVALID_INPUT` | 「fix:'smooth' 需要 smoothMethod；可用：moving_average, kalman, moving_average_diff, robfit, lowpass, FFT, EMA」 |
| `smooth` 黑名单方法 | `INVALID_INPUT` | 「smoothMethod='ewma' 在 0.3.0 上游不可用（调用签名不匹配）；请用 moving_average 等」 |
| 时间轴不可解析 | `DATA_PARSING_FAILED` | 列出前 3 个坏值与前 3 个可用格式 |
| 不等间隔 + smooth | `INVALID_INPUT` | 「时间轴不等间隔（中位 1d，但存在 7d 间隔），smooth 需要等步长；先用 fix:'interpolate' 或自行重采样」 |
| 行数超限 | `INVALID_INPUT` | 「<N> 行超过上限 5000000；请用 timeRange 裁剪后再质检」 |
| 单位声明不符 | `UNIT_MISMATCH` | 「input.unit 与数据集登记的变量单位不一致…」 |
| 上游平滑失败 | `UPSTREAM_ERROR` | 带 method 与上游异常首行；`retryable:true` |

## 5. 配置与环境

### 5.1 新增/变更配置

| 项 | 变更 |
|---|---|
| 产物类 `qc` | `src/artifacts/classes.js` 新增 `qc: { mirror:false, ttlDays:90, keepPerKey:5 }`；specs/03 §2.8 表同步 |
| `retentionQcDays` | 新增配置项，默认 `90`（与类默认一致，单点可覆盖） |

### 5.2 依赖：锁文件必须加 `pywavelets`

- 原因：`hydrodatasource/cleaner/streamflow_cleaner.py:12` 顶层 `import pywt`。锁文件的瘦身名单把 `pywavelets` 剔了，实测 `import hydrodatasource.cleaner.streamflow_cleaner` 直接 `ModuleNotFoundError`——**整个 `StreamflowCleaner` 不可用**，不是单一方法不可用。
- 决策：`packaging/requirements.lock.txt` 与 `src/env/lock.js` 加入 `pywavelets==1.10.0`（macOS arm64 wheel 4.3 MB，可接受）。
- 备选（未采纳）：自己实现平滑不依赖上游 —— 与"上游已实现的不重写"原则冲突，且 `lowpass`/`FFT`/`robfit` 都要 scipy 细节。

### 5.3 连带缺陷：锁文件变化必须使旧环境失效

**现状缺陷**：`runtime.json` 的指纹只由 `state.packages` / `baseVersion` / `slimEnvironment` 复算（`src/env/provision.js:822-829`），**不含锁文件内容**。加 `pywavelets` 后，老用户的环境不会重建 → `hydro_qc` 一调就 `ENV_NOT_READY`/`UPSTREAM_ERROR`，而 `status` 还报 `ready:true`（又一种假绿）。

**修法**：`computeFingerprint` 的输入增加 `lockDigest = sha256(LOCK_PACKAGES.join('\n')).slice(0,16)`，两侧（写入时与期望时）都用同一函数算。任何锁文件变更 → 指纹不匹配 → 自动重建（与 `slimEnvironment` 变化同等对待）。

**这条规则要写进 specs/04 §3.3，并有 TC-04-35 守护**（改锁文件后 `ensure` 必须重建，不许复用）。

## 6. 验收用例

### 6.1 JS 侧（`test/unit/qc.logic.test.mjs`，注入 fake io + fake python runner）

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-13-01 | 假 Python 返回 1 处 `constant` | `check {input:{path}}` | `verdict:'dirty'`、`checks` 有该条、**0 次 writeFile** |
| TC-13-02 | 假 Python 返回全 0 | `check` | `verdict:'clean'`、无 issue |
| TC-13-03 | — | `check {fix:'mask'}` | `INVALID_INPUT`（R3），不起子进程 |
| TC-13-04 | — | `checks:['spike','nope']` | `INVALID_INPUT` 列出可用项（R2） |
| TC-13-05 | 假 Python 返回 data.csv | `clean {fix:'mask'}` | 落 `qc` 产物、`artifact.class==='qc'`、`verdict:'fixed'` |
| TC-13-06 | 同上，同参数再调 | `clean` | `reused:true`，第二次 0 次 `invoke`（R13） |
| TC-13-07 | `fix:'smooth'` 无 `smoothMethod` | `clean` | `INVALID_INPUT`（R4） |
| TC-13-08 | `smoothMethod:'ewma'` | `clean` | `INVALID_INPUT`，message 含「上游不可用」（R4） |
| TC-13-09 | `smoothMethod:'rolling_mean'` | `clean` | `INVALID_INPUT`，message 含「量级」 |
| TC-13-10 | `smoothMethod:'wavelet'` | `clean` | `INVALID_INPUT`，message 含「量纲」 |
| TC-13-11 | 三形态都不给 | `check` | `INVALID_INPUT`（R1） |
| TC-13-12 | `path` + `dataset` 同时给 | `check` | `INVALID_INPUT`（R1） |
| TC-13-13 | dataset 形态，登记单位 mm/d，`input.unit:'mm/h'` | `check` | `UNIT_MISMATCH`，不起子进程（R9） |
| TC-13-14 | 500 万零 1 行（假 stat/headers） | `check` | 不起子进程，`INVALID_INPUT` 带行数上限（R10） |
| TC-13-15 | 假 Python 返回 `volumeFactor:1.0383` | `clean {fix:'smooth'}` | 返回体与 report 都有该值，且 `warnings` 含「总量已缩放」（R14） |
| TC-13-16 | 假 Python 报时间轴不可解析 | `check` | `DATA_PARSING_FAILED`（R8），不是 INTERNAL |
| TC-13-17 | 假 Python 返回 `missingPct:100` | `check` / `clean` | `check` 正常 `dirty`；`clean` 带「全部缺测」warning（R15） |
| TC-13-18 | 并发标记 | — | `check` → true；`clean` → false（R12） |
| TC-13-19 | 每种 action 的真实逻辑输出 | schema | 喂 `createQcToolDefinition().output.schema` 全部通过（含 `upstream` 全 null 的 check 分支） |
| TC-13-20 | 真实定义 | DSL | `assertDshParameterMap` / `assertDshSchema` 通过；并登记进 `test/tool-schema-dsl.test.mjs` 的 `DEFINITION_FACTORIES` |

### 6.2 Python 侧（`test/python/test_qc.py`，注入假 cleaner，不依赖 scipy/pywt）

| ID | 动作 | 期望 |
|---|---|---|
| TC-13-21 | `detect()` 喂含 10 点缺测 + 92 点常数 + 1 个 `-999` 的数组 | 三类 issue 各 1 条，条数与起止正确 |
| TC-13-22 | `spike` 检测：一个 `+40` 尖峰 | 命中 1 处；把阈值调到 20σ → 不命中 |
| TC-13-23 | `time` 检测：重复时间戳 + 7 天断档 | 各 1 条 |
| TC-13-24 | `mask` 修复 | 命中点变空单元格；`summary.masked` 等于命中数 |
| TC-13-25 | `interpolate` 修复 + 长缺口 | 短缺口被线性补齐、长缺口保留空并 warning |
| TC-13-26 | `smooth` 走假 cleaner | 断言调用参数（method 名、列改名 `TM`/`INQ`）、`volumeFactor` 回填 |
| TC-13-27 | 原文件只读 | 跑完 `clean` 后源文件字节与 mtime 不变 |
| TC-13-28 | 报告截断 | 5000 个尖峰 → `issues` 只 200 条 + `truncated:true` |
| TC-13-29 | 不等间隔 + `smooth` | `INVALID_INPUT`（R11） |
| TC-13-30 | 模块卫生 | 顶层不 import numpy/pandas/hydrodatasource（惰性 import），参数校验路径不依赖第三方包 |

### 6.3 真机验收（阶段末 smoke）

| ID | 动作 | 期望 |
|---|---|---|
| TC-13-31 | 真机 `check` 读 CAMELS `01013500` 2010–2011 | 检出 `constant`（92 点，2011-01-01 起）；`verdict:'dirty'` |
| TC-13-32 | 真机 `clean {fix:'mask'}` | 落 `qc` 产物；`masked` 等于命中数；源数据文件 mtime/哈希不变 |
| TC-13-33 | 产物喂 `hydro_inspect` | `rows` 一致、`missingPct` 上升、能被读取（可信根已覆盖 artifactsDir） |
| TC-13-34 | 真机 `clean {fix:'smooth', smoothMethod:'moving_average'}` | 成功；`volumeFactor` 有真实值；`report.json` 里五项 upstream 齐全 |
| TC-13-35 | 真机 `ensure` 在锁文件变更后 | 自动重建（R 见 §5.3），不是复用旧环境 |

## 7. 未决问题

- **Q1（已决定）**：`smooth` 只放 7 个实测可跑且量纲一致的方法；`ewma`/`rolling_mean`/`wavelet` 进黑名单并给出原文原因。若上游修复 `ewma` 签名，再改白名单。
- **Q2（暂缓）**：`WaterlevelCleaner` 的两个方法实测对真实量级尖峰无动作（默认阈值过宽）。等有真实水位数据、确认合理阈值后再考虑暴露成 `smoothMethod:'moving_grad'`。
- **Q3（待定）**：`qc` 产物是否也需要 `mirror:true`？目前决定 `false`（数据文件可能很大，且产物库有 90 天保留），若用户抱怨找不到文件再改。
- **Q4（待定）**：`interpolate` 用 `method='time'`（按时间线性）还是按步数线性？两者在等间隔时等价，首版用 `time`。
- **Q5（记录）**：是否要把 `RainfallCleaner` 那套年鉴清洗单独做成面向国内数据的工具（依赖 ERA5、站点表、`kexin.csv` 中间产物、且会改源文件）——不属于本阶段，需要单独的 spec 与数据约定。