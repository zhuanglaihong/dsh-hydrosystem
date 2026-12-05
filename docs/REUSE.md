# 产物复用规则

插件把每次计算的输入与输出一起存进**产物库**（`~/.dsh/hydrosystem/artifacts/`）。
下次遇到「同样的输入」，直接返回上次的结果，不再重算——这就是复用。

这份文档说明「同样的输入」到底怎么判定，因为这是唯一会让用户困惑的地方：
**改了东西却复用了旧结果**（静默错）比**没复用**（慢一点）严重得多。

---

## 1. 一句话规则

> 复用键 = sha256(工具名 + 插件版本 + kind + 归一化参数 + 输入文件指纹 + 环境指纹)

六个部分**任一不同就不复用**。反过来，只要六部分全同，就直接命中。

- **工具名**：`hydro_plot` 与 `hydro_convert` 不会撞键。
- **插件版本**：升级插件后旧产物自动失效（算法可能变了）。
- **kind**：同一个工具的不同用途分开存（例如 `hydro_qc` 的 `check` 与 `clean`、率定的 `gr4j-SCE_UA`）。
- **归一化参数**：见 §2。
- **输入文件指纹**：路径 + 字节数 + mtime（默认策略）或 sha256；内联数组用内容哈希。
- **环境指纹**：hydroutils / Python / 关键依赖版本。**依赖升级 → 旧产物失效**，这是有意的：
  同一个 CSV 在不同版本的 hydroutils 下可能算出不同的 NSE。

## 2. 参数：什么进键，什么不进

**进键**（改了就会重算）：

| 类别 | 例子 |
|---|---|
| 数据相关 | 文件路径、列名、`timeColumn`、单位、`timeRange`、数据集与流域 |
| 算法相关 | 模型、算法、算法参数（`rep`/`ngs`/`kstop`…）、目标函数、预热长度、训练期/测试期 |
| 质检相关 | `checks`、`fix`、`smoothMethod`、所有阈值 |
| 自定义参数范围 | `paramRanges`（逐项进键）、`paramRangeFile` 的**内容哈希** |
| 表现相关 | `title`、`xlabel`、`ylabel`、`label`、`style`、`dpi`、`format`、`layout` |

最后一行容易反直觉：**改标题也会重画**。早期版本把标题当"纯表现字段"剔除，结果
「只改标题再画」命中旧图、`reused: true`、新标题被静默吞掉。像素变了就是新产物。

**不进键**（只控制本次行为）：

| 字段 | 作用 |
|---|---|
| `reuse: false` | 本次不查已有产物（但仍然写入新产物） |
| `force: true` | 忽略命中、强制重算，并替换同键的旧产物 |
| `dataset` | 决定产物归属目录，不参与哈希（数据集已由输入指纹体现） |

## 3. 七类产物的键与保留策略

| 产物类 | 谁产生 | 保留策略 | 说明 |
|---|---|---|---|
| `plot` | `hydro_plot` | 30 天 / 每键留 2 | 同时镜像一份到会话工作区（`.dsh-hydrosystem/plot/`） |
| `diagnose` | `hydro_diagnose` | 90 天 / 留 5 | 指标表 |
| `convert` | `hydro_convert` | 7 天 / 留 2 | 单位换算后的序列 |
| `series` | `hydro_series` | 30 天 / 留 5 | 切片后的时序 CSV |
| `qc` | `hydro_qc clean` | 90 天 / 留 5 | 修复后的 CSV + 报告 |
| `simulation` | `hydro_simulate` / `hydro_evaluate` | 30 天 / 留 3 | 模拟序列 |
| `calibration` | `hydro_calibrate` | **永不自动删除** | 一次率定十几分钟到几小时，删掉不划算 |

`ttlDays: null` 表示「不按时间清理」，只能显式删。

## 4. 率定复用键的 12 个字段

`hydromodel` 的率定单独用一份显式字段表（而不是把整个请求体塞进去），因为这 12 项
才是真正决定最优参数的东西：

1. `dataset` 数据集 id
2. `basinId` 流域 id
3. `model` 模型（`gr4j` / `xaj` / …）
4. `algorithm` 算法（`SCE_UA` / `GA` / `scipy`）
5. `preset` 率定档位（`fast` / `precise` / `custom`）——`fast` 与 `precise` 的产物
   **互不复用**：否则会拿 30 分钟预算的结果冒充 6 小时预算的结果
6. `algorithmParams` 算法参数（排序后比较；只在 `preset="custom"` 时才有意义）
7. `loss` 目标函数
8. `warmupLength` 预热天数
9. `trainPeriod` 训练期
10. `testPeriod` 测试期
11. `qc` 是否率定前质检
12. `paramRangeFileSha256`（参数范围文件内容哈希）或 `paramRanges`（部分覆盖的逐项值）

另外 `datasetRecordUpdatedAt` 也参与：**数据集被重新登记（例如换了路径/时间范围）后，
旧率定结果不再复用**——同样的流域 id 背后可能是另一份数据。

**为什么不做模糊匹配**：训练期挪一天，最优参数就会变。判断「差不多就复用」会让用户
拿到一份不知道从哪来的参数，静默错。所以策略是：**差一个字段就重算，但要告诉你差在哪。**

## 5. 三种结果，三种提示

| 情况 | 行为 | 返回 |
|---|---|---|
| 完全命中 | 不跑计算 | `reused: true` + 「命中已有率定产物（…），输入完全一致，跳过率定。想强制重算就传 `force: true`。」 |
| 近似但不相等 | **重算** | `reused: false` + 「库里已有一份同流域同模型的率定产物（…），但**目标函数**不同，所以这次重新率定。如果只想用那份结果，直接把它喂给 `hydro_evaluate` 即可。」 |
| 未命中 | 计算 | `reused: false`，无额外提示 |

近似提示会指名具体差异字段（中文名），并按「差异最少」挑最接近的那一份。
它不会把自己刚提交的产物算作"近似"，也不会把「数据集不同」（`meta.params` 里根本不存
dataset，属槽位路径）当差异报出来——这两条都是真机踩过的坑。

## 6. 拿历史结果做后续

```text
hydro_evaluate { fromCalibration: "<...>/calibration/gr4j-sce_ua-2390d0fa/calibration.json" }
```

模型、数据集、流域、测试时段、参数全部从产物里恢复，不需要再报一遍；用户显式给的字段优先。
产物里的 `calibration.json` 是这份契约（`schemaVersion` / `model` / `bestParams` /
`parameterNames` / `warmupWindow` / `metrics` …）。

率定产物目录里同时有 `simulated_series.csv`（`time,simulated,observed`），可以直接喂给
`hydro_plot` 出对比图，不需要重新模拟。

## 7. 管理历史

```text
hydro_workspace { action: "list", dataset: "camels_us", class: "calibration" }   # 浏览
hydro_workspace { action: "list", basin: "02202600" }                            # 按流域找
hydro_workspace { action: "prune", dryRun: true }                                # 预演清理
hydro_workspace { action: "prune" }                                              # 真删过期产物
```

`prune` 只按 §3 的保留策略删。`calibration` 不按时间过期（`ttlDays: null`），但仍受
`keepPerKey: 1` 约束：**同一个复用键的多份只留最新一份**（正常不会出现多份——命中就跳过了；
只有 `force: true` 反复重算才会留下）。要彻底删只能手工删目录。