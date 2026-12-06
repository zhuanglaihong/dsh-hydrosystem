// @ts-check
/**
 * panel/service.test.mjs — 面板服务的单元测试。
 *
 * 这个文件只测「面板这一层的编排」：并行取数、失败降级、字段合并。
 * 业务本身（登记表、就绪判定）已由各自模块的测试覆盖，这里不重复。
 * 面板不跑长任务：下载与登记由用户点「确定」后交给 agent 在会话里执行，
 * 所以这里没有任务视图/进度可言——那段能力已随设计一起删除。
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
  assert.equal('jobs' in snapshot, false, '面板不再有自己跑的后台任务')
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

test('TC-18-07 formatBytes：面板与工具层同口径（二进制进位）', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(14565262987), '13.6 GiB')
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(Number.NaN), '—')
})