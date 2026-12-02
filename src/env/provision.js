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
 * 5. <tmp>/bin/python -m pip install --no-deps <packaging/requirements.lock.txt 的 105 个包>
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
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ERROR_CODES, HydroToolError, isHydroToolError } from '../bridge/errors.js'
import { locateBasePython } from './locate.js'
import {
  SCHEMA_VERSION,
  STATE_FILE,
  computeFingerprint,
  fingerprintForState,
  isStateUsable,
  readRuntimeState,
  writeRuntimeState,
} from './runtime-state.js'
import { LOCK_PACKAGES } from './lock.js'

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

/** 安装进度文件名（位于 stateRoot，供 status 展示「准备中」与剩余时间）。 */
export const PROGRESS_FILE = 'provision-progress.json'

/**
 * 运行期依赖清单（specs/04 §3.2 步骤 5b / specs/10 §2.4）。
 *
 * rev3 起不再手写这个数组：清单来自 `src/env/lock.js`（由
 * `packaging/requirements.lock.txt` 编译），它已经是**逐个 import 验证过的闭包**，
 * 覆盖 A 域（hydroutils）与 B 域（hydrodataset / hydrodatasource / aqua_fetch）。
 *
 * 为什么不用 `pip install hydroutils hydrodataset` 让 pip 自己解析：
 * 1. hydroutils 把 mkdocs/mkdocstrings/gitpython/numba/rich/tqdm 声明成运行时依赖；
 * 2. hydrodataset 声明 `aqua-fetch[all]`、`dask[complete]`、`bokeh`、`s3fs`，
 *    hydrodatasource 声明 `eccodes`、`psycopg2-binary`、`geopandas`、`polars`、`pygeohydro`。
 * 全闭包实测装出 1.3 GB，其中约 870 MB 运行期永不 import。因此固定 `--no-deps`。
 */
export const SLIM_DEPENDENCIES = LOCK_PACKAGES

/**
 * 本次安装要用的包清单：锁文件为准，只允许 `config.hydroutilsVersion` 覆盖 hydroutils 一项。
 *
 * 覆盖的理由：`hydroutilsVersion` 是用户可见配置（配置面板里能改），改了必须生效；
 * 其余 103 项**不允许**被任何配置覆盖——否则"锁文件是唯一权威"就破了。
 *
 * @param {{hydroutilsVersion?: string}} [config]
 * @returns {string[]} `name==version` 列表。
 */
export function lockSpecsFor(config) {
  const version = typeof config?.hydroutilsVersion === 'string' && config.hydroutilsVersion.trim() !== ''
    ? config.hydroutilsVersion.trim()
    : null
  if (version === null) return [...LOCK_PACKAGES]
  return LOCK_PACKAGES.map((spec) => (spec.toLowerCase().startsWith('hydroutils==') ? `hydroutils==${version}` : spec))
}

/**
 * 进度阶段 → 百分比（specs/04 §3.5 A3）。
 *
 * 每阶段只更新一次，不做精细进度条：目的是让 `status` 能说
 * 「正在准备 + 约剩 N 秒」，而不是实时百分比。
 *
 * @type {Readonly<Record<string, number>>}
 */
export const PROVISION_STAGES = Object.freeze({
  locate: 5,
  venv: 15,
  install: 60,
  prune: 80,
  probe: 90,
  done: 100,
})

/** pip 网络类失败的特征串（小写比较）。 */
const NETWORK_MARKERS = ['could not find a version', 'connection', 'temporary failure', 'timed out', 'ssl']

/**
 * 装完之后必须能 import 的模块（specs/10 §2.4 验收 import）。
 *
 * 每一项都对应一个能力域，缺一项就说明锁文件与代码不同步：
 * - `hydroutils`  → A 域（inspect/diagnose/plot/convert）
 * - `hydrodataset` → B 域公开数据集 + 27 个 reader 的别名表
 * - `hydrodatasource.reader.data_source` → B 域自制/长序列/洪场次 reader
 * - `aqua_fetch`  → 公开数据集下载（CAMELS 系列）
 *
 * 用**点号模块路径**而不是发行包名：`import hydrodatasource` 只执行空的 `__init__`，
 * 真正的 reader 在子模块里，历史上就出过"顶层 import 通过、用起来才炸"的假绿。
 *
 * @type {readonly string[]}
 */
export const REQUIRED_IMPORTS = Object.freeze([
  'hydroutils',
  'hydrodataset',
  'hydrodatasource.reader.data_source',
  'hydrodatasource.cleaner.streamflow_cleaner',
  'aqua_fetch',
])

/**
 * 快速路径可用性验证的模块（specs/04 §3.2 步骤 1）。
 *
 * 必须覆盖**全部能力域的入口模块**，否则会重演 P4 的假绿：老用户的 venv 里
 * 只有 `hydroutils`，快速路径判「就绪」，直到真的调用数据工具才失败。
 *
 * `IMPORT_CHECK_MODULE` 是第一项（`hydroutils` 自带二进制扩展，能同时覆盖
 * 「包缺失」与「dlopen 签名不匹配」两类失败），其余有序，保证错误信息稳定。
 *
 * @type {readonly string[]}
 */
export const IMPORT_CHECK_MODULES = Object.freeze([...REQUIRED_IMPORTS])

/**
 * 快速路径实际执行的 `-c` 脚本。**导出的常量**：测试要断言"真的检查了这几项"，
 * 不能在测试里重抄一遍字符串（那样两边一起改错也测不出来）。
 *
 * 每项导入前先往 stderr 写 `checking <module>`：任何失败（缺包、dlopen 签名冲突、
 * 二进制不匹配）都能定位到**具体是哪一项**，而不是只给一句"退出码 1"。
 * 顺序导入保证失败点之前的模块都是可用的，所以最后一条 marker 就是罪魁。
 */
export const IMPORT_CHECK_SCRIPT = [
  'import sys',
  `for name in ${JSON.stringify([...IMPORT_CHECK_MODULES])}:`,
  "    sys.stderr.write('checking ' + name + '\\n')",
  '    __import__(name)',
].join('\n')

/** 快速路径验证超时（首次 import 会连带 matplotlib / polars，冷启动可达数十秒）。 */
const IMPORT_CHECK_TIMEOUT_MS = 60_000

/** A 域入口模块单名（版本比对与硬否决文案专用；快速路径统一用 {@link IMPORT_CHECK_SCRIPT}）。 */
const IMPORT_CHECK_MODULE = 'hydroutils'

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
 * @property {boolean} [slimEnvironment] - 默认 true：最小依赖安装 + 清理（specs/04 §3.2 步骤 5）。
 * @property {boolean} [autoProvision] - 默认 true：插件激活即后台准备（specs/04 §3.5）。
 * @property {boolean} [allowBundledPythonOnDarwin]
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
 *   realpath?(p: string): Promise<string>,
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
 * 进度文件 / 准备中快照 / venv 瘦身（specs/04 §3.2 步骤 5c · §3.5 A3）
 * ------------------------------------------------------------------ */

/**
 * 写一次安装进度（best-effort：写失败绝不影响安装主流程）。
 *
 * 阶段是粗粒度的：`locate → venv → install → prune → probe → done`，
 * 目的是让并发调用 `status` 的会话能回答「在干嘛、大概还要多久」。
 *
 * @param {{io: EnsureIo, stateRoot: string, startedAt: number, stage: string, message: string}} input
 * @returns {Promise<void>}
 */
async function writeProgress({ io, stateRoot, startedAt, stage, message }) {
  try {
    await io.fs.mkdir(stateRoot)
    /** @type {Record<string, unknown>} */
    const record = {
      stage,
      percent: PROVISION_STAGES[stage] ?? 0,
      startedAt: new Date(startedAt).toISOString(),
      message,
      updatedAt: new Date(io.now()).toISOString(),
    }
    await io.fs.writeFile(join(stateRoot, PROGRESS_FILE), `${JSON.stringify(record, null, 2)}\n`)
  } catch {
    // 进度是辅助信息：写不出来只影响可见性，不影响安装
  }
}

/**
 * 把 ISO 字符串 / 毫秒数归一为毫秒时间戳。
 * @param {unknown} value
 * @returns {number|null}
 */
function toMillis(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 把百分比夹到 0–100；非法值按 0。
 * @param {unknown} value
 * @returns {number}
 */
function clampPercent(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  return Math.min(100, Math.max(0, parsed))
}

/**
 * 用「已用时 × 剩余百分比 / 已完成百分比」粗估剩余秒数。
 *
 * 这是刻意做的**粗估**：阶段百分比本身是阶梯（5/15/60/80/90/100），
 * 只要求量级可用（例如「约剩 90 秒」），不承诺精度。拿不到就返回 null，
 * 由调用方给不带秒数的提示。
 *
 * @param {{startedAt: number|null, now: number, percent: number}} input
 * @returns {number|null}
 */
function estimateEtaSeconds({ startedAt, now, percent }) {
  if (startedAt === null || percent <= 0 || percent >= 100) return null
  const elapsedMs = Math.max(0, now - startedAt)
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null
  const seconds = (elapsedMs * (100 - percent)) / percent / 1000
  if (!Number.isFinite(seconds) || seconds < 0) return null
  return Math.round(seconds)
}

/**
 * 「准备中」快照（`status` 的 `provisioning` 字段来源，specs/05 §2.2）。
 * @typedef {object} ProvisioningSnapshot
 * @property {true} active
 * @property {string|null} stage
 * @property {number} percent
 * @property {number|null} etaSeconds
 */

/**
 * 只读地读取「是否正在准备环境」。
 *
 * 判定为「准备中」需要三个条件同时成立（缺一即视为没有在准备）：
 *   1. 进度文件存在且阶段不是 `done` / `failed`；
 *   2. 进度在 `installTimeoutMs` 内更新过（进程被强杀留下的陈旧进度不算）；
 *   3. `ensure.lock` 仍存在——它证明真的有一次 ensure 在持有锁；
 *      取消/卸载/崩溃后锁会被释放，进度文件残留也不会误报「正在准备」。
 *
 * 绝不抛错：任何读写异常都返回 null（`status` 必须永不失败）。
 *
 * @param {{stateRoot: string, io: EnsureIo, installTimeoutMs?: number}} input
 * @returns {Promise<ProvisioningSnapshot|null>} 准备中返回快照，否则 null。
 */
export async function readProvisioning({ stateRoot, io, installTimeoutMs }) {
  const timeoutMs = Number.isFinite(installTimeoutMs) && Number(installTimeoutMs) > 0
    ? Number(installTimeoutMs)
    : 900_000

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(await io.fs.readFile(join(stateRoot, PROGRESS_FILE)))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const record = /** @type {Record<string, unknown>} */ (parsed)
  const stage = typeof record.stage === 'string' && record.stage !== '' ? record.stage : null
  if (stage === null || stage === 'done' || stage === 'failed') return null

  const updatedAt = toMillis(record.updatedAt)
  if (updatedAt === null) return null
  const age = Math.max(0, io.now() - updatedAt)
  if (!(age < timeoutMs)) return null

  let running = false
  try {
    running = (await io.fs.exists(join(stateRoot, LOCK_FILE))) === true
  } catch {
    running = false
  }
  if (!running) return null

  const percent = clampPercent(record.percent)
  const startedAt = toMillis(record.startedAt)
  return {
    active: true,
    stage,
    percent,
    etaSeconds: estimateEtaSeconds({ startedAt, now: io.now(), percent }),
  }
}

/** 递归清理的最大深度（site-packages 实际只有 3–5 层，留足余量即可）。 */
const PRUNE_MAX_DEPTH = 16

/** 任意层级都要删除的目录名（包内测试与字节码）。 */
const NESTED_JUNK_NAMES = new Set(['tests', 'test', '__pycache__'])

/**
 * 解析真实路径；I/O 未提供 `realpath` 或解析失败时返回 null。
 *
 * `realpath` 是「不跟随逃逸符号链接」这一安全护栏的唯一可靠依据：
 * 词法检查（`startsWith`）挡不住 `pkg/tests -> /somewhere/else` 这类链接。
 *
 * @param {EnsureIo} io
 * @param {string} target
 * @returns {Promise<string|null>}
 */
async function realpathOf(io, target) {
  try {
    if (typeof io.fs?.realpath !== 'function') return null
    const resolved = await io.fs.realpath(target)
    return typeof resolved === 'string' && resolved !== '' ? resolved : null
  } catch {
    return null
  }
}

/**
 * `targetReal` 是否确实位于 `rootReal` 之下（两者都应是 realpath 归一后的绝对路径）。
 * @param {string} rootReal
 * @param {string} targetReal
 * @returns {boolean}
 */
function isWithinRealRoot(rootReal, targetReal) {
  if (targetReal === rootReal) return true
  const rel = relative(rootReal, targetReal)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 递归清理某个 site-packages 目录（specs/04 §3.2 步骤 5c）。
 *
 * 删除规则：
 *   - **任意层级**名为 `tests` / `test` / `__pycache__` 的条目（实测真实 venv 里
 *     嵌套 `tests/` 共 61 个、约 156 MB，是瘦身的最大头）；
 *   - 仅**顶层**的 `pip/` 与 `pip-*.dist-info/`（更深的同名目录不一定是 pip 本体）。
 *
 * 安全护栏：
 *   1. 只在传入的 site-packages 目录内走动；
 *   2. 每个候选路径先 `realpath`，确认仍在 site-packages 的真实路径之下，否则
 *      **不跟随、也不删除**（逃逸符号链接原样保留）；
 *   3. 单条失败继续（best-effort）；深度上限防止病态链接成环。
 *
 * `bytecodeOnly` 用于「探测成功后的第二次清扫」：此时只删 `__pycache__`
 * （probe 自己 import 时会重新生成 .pyc，实测约 43 MB），不再碰 `tests/`。
 *
 * @param {{io: EnsureIo, dir: string, realRoot: string, removed: string[], bytecodeOnly?: boolean, depth?: number}} input
 * @returns {Promise<void>}
 */
async function pruneSitePackagesTree({ io, dir, realRoot, removed, bytecodeOnly = false, depth = 0 }) {
  if (depth > PRUNE_MAX_DEPTH) return

  /** @type {string[]} */
  let entries
  try {
    entries = await io.fs.readdir(dir)
  } catch {
    return
  }

  const topLevel = depth === 0
  for (const name of entries) {
    const child = join(dir, name)
    const junk = bytecodeOnly ? name === '__pycache__' : NESTED_JUNK_NAMES.has(name)
    const topLevelPip = !bytecodeOnly && topLevel && (name === 'pip' || /^pip-.*\.dist-info$/.test(name))
    if (!junk && !topLevelPip) {
      // 既不是要删的条目，也不是目录 → 无需再 stat；目录才需要继续下钻
      const stats = await safeStat(io, child)
      if (stats === null || stats.isDirectory !== true) continue
      const childReal = await realpathOf(io, child)
      if (childReal === null || !isWithinRealRoot(realRoot, childReal)) continue
      await pruneSitePackagesTree({ io, dir: child, realRoot, removed, bytecodeOnly, depth: depth + 1 })
      continue
    }

    // 待删候选：先做逃逸校验，确认没有跳出 site-packages
    const targetReal = await realpathOf(io, child)
    if (targetReal === null || !isWithinRealRoot(realRoot, targetReal)) continue
    try {
      await io.fs.rm(child)
      removed.push(child)
    } catch {
      // 单个条目删不掉不影响其余清理
    }
  }
}

/**
 * 无 `realpath` 时的降级清理：只处理 site-packages 顶层（不递归、不跟随链接）。
 *
 * 之所以这里不需要 realpath 护栏：`fs.rm` 对符号链接是 lstat 语义（删链接本身），
 * 而且我们不进入任何子目录，因此不存在「跳到 site-packages 之外删除」的路径。
 *
 * @param {{io: EnsureIo, sitePackages: string, removed: string[]}} input
 * @returns {Promise<void>}
 */
async function pruneTopLevelOnly({ io, sitePackages, removed }) {
  /** @type {string[]} */
  let entries
  try {
    entries = await io.fs.readdir(sitePackages)
  } catch {
    return
  }
  for (const name of entries) {
    const junk = NESTED_JUNK_NAMES.has(name) || name === 'pip' || /^pip-.*\.dist-info$/.test(name)
    if (!junk) continue
    const child = join(sitePackages, name)
    try {
      await io.fs.rm(child)
      removed.push(child)
    } catch {
      // 单条失败不影响其余
    }
  }
}

/**
 * `stat` 的安全包装（条目可能刚被删/无权限）。
 * @param {EnsureIo} io
 * @param {string} target
 * @returns {Promise<{isDirectory: boolean, isFile: boolean}|null>}
 */
async function safeStat(io, target) {
  try {
    return await io.fs.stat(target)
  } catch {
    return null
  }
}

/**
 * 瘦身：删除 venv 里装完就不再需要的东西（specs/04 §3.2 步骤 5c）。
 *
 * 删除清单（全部 best-effort，删不掉也不失败）：
 *   - **任意层级**的 `tests/`、`test/`、`__pycache__/`（见 {@link pruneSitePackagesTree}）；
 *   - **仅顶层**的 `pip/` 与 `pip-*.dist-info/`；
 *   - venv 的 `bin/pip*`（win32 为 `Scripts/pip*.exe`）。
 *
 * 为什么递归删 `tests/` 是**不可逆**的取舍：真实 venv 里嵌套 `tests/` 共 61 个、
 * 约 156 MB，是 386 MB → 212 MB 的全部来源；依据是「运行时不会 import 包内测试
 * 目录」（pip 的 wheel 里测试目录只是打包副产物）。它由两道证据兜底：
 *   1. 清理之后才做 `probeCapabilities`——真削到运行必需件会立刻 `ENV_NOT_READY`；
 *   2. 真机冒烟（`scripts/smoke-ensure.mjs`）会跑 import + 绘图 + 指标计算。
 * 若某天某个包真把 `test` 当运行时模块，把 `slimEnvironment` 设为 `false` 重建即可。
 *
 * **绝不触碰** `bin/python*` 与任何非测试类包。pip 被删后无法在 venv 内自升级，
 * 修复方式是重建 venv（`ensure` 会原子替换）。
 *
 * 布局差异：posix 是 `<venv>/lib/python3.X/site-packages`（可能多个 python 目录），
 * win32 是 `<venv>/Lib/site-packages`。
 *
 * @param {{io: EnsureIo, venvDir: string, platform: string, bytecodeOnly?: boolean}} input
 *   `bytecodeOnly`：只清扫 `__pycache__`（探测成功后的第二次清扫用）。
 * @returns {Promise<string[]>} 实际删除的路径（供 hint 与测试断言）。
 */
async function pruneVenv({ io, venvDir, platform, bytecodeOnly = false }) {
  /** @type {string[]} */
  const removed = []
  const isWindows = platform === 'win32'

  /** @type {string[]} */
  const sitePackagesDirs = []
  if (isWindows) {
    sitePackagesDirs.push(join(venvDir, 'Lib', 'site-packages'))
  } else {
    try {
      const libDir = join(venvDir, 'lib')
      for (const name of await io.fs.readdir(libDir)) {
        sitePackagesDirs.push(join(libDir, name, 'site-packages'))
      }
    } catch {
      // 没有 lib/ 或读不动：没有可清理的 site-packages
    }
  }

  for (const sitePackages of sitePackagesDirs) {
    const realRoot = await realpathOf(io, sitePackages)
    if (realRoot === null) {
      // 拿不到 realpath 就无法证明「没有跟随逃逸链接」，因此**不做递归**，
      // 只清顶层（删 symlink 只会删链接本身，不会动目标，所以顶层仍安全）。
      io.logger?.warn?.(
        `hydrosystem: 无法解析 ${sitePackages} 的真实路径，跳过递归清理（仅清顶层）。`,
      )
      if (!bytecodeOnly) await pruneTopLevelOnly({ io, sitePackages, removed })
      continue
    }
    await pruneSitePackagesTree({ io, dir: sitePackages, realRoot, removed, bytecodeOnly })
  }

  if (bytecodeOnly) return removed

  // venv 自带的 pip 脚本（bin/pip、bin/pip3、bin/pip3.12、Scripts/pip.exe …）。
  // 正则刻意只匹配 pip 本身，绝不动 python / python3.12。
  const binDir = join(venvDir, isWindows ? 'Scripts' : 'bin')
  /** @type {string[]} */
  let binEntries = []
  try {
    binEntries = await io.fs.readdir(binDir)
  } catch {
    binEntries = []
  }
  for (const name of binEntries) {
    if (!/^pip(\d+(\.\d+)*)?(\.exe)?$/i.test(name)) continue
    const target = join(binDir, name)
    try {
      await io.fs.rm(target)
      removed.push(target)
    } catch {
      // 同上
    }
  }

  return removed
}

/* ------------------------------------------------------------------ *
 * ensureEnvironment —— 快速路径实测 / 硬否决 / 锁 / 装配 / 失败分类
 * ------------------------------------------------------------------ */

/**
 * 「用**当前配置**重算出的期望指纹」。
 *
 * 与 {@link fingerprintForState}（用**状态自身**记录复算）配对使用：
 *   - 自身复算 = 状态文件没被手改、packages 没被换掉；
 *   - 配置复算 = 这一次调用想要的指纹（含 `slimEnvironment`）。
 * 两者都等于 `state.fingerprint` 才允许复用，缺一不可。
 *
 * @param {{state: any, config: EnsureConfig}} input
 * @returns {string} 期望指纹。
 */
function expectedFingerprintFor({ state, config }) {
  return computeFingerprint({
    baseVersion: typeof state?.base?.version === 'string' ? state.base.version : '',
    hydroutilsVersion: typeof state?.packages?.hydroutils === 'string' ? state.packages.hydroutils : '',
    packages: state?.packages ?? {},
    slimEnvironment: config.slimEnvironment !== false,
  })
}

/**
 * 快速路径的轻量可用性验证（specs/04 §3.2 步骤 1 / TC-04-21·22·33·34）。
 *
 * 只起**一次**短命子进程：`<venv python> -c <IMPORT_CHECK_SCRIPT>`，
 * 脚本依次 import 四个能力域入口（见 {@link IMPORT_CHECK_MODULES}）。
 * 这是「runtime.json + venv 文件存在」之外唯一能证明环境真的可用的证据：
 * darwin 上 hardened runtime 解释器会把 pip wheel 拒绝在 `dlopen`，
 * 而 pip 与 venv 都会报告成功。
 *
 * **不抛业务错误**：非 0 / 超时 / 起不来都返回 `{ ok:false, reason }`，
 * 由 ensure 决定「视为不可用并重建」（而不是直接失败——旧环境可能是可修复的）。
 * 只有取消（signal abort）会抛出，交由调用方归一为 INTERNAL。
 *
 * @param {{io: EnsureIo, python: string, signal?: AbortSignal}} input
 * @returns {Promise<{ok: true, missing: string[]} | {ok: false, reason: string, missing: string[]}>} 验证结果。
 * @throws {HydroToolError} 取消时为 INTERNAL（retryable）。
 */
async function verifyRequiredImports({ io, python, signal }) {
  throwIfAborted(signal)

  /** @type {{code: number, stdout: string, stderr: string}} */
  let result
  try {
    result = await io.run([python, '-c', IMPORT_CHECK_SCRIPT], {
      timeoutMs: IMPORT_CHECK_TIMEOUT_MS,
      signal,
    })
  } catch (error) {
    if (signal?.aborted === true) throw cancellationError()
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `无法启动验证子进程：${message}`, missing: /** @type {string[]} */ ([]) }
  }

  // 生产 run 在取消/超时后可能以 code:null 正常返回，先看取消再看退出码。
  throwIfAborted(signal)
  if (result !== null && typeof result === 'object' && result.code === 0) {
    return { ok: true, missing: /** @type {string[]} */ ([]) }
  }

  const code = result !== null && typeof result === 'object' ? result.code : 'unknown'
  const stderrTail = tail(result?.stderr, 300)
  const missing = missingModulesFrom(stderrTail)
  return {
    ok: false,
    reason: stderrTail === '' ? `退出码 ${code}` : `退出码 ${code}：${stderrTail}`,
    missing,
  }
}

/**
 * 从 Python 的 stderr 里挖出**失败的那一项**。
 *
 * 三级线索，命中即返回：
 *   1. 脚本自己写的进度 marker（`checking <module>`）——最准，能覆盖 dlopen 之类
 *      与"缺包"无关的失败；
 *   2. `ModuleNotFoundError: No module named 'x'`——手工跑脚本排障时常见；
 *   3. 都挖不到就报第一项（`hydroutils`）：顺序导入保证它是"最早可能出错"的一项，
 *      报它比报空更有用。
 *
 * @param {string} stderr
 * @returns {string[]} 至多一项。
 */
function missingModulesFrom(stderr) {
  const markers = [...String(stderr).matchAll(/^checking (\S+)$/gm)]
  if (markers.length > 0) return [markers[markers.length - 1][1]]

  const named = /No module named '([^']+)'/.exec(String(stderr))
  if (named !== null) return [named[1]]

  return IMPORT_CHECK_MODULES.length > 0 ? [IMPORT_CHECK_MODULES[0]] : []
}

/**
 * 构造「hydroutils 不可 import」的硬否决错误（specs/04 §3.4 硬否决 / §4）。
 *
 * hint 按平台分化：
 * - darwin：点明 hardened runtime 与 wheel 签名冲突，建议换独立解释器或设 pythonPath；
 * - 其它平台：指向 `<stateRoot>/logs/` 与 pip stderr 末段。
 * - 若本次走了瘦身（`slim`）：在最前面追加「把 slimEnvironment 设为 false 重试」。
 *
 * @param {{io: EnsureIo, stateRoot: string, base: {python: string, version: string, source: string}, capabilities: Capabilities, pipResult: {stdout: string, stderr: string}, slim?: boolean}} input
 * @returns {HydroToolError} `ENV_NOT_READY`（不可重试）。
 */
function hydroutilsUnusableError({ io, stateRoot, base, capabilities, pipResult, slim = false }) {
  const logsDir = join(stateRoot, 'logs')
  const platformHint = io.platform === 'darwin'
    ? `基底解释器（${base.python}）可能是 hardened runtime：macOS 强制 library validation，只允许加载同 Team ID 签名的动态库，因此 pip 安装的二进制扩展会 dlopen 失败。请改用独立解释器（如 \`uv python install 3.12\`），或在配置里设置 pythonPath 指向非 hardened 的解释器。完整日志见 ${logsDir}。`
    : `venv 已建好且 pip 报告成功，但 hydroutils 无法 import。请查看 ${logsDir} 下的完整日志与 pip stderr 末段，确认是否缺少系统库（cartopy 需要 GEOS/PROJ）或 wheel 与解释器不匹配。`
  // 瘦身削过头是最容易自救的一类失败（specs/04 §4）：把「改配置重试」放在 hint 最前面。
  const hint = slim
    ? `瘦身（slimEnvironment）可能削掉了必需文件，请把 slimEnvironment 设为 false 后重试（会自动重建 venv）。${platformHint}`
    : platformHint

  return new HydroToolError(ERROR_CODES.ENV_NOT_READY, `环境已安装但无法 import ${IMPORT_CHECK_MODULE}（环境不可用）`, {
    retryable: false,
    details: {
      hint,
      slim,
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
      // 配置指纹：瘦身开关变了也必须重建（TC-04-32）
      state.fingerprint === expectedFingerprintFor({ state, config }) &&
      state.packages?.hydroutils === config.hydroutilsVersion &&
      state.venv?.python === venvPython &&
      (await io.fs.exists(venvPython))
    ) {
      // specs/04 §3.2 步骤 1（P2 验收修订）：isStateUsable 只是"状态文件自洽"，
      // 不证明解释器真的能加载 hydroutils。必须实测一次，否则 darwin hardened
      // runtime 下会出现「ready:true 但所有工具都失败」的假绿。
      const verification = await verifyRequiredImports({ io, python: venvPython, signal })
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
      const missingNote = verification.missing.length === 0
        ? ''
        : `，缺少 ${verification.missing.join(', ')}`
      warnings.push(
        `现有环境实测必需依赖导入失败（${verification.reason}${missingNote}），视为不可用，将重建。`,
      )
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
    await writeProgress({ io, stateRoot, startedAt, stage: 'locate', message: '正在定位可用的 Python 解释器' })
    const base = await locateBasePython({ config, io, signal: controller.signal })
    hints.push(`基底解释器：${base.python}（Python ${base.version}，来源 ${base.source}）。`)
    if (base.source !== 'config') {
      hints.push('基底解释器只用于创建 venv；插件工具永远跑在自管 venv 里。')
    }

    /* ── 4. 先建到 venv.tmp-<8hex>（绝不直接写目标目录）──────────── */
    await writeProgress({ io, stateRoot, startedAt, stage: 'venv', message: '正在创建插件自有 venv' })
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

    /* ── 5. pip install（最小依赖策略，不先升级 pip 以避免多重失败点）── */
    // slim（默认）：5a 只装 hydroutils 本体（--no-deps）+ 5b 显式运行时依赖。
    // 直接 `pip install hydroutils` 会把上游声明成运行时依赖的文档工具
    // （mkdocs 全家桶 / mkdocstrings / gitpython / numba / rich / tqdm）一起装进来，
    // 实测多占约 190 MB，而运行时完全用不到。
    const slim = config.slimEnvironment !== false
    const spec = `hydroutils==${config.hydroutilsVersion}`
    const lockSpecs = lockSpecsFor(config)
    /** @type {string[]} */
    const indexArgs = typeof config.pipIndexUrl === 'string' && config.pipIndexUrl !== ''
      ? ['--index-url', config.pipIndexUrl]
      : []
    /** @param {string[]} packages */
    const buildPipArgv = (packages) => [
      tmpPython, '-m', 'pip', 'install', '--disable-pip-version-check', ...packages, ...indexArgs,
    ]
    /** @type {string[][]} */
    // slim（默认，唯一推荐）：一条命令装齐锁文件，`--no-deps` 保证不会把上游声明的
    // 那一堆永远用不到的东西拖进来（全闭包 1.3 GB vs 锁文件 433 MB）。
    // 非 slim 只作为排障后路：先让 pip 按上游声明装 hydroutils（含文档工具），
    // 再用锁文件把版本钉回来，避免 pip 顺手把 pandas 升级出 aqua-fetch 的上限。
    const pipArgvList = slim
      ? [buildPipArgv(['--no-deps', ...lockSpecs])]
      : [buildPipArgv([spec]), buildPipArgv(['--no-deps', ...lockSpecs])]

    await writeProgress({
      io,
      stateRoot,
      startedAt,
      stage: 'install',
      message: slim ? `正在安装 ${lockSpecs.length} 个运行时依赖（A 域 + B 域）` : '正在安装 hydroutils 及其全部依赖（排障模式）',
    })

    /** @type {{argv: string[], result: {code: number, stdout: string, stderr: string}}|null} */
    let pipFailure = null
    /** @type {{argv: string[], result: {code: number, stdout: string, stderr: string}}|null} */
    let lastPip = null
    for (const pipArgv of pipArgvList) {
      const pip = await io.run(pipArgv, { signal: controller.signal })
      throwIfAborted(controller.signal)
      lastPip = { argv: pipArgv, result: pip }
      if (pip.code !== 0) {
        pipFailure = lastPip
        break
      }
    }

    if (pipFailure !== null) {
      const { argv: failedArgv, result: failedResult } = pipFailure
      const logsDir = await writePipLog({ io, stateRoot, argv: failedArgv, result: failedResult, spec })
      const network = isNetworkFailure(failedResult)
      const hint = network
        ? `疑似网络问题：请在配置里设置 pipIndexUrl 指向可用镜像源后重试。完整日志见 ${logsDir}。`
        : `安装可能在编译依赖时失败（cartopy 需要 GEOS/PROJ 系统库）。完整日志见 ${logsDir}；也可设置 pipIndexUrl 换源重试。`
      throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, `pip 安装 ${spec} 失败（退出码 ${failedResult.code}）`, {
        retryable: network,
        details: {
          hint,
          stderrTail: tail(failedResult.stderr, 500),
          stdoutTail: tail(failedResult.stdout, 500),
          logs: logsDir,
        },
      })
    }

    /* ── 5c. 瘦身清理（必须在探测之前，specs/04 §3.2 步骤 5c）──────── */
    if (slim) {
      await writeProgress({ io, stateRoot, startedAt, stage: 'prune', message: '正在清理测试目录、字节码与 pip' })
      const pruned = await pruneVenv({ io, venvDir: tmpDir, platform: io.platform })
      if (pruned.length > 0) {
        hints.push(`已按 slimEnvironment 清理 ${pruned.length} 项（测试目录 / 字节码 / pip），缩小 venv 体积。`)
      }
    }

    /* ── 6. 探测能力（清理之后再探测：确保削掉的不是运行必需）────── */
    await writeProgress({ io, stateRoot, startedAt, stage: 'probe', message: '正在探测环境能力' })
    // 探测模块 = 绘图能力 + 四个必需能力域（数据层装没装对，只有真 import 能证明；
    // 复用同一个探测子进程，不额外起进程，也不依赖第二个脚本）
    const capabilities = await probeCapabilities({
      python: tmpPython,
      io,
      signal: controller.signal,
      modules: [...PROBE_MODULES, ...REQUIRED_IMPORTS],
    })
    throwIfAborted(controller.signal)
    for (const warning of capabilities.warnings ?? []) warnings.push(warning)

    /* ── 7. 硬否决：hydroutils 不可 import 即环境不可用（specs/04 §3.4）── */
    // 只要探测结果把 hydroutils 列进 missing，就必须失败——**即使**
    // capabilities.unknown 为 true。这正是「venv 建好、pip 报告成功，但二进制
    // 扩展 dlopen 失败」的假绿形态；unknown 不能掩盖它。
    const hydroutilsMissing = capabilities.missing.includes(IMPORT_CHECK_MODULE) || REQUIRED_IMPORTS.some((name) => capabilities.missing.includes(name))
    const hydroutilsVersion = capabilities.packages?.[IMPORT_CHECK_MODULE]
    const hydroutilsVersionKnown = typeof hydroutilsVersion === 'string' && hydroutilsVersion !== ''
    if (hydroutilsMissing || (capabilities.unknown !== true && hydroutilsVersionKnown === false)) {
      // 把 pip 的完整输出落盘，供 darwin 的签名问题 / 其它平台的缺库问题排障。
      const last = lastPip ?? { argv: pipArgvList[0] ?? [], result: { code: 0, stdout: '', stderr: '' } }
      await writePipLog({ io, stateRoot, argv: last.argv, result: last.result, spec })
      throw hydroutilsUnusableError({ io, stateRoot, base, capabilities, pipResult: last.result, slim })
    }

    if (capabilities.unknown === true) {
      // 仅当 hydroutils 未被报告缺失时才会到这里：保留「探测失败 ≠ 安装失败」的降级。
      warnings.push('能力探测失败（unknown）：环境已安装但无法确认可作为能力依据。')
    } else if (hydroutilsVersion !== config.hydroutilsVersion) {
      warnings.push(`探测到的 hydroutils 版本 ${hydroutilsVersion} 与期望 ${config.hydroutilsVersion} 不一致。`)
    }

    /* ── 6b. 探测成功后再清一次字节码（specs/04 §3.2 步骤 5c 的收尾）──── */
    // probe 自己 import matplotlib/cartopy 时会重新生成 .pyc（实测 206 个
    // __pycache__、约 43 MB）。这一步只删字节码、不碰任何包或 tests/：
    // 探测已经证明「删掉 tests 之后环境仍可用」，字节码本来就是可再生缓存。
    if (slim) {
      const swept = await pruneVenv({ io, venvDir: tmpDir, platform: io.platform, bytecodeOnly: true })
      if (swept.length > 0) {
        hints.push(`探测完成后又清理了 ${swept.length} 个 __pycache__ 目录（字节码可再生，省出约 40 MB）。`)
      }
    }

    /* ── 8. 原子就位：删旧 venv → rename(tmp → venv) ─────────────── */
    if (await io.fs.exists(venvDir)) await io.fs.rm(venvDir)
    await io.fs.rename(tmpDir, venvDir)
    tmpDir = null
    changed.venvCreated = true
    changed.packagesInstalled = slim ? [...lockSpecs] : [spec, ...lockSpecs]
    hints.push('环境已就绪：hydroutils 及其依赖已装入插件自有 venv。')

    /* ── 9. 写 runtime.json（含指纹）────────────────────────────── */
    /** @type {Record<string, string>} */
    const packages = { ...(capabilities.packages ?? {}) }
    if (typeof packages.hydroutils !== 'string' || packages.hydroutils === '') {
      packages.hydroutils = config.hydroutilsVersion
    }
    // B 域三个包的版本直接取锁文件里的值：它们就是刚装上的版本，
    // 且 probeCapabilities 只探测绘图相关模块，不会回报它们。
    for (const name of ['hydrodataset', 'hydrodatasource', 'aqua-fetch']) {
      const hit = LOCK_PACKAGES.find((item) => item.toLowerCase().startsWith(`${name}==`))
      if (hit !== undefined) packages[name] = hit.split('==')[1]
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
      // 指纹输入之一（specs/04 §3.3 修订）：记录本次是否瘦身，供下次复算与比对
      slimEnvironment: slim,
      fingerprint: '',
    }
    state.fingerprint = fingerprintForState(state)
    await writeRuntimeState(stateRoot, state, io)
    await writeProgress({ io, stateRoot, startedAt, stage: 'done', message: '环境已就绪' })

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

/* ------------------------------------------------------------------ *
 * 自动准备（specs/04 §3.5 A1–A7）
 * ------------------------------------------------------------------ */

/**
 * 后台一次 ensure 的结局（**永不 reject**：激活流程只看到 resolved 值）。
 * @typedef {object} AutoProvisionOutcome
 * @property {boolean} skipped - 本次没有执行安装（已就绪 / 被配置关闭 / 已取消）。
 * @property {boolean} ready - 结束后环境是否就绪。
 * @property {true} [busy] - 锁被别的实例占用（另一个 ensure 正在装）。
 * @property {true} [aborted] - 被 `stop()` 或外部取消中止。
 * @property {'ready'|'disabled'} [reason] - `skipped` 的具体原因。
 * @property {true} [verified] - 轻量就绪且后台真实校验（A2b）也通过。
 * @property {string} [code] - 失败时的稳定错误码（如 `UPSTREAM_ERROR`）。
 * @property {number} [elapsedMs]
 */

/**
 * `startAutoProvision` 返回的句柄。
 *
 * `promise` 用于测试/排障（永不 reject）；生产代码在 `ctx.effect` 里
 * 只 `void` 掉它，绝不 await（否则 DSH 激活会被安装阻塞）。
 *
 * `stop()` 幂等：中止内部 AbortController 并从注册表摘除，
 * 因此插件卸载后不会残留悬挂的定时器/子进程引用，重新激活还能重新启动。
 *
 * @typedef {object} AutoProvisionHandle
 * @property {boolean} started - 本次调用是否真的启动了后台任务。
 * @property {string} stateRoot - 去重键（同一 stateRoot 同时只允许一个后台任务）。
 * @property {Promise<AutoProvisionOutcome>} promise
 * @property {() => void} stop
 */

/**
 * 正在运行的后台准备任务：`stateRoot → handle`。
 *
 * 这是**幂等的唯一事实来源**：`apply()` 与适配层都可能触发启动，
 * 重复调用会拿到同一个进行中的任务，而不会并行装两遍。
 * @type {Map<string, AutoProvisionHandle>}
 */
const AUTO_PROVISION_RUNS = new Map()

/**
 * 轻量就绪判定（specs/04 §3.5 A2）：只读 `runtime.json`，**零子进程**。
 *
 * 判据与 `ensureEnvironment` 的复用路径**完全一致**（自洽指纹 + 配置指纹 +
 * hydroutils 版本 + venv 路径），差别只在于「看文件、不实测 import」：
 * 激活路径不能付 1–2 秒的 Python 启动代价（TC-04-27）。
 *
 * @param {{state: any, config: EnsureConfig, io: EnsureIo}} input
 * @returns {string|null} 轻量就绪时返回 venv 解释器路径（存在性由调用方查），否则 null。
 */
function lightReadyPython({ state, config, io }) {
  if (state === null || isStateUsable(state) !== true) return null
  if (state.fingerprint !== fingerprintForState(state)) return null
  if (state.fingerprint !== expectedFingerprintFor({ state, config })) return null
  if (state.packages?.hydroutils !== config.hydroutilsVersion) return null
  const venvPython = venvPythonPath(join(config.dataRoot, 'venv'), io.platform)
  if (state.venv?.python !== venvPython) return null
  return venvPython
}

/**
 * 把 `runtime.json` 标记为失效（A2b 的「假绿」处理）。
 *
 * 选择**重写为失效记录**而不是直接删除文件，理由：
 *   1. 保留 `invalidatedAt` / `invalidReason`，出问题时能回答「什么时候、为什么
 *      被判无效」，而不是文件凭空消失；
 *   2. **清掉 `venv` 与 `fingerprint`** 是关键——`isStateUsable()` 要求两者都在，
 *      清掉后任何复用判定（手动 ensure 的快速路径、自动准备的轻量检查、status）
 *      都不可能把它当可用环境，避免「标记了却仍被复用」的自欺。
 *
 * best-effort：写不进去也不影响后续 ensure（那时快速路径会实测 import 并失败，
 * 同样会走重建），只影响可诊断性。
 *
 * @param {{io: EnsureIo, stateRoot: string, state: any, reason: string, invalidatedAt: string}} input
 * @returns {Promise<void>}
 */
async function invalidateRuntimeState({ io, stateRoot, state, reason, invalidatedAt }) {
  try {
    await io.fs.mkdir(stateRoot)
    /** @type {Record<string, unknown>} */
    const record = {
      schemaVersion: SCHEMA_VERSION,
      invalidatedAt,
      invalidReason: reason,
      // 只留诊断信息；venv / fingerprint 刻意不写（见上面的理由 2）
      base: state?.base ?? null,
      packages: state?.packages ?? {},
    }
    await io.fs.writeFile(join(stateRoot, STATE_FILE), `${JSON.stringify(record, null, 2)}\n`)
  } catch {
    // 失效标记是诊断辅助，不允许影响重建流程
  }
}

/**
 * 后台任务主体（specs/04 §3.5 A2 / A2b）。
 *
 * 顺序：
 *   1. 轻量就绪（零子进程）→ 2. **后台真实校验** `-c "import hydroutils"`；
 *   3. 校验通过 → 什么都不做；失败 → 判「假绿」：标记 `runtime.json` 失效，
 *      然后继续走 `ensureEnvironment` 重建（同一条后台任务，不另起进程/任务）；
 *   4. 轻量就不就绪 → 直接 ensure。
 *
 * 失败**不向外抛**（A5）：`ensureEnvironment` 已经把分类信息写进
 * `last-failure.json` 与 logs，这里只把稳定错误码回传给 `promise`，供日志/测试查看。
 *
 * @param {{config: EnsureConfig, io: EnsureIo, signal: AbortSignal}} input
 * @returns {Promise<AutoProvisionOutcome>}
 */
async function runAutoProvision({ config, io, signal }) {
  /** @type {any} */
  let state = null
  try {
    state = await readRuntimeState(config.stateRoot, io)
  } catch {
    // 读状态失败不阻塞激活：按未就绪处理，ensure 会给出分类错误
    state = null
  }

  const readyPython = lightReadyPython({ state, config, io })
  if (readyPython !== null && (await io.fs.exists(readyPython)) === true) {
    /* ── A2b：后台真实校验（整个任务本就在后台，不阻塞激活）─────── */
    /** @type {{ok: boolean, reason?: string}} */
    let verification
    try {
      verification = await verifyRequiredImports({ io, python: readyPython, signal })
    } catch (error) {
      if (signal.aborted) return { skipped: true, ready: false, aborted: true, code: ERROR_CODES.INTERNAL }
      throw error
    }

    if (verification.ok === true) {
      // 通过 → 不写盘、不更新任何 mtime（TC-04-31）
      return { skipped: true, ready: true, reason: 'ready', verified: true }
    }

    if (signal.aborted) return { skipped: true, ready: false, aborted: true, code: ERROR_CODES.INTERNAL }

    // 假绿：状态说可用、实测 import 失败（典型：darwin hardened runtime 的 Team ID）。
    const reason = typeof verification.reason === 'string' && verification.reason !== ''
      ? verification.reason
      : 'import hydroutils 失败'
    await invalidateRuntimeState({
      io,
      stateRoot: config.stateRoot,
      state,
      reason,
      invalidatedAt: new Date(io.now()).toISOString(),
    })
    try {
      io.logger?.warn?.(
        `hydrosystem: 环境校验失败（${tail(reason, 200)}），已把 runtime.json 标记失效并开始后台重建。`,
      )
    } catch {
      // 日志器不可用不影响重建
    }
  }

  if (signal.aborted) return { skipped: true, ready: false, aborted: true }

  try {
    const result = await ensureEnvironment({ config, io, signal })
    return {
      skipped: false,
      ready: result.ready === true,
      ...(result.busy === true ? { busy: true } : {}),
      elapsedMs: result.elapsedMs,
    }
  } catch (error) {
    const code = isHydroToolError(error) ? error.code : ERROR_CODES.INTERNAL
    if (signal.aborted) return { skipped: false, ready: false, aborted: true, code }
    const message = error instanceof Error ? error.message : String(error)
    io.logger?.warn?.(
      `hydrosystem: 后台环境准备失败（${code}）：${message}（详见 ${join(config.stateRoot, FAILURE_FILE)}）`,
    )
    return { skipped: false, ready: false, code }
  }
}

/**
 * 在后台准备环境（specs/04 §3.5；**同步返回，绝不阻塞调用方**）。
 *
 * 行为要点：
 *   - A1：只启动、不 await —— 调用方（`apply`）拿到句柄立即返回；
 *   - A2：同步轻量检查（只读 runtime.json，零子进程）；
 *   - A2b：随后在后台跑一次真实 import 校验（四个必需模块，60s 超时）。通过 →
 *     `skipped:true, reason:'ready', verified:true` 且零写入；失败 → 标记
 *     `runtime.json` 失效并继续重建。该校验同样受 `stop()` 约束；
 *   - A4：安装锁与手动 ensure 共用；锁被占时 ensure 返回 `busy`，任务直接退出；
 *   - A5：失败只写 `last-failure.json` + 日志，`promise` 永远 resolve；
 *   - A6：`config.autoProvision === false` 时完全不启动；
 *   - 幂等：同一 `stateRoot` 同时只跑一个任务，重复调用返回同一个 `promise`；
 *   - 卸载安全：`stop()` 中止任务并清理注册表，重新激活可再次启动。
 *
 * @param {{config: EnsureConfig, io: EnsureIo}} input
 * @returns {AutoProvisionHandle} 句柄（`started` 表示本次是否真的启动了新任务）。
 */
export function startAutoProvision({ config, io }) {
  const stateRoot = typeof config?.stateRoot === 'string' ? config.stateRoot : ''

  if (config?.autoProvision === false) {
    return {
      started: false,
      stateRoot,
      promise: Promise.resolve(/** @type {AutoProvisionOutcome} */ ({ skipped: true, ready: false, reason: 'disabled' })),
      stop() {},
    }
  }

  const existing = stateRoot === '' ? undefined : AUTO_PROVISION_RUNS.get(stateRoot)
  if (existing !== undefined) {
    return { started: false, stateRoot, promise: existing.promise, stop: existing.stop }
  }

  /** @type {AbortController} */
  const controller = new AbortController()
  let stopped = false

  /** @type {AutoProvisionHandle} */
  const handle = {
    started: true,
    stateRoot,
    promise: /** @type {any} */ (null),
    stop() {
      if (stopped) return
      stopped = true
      if (stateRoot !== '' && AUTO_PROVISION_RUNS.get(stateRoot) === handle) AUTO_PROVISION_RUNS.delete(stateRoot)
      controller.abort()
    },
  }

  if (stateRoot !== '') AUTO_PROVISION_RUNS.set(stateRoot, handle)

  handle.promise = runAutoProvision({ config, io, signal: controller.signal })
    // 兜底：即使 runAutoProvision 自身出了意外（例如 logger 抛错），也绝不让
    // 激活流程看到未处理的 rejection。
    .catch(/** @returns {AutoProvisionOutcome} */ (error) => {
      const message = error instanceof Error ? error.message : String(error)
      try {
        io.logger?.warn?.(`hydrosystem: 后台环境准备异常：${message}`)
      } catch {
        // 日志器本身不可用时静默
      }
      return { skipped: false, ready: false, code: ERROR_CODES.INTERNAL }
    })
    .finally(() => {
      if (stateRoot !== '' && AUTO_PROVISION_RUNS.get(stateRoot) === handle) AUTO_PROVISION_RUNS.delete(stateRoot)
    })

  return handle
}
