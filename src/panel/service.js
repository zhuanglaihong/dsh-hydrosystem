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

import { join } from 'node:path'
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
import { handleModelAction } from '../packages/hydromodel/tools/model.logic.js'
import { handleCalibrate, handleEvaluate } from '../packages/hydromodel/tools/run.logic.js'
import { createJobManager } from './jobs.js'
import { installCalibrationExtras, probeCalibrationExtras } from '../env/calibration-extras.js'
import { derivePeriods, estimateBudget, modelCatalog, validatePeriods } from './calibration-plan.js'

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
 * @property {any} [hydromodel] - 率定内核（createHydromodelCore）：env/datasets/artifacts/runDeps/invoker/pathsFor。
 * @property {string} [jobsDir] - 率定任务持久化目录（绝对路径）。
 * @property {{warn: Function}} [logger]
 */

/**
 * 建立面板服务。
 *
 * @param {PanelServiceInput} input
 */
export function createPanelService(input) {
  const { config, io, env, data, artifacts, invoke, hydromodel, jobsDir } = input
  let disposed = false

  const datasetDeps = { config, io }

  // 率定任务管理器：后台跑 handleCalibrate（与工具同源），可取消、刷新不丢。
  // runDeps 来自率定内核，signal 透传到 invokePython → 子进程。
  const jobManager = hydromodel && typeof jobsDir === 'string'
    ? createJobManager({
      io,
      jobsDir,
      logger: input.logger,
      now: () => io.now(),
      // 两种任务共用一套任务管理：率定与「在验证期评估」都是长跑 + 可取消。
      // 三种任务共用一套任务管理：率定 / 在验证期评估 / 准备率定依赖，
      // 都是长跑、都能取消、都不许因为刷新页面就丢掉状态。
      runCalibration: async (payload, signal, kind) => {
        if (kind === 'provision') return runProvision(signal)
        if (kind === 'evaluate') return handleEvaluate(payload, { ...hydromodel.runDeps('model_run.py'), signal })
        return handleCalibrate(payload, { ...hydromodel.runDeps('model_run.py'), signal })
      },
    })
    : null
  if (jobManager) void safe(() => jobManager.reconcile(), null)

  // describe/check 探针缓存（TTL 60s）：面板反复刷新不该每次都起 1.5s 的 Python。
  /** @type {Map<string, {at: number, value: any}>} */
  const probeCache = new Map()
  const PROBE_TTL_MS = 60_000
  /**
   * @param {string} key
   * @param {() => Promise<any>} run
   */
  async function cachedProbe(key, run) {
    const hit = probeCache.get(key)
    if (hit && io.now() - hit.at < PROBE_TTL_MS) return hit.value
    const value = await run()
    probeCache.set(key, { at: io.now(), value })
    return value
  }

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
      jobs: jobManager ? jobManager.list() : [],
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
    const askedRange = normalizeRange(params?.timeRange)
    const registryRange = Array.isArray(record.timeRange) && record.timeRange.length === 2 ? record.timeRange : null
    const timeRange = askedRange ?? registryRange ?? [...DEFAULT_CHECK_RANGE]
    // 只有「用户没指定 + 登记表也没有」时，这次查到的区间才等于数据集本身的覆盖范围；
    // 用户若指定了 2000–2005，那只是他看的窗口，不能当成数据集的时间覆盖写回登记表。
    const rangeIsDatasetCoverage = askedRange === null && registryRange === null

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
    // 顺便把实测到的时间范围补进登记表（公开数据集登记时是 null）：
    // 「时间覆盖」这一格不该永远是「—」，而用户已经为此等了一次核查。
    const recordPatch = { ...record }
    if (rangeIsDatasetCoverage && summary.timeRange !== null) {
      recordPatch.timeRange = [summary.timeRange.start, summary.timeRange.end]
    }
    if (record.timeUnits === null && summary.interval !== null) {
      const unit = normalizeInterval(summary.interval)
      // 只写上游认得的步长；`30m` 这类不规则间隔原样留在 lastCheck 里，不进登记表。
      if (KNOWN_TIME_UNITS.has(unit)) recordPatch.timeUnits = [unit]
    }
    // 写回登记表：刷新页面后「上次核查」还在。updatedAt 不动（核查不改数据，
    // 动了会让物化缓存键失效，白白重读）。
    await safe(() => writeDatasetRecord(io, config.registryDir, { ...recordPatch, lastCheck }), null)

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

  /**
   * 率定依赖（hydromodel / numba / spotpy）是否齐全。
   *
   * 基础环境故意不含它们（省几百 MB、省几分钟），所以「环境就绪」≠「能率定」。
   * 面板必须把这两件事分开说，否则用户点了「开始率定」只会拿到一句
   * 「No module named 'hydromodel'」。
   *
   * @returns {Promise<{ready: boolean, missing: string[], python: string|null}>}
   */
  async function calibrationStatus() {
    const status = await safe(() => env.status(), null)
    const python = typeof status?.env?.python === 'string' ? status.env.python : null
    if (status?.ready !== true || !python) {
      return { ready: false, missing: ['hydromodel', 'numba', 'spotpy'], python: null }
    }
    const probe = await cachedProbe('calibration-extras', () => probeCalibrationExtras(io, python))
    return { ...probe, python }
  }

  /**
   * 装率定依赖（后台任务，可取消）。
   * @param {AbortSignal} signal
   */
  async function runProvision(signal) {
    const status = await calibrationStatus()
    if (status.ready === true) return { ok: true, alreadyInstalled: true, packages: [] }
    if (!status.python) throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没就绪，先准备基础环境。')
    const result = await installCalibrationExtras({
      io,
      python: status.python,
      pipIndexUrl: config.pipIndexUrl,
      signal,
    })
    // 装完清掉探针缓存，下一次 models() 立刻能看到 ready。
    probeCache.delete('calibration-extras')
    return result
  }

  /**
   * 模型目录（纯函数，无需 venv）+ 率定能力是否就绪。
   * @returns {Promise<Record<string, any>>}
   */
  async function models() {
    const catalog = modelCatalog()
    const status = await safe(() => env.status(), null)
    const calibration = await safe(() => calibrationStatus(), null)
    return {
      ...catalog,
      ready: status?.ready === true,
      provisioning: status?.provisioning ?? null,
      calibration: calibration ?? { ready: false, missing: ['hydromodel', 'numba', 'spotpy'], python: null },
    }
  }

  /**
   * 开始装率定依赖（幂等：已装好直接返回 ready）。
   * @returns {Promise<{ok: boolean, ready: boolean, job?: any}>}
   */
  async function prepareCalibration() {
    if (!jobManager) throw new HydroToolError(ERROR_CODES.INTERNAL, '任务管理器未接线。')
    const status = await calibrationStatus()
    if (status.ready === true) return { ok: true, ready: true }
    const result = await jobManager.start({}, { kind: 'provision' })
    if (result.ok !== true) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, result.message ?? '无法开始安装。')
    return { ok: true, ready: false, job: result.job }
  }

  /**
   * 某模型的参数范围（describe，需 venv；缓存 60s）。
   * @param {string} model
   */
  async function modelParams(model) {
    if (!hydromodel) throw new HydroToolError(ERROR_CODES.INTERNAL, '率定内核未接线。')
    const id = String(model ?? '')
    if (!/^[a-z0-9_]+$/.test(id)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型 id 不合法。')
    return cachedProbe(`params:${id}`, () => handleModelAction(
      { action: 'describe', model: id },
      { env: hydromodel.env, paths: hydromodel.pathsFor('model_info.py'), invokePython: hydromodel.invoker },
    ))
  }

  /**
   * 率定依赖体检（check，需 venv；缓存 60s）。
   */
  async function modelCheck() {
    if (!hydromodel) throw new HydroToolError(ERROR_CODES.INTERNAL, '率定内核未接线。')
    return cachedProbe('check', () => handleModelAction(
      { action: 'check' },
      { env: hydromodel.env, paths: hydromodel.pathsFor('model_info.py'), invokePython: hydromodel.invoker },
    ))
  }

  /**
   * 某数据集的流域 id 列表（需 venv）。
   * @param {string} dataset
   * @param {number} [limit]
   */
  async function basins(dataset, limit = 1000) {
    const id = String(dataset ?? '')
    if (!DATASET_ID_PATTERN.test(id)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 id 不合法：${id || '（空）'}。`)
    const status = await env.status()
    if (status?.ready !== true) {
      throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没就绪，读不出流域列表。', {
        details: { hint: '环境就绪后即可选择流域；也可在对话里让 agent 跑 hydro_workspace ensure。' },
      })
    }
    const catalog = await handleCatalogAction({ action: 'object_ids', dataset: id, limit }, { config, io, invoke })
    return { dataset: id, ids: Array.isArray(catalog?.ids) ? catalog.ids.map(String) : [], total: catalog?.total ?? 0, truncated: catalog?.truncated === true }
  }

  /**
   * 率定向导的默认计划：从登记表真实 timeRange 派生时间窗 + 各档位预算预估。
   * @param {string} dataset
   * @param {string} [model]
   */
  async function calibrationPlan(dataset, model, warmupDays) {
    const id = String(dataset ?? '')
    if (!DATASET_ID_PATTERN.test(id)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 id 不合法：${id || '（空）'}。`)
    const found = await readDatasetRecord(io, config.registryDir, id)
    const record = found.ok === true ? found.record : null

    // 登记表里的 timeRange 只有「自制/长序列」在登记时扫出来；公开数据集（camels_us /
    // caravan 等）登记时不扫描（避免为了填一行元数据去摸 14 GiB），所以它是 null。
    // 不能因此让「选模型 + 选数据集」走不下去：读一个流域出来取真实首尾日期。
    /** @type {{start: string, end: string}|null} */
    let timeRange = record && Array.isArray(record.timeRange) && record.timeRange.length === 2
      ? { start: String(record.timeRange[0]), end: String(record.timeRange[1]) }
      : null
    let timeRangeSource = timeRange ? 'registry' : null
    if (!timeRange) {
      const probed = await safe(() => probeTimeRange(id, record), null)
      if (probed) {
        timeRange = probed
        timeRangeSource = 'probe'
      }
    }

    const warmup = Number.isInteger(warmupDays) && warmupDays >= 0 ? warmupDays : undefined
    const periods = derivePeriods(timeRange, warmup === undefined ? {} : { warmupDays: warmup })
    const presets = ['fast', 'precise'].map((preset) => ({
      preset,
      budget: model ? estimateBudget(String(model), preset) : null,
    }))
    return {
      dataset: id,
      timeRange,
      timeRangeSource,
      periods,
      presets,
      basinCount: record?.basinCount ?? null,
    }
  }

  /**
   * 公开数据集没登记 timeRange 时，读一个流域取真实首尾日期。
   *
   * 只读一个流域、只取时间轴首尾，不落产物（inspect 本身不产生产物）——
   * 代价约 1–3 秒，比让用户自己填训练期/验证期好得多。
   * @param {string} dataset
   * @param {Record<string, any>|null} record
   * @returns {Promise<{start: string, end: string}|null>}
   */
  async function probeTimeRange(dataset, record) {
    const status = await env.status()
    if (status?.ready !== true) return null
    return cachedProbe(`range:${dataset}`, async () => {
      const catalog = await handleCatalogAction({ action: 'object_ids', dataset, limit: 5 }, { config, io, invoke })
      const ids = Array.isArray(catalog?.ids) ? catalog.ids.map(String) : []
      if (ids.length === 0) return null
      const candidates = variableCandidates(record, undefined)
      for (const basinId of ids.slice(0, 3)) {
        for (const variable of candidates) {
          try {
            const inspect = await handleInspect(
              { input: { dataset, basinId, variable, timeRange: [...DEFAULT_CHECK_RANGE] } },
              inspectDeps,
            )
            const range = inspect?.timeRange
            if (range && typeof range.start === 'string' && typeof range.end === 'string') {
              return { start: range.start, end: range.end }
            }
          } catch (error) {
            if (isVariableMissing(error)) continue
            // 这个流域读不出来（缺文件/越界），换下一个流域试。
            break
          }
        }
      }
      return null
    })
  }

  /**
   * 启动一次率定（后台任务）。先校验时间窗，再交给任务管理器。
   * @param {Record<string, unknown>} payload
   */
  async function startCalibration(payload) {
    if (!jobManager) throw new HydroToolError(ERROR_CODES.INTERNAL, '率定任务管理器未接线。')
    const status = await env.status()
    if (status?.ready !== true) {
      throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没就绪，无法率定。', {
        details: { hint: '环境就绪后即可启动；也可在对话里让 agent 跑 hydro_workspace ensure。' },
      })
    }
    const check = validatePeriods(payload?.trainPeriod, payload?.testPeriod)
    if (check.ok !== true) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, check.message)
    const basins = Array.isArray(payload?.basins) ? payload.basins : []
    if (basins.length > 32) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '一次最多率定 32 个流域，请分批。')
    }
    const result = await jobManager.start(payload)
    if (result.ok !== true) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, result.message, { details: { code: result.code } })
    return result.job
  }

  /**
   * 取消一个率定任务。
   * @param {string} jobId
   */
  async function cancelCalibration(jobId) {
    if (!jobManager) throw new HydroToolError(ERROR_CODES.INTERNAL, '率定任务管理器未接线。')
    const result = await jobManager.cancel(String(jobId ?? ''))
    if (result.ok !== true) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, result.message ?? '无法取消。')
    return { ok: true, jobId: String(jobId) }
  }

  /**
   * 用一份率定产物在验证期评估一次（后台任务）。
   *
   * 为什么面板要能做这件事：率定产出的指标是**训练期**拟合值，本身偏乐观；
   * 不跑验证期就说「模型精度 0.78」会误导用户。handleEvaluate 已存在，
   * 这里只是把它接上任务队列，参数从产物 meta 里取，用户只点一下。
   *
   * @param {string} artifactId
   */
  async function startEvaluate(artifactId) {
    if (!jobManager) throw new HydroToolError(ERROR_CODES.INTERNAL, '任务管理器未接线。')
    const status = await env.status()
    if (status?.ready !== true) {
      throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没就绪，无法评估。')
    }
    const detail = await artifactDetail(artifactId)
    if (detail.meta?.class !== 'calibration') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '只有率定产物能做验证期评估。')
    }
    const calibrated = (Array.isArray(detail.files) ? detail.files : []).find((file) => file.name === 'calibration.json')
    if (!calibrated) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这份产物里没有 calibration.json，可能是旧版本产物。')
    }
    const result = detail.meta?.extra?.result ?? {}
    const basins = Array.isArray(detail.meta?.basins) ? detail.meta.basins : []
    const payload = {
      fromCalibration: join(detail.dir, 'calibration.json'),
      model: typeof result.model === 'string' ? result.model : undefined,
      dataset: typeof detail.meta?.dataset === 'string' ? detail.meta.dataset : undefined,
      basinId: basins[0],
      period: Array.isArray(result.testPeriod) && result.testPeriod.length === 2 ? result.testPeriod : undefined,
      force: true,
    }
    return jobManager.start(payload, { kind: 'evaluate' })
  }

  /**
   * 产物详情：读回完整 meta（含 extra.result 与 warnings）。
   * @param {string} artifactId
   */
  async function artifactDetail(artifactId) {
    const detail = await artifacts.read(String(artifactId ?? ''))
    if (detail === null) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '找不到这个产物（可能已被清理）。')
    }
    return detail
  }

  /**
   * 读产物里某个负载文件的原始字节（给面板显示图片用）。
   *
   * 只允许读**这个产物目录下、files 列表里真实存在**的文件：产物 id 与文件名
   * 都做白名单校验，拼路径前先确认它出现在 `read()` 扫出来的清单里，
   * 因此 `../` 之类的名字到不了磁盘。
   *
   * @param {string} artifactId
   * @param {string} name
   * @returns {Promise<{bytes: Buffer, contentType: string, fileName: string}>}
   */
  async function artifactFile(artifactId, name) {
    const fileName = String(name ?? '')
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fileName)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '文件名不合法。')
    }
    const detail = await artifactDetail(artifactId)
    const known = (Array.isArray(detail.files) ? detail.files : []).some((file) => file.name === fileName)
    if (!known) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这份产物里没有这个文件。')
    }
    const bytes = await io.fs.readFileBytes(join(detail.dir, fileName))
    return { bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), contentType: contentTypeOf(fileName), fileName }
  }

  /**
   * 清掉面板上已经结束的任务（内存与磁盘一起），返回清掉几个。
   */
  async function clearFinishedJobs() {
    if (!jobManager) return { removed: 0 }
    return { removed: await jobManager.clearFinished() }
  }

  /**
   * 打开产物所在的文件夹（macOS 用 `open`，Windows 用 `explorer`，Linux 用 `xdg-open`）。
   *
   * 只认产物 id：目录由产物库按 id 重算，调用方给不了任意路径。
   * 无论成功失败都把路径带回去，界面可以在失败时让用户自己复制。
   * @param {string} artifactId
   */
  async function revealArtifact(artifactId) {
    const detail = await artifactDetail(artifactId)
    const dir = detail.dir
    const name = String(io?.platform ?? '')
    const command = name === 'darwin' ? 'open' : name === 'win32' ? 'explorer' : name === 'linux' ? 'xdg-open' : null
    if (command === null || name === '') {
      throw new HydroToolError(ERROR_CODES.INTERNAL, `这个系统（${name}）没有内置的「打开文件夹」命令。`, {
        details: { path: dir },
      })
    }
    let result = null
    try {
      result = await io.run([command, dir], { timeoutMs: 15_000 })
    } catch (error) {
      throw new HydroToolError(ERROR_CODES.INTERNAL, '没能打开文件夹（系统拒绝启动命令）。', {
        details: { path: dir, cause: error instanceof Error ? error.message : String(error) },
      })
    }
    // Windows 的 explorer 正常也会返回 1，所以只有非 win32 才把退出码当失败。
    if (name !== 'win32' && result && typeof result.code === 'number' && result.code !== 0) {
      throw new HydroToolError(ERROR_CODES.INTERNAL, '没能打开文件夹。', {
        details: { path: dir, code: result.code },
      })
    }
    return { path: dir, command }
  }

  return {
    snapshot,
    checkDataset,
    revealArtifact,
    clearFinishedJobs,
    artifactFile,
    models,
    modelParams,
    modelCheck,
    basins,
    calibrationPlan,
    startCalibration,
    cancelCalibration,
    startEvaluate,
    prepareCalibration,
    calibrationStatus,
    artifactDetail,
    dispose() {
      disposed = true
      if (jobManager) jobManager.dispose()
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
/**
 * 物化列名 `value` → 用户认得的变量名。`inText` 为 true 时做文本替换（用于 message）。
 * @param {unknown} column
 * @param {string} variable
 * @param {boolean} [inText]
 * @returns {string|null}
 */
function displayColumn(column, variable, inText = false) {
  if (column === undefined || column === null) return inText ? String(column) : null
  const text = String(column)
  const name = typeof variable === 'string' && variable !== '' ? variable : null
  if (inText) {
    return name === null ? text : text.replace(/'value'/g, `'${name}'`)
  }
  return name !== null && text === 'value' ? name : text
}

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
    // 异常必须带「哪一列、什么情况、几个例子」：只给计数等于让用户自己猜哪里坏了。
    // 物化出来的 CSV 只有 value 一列，直接显示「列 value」等于把内部实现漏给用户；
    // 换成他选的变量名（streamflow / flow）。
    anomalies: anomalies.map((item) => ({
      code: String(item?.code ?? ''),
      column: displayColumn(item?.column, variable),
      count: typeof item?.count === 'number' ? item.count : 0,
      message:
        typeof item?.message === 'string'
          ? displayColumn(item.message, variable, true)
          : '',
      examples: Array.isArray(item?.examples) ? item.examples.slice(0, 3).map(String) : [],
    })),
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

  // 覆盖范围与步长取所有抽样流域的并集/众数：面板卡片要用它填「时间覆盖」「时间步长」，
  // 公开数据集的登记表里这两项通常是 null（登记时不扫数据）。
  let start = null
  let end = null
  /** @type {Map<string, number>} */
  const intervals = new Map()
  for (const item of okResults) {
    const range = item.timeRange
    if (isPlainObject(range)) {
      const itemStart = typeof range.start === 'string' ? range.start.slice(0, 10) : null
      const itemEnd = typeof range.end === 'string' ? range.end.slice(0, 10) : null
      if (itemStart !== null && (start === null || itemStart < start)) start = itemStart
      if (itemEnd !== null && (end === null || itemEnd > end)) end = itemEnd
    }
    if (typeof item.interval === 'string' && item.interval !== '') {
      intervals.set(item.interval, (intervals.get(item.interval) ?? 0) + 1)
    }
  }
  let interval = null
  let best = 0
  for (const [value, count] of intervals) {
    if (count > best) {
      best = count
      interval = value
    }
  }

  // 异常按「代码 + 列」合并，供界面直接列出来（哪种问题、在哪一列、共几处、例子）。
  /** @type {Map<string, {code: string, column: string|null, count: number, message: string, examples: string[]}>} */
  const kinds = new Map()
  for (const item of okResults) {
    const list = Array.isArray(item.anomalies) ? item.anomalies : []
    for (const anomaly of list) {
      const code = String(anomaly?.code ?? '')
      const column = anomaly?.column === undefined || anomaly?.column === null ? null : String(anomaly.column)
      if (code === '') continue
      const key = `${code}|${column ?? ''}`
      const hit = kinds.get(key)
      if (hit) {
        hit.count += typeof anomaly.count === 'number' ? anomaly.count : 0
        if (hit.examples.length === 0 && Array.isArray(anomaly.examples)) hit.examples = anomaly.examples.slice(0, 3).map(String)
      } else {
        kinds.set(key, {
          code,
          column,
          count: typeof anomaly.count === 'number' ? anomaly.count : 0,
          message: typeof anomaly.message === 'string' ? anomaly.message : '',
          examples: Array.isArray(anomaly.examples) ? anomaly.examples.slice(0, 3).map(String) : [],
        })
      }
    }
  }

  return {
    basinsChecked: results.length,
    basinsOk: okResults.length,
    basinCount,
    sampled: results.length < basinCount,
    ok: okResults.length === results.length && results.length > 0,
    anomalyCount,
    missingPctMax: Number(missingPctMax.toFixed(4)),
    timeRange: start !== null && end !== null ? { start, end } : null,
    interval,
    anomalies: [...kinds.values()].sort((a, b) => b.count - a.count).slice(0, 12),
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

/** 登记表允许的时间步长（与 dataset 工具的参数枚举一致）。 */
const KNOWN_TIME_UNITS = new Set(['1h', '3h', '1D', '8D', '1M'])

/**
 * 把 inspect 的步长写法归一成登记表的 timeUnit 写法：`1d` → `1D`。
 * 只处理「数字 + h/d」这一种；其它形态（30m、不规则）原样返回，不猜。
 * @param {string} interval
 * @returns {string}
 */
function normalizeInterval(interval) {
  const match = /^(\d+)\s*([hd])$/i.exec(String(interval).trim())
  if (match === null) return String(interval)
  return match[1] + (match[2].toUpperCase() === 'D' ? 'D' : match[2].toLowerCase())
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

/** 图片/文本文件 → Content-Type（只服务于产物文件预览）。 */
const CONTENT_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
})

/**
 * 按扩展名猜 Content-Type；未知类型一律按二进制流（`application/octet-stream`）。
 * @param {string} fileName
 * @returns {string}
 */
function contentTypeOf(fileName) {
  const dot = String(fileName).lastIndexOf('.')
  const ext = dot === -1 ? '' : String(fileName).slice(dot + 1).toLowerCase()
  return CONTENT_TYPES[ext] ?? 'application/octet-stream'
}
