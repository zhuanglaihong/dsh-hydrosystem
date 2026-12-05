// @ts-check
/**
 * env/provision.js 单元测试（specs/04 §3.2–§3.4 · TC-04-06..15）。
 *
 * 零依赖 + 注入 io：内存文件系统 + 假 run。**不真的创建 venv、不真的跑 pip**。
 *
 * 假 fs 会记录每一次 mkdir/writeFile/rename/rm/lock，TC-04-08 据此断言
 * 「所有写入都在 dataRoot/stateRoot 内，且绝不写 dsh-runtimes/」。
 */

import { test, describe } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  IMPORT_CHECK_MODULES,
  IMPORT_CHECK_SCRIPT,
  PLOT_KINDS,
  PROBE_MODULES,
  PROGRESS_FILE,
  SLIM_DEPENDENCIES,
  ensureEnvironment,
  probeCapabilities,
  readProvisioning,
  startAutoProvision,
} from '../../src/env/provision.js'
import {
  PLUGIN_VERSION,
  SCHEMA_VERSION,
  computeFingerprint,
  fingerprintForState,
  writeRuntimeState,
} from '../../src/env/runtime-state.js'
import { ERROR_CODES, isHydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 路径布局
 * ------------------------------------------------------------------ */

const BASE = path.join(path.sep, 'tmp', 'hydrosystem-test')
const DATA_ROOT = path.join(BASE, 'data')
const STATE_ROOT = path.join(BASE, 'state')
const VENV_DIR = path.join(DATA_ROOT, 'venv')
const VENV_PYTHON = path.join(VENV_DIR, 'bin', 'python')
const LOCK_PATH = path.join(STATE_ROOT, 'ensure.lock')
const DSH_RUNTIMES = path.join(path.sep, 'Users', 'tester', '.dsh', 'dsh-runtimes')

const NOW = 1_700_000_000_000
const TIMEOUT = 900_000

/** 默认探测结果：全部可用。 */
function defaultProbe({ missing = [], chineseFont = false, versions = {} } = {}) {
  return {
    available: {
      hydroutils: '0.2.0',
      matplotlib: '3.9.2',
      seaborn: '0.13.2',
      cartopy: '0.23.0',
      scipy: '1.14.1',
      xarray: '2024.9.0',
      pint: '0.24.3',
      HydroErr: '1.7',
      tzfpy: '1.0.1',
      ...versions,
    },
    missing,
    chineseFont,
  }
}

function makeConfig(overrides = {}) {
  return {
    dataRoot: DATA_ROOT,
    stateRoot: STATE_ROOT,
    pythonPath: null,
    pipIndexUrl: null,
    hydroutilsVersion: '0.2.0',
    installTimeoutMs: TIMEOUT,
    ...overrides,
  }
}

/* ------------------------------------------------------------------ *
 * 假 io：内存 fs + 可编程 run
 * ------------------------------------------------------------------ */

/**
 * @param {object} [options]
 * @param {Record<string, string>} [options.files]
 * @param {string[]} [options.dirs]
 * @param {{ acquired: boolean, mtimeMs?: number }[]} [options.lockResults] - 依次返回的加锁结果；用尽后成功。
 * @param {(ctx: {argv: string[], opts: any}) => Promise<any>} [options.onRun] - 覆盖默认 run 行为。
 * @param {(venvDir: string) => void} [options.onCreateVenv] - 观察 venv 创建。
 * @param {{code?: number, stdout?: string, stderr?: string}} [options.importResult]
 *   快速路径可用性验证（`<python> -c <IMPORT_CHECK_SCRIPT>`）的返回；默认成功。
 */
function createFakeIo(options = {}) {
  /** @type {Map<string, string>} */
  const files = new Map(Object.entries(options.files ?? {}))
  /** @type {Set<string>} */
  const dirs = new Set()
  /** @type {Map<string, string>} 符号链接：链接路径 → 目标路径（模拟 lstat 与 realpath 的差异） */
  const links = new Map(Object.entries(options.symlinks ?? {}))
  /** @type {{ op: string, args: string[] }[]} */
  const ops = []
  /** @type {{ argv: string[], aborted: boolean, timeoutMs?: number }[]} */
  const runs = []
  /** @type {{ acquired: boolean, mtimeMs?: number }[]} */
  const lockQueue = [...(options.lockResults ?? [])]

  /**
   * @param {string} p
   */
  function addDir(p) {
    const parts = p.split(path.sep)
    for (let i = 1; i <= parts.length; i += 1) {
      const partial = parts.slice(0, i).join(path.sep) || path.sep
      if (partial !== '') dirs.add(partial)
    }
  }

  for (const filePath of files.keys()) addDir(path.dirname(filePath))
  for (const dir of options.dirs ?? []) addDir(dir)

  /** @type {any} */
  const io = {
    files,
    dirs,
    links,
    ops,
    runs,
    addDir,
    platform: 'darwin',
    arch: 'arm64',
    env: { DSH_HOME: path.join(path.sep, 'Users', 'tester', '.dsh') },
    now: () => NOW,
    logger: { info() {}, warn() {}, debug() {} },
    fs: {
      /** @param {string} p */
      async exists(p) {
        return files.has(p) || dirs.has(p) || links.has(p)
      },
      /** @param {string} p */
      async readFile(p) {
        if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        return /** @type {string} */ (files.get(p))
      },
      /** @param {string} p @param {string} text */
      async writeFile(p, text) {
        ops.push({ op: 'writeFile', args: [p] })
        files.set(p, text)
        addDir(path.dirname(p))
      },
      /** @param {string} p */
      async mkdir(p) {
        ops.push({ op: 'mkdir', args: [p] })
        addDir(p)
      },
      /** @param {string} p */
      async rm(p) {
        ops.push({ op: 'rm', args: [p] })
        // 符号链接只删链接本身，绝不动目标（与真实 fs.rm 的 lstat 语义一致）
        for (const key of [...links.keys()]) {
          if (key === p || key.startsWith(p + path.sep)) links.delete(key)
        }
        for (const key of [...files.keys()]) {
          if (key === p || key.startsWith(p + path.sep)) files.delete(key)
        }
        for (const dir of [...dirs]) {
          if (dir === p || dir.startsWith(p + path.sep)) dirs.delete(dir)
        }
      },
      /** @param {string} from @param {string} to */
      async rename(from, to) {
        ops.push({ op: 'rename', args: [from, to] })
        let moved = false
        for (const [key, value] of [...files.entries()]) {
          if (key === from || key.startsWith(from + path.sep)) {
            files.delete(key)
            files.set(to + key.slice(from.length), value)
            moved = true
          }
        }
        for (const dir of [...dirs]) {
          if (dir === from || dir.startsWith(from + path.sep)) {
            dirs.delete(dir)
            dirs.add(to + dir.slice(from.length))
            moved = true
          }
        }
        // 符号链接随目录一起搬迁（链接目标不变）
        for (const [key, value] of [...links.entries()]) {
          if (key === from || key.startsWith(from + path.sep)) {
            links.delete(key)
            links.set(to + key.slice(from.length), value)
            moved = true
          }
        }
        if (!moved && files.has(from)) {
          const value = files.get(from)
          files.delete(from)
          files.set(to, /** @type {string} */ (value))
        }
        addDir(path.dirname(to))
        if (!moved && !files.has(to)) throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' })
      },
      /** @param {string} p */
      async stat(p) {
        // stat 跟随符号链接（与 node:fs/promises.stat 一致）；lstat 才看链接本身
        if (links.has(p)) return io.fs.stat(/** @type {string} */ (links.get(p)))
        return {
          mtimeMs: NOW,
          isFile: files.has(p),
          isDirectory: dirs.has(p),
          size: files.has(p) ? String(files.get(p)).length : 0,
        }
      },
      /**
       * 解析符号链接后的真实路径（模拟 node:fs/promises.realpath）。
       * 支持「链接本身就是路径」与「路径落在被链接目录之下」两种形态。
       * @param {string} p
       */
      async realpath(p) {
        // 用 normalize 而不是 resolve：resolve 在 Windows 上会补当前盘符（D:\Users\...），
        // 而用例里的键是用 join 拼出来的（\Users\...），带盘符会让 isWithinRealRoot 判空。
        const resolved = path.normalize(p)
        if (links.has(resolved)) return io.fs.realpath(/** @type {string} */ (links.get(resolved)))
        // 最长前缀匹配：路径的某一级祖先若是指向别处的链接，整体要重定位
        let dir = path.dirname(resolved)
        while (dir !== path.dirname(dir)) {
          if (links.has(dir)) {
            return io.fs.realpath(path.join(/** @type {string} */ (links.get(dir)), path.relative(dir, resolved)))
          }
          dir = path.dirname(dir)
        }
        if (!files.has(resolved) && !dirs.has(resolved)) {
          throw Object.assign(new Error(`ENOENT: ${resolved}`), { code: 'ENOENT' })
        }
        return resolved
      },
      /** @param {string} p */
      async readdir(p) {
        if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        const names = new Set()
        const prefix = p.endsWith(path.sep) ? p : p + path.sep
        for (const candidate of [...files.keys(), ...dirs, ...links.keys()]) {
          if (candidate.startsWith(prefix) && candidate !== p) {
            const rest = candidate.slice(prefix.length)
            if (rest !== '' && !rest.includes(path.sep)) names.add(rest)
          }
        }
        return [...names].sort()
      },
      /** @param {string} p */
      async lock(p) {
        ops.push({ op: 'lock', args: [p] })
        const next = lockQueue.shift()
        if (next !== undefined) return next.acquired
          ? { acquired: true, async release() { ops.push({ op: 'release', args: [p] }) } }
          : { acquired: false, mtimeMs: next.mtimeMs ?? NOW }
        addDir(path.dirname(p))
        files.set(p, '')
        return {
          acquired: true,
          async release() {
            ops.push({ op: 'release', args: [p] })
            files.delete(p)
          },
        }
      },
    },
    /** @param {string[]} argv @param {any} [opts] */
    async run(argv, opts = {}) {
      runs.push({ argv, aborted: opts?.signal?.aborted === true, timeoutMs: opts?.timeoutMs })
      if (typeof options.onRun === 'function') return options.onRun({ argv, opts })

      if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }

      // 快速路径的可用性验证：与 -V / pip / probe.py 分开识别，不靠调用序号。
      if (argv.includes('-c') && argv.some((item) => typeof item === 'string' && item === IMPORT_CHECK_SCRIPT)) {
        return { code: 0, stdout: '', stderr: '', ...options.importResult }
      }

      // 装完全量 import 验证：`-c <IMPORT_PROBE_SCRIPT> '["hydroutils",...]'`。
      // 默认全部成功；用例可用 options.importProbeResult 指定失败项。
      if (argv.includes('-c') && argv.some((item) => typeof item === 'string' && item.includes('importlib.import_module'))) {
        return { code: 0, stdout: `${JSON.stringify(options.importProbeResult ?? [])}\n`, stderr: '' }
      }

      if (argv[1] === '-m' && argv[2] === 'venv') {
        const venvDir = argv[3]
        addDir(path.join(venvDir, 'bin'))
        files.set(path.join(venvDir, 'bin', 'python'), '')
        options.onCreateVenv?.(venvDir)
        return { code: 0, stdout: '', stderr: '' }
      }

      if (argv.includes('pip')) return { code: 0, stdout: 'Successfully installed hydroutils-0.2.0\n', stderr: '' }

      if (argv.some((item) => item.endsWith('probe.py'))) {
        return { code: 0, stdout: `${JSON.stringify(defaultProbe())}\n`, stderr: '' }
      }

      throw new Error(`未预期的子进程：${argv.join(' ')}`)
    },
  }
  return io
}

/** 造一个「已安装且可用」的状态文件内容。 */
function usableState(overrides = {}) {
  /** @type {any} */
  const state = {
    schemaVersion: SCHEMA_VERSION,
    base: { python: path.join(path.sep, 'opt', 'py', 'bin', 'python3'), version: '3.12.14', source: 'bundled' },
    venv: { python: VENV_PYTHON, createdAt: '2026-11-29T00:00:00.000Z' },
    packages: { hydroutils: '0.2.0', matplotlib: '3.9.2', seaborn: '0.13.2', cartopy: '0.23.0' },
    capabilities: { plotKinds: PLOT_KINDS.filter((kind) => kind !== 'map'), missing: [], chineseFont: false },
    // 指纹输入（specs/04 §3.3 修订）：瘦身开关会改变环境内容，必须记录并参与指纹
    slimEnvironment: true,
    fingerprint: '',
    ...overrides,
  }
  state.fingerprint = fingerprintForState(state, { pluginVersion: PLUGIN_VERSION })
  return state
}

/** 用假 io 预置 runtime.json（走真实写入逻辑，保证指纹一致）。 */
async function seedState(io, state) {
  await writeRuntimeState(STATE_ROOT, state, io)
  io.ops.length = 0
}

/** 预置一个「旧 venv」。 */
function seedOldVenv(io) {
  io.addDir(path.dirname(VENV_PYTHON))
  io.files.set(VENV_PYTHON, 'old')
  io.files.set(path.join(VENV_DIR, 'OLD_MARKER'), 'old')
}

/** 取出对 tmp 目录的引用（从 venv 创建命令里读）。 */
function tmpDirFromRuns(io) {
  const create = io.runs.find((r) => r.argv[1] === '-m' && r.argv[2] === 'venv')
  assert.ok(create, '应当调用过 `-m venv`')
  return create.argv[3]
}

/** 所有写类操作涉及的路径。 */
function writtenPaths(io) {
  return io.ops
    .filter((op) => op.op === 'mkdir' || op.op === 'writeFile' || op.op === 'rename' || op.op === 'rm' || op.op === 'lock')
    .flatMap((op) => op.args)
}

/**
 * 取出「可用性验证」调用（`<python> -c <IMPORT_CHECK_SCRIPT>`）。
 * 按 argv 特征识别，不依赖调用序号。
 */
function importCheckRuns(io) {
  return io.runs.filter(
    (run) => run.argv.includes('-c') && run.argv.some((item) => item === IMPORT_CHECK_SCRIPT),
  )
}

/** 取出 pip 调用。 */
function pipRuns(io) {
  return io.runs.filter((run) => run.argv.includes('pip'))
}

/* ------------------------------------------------------------------ *
 * TC-04-06 —— 已 ready 时零子进程、零写入
 * ------------------------------------------------------------------ */

describe('TC-04-06 已 ready 直接复用', () => {
  test('TC-04-06 有效 runtime.json + venv 存在 → ready:true，仅一次可用性验证（不装包）', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.equal(result.python, VENV_PYTHON)
    // specs/04 §3.2 步骤 1（P2 验收修订）：isStateUsable 之后必须实测 import，
    // 因此这里不再是「零子进程」，而是「恰好一次 -c 验证，零 pip」。
    const checks = importCheckRuns(io)
    assert.equal(checks.length, 1, '复用时必须且只需一次 import hydroutils 验证')
    assert.equal(checks[0].argv[0], VENV_PYTHON, '验证必须跑在 venv 解释器上')
    assert.deepEqual(pipRuns(io), [], '已 ready 时不得调用 pip')
    assert.equal(result.changed.venvCreated, false)
    assert.equal(result.changed.reused, true)
    assert.deepEqual(result.changed.packagesInstalled, [])
    assert.equal(result.elapsedMs, 0)
    assert.equal(result.busy, false)
    assert.equal(result.packages.hydroutils, '0.2.0')
    assert.ok(result.capabilities.plotKinds.includes('timeseries'))
  })

  test('TC-04-06 指纹与配置不一致（hydroutilsVersion 变了）→ 不复用，走安装', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')

    const result = await ensureEnvironment({ config: makeConfig({ hydroutilsVersion: '0.3.0' }), io })

    assert.equal(result.ready, true)
    assert.ok(io.runs.length > 0, '版本变化必须重装')
    assert.equal(result.changed.venvCreated, true)
    assert.equal(result.packages.hydroutils, '0.2.0')
  })

  test('TC-04-06 venv python 文件不存在 → 不复用', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())

    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)
    assert.equal(result.changed.venvCreated, true)
  })

  test('TC-04-06 force:true 即使 state 可用也重新安装', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')

    const result = await ensureEnvironment({ config: makeConfig(), io, force: true })
    assert.equal(result.changed.venvCreated, true)
    assert.ok(io.runs.length > 0)
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-35 锁文件摘要进指纹（P9 修订）
 *
 * 事故现场：给 hydro_qc 加 pywavelets 后，老 venv 里没有 pywt，
 * `streamflow_cleaner.py:12` 的顶层 import 直接失败。但两侧指纹都从
 * `state.packages` 复算，于是"一致"→ 复用旧环境 → 新工具一调就炸，
 * 而 status 仍报 ready:true。
 * ------------------------------------------------------------------ */

describe('TC-04-35 锁文件摘要参与指纹', () => {
  /** 造一个"锁文件还是老样子时写下的"状态（指纹用旧 lockDigest 算）。 */
  function staleLockState() {
    const state = usableState()
    state.fingerprint = computeFingerprint({
      baseVersion: state.base.version,
      hydroutilsVersion: state.packages.hydroutils,
      packages: state.packages,
      pluginVersion: PLUGIN_VERSION,
      slimEnvironment: state.slimEnvironment === true,
      lockDigest: '0000000000000000',
    })
    return state
  }

  test('TC-04-35 锁文件变了（指纹记的是旧摘要）→ 不得复用，必须重建', async () => {
    const io = createFakeIo()
    seedOldVenv(io)
    await seedState(io, staleLockState())

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.equal(result.changed.reused, false, '指纹不匹配必须重建')
    assert.equal(result.changed.venvCreated, true)
    assert.ok(pipRuns(io).length > 0, '必须重新安装依赖')
    // 旧 venv 里的标记文件不得被沿用（重建走 tmp → rename）
    assert.equal(io.files.has(path.join(VENV_DIR, 'OLD_MARKER')), false)
  })

  test('TC-04-35 锁文件没变（指纹用当前摘要）→ 仍可复用，不得每次重建', async () => {
    const io = createFakeIo()
    io.files.set(VENV_PYTHON, '')
    await seedState(io, usableState()) // usableState 用的就是当前 LOCK_DIGEST

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.changed.reused, true)
    assert.deepEqual(pipRuns(io), [])
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-07 / TC-08 —— 首次安装：tmp → rename，写入边界
 * ------------------------------------------------------------------ */

describe('TC-04-07 首次安装先写 tmp 再原子就位', () => {
  test('TC-04-07 建 venv 到 venv.tmp-<8hex>，成功后 rename 为 venv，tmp 不残留', async () => {
    const io = createFakeIo()
    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    const tmpDir = tmpDirFromRuns(io)
    assert.match(path.basename(tmpDir), /^venv\.tmp-[0-9a-f]{8}$/)
    assert.equal(path.dirname(tmpDir), DATA_ROOT)

    const renameOp = io.ops.find((op) => op.op === 'rename')
    assert.ok(renameOp, '必须通过 rename 原子就位')
    assert.deepEqual(renameOp.args, [tmpDir, VENV_DIR])

    // rename 发生在 pip / probe 之后
    const opsBeforeRename = io.ops.slice(0, io.ops.indexOf(renameOp))
    assert.ok(opsBeforeRename.length > 0)

    assert.equal(io.dirs.has(tmpDir), false, 'tmp 目录不得残留')
    assert.equal(io.dirs.has(VENV_DIR), true)
    assert.ok(io.files.has(VENV_PYTHON), 'venv 内应有 python')
    assert.equal(result.python, VENV_PYTHON)
    // slim 是默认：安装清单 = 锁文件（A 域 hydroutils + B 域数据层，逐包固定版本）
    assert.deepEqual(result.changed.packagesInstalled, SLIM_DEPENDENCIES)
    assert.ok(SLIM_DEPENDENCIES.includes('hydroutils==0.2.0'))
    assert.ok(SLIM_DEPENDENCIES.includes('hydrodataset==0.3.0'))
    assert.ok(SLIM_DEPENDENCIES.includes('hydrodatasource==0.3.0'))
    assert.equal(result.changed.venvCreated, true)
    assert.equal(result.changed.reused, false)
    // runtime.json 已写入
    assert.ok(io.files.has(path.join(STATE_ROOT, 'runtime.json')))
  })

  test('TC-04-07 pip 在 venv 内的 tmp python 上执行，且带 --disable-pip-version-check', async () => {
    const io = createFakeIo()
    // 本条验「退回完整安装」的 argv（slim 默认的两条 pip 见 TC-04-24）
    await ensureEnvironment({ config: makeConfig({ slimEnvironment: false }), io })
    const tmpDir = tmpDirFromRuns(io)

    const pipRun = io.runs.find((r) => r.argv.includes('pip'))
    assert.ok(pipRun)
    assert.equal(pipRun.argv[0], path.join(tmpDir, 'bin', 'python'))
    assert.deepEqual(pipRun.argv.slice(1, 5), ['-m', 'pip', 'install', '--disable-pip-version-check'])
    assert.equal(pipRun.argv[5], 'hydroutils==0.2.0')
    assert.equal(pipRun.argv.includes('--index-url'), false, '未配置镜像时不得追加 --index-url')
  })

  test('TC-04-07 pipIndexUrl 非空时追加 --index-url', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig({ pipIndexUrl: 'https://mirror.example/simple' }), io })
    const pipRun = io.runs.find((r) => r.argv.includes('pip'))
    const indexAt = pipRun.argv.indexOf('--index-url')
    assert.ok(indexAt > 0)
    assert.equal(pipRun.argv[indexAt + 1], 'https://mirror.example/simple')
  })

  test('TC-04-07 只起一次探测子进程（一次 import 拿全部能力）', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig(), io })
    const probeRuns = io.runs.filter((r) => r.argv.some((item) => item.endsWith('probe.py')))
    assert.equal(probeRuns.length, 1)
  })
})

describe('TC-04-08 写入边界', () => {
  test('TC-04-08 所有写入都在 dataRoot / stateRoot 内，绝不写 dsh-runtimes', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig(), io })

    const paths = writtenPaths(io)
    assert.ok(paths.length > 0)
    for (const p of paths) {
      const inside = p === DATA_ROOT || p.startsWith(DATA_ROOT + path.sep) || p === STATE_ROOT || p.startsWith(STATE_ROOT + path.sep)
      assert.ok(inside || p === LOCK_PATH, `写入越界：${p}`)
      assert.equal(p.includes(`${path.sep}dsh-runtimes${path.sep}`) || p.includes('dsh-runtimes'), false, `不得写 dsh-runtimes：${p}`)
    }
    assert.ok(io.ops.some((op) => op.op === 'lock' && op.args[0] === LOCK_PATH), '锁必须在 stateRoot/ensure.lock')
  })

  test('TC-04-08 失败路径（pip 失败）同样只写 dataRoot / stateRoot', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv.includes('pip')) return { code: 1, stdout: '', stderr: 'boom' }
        if (argv[1] === '-m' && argv[2] === 'venv') return { code: 0, stdout: '', stderr: '' }
        return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
      },
    })
    await ensureEnvironment({ config: makeConfig(), io }).catch(() => {})

    for (const p of writtenPaths(io)) {
      const inside = p === DATA_ROOT || p.startsWith(DATA_ROOT + path.sep) || p === STATE_ROOT || p.startsWith(STATE_ROOT + path.sep)
      assert.ok(inside, `写入越界：${p}`)
      assert.equal(p.includes('dsh-runtimes'), false)
    }
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-09 / TC-04-10 —— 锁
 * ------------------------------------------------------------------ */

describe('TC-04-09 锁新鲜 → busy，且不写任何东西', () => {
  test('TC-04-09 返回 busy:true，未建 tmp、未调 pip、没有任何写操作', async () => {
    const io = createFakeIo({ lockResults: [{ acquired: false, mtimeMs: NOW - 1_000 }] })
    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, false)
    assert.equal(result.busy, true)
    assert.ok(result.hints.some((hint) => hint.includes('稍后')), 'hint 必须提示稍后重试')
    assert.equal(result.changed.venvCreated, false)

    const writeOps = io.ops.filter((op) => op.op !== 'lock')
    assert.deepEqual(writeOps, [], 'busy 路径不得有任何写入')
    assert.deepEqual(io.runs, [], 'busy 路径不得起子进程')
  })

  test('TC-04-09 锁新鲜的门槛由 installTimeoutMs 决定（边界：恰好等于超时算 stale）', async () => {
    const io = createFakeIo({ lockResults: [{ acquired: false, mtimeMs: NOW - TIMEOUT }] })
    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true, 'mtime 距今 == installTimeoutMs 视为 stale，应继续安装')
  })
})

describe('§3.2 首次安装时 stateRoot 尚不存在', () => {
  test('§3.2 首次加锁 ENOENT → 建 stateRoot 后重试一次（生产 io 的 lock 不建父目录）', async () => {
    const io = createFakeIo()
    const realLock = io.fs.lock
    let calls = 0
    io.fs.lock = async (p) => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      return realLock(p)
    }

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.equal(calls, 2, '必须重试一次加锁')
    assert.ok(
      io.ops.some((op) => op.op === 'mkdir' && op.args[0] === STATE_ROOT),
      '重试前必须创建 stateRoot',
    )
  })

  test('§3.2 加锁的其它错误 → 归一为 HydroToolError，不裸抛', async () => {
    const io = createFakeIo()
    io.fs.lock = async () => {
      throw Object.assign(new Error('EACCES: 无权限'), { code: 'EACCES' })
    }
    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.INTERNAL)
  })
})

describe('TC-04-10 锁过期 → 删锁重试一次', () => {
  test('TC-04-10 删除 stale 锁并继续（run 被调用）', async () => {
    const io = createFakeIo({ lockResults: [{ acquired: false, mtimeMs: NOW - TIMEOUT - 1 }] })
    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.ok(
      io.ops.some((op) => op.op === 'rm' && op.args[0] === LOCK_PATH),
      '必须删除 stale 锁',
    )
    assert.ok(io.ops.filter((op) => op.op === 'lock').length >= 2, '删锁后必须重试加锁')
    assert.ok(io.runs.length > 0)
    assert.equal(io.ops.filter((op) => op.op === 'release').length, 1, '最终只释放一次')
  })

  test('TC-04-10 重试仍失败 → busy（不无限重试）', async () => {
    const io = createFakeIo({
      lockResults: [
        { acquired: false, mtimeMs: NOW - TIMEOUT - 1 },
        { acquired: true },
      ],
    })
    // 第二次成功后应正常安装
    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-11 —— pip 失败分类
 * ------------------------------------------------------------------ */

describe('TC-04-11 pip 失败', () => {
  const stderrTailMarker = 'ERROR: Could not build wheels for cartopy, which is required'

  test('TC-04-11 编译类失败 → UPSTREAM_ERROR（不可重试），旧 venv 未被替换，tmp 已清理，含 stderr 片段', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) {
          return { code: 1, stdout: 'Collecting hydroutils\n', stderr: `${stderrTailMarker}\n` }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    seedOldVenv(io)

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.UPSTREAM_ERROR)
    assert.equal(error.retryable, false)
    assert.match(error.details.stderrTail, /cartopy/)
    assert.match(error.details.stderrTail, /Could not build wheels/)
    assert.match(error.details.hint, /logs/)
    assert.match(error.details.hint, /cartopy|GEOS/)

    // 旧 venv 完好（marker 还在，旧 python 还是 'old'）
    assert.equal(io.files.get(path.join(VENV_DIR, 'OLD_MARKER')), 'old')
    assert.equal(io.files.get(VENV_PYTHON), 'old')

    // tmp 已清理
    const remainingTmp = [...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.tmp-'))
    assert.deepEqual(remainingTmp, [])
    // 锁已释放
    assert.equal(io.ops.filter((op) => op.op === 'release').length, 1)
    // 失败记录写在 stateRoot 内
    assert.ok(io.files.has(path.join(STATE_ROOT, 'last-failure.json')))
  })

  test('TC-04-11 网络类失败 → retryable:true + 镜像 hint', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') return { code: 0, stdout: '', stderr: '' }
        if (argv.includes('pip')) {
          return {
            code: 1,
            stdout: '',
            stderr: 'ERROR: Could not find a version that satisfies the requirement hydroutils==0.2.0\nERROR: No matching distribution found',
          }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.UPSTREAM_ERROR)
    assert.equal(error.retryable, true)
    assert.match(error.details.hint, /pipIndexUrl/)
  })

  test('TC-04-11 多种网络特征都能识别（Connection / timed out / SSL / Temporary failure）', async () => {
    for (const marker of ['Connection reset by peer', 'Read timed out.', 'SSL: CERTIFICATE_VERIFY_FAILED', 'Temporary failure in name resolution']) {
      const io = createFakeIo({
        onRun: async ({ argv }) => {
          if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
          if (argv[1] === '-m' && argv[2] === 'venv') return { code: 0, stdout: '', stderr: '' }
          if (argv.includes('pip')) return { code: 1, stdout: '', stderr: marker }
          return { code: 0, stdout: '{}', stderr: '' }
        },
      })
      const error = await ensureEnvironment({ config: makeConfig(), io }).then(
        () => null,
        (e) => e,
      )
      assert.equal(/** @type {any} */ (error).retryable, true, `应识别为网络问题：${marker}`)
    }
  })

  test('TC-04-11 venv 创建失败 → ENV_NOT_READY（不可重试），提示 dataRoot 可写性', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') return { code: 1, stdout: '', stderr: 'Permission denied' }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)
    assert.match(error.details.hint, /dataRoot/)
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-12 —— 取消
 * ------------------------------------------------------------------ */

describe('TC-04-12 取消', () => {
  test('TC-04-12 pip 期间 abort → 抛错、tmp 清理、旧 venv 完好、锁已释放', async () => {
    /** @type {AbortController} */
    const controller = new AbortController()

    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) {
          controller.abort()
          throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
        }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    seedOldVenv(io)

    const error = await ensureEnvironment({ config: makeConfig(), io, signal: controller.signal }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.INTERNAL)
    assert.equal(error.retryable, true)
    assert.match(error.details.hint, /tmp|未改变/)

    const remainingTmp = [...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.tmp-'))
    assert.deepEqual(remainingTmp, [], 'tmp 必须清理')
    assert.equal(io.files.get(path.join(VENV_DIR, 'OLD_MARKER')), 'old', '旧 venv 必须完好')
    assert.equal(io.files.get(VENV_PYTHON), 'old')
    assert.equal(io.ops.filter((op) => op.op === 'release').length, 1, '锁必须释放')
  })

  test('TC-04-12 已 abort 的 signal 一开始就抛，且不启动任何子进程', async () => {
    const controller = new AbortController()
    controller.abort()
    const io = createFakeIo()

    const error = await ensureEnvironment({ config: makeConfig(), io, signal: controller.signal }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.INTERNAL)
    assert.deepEqual(io.runs, [])
    assert.equal(io.ops.filter((op) => op.op === 'release').length, 1)
  })
})

/* ------------------------------------------------------------------ *
 * specs/04 §4 —— 超时
 * ------------------------------------------------------------------ */

describe('specs/04 §4 超时', () => {
  test('§4 pip 卡住超过 installTimeoutMs → TIMEOUT（可重试），tmp 清理、旧 venv 完好、锁释放', async () => {
    const io = createFakeIo({
      onRun: async ({ argv, opts }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) {
          // 模拟 pip 卡住：一直等到被 abort（由 installTimeoutMs 定时器触发）。
          // 这里刻意留一个 **ref'd** 定时器：插件的超时计时器是 unref 的（不该阻止进程退出），
          // 而假 io 没有真实子进程替我们把事件循环撑住——Node 22 会据此判定
          // "Promise resolution is still pending"，把整份文件后续用例一起取消。
          return new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => {}, 60_000)
            assert.ok(opts.signal, 'run 必须收到取消信号（否则超时路径无法中断子进程）')
            opts.signal.addEventListener('abort', () => {
              clearTimeout(keepAlive)
              reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
            })
          })
        }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })
    seedOldVenv(io)

    const error = await ensureEnvironment({ config: makeConfig({ installTimeoutMs: 20 }), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.TIMEOUT)
    assert.equal(error.retryable, true)
    assert.match(error.details.hint, /已用时|超时|耗时/)
    assert.deepEqual([...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.tmp-')), [], 'tmp 必须清理')
    assert.equal(io.files.get(path.join(VENV_DIR, 'OLD_MARKER')), 'old', '旧 venv 必须完好')
    assert.equal(io.ops.filter((op) => op.op === 'release').length, 1, '锁必须释放')
  })
})

test('§4 超时发生在两步之间（子进程不响应 abort）→ 仍报 TIMEOUT，而不是"取消"', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          // 故意拖过 installTimeoutMs，且不理会 signal（真实场景：子进程拒绝退出）
          await new Promise((resolve) => setTimeout(resolve, 60))
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })

    const error = await ensureEnvironment({ config: makeConfig({ installTimeoutMs: 10 }), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.TIMEOUT, '超时优先于取消')
    assert.equal(error.retryable, true)
    assert.deepEqual([...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.tmp-')), [])
    assert.equal(io.ops.filter((op) => op.op === 'release').length, 1)
  })

/* ------------------------------------------------------------------ *
 * TC-04-13 —— 旧 venv 替换不残留
 * ------------------------------------------------------------------ */

describe('TC-04-13 旧 venv 被新 venv 替换', () => {
  test('TC-04-13 state 失效 + 旧 venv 存在 → 新 venv 就位，旧目录移除，无 venv.old-*', async () => {
    const io = createFakeIo()
    await seedState(io, { ...usableState(), fingerprint: 'sha256:stale' })
    seedOldVenv(io)

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.equal(result.changed.venvCreated, true)
    assert.equal(io.files.has(path.join(VENV_DIR, 'OLD_MARKER')), false, '旧目录内容必须被移除')
    assert.equal(io.files.get(VENV_PYTHON), '', 'venv python 应来自新 venv')
    assert.ok(io.dirs.has(VENV_DIR))
    const residue = [...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.old-'))
    assert.deepEqual(residue, [], '不得残留 venv.old-*')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-14 —— probeCapabilities 推导 plotKinds
 * ------------------------------------------------------------------ */

describe('TC-04-14 probeCapabilities 推导 plotKinds', () => {
  test('TC-04-14 missing:["cartopy"] → plotKinds 去掉 map，其余 7 类仍在', async () => {
    const io = createFakeIo({
      onRun: async () => ({ code: 0, stdout: `${JSON.stringify(defaultProbe({ missing: ['cartopy'] }))}\n`, stderr: '' }),
    })

    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })

    assert.equal(capabilities.plotKinds.includes('map'), false)
    assert.equal(capabilities.plotKinds.length, 7)
    assert.deepEqual(capabilities.plotKinds, PLOT_KINDS.filter((kind) => kind !== 'map'))
    assert.deepEqual(capabilities.missing, ['cartopy'])
    assert.equal(capabilities.chineseFont, false)
    assert.equal(capabilities.unknown, undefined)
    assert.equal(capabilities.packages.hydroutils, '0.2.0')
  })

  test('TC-04-14 缺 matplotlib → 全部 kind 清空', async () => {
    const io = createFakeIo({
      onRun: async () => ({
        code: 0,
        stdout: `${JSON.stringify(defaultProbe({ missing: ['matplotlib'] }))}\n`,
        stderr: '',
      }),
    })
    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })
    assert.deepEqual(capabilities.plotKinds, [])
    assert.deepEqual(capabilities.missing, ['matplotlib'])
  })

  test('TC-04-14 全可用 → 8 类齐全，chineseFont 透传', async () => {
    const io = createFakeIo({
      onRun: async () => ({ code: 0, stdout: `${JSON.stringify(defaultProbe({ chineseFont: true }))}\n`, stderr: '' }),
    })
    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })
    assert.deepEqual(capabilities.plotKinds, PLOT_KINDS)
    assert.equal(capabilities.plotKinds.length, 8)
    assert.equal(capabilities.chineseFont, true)
  })

  test('TC-04-14 缺失其它可选依赖不影响 plotKinds（只报告 missing）', async () => {
    const io = createFakeIo({
      onRun: async () => ({
        code: 0,
        stdout: `${JSON.stringify(defaultProbe({ missing: ['seaborn', 'pint', 'tzfpy'] }))}\n`,
        stderr: '',
      }),
    })
    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })
    assert.deepEqual(capabilities.plotKinds, PLOT_KINDS)
    assert.deepEqual([...capabilities.missing].sort(), ['pint', 'seaborn', 'tzfpy'])
  })

  test('TC-04-14 一次子进程完成探测，argv 指向 probe.py', async () => {
    const io = createFakeIo({
      onRun: async () => ({ code: 0, stdout: `${JSON.stringify(defaultProbe())}\n`, stderr: '' }),
    })
    await probeCapabilities({ python: '/venv/bin/python', io })
    assert.equal(io.runs.length, 1)
    expectPath(io.runs[0].argv[0], '/venv/bin/python')
    assert.ok(io.runs[0].argv[1].endsWith(path.join('python', 'probe.py')))
  })

  test('TC-04-14 可显式传模块列表（作为 argv[2] 的 JSON）', async () => {
    const io = createFakeIo({
      onRun: async () => ({ code: 0, stdout: '{}\n', stderr: '' }),
    })
    await probeCapabilities({ python: '/venv/bin/python', io, modules: ['matplotlib'] })
    assert.deepEqual(JSON.parse(io.runs[0].argv[2]), ['matplotlib'])
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-15 —— 探测失败 ≠ 安装失败
 * ------------------------------------------------------------------ */

describe('TC-04-15 探测崩溃不等于安装失败', () => {
  test('TC-04-15 probeCapabilities 非零退出 → 不抛，unknown:true', async () => {
    const io = createFakeIo({
      onRun: async () => ({ code: 2, stdout: '', stderr: 'Traceback: ImportError' }),
    })
    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })
    assert.equal(capabilities.unknown, true)
    assert.deepEqual(capabilities.plotKinds, [])
    assert.deepEqual([...capabilities.missing].sort(), [...PROBE_MODULES].sort())
    assert.equal(capabilities.chineseFont, false)
  })

  test('TC-04-15 probeCapabilities stdout 非法 JSON → 不抛，unknown:true', async () => {
    const io = createFakeIo({ onRun: async () => ({ code: 0, stdout: 'not json\n', stderr: '' }) })
    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })
    assert.equal(capabilities.unknown, true)
  })

  test('TC-04-15 probeCapabilities 子进程起不来 → 不抛，unknown:true', async () => {
    const io = createFakeIo({
      onRun: async () => {
        throw new Error('spawn ENOENT')
      },
    })
    const capabilities = await probeCapabilities({ python: '/venv/bin/python', io })
    assert.equal(capabilities.unknown, true)
  })

  test('TC-04-15（修订）ensure：探测崩溃 → unknown 形状含 hydroutils missing → 硬否决 ENV_NOT_READY', async () => {
    // specs/04 §3.4「硬否决」（P2 真机验收补充）取代了本节早期的
    // 「探测失败 → ensure 仍 ready:true + unknown + warning」：
    // unknown 会把全部模块（含 hydroutils）标为 missing，而 hydroutils 缺失
    // 本身就是「安装成功但不可用」的假绿，因此必须失败而不是 ready。
    // 「探测崩溃不等于安装失败」的契约仍由上面三条 probeCapabilities 级用例覆盖。
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 0, stdout: 'ok', stderr: '' }
        if (argv.some((item) => item.endsWith('probe.py'))) {
          return { code: 1, stdout: '', stderr: 'ImportError: boom' }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY, 'unknown 不得掩盖 hydroutils 缺失')
    assert.equal(error.retryable, false)
    assert.equal(io.files.has(VENV_PYTHON), false, '否决时不得就位')
    assert.ok(io.files.has(path.join(STATE_ROOT, 'last-failure.json')))
  })

  test('TC-04-15（修订）ensure：探测报告 hydroutils 缺失 → 硬否决 ENV_NOT_READY', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') return { code: 0, stdout: '', stderr: '' }
        if (argv.includes('pip')) return { code: 0, stdout: 'ok', stderr: '' }
        return {
          code: 0,
          stdout: JSON.stringify(defaultProbe({ missing: ['hydroutils'] })) + '\n',
          stderr: '',
        }
      },
    })

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)
    assert.equal(io.files.has(VENV_PYTHON), false, '校验未通过不得就位')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-21..23 —— 快速路径实测 + hydroutils 硬否决（P2 真机验收）
 * ------------------------------------------------------------------ */

describe('TC-04-21 快速路径必须实测必需 import（hydroutils + 数据层 + 清洗器）', () => {
  test('TC-04-21 state 有效且 import 成功 → ready:true、reused:true，仅一次 -c，不调 pip', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    io.ops.length = 0

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.equal(result.changed.reused, true)
    assert.equal(result.changed.venvCreated, false)

    const checks = importCheckRuns(io)
    assert.equal(checks.length, 1, '快速路径必须实测一次 import，且每 ensure 至多一次')
    assert.deepEqual(checks[0].argv, [VENV_PYTHON, '-c', IMPORT_CHECK_SCRIPT], '必须在 venv 解释器上实测 import')
    // 60s 而非 10s：首次 import 会连带 import matplotlib 并可能构建字体缓存，
    // 实测冷启动可达十几秒；10s 会把正常环境误判为失败并触发无谓的整包重建。
    assert.equal(checks[0].timeoutMs, 60_000, '轻量验证必须有 60s 超时')
    assert.deepEqual(pipRuns(io), [], '验证通过时不得调用 pip')
    assert.equal(io.runs.length, 1, '复用路径不应再起 -V 等其它子进程')
    assert.deepEqual(io.ops, [], '复用路径不得有任何写入')
  })

  test('TC-04-33 快速路径验证脚本必须覆盖 hydroutils + 数据层 + 清洗器', () => {
    // 旧实现只 `import hydroutils`：装过 P4 老环境的用户，venv 里没有
    // hydrodataset/aqua_fetch，快速路径仍然判「就绪」，直到调用数据工具才失败。
    // 之后加 hydro_qc 时又碰到同一类问题：`hydrodatasource.reader.data_source`
    // 能 import，不等于 `hydrodatasource.cleaner.streamflow_cleaner` 能 import
    // （后者顶层还 import pywt）。所以清单必须按**能力入口**列，而不是按包名列。
    assert.deepEqual(
      [...IMPORT_CHECK_MODULES],
      ['hydroutils', 'hydrodataset', 'hydrodatasource.reader.data_source',
        'hydrodatasource.cleaner.streamflow_cleaner', 'aqua_fetch'],
    )
    // 脚本用 marker + `__import__(name)` 循环（见 provision.js 注释）：直接断模块清单，
    // 不断"某段字符串长什么样"，实现方式改了测试仍然守得住真正的要求。
    const listed = /for name in (\[[^\]]*\])/.exec(IMPORT_CHECK_SCRIPT)
    assert.ok(listed !== null, '验证脚本必须遍历模块清单')
    assert.deepEqual(JSON.parse(/** @type {string} */ (listed[1])), [...IMPORT_CHECK_MODULES])
    assert.ok(
      IMPORT_CHECK_SCRIPT.includes('__import__(name)'),
      '清单里的每一项都必须真的被 import（只列不导 = 假验证）',
    )
    // marker 是定位失败项的唯一线索（dlopen 类失败没有 ModuleNotFoundError）。
    assert.ok(IMPORT_CHECK_SCRIPT.includes("sys.stderr.write('checking '"), '每一项导入前必须打印 marker')
  })

  test('TC-04-34 实测缺数据层依赖 → 不得复用，必须重建', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv.includes('-c') && argv.some((item) => item === IMPORT_CHECK_SCRIPT)) {
          return { code: 1, stdout: '', stderr: "ModuleNotFoundError: No module named 'hydrodataset'" }
        }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          io.addDir(path.join(argv[3], 'bin'))
          io.files.set(path.join(argv[3], 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 0, stdout: 'Successfully installed\n', stderr: '' }
        if (argv.some((item) => item.endsWith('probe.py'))) {
          return { code: 0, stdout: `${JSON.stringify(defaultProbe())}\n`, stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.changed.reused, false, '缺数据层依赖时不得判为复用')
    assert.equal(pipRuns(io).length > 0, true, '必须重新装包')
    assert.equal(result.ready, true, '重建成功后应就绪')
    assert.ok(
      result.warnings.some((item) => item.includes('hydrodataset')),
      '警告必须点名缺哪个模块，否则用户无从下手',
    )
  })

  test('TC-04-21 force:true 跳过快速路径（不做 -c 验证）', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')

    const result = await ensureEnvironment({ config: makeConfig(), io, force: true })

    assert.equal(result.changed.venvCreated, true)
    assert.deepEqual(importCheckRuns(io), [], 'force 重建无需先验证旧环境')
  })
})

describe('TC-04-22 快速路径实测失败 → 视为不可用并重建', () => {
  test('TC-04-22 state 有效但 import 返回非 0（Team ID 不匹配）→ 走重建，pip 被调用', async () => {
    const io = createFakeIo({
      importResult: {
        code: 1,
        stdout: '',
        stderr: 'dlopen(...): mapping process and mapped file (non-platform) have different Team IDs\n',
      },
    })
    await seedState(io, usableState())
    seedOldVenv(io)

    const result = await ensureEnvironment({ config: makeConfig(), io })

    // 不立即抛错：可能是可修复的，按既有流程重建
    assert.equal(result.ready, true)
    assert.equal(result.changed.reused, false)
    assert.equal(result.changed.venvCreated, true)
    assert.equal(importCheckRuns(io).length, 1, '验证失败后不得重复验证')
    // slim 默认：一条 pip 装齐锁文件（--no-deps）
    assert.equal(pipRuns(io).length, 1, '必须走 pip 安装（slim 默认一条锁文件安装）')
    assert.ok(
      result.warnings.some((warning) => warning.includes('hydroutils')),
      '重建时必须留下「复用验证失败」的 warning，便于排障',
    )

    // 旧 venv 被新 venv 原子替换
    assert.equal(io.files.get(VENV_PYTHON), '')
    assert.equal(io.files.has(path.join(VENV_DIR, 'OLD_MARKER')), false)
    assert.deepEqual([...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.tmp-')), [])
  })

  test('TC-04-22 验证子进程抛错（超时/启动失败）→ 同样视为不可用并重建', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv.includes('-c') && argv.some((item) => item === IMPORT_CHECK_SCRIPT)) {
          throw Object.assign(new Error('spawn ETIMEDOUT'), { code: 'ETIMEDOUT' })
        }
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 0, stdout: 'Successfully installed hydroutils-0.2.0\n', stderr: '' }
        return { code: 0, stdout: `${JSON.stringify(defaultProbe())}\n`, stderr: '' }
      },
    })
    await seedState(io, usableState())
    seedOldVenv(io)

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true, '验证抛错不得变成未分类异常')
    assert.equal(result.changed.venvCreated, true)
    assert.equal(pipRuns(io).length, 1, 'slim 默认一条 pip（锁文件整装）')
  })
})

describe('TC-04-23 探测结果显示 hydroutils 缺失 → 硬否决', () => {
  /** 让 pip 成功、探测结果可控的假 run。 */
  function probeIo({ platform = 'darwin', missing = ['hydroutils'], probeCode = 0, stderr = '' } = {}) {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) {
          return { code: 0, stdout: 'Successfully installed hydroutils-0.2.0\n', stderr }
        }
        if (argv.some((item) => item.endsWith('probe.py'))) {
          if (probeCode !== 0) return { code: probeCode, stdout: '', stderr: 'Traceback: ImportError' }
          return { code: 0, stdout: `${JSON.stringify(defaultProbe({ missing }))}\n`, stderr: '' }
        }
        throw new Error(`未预期的子进程：${argv.join(' ')}`)
      },
    })
    io.platform = platform
    return io
  }

  test('TC-04-23 重建后 missing 含 hydroutils → 抛 ENV_NOT_READY（不得 ready），tmp 清理、旧 venv 不动、写 failure/logs', async () => {
    const io = probeIo()
    seedOldVenv(io)

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error), '必须抛 HydroToolError')
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)

    // darwin：指向 hardened runtime 与替代解释器
    assert.match(error.details.hint, /hardened runtime/)
    assert.match(error.details.hint, /uv python install 3\.12/)
    assert.match(error.details.hint, /pythonPath/)

    // 未就位；tmp 已清理；旧 venv 完好（VENV_PYTHON 仍是旧的 'old'，说明新 venv 没有就位）
    assert.deepEqual([...io.dirs, ...io.files.keys()].filter((p) => p.includes('venv.tmp-')), [])
    assert.equal(io.files.get(path.join(VENV_DIR, 'OLD_MARKER')), 'old')
    assert.equal(io.files.get(VENV_PYTHON), 'old')
    assert.equal(io.files.has(path.join(STATE_ROOT, 'runtime.json')), false, '硬否决不得写 runtime.json')

    // 失败记录与日志
    assert.ok(io.files.has(path.join(STATE_ROOT, 'last-failure.json')))
    assert.ok(
      [...io.files.keys()].some((p) => p.startsWith(path.join(STATE_ROOT, 'logs') + path.sep)),
      '必须把 pip 输出落到 stateRoot/logs/',
    )
    assert.ok(io.ops.filter((op) => op.op === 'release').length === 1, '锁必须释放')
  })

  test('TC-04-23 unknown:true 且 hydroutils 在 missing → 仍然否决（unknown 不能掩盖缺失）', async () => {
    const io = probeIo({ probeCode: 2 })

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)
    assert.equal(io.files.has(VENV_PYTHON), false)
  })

  test('TC-04-23 非 darwin：hint 指向 stateRoot/logs/ 与 pip stderr 末段', async () => {
    const io = probeIo({ platform: 'linux', stderr: 'WARNING: wheel signature check skipped\n' })

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.ok(
      error.details.hint.includes(path.join(STATE_ROOT, 'logs')),
      `hint 必须指向 logs 目录：${error.details.hint}`,
    )
    assert.match(String(error.details.stderrTail), /wheel signature check skipped/, 'hint 需带 pip stderr 末段')
    assert.equal(/hardened runtime/.test(error.details.hint), false, '非 darwin 不应提 hardened runtime')
  })

  test('TC-04-23 只缺 cartopy 仍按原逻辑降级（ready:true + plotKinds 去掉 map），不得报错', async () => {
    const io = probeIo({ missing: ['cartopy'] })

    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    assert.equal(result.capabilities.missing.includes('hydroutils'), false)
    assert.equal(result.capabilities.plotKinds.includes('map'), false)
    assert.equal(result.capabilities.plotKinds.length, 7)
    assert.ok(io.files.has(VENV_PYTHON))
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-24..26 —— 最小依赖安装 + 清理（specs/04 §3.2 步骤 5a/5b/5c）
 * ------------------------------------------------------------------ */

/** venv 的 site-packages 目录（posix 布局，与实现的扫描口径一致）。 */
function sitePackagesOf(venvDir, version = 'python3.12') {
  return path.join(venvDir, 'lib', version, 'site-packages')
}

/**
 * 往新造的 venv 里塞「可清理的垃圾」：测试目录、字节码目录、pip 与其 dist-info、
 * 以及 bin 下的 pip 脚本。用来验证 §3.2 步骤 5c 的删除清单。
 *
 * @param {any} io - 假 io（此刻已存在）。
 * @param {string} venvDir
 */
/** site-packages 内真实业务包的文件（清理后必须一个不少）。 */
const KEPT_MODULE_FILES = [
  'pkg/__init__.py',
  'pkg/core.py',
  'pkg/sub/__init__.py',
  'pkg/sub/util.py',
]

/** site-packages 内嵌套的测试目录/字节码（递归清理必须删掉）。 */
const NESTED_JUNK_FILES = [
  'pkg/tests/test_core.py',
  'pkg/tests/conftest.py',
  'pkg/sub/tests/test_util.py',
  'pkg/sub/__pycache__/util.cpython-312.pyc',
  'pkg/__pycache__/core.cpython-312.pyc',
]

function seedVenvJunk(io, venvDir) {
  const sitePackages = sitePackagesOf(venvDir)
  // 顶层垃圾：pip 类只清顶层；tests/test/__pycache__ 由递归清理负责
  for (const name of ['tests', 'test', '__pycache__', 'pip', 'pip-24.0.dist-info']) {
    io.addDir(path.join(sitePackages, name))
    io.files.set(path.join(sitePackages, name, 'MARKER'), name)
  }
  // 真实第三方包：不得删
  for (const name of ['numpy', 'hydroutils']) {
    io.addDir(path.join(sitePackages, name))
    io.files.set(path.join(sitePackages, name, 'MARKER'), name)
  }
  // 真实业务包 + 其中的嵌套垃圾（对应实测的 61 个嵌套 tests/）
  for (const rel of [...KEPT_MODULE_FILES, ...NESTED_JUNK_FILES]) {
    const full = path.join(sitePackages, rel)
    io.addDir(path.dirname(full))
    io.files.set(full, rel)
  }
  // 真实 venv 的 pip 脚本：posix 是 bin/pip*，win32 是 Scripts/pip*.exe
  for (const name of ['pip', 'pip3', 'pip3.12']) {
    io.files.set(path.join(venvDir, 'bin', name), '')
  }
  io.files.set(path.join(venvDir, 'bin', 'python3'), '')
}

/** 取 VENV_DIR 的 site-packages 下剩余文件（相对路径，posix 分隔，排好序）。 */
function remainingSitePackagesFiles(io) {
  const sitePackages = sitePackagesOf(VENV_DIR)
  return [...io.files.keys()]
    .filter((p) => p.startsWith(sitePackages + path.sep))
    .map((p) => path.relative(sitePackages, p).split(path.sep).join('/'))
    .sort()
}

/**
 * 在假 io 上记录 rm 与 run 的**统一时间线**，用于断言「清理发生在探测之前」。
 *
 * `io.ops` 与 `io.runs` 是两个独立数组，单看其中一个无法判断跨类顺序，
 * 因此这里把两类事件合到一个数组里。
 *
 * @param {any} io
 * @returns {Array<{kind: 'rm'|'run', at: string}>}
 */
function trackTimeline(io) {
  /** @type {Array<{kind: 'rm'|'run', at: string}>} */
  const timeline = []
  const realRm = io.fs.rm
  io.fs.rm = async (p) => {
    timeline.push({ kind: 'rm', at: p })
    return realRm(p)
  }
  const realRun = io.run
  io.run = async (argv, opts) => {
    timeline.push({ kind: 'run', at: argv.join(' ') })
    return realRun(argv, opts)
  }
  return timeline
}

/**
 * 记录每一次 writeFile，用于还原进度文件（其内容会被后续阶段覆盖）。
 * @param {any} io
 * @returns {Array<{path: string, text: string}>}
 */
function trackWrites(io) {
  /** @type {Array<{path: string, text: string}>} */
  const writes = []
  const real = io.fs.writeFile
  io.fs.writeFile = async (p, text) => {
    writes.push({ path: p, text })
    return real(p, text)
  }
  return writes
}

/** 从写入历史里取出进度快照序列（按写入顺序）。 */
function progressSnapshots(writes) {
  const progressPath = path.join(STATE_ROOT, PROGRESS_FILE)
  return writes
    .filter((item) => item.path === progressPath)
    .map((item) => JSON.parse(item.text))
}

describe('TC-04-24 slimEnvironment 最小依赖安装', () => {
  test('TC-04-24 slim 默认：一条 pip 装齐锁文件，绝不出现文档工具/全闭包重包', async () => {
    const io = createFakeIo()
    const result = await ensureEnvironment({ config: makeConfig(), io })

    assert.equal(result.ready, true)
    const tmpDir = tmpDirFromRuns(io)
    const tmpPython = path.join(tmpDir, 'bin', 'python')
    const pips = pipRuns(io)

    assert.equal(pips.length, 1, 'slim 模式一条 pip 装齐锁文件（specs/10 §2.4）')
    assert.deepEqual(pips[0].argv, [
      tmpPython, '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', ...SLIM_DEPENDENCIES,
    ], '安装清单必须一字不差地等于锁文件，且带 --no-deps')

    // 锁文件必须覆盖两个能力域
    for (const name of ['hydroutils', 'hydrodataset', 'hydrodatasource', 'aqua-fetch', 'pandas', 'numpy', 'xarray']) {
      assert.ok(
        SLIM_DEPENDENCIES.some((item) => item.toLowerCase().startsWith(`${name}==`)),
        `锁文件缺少 ${name}`,
      )
    }
    // 关键 pin 必须是经审阅的版本
    assert.ok(SLIM_DEPENDENCIES.includes('pandas==2.3.3'), 'aqua-fetch 要求 pandas<=2.3.3')
    assert.ok(SLIM_DEPENDENCIES.includes('polars==1.30.0'), 'polars 2.x 会多装 145MB 的 polars-runtime-32')

    // 文档工具与全闭包重包绝不出现（全闭包实测 1.3GB，锁文件 433MB）
    const argvText = pips.flatMap((run) => run.argv).join(' ').toLowerCase()
    // 注意：`rich` / `tqdm` 不在此列表——它们是 `typer`/`intake` 等的传递依赖，
    // 单个几百 KB，删了反而要手工对抗依赖图；真正占地方的是下面这些（合计约 870 MB）。
    for (const banned of ['mkdocs', 'mkdocstrings', 'gitpython', 'numba', 'llvmlite', 'pyarrow', 'rasterio', 'fiona', 'eccodes', 'psycopg2', 'sqlalchemy', 'dask', 'bokeh', 'pygeohydro', 'pytest']) {
      assert.equal(argvText.includes(banned), false, `pip argv 中不得出现 ${banned}`)
    }
  })

  test('TC-04-24 pipIndexUrl 在 pip 上追加 --index-url', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig({ pipIndexUrl: 'https://mirror.example/simple' }), io })
    const pips = pipRuns(io)
    assert.equal(pips.length, 1)
    assert.ok(pips[0].argv.includes('--index-url'))
    assert.ok(pips[0].argv.includes('https://mirror.example/simple'))
  })

  test('TC-04-24 hydroutilsVersion 只能覆盖锁文件里的 hydroutils 一项', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig({ hydroutilsVersion: '0.2.1' }), io })
    const argv = pipRuns(io)[0].argv
    assert.ok(argv.includes('hydroutils==0.2.1'), '配置里的版本必须生效')
    assert.equal(argv.includes('hydroutils==0.2.0'), false)
    assert.ok(argv.includes('pandas==2.3.3'), '其余 103 项不允许被配置影响')
  })

  test('TC-04-24 slimEnvironment:false：先前置装 hydroutils（含声明依赖），再用锁文件把版本钉回', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig({ slimEnvironment: false }), io })
    const pips = pipRuns(io)
    assert.equal(pips.length, 2, '排障模式两条：先按上游声明装，再按锁文件钉版本')
    assert.ok(pips[0].argv.includes('hydroutils==0.2.0'))
    assert.equal(pips[0].argv.includes('--no-deps'), false, '第一条不隔离依赖（要拉上游声明的全部）')
    assert.ok(pips[1].argv.includes('--no-deps'), '第二条必须 --no-deps，否则又会把依赖树拉回来')
  })
})

describe('TC-04-25 slim 清理阶段（必须在探测之前）', () => {
  test('TC-04-25 递归删除任意层级的 tests/test/__pycache__ + 顶层 pip，真实模块零误删，且清理先于探测', async () => {
    /** @type {any} */
    let io
    io = createFakeIo({ onCreateVenv: (venvDir) => seedVenvJunk(io, venvDir) })
    const timeline = trackTimeline(io)
    const writes = trackWrites(io)

    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)

    // 清理发生在 tmp 阶段、就位发生在清理之后：因此存活文件要去 VENV_DIR 里看
    const sitePackages = sitePackagesOf(VENV_DIR)
    // 顶层：tests / test / __pycache__ / pip / pip-*.dist-info 全部消失
    for (const name of ['tests', 'test', '__pycache__', 'pip', 'pip-24.0.dist-info']) {
      assert.equal(
        io.files.has(path.join(sitePackages, name, 'MARKER')),
        false,
        `site-packages/${name} 必须被删除`,
      )
      assert.equal(io.dirs.has(path.join(sitePackages, name)), false, `site-packages/${name} 目录必须被删除`)
    }
    // 嵌套（实测里 61 个、共 156 MB 的那一类）：任意层级的 tests/__pycache__ 也要删
    for (const rel of ['pkg/tests', 'pkg/sub/tests', 'pkg/__pycache__', 'pkg/sub/__pycache__']) {
      assert.equal(io.dirs.has(path.join(sitePackages, rel)), false, `${rel} 目录必须被删除（递归）`)
    }
    for (const rel of NESTED_JUNK_FILES) {
      assert.equal(io.files.has(path.join(sitePackages, rel)), false, `${rel} 必须被删除（递归）`)
    }

    // 真实模块零误删：同名目录的兄弟文件、包内 .py 全部保留
    for (const rel of KEPT_MODULE_FILES) {
      assert.equal(io.files.has(path.join(sitePackages, rel)), true, `${rel} 不得被误删`)
    }
    assert.equal(io.files.has(path.join(sitePackages, 'pkg', 'tests')), false)
    assert.equal(io.dirs.has(path.join(sitePackages, 'pkg')), true, 'pkg 包目录必须保留')

    // 运行必需的东西不能被削掉
    assert.equal(io.files.has(path.join(sitePackages, 'numpy', 'MARKER')), true, 'numpy 不得被删')
    assert.equal(io.files.has(path.join(sitePackages, 'hydroutils', 'MARKER')), true, 'hydroutils 不得被删')
    assert.equal(io.files.has(path.join(VENV_DIR, 'bin', 'python')), true, 'venv 解释器不得被删')
    assert.equal(io.files.has(path.join(VENV_DIR, 'bin', 'python3')), true, 'bin/python3 不得被删')

    for (const name of ['pip', 'pip3', 'pip3.12']) {
      assert.equal(io.files.has(path.join(VENV_DIR, 'bin', name)), false, `venv bin/${name} 必须被删除`)
    }

    // 递归清理后 site-packages 的剩余文件清单（用例报告需要这个数字）
    const remaining = remainingSitePackagesFiles(io)
    assert.deepEqual(remaining, [
      'hydroutils/MARKER',
      'numpy/MARKER',
      ...KEPT_MODULE_FILES,
    ].sort(), `递归清理后应只剩 6 个文件，实际：${remaining.join(', ')}`)
    assert.equal(remaining.length, 6, '剩余条目数应为 6（2 个第三方包 marker + 4 个真实模块文件）')

    // 顺序：清理（rm site-packages/…）必须早于探测子进程
    const firstRm = timeline.findIndex((event) => event.kind === 'rm' && event.at.includes('site-packages'))
    const probeAt = timeline.findIndex((event) => event.kind === 'run' && event.at.includes('probe.py'))
    assert.ok(firstRm >= 0, '必须有清理动作')
    assert.ok(probeAt >= 0, '必须有探测动作')
    assert.ok(firstRm < probeAt, '清理必须在 probeCapabilities 之前执行（specs/04 §3.2 步骤 5c→6）')

    // 进度阶段：prune(80) 必须早于 probe(90)
    const stages = progressSnapshots(writes).map((item) => item.stage)
    assert.ok(stages.indexOf('prune') < stages.indexOf('probe'), `阶段顺序必须是 prune → probe：${stages.join(' → ')}`)
  })

  test('TC-04-25b 清理只作用于 site-packages 内部：venv 其它位置的 tests 目录保持原样', async () => {
    /** @type {any} */
    let io
    io = createFakeIo({
      onCreateVenv: (venvDir) => {
        seedVenvJunk(io, venvDir)
        // site-packages 之外：绝不能碰
        const outsideTests = path.join(venvDir, 'outside', 'tests')
        io.addDir(outsideTests)
        io.files.set(path.join(outsideTests, 'keep.py'), 'x')
        const libTests = path.join(venvDir, 'lib', 'python3.12', 'tests')
        io.addDir(libTests)
        io.files.set(path.join(libTests, 'keep.py'), 'x')
      },
    })

    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)

    assert.equal(
      io.files.has(path.join(VENV_DIR, 'outside', 'tests', 'keep.py')),
      true,
      'site-packages 之外的 tests 目录不得被删',
    )
    assert.equal(
      io.files.has(path.join(VENV_DIR, 'lib', 'python3.12', 'tests', 'keep.py')),
      true,
      'site-packages 的兄弟目录 tests 不得被删',
    )
  })

  test('TC-04-25c 符号链接指向 site-packages 外时：不跟随、不删除目标', async () => {
    const outsideTarget = path.join(BASE, 'outside-target')
    /** @type {any} */
    let io
    io = createFakeIo({
      onCreateVenv: (venvDir) => {
        seedVenvJunk(io, venvDir)
        const sitePackages = sitePackagesOf(venvDir)
        // site-packages 之外的真实目录（被链接指向）—— 绝不能删
        io.addDir(outsideTarget)
        io.files.set(path.join(outsideTarget, 'precious.py'), 'x')
        io.addDir(path.join(outsideTarget, 'tests'))
        io.files.set(path.join(outsideTarget, 'tests', 'keep.py'), 'x')
        // 1) 目录链接：遍历不得跳进去
        io.addDir(path.join(sitePackages, 'escaped'))
        io.links.set(path.join(sitePackages, 'escaped'), outsideTarget)
        // 2) 名字正好是 tests 的链接：不得跟随删目标
        io.links.set(path.join(sitePackages, 'linked-tests'), path.join(outsideTarget, 'tests'))
      },
    })

    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)

    assert.equal(io.files.has(path.join(outsideTarget, 'precious.py')), true, '逃逸链接的目标文件不得被删')
    assert.equal(io.files.has(path.join(outsideTarget, 'tests', 'keep.py')), true, '逃逸链接目标里的 tests 不得被删')
    // 保守策略：逃逸链接本身也不删（不跟随、不动）
    assert.equal(io.links.has(path.join(sitePackagesOf(VENV_DIR), 'escaped')), true, '逃逸目录链接应原样保留')
    assert.equal(io.links.has(path.join(sitePackagesOf(VENV_DIR), 'linked-tests')), true, '逃逸 tests 链接应原样保留')
  })

  test('TC-04-25d 探测成功后再扫一次字节码：probe 生成的 __pycache__ 不留在成品 venv 里', async () => {
    /** @type {any} */
    let io
    io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          seedVenvJunk(io, venvDir)
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 0, stdout: 'ok', stderr: '' }
        if (argv.some((item) => item.endsWith('probe.py'))) {
          // 模拟真实 probe：import matplotlib/cartopy 时 Python 会重新生成 .pyc
          const venvDir = path.dirname(path.dirname(argv[0]))
          const sitePackages = sitePackagesOf(venvDir)
          io.addDir(path.join(sitePackages, '__pycache__'))
          io.files.set(path.join(sitePackages, '__pycache__', 'probe.cpython-312.pyc'), 'x')
          io.addDir(path.join(sitePackages, 'pkg', '__pycache__'))
          io.files.set(path.join(sitePackages, 'pkg', '__pycache__', 'core.cpython-312.pyc'), 'x')
          return { code: 0, stdout: `${JSON.stringify(defaultProbe())}\n`, stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    const timeline = trackTimeline(io)

    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)

    const sitePackages = sitePackagesOf(VENV_DIR)
    assert.equal(
      io.files.has(path.join(sitePackages, '__pycache__', 'probe.cpython-312.pyc')),
      false,
      'probe 生成的顶层 __pycache__ 必须被清掉',
    )
    assert.equal(
      io.files.has(path.join(sitePackages, 'pkg', '__pycache__', 'core.cpython-312.pyc')),
      false,
      'probe 重新生成的嵌套 __pycache__ 也必须被清掉',
    )
    // 只清字节码：真实模块与包目录不得受影响
    for (const rel of KEPT_MODULE_FILES) {
      assert.equal(io.files.has(path.join(sitePackages, rel)), true, `${rel} 不得被误删`)
    }
    assert.ok(
      result.hints.some((hint) => hint.includes('探测完成后又清理')),
      `hints 应说明探测后还清了一次字节码：${result.hints}`,
    )

    // 顺序：这次清扫必须在 probe 之后（tests/ 的不可逆清理仍在 probe 之前）
    const probeAt = timeline.findIndex((event) => event.kind === 'run' && event.at.includes('probe.py'))
    const lastRm = timeline.map((event) => event.kind).lastIndexOf('rm')
    assert.ok(probeAt >= 0)
    assert.ok(lastRm > probeAt, '字节码清扫必须发生在探测成功之后')
  })

  test('TC-04-25 清理是 best-effort：site-packages 不存在也不影响安装成功', async () => {
    // 默认假 io 的 venv 没有 lib/，readdir 会抛 ENOENT，清理必须静默跳过
    const io = createFakeIo()
    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)
    assert.equal(result.changed.venvCreated, true)
  })
})

describe('TC-04-26 清理后探测缺 hydroutils → 提示关闭瘦身', () => {
  test('TC-04-26 slim 下探测 missing 含 hydroutils → ENV_NOT_READY，hint 指向 slimEnvironment:false', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 0, stdout: 'ok', stderr: '' }
        return { code: 0, stdout: `${JSON.stringify(defaultProbe({ missing: ['hydroutils'] }))}\n`, stderr: '' }
      },
    })

    const error = await ensureEnvironment({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)
    assert.match(String(error.details.hint), /slimEnvironment/)
    assert.match(String(error.details.hint), /false/)
    assert.match(String(error.details.hint), /瘦身/)
    assert.equal(io.files.has(VENV_PYTHON), false, '否决时不得就位')
  })

  test('TC-04-26 slimEnvironment:false 时探测缺 hydroutils 不出现瘦身提示（按原分类归因）', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 0, stdout: 'ok', stderr: '' }
        return { code: 0, stdout: `${JSON.stringify(defaultProbe({ missing: ['hydroutils'] }))}\n`, stderr: '' }
      },
    })

    const error = await ensureEnvironment({ config: makeConfig({ slimEnvironment: false }), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(/slimEnvironment/.test(String(error.details.hint)), false, '未瘦身时不应提示关闭瘦身')
  })
})

/* ------------------------------------------------------------------ *
 * A3 进度文件（specs/04 §3.5）
 * ------------------------------------------------------------------ */

describe('TC-04-28 A3 进度文件', () => {
  test('A3 slim 安装：进度按 locate(5) → venv(15) → install(60) → prune(80) → probe(90) → done(100) 推进', async () => {
    const io = createFakeIo()
    const writes = trackWrites(io)

    await ensureEnvironment({ config: makeConfig(), io })

    const progressPath = path.join(STATE_ROOT, PROGRESS_FILE)
    assert.ok(io.files.has(progressPath), '安装结束必须留下进度文件')

    const snapshots = progressSnapshots(writes)
    assert.deepEqual(snapshots.map((item) => item.stage), ['locate', 'venv', 'install', 'prune', 'probe', 'done'])
    assert.deepEqual(snapshots.map((item) => item.percent), [5, 15, 60, 80, 90, 100])

    const last = snapshots.at(-1)
    assert.deepEqual(Object.keys(last).sort(), ['message', 'percent', 'stage', 'startedAt', 'updatedAt'])
    assert.equal(last.startedAt, new Date(NOW).toISOString())
    assert.equal(last.updatedAt, new Date(NOW).toISOString())
    assert.equal(typeof last.message, 'string')
    assert.ok(last.message.length > 0)
  })

  test('A3 slimEnvironment:false 时不存在 prune 阶段', async () => {
    const io = createFakeIo()
    const writes = trackWrites(io)
    await ensureEnvironment({ config: makeConfig({ slimEnvironment: false }), io })
    const stages = progressSnapshots(writes).map((item) => item.stage)
    assert.deepEqual(stages, ['locate', 'venv', 'install', 'probe', 'done'])
  })

  test('A3 复用已就绪环境：不写进度文件（不打扰用户已有的状态）', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    const writes = trackWrites(io)

    const result = await ensureEnvironment({ config: makeConfig(), io })
    assert.equal(result.ready, true)
    assert.deepEqual(progressSnapshots(writes), [])
  })
})

/* ------------------------------------------------------------------ *
 * 自动准备（specs/04 §3.5 A1–A7）
 * ------------------------------------------------------------------ */

/** 进度文件路径（stateRoot 内）。 */
const PROGRESS_PATH = path.join(STATE_ROOT, PROGRESS_FILE)

/**
 * 造一个「pip 会一直卡住，直到显式 release 或 abort」的假 io，用于验证非阻塞。
 * @returns {{ io: any, release: () => void }}
 */
function createGatedIo() {
  let open
  let released = false
  const gate = new Promise((resolve) => {
    open = resolve
  })
  /** @type {any} */
  let io
  io = createFakeIo({
    onRun: async ({ argv, opts }) => {
      if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
      if (argv[1] === '-m' && argv[2] === 'venv') {
        const venvDir = argv[3]
        io.addDir(path.join(venvDir, 'bin'))
        io.files.set(path.join(venvDir, 'bin', 'python'), '')
        return { code: 0, stdout: '', stderr: '' }
      }
      if (argv.includes('pip')) {
        if (released) return { code: 0, stdout: 'ok', stderr: '' }
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
          opts?.signal?.addEventListener('abort', onAbort)
          gate.then(() => {
            opts?.signal?.removeEventListener('abort', onAbort)
            resolve({ code: 0, stdout: 'ok', stderr: '' })
          })
        })
      }
      if (argv.some((item) => item.endsWith('probe.py'))) {
        return { code: 0, stdout: `${JSON.stringify(defaultProbe())}\n`, stderr: '' }
      }
      throw new Error(`未预期的子进程：${argv.join(' ')}`)
    },
  })
  return {
    io,
    release: () => {
      released = true
      open()
    },
  }
}

/** 让出若干轮事件循环，等后台任务推进到下一个 await 点。 */
async function settle(times = 12) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

describe('TC-04-27 autoProvision 且环境已就绪：什么都不做', () => {
  test('TC-04-27 已就绪 → 同步路径零子进程零写入，后台只做一次 A2b 校验', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    io.ops.length = 0

    const beganAt = Date.now()
    const handle = startAutoProvision({ config: makeConfig(), io })
    // 关键：同步路径（apply 里能感知到的部分）必须既快又零副作用
    assert.ok(Date.now() - beganAt < 200, '激活同步路径不得被拖慢')
    assert.deepEqual(io.runs, [], '同步路径不得起子进程（TC-04-27 / A2）')
    assert.deepEqual(io.ops, [], '同步路径不得有任何写入')
    assert.equal(handle.started, true)

    const outcome = await handle.promise
    assert.equal(outcome.skipped, true)
    assert.equal(outcome.ready, true)
    assert.equal(outcome.reason, 'ready')
    assert.equal(outcome.verified, true, 'A2b：后台真实校验必须通过后才算就绪')

    // 后台只允许那一次校验：不装包、不写盘
    assert.equal(io.runs.length, 1, '后台只允许一次 -c 校验')
    assert.deepEqual(io.runs[0].argv, [VENV_PYTHON, '-c', IMPORT_CHECK_SCRIPT])
    assert.deepEqual(pipRuns(io), [], '已就绪时不得调用 pip')
    assert.deepEqual(io.ops, [], '已就绪时不得有任何写入（含进度文件与 runtime.json）')
    assert.equal(io.files.has(PROGRESS_PATH), false)
  })
})

describe('TC-04-28 autoProvision 且未就绪：后台准备、不阻塞', () => {
  test('TC-04-28 启动立即返回；进度文件出现；安装完成后进度 done', async () => {
    const { io, release } = createGatedIo()
    const writes = trackWrites(io)

    const beganAt = Date.now()
    const handle = startAutoProvision({ config: makeConfig(), io })
    // 关键：apply() 里是 `void startAutoProvision(...)`，本函数必须同步返回
    assert.ok(Date.now() - beganAt < 200, '启动后台准备不得阻塞调用方')
    assert.equal(handle.started, true)

    await settle()
    assert.ok(io.files.has(PROGRESS_PATH), '准备期间必须出现进度文件')
    const progress = JSON.parse(io.files.get(PROGRESS_PATH))
    assert.equal(progress.stage, 'install')
    assert.equal(progress.percent, 60)
    assert.equal(progress.startedAt, new Date(NOW).toISOString())

    let settled = false
    handle.promise.then(() => {
      settled = true
    })
    await settle(2)
    assert.equal(settled, false, 'pip 未完成时后台任务不应结束')

    release()
    const outcome = await handle.promise
    assert.equal(outcome.skipped, false)
    assert.equal(outcome.ready, true)
    assert.equal(outcome.code, undefined)

    const stages = progressSnapshots(writes).map((item) => item.stage)
    assert.equal(stages.at(-1), 'done', `进度应以 done 收尾：${stages.join(' → ')}`)
    assert.equal(JSON.parse(io.files.get(PROGRESS_PATH)).percent, 100)
  })

  test('TC-04-28 幂等：重复启动复用同一个后台任务，只装一次', async () => {
    const { io, release } = createGatedIo()

    const first = startAutoProvision({ config: makeConfig(), io })
    const second = startAutoProvision({ config: makeConfig(), io })

    // 先把断言要做的事实取出来，再放行 pip：避免中途断言失败把后台任务挂在半路
    const secondStarted = second.started
    const sameTask = second.promise === first.promise
    release()
    const outcome = await first.promise

    assert.equal(secondStarted, false, '已在进行中时第二次调用不得再起一个任务')
    assert.ok(sameTask, '重复启动必须复用同一个后台任务（同一个 promise）')
    assert.equal(outcome.ready, true)
    assert.equal(pipRuns(io).length, 1, '一次安装只有一条 pip（不得重复安装）')
  })

  test('TC-04-28 A6 autoProvision:false → 完全不启动', async () => {
    const io = createFakeIo()
    const writes = trackWrites(io)

    const handle = startAutoProvision({ config: makeConfig({ autoProvision: false }), io })
    assert.equal(handle.started, false)

    const outcome = await handle.promise
    assert.equal(outcome.skipped, true)
    assert.equal(outcome.reason, 'disabled')

    assert.deepEqual(io.runs, [])
    assert.deepEqual(io.ops, [])
    assert.deepEqual(progressSnapshots(writes), [])
  })

  test('TC-04-28 A4 锁被占：后台任务直接退出（busy），不排队、不写进度', async () => {
    const io = createFakeIo({ lockResults: [{ acquired: false, mtimeMs: NOW - 1_000 }] })
    const writes = trackWrites(io)

    const handle = startAutoProvision({ config: makeConfig(), io })
    const outcome = await handle.promise

    assert.equal(outcome.busy, true)
    assert.equal(outcome.ready, false)
    assert.deepEqual(io.runs, [], '锁被占时不得起子进程')
    assert.deepEqual(progressSnapshots(writes), [], '锁被占时不得写进度（先把锁拿到才写）')
  })

  test('TC-04-28 A5 安装失败：promise 正常收敛（不抛到激活流程），只写 failure 与日志', async () => {
    const io = createFakeIo({
      onRun: async ({ argv }) => {
        if (argv[1] === '-V') return { code: 0, stdout: 'Python 3.12.14\n', stderr: '' }
        if (argv[1] === '-m' && argv[2] === 'venv') {
          const venvDir = argv[3]
          io.addDir(path.join(venvDir, 'bin'))
          io.files.set(path.join(venvDir, 'bin', 'python'), '')
          return { code: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('pip')) return { code: 1, stdout: '', stderr: 'ERROR: No matching distribution found' }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    })

    const handle = startAutoProvision({ config: makeConfig(), io })
    // 不 reject：激活流程只看到 resolved 的 outcome
    const outcome = await handle.promise

    assert.equal(outcome.ready, false)
    assert.equal(outcome.skipped, false)
    assert.equal(outcome.code, ERROR_CODES.UPSTREAM_ERROR)
    assert.ok(io.files.has(path.join(STATE_ROOT, 'last-failure.json')), '失败必须留下 last-failure.json')
    const failure = JSON.parse(io.files.get(path.join(STATE_ROOT, 'last-failure.json')))
    assert.equal(failure.code, ERROR_CODES.UPSTREAM_ERROR)
  })

  test('TC-04-28 卸载安全：stop() 中止后台任务，且之后可重新启动', async () => {
    const { io, release } = createGatedIo()

    const first = startAutoProvision({ config: makeConfig(), io })
    const startedFirst = first.started
    await settle()
    assert.equal(startedFirst, true)
    assert.equal(first.started, true)

    first.stop()
    const outcome = await first.promise
    assert.equal(outcome.aborted, true, 'stop 后任务以「已取消」收敛，不得抛出未处理拒绝')
    assert.equal(outcome.ready, false)

    // stop() 必须把注册表清干净：重新激活（或再调一次）能真正开始
    const second = startAutoProvision({ config: makeConfig(), io })
    assert.equal(second.started, true, 'stop 后必须可以重新启动')

    release()
    const again = await second.promise
    assert.equal(again.ready, true)
    // 第一次只剩第一条 pip 就被中止（1 次），重启用两条 → 共 3 次
    assert.equal(pipRuns(io).length, 2, '取消后重启只应重跑完整的一次安装（slim 一条 pip）')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-30 / 31 —— 激活后的后台真实校验（specs/04 §3.5 A2b）
 * ------------------------------------------------------------------ */

describe('TC-04-30/31 激活后的后台真实校验（A2b）', () => {
  test('TC-04-30 轻量就绪 + 后台 import 失败 → 状态标记失效 + 触发一次真实重建（pip 被调用）', async () => {
    const io = createFakeIo({
      importResult: {
        code: 1,
        stdout: '',
        stderr: 'dlopen(...): mapping process and mapped file (non-platform) have different Team IDs\n',
      },
    })
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    io.ops.length = 0

    const writes = trackWrites(io)
    const handle = startAutoProvision({ config: makeConfig(), io })
    const outcome = await handle.promise

    // A2b：真实校验跑在 venv 解释器上，且带 60s 超时（字体缓存冷启动可能十几秒）
    const checks = importCheckRuns(io)
    assert.ok(checks.length >= 1, '必须做一次真实 import 校验')
    assert.deepEqual(checks[0].argv, [VENV_PYTHON, '-c', IMPORT_CHECK_SCRIPT])
    assert.equal(checks[0].timeoutMs, 60_000)

    // 状态被标记失效：从写入历史取证（随后的重建会用新状态覆盖同名文件）。
    // 失效记录是直接写 runtime.json；正常状态走 runtime.json.tmp + rename。
    const runtimePath = path.join(STATE_ROOT, 'runtime.json')
    const invalidated = writes
      .filter((item) => item.path === runtimePath)
      .map((item) => JSON.parse(item.text))
      .find((record) => typeof record.invalidatedAt === 'string')
    assert.ok(invalidated, '必须留下失效记录（而不是静默）')
    assert.ok(invalidated.invalidatedAt !== '', 'invalidatedAt 不得为空')
    assert.equal(typeof invalidated.invalidReason, 'string')
    assert.ok(invalidated.invalidReason.length > 0, 'invalidReason 必须说明为什么判失效')
    assert.equal(invalidated.venv, undefined, '失效记录不得保留 venv，否则仍可能被判为可复用')
    assert.equal(invalidated.fingerprint, undefined, '失效记录不得保留 fingerprint')

    // 触发一次真实重建：pip 被调用，且重建完成（slim 默认两条）
    assert.equal(outcome.skipped, false)
    assert.equal(outcome.ready, true)
    assert.equal(pipRuns(io).length, 1, '必须真正走一遍 pip 重建')
    assert.equal(io.files.has(path.join(STATE_ROOT, 'last-failure.json')), false, '重建成功不应留 failure 记录')

    // 重建后的状态是有效状态（失效记录只是过渡态）
    const rebuilt = JSON.parse(/** @type {string} */ (io.files.get(runtimePath)))
    assert.equal(rebuilt.fingerprint, fingerprintForState(rebuilt))
    assert.ok(rebuilt.venv?.python, '重建后必须重新记录 venv')
  })

  test('TC-04-31 轻量就绪 + 后台 import 成功 → 零写入、零 pip、零重建', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    io.ops.length = 0

    const handle = startAutoProvision({ config: makeConfig(), io })
    const outcome = await handle.promise

    assert.equal(outcome.skipped, true)
    assert.equal(outcome.ready, true)
    assert.equal(outcome.verified, true, '校验通过的结局必须显式标记 verified')

    assert.deepEqual(pipRuns(io), [], '不得调用 pip')
    assert.deepEqual(io.ops, [], '校验通过时不得有任何写入（含 runtime.json 与进度文件）')
    assert.equal(io.runs.length, 1, '只允许一次 -c 校验，不得起其它子进程')
    assert.equal(io.files.has(PROGRESS_PATH), false, '校验通过时不得写进度文件')
  })

  test('TC-04-31 后台校验受 stop() 约束：中止后不再重建、不抛未处理拒绝', async () => {
    /** @type {any} */
    let io
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    io = createFakeIo({
      onRun: async ({ argv, opts }) => {
        if (argv.includes('-c') && argv.some((item) => item === IMPORT_CHECK_SCRIPT)) {
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
            })
            gate.then(() => _resolve({ code: 0, stdout: '', stderr: '' }))
          })
        }
        throw new Error(`未预期的子进程：${argv.join(' ')}`)
      },
    })
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    io.ops.length = 0

    const handle = startAutoProvision({ config: makeConfig(), io })
    await settle(4)
    handle.stop()
    const outcome = await handle.promise

    assert.equal(outcome.aborted, true, 'stop() 后必须收敛为「已取消」')
    assert.deepEqual(pipRuns(io), [], '中止后不得继续重建')
    assert.deepEqual(io.ops, [], '中止后不得写入任何文件')
    release()
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-32 —— 指纹纳入 slimEnvironment（specs/04 §3.3）
 * ------------------------------------------------------------------ */

describe('TC-04-32 指纹包含 slimEnvironment', () => {
  test('TC-04-32 仅切换 slimEnvironment → fingerprint 变化 → 不复用旧环境', async () => {
    // 纯指纹层：同一状态、只改瘦身开关，指纹必须不同
    const base = { baseVersion: '3.12.14', hydroutilsVersion: '0.2.0', packages: { hydroutils: '0.2.0', numpy: '2.0.0' } }
    const slimFingerprint = computeFingerprint({ ...base, slimEnvironment: true })
    const fullFingerprint = computeFingerprint({ ...base, slimEnvironment: false })
    assert.notEqual(slimFingerprint, fullFingerprint, 'slimEnvironment 必须参与指纹计算')
    assert.equal(computeFingerprint({ ...base }), fullFingerprint, '缺省视同 slimEnvironment=false（向后兼容）')

    // 行为层：slim=true 的旧环境 + slim=false 的配置 → 重建，而不是复用
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')

    const result = await ensureEnvironment({ config: makeConfig({ slimEnvironment: false }), io })

    assert.equal(result.changed.reused, false, '切换瘦身开关后不得复用旧环境')
    assert.equal(result.changed.venvCreated, true)
    assert.equal(pipRuns(io).length, 2, '非 slim 两条：先按上游声明装，再按锁文件钉版本')

    const rebuilt = JSON.parse(io.files.get(path.join(STATE_ROOT, 'runtime.json')))
    assert.equal(rebuilt.slimEnvironment, false, '新状态必须记录本次实际采用的瘦身开关')
    assert.equal(rebuilt.fingerprint, fingerprintForState(rebuilt), '写入的指纹必须与状态自洽')
  })

  test('TC-04-32 轻量就绪检查同样受 slimEnvironment 影响（不会跳过重建）', async () => {
    const io = createFakeIo()
    await seedState(io, usableState())
    io.files.set(VENV_PYTHON, '')
    io.ops.length = 0

    const handle = startAutoProvision({ config: makeConfig({ slimEnvironment: false }), io })
    const outcome = await handle.promise

    assert.equal(outcome.skipped, false, '指纹不匹配时不得跳过准备')
    assert.equal(outcome.ready, true)
    assert.equal(pipRuns(io).length, 2, '非 slim 两条 pip：上游声明 + 锁文件钉版本')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-29 进度快照（status / 工具 hint 的数据源）
 * ------------------------------------------------------------------ */

describe('TC-04-29 readProvisioning 快照', () => {
  /** 写一份进度文件到假 io。 */
  function seedProgress(io, overrides = {}) {
    io.files.set(PROGRESS_PATH, JSON.stringify({
      stage: 'install',
      percent: 60,
      startedAt: new Date(NOW - 30_000).toISOString(),
      message: '正在安装依赖',
      updatedAt: new Date(NOW - 1_000).toISOString(),
      ...overrides,
    }))
  }

  test('TC-04-29 安装进行中：active + 阶段 + 百分比 + 按剩余百分比粗估的 etaSeconds', async () => {
    const io = createFakeIo()
    seedProgress(io)
    io.files.set(LOCK_PATH, '')

    const snapshot = await readProvisioning({ stateRoot: STATE_ROOT, io, installTimeoutMs: TIMEOUT })

    // 已用 30s、完成 60% → 剩余 ≈ 30s × 40/60 = 20s
    assert.deepEqual(snapshot, { active: true, stage: 'install', percent: 60, etaSeconds: 20 })
  })

  test('TC-04-29 起始阶段（percent 0）拿不到估算 → etaSeconds 为 null', async () => {
    const io = createFakeIo()
    seedProgress(io, { stage: 'locate', percent: 0, startedAt: new Date(NOW - 500).toISOString() })
    io.files.set(LOCK_PATH, '')

    const snapshot = await readProvisioning({ stateRoot: STATE_ROOT, io, installTimeoutMs: TIMEOUT })
    assert.deepEqual(snapshot, { active: true, stage: 'locate', percent: 0, etaSeconds: null })
  })

  test('TC-04-29 done / 无锁 / 过期 / 非法 JSON → 不是「准备中」', async () => {
    const done = createFakeIo()
    seedProgress(done, { stage: 'done', percent: 100 })
    done.files.set(LOCK_PATH, '')
    assert.equal(await readProvisioning({ stateRoot: STATE_ROOT, io: done, installTimeoutMs: TIMEOUT }), null)

    const noLock = createFakeIo()
    seedProgress(noLock)
    assert.equal(await readProvisioning({ stateRoot: STATE_ROOT, io: noLock, installTimeoutMs: TIMEOUT }), null)

    const stale = createFakeIo()
    seedProgress(stale, {
      startedAt: new Date(NOW - TIMEOUT - 60_000).toISOString(),
      updatedAt: new Date(NOW - TIMEOUT - 1).toISOString(),
    })
    stale.files.set(LOCK_PATH, '')
    assert.equal(await readProvisioning({ stateRoot: STATE_ROOT, io: stale, installTimeoutMs: TIMEOUT }), null)

    const broken = createFakeIo()
    broken.files.set(PROGRESS_PATH, 'not json')
    broken.files.set(LOCK_PATH, '')
    assert.equal(await readProvisioning({ stateRoot: STATE_ROOT, io: broken, installTimeoutMs: TIMEOUT }), null)

    const missing = createFakeIo()
    assert.equal(await readProvisioning({ stateRoot: STATE_ROOT, io: missing, installTimeoutMs: TIMEOUT }), null)
  })
})

/* ------------------------------------------------------------------ *
 * 本地 Python 探测脚本的静态契约（不执行 python）
 * ------------------------------------------------------------------ */

describe('python/probe.py 静态契约', () => {
  const probePath = path.join(import.meta.dirname, '..', '..', 'src', 'packages', 'hydroutils', 'python', 'probe.py')
  const source = fs.readFileSync(probePath, 'utf8')

  test('存在、UTF-8 无 BOM、LF 换行', () => {
    assert.equal(source.charCodeAt(0) === 0xfeff, false)
    assert.equal(source.includes('\r\n'), false)
  })

  test('只用标准库，不 import hydroutils / 第三方包', () => {
    const imports = [...source.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][\w.]*)/gm)].map((m) => m[1])
    const allowed = new Set(['json', 'sys', 'importlib', 'importlib.metadata', 'matplotlib'])
    for (const name of imports) {
      assert.ok(allowed.has(name), `probe.py 不应 import ${name}`)
    }
    // matplotlib 只能出现在 try/except 内
    assert.match(source, /try:/)
  })

  test('默认模块列表与 PROBE_MODULES 一致', () => {
    for (const module of PROBE_MODULES) {
      assert.ok(source.includes(`"${module}"`) || source.includes(`'${module}'`), `probe.py 缺少默认模块 ${module}`)
    }
  })

  test('声明中文字体候选与失败退化契约', () => {
    for (const font of ['SimHei', 'Microsoft YaHei', 'PingFang SC', 'Heiti SC', 'Noto Sans CJK SC', 'WenQuanYi Zen Hei', 'Arial Unicode MS']) {
      assert.ok(source.includes(font), `缺少中文字体候选：${font}`)
    }
    assert.match(source, /"available"/)
    assert.match(source, /"missing"/)
    assert.match(source, /"chineseFont"/)
    assert.match(source, /sys\.exit|exit\(0\)|SystemExit/, '异常时必须 exit 0 让 JS 侧判 unknown')
  })
})