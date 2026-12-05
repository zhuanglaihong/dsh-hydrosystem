// @ts-check
/**
 * artifacts/mirror.js 单元测试 —— specs/03 的 TC-03-19。
 *
 * 镜像的三条铁律：只镜像 mirror:true 的类、失败只 warn、幂等跳过。
 * 全部 I/O 走内存假实现。
 */

import { test } from 'node:test'
import { expectPaths, expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'

import { mirrorArtifact } from '../../src/artifacts/mirror.js'
import { resolve, sep } from 'node:path'

/* ------------------------------------------------------------------ *
 * 内存假 io（与 artifacts.store.test.mjs 同契约的极简版）
 * ------------------------------------------------------------------ */

/**
 * @param {{ copyFails?: boolean }} [options]
 * @returns {any}
 */
/** 把 join() 出来的本机路径统一成 POSIX 形式，方便与测试里的字面量比较。 */
const posix = (value) => String(value).split(sep).join('/').replace(/^[A-Za-z]:/, '')

function createMemoryIo({ copyFails = false } = {}) {
  /** @type {Map<string, any>} */
  const entries = new Map()
  const state = { nowMs: Date.parse('2026-01-01T00:00:00.000Z'), copyCalls: 0 }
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
        return {
          size: Buffer.byteLength(entry.data, 'utf8'),
          isDirectory: false,
          isFile: true,
          mtimeMs: state.nowMs,
        }
      },
      /** @param {string} path */
      async rm(path) {
        const base = norm(path)
        for (const key of [...entries.keys()]) {
          if (key === base || key.startsWith(`${base}/`)) entries.delete(key)
        }
      },
      /**
       * @param {string} from
       * @param {string} to
       */
      async copyFile(from, to) {
        state.copyCalls += 1
        if (copyFails) throw new Error('EACCES: 模拟复制失败')
        const entry = mustGet(from)
        if (entry.kind !== 'file') throw new Error('EISDIR')
        const target = norm(to)
        mkdirp(parentOf(target))
        entries.set(target, { ...entry })
      },
    },
    now: () => state.nowMs,
    platform: 'darwin',
    logger: { info() {}, warn() {}, debug() {} },
  }
  return io
}

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const CONFIG = { dataRoot: '/data', mirrorDir: null }

const META = {
  artifactId: 'demo/001/plot/timeseries-a1b2c3d4',
  class: 'plot',
  kind: 'timeseries',
  dataset: 'demo',
  basins: ['001'],
  files: [{ name: 'figure.png', bytes: 5 }],
}

const ARTIFACT_DIR = resolve('/data/artifacts/demo/001/plot/timeseries-a1b2c3d4')

/**
 * 建一个已存在的产物槽位（含一张图）。
 * @param {any} io
 * @param {{ content?: string }} [options]
 */
async function seedArtifact(io, { content = 'AAAAA' } = {}) {
  await io.fs.mkdir(ARTIFACT_DIR)
  await io.fs.writeFile(`${ARTIFACT_DIR}/figure.png`, content)
}

/**
 * 建一个**已存在**的会话工作区。
 *
 * 镜像只在工作区已存在时工作（specs/03 §3.4 边界条款 B6）：`mkdir -p` 会把
 * 被删除的工作区整棵复活，所以这里必须显式建目录。
 *
 * @param {any} io
 * @param {string} [root]
 */
async function seedWorkspace(io, root = '/ws') {
  await io.fs.mkdir(root)
}

/* ------------------------------------------------------------------ *
 * TC-03-19
 * ------------------------------------------------------------------ */

test('TC-03-19 plot 类复制到工作区 .dsh-hydrosystem 并写自忽略 .gitignore', async () => {
  const io = createMemoryIo()
  await seedArtifact(io)
  await seedWorkspace(io)

  const result = await mirrorArtifact({
    config: CONFIG,
    io,
    meta: META,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: '/ws',
  })

  assert.equal(result.mirrored, true)
  expectPath(posix(result.workspacePath), '/ws/.dsh-hydrosystem/plot/demo/001/timeseries-a1b2c3d4.png')
  expectPaths(result.paths.map(posix), ['/ws/.dsh-hydrosystem/plot/demo/001/timeseries-a1b2c3d4.png'])
  assert.deepEqual(result.warnings, [])
  assert.equal(await io.fs.readFile(posix(result.workspacePath)), 'AAAAA')
  const gitignore = await io.fs.readFile('/ws/.dsh-hydrosystem/.gitignore')
  assert.equal(gitignore, '*\n!.gitignore\n')
})

test('TC-03-19b 幂等：目标已存在且大小相同则跳过（不重写）', async () => {
  const io = createMemoryIo()
  await seedArtifact(io, { content: 'AAAAA' })
  await seedWorkspace(io)
  await mirrorArtifact({ config: CONFIG, io, meta: META, artifactDir: ARTIFACT_DIR, workspaceRoot: '/ws' })

  // 库里内容变了但大小相同（模拟同一 key 被 force 重建）；镜像不该覆盖
  await io.fs.writeFile(`${ARTIFACT_DIR}/figure.png`, 'BBBBB')
  const before = io.state.copyCalls
  const second = await mirrorArtifact({
    config: CONFIG,
    io,
    meta: META,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: '/ws',
  })
  assert.equal(second.mirrored, true)
  assert.equal(io.state.copyCalls, before, '同尺寸应跳过复制')
  expectPath(await io.fs.readFile('/ws/.dsh-hydrosystem/plot/demo/001/timeseries-a1b2c3d4.png'), 'AAAAA')
})

test('TC-03-19c 非镜像类 / workspaceRoot 为 null / enabled:false 都跳过且不报错', async () => {
  const io = createMemoryIo()
  await seedArtifact(io)
  await seedWorkspace(io)
  const diagnoseMeta = { ...META, class: 'diagnose', kind: 'metrics', files: [{ name: 'metrics.json', bytes: 5 }] }

  const notMirrored = await mirrorArtifact({
    config: CONFIG,
    io,
    meta: diagnoseMeta,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: '/ws',
  })
  assert.equal(notMirrored.mirrored, false)
  assert.deepEqual(notMirrored.warnings, [], '类不镜像属正常路径，不写 warning')

  const noWorkspace = await mirrorArtifact({
    config: CONFIG,
    io,
    meta: META,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: null,
  })
  assert.equal(noWorkspace.mirrored, false)

  const disabled = await mirrorArtifact({
    config: CONFIG,
    io,
    meta: META,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: '/ws',
    enabled: false,
  })
  assert.equal(disabled.mirrored, false)
  expectPath(await io.fs.exists('/ws/.dsh-hydrosystem'), false, '未启用时不应创建镜像目录')
})

test('TC-03-19d 复制失败只写 warnings，绝不抛错', async () => {
  const io = createMemoryIo({ copyFails: true })
  await seedArtifact(io)
  await seedWorkspace(io)
  const result = await mirrorArtifact({
    config: CONFIG,
    io,
    meta: META,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: '/ws',
  })
  assert.equal(result.mirrored, false)
  assert.equal(result.workspacePath, undefined)
  assert.ok(result.warnings.length >= 1)
  assert.match(result.warnings[0], /镜像/)
})

test('TC-03-19e 多图产物：paths 全给，workspacePath 取首图；_adhoc dataset 压成单级', async () => {
  const io = createMemoryIo()
  await seedWorkspace(io)
  await io.fs.mkdir(ARTIFACT_DIR)
  await io.fs.writeFile(`${ARTIFACT_DIR}/figure.png`, 'AAAAA')
  await io.fs.writeFile(`${ARTIFACT_DIR}/figure.svg`, '<svg/>')
  const meta = {
    ...META,
    dataset: '_adhoc/9f8e7d6c',
    artifactId: '_adhoc/9f8e7d6c/001/plot/timeseries-a1b2c3d4',
    files: [
      { name: 'figure.png', bytes: 5 },
      { name: 'figure.svg', bytes: 6 },
    ],
  }
  const result = await mirrorArtifact({
    config: CONFIG,
    io,
    meta,
    artifactDir: ARTIFACT_DIR,
    workspaceRoot: '/ws',
  })
  assert.equal(result.paths.length, 2)
  expectPath(posix(result.workspacePath), '/ws/.dsh-hydrosystem/plot/_adhoc-9f8e7d6c/001/timeseries-a1b2c3d4.png')
  assert.ok(result.paths.map(posix).includes('/ws/.dsh-hydrosystem/plot/_adhoc-9f8e7d6c/001/timeseries-a1b2c3d4.svg'))
})
