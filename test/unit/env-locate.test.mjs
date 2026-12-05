// @ts-check
/**
 * env/locate.js 单元测试（specs/04 §3.1 · TC-04-01..05 / §3.1.1 · TC-04-17..20）。
 *
 * 零依赖 + 注入 io：不执行任何真实解释器，`run` 由下面的假实现按 argv 应答；
 * 独立解释器扫描位（uv/pyenv/conda/brew）也全部是假 io 的路径桩——**不真读
 * `~/.local`、不起任何进程**。
 */

import { test, describe } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'

import { candidateInterpreters, discoverBundledRuntimes, discoverStandaloneInterpreters, locateBasePython, parsePythonVersion } from '../../src/env/locate.js'
import { ERROR_CODES, isHydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 假 io
 * ------------------------------------------------------------------ */

const DSH_HOME = path.join(path.sep, 'Users', 'tester', '.dsh')

/**
 * @param {object} [options]
 * @param {Record<string, string>} [options.files] - 存在的文件 → 内容。
 * @param {Record<string, string[]>} [options.dirs] - 目录 → 子项名。
 * @param {Record<string, string>} [options.versions] - 解释器路径 → `-V` 的 stdout。
 * @param {Record<string, number>} [options.exitCodes] - 解释器路径 → 退出码（缺省 0）。
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {string|null} [options.home] - 注入的 `HOME`；null 表示不提供（模拟无 HOME 环境）。
 */
function createFakeIo({ files = {}, dirs = {}, versions = {}, exitCodes = {}, platform = 'darwin', arch = 'arm64', home = null } = {}) {
  /** @type {Set<string>} */
  const fileSet = new Set(Object.keys(files))
  /** @type {Map<string, string[]>} */
  const dirMap = new Map(Object.entries(dirs))
  /** @type {{ argv: string[] }[]} */
  const runs = []
  /** @type {string[]} 所有被 readdir 的目录。 */
  const readdirs = []

  return {
    runs,
    readdirs,
    platform,
    arch,
    env: home === null ? { DSH_HOME } : { DSH_HOME, HOME: home },
    now: () => 1_700_000_000_000,
    logger: { info() {}, warn() {}, debug() {} },
    fs: {
      /** @param {string} p */
      async exists(p) {
        return fileSet.has(p) || dirMap.has(p)
      },
      /** @param {string} p */
      async readFile(p) {
        if (!fileSet.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        return /** @type {string} */ (files[p])
      },
      /** @param {string} _p */
      async writeFile(_p) {
        throw new Error('locate 不得写文件')
      },
      /** @param {string} _p */
      async mkdir(_p) {
        throw new Error('locate 不得建目录')
      },
      /** @param {string} _p */
      async rm(_p) {
        throw new Error('locate 不得删文件')
      },
      /** @param {string} _from @param {string} _to */
      async rename(_from, _to) {
        throw new Error('locate 不得改名')
      },
      /** @param {string} p */
      async stat(p) {
        return { mtimeMs: 0, isFile: fileSet.has(p), isDirectory: dirMap.has(p), size: 0 }
      },
      /** @param {string} p */
      async readdir(p) {
        readdirs.push(p)
        if (!dirMap.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        return /** @type {string[]} */ (dirMap.get(p))
      },
      /** @param {string} _p */
      async lock(_p) {
        throw new Error('locate 不得加锁')
      },
    },
    /**
     * @param {string[]} argv
     */
    async run(argv) {
      runs.push({ argv })
      const python = argv[0]
      const stdout = versions[python]
      if (stdout === undefined) {
        return { code: 127, stdout: '', stderr: `not found: ${python}` }
      }
      return { code: exitCodes[python] ?? 0, stdout, stderr: '' }
    },
  }
}

/**
 * 造一个 bundled runtime 目录。
 * @param {object} options
 * @param {string} options.name - runtime 目录名。
 * @param {string} options.version - runtime.json 里的 python 版本。
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {string} [options.declaredVersion] - 覆盖 runtime.json 的版本字段。
 * @param {string} [options.pythonVersion]
 */
function bundledRuntime({ name, version, platform = 'darwin', arch = 'arm64' }) {
  const dir = path.join(DSH_HOME, 'dsh-runtimes', name)
  const exe = path.join(dir, 'dependencies', 'python', 'bin', 'python3')
  return {
    dir,
    exe,
    runtimeJson: JSON.stringify({ platform, arch, pythonVersion: version }),
  }
}

/** config 最小形状。 */
function makeConfig(overrides = {}) {
  return { pythonPath: null, dataRoot: path.join(path.sep, 'data', 'hydrosystem'), ...overrides }
}

/* ------------------------------------------------------------------ *
 * 版本解析
 * ------------------------------------------------------------------ */

describe('parsePythonVersion', () => {
  test('解析 `Python 3.12.14`', () => {
    assert.deepEqual(parsePythonVersion('Python 3.12.14\n', ''), { major: 3, minor: 12, patch: 14, raw: '3.12.14' })
  })

  test('stdout 为空时回退看 stderr（部分构建把 -V 打到 stderr）', () => {
    assert.deepEqual(parsePythonVersion('', 'Python 3.10.1\n'), { major: 3, minor: 10, patch: 1, raw: '3.10.1' })
  })

  test('无版本信息 → null', () => {
    assert.equal(parsePythonVersion('garbage', ''), null)
    assert.equal(parsePythonVersion('', ''), null)
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-01 —— 显式 pythonPath 失败即报错，绝不降级
 * ------------------------------------------------------------------ */

describe('TC-04-01 显式 pythonPath 失败即报错，不降级', () => {
  test('TC-04-01 pythonPath 不存在 → 抛 ENV_NOT_READY，且不扫描 bundled / 不试 system', async () => {
    const bundled = bundledRuntime({ name: 'py312', version: '3.12.14' })
    const io = createFakeIo({
      files: { [path.join(bundled.dir, 'runtime.json')]: bundled.runtimeJson },
      dirs: { [path.join(DSH_HOME, 'dsh-runtimes')]: ['py312'], [bundled.dir]: ['runtime.json'] },
      versions: { python3: 'Python 3.12.14\n' },
    })

    const error = await locateBasePython({ config: makeConfig({ pythonPath: '/nope/python3' }), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error), '必须抛 HydroToolError')
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)
    assert.deepEqual(io.runs, [], '显式配置失败后不得再试其它解释器')
    assert.deepEqual(io.readdirs, [], '显式配置失败后不得扫描 dsh-runtimes')
    assert.equal(error.details.attempted.length, 1)
    assert.equal(error.details.attempted[0].source, 'config')
    expectPath(error.details.attempted[0].python, '/nope/python3')
  })

  test('TC-04-01 pythonPath 存在但版本 < 3.10 → 抛 ENV_NOT_READY，不降级', async () => {
    const io = createFakeIo({ versions: { '/opt/old/python3': 'Python 3.9.18\n' } })
    // 让 /opt/old/python3 存在
    io.fs.exists = async (p) => p === '/opt/old/python3'

    await assert.rejects(
      () => locateBasePython({ config: makeConfig({ pythonPath: '/opt/old/python3' }), io }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, ERROR_CODES.ENV_NOT_READY)
        assert.equal(io.runs.length, 1, '只探测了显式配置这一个')
        return true
      },
    )
  })

  test('TC-04-01 pythonPath 探测失败（非零退出）→ ENV_NOT_READY', async () => {
    const io = createFakeIo({
      versions: { '/opt/broken/python3': 'boom' },
      exitCodes: { '/opt/broken/python3': 1 },
    })
    io.fs.exists = async (p) => p === '/opt/broken/python3'

    await assert.rejects(
      () => locateBasePython({ config: makeConfig({ pythonPath: '/opt/broken/python3' }), io }),
      (error) => /** @type {any} */ (error).code === ERROR_CODES.ENV_NOT_READY,
    )
  })

  test('TC-04-01 pythonPath 可用 → source=config，且不扫描 bundled', async () => {
    const io = createFakeIo({ versions: { '/opt/py/bin/python3': 'Python 3.11.9\n' } })
    io.fs.exists = async (p) => p === '/opt/py/bin/python3'

    const result = await locateBasePython({ config: makeConfig({ pythonPath: '/opt/py/bin/python3' }), io })
    expectPath(result.python, '/opt/py/bin/python3')
    assert.equal(result.version, '3.11.9')
    assert.equal(result.source, 'config')
    assert.deepEqual(io.readdirs, [])
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-02 —— 多个 bundled：版本最高者胜，同版本按目录名字典序
 * ------------------------------------------------------------------ */

describe('TC-04-02 bundled 多命中取版本最高', () => {
  /**
   * 两个平台匹配的 bundled runtime：py311=3.11.9、py312=3.12.14。
   *
   * 用 linux 夹具：本用例只验证 bundled **内部**的版本排序；darwin 上按
   * specs/04 §3.1.0/§3.1.1 默认排除 bundled（见 TC-04-17 / TC-04-20）。
   */
  function twoRuntimes() {
    const older = bundledRuntime({ name: 'py311', version: '3.11.9', platform: 'linux', arch: 'x64' })
    const newer = bundledRuntime({ name: 'py312', version: '3.12.14', platform: 'linux', arch: 'x64' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      platform: 'linux',
      arch: 'x64',
      files: {
        [path.join(older.dir, 'runtime.json')]: older.runtimeJson,
        [path.join(newer.dir, 'runtime.json')]: newer.runtimeJson,
      },
      dirs: { [runtimesRoot]: ['py311', 'py312'], [older.dir]: ['runtime.json'], [newer.dir]: ['runtime.json'] },
      versions: { [older.exe]: 'Python 3.11.9\n', [newer.exe]: 'Python 3.12.14\n' },
    })
    return { io, older, newer }
  }

  test('TC-04-02 candidateInterpreters 把 3.12 排在前面并带 order', async () => {
    const { io, older, newer } = twoRuntimes()
    const bundled = await discoverBundledRuntimes({ config: makeConfig(), io })
    assert.equal(bundled.length, 2)

    const candidates = candidateInterpreters({ config: makeConfig(), io, bundled })
    assert.equal(candidates[0].python, newer.exe, '3.12 必须排在 3.11 前')
    assert.equal(candidates[0].source, 'bundled')
    assert.equal(candidates[0].order, 0)
    assert.equal(candidates[0].version, '3.12.14')
    assert.equal(candidates[1].python, older.exe)
    assert.equal(candidates[1].order, 1)
    // 纯函数：不产生任何 I/O
    assert.deepEqual(io.runs, [])
  })

  test('TC-04-02 locateBasePython 选中 3.12 那个', async () => {
    const { io, newer } = twoRuntimes()
    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.python, newer.exe)
    assert.equal(result.version, '3.12.14')
    assert.equal(result.source, 'bundled')
  })

  test('TC-04-02 真实 DSH runtime.json 形状（python 字段是版本串，不是路径）仍解析到 bin/python3', async () => {
    // 实测 ~/.dsh/dsh-runtimes/<runtime>/runtime.json：python 字段是 "3.12.14"，
    // 路径必须按 DSH 布局推导，绝不能把这个字段当解释器路径。
    const dir = path.join(DSH_HOME, 'dsh-runtimes', 'dsh-next-primary-runtime')
    const exe = path.join(dir, 'dependencies', 'python', 'bin', 'python3')
    const io = createFakeIo({
      files: {
        [path.join(dir, 'runtime.json')]: JSON.stringify({
          desktopVersion: '2.0.24-next',
          platform: 'darwin',
          arch: 'arm64',
          payloadDigest: '723702fcd685d991ab5dbfcb69af5bc368213f68c541c73bdda253b0ddf1beaa',
          python: '3.12.14',
          node: '24.21.0',
        }),
      },
      dirs: {
        [path.join(DSH_HOME, 'dsh-runtimes')]: ['dsh-next-primary-runtime'],
        [dir]: ['runtime.json'],
      },
      versions: { [exe]: 'Python 3.12.14\n' },
    })

    const bundled = await discoverBundledRuntimes({ config: makeConfig(), io })
    assert.equal(bundled.length, 1)
    assert.equal(bundled[0].python, exe, 'python 字段是版本串，路径必须按 DSH 布局推导')
    assert.equal(bundled[0].version, '3.12.14', 'python 字段应被识别为声明版本')

    // 本用例只验证 runtime.json 形状解析；darwin 上须显式允许才用 bundled。
    const result = await locateBasePython({ config: makeConfig({ allowBundledPythonOnDarwin: true }), io })
    assert.equal(result.source, 'bundled')
    assert.equal(result.python, exe)
    assert.equal(result.version, '3.12.14')
  })

  test('TC-04-02 同版本按 runtime 目录名字典序取第一个', async () => {
    const aaa = bundledRuntime({ name: 'aaa', version: '3.12.14', platform: 'linux', arch: 'x64' })
    const zzz = bundledRuntime({ name: 'zzz', version: '3.12.14', platform: 'linux', arch: 'x64' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      platform: 'linux',
      arch: 'x64',
      files: {
        [path.join(aaa.dir, 'runtime.json')]: aaa.runtimeJson,
        [path.join(zzz.dir, 'runtime.json')]: zzz.runtimeJson,
      },
      dirs: { [runtimesRoot]: ['zzz', 'aaa'], [aaa.dir]: ['runtime.json'], [zzz.dir]: ['runtime.json'] },
      versions: { [aaa.exe]: 'Python 3.12.14\n', [zzz.exe]: 'Python 3.12.14\n' },
    })

    const bundled = await discoverBundledRuntimes({ config: makeConfig(), io })
    const candidates = candidateInterpreters({ config: makeConfig(), io, bundled })
    assert.equal(candidates[0].python, aaa.exe)
    assert.equal(candidates[1].python, zzz.exe)

    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.python, aaa.exe)
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-03 —— platform/arch 不匹配的 bundled 被跳过
 * ------------------------------------------------------------------ */

describe('TC-04-03 平台不匹配的 bundled 跳过并降级', () => {
  test('TC-04-03 arch 不匹配 → 跳过 bundled，降级到 system', async () => {
    const wrong = bundledRuntime({ name: 'py312-x64', version: '3.12.14', platform: 'linux', arch: 'x64' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      platform: 'linux',
      arch: 'arm64',
      files: { [path.join(wrong.dir, 'runtime.json')]: wrong.runtimeJson },
      dirs: { [runtimesRoot]: ['py312-x64'], [wrong.dir]: ['runtime.json'] },
      versions: { python3: 'Python 3.12.2\n' },
    })

    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.source, 'system')
    assert.equal(result.python, 'python3')
    assert.equal(result.version, '3.12.2')
    assert.equal(io.runs.some((r) => r.argv[0] === wrong.exe), false, '不匹配的 bundled 不得被探测')
  })

  test('TC-04-03 platform 不匹配 → 跳过 bundled', async () => {
    const wrong = bundledRuntime({ name: 'py312-win', version: '3.12.14', platform: 'win32' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      platform: 'linux',
      files: { [path.join(wrong.dir, 'runtime.json')]: wrong.runtimeJson },
      dirs: { [runtimesRoot]: ['py312-win'], [wrong.dir]: ['runtime.json'] },
      versions: { python3: 'Python 3.11.1\n' },
    })

    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.source, 'system')
    assert.equal(io.runs.some((r) => r.argv[0] === wrong.exe), false)
  })

  test('TC-04-03 runtime.json 无法解析 → 该 runtime 跳过', async () => {
    const dir = path.join(DSH_HOME, 'dsh-runtimes', 'broken')
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      files: { [path.join(dir, 'runtime.json')]: '{oops' },
      dirs: { [runtimesRoot]: ['broken'], [dir]: ['runtime.json'] },
      versions: { python3: 'Python 3.12.0\n' },
    })

    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.source, 'system')
  })

  test('TC-04-03 无 dsh-runtimes 目录 → 不报错，降级 system', async () => {
    const io = createFakeIo({ versions: { python3: 'Python 3.12.0\n' } })
    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.source, 'system')
    assert.equal(result.python, 'python3')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-04 —— 无 bundled、system 版本过低
 * ------------------------------------------------------------------ */

describe('TC-04-04 全部不可用 → ENV_NOT_READY 且 hints 含最低版本', () => {
  test('TC-04-04 system 为 3.9 → 抛 ENV_NOT_READY，hints 含 3.10', async () => {
    const io = createFakeIo({ versions: { python3: 'Python 3.9.18\n' } })

    const error = await locateBasePython({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )
    assert.ok(isHydroToolError(error))
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.match(error.details.hint, /3\.10/, 'hint 必须说明最低版本')
    assert.ok(Array.isArray(error.details.attempted))
    assert.equal(error.details.attempted.at(-1).source, 'system')
    assert.equal(error.details.attempted.at(-1).version, '3.9.18')
  })

  test('TC-04-04 system 不存在（code 127）→ 抛 ENV_NOT_READY', async () => {
    const io = createFakeIo({})
    await assert.rejects(
      () => locateBasePython({ config: makeConfig(), io }),
      (error) => /** @type {any} */ (error).code === ERROR_CODES.ENV_NOT_READY,
    )
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-05 —— 系统 python3 可用
 * ------------------------------------------------------------------ */

describe('TC-04-05 系统 python3 可用', () => {
  test('TC-04-05 source===system', async () => {
    const io = createFakeIo({ versions: { python3: 'Python 3.12.14\n' } })
    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.source, 'system')
    assert.equal(result.python, 'python3')
    assert.equal(result.version, '3.12.14')
    assert.deepEqual(io.runs.map((r) => r.argv[0]), ['python3'])
  })

  test('TC-04-05 恰好 3.10.0 也算满足下限', async () => {
    const io = createFakeIo({ versions: { python3: 'Python 3.10.0\n' } })
    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.version, '3.10.0')
  })
})

/* ------------------------------------------------------------------ *
 * 平台细节：win32 的 python.exe 与 python 回退
 * ------------------------------------------------------------------ */

describe('平台细节', () => {
  test('win32 bundled 解释器为 dependencies/python/python.exe（无 bin/ 层）', async () => {
    // 依据 DSH 自身的 runtime 布局：Windows 上是 dependencies/python/python.exe，
    // POSIX 才是 dependencies/python/bin/python3。旧用例写成 bin/python.exe 是错的，
    // 会导致 Windows 上永远找不到自带解释器（详见 PLAN §15.1）。
    const dir = path.join(DSH_HOME, 'dsh-runtimes', 'py312-win')
    const exe = path.join(dir, 'dependencies', 'python', 'python.exe')
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      platform: 'win32',
      files: { [path.join(dir, 'runtime.json')]: JSON.stringify({ platform: 'win32', arch: 'x64', pythonVersion: '3.12.14' }) },
      dirs: { [runtimesRoot]: ['py312-win'], [dir]: ['runtime.json'] },
      versions: { [exe]: 'Python 3.12.14\n', python3: 'Python 3.12.14\n' },
    })
    io.arch = 'x64'

    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.python, exe)
    assert.equal(result.source, 'bundled')
  })

  test('win32 无 python3 时回退到 `python`', async () => {
    const io = createFakeIo({ platform: 'win32', versions: { python: 'Python 3.12.1\n' } })
    io.arch = 'x64'
    const result = await locateBasePython({ config: makeConfig(), io })
    assert.equal(result.python, 'python')
    assert.equal(result.source, 'system')
  })

  test('非 win32 只试 python3（不试 python）', async () => {
    const io = createFakeIo({ platform: 'darwin', versions: { python: 'Python 3.12.1\n' } })
    await assert.rejects(() => locateBasePython({ config: makeConfig(), io }))
    assert.deepEqual(io.runs.map((r) => r.argv[0]), ['python3'])
  })

  test('DSH_HOME 缺省时回退 ~/.dsh（由 io.env.HOME 推导）', async () => {
    const dir = path.join('/Users', 'tester', '.dsh', 'dsh-runtimes', 'py312')
    const exe = path.join(dir, 'dependencies', 'python', 'bin', 'python3')
    const io = createFakeIo({
      files: { [path.join(dir, 'runtime.json')]: JSON.stringify({ platform: 'darwin', arch: 'arm64', pythonVersion: '3.12.0' }) },
      dirs: {
        [path.join('/Users', 'tester', '.dsh', 'dsh-runtimes')]: ['py312'],
        [dir]: ['runtime.json'],
      },
      versions: { [exe]: 'Python 3.12.0\n' },
    })
    io.env = { HOME: '/Users/tester' }

    const result = await locateBasePython({ config: makeConfig({ allowBundledPythonOnDarwin: true }), io })
    assert.equal(result.source, 'bundled')
  })
})

/* ------------------------------------------------------------------ *
 * specs/04 §3.1.1 —— 独立解释器扫描夹具（uv / pyenv / conda / brew）
 *
 * 全部是**假 io 的路径桩**：不真读 ~/.local、不起任何进程。
 * ------------------------------------------------------------------ */

/** 假 HOME（uv / pyenv / conda 扫描位都挂在其下；brew 是绝对路径）。 */
const HOME_DIR = path.join(path.sep, 'Users', 'tester')
const UV_ROOT = path.join(HOME_DIR, '.local', 'share', 'uv', 'python')
const UV_312_DIR = path.join(UV_ROOT, 'cpython-3.12.14-macos-aarch64-none')
const UV_311_DIR = path.join(UV_ROOT, 'cpython-3.11.9-macos-aarch64-none')
const UV_312 = path.join(UV_312_DIR, 'bin', 'python3')
const UV_311 = path.join(UV_311_DIR, 'bin', 'python3')
const PYENV_ROOT = path.join(HOME_DIR, '.pyenv', 'versions')
const PYENV_310_DIR = path.join(PYENV_ROOT, '3.10.13')
const PYENV_310 = path.join(PYENV_310_DIR, 'bin', 'python3')
const CONDA_312 = path.join(HOME_DIR, 'miniconda3', 'bin', 'python3')
const BREW_BIN = path.join(path.sep, 'opt', 'homebrew', 'bin')
const BREW_PY = path.join(BREW_BIN, 'python3')

/**
 * 扫描夹具的目录树：uv 下**多个版本**、pyenv 一个版本、brew 一个版本。
 *
 * conda 走 `fs.exists`（固定路径），由调用方把 {@link CONDA_312} 放进 `files`。
 *
 * @returns {Record<string, string[]>} 目录 → 子项名（供假 `readdir` 用）。
 */
function standaloneDirs() {
  return {
    [UV_ROOT]: ['cpython-3.11.9-macos-aarch64-none', 'cpython-3.12.14-macos-aarch64-none'],
    [path.join(UV_312_DIR, 'bin')]: ['python3', 'python3.12', 'python3.12-config'],
    [path.join(UV_311_DIR, 'bin')]: ['python3', 'python3.11'],
    [PYENV_ROOT]: ['3.10.13'],
    [path.join(PYENV_310_DIR, 'bin')]: ['python3', 'python3.10', 'python'],
    [BREW_BIN]: ['python3', 'python3.13', 'python3-config', 'pip3'],
  }
}

/**
 * 带独立解释器扫描桩的假 io。
 *
 * @param {object} [options]
 * @param {Record<string, string>} [options.versions] - 解释器路径 → `-V` 的 stdout。
 * @param {Record<string, string>} [options.exitCodes]
 * @param {string} [options.platform]
 * @param {string} [options.arch]
 * @param {Record<string, string[]>} [options.extraDirs] - 额外目录（bundled 夹具用）。
 * @param {Record<string, string>} [options.extraFiles] - 额外文件（runtime.json 等）。
 * @param {string|null} [options.home] - 注入的 HOME；null = 无 HOME。
 */
function standaloneIo({
  versions = {},
  exitCodes = {},
  platform = 'darwin',
  arch = 'arm64',
  extraDirs = {},
  extraFiles = {},
  home = HOME_DIR,
} = {}) {
  return createFakeIo({
    files: { [CONDA_312]: '', ...extraFiles },
    dirs: { ...standaloneDirs(), ...extraDirs },
    versions,
    exitCodes,
    platform,
    arch,
    home,
  })
}

/**
 * 这两个用例断言的是 **POSIX 扫描位**（brew 的 /opt/homebrew/bin、pyenv/uv 的 ~/.local/share），
 * Windows 上没有这些位置，生产端也不会去扫；内存 fs 的路径桩用的是 POSIX 绝对路径，
 * 盘符语义下无法自洽。因此只在非 Windows 上跑，Windows 由其它用例覆盖（不崩溃、不写文件）。
 */
const SKIP_POSIX_SCAN =
  process.platform === 'win32' ? 'Windows 没有 brew/pyenv/uv 的 POSIX 扫描位' : false

describe('specs/04 §3.1.1 独立解释器扫描（discoverStandaloneInterpreters）', () => {
  test('扫描 uv 多版本 / pyenv / conda / brew，逐个带 kind，且不写任何文件', { skip: SKIP_POSIX_SCAN }, async () => {
    const io = standaloneIo()

    const found = await discoverStandaloneInterpreters({ config: makeConfig(), io })

    assert.deepEqual(
      found.map((item) => item.python).sort(),
      [BREW_PY, CONDA_312, PYENV_310, UV_311, UV_312].sort(),
      'uv 目录下两个版本各算一个候选；bin 里的 python3.12-config 不得被当成解释器',
    )
    assert.equal(found.find((item) => item.python === UV_312)?.kind, 'uv')
    assert.equal(found.find((item) => item.python === PYENV_310)?.kind, 'pyenv')
    assert.equal(found.find((item) => item.python === CONDA_312)?.kind, 'conda')
    assert.equal(found.find((item) => item.python === BREW_PY)?.kind, 'brew', 'brew 优先取 bin/python3 软链')
    assert.deepEqual(io.runs, [], 'discover 只列路径清单，不探测版本（版本由 locateBasePython 统一实测）')
  })

  test('所有扫描根都不存在 → 空数组，不抛错', async () => {
    const io = createFakeIo({ home: HOME_DIR })
    const found = await discoverStandaloneInterpreters({ config: makeConfig(), io })
    assert.deepEqual(found, [])
  })

  test('无 HOME / 无 DSH_HOME 环境变量 → 不崩溃，只扫 brew 绝对路径', { skip: SKIP_POSIX_SCAN }, async () => {
    const io = createFakeIo({ dirs: { [BREW_BIN]: ['python3.12'] } })
    const found = await discoverStandaloneInterpreters({ config: makeConfig(), io })
    assert.deepEqual(found.map((item) => item.python), [path.join(BREW_BIN, 'python3.12')])
    assert.equal(found[0].kind, 'brew')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-17 —— darwin 上优先独立解释器（hardened runtime 无法加载 pip wheel）
 * ------------------------------------------------------------------ */

describe('TC-04-17 darwin 优先独立解释器', () => {
  test('TC-04-17 darwin + bundled(3.12) + uv(3.11) → 选 uv，source=standalone，bundled 不被探测', async () => {
    const bundled = bundledRuntime({ name: 'py312', version: '3.12.14' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = standaloneIo({
      versions: { [UV_311]: 'Python 3.11.9\n', [bundled.exe]: 'Python 3.12.14\n', python3: 'Python 3.9.18\n' },
      extraFiles: { [path.join(bundled.dir, 'runtime.json')]: bundled.runtimeJson },
      extraDirs: { [runtimesRoot]: ['py312'], [bundled.dir]: ['runtime.json'] },
    })

    const result = await locateBasePython({ config: makeConfig(), io })

    assert.equal(result.source, 'standalone', 'darwin 上必须落到独立解释器')
    assert.equal(result.python, UV_311)
    assert.equal(result.version, '3.11.9')
    assert.equal(
      io.runs.some((run) => run.argv[0] === bundled.exe),
      false,
      'darwin 默认不得把 hardened runtime 的 bundled 当基底（连探测都不该探测）',
    )
    assert.match(result.warnings.join('\n'), /hardened runtime/, 'darwin 上必须说明为何不用自带 Python')
  })

  test('TC-04-17 candidateInterpreters 在 darwin 默认不列 bundled，开了开关才列', async () => {
    const bundled = bundledRuntime({ name: 'py312', version: '3.12.14' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      files: { [path.join(bundled.dir, 'runtime.json')]: bundled.runtimeJson },
      dirs: { [runtimesRoot]: ['py312'], [bundled.dir]: ['runtime.json'] },
    })
    const discovered = await discoverBundledRuntimes({ config: makeConfig(), io })
    assert.equal(discovered.length, 1)

    const blocked = candidateInterpreters({ config: makeConfig(), io, bundled: discovered })
    assert.deepEqual(blocked.map((item) => item.source), ['system'], 'darwin 默认不把 bundled 列为候选')

    const allowed = candidateInterpreters({
      config: makeConfig({ allowBundledPythonOnDarwin: true }),
      io,
      bundled: discovered,
    })
    assert.equal(allowed[0].source, 'bundled')
    assert.equal(allowed[0].python, bundled.exe)
  })

  test('TC-04-17 standalone 之间取版本最高者（跨工具，不按扫描顺序）', async () => {
    const io = standaloneIo({
      versions: { [UV_311]: 'Python 3.11.9\n', [PYENV_310]: 'Python 3.13.1\n' },
    })

    const result = await locateBasePython({ config: makeConfig(), io })

    assert.equal(result.source, 'standalone')
    assert.equal(result.python, PYENV_310, 'pyenv 3.13 高于 uv 3.11，应胜出')
    assert.equal(result.version, '3.13.1')
  })

  test('TC-04-17 同版本按解释器路径字典序取第一个', async () => {
    const io = standaloneIo({
      versions: { [CONDA_312]: 'Python 3.12.14\n', [UV_312]: 'Python 3.12.14\n' },
    })

    const result = await locateBasePython({ config: makeConfig(), io })

    assert.equal(result.source, 'standalone')
    // '/Users/tester/.local/...' < '/Users/tester/miniconda3/...'
    assert.equal(result.python, UV_312)
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-18 —— linux 上 bundled 与 standalone 同场竞技，取版本最高者
 * ------------------------------------------------------------------ */

describe('TC-04-18 linux 可继续使用自带 Python', () => {
  test('TC-04-18 linux + bundled(3.12) + standalone(3.11) → 选 bundled', async () => {
    const bundled = bundledRuntime({ name: 'py312', version: '3.12.14', platform: 'linux', arch: 'x64' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = standaloneIo({
      platform: 'linux',
      arch: 'x64',
      versions: { [UV_311]: 'Python 3.11.9\n', [bundled.exe]: 'Python 3.12.14\n', python3: 'Python 3.9.18\n' },
      extraFiles: { [path.join(bundled.dir, 'runtime.json')]: bundled.runtimeJson },
      extraDirs: { [runtimesRoot]: ['py312'], [bundled.dir]: ['runtime.json'] },
    })

    const result = await locateBasePython({ config: makeConfig(), io })

    assert.equal(result.source, 'bundled', 'linux 无 library validation 限制，优先用应用自带')
    assert.equal(result.python, bundled.exe)
    assert.equal(result.version, '3.12.14')
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-19 —— darwin 显式允许 bundled（高级/逃生开关）
 * ------------------------------------------------------------------ */

describe('TC-04-19 darwin 显式允许 bundled', () => {
  test('TC-04-19 allowBundledPythonOnDarwin:true → 允许选 bundled，但仍给 hardened 警告', async () => {
    const bundled = bundledRuntime({ name: 'py312', version: '3.12.14' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      files: { [path.join(bundled.dir, 'runtime.json')]: bundled.runtimeJson },
      dirs: { [runtimesRoot]: ['py312'], [bundled.dir]: ['runtime.json'] },
      versions: { [bundled.exe]: 'Python 3.12.14\n', python3: 'Python 3.9.18\n' },
    })

    const result = await locateBasePython({
      config: makeConfig({ allowBundledPythonOnDarwin: true }),
      io,
    })

    assert.equal(result.source, 'bundled')
    assert.equal(result.python, bundled.exe)
    assert.match(
      result.warnings.join('\n'),
      /hardened runtime/,
      '即使用户开了开关，也必须提示可能出现 import 失败（Team ID 不匹配）',
    )
  })
})

/* ------------------------------------------------------------------ *
 * TC-04-20 —— darwin 仅有 bundled 且未开开关 → ENV_NOT_READY + 可执行 hints
 * ------------------------------------------------------------------ */

describe('TC-04-20 darwin 仅有 bundled 且未开开关', () => {
  test('TC-04-20 抛 ENV_NOT_READY，hints 含 hardened runtime / wheel / uv python install / pythonPath', async () => {
    const bundled = bundledRuntime({ name: 'py312', version: '3.12.14' })
    const runtimesRoot = path.join(DSH_HOME, 'dsh-runtimes')
    const io = createFakeIo({
      files: { [path.join(bundled.dir, 'runtime.json')]: bundled.runtimeJson },
      dirs: { [runtimesRoot]: ['py312'], [bundled.dir]: ['runtime.json'] },
      versions: { [bundled.exe]: 'Python 3.12.14\n', python3: 'Python 3.9.18\n' },
    })

    const error = await locateBasePython({ config: makeConfig(), io }).then(
      () => null,
      (e) => e,
    )

    assert.ok(isHydroToolError(error), '必须抛 HydroToolError')
    assert.equal(error.code, ERROR_CODES.ENV_NOT_READY)
    assert.equal(error.retryable, false)

    const hints = error.details.hints.join('\n')
    assert.match(hints, /hardened runtime/, 'hints 必须点名 hardened runtime')
    assert.match(hints, /wheel/, 'hints 必须说明 pip wheel 无法加载')
    assert.match(hints, /uv python install 3\.12/, 'hints 必须给出可执行的安装建议')
    assert.match(hints, /pythonPath/, 'hints 必须给出 pythonPath 逃生口')
    assert.equal(
      io.runs.some((run) => run.argv[0] === bundled.exe),
      false,
      '未开开关时不得探测 hardened 的 bundled',
    )
  })
})