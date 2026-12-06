// @ts-check
/**
 * panel/service.js — 面板（侧栏 UI）的 **Host 侧只读快照**。
 *
 * 为什么只有这一份：面板显示的环境、登记表、产物计数必须与 `<tool>` 同源，
 * 否则「面板说就绪、工具说没装」这类分歧迟早出现（DSH 官方 user-actions 约定）。
 * 本文件因此**不自己写业务**：读环境走 `createEnvAdapter`，读登记表走
 * `handleDatasetAction({action:'list'})`，产物走 `createArtifactStore().list()`。
 *
 * 为什么没有「后台任务」：面板不自己跑下载/登记这类长时间动作。用户点「确定」
 * 之后由 `client.js` 新开一个会话把提示词交给 agent，动作在对话里执行——
 * 过程可见、可以随时停止、刷新页面也不会丢（会话是宿主持久对象，内存任务不是）。
 * 这里只留一个快照端点，让面板知道磁盘上的真状态。
 *
 * @module dsh-hydrosystem/panel/service
 */

import { listDatasetRecords } from '../data/registry.js'
import { handleDatasetAction } from '../packages/hydrodataset/tools/dataset.logic.js'

/**
 * @typedef {object} PanelServiceInput
 * @property {any} config - 归一后的配置。
 * @property {any} io - io 契约。
 * @property {{status: () => Promise<any>}} env - 环境适配器（与 hydro_workspace 同源）。
 * @property {{collect: () => Promise<any>}} data - 数据层体检（与 hydro_workspace 同源）。
 * @property {{list: (filter?: Record<string, unknown>) => Promise<any>}} artifacts - 产物库。
 * @property {{warn: Function}} [logger]
 */

/**
 * 建立面板服务。
 *
 * @param {PanelServiceInput} input
 * @returns {{snapshot: () => Promise<any>, dispose: () => void}}
 */
export function createPanelService(input) {
  const { config, io, env, data, artifacts } = input

  const datasetDeps = { config, io }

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
    }
  }

  return {
    snapshot,
    dispose() {
      disposed = true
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