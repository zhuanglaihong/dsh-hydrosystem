// @ts-check
/**
 * artifacts/store.js 单元测试 —— specs/03 的 TC-03-13 … TC-03-18。
 *
 * 全部 I/O 走内存假实现（`createMemoryIo`），因此不需要文件系统、不需要 Python、
 * 也不需要 DSH 运行时。原子性/并发/跨设备回退都用假 io 的故障注入覆盖。
 */

import { test } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { join, sep } from 'node:path'

import {
  commitArtifact,
  createArtifactStore,
  findReusable,
  listArtifacts,
  readMeta,
  writeMeta,
} from '../../src/artifacts/store.js'
import { resolveArtifactDir } from '../../src/artifacts/layout.js'

/* ------------------------------------------------------------------ *
 * 内存假 io（契约见 specs/03 §1.1）
 * ------------------------------------------------------------------ */

/**
 * 建一个内存文件系统 io。
 *
 * @param {{ nowMs?: number, renameError?: any, copyError?: any }} [options]
 * @returns {any} `{ fs, now, platform, logger, entries, state }`
 */
function createMemoryIo({ nowMs = Date.parse('2026-01-01T00:00:00.000Z'), renameError = null, copyError = null } = {}) {
  /** @type {Map<string, any>} */
  const entries = new Map()
  const state = { nowMs, renameError, copyError, renameCalls: 0 }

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
  const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1)

  /** @param {string} path */
  function mkdirp(path) {
    const target = norm(path)
    if (target === '/') return
    const parent = parentOf(target)
    if (parent !== target) mkdirp(parent)
    const existing = entries.get(target)
    if (existing && existing.kind !== 'dir') {
      throw Object.assign(new Error(`ENOTDIR: ${target}`), { code: 'ENOTDIR' })
    }
    if (!existing) entries.set(target, { kind: 'dir' })
  }

  /** @param {string} path */
  function mustGet(path) {
    const entry = entries.get(norm(path))
    if (!entry) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return entry
  }

  /** @param {string} path */
  function childrenOf(path) {
    const base = norm(path)
    const prefix = base === '/' ? '/' : `${base}/`
    /** @type {Set<string>} */
    const names = new Set()
    for (const key of entries.keys()) {
      if (key === base || !key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (rest === '') continue
      names.add(rest.split('/')[0])
    }
    return [...names]
  }

  /** @param {string} path */
  function removeTree(path) {
    const base = norm(path)
    for (const key of [...entries.keys()]) {
      if (key === base || key.startsWith(`${base}/`)) entries.delete(key)
    }
  }

  const io = {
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
        if (entry.kind !== 'file') throw Object.assign(new Error(`EISDIR: ${path}`), { code: 'EISDIR' })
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
        const entry = mustGet(path)
        if (entry.kind !== 'dir') throw Object.assign(new Error(`ENOTDIR: ${path}`), { code: 'ENOTDIR' })
        return childrenOf(path)
      },
      /** @param {string} path */
      async stat(path) {
        const entry = mustGet(path)
        if (entry.kind === 'dir') {
          return { size: 0, isDirectory: true, isFile: false, mtimeMs: entry.mtimeMs ?? state.nowMs }
        }
        return {
          size: Buffer.byteLength(entry.data, 'utf8'),
          isDirectory: false,
          isFile: true,
          mtimeMs: entry.mtimeMs ?? state.nowMs,
        }
      },
      /** @param {string} path */
      async rm(path) {
        removeTree(path)
      },
      /**
       * @param {string} from
       * @param {string} to
       */
      async rename(from, to) {
        state.renameCalls += 1
        // 只让「staging → 正式槽位」这一次 rename 失败（writeMeta 的 tmp→meta 不算）
        if (state.renameError && norm(to).startsWith('/data/artifacts/')) {
          const error = state.renameError
          state.renameError = null
          throw error
        }
        const source = norm(from)
        const target = norm(to)
        mustGet(source)
        if (entries.has(target)) {
          const existing = /** @type {any} */ (entries.get(target))
          if (existing.kind === 'dir' && childrenOf(target).length > 0) {
            throw Object.assign(new Error(`ENOTEMPTY: ${target}`), { code: 'ENOTEMPTY' })
          }
          removeTree(target)
        }
        mkdirp(parentOf(target))
        for (const key of [...entries.keys()]) {
          if (key !== source && !key.startsWith(`${source}/`)) continue
          const entry = entries.get(key)
          entries.delete(key)
          entries.set(target + key.slice(source.length), entry)
        }
      },
      /**
       * @param {string} from
       * @param {string} to
       */
      async copyFile(from, to) {
        if (state.copyError) {
          const error = state.copyError
          state.copyError = null
          throw error
        }
        const entry = mustGet(from)
        if (entry.kind !== 'file') throw Object.assign(new Error(`EISDIR: ${from}`), { code: 'EISDIR' })
        const target = norm(to)
        // 真实 fs 的 copyFile **不会**替调用方建目录：这里刻意不 mkdirp，
        // 否则 TC-03-16b 会因为"假 io 顺手建目录"而假绿（EXDEV 回退漏 mkdir 也过）。
        const parent = entries.get(parentOf(target))
        if (!parent || parent.kind !== 'dir') {
          throw Object.assign(new Error(`ENOENT: ${parentOf(target)}`), { code: 'ENOENT' })
        }
        entries.set(target, { ...entry, mtimeMs: state.nowMs })
      },
    },
    now: () => state.nowMs,
    platform: 'darwin',
    logger: { info() {}, warn() {}, debug() {} },
  }
  return io
}

/* ------------------------------------------------------------------ *
 * 公共夹具
 * ------------------------------------------------------------------ */

const CONFIG = {
  dataRoot: '/data',
  stateRoot: '/state',
  cacheRoot: '/cache',
  hashStrategy: 'mtime-size',
  hydroutilsVersion: '0.2.0',
  mirrorPlots: false,
}

const ENV = { hydroutils: '0.2.0', plugin: '0.1.0', python: '3.12.12' }

/** 合法的 content-key（64 hex）。 */
const KEY = `sha256:${'a1b2c3d4'.repeat(8)}`
const KEY8 = 'a1b2c3d4'

/**
 * 创建一个产物槽位（目录 + 载荷 + meta）。
 *
 * @param {any} io
 * @param {{ contentKey?: string, createdAt?: string, bytes?: number, dataset?: string, basin?: string, className?: string, kind?: string, payload?: string }} [options]
 * @returns {Promise<{ location: any, meta: any }>}
 */
async function seedSlot(io, options = {}) {
  const contentKey = options.contentKey ?? KEY
  const dataset = options.dataset ?? 'demo'
  const basin = options.basin ?? '001'
  const className = options.className ?? 'plot'
  const kind = options.kind ?? 'timeseries'
  const payload = options.payload ?? 'payload-bytes'
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset,
    basin,
    className,
    kind,
    contentKey,
    scope: basin === '_multi' ? 'multi-basin' : 'single-basin',
  })
  await io.fs.mkdir(location.dir)
  await io.fs.writeFile(join(location.dir, 'figure.png'), payload)
  const meta = {
    schemaVersion: 1,
    artifactId: location.artifactId,
    class: className,
    kind,
    dataset,
    basins: [basin],
    scope: basin === '_multi' ? 'multi-basin' : 'single-basin',
    createdAt: options.createdAt ?? '2026-01-01T00:00:00.000Z',
    producer: { tool: 'hydro_plot', pluginVersion: '0.1.0' },
    contentKey,
    params: { kind, dpi: 150, format: 'png', layout: 'auto' },
    inputs: [],
    env: ENV,
    files: [{ name: 'figure.png', bytes: Buffer.byteLength(payload, 'utf8') }],
    ttlDays: 30,
  }
  await writeMeta(location.dir, meta, io)
  const stored = /** @type {any} */ (await readMeta(location.dir, io))
  return { location, meta: stored }
}

/* ------------------------------------------------------------------ *
 * 门面：workspaceRoot 的两种来源（静态 / 按次 getter）
 * ------------------------------------------------------------------ */

test('门面 mirror 支持静态 workspaceRoot 与按次 getWorkspaceRoot', async () => {
  const io = createMemoryIo()
  const { meta } = await seedSlot(io)
  await io.fs.mkdir('/ws-static')
  await io.fs.mkdir('/ws-getter')
  await io.fs.mkdir('/ws-call')
  const config = { ...CONFIG, mirrorPlots: true }

  const viaStatic = createArtifactStore({ config, io, workspaceRoot: '/ws-static', envFingerprint: async () => ENV })
  const first = await viaStatic.mirror(meta)
  assert.equal(first.mirrored, true)
  // 用 [\\/] 兼容 Windows 反斜杠（workspacePath 由 join 构造，必然是本机分隔符）
  assert.match(
    String(first.workspacePath),
    /^(?:[A-Za-z]:)?[\\/]ws-static[\\/]\.dsh-hydrosystem[\\/]plot[\\/]demo[\\/]001[\\/]timeseries-/,
  )

  const viaGetter = createArtifactStore({
    config,
    io,
    getWorkspaceRoot: () => '/ws-getter',
    envFingerprint: async () => ENV,
  })
  const second = await viaGetter.mirror(meta)
  assert.match(String(second.workspacePath), /^(?:[A-Za-z]:)?[\\/]ws-getter[\\/]\.dsh-hydrosystem[\\/]/)

  const viaOverride = await viaGetter.mirror(meta, { workspaceRoot: '/ws-call' })
  assert.match(String(viaOverride.workspacePath), /^(?:[A-Za-z]:)?[\\/]ws-call[\\/]\.dsh-hydrosystem[\\/]/)
})

/* ------------------------------------------------------------------ *
 * TC-03-13：门面 resolve（dataset 解析）
 * ------------------------------------------------------------------ */

test('TC-03-13 显式 dataset 原样使用；非法 hash 化；未给则 auto-<父目录>-<hash8>', async () => {
  const io = createMemoryIo()
  await io.fs.writeFile('/ws/case-a/001.csv', 'date,q\n2020-01-01,1\n')
  await io.fs.writeFile('/ws/case-b/002.csv', 'date,q\n2020-01-01,2\n')
  const store = createArtifactStore({ config: CONFIG, io, pluginVersion: '0.1.0', envFingerprint: async () => ENV })

  const explicit = await store.resolve({ dataset: 'demo', inputs: [{ path: '/ws/case-a/001.csv', column: 'q' }] })
  assert.deepEqual(explicit, { id: 'demo', type: 'explicit' })

  const hashed = await store.resolve({ dataset: 'DEMO 中文', inputs: [] })
  assert.equal(hashed.type, 'explicit')
  assert.match(hashed.id, /^ds-[0-9a-f]{8}$/)

  const auto = await store.resolve({ inputs: [{ path: '/ws/case-a/001.csv', column: 'q' }] })
  assert.equal(auto.type, 'auto')
  assert.match(auto.id, /^auto-case-a-[0-9a-f]{8}$/)

  const sameInputSameId = await store.resolve({ inputs: [{ path: '/ws/case-a/001.csv', column: 'q' }] })
  assert.equal(auto.id, sameInputSameId.id, '同一文件必须得到同一 auto dataset id')

  const mixed = await store.resolve({
    inputs: [{ path: '/ws/case-a/001.csv' }, { path: '/ws/case-b/002.csv' }],
  })
  assert.match(mixed.id, /^auto-mixed-[0-9a-f]{8}$/)
})

/* ------------------------------------------------------------------ *
 * TC-03-14：复用命中
 * ------------------------------------------------------------------ */

test('TC-03-14 命中要求目录 + contentKey + 载荷大小全一致；force 跳过', async () => {
  const io = createMemoryIo()
  const { location, meta } = await seedSlot(io)

  const hit = await findReusable({ config: CONFIG, io, location, contentKey: KEY })
  assert.equal(hit?.artifactId, meta.artifactId)
  assert.equal(hit?.contentKey, KEY)

  const wrongKey = await findReusable({ config: CONFIG, io, location, contentKey: `sha256:${'b'.repeat(64)}` })
  assert.equal(wrongKey, null)

  const forced = await findReusable({ config: CONFIG, io, location, contentKey: KEY, force: true })
  assert.equal(forced, null, 'force:true 必须跳过命中')

  // 载荷被截断（模拟写坏）→ 不可复用
  await io.fs.writeFile(join(location.dir, 'figure.png'), 'x')
  const truncated = await findReusable({ config: CONFIG, io, location, contentKey: KEY })
  assert.equal(truncated, null)
})

test('TC-03-14c 空 files / bytes:null / 非数字字节数 → 未命中（复用要求真实载荷）', async () => {
  const io = createMemoryIo()
  const { location, meta } = await seedSlot(io)
  const metaPath = join(location.dir, 'meta.json')

  const cases = [
    { files: [], why: '空 files（提交时没扫到载荷）' },
    { files: [{ name: 'figure.png', bytes: null }], why: 'bytes:null' },
    { files: [{ name: 'figure.png', bytes: '9' }], why: 'bytes 是字符串' },
    { files: [{ name: 'figure.png' }], why: '缺 bytes' },
  ]
  for (const item of cases) {
    await io.fs.writeFile(metaPath, JSON.stringify({ ...meta, files: item.files }))
    assert.equal(
      await findReusable({ config: CONFIG, io, location, contentKey: KEY }),
      null,
      `${item.why} 必须判定为未命中`,
    )
  }
})

test('TC-03-14b meta 缺失或损坏一律视为未命中（不抛错）', async () => {
  const io = createMemoryIo()
  const { location } = await seedSlot(io)
  await io.fs.rm(join(location.dir, 'meta.json'))
  assert.equal(await findReusable({ config: CONFIG, io, location, contentKey: KEY }), null)
})

/* ------------------------------------------------------------------ *
 * TC-03-15 / 16：提交与原子性
 * ------------------------------------------------------------------ */

/** 构造提交用 meta。 */
function buildMeta(location, contentKey = KEY) {
  return {
    schemaVersion: /** @type {const} */ (1),
    artifactId: location.artifactId,
    class: 'plot',
    kind: 'timeseries',
    dataset: 'demo',
    basins: ['001'],
    scope: /** @type {const} */ ('single-basin'),
    createdAt: '',
    producer: { tool: 'hydro_plot', pluginVersion: '0.1.0' },
    contentKey,
    params: { kind: 'timeseries', dpi: 150, format: 'png', layout: 'auto' },
    inputs: [{ path: '/ws/001.csv', bytes: 12, mtime: '2026-01-01T00:00:00.000Z' }],
    env: ENV,
    files: [],
    ttlDays: 30,
  }
}

test('TC-03-15 commitArtifact 把载荷与 meta.json 一起落到槽位，files[] 有字节数', async () => {
  const io = createMemoryIo()
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY,
    scope: 'single-basin',
  })
  await io.fs.mkdir('/cache/tmp/abc')
  await io.fs.writeFile('/cache/tmp/abc/figure.png', 'PAYLOAD')

  const meta = await commitArtifact({
    config: CONFIG,
    io,
    location,
    meta: buildMeta(location),
    stagingDir: '/cache/tmp/abc',
    payloads: [{ name: 'figure.png', bytes: 7 }],
  })

  assert.equal(meta.createdAt, '2026-01-01T00:00:00.000Z', 'createdAt 由 io.now() 补齐')
  assert.deepEqual(meta.files, [{ name: 'figure.png', bytes: 7 }])
  assert.equal(await io.fs.readFile(join(location.dir, 'figure.png')), 'PAYLOAD')
  assert.ok(await io.fs.exists(join(location.dir, 'meta.json')))
  expectPath(await io.fs.exists('/cache/tmp/abc'), false, 'staging 应被 rename 掉')
  expectPath(await io.fs.exists('/cache/tmp'), true)
})

test('TC-03-16 目标已存在时保留先到者并丢弃暂存（并发语义）', async () => {
  const io = createMemoryIo()
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY,
    scope: 'single-basin',
  })
  // 先到者
  await io.fs.mkdir('/cache/tmp/first')
  await io.fs.writeFile('/cache/tmp/first/figure.png', 'FIRST')
  const first = await commitArtifact({
    config: CONFIG,
    io,
    location,
    meta: buildMeta(location),
    stagingDir: '/cache/tmp/first',
  })

  // 后到者：内容不同但同 key
  io.state.nowMs = Date.parse('2026-02-02T00:00:00.000Z')
  await io.fs.mkdir('/cache/tmp/second')
  await io.fs.writeFile('/cache/tmp/second/figure.png', 'SECOND')
  const second = await commitArtifact({
    config: CONFIG,
    io,
    location,
    meta: buildMeta(location),
    stagingDir: '/cache/tmp/second',
  })

  assert.equal(second.createdAt, first.createdAt, '返回先到者的 meta')
  assert.equal(await io.fs.readFile(join(location.dir, 'figure.png')), 'FIRST')
  expectPath(await io.fs.exists('/cache/tmp/second'), false, '后到者的 staging 必须清掉')
})

test('TC-03-16b rename 跨设备失败（EXDEV）时回退为复制 + 删 staging', async () => {
  const exdev = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
  const io = createMemoryIo({ renameError: exdev })
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY,
    scope: 'single-basin',
  })
  await io.fs.mkdir('/cache/tmp/abc')
  await io.fs.writeFile('/cache/tmp/abc/figure.png', 'PAYLOAD')

  const meta = await commitArtifact({
    config: CONFIG,
    io,
    location,
    meta: buildMeta(location),
    stagingDir: '/cache/tmp/abc',
  })
  assert.deepEqual(meta.files, [{ name: 'figure.png', bytes: 7 }])
  assert.equal(await io.fs.readFile(join(location.dir, 'figure.png')), 'PAYLOAD')
  assert.ok(await io.fs.exists(join(location.dir, 'meta.json')))
  expectPath(await io.fs.exists('/cache/tmp/abc'), false)
})

test('TC-03-16c force:true 替换已存在的槽位', async () => {
  const io = createMemoryIo()
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY,
    scope: 'single-basin',
  })
  await io.fs.mkdir('/cache/tmp/one')
  await io.fs.writeFile('/cache/tmp/one/figure.png', 'OLD')
  await commitArtifact({ config: CONFIG, io, location, meta: buildMeta(location), stagingDir: '/cache/tmp/one' })

  await io.fs.mkdir('/cache/tmp/two')
  await io.fs.writeFile('/cache/tmp/two/figure.png', 'NEW')
  await commitArtifact({
    config: CONFIG,
    io,
    location,
    meta: { ...buildMeta(location), createdAt: '' },
    stagingDir: '/cache/tmp/two',
    force: true,
  })
  assert.equal(await io.fs.readFile(join(location.dir, 'figure.png')), 'NEW')
})

test('TC-03-16d key8 撞车（contentKey 不同、目录相同）：不得静默复用旧产物', async () => {
  const io = createMemoryIo()
  // 两个 content-key 的前 8 位相同 → 槽位目录相同，但语义完全不同（32 bit 碰撞的必然形态）。
  const keyA = `sha256:${'aa'.repeat(32)}`
  const keyB = `sha256:${'aa'.repeat(4)}${'bb'.repeat(28)}`
  assert.equal(keyA.slice(7, 15), keyB.slice(7, 15), '前置：key8 相同')

  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: keyA,
    scope: 'single-basin',
  })

  await io.fs.mkdir('/cache/tmp/a')
  await io.fs.writeFile('/cache/tmp/a/figure.png', 'AAAAA')
  const first = await commitArtifact({ config: CONFIG, io, location, meta: buildMeta(location, keyA), stagingDir: '/cache/tmp/a' })
  assert.equal(first.contentKey, keyA)

  await io.fs.mkdir('/cache/tmp/b')
  await io.fs.writeFile('/cache/tmp/b/figure.png', 'BBBBB')
  const second = await commitArtifact({ config: CONFIG, io, location, meta: buildMeta(location, keyB), stagingDir: '/cache/tmp/b' })

  assert.equal(second.contentKey, keyB, '目录撞车时必须复核 contentKey，返回本次的 meta')
  assert.equal(await io.fs.readFile(join(location.dir, 'figure.png')), 'BBBBB', '槽位必须换成新载荷')
  const stored = await readMeta(location.dir, io)
  assert.equal(stored?.contentKey, keyB, '磁盘 meta 必须是新的 contentKey')
  expectPath(await io.fs.exists('/cache/tmp/b'), false, '不得残留 staging')
})

test('TC-03-16e 半成品槽位（只有 meta.json.tmp、无载荷）：自愈重建，不永久 INTERNAL', async () => {
  const io = createMemoryIo()
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY,
    scope: 'single-basin',
  })
  // 模拟上次提交崩在写 meta 的半路：目录只剩 meta.json.tmp。
  await io.fs.mkdir(location.dir)
  await io.fs.writeFile(join(location.dir, 'meta.json.tmp'), '{"schemaVersion":1}')

  await io.fs.mkdir('/cache/tmp/fresh')
  await io.fs.writeFile('/cache/tmp/fresh/figure.png', 'FRESH')
  const meta = await commitArtifact({
    config: CONFIG,
    io,
    location,
    meta: buildMeta(location),
    stagingDir: '/cache/tmp/fresh',
  })
  assert.equal(meta.contentKey, KEY)
  assert.equal(await io.fs.readFile(join(location.dir, 'figure.png')), 'FRESH')
  assert.equal(await io.fs.exists(join(location.dir, 'meta.json.tmp')), false, '半成品必须被清掉')
})

/* ------------------------------------------------------------------ *
 * TC-03-17：meta 读写
 * ------------------------------------------------------------------ */

test('TC-03-17 readMeta 对缺失/坏 JSON/未来 schemaVersion 返回 null', async () => {
  const io = createMemoryIo()
  await io.fs.mkdir('/slot')
  expectPath(await readMeta('/slot', io), null, '无 meta.json')

  await io.fs.writeFile('/slot/meta.json', '{not json')
  expectPath(await readMeta('/slot', io), null, '坏 JSON')

  await io.fs.writeFile('/slot/meta.json', JSON.stringify({ schemaVersion: 99 }))
  expectPath(await readMeta('/slot', io), null, '未来 schemaVersion')
})

test('TC-03-17b writeMeta 原子写入（tmp + rename）且补齐 schemaVersion', async () => {
  const io = createMemoryIo()
  await io.fs.mkdir('/slot')
  await writeMeta('/slot', /** @type {any} */ ({ artifactId: 'a/b/plot/x-deadbeef' }), io)
  const raw = await io.fs.readFile('/slot/meta.json')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.schemaVersion, 1)
  expectPath(await io.fs.exists('/slot/meta.json.tmp'), false, '不得留下 tmp 文件')
})

/* ------------------------------------------------------------------ *
 * TC-03-18：list
 * ------------------------------------------------------------------ */

test('TC-03-18a store.list 认识 class（视图字段名），不会静默忽略过滤条件', async () => {
  const io = createMemoryIo()
  await seedSlot(io, { contentKey: `sha256:${'1'.repeat(64)}`, className: 'plot', dataset: 'demo', basin: '001' })
  await seedSlot(io, { contentKey: `sha256:${'2'.repeat(64)}`, className: 'diagnose', kind: 'metrics', dataset: 'demo', basin: '001' })
  const store = createArtifactStore({ config: CONFIG, io, pluginVersion: '0.1.0', envFingerprint: async () => ENV })

  // 只给 class（面板/脚本都这么写）→ 必须真的过滤，而不是把全部产物端上来。
  const plots = await store.list({ class: 'plot' })
  assert.equal(plots.items.length, 1)
  assert.equal(plots.items[0].class, 'plot')

  // 两个都给时以内部名 className 为准。
  const byInternal = await store.list({ class: 'plot', className: 'diagnose' })
  assert.equal(byInternal.items.length, 1)
  assert.equal(byInternal.items[0].class, 'diagnose')
})

test('TC-03-18b listArtifacts 不静默漏报损坏产物：计入 skippedCorrupt（D6）', async () => {
  const io = createMemoryIo()
  const healthy = await seedSlot(io, { contentKey: `sha256:${'f'.repeat(64)}` })
  // 造一个 meta.json 损坏的槽位（用户手工改坏 / 写入中断）。
  const broken = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: `sha256:${'9'.repeat(64)}`,
    scope: 'single-basin',
  })
  await io.fs.mkdir(broken.dir)
  await io.fs.writeFile(join(broken.dir, 'figure.png'), 'PAYLOAD')
  await io.fs.writeFile(join(broken.dir, 'meta.json'), '{broken')

  const result = await listArtifacts({ config: CONFIG, io })
  assert.equal(result.items.length, 1, '正常产物照常返回')
  assert.equal(result.items[0].artifactId, healthy.location.artifactId)
  assert.equal(result.total, 1)
  assert.equal(result.skippedCorrupt, 1, '损坏产物必须计入 skippedCorrupt，不能静默消失')
})

test('TC-03-18 listArtifacts 按 createdAt 倒序、支持过滤与 olderThanDays', async () => {
  const io = createMemoryIo()
  const older = await seedSlot(io, {
    contentKey: `sha256:${'c'.repeat(64)}`,
    createdAt: '2025-01-01T00:00:00.000Z',
    dataset: 'demo',
    basin: '001',
  })
  const newer = await seedSlot(io, {
    contentKey: `sha256:${'d'.repeat(64)}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    dataset: 'demo',
    basin: '_multi',
  })
  const otherClass = await seedSlot(io, {
    contentKey: `sha256:${'e'.repeat(64)}`,
    createdAt: '2026-01-02T00:00:00.000Z',
    className: 'diagnose',
    kind: 'metrics',
    dataset: 'other',
    basin: '001',
  })

  /** @param {{items: any[], skippedCorrupt: number}} result */
  const itemsOf = (result) => result.items
  const all = itemsOf(await listArtifacts({ config: CONFIG, io }))
  assert.equal(all.length, 3)
  assert.deepEqual(
    all.map((item) => item.artifactId),
    [otherClass.location.artifactId, newer.location.artifactId, older.location.artifactId],
  )
  assert.equal(all[0].class, 'diagnose')
  assert.ok(all[0].bytes > 0)

  const byDataset = itemsOf(await listArtifacts({ config: CONFIG, io, dataset: 'demo' }))
  assert.equal(byDataset.length, 2)

  const byBasin = itemsOf(await listArtifacts({ config: CONFIG, io, basin: '001' }))
  assert.equal(byBasin.length, 2)
  assert.ok(byBasin.every((item) => item.basins.includes('001')))

  const byClass = itemsOf(await listArtifacts({ config: CONFIG, io, className: 'diagnose' }))
  assert.deepEqual(byClass.map((item) => item.artifactId), [otherClass.location.artifactId])

  const byKind = itemsOf(await listArtifacts({ config: CONFIG, io, kind: 'metrics' }))
  assert.equal(byKind.length, 1)

  const olderThan = itemsOf(await listArtifacts({
    config: CONFIG,
    io,
    olderThanDays: 400,
    now: '2026-06-01T00:00:00.000Z',
  }))
  assert.deepEqual(olderThan.map((item) => item.artifactId), [older.location.artifactId])

  const limited = itemsOf(await listArtifacts({ config: CONFIG, io, limit: 1 }))
  assert.equal(limited.length, 1)
})
