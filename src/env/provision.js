// @ts-check
/**
 * env/provision.js — 插件自有 venv 的创建、装包与能力探测（specs/04 §3.2–§3.4）。
 *
 * ensure 流程（顺序不可调换，specs/04 §3.2）：
 * ```
 * 1. readRuntimeState → isStateUsable 且指纹/配置一致且 venv python 存在
 *      ├─ 实测 `<venv python> -c "import hydroutils"` 成功 → ready（不创建、不安装、不加锁）
 *      └─ 实测失败/超时/抛错 → 视为不可用，继续走重建（不立即报错）
 * 2. 取 <stateRoot>/ensure.lock
 *      ├─ 锁 fresh（mtime 距今 < installTimeoutMs）→ { ready:false, busy:true }，零写入
 *      └─ 锁 stale → 删锁重试一次
 * 3. locateBasePython（显式 pythonPath 失败即报错，绝不降级）
 * 4. <base> -m venv <dataRoot>/venv.tmp-<8hex>      ← 先写临时目录
 * 5. <tmp>/bin/python -m pip install --disable-pip-version-check hydroutils==<ver>
 * 6. probeCapabilities(<tmp>/bin/python)             ← 一次子进程拿全部能力
 * 7. 硬否决：missing 含 hydroutils → ENV_NOT_READY（即使 unknown）
 * 8. 校验 → 删除不可用的旧 venv → rename(tmp → venv)   ← 原子就位
 * 9. writeRuntimeState（含 fingerprint）
 * 10. finally 释放锁；任一步失败：rm -rf tmp、旧 venv 保持不动、写 failure 记录
 * ```
 *
 * 「步骤 1 的实测」是 P2 真机验收补上的关键一步：仅凭 runtime.json 与
 * `venv.python` 存在就报 ready，会在 darwin hardened runtime 下产生假绿
 * （venv 建好、pip 报告成功，但二进制扩展因 Team ID 不匹配 load 不了）。
 * 同理，步骤 7 的硬否决让「hydroutils 不可 import」永远不能被 unknown 掩盖。
 *
 * 三条不可让渡的原则：
 *   1. **绝不向 DSH 自带运行时安装任何包**——本模块对 `dsh-runtimes/` **只读**。
 *   2. **绝不回退用系统 Python 执行工具**——基底只用于 `-m venv`。
 *   3. **绝不覆盖已有 venv**——有则接管，新环境先建在 tmp 再原子就位。
 *
 * 注入 I/O：业务函数只经 `io`，测试注入内存假实现（零依赖、不真的建 venv/跑 pip）。
 *
 * @module dsh-hydrosystem/env/provision
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ERROR_CODES, HydroToolError, isHydroToolError } from '../bridge/errors.js'
import { locateBasePython } from './locate.js'
import {
  SCHEMA_VERSION,
  fingerprintForState,
  isStateUsable,
  readRuntimeState,
  writeRuntimeState,
} from './runtime-state.js'

/**
 * 全部 plot kind（specs/08 与 PLAN §7.4）。
 * `map` 是唯一依赖 cartopy 的可选能力，缺 cartopy 时从能力列表中剔除。
 */
export const PLOT_KINDS = Object.freeze([
  'timeseries',
  'rainfall_runoff',
  'scatter',
  'box',
  'ecdf',
  'heatmap',
  'fdc',
  'map',
])

/** 探测脚本的默认模块清单（与 python/probe.py 的内置列表一致）。 */
export const PROBE_MODULES = Object.freeze([
  'hydroutils',
  'matplotlib',
  'seaborn',
  'cartopy',
  'scipy',
  'xarray',
  'pint',
  'HydroErr',
  'tzfpy',
])

/** 探测脚本路径（与 JS 侧同包，随 npm 发布）。 */
export const PROBE_SCRIPT = fileURLToPath(new URL('../packages/hydroutils/python/probe.py', import.meta.url))

/** 锁文件名（位于 stateRoot）。 */
export const LOCK_FILE = 'ensure.lock'

/** 失败记录文件名（位于 stateRoot，便于 status 展示上次失败原因）。 */
export const FAILURE_FILE = 'last-failure.json'

/** pip 网络类失败的特征串（小写比较）。 */
const NETWORK_MARKERS = ['could not find a version', 'connection', 'temporary failure', 'timed out', 'ssl']

/**
 * 快速路径可用性验证的模块与超时（specs/04 §3.2 步骤 1）。
 *
 * 只 import 一个包，约 1–2 秒；`hydroutils` 自带二进制扩展，
 * 能同时覆盖「包缺失」与「dlopen 签名不匹配」两类失败。
 */
const IMPORT_CHECK_MODULE = 'hydroutils'
const IMPORT_CHECK_TIMEOUT_MS = 10_000

/**
 * 可选能力（specs/04 §3.4）。
 * @typedef {object} Capabilities
 * @property {string[]} plotKinds - 当前环境可用的 plot kind。
 * @property {string[]} missing - 缺失的可选依赖，如 `['cartopy']`。
 * @property {boolean} chineseFont - 是否有中文字体（SimHei 等在 macOS 默认缺失）。
 * @property {boolean} [unknown] - 探测本身失败（无法判断能力），环境仍可能可用。
 * @property {string[]} [warnings] - 降级提示（如「cartopy 不可用，map kind 已移除」）。
 * @property {Record<string, string>} [packages] - 探测到的包版本（仅探测结果携带）。
 */

/**
 * ensure 的输入。
 * @typedef {object} EnsureInput
 * @property {EnsureConfig} config - 已规范化配置。
 * @property {EnsureIo} io - 注入的 I/O（fs / run / now / logger / platform / arch / env）。
 * @property {AbortSignal} [signal] - 取消信号；触发时清理半成品 venv。
 * @property {boolean} [force] - 跳过「复用已有 runtime.json」的快速路径。
 */

/**
 * 配置的最小形状（与 config.normalizeConfig 的输出兼容）。
 * @typedef {object} EnsureConfig
 * @property {string} dataRoot
 * @property {string} stateRoot
 * @property {string|null} [pythonPath]
 * @property {string|null} [pipIndexUrl]
 * @property {string} hydroutilsVersion
 * @property {number} installTimeoutMs
 */

/**
 * 注入的 I/O 面（见 specs/04 §2）。
 * @typedef {object} EnsureIo
 * @property {{
 *   exists(p: string): Promise<boolean>,
 *   readFile(p: string): Promise<string>,
 *   writeFile(p: string, text: string): Promise<void>,
 *   mkdir(p: string): Promise<void>,
 *   rm(p: string): Promise<void>,
 *   rename(from: string, to: string): Promise<void>,
 *   stat(p: string): Promise<{mtimeMs: number, isDirectory: boolean, isFile: boolean, size: number}>,
 *   readdir(p: string): Promise<string[]>,
 *   lock(p: string): Promise<{acquired: true, release(): Promise<void>} | {acquired: false, mtimeMs: number}>,
 * }} fs
 * @property {(argv: string[], opts: { signal?: AbortSignal, timeoutMs?: number }) => Promise<{code: number, stdout: string, stderr: string}>} run
 * @property {() => number} now
 * @property {{ info(m: string): void, warn(m: string): void, debug(m: string): void }} logger
 * @property {string} platform
 * @property {string} arch
 * @property {Record<string, string|undefined>} env
 */

/**
 * ensure 的结果。
 * @typedef {object} EnsureResult
 * @property {boolean} ready - 环境可用。
 * @property {boolean} busy - 另一次安装正在进行（`ready:false` 且调用方应稍后重试）。
 * @property {string|null} python - venv 内的解释器路径。
 * @property {{python: string, version: string, source: string}|null} base - 基底解释器。
 * @property {Record<string, string>} packages - 关键包 → 版本。
 * @property {Capabilities} capabilities - 能力探测结果。
 * @property {string[]} hints - 模型可读的下一步建议。
 * @property {{venvCreated: boolean, packagesInstalled: string[], reused: boolean}} changed - 本次做了什么。
 * @property {number} elapsedMs - 耗时（用 `io.now()` 计）。
 * @property {string[]} warnings - 降级提示。
 */

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * venv 内解释器路径（win32 在 `Scripts/`）。
 * @param {string} venvDir
 * @param {string} platform
 * @returns {string}
 */
export function venvPythonPath(venvDir, platform) {
  return platform === 'win32' ? join(venvDir, 'Scripts', 'python.exe') : join(venvDir, 'bin', 'python')
}

/**
 * 生成 8 位十六进制后缀，避免并发/历史残留冲突。
 * @returns {string}
 */
function randomSuffix() {
  return randomBytes(4).toString('hex')
}

/**
 * 取字符串末尾 n 个字符（用于 stderr 片段）。
 * @param {string} text
 * @param {number} n
 * @returns {string}
 */
function tail(text, n) {
  const value = typeof text === 'string' ? text.replace(/\s+$/, '') : ''
  return value.length <= n ? value : value.slice(-n)
}

/**
 * 由 `missing` 推导可用的 plot kind。
 *
 * - 缺 `matplotlib` → 全部 8 类清空（环境不可用）；
 * - 缺 `cartopy` → 仅移除 `map`；
 * - 其它缺失只报告，不影响 plotKinds（对应 kind 由 08-plot 判定）。
 *
 * @param {string[]} missing
 * @returns {string[]}
 */
export function derivePlotKinds(missing) {
  const absent = new Set(missing)
  if (absent.has('matplotlib')) return []
  return PLOT_KINDS.filter((kind) => kind !== 'map' || !absent.has('cartopy'))
}

/**
 * 解析探测脚本 stdout：优先整体 JSON，其次最后一个以 `{` 开头的行。
 * @param {string} stdout
 * @returns {Record<string, any>|null}
 */
function parseProbeOutput(stdout) {
  const trimmed = typeof stdout === 'string' ? stdout.trim() : ''
  if (trimmed === '') return null

  /** @type {string[]} */
  const candidates = [trimmed]
  const objectLines = trimmed.split(/\r?\n/).filter((line) => line.trim().startsWith('{'))
  if (objectLines.length > 0) candidates.push(/** @type {string} */ (objectLines.at(-1)).trim())

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // 试下一个候选
    }
  }
  return null
}

/**
 * 探测失败时的能力形状：`unknown:true` + 全量 missing（让 ensure 不把它当安装失败）。
 * @param {readonly string[]} modules
 * @param {string} reason
 * @returns {Capabilities}
 */
function unknownCapabilities(modules, reason) {
  return {
    plotKinds: [],
    missing: [...modules],
    chineseFont: false,
    unknown: true,
    packages: {},
    warnings: [`能力探测失败：${reason}`],
  }
}

/* ------------------------------------------------------------------ *
 * probeCapabilities
 * ------------------------------------------------------------------ */

/**
 * 探测可选能力（**一次** python 子进程完成，matplotlib 导入约 1 秒）。
 *
 * 脚本契约（python/probe.py）：stdout 只输出一行
 * `{"available":{name:version|null},"missing":[...],"chineseFont":bool}`。
 *
 * **不抛错**：脚本崩溃、输出非法、子进程起不来时返回
 * `{ plotKinds: [], missing: [...全部], chineseFont: false, unknown: true, warnings }`，
 * 由 ensure 决定「安装成功但能力未知」（specs/04 §3.4）。
 *
 * @param {{ python: string, io: EnsureIo, modules?: readonly string[], signal?: AbortSignal }} input
 * @returns {Promise<Capabilities>} 可用 plot kind、缺失依赖、中文字体与包版本。
 */
export async function probeCapabilities({ python, io, modules, signal }) {
  const requested = Array.isArray(modules) && modules.length > 0 ? [...modules] : [...PROBE_MODULES]
  const argv = [python, PROBE_SCRIPT, JSON.stringify(requested)]

  /** @type {{code: number, stdout: string, stderr: string}} */
  let result
  try {
    result = await io.run(argv, { signal })
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (error instanceof Error && error.name === 'AbortError') throw error
    const message = error instanceof Error ? error.message : String(error)
    return unknownCapabilities(requested, `无法启动探测子进程：${message}`)
  }

  if (result.code !== 0) {
    return unknownCapabilities(requested, `探测脚本退出码 ${result.code}：${tail(result.stderr, 300)}`)
  }

  const parsed = parseProbeOutput(result.stdout)
  if (parsed === null) {
    return unknownCapabilities(requested, `探测输出不是合法 JSON：${tail(result.stdout, 300)}`)
  }
  if (!Array.isArray(parsed.missing)) {
    return unknownCapabilities(requested, '探测输出缺少 missing 数组')
  }

  /** @type {Record<string, string|null>} */
  const available = parsed.available !== null && typeof parsed.available === 'object' && !Array.isArray(parsed.available)
    ? parsed.available
    : {}
  /** @type {string[]} */
  const missing = []
  for (const name of parsed.missing) {
    if (typeof name === 'string' && name !== '' && !missing.includes(name)) missing.push(name)
  }

  /** @type {Record<string, string>} */
  const packages = {}
  for (const [name, version] of Object.entries(available)) {
    if (typeof version === 'string' && version !== '') packages[name] = version
  }

  // 脚本自身异常时会退化成「available 为空 + 全部 missing + exit 0」，
  // 这种形状无法与「真的全都没装」区分，按 unknown 处理（specs/04 §3.4）。
  const degraded = Object.keys(available).length === 0 && missing.length >= requested.length && requested.length > 0
  const unknown = parsed.unknown === true || degraded

  /** @type {Capabilities} */
  const capabilities = {
    plotKinds: unknown ? [] : derivePlotKinds(missing),
    missing,
    chineseFont: parsed.chineseFont === true,
    packages,
  }
  if (unknown) {
    capabilities.unknown = true
    capabilities.warnings = ['探测脚本未能返回可用结果（降级为 unknown），环境可能仍可用。']
  }
  return capabilities
}

/* ------------------------------------------------------------------ *
 * ensureEnvironment —— 快速路径实测 / 硬否决 / 锁 / 装配 / 失败分类
 * ------------------------------------------------------------------ */

/**
 * 快速路径的轻量可用性验证（specs/04 §3.2 步骤 1 / TC-04-21·22）。
 *
 * 只起**一次**短命子进程：`<venv python> -c "import hydroutils"`，10 秒超时。
 * 这是「runtime.json + venv 文件存在」之外唯一能证明环境真的可用的证据：
 * darwin 上 hardened runtime 解释器会把 pip wheel 拒绝在 `dlopen`，
 * 而 pip 与 venv 都会报告成功。
 *
 * **不抛业务错误**：非 0 / 超时 / 起不来都返回 `{ ok:false, reason }`，
 * 由 ensure 决定「视为不可用并重建」（而不是直接失败——旧环境可能是可修复的）。
 * 只有取消（signal abort）会抛出，交由调用方归一为 INTERNAL。
 *
 * @param {{io: EnsureIo, python: string, signal?: AbortSignal}} input
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} 验证结果。
 * @throws {HydroToolError} 取消时为 INTERNAL（retryable）。
 */
async function verifyHydroutilsImport({ io, python, signal }) {
  throwIfAborted(signal)

  /** @type {{code: number, stdout: string, stderr: string}} */
  let result
  try {
    result = await io.run([python, '-c', `import ${IMPORT_CHECK_MODULE}`], {
      timeoutMs: IMPORT_CHECK_TIMEOUT_MS,
      signal,
    })
  } catch (error) {
    if (signal?.aborted === true) throw cancellationError()
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `无法启动验证子进程：${message}` }
  }

  // 生产 run 在取消/超时后可能以 code:null 正常返回，先看取消再看退出码。
  throwIfAborted(signal)
  if (result !== null && typeof result === 'object' && result.code === 0) return { ok: true }

  const code = result !== null && typeof result === 'object' ? result.code : 'unknown'
  const stderrTail = tail(result?.stderr, 300)
  return { ok: false, reason: stderrTail === '' ? `退出码 ${code}` : `退出码 ${code}：${stderrTail}` }
}

/**
 * 构造「hydroutils 不可 import」的硬否决错误（specs/04 §3.4 硬否决 / §4）。
 *
 * hint 按平台分化：
 * - darwin：点明 hardened runtime 与 wheel 签名冲突，建议换独立解释器或设 pythonPath；
 * - 其它平台：指向 `<stateRoot>/logs/` 与 pip stderr 末段。
 *
 * @param {{io: EnsureIo, stateRoot: string, base: {python: string, version: string, source: string}, capabilities: Capabilities, pipResult: {stdout: string, stderr: string}}} input
 * @returns {HydroToolError} `ENV_NOT_READY`（不可重试）。
 */
function hydroutilsUnusableError({ io, stateRoot, base, capabilities, pipResult }) {
  const logsDir = join(stateRoot, 'logs')
  const hint = io.platform === 'darwin'
    ? `基底解释器（${base.python}）可能是 hardened runtime：macOS 强制 library validation，只允许加载同 Team ID 签名的动态库，因此 pip 安装的二进制扩展会 dlopen 失败。请改用独立解释器（如 \`uv python install 3.12\`），或在配置里设置 pythonPath 指向非 hardened 的解释器。完整日志见 ${logsDir}。`
    : `venv 已建好且 pip 报告成功，但 hydroutils 无法 import。请查看 ${logsDir} 下的完整日志与 pip stderr 末段，确认是否缺少系统库（cartopy 需要 GEOS/PROJ）或 wheel 与解释器不匹配。`

  return new HydroToolError(ERROR_CODES.ENV_NOT_READY, `环境已安装但无法 import ${IMPORT_CHECK_MODULE}（环境不可用）`, {
    retryable: false,
    details: {
      hint,
      missing: capabilities.missing,
      unknown: capabilities.unknown === true,
      basePython: base.python,
      baseVersion: base.version,
      baseSource: base.source,
      stderrTail: tail(pipResult?.stderr, 500),
      logs: logsDir,
    },
  })
}

/**
 * 构造「取消」错误。
 * @returns {HydroToolError}
 */
function cancellationError() {
  return new HydroToolError(ERROR_CODES.INTERNAL, '环境安装已取消', {
    retryable: true,
    details: { hint: 'tmp 已清理，环境未改变；可重试。' },
  })
}

/**
 * 已取消则抛错（外部 signal 或内部超时控制器都可能已 abort）。
 * @param {AbortSignal} [signal]
 * @returns {void}
 */
function throwIfAborted(signal) {
  if (signal?.aborted === true) throw cancellationError()
}

/**
 * 判断 pip 失败是否属于网络类（决定 retryable 与 hint）。
 * @param {{stdout: string, stderr: string}} result
 * @returns {boolean}
 */
function isNetworkFailure(result) {
  const haystack = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.toLowerCase()
  return NETWORK_MARKERS.some((marker) => haystack.includes(marker))
}

/**
 * 组合 ensure 的公共返回壳（避免漏字段）。
 * @param {Partial<EnsureResult> & {changed: EnsureResult['changed'], elapsedMs: number}} input
 * @returns {EnsureResult}
 */
function ensureResult(input) {
  return {
    ready: false,
    busy: false,
    python: null,
    base: null,
    packages: {},
    capabilities: { plotKinds: [], missing: [], chineseFont: false },
    hints: [],
    warnings: [],
    ...input,
  }
}

/**
 * 取错误里的 `code`（ENOENT / EACCES / EEXIST …）。
 * @param {unknown} error
 * @returns {unknown}
 */
function codeOf(error) {
  return typeof error === 'object' && error !== null && 'code' in error
    ? /** @type {{code: unknown}} */ (error).code
    : undefined
}

/**
 * 加锁；`stateRoot` 尚不存在时先建目录再重试一次。
 *
 * 生产 io 的 `fs.lock` 用 `open(p,'wx')` 独占创建，不会替调用方建父目录；
 * 首次安装（stateRoot 还不存在）必须自己补上。只在 ENOENT 时重试，
 * 其它错误原样抛出（由调用方归一为插件错误）。
 *
 * @param {{io: EnsureIo, lockPath: string, stateRoot: string}} input
 * @returns {Promise<{acquired: true, release(): Promise<void>} | {acquired: false, mtimeMs: number}>}
 */
async function acquireLock({ io, lockPath, stateRoot }) {
  try {
    return await io.fs.lock(lockPath)
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error
    await io.fs.mkdir(stateRoot)
    return io.fs.lock(lockPath)
  }
}

/**
 * 准备插件自有环境（幂等）。
 *
 * @param {EnsureInput} input
 * @returns {Promise<EnsureResult>} 环境状态（busy 时 `ready:false, busy:true`）。
 * @throws {HydroToolError} ENV_NOT_READY / UPSTREAM_ERROR / TIMEOUT / INTERNAL
 */
export async function ensureEnvironment({ config, io, signal, force = false }) {
  const startedAt = io.now()
  /** @param {number} elapsedMs */
  const elapsed = () => io.now() - startedAt
  const stateRoot = config.stateRoot
  const dataRoot = config.dataRoot
  const venvDir = join(dataRoot, 'venv')
  const venvPython = venvPythonPath(venvDir, io.platform)
  const lockPath = join(stateRoot, LOCK_FILE)
  const timeoutMs = Number.isFinite(config.installTimeoutMs) && config.installTimeoutMs > 0
    ? config.installTimeoutMs
    : 900_000

  /** @type {string[]} */
  const warnings = []
  /** @type {string[]} */
  const hints = []
  const changed = { venvCreated: false, packagesInstalled: /** @type {string[]} */ ([]), reused: false }

  /* ── 1. 复用：先实测 import，再决定是否 ready ────────────────── */
  if (force !== true) {
    const state = await readRuntimeState(stateRoot, io)
    if (
      state !== null &&
      isStateUsable(state) &&
      state.fingerprint === fingerprintForState(state) &&
      state.packages?.hydroutils === config.hydroutilsVersion &&
      state.venv?.python === venvPython &&
      (await io.fs.exists(venvPython))
    ) {
      // specs/04 §3.2 步骤 1（P2 验收修订）：isStateUsable 只是"状态文件自洽"，
      // 不证明解释器真的能加载 hydroutils。必须实测一次，否则 darwin hardened
      // runtime 下会出现「ready:true 但所有工具都失败」的假绿。
      const verification = await verifyHydroutilsImport({ io, python: venvPython, signal })
      if (verification.ok === true) {
        return ensureResult({
          ready: true,
          python: venvPython,
          base: state.base ?? null,
          packages: state.packages ?? {},
          capabilities: state.capabilities ?? { plotKinds: [], missing: [], chineseFont: false },
          hints: ['环境已就绪（复用 runtime.json，且实测 import hydroutils 通过），无需重新安装。'],
          changed: { ...changed, reused: true },
          elapsedMs: elapsed(),
        })
      }
      // 实测失败 = 不可用：按可修复处理，继续走重建（不在这里抛错）。
      warnings.push(`现有环境实测 \`import ${IMPORT_CHECK_MODULE}\` 失败（${verification.reason}），视为不可用，将重建。`)
    }
  }

  /* ── 2. 锁：fresh → busy（零写入）；stale → 删锁重试一次 ───────── */
  /** @type {{acquired: true, release(): Promise<void>} | {acquired: false, mtimeMs: number}} */
  let lock
  try {
    lock = await acquireLock({ io, lockPath, stateRoot })
  } catch (error) {
    // 加锁本身失败（权限、磁盘…)也不能裸抛：统一归一成插件错误
    const mapped = mapEnsureFailure(error, {
      timedOut: false,
      canceled: signal?.aborted === true,
      timeoutMs,
      elapsedMs: elapsed(),
    })
    await recordFailure({ io, stateRoot, failure: mapped, elapsedMs: elapsed() })
    throw mapped
  }

  if (lock.acquired !== true) {
    const lockMtime = typeof lock.mtimeMs === 'number' && Number.isFinite(lock.mtimeMs) ? lock.mtimeMs : Number.POSITIVE_INFINITY
    const age = io.now() - lockMtime
    if (age < timeoutMs) {
      const waitedSeconds = Math.max(0, Math.round(age / 1000))
      return ensureResult({
        ready: false,
        busy: true,
        hints: [
          '已有一次环境安装正在进行中，请稍后重试（或用 hydro_workspace({action:"status"}) 查看进度）。',
          `该安装已进行约 ${waitedSeconds} 秒；单次安装上限 ${Math.round(timeoutMs / 1000)} 秒。`,
        ],
        changed,
        elapsedMs: elapsed(),
      })
    }
    // stale：上一次进程可能被强杀，清掉锁再试一次
    try {
      await io.fs.rm(lockPath)
    } catch {
      // 锁可能已被别人清掉；继续尝试加锁
    }
    try {
      lock = await acquireLock({ io, lockPath, stateRoot })
    } catch {
      return ensureResult({
        ready: false,
        busy: true,
        hints: ['环境安装锁无法获取，请稍后重试。'],
        changed,
        elapsedMs: elapsed(),
      })
    }
    if (lock.acquired !== true) {
      return ensureResult({
        ready: false,
        busy: true,
        hints: ['环境安装锁竞争激烈，请稍后重试。'],
        changed,
        elapsedMs: elapsed(),
      })
    }
  }
  const acquiredLock = /** @type {{acquired: true, release(): Promise<void>}} */ (lock)

  /** @type {AbortController} */
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref?.()

  /** 外部取消 → 内部控制器一并 abort，保证正在跑的 pip 被中断。 */
  const onExternalAbort = () => controller.abort()
  signal?.addEventListener?.('abort', onExternalAbort)

  /** @type {string|null} */
  let tmpDir = null

  try {
    // 外部 signal 可能在调用前就已 abort（此时 addEventListener 不会再触发）
    throwIfAborted(signal)
    throwIfAborted(controller.signal)

    /* ── 3. 定位基底解释器（显式配置失败即报错，绝不降级）────────── */
    const base = await locateBasePython({ config, io, signal: controller.signal })
    hints.push(`基底解释器：${base.python}（Python ${base.version}，来源 ${base.source}）。`)
    if (base.source !== 'config') {
      hints.push('基底解释器只用于创建 venv；插件工具永远跑在自管 venv 里。')
    }

    /* ── 4. 先建到 venv.tmp-<8hex>（绝不直接写目标目录）──────────── */
    await io.fs.mkdir(dataRoot)
    tmpDir = join(dataRoot, `venv.tmp-${randomSuffix()}`)
    const tmpPython = venvPythonPath(tmpDir, io.platform)

    const created = await io.run([base.python, '-m', 'venv', tmpDir], { signal: controller.signal })
    throwIfAborted(controller.signal)
    if (created.code !== 0) {
      throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, `创建 venv 失败（退出码 ${created.code}）`, {
        retryable: false,
        details: {
          hint: `请检查 dataRoot（${dataRoot}）是否可写，以及基底解释器是否带 venv 模块。`,
          stderrTail: tail(created.stderr, 500),
        },
      })
    }

    /* ── 5. pip install（一次，不先升级 pip，避免多重失败点）─────── */
    const spec = `hydroutils==${config.hydroutilsVersion}`
    /** @type {string[]} */
    const pipArgv = [tmpPython, '-m', 'pip', 'install', '--disable-pip-version-check', spec]
    if (typeof config.pipIndexUrl === 'string' && config.pipIndexUrl !== '') {
      pipArgv.push('--index-url', config.pipIndexUrl)
    }

    const pip = await io.run(pipArgv, { signal: controller.signal })
    throwIfAborted(controller.signal)
    if (pip.code !== 0) {
      const logsDir = await writePipLog({ io, stateRoot, argv: pipArgv, result: pip, spec })
      const network = isNetworkFailure(pip)
      const hint = network
        ? `疑似网络问题：请在配置里设置 pipIndexUrl 指向可用镜像源后重试。完整日志见 ${logsDir}。`
        : `安装可能在编译依赖时失败（cartopy 需要 GEOS/PROJ 系统库）。完整日志见 ${logsDir}；也可设置 pipIndexUrl 换源重试。`
      throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, `pip 安装 ${spec} 失败（退出码 ${pip.code}）`, {
        retryable: network,
        details: {
          hint,
          stderrTail: tail(pip.stderr, 500),
          stdoutTail: tail(pip.stdout, 500),
          logs: logsDir,
        },
      })
    }

    /* ── 6. 探测能力（失败不等于安装失败）────────────────────────── */
    const capabilities = await probeCapabilities({ python: tmpPython, io, signal: controller.signal })
    throwIfAborted(controller.signal)
    for (const warning of capabilities.warnings ?? []) warnings.push(warning)

    /* ── 7. 硬否决：hydroutils 不可 import 即环境不可用（specs/04 §3.4）── */
    // 只要探测结果把 hydroutils 列进 missing，就必须失败——**即使**
    // capabilities.unknown 为 true。这正是「venv 建好、pip 报告成功，但二进制
    // 扩展 dlopen 失败」的假绿形态；unknown 不能掩盖它。
    const hydroutilsMissing = capabilities.missing.includes(IMPORT_CHECK_MODULE)
    const hydroutilsVersion = capabilities.packages?.[IMPORT_CHECK_MODULE]
    const hydroutilsVersionKnown = typeof hydroutilsVersion === 'string' && hydroutilsVersion !== ''
    if (hydroutilsMissing || (capabilities.unknown !== true && hydroutilsVersionKnown === false)) {
      // 把 pip 的完整输出落盘，供 darwin 的签名问题 / 其它平台的缺库问题排障。
      await writePipLog({ io, stateRoot, argv: pipArgv, result: pip, spec })
      throw hydroutilsUnusableError({ io, stateRoot, base, capabilities, pipResult: pip })
    }

    if (capabilities.unknown === true) {
      // 仅当 hydroutils 未被报告缺失时才会到这里：保留「探测失败 ≠ 安装失败」的降级。
      warnings.push('能力探测失败（unknown）：环境已安装但无法确认可作为能力依据。')
    } else if (hydroutilsVersion !== config.hydroutilsVersion) {
      warnings.push(`探测到的 hydroutils 版本 ${hydroutilsVersion} 与期望 ${config.hydroutilsVersion} 不一致。`)
    }

    /* ── 8. 原子就位：删旧 venv → rename(tmp → venv) ─────────────── */
    if (await io.fs.exists(venvDir)) await io.fs.rm(venvDir)
    await io.fs.rename(tmpDir, venvDir)
    tmpDir = null
    changed.venvCreated = true
    changed.packagesInstalled = [spec]
    hints.push('环境已就绪：hydroutils 及其依赖已装入插件自有 venv。')

    /* ── 9. 写 runtime.json（含指纹）────────────────────────────── */
    /** @type {Record<string, string>} */
    const packages = { ...(capabilities.packages ?? {}) }
    if (typeof packages.hydroutils !== 'string' || packages.hydroutils === '') {
      packages.hydroutils = config.hydroutilsVersion
    }

    /** @type {any} */
    const state = {
      schemaVersion: SCHEMA_VERSION,
      base: { python: base.python, version: base.version, source: base.source },
      venv: { python: venvPython, createdAt: new Date(io.now()).toISOString() },
      packages,
      capabilities: {
        plotKinds: capabilities.plotKinds,
        missing: capabilities.missing,
        chineseFont: capabilities.chineseFont,
        ...(capabilities.unknown === true ? { unknown: true } : {}),
        ...(capabilities.warnings?.length ? { warnings: capabilities.warnings } : {}),
      },
      fingerprint: '',
    }
    state.fingerprint = fingerprintForState(state)
    await writeRuntimeState(stateRoot, state, io)

    return ensureResult({
      ready: true,
      python: venvPython,
      base: state.base,
      packages,
      capabilities: state.capabilities,
      hints,
      changed,
      elapsedMs: elapsed(),
      warnings,
    })
  } catch (error) {
    // 失败 / 取消：清 tmp，旧 venv 保持不动
    if (tmpDir !== null) {
      try {
        await io.fs.rm(tmpDir)
      } catch {
        // 清理失败不掩盖原始错误
      }
    }

    const mapped = mapEnsureFailure(error, {
      timedOut,
      canceled: signal?.aborted === true || controller.signal.aborted === true,
      timeoutMs,
      elapsedMs: elapsed(),
    })
    await recordFailure({ io, stateRoot, failure: mapped, elapsedMs: elapsed() })
    throw mapped
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onExternalAbort)
    try {
      await acquiredLock.release()
    } catch {
      // 释放锁失败不应掩盖主流程结果
    }
  }
}

/**
 * 把任意失败映射为稳定错误码（specs/04 §4）。
 *
 * @param {unknown} error
 * @param {{timedOut: boolean, canceled: boolean, timeoutMs: number, elapsedMs: number}} context
 * @returns {HydroToolError}
 */
function mapEnsureFailure(error, { timedOut, canceled, timeoutMs, elapsedMs }) {
  const timeoutError = () => new HydroToolError(ERROR_CODES.TIMEOUT, `环境安装超时（${Math.round(timeoutMs / 1000)} 秒）`, {
    retryable: true,
    details: { hint: '安装已用时过长：可重试，或设置 pipIndexUrl 换成更快的镜像。', elapsedMs },
  })

  // 超时优先于取消：超时会在两步之间把内部 controller 置为 aborted，
  // 此时 throwIfAborted 抛出的 INTERNAL 只是表象，真正原因是超时。
  if (timedOut && (isHydroToolError(error) === false || error.code === ERROR_CODES.INTERNAL)) return timeoutError()
  if (isHydroToolError(error)) return error
  if (canceled || (error instanceof Error && error.name === 'AbortError')) return cancellationError()

  const message = error instanceof Error ? error.message : String(error)
  return new HydroToolError(ERROR_CODES.INTERNAL, `环境安装失败：${message}`, {
    retryable: true,
    details: { hint: 'tmp 已清理，旧环境未改变；可稍后重试。', elapsedMs },
  })
}

/**
 * 把 pip 失败的完整输出落到 `<stateRoot>/logs/pip-<ts>.log`（best-effort）。
 *
 * @param {{io: EnsureIo, stateRoot: string, argv: string[], result: {stdout: string, stderr: string}, spec: string}} input
 * @returns {Promise<string>} 日志目录（即使写失败也返回，供 hint 引用）。
 */
async function writePipLog({ io, stateRoot, argv, result, spec }) {
  const logsDir = join(stateRoot, 'logs')
  try {
    await io.fs.mkdir(logsDir)
    const lines = [
      `# hydroutils 安装日志`,
      `spec: ${spec}`,
      `argv: ${argv.join(' ')}`,
      '',
      '## stdout',
      result.stdout ?? '',
      '',
      '## stderr',
      result.stderr ?? '',
      '',
    ]
    await io.fs.writeFile(join(logsDir, `pip-${io.now()}.log`), lines.join('\n'))
  } catch {
    // 日志写不出不改变失败分类
  }
  return logsDir
}

/**
 * 写失败记录（best-effort）：让下次 status 能说明「上次为什么失败」。
 *
 * @param {{io: EnsureIo, stateRoot: string, failure: HydroToolError, elapsedMs: number}} input
 * @returns {Promise<void>}
 */
async function recordFailure({ io, stateRoot, failure, elapsedMs }) {
  try {
    await io.fs.mkdir(stateRoot)
    const record = {
      schemaVersion: 1,
      at: new Date(io.now()).toISOString(),
      code: failure.code,
      message: failure.message,
      retryable: failure.retryable,
      elapsedMs,
    }
    await io.fs.writeFile(join(stateRoot, FAILURE_FILE), `${JSON.stringify(record, null, 2)}\n`)
  } catch {
    // 失败记录是诊断辅助，不允许影响主流程
  }
}