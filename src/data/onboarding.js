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
 * 这里放三样东西，全部在**工具被调用时**才出现，不进入任何会话的常驻提示：
 *   1. `ASK_USER_CATEGORIES`：只有这四类信息无法从上下文推断时才允许问用户。
 *   2. `GUIDE_INTENTS`：模糊意图 → 推荐动作链，让模型有现成的默认路径可走。
 *   3. `GUIDE_EXAMPLES`：可以直接转述给用户的「你可以这么说」。
 *
 * 为什么不再有常驻系统提示：用户明确要求「用这插件才需要水文知识，而不是影响其余
 * 插件使用」。常驻提示会钻进每一个会话，与水文无关时也是纯负担；知识本体已迁到
 * 插件自带的 skill（`src/skills/hydrosystem/SKILL.md`），由模型按需加载。
 *
 * 为什么放在 data 层而不是工具层：①工具层（packages/*）只依赖适配器，不应知道
 * 提示词这种宿主概念；②这些常量要被 `hydro_workspace.guide` 与单元测试同时引用，
 * 放在共享层才能保证单一来源（历史上工具描述漂移过多次）。
 *
 * @module dsh-hydrosystem/data/onboarding
 */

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
