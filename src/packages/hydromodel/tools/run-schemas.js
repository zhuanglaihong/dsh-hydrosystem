// @ts-check
/**
 * 三个运行类工具的参数表与输出 schema（specs/15 §2.2–§2.4）。
 *
 * DSH 的值 schema DSL 有一串硬限制（踩过：整个工具包静默消失）：
 * `oneOf` 分支内不能写 `required`、不能有 `minItems`、`additionalProperties`
 * 只能是布尔、单分支 `oneOf` 会直接非法。所以这里：
 *   - 单 action 工具用**单个 object 根**，必填用属性级 `required: true`；
 *   - `oneOf` 只用在「一个字段有两种形状」这种真正需要的场景。
 */
import { CALIBRATABLE_MODEL_IDS, ALGORITHMS, LOSSES } from '../models.js'

const STRING = { type: 'string' }
// DSH 值 schema DSL 的 `type` 只能是**单个**字符串；可空一律写 oneOf（踩过：整包被拒收）。
const nullable = (type) => ({
  oneOf: [
    type === 'object' ? { type, additionalProperties: true } : { type },
    { type: 'null' },
  ],
})
const NULLABLE_STRING = nullable('string')
const NULLABLE_NUMBER = nullable('number')
const NULLABLE_INTEGER = nullable('integer')
const NUMBER = { type: 'number' }
const BOOLEAN = { type: 'boolean' }
const STRING_ARRAY = { type: 'array', items: { type: 'string' } }
const NUMBER_MAP = { type: 'object', additionalProperties: true }

const DATE_RANGE = {
  type: 'array',
  items: { type: 'string' },
  description: '两元素数组 ["YYYY-MM-DD","YYYY-MM-DD"]，两端含。',
}

const METRIC_NAMES = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']

/** 九项指标全 nullable（算不出来时是 null，不给假数字）。 */
export function metricsSchema() {
  /** @type {Record<string, any>} */
  const properties = {}
  for (const name of METRIC_NAMES) properties[name] = NULLABLE_NUMBER
  return { type: 'object', additionalProperties: false, properties }
}

const ARTIFACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    path: { type: 'string', required: true },
    bytes: { type: 'integer' },
  },
}

const ARTIFACTS_PROPERTY = { type: 'array', items: ARTIFACT_SCHEMA }
const HINTS_PROPERTY = { type: 'array', items: { type: 'string' } }
const WARNINGS_PROPERTY = { type: 'array', items: { type: 'string' } }

const DATASET_PROPERTY = {
  ...STRING,
  description: '已登记的数据集 id（用 hydro_dataset list 查看）。率定的数据从它读，不走会话文件。',
}

/** 参数表：`hydro_calibrate`。 */
export function calibrateParameters() {
  return {
    model: {
      ...STRING,
      enum: CALIBRATABLE_MODEL_IDS,
      description: '要率定的模型。用 hydro_model {action:"list"} 看全部；这里只列可率定的 10 个。',
      required: true,
    },
    dataset: { ...DATASET_PROPERTY, required: true },
    basinId: { ...STRING, description: '流域 id（hydro_catalog object_ids 查看）。', required: true },
    trainPeriod: { ...DATE_RANGE, description: '训练期 ["起","止"]，两端含；至少 365 天。', required: true },
    testPeriod: { ...DATE_RANGE, description: '测试期 ["起","止"]，必须晚于训练期；至少 30 天。', required: true },
    algorithm: {
      ...STRING,
      enum: Object.keys(ALGORITHMS),
      description: '率定算法：SCE_UA（默认，稳健）/ GA（需要 deap）/ scipy。',
    },
    loss: { ...STRING, enum: LOSSES.map((item) => item.id), description: '目标函数，默认 NSE。' },
    algorithmParams: {
      ...NUMBER_MAP,
      description: '算法参数（SCE_UA: rep/ngs/kstop/peps/percento/seed；GA: pop_size/n_generations/…）。',
    },
    warmupLength: { type: 'integer', description: '预热天数（在训练期之前多取，默认 365）。' },
    paramRangeFile: { ...STRING, description: '自定义参数上下限文件（YAML/JSON）；不给则用模型默认范围。' },
    basinArea: { ...NUMBER, description: '流域面积 km²；观测是 m³/s 时需要（登记表有 area 可省）。' },
    mainRiverLength: { ...NUMBER, description: '主河道长度 km；只有 dhf 模型需要。' },
    qc: { ...BOOLEAN, description: '率定前先质检（默认 true）；发现严重问题会拦住并给修复路径。' },
    force: { ...BOOLEAN, description: '忽略已有产物，强制重算。' },
    reuse: { ...BOOLEAN, description: '同参数命中已有产物时直接复用（默认 true）。' },
  }
}

const COMMON_RUN_OUTPUT = {
  action: { ...STRING, required: true },
  state: { ...STRING, required: true },
  model: { ...STRING, required: true },
  basinId: { ...STRING, required: true },
  metrics: metricsSchema(),
  artifactId: NULLABLE_STRING,
  artifacts: ARTIFACTS_PROPERTY,
  reused: { ...BOOLEAN, required: true },
  warnings: WARNINGS_PROPERTY,
  hints: HINTS_PROPERTY,
}

/** 输出 schema：`hydro_calibrate`。 */
export function calibrateOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...COMMON_RUN_OUTPUT,
      algorithm: { ...STRING, required: true },
      bestParams: { ...NUMBER_MAP, required: true },
      bestParamsNormalized: nullable('object'),
      bestParamsRaw: nullable('object'),
      objectiveValue: NULLABLE_NUMBER,
      diverged: { ...BOOLEAN, required: true },
      warmupWindow: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              requested: { type: 'integer', required: true },
              effective: { type: 'integer', required: true },
              shortened: { type: 'boolean', required: true },
            },
          },
          { type: 'null' },
        ],
      },
      evalWindow: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              start: { type: 'string', required: true },
              end: { type: 'string', required: true },
            },
          },
          { type: 'null' },
        ],
      },
      nValid: NULLABLE_INTEGER,
      timeUnit: NULLABLE_STRING,
      stepHours: NULLABLE_NUMBER,
      parameterNames: STRING_ARRAY,
    },
  }
}

/** 参数表：`hydro_simulate`。 */
export function simulateParameters() {
  return {
    model: { ...STRING, enum: CALIBRATABLE_MODEL_IDS, description: '要运行的模型。', required: true },
    dataset: { ...DATASET_PROPERTY, required: true },
    basinId: { ...STRING, description: '流域 id。', required: true },
    period: { ...DATE_RANGE, description: '模拟时段 ["起","止"]，两端含。', required: true },
    parameters: { ...NUMBER_MAP, description: '物理参数（hydro_model describe 看名字与范围）。与 fromCalibration 二选一。' },
    fromCalibration: { ...STRING, description: '率定产物里的 calibration.json 路径。与 parameters 二选一。' },
    warmupLength: { type: 'integer', description: '预热天数（默认 365）。' },
    unit: { ...STRING, enum: ['mm/d', 'm^3/s'], description: '输出单位，默认 mm/d（径流深）。' },
    basinArea: { ...NUMBER, description: '输出 m³/s 时需要的流域面积 km²。' },
    force: { ...BOOLEAN, description: '忽略已有产物，强制重算。' },
    reuse: { ...BOOLEAN, description: '同参数命中已有产物时直接复用（默认 true）。' },
  }
}

const QSIM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    time: { type: 'string', required: true },
    simulated: NULLABLE_NUMBER,
  },
}

/** 输出 schema：`hydro_simulate` / `hydro_evaluate`（形状一致）。 */
export function simulateOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...COMMON_RUN_OUTPUT,
      period: {
        type: 'object',
        additionalProperties: false,
        required: true,
        properties: {
          start: { type: 'string', required: true },
          end: { type: 'string', required: true },
        },
      },
      unit: { ...STRING, required: true },
      rows: { type: 'integer', required: true },
      warmupSteps: NULLABLE_INTEGER,
      parameters: NUMBER_MAP,
      qsim: { oneOf: [{ type: 'array', items: QSIM_SCHEMA }, { type: 'null' }] },
    },
  }
}

/** 参数表：`hydro_evaluate`。 */
export function evaluateParameters() {
  return {
    fromCalibration: { ...STRING, description: '率定产物里的 calibration.json 路径。', required: true },
    dataset: { ...DATASET_PROPERTY, required: true },
    basinId: { ...STRING, description: '流域 id（应与率定时一致）。', required: true },
    model: { ...STRING, enum: CALIBRATABLE_MODEL_IDS, description: '模型；率定结果里没有时必填。' },
    period: { ...DATE_RANGE, description: '评估时段，默认用率定时给的测试期。' },
    metrics: {
      type: 'array',
      items: { type: 'string', enum: METRIC_NAMES },
      description: '要算的指标，默认 NSE/KGE/RMSE。',
    },
    warmupLength: { type: 'integer', description: '预热天数（默认 365）。' },
    unit: { ...STRING, enum: ['mm/d', 'm^3/s'], description: '输出单位，默认 mm/d。' },
    basinArea: { ...NUMBER, description: '输出 m³/s 时需要的流域面积 km²。' },
    force: { ...BOOLEAN, description: '忽略已有产物，强制重算。' },
    reuse: { ...BOOLEAN, description: '同参数命中已有产物时直接复用（默认 true）。' },
  }
}