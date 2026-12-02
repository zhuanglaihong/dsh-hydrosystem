// @ts-check
/**
 * tools/series.js — `hydro_series` 的**注册层**（specs/12 §2.2）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ action, dataset?, datasets?, gageIds?, stationIds?, variables?, timeRange?, timeUnit?, basins?, force?, reuse? }` |
 * | 输出 | 六个分支（`oneOf` + `const` 判别），字段与 `series.logic.js` 整形结果一一对应 |
 * | 边界 | 全部**落产物**（`series` 类）→ 六个 action 全部 `isConcurrencySafe: false` |
 *
 * Schema 约定同 `dataset.js` / `catalog.js`（踩过坑的硬约束）：
 *   1. `required` 只写在属性里，**绝不写进 `oneOf` 分支内部**；
 *   2. 数组节点只能有 `type` + `items`（DSH 值 schema DSL 不支持 `minItems`）；
 *   3. `additionalProperties` 必须是布尔，不能是对象；
 *   4. 每个分支 `additionalProperties:false`，字段漏写或多写都会立刻暴露。
 *
 * 业务判断全在 `./series.logic.js`（零 DSH import，零依赖单测可跑）。
 *
 * @module dsh-hydrosystem/packages/hydrodataset/tools/series
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { DECISION_GUIDE } from '../../../data/guidance.js'

import { SERIES_ACTIONS, SERIES_CONCURRENCY, handleSeriesAction } from './series.logic.js'

/**
 * @typedef {import('./series.logic.js').SeriesDeps} SeriesDeps
 */

const HINTS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  required: true,
  description: '下一步可执行的提示（中文，一句话一条）；无提示时为空数组。',
}

/** 可空数字。 */
function nullableNumber() {
  return { oneOf: [{ type: 'number' }, { type: 'null' }] }
}

/** 可空整数。 */
function nullableInteger() {
  return { oneOf: [{ type: 'integer' }, { type: 'null' }] }
}

/** 可空字符串。 */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
}

/** 可空的 [起, 止] 日期对。 */
function nullableTimeRange() {
  return {
    oneOf: [
      { type: 'array', items: { type: 'string' } },
      { type: 'null' },
    ],
  }
}

/** 单变量统计（`summary.variables` 的一项）。 */
const VARIABLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    unit: { ...nullableString(), required: true },
    min: { ...nullableNumber(), required: true },
    max: { ...nullableNumber(), required: true },
    missingPct: { ...nullableNumber(), required: true },
  },
}

/**
 * `summary`：上游缺字段时 logic 层一律补成显式 `null`，
 * 所以这里除 `leadSteps` / `truncatedBefore1980` 这两个"只有特定 action 才有"的
 * 字段外，全部 `required:true`。
 */
const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    objects: { ...nullableInteger(), required: true },
    timeSteps: { ...nullableInteger(), required: true },
    timeRange: { ...nullableTimeRange(), required: true },
    dim: { ...nullableString(), required: true },
    variables: { type: 'array', items: VARIABLE_SCHEMA, required: true },
    // 仅 forecast 有；非必填，缺了不算错。
    leadSteps: { type: 'integer' },
    // 仅 read_rsvr_inflow 有：上游把 1980 年之前的记录整体后移，必须如实披露。
    truncatedBefore1980: { type: 'boolean' },
  },
}

/** 产物条目（与 `hydro_workspace {action:"list"}` 的 series 行同源）。 */
const ARTIFACT_SCHEMA = {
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
}

const ARTIFACTS_PROPERTY = {
  type: 'array',
  items: ARTIFACT_SCHEMA,
  required: true,
  description:
    '本次落下的产物（文件名 / 绝对路径 / 类别 / 类型 / 字节数 / 时间步长）。'
    + '工作区里还有一份镜像：.dsh-hydrosystem/。',
}

const DATASET_PROPERTY = {
  type: 'string',
  description: '已登记的数据集 id（read_multi 除外都用它；用 hydro_dataset {action:"list"} 查看）。',
}

const ACTION_PROPERTY = {
  type: 'string',
  enum: [...SERIES_ACTIONS],
  required: true,
  description:
    'read_ts（自建/长序列/场次）/ read_multi（多数据集拼接）/ read_forecast（预报）/ '
    + 'read_station_ts（站点）/ read_grdc（GRDC）/ read_rsvr_inflow（水库入流）。',
}

/**
 * 公共字段（六个分支都一样）。
 *
 * @param {string} action
 * @returns {any}
 */
function commonBranch(action) {
  return {
    action: { type: 'string', const: action, required: true },
    dataset: { type: 'string', required: true },
    timeUnit: { ...nullableString(), required: true },
    summary: { ...SUMMARY_SCHEMA, required: true },
    artifactId: { type: 'string', required: true },
    artifacts: ARTIFACTS_PROPERTY,
    reused: {
      type: 'boolean',
      required: true,
      description: 'true = 命中已有产物（同参数、同源数据签名），本次没有重跑 Python。',
    },
    hints: HINTS_PROPERTY,
  }
}

/**
 * 单数据集读取（read_ts / read_forecast / read_station_ts / read_grdc）。
 *
 * @param {string} action
 * @returns {any}
 */
function singleReaderBranch(action) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...commonBranch(action),
      gageIds: { type: 'array', items: { type: 'string' }, required: true },
      timeRange: { ...nullableTimeRange(), required: true },
      variables: { type: 'array', items: { type: 'string' }, required: true },
      idField: { ...nullableString(), required: true },
    },
  }
}

const READ_TS_BRANCH = singleReaderBranch('read_ts')
const READ_FORECAST_BRANCH = singleReaderBranch('read_forecast')
const READ_STATION_TS_BRANCH = singleReaderBranch('read_station_ts')
const READ_GRDC_BRANCH = singleReaderBranch('read_grdc')

const READ_MULTI_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...commonBranch('read_multi'),
    datasets: { type: 'array', items: { type: 'string' }, required: true },
    variables: { type: 'array', items: { type: 'string' }, required: true },
    timeRange: { ...nullableTimeRange(), required: true },
    byDataset: {
      type: 'object',
      additionalProperties: true,
      required: true,
      description: '每个数据集的产出概况（{id: {objects, timeSteps}}），拼接后仍可分辨来源。',
    },
  },
}

const READ_RSVR_INFLOW_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...commonBranch('read_rsvr_inflow'),
  },
}

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

/**
 * 构造工具定义（暴露出来给 schema 守卫测试直接校验，不经过 ctx）。
 *
 * @param {SeriesDeps} deps
 * @returns {any}
 */
export function createSeriesToolDefinition(deps) {
  return defineTool({
    name: 'hydro_series',
    description: [
      '从已登记的数据集读取时间序列，落成 CSV 产物（工作区也有镜像），返回统计摘要。',
      '',
      '六个动作（action）：',
      '- read_ts：最常用。读自建/长序列/场次数据集，gageIds + variables + timeRange 都必填。',
      '- read_multi：拼接多个数据集（datasets 数组），适合跨数据集对比；来源仍可分辨。',
      '- read_forecast / read_station_ts / read_grdc：预报、站点、GRDC 三种专用读法。',
      '- read_rsvr_inflow：水库入流（上游读全表，因此不需要 timeRange / variables）。',
      '',
      '产物可直接喂给 hydro_inspect / hydro_diagnose / hydro_plot / hydro_convert：'
      + '把返回的 artifacts[0].path 当成 input.path 即可。',
      '',
      '典型流程：hydro_catalog {action:"object_ids"} → hydro_series {action:"read_ts"} '
      + '→ hydro_diagnose。',
      '',
      DECISION_GUIDE,
    ].join('\n'),
    parameters: {
      action: ACTION_PROPERTY,
      dataset: DATASET_PROPERTY,
      datasets: {
        type: 'array',
        items: { type: 'string' },
        description: 'read_multi 必填：要拼接的数据集 id 列表（其余 action 不用）。',
      },
      gageIds: {
        type: 'array',
        items: { type: 'string' },
        description:
          '流域 id 数组，必填非空（read_station_ts / read_grdc / read_rsvr_inflow 不用）。'
          + '不知道有哪些 id 时先调 hydro_catalog {action:"object_ids"}。',
      },
      stationIds: {
        type: 'array',
        items: { type: 'string' },
        description: '站点 id 数组（read_station_ts / read_grdc 必填非空）。',
      },
      variables: {
        type: 'array',
        items: { type: 'string' },
        description: '变量名数组，必填非空（如 ["flow"]）；read_rsvr_inflow 不用。',
      },
      timeRange: {
        type: 'array',
        items: { type: 'string' },
        description:
          '["YYYY-MM-DD","YYYY-MM-DD"]，两端含。除 read_rsvr_inflow 外都必填——'
          + '上游 t_range=None 会直接抛 TypeError，插件不替你猜"全部时段"（全量拉 CAMELS 会 OOM）。',
      },
      timeUnit: {
        type: 'string',
        enum: ['1h', '3h', '1D', '8D', '1M'],
        description:
          '时间步长。数据集只有一种步长时可省略；有多种时必须显式指定（大小写敏感）。',
      },
      basins: {
        type: 'array',
        items: { type: 'string' },
        description: 'read_rsvr_inflow 可选：只保留这些水库（其余 action 用 gageIds）。',
      },
      force: {
        type: 'boolean',
        description: 'true = 忽略已有产物、强制重新计算（同一参数下的旧产物会被替换）。',
      },
      reuse: {
        type: 'boolean',
        description: 'false = 不查已有产物（默认查）。',
      },
    },
    output: {
      schema: {
        oneOf: [
          READ_TS_BRANCH,
          READ_MULTI_BRANCH,
          READ_FORECAST_BRANCH,
          READ_STATION_TS_BRANCH,
          READ_GRDC_BRANCH,
          READ_RSVR_INFLOW_BRANCH,
        ],
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 单一事实来源：并发标记只在 logic 层定义。
    isConcurrencySafe(args) {
      return SERIES_CONCURRENCY[args.action] === true
    },
    async execute(args) {
      return handleSeriesAction(args, deps)
    },
  })
}

/**
 * 注册 `hydro_series` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {SeriesDeps} deps
 * @returns {() => void} 精确 disposer
 */
export function registerSeriesTool(ctx, deps) {
  const definition = createSeriesToolDefinition(deps)
  return ctx.tools.register(definition)
}