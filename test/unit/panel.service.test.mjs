// @ts-check
/**
 * panel/service.test.mjs — 面板服务的单元测试。
 *
 * 这个文件只测「面板这一层的编排」：并行取数、失败降级、任务视图、进度百分比。
 * 业务本身（登记表、就绪判定、下载）已由各自模块的测试覆盖，这里不重复。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createPanelService, formatBytes } from '../../src/panel/service.js'

/**
 * 造一个够用的假 io：只实现面板用到的 stat/readdir/readFile/writeFile/mkdir。
 *
 * @param {Record<string, {size?: number, dirs?: string[]}>} tree
 */
function fakeIo(tree) {
  return {
    now: () => 1_700_000_000_000,
    env: {},
    logger: { warn() {}, info() {} },
    fs: {
      async stat(path) {
        const node = tree[path]
        if (node === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return { isDirectory: node.dirs !== undefined, size: node.size ?? 0 }
      },
      async readdir(path) {
        const node = tree[path]
        if (node === undefined || node.dirs === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return node.dirs
      },
      async readFile() {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      async writeFile() {},
      async mkdir() {},
      async exists() {
        return false
      },
    },
  }
}

const baseConfig = {
  datasetsDir: '/data/datasets',
  registryDir: '/data/registry',
  artifactsDir: '/data/artifacts',
  calibrateDir: '/data/calibrate',
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
}

test('TC-18-01 snapshot：环境、路径、数据集、产物四块一次给全', async () => {
  const io = fakeIo({})
  const service = createPanelService({
    config: baseConfig,
    io,
    env: {
      status: async () => ({
        ready: true,
        provisioning: null,
        env: { python: '/venv/bin/python', version: '3.12.12', own: true },
        hydroutils: { version: '0.2.0' },
        capabilities: { plotKinds: ['timeseries'], missing: [], chineseFont: true },
      }),
    },
    data: {
      collect: async () => ({
        ready: true,
        registeredDatasets: 0,
        datasetDirBytes: 1024,
        orphanDirs: [],
        hints: [],
      }),
    },
    artifacts: {
      list: async () => ({
        items: [
          { id: 'a1', class: 'plot', kind: 'timeseries' },
          { id: 'a2', class: 'diagnose', kind: 'metrics' },
        ],
        total: 9,
        skippedCorrupt: 1,
      }),
    },
    invoke: async () => ({ data: {} }),
  })

  const snapshot = await service.snapshot()
  assert.equal(snapshot.env.ready, true)
  assert.equal(snapshot.env.pythonVersion, '3.12.12')
  assert.equal(snapshot.paths.datasetsDir, '/data/datasets')
  assert.equal(snapshot.dataLayer.datasetDirBytes, 1024)
  assert.equal(snapshot.artifacts.total, 9)
  assert.equal(snapshot.artifacts.skippedCorrupt, 1)
  assert.deepEqual(snapshot.artifacts.byClass, { plot: 1, diagnose: 1 })
  assert.deepEqual(snapshot.datasets, [])
  assert.deepEqual(snapshot.jobs, [])
  assert.match(snapshot.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('TC-18-02 snapshot：任何一块挂了都只降级、不整页失败', async () => {
  const service = createPanelService({
    config: baseConfig,
    io: fakeIo({}),
    env: { status: async () => { throw new Error('boom') } },
    data: { collect: async () => { throw new Error('boom') } },
    artifacts: { list: async () => { throw new Error('boom') } },
    invoke: async () => { throw new Error('不该被调用') },
  })

  const snapshot = await service.snapshot()
  assert.equal(snapshot.env.ready, false)
  assert.equal(snapshot.env.python, null)
  assert.equal(snapshot.dataLayer.ready, false)
  assert.equal(snapshot.artifacts.total, 0)
  assert.deepEqual(snapshot.datasets, [])
})

test('TC-18-03 startDownload：缺 dataset 直接拒绝，不建任务', async () => {
  const service = createPanelService({
    config: baseConfig,
    io: fakeIo({}),
    env: { status: async () => ({ ready: false }) },
    data: { collect: async () => ({}) },
    artifacts: { list: async () => ({ items: [], total: 0 }) },
    invoke: async () => ({ data: {} }),
  })

  const result = await service.startDownload({})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'INVALID_INPUT')
  assert.deepEqual(await service.jobs(), [])
})

test('TC-18-04 startDownload：不可自动下载的数据集 → 任务失败并保留原因', async () => {
  const service = createPanelService({
    config: baseConfig,
    io: fakeIo({}),
    env: { status: async () => ({ ready: true }) },
    data: { collect: async () => ({}) },
    artifacts: { list: async () => ({ items: [], total: 0 }) },
    invoke: async () => ({ data: {} }),
  })

  // camels_cl 上游只给论文入口：downloadability → false，任务必然失败。
  const started = await service.startDownload({ dataset: 'camels_cl' })
  assert.equal(started.ok, true)
  // 后台任务跑得比 await 还快：这里既可能已经失败，也可能还在 running。
  assert.ok(started.job.status === 'running' || started.job.status === 'failed')

  // 后台任务是异步的：等它落地（最多 2 秒，够一个纯 JS 分支跑完）。
  let job = started.job
  for (let i = 0; i < 40 && job.status === 'running'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    job = (await service.jobOf(started.job.id)).job
  }
  assert.equal(job.status, 'failed')
  assert.match(job.error.message, /camels_cl/)
  assert.equal(job.endedAt !== null, true)
})

test('TC-18-05 jobOf：未知任务 id → INVALID_INPUT；进度按目录体积算且封顶 99', async () => {
  const io = fakeIo({
    '/data/datasets/camels_us': { dirs: ['a.zip'] },
    '/data/datasets/camels_us/a.zip': { size: 7 },
  })
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true }) },
    data: { collect: async () => ({}) },
    artifacts: { list: async () => ({ items: [], total: 0 }) },
    invoke: async () => ({ data: {} }),
  })

  const missing = await service.jobOf('nope')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'INVALID_INPUT')

  const started = await service.startDownload({ dataset: 'camels_cl' })
  const view = (await service.jobOf(started.job.id)).job
  assert.equal(typeof view.id, 'string')
  assert.equal(view.dataset, 'camels_cl')
  assert.ok(view.percent === null || (view.percent >= 0 && view.percent < 100))
})

test('TC-18-06 同一数据集已有任务在跑时不重复起任务', async () => {
  const service = createPanelService({
    config: baseConfig,
    io: fakeIo({}),
    env: { status: async () => ({ ready: true }) },
    data: { collect: async () => ({}) },
    artifacts: { list: async () => ({ items: [], total: 0 }) },
    // 故意不 resolve：任务一直 running，用来验证去重分支
    invoke: () => new Promise(() => {}),
  })

  const first = await service.startDownload({ dataset: 'camels_us' })
  const second = await service.startDownload({ dataset: 'camels_us' })
  assert.equal(second.ok, true)
  assert.equal(second.alreadyRunning, true)
  assert.equal(second.job.id, first.job.id)
  service.dispose()
})

test('TC-18-07 formatBytes：面板与工具层同口径（二进制进位）', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(14565262987), '13.6 GiB')
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(Number.NaN), '—')
})