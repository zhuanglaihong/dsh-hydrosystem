// @ts-check
/**
 * artifacts/classes.js — 产物类注册表（PLAN §5.5）。
 *
 * **本文件是纯数据 + 纯查询，不含 I/O**：存储布局、复用、清理逻辑都从这里
 * 读策略，而不是把 TTL / 镜像开关散落在各处。新增产物类（率定结果、模型权重、
 * 报告…）只需在这里加一行，不改存储与清理代码。
 *
 * 字段语义：
 *   - `mirror`    是否把该产物复制到会话工作区 `<workspace>/.dsh-hydrosystem/`。
 *                 只建议给小而常看的类（图），否则会污染用户仓库。
 *   - `ttlDays`   保留天数。`null` 表示**永不自动删除**——见下方 calibrate/model 示例。
 *   - `keepPerKey` 同一 content-key 下保留几份历史。`force:true` 重建会产生新目录，
 *                 超出份数时按 createdAt 删最旧的。
 *
 * @module dsh-hydrosystem/artifacts/classes
 */

/**
 * 单个产物类的策略。
 * @typedef {object} ArtifactClassPolicy
 * @property {boolean} mirror - 是否镜像到工作区。
 * @property {number|null} ttlDays - 保留天数；`null` = 永不自动删除。
 * @property {number} keepPerKey - 同一 content-key 保留的历史份数上限。
 */

/**
 * 已注册的产物类 → 策略。
 *
 * 未来扩展示例（不要删掉这段注释，它是 `ttlDays: null` 的设计依据）：
 *
 * ```js
 * calibrate: { mirror: false, ttlDays: null, keepPerKey: 10 }, // 率定结果：丢了就是丢用户工作
 * model:     { mirror: false, ttlDays: null, keepPerKey: 10 }, // 模型权重：同上，绝不自动删
 * report:    { mirror: true,  ttlDays: 180, keepPerKey: 3  },  // 报告：可镜像、半年保留
 * ```
 *
 * 判断标准只有一条：**这份产物丢了，用户是否必须重跑昂贵计算？**
 * 是 → `ttlDays: null`；否 → 给一个天数，让产物库不会无限增长（PLAN §10 风险表）。
 *
 * @type {Readonly<Record<string, Readonly<ArtifactClassPolicy>>>}
 */
export const ARTIFACT_CLASSES = Object.freeze({
  /** 图：用户会直接看、金额小，默认镜像到工作区；一个月足够。 */
  plot: Object.freeze({ mirror: true, ttlDays: 30, keepPerKey: 2 }),
  /** 指标：只出数不出图，不镜像；诊断结果值得留久一点。 */
  diagnose: Object.freeze({ mirror: false, ttlDays: 90, keepPerKey: 5 }),
  /** 量纲换算：纯中间产物，重算便宜；保留期最短。 */
  convert: Object.freeze({ mirror: false, ttlDays: 7, keepPerKey: 2 }),
  /**
   * 时序切片：`hydro_series` 从数据集读出的 `.nc`。
   *
   * 不镜像——单个时序文件可能是几十 MB，镜像会污染用户仓库；
   * 保留 30 天、同 key 5 份，因为它重算要重新扫源数据（CAMELS 类数据集
   * 一次切片可能要几分钟），比 convert 贵得多。
   */
  series: Object.freeze({ mirror: false, ttlDays: 30, keepPerKey: 5 }),
  /**
   * 质检结果：干净序列（两列 CSV）+ 机读报告。
   *
   * 不镜像——reason 同 series：清洗后的序列可能几十 MB，镜像会污染工作区；
   * 保留 90 天、同 key 5 份，因为一次 clean 需要重读整段上游数据（大流域很慢），
   * 且用户常在多轮分析里反复回看同一份结果。
   */
  qc: Object.freeze({ mirror: false, ttlDays: 90, keepPerKey: 5 }),
  /**
   * 率定结果：**永不自动删除**。
   *
   * 用户原话「将率定结果保留，得出最佳参数后再在验证期上运行」——一份率定
   * 可能要跑十几分钟到几小时，删掉就是删用户工作。`keepPerKey: 1` 是因为
   * content-key 已经包含模型/算法/参数/时段，同 key 只可能是 `force:true` 重算，
   * 留最新一份就够。
   */
  calibration: Object.freeze({ mirror: false, ttlDays: null, keepPerKey: 1 }),
  /**
   * 模拟序列：中间产物，可被 plot / diagnose 引用；30 天、同 key 3 份。
   */
  simulation: Object.freeze({ mirror: false, ttlDays: 30, keepPerKey: 3 }),
})

/**
 * 取某个产物类的策略。
 *
 * 未知类必须抛错而不是返回默认值：产物类名拼错会让清理与镜像静默失效，
 * 这类错误越早暴露越好。
 *
 * @param {string} name - 产物类名，如 `'plot'`。
 * @returns {Readonly<ArtifactClassPolicy>} 该类策略（只读，禁止就地修改）。
 * @throws {Error} 类名未注册时抛出，message 中列出全部已知类。
 */
export function classPolicy(name) {
  const policy = ARTIFACT_CLASSES[name]
  if (!policy) {
    const known = Object.keys(ARTIFACT_CLASSES).join(', ')
    throw new Error(
      `hydrosystem: 未注册的产物类 ${JSON.stringify(name)}（已知：${known}）；` +
        '新增产物类请先在 artifacts/classes.js 注册',
    )
  }
  return policy
}