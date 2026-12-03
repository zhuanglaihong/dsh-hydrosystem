// @ts-check
/**
 * tools/qc.js — `hydro_qc` 的**注册层**（specs/13）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ action, input: DataSpec, checks?, fix?, smoothMethod?, …阈值, timeRange?, force?, reuse? }` |
 * | 输出 | 两个分支（`oneOf` + `const` 判别）：`check` 报告 / `clean` 报告+产物 |
 * | 边界 | `check` 只读；`clean` 落 `qc` 类产物（mirror:false） |
 *
 * Schema 约定同 `series.js` / `dataset.js`（踩过坑的硬约束）：
 *   1. `required` 只写在属性里，**绝不写进 `oneOf` 分支内部**；
 *   2. 数组节点只能有 `type` + `items`（DSH 值 schema DSL 不支持 `minItems`）；
 *   3. `additionalProperties` 必须是布尔，不能是对象；
 *   4. 每个分支 `additionalProperties:false`，字段漏写或多写都会立刻暴露。
 *
 * 业务判断全在 `./qc.logic.js`（零 DSH import，零依赖单测可跑）。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/qc
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  QC_ACTIONS,
  QC_CHECKS,
  QC_CONCURRENCY,
  QC_DESCRIPTION_TAIL,
  QC_FIXES,
  SMOOTH_BLOCKED,
  SMOOTH_METHODS,
  handleQcAction,
} from './qc.logic.js'
import { INLINE_DESCRIPTION, PATH_DESCRIPTION, datasetSpecParameters } from './dataspec-params.js'

/**
 * 注入依赖（形状见 `qc.logic.js`）。本层只透传，不做校验。
 *
 * @typedef {object} QcDeps
 * @property {any} config
 * @property {{status?: () => Promise<{ready: boolean, hints?: string[]}>}} [env]
 * @property {{ensure?: (agent: unknown, signal?: unknown) => Promise<string|undefined>}} [workingDirectory]
 * @property {any} [artifacts]
 * @property {any} [resolveDataset]
 * @property {{python?: string, script?: string}} [paths]
 * @property {Function} [invokePython]
 * @property {unknown} [agent]
 * @property {unknown} [signal]
 */

/* ------------------------------------------------------------------ *
 * 输出 schema 片段
 * ------------------------------------------------------------------ */

/** 可空数字。 */
function nullableNumber() {
  return { oneOf: [{ type: 'number' }, { type: 'null' }] }
}

/** 可空字符串。 */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
}

const HINTS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  required: true,
  description: '面向模型/用户的补充说明（复用命中、数据集物化裁剪、上游警告等）。',
}

/** 单条 `samples`：点型或区间型（互斥由 logic 层保证）。 */
const SAMPLE_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        at: { type: 'string', required: true, description: '时间戳文本。' },
        value: { ...nullableNumber(), required: true, description: '该点的数值（非数值型异常为 null）。' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        start: { type: 'string', required: true, description: '区间起点时间戳。' },
        end: { type: 'string', required: true, description: '区间终点时间戳。' },
        length: { type: 'integer', required: true, description: '区间内的数据点数。' },
      },
    },
  ],
}

/** 一项检测结论。 */
const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      required: true,
      description: '报告 id：missing / constant_fill / constant_zero / spike / sentinel / range / time。',
    },
    label: { type: 'string', required: true, description: '人类可读名称。' },
    severity: {
      type: 'string',
      enum: ['info', 'minor', 'major'],
      required: true,
      description: 'info 不影响 verdict；major 会让 verdict 变 dirty（未修复时）。',
    },
    count: { type: 'integer', required: true, description: '命中的区间数/点数。' },
    hitsByCheck: {
      type: 'integer',
      required: true,
      description: '按本项口径统计的命中数（与其它项重叠时会计重；masked 才是去重行数）。',
    },
    samples: { type: 'array', items: SAMPLE_SCHEMA, required: true, description: '最多 200 条样本。' },
    truncated: { type: 'boolean', required: true, description: 'samples 是否被截断。' },
  },
}

const TIME_RANGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    start: { ...nullableString(), required: true },
    end: { ...nullableString(), required: true },
  },
  required: true,
  description: '本次实际参与分析的时间范围（裁剪后）。',
}

/**
 * 两个分支共用的字段。
 * @param {string} action
 * @returns {Record<string, any>}
 */
function commonBranch(action) {
  return {
    action: { type: 'string', const: action, required: true },
    input: {
      type: 'object',
      additionalProperties: true,
      required: true,
      description: '本次输入的回显（按形态裁剪：path / inline / dataset）。',
    },
    rows: { type: 'integer', required: true, description: '实际参与分析的数据行数。' },
    timeRange: TIME_RANGE_SCHEMA,
    interval: { ...nullableString(), required: true, description: '最常见时间步长（如 1d / 3h）。' },
    checks: { type: 'array', items: CHECK_SCHEMA, required: true, description: '各项检测结论（固定顺序）。' },
    verdict: {
      type: 'string',
      enum: ['clean', 'dirty', 'fixed'],
      required: true,
      description: 'clean = 没发现问题；dirty = 有 major 问题且本次没修；fixed = 已执行修复。',
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
      required: true,
      description: '上游或实现层面的非致命说明（退化尺度、前导缺口补零等）。',
    },
    hints: HINTS_PROPERTY,
  }
}

const CHECK_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: commonBranch('check'),
}

const CLEAN_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...commonBranch('clean'),
    fix: { ...nullableString(), required: true, description: '实际执行的修复档：mask / interpolate / smooth。' },
    summary: {
      type: 'object',
      additionalProperties: true,
      required: true,
      description: '修复汇总：{masked, interpolated, maskedRows, hitsByCheck}。',
    },
    upstream: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        cleaner: { ...nullableString(), required: true, description: '上游类名（smooth 时非 null）。' },
        method: { ...nullableString(), required: true, description: '上游方法名（smooth 时非 null）。' },
      },
    },
    volume: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        observed: { ...nullableNumber(), required: true, description: '原始序列有限值之和。' },
        interpolated: { ...nullableNumber(), required: true, description: '插值补齐后之和（含插值增量）。' },
        output: { ...nullableNumber(), required: true, description: '最终输出（缺测留空）之和。' },
      },
    },
    resampled: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            from: { type: 'string', required: true, description: '原始中位步长。' },
            to: { type: 'string', required: true, description: '重采样后的步长。' },
            rowsBefore: { type: 'integer', required: true, description: '重采样前的行数。' },
            rowsAfter: { type: 'integer', required: true, description: '重采样后的行数。' },
          },
        },
        { type: 'null' },
      ],
      required: true,
      description: '非等间隔时的重采样披露；等间隔时为 null。',
    },
    artifactId: { type: 'string', required: true, description: '产物 id（相对产物库根）。' },
    artifacts: {
      type: 'array',
      required: true,
      description: '本次落下的产物（data.csv / report.json）。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          path: { type: 'string', required: true },
          class: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          timeUnit: { ...nullableString(), required: true },
        },
      },
    },
    reused: {
      type: 'boolean',
      required: true,
      description: 'true = 命中已有产物（同参数、同源签名），本次没有重跑 Python。',
    },
  },
}

/* ------------------------------------------------------------------ *
 * 参数 DSL
 * ------------------------------------------------------------------ */

/** `input`（DataSpec 子集）的字段表。 */
function inputSpecParameters() {
  return {
    ...datasetSpecParameters(),
    path: { type: 'string', description: PATH_DESCRIPTION },
    inline: {
      type: 'array',
      items: { type: 'number' },
      description: INLINE_DESCRIPTION,
    },
    // 真机事故（2026-12-03，CAMELS 验收）：`hydro_series` 落的序列产物是三列
    // `basin,time,streamflow`，不给 column 会报「无法自动识别数值列」；Python
    // 侧一直支持这两个字段，但参数表没暴露 → DSH 在进 logic 前就丢掉，用户
    // 没有任何合法写法能指定列。多列 CSV 必须能显式指定。
    column: {
      type: 'string',
      description: '数值列名：多列 CSV 必填（如 hydro_series 产物里的 `streamflow`）；恰有两列时可省略。',
    },
    timeColumn: {
      type: 'string',
      description: '时间列名（可选）；缺省按 time/date/日期 自动识别。',
    },
    basinId: {
      type: 'string',
      description: '流域标识：dataset 形态必填；path/inline 形态只用于产物归属与图例。',
    },
    unit: {
      type: 'string',
      description: '计量单位（可选）：与数据自带单位不一致时会被上游拒绝（UNIT_MISMATCH）。',
    },
  }
}

/**
 * 构造 `hydro_qc` 的 DSH 工具定义（供注册层与静态检查复用）。
 * @param {QcDeps} deps
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition}
 */
export function createQcToolDefinition(deps) {
  return defineTool({
    name: 'hydro_qc',
    description:
      '水文序列质量检查与修复：先看后修（同一工具两个动作）。\n'
      + '- check：只报告，不改数据、不落产物（缺测 / 恒定填充 / 恒定零 / 尖峰 / 哨兵值 / 越界 / 时间轴）。\n'
      + '- clean：先跑同样的检测，再按 fix 修复并落 qc 产物（data.csv + report.json），可直接喂 hydro_diagnose / hydro_plot。\n'
      + `修复档：${QC_FIXES.filter((item) => item !== 'none').join(' / ')}。`
      + 'smooth 只支持 5 个经实测确认语义正确的方法'
      + `（${SMOOTH_METHODS.join(' / ')}）；${Object.keys(SMOOTH_BLOCKED).join(' / ')} 会被明确拒绝并解释原因。\n`
      + '不知道选哪个检测项/阈值时，先跑默认参数的 check，再按报告决定；不要自己猜单位与阈值。\n'
      + QC_DESCRIPTION_TAIL,
    parameters: {
      action: {
        type: 'string',
        enum: [...QC_ACTIONS],
        required: true,
        description: "check（只报告）或 clean（报告并修复，落产物）。",
      },
      input: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description:
          '要检查的序列（DataSpec）：path / inline / dataset 三选一。'
          + 'path 支持 .csv（两列 time,value）；inline 没有时间轴，只能 check。',
        properties: inputSpecParameters(),
      },
      checks: {
        type: 'array',
        items: { type: 'string', enum: [...QC_CHECKS] },
        description:
          `要跑的检测项，可选：${QC_CHECKS.join(' / ')}。`
          + '省略=全跑。修复范围也以此为准：未勾选的项不会被修。',
      },
      fix: {
        type: 'string',
        enum: [...QC_FIXES],
        description: 'mask（默认，命中点置空）/ interpolate（短缺口线性插值）/ smooth（调上游平滑）。',
      },
      smoothMethod: {
        type: 'string',
        enum: [...SMOOTH_METHODS],
        description: `fix:"smooth" 时必填；白名单：${SMOOTH_METHODS.join(' / ')}。`,
      },
      constantRun: {
        type: 'integer',
        description: '连续相同值达到多少点算"恒定填充"（>=2，默认 10）。',
      },
      constantZeroRun: {
        type: 'integer',
        description: '连续 0 达到多少点算"恒定零"（>=2，默认 30；只报告不修）。',
      },
      spikeSigma: {
        type: 'number',
        description: '尖峰判定的稳健倍数（>0，默认 6）。干旱流域常量多时稳健尺度会自动兜底。',
      },
      spikeRatio: {
        type: 'number',
        description:
          '尖峰幅度比下限（>1，默认 4）：尖峰值必须同时是两侧邻居的这么多倍。'
          + '为什么需要它——只按"偏离局部中位数"判定时，真实洪峰会被误报'
          + '（实测 CAMELS 一个干净流域 12692 天误报 157 个）；真实涨落一天内'
          + '不会变成邻居的 4 倍，传感器毛刺会。',
      },
      maxMissingRun: {
        type: 'integer',
        description: '连续缺测达到多少点算一次缺测事件（>=2，默认 3）。',
      },
      maxGapSteps: {
        type: 'integer',
        description: '时间轴上超过几个正常步长的间隔算断档（>=2，默认 3）。',
      },
      allowNegative: {
        type: 'boolean',
        description: '流量/水位默认不允许负值；true 时负值不算越界（smooth 也不再断言非负）。',
      },
      minValue: { type: 'number', description: '物理下界（可选）；给出后低于它的值算越界。' },
      maxValue: { type: 'number', description: '物理上界（可选）；给出后高于它的值算越界。' },
      maxInterpolateSteps: {
        type: 'integer',
        description: 'interpolate 与 smoothPrefill 最多补几个连续缺测点（>=0，默认 3；更长的缺口留空）。',
      },
      smoothPrefill: {
        type: 'boolean',
        description: 'smooth 前先把 mask 出来的点按 maxInterpolateSteps 补回（默认 true，否则上游会把它们变回空洞）。',
      },
      smoothResample: {
        type: 'string',
        enum: ['reject', 'median'],
        description: '非等间隔时：reject（默认，报错并建议先重采样）或 median（按中位步长取中位数）。',
      },
      timeRange: {
        type: 'array',
        items: { type: 'string' },
        description: '只分析这段区间：["YYYY-MM-DD","YYYY-MM-DD"]，两端含。dataset 形态请写在 input.timeRange（两者都给必须一致）。',
      },
      force: {
        type: 'boolean',
        description: 'true = 忽略已有产物，强制重新计算（clean 有效）。',
      },
      reuse: {
        type: 'boolean',
        description: 'false = 不查已有产物（默认查；check 本来不落产物）。',
      },
    },
    output: {
      schema: {
        oneOf: [CHECK_BRANCH, CLEAN_BRANCH],
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 单一事实来源：并发标记只在 logic 层定义。
    isConcurrencySafe(args) {
      return QC_CONCURRENCY[args.action] === true
    },
    async execute(args, exec) {
      return handleQcAction(args, { ...deps, agent: exec?.agent, signal: exec?.signal })
    },
  })
}

/* ------------------------------------------------------------------ *
 * 注册
 * ------------------------------------------------------------------ */

/**
 * 注册 `hydro_qc` 工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {QcDeps} deps
 * @returns {() => void} 精确 disposer
 */
export function registerQcTool(ctx, deps) {
  const definition = createQcToolDefinition(deps)
  return ctx.tools.register(definition)
}