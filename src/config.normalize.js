// @ts-check
/**
 * config.normalize.js — 配置归一的**纯逻辑**（specs/02-config.md）。
 *
 * 为什么单独成文件：
 *   `src/config.js` 顶层 import `@deepseek-ai/schemastery`，在仓库零依赖
 *   （无 node_modules）环境下无法被 import，也就无法 TDD。因此把「语义归一」
 *   这部分零依赖的逻辑拆到这里，`config.js` 只保留 schema 声明与再导出。
 *
 * 硬约束：
 *   - 只允许 `node:os` / `node:path`，**零第三方 import**。
 *   - 纯计算：不 mkdir、不 stat、不读写任何文件（R8）。
 *
 * @module dsh-hydrosystem/config.normalize
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 支持的输入指纹策略。
 * 非法值不做静默回退，直接抛错（R5：配置错误应尽早暴露）。
 * @type {readonly ['mtime-size', 'sha256']}
 */
export const HASH_STRATEGIES = Object.freeze(
  /** @type {['mtime-size', 'sha256']} */ (['mtime-size', 'sha256']),
)

/**
 * 默认的输入指纹策略。
 *
 * **内容哈希**（正确性优先）：`mtime-size` 会把"内容改了、大小与 mtime 没变"误判为
 * 同一输入，从而返回旧产物（用户实测的 P0：新统计配旧文件）。数据工具里正确性
 * 比毫秒级开销重要；超大文件可显式改 `'mtime-size'`。
 *
 * @type {'sha256'}
 */
export const DEFAULT_HASH_STRATEGY = 'sha256'

/**
 * 默认的 `hydro_inspect` 列数上限。
 *
 * 10 万列宽表曾返回 23 MB + 近 10 万条重复 warning（用户实测的 P1）；
 * 截断并用 `columnsTruncated`/`columnsTotal` 显式声明，体积才可控。
 * @type {number}
 */
export const DEFAULT_MAX_INSPECT_COLUMNS = 500

/** 默认的 hydroutils 版本。 */
const DEFAULT_HYDROUTILS_VERSION = '0.2.0'
/** 默认的单次环境安装超时（毫秒）。 */
const DEFAULT_INSTALL_TIMEOUT_MS = 900_000
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 21_600_000
const DEFAULT_CALIBRATE_TIMEOUT_MS = 1_800_000
const DEFAULT_SURVEY_PREPARATION_TIMEOUT_MS = 120_000
/**
 * 默认的内联数组样本上限。
 *
 * **导出**供工具层复用（specs/07 §5）：避免 diagnose.logic.js 再写一份 4096。
 * @type {number}
 */
export const DEFAULT_MAX_INLINE_SAMPLES = 4096
/**
 * 默认的单文件输入大小上限（字节，256 MiB）。
 *
 * 由 diagnose 的 Python 侧执行（它才知道文件真实大小），JS 侧只负责下发。
 * @type {number}
 */
export const DEFAULT_MAX_INPUT_BYTES = 268435456
/**
 * 是否默认允许输入数据落在会话工作区之外。
 *
 * 默认 **false**（specs/07 R15）：`path` 必须落在会话工作目录内，
 * 越界（含 `..` 与符号链接逃逸）一律拒绝。
 * @type {boolean}
 */
export const DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE = false
/**
 * 默认的 `hydro_series` 规模守卫：`流域数 × 时间步数 × 变量数` 上限（1e8）。
 *
 * 为什么需要：上游 `read_ts_xrdataset` 在缓存稀疏时是"整段切片 + 逐 batch 建缓存"
 * 的密集 IO，CAMELS 671 站 × 35 年 × 8 变量一次拉全会 OOM 或跑几十分钟。
 * 超限直接 `INVALID_INPUT` 要求缩小范围，绝不静默截断。
 * @type {number}
 */
export const DEFAULT_MAX_SERIES_CELLS = 100_000_000

/** 默认的图类产物保留天数。 */
const DEFAULT_RETENTION_PLOT_DAYS = 30
/** 默认的指标类产物保留天数。 */
const DEFAULT_RETENTION_DIAGNOSE_DAYS = 90
/** 默认的单位换算产物保留天数。 */
const DEFAULT_RETENTION_CONVERT_DAYS = 7
/** 默认的时序类产物保留天数。 */
const DEFAULT_RETENTION_SERIES_DAYS = 30

/**
 * 质检产物的默认保留天数。与 diagnose 同级：一次 clean 可能要重读整段
 * 上游数据，用户常在多轮分析里回看同一份干净序列。
 */
const DEFAULT_RETENTION_QC_DAYS = 90
/** 默认的启用水文包。 */
const DEFAULT_ENABLED_PACKAGES = /** @type {const} */ (['hydroutils', 'hydrodataset', 'hydromodel'])

/**
 * 归一后的配置：下游拿到的永远是可直接使用的形状。
 *
 * @typedef {object} ResolvedConfig
 * @property {string} dataRoot - 插件空间：venv 根（绝对路径）。
 * @property {string} stateRoot - 插件空间：runtime.json / locations.json / 锁 / 日志的根（绝对路径）。
 * @property {string} cacheRoot - 插件空间：临时请求与中间文件的根（绝对路径）。
 * @property {string} hydrosystemRoot - **静态仓库根**（用户资产，不随插件卸载消失）。
 * @property {string} datasetsDir - 数据集根；同时是 `hydro_setting.yml` 的 `storage.local.root`。
 * @property {string} registryDir - 数据集登记表根（`datasets/<id>.json`）。
 * @property {string} calibrateDir - 率定结果根（P11）。
 * @property {string} artifactsDir - 产物库根。
 * @property {string|null} pythonPath - 外部解释器；非空则跳过自管环境。
 * @property {boolean} allowBundledPythonOnDarwin - darwin 上是否允许用 DSH 自带（hardened runtime）解释器做 venv 基底。
 * @property {boolean} autoProvision - 插件激活即在后台准备环境（默认 true，specs/04 §3.5）。
 * @property {boolean} slimEnvironment - 最小依赖安装 + 清理测试目录/字节码/pip（默认 true，specs/04 §3.2 步骤 5）。
 * @property {string|null} pipIndexUrl - pip 镜像地址。
 * @property {string} hydroutilsVersion - 固定的 hydroutils 版本。
 * @property {number} installTimeoutMs - 单次环境安装超时（毫秒）。
 * @property {number} downloadTimeoutMs - 单次公开数据集下载超时（毫秒，默认 6 小时）。
 * @property {number} calibrateTimeoutMs - 单次率定超时上限（毫秒，默认 30 分钟；precise 档另给更宽上限）。
 * @property {number} surveyPreparationTimeoutMs - 可用性核查准备阶段超时（毫秒，默认 2 分钟）。
 * @property {number} maxInlineSamples - 允许内联的最大样本数。
 * @property {number} maxInspectColumns - hydro_inspect 返回的最大列数（正整数）。
 * @property {number} maxSeriesCells - hydro_series 规模守卫上限（流域×步数×变量）。
 * @property {boolean} allowDataOutsideWorkspace - 是否允许输入数据落在会话工作区之外（默认 false）。
 * @property {number} maxInputBytes - 单个输入文件的大小上限（字节，默认 256 MiB）。
 * @property {'mtime-size'|'sha256'} hashStrategy - 输入指纹策略。
 * @property {boolean} mirrorPlots - 是否把图类产物镜像到工作区。
 * @property {string|null} mirrorDir - 镜像根；null 表示 `<ws>/.dsh-hydrosystem`。
 * @property {{plot: number, diagnose: number, convert: number, series: number}} retention - 保留天数；0 表示永不删除。
 * @property {string[]} enabledPackages - 启用的水文包。
 * @property {string[]} enabledTools - 只启用的工具；空数组表示全部。
 */

/**
 * 解析 DSH home（R3）。
 *
 * 顺序与 DSH 自身一致：`$DSH_HOME`（去空白后非空）优先，否则 `~/.dsh`。
 * 空白串**按未设置处理**——否则 `'   '` 会被当作相对路径进而解析成 cwd。
 *
 * @param {Record<string, string|undefined>} [env] - 环境变量表，默认 process.env；测试可注入。
 * @returns {string} DSH home 路径。
 */
export function resolveDshHome(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured === '' ? join(homedir(), '.dsh') : configured
}

/**
 * 推导三个默认根目录（按 DSH 的 data/state/cache 分类）。
 *
 * 这是 patch 层 `!!js dshHomePath(...)` 的**代码侧兜底**：即使 patch 助手在
 * 某个 DSH 版本缺失，插件仍能推导出可用的绝对路径而不至于激活失败。
 *
 * @param {Record<string, string|undefined>} [env] - 环境变量表，默认 process.env。
 * @param {string} [owner] - 分类目录下的所有者名，默认 `hydrosystem`。
 * @returns {{dataRoot: string, stateRoot: string, cacheRoot: string, hydrosystemRoot: string,
 *   datasetsDir: string, registryDir: string, calibrateDir: string, artifactsDir: string}}
 *   插件空间三根 + 静态仓库根与 4 个派生目录。
 */
export function defaultRoots(env = process.env, owner = 'hydrosystem') {
  const home = resolveDshHome(env)
  // 静态仓库**不挂在 data/ 下**：data/state/cache 是插件空间（卸载即删），
  // 而数据集/产物/率定结果是用户资产，必须放在卸载不影响的独立目录。
  const hydrosystemRoot = join(home, owner)
  return {
    dataRoot: join(home, 'data', owner),
    stateRoot: join(home, 'state', owner),
    cacheRoot: join(home, 'cache', owner),
    hydrosystemRoot,
    ...deriveStaticDirs(hydrosystemRoot),
  }
}

/**
 * 按静态仓库根现算 4 个派生目录（R2a）。
 *
 * 单独抽出是因为 `normalizeConfig` 允许单点覆盖任一子目录，必须先拿到
 * **归一后**的 `hydrosystemRoot` 再算其余，否则用户设了 `hydrosystemRoot`
 * 而子目录仍指向默认 `~/.dsh/hydrosystem/...`。
 *
 * @param {string} root - 归一后的静态仓库根。
 * @returns {{datasetsDir: string, registryDir: string, calibrateDir: string, artifactsDir: string}}
 */
function deriveStaticDirs(root) {
  return {
    datasetsDir: join(root, 'dataset'),
    registryDir: join(root, 'registry'),
    calibrateDir: join(root, 'calibrate'),
    artifactsDir: join(root, 'artifacts'),
  }
}

/**
 * 归一配置：应用默认值、校验枚举、把空串归一为 null（R1–R7）。
 *
 * 容错策略：除 `hashStrategy` 外一律「回退默认、不抛错」，保证配置写错时
 * 插件仍能激活并在工具层给出可诊断的结果。
 *
 * @param {Record<string, unknown>|null|undefined} raw - Loader 传入的原始配置（R1：null/undefined 按 {} 处理）。
 * @param {Record<string, string|undefined>} [env] - 环境变量表，默认 process.env；仅供测试注入。
 * @returns {ResolvedConfig} 归一后的配置。
 * @throws {Error} `hashStrategy` 不在 {@link HASH_STRATEGIES} 内时抛出（R5）。
 */
export function normalizeConfig(raw, env = process.env) {
  const config = /** @type {Record<string, unknown>} */ (raw ?? {})

  const hashStrategy = resolveHashStrategy(config.hashStrategy)
  const roots = defaultRoots(env)
  // R2a：先定 hydrosystemRoot，再据此现算 4 个派生目录（各自仍可单点覆盖）
  const hydrosystemRoot = pickPath(config.hydrosystemRoot, roots.hydrosystemRoot)
  const derived = deriveStaticDirs(hydrosystemRoot)

  return {
    dataRoot: pickPath(config.dataRoot, roots.dataRoot),
    stateRoot: pickPath(config.stateRoot, roots.stateRoot),
    cacheRoot: pickPath(config.cacheRoot, roots.cacheRoot),
    hydrosystemRoot,
    datasetsDir: pickPath(config.datasetsDir, derived.datasetsDir),
    registryDir: pickPath(config.registryDir, derived.registryDir),
    calibrateDir: pickPath(config.calibrateDir, derived.calibrateDir),
    artifactsDir: pickPath(config.artifactsDir, derived.artifactsDir),
    pythonPath: emptyToNull(config.pythonPath),
    allowBundledPythonOnDarwin: config.allowBundledPythonOnDarwin === true,
    // 默认开启的两个产品化开关：只有显式 false 才关闭（与 mirrorPlots 同口径）
    autoProvision: config.autoProvision !== false,
    slimEnvironment: config.slimEnvironment !== false,
    pipIndexUrl: emptyToNull(config.pipIndexUrl),
    hydroutilsVersion: nonEmptyString(config.hydroutilsVersion, DEFAULT_HYDROUTILS_VERSION),
    installTimeoutMs: toCount(config.installTimeoutMs, DEFAULT_INSTALL_TIMEOUT_MS),
    downloadTimeoutMs: toCount(config.downloadTimeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS),
    calibrateTimeoutMs: toCount(config.calibrateTimeoutMs, DEFAULT_CALIBRATE_TIMEOUT_MS),
    surveyPreparationTimeoutMs: toCount(config.surveyPreparationTimeoutMs, DEFAULT_SURVEY_PREPARATION_TIMEOUT_MS),
    maxInlineSamples: toCount(config.maxInlineSamples, DEFAULT_MAX_INLINE_SAMPLES),
    maxInspectColumns: toPositiveCount(config.maxInspectColumns, DEFAULT_MAX_INSPECT_COLUMNS),
    maxSeriesCells: toPositiveCount(config.maxSeriesCells, DEFAULT_MAX_SERIES_CELLS),
    // 只有显式 true 才放宽：'true' / 1 之类的「真值」不静默放宽路径边界（R15）
    allowDataOutsideWorkspace: config.allowDataOutsideWorkspace === true,
    maxInputBytes: toCount(config.maxInputBytes, DEFAULT_MAX_INPUT_BYTES),
    hashStrategy,
    mirrorPlots: config.mirrorPlots !== false,
    mirrorDir: emptyToNull(config.mirrorDir),
    retention: {
      plot: toCount(config.retentionPlotDays, DEFAULT_RETENTION_PLOT_DAYS),
      diagnose: toCount(config.retentionDiagnoseDays, DEFAULT_RETENTION_DIAGNOSE_DAYS),
      convert: toCount(config.retentionConvertDays, DEFAULT_RETENTION_CONVERT_DAYS),
      series: toCount(config.retentionSeriesDays, DEFAULT_RETENTION_SERIES_DAYS),
      qc: toCount(config.retentionQcDays, DEFAULT_RETENTION_QC_DAYS),
    },
    enabledPackages: asStringArray(config.enabledPackages, DEFAULT_ENABLED_PACKAGES),
    enabledTools: asStringArray(config.enabledTools, []),
  }
}

/**
 * 校验并归一 `hashStrategy`（R5）。
 *
 * 缺省（undefined/null）取默认值；**任何非法值都抛错**，不做静默回退，
 * 因为指纹策略选错会直接影响产物复用判断的正确性。
 *
 * @param {unknown} value - 原始值。
 * @returns {'mtime-size'|'sha256'} 合法策略。
 * @throws {Error} 值不在枚举内时抛出，message 列出全部合法值。
 */
function resolveHashStrategy(value) {
  if (value === undefined || value === null) return DEFAULT_HASH_STRATEGY
  const strategy = typeof value === 'string' ? value : String(value)
  if (!HASH_STRATEGIES.includes(/** @type {any} */ (strategy))) {
    throw new Error(
      `hydrosystem: hashStrategy 必须是 ${HASH_STRATEGIES.join(' 或 ')}，收到 ${JSON.stringify(strategy)}`,
    )
  }
  return /** @type {'mtime-size'|'sha256'} */ (strategy)
}

/**
 * 取路径字段：非空字符串采用（去首尾空白），否则回退默认（R2）。
 *
 * @param {unknown} value - 原始值。
 * @param {string} fallback - `defaultRoots()` 推导出的绝对路径。
 * @returns {string} 采用的路径。
 */
function pickPath(value, fallback) {
  return emptyToNull(value) ?? fallback
}

/**
 * 把空串/空白串/非字符串归一为 null（R4）。
 *
 * @param {unknown} value - 原始值。
 * @returns {string|null} 去空白后的非空字符串，或 null。
 */
function emptyToNull(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * 取正整数，否则回退默认值。
 *
 * `maxInspectColumns` 用：0/负数/非数字一律回退（否则会"截断到 0 列"，返回一个
 * 看起来成功但没有任何列信息的空结果）。
 *
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值（必须是正整数）。
 * @returns {number} 正整数。
 */
function toPositiveCount(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  const truncated = Math.trunc(number)
  return truncated >= 1 ? truncated : fallback
}

/**
 * 取非空字符串，否则回退默认值。
 *
 * @param {unknown} value - 原始值。
 * @param {string} fallback - 默认值。
 * @returns {string} 采用的值。
 */
function nonEmptyString(value, fallback) {
  return emptyToNull(value) ?? fallback
}

/**
 * 归一计数字段（R6）：`Number(v)`，非有限数或负数回退默认。
 *
 * 注意 `0` 是**合法值**（保留期 0 表示永不删除），不能被当成「未设置」。
 *
 * @param {unknown} value - 原始值。
 * @param {number} fallback - 默认值。
 * @returns {number} 采用的数值。
 */
function toCount(value, fallback) {
  // null/undefined/空白串视为未设置：Number(null)===0 会误判为合法 0
  if (value === undefined || value === null) return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return parsed
}

/**
 * 归一字符串数组（R7）：**非数组**才回退默认；数组一律按过滤结果采用。
 *
 * 语义区分很重要：
 *   - `undefined` / 非数组 → 用户没配置 → 用默认值
 *   - `[]`（显式空）→ 用户明确表示"一个也不要" → 保持为空
 *     例如 `enabledPackages: []` 表示关闭全部水文包，`enabledTools: []`
 *     表示不额外限制（其默认值本就是空）。
 *
 * 返回值总是**新数组**，避免下游修改反向污染默认值。
 *
 * @param {unknown} value - 原始值。
 * @param {readonly string[]} fallback - 仅当 value 非数组时采用的默认值。
 * @returns {string[]} 采用的值。
 */
function asStringArray(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  return value
    .filter((item) => typeof item === 'string')
    .map((item) => /** @type {string} */ (item).trim())
    .filter((item) => item !== '')
}