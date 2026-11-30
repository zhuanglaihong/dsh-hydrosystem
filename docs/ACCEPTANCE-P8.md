# P8 验收证据（数据层：hydro_dataset / hydro_catalog / hydro_series）

这份文件回答一个问题：**P8 的测试结果在哪里、每一条证明了什么、怎么自己复现。**

时间：2026-11-30。代码版本：`225f00d`。

---

## 0. 一句话结论

- 自动化测试 `867` 项全绿（JS）+ 6 个 Python 套件全 OK（244 例，含 25 例因缺 numpy/pandas 在系统 Python 3.9 下跳过）。
- 真机端到端：8 个工具在真实 DSH 里注册成功并逐个调用通过，产物落在 `~/.dsh/hydrosystem/artifacts/`，可直接打开。
- 未验证：真实公开数据集下载（CAMELS-US ≈2 GB、Caravan ≈400 MB），按约定需要你点头后才下。

---

## 1. 证据清单：文件在哪

| 证据 | 路径 | 说明 |
| --- | --- | --- |
| JS 全量测试日志 | `.live-check/logs/npm-test.log` | 867 tests / 867 pass / 0 fail，30.3 秒 |
| Python 六套件日志 | `.live-check/logs/python-tests.log` | convert 39 / dataset_download 11 / dataset_ops 31 / diagnose 63 / inspect 66 / plot 34 |
| 端到端冒烟日志 | `.live-check/logs/smoke-p8-3.log` | 8 个工具真调用链，末行 `RESULT=OK` |
| 真机产物库（全局） | `~/.dsh/hydrosystem/artifacts/` | 8 个产物：图 2 张、时序 5 份、换算 1 份 |
| 真机产物镜像（工作区） | `.dsh-hydrosystem/plot/` | 图类产物的可直接打开副本 |
| 数据集登记表 | `~/.dsh/hydrosystem/registry/datasets/live-basin.json` | 登记内容：kind / reader / path / timeUnits / variables / basinCount / timeRange |
| 运行时状态 | `~/.dsh/data/hydrosystem/runtime.json` | 解释器路径、版本、已装包清单 |
| 环境就绪进度 | `~/.dsh/data/hydrosystem/provision-progress.json` | 安装阶段与百分比（装完是 `done/100`） |
| 测试用数据集本体 | `.live-check/live-basin/` | 2 流域 × 180 天自制数据（可删） |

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

1. **公开数据集未真下载。** CAMELS-US ≈2 GB、Caravan ≈400 MB。下载流程的代码与授权门禁（`confirm:true` 才下）已实现并有单测，但没有真跑过网络下载。
2. **图内文字未肉眼确认。** 当前模型没有图像输入能力，画图工具也读不了图；只能确认「无字体缺失 warning、`chineseFont:true`、1350×675 / 75,500 bytes」。
3. **`hydro_series` 的宽表产物不能直接喂 diagnose。** 两流域以上的宽表有重复时间戳，diagnose 会明确报错（不是静默错算）。单流域请用 `{dataset, basinId, variable}` 形态，文档已写明。
4. **dataset 形态不支持 `label`。** 想改图例名只能用文件路径形态。
5. **未做的工具**：`hydro_qc`（清洗）、`hydro_events`（洪水事件）、`hydromodel`（率定）、`torchhydro`（LSTM）。