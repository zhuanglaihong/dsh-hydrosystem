// @ts-check
/**
 * data/onboarding.js — 让「第一次用插件的用户」不需要知道任何工具名。
 *
 * 用户的原话：
 *   「插件装完用户可能不知道有哪些工具可用，以及每个工具功能……所以不应该在新对话
 *    的时候预设用户输入『先跑 hydro_workspace 的 guide』这样明确工具名的指令吧……
 *    我觉得到时候可能需要 agent 引导用户，或者干脆只管调用工具，用户只需要模糊的
 *    意图就行，不确定的（数据集路径、是否下载、绘图类型）等才需要选项的形式问用户，
 *    并且选项后附带说明。」
 *
 * 所以这里放三样东西，全部是**给模型看**的，不是给用户看的：
 *   1. `HYDRO_PROMPT`：一段注入系统提示的能力说明，讲清「用户不会说工具名，你来
 *      决定；模糊意图直接开跑；只有四类信息无法推断时才用带说明的选项问」。
 *   2. `GUIDE_INTENTS`：模糊意图 → 推荐动作链，让模型有现成的默认路径可走，不必
 *      每次自己发明顺序（确定性优先，减少试错）。
 *   3. `GUIDE_EXAMPLES`：可以直接转述给用户的「你可以这么说」，用于首次接触时
 *      用两三句话代替一份工具清单。
 *
 * 为什么放在 data 层而不是工具层：①工具层（packages/*）只依赖适配器，不应知道
 * 提示词这种宿主概念；②这三个常量要被 `hydro_workspace.guide`、系统提示注入和
 * 单元测试同时引用，放在共享层才能保证单一来源（历史上工具描述漂移过多次）。
 *
 * @module dsh-hydrosystem/data/onboarding
 */

/**
 * 系统提示节的稳定名字。
 *
 * 用 `hydrosystem:` 前缀避免与 DSH 自带节（`ui:`、`computer-use:` 等）撞名。
 */
export const PROMPT_SECTION_NAME = 'hydrosystem:onboarding'

/**
 * 兜底的排序号。
 *
 * 正常情况下用 `ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE')` 取宿主
 * 的权威位置（内置工具节都在 1000–3100 之间），再往后放 50，让本插件的说明紧跟
 * 在全部内置工具说明之后、MCP 之前；宿主版本不提供该名字时用这个兜底值。
 */
export const PROMPT_SECTION_FALLBACK_ORDER = 3050

/**
 * 只在**无法从上下文推断**时才允许问用户的四类信息。
 *
 * 这张表同时用于：系统提示里的措辞、`hydro_workspace.guide` 的
 * `askUserInsteadOfGuessing`，以及单元测试（保证三处说的是同一件事）。
 *
 * 为什么只列四类：用户的原话是「不确定的（数据集路径、是否下载、绘图类型）等才需要
 * 选项的形式问用户」。多列一类，模型就会养成反问习惯；少列一类，它就会替用户猜
 * 一个可能很贵的决定（下载几百 MB、选错流域）。
 *
 * @type {readonly string[]}
 */
export const ASK_USER_CATEGORIES = Object.freeze([
  '用哪个数据集或哪个文件（有多个候选、且无法从工作目录推断时）',
  '要不要下载公开数据集（涉及体积与网络，必须先说明预计大小与耗时）',
  '画哪种图、算哪些指标（同一批数据能出的结果差别大时）',
  '取哪段时间（数据跨度很长、全量会慢或超出上限时）',
])

/**
 * 模糊意图 → 推荐动作链。
 *
 * 每条都给「先做什么、再做什么」，因为模型在没有任何默认顺序时会自己发明一个，
 * 而水文学的顺序是有讲究的：先体检再做诊断、先换算再比指标、先登记再读取。
 *
 * `chain` 里写工具名是**给模型看**的；`reply` 是模型可转述给用户的一句话，不含
 * 工具名，用户可以完全不知道底层是哪个工具。
 *
 * @type {readonly {intent: string, chain: readonly string[], reply: string}[]}
 */
export const GUIDE_INTENTS = Object.freeze([
  {
    intent: '我不知道这份数据能不能用 / 帮我看看数据质量',
    chain: [
      'hydro_inspect（先看行数、步长、缺测、极值、异常）',
      'hydro_qc {action:"check"}（按缺测/恒定段/尖峰/哨兵/越界/时间六项细查）',
    ],
    reply: '我可以先做一次体检：多少行、时间步长、缺测比例、有没有异常值；发现问题再决定要不要清理。',
  },
  {
    intent: '这份数据脏了 / 帮我清洗',
    chain: [
      'hydro_inspect（确认问题类型）',
      'hydro_qc {action:"check"}（先看清单，不动数据）',
      'hydro_qc {action:"clean"}（默认 mask；需要平滑时再选方法）',
    ],
    reply: '我先只报告问题、不改数据；你确认要修之后我再按策略处理，并保留一份干净序列。',
  },
  {
    intent: '算一下模拟效果 / 这个模型准不准',
    chain: [
      '确认观测与模拟两条序列（必要时先 hydro_convert 统一量纲）',
      'hydro_diagnose（NSE / KGE / RMSE / Bias 等九项指标）',
    ],
    reply: '需要两条序列：观测和模拟。单位不一致我先换算，然后给出 NSE、KGE 等指标并解释数值含义。',
  },
  {
    intent: '画图 / 看看过程线',
    chain: [
      'hydro_plot {kind:"timeseries"}（最常用；多序列自动叠加，超过 4 条自动分面）',
      '其它图种：fdc（流量历时）、scatter（观测-模拟）、rainfall_runoff（降水-径流）等',
    ],
    reply: '可以说清想要过程线、流量历时曲线还是观测-模拟散点；说不清我就先画过程线。',
  },
  {
    intent: '单位不对 / 流量和径流深对不上',
    chain: [
      'hydro_convert（m³/s ↔ mm/d 需要给流域面积）',
    ],
    reply: '跨量纲换算需要流域面积（km²）。你给我面积，我换算并保留换算系数备查。',
  },
  {
    intent: '我有一批本地数据想用起来',
    chain: [
      'hydro_dataset {action:"register_local"}（登记目录；自制数据需 reader + 步长）',
      'hydro_dataset {action:"status"}（看 ready / 流域数 / 时间范围 / 支持的动作）',
      'hydro_catalog {action:"object_ids"}（拿到流域或站点 id）',
    ],
    reply: '把数据目录告诉我就行（或者我按当前工作目录找），登记一次以后所有分析都能直接用。',
  },
  {
    intent: '想用公开数据集（CAMELS / Caravan 等）',
    chain: [
      'hydro_dataset {action:"list"}（看已经登记了什么）',
      'hydro_workspace {action:"guide"}（看哪个 reader 支持哪些动作）',
      'hydro_dataset {action:"download"}（仅内置数据集可用，未确认时只返回体积）',
    ],
    reply: '公开数据集要先确认体积再下载；已有目录的话直接登记，不必重新下。',
  },
])

/**
 * 可以直接转述给用户的示例话术。
 *
 * 用途：用户第一次接触时，与其列 9 个工具，不如给三句「你可以这么说」。这既是
 * 功能说明，也是**不需要用户记工具名**的入口。
 *
 * @type {readonly string[]}
 */
export const GUIDE_EXAMPLES = Object.freeze([
  '帮我看看这份数据的质量，有问题就先别改。',
  '算一下这个模拟的 NSE 和 KGE，再画一条 2005–2014 的过程线。',
  '把这份 m³/s 的流量换成 mm/d，流域面积 383.82 km²。',
  '把 CAMELS-US 里 01052500 的日流量读出来，做个流量历时曲线。',
])

/**
 * 注入系统提示的正文。
 *
 * 写作原则：
 *   - 只写模型**必须知道**的（用户不会说工具名、模糊意图怎么走、什么时候才问）；
 *   - 不重复工具参数表（那在工具 schema 里，重复会漂移）；
 *   - 明确禁止「要求用户输入工具名」——这是本段需求的核心；
 *   - 控制在 30 行以内，避免每个会话都付一笔大 token。
 *
 * @type {string}
 */
export const HYDRO_PROMPT = [
  '# 水文数据能力（dsh-hydrosystem）',
  '',
  '本会话可用一组水文工具：hydro_dataset / hydro_catalog / hydro_series / hydro_inspect /',
  'hydro_qc / hydro_diagnose / hydro_plot / hydro_convert / hydro_workspace。',
  '',
  '## 最重要的一条',
  '用户几乎不知道这些工具名、动作名和参数名。**绝不要要求用户输入工具名或参数名**——',
  '选哪个工具、传什么参数是你的职责。用户只需要说出意图（「看看数据」「算准确度」「画图」）。',
  '',
  '## 用户只给模糊意图时',
  '- 直接开始做，不要先反问一串参数。默认路径：hydro_workspace {action:"status"} 看环境；',
  '  还没登记数据就在会话工作目录里找 *.csv / *.nc 候选，用 hydro_dataset {action:"register_local"}',
  '  登记；然后按意图走（见 hydro_workspace {action:"guide"} 的 intents）。',
  '- 先用一两句中文说清你能做什么，再给 2–3 条「你可以这么说」的示例，然后问一句要不要按推荐路径开始。',
  '- 工作目录里只有一个明显候选文件时直接用，不要问。',
  '- 只有这四类信息无法从上下文推断时，才用**选项**问用户，且每个选项都要附一句说明：',
  ...ASK_USER_CATEGORIES.map((item) => `  · ${item}`),
  '',
  '## 环境与错误',
  '- 返回 ENV_NOT_READY 时调用 hydro_workspace {action:"ensure"}，告诉用户首次准备约 3–8 分钟；',
  '  不要让用户自己装 Python 包或改环境变量。',
  '- 不确定该用哪个工具、哪个动作、哪个 reader 支持什么时，调 hydro_workspace {action:"guide"}。',
  '- 输入超过 256 MiB 或内联数组超过 4096 点时，先切片或落成文件再调用（工具会明确报错）。',
  '',
  '## 结果呈现',
  '- 报指标时用一句话解释水平（例如 NSE 0.73 表示「与观测高度一致」），不要把整段 JSON 贴给用户。',
  '- 图用产物路径引用并说明产在哪，不要把二进制内容塞进回复。',
].join('\n')