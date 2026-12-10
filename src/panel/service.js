// @ts-check
/**
 * panel/service.js — 面板（侧栏 UI）的 **Host 侧快照 + 确定性核查**。
 *
 * 为什么快照与工具同源：面板显示的环境、登记表、产物计数必须与 `<tool>` 同源，
 * 否则「面板说就绪、工具说没装」这类分歧迟早出现（DSH 官方 user-actions 约定）。
 * 本文件因此**不自己写业务**：读环境走 `createEnvAdapter`，读登记表走
 * `handleDatasetAction({action:'list'})`，产物走 `createArtifactStore().list()`。
 *
 * 流域核查和地图由数据域确定性程序完成，面板负责后台任务和进度。
 *
 * @module dsh-hydrosystem/panel/service
 */

import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { createDatasetResolver } from '../data/series-resolver.js'
import {
  DATASET_ID_PATTERN,
  listDatasetRecords,
  readDatasetRecord,
} from '../data/registry.js'
import { PUBLIC_SOURCES } from '../data/public-sources.js'
import { datasetTimeMetadata } from '../data/layouts.js'
import { managedDatasetSource } from '../data/dataset-removal.js'
import { handleCatalogAction } from '../packages/hydrodataset/tools/catalog.logic.js'
import { handleDatasetAction } from '../packages/hydrodataset/tools/dataset.logic.js'
import { handleInspect } from '../packages/hydroutils/tools/inspect.logic.js'
import { handleModelAction } from '../packages/hydromodel/tools/model.logic.js'
import { handleCalibrate, handleEvaluate, readParamRanges, readPreset } from '../packages/hydromodel/tools/run.logic.js'
import { createJobManager } from './jobs.js'
import { createDatasetAudits } from './dataset-audits.js'
import { createDatasetDownloads } from './dataset-downloads.js'
import { installCalibrationExtras, probeCalibrationExtras } from '../env/calibration-extras.js'
import { DEFAULT_WARMUP_DAYS, derivePeriods, estimateBudget, modelCatalog, validatePeriods } from './calibration-plan.js'

/** 核查默认时间窗：足够宽以覆盖绝大多数水文数据集；物化时会裁到真实交集。 */
const DEFAULT_CHECK_RANGE = Object.freeze(['1900-01-01', '2030-12-31'])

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
  const datasetAudits = createDatasetAudits({ config, io, invoke })
  const datasetDownloads = createDatasetDownloads({ config, io, invoke })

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
      runCalibration: async (payload, signal, kind, onProgress) => {
        if (kind === 'provision') return runProvision(signal)
        if (kind === 'evaluate') {
          onProgress({ basinId: payload.basinId, phase: 'evaluating' })
          return handleEvaluate(payload, { ...hydromodel.runDeps('model_run.py'), signal })
        }
        return handleCalibrate(payload, { ...hydromodel.runDeps('model_run.py'), signal, onProgress })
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
    const datasets = await Promise.all((Array.isArray(datasetList?.items) ? datasetList.items : []).map(async (item) => {
      const record = recordsById.get(String(item.id)) ?? {}
      return {
        ...item,
        directoryBytes: await safe(() => datasetAudits.sizeFor(record), null),
        basinCount: item.basinCount ?? (typeof record.basinCount === 'number' ? record.basinCount : null),
        canDeleteSource: records?.skippedCorrupt === 0 &&
          (await managedDatasetSource({ config, io }, record, records.items)) !== null,
        timeRange: datasetTimeMetadata({ ...record, layoutVerified: item.layoutVerified === true }).timeRange,
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
        lastCheck: isPlainObject(record.lastCheck) ? record.lastCheck : null,
      }
    }))
    const artifactsItems = Array.isArray(artifactList?.items) ? artifactList.items : []
    /** @type {Record<string, number>} */
    const byClass = {}
    for (const item of artifactsItems) {
      const cls = String(item?.class ?? 'unknown')
      byClass[cls] = (byClass[cls] ?? 0) + 1
    }

    return {
      generatedAt: new Date(io.now()).toISOString(),
      dataActionsVersion: 1,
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
        ? { ready: false, registeredDatasets: datasets.length, datasetDirBytes: null, orphanDirs: [], removalResiduals: [], hints: ['数据层核查不可用。'] }
        : {
          ready: dataLayer.ready === true,
          registeredDatasets: dataLayer.registeredDatasets ?? datasets.length,
          datasetDirBytes: dataLayer.datasetDirBytes ?? null,
          orphanDirs: Array.isArray(dataLayer.orphanDirs) ? dataLayer.orphanDirs : [],
          downloadOnlyDirs: Array.isArray(dataLayer.downloadOnlyDirs) ? dataLayer.downloadOnlyDirs : [],
          removalResiduals: Array.isArray(dataLayer.removalResiduals) ? dataLayer.removalResiduals : [],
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

  // 旧面板缓存仍可提交，但也统一启动全量核查。
  function checkDataset(params) {
    return datasetAudits.start({ dataset: params?.dataset, kind: 'check_usability', timeRange: params?.timeRange })
  }

  function removeDataset(params) {
    const id = params?.dataset
    if (typeof params?.path !== 'string') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请从数据列表选择要移除的数据集。')
    }
    if (jobManager?.list().some((job) => job.dataset === id && job.status === 'running')) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '该数据集有模型任务正在运行，请等待完成后再移除。')
    }
    return handleDatasetAction({
      action: 'remove', id, expectedPath: params.path, deleteManagedFiles: params.deleteManagedFiles,
      confirm: params.confirm,
    }, datasetDeps)
  }

  async function datasetRemovalOptions(id) {
    if (typeof id !== 'string' || !DATASET_ID_PATTERN.test(id)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择要删除的数据集。')
    }
    const records = await listDatasetRecords(io, config.registryDir)
    const record = records.items.find((item) => item.id === id)
    if (!record || typeof record.path !== 'string') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这条登记已变更，请刷新数据列表。')
    }
    return {
      path: record.path,
      canDeleteSource: records.skippedCorrupt === 0 &&
        (await managedDatasetSource(datasetDeps, record, records.items)) !== null,
    }
  }

  /**
   * 登记一份已有目录：**确定性动作，不经过 agent**。
   *
   * 为什么面板自己就能做：登记只有三件事——认 id、探一次真实数据根（上游发布包
   * 常常要点进上一级）、写登记表。全部有界、可重复、秒级，不需要模型推理；让用户
   * 为此开一个会话、看 agent 一步步调工具，是把确定性的活当成了探索。
   *
   * 失败时仍把可读原因抛给界面，由用户决定要不要交给 agent 去「智能登记」
   * （目录层级猜不准、reader 选错这类才需要推理）。
   *
   * @param {Record<string, unknown>} params - {path, id?, dataType?, timeUnits?}
   * @returns {Promise<Record<string, any>>}
   */
  async function registerDataset(params) {
    if (disposed) throw new HydroToolError(ERROR_CODES.INTERNAL, '面板已关闭。')
    const rawPath = typeof params?.path === 'string' ? params.path.trim() : ''
    if (rawPath === '') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '要登记哪个目录？先在上面选一个文件夹。')
    }
    if (!isAbsolute(rawPath)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        '目录路径要写完整的绝对路径（以 / 开头）。',
        { details: { hint: '点上面的拖拽区选一次文件夹，路径会自动填好。' } },
      )
    }
    try {
      const info = await io.fs.stat(rawPath)
      if (info?.isDirectory !== true) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `这不是一个文件夹：${rawPath}`)
      }
    } catch (error) {
      if (error instanceof HydroToolError) throw error
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `这个路径不存在或读不了：${rawPath}`,
        { details: { hint: '确认目录还在、且当前用户有读权限。' } },
      )
    }

    const id = typeof params?.id === 'string' && params.id.trim() !== ''
      ? params.id.trim()
      : inferDatasetId(rawPath)
    if (!DATASET_ID_PATTERN.test(id)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `数据集 id 只能用小写字母、数字、点、下划线和短横线：${id}`,
        { details: { hint: '把「数据集 id」那一栏改成上面这种形式即可。' } },
      )
    }

    // 公开数据集只能用上游自己的名字（reader 留空），自制/外部数据必须给 reader。
    const publicAlias = Object.hasOwn(PUBLIC_SOURCES, id)
    const dataType = typeof params?.dataType === 'string' ? params.dataType.trim() : ''
    const reader = publicAlias ? undefined : dataType === '' || dataType === 'auto' ? 'selfmade' : dataType
    const timeUnits = Array.isArray(params?.timeUnits)
      ? params.timeUnits.map(String).filter((unit) => unit !== '')
      : null

    const deps = { config, io, invoke }
    /** @type {Record<string, any>} */
    let registered
    try {
      registered = await handleDatasetAction(
        {
          action: 'register_local',
          id,
          path: rawPath,
          ...(reader === undefined ? {} : { reader }),
          ...(timeUnits === null || timeUnits.length === 0 ? {} : { timeUnits }),
        },
        deps,
      )
    } catch (error) {
      // 登记失败的原因（层级不对、reader 不对、目录骨架不符）恰好是最需要推理的一步，
      // 原样把 code/hint 交给界面，让用户能自己改，或点「让 agent 帮我」。
      throw error
    }

    const status = await safe(
      () => handleDatasetAction({ action: 'status', id }, deps),
      null,
    )
    const dataset = status && isPlainObject(status.dataset) ? status.dataset : null

    return {
      dataset: id,
      registered: isPlainObject(registered?.registered) ? registered.registered : null,
      status: dataset,
      check: null,
      warnings: Array.isArray(registered?.warnings) ? registered.warnings.map(String) : [],
      hints: [
        ...(Array.isArray(registered?.hints) ? registered.hints.map(String) : []),
        ...(dataset?.hints === undefined ? [] : []),
      ],
      remote: false,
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
      externalModels: hydromodel?.externalModels ? await hydromodel.externalModels.list() : [],
      ready: status?.ready === true,
      provisioning: status?.provisioning ?? null,
      calibration: calibration ?? { ready: false, missing: ['hydromodel', 'numba', 'spotpy'], python: null },
    }
  }

  function inspectExternalModel(payload) {
    if (!hydromodel?.externalModels) throw new HydroToolError(ERROR_CODES.INTERNAL, '模型接入服务不可用。')
    return hydromodel.externalModels.inspect(payload)
  }

  function approveExternalModel(payload) {
    if (disposed || !hydromodel?.externalModels) throw new HydroToolError(ERROR_CODES.INTERNAL, '模型接入服务不可用。')
    return hydromodel.externalModels.approve(payload)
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
  async function modelParams(model, modelRef) {
    if (!hydromodel) throw new HydroToolError(ERROR_CODES.INTERNAL, '率定内核未接线。')
    const id = String(model ?? '')
    const deps = { env: hydromodel.env, paths: hydromodel.pathsFor('model_info.py'),
      invokePython: hydromodel.invoker, externalModels: hydromodel.externalModels }
    if (modelRef !== undefined) return handleModelAction({ action: 'describe', modelRef }, deps)
    if (!/^[a-z0-9_]+$/.test(id)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型 id 不合法。')
    return cachedProbe(`params:${id}`, () => handleModelAction({ action: 'describe', model: id }, deps))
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
  async function calibrationPlan(dataset, model, warmupDays, modelRef, algorithm) {
    const id = String(dataset ?? '')
    if (!DATASET_ID_PATTERN.test(id)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 id 不合法：${id || '（空）'}。`)
    const external = modelRef === undefined ? null : await hydromodel.externalModels.get(modelRef)
    const found = await readDatasetRecord(io, config.registryDir, id)
    const record = found.ok === true ? found.record : null

    // 缺少登记范围和已知发行范围时，再读取一个流域为率定向导提供默认时间窗。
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

    const warmup = Number.isInteger(warmupDays) && warmupDays >= 0 ? warmupDays : external?.warmupSteps
    const periods = derivePeriods(timeRange, warmup === undefined ? {} : { warmupDays: warmup })
    const presets = ['fast', 'precise'].map((preset) => ({
      preset,
      budget: external
        ? estimateBudget(external.id, preset, 'SCE_UA', external.parameters.length)
        : model ? estimateBudget(String(model), preset, algorithm) : null,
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
    // 以下几条以前要等后台子进程起来才报，用户看到的是「任务已创建 → 失败」。
    // 入口就拒掉，按钮点下去立刻有明确提示（界面已挡，但接口也得挡）。
    if (!payload?.dataset || !payload?.model) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '率定需要数据集与模型。', {
        details: { hint: '先选一个数据集，再选要率定的模型。' },
      })
    }
    if (basins.length === 0) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请至少选一个流域再开始率定。', {
        details: { hint: '在流域列表里勾一个，或直接给 basinId。' },
      })
    }
    readPreset(payload?.preset)
    let external = null
    if (payload?.modelRef !== undefined) {
      external = await hydromodel.externalModels.get(payload.modelRef)
      if (basins.length > 1) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '接入模型每次率定一个流域。')
      if (payload.model !== undefined && payload.model !== external.id) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '模型名称与选择的快照不一致。')
      }
      payload = { ...payload, model: external.id }
    }
    if (basins.length > 32) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '一次最多率定 32 个流域，请分批。')
    }
    const ranges = readParamRanges(payload?.paramRanges)
    if (ranges !== null) {
      const known = external
        ? (external.parameters ?? []).map((item) => item.name)
        : ((await modelParams(String(payload.model)))?.parameters ?? []).map((item) => item.name)
      const unknown = Object.keys(ranges).filter((name) => !known.includes(name))
      if (unknown.length > 0) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `${String(payload.model)} 没有这些参数：${unknown.join('、')}。`, {
          details: { hint: `可用参数：${known.join(' / ')}。` },
        })
      }
    }
    const requestedRanges = ranges ?? {}
    const defaultRanges = Object.fromEntries((external?.parameters ?? []).map((item) => [item.name, [item.min, item.max]]))
    const result = await jobManager.start(payload, { settings: {
      modelName: external?.name ?? payload.model,
      modelVersion: external?.version ?? null,
      algorithm: String(payload.algorithm ?? 'SCE_UA'),
      loss: String(payload.loss ?? 'NSE'),
      trainPeriod: payload.trainPeriod,
      testPeriod: payload.testPeriod,
      warmupLength: payload.warmupLength ?? external?.warmupSteps ?? DEFAULT_WARMUP_DAYS,
      basinArea: typeof payload.basinArea === 'number' ? payload.basinArea : null,
      mainRiverLength: typeof payload.mainRiverLength === 'number' ? payload.mainRiverLength : null,
      parameterRanges: { ...defaultRanges, ...requestedRanges },
    } })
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
      // 面板上训练期给 9 个指标，验证期只算 3 个，剩下 6 行就只能显示「—」。
      // 同一套指标两边都有，用户才能对比（真机 xaj 反馈过这一屏）。
      metrics: ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV'],
      force: true,
      ...(typeof result.modelRef === 'string' ? { modelRef: result.modelRef } : {}),
    }
    const started = await jobManager.start(payload, { kind: 'evaluate', settings: {
      testPeriod: payload.period,
      parameters: result.bestParams,
    } })
    // 与 startCalibration 同一个返回形状：失败要抛出去（否则并发满了点「验证期评估」
    // 会拿到 200 却什么都不发生，界面上毫无提示）。
    if (started.ok !== true) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, started.message, { details: { code: started.code } })
    }
    return started.job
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
    return openFolder(detail.dir)
  }

  async function revealDataset(params) {
    const id = params?.dataset
    let dir
    if (params?.root === true) {
      dir = config.datasetsDir
    } else {
      if (typeof id !== 'string' || !DATASET_ID_PATTERN.test(id)) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择已登记的数据集。')
      }
      const found = await readDatasetRecord(io, config.registryDir, id)
      if (!found.ok) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这条登记已变更，请刷新数据列表。')
      dir = found.record.path
    }
    if (typeof dir !== 'string' || !isAbsolute(dir) ||
        (await io.fs.stat(dir).catch(() => null))?.isDirectory !== true) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '数据目录不存在或不可访问。')
    }
    return openFolder(dir)
  }

  async function openFolder(dir) {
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
    datasetAudits,
    datasetDownloads,
    checkDataset,
    registerDataset,
    removeDataset,
    datasetRemovalOptions,
    revealDataset,
    revealArtifact,
    clearFinishedJobs,
    artifactFile,
    models,
    inspectExternalModel,
    approveExternalModel,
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
      datasetAudits.dispose()
      datasetDownloads.dispose()
      if (jobManager) jobManager.dispose()
    },
  }
}

/* ------------------------------------------------------------------ *
 * 核查辅助
 * ------------------------------------------------------------------ */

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
 * 目录名 → 数据集 id。
 *
 * 顺序很关键：先认公开数据集别名（`CAMELS_US`、`camels_us_v2` 都该登记成
 * `camels_us`，因为公开数据集只能用上游自己的名字），再退到「目录名小写化」。
 *
 * @param {string} path
 * @returns {string}
 */
function inferDatasetId(path) {
  const tail = String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const lowered = tail.toLowerCase()
  // 长名字优先命中（camels_col 不应被 camels 抢走）。
  const ids = Object.keys(PUBLIC_SOURCES).sort((a, b) => b.length - a.length)
  for (const id of ids) {
    if (lowered.includes(id)) return id
  }
  return lowered
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
}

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
