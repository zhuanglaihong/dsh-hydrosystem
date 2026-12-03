// @ts-check
/**
 * tools/qc.logic.js — `hydro_qc` 的**纯逻辑**（specs/13）。
 *
 * 与 `inspect.logic.js` / `diagnose.logic.js` 同构：
 *   - 本文件零第三方 import（只用仓库内的零依赖模块），所以能注入 fake io / 假
 *     `invokePython` 做零外部依赖的单测；
 *   - `qc.js` 只放 `defineTool` 与参数 DSL；
 *   - `python/qc.py` 负责真正的检测、修复与落盘。
 *
 * 职责：
 *   1. 参数形状与阈值校验（specs/13 R1–R4、R17）
 *   2. DataSpec 三形态准备（dataset → 物化 CSV）、路径边界与规模前置检查（R10、R18）
 *   3. 组装请求、调用注入的 `invokePython`
 *   4. `clean` 的产物复用 / 提交（R13）
 *   5. 把 Python 结果整形为 specs/13 §2.2 的返回体
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/qc.logic
 */

import { DECISION_GUIDE } from '../../../data/guidance.js'
import { isAbsolute, resolve as resolvePath } from 'node:path'

import { DEFAULT_MAX_INLINE_SAMPLES, DEFAULT_MAX_INPUT_BYTES } from '../../../config.normalize.js'
import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import { datasetNotes, prepareDataSpec } from '../../../data/series-resolver.js'
import { isSpecPathAllowed, isWithin, readableRoots } from './dataspec-roots.js'

/** 环境不可用时的自救入口（与 inspect / diagnose 同一句话）。 */
const ENSURE_HINT = "调用 hydro_workspace({action:'ensure'}) 准备 Python 环境（约 3–8 分钟，需网络）。"

/* ------------------------------------------------------------------ *
 * 常量（单一事实来源：qc.js 从这里取）
 * ------------------------------------------------------------------ */

/** @type {readonly ['check','clean']} */
export const QC_ACTIONS = Object.freeze(/** @type {const} */ (['check', 'clean']))

/**
 * 并发标记：`check` 只读不落盘；`clean` 写产物（同槽位 rename，不能并发）。
 * @type {Readonly<Record<string, boolean>>}
 */
export const QC_CONCURRENCY = Object.freeze({ check: true, clean: false })

/** 用户面可选的检测项（`constant` 在报告里拆成 constant_fill / constant_zero）。 */
export const QC_CHECKS = Object.freeze([
  'missing', 'constant', 'spike', 'sentinel', 'range', 'time',
])

/** `fix` 合法值。`none` 只对 `check` 有意义。 */
export const QC_FIXES = Object.freeze(['none', 'mask', 'interpolate', 'smooth'])

/** `smooth` 白名单（specs/13 §2.4，全部实测可用且语义正确）。 */
export const SMOOTH_METHODS = Object.freeze([
  'moving_average', 'kalman', 'lowpass', 'FFT', 'EMA',
])

/**
 * 黑名单方法 → 面向用户的拒绝原因（不含上游内部函数名）。
 * @type {Readonly<Record<string, string>>}
 */
export const SMOOTH_BLOCKED = Object.freeze({
  ewma: '上游 0.3.0 的调用与签名不匹配，必抛 TypeError',
  rolling_mean: '与 moving_average 重复，且不参与总量平衡，总量会漂移',
  wavelet: '输出恒为非负幅值包络，无法表示负流量/负水位',
  moving_average_diff: '输出是趋势强度指标（与输入相关性 0.02），不是平滑后的序列',
  robfit: '全局二次曲线拟合，多年序列会被拟成一条抛物线',
})

/** 产物 kind（`check` 不落产物）。 */
export const QC_KIND = 'clean'

/** 产物类名。 */
export const QC_CLASS = 'qc'

const DEFAULT_PARAMETERS = Object.freeze({
  spikeSigma: 6,
  // 真机事故（2026-12-03，CAMELS `01052500` 12692 天）：只按"偏离局部中位数
  // 超过 6 倍稳健尺度"判定，会把 157 个真实洪峰（1.2%）报成尖峰。日流量是
  // 重尾序列，洪峰天然偏离中位数好几倍；毛刺的真实特征是"相对两侧邻居的倍数"。
  spikeRatio: 4,
  constantRun: 10,
  constantZeroRun: 30,
  maxMissingRun: 3,
  maxGapSteps: 3,
  allowNegative: false,
  minValue: null,
  maxValue: null,
  maxInterpolateSteps: 3,
  smoothPrefill: true,
  smoothResample: 'reject',
})

/** 工具描述里那份"决策指引"由 `DECISION_GUIDE` 统一下发（specs/05 要求）。 */
export const QC_DESCRIPTION_TAIL = DECISION_GUIDE

/* ------------------------------------------------------------------ *
 * 主入口
 * ------------------------------------------------------------------ */

/**
 * @param {Record<string, unknown>} input 工具参数
 * @param {{config?: any, io?: any, invokePython?: Function, artifacts?: any, resolveDataset?: any}} deps
 * @returns {Promise<Record<string, unknown>>}
 */
export async function handleQcAction(input, deps) {
  const safeDeps = isPlainObject(deps) ? deps : {}
  const action = readAction(input.action)
  const fix = readFix(input.fix, action)
  const checks = readChecks(input.checks)
  const requestedMethod = readSmoothMethod(input.smoothMethod, fix)
  const parameters = readParameters(input)
  const timeRange = readTimeRange(input.timeRange)

  const preparedInput = await prepareDataSpec(input.input, safeDeps)
  const spec = normalizeDataSpec(preparedInput)

  // dataset 形态的时间窗：`input.timeRange` 与顶层 `timeRange` 必须一致，
  // 否则用户以为裁了 A、实际物化了 B（specs/13 §2.1）。
  if (spec.form === 'dataset' && spec.timeRange !== null && timeRange !== null) {
    if (spec.timeRange[0] !== timeRange[0] || spec.timeRange[1] !== timeRange[1]) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        'input.timeRange 与顶层 timeRange 不一致。',
        { details: { hint: 'dataset 形态请在 input.timeRange 里给区间；两者都给时必须是同一区间。' } },
      )
    }
  }
  const effectiveTimeRange = spec.form === 'dataset' ? (timeRange ?? spec.timeRange) : timeRange

  const maxInlineSamples = normalizeMaxInlineSamples(safeDeps.config?.maxInlineSamples)
  const maxInputBytes = normalizeMaxInputBytes(safeDeps.config?.maxInputBytes)
  const allowOutside = safeDeps.config?.allowDataOutsideWorkspace === true
  assertInlineLength(spec, maxInlineSamples)

  if (spec.form === 'inline' && fix !== 'none') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${fix} 需要时间轴，而 inline 形态没有时间戳。`,
      { details: { hint: '请改成 path 形态（两列 time,value 的 CSV）或 dataset 形态。' } },
    )
  }

  // 路径解析与边界（R18）。
  /** @type {string|undefined} */
  let workspaceRoot
  let resolvedSpec = spec
  if (spec.form === 'path' && spec.path !== null) {
    workspaceRoot = await resolveWorkspaceRoot(safeDeps)
    const absolute = isAbsolute(spec.path) ? resolvePath(spec.path) : resolvePath(workspaceRoot, spec.path)
    if (!isSpecPathAllowed(absolute, { workspaceRoot, allowOutside, config: safeDeps.config })) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `input.path 越界：${spec.path} 解析为 ${absolute}，不在会话工作区 ${workspaceRoot} 内。`,
        {
          details: {
            field: 'input.path',
            path: spec.path,
            resolvedPath: absolute,
            workspaceRoot,
            readableRoots: readableRoots(safeDeps.config),
            hint: '把数据放进会话工作区（用相对路径），或显式开启 config.allowDataOutsideWorkspace 后重试。',
          },
        },
      )
    }
    resolvedSpec = { ...spec, path: absolute }
  } else if (spec.form === 'dataset' && spec.path !== null) {
    // dataset 形态的 path 是插件自己物化出来的缓存文件，不需要会话工作目录；
    // 但仍要确认它落在插件自有根里（防止被伪造的 DataSpec 指向任意位置）。
    const absolute = isAbsolute(spec.path) ? resolvePath(spec.path) : spec.path
    if (!readableRoots(safeDeps.config).some((root) => isWithin(root, absolute))) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `dataset 形态的物化文件不在插件缓存里：${absolute}`,
        { details: { hint: '这是实现/接线问题；重新调用或报告。', readableRoots: readableRoots(safeDeps.config) } },
      )
    }
    resolvedSpec = { ...spec, path: absolute }
  }

  await assertEnvironmentReady(safeDeps)
  const { python, script } = assertWiring(safeDeps)

  const requestParams = buildRequestParams({
    action, spec: resolvedSpec, checks, fix, smoothMethod: requestedMethod, parameters, timeRange: effectiveTimeRange,
  })
  if (workspaceRoot !== undefined) {
    requestParams.workspaceRoot = workspaceRoot
    requestParams.allowDataOutsideWorkspace = allowOutside
  }
  const allowedRoots = readableRoots(safeDeps.config)
  if (allowedRoots.length > 0) requestParams.allowedRoots = allowedRoots
  if (spec.form !== 'inline') requestParams.maxInputBytes = maxInputBytes

  const artifacts = safeDeps.artifacts
  const isClean = action === 'clean'
  const storeParams = isClean
    ? await buildStoreParams({ spec, checks, fix, smoothMethod: requestedMethod, parameters, timeRange: effectiveTimeRange, io: safeDeps.io })
    : null

  if (isClean && input.reuse !== false && input.force !== true && artifacts !== undefined) {
    const found = await artifacts.find({
      class: QC_CLASS,
      kind: QC_KIND,
      dataset: storeParams.dataset,
      basins: storeParams.basins,
      params: storeParams,
      inputs: [],
    })
    if (found?.hit === true && isPlainObject(found.meta)) {
      // 复用必须把**上次的完整结论**还回去（report + summary/volume/upstream
      // + rows/timeRange/interval/verdict），否则用户第二次 clean 同样的参数
      // 会拿到 rows:0、verdict 回落成 clean 的空壳报告。
      const extra = isPlainObject(found.meta.extra) ? found.meta.extra : {}
      const cached = isPlainObject(extra.result) ? extra.result : { report: extra.report ?? null }
      return shapeResult({
        action,
        echo: resolvedSpec,
        data: cachedPayload(cached, extra),
        meta: { ...found.meta, dir: found.dir ?? found.meta.dir },
        files: filesFromMeta(found.meta),
        reused: true,
        notes: [],
        cached,
      })
    }
  }

  let stagingDir = null
  let staging = null
  if (isClean) {
    if (artifacts === undefined || typeof artifacts.newStaging !== 'function') {
      throw new HydroToolError(ERROR_CODES.INTERNAL, '产物库未接线（clean 需要落产物）。')
    }
    staging = await artifacts.newStaging()
    stagingDir = staging.dir
    requestParams.artifactDir = stagingDir
  }

  let response
  try {
    response = await safeDeps.invokePython({
      python,
      script,
      operation: action === 'check' ? 'qc-check' : 'qc-clean',
      params: requestParams,
      options: stagingDir === null ? {} : { artifactDir: stagingDir },
    })
  } catch (error) {
    if (staging !== null) await cleanupStaging(staging)
    if (isHydroToolError(error)) throw error
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `质检脚本执行失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  const data = isPlainObject(response?.data) ? response.data : {}
  // 信封 warnings 已经落在 result.warnings（事实），这里只放"该怎么做"的提示；
  // 同一个字符串同时进 warnings 和 hints 会让调用方以为有两件事，故不再复制。
  const notes = [...datasetNotes(preparedInput)]

  if (!isClean) {
    return shapeResult({ action, echo: resolvedSpec, data, meta: null, files: [], reused: false, notes })
  }

  const files = Array.isArray(data.files) ? data.files.filter(isPlainObject) : []
  if (files.length === 0) {
    await cleanupStaging(staging)
    throw new HydroToolError(
      ERROR_CODES.UPSTREAM_ERROR,
      '质检没有产出任何文件。',
      { details: { hint: '检查输入是否为空，或先用 action:"check" 确认数据可读。' } },
    )
  }

  /** @type {Record<string, any>} */
  let meta
  try {
    meta = await artifacts.commit({
      stagingDir,
      class: QC_CLASS,
      kind: QC_KIND,
      dataset: storeParams.dataset,
      basins: storeParams.basins,
      params: storeParams,
      inputs: [],
      payloads: files.map((file) => ({ name: String(file.name), bytes: Number(file.bytes) })),
      extra: {
        report: data.report ?? null,
        interval: typeof data.interval === 'string' ? data.interval : null,
        fix,
        smoothMethod: requestedMethod,
        // 完整结论：复用时要原样还回 summary/volume/upstream/resampled，
        // 以及 rows/timeRange/interval/verdict 这些只在信封里出现、不落 report 的字段。
        result: {
          report: data.report ?? null,
          rows: Number.isInteger(data.rows) ? data.rows : 0,
          timeRange: isPlainObject(data.timeRange) ? data.timeRange : null,
          interval: typeof data.interval === 'string' ? data.interval : null,
          verdict: typeof data.verdict === 'string' ? data.verdict : null,
          warnings: Array.isArray(data.warnings) ? data.warnings.map(String) : [],
          summary: isPlainObject(data.summary) ? data.summary : {},
          volume: isPlainObject(data.volume) ? data.volume : null,
          upstream: isPlainObject(data.upstream) ? data.upstream : null,
          resampled: isPlainObject(data.resampled) ? data.resampled : null,
          fix: typeof data.fix === 'string' ? data.fix : fix,
        },
      },
      force: input.force === true,
    })
  } catch (error) {
    await cleanupStaging(staging)
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `质检产物写入失败：${error instanceof Error ? error.message : String(error)}`,
      {
        details: {
          hint: '产物库目录可能不可写或已损坏；可用 hydro_workspace {action:"prune", dryRun:true} 先体检。',
        },
        cause: error,
      },
    )
  }

  return shapeResult({ action, echo: resolvedSpec, data, meta, files, reused: false, notes })
}

/* ------------------------------------------------------------------ *
 * 参数校验
 * ------------------------------------------------------------------ */

function readAction(value) {
  const action = value === undefined ? 'check' : String(value)
  if (!QC_ACTIONS.includes(action)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知 action "${action}"。`, {
      details: { hint: `可用：${QC_ACTIONS.join(', ')}。check 只报告，clean 报告并修复。` },
    })
  }
  return action
}

function readFix(value, action) {
  if (value === undefined || value === null) return action === 'check' ? 'none' : 'mask'
  const fix = String(value)
  if (!QC_FIXES.includes(fix)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知 fix "${fix}"。`, {
      details: { hint: `可用：${QC_FIXES.join(', ')}。` },
    })
  }
  if (action === 'check' && fix !== 'none') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      "action:'check' 只报告，不接受修复档。",
      { details: { hint: "要修复请用 action:'clean', fix:'mask'（默认）。" } },
    )
  }
  if (action === 'clean' && fix === 'none') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      "action:'clean' 不接受 fix:'none'。",
      { details: { hint: "只报告请用 action:'check'；要修复用 mask / interpolate / smooth。" } },
    )
  }
  return fix
}

function readChecks(value) {
  if (value === undefined || value === null) return [...QC_CHECKS]
  if (!Array.isArray(value) || value.length === 0) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'checks 必须是非空数组。', {
      details: { allowed: [...QC_CHECKS], hint: '省略则跑全部六类检测。' },
    })
  }
  const names = []
  for (const item of value) {
    if (!QC_CHECKS.includes(String(item))) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知检测项 "${item}"。`, {
        details: { allowed: [...QC_CHECKS] },
      })
    }
    if (!names.includes(String(item))) names.push(String(item))
  }
  return names
}

function readSmoothMethod(value, fix) {
  if (fix !== 'smooth') return null
  if (value === undefined || value === null || String(value) === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, "fix:'smooth' 需要 smoothMethod。", {
      details: { allowed: [...SMOOTH_METHODS] },
    })
  }
  const method = String(value)
  if (Object.prototype.hasOwnProperty.call(SMOOTH_BLOCKED, method)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `smoothMethod="${method}" 不可用：${SMOOTH_BLOCKED[method]}。`,
      { details: { allowed: [...SMOOTH_METHODS] } },
    )
  }
  if (!SMOOTH_METHODS.includes(method)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知 smoothMethod "${method}"。`, {
      details: { allowed: [...SMOOTH_METHODS] },
    })
  }
  return method
}

function readParameters(input) {
  /** @type {Record<string, any>} */
  const parameters = { ...DEFAULT_PARAMETERS }

  for (const key of ['constantRun', 'constantZeroRun', 'maxMissingRun', 'maxGapSteps']) {
    const raw = input[key]
    if (raw === undefined) continue
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 2) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${key} 必须是 >= 2 的整数。`, {
        details: { allowed: '整数 >= 2' },
      })
    }
    parameters[key] = raw
  }

  if (input.spikeSigma !== undefined) {
    const value = input.spikeSigma
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'spikeSigma 必须是有限正数。', {
        details: { allowed: '(0, +inf)' },
      })
    }
    parameters.spikeSigma = value
  }

  if (input.spikeRatio !== undefined) {
    const value = input.spikeRatio
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 1) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'spikeRatio 必须是 > 1 的有限数。', {
        details: {
          allowed: '(1, +inf)',
          why: '它是"尖峰值 / 两侧邻居"的倍数下限；<= 1 等于关掉幅度判据。',
        },
      })
    }
    parameters.spikeRatio = value
  }

  if (input.maxInterpolateSteps !== undefined) {
    const value = input.maxInterpolateSteps
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'maxInterpolateSteps 必须是 >= 0 的整数。')
    }
    parameters.maxInterpolateSteps = value
  }

  if (input.allowNegative !== undefined) parameters.allowNegative = input.allowNegative === true
  if (input.smoothPrefill !== undefined) parameters.smoothPrefill = input.smoothPrefill !== false
  if (input.smoothResample !== undefined) {
    const value = String(input.smoothResample)
    if (value !== 'reject' && value !== 'median') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, "smoothResample 只能是 'reject' 或 'median'。")
    }
    parameters.smoothResample = value
  }

  for (const key of ['minValue', 'maxValue']) {
    const raw = input[key]
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${key} 必须是有限数字或 null。`)
    }
    parameters[key] = raw
  }
  if (parameters.minValue !== null && parameters.maxValue !== null
      && parameters.minValue > parameters.maxValue) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'minValue 不能大于 maxValue。', {
      details: { minValue: parameters.minValue, maxValue: parameters.maxValue },
    })
  }
  return parameters
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/

function readTimeRange(value) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length !== 2) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'timeRange 必须是 [起始, 结束] 两个日期。')
  }
  const [start, end] = value.map(normalizeDate)
  if (start > end) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `timeRange 的起点晚于终点（${start} > ${end}）。`,
    )
  }
  return [start, end]
}

function normalizeDate(raw) {
  const text = String(raw).trim()
  const match = DATE_PATTERN.exec(text)
  if (match === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `timeRange 里的 "${text}" 不是合法日期（要 YYYY-MM-DD）。`,
    )
  }
  const [, year, month, day] = match.map(Number)
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (month < 1 || month > 12 || day < 1 || day > maxDay) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `timeRange 里的 "${text}" 不是合法日期（${year} 年 ${month} 月只有 ${maxDay} 天）。`,
    )
  }
  return `${match[1]}-${match[2]}-${match[3]}`
}

/* ------------------------------------------------------------------ *
 * DataSpec 与前置规模检查
 * ------------------------------------------------------------------ */

function normalizeDataSpec(prepared) {
  if (!isPlainObject(prepared)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'input 必须是对象（DataSpec）。')
  }
  const path = typeof prepared.path === 'string' ? prepared.path : null
  const inline = Array.isArray(prepared.inline) ? prepared.inline : null
  const hasPath = path !== null
  const hasInline = inline !== null
  const unit = typeof prepared.unit === 'string' && prepared.unit !== '' ? prepared.unit : null
  const dataset = typeof prepared.dataset === 'string' && prepared.dataset !== '' ? prepared.dataset : null
  if (dataset === null && hasPath === hasInline) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'input 必须是 path / inline / dataset 之一。',
      { details: { hint: 'path 给文件路径；inline 给数字数组；dataset 给 {dataset,basinId,variable}。' } },
    )
  }
  return {
    // dataset 形态在 JS 侧已经物化成 CSV（`path` 指向物化缓存），但语义上
    // 它仍是 dataset：回显要照实说 dataset，边界豁免也走"插件自有根"。
    form: dataset !== null ? 'dataset' : (hasPath ? 'path' : 'inline'),
    path,
    inline,
    unit,
    column: typeof prepared.column === 'string' ? prepared.column : null,
    timeColumn: typeof prepared.timeColumn === 'string' ? prepared.timeColumn : null,
    dataset,
    basinId: typeof prepared.basinId === 'string' ? prepared.basinId : null,
    variable: typeof prepared.variable === 'string' ? prepared.variable : null,
    timeRange: Array.isArray(prepared.timeRange) && prepared.timeRange.length === 2
      ? /** @type {[string, string]} */ (prepared.timeRange.map(String))
      : null,
  }
}

function assertInlineLength(spec, maxInlineSamples) {
  if (spec.form !== 'inline' || spec.inline === null) return
  if (spec.inline.length > maxInlineSamples) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `inline 数组有 ${spec.inline.length} 个值，超过上限 ${maxInlineSamples}。`,
      { details: { limit: maxInlineSamples, hint: '大序列请用 path 形态的 CSV。' } },
    )
  }
}

/* ------------------------------------------------------------------ *
 * 环境与请求
 * ------------------------------------------------------------------ */

/**
 * 从可选服务取得会话工作目录（与 inspect / diagnose 同一套约定）。
 * @returns {Promise<string>}
 */
async function resolveWorkspaceRoot(deps) {
  if (typeof deps.workingDirectory?.ensure !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '无法解析 path：会话工作目录服务不可用（缺少 deps.workingDirectory.ensure）。',
      {
        details: {
          hint: '这是接线问题：path 必须相对会话工作目录解析。请确认注册层从 ctx.get("workingDirectory") 注入了服务。',
        },
      },
    )
  }
  /** @type {unknown} */
  let directory
  try {
    directory = await deps.workingDirectory.ensure(deps.agent, deps.signal)
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `无法确定会话工作目录：${summarizeError(error)}。`,
      { cause: error, details: { hint: '若会话目录已被删除，先切回一个存在的目录再重试。' } },
    )
  }
  if (typeof directory !== 'string' || directory === '' || !isAbsolute(directory)) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `会话工作目录服务返回了无效路径：${String(directory)}（需要非空绝对路径）。`,
      { details: { hint: '这是接线问题；请检查 workingDirectory 服务的实现。' } },
    )
  }
  return resolvePath(directory)
}

async function assertEnvironmentReady(deps) {
  if (typeof deps.env?.status !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '无法确认 Python 环境状态：环境层未接线（缺少 deps.env.status）。',
      { details: { hints: [ENSURE_HINT], hint: ENSURE_HINT } },
    )
  }
  /** @type {{ready?: boolean, hints?: unknown}} */
  let status
  try {
    status = await deps.env.status()
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `无法确认 Python 环境是否就绪：${summarizeError(error)}。`,
      { cause: error, details: { hints: [ENSURE_HINT], hint: ENSURE_HINT } },
    )
  }
  if (isPlainObject(status) && status.ready === true) return
  const hints = Array.isArray(status?.hints) ? status.hints.map(String) : []
  hints.push(ENSURE_HINT)
  throw new HydroToolError(
    ERROR_CODES.ENV_NOT_READY,
    'Python 环境尚未就绪，质检需要 hydroutils 与 hydrodatasource 的 clean 层。',
    { details: { hints, hint: hints[hints.length - 1] } },
  )
}

function assertWiring(deps) {
  if (typeof deps.invokePython !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '质检工具未接线（缺少 deps.invokePython）。', {
      details: { hint: '这是接线问题；请检查插件装配顺序（bridge/invoke）。' },
    })
  }
  const python = typeof deps.paths?.python === 'string' ? deps.paths.python : ''
  const script = typeof deps.paths?.script === 'string' ? deps.paths.script : ''
  if (python === '' || script === '') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '质检工具未接线（缺少解释器或脚本路径：deps.paths.python / deps.paths.script）。',
      { details: { hint: '这是接线问题；环境就绪后由 index.js 解析 venv 解释器路径。' } },
    )
  }
  return { python, script }
}

function buildRequestParams({ action, spec, checks, fix, smoothMethod, parameters, timeRange }) {
  /** @type {Record<string, unknown>} */
  const params = {
    op: action === 'check' ? 'qc_check' : 'qc_clean',
    action,
    // 判据是「有没有物化后的 path」，不是 `form`：dataset 形态在 JS 侧已经
    // 物化成 `<cacheRoot>/series/<key>.csv`，`form` 仍是 'dataset'（回显要照实
    // 说 dataset），但它必须按 path 下发。真机事故（2026-12-03，CAMELS 验收）：
    // 按 `form === 'path'` 分支会让 dataset 形态落到 inline 分支、下发
    // `inline: null` → Python 报「input.inline 必须是数字数组」。
    input: spec.path !== null && spec.path !== undefined
      ? { form: 'path', path: spec.path, timeColumn: spec.timeColumn, column: spec.column }
      : { form: 'inline', inline: spec.inline },
    checks,
    fix,
    parameters,
  }
  if (smoothMethod !== null) params.smoothMethod = smoothMethod
  if (timeRange !== null) params.timeRange = timeRange
  return params
}

async function buildStoreParams({ spec, checks, fix, smoothMethod, parameters, timeRange, io }) {
  const dataset = spec.dataset ?? autoDatasetName(spec)
  const basins = spec.basinId !== null ? [spec.basinId] : []
  return {
    dataset,
    basins,
    checks,
    fix,
    smoothMethod,
    parameters,
    timeRange,
    form: spec.form,
    unit: spec.unit,
    sourceSignature: await sourceSignature(spec, io),
  }
}

function autoDatasetName(spec) {
  if (spec.path === null) return '_local'
  const normalized = spec.path.replace(/\\/g, '/')
  const parent = normalized.slice(0, normalized.lastIndexOf('/')) || '/'
  const name = parent.split('/').filter(Boolean).pop() ?? 'local'
  let hash = 0
  for (let index = 0; index < spec.path.length; index += 1) {
    hash = (hash * 31 + spec.path.charCodeAt(index)) >>> 0
  }
  return `auto-${name}-${hash.toString(16).padStart(8, '0').slice(0, 8)}`
}

async function sourceSignature(spec, io) {
  if (spec.form === 'inline') {
    return `inline:${spec.inline?.length ?? 0}:${spec.unit ?? ''}`
  }
  if (spec.dataset !== null) {
    return `dataset:${spec.dataset}:${spec.basinId ?? ''}:${spec.variable ?? ''}`
  }
  if (io?.fs?.stat !== undefined && spec.path !== null) {
    try {
      const stat = await io.fs.stat(spec.path)
      return `file:${spec.path}:${Number(stat?.size ?? 0)}:${Math.round(Number(stat?.mtimeMs ?? 0))}`
    } catch {
      return `file:${spec.path}`
    }
  }
  return `file:${spec.path ?? ''}`
}

/* ------------------------------------------------------------------ *
 * 结果整形
 * ------------------------------------------------------------------ */

/**
 * 把产物 meta 里缓存的结论还原成"像 Python 刚返回的 data"。
 *
 * report.json 里只有 checks/summary/upstream/volume 等，rows/timeRange/interval/
 * verdict 只存在于信封里，所以它们由 `extra.result` 快照提供；老产物（快照之前
 * 写下的）没有这些键，则从 `extra.interval`、`summary.rowsIn` 与 checks 反推，
 * 保证复用路径不会给出 rows:0 / verdict:clean 这种与上次不一致的结论。
 *
 * @param {Record<string, any>} cached
 * @param {Record<string, any>} extra
 * @returns {Record<string, any>}
 */
function cachedPayload(cached, extra) {
  const report = isPlainObject(cached.report) ? cached.report : {}
  /** @type {Record<string, any>} */
  const payload = { ...report }
  const passthrough = ['summary', 'volume', 'upstream', 'resampled', 'fix', 'rows', 'timeRange', 'interval', 'verdict', 'warnings']
  for (const key of passthrough) {
    if (cached[key] !== undefined && cached[key] !== null) payload[key] = cached[key]
    else if (extra[key] !== undefined && extra[key] !== null) payload[key] = extra[key]
  }
  if (!Number.isInteger(payload.rows)) {
    const rowsIn = isPlainObject(payload.summary) ? payload.summary.rowsIn : null
    payload.rows = Number.isInteger(rowsIn) ? rowsIn : 0
  }
  if (typeof payload.interval !== 'string' && typeof extra.interval === 'string') {
    payload.interval = extra.interval
  }
  if (typeof payload.verdict !== 'string') {
    const checks = Array.isArray(payload.checks) ? payload.checks : []
    const hasMajor = checks.some((entry) => isPlainObject(entry) && entry.severity === 'major')
    const applied = typeof payload.fix === 'string' && payload.fix !== 'none'
    payload.verdict = hasMajor ? (applied ? 'fixed' : 'dirty') : 'clean'
  }
  return payload
}

function shapeResult({ action, echo, data, meta, files, reused, notes, cached }) {
  const payload = isPlainObject(data) ? data : {}
  const remembered = isPlainObject(cached) ? cached : {}
  /** @type {string[]} */
  const hints = []
  if (reused) hints.push('命中已有产物（同参数、同源数据签名），本次没有重跑 Python。')
  hints.push(...notes)

  const checks = Array.isArray(payload.checks) ? payload.checks : []
  /** @type {Record<string, unknown>} */
  const result = {
    action,
    input: projectEcho(echo),
    rows: Number.isInteger(payload.rows) ? payload.rows : 0,
    timeRange: isPlainObject(payload.timeRange)
      ? payload.timeRange
      : { start: null, end: null },
    interval: typeof payload.interval === 'string' ? payload.interval : null,
    checks: checks.map(normalizeCheckEntry),
    verdict: typeof payload.verdict === 'string' ? payload.verdict : 'clean',
    warnings: Array.isArray(payload.warnings) ? payload.warnings.map(String) : [],
    hints,
  }

  if (action === 'clean') {
    const summary = isPlainObject(payload.summary) ? payload.summary : remembered.summary
    result.fix = typeof payload.fix === 'string'
      ? payload.fix
      : (typeof remembered.fix === 'string' ? remembered.fix : null)
    // summary 在 schema 里是对象（不是 null）：复用旧产物时必须还原上次的值。
    result.summary = isPlainObject(summary) ? summary : {}
    result.upstream = isPlainObject(payload.upstream)
      ? payload.upstream
      : (isPlainObject(remembered.upstream) ? remembered.upstream : { cleaner: null, method: null })
    result.volume = isPlainObject(payload.volume)
      ? payload.volume
      : (isPlainObject(remembered.volume) ? remembered.volume : { observed: null, interpolated: null, output: null })
    result.resampled = isPlainObject(payload.resampled)
      ? payload.resampled
      : (isPlainObject(remembered.resampled) ? remembered.resampled : null)
    const dir = typeof meta?.dir === 'string' ? meta.dir : null
    const artifactFiles = files.map((file) => ({
      name: String(file.name),
      path: dir === null ? '' : `${dir}/${String(file.name)}`,
      class: QC_CLASS,
      kind: QC_KIND,
      bytes: Number(file.bytes ?? 0),
      timeUnit: typeof result.interval === 'string' ? result.interval : null,
    }))
    result.artifactId = artifactFiles.length > 0 ? String(meta?.key ?? meta?.artifactId ?? '') : ''
    result.artifacts = artifactFiles
    result.reused = reused === true
  }
  return result
}

function projectEcho(spec) {
  if (spec.dataset !== null) {
    /** @type {Record<string, unknown>} */
    const echo = {
      form: 'dataset',
      dataset: spec.dataset,
      basinId: spec.basinId,
      variable: spec.variable,
    }
    if (spec.timeRange !== null) echo.timeRange = spec.timeRange
    if (spec.unit !== null) echo.unit = spec.unit
    return echo
  }
  if (spec.form === 'path') {
    /** @type {Record<string, unknown>} */
    const echo = { form: 'path', path: spec.path }
    if (spec.unit !== null) echo.unit = spec.unit
    return echo
  }
  /** @type {Record<string, unknown>} */
  const echo = { form: 'inline', inline: spec.inline }
  if (spec.unit !== null) echo.unit = spec.unit
  return echo
}

function normalizeCheckEntry(entry) {
  const input = isPlainObject(entry) ? entry : {}
  return {
    id: String(input.id ?? ''),
    label: String(input.label ?? ''),
    severity: String(input.severity ?? 'major'),
    count: Number.isInteger(input.count) ? input.count : 0,
    hitsByCheck: Number.isInteger(input.hitsByCheck) ? input.hitsByCheck : 0,
    samples: Array.isArray(input.samples) ? input.samples.map(normalizeSample) : [],
    truncated: input.truncated === true,
  }
}

function normalizeSample(sample) {
  const item = isPlainObject(sample) ? sample : {}
  if (typeof item.at === 'string') {
    return { at: item.at, value: typeof item.value === 'number' ? item.value : null }
  }
  return {
    start: String(item.start ?? ''),
    end: String(item.end ?? ''),
    length: Number.isInteger(item.length) ? item.length : 0,
  }
}

/* ------------------------------------------------------------------ *
 * 杂项
 * ------------------------------------------------------------------ */

function filesFromMeta(meta) {
  const files = Array.isArray(meta?.files) ? meta.files : []
  return files.filter(isPlainObject).map((file) => ({
    name: String(file.name),
    bytes: Number(file.bytes ?? 0),
  }))
}

async function cleanupStaging(staging) {
  if (staging === null || staging === undefined) return
  try {
    if (typeof staging.dispose === 'function') await staging.dispose()
    else if (typeof staging.remove === 'function') await staging.remove()
  } catch {
    /* 清理失败不改变主流程结论 */
  }
}

function normalizeMaxInlineSamples(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_INLINE_SAMPLES
}

function normalizeMaxInputBytes(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_INPUT_BYTES
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把任意错误压成一句能进 message 的话（`Error` 取 message，其余 String）。
 * @param {unknown} error
 * @returns {string}
 */
function summarizeError(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message !== '') {
    return error.message
  }
  return typeof error === 'string' ? error : '未知错误'
}