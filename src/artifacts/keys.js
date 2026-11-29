// @ts-check
/**
 * artifacts/keys.js — content-key 计算与参数归一化（PLAN §5.3，specs/03 §2.3/§2.4）。
 *
 * content-key 是产物复用的唯一依据：
 *
 *   contentKey = sha256( toolName + toolVersion + kind + normalizedParams
 *                        + sorted(inputFingerprints) + envFingerprint )
 *
 * 三条影响正确性的规则：
 *   1. `normalizeParams` 必须**剔除**不影响结果的字段（`reuse` / `force` 等控制字段，
 *      以及 `title` 这类纯表现字段），否则同样输入算不出同样 key。
 *   2. `inputFingerprints` 必须**排序后**参与哈希，参数顺序变化不能改变 key；
 *      但数组参数内部**保序**（顺序是语义）。
 *   3. `envFingerprint` 含 hydroutils / 插件 / Python 版本 —— 依赖升级后旧产物自动失效。
 *
 * 本模块只依赖 `node:crypto` 与仓库内零依赖的 `bridge/errors.js`，
 * 文件 I/O 一律经注入的 `io`（契约见 specs/03 §1.1），因此可直接零依赖单测。
 *
 * @module dsh-hydrosystem/artifacts/keys
 */

import { createHash } from 'node:crypto'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/**
 * 控制字段：只影响 JS 侧行为（复用/强制/取消/试运行），**永不进入 content-key**。
 * @type {readonly string[]}
 */
const CONTROL_FIELDS = Object.freeze(['reuse', 'force', 'signal', 'dryRun', 'dataset'])

/**
 * 各产物类的「纯表现字段」：只换标题/轴标签不重画（specs/03 §2.3 的表格）。
 *
 * 注意这些**不在**此列（都会改像素，必须进 content-key）：
 *   - `dpi` / `format`：改变像素密度与文件格式；
 *   - `legend`：画不画图例（specs/03 边界条款 B13）；
 *   - 序列数组里的 `label` / `style` / `basinId`：改图例文字、线型与默认标签。
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
const PLOT_PRESENTATION_FIELDS = Object.freeze(['title', 'xlabel', 'ylabel'])

const PRESENTATION_FIELDS = Object.freeze({
  // plot 类的 8 种 kind 共用同一套表现字段表（类名 plot 本身不会作为 kind 传入）
  timeseries: PLOT_PRESENTATION_FIELDS,
  rainfall_runoff: PLOT_PRESENTATION_FIELDS,
  scatter: PLOT_PRESENTATION_FIELDS,
  box: PLOT_PRESENTATION_FIELDS,
  ecdf: PLOT_PRESENTATION_FIELDS,
  heatmap: PLOT_PRESENTATION_FIELDS,
  fdc: PLOT_PRESENTATION_FIELDS,
  map: PLOT_PRESENTATION_FIELDS,
  // 类名兜底：调用方把 class 当 kind 传时同样生效
  plot: PLOT_PRESENTATION_FIELDS,
})

/** 支持的指纹策略（与 config.hashStrategy 一致）。 */
const HASH_STRATEGIES = Object.freeze(['mtime-size', 'sha256'])

/**
 * 产物类 → 生产它的工具名（参与 key，避免 plot 与 convert 撞键）。
 * @type {Readonly<Record<string, string>>}
 */
export const TOOL_BY_CLASS = Object.freeze({
  plot: 'hydro_plot',
  diagnose: 'hydro_diagnose',
  convert: 'hydro_convert',
})

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/**
 * 输入文件指纹。
 * @typedef {object} InputFingerprint
 * @property {string} [path] - 绝对路径（参与哈希，便于区分同名不同源文件）。
 * @property {string} [column] - 只用了某一列时记录列名。
 * @property {string} [timeColumn] - 时间列名。
 * @property {number} bytes - 文件字节数（内联数组为 0）。
 * @property {string} [mtime] - ISO 时间；`mtime-size` 策略下参与哈希。
 * @property {string} [sha256] - 内容哈希；`sha256` 策略下参与哈希。
 * @property {string} [inline] - 内联数组的内容哈希（`sha256:<hex>`）。
 */

/**
 * 环境指纹：依赖一变，旧产物即失效。
 * @typedef {object} EnvFingerprint
 * @property {string} hydroutils - hydroutils 版本，如 `0.2.0`。
 * @property {string} plugin - 插件自身版本，如 `0.1.0`。
 * @property {string} python - 解释器版本，如 `3.12.14`。
 * @property {string} [capabilities] - 能力快照（字体/cartopy），可选但推荐。
 */

/**
 * 计算 content-key 的全部输入。
 * @typedef {object} ContentKeyInput
 * @property {string} toolName - 工具名，如 `hydro_plot`；诊断与绘图必须区分。
 * @property {string} toolVersion - 工具的语义版本或形状版本。
 * @property {string} kind - 产物种类（timeseries / metrics / series…）。
 * @property {Record<string, unknown>} params - 已归一化的参数（见 normalizeParams）。
 * @property {InputFingerprint[]} inputs - 输入文件指纹，顺序无关。
 * @property {EnvFingerprint} env - 环境指纹。
 */

/**
 * 文件 I/O 的最小契约（与 env 层同形，见 specs/03 §1.1）。
 * @typedef {object} KeyIo
 * @property {{ stat?: (path: string) => Promise<{size: number, mtimeMs: number, isFile?: boolean, isDirectory?: boolean}>,
 *   readFile?: (path: string) => Promise<string>,
 *   readFileBytes?: (path: string) => Promise<Uint8Array> }} fs
 */

/* ------------------------------------------------------------------ *
 * content-key
 * ------------------------------------------------------------------ */

/**
 * 计算 content-key。
 *
 * 返回形状固定为 `sha256:<64 hex>`；目录名只取前 8 位（`key8`），
 * 完整值写入 meta.json 供校验，避免短哈希碰撞导致静默复用错误产物。
 *
 * @param {ContentKeyInput} input - 工具名、参数、输入指纹与环境指纹。
 * @returns {string} `sha256:<hex>` 形式的键值；对相同语义输入必须完全一致。
 * @throws {HydroToolError} 参数形状非法（`INVALID_INPUT`）。
 */
export function computeContentKey(input) {
  if (!isPlainObject(input)) {
    throw invalidInput('computeContentKey 需要一个对象（toolName/toolVersion/kind/params/inputs/env）。')
  }
  const toolName = requireString(input.toolName, 'toolName')
  const toolVersion = requireString(input.toolVersion, 'toolVersion')
  const kind = requireString(input.kind, 'kind')
  const params = isPlainObject(input.params) ? input.params : {}
  const inputs = Array.isArray(input.inputs) ? input.inputs : []
  const env = isPlainObject(input.env) ? input.env : {}

  const material = [
    toolName,
    toolVersion,
    kind,
    stableStringify(canonicalize(params, 'params')),
    fingerprintLines(inputs),
    envLine(env),
  ].join('\n')

  const digest = createHash('sha256').update(material, 'utf8').digest('hex')
  return `sha256:${digest}`
}

/**
 * 每条输入指纹一行，按字典序排序（输入顺序无关）。
 *
 * @param {InputFingerprint[]} inputs
 * @returns {string} 以 `\n` 连接的稳定文本（可为空串）。
 */
function fingerprintLines(inputs) {
  return inputs
    .filter((item) => isPlainObject(item))
    .map((item) => stableStringify(canonicalize(item, 'inputs[]')))
    .sort()
    .join('\n')
}

/**
 * 环境指纹行：`hydroutils=…;plugin=…;python=…[;capabilities=…]`。
 *
 * `capabilities`（字体/cartopy）是有意扩展：中文字体从无到有会改变图上文字，
 * 不参与 key 会让用户拿到带方块的旧图（specs/03 §7-Q5）。
 *
 * @param {EnvFingerprint} env
 * @returns {string}
 */
function envLine(env) {
  const parts = [
    `hydroutils=${asText(env.hydroutils)}`,
    `plugin=${asText(env.plugin)}`,
    `python=${asText(env.python)}`,
  ]
  const capabilities = asText(env.capabilities)
  if (capabilities !== '') parts.push(`capabilities=${capabilities}`)
  return parts.join(';')
}

/* ------------------------------------------------------------------ *
 * 参数归一
 * ------------------------------------------------------------------ */

/**
 * 归一化参数，使语义相同的调用得到相同的对象。
 *
 * 归一化动作：剔除控制字段与按类定义的表现性字段、键名排序、`undefined` 视为缺省、
 * 数值统一为有限数（`NaN`/`±Infinity` → `INVALID_INPUT`）、数组保序、对象深度排序。
 *
 * @param {Record<string, unknown>} params - 工具层传入的原始参数。
 * @param {string} kind - 产物种类；不同类保留的表现性字段不同。
 * @returns {Record<string, unknown>} 可稳定序列化的新对象（不修改入参）。
 * @throws {HydroToolError} 含 `NaN`/`±Infinity` 或形状非法时抛 `INVALID_INPUT`。
 */
export function normalizeParams(params, kind) {
  if (params === undefined || params === null) return {}
  if (!isPlainObject(params)) {
    throw invalidInput('params 必须是对象（收到 ' + describe(params) + '）。')
  }

  const presentation = new Set(PRESENTATION_FIELDS[String(kind)] ?? [])
  /** @type {Record<string, unknown>} */
  const kept = {}
  for (const [key, value] of Object.entries(params)) {
    if (CONTROL_FIELDS.includes(key)) continue
    if (presentation.has(key)) continue
    if (value === undefined) continue
    kept[key] = value
  }

  return /** @type {Record<string, unknown>} */ (canonicalize(kept, 'params'))
}

/* ------------------------------------------------------------------ *
 * 文件指纹
 * ------------------------------------------------------------------ */

/**
 * 计算单个输入文件的指纹。
 *
 * `mtime-size` 只读 stat，快；`sha256` 读全文，严格但大文件慢（PLAN §10 已知风险）。
 * 内容哈希优先用 `io.fs.readFileBytes`；缺该能力时退回 UTF-8 文本（对 csv/json 等价，
 * 对 `.npz` 属已知局限，见 specs/03 §7-Q2）。
 *
 * @param {string} path - 输入文件绝对路径。
 * @param {'mtime-size'|'sha256'} hashStrategy - 指纹严格程度。
 * @param {KeyIo} io - 注入的 I/O（契约见 specs/03 §1.1）。
 * @returns {Promise<InputFingerprint>} 含 bytes 与所用策略对应的字段。
 * @throws {HydroToolError} 策略非法、io 缺失、文件不存在或不可读（`INVALID_INPUT`）。
 */
export async function fingerprintFile(path, hashStrategy, io) {
  const target = requireString(path, 'path')
  const strategy = String(hashStrategy)
  if (!HASH_STRATEGIES.includes(strategy)) {
    throw invalidInput(
      `未知的指纹策略 ${JSON.stringify(hashStrategy)}；只支持 ${HASH_STRATEGIES.join(' / ')}。`,
      { field: 'hashStrategy', allowed: [...HASH_STRATEGIES] },
    )
  }
  if (!isPlainObject(io) || !isPlainObject(io.fs) || typeof io.fs.stat !== 'function') {
    throw invalidInput('fingerprintFile 需要注入 io.fs.stat（见 specs/03 §1.1）。', { field: 'io' })
  }

  /** @type {{size: number, mtimeMs: number}} */
  let info
  try {
    info = await io.fs.stat(target)
  } catch (cause) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `无法读取输入文件 ${target}：${summarize(cause)}。`,
      {
        cause,
        details: {
          path: target,
          hint: '确认文件存在且当前用户可读；相对路径应按会话工作目录解析成绝对路径后再传入。',
        },
      },
    )
  }

  /** @type {InputFingerprint} */
  const fingerprint = { path: target, bytes: Math.max(0, Math.trunc(Number(info.size) || 0)) }

  if (strategy === 'sha256') {
    const digest = await hashFile(target, io)
    fingerprint.sha256 = digest
    return fingerprint
  }

  const mtimeMs = Number(info.mtimeMs)
  fingerprint.mtime = Number.isFinite(mtimeMs)
    ? new Date(mtimeMs).toISOString()
    : new Date(0).toISOString()
  return fingerprint
}

/**
 * 读文件内容并算 sha256（`sha256:<hex>`）。
 *
 * @param {string} path
 * @param {KeyIo} io
 * @returns {Promise<string>}
 * @throws {HydroToolError} 读取失败（`INVALID_INPUT`）。
 */
async function hashFile(path, io) {
  const fs = io.fs
  try {
    if (typeof fs.readFileBytes === 'function') {
      const bytes = await fs.readFileBytes(path)
      return createHash('sha256').update(bytes).digest('hex')
    }
    if (typeof fs.readFile !== 'function') {
      throw new Error('io.fs 既不提供 readFileBytes 也不提供 readFile')
    }
    const text = await fs.readFile(path)
    return createHash('sha256').update(String(text), 'utf8').digest('hex')
  } catch (cause) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `无法读取输入文件内容 ${path}：${summarize(cause)}。`,
      { cause, details: { path } },
    )
  }
}

/**
 * 内联数组的指纹：内容哈希 + `bytes: 0`。
 *
 * @param {number[]} values - 已通过参数校验的有限数数组。
 * @returns {InputFingerprint}
 */
export function fingerprintInline(values) {
  const material = JSON.stringify(values)
  return {
    inline: createHash('sha256').update(material, 'utf8').digest('hex'),
    bytes: 0,
  }
}

/* ------------------------------------------------------------------ *
 * 归一化小工具
 * ------------------------------------------------------------------ */

/**
 * 深度归一：对象键排序、丢弃 `undefined`、数值校验、数组保序。
 *
 * @param {unknown} value - 任意 JSON 值。
 * @param {string} where - 报错定位用的路径。
 * @returns {unknown} 归一后的新值。
 * @throws {HydroToolError} 数字非有限或类型无法序列化。
 */
function canonicalize(value, where) {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw invalidInput(
        `${where} 含非有限数字（${String(value)}）；NaN/Infinity 无法进入 content-key。`,
        { field: where, hint: '缺测请用文件表达（CSV 空单元格 / JSON null），不要传 NaN。' },
      )
    }
    return Object.is(value, -0) ? 0 : value
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => canonicalize(item, `${where}[${index}]`))
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const key of Object.keys(/** @type {Record<string, unknown>} */ (value)).sort()) {
      const item = /** @type {Record<string, unknown>} */ (value)[key]
      if (item === undefined) continue
      out[key] = canonicalize(item, `${where}.${key}`)
    }
    return out
  }
  throw invalidInput(`${where} 含无法序列化的值（类型 ${typeof value}）。`)
}

/**
 * 稳定序列化：键已排序，故 `JSON.stringify` 结果稳定。
 *
 * @param {unknown} value - 已归一化的值。
 * @returns {string}
 */
function stableStringify(value) {
  return JSON.stringify(value)
}

/**
 * 取非空字符串。
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidInput(`${field} 必须是非空字符串。`, { field })
  }
  return value.trim()
}

/**
 * 任意值 → 文本（用于环境指纹，缺省为空串）。
 *
 * @param {unknown} value
 * @returns {string}
 */
function asText(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 构造字段级 `INVALID_INPUT`。
 *
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {HydroToolError}
 */
function invalidInput(message, details = {}) {
  return new HydroToolError(ERROR_CODES.INVALID_INPUT, message, {
    details: { ...details, hint: typeof details.hint === 'string' ? details.hint : '按 specs/03 §2 的契约修正后重试。' },
  })
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 单行异常摘要。
 *
 * @param {unknown} error
 * @returns {string}
 */
function summarize(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
