// @ts-check
/**
 * `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate` 的纯逻辑层（specs/15 §2.2–§2.4）。
 *
 * 三个工具共用一个 Python 脚本（`python/model_run.py`）：它们的数据通道、单位折算、
 * 模型调用适配完全一样，拆成三个脚本只会让三份代码慢慢漂移。
 *
 * 本文件不 import `@deepseek-ai/dsh-tools`（`defineTool` 在注册层），依赖通过 `deps`
 * 注入，因此可以在没有任何宿主服务的环境下单测。
 */
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { CALIBRATABLE_MODEL_IDS, ALGORITHMS, LOSSES, nParamsOf, speuBudgetProblem } from '../models.js'

/** 率定产物类（`src/artifacts/classes.js`）。 */
export const CALIBRATION_CLASS = 'calibration'
/** 模拟产物类。 */
export const SIMULATION_CLASS = 'simulation'

/** 率定的产物 kind（槽位 `<model>-<algorithm>`）。 */
export const CALIBRATION_KIND = 'run'
export const SIMULATE_KIND = 'series'

const DEFAULT_LOSS = 'NSE'
const DEFAULT_ALGORITHM = 'SCE_UA'
const DEFAULT_WARMUP = 365
const MIN_TRAIN_DAYS = 365
const MIN_TEST_DAYS = 30
const DEFAULT_METRICS = ['NSE', 'KGE', 'RMSE']
const SUPPORTED_METRICS = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']
const ALGORITHM_IDS = Object.keys(ALGORITHMS)

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const INSTALL_HINT =
  'uv pip install --python <插件venv>/bin/python --no-deps hydromodel==0.4.0 numba==0.68.1 llvmlite==0.50.0 spotpy==1.6.7'
const ENSURE_HINT = '先调用 hydro_workspace {action:"ensure"} 准备运行环境；或跑 hydro_model {action:"check"} 看缺什么。'

/**
 * @typedef {object} RunDeps
 * @property {any} config
 * @property {any} io
 * @property {{ status?: () => Promise<any> }} [env]
 * @property {{ python?: string|null, script?: string|null }} [paths]
 * @property {(options: any) => Promise<any>} [invokePython]
 * @property {{ get?: (id: string) => Promise<any>, list?: () => Promise<any> }} [datasets]
 * @property {{ find?: Function, newStaging?: Function, commit?: Function }} [artifacts]
 */

/* ------------------------------------------------------------------ *
 * 通用校验
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {readonly string[]} allowed
 * @returns {string}
 */
function readEnum(value, field, allowed) {
  if (value === undefined || value === null) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `缺少参数 ${field}。`, {
      details: { allowed },
    })
  }
  const text = String(value).trim()
  if (!allowed.includes(text)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知的 ${field} "${text}"。`, {
      details: { allowed, hint: `可用：${allowed.join(', ')}。` },
    })
  }
  return text
}

/**
 * 日期区间：两元素、`YYYY-MM-DD`、起点不晚于终点。
 * @param {unknown} value
 * @param {string} field
 * @returns {[string, string]}
 */
function readPeriod(value, field) {
  if (value === undefined || value === null) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `缺少参数 ${field}（"起 始日","结束日"）。`)
  }
  if (!Array.isArray(value) || value.length !== 2) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 必须是 [起始日, 结束日]。`)
  }
  const [start, end] = value.map((item) => String(item).trim())
  for (const item of [start, end]) {
    if (!DATE_PATTERN.test(item)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 的日期必须是 YYYY-MM-DD，收到 "${item}"。`)
    }
    const parsed = new Date(`${item}T00:00:00Z`)
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== item) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 里有不存在的日期 "${item}"。`)
    }
  }
  if (start > end) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 的起始日 ${start} 晚于结束日 ${end}。`)
  }
  return /** @type {[string, string]} */ ([start, end])
}

function daysBetween(start, end) {
  const from = new Date(`${start}T00:00:00Z`).getTime()
  const to = new Date(`${end}T00:00:00Z`).getTime()
  return Math.round((to - from) / 86_400_000) + 1
}

function positiveInteger(value, field, fallback, minimum) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < minimum) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 必须是 ≥ ${minimum} 的整数，收到 ${JSON.stringify(value)}。`)
  }
  return number
}

function positiveNumber(value, field) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} 必须是正数，收到 ${JSON.stringify(value)}。`)
  }
  return number
}

/* ------------------------------------------------------------------ *
 * 环境 / 接线 / 数据集
 * ------------------------------------------------------------------ */

async function assertReady(deps) {
  let status
  try {
    status = await deps.env?.status?.()
  } catch (error) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, `读取环境状态失败：${describeError(error)}`)
  }
  if (status?.ready !== true) {
    throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没准备好，无法率定。', {
      details: { hint: ENSURE_HINT, status: status ?? null },
    })
  }
}

function wiring(deps) {
  const python = deps.paths?.python
  const script = deps.paths?.script
  if (typeof deps.invokePython !== 'function' || typeof python !== 'string' || python === '' || typeof script !== 'string' || script === '') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '率定能力未接线（缺少解释器或脚本路径）。', {
      details: { hint: '这是插件装配问题，请报告。' },
    })
  }
  return { python, script }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把登记表里的数据集解析成 reader 通道参数。
 * @param {RunDeps} deps
 * @param {unknown} dataset
 * @returns {Promise<{id: string, reader: string, uri: string, timeUnits: string[]|null, updatedAt: string|null}>}
 */
async function resolveDataset(deps, dataset) {
  const id = String(dataset ?? '').trim()
  if (id === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 dataset（已登记的数据集 id）。', {
      details: { hint: '用 hydro_dataset {action:"list"} 看已登记的数据集。' },
    })
  }
  if (deps.datasets === undefined || typeof deps.datasets.get !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '数据集层未接线。')
  }
  const record = await deps.datasets.get(id)
  if (record === null || record === undefined) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 "${id}" 还没登记。`, {
      details: { hint: '先用 hydro_dataset {action:"register_local"} 登记，或用 {action:"list"} 看已有数据集。' },
    })
  }
  const reader = typeof record.reader === 'string' ? record.reader : ''
  const uri = typeof record.path === 'string' ? record.path : ''
  if (reader === '' || uri === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 "${id}" 的登记信息不完整（缺 reader 或 path）。`, {
      details: { hint: '重新登记一次即可修复（{action:"register_local"}）。' },
    })
  }
  return {
    id,
    reader,
    uri,
    timeUnits: Array.isArray(record.timeUnits) ? record.timeUnits.map(String) : null,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
  }
}

function readableRoots(config) {
  const roots = []
  if (config === null || config === undefined) return roots
  for (const key of ['cacheRoot', 'artifactsDir', 'dataRoot']) {
    const value = config[key]
    if (typeof value === 'string' && value !== '') roots.push(value)
  }
  return roots
}

function isWithin(root, target) {
  const rel = relative(resolvePath(root), resolvePath(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/* ------------------------------------------------------------------ *
 * calibrate
 * ------------------------------------------------------------------ */

/**
 * @param {any} input
 * @param {RunDeps} deps
 * @returns {Promise<any>}
 */
export async function handleCalibrate(input, deps) {
  const model = readEnum(input?.model, 'model', CALIBRATABLE_MODEL_IDS)
  const algorithm = input?.algorithm === undefined ? DEFAULT_ALGORITHM : readEnum(input.algorithm, 'algorithm', ALGORITHM_IDS)
  const loss = input?.loss === undefined ? DEFAULT_LOSS : readEnum(input.loss, 'loss', LOSSES.map((item) => item.id))
  const trainPeriod = readPeriod(input?.trainPeriod, 'trainPeriod')
  const testPeriod = readPeriod(input?.testPeriod, 'testPeriod')
  const warmupLength = positiveInteger(input?.warmupLength, 'warmupLength', DEFAULT_WARMUP, 0)
  const trainDays = daysBetween(trainPeriod[0], trainPeriod[1])
  const testDays = daysBetween(testPeriod[0], testPeriod[1])
  if (trainDays < MIN_TRAIN_DAYS) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `训练期只有 ${trainDays} 天，至少要 ${MIN_TRAIN_DAYS} 天（预热期在训练期之外，不占用训练期）。`,
      { details: { trainDays, hint: '把 trainPeriod 放宽，或换一个更长的时间范围。' } },
    )
  }
  if (testDays < MIN_TEST_DAYS) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `测试期只有 ${testDays} 天，至少要 ${MIN_TEST_DAYS} 天。`)
  }
  if (testPeriod[0] <= trainPeriod[1]) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `测试期必须晚于训练期（训练期到 ${trainPeriod[1]}，测试期从 ${testPeriod[0]} 开始）。`,
      { details: { hint: '两段重叠会让评估结果偏乐观。' } },
    )
  }

  const basinId = String(input?.basinId ?? '').trim()
  if (basinId === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 basinId（要率定的流域 id）。', {
      details: { hint: '用 hydro_catalog {action:"object_ids"} 看这个数据集有哪些流域。' },
    })
  }
  const dataset = await resolveDataset(deps, input?.dataset)

  const nParams = nParamsOf(model)
  const algorithmParams = isPlainObject(input?.algorithmParams) ? { ...input.algorithmParams } : {}
  if (algorithm === 'SCE_UA') {
    const budgetProblem = speuBudgetProblem(algorithm, nParams ?? 0, algorithmParams)
    if (budgetProblem !== null && Object.keys(algorithmParams).length > 0) {
      // 只在对用户显式给了 algorithmParams 时拦：默认值由 defaultAlgorithmParams 保证
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, budgetProblem, {
        details: {
          hint: 'SCE-UA 的 burn-in 会先评估 (2×参数数+1)×ngs 个个体；rep 不够就退化成纯抽样（上游不报错）。',
          algorithmParams,
        },
      })
    }
  }

  if (model === 'dhf') {
    const area = input?.basinArea === undefined ? null : positiveNumber(input.basinArea, 'basinArea')
    const length = input?.mainRiverLength === undefined ? null : positiveNumber(input.mainRiverLength, 'mainRiverLength')
    if (area === null || length === null) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        'dhf 模型需要 basinArea（km²）与 mainRiverLength（km）。',
        { details: { hint: '这两个量不在数据集登记表里，要显式给：dhf 用它们算汇流时间。' } },
      )
    }
  }

  const paramRangeFile = input?.paramRangeFile === undefined ? null : String(input.paramRangeFile)
  if (paramRangeFile !== null && paramRangeFile.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'paramRangeFile 不能是空字符串。')
  }

  await assertReady(deps)
  const { python, script } = wiring(deps)

  const params = {
    op: 'calibrate',
    model,
    algorithm,
    loss,
    basinId,
    trainPeriod,
    testPeriod,
    warmupLength,
    algorithmParams,
    reader: dataset.reader,
    uri: dataset.uri,
    timeUnits: dataset.timeUnits,
    qc: input?.qc !== false,
    metrics: SUPPORTED_METRICS,
  }
  if (input?.basinArea !== undefined) params.basinArea = Number(input.basinArea)
  if (input?.mainRiverLength !== undefined) params.mainRiverLength = Number(input.mainRiverLength)
  if (paramRangeFile !== null) params.paramRangeFile = paramRangeFile

  const storeParams = {
    dataset: dataset.id,
    basinId,
    model,
    algorithm,
    loss,
    warmupLength,
    trainPeriod,
    testPeriod,
    qc: params.qc,
    algorithmParams,
    paramRangeFileSha256: null,
    datasetRecordUpdatedAt: dataset.updatedAt,
  }
  const artifacts = deps.artifacts
  if (input?.reuse !== false && input?.force !== true && artifacts !== undefined && typeof artifacts.find === 'function') {
    const found = await artifacts.find({
      class: CALIBRATION_CLASS,
      kind: `${model}-${algorithm}`,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
    })
    if (found?.hit === true && isPlainObject(found.meta)) {
      const extra = isPlainObject(found.meta.extra) ? found.meta.extra : {}
      const result = isPlainObject(extra.result) ? extra.result : null
      if (result !== null) {
        return shapeCalibration(result, { ...found.meta, dir: found.dir ?? found.meta.dir }, true)
      }
    }
  }

  if (artifacts === undefined || typeof artifacts.newStaging !== 'function' || typeof artifacts.commit !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '产物库未接线（率定需要落产物）。')
  }
  const staging = await artifacts.newStaging()
  let data
  try {
    const response = await deps.invokePython({
      python,
      script,
      operation: 'hydromodel-calibrate',
      params,
      options: { artifactDir: staging.dir, timeoutMs: Number(deps.config?.calibrateTimeoutMs ?? 1_800_000) },
    })
    data = isPlainObject(response?.data) ? response.data : {}
  } catch (error) {
    await cleanup(staging)
    throw asToolError(error, '率定脚本执行失败')
  }

  const files = Array.isArray(data.files) ? data.files.filter(isPlainObject) : []
  if (files.length === 0) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '率定没有产出任何文件。')
  }
  const result = {
    model: String(data.model ?? model),
    algorithm: String(data.algorithm ?? algorithm),
    basinId: String(data.basinId ?? basinId),
    bestParams: isPlainObject(data.bestParams) ? data.bestParams : {},
    bestParamsNormalized: isPlainObject(data.bestParamsNormalized) ? data.bestParamsNormalized : null,
    bestParamsRaw: isPlainObject(data.bestParamsRaw) ? data.bestParamsRaw : null,
    objectiveValue: numberOrNull(data.objectiveValue),
    diverged: data.diverged === true,
    metrics: metricsOrNull(data.metrics),
    warmupWindow: isPlainObject(data.warmupWindow) ? data.warmupWindow : null,
    evalWindow: isPlainObject(data.evalWindow) ? data.evalWindow : null,
    nValid: Number.isInteger(data.nValid) ? data.nValid : null,
    timeUnit: typeof data.timeUnit === 'string' ? data.timeUnit : null,
    stepHours: numberOrNull(data.stepHours),
    parameterNames: Array.isArray(data.parameterNames) ? data.parameterNames.map(String) : [],
    warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : [],
  }

  let meta
  try {
    meta = await artifacts.commit({
      stagingDir: staging.dir,
      class: CALIBRATION_CLASS,
      kind: `${model}-${algorithm}`,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
      payloads: files.map((file) => ({
        name: basenameOf(String(file.path ?? file.name ?? '')),
        bytes: Number(file.bytes ?? 0),
      })),
      extra: { result },
      force: input?.force === true,
    })
  } catch (error) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.INTERNAL, `率定产物写入失败：${describeError(error)}`, {
      details: { hint: '产物库目录可能不可写；可用 hydro_workspace {action:"prune", dryRun:true} 体检。' },
    })
  }
  return shapeCalibration(result, meta, false)
}

function basenameOf(path) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index >= 0 ? path.slice(index + 1) : path
}

function numberOrNull(value) {
  // 注意：`Number(null)` 是 0、`Number('')` 也是 0——上游算不出目标函数时给的就是
  // null，若直接 Number() 会把"算不出来"显示成"目标函数等于 0"，看起来像完美拟合。
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function metricsOrNull(value) {
  /** @type {Record<string, number|null>} */
  const out = {}
  for (const name of SUPPORTED_METRICS) {
    out[name] = isPlainObject(value) ? numberOrNull(value[name]) : null
  }
  return out
}

function artifactsFromMeta(meta) {
  if (!isPlainObject(meta) || !Array.isArray(meta.payloads)) return []
  return meta.payloads
    .filter((item) => isPlainObject(item))
    .map((item) => ({
      name: String(item.name ?? ''),
      path: typeof meta.dir === 'string' ? join(meta.dir, String(item.name ?? '')) : String(item.name ?? ''),
      bytes: Number(item.bytes ?? 0),
    }))
}

function shapeCalibration(result, meta, reused) {
  return {
    action: 'calibrate',
    state: 'done',
    model: result.model,
    algorithm: result.algorithm,
    basinId: result.basinId,
    bestParams: result.bestParams,
    // 可空字段一律显式给 null：schema 里它们是 oneOf[T,null]，缺键会让宿主
    // 校验失败（复用路径尤其容易漏，因为旧产物里可能没有这些字段）。
    bestParamsNormalized: result.bestParamsNormalized ?? null,
    bestParamsRaw: result.bestParamsRaw ?? null,
    objectiveValue: result.objectiveValue ?? null,
    diverged: result.diverged === true,
    metrics: result.metrics ?? metricsOrNull(null),
    warmupWindow: result.warmupWindow ?? null,
    evalWindow: result.evalWindow ?? null,
    nValid: result.nValid ?? null,
    timeUnit: result.timeUnit ?? null,
    stepHours: result.stepHours ?? null,
    parameterNames: result.parameterNames ?? [],
    artifactId: typeof meta?.artifactId === 'string' ? meta.artifactId : null,
    artifacts: artifactsFromMeta(meta),
    reused: reused === true,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    hints: [],
  }
}

async function cleanup(staging) {
  try {
    await staging?.cleanup?.()
  } catch {
    /* 清理失败不影响主流程 */
  }
}

function asToolError(error, prefix) {
  if (error instanceof HydroToolError) return error
  const code = error?.code
  const details = error?.details ?? {}
  if (typeof code === 'string' && Object.values(ERROR_CODES).includes(code)) {
    return new HydroToolError(code, describeError(error), { details })
  }
  return new HydroToolError(ERROR_CODES.INTERNAL, `${prefix}：${describeError(error)}`)
}

/* ------------------------------------------------------------------ *
 * simulate
 * ------------------------------------------------------------------ */

/**
 * @param {any} input
 * @param {RunDeps} deps
 * @param {{ evaluate?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function handleSimulate(input, deps, options = {}) {
  const model = readEnum(input?.model, 'model', CALIBRATABLE_MODEL_IDS)
  const fromCalibrationInput = input?.fromCalibration === undefined ? null : String(input.fromCalibration)
  // period 可以省略——省略时由脚本从率定产物的测试期里恢复（evaluate 的常见用法）。
  const period = input?.period === undefined && fromCalibrationInput !== null
    ? null
    : readPeriod(input?.period, 'period')
  const warmupLength = positiveInteger(input?.warmupLength, 'warmupLength', DEFAULT_WARMUP, 0)
  const basinId = String(input?.basinId ?? '').trim()
  if (basinId === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 basinId（要模拟的流域 id）。')
  }
  const unit = input?.unit === undefined ? 'mm/d' : readEnum(input.unit, 'unit', ['mm/d', 'm^3/s'])

  const parameters = isPlainObject(input?.parameters) ? { ...input.parameters } : null
  const fromCalibration = fromCalibrationInput
  if ((parameters === null) === (fromCalibration === null)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'parameters 与 fromCalibration 必须给一个（不能都给，也不能都不给）。',
      { details: { hint: '率定过的模型用 fromCalibration 指向 calibration.json；临时试算用 parameters。' } },
    )
  }
  if (fromCalibration !== null) {
    const roots = readableRoots(deps.config)
    const absolute = isAbsolute(fromCalibration) ? fromCalibration : resolvePath(fromCalibration)
    if (roots.length > 0 && !roots.some((root) => isWithin(root, absolute))) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `fromCalibration 不在插件产物库里：${absolute}`,
        { details: { readableRoots: roots, hint: '用 hydro_calibrate 返回的 artifacts[].path。' } },
      )
    }
  }

  await assertReady(deps)
  const { python, script } = wiring(deps)
  const dataset = await resolveDataset(deps, input?.dataset)

  const params = {
    op: options.evaluate === true ? 'evaluate' : 'simulate',
    model,
    basinId,
    period,
    warmupLength,
    reader: dataset.reader,
    uri: dataset.uri,
    timeUnits: dataset.timeUnits,
    unit,
    metrics: options.evaluate === true ? readMetrics(input?.metrics) : DEFAULT_METRICS,
  }
  if (parameters !== null) params.parameters = parameters
  if (fromCalibration !== null) params.fromCalibration = fromCalibration
  if (input?.basinArea !== undefined) params.basinArea = Number(input.basinArea)

  const artifacts = deps.artifacts
  const storeParams = { dataset: dataset.id, basinId, model, period, warmupLength, unit, parameters, fromCalibration }
  if (input?.reuse !== false && input?.force !== true && artifacts !== undefined && typeof artifacts.find === 'function') {
    const found = await artifacts.find({
      class: SIMULATION_CLASS,
      kind: SIMULATE_KIND,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
    })
    if (found?.hit === true && isPlainObject(found.meta)) {
      const extra = isPlainObject(found.meta.extra) ? found.meta.extra : {}
      if (isPlainObject(extra.result)) {
        return shapeSimulation({ ...extra.result, op: params.op }, { ...found.meta, dir: found.dir ?? found.meta.dir }, true)
      }
    }
  }

  if (artifacts === undefined || typeof artifacts.newStaging !== 'function' || typeof artifacts.commit !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '产物库未接线（模拟需要落产物）。')
  }
  const staging = await artifacts.newStaging()
  let data
  try {
    const response = await deps.invokePython({
      python,
      script,
      operation: params.op === 'evaluate' ? 'hydromodel-evaluate' : 'hydromodel-simulate',
      params,
      options: { artifactDir: staging.dir, timeoutMs: Number(deps.config?.calibrateTimeoutMs ?? 1_800_000) },
    })
    data = isPlainObject(response?.data) ? response.data : {}
  } catch (error) {
    await cleanup(staging)
    throw asToolError(error, '模拟脚本执行失败')
  }
  const files = Array.isArray(data.files) ? data.files.filter(isPlainObject) : []
  if (files.length === 0) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '模拟没有产出任何文件。')
  }
  const result = {
    model: String(data.model ?? model),
    basinId: String(data.basinId ?? basinId),
    period: isPlainObject(data.period) ? data.period : { start: period[0], end: period[1] },
    unit: typeof data.unit === 'string' ? data.unit : unit,
    rows: Number.isInteger(data.rows) ? data.rows : 0,
    warmupSteps: Number.isInteger(data.warmupSteps) ? data.warmupSteps : null,
    parameters: isPlainObject(data.parameters) ? data.parameters : {},
    metrics: metricsOrNull(data.metrics),
    qsim: Array.isArray(data.qsim) ? data.qsim.filter(isPlainObject) : null,
    warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : [],
  }
  let meta
  try {
    meta = await artifacts.commit({
      stagingDir: staging.dir,
      class: SIMULATION_CLASS,
      kind: SIMULATE_KIND,
      dataset: dataset.id,
      basins: [basinId],
      params: storeParams,
      inputs: [],
      payloads: files.map((file) => ({
        name: basenameOf(String(file.path ?? file.name ?? '')),
        bytes: Number(file.bytes ?? 0),
      })),
      extra: { result },
      force: input?.force === true,
    })
  } catch (error) {
    await cleanup(staging)
    throw new HydroToolError(ERROR_CODES.INTERNAL, `模拟产物写入失败：${describeError(error)}`)
  }
  return shapeSimulation(result, meta, false)
}

function readMetrics(value) {
  if (value === undefined || value === null) return DEFAULT_METRICS
  if (!Array.isArray(value) || value.length === 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'metrics 必须是非空数组。', { details: { allowed: SUPPORTED_METRICS } })
  }
  const items = value.map((item) => String(item))
  for (const item of items) {
    if (!SUPPORTED_METRICS.includes(item)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知指标 "${item}"。`, { details: { allowed: SUPPORTED_METRICS } })
    }
  }
  return items
}

function shapeSimulation(result, meta, reused) {
  return {
    action: result.op === 'evaluate' ? 'evaluate' : 'simulate',
    state: 'done',
    model: result.model,
    basinId: result.basinId,
    period: result.period ?? { start: '', end: '' },
    unit: result.unit ?? 'mm/d',
    rows: Number.isInteger(result.rows) ? result.rows : 0,
    warmupSteps: result.warmupSteps ?? null,
    parameters: result.parameters ?? {},
    metrics: result.metrics ?? metricsOrNull(null),
    qsim: Array.isArray(result.qsim) ? result.qsim : null,
    artifactId: typeof meta?.artifactId === 'string' ? meta.artifactId : null,
    artifacts: artifactsFromMeta(meta),
    reused: reused === true,
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    hints: [],
  }
}

/**
 * `hydro_evaluate`：用率定结果在验证期跑一遍并算指标。
 * @param {any} input
 * @param {RunDeps} deps
 * @returns {Promise<any>}
 */
export async function handleEvaluate(input, deps) {
  if (input?.fromCalibration === undefined || String(input.fromCalibration).trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少参数 fromCalibration（率定产物里的 calibration.json）。', {
      details: { hint: 'hydro_calibrate 返回的 artifacts[].path 里就有它。' },
    })
  }
  const result = await handleSimulate(input, deps, { evaluate: true })
  // 复用 simulate 的执行路径，但对模型要如实报出叫的是 evaluate（否则用户以为
  // 自己选错了工具）。
  return { ...result, action: 'evaluate' }
}

/** 三个工具共用的描述尾巴（与 `DECISION_GUIDE` 一起进 description）。 */
export const RUN_DESCRIPTION_TAIL = [
  '- calibrate：在训练期率定，产物是参数 + 指标（永久保留）。',
  '- simulate：用参数（或率定结果）跑流量序列。',
  '- evaluate：用率定参数在验证期跑一遍并算指标。',
  '- 单位：模型内部一律「毫米/时间步」；观测是 m³/s 时按流域面积折算，缺面积会明确报 UNIT_MISMATCH。',
].join('\n')
/** `hydro_calibrate` 的描述。 */
export const CALIBRATE_DESCRIPTION = [
  '在训练期率定水文模型参数，返回最佳参数与训练期指标。',
  '用户说"率定一下这个流域""调参""哪个参数组合最好"时用它。',
  '典型流程：hydro_model list/describe 选模型 → 本工具率定 → hydro_evaluate 在验证期评估。',
  '- 数据从已登记的数据集读（dataset + basinId），不需要先导出文件。',
  '- 训练期与测试期都要给：训练期 ≥365 天，测试期 ≥30 天且晚于训练期。',
  '- algorithm 默认 SCE_UA（稳健）；GA 需要额外依赖；scipy 更快但容易陷局部极值。',
  '- 产物永久保留（同参数命中会直接复用，force:true 可强制重算）。',
  RUN_DESCRIPTION_TAIL,
].join('\n')

/** `hydro_simulate` 的描述。 */
export const SIMULATE_DESCRIPTION = [
  '用给定参数（或率定结果）在指定时段跑一遍水文模型，得到模拟流量序列。',
  '用户说"用这组参数跑一下""看看模拟过程线""换成验证期模拟"时用它。',
  '- parameters 与 fromCalibration 二选一：前者临时试算，后者接率定产物。',
  '- unit 默认 mm/d（径流深）；要 m³/s 时给 basinArea。',
  '- 结果序列超过 200 点只落产物、不回显逐点值（避免把响应撑爆）。',
  RUN_DESCRIPTION_TAIL,
].join('\n')

/** `hydro_evaluate` 的描述。 */
export const EVALUATE_DESCRIPTION = [
  '用率定得到的参数在验证期跑一遍，并算出 NSE/KGE/RMSE 等指标。',
  '用户说"验证一下""在测试期表现如何""算一下 NSE"时用它。',
  '- fromCalibration 指向 hydro_calibrate 产物里的 calibration.json（artifacts[].path）。',
  '- period 省略时用率定时登记的测试期。',
  '- 指标口径与 hydro_diagnose 完全一致（同一个上游函数）。',
  RUN_DESCRIPTION_TAIL,
].join('\n')
