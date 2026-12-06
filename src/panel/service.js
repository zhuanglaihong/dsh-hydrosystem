// @ts-check
/**
 * panel/service.js — 面板（侧栏 UI）的 **Host 侧快照 + 确定性核查**。
 *
 * 为什么快照与工具同源：面板显示的环境、登记表、产物计数必须与 `<tool>` 同源，
 * 否则「面板说就绪、工具说没装」这类分歧迟早出现（DSH 官方 user-actions 约定）。
 * 本文件因此**不自己写业务**：读环境走 `createEnvAdapter`，读登记表走
 * `handleDatasetAction({action:'list'})`，产物走 `createArtifactStore().list()`。
 *
 * 为什么核查是确定性程序而不是交给 agent：核查（`hydro_inspect`）是一次**有界、
 * 可重复、秒级**的只读分析——抽样几个流域、物化成 CSV、跑体检、报行数/缺测/异常。
 * 它不需要模型推理，也不该让用户等一个会话。所以面板直接调同一份 `handleInspect`
 * 逻辑（与工具同源），把结果写回登记表的 `lastCheck`，刷新页面也还在。
 *
 * 为什么下载/登记仍交给 agent：那些是**长时间、可能要决策**的动作（13 GiB 下载、
 * 目录纠错），过程要可见、可停、刷新不丢——会话是宿主持久对象，内存任务不是。
 *
 * @module dsh-hydrosystem/panel/service
 */

import { fileURLToPath } from 'node:url'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { createDatasetResolver } from '../data/series-resolver.js'
import {
  DATASET_ID_PATTERN,
  listDatasetRecords,
  readDatasetRecord,
  writeDatasetRecord,
} from '../data/registry.js'
import { handleCatalogAction } from '../packages/hydrodataset/tools/catalog.logic.js'
import { handleDatasetAction } from '../packages/hydrodataset/tools/dataset.logic.js'
import { handleInspect } from '../packages/hydroutils/tools/inspect.logic.js'

/** 核查默认时间窗：足够宽以覆盖绝大多数水文数据集；物化时会裁到真实交集。 */
const DEFAULT_CHECK_RANGE = Object.freeze(['1900-01-01', '2030-12-31'])

/** 一次核查最多抽样的流域数（首/中/尾），避免对 671 个流域逐个物化。 */
const MAX_CHECK_BASINS = 3

/** 体检脚本相对本文件的路径（仅用于接线校验；真正调用走 invoke 适配器）。 */
const INSPECT_SCRIPT = fileURLToPath(new URL('../packages/hydroutils/python/inspect_data.py', import.meta.url))

/**
 * @typedef {object} PanelServiceInput
 * @property {any} config - 归一后的配置。
 * @property {any} io - io 契约。
 * @property {{status: () => Promise<any>}} env - 环境适配器（与 hydro_workspace 同源）。
 * @property {{collect: () => Promise<any>}} data - 数据层核查（与 hydro_workspace 同源）。
 * @property {{list: (filter?: Record<string, unknown>) => Promise<any>}} artifacts - 产物库。
 * @property {(script: string, params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<any>} [invoke] - Python 调用器（核查需要）。
 * @property {{warn: Function}} [logger]
 */

/**
 * 建立面板服务。
 *
 * @param {PanelServiceInput} input
 * @returns {{snapshot: () => Promise<any>, checkDataset: (params: Record<string, unknown>) => Promise<any>, dispose: () => void}}
 */
export function createPanelService(input) {
  const { config, io, env, data, artifacts, invoke } = input
  let disposed = false

  const datasetDeps = { config, io }

  // 核查复用工具层同一份 handleInspect：物化走 createDatasetResolver，体检脚本走
  // invoke 适配器（相对 hydrodataset/index.js 解析到 hydroutils/python/inspect_data.py）。
  // 面板没有会话工作目录，workingDirectory 用 cacheRoot 兜底——物化缓存本就在
  // readableRoots 白名单里，边界检查照样通过。
  const inspectDeps = {
    config,
    env,
    workingDirectory: { ensure: async () => config.cacheRoot },
    resolveDataset: typeof invoke === 'function' ? createDatasetResolver({ config, io, invoke }) : undefined,
    paths: { python: 'runtime', script: INSPECT_SCRIPT },
    invokePython: async (options) => {
      if (typeof invoke !== 'function') {
        throw new HydroToolError(ERROR_CODES.INTERNAL, '面板核查未接线（缺少 Python 调用器）。')
      }
      return invoke('../hydroutils/python/inspect_data.py', options.params, {
        operation: options.operation ?? 'inspect',
        timeoutMs: config.installTimeoutMs,
      })
    },
  }

  /**
   * 面板要的那份快照。
   *
   * 各块**互相独立地降级**：环境没就绪只影响 `env`，登记表读不了只影响 `datasets`，
   * 绝不让一个失败拖垮整张面板（面板只读，宁可少显示也不要报错页）。
   *
   * @returns {Promise<Record<string, any>>}
   */
  async function snapshot() {
    const [envStatus, dataLayer, datasetList, artifactList, records] = await Promise.all([
      safe(() => env.status(), null),
      safe(() => data.collect(), null),
      safe(() => handleDatasetAction({ action: 'list' }, datasetDeps), null),
      safe(() => artifacts.list({ limit: 40 }), null),
      safe(() => listDatasetRecords(io, config.registryDir), null),
    ])

    // 就绪状态由 `list` 现算（它每次都 stat 目录），而流域数/时间范围/登记时间/上次核查
    // 只在登记表里——两处按 id 合并，面板才既有「活状态」又有「档案」。工具层的返回体
    // 保持原样（不改 schema），合并只发生在面板这一层。
    /** @type {Map<string, any>} */
    const recordsById = new Map()
    for (const record of Array.isArray(records?.items) ? records.items : []) {
      if (typeof record?.id === 'string') recordsById.set(record.id, record)
    }
    const datasets = (Array.isArray(datasetList?.items) ? datasetList.items : []).map((item) => {
      const record = recordsById.get(String(item.id)) ?? {}
      return {
        ...item,
        basinCount: typeof record.basinCount === 'number' ? record.basinCount : null,
        timeRange: Array.isArray(record.timeRange) ? record.timeRange : null,
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
        lastCheck: isPlainObject(record.lastCheck) ? record.lastCheck : null,
      }
    })
    const artifactsItems = Array.isArray(artifactList?.items) ? artifactList.items : []
    /** @type {Record<string, number>} */
    const byClass = {}
    for (const item of artifactsItems) {
      const cls = String(item?.class ?? 'unknown')
      byClass[cls] = (byClass[cls] ?? 0) + 1
    }

    return {
      generatedAt: new Date(io.now()).toISOString(),
      env: {
        ready: envStatus?.ready === true,
        python: envStatus?.env?.python ?? null,
        pythonVersion: envStatus?.env?.version ?? null,
        provisioning: envStatus?.provisioning ?? null,
        packages: envStatus?.hydroutils ?? null,
        capabilities: envStatus?.capabilities ?? null,
      },
      paths: {
        datasetsDir: config.datasetsDir,
        registryDir: config.registryDir,
        artifactsDir: config.artifactsDir,
        calibrateDir: config.calibrateDir,
      },
      dataLayer: dataLayer === null
        ? { ready: false, registeredDatasets: datasets.length, datasetDirBytes: null, orphanDirs: [], hints: ['数据层核查不可用。'] }
        : {
          ready: dataLayer.ready === true,
          registeredDatasets: dataLayer.registeredDatasets ?? datasets.length,
          datasetDirBytes: dataLayer.datasetDirBytes ?? null,
          orphanDirs: Array.isArray(dataLayer.orphanDirs) ? dataLayer.orphanDirs : [],
          hints: Array.isArray(dataLayer.hints) ? dataLayer.hints : [],
        },
      datasets,
      artifacts: {
        total: artifactList?.total ?? artifactsItems.length,
        recent: artifactsItems.slice(0, 40),
        byClass,
        skippedCorrupt: artifactList?.skippedCorrupt ?? 0,
      },
    }
  }

  /**
   * 确定性核查一个数据集：抽样流域 → 物化 → 体检 → 写回 lastCheck。
   *
   * 与 `hydro_inspect` 同源（同一份 handleInspect），只是面板替用户选好了
   * 「抽样哪几个流域、用哪个变量、读哪段时间」，不需要模型推理。
   *
   * @param {Record<string, unknown>} params - {dataset, basinId?, variable?, timeRange?}
   * @returns {Promise<Record<string, any>>}
   */
  async function checkDataset(params) {
    const dataset = String(params?.dataset ?? '')
    if (!DATASET_ID_PATTERN.test(dataset)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 id 不合法：${dataset || '（空）'}。`)
    }
    const found = await readDatasetRecord(io, config.registryDir, dataset)
    if (found.ok !== true) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        found.reason === 'missing' ? `数据集 ${dataset} 还没有登记。` : `数据集 ${dataset} 的登记表损坏：${found.error}`,
        { details: { hint: '先用「添加已有数据集」登记，或 hydro_dataset {action:"list"} 查看。' } },
      )
    }
    const record = found.record

    const status = await env.status()
    if (status?.ready !== true) {
      const provisioning = isPlainObject(status?.provisioning) && status.provisioning.active === true
      throw new HydroToolError(
        ERROR_CODES.ENV_NOT_READY,
        provisioning ? '运行环境正在准备，稍后再核查。' : '运行环境还没就绪，无法核查（插件不会在面板里自行安装）。',
        { details: { hint: '环境就绪后核查按钮即可用；也可在对话里让 agent 跑 hydro_workspace ensure。' } },
      )
    }

    // 时间窗：用户给的 > 登记的 > 宽默认（物化会裁到真实交集并告警）。
    const timeRange = normalizeRange(params?.timeRange)
      ?? (Array.isArray(record.timeRange) && record.timeRange.length === 2 ? record.timeRange : null)
      ?? [...DEFAULT_CHECK_RANGE]

    // 抽样流域：用户指定单个 > 从 object_ids 取首/中/尾。
    /** @type {string[]} */
    let basinIds
    if (typeof params?.basinId === 'string' && params.basinId.trim() !== '') {
      basinIds = [params.basinId.trim()]
    } else {
      const catalog = await handleCatalogAction(
        { action: 'object_ids', dataset, limit: 1000 },
        { config, io, invoke },
      )
      basinIds = Array.isArray(catalog?.ids) ? catalog.ids.map(String) : []
    }
    if (basinIds.length === 0) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `数据集 ${dataset} 里读不出任何流域 id，无法核查。`,
        { details: { hint: '先用 hydro_dataset {action:"status"} 确认目录就绪、attributes 里有流域。' } },
      )
    }
    const sample = sampleBasins(basinIds, MAX_CHECK_BASINS)
    const candidates = variableCandidates(record, params?.variable)

    /** @type {Array<Record<string, any>>} */
    const results = []
    /** @type {string|null} */
    let usedVariable = null
    for (const basinId of sample) {
      const tried = usedVariable !== null ? [usedVariable] : candidates
      /** @type {Record<string, any>|null} */
      let ok = null
      /** @type {unknown} */
      let lastError = null
      for (const variable of tried) {
        try {
          const inspect = await handleInspect(
            { input: { dataset, basinId, variable, timeRange } },
            inspectDeps,
          )
          ok = summarizeInspect(basinId, variable, inspect)
          usedVariable = variable
          break
        } catch (error) {
          lastError = error
          // 只有「自动选变量」时才换下一个候选；用户显式指定的变量错了就直接报。
          if (params?.variable === undefined && isVariableMissing(error)) continue
          break
        }
      }
      results.push(ok ?? { basinId, ok: false, variable: tried[tried.length - 1] ?? null, error: errorInfo(lastError) })
    }

    const summary = summarizeCheck(results, basinIds.length)
    const checkedAt = new Date(io.now()).toISOString()
    const lastCheck = { at: checkedAt, variable: usedVariable, ...summary }
    // 写回登记表：刷新页面后「上次核查」还在。updatedAt 不动（核查不改数据，
    // 动了会让物化缓存键失效，白白重读）。
    await safe(() => writeDatasetRecord(io, config.registryDir, { ...record, lastCheck }), null)

    return {
      dataset,
      checkedAt,
      variable: usedVariable,
      timeRange,
      basinCount: basinIds.length,
      sampled: sample.length < basinIds.length,
      basins: results,
      summary,
    }
  }

  return {
    snapshot,
    checkDataset,
    dispose() {
      disposed = true
    },
  }
}

/* ------------------------------------------------------------------ *
 * 核查辅助
 * ------------------------------------------------------------------ */

/**
 * 从流域列表里确定性抽样：≤max 全取，否则取首/中/尾。
 * @param {string[]} ids
 * @param {number} max
 * @returns {string[]}
 */
function sampleBasins(ids, max) {
  if (ids.length <= max) return [...ids]
  const middle = ids[Math.floor(ids.length / 2)]
  return [ids[0], middle, ids[ids.length - 1]]
}

/**
 * 变量候选：用户显式 > 登记表 variables（优先 flow/streamflow）> 通用候选。
 * @param {Record<string, any>} record
 * @param {unknown} explicit
 * @returns {string[]}
 */
function variableCandidates(record, explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return [explicit.trim()]
  const variables = isPlainObject(record?.variables) ? Object.keys(record.variables) : []
  if (variables.length > 0) {
    const preferred = variables.filter((name) => name === 'flow' || name === 'streamflow')
    const rest = variables.filter((name) => name !== 'flow' && name !== 'streamflow')
    return [...preferred, ...rest]
  }
  return ['streamflow', 'flow']
}

/**
 * 是否是「变量不存在」这类可换候选重试的错误。
 * @param {unknown} error
 * @returns {boolean}
 */
function isVariableMissing(error) {
  return error instanceof HydroToolError
    && error.code === ERROR_CODES.INVALID_INPUT
    && /没有变量/.test(error.message)
}

/**
 * 把一次 handleInspect 结果收成面板要的几个数。
 * @param {string} basinId
 * @param {string} variable
 * @param {Record<string, any>} inspect
 * @returns {Record<string, any>}
 */
function summarizeInspect(basinId, variable, inspect) {
  const columns = Array.isArray(inspect?.columns) ? inspect.columns : []
  const numeric = columns.filter((column) => column?.type === 'number')
  const missingPct = numeric.reduce((max, column) => {
    const value = typeof column?.missingPct === 'number' ? column.missingPct : 0
    return value > max ? value : max
  }, 0)
  const anomalies = Array.isArray(inspect?.anomalies) ? inspect.anomalies : []
  const anomalyCount = anomalies.reduce((sum, item) => sum + (typeof item?.count === 'number' ? item.count : 0), 0)
  return {
    basinId,
    variable,
    ok: true,
    rows: typeof inspect?.rows === 'number' ? inspect.rows : null,
    timeRange: isPlainObject(inspect?.timeRange) ? inspect.timeRange : null,
    interval: typeof inspect?.interval === 'string' ? inspect.interval : null,
    missingPct: Number(missingPct.toFixed(4)),
    anomalyCount,
    anomalies: anomalies.map((item) => ({ code: String(item?.code ?? ''), count: typeof item?.count === 'number' ? item.count : 0 })),
    warnings: Array.isArray(inspect?.warnings) ? inspect.warnings.map(String) : [],
  }
}

/**
 * 汇总一次核查（写进 lastCheck，也回给面板）。
 * @param {Array<Record<string, any>>} results
 * @param {number} basinCount
 * @returns {Record<string, any>}
 */
function summarizeCheck(results, basinCount) {
  const okResults = results.filter((item) => item.ok === true)
  const anomalyCount = okResults.reduce((sum, item) => sum + (item.anomalyCount ?? 0), 0)
  const missingPctMax = okResults.reduce((max, item) => Math.max(max, item.missingPct ?? 0), 0)
  return {
    basinsChecked: results.length,
    basinsOk: okResults.length,
    basinCount,
    sampled: results.length < basinCount,
    ok: okResults.length === results.length && results.length > 0,
    anomalyCount,
    missingPctMax: Number(missingPctMax.toFixed(4)),
  }
}

/**
 * 把异常收成可展示的形状（绝不把宿主英文原话直接抛给用户）。
 * @param {unknown} error
 * @returns {{code: string, message: string}}
 */
function errorInfo(error) {
  if (error instanceof HydroToolError) {
    return { code: error.code, message: error.message }
  }
  return { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 归一用户给的时间窗；不合法返回 null（退回登记/默认）。
 * @param {unknown} raw
 * @returns {[string, string]|null}
 */
function normalizeRange(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return null
  const start = String(raw[0] ?? '').slice(0, 10)
  const end = String(raw[1] ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return null
  return [start, end]
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 跑一个可能失败的读操作：失败返回兜底值，绝不让面板整页失败。
 *
 * @template T
 * @param {() => Promise<T>} run
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function safe(run, fallback) {
  try {
    return await run()
  } catch {
    return fallback
  }
}

/**
 * 二进制体积（面板显示用；与工具层 `formatBytes` 同口径）。
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${index === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`
}