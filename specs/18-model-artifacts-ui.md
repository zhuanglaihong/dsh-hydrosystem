# 18 — 模型页与产物页：从「看模型」到「一键率定」再到「有条理地找结果」

> 状态：implemented（独立审阅 reviewer-ux18「有条件通过」，6 条 P0 已全部落实，见 §10）
> 阶段：P12（UI 第二、三模块）
> 上游契约：specs/15（hydromodel 四工具）、specs/03（产物库）、specs/17（面板骨架与只读通道）
> 触发：用户 m14393 —— 模型页要「可用模型清单 + 自带结构模块图（右侧，像数据页）+ 选模型/流域/参数开始一次率定（参数多但不能乱）」；
> 产物页要「率定结果产物有条理地组织」。方案先经另一 agent 从用户角度审阅批判，通过后开工，全程不再问用户。

## 0. 设计立场（先讲清楚，审阅时重点批这几条）

1. **面板能「做」确定性计算，不只生成提示词。** 数据页核查已改成确定性程序就地直跑（POST /check，几秒出结果，不开会话，提交 4196d60）。
   率定同样是确定性计算，本方案让它也能在面板里一键启动；与「下载交给会话」不同，因为下载是网络长任务且用户已接受会话形态，
   而率定是用户最想「点一下就算」的核心动作。**长任务的可见/可停/刷新不丢**用「持久化后台任务」解决，而不是重蹈下载任务被否定的覆辙（m14087）。
2. **参数多 ≠ 全部摊开。** 率定有 15–18 个物理参数 + 算法/档位/目标函数/时间窗等。默认路径只露 4 个必填项，其余渐进展开（§3）。
   依据用户 m05322：把「意图」从填空题改成选择题，给默认值，不要求用户先懂每个参数。
3. **同一件事不写两遍。** 模型清单/参数范围/率定校验/产物读取全部复用工具层既有逻辑（handleModelAction / handleCalibrate / run.logic 校验器 / readMeta），
   面板只做「装配 + 显示映射 + 任务编排」。结构图是纯展示常量，不参与任何计算。
4. **诚实。** 结构图标注「概念示意」；进度条标注「预计」；率定发散/环境未就绪/依赖缺失都如实显示，不假绿。

## 1. 模型页（tabCalib，文案已统一为「模型」）

### 1.1 布局：左清单 + 右详情（复用数据页 `.hyd-pane` 两栏）

- 左：模型清单表。列：模型名 / 参数个数 / 一句话简介 / 可率定标记。
  - 数据源：`GET /hydrosystem/api/models` → 静态目录（MODELS 14 个 + ALGORITHMS 3 + LOSSES 6），**不需要 venv**（listAction 是纯函数）。
  - 顶部筛选 chips：全部 / 可率定(10) / 不可率定(4)。不可率定的 4 个灰显并标 excludedReason（无参数表 / 签名不同构 / 输出 m³/s）。
  - 默认选中第一个可率定模型（gr4j 放最前作为「快速上手」推荐，或保持上游顺序 xaj 在前但给 gr4j 一个「推荐新手」徽标——审阅定夺）。
- 右：选中模型的详情 `.hyd-detail`，从上到下：
  1. 标题行：模型名 + 参数个数徽标 + 可率定状态。
  2. **结构模块图**（§1.2）：内联 SVG，概念示意。
  3. 简介 + 适用场景（来自 MODELS.summary，必要时补一句「日/小时步长」「需 basinArea/mainRiverLength」）。
  4. 参数概览：默认只显示「N 个参数，率定用上游默认范围」；点「查看/调整参数范围」才展开参数表（§3.3）。
  5. 主按钮 **「开始率定」** → 打开率定向导（§3）。不可率定模型该按钮禁用并说明原因。

### 1.2 结构模块图（自带、零构建、内联 SVG）

- 每个模型一张概念流程图：方框=模块，箭头=水量传递，标注关键参数（如 GR4J 的 x1/x2/x3/x4）。
- 实现：`client.js` 内 `MODEL_DIAGRAMS` 常量，键为模型 id，值为 SVG 字符串（或 h() 树）。**纯展示，不 fetch、不计算**。
- 覆盖：gr4j（产流库→单位线→汇流库→交换）、xaj/xaj_mz（蒸散发→产流→水源划分→汇流）、hymod（超额降雨→快/慢流-split→汇流）、
  gr1a/gr2m/gr3j/gr5j/gr6j（GR 家族各自结构）、dhf（大伙房分层）。共约 10 张，GR 家族可共用模板换参数标注。
- 诚实边界：图是**概念示意**（帮助理解模型在算什么），不是上游实现的精确映射；图下一行小字「结构示意，非实现细节」。
  不确定的内部结构不画死，宁可画粗一点。审阅重点：图是否准确到「不会误导」即可，不要求论文级精确。
- 无图兜底：某模型暂无图时显示「结构示意即将补充」+ 文字描述，不留空白。

### 1.3 环境/依赖状态条

- 模型页顶部一行：venv 是否就绪 + 率定依赖（hydromodel/numba/spotpy）是否齐全。
- 数据源：快照 env + `GET /hydrosystem/api/model-check`（复用 hydro_model check，起一个探针进程）。
- 依赖缺失时：开始率定按钮禁用，旁边给「缺什么 + 怎么装」（check 的 hints），不偷偷装。

## 2. 率定结果如何回到面板

率定在面板后台任务里跑（§4），完成后 handleCalibrate 已把产物 commit 进产物库（class=calibration，meta.extra.result 含 bestParams/metrics/evaluationBudget）。
任务完成 → 面板刷新快照 → 产物页出现新结果 → 模型页该模型详情可显示「最近一次率定 NSE」。形成闭环。

## 3. 率定向导：参数多但不乱（渐进展开）

弹窗 `.hyd-modal`（复用数据页 DataDialog 形态），分三层，**默认只露第一层**：

### 3.1 第一层 · 必填（始终可见，4 项）
| 字段 | 控件 | 默认/来源 |
|---|---|---|
| 模型 | 只读（从模型页带入）| 当前选中模型 |
| 数据集 | 下拉（已登记且就绪的数据集）| 快照 datasets；只有一个时自动选中 |
| 流域 | 单选下拉 + 「多流域」切换 | 数据集的 object_ids（`GET /api/basins?dataset=`，复用 catalog object_ids）；多流域时多选 |
| 训练期 / 验证期 | 两个日期区间输入 | 给合理默认（如训练 1980–2000、验证 2001–2010），并提示「验证期须晚于训练期、训练≥365天」 |

- 流域下拉数据可能很多（CAMELS 671 个）：用可搜索下拉 + 显示前 N 个 + 搜索框；不一次渲 671 个 option。
- 时间窗默认值要诚实：不知道数据集真实范围时给一个宽默认并提示「按数据实际范围裁剪」，或先读登记 timeRange。审阅定夺默认策略。

### 3.2 第二层 · 常用选项（一个折叠区「常用选项」，默认收起，展开后 3 项）
- 目标函数 loss：选择题 NSE/KGE/LOGNSE/RMSE/MSE/MAE，默认 NSE，每项附一句说明（NSE 拟合洪峰、LOGNSE 拟合枯水…）。
- 率定档位 preset：选择题 快速(fast)/精确(precise)，默认 fast，附「fast 约 X 次评估、precise 约 Y 次」（按模型参数个数现算 R=(2n+1)×ngs）。
- 算法 algorithm：默认 SCE-UA（稳健），GA/scipy 折叠在「更多」里并标依赖（GA 需 deap）。
- 每项旁边显示「默认」徽标，让用户知道不改也行。

### 3.3 第三层 · 高级（折叠区「高级」，默认收起）
- **参数范围调整**：默认整块隐藏，文案「使用上游默认参数范围（推荐）」。点「自定义参数范围」才：
  - `GET /api/model-params?model=`（复用 describe，需 venv）拿该模型参数名+默认[min,max]。
  - 渲染紧凑表格：每行 参数名 / 下限 / 上限（两个数字输入），默认填上游范围。15–18 行用滚动区，不撑爆弹窗。
  - 只有用户改过的参数才进 paramRanges（部分覆盖语义，与工具一致）。
- 预热天数 warmupLength（默认 365）。
- 单位/面积：basinArea（输出 m³/s 时需要）、mainRiverLength（仅 dhf 显示）。按模型/单位条件显示，不相关的不露。
- 并行 parallel（auto/off/整数，多流域时才显示）、force（强制重算）、reuse（命中复用）、qc（率定前质检）。
- 这一层默认全收起，普通用户根本不会碰到。

### 3.4 确认与启动
- 弹窗底部：一句自然语言摘要「将用 {model} 在 {dataset} 的 {basin} 上率定，训练 {train}、验证 {test}，目标 {loss}，档位 {preset}」+ 预计评估次数/时长。
- 按钮：取消 / **开始率定**（primary）。点开始 → `POST /api/calibrate`（§4）→ 关弹窗 → 模型页/产物页出现运行中任务条。
- 校验在前端先做一遍（必填、日期顺序），后端 handleCalibrate 再校验一遍（同源），错误内联显示。

## 4. 率定后台任务：可见 / 可停 / 刷新不丢

### 4.1 任务存储 `src/panel/jobs.js`
- `createJobStore({io, dir})`，dir=`<stateRoot>/panel-jobs/`。每个任务一个 JSON：
  `{id, kind:'calibrate'|'evaluate', status:'running'|'done'|'partial'|'failed'|'cancelled'|'interrupted', params, createdAt, updatedAt, startedAt, endedAt, elapsedSeconds, summary, result, error, note}`。
- 方法：create / get / list / update（原子写 tmp→rename）/ remove。dispose 清定时器。
- **持久化**：任务状态落盘，刷新页面后 snapshot 重新读出 running 任务 → 进度条还在。进程重启后 running 任务标「中断」（宿主重启会杀子进程），如实显示而非假装在跑。

### 4.2 启动与执行（panel service.startCalibration）
- 复用 run.logic 校验器（readBasins/readPeriod/readPreset/readParallel）先校验 → 建任务 → 后台 `void handleCalibrate(input, runDeps)`。
- runDeps 由 hydromodel 导出的核心工厂装配（§5），invokePython 包一层注入任务的 AbortController.signal → 取消即杀子进程。
- 进度：**只报已耗时，不给百分比**。率定是单个 Python 子进程，它不回报进度；用 elapsed/predicted 编一个「百分比」在慢机器上会长时间卡在 60% 再突然跳完，比没有更糟。任务条显示「已耗时 42 秒」+ 档位 + 计划评估次数，结束才给结论。
- 完成：result 写任务（bestParams/metrics/evaluationBudget/artifactId），status=done；产物已由 handleCalibrate 入库。
- 失败/发散：status=failed，error 含 code/message；发散时如实显示「率定发散，参数不可用」（handleCalibrate 已不入库）。
- 取消：`POST /api/calibrate-cancel {id}` → AbortController.abort() → 子进程被杀 → status=cancelled。

### 4.3 面板呈现
- 模型页/产物页顶部「运行中的率定」条：模型/流域/进度条(预计)/已耗时/取消按钮。多条任务堆叠。
- 快照 snapshot 增 `jobs`（running + 最近若干 finished），前端每 5–10s 轮询刷新（已有 useLiveData 轮询）。
- 完成的任务条变成「✓ {model} {basin} NSE {x}」可点击跳产物详情。

## 5. Host 端点（全部复用工具层逻辑，守门同 /check）

| 端点 | 形式 | 复用 | 说明 |
|---|---|---|---|
| GET /api/models | resource | handleModelAction list / MODELS | 静态目录，无需 venv |
| GET /api/model-check | resource | handleModelAction check | 率定依赖探针 |
| GET /api/model-params?model= | resource | handleModelAction describe | 参数范围，需 venv |
| GET /api/basins?dataset= | resource | handleCatalogAction object_ids | 流域下拉数据源 |
| POST /api/calibrate | handler | handleCalibrate | 启动后台任务，返回 {job} |
| POST /api/calibrate-cancel | handler | jobStore + AbortController | 取消 |
| GET /api/artifact?id= | resource | readMeta(item.path) | 读产物完整 meta（含 extra.result）供详情 |
| GET /api/snapshot | resource | 既有 + jobs | 增 jobs 块 |

- 守门：所有端点共用 `connection.requestRejection`（缺失退化为同源检查），与 /check 一致。读=resource(GET/HEAD)，写=handler(POST)。
- 装配单一来源：从 `src/packages/hydromodel/index.js` 导出 `createHydromodelCore({config,io})`（env/datasets/artifacts/system/pathsFor/makeInvoker），
  registerHydromodel 与面板共用，避免两处各写一份接线。面板用 job signal 包 invokePython。

## 6. 产物页：率定结果有条理地组织

### 6.1 组织原则
- **率定结果优先**（用户核心诉求），其余产物（图/指标/质检/时序/换算）次要。
- 自然层级 = 产物库布局 `dataset / basin / class`。默认按 **数据集分组 → 流域 → 产物** 折叠树；率定类置顶。
- 顶部筛选 chips：全部 / 率定 / 图 / 指标 / 质检 / 时序 / 换算（按 class）。再加数据集下拉 + 流域搜索。

### 6.2 布局：左列表 + 右详情（复用 `.hyd-pane`）
- 左：产物列表（按筛选）。率定产物卡片：模型 / 流域 / 档位 / NSE 大数字(按分数着色) / 收敛标记 / 时间。
  其余产物：类徽标 + 标题 + 流域 + 时间。图类可缩略图（产物镜像在工作区，但面板读 Host 端点取图——v1 先显示文件信息，缩略图可选）。
- 右：选中产物详情 `.hyd-detail`：
  - 率定：`GET /api/artifact?id=` 读 meta.extra.result →
    - 指标表：NSE/KGE/RMSE/Bias/Corr/R2/FHV/FLV（metricsOrNull 的 9 项，null 显示「—」）。
    - 最优参数表：parameterNames × bestParams（逐参数名=值）。
    - 评估账本：evaluationBudget（真实评估次数/是否收敛/预计耗时）+ 训练/验证窗 + nValid。
    - 文件清单：files[{name,bytes}] + 产物路径。
    - 动作按钮：「用这组参数模拟」「在验证期评估」→ 交给会话（handoff，复用既有 startAgentPrompt）或确定性 simulate/evaluate（审阅定夺；v1 倾向 handoff，因为这是「下一步探索」而非面板核心计算）。
  - 图：显示图（若可取）+ 元信息。其余类：元信息 + 文件清单。
- 空态：没有任何产物时给「还没有产物。去模型页开始一次率定，或在对话里画图/算指标。」+ 跳模型页按钮。

### 6.3 数据源
- 列表：快照 artifacts.recent（已有，meta 级）。详情：GET /api/artifact?id=（读完整 meta.extra.result）。
- 不重复扫描：列表用快照，详情按需读单个 meta。

## 7. 测试计划（TDD）
- `test/unit/panel.jobs.test.mjs`：任务持久化/原子写/刷新读出/取消标记/进程重启标中断。
- `test/unit/panel.service.test.mjs` 增：startCalibration 校验复用、成功写 result、发散标 failed、取消 abort、snapshot.jobs。
- `test/unit/panel.routes.test.mjs` 增：models/model-check/model-params/basins/calibrate/calibrate-cancel/artifact 各端点形状 + 守门 403 + 405。
- `test/ui-client.test.mjs` 增：模型清单 14/可率定 10、结构图常量覆盖、向导三层渐进展开（默认只露必填）、参数范围默认隐藏、产物按 dataset 分组、率定详情读 extra.result。
- Python 侧零改动（复用既有 model_run.py / model_info.py / dataset_ops.py）。
- 真机：gr4j fast 率定一个雨养流域（如 02202600）跑通 → 产物页出现结果 → 详情指标/参数正确；取消一个 running 任务确认子进程被杀。

## 8. 不做（v1 边界）
- 不做率定过程的逐评估实时曲线（粗粒度预计进度足够）。
- 不做产物删除/清理 UI（hydro_workspace prune 已在；面板只读展示）。
- 不做模型权重训练（torchhydro，P13 暂缓）。
- 结构图不追求论文级精确，概念示意即可。
- simulate/evaluate 的面板确定性执行 v1 不做（用 handoff），先把率定闭环做扎实。

## 9. 待审阅裁决的开放问题
- Q1 率定执行：确定性后台任务（本方案推荐）vs 交给会话？前者一键但需任务基建；后者免费获得可见/可停/持久但用户已表达「不想凡事开 agent」。
- Q2 进度粒度：粗粒度预计（v1）vs 让 Python 写真实进度？
- Q3 模型默认选中/排序：xaj 在前（上游顺序）vs gr4j 推荐新手？
- Q4 时间窗默认策略：宽默认+裁剪提示 vs 先读登记 timeRange？
- Q5 产物详情「模拟/评估」动作：handoff（v1 推荐）vs 确定性？
- Q6 结构图覆盖度与精确度的取舍。
## 10. 审阅裁决与落实（reviewer-ux18，有条件通过）

### 10.1 六条 P0 的去向

| P0 | 问题 | 落实 |
| --- | --- | --- |
| P0-1 | 产物页用 `item.id`/`item.basin`，接口是 `artifactId`/`basins[]` | 客户端改为 `artifactIdOf(item)`/`artifactBasinsText(item)`；预览 demo 数据改成与 `store.list()` 同形（早期是它把 bug 藏住的） |
| P0-2 | 不可率定模型仍给「开始率定」 | 新增 `isExcludedModel(scope, model)`，按**所在 chips 分组**判定，不再依赖模型对象上不存在的 `calibratable` 字段；不可率定时只给一句原因 |
| P0-3 | `jobs.js` 忽略 `result.state`，partial/发散都记 done | 任务加 `partial` 状态；按 `result.state` 与 `result.diverged` 判状态；`summary` 一并落盘 |
| P0-4 | 指标是训练期拟合值，界面叫「精度指标」 | 标题改「训练期拟合（调参用，偏乐观）」；显示 `evalWindow`/`testPeriod`/`nValid`/`converged`；产物页给「在验证期评估」按钮（`POST /evaluate`，另存一份产物） |
| P0-5 | 流域 chips 只截前 40 个，无法搜索 | 向导里改「搜索或直接输入流域 id（多个用逗号分隔）」+ 点击 chip 增删 + 手输按逗号/空格切分 |
| P0-6 | 提交前没有「将要跑什么」摘要 | 向导底部一句自然语言摘要：数据集/流域数/训练验证期/档位与预计模型调用次数 |

### 10.2 P1 里采纳的
- 参数范围表默认折叠，表头改「参数/下限/上限」，主按钮提到详情标题行（不再被 15 行参数压到折叠线以下）。
- 档位、目标函数、算法全部改成中文选择题（不再是英文下拉）。
- 训练/验证期由 `GET /calibration-plan` 从**登记表真实 timeRange** 派生（70/30，训练保底 365 天、验证保底 30 天），可手改。
- 读流域失败不再永远显示「正在读…」：显式错误文案 + 手输兜底。
- 产物卡直接带模型与训练期 NSE；任务条放页首全局可见。
- dhf 的必填项（河道长度/面积）在选中 dhf 时才展开，并说明为什么需要。
- 本文档 §4 的「百分比进度」承诺删除（见 §4.2 改写）——代码是对的，文档错了。

### 10.3 未采纳（记录理由）
- 「产物按 dataset 分组折叠」：目前产物数不多，分组反而增加一次点击；等产物上百再考虑。
- 「率定过程实时曲线」：需要 Python 周期回报，v1 不做（§8 已列）。

### 10.4 Q1–Q6 裁决
- Q1 → 确定性后台任务（面板能一键、能取消、刷新不丢）。
- Q2 → 只报已耗时，不给百分比。
- Q3 → gr4j 置顶并标「快速上手」，xaj 标「中文流域常用」，其余按上游顺序。
- Q4 → 从登记表 timeRange 派生，缺 timeRange 时如实拒绝而不是猜年代。
- Q5 → evaluate 走确定性 `POST /evaluate`（另存产物），simulate 仍留 handoff。
- Q6 → 概念示意（div 方框链，跟随主题、窄屏折行），不追论文精度。

## 11. 真机跑通后修掉的四个缺陷（2026-12-07）

这一节记的是**只有在真机、真实数据集上才暴露**的问题——单测全绿也发现不了。
起因是 `scripts/smoke-panel-calibrate.mjs`（绕过 HTTP 直接装配 `createPanelService`，
因为本机 curl 没有会话 cookie，写端点必然 403）跑了一次完整的
`models → calibrationPlan → basins → startCalibration → artifactDetail → startEvaluate`。

### 11.1 公开数据集没有 timeRange，向导一格都填不出来
- 现象：选 `camels_us` 后 `periods.ok:false`，提示「请手动指定训练期与验证期」。可用户并不知道这份数据覆盖哪些年份。
- 原因：公开数据集登记时**故意不扫时间范围**（为一行元数据去摸 14 GiB 不划算），`record.timeRange` 是 `null`。
- 落实：`service.probeTimeRange(dataset, record)` —— 取前 3 个流域、按变量候选逐个 `hydro_inspect`（宽窗 `1900-01-01 ~ 2030-12-31`，上游会裁到真实交集），取首尾做时间范围；结果按 `range:<id>` 进 60 秒探针缓存；返回体新增 `timeRangeSource: 'registry' | 'probe'`，让界面能说清这个范围是哪来的。真机：`camels_us → 1980-01-01 ~ 2014-09-30`。

### 11.2 派生出的时间段没有预热余量，率定必然失败
- 现象：`INVALID_INPUT`「训练期之前只有 0 天可用于预热（至少要 30 天）」。
- 原因：派生窗口从数据集**第一天**开始，而模型要先跑 365 天预热才能进入训练期。
- 落实：`derivePeriods(timeRange, { warmupDays = 365 })` 先把开头 365 天留给预热，再按 70/30 切；返回体带 `usableDays`/`warmupDays`。跨度不够时如实报「数据跨度 N 天，留给预热 M 天后只剩 K 天」。`GET /calibration-plan?warmup=` 可覆盖默认值。

### 11.3 率定依赖根本没装，面板却显示一切就绪
- 现象：`INTERNAL 未预期的错误：No module named 'hydromodel'`。
- 原因：`hydromodel`/`numba`/`llvmlite`/`spotpy` 是**可选能力**（`specs/15` §依赖），基础环境瘦身时不装；一次 venv 重建就把手工装的那份抹掉了。而面板只看「环境就绪」，没看「率定依赖齐全」。
- 落实：新建 `src/env/calibration-extras.js` —— `probeCalibrationExtras`（只 import，输出 missing）+ `installCalibrationExtras`（**uv 优先**，因为瘦身后的 venv 里 pip 已被删；失败退 pip；装完复探）。任务系统新增 `kind:'provision'`，`POST /hydrosystem/api/prepare-calibration` 起一个可取消、刷新不丢的安装任务；`models()` 返回 `calibration: { ready, missing, python }`。界面 CTA 变四态：不可率定给原因 / 环境未就绪禁用 / 依赖未装给「准备率定环境」/ 齐全才是「开始率定」。

### 11.4 端到端证据（真机，gr4j × camels_us/02202600）
| 环节 | 结果 |
| --- | --- |
| 率定依赖 | 首次调用自动装好，之后 `{ready:true, missing:[]}` |
| 时间范围 | `1980-01-01 ~ 2014-09-30`（`source:'probe'`） |
| 派生分段 | 训练 `1980-12-31 ~ 2004-08-14`，验证 `2004-08-15 ~ 2014-09-30`，可用 12327 天 |
| 预算 | fast 1800 次 / precise 7200 次模型调用 |
| 率定 | `done`，训练期 NSE **0.594**，产物 `camels_us/02202600/calibration/gr4j-sce_ua-76fcb6cd` |
| 验证期评估 | NSE **0.266** / KGE 0.043 / RMSE 1.163（3699 行），产物 `camels_us/02202600/simulation/series-5c20945f` |

训练 0.594 → 验证 0.266 的落差不是缺陷：该流域有稳定积雪期而插件里的模型都没有积雪模块，且两段时期观测均值相差 37%（0.749 vs 0.471 mm/步长）。界面用「训练期拟合（调参用，偏乐观）」把这件事说在前面。
