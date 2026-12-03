// @ts-check
/**
 * tools/series.logic.js — `hydro_series` 的**纯逻辑**（specs/12 §2.2）。
 *
 * 职责：参数校验 → 取登记表记录 → 组请求 → 落产物（`series` 产物类）→ 结果整形。
 *
 * 三条硬约束（都是真机/审阅逼出来的，别凭直觉放宽）：
 *   1. **`timeRange` 与 `gageIds`/`stationIds` 必填非空**。不存在"省略=全部"：
 *      上游 cache 稀疏时是"整段切片 + 逐 batch 建缓存"的密集 IO，CAMELS 671×35 年
 *      一次全量会 OOM 或跑几十分钟（specs/12 R3）。
 *   2. **规模守卫**：`对象数 × 时间步数 × 变量数 > maxSeriesCells`（默认 1e8）直接拒绝，
 *      不静默截断——静默截断会让人拿着半段数据算出漂亮的指标。
 *   3. `read_rsvr_inflow` 豁免 `timeRange`/`variables`/`gageIds`：上游
 *      `RsvrInflowReader.read_rsvr_inflow(self)` 没有任何参数，要求调用方给时间范围是假装能过滤。
 *
 * @module dsh-hydrosystem/packages/hydrodataset/tools/series.logic
 */

import { ERROR_CODES, HydroToolError } from '../../../bridge/errors.js'
import { readDatasetRecord } from '../../../data/registry.js'
import { TIME_UNITS } from '../../../data/readers.js'

/** 合法 action（顺序即文档顺序）。 */
export const SERIES_ACTIONS = Object.freeze(
  /** @type {const} */ ([
    'read_ts',
    'read_multi',
    'read_forecast',
    'read_station_ts',
    'read_grdc',
    'read_rsvr_inflow',
  ]),
)

/**
 * 并发标记：六个 action **全部串行**。
 *
 * 理由：都要写产物（`series` 类），而产物提交是"同槽位 rename"——并发同 key 会互相
 * 覆盖 staging 目录。省下来的那点并发收益不值得引入一类难复现的竞态。
 *
 * @type {Readonly<Record<string, boolean>>}
 */
export const SERIES_CONCURRENCY = Object.freeze({
  read_ts: false,
  read_multi: false,
  read_forecast: false,
  read_station_ts: false,
  read_grdc: false,
  read_rsvr_inflow: false,
})

/** action → Python 侧 op。 */
const ACTION_OPS = Object.freeze({
  read_ts: 'series_read',
  read_multi: 'series_read_multi',
  read_forecast: 'series_read',
  read_station_ts: 'series_read',
  read_grdc: 'series_read',
  read_rsvr_inflow: 'series_read',
})

/**
 * `read_station_ts` / `read_grdc` 用 `stationIds`，其余用 `gageIds`。
 *
 * @type {Readonly<Record<string, 'gageIds'|'stationIds'>>}
 */
const ID_FIELD_BY_ACTION = Object.freeze({
  read_ts: 'gageIds',
  read_multi: 'gageIds',
  read_forecast: 'gageIds',
  read_station_ts: 'stationIds',
  read_grdc: 'stationIds',
})

/**
 * 每个 action 只对特定 reader 成立（specs/12 §2.5）。
 *
 * 上游的读方法长在不同类上：`read_station_ts_xrdataset` 只有
 * `StationHydroDataset` 有、`read_streamflow_xrdataset` 只有 `Grdc` 有、
 * `read_forecast_xrdataset` 只有 `SelfMadeForecastDataset` 有。不先拦，
 * 用户会拿到 `AttributeError: 'SelfMadeHydroDataset' object has no attribute …`
 * 这种既看不懂也修不了的 INTERNAL（审阅抓到的 P1）。
 *
 * 值为 null 表示不限（`read_ts` 走各 reader 自己的读法）。
 *
 * @type {Readonly<Record<string, readonly string[]|null>>}
 */
const ACTION_REQUIRED_READER = Object.freeze({
  read_ts: null,
  read_multi: null,
  read_forecast: Object.freeze(['forecast']),
  read_station_ts: Object.freeze(['station']),
  read_grdc: Object.freeze(['grdc']),
  read_rsvr_inflow: Object.freeze(['rsvrinflow']),
})

/**
 * @typedef {object} SeriesDeps
 * @property {import('../../../config.normalize.js').ResolvedConfig} config
 * @property {any} io
 * @property {() => Promise<string|null>} [getWorkspaceRoot]
 * @property {any} [artifacts] - 产物库（`createArtifactStore` 的返回值）。
 * @property {(script: string, params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{data?: Record<string, unknown>, artifacts?: Array<Record<string, unknown>>, warnings?: string[]}>} [invoke]
 */

/**
 * 执行一个 series 动作。
 *
 * @param {Record<string, unknown>} args
 * @param {SeriesDeps} deps
 * @returns {Promise<Record<string, unknown>>}
 */
export async function handleSeriesAction(args, deps) {
  const params = isPlainObject(args) ? args : {}
  const action = assertAction(params.action)
  const records = await resolveRecords(action, params, deps)

  assertReaderApplicable(action, records)

  const idField = ID_FIELD_BY_ACTION[action]
  const ids = action === 'read_rsvr_inflow' ? [] : assertIdList(params, idField, action)
  const variables = action === 'read_rsvr_inflow' ? [] : assertVariables(params.variables, action)
  const timeRange = action === 'read_rsvr_inflow' ? null : assertTimeRange(params.timeRange, action)
  const timeUnit = resolveTimeUnit(action, params, records)
  const basinsFilter = action === 'read_rsvr_inflow' ? readOptionalStringList(params.basins, 'basins') : null

  if (timeRange !== null) {
    assertScale({ records, ids, variables, timeRange, timeUnit, config: deps.config })
  }

  /** @type {Record<string, unknown>} */
  const request = {
    op: ACTION_OPS[action],
    // Python 侧一个入口覆盖多个 action：read_multi 内部对每个数据集都按 read_ts 读。
    action: action === 'read_multi' ? 'read_ts' : action,
    variables,
  }
  if (action === 'read_multi') {
    // 跨数据集时把每个数据集的 reader/uri 一起下发；单数据集走顶层三个字段。
    request.datasets = records.map((record) => ({
      id: record.id,
      reader: record.reader,
      uri: record.path,
      timeUnits: record.timeUnits,
    }))
  } else {
    request.reader = primaryForRequest(records).reader
    request.uri = primaryForRequest(records).path
    request.timeUnits = primaryForRequest(records).timeUnits
  }
  if (ids.length > 0) request[idField] = ids
  if (timeRange !== null) request.timeRange = timeRange
  if (timeUnit !== null) request.timeUnit = timeUnit
  if (basinsFilter !== null) request.basins = basinsFilter

  const primary = records[0]
  const basinsForSlot = ids.length > 0 ? ids : (basinsFilter ?? [])
  const kind = `${action.replace(/_/g, '-')}`
  const storeParams = buildStoreParams({
    action,
    ids,
    variables,
    timeRange,
    timeUnit,
    records,
    basinsFilter,
    sourceSignature: await sourceSignature(records, deps.io),
  })

  // 1. 复用（specs/12 R8）：同参数 + 同源签名 → 不重跑 Python、不重落盘。
  if (params.reuse !== false && params.force !== true && deps.artifacts !== undefined) {
    const found = await deps.artifacts.find({
      class: 'series',
      kind,
      dataset: primary.id,
      basins: basinsForSlot,
      params: storeParams,
      inputs: [],
    })
    // 早期版本会把"空结果"当成功落盘（timeSteps 0 的 22 字节 CSV），那份产物会一直被复用，
    // 让"数据不存在"永久伪装成"读到 0 行"（真机盲测 2026-12-03 抓到）。空产物一律不复用。
    const cachedSummary = isPlainObject(found?.meta?.extra?.summary) ? found.meta.extra.summary : null
    const cachedObjects = cachedSummary === null
      ? null
      : (cachedSummary.objects ?? cachedSummary.basins ?? null)
    const cachedEmpty = cachedSummary !== null
      && (cachedSummary.timeSteps === 0 || cachedObjects === 0)
    if (found?.hit === true && isPlainObject(found.meta) && cachedEmpty !== true) {
      return shapeResult(action, {
        records,
        ids,
        variables,
        timeRange,
        timeUnit,
        // `meta.dir` 是产物真实目录：不带它，复用命中时 artifacts[].path 会是空串
        // （真机边界测试抓到的 P1——用户拿空字符串去喂 diagnose 只会更困惑）。
        meta: { ...found.meta, dir: typeof found.dir === 'string' ? found.dir : found.meta.dir },
        files: filesFromMeta(found.meta),
        reused: true,
      })
    }
  }

  // 2. 落 staging + Python
  const staging = await requireArtifacts(deps).newStaging()
  const result = await callPython(deps, request, action, staging.dir)
  const data = isPlainObject(result.data) ? result.data : {}
  const files = Array.isArray(data.files) ? data.files.filter(isPlainObject) : []
  const actualUnit = timeUnit ?? actualTimeUnit(files, data.summary)

  if (files.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.UPSTREAM_ERROR,
      '上游没有返回任何时序文件（可能区间内无数据）。',
      {
        details: {
          hint: '检查 timeRange 是否落在数据集覆盖范围内（hydro_dataset {action:"status"} 会给近似范围）。',
          dataset: primary.id,
          timeRange,
        },
      },
    )
  }

  // 3. 提交产物
  /** @type {Record<string, any>} */
  let meta
  try {
    meta = await deps.artifacts.commit({
      stagingDir: staging.dir,
      class: 'series',
      kind,
      dataset: primary.id,
      basins: basinsForSlot,
      params: storeParams,
      inputs: [],
      payloads: files.map((file) => ({ name: String(file.name), bytes: Number(file.bytes) })),
      extra: {
        dim: typeof data.summary === 'object' && data.summary !== null
          ? /** @type {any} */ (data.summary).dim ?? null
          : null,
        // 写**实际**步长：公开数据集登记表里没有 timeUnits，请求也没带 timeUnit，
        // 但 Python 侧实测出了 1D。若这里写 null，复用命中时返回体与产物都会退回 null。
        timeUnit: actualUnit,
        summary: data.summary ?? null,
        byDataset: data.byDataset ?? null,
        upstreamReturnShape: typeof data.upstreamReturnShape === 'string' ? data.upstreamReturnShape : null,
        sourceSignature: storeParams.sourceSignature,
      },
      force: params.force === true,
    })
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `时序产物写入失败：${error instanceof Error ? error.message : String(error)}`,
      {
        details: {
          hint: '产物库目录可能不可写或已损坏；可用 hydro_workspace {action:"prune", dryRun:true} 先体检，'
            + '或用 force:true 重新计算并覆盖旧产物。',
        },
        cause: error,
      },
    )
  }

  return shapeResult(action, {
    records,
    ids,
    variables,
    timeRange,
    timeUnit,
    meta,
    files,
    reused: false,
    summary: data.summary,
    byDataset: data.byDataset,
    warnings: result.warnings,
  })
}

/* ------------------------------------------------------------------ *
 * 结果整形
 * ------------------------------------------------------------------ */

/**
 * @param {string} action
 * @param {{records: any[], ids: string[], variables: string[], timeRange: [string,string]|null,
 *   timeUnit: string|null, meta: any, files: Array<Record<string, any>>, reused: boolean,
 *   summary?: unknown, byDataset?: unknown, warnings?: string[]}} input
 * @returns {Record<string, unknown>}
 */
function shapeResult(action, input) {
  const { records, ids, variables, timeRange, timeUnit, meta, files, reused } = input
  const summary = isPlainObject(input.summary)
    ? input.summary
    : (isPlainObject(meta?.extra?.summary) ? meta.extra.summary : null)
  const dataset = records.length === 1 ? records[0].id : records.map((record) => record.id).join(',')

  /** @type {string[]} */
  const hints = []
  if (reused) hints.push('命中已有产物（同参数、同源数据签名），本次没有重跑 Python。')
  if (Array.isArray(input.warnings)) hints.push(...input.warnings.map(String))

  const artifacts = files.length > 0
    ? files.map((file) => ({
      name: String(file.name),
      path: typeof meta?.dir === 'string' ? `${meta.dir}/${String(file.name)}` : String(file.path ?? ''),
      class: 'series',
      kind: action.replace(/_/g, '-'),
      bytes: Number(file.bytes) || 0,
      timeUnit: typeof file.timeUnit === 'string' ? file.timeUnit : (timeUnit ?? null),
    }))
    : [];

  /** @type {Record<string, unknown>} */
  const payload = {
    action,
    dataset,
    // 真实步长优先：公开数据集（CAMELS 等）登记表里没有 timeUnits，请求也没带
    // timeUnit，但 Python 侧会实测时间轴间隔得出 1D。若这里只回 nullptr，
    // 返回体 timeUnit:null 而产物 meta 是 "1D"，两处自相矛盾。
    timeUnit: timeUnit ?? actualTimeUnit(artifacts, summary),
    summary: normalizeSummary(summary),
    artifactId: typeof meta?.artifactId === 'string' ? meta.artifactId : String(meta?.contentKey ?? ''),
    artifacts,
    reused,
    hints,
  }

  if (action === 'read_ts' || action === 'read_forecast' || action === 'read_station_ts' || action === 'read_grdc') {
    payload.gageIds = ids
    payload.timeRange = timeRange
    payload.variables = variables
    payload.idField = ID_FIELD_BY_ACTION[action]
  }
  if (action === 'read_multi') {
    payload.datasets = records.map((record) => record.id)
    payload.variables = variables
    payload.timeRange = timeRange
    payload.byDataset = isPlainObject(input.byDataset)
      ? input.byDataset
      : (isPlainObject(meta?.extra?.byDataset) ? meta.extra.byDataset : {})
  }
  return payload
}

/**
 * 归一 summary：上游可能缺字段，一律补成显式 null 而不是 undefined
 * （schema 分支是 `additionalProperties:false`，缺键和多键都会失败）。
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
function normalizeSummary(raw) {
  const summary = isPlainObject(raw) ? raw : {}
  /** @type {Record<string, unknown>} */
  const out = {
    // 对象维名因 reader 而异（basin/station/STCD），统一成一个字段；
    // rsvr 的 summary 只有 reservoirs，同样落到 objects。
    objects: nullableIntegerOf(
      summary.objects ?? summary.basins ?? summary.stations ?? summary.reservoirs,
    ),
    timeSteps: nullableIntegerOf(summary.timeSteps),
    timeRange: Array.isArray(summary.timeRange)
      ? summary.timeRange.slice(0, 2).map(String)
      : null,
    dim: typeof summary.dim === 'string' ? summary.dim : null,
    variables: Array.isArray(summary.variables)
      ? summary.variables.map((item) => {
        const entry = isPlainObject(item) ? item : {}
        return {
          name: String(entry.name ?? ''),
          unit: typeof entry.unit === 'string' ? entry.unit : null,
          min: nullableNumberOf(entry.min),
          max: nullableNumberOf(entry.max),
          missingPct: nullableNumberOf(entry.missingPct),
        }
      })
      : [],
  }
  if (typeof summary.leadSteps === 'number') out.leadSteps = summary.leadSteps
  // rsvr 专属：上游把早于 1980 的记录整体后移，必须如实告知（specs/12 §2.2）
  if (typeof summary.truncatedBefore1980 === 'boolean') out.truncatedBefore1980 = summary.truncatedBefore1980
  return out
}

/**
 * @param {any} meta
 * @returns {Array<Record<string, any>>}
 */
function filesFromMeta(meta) {
  const files = Array.isArray(meta?.files) ? meta.files : []
  // meta.files 只存 name/bytes（payload 清单），步长在 meta.extra 里：
  // 复用命中时若不去那里取，artifacts[].timeUnit 就会变回 null。
  const fallback = typeof meta?.extra?.timeUnit === 'string' ? meta.extra.timeUnit : null
  return files.map((file) => ({
    name: String(file.name),
    bytes: Number(file.bytes) || 0,
    timeUnit: typeof file.timeUnit === 'string' ? file.timeUnit : fallback,
  }))
}

/**
 * 求出 Python 实际写出的步长：先看产物文件，再看 summary。
 *
 * `unknown` 是 Python 测不出间隔时的占位，不能当成有效步长。
 * 公开数据集（CAMELS 等）的登记表里没有 `timeUnits`，请求也可以不带 `timeUnit`，
 * 这时真实步长只能由 Python 实测时间轴得出——必须回填到返回体与 `meta.extra`，
 * 否则复用命中时又会退回 null。
 *
 * @param {Array<Record<string, any>>} list
 * @param {Record<string, any>|null|undefined} summaryValue
 * @returns {string|null}
 */
function actualTimeUnit(list, summaryValue) {
  for (const item of list) {
    const value = typeof item?.timeUnit === 'string' ? item.timeUnit : ''
    if (value && value !== 'unknown') return value
  }
  const fromSummary = nullableStringOf(summaryValue?.timeUnit)
  return fromSummary && fromSummary !== 'unknown' ? fromSummary : null
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function nullableStringOf(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function nullableNumberOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function nullableIntegerOf(value) {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} raw
 * @returns {'read_ts'|'read_multi'|'read_forecast'|'read_station_ts'|'read_grdc'|'read_rsvr_inflow'}
 */
function assertAction(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed !== '' && /** @type {readonly string[]} */ (SERIES_ACTIONS).includes(trimmed)) {
    return /** @type {any} */ (trimmed)
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `未知 action "${typeof raw === 'string' ? raw : String(raw)}"。`,
    { details: { hint: `可用 action：${SERIES_ACTIONS.join(' / ')}` } },
  )
}

/**
 * @param {string} action
 * @param {Record<string, unknown>} params
 * @param {SeriesDeps} deps
 * @returns {Promise<any[]>}
 */
async function resolveRecords(action, params, deps) {
  if (action === 'read_multi') {
    const ids = readOptionalStringList(params.datasets, 'datasets')
    if (ids === null || ids.length === 0) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        'read_multi 必须提供 datasets（要合并的数据集 id 数组，至少一个）。',
        { details: { hint: '用 hydro_dataset {action:"list"} 查已登记的数据集。' } },
      )
    }
    /** @type {any[]} */
    const records = []
    for (const id of ids) records.push(await requireRecord(deps, id))
    return records
  }

  const datasetId = requireDatasetId(params.dataset)
  return [await requireRecord(deps, datasetId)]
}

/**
 * 检查 action 与数据集 reader 是否匹配（specs/12 §2.5 适用矩阵）。
 *
 * @param {string} action
 * @param {any[]} records
 * @returns {void}
 */
function assertReaderApplicable(action, records) {
  const allowed = ACTION_REQUIRED_READER[action]
  if (allowed === null || allowed === undefined) return
  for (const record of records) {
    const reader = String(record.reader ?? '')
    if (allowed.includes(reader)) continue
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `数据集 ${String(record.id)} 的 reader 是 ${reader}，不支持 ${action}。`,
      {
        details: {
          hint: `${action} 只能用于 reader=${allowed.join(' / ')} 的数据集；`
            + '先用 hydro_dataset {action:"list"} 看清 reader，或改用 read_ts。',
          dataset: String(record.id),
          reader,
        },
      },
    )
  }
}

/**
 * @param {SeriesDeps} deps
 * @param {string} datasetId
 * @returns {Promise<any>}
 */
async function requireRecord(deps, datasetId) {
  const result = await readDatasetRecord(deps.io, deps.config.registryDir, datasetId)
  if (result.ok === true) return result.record
  if (result.reason === 'corrupt') {
    throw new HydroToolError(
      ERROR_CODES.DATA_PARSING_FAILED,
      `数据集 ${datasetId} 的登记表损坏，无法读取。`,
      { details: { hint: '重新 register_local 同一目录可以修复登记表（数据目录不会被动）。' } },
    )
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `数据集 ${datasetId} 尚未登记。`,
    {
      details: {
        hint: '先登记：hydro_dataset {action:"register_local", id:"<数据集id>", reader:"selfmade", '
          + 'path:"<绝对路径>", timeUnit:"1D"}；或用 hydro_dataset {action:"list"} / '
          + 'hydro_workspace {action:"datasets"} 查看已登记的数据集。',
      },
    },
  )
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function requireDatasetId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (id === '') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      '必须提供 dataset（已登记的数据集 id）。',
      { details: { hint: '用 hydro_dataset {action:"list"} 看已登记的数据集。' } },
    )
  }
  return id
}

/**
 * @param {Record<string, unknown>} params
 * @param {string} field
 * @param {string} action
 * @returns {string[]}
 */
function assertIdList(params, field, action) {
  const ids = readOptionalStringList(params[field], field)
  if (ids === null || ids.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${action} 必须提供 ${field}（至少一个 id）。`,
      {
        details: {
          hint: `不存在"省略=全部"的语义（会对整库做全量拉取）。要全部请先调用 `
            + `hydro_catalog {action:"object_ids"} 取 id 列表再传。`,
        },
      },
    )
  }
  return ids
}

/**
 * @param {unknown} raw
 * @param {string} action
 * @returns {string[]}
 */
function assertVariables(raw, action) {
  const variables = readOptionalStringList(raw, 'variables')
  if (variables === null || variables.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${action} 必须提供 variables（至少一个变量名）。`,
      { details: { hint: '变量名见 hydro_dataset {action:"status"} 返回的 variables。' } },
    )
  }
  return variables
}

/**
 * @param {unknown} raw
 * @param {string} action
 * @returns {[string, string]}
 */
function assertTimeRange(raw, action) {
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${action} 必须提供 timeRange：["YYYY-MM-DD","YYYY-MM-DD"]。`,
      {
        details: {
          hint: '上游 t_range 为 None 会直接 TypeError（不是"全时段"）。'
            + '先用 hydro_dataset {action:"status"} 看数据集的近似覆盖范围。',
        },
      },
    )
  }
  const start = normalizeDate(raw[0])
  const end = normalizeDate(raw[1])
  if (start === null || end === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'timeRange 的两端必须是 YYYY-MM-DD 或 ISO 时间戳。',
    )
  }
  if (start > end) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `timeRange 起点晚于终点（${start} > ${end}）。`)
  }
  return [start, end]
}

/**
 * 把日期归一成 `YYYY-MM-DD`（也接受完整 ISO 时间戳，只取日期部分）。
 *
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeDate(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(trimmed)
  if (match === null) return null
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return `${match[1]}-${match[2]}-${match[3]}`
}

/**
 * 决定请求里的 `timeUnit`（specs/12 §2.2「多时间步长必须显式」）。
 *
 * @param {string} action
 * @param {Record<string, unknown>} params
 * @param {any[]} records
 * @returns {string|null}
 */
function resolveTimeUnit(action, params, records) {
  if (action === 'read_rsvr_inflow') return null
  const explicit = typeof params.timeUnit === 'string' ? params.timeUnit.trim() : ''
  if (explicit !== '') {
    if (!/** @type {readonly string[]} */ (TIME_UNITS).includes(explicit)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `未知的 timeUnit "${explicit}"。`, {
        details: { hint: `可用：${TIME_UNITS.join(' / ')}（注意 1D / 8D / 1M 的大小写）。` },
      })
    }
    return explicit
  }

  /** @type {Set<string>} */
  const units = new Set()
  for (const record of records) {
    const list = Array.isArray(record.timeUnits) ? record.timeUnits : []
    for (const unit of list) units.add(String(unit))
  }
  if (units.size === 1) return [...units][0]
  if (units.size === 0) {
    // 公开数据集登记表通常没有 timeUnits：交给上游按 mm/d 等默认值取，
    // Python 侧会报多个 unit 并列出可选值。
    return null
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `该数据集有多个时间步长（${[...units].sort().join(' / ')}），必须显式给 timeUnit。`,
    { details: { hint: '例如 timeUnit:"1D"。不同步长的数据混在一张表里没有意义。' } },
  )
}

/**
 * 规模守卫（specs/12 R4）。按 `timeUnit` 把时间跨度换算成步数，做上界估计。
 *
 * @param {{records: any[], ids: string[], variables: string[], timeRange: [string,string],
 *   timeUnit: string|null, config: any}} input
 * @returns {void}
 */
function assertScale({ records, ids, variables, timeRange, timeUnit, config }) {
  const limit = Number.isFinite(config?.maxSeriesCells) && config.maxSeriesCells > 0
    ? Number(config.maxSeriesCells)
    : 100_000_000

  const startMs = Date.parse(`${timeRange[0]}T00:00:00Z`)
  const endMs = Date.parse(`${timeRange[1]}T00:00:00Z`)
  const days = Math.max(1, Math.round((endMs - startMs) / 86_400_000) + 1)
  const steps = estimateSteps(days, timeUnit)

  const objectCount = ids.length > 0 ? ids.length : 1
  const variableCount = Math.max(1, variables.length)
  const cells = objectCount * steps * variableCount

  if (cells > limit) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `请求规模过大：${objectCount} 个对象 × ${steps} 步 × ${variableCount} 个变量 = ${cells} 个数据点，`
        + `超过上限 ${limit}。`,
      {
        details: {
          hint: '缩小 timeRange、减少 id 或减少变量后重试。'
            + '（上游在缓存稀疏时是"整段切片 + 逐 batch 建缓存"，全量拉取会 OOM 或跑几十分钟。）',
          cells,
          limit,
          datasets: records.map((record) => record.id),
        },
      },
    )
  }
}

/**
 * @param {number} days
 * @param {string|null} timeUnit
 * @returns {number}
 */
function estimateSteps(days, timeUnit) {
  switch (timeUnit) {
    case '1h':
      return days * 24
    case '3h':
      return days * 8
    case '8D':
      return Math.ceil(days / 8)
    case '1M':
      return Math.ceil(days / 30)
    case '1D':
    default:
      return days
  }
}

/**
 * 输入侧参数字典（进 content-key）。`sourceSignature` 让"源数据变了"能失效复用。
 *
 * @param {{action: string, ids: string[], variables: string[], timeRange: [string,string]|null,
 *   timeUnit: string|null, records: any[], basinsFilter: string[]|null, sourceSignature: string}} input
 * @returns {Record<string, unknown>}
 */
function buildStoreParams(input) {
  return {
    action: input.action,
    ids: input.ids,
    variables: input.variables,
    timeRange: input.timeRange,
    timeUnit: input.timeUnit,
    basins: input.basinsFilter,
    datasets: input.records.map((record) => record.id),
    sourceSignature: input.sourceSignature,
  }
}

/**
 * 源数据签名：登记表内容 + 数据目录 mtime。
 *
 * 为什么不逐文件哈希：CAMELS 类数据集有上万个文件，哈希一次要几分钟——而它的内容
 * 实际上从不变化。用「登记表 updatedAt + 目录 mtime」捕获"重新登记/增删文件"，
 * 覆盖了绝大多数真实变化；文件被原地覆写这种极端情况，靠 `force:true` 兜底。
 *
 * @param {any[]} records
 * @param {any} io
 * @returns {Promise<string>}
 */
async function sourceSignature(records, io) {
  /** @type {Array<Record<string, unknown>>} */
  const parts = []
  for (const record of records) {
    /** @type {number|null} */
    let mtimeMs = null
    try {
      const info = await io.fs.stat(record.path)
      mtimeMs = typeof info?.mtimeMs === 'number' ? info.mtimeMs : null
    } catch {
      mtimeMs = null
    }
    parts.push({
      id: record.id,
      reader: record.reader,
      path: record.path,
      updatedAt: record.updatedAt ?? null,
      timeUnits: record.timeUnits ?? null,
      mtimeMs,
    })
  }
  return JSON.stringify(parts)
}

/**
 * 单数据集动作下发给 Python 的记录（read_multi 之外都只有一个）。
 *
 * @param {any[]} records
 * @returns {any}
 */
function primaryForRequest(records) {
  return records[0]
}

/**
 * @param {SeriesDeps} deps
 * @returns {any}
 */
function requireArtifacts(deps) {
  if (deps.artifacts === undefined || deps.artifacts === null) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '时序工具需要产物库，但当前装配没有注入 artifacts。',
      { details: { hint: '这是接线问题（packages/hydrodataset/index.js 应传 artifacts）。' } },
    )
  }
  return deps.artifacts
}

/**
 * @param {SeriesDeps} deps
 * @param {Record<string, unknown>} request
 * @param {string} action
 * @param {string} artifactDir
 * @returns {Promise<{data: Record<string, unknown>, warnings: string[]}>}
 */
async function callPython(deps, request, action, artifactDir) {
  if (typeof deps.invoke !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '读取时序需要 Python 环境，但当前调用器未接线。',
      { details: { hint: '先用 hydro_workspace {action:"ensure"} 准备环境。' } },
    )
  }
  const result = await deps.invoke('python/dataset_ops.py', request, {
    operation: `series_${action}`,
    artifactDir,
  })
  return {
    data: isPlainObject(result?.data) ? result.data : {},
    warnings: Array.isArray(result?.warnings) ? result.warnings.map(String) : [],
  }
}

/**
 * @param {unknown} raw
 * @param {string} field
 * @returns {string[]|null}
 */
function readOptionalStringList(raw, field) {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `参数 ${field} 必须是字符串数组。`)
  }
  const list = raw.map((item) => String(item).trim())
  if (list.some((item) => item === '')) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `参数 ${field} 里不能有空字符串。`)
  }
  return list
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}