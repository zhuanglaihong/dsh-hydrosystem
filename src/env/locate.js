// @ts-check
/**
 * env/locate.js — 基底解释器探测（specs/04 §3.1）。
 *
 * 定位顺序（有则接管、无则创建，specs/04 §3.1.1）：
 *   1. `config.pythonPath` —— 用户显式指定的外部解释器。**命中即用；失败即报错**，
 *      绝不悄悄换成别的解释器（否则用户得到的是"莫名的 ModuleNotFoundError"）。
 *   2. 独立解释器 —— uv / pyenv / conda / brew 的扫描位（见
 *      {@link discoverStandaloneInterpreters}）。
 *   3. DSH 自带运行时 —— `$DSH_HOME/dsh-runtimes/<runtime>/runtime.json`，
 *      按 `platform`/`arch` 过滤，对应 `dependencies/python/bin/python3`
 *      （win32 为 `bin/python.exe`）。
 *   4. 系统 `PATH` —— `python3`（win32 亦尝试 `python`），要求 ≥ 3.10。
 *
 * **darwin 的签名约束（实测，specs/04 §3.1.0）**：DSH 自带 Python 是 hardened
 * runtime（`codesign` 显示 `flags=0x10000(runtime)`），macOS 强制 library
 * validation——只能加载同一 Team ID 签名的 `.so`。pip 下载的 wheel 是 adhoc
 * 或他方签名，因此在这些解释器下 `dlopen` 一律失败（"安装成功但全部 import
 * 失败"）。所以 darwin 上默认**不把 bundled 放进候选池**，除非
 * `config.allowBundledPythonOnDarwin === true`；其余平台不受影响。
 *
 * 第 2、3 项在**同一个池**里比较：`-V` 实测版本最高者胜，同版本按解释器路径
 * 字典序取第一个（稳定、可预期）。这正是 specs/04 §3.1.1 "多个候选命中时取
 * python 版本最高者" 与 TC-04-18（linux 上 bundled 3.12 胜过 standalone 3.11）
 * 的实现口径。
 *
 * 关键边界：本模块只**找**解释器并报告版本/来源，绝不创建 venv、绝不装包；
 * 也不允许把「找不到基底」降级成「用系统 Python 直接执行工具」。基底只用于
 * `-m venv`，工具永远跑在插件自有的 venv 里。
 *
 * 注入 I/O：本模块**不写任何东西**（不 mkdir / 不 lock / 不 rm），因此可以在
 * 零依赖测试里用只读假 io 跑完全部分支。
 *
 * @module dsh-hydrosystem/env/locate
 */

import { join } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'

/** 最低支持的 Python 主版本。 */
export const MIN_PYTHON_MAJOR = 3

/** 最低支持的 Python 次版本（specs/04 §3.1：Python ≥ 3.10）。 */
export const MIN_PYTHON_MINOR = 10

/** `-V` 里最低版本的展示串，用于 hints。 */
export const MIN_PYTHON_LABEL = `${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}`

/** DSH 自带运行时的目录名（位于 `$DSH_HOME` 下，**只读**）。 */
export const RUNTIMES_DIR = 'dsh-runtimes'

/** 每个 runtime 目录里的描述文件名。 */
export const RUNTIME_META_FILE = 'runtime.json'

/**
 * 一个候选解释器。
 * @typedef {object} CandidateInterpreter
 * @property {string} python - 解释器绝对路径（system 来源为命令名，交给 PATH 解析）。
 * @property {'config'|'standalone'|'bundled'|'system'} source - 来源：用户配置 / 独立安装 / DSH 自带 / 系统。
 * @property {number} order - 优先级序号，0 最高。
 * @property {string} [version] - runtime.json 声明的版本（bundled 来源才有）。
 * @property {string} [name] - bundled runtime 的目录名，或 standalone 的版本目录名。
 */

/**
 * 一个已发现的独立安装解释器（uv / pyenv / conda / brew）。
 * @typedef {object} StandaloneInterpreter
 * @property {string} python - 解释器绝对路径。
 * @property {'uv'|'pyenv'|'conda'|'brew'} kind - 来自哪个工具/包管理器。
 * @property {string} [name] - 版本目录名（uv `cpython-3.12.14-…`、pyenv `3.12.6`）。

/**
 * 一个已发现且平台匹配的 bundled runtime。
 * @typedef {object} BundledRuntime
 * @property {string} name - runtime 目录名（字典序决胜依据）。
 * @property {string} dir - runtime 根目录。
 * @property {string} python - 解释器绝对路径。
 * @property {string|null} version - runtime.json 声明的 python 版本。
 * @property {string|null} platform - 声明平台（未声明为 null）。
 * @property {string|null} arch - 声明架构（未声明为 null）。
 */

/**
 * 定位探测的输入。
 * @typedef {object} LocateInput
 * @property {LocateConfig} config - 配置（pythonPath 覆盖项）。
 * @property {LocateIo} io - 注入的 I/O。
 * @property {BundledRuntime[]} [bundled] - 预发现的 bundled 列表（纯函数入参）。
 * @property {AbortSignal} [signal] - 取消信号。
 */

/**
 * 配置的最小形状。
 * @typedef {object} LocateConfig
 * @property {string|null} [pythonPath] - 外部解释器绝对路径。
 * @property {boolean} [allowBundledPythonOnDarwin] - darwin 上是否允许把 DSH 自带（hardened runtime）解释器当基底。
 * @property {string} [dataRoot] - 插件数据根（本模块不使用，保留形状一致性）。
 */

/**
 * 注入的 I/O（locate 只用只读子集 + run）。
 * @typedef {object} LocateIo
 * @property {{ exists(path: string): Promise<boolean>, readFile(path: string): Promise<string>, readdir(path: string): Promise<string[]> }} fs
 * @property {(argv: string[], opts: { signal?: AbortSignal }) => Promise<{code: number, stdout: string, stderr: string}>} run
 * @property {() => number} now
 * @property {{ info(m: string): void, warn(m: string): void, debug(m: string): void }} logger
 * @property {string} platform - `darwin` | `linux` | `win32`。
 * @property {string} arch - `arm64` | `x64` …
 * @property {Record<string, string|undefined>} env - 环境变量表（读 `DSH_HOME`/`HOME`）。
 */

/**
 * 解析 `-V` 输出里的版本号。
 *
 * CPython 正常把 `Python 3.12.14` 打到 stdout，但个别构建/包装器打到 stderr，
 * 因此两路都看。解析不出来返回 null（由调用方当作"不可用"）。
 *
 * @param {string} stdout
 * @param {string} [stderr]
 * @returns {{ major: number, minor: number, patch: number, raw: string }|null}
 */
export function parsePythonVersion(stdout, stderr = '') {
  const text = `${stdout ?? ''}\n${stderr ?? ''}`
  const match = /Python\s+(\d+)\.(\d+)\.(\d+)/.exec(text)
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  }
}

/**
 * 比较两个版本串（缺失/非法视为最低）。
 * @param {string|null|undefined} left
 * @param {string|null|undefined} right
 * @returns {number} 负数表示 left 更低。
 */
function compareVersions(left, right) {
  const a = parseVersionString(left)
  const b = parseVersionString(right)
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

/**
 * 把 `3.12.14` 拆成数字三元组；解析失败给 -1。
 * @param {string|null|undefined} value
 * @returns {[number, number, number]}
 */
function parseVersionString(value) {
  if (typeof value !== 'string') return [-1, -1, -1]
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(value.trim())
  if (match === null) return [-1, -1, -1]
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

/**
 * 解析 DSH home：`$DSH_HOME`（去空白后非空）优先，否则 `~` + `.dsh`。
 *
 * 不 import `node:os`：`HOME`/`USERPROFILE` 从注入的 `io.env` 读，测试完全可控。
 *
 * @param {LocateConfig} config
 * @param {LocateIo} io
 * @returns {string}
 */
function resolveDshHome(config, io) {
  const configured = typeof io.env?.DSH_HOME === 'string' ? io.env.DSH_HOME.trim() : ''
  if (configured !== '') return configured
  const home = io.env?.HOME ?? io.env?.USERPROFILE ?? ''
  return join(home, '.dsh')
}

/**
 * 是否是形如 `3.12.14` / `3.12` 的版本串（用于识别 `python` 字段的两种含义）。
 * @param {unknown} value
 * @returns {boolean}
 */
function looksLikeVersion(value) {
  return typeof value === 'string' && /^\d+(?:\.\d+){1,2}$/.test(value.trim())
}

/**
 * runtime.json 里声明的 python 版本，容忍几种写法。
 *
 * 实测 DSH 0.2.x 的 runtime.json 是
 * `{ "platform": "darwin", "arch": "arm64", "python": "3.12.14", … }` ——
 * `python` 字段是**版本串**，不是路径或对象。因此必须先按版本串识别，
 * 再考虑 `python.version`（对象写法）等其它形状。
 *
 * @param {any} meta
 * @returns {string|null}
 */
function declaredVersion(meta) {
  const candidates = [
    meta?.pythonVersion,
    typeof meta?.python === 'string' ? meta.python : null,
    meta?.python?.version,
    meta?.dependencies?.python?.version,
    typeof meta?.version === 'string' ? meta.version : null,
  ]
  for (const candidate of candidates) {
    if (looksLikeVersion(candidate)) return /** @type {string} */ (candidate).trim()
  }
  return null
}

/**
 * runtime.json 里声明的解释器路径，缺省按 DSH 布局推导。
 *
 * 只认显式的路径字段：`python.path` / `pythonPath`。绝不把 `python` 字段
 * （实测是版本串）当作路径——这是 TC-04-02 回归用例锁死的边界。
 *
 * @param {any} meta
 * @param {string} runtimeDir
 * @param {string} platform
 * @returns {string}
 */
function bundledPythonPath(meta, runtimeDir, platform) {
  const declared = [meta?.python?.path, meta?.pythonPath]
  for (const candidate of declared) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  // 平台差异（务必与 DSH 自己的 layout 一致）：
  //   posix: <runtime>/dependencies/python/bin/python3
  //   win32: <runtime>/dependencies/python/python.exe     ← 没有 bin/ 这一层
  if (platform === 'win32') {
    return join(runtimeDir, 'dependencies', 'python', 'python.exe')
  }
  return join(runtimeDir, 'dependencies', 'python', 'bin', 'python3')
}

/**
 * 扫描 `$DSH_HOME/dsh-runtimes/*`，返回平台/架构匹配的 bundled runtime 列表。
 *
 * 只读：readdir + readFile。任何单个 runtime 的损坏（缺 runtime.json、JSON 非法、
 * 平台不匹配）都只是跳过它，不影响其它候选——这正是 TC-04-03 的要求。
 *
 * @param {{ config: LocateConfig, io: LocateIo }} input
 * @returns {Promise<BundledRuntime[]>} 按目录名升序；空数组表示没有可用自带运行时。
 */
export async function discoverBundledRuntimes({ config, io }) {
  const root = join(resolveDshHome(config, io), RUNTIMES_DIR)

  /** @type {string[]} */
  let names
  try {
    names = await io.fs.readdir(root)
  } catch {
    return []
  }

  /** @type {BundledRuntime[]} */
  const found = []
  for (const name of names.slice().sort()) {
    const dir = join(root, name)
    /** @type {any} */
    let meta
    try {
      meta = JSON.parse(await io.fs.readFile(join(dir, RUNTIME_META_FILE)))
    } catch {
      continue
    }
    if (meta === null || typeof meta !== 'object') continue

    const platform = typeof meta.platform === 'string' ? meta.platform : null
    if (platform !== null && platform !== io.platform) continue
    const arch = typeof meta.arch === 'string' ? meta.arch : null
    if (arch !== null && arch !== io.arch) continue

    found.push({
      name,
      dir,
      python: bundledPythonPath(meta, dir, io.platform),
      version: declaredVersion(meta),
      platform,
      arch,
    })
  }
  return found
}

/**
 * 解析用户主目录：`HOME` 优先，`USERPROFILE` 兜底（win32），都没有时返回空串。
 *
 * 不 import `node:os`：`HOME` 从注入的 `io.env` 读，测试才能完全控制扫描位
 * （不得真读 `~/.local`、`~/.pyenv`）。
 *
 * @param {Pick<LocateIo, 'env'>} io
 * @returns {string} 去空白后的主目录；空串表示无法扫描 HOME 下的位置。
 */
function resolveHome(io) {
  const home = typeof io.env?.HOME === 'string' ? io.env.HOME.trim() : ''
  if (home !== '') return home
  const profile = typeof io.env?.USERPROFILE === 'string' ? io.env.USERPROFILE.trim() : ''
  return profile
}

/**
 * `exists` 的安全包装：不存在/不可读一律当 `false`（扫描位缺失是常态）。
 * @param {LocateIo} io
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function existsSafe(io, path) {
  try {
    return (await io.fs.exists(path)) === true
  } catch {
    return false
  }
}

/**
 * `readdir` 的安全包装：目录不存在/不可读一律当空列表。
 *
 * 扫描位缺失（例如没装 uv、没装 pyenv、Windows 上没有 `/opt/homebrew`）
 * 绝不能变成错误——那只是"少一个候选"。
 *
 * @param {LocateIo} io
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function readdirSafe(io, dir) {
  try {
    const names = await io.fs.readdir(dir)
    return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
  } catch {
    return []
  }
}

/**
 * 取 `python3.12` 这类文件名的次版本号，用于从多个解释器文件里选最高版本。
 * @param {string} name
 * @returns {number}
 */
function exeMinor(name) {
  const match = /^python3(?:\.(\d+))?$/.exec(name)
  return match === null || match[1] === undefined ? 0 : Number(match[1])
}

/**
 * 从 `bin` 目录的子项里挑出解释器文件名。
 *
 * 只接受 `python3` / `python3.12` 形状（自然排除 `python3-config`、`pip3`、
 * `python3.12-config`）；有 `python3` 就用它（uv/pyenv 的稳定软链），否则取
 * 次版本号最高的 `python3.x`。
 *
 * @param {string[]} names
 * @returns {string|null} 文件名；没有匹配返回 null。
 */
/**
 * Windows 下从目录列表里挑解释器可执行文件名。
 *
 * Windows 的可执行文件带 `.exe`，且版本目录里通常只有 `python.exe`；
 * python.org 安装器也会放 `python3.exe`。优先 `python.exe`（最通用）。
 *
 * @param {string[]} names
 * @returns {string|null}
 */
function pickWindowsPython(names) {
  for (const candidate of ['python.exe', 'python3.exe']) {
    if (names.includes(candidate)) return candidate
  }
  const matches = names.filter((name) => /^python3(?:\.\d+)?\.exe$/.test(name))
  if (matches.length === 0) return null
  return matches
    .slice()
    .sort((left, right) => exeMinor(right) - exeMinor(left) || (left < right ? -1 : left > right ? 1 : 0))[0]
}

function pickBinPython(names) {
  const matches = names.filter((name) => /^python3(?:\.\d+)?$/.test(name))
  if (matches.length === 0) return null
  if (matches.includes('python3')) return 'python3'
  return matches
    .slice()
    .sort((left, right) => exeMinor(right) - exeMinor(left) || (left < right ? -1 : left > right ? 1 : 0))[0]
}

/**
 * 扫描 `<root>/<version>/bin/python3*` 形式的版本目录（uv / pyenv 共用）。
 *
 * @param {{ io: LocateIo, root: string, kind: 'uv'|'pyenv', push: (python: string, kind: 'uv'|'pyenv', name: string) => void }} input
 * @returns {Promise<void>}
 */
async function scanVersionDirsWindows({ io, root, kind, push }) {
  const names = await readdirSafe(io, root)
  for (const name of names.slice().sort()) {
    const dir = join(root, name)
    const picked = pickWindowsPython(await readdirSafe(io, dir))
    if (picked !== null) push(join(dir, picked), kind, name)
  }
}

async function scanVersionDirs({ io, root, kind, push }) {
  const names = await readdirSafe(io, root)
  for (const name of names.slice().sort()) {
    const binDir = join(root, name, 'bin')
    const picked = pickBinPython(await readdirSafe(io, binDir))
    if (picked !== null) push(join(binDir, picked), kind, name)
  }
}

/**
 * 扫描独立安装的解释器（specs/04 §3.1.1），按工具顺序返回。
 *
 * 扫描位：
 * ```
 * uv    : ~/.local/share/uv/python/<version>/bin/python3[.x]
 * pyenv : ~/.pyenv/versions/<version>/bin/python3[.x]
 * conda : ~/miniconda3/bin/python3   ~/anaconda3/bin/python3
 * brew  : /opt/homebrew/bin/python3[.x]   /usr/local/bin/python3[.x]
 * ```
 *
 * 只读（readdir / exists），**不探测版本、不起子进程**——版本由
 * {@link locateBasePython} 统一 `-V` 实测后择优。任何扫描位缺失都只是少一个
 * 候选，绝不抛错。`HOME` 缺失时跳过 HOME 下的位置，仍扫 brew 的绝对路径。
 *
 * `config` 目前不参与筛选（保留入参形状，便于将来放行"忽略某来源"的开关）。
 *
 * @param {{ config: LocateConfig, io: LocateIo }} input
 * @returns {Promise<StandaloneInterpreter[]>} 去重后的候选（同路径只算一次）。
 */
export async function discoverStandaloneInterpreters({ config, io }) {
  /** @type {StandaloneInterpreter[]} */
  const found = []
  /** @type {Set<string>} */
  const seen = new Set()

  /**
   * @param {string} python
   * @param {'uv'|'pyenv'|'conda'|'brew'} kind
   * @param {string} [name]
   */
  const push = (python, kind, name) => {
    if (seen.has(python)) return
    seen.add(python)
    found.push(name === undefined ? { python, kind } : { python, kind, name })
  }

  const home = resolveHome(io)
  const isWindows = io?.platform === 'win32'
  const env = io?.env ?? {}

  if (isWindows) {
    // Windows 的目录布局与 POSIX 完全不同，逐条列（缺目录只是少一个候选）：
    //   uv      : %APPDATA%\uv\python\<version>\python.exe
    //             %LOCALAPPDATA%\uv\python\<version>\python.exe
    //   pyenv   : %USERPROFILE%\.pyenv\pyenv-win\versions\<version>\python.exe
    //   conda   : %USERPROFILE%\miniconda3\python.exe / anaconda3\python.exe
    //   python.org 安装器 : %LOCALAPPDATA%\Programs\Python\Python3xx\python.exe
    const roots = [env['APPDATA'], env['LOCALAPPDATA']].filter((value) => typeof value === 'string' && value !== '')
    for (const root of roots) {
      await scanVersionDirsWindows({ io, root: join(root, 'uv', 'python'), kind: 'uv', push })
    }
    if (home !== '') {
      await scanVersionDirsWindows({ io, root: join(home, '.pyenv', 'pyenv-win', 'versions'), kind: 'pyenv', push })
      for (const distro of ['miniconda3', 'anaconda3']) {
        const python = join(home, distro, 'python.exe')
        if (await existsSafe(io, python)) push(python, 'conda', distro)
      }
    }
    const localAppData = env['LOCALAPPDATA']
    if (typeof localAppData === 'string' && localAppData !== '') {
      const programsRoot = join(localAppData, 'Programs', 'Python')
      for (const name of (await readdirSafe(io, programsRoot)).slice().sort().reverse()) {
        const python = join(programsRoot, name, 'python.exe')
        if (await existsSafe(io, python)) push(python, 'pythonorg', name)
      }
    }
    return found
  }

  if (home !== '') {
    await scanVersionDirs({ io, root: join(home, '.local', 'share', 'uv', 'python'), kind: 'uv', push })
    await scanVersionDirs({ io, root: join(home, '.pyenv', 'versions'), kind: 'pyenv', push })
    for (const distro of ['miniconda3', 'anaconda3']) {
      const python = join(home, distro, 'bin', 'python3')
      if (await existsSafe(io, python)) push(python, 'conda', distro)
    }
  }

  for (const binDir of ['/opt/homebrew/bin', '/usr/local/bin']) {
    const picked = pickBinPython(await readdirSafe(io, binDir))
    if (picked !== null) push(join(binDir, picked), 'brew', binDir)
  }

  return found
}

/**
 * darwin 上是否允许把 DSH 自带解释器放进候选池。
 *
 * 非 darwin 没有 library validation 限制，始终允许；darwin 默认禁止
 * （hardened runtime 加载不了 pip wheel，specs/04 §3.1.0），只有用户显式
 * 打开 `allowBundledPythonOnDarwin` 才放行。
 *
 * @param {{ config: LocateConfig, io: Pick<LocateIo, 'platform'> }} input
 * @returns {boolean}
 */
function bundledAllowed({ config, io }) {
  if (io?.platform !== 'darwin') return true
  return config?.allowBundledPythonOnDarwin === true
}

/**
 * 按优先级列出候选解释器（**纯函数**：不做任何 I/O）。
 *
 * 本函数只负责"清单"，不做版本择优（standalone 的版本要起子进程才知道）：
 * 顺序为 `config` → `standalone`（发现顺序）→ `bundled`（版本高者在前，同版本
 * 按目录名字典序）→ `system`。darwin 上 `bundled` 是否出现由
 * {@link bundledAllowed} 决定。真正的"取版本最高者"在 {@link locateBasePython}。
 *
 * `bundled` / `standalone` 需由调用方先经 {@link discoverBundledRuntimes} /
 * {@link discoverStandaloneInterpreters} 发现；这样本函数保持同步纯函数，
 * 可以在任意上下文中复用（status 只列不测时也用得上）。
 *
 * @param {{
 *   config: LocateConfig,
 *   io: Pick<LocateIo, 'platform'|'env'>,
 *   bundled?: BundledRuntime[],
 *   standalone?: StandaloneInterpreter[],
 * }} input
 * @returns {CandidateInterpreter[]} 按 `order` 升序的候选列表。
 */
export function candidateInterpreters({ config, io, bundled = [], standalone = [] }) {
  /** @type {CandidateInterpreter[]} */
  const candidates = []

  const configured = typeof config?.pythonPath === 'string' ? config.pythonPath.trim() : ''
  if (configured !== '') {
    candidates.push({ python: configured, source: 'config', order: 0 })
  }

  for (const item of standalone) {
    candidates.push({
      python: item.python,
      source: 'standalone',
      order: candidates.length,
      ...(item.name === undefined ? {} : { name: item.name }),
    })
  }

  if (bundledAllowed({ config, io: /** @type {any} */ (io) })) {
    const sortedBundled = bundled.slice().sort((left, right) => {
      const byVersion = compareVersions(right.version, left.version)
      if (byVersion !== 0) return byVersion
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    })
    for (const runtime of sortedBundled) {
      candidates.push({
        python: runtime.python,
        source: 'bundled',
        order: candidates.length,
        version: runtime.version ?? undefined,
        name: runtime.name,
      })
    }
  }

  const systemCommands = io?.platform === 'win32' ? ['python3', 'python'] : ['python3']
  for (const command of systemCommands) {
    candidates.push({ python: command, source: 'system', order: candidates.length })
  }

  return candidates
}

/**
 * 跑一次 `<python> -V` 并解析版本。
 *
 * @param {string} python
 * @param {LocateIo} io
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ available: boolean, version: string|null, detail: string }>}
 */
async function probeVersion(python, io, signal) {
  /** @type {{code: number, stdout: string, stderr: string}} */
  let result
  try {
    result = await io.run([python, '-V'], { signal })
  } catch (error) {
    if (signal?.aborted === true) throw error
    const message = error instanceof Error ? error.message : String(error)
    return { available: false, version: null, detail: `无法启动：${message}` }
  }

  const parsed = parsePythonVersion(result.stdout, result.stderr)
  if (result.code !== 0) {
    return {
      available: false,
      version: parsed?.raw ?? null,
      detail: `-V 退出码 ${result.code}${parsed === null ? '' : `（${parsed.raw}）`}`,
    }
  }
  if (parsed === null) return { available: false, version: null, detail: '无法从 -V 输出解析版本号' }
  return { available: true, version: parsed.raw, detail: 'ok' }
}

/**
 * 版本是否满足 ≥ 3.10。
 * @param {string} version
 * @returns {boolean}
 */
function satisfiesMinimum(version) {
  const [major, minor] = parseVersionString(version)
  if (major < 0) return false
  return major > MIN_PYTHON_MAJOR || (major === MIN_PYTHON_MAJOR && minor >= MIN_PYTHON_MINOR)
}

/**
 * 构造 ENV_NOT_READY 错误：把「试过什么、为什么不行、怎么修」一次说清。
 *
 * @param {string} message
 * @param {object} options
 * @param {{ python: string, source: string, version: string|null, reason: string }[]} options.attempted
 * @param {string[]} [options.extraHints]
 * @returns {HydroToolError}
 */
function envNotReady(message, { attempted, extraHints = [] }) {
  const hints = [
    `需要 Python ≥ ${MIN_PYTHON_LABEL}：请安装新版 Python，或在配置里设置 pythonPath 指向绝对路径。`,
    ...extraHints,
  ]
  if (attempted.length > 0) {
    const tried = attempted.map((item) => `${item.source}:${item.python}${item.version === null ? '' : `(${item.version})`}`)
    hints.push(`已尝试：${tried.join('、')}`)
  }
  return new HydroToolError(ERROR_CODES.ENV_NOT_READY, message, {
    retryable: false,
    details: {
      hint: hints[0],
      hints,
      attempted,
      minimum: MIN_PYTHON_LABEL,
    },
  })
}

/**
 * 选定可用的基底解释器。
 *
 * - `config.pythonPath` 非空时**独占**：不存在/不可执行/版本过低/探测失败一律直接
 *   报 `ENV_NOT_READY`，不扫描独立解释器、不扫描 bundled、不试 system（TC-04-01）。
 * - 独立解释器（uv/pyenv/conda/brew）与 DSH 自带运行时投进**同一池**逐个探测
 *   `-V`，取**实测版本最高者**；同版本按解释器路径字典序（TC-04-02 / TC-04-17 /
 *   TC-04-18）。
 * - darwin 默认把 bundled 排除在池外（hardened runtime 加载不了 pip wheel，
 *   specs/04 §3.1.0）；仅 `config.allowBundledPythonOnDarwin === true` 时放行，
 *   放行后若最终选到 bundled 会附一条 hardened runtime 警告（TC-04-19 / TC-04-20）。
 * - 全部失败抛 `ENV_NOT_READY`，`details.hints` 含最低版本、已尝试列表与
 *   （darwin 上）独立解释器安装建议（TC-04-04 / TC-04-20）。
 *
 * @param {LocateInput} input
 * @returns {Promise<{
 *   python: string,
 *   version: string,
 *   source: 'config'|'standalone'|'bundled'|'system',
 *   candidates: CandidateInterpreter[],
 *   warnings: string[],
 * }>}
 */
export async function locateBasePython({ config, io, signal }) {
  /** @type {CandidateInterpreter[]} 实际尝试过的候选（含失败原因，便于 status 展示）。 */
  const considered = []
  /** @type {string[]} */
  const warnings = []

  // ── 1. 显式配置：独占，失败即报错 ────────────────────────────────
  const configured = typeof config?.pythonPath === 'string' ? config.pythonPath.trim() : ''
  if (configured !== '') {
    const candidate = { python: configured, source: /** @type {const} */ ('config'), order: 0 }
    considered.push(candidate)

    if (!(await io.fs.exists(configured))) {
      throw envNotReady(`配置的 pythonPath 不存在：${configured}`, {
        attempted: [{ python: configured, source: 'config', version: null, reason: '路径不存在' }],
        extraHints: ['修正 pythonPath，或清空该配置以使用自管环境。'],
      })
    }

    const probe = await probeVersion(configured, io, signal)
    if (!probe.available) {
      throw envNotReady(`无法使用配置的 pythonPath：${configured}（${probe.detail}）`, {
        attempted: [{ python: configured, source: 'config', version: probe.version, reason: probe.detail }],
        extraHints: ['pythonPath 必须是可执行的 Python 解释器绝对路径。'],
      })
    }
    if (!satisfiesMinimum(/** @type {string} */ (probe.version))) {
      throw envNotReady(`配置的 pythonPath 版本过低：${probe.version}`, {
        attempted: [{ python: configured, source: 'config', version: probe.version, reason: '版本过低' }],
        extraHints: [`当前版本 ${probe.version}，最低要求 ${MIN_PYTHON_LABEL}。`],
      })
    }

    return {
      python: configured,
      version: /** @type {string} */ (probe.version),
      source: 'config',
      candidates: considered,
      warnings,
    }
  }

  // ── 2/3. 独立解释器 + DSH 自带：同一池取实测版本最高者 ─────────────
  //
  // darwin 上 DSH 自带 Python 是 hardened runtime（强制 library validation，
  // 只能加载同 Team ID 签名的 .so），pip 下载的 wheel 会 dlopen 失败，因此
  // 默认不进候选池；只有 allowBundledPythonOnDarwin === true 才放行。
  const bundled = await discoverBundledRuntimes({ config, io })
  const standalone = await discoverStandaloneInterpreters({ config, io })
  const allowBundled = bundledAllowed({ config, io })

  if (io.platform === 'darwin' && !allowBundled && bundled.length > 0) {
    warnings.push(
      '已跳过 DSH 自带 Python：darwin 上它是 hardened runtime（强制 library validation），只允许加载同 Team ID 签名的 .so，无法加载 pip 下载的 wheel。',
    )
  }

  const managedCandidates = candidateInterpreters({ config, io, bundled, standalone }).filter(
    (item) => item.source === 'standalone' || item.source === 'bundled',
  )

  /** @type {{candidate: CandidateInterpreter, version: string}[]} */
  const usable = []
  /** @type {{ python: string, source: string, version: string|null, reason: string }[]} */
  const attempted = []

  for (const candidate of managedCandidates) {
    const probe = await probeVersion(candidate.python, io, signal)
    considered.push(candidate)
    const label = candidate.source === 'bundled'
      ? `DSH 自带运行时 ${candidate.name ?? candidate.python}`
      : `独立解释器 ${candidate.python}`
    attempted.push({
      python: candidate.python,
      source: candidate.source,
      version: probe.version,
      reason: probe.detail,
    })
    if (!probe.available) {
      warnings.push(`跳过${label}：${probe.detail}`)
      continue
    }
    if (!satisfiesMinimum(/** @type {string} */ (probe.version))) {
      warnings.push(`跳过${label}：版本 ${probe.version} < ${MIN_PYTHON_LABEL}`)
      continue
    }
    usable.push({ candidate, version: /** @type {string} */ (probe.version) })
  }

  if (usable.length > 0) {
    // 版本最高者胜；同版本按解释器路径字典序（稳定、可预期）。
    usable.sort((left, right) => {
      const byVersion = compareVersions(right.version, left.version)
      if (byVersion !== 0) return byVersion
      const a = left.candidate.python
      const b = right.candidate.python
      return a < b ? -1 : a > b ? 1 : 0
    })
    const winner = usable[0]
    if (winner.candidate.source === 'bundled' && io.platform === 'darwin') {
      warnings.push(
        'darwin 上仍在用 DSH 自带 Python（hardened runtime）：pip 下载的 wheel 可能因 Team ID 不匹配而 dlopen 失败；若出现 import 失败，请安装独立解释器（如 `uv python install 3.12`）并清空 allowBundledPythonOnDarwin。',
      )
    }
    return {
      python: winner.candidate.python,
      version: winner.version,
      source: /** @type {'standalone'|'bundled'} */ (winner.candidate.source),
      candidates: considered,
      warnings,
    }
  }

  if (managedCandidates.length > 0) warnings.push('独立解释器与 DSH 自带运行时均不可用，回退系统 PATH 的 Python。')

  // ── 4. 系统 PATH ────────────────────────────────────────────────
  const systemCandidates = candidateInterpreters({ config, io, bundled: [] }).filter((item) => item.source === 'system')

  for (const candidate of systemCandidates) {
    const probe = await probeVersion(candidate.python, io, signal)
    considered.push(candidate)
    attempted.push({
      python: candidate.python,
      source: 'system',
      version: probe.version,
      reason: probe.detail,
    })
    if (!probe.available) continue
    if (!satisfiesMinimum(/** @type {string} */ (probe.version))) {
      warnings.push(`系统 ${candidate.python} 版本过低：${probe.version} < ${MIN_PYTHON_LABEL}`)
      continue
    }
    return {
      python: candidate.python,
      version: /** @type {string} */ (probe.version),
      source: 'system',
      candidates: considered,
      warnings,
    }
  }

  /** @type {string[]} */
  const extraHints = ['检查 `python3 --version`；或安装 DSH 自带运行时；或在配置里设置 pythonPath。']
  if (io.platform === 'darwin') {
    extraHints.push(
      'macOS 上 DSH 自带 Python 是 hardened runtime，只能加载同 Team ID 签名的 .so，因此无法加载 pip 下载的 wheel，默认不作为 venv 基底。',
      '请安装独立解释器：`uv python install 3.12`（或用 Homebrew / pyenv / conda 安装 Python ≥ 3.10），或在配置里设置 pythonPath 指向非 hardened 的解释器。',
    )
  }

  throw envNotReady(`未找到可用的 Python 解释器（最低要求 ${MIN_PYTHON_LABEL}）`, {
    attempted,
    extraHints,
  })
}