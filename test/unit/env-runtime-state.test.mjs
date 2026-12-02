// @ts-check
/**
 * env/runtime-state.js 单元测试（specs/04 §3.3 · TC-04-16）。
 *
 * 零依赖：只 import 仓库内纯模块 + node 标准库。
 * I/O 全部注入下面的 `createFakeIo()`，绝不碰真实文件系统。
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import {
  LOCK_DIGEST,
  PLUGIN_VERSION,
  SCHEMA_VERSION,
  computeFingerprint,
  fingerprintForState,
  isStateUsable,
  readRuntimeState,
  writeRuntimeState,
} from '../../src/env/runtime-state.js'

/* ------------------------------------------------------------------ *
 * 假 io（只覆盖 runtime-state 需要的 fs 子集，且记录全部写入）
 * ------------------------------------------------------------------ */

/**
 * 内存文件系统 + 调用记录。
 * @param {{ files?: Record<string, string>, failWrite?: boolean }} [seed]
 */
function createFakeIo(seed = {}) {
  /** @type {Map<string, string>} */
  const files = new Map(Object.entries(seed.files ?? {}))
  /** @type {Set<string>} */
  const dirs = new Set()
  /** @type {{ op: string, args: string[] }[]} 全部写/变更操作，按序。 */
  const mutations = []

  for (const filePath of files.keys()) dirs.add(path.dirname(filePath))

  return {
    files,
    dirs,
    mutations,
    fs: {
      /** @param {string} p */
      async exists(p) {
        return files.has(p) || dirs.has(p)
      },
      /** @param {string} p */
      async readFile(p) {
        if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        return /** @type {string} */ (files.get(p))
      },
      /**
       * @param {string} p
       * @param {string} text
       */
      async writeFile(p, text) {
        mutations.push({ op: 'writeFile', args: [p] })
        if (seed.failWrite) throw new Error('EACCES: 只读')
        files.set(p, text)
        dirs.add(path.dirname(p))
      },
      /** @param {string} p */
      async mkdir(p) {
        mutations.push({ op: 'mkdir', args: [p] })
        dirs.add(p)
        dirs.add(path.dirname(p))
      },
      /** @param {string} p */
      async rm(p) {
        mutations.push({ op: 'rm', args: [p] })
        files.delete(p)
        dirs.delete(p)
      },
      /**
       * @param {string} from
       * @param {string} to
       */
      async rename(from, to) {
        mutations.push({ op: 'rename', args: [from, to] })
        const content = files.get(from)
        if (content === undefined) throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' })
        files.delete(from)
        files.set(to, content)
        dirs.add(path.dirname(to))
      },
      /** @param {string} p */
      async stat(p) {
        const isFile = files.has(p)
        const isDirectory = dirs.has(p)
        return {
          mtimeMs: 0,
          isFile,
          isDirectory,
          size: isFile ? String(files.get(p) ?? '').length : 0,
        }
      },
      /** @param {string} p */
      async readdir(p) {
        const prefix = p.endsWith(path.sep) ? p : p + path.sep
        const names = new Set()
        for (const candidate of [...files.keys(), ...dirs]) {
          if (candidate.startsWith(prefix)) {
            const rest = candidate.slice(prefix.length)
            if (rest !== '' && !rest.includes(path.sep)) names.add(rest)
          }
        }
        return [...names].sort()
      },
      /** @param {string} p */
      async lock(p) {
        mutations.push({ op: 'lock', args: [p] })
        return { acquired: true, async release() {} }
      },
    },
    /** @param {string[]} argv */
    async run(argv) {
      throw new Error(`不应起子进程：${argv.join(' ')}`)
    },
    now: () => 1_700_000_000_000,
    logger: { info() {}, warn() {}, debug() {} },
    platform: 'darwin',
    arch: 'arm64',
    env: { HOME: '/Users/tester' },
  }
}

/** 一个形状完整的状态。 */
function makeState(overrides = {}) {
  /** @type {any} */
  const state = {
    schemaVersion: SCHEMA_VERSION,
    base: { python: '/opt/py/bin/python3', version: '3.12.14', source: 'bundled' },
    venv: { python: '/data/hydrosystem/venv/bin/python', createdAt: '2026-11-29T00:00:00.000Z' },
    packages: { hydroutils: '0.2.0', matplotlib: '3.9.2', cartopy: '0.23.0' },
    capabilities: { plotKinds: ['timeseries', 'map'], missing: [], chineseFont: false },
    fingerprint: '',
    ...overrides,
  }
  if (!state.fingerprint) state.fingerprint = fingerprintForState(state)
  return state
}

/* ------------------------------------------------------------------ *
 * TC-04-16 —— isStateUsable 纯谓词
 * ------------------------------------------------------------------ */

describe('TC-04-16 isStateUsable 仅完全一致时为 true', () => {
  test('TC-04-16 完整状态 + 期望指纹 → true 且不产生任何 I/O', () => {
    const state = makeState()
    assert.equal(isStateUsable(state, { fingerprint: state.fingerprint }), true)
  })

  test('TC-04-16 schemaVersion 不一致 → false', () => {
    const state = makeState()
    const expected = { fingerprint: state.fingerprint }
    assert.equal(isStateUsable({ ...state, schemaVersion: 2 }, expected), false)
    assert.equal(isStateUsable({ ...state, schemaVersion: undefined }, expected), false)
  })

  test('TC-04-16 fingerprint 不一致 → false（含空串与缺省）', () => {
    const state = makeState()
    assert.equal(isStateUsable({ ...state, fingerprint: 'sha256:deadbeef' }, { fingerprint: state.fingerprint }), false)
    assert.equal(isStateUsable({ ...state, fingerprint: '' }, { fingerprint: state.fingerprint }), false)
    assert.equal(isStateUsable(state, { fingerprint: 'sha256:other' }), false)
  })

  test('TC-04-16 venv.python 缺失 → false（无解释器即不可用）', () => {
    const state = makeState()
    const expected = { fingerprint: state.fingerprint }
    assert.equal(isStateUsable({ ...state, venv: { python: '', createdAt: 'x' } }, expected), false)
    assert.equal(isStateUsable({ ...state, venv: undefined }, expected), false)
  })

  test('TC-04-16 null / 非对象 → false，绝不抛错', () => {
    assert.equal(isStateUsable(null), false)
    assert.equal(isStateUsable(undefined), false)
    assert.equal(isStateUsable(/** @type {any} */ ('nope')), false)
    assert.doesNotThrow(() => isStateUsable(/** @type {any} */ ({}), {}))
  })

  test('TC-04-16 未给期望指纹时，要求状态自带非空指纹', () => {
    const state = makeState()
    assert.equal(isStateUsable(state), true)
    assert.equal(isStateUsable({ ...state, fingerprint: '' }), false)
  })

  test('TC-04-16 期望值可省略 schemaVersion 但不可与之矛盾', () => {
    const state = makeState()
    assert.equal(isStateUsable(state, { schemaVersion: SCHEMA_VERSION }), true)
    assert.equal(isStateUsable(state, { schemaVersion: 9 }), false)
  })
})

/* ------------------------------------------------------------------ *
 * readRuntimeState —— 容错读：坏状态一律 null
 * ------------------------------------------------------------------ */

describe('readRuntimeState 读失败一律 null', () => {
  const stateRoot = path.join('/data', 'state', 'hydrosystem')

  test('文件不存在 → null', async () => {
    const io = createFakeIo()
    assert.equal(await readRuntimeState(stateRoot, io), null)
  })

  test('JSON 非法 → null', async () => {
    const io = createFakeIo({ files: { [path.join(stateRoot, 'runtime.json')]: '{not json' } })
    assert.equal(await readRuntimeState(stateRoot, io), null)
  })

  test('schemaVersion 不认识 → null（视为需要重建）', async () => {
    const io = createFakeIo({
      files: { [path.join(stateRoot, 'runtime.json')]: JSON.stringify({ schemaVersion: 2, base: {} }) },
    })
    assert.equal(await readRuntimeState(stateRoot, io), null)
  })

  test('合法状态 → 原样返回', async () => {
    const state = makeState()
    const io = createFakeIo({ files: { [path.join(stateRoot, 'runtime.json')]: JSON.stringify(state) } })
    assert.deepEqual(await readRuntimeState(stateRoot, io), state)
  })

  test('readFile 抛异常（权限等）→ null，不冒泡', async () => {
    const io = createFakeIo()
    io.fs.readFile = async () => {
      throw new Error('EACCES')
    }
    assert.equal(await readRuntimeState(stateRoot, io), null)
  })
})

/* ------------------------------------------------------------------ *
 * writeRuntimeState —— 原子写：tmp → rename
 * ------------------------------------------------------------------ */

describe('writeRuntimeState 原子写', () => {
  const stateRoot = path.join('/data', 'state', 'hydrosystem')
  const finalPath = path.join(stateRoot, 'runtime.json')
  const tmpPath = `${finalPath}.tmp`

  test('先 mkdir、再写 tmp、最后 rename 到 runtime.json', async () => {
    const io = createFakeIo()
    const state = makeState()
    await writeRuntimeState(stateRoot, state, io)

    assert.deepEqual(
      io.mutations.map((m) => m.op),
      ['mkdir', 'writeFile', 'rename'],
    )
    assert.equal(io.mutations[0].args[0], stateRoot)
    assert.equal(io.mutations[1].args[0], tmpPath)
    assert.deepEqual(io.mutations[2].args, [tmpPath, finalPath])

    // 最终只剩正式文件，tmp 不残留
    assert.equal(await io.fs.exists(tmpPath), false)
    assert.deepEqual(JSON.parse(/** @type {string} */ (io.files.get(finalPath))), state)
  })

  test('写入失败抛错（否则下次仍走全量探测）', async () => {
    const io = createFakeIo({ failWrite: true })
    await assert.rejects(() => writeRuntimeState(stateRoot, makeState(), io), /EACCES/)
  })

  test('写入内容为 UTF-8 JSON 且带结尾换行（无 BOM）', async () => {
    const io = createFakeIo()
    await writeRuntimeState(stateRoot, makeState(), io)
    const text = /** @type {string} */ (io.files.get(finalPath))
    assert.equal(text.startsWith('\uFEFF'), false)
    assert.ok(text.endsWith('\n'))
    assert.doesNotThrow(() => JSON.parse(text))
  })
})

/* ------------------------------------------------------------------ *
 * fingerprint —— 形状与敏感性
 * ------------------------------------------------------------------ */

describe('fingerprint 形状与敏感度', () => {
  test('形如 sha256:<32 位 hex>（前 16 字节）', () => {
    const fp = computeFingerprint({ baseVersion: '3.12.14', hydroutilsVersion: '0.2.0', packages: {} })
    assert.match(fp, /^sha256:[0-9a-f]{32}$/)
  })

  test('packages 键序无关（排序后参与摘要）', () => {
    const a = computeFingerprint({
      baseVersion: '3.12.14',
      hydroutilsVersion: '0.2.0',
      packages: { matplotlib: '3.9.2', cartopy: '0.23.0' },
    })
    const b = computeFingerprint({
      baseVersion: '3.12.14',
      hydroutilsVersion: '0.2.0',
      packages: { cartopy: '0.23.0', matplotlib: '3.9.2' },
    })
    assert.equal(a, b)
  })

  test('基底版本 / hydroutils 版本 / 包版本 / 插件版本 任一变化都换指纹', () => {
    const base = {
      baseVersion: '3.12.14',
      hydroutilsVersion: '0.2.0',
      packages: { matplotlib: '3.9.2' },
      pluginVersion: PLUGIN_VERSION,
    }
    const fp = computeFingerprint(base)
    assert.notEqual(fp, computeFingerprint({ ...base, baseVersion: '3.11.9' }))
    assert.notEqual(fp, computeFingerprint({ ...base, hydroutilsVersion: '0.3.0' }))
    assert.notEqual(fp, computeFingerprint({ ...base, packages: { matplotlib: '3.10.0' } }))
    assert.notEqual(fp, computeFingerprint({ ...base, pluginVersion: '9.9.9' }))
  })

  test('fingerprintForState 与状态内 base/packages 一致（可就地复算，无需 locate）', () => {
    const state = makeState()
    assert.equal(fingerprintForState(state), state.fingerprint)
    assert.notEqual(
      fingerprintForState({ ...state, packages: { ...state.packages, matplotlib: '3.10.0' } }),
      state.fingerprint,
    )
  })

  test('TC-04-35 锁文件摘要参与指纹（锁变了必须重建）', () => {
    // 缺省用当前锁文件摘要（16 位 hex）
    assert.match(LOCK_DIGEST, /^[0-9a-f]{16}$/)
    assert.equal(computeFingerprint({}), computeFingerprint({ lockDigest: LOCK_DIGEST }))

    // 换了摘要 → 换指纹；同摘要 → 同指纹（这就是"锁文件新增一个包 → 老环境不得复用"的机制）
    const base = { baseVersion: '3.12.14', hydroutilsVersion: '0.2.0', packages: { hydroutils: '0.2.0' } }
    const oldLock = computeFingerprint({ ...base, lockDigest: 'deadbeefdeadbeef' })
    assert.equal(oldLock, computeFingerprint({ ...base, lockDigest: 'deadbeefdeadbeef' }))
    assert.notEqual(oldLock, computeFingerprint({ ...base, lockDigest: 'cafebabecafebabe' }))
    assert.notEqual(oldLock, computeFingerprint(base))
    assert.equal(computeFingerprint(base), computeFingerprint({ ...base, lockDigest: LOCK_DIGEST }))
  })
})