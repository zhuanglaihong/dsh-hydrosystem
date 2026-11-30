// @ts-check
/**
 * `hydro_series` 测试用的公共夹具：真临时目录 + 真产物库 + 假 Python。
 *
 * 为什么不用假 io：series 的核心是"落产物 + 同参数复用"，产物库的槽位、
 * content-key、staging→rename 都只在真 fs 上才成立（P8-1 吃过"假 io 全绿、
 * 真机崩"的亏）。
 *
 * 假 Python 会**真的把 `data.csv` 写进 staging**：否则 `store.commit()` 会因为
 * "没有载荷"失败，测出来的就不是 series 的行为。
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createArtifactStore } from '../../src/artifacts/store.js'
import { createNodeIo } from '../../src/bridge/node-io.js'
import { datasetRecordPath } from '../../src/data/registry.js'

/** 假 Python 写进产物的 CSV。 */
const FAKE_CSV = 'time,basin,flow\n2024-01-01,b1,1.5\n2024-01-02,b1,2.5\n'

/**
 * 造一个带登记表的数据集目录。
 *
 * 数据文件本身不需要存在——Python 是假的；登记表是真的，因为 logic 层要读它。
 *
 * @param {string} root 临时根目录。
 * @param {string} id 数据集 id。
 * @param {{timeUnits?: string[]|null, reader?: string}} [options]
 * @returns {Promise<string>} 数据集目录绝对路径。
 */
export async function makeDataset(root, id, options = {}) {
  const datasetsDir = join(root, 'dataset')
  const registryDir = join(root, 'registry')
  const dataDir = join(datasetsDir, id)
  await mkdir(dataDir, { recursive: true })
  await mkdir(join(registryDir, 'datasets'), { recursive: true })
  const record = {
    schemaVersion: 1,
    id,
    kind: options.reader === 'rsvrinflow' ? 'other' : 'selfmade',
    reader: options.reader ?? 'selfmade',
    path: dataDir,
    timeUnits: options.timeUnits === undefined ? ['1D'] : options.timeUnits,
    variables: { flow: 'mm/d' },
    basinCount: 2,
    timeRange: ['2020-01-01', '2020-12-31'],
    license: null,
    preparedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  await writeFile(datasetRecordPath(registryDir, id), JSON.stringify(record, null, 2), 'utf8')
  return dataDir
}

/**
 * @typedef {object} SeriesHarness
 * @property {string} root 临时根目录（用 `cleanup` 删）。
 * @property {any} config 归一后的配置形状（只含 series 用到的字段）。
 * @property {any} io 真 node io。
 * @property {any} deps 直接喂给 `handleSeriesAction`。
 * @property {Array<{script: string, params: any, options: any}>} requests 已发生的 Python 调用。
 * @property {() => Promise<void>} cleanup 删临时目录。
 */

/**
 * 建一套夹具。
 *
 * @param {Record<string, unknown>} [options]
 * @param {Record<string, unknown>} [options.overrides] 覆盖 config 字段。
 * @param {boolean} [options.emptyFiles] 让假 Python 返回 `files: []`（模拟区间无数据）。
 * @param {Record<string, unknown>} [options.summary] 覆盖假 summary 的字段（如 `{leadSteps: 3}`）。
 * @returns {Promise<SeriesHarness>}
 */
export async function createSeriesHarness(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'series-harness-'))
  const config = {
    dataRoot: join(root, 'data'),
    stateRoot: join(root, 'state'),
    cacheRoot: join(root, 'cache'),
    hydrosystemRoot: join(root, 'repo'),
    datasetsDir: join(root, 'dataset'),
    registryDir: join(root, 'registry'),
    artifactsDir: join(root, 'repo', 'artifacts'),
    calibrateDir: join(root, 'repo', 'calibrate'),
    hashStrategy: 'mtime-size',
    hydroutilsVersion: '0.2.0',
    maxSeriesCells: 100_000_000,
    retention: { plot: 30, diagnose: 90, convert: 7, series: 30 },
    keepPerKey: { plot: 2, diagnose: 5, convert: 2, series: 5 },
    mirrorPlots: false,
    ...options.overrides,
  }
  const io = createNodeIo()
  const artifacts = createArtifactStore({
    config,
    io,
    pluginVersion: '0.1.0',
    envFingerprint: async () => ({ hydroutils: '0.2.0', plugin: '0.1.0', python: '3.12.12' }),
    workspaceRoot: join(root, 'ws'),
  })

  /** @type {Array<{script: string, params: any, options: any}>} */
  const requests = []
  const invoke = async (/** @type {string} */ script, /** @type {any} */ params, /** @type {any} */ opts) => {
    requests.push({ script, params, options: opts })
    if (options.emptyFiles === true) {
      return { ok: true, data: { summary: null, files: [] }, artifacts: [], warnings: [] }
    }
    const artifactDir = String(opts?.artifactDir ?? '')
    await mkdir(artifactDir, { recursive: true })
    await writeFile(join(artifactDir, 'data.csv'), FAKE_CSV, 'utf8')
    return {
      ok: true,
      data: {
        summary: {
          basins: 1,
          timeSteps: 2,
          timeRange: ['2024-01-01', '2024-01-02'],
          dim: 'basin',
          variables: [{ name: 'flow', unit: 'mm/d', min: 1.5, max: 2.5, missingPct: 0 }],
          ...(options.summary ?? {}),
        },
        files: [{ name: 'data.csv', timeUnit: options.fileTimeUnit ?? '1D', rows: 2, bytes: Buffer.byteLength(FAKE_CSV) }],
      },
      artifacts: [],
      warnings: [],
    }
  }

  return {
    root,
    config,
    io,
    // `requests` 也挂在 deps 上：测试里更常写 `deps.requests.length`。
    deps: { config, io, artifacts, invoke, requests },
    requests,
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}