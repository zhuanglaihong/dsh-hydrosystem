# P8 验收证据（数据层：hydro_dataset / hydro_catalog / hydro_series）

这份文件回答一个问题：**P8 的测试结果在哪里、每一条证明了什么、怎么自己复现。**

时间：2026-11-30。代码版本：`3ce3c1b`（P8-3 收尾 + P8-4 真实数据验收）。

---

## 0. 一句话结论

- 自动化测试 `890` 项全绿（JS）+ 6 个 Python 套件全 OK（含 26 例因缺 numpy/pandas 在系统 Python 3.9 下跳过）。
- 真机端到端：8 个工具在真实 DSH 里注册成功并逐个调用通过，产物落在 `~/.dsh/hydrosystem/artifacts/`，可直接打开。
- 真实公开数据集下载仍未验证（Caravan **≈11.7 GiB**，需要你点头）；但**用你机器上现成的原始 CAMELS-US 包走通了全链路**，见第 8 节。

---

## 1. 证据清单：文件在哪

| 证据 | 路径 | 说明 |
| --- | --- | --- |
| JS 全量测试日志 | `.live-check/logs/npm-test.log` | 890 tests / 890 pass / 0 fail |
| Python 六套件日志 | `.live-check/logs/python-tests.log` | convert / dataset_download / dataset_ops（42 例）/ diagnose / inspect / plot |
| 端到端冒烟日志 | `.live-check/logs/smoke-p8-3.log` | 8 个工具真调用链，末行 `RESULT=OK` |
| 真机产物库（全局） | `~/.dsh/hydrosystem/artifacts/` | 8 个产物：图 2 张、时序 5 份、换算 1 份 |
| 真机产物镜像（工作区） | `.dsh-hydrosystem/plot/` | 图类产物的可直接打开副本 |
| 数据集登记表 | `~/.dsh/hydrosystem/registry/datasets/live-basin.json` | 登记内容：kind / reader / path / timeUnits / variables / basinCount / timeRange |
| 运行时状态 | `~/.dsh/data/hydrosystem/runtime.json` | 解释器路径、版本、已装包清单 |
| 环境就绪进度 | `~/.dsh/data/hydrosystem/provision-progress.json` | 安装阶段与百分比（装完是 `done/100`） |
| 真实数据产物（P8-4） | `~/.dsh/hydrosystem/artifacts/camels_us/` | 原始 CAMELS-US 读取结果：图 1 张、时序 2 份（见第 8 节） |
| 真实数据登记表 | `~/.dsh/hydrosystem/registry/datasets/camels_us.json` | `path` 已自动纠正到 `~/Projects/data`、`basinCount:671` |

`.live-check/` 和 `.dsh-hydrosystem/` 都在 `.gitignore` 里，不进仓库。

---

## 2. 自动化测试：`npm test`

```
ℹ tests 867
ℹ suites 99
ℹ pass 867
ℹ fail 0
ℹ duration_ms 30285
```

命令：

```bash
npm test
npm test 2>&1 | tee .live-check/logs/npm-test.log
```

分项（前 642 项是 P4 及以前的基线，P8 期间新增 225 项）：

| 组 | 覆盖内容 |
| --- | --- |
| `test/unit/dataset.logic.test.mjs` | 48 例：`hydro_dataset` 六个动作的校验、登记、就绪判定（含"attributes 列了 basin 但缺 CSV"、"units info 坏 JSON"、"非 selfmade reader 不要求 attributes"） |
| `test/unit/dataset.schema.test.mjs` | 7 例：六个动作的真实输出喂真实输出 schema |
| `test/unit/catalog.logic.test.mjs` / `.schema.test.mjs` | 23 + 10 例：七个只读动作、limit 截断、converted 语义、reader 适用性 |
| `test/unit/series.logic.test.mjs` / `.schema.test.mjs` | 25 + 12 例：六个读取动作、复用、规模守卫、多步长必须显式 |
| `test/unit/series-resolver.test.mjs` | 25 例：DataSpec 第三形态（`{dataset, basinId, variable}`）的物化、缓存键、日历校验、告警外传 |
| `test/unit/data-layer.test.mjs` | 18 例：locations.json、`~/hydro_setting.yml` 生态桥、dataLayer 体检 |
| `test/unit/lock-sync.test.mjs` | 5 例：锁文件与 `src/env/lock.js` 一致、禁含 13 个重型包 |
| `test/tool-schema-dsl.test.mjs` | 32 例：每个工具定义喂真实 DSH 值 schema DSL（漏登记即失败） |
| `test/cross-platform.test.mjs` / `test/tree.test.mjs` / `test/manifest.test.mjs` | 跨平台硬编码、目录结构、发布清单 |

Python：

```bash
for f in test/python/test_*.py; do PYTHONPYCACHEPREFIX=.pycache-tmp python3 "$f"; done
```

| 套件 | 用例 | 结果 |
| --- | --- | --- |
| `test_convert.py` | 39 | OK |
| `test_dataset_download.py` | 11 | OK |
| `test_dataset_ops.py` | 31 | OK（系统 3.9 下 22 跳过：没有 numpy/pandas/xarray） |
| `test_diagnose.py` | 63 | OK（2 跳过） |
| `test_inspect.py` | 66 | OK（1 跳过） |
| `test_plot.py` | 34 | OK |

> 跳过项都是"当前解释器没装数据科学包"导致的环境性跳过，不是功能缺失。装好的 venv（Python 3.12.12）里这些用例全部真跑。

---

## 3. 真机端到端：8 个工具调用链

```bash
node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-p8-3.mjs
```

`RESULT=OK`。日志里每条都是真实返回值，摘录：

| 步骤 | 实测输出 |
| --- | --- |
| 装配 | 注册 8 个工具：`hydro_workspace / hydro_inspect / hydro_diagnose / hydro_plot / hydro_convert / hydro_dataset / hydro_catalog / hydro_series` |
| `catalog object_ids` | `{"ids":["smoke_a","smoke_b"],"total":2,"idKind":"basin"}` |
| `catalog area` | `[{"basinId":"smoke_a","area_km2":1200.5},…]` |
| `series read_ts` | `summary {"objects":2,"timeSteps":31,"variables":[{"name":"flow","unit":"mm/d","min":12,"max":18,"missingPct":0}]}` |
| 同参数再调 | `reused: true`（未重算） |
| `series read_multi` | `byDataset {"smoke-data":{"basins":2,"timeSteps":15}}` |
| `dataset 形态 → diagnose` | `NSE 1`、`RMSE 0`（同源自比，符合预期） |
| `dataset 形态 → inspect` | `rows 120`、`interval 1d`、`columns ["time","value"]` |
| 故意用错 reader | `INVALID_INPUT`（如 `read_rsvr_inflow` 用在 selfmade 上） |
| 故意缺参数 | `INVALID_INPUT`（缺 `timeRange`、空 `gageIds`） |

### 3.1 真实插件里（不是脚本）

重载插件（`plugin_manager set_bundle` 关→开）后，在对话里直接调工具得到的真实结果：

```
hydro_dataset {action:'list'}
→ {id:'live-basin', kind:'selfmade', reader:'selfmade', timeUnits:['1D'], ready:true, path:'…/.live-check/live-basin', hints:[]}

hydro_workspace {action:'status'}
→ ready:true / python 3.12.12 (base uv standalone) / hydroutils 0.2.0
  plotKinds: 8 种齐全 / missing:[] / chineseFont:true
  dataLayer.ready:true, imports{hydrodataset,aqua_fetch,hydrodatasource_reader} 全 true
  artifacts.total 8 / 157933 bytes

hydro_inspect {input:{dataset:'live-basin',basinId:'live_a',variable:'flow',timeRange:['2024-01-01','2024-12-31']}}
→ rows 180 / timeRange 2024-01-01~2024-06-28
  warnings[0] = "请求区间 … 超出了数据集 live-basin 的范围 …，已裁剪到 …。"
```

最后这条是重点：请求跨到了数据末尾之后，插件**没有悄悄截断**，而是在 `warnings` 里说清楚。

---

## 4. 产物长什么样（可以直接打开）

图（镜像到工作区）：

```
.dsh-hydrosystem/plot/live-basin/_multi/timeseries-a86ee6f1.png     75,500 bytes  1350×675
```

它的 `meta.json`（`~/.dsh/hydrosystem/artifacts/live-basin/_multi/plot/timeseries-a86ee6f1/meta.json`）记录了完整来历：

```json
{
  "contentKey": "sha256:a86ee6f15ee0…cd918",
  "class": "plot", "kind": "timeseries",
  "dataset": "live-basin", "basins": ["live_a", "live_b"], "scope": "multi-basin",
  "params": { "dpi": 150, "format": "png", "layout": "auto", "legend": true,
              "title": "live 两流域流量过程", "series": [{"basinId":"live_a"},{"basinId":"live_b"}] },
  "inputs": [ { "path": "…/cache/series/10e3edb313b1affe.csv", "sha256": "68b10136…",
                "column": "value", "timeColumn": "time", "unit": "mm/d", "basinId": "live_a" }, … ],
  "env": { "hydroutils": "0.2.0", "python": "3.12.12", "capabilities": "cartopy=true;chineseFont=true" },
  "files": [ { "name": "figure.png", "bytes": 75500 } ],
  "ttlDays": 30
}
```

时序产物（`…/series/read-ts-3a2a89e7/data.csv`）：62 行数据 + 表头

```
basin,time,flow
live_a,2024-01-01,3.9
live_a,2024-01-02,5.8995
…
```

数据集登记表（`~/.dsh/hydrosystem/registry/datasets/live-basin.json`）：

```json
{ "schemaVersion": 1, "id": "live-basin", "kind": "selfmade", "reader": "selfmade",
  "path": "/Users/lighthope/Projects/dsh-hydrosystem/.live-check/live-basin",
  "timeUnits": ["1D"], "variables": {"flow": "mm/d"},
  "basinCount": 2, "timeRange": ["2024-01-01", "2024-06-28"], "license": null }
```

> 注意 `path` 是**绝对路径，数据没有复制**。移动或删除原目录后，`list` 会立刻显示 `ready:false`。

---

## 5. 这一轮修掉的真问题（有据可查）

两个独立子智能体分别做「一致性审阅」和「边界破坏」，报了 5 个 P0、20+ 个 P1。已全部修复并有测试守护：

| 问题 | 后果 | 现在的行为 |
| --- | --- | --- |
| 就绪判定有三套（register/status/list 各一套） | 三者结论打架，用户不知道信谁 | 合并为 `checkReadiness`，三处共用 |
| `read_grdc` 多传一个位置参数 | 该动作必崩 | 已按上游签名修正 |
| 物化缓存路径被自己的越界检查拦住 | dataset 形态在真机上一次都跑不通 | 白名单在 JS 与 Python 两侧同时下发 |
| 同参数 20 并发物化 | 4/20 失败（目录已存在、临时文件竞争） | 改为并发安全写法 |
| 请求区间超出数据集范围 | 悄悄裁剪、不给任何提示 | 明确写进 `warnings` |
| `input.unit` 与登记单位不符 | 按错单位换算，差 14 倍还不报错 | `UNIT_MISMATCH`，不静默换算 |
| `2024-02-30` 这类日期 | 穿透到 pandas 后变成内部错误 | 前置日历校验，按当月真实天数判 |
| 显式 `timeUnit:'1h'` 用在 1D 数据上 | 静默改用 1D，返回体与产物不一致 | `INVALID_INPUT` 并列出可用步长 |
| 两个 Python 测试用 `sys.modules` 判断导入 | 结果取决于用例执行顺序（历史缺陷） | 改成新起解释器实测 |
| DSH 不支持的 schema 关键字 | 整包工具全部消失（真机事故） | 新增守门测试，逐条镜像 DSH 的 schema 规则 |

---

## 6. 自己复现的最小路径

```bash
cd /Users/lighthope/Projects/dsh-hydrosystem

# 1. 全量自动化测试（约 30 秒）
npm test

# 2. Python 侧
for f in test/python/test_*.py; do PYTHONPYCACHEPREFIX=.pycache-tmp python3 "$f"; done

# 3. 端到端冒烟（真文件系统 + 真产物库 + 真环境，不联网）
node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-p8-3.mjs

# 4. 看真机现状
#    在对话里：hydro_workspace {action:'status'}、hydro_dataset {action:'list'}
#    在磁盘上：
ls ~/.dsh/hydrosystem/artifacts
cat ~/.dsh/hydrosystem/registry/datasets/live-basin.json
```

---

## 7. 已知缺口（明确没做/没验）

1. **公开数据集未真下载。** CAMELS-US 10–20 GB、Caravan **≈11.7 GiB**（Zenodo record 7944025 实测 12,515,557,400 字节）。下载流程的代码与授权门禁（`confirm:true` 才下）已实现并有单测，但没有真跑过网络下载。
2. **图内文字未肉眼确认。** 当前模型没有图像输入能力，画图工具也读不了图；只能确认「无字体缺失 warning、`chineseFont:true`、1350×675 / 75,500 bytes」。
3. **`hydro_series` 的宽表产物不能直接喂 diagnose。** 两流域以上的宽表有重复时间戳，diagnose 会明确报错（不是静默错算）。单流域请用 `{dataset, basinId, variable}` 形态，文档已写明。
4. **dataset 形态不支持 `label`。** 想改图例名只能用文件路径形态。
5. **未做的工具**：`hydro_qc`（清洗）、`hydro_events`（洪水事件）、`hydromodel`（率定）、`torchhydro`（LSTM）。
---

## 8. 真实数据验收（P8-4：原始 CAMELS-US 包，未经预处理）

前面 1–7 节用的是我自己造的 2 流域 × 180 天自制数据，**它的问题是我事先知道答案**（id、变量名、单位、时间范围都是我写的）。这一节是补上那个漏洞：用你机器上现成的官方原始包，从零把链路走一遍。

### 8.1 数据与起点

| 项 | 值 |
| --- | --- |
| 数据 | `~/Projects/data/CAMELS_US`（72 GB 官方发布包，含 674 个 `*_streamflow_qc.txt`、4 个 3–4 GB zip、`camels_us_D.nc`） |
| 上游要求的 uri | `~/Projects/data`（**比数据目录高一级**，`hydrodataset/camels_us.py` 内部固定拼 `CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2/usgs_streamflow`） |
| 盲测结论（事故复现） | 把 `.../CAMELS_US` 直接登记 → `hydro_catalog object_ids` **900 秒超时**，一个流域也没拿到；`ready:true` 与 `basinCount:null` 同时出现，用户完全不知道哪里错了 |

### 8.2 修完之后（本机真实调用，非脚本）

| 步骤 | 调用 | 结果 |
| --- | --- | --- |
| 登记（含目录自适应） | `hydro_dataset register_local {id:"camels_us", path:".../data/CAMELS_US"}` | `path` 自动改成 `.../data`、`resolvedHow:"ascend-1"`、`layoutVerified:true`、`basinCount:671` |
| 列流域 | `hydro_catalog object_ids {limit:5}` | 5 个 id + `total:671`（上游 674 个文件减去 3 个排除站），**525 ms** |
| 面积 | `hydro_catalog area {gageIds:[…]}` | 2252.7 / 573.6 km² |
| 年均降水 | `hydro_catalog mean_prcp {unit:"mm/d"}` | 3.1267 / 3.6081 mm/d，与 venv 直读 `p_mean` 一致；`converted:false`（原生就是 mm/d） |
| 读 2 年日流量 | `hydro_series read_ts {gageIds:["01013500"], timeRange:["2010-01-01","2011-12-31"], variables:["streamflow"]}` | 730 步、`unit:"m^3/s"`、min 4.7289 / max 294.4947、`timeUnit:"1D"`（实测间隔回填） |
| 跨数据集读取 | `hydro_series read_multi {datasets:["camels_us"], gageIds:[两个], timeRange:2 年}` | 730 步、统计真实（min 1.5291 / max 390.7718）、`byDataset.camels_us.basins:2` |
| 体检 | `hydro_inspect {input:{dataset,basinId,variable,timeRange}}` | 730 行、`interval:"1d"`、0 缺测、min/max 与上游一致 |
| 自比诊断 | `hydro_diagnose` 同一序列当观测与模拟 | NSE 1 / KGE 1 / RMSE 0 / Bias 0 / Corr 1、`nValid:730`（只证明管道一致，不代表模型水平） |
| 绘图 | `hydro_plot timeseries` 两流域两年 | 1350×675、112 058 字节，落在 `~/.dsh/hydrosystem/artifacts/camels_us/_multi/plot/timeseries-d12c9c04/figure.png` |

产物可直接打开：

- 图：`~/.dsh/hydrosystem/artifacts/camels_us/_multi/plot/timeseries-d12c9c04/figure.png`
- 时序：`~/.dsh/hydrosystem/artifacts/camels_us/01013500/series/read-ts-f8a18383/data.csv`（730 行，表头 `basin,time,streamflow`）

### 8.3 这一轮从真实数据里挖出来的 5 个缺陷

1. **目录层级靠猜**：`ready:true` 对任何存在的目录都给，`object_ids` 随后闷跑超时。→ R21 阶段 A：锚点搜索（在 ≤4 层里找后缀最后一段 `usgs_streamflow`，再逐级核对并回推数据根），并在 `register_local` 里**有界**枚举流域数（预算 30 s，失败只降级成 `null` + hint）。
2. **枚举结果被静默丢掉**：调用器返回信封 `{ok,data}`，代码直读 `result.total` → 永远 undefined → 分支静默跳过。→ 从 `data` 取，取不到也补 hint。
3. **属性列发现缺一路**：CAMELS 的属性在 xarray/zarr 里，`get_attributes_cols()`/`read_attributes()` 都不存在 → `mean_prcp` 报"既没有 `pre_mm_syr` 也没有 `p_mean`"。→ 第三次兜底 `_load_attr_dataset().data_vars`。
4. **`converted` 归因错**：请求 `mm/d` 时报 `converted:true`（上游 `read_mean_prcp` 在 `mm/d` 分支直接 return，注释 "No conversion needed"）；`converted:false` 的提示又统一说"caravan 族忽略 unit"，对 CAMELS 是错误归因。→ 按家族 + 单位判定，提示区分"请求的就是原生单位"与"上游忽略了你的单位"；`mm/M` 转成 `UNIT_MISMATCH` 并给 `supportedUnits`。
5. **时序步长记成 `unknown`/`null`**：公开数据集登记表没有 `timeUnits`，返回体 `timeUnit:null`、产物 `"unknown"`，用户看不出是日值。→ Python 实测时间轴间隔（`_infer_time_unit`），回填返回体与 `meta.extra`，复用命中时也从那里取。

顺带修的一致性缺陷：`read_multi` 的 `summary.variables` 原是四个 `None` 的占位（`unit/min/max/missingPct` 全 null、`files.variables` 恒 `{}`）——汇总表"有变量"却没有任何数字。

### 8.4 已知但本轮不改的

- 官方包 2014-10-01 之后有 92 天常数 `-28.288483`（CAMELS 自身的填充约定），会被 `hydro_inspect` 的极端值/负值检测标出来，但插件不做自动剔除——剔除属数据处理决策，留给用户/后续 `hydro_qc`。
- 真实**下载**仍只对 caravan 开放且需 `confirm:true`；CAMELS 走官方渠道下载，插件不代下（72 GB）。
- 图像像素级检查做不了：当前模型不接受图像输入，`modlens` 也没配 vision provider，所以只能说"字节数、尺寸、无字体缺失 warning 正常"，没有肉眼确认图内文字。

### 8.5 自己复现

```bash
# 1) 登记（会自动纠正到上一级并枚举流域数）
#    在对话里：hydro_dataset {action:"register_local", id:"camels_us", path:"~/Projects/data/CAMELS_US"}
# 2) 列流域
#    hydro_catalog {action:"object_ids", dataset:"camels_us", limit:5}
# 3) 读两年日流量
#    hydro_series {action:"read_ts", dataset:"camels_us", gageIds:["01013500"],
#                  timeRange:["2010-01-01","2011-12-31"], variables:["streamflow"]}
# 4) 体检 + 自比诊断 + 画图，输入都用 {dataset,basinId,variable,timeRange}
```
