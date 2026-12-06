// @ts-check
/**
 * panel/service.js — 面板（侧栏 UI）的 **Host 侧唯一实现**。
 *
 * 为什么只有这一份：面板按钮、Agent 工具、命令行三条入口都必须落到同一段逻辑上，
 * 否则「面板说登记成功、工具说没有」这类分歧迟早出现（DSH 官方 user-actions 约定）。
 * 本文件因此**不自己写业务**：读环境走 `createEnvAdapter`，读登记表走
 * `handleDatasetAction({action:'list'})`，下载走同一个 `download` 动作。
 *
 * 职责边界：
 *   - `snapshot()`：一次给面板一份完整快照（环境 + 路径 + 数据集 + 产物汇总）；
 *   - `startDownload()`：后台起一个下载任务，返回任务视图；面板轮询 `jobOf()` 看进度；
 *   - 任务只存在内存里：插件重载后任务消失，但**下载目录与登记表是真实落盘的**，
 *     所以面板下次快照能看到结果。
 *
 * @module dsh-hydrosystem/panel/service
 */

import { join } from 'node:path'

import { directoryBytes } from '../data/doctor.js'
import { listDatasetRecords } from '../data/registry.js'
import { PUBLIC_SIZE_BYTES } from '../data/public-sources.js'
import { handleDatasetAction } from '../packages/hydrodataset/tools/dataset.logic.js'

/** 下载任务保留多少个（避免长时间不重启时无限增长）。 */
const MAX_JOBS = 20

/**
 * @typedef {object} PanelServiceInput
 * @property {any} config - 归一后的配置。
 * @property {any} io - io 契约。
 * @property {{status: () => Promise<any>}} env - 环境适配器（与 hydro_workspace 同源）。
 * @property {{collect: () => Promise<any>}} data - 数据层体检（与 hydro_workspace 同源）。
 * @property {{list: (filter?: Record<string, unknown>) => Promise<any>}} artifacts - 产物库。
 * @property {(script: string, payload: unknown, options?: Record<string, unknown>) => Promise<any>} invoke
 *   Python 调用器（与 hydro_dataset 同源）。
 * @property {{warn: Function}} [logger]
 */

/**
 * 建立面板服务。
 *
 * @param {PanelServiceInput} input
 * @returns {{snapshot: () => Promise<any>, startDownload: (args: Record<string, unknown>) => Promise<any>, jobOf: (id: string) => Promise<any>, jobs: () => any[], dispose: () => void}}
 */
export function createPanelService(input) {
  const { config, io, env, data, artifacts, invoke, logger } = input

  /** @type {Map<string, any>} */
  const jobs = new Map()
  let disposed = false

  const datasetDeps = { config, io, invoke }
  const workspaceDeps = { config, io, env, data, artifacts }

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

    // 就绪状态由 `list` 现算（它每次都 stat 目录），而流域数/时间范围/登记时间只在
    // 登记表里——两处按 id 合并，面板才既有「活状态」又有「档案」。工具层的返回体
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
        ? { ready: false, registeredDatasets: datasets.length, datasetDirBytes: null, orphanDirs: [], hints: ['数据层体检不可用。'] }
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
      jobs: Array.from(jobs.values()).map(jobView).slice(0, MAX_JOBS),
    }
  }

  /**
   * 起一个后台下载任务。
   *
   * 这里**不再问一次体积**：面板在点「确定」之前已经把体积和目标目录写进确认框了，
   * 用户的点击就是确认。因此直接带 `confirm:true` 调同一个下载动作。
   *
   * @param {Record<string, unknown>} args
   * @returns {Promise<Record<string, any>>}
   */
  async function startDownload(args) {
    const dataset = typeof args?.dataset === 'string' ? args.dataset.trim() : ''
    if (dataset === '') {
      return { ok: false, error: { code: 'INVALID_INPUT', message: '缺少 dataset。' } }
    }
    // 同一个数据集已有任务在跑：直接返回那一个，避免并排下两遍同一个包。
    for (const job of jobs.values()) {
      if (job.dataset === dataset && job.status === 'running') {
        return { ok: true, job: await jobView(job), alreadyRunning: true }
      }
    }

    const job = {
      id: `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      dataset,
      status: 'running',
      startedAt: io.now(),
      endedAt: null,
      bytes: 0,
      total: PUBLIC_SIZE_BYTES[dataset] ?? null,
      message: '正在解析文件清单…',
      error: null,
      result: null,
      bytesAt: 0,
      _sampledAt: 0,
    }
    jobs.set(job.id, job)
    trimJobs()

    // 后台跑，立即返回：面板靠轮询 jobOf 拿进度。
    void (async () => {
      try {
        const result = await handleDatasetAction(
          { action: 'download', dataset, confirm: true, resume: args?.resume !== false },
          datasetDeps,
        )
        if (disposed) return
        job.status = 'done'
        job.message = '下载完成，已自动登记。'
        job.result = {
          registered: result?.registered ?? null,
          downloaded: result?.downloaded ?? null,
        }
        job.bytes = typeof result?.downloaded?.bytes === 'number' ? result.downloaded.bytes : job.bytes
      } catch (error) {
        if (disposed) return
        job.status = 'failed'
        job.error = {
          code: typeof error?.code === 'string' ? error.code : 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        }
        job.message = job.error.message
        logger?.warn?.(`hydrosystem: 下载 ${dataset} 失败：${job.message}`)
      } finally {
        if (!disposed) job.endedAt = io.now()
      }
    })()

    return { ok: true, job: await jobView(job) }
  }

  /**
   * 登记一个已有目录（面板「添加已有数据集」的确定按钮）。
   *
   * 与工具走同一个 `register_local`：布局探测、reader 判定、就绪检查全在那一处，
   * 面板只把「用户选的目录 + 类型」交出去。失败原样回错误码，由界面说人话。
   *
   * @param {Record<string, unknown>} args
   * @returns {Promise<Record<string, any>>}
   */
  async function registerDataset(args) {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (path === '') return { ok: false, error: { code: 'INVALID_INPUT', message: '缺少目录路径。' } }
    if (id === '') return { ok: false, error: { code: 'INVALID_INPUT', message: '缺少数据集 id。' } }
    try {
      const result = await handleDatasetAction(
        {
          action: 'register_local',
          id,
          path,
          ...(typeof args?.kind === 'string' && args.kind !== '' && args.kind !== 'auto' ? { kind: args.kind } : {}),
          ...(typeof args?.reader === 'string' && args.reader !== '' ? { reader: args.reader } : {}),
        },
        datasetDeps,
      )
      return { ok: true, registered: result?.registered ?? null, hints: Array.isArray(result?.hints) ? result.hints : [] }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
          hint: error?.details?.hint ?? null,
        },
      }
    }
  }

  /**
   * 任务视图（对外字段；内部缓存字段不外泄）。
   *
   * 运行中的任务会**按需采样**下载目录体积（最多 2 秒一次），据此算百分比：
   * Python 侧进度走 stderr，面板拿不到；而目录体积是真实落盘量，不需要改协议。
   *
   * @param {string} id
   * @returns {Promise<Record<string, any>>}
   */
  async function jobOf(id) {
    const job = jobs.get(String(id))
    if (job === undefined) return { ok: false, error: { code: 'INVALID_INPUT', message: '没有这个任务。' } }
    return { ok: true, job: await jobView(job) }
  }

  /**
   * @param {any} job
   * @returns {Promise<Record<string, any>>}
   */
  async function jobView(job) {
    if (job.status === 'running' && io.now() - job._sampledAt > 2_000) {
      job._sampledAt = io.now()
      const bytes = await safe(() => directoryBytes(io, join(config.datasetsDir, job.dataset)), null)
      if (typeof bytes === 'number') {
        job.bytes = Math.max(job.bytes, bytes)
        if (job.total !== null && job.total > 0) {
          job.message = `已下载 ${formatBytes(job.bytes)} / ${formatBytes(job.total)}`
        } else {
          job.message = `已下载 ${formatBytes(job.bytes)}`
        }
      }
    }
    return {
      id: job.id,
      dataset: job.dataset,
      status: job.status,
      bytes: job.bytes,
      total: job.total,
      percent: job.status === 'done'
        ? 100
        : job.total !== null && job.total > 0
          ? Math.min(99, Math.floor((job.bytes / job.total) * 100))
          : null,
      message: job.message,
      error: job.error,
      result: job.result,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
    }
  }

  function trimJobs() {
    while (jobs.size > MAX_JOBS) {
      const oldest = jobs.keys().next()
      if (oldest.done === true) break
      jobs.delete(oldest.value)
    }
  }

  return {
    snapshot,
    registerDataset,
    startDownload,
    jobOf,
    jobs: () => Array.from(jobs.values()).map(jobView),
    dispose() {
      disposed = true
      jobs.clear()
    },
  }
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