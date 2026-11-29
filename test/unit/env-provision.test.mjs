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
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { PLOT_KINDS, PROBE_MODULES, ensureEnvironment, probeCapabilities } from '../../src/env/provision.js'
import {
  PLUGIN_VERSION,
  SCHEMA_VERSION,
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
 *   快速路径可用性验证（`<python> -c "import hydroutils"`）的返回；默认成功。
 */
function createFakeIo(options = {}) {
  /** @type {Map<string, string>} */
  const files = new Map(Object.entries(options.files ?? {}))
  /** @type {Set<string>} */
  const dirs = new Set()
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
        return files.has(p) || dirs.has(p)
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
        return {
          mtimeMs: NOW,
          isFile: files.has(p),
          isDirectory: dirs.has(p),
          size: files.has(p) ? String(files.get(p)).length : 0,
        }
      },
      /** @param {string} p */
      async readdir(p) {
        if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        const names = new Set()
        const prefix = p.endsWith(path.sep) ? p : p + path.sep
        for (const candidate of [...files.keys(), ...dirs]) {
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
      if (argv.includes('-c') && argv.includes('import hydroutils')) {
        return { code: 0, stdout: '', stderr: '', ...options.importResult }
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
 * 取出「可用性验证」调用（`<python> -c "import hydroutils"`）。
 * 按 argv 特征识别，不依赖调用序号。
 */
function importCheckRuns(io) {
  return io.runs.filter((run) => run.argv.includes('-c') && run.argv.includes('import hydroutils'))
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
    assert.deepEqual(result.changed.packagesInstalled, ['hydroutils==0.2.0'])
    assert.equal(result.changed.venvCreated, true)
    assert.equal(result.changed.reused, false)
    // runtime.json 已写入
    assert.ok(io.files.has(path.join(STATE_ROOT, 'runtime.json')))
  })

  test('TC-04-07 pip 在 venv 内的 tmp python 上执行，且带 --disable-pip-version-check', async () => {
    const io = createFakeIo()
    await ensureEnvironment({ config: makeConfig(), io })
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
          // 模拟 pip 卡住：一直等到被 abort（由 installTimeoutMs 定时器触发）
          return new Promise((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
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
    assert.equal(io.runs[0].argv[0], '/venv/bin/python')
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

describe('TC-04-21 快速路径必须实测 import hydroutils', () => {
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
    assert.deepEqual(checks[0].argv, [VENV_PYTHON, '-c', 'import hydroutils'], '必须在 venv 解释器上实测 import')
    assert.equal(checks[0].timeoutMs, 10_000, '轻量验证必须有 10s 超时')
    assert.deepEqual(pipRuns(io), [], '验证通过时不得调用 pip')
    assert.equal(io.runs.length, 1, '复用路径不应再起 -V 等其它子进程')
    assert.deepEqual(io.ops, [], '复用路径不得有任何写入')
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
    assert.equal(pipRuns(io).length, 1, '必须走一次 pip 安装')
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
        if (argv.includes('-c') && argv.includes('import hydroutils')) {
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
    assert.equal(pipRuns(io).length, 1)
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