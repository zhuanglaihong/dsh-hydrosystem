// @ts-check
/**
 * artifacts/prune.js 单元测试 —— specs/03 的 TC-03-20。
 *
 * 清理是最危险的一段：误删就是丢用户产物。因此用例重点是"什么情况下绝不删"。
 */

import { test } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { join, sep } from 'node:path'

import { pruneArtifacts } from '../../src/artifacts/prune.js'
import { resolveArtifactDir } from '../../src/artifacts/layout.js'
import { writeMeta } from '../../src/artifacts/store.js'

/* ------------------------------------------------------------------ *
 * 内存假 io（极简版，契约同 specs/03 §1.1）
 * ------------------------------------------------------------------ */

/** @returns {any} */
function createMemoryIo() {
  /** @type {Map<string, any>} */
  const entries = new Map()
  const state = { nowMs: Date.parse('2026-06-01T00:00:00.000Z') }
  /** @param {string} value */
  const norm = (value) => {
    // 这是**POSIX 语义**的内存文件系统：先把平台分隔符统一成 '/'，否则 Windows 上
    // join() 产生的反斜杠会让 readdir/parentOf 全部失效。
    let path = String(value).split(sep).join('/').replace(/\/{2,}/g, '/')
    // 内存文件系统按 POSIX 语义存键：Windows 的盘符（D:）也剥掉，
    // 否则测试里的 '/ws/...' 与 join 出来的 'D:\ws\...' 永远对不上。
    if (/^[A-Za-z]:/.test(path)) path = path.slice(2)
    if (path.length > 1) path = path.replace(/\/$/, '')
    return path === '' ? '/' : path
  }
  /** @param {string} path */
  const parentOf = (path) => {
    const index = path.lastIndexOf('/')
    return index <= 0 ? '/' : path.slice(0, index)
  }
  /** @param {string} path */
  function mkdirp(path) {
    const target = norm(path)
    if (target === '/') return
    const parent = parentOf(target)
    if (parent !== target) mkdirp(parent)
    if (!entries.has(target)) entries.set(target, { kind: 'dir' })
  }
  /** @param {string} path */
  function mustGet(path) {
    const entry = entries.get(norm(path))
    if (!entry) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return entry
  }
  return {
    entries,
    state,
    fs: {
      /** @param {string} path */
      async exists(path) {
        return entries.has(norm(path))
      },
      /** @param {string} path */
      async mkdir(path) {
        mkdirp(path)
      },
      /** @param {string} path */
      async readFile(path) {
        const entry = mustGet(path)
        if (entry.kind !== 'file') throw new Error('EISDIR')
        return entry.data
      },
      /**
       * @param {string} path
       * @param {string} text
       */
      async writeFile(path, text) {
        const target = norm(path)
        mkdirp(parentOf(target))
        entries.set(target, { kind: 'file', data: String(text), mtimeMs: state.nowMs })
      },
      /** @param {string} path */
      async readdir(path) {
        const base = norm(path)
        const prefix = base === '/' ? '/' : `${base}/`
        const names = new Set()
        for (const key of entries.keys()) {
          if (key === base || !key.startsWith(prefix)) continue
          names.add(key.slice(prefix.length).split('/')[0])
        }
        return [...names]
      },
      /** @param {string} path */
      async stat(path) {
        const entry = mustGet(path)
        if (entry.kind === 'dir') return { size: 0, isDirectory: true, isFile: false, mtimeMs: state.nowMs }
        return { size: Buffer.byteLength(entry.data, 'utf8'), isDirectory: false, isFile: true, mtimeMs: state.nowMs }
      },
      /** @param {string} path */
      async rm(path) {
        const base = norm(path)
        for (const key of [...entries.keys()]) {
          if (key === base || key.startsWith(`${base}/`)) entries.delete(key)
        }
      },
      /** @param {string} from @param {string} to */
      async rename(from, to) {
        const source = norm(from)
        const target = norm(to)
        mustGet(source)
        mkdirp(parentOf(target))
        for (const key of [...entries.keys()]) {
          if (key !== source && !key.startsWith(`${source}/`)) continue
          const entry = entries.get(key)
          entries.delete(key)
          entries.set(target + key.slice(source.length), entry)
        }
      },
      /** @param {string} from @param {string} to */
      async copyFile(from, to) {
        const entry = mustGet(from)
        const target = norm(to)
        mkdirp(parentOf(target))
        entries.set(target, { ...entry })
      },
    },
    now: () => state.nowMs,
    platform: 'darwin',
    logger: { info() {}, warn() {}, debug() {} },
  }
}

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const CONFIG = { dataRoot: '/data', stateRoot: '/state', cacheRoot: '/cache' }
const ENV = { hydroutils: '0.2.0', plugin: '0.1.0', python: '3.12.12' }

/**
 * 造一个槽位。
 * @param {any} io
 * @param {{ key8?: string, contentKey?: string, dirContentKey?: string, createdAt?: string, className?: string, kind?: string, dataset?: string, basin?: string, payload?: string, corruptMeta?: boolean }} [options]
 * @returns {Promise<string>} 槽位目录
 */
async function seed(io, options = {}) {
  const key8 = options.key8 ?? 'aaaaaaaa'
  const contentKey = options.contentKey ?? `sha256:${key8.repeat(8)}`
  // 目录名的 key8 来自 contentKey；keepPerKey 用例需要「目录不同但 meta.contentKey 相同」
  const dirContentKey = options.dirContentKey ?? contentKey
  const className = options.className ?? 'plot'
  const kind = options.kind ?? 'timeseries'
  const basin = options.basin ?? '001'
  const payload = options.payload ?? '0123456789'
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: options.dataset ?? 'demo',
    basin,
    className,
    kind,
    contentKey: dirContentKey,
    scope: basin === '_multi' ? 'multi-basin' : 'single-basin',
  })
  await io.fs.mkdir(location.dir)
  await io.fs.writeFile(join(location.dir, 'figure.png'), payload)
  if (options.corruptMeta === true) {
    await io.fs.writeFile(join(location.dir, 'meta.json'), '{broken')
    return location.dir
  }
  await writeMeta(
    location.dir,
    /** @type {any} */ ({
      schemaVersion: 1,
      artifactId: location.artifactId,
      class: className,
      kind,
      dataset: options.dataset ?? 'demo',
      basins: [basin],
      scope: basin === '_multi' ? 'multi-basin' : 'single-basin',
      createdAt: options.createdAt ?? '2026-05-01T00:00:00.000Z',
      producer: { tool: 'hydro_plot', pluginVersion: '0.1.0' },
      contentKey,
      params: { kind },
      inputs: [],
      env: ENV,
      files: [{ name: 'figure.png', bytes: Buffer.byteLength(payload, 'utf8') }],
      ttlDays: 30,
    }),
    io,
  )
  return location.dir
}

/* ------------------------------------------------------------------ *
 * TC-03-20
 * ------------------------------------------------------------------ */

test('TC-03-20 超期按类 ttl 删除并统计 bytesFreed', async () => {
  const io = createMemoryIo()
  const expired = await seed(io, { createdAt: '2025-01-01T00:00:00.000Z' })
  const fresh = await seed(io, { key8: 'bbbbbbbb', createdAt: '2026-05-30T00:00:00.000Z' })

  const result = await pruneArtifacts({ config: CONFIG, io })
  assert.equal(result.deleted.length, 1)
  assert.equal(result.deleted[0].reason, 'ttl')
  assert.equal(result.bytesFreed, 10)
  assert.equal(await io.fs.exists(expired), false)
  assert.equal(await io.fs.exists(fresh), true)
  assert.equal(result.kept, 1)
})

test('TC-03-20b ttl 为 0 / null 与损坏 meta 一律跳过，绝不删', async () => {
  const io = createMemoryIo()
  const forever = await seed(io, { className: 'plot', createdAt: '2020-01-01T00:00:00.000Z' })
  const corrupt = await seed(io, { key8: 'cccccccc', corruptMeta: true })

  const result = await pruneArtifacts({ config: CONFIG, io, retention: { plot: 0 } })
  assert.deepEqual(result.deleted, [])
  assert.equal(result.skipped, 2)
  assert.equal(await io.fs.exists(forever), true)
  assert.equal(await io.fs.exists(corrupt), true)
  assert.ok(result.warnings.some((warning) => /meta/.test(warning)))
})

test('TC-03-20c 只删布局内的槽位：根下杂项目录不动', async () => {
  const io = createMemoryIo()
  await io.fs.mkdir('/data/artifacts/junk/x')
  await io.fs.writeFile('/data/artifacts/junk/x/file.txt', 'keep me')
  await io.fs.writeFile('/data/artifacts/README.txt', 'keep me too')

  const result = await pruneArtifacts({ config: CONFIG, io })
  assert.deepEqual(result.deleted, [])
  expectPath(await io.fs.exists('/data/artifacts/junk/x/file.txt'), true)
  expectPath(await io.fs.exists('/data/artifacts/README.txt'), true)
})

test('TC-03-20d keepPerKey 同 key 只留最新 N 份（reason=keepPerKey）', async () => {
  const io = createMemoryIo()
  const contentKey = `sha256:${'d'.repeat(64)}`
  const oldest = await seed(io, {
    key8: '11111111', contentKey, dirContentKey: `sha256:${'1'.repeat(64)}`, createdAt: '2026-05-28T00:00:00.000Z',
  })
  const middle = await seed(io, {
    key8: '22222222', contentKey, dirContentKey: `sha256:${'2'.repeat(64)}`, createdAt: '2026-05-29T00:00:00.000Z',
  })
  const newest = await seed(io, {
    key8: '33333333', contentKey, dirContentKey: `sha256:${'3'.repeat(64)}`, createdAt: '2026-05-30T00:00:00.000Z',
  })

  const result = await pruneArtifacts({ config: CONFIG, io })
  assert.equal(result.deleted.length, 1)
  assert.equal(result.deleted[0].reason, 'keepPerKey')
  assert.equal(await io.fs.exists(oldest), false)
  assert.equal(await io.fs.exists(middle), true)
  assert.equal(await io.fs.exists(newest), true)
})

test('TC-03-20i 同一 contentKey 跨 5 个 dataset：keepPerKey 一件都不删（D5）', async () => {
  const io = createMemoryIo()
  // 用户实测事故：同一套参数/输入在不同项目（dataset）下各有一份产物，
  // 旧实现只按 contentKey 分组，把 5 个项目里的 3 份当"冗余副本"删掉了。
  const contentKey = `sha256:${'c'.repeat(64)}`
  const dirs = []
  for (let index = 0; index < 5; index += 1) {
    dirs.push(await seed(io, {
      key8: `c${index}${index}${index}${index}${index}${index}${index}`.slice(0, 8),
      contentKey,
      dirContentKey: `sha256:${String(index).repeat(64)}`,
      dataset: `project-${index + 1}`,
      createdAt: `2026-05-2${index + 1}T00:00:00.000Z`,
    }))
  }

  const result = await pruneArtifacts({ config: CONFIG, io })
  assert.deepEqual(result.deleted, [], '不同 dataset 的同 key 产物属于不同项目，绝不能当冗余副本删除')
  for (const dir of dirs) assert.equal(await io.fs.exists(dir), true)
})

test('TC-03-20i2 同一 dataset 不同 basin 的同 key 产物同样不互删（D5）', async () => {
  const io = createMemoryIo()
  const contentKey = `sha256:${'e'.repeat(64)}`
  const left = await seed(io, {
    key8: 'aa111111', contentKey, dirContentKey: `sha256:${'1'.repeat(64)}`, basin: '001',
    createdAt: '2026-05-25T00:00:00.000Z',
  })
  const right = await seed(io, {
    key8: 'bb222222', contentKey, dirContentKey: `sha256:${'2'.repeat(64)}`, basin: '002',
    createdAt: '2026-05-26T00:00:00.000Z',
  })

  const result = await pruneArtifacts({ config: CONFIG, io })
  assert.deepEqual(result.deleted, [])
  assert.equal(await io.fs.exists(left), true)
  assert.equal(await io.fs.exists(right), true)
})

test('TC-03-20e dryRun 只列清单，不动任何文件', async () => {
  const io = createMemoryIo()
  const expired = await seed(io, { createdAt: '2025-01-01T00:00:00.000Z' })

  const result = await pruneArtifacts({ config: CONFIG, io, dryRun: true })
  assert.equal(result.dryRun, true)
  assert.equal(result.deleted.length, 1)
  assert.equal(result.deleted[0].artifactId, 'demo/001/plot/timeseries-aaaaaaaa')
  assert.equal(result.bytesFreed, 10)
  assert.equal(await io.fs.exists(expired), true)
})

test('TC-03-20f className / dataset 过滤只清目标范围', async () => {
  const io = createMemoryIo()
  const plot = await seed(io, { createdAt: '2025-01-01T00:00:00.000Z' })
  const diagnose = await seed(io, {
    key8: 'eeeeeeee',
    className: 'diagnose',
    kind: 'metrics',
    createdAt: '2025-01-01T00:00:00.000Z',
  })
  const other = await seed(io, {
    key8: 'ffffffff',
    className: 'convert',
    kind: 'series',
    dataset: 'other',
    createdAt: '2025-01-01T00:00:00.000Z',
  })

  const result = await pruneArtifacts({ config: CONFIG, io, className: 'plot' })
  assert.equal(result.deleted.length, 1)
  assert.equal(await io.fs.exists(plot), false)
  assert.equal(await io.fs.exists(diagnose), true)
  assert.equal(await io.fs.exists(other), true)

  const byDataset = await pruneArtifacts({ config: CONFIG, io, dataset: 'other' })
  assert.equal(byDataset.deleted.length, 1)
  assert.equal(await io.fs.exists(other), false)
})

test('TC-03-20g 有载荷无 meta 的半成品：隔离到 tmp/quarantine，不再永远 skip', async () => {
  const io = createMemoryIo()
  // 目录里有载荷、但 meta.json 从来没写成功（提交中断/外部删除）。
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: `sha256:${'ab'.repeat(32)}`,
    scope: 'single-basin',
  })
  await io.fs.mkdir(location.dir)
  await io.fs.writeFile(join(location.dir, 'figure.png'), 'ORPHAN')

  const result = await pruneArtifacts({ config: CONFIG, io })
  assert.deepEqual(result.deleted, [], '隔离不是删除：deleted 必须为空')
  assert.equal(result.skipped, 1)
  assert.equal(await io.fs.exists(location.dir), false, '半成品必须从槽位挪走')
  assert.ok(
    result.warnings.some((line) => /隔离/.test(line) && /tmp[\\/]quarantine/.test(line)),
    `warning 必须说明隔离去了哪里：${JSON.stringify(result.warnings)}`,
  )
  const quarantined = (await io.fs.readdir('/cache/tmp/quarantine'))
  assert.equal(quarantined.length, 1, '隔离目录里应有一份')
  assert.equal(
    await io.fs.readFile(`/cache/tmp/quarantine/${quarantined[0]}/figure.png`),
    'ORPHAN',
    '载荷必须可人工取回',
  )
})

test('TC-03-20h retention 负数 / 非有限值：INVALID_INPUT，绝不删除任何产物', async () => {
  const io = createMemoryIo()
  const slot = await seed(io, { createdAt: '2020-01-01T00:00:00.000Z' })
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => pruneArtifacts({ config: CONFIG, io, retention: { plot: value } }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /retention\.plot/)
        return true
      },
    )
    assert.equal(await io.fs.exists(slot), true, '被拒绝时不得删除产物')
  }
})
