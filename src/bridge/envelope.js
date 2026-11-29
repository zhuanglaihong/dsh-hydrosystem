// @ts-check
/**
 * bridge/envelope.js — JS ↔ Python 信封的构造与解析（specs/01-envelope.md）。
 *
 * 职责：
 *   1. 把一次调用组装成请求对象（由 invoke.js 落地为临时 JSON 文件，不写 stdin）
 *   2. 校验 stdout 的信封，把 `ok:false` 映射成结构化失败结果
 *   3. 处理三件容易出错的小事：stdout 混入非 JSON 噪声、退出码与 ok 不一致、
 *      stderr 里的第三方库日志
 *
 * 硬性规则（两侧都必须遵守）：
 *   - stdout **只输出一行 JSON**；诊断、警告、第三方库日志一律走 stderr
 *   - 退出码：0 成功 / 2 输入错误 / 1 执行失败
 *
 * 本模块是纯函数：不启动进程、不读写文件、不 import 第三方包。
 *
 * @module dsh-hydrosystem/bridge/envelope
 */

import { posix, win32 } from 'node:path'

import { ERROR_CODES, HydroToolError, normalizeErrorCode } from './errors.js'

/**
 * 信封协议版本。任何字段增删都必须递增，并在两侧同时校验。
 * @type {1}
 */
export const ENVELOPE_SCHEMA_VERSION = 1

/**
 * 控制字段：只影响 JS 侧行为（复用/强制/取消/试运行），**永不进入 Python**（R1）。
 * @type {readonly string[]}
 */
const CONTROL_FIELDS = Object.freeze(['reuse', 'force', 'signal', 'dryRun'])

/** stderr 摘要保留的最大字符数（spec §3.3：末 500 字符）。 */
const STDERR_TAIL_LIMIT = 500

/**
 * 请求信封（bridge 写入临时文件，Python 以 argv[1] 读取）。
 * @typedef {object} EnvelopeRequest
 * @property {1} schemaVersion - 协议版本，恒为 {@link ENVELOPE_SCHEMA_VERSION}。
 * @property {string} operation - 操作名，与 Python 脚本同名（inspect/diagnose/…）。
 * @property {Record<string, unknown>} params - 已剔除控制字段的工具参数。
 * @property {string} artifactDir - 产物落盘的绝对路径；Python 侧**只准**写这里。
 */

/**
 * 响应信封里的一条产物记录。
 * @typedef {object} EnvelopeArtifact
 * @property {string} name - 文件名（不含目录）。
 * @property {string} path - 绝对路径，必须位于请求的 artifactDir 内。
 * @property {'image'|'csv'|'json'|'text'|'binary'} kind - 产物类别，供产物层归类与镜像。
 * @property {number} bytes - 文件字节数，用于 meta 与复用校验。
 */

/**
 * 成功响应信封。
 * @typedef {object} EnvelopeSuccess
 * @property {true} ok
 * @property {Record<string, unknown>} data - 工具需要的数据体（永不落盘）。
 * @property {EnvelopeArtifact[]} artifacts - 产物清单，可为空数组。
 * @property {string[]} warnings - 非致命提示（字体缺失、cartopy 缺失等）。
 */

/**
 * 失败响应信封。
 * @typedef {object} EnvelopeFailure
 * @property {false} ok
 * @property {{ code: string, message: string, retryable: boolean, details: Record<string, unknown> }} error
 */

/**
 * 解析结果：成功时 ok:true 且带 data/artifacts，失败时 ok:false 且带 error。
 * @typedef {EnvelopeSuccess | EnvelopeFailure} Envelope
 */

/* ------------------------------------------------------------------ *
 * 请求侧
 * ------------------------------------------------------------------ */

/**
 * 构造请求信封（spec §3.1）。
 *
 * 只做形状组装与两处硬校验，不做业务参数校验（那属于工具层）：
 *   - 剔除 `reuse`/`force`/`signal`/`dryRun` 等控制字段（R1）
 *   - `artifactDir` 必须是非空绝对路径（R2）：Python 侧不解析 cwd，
 *     也不自行决定产物位置，路径策略全部由 JS 侧掌控
 *
 * @param {string} operation - 操作名，如 `'plot'`。
 * @param {Record<string, unknown>|null|undefined} params - 工具参数（已归一化）。
 * @param {string} artifactDir - 本次调用的产物目录，必须是非空绝对路径。
 * @returns {EnvelopeRequest} 可直接 JSON.stringify 的请求体。
 * @throws {HydroToolError} `artifactDir` 不是非空绝对路径时抛 `INVALID_INPUT`。
 */
export function buildEnvelope(operation, params, artifactDir) {
  const dir = assertArtifactDir(artifactDir)
  const source = isPlainObject(params) ? params : {}

  /** @type {Record<string, unknown>} */
  const cleaned = {}
  for (const [key, value] of Object.entries(source)) {
    if (CONTROL_FIELDS.includes(key)) continue
    cleaned[key] = value
  }

  return {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    operation,
    params: cleaned,
    artifactDir: dir,
  }
}

/**
 * 校验产物目录并归一为 `/` 分隔（R2 / R4）。
 *
 * 拒绝空白串、相对路径与非字符串：这类错误若放进请求，Python 侧会在
 * 意料之外的位置落盘，事后再诊断代价很高。
 *
 * @param {unknown} value - 调用方给的产物目录。
 * @returns {string} 归一后的绝对路径。
 * @throws {HydroToolError} 非「非空绝对路径字符串」时抛 `INVALID_INPUT`。
 */
function assertArtifactDir(value) {
  const invalid = () => {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `artifactDir 必须是非空绝对路径，收到 ${JSON.stringify(value)}`, {
      details: { artifactDir: typeof value === 'string' ? value : String(value), hint: '由产物层传入绝对路径（如 /…/cache/…/req-xxx）' },
    })
  }
  if (typeof value !== 'string') invalid()
  const path = String(value)
  // 不做 trim：前后带空白说明上游拼错了，静默修正会掩盖问题
  if (path === '' || path !== path.trim()) invalid()
  if (!posix.isAbsolute(path) && !win32.isAbsolute(path)) invalid()
  return path.replace(/\\/g, '/')
}

/* ------------------------------------------------------------------ *
 * 响应侧
 * ------------------------------------------------------------------ */

/**
 * 解析子进程输出（spec §3.2 / §3.3）。
 *
 * 本函数**不抛错**：一切异常都收敛成 `ok:false` 的结果，由 invoke 按分支处理。
 * 容错顺序：空输出 → 取最后一行可解析 JSON → 校验 `ok` → 校验退出码一致性。
 *
 * @param {string} stdout - 子进程标准输出（应为单行 JSON，可能混入噪声行）。
 * @param {string} stderr - 子进程标准错误（诊断信息，可能为空）。
 * @param {number|null} exitCode - 退出码；被信号终止时为 null。
 * @returns {Envelope} 解析后的信封。
 */
export function parseEnvelope(stdout, stderr, exitCode) {
  const out = typeof stdout === 'string' ? stdout : ''
  const err = typeof stderr === 'string' ? stderr : ''
  const code = typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode : null
  const stderrTail = tail(err)

  // 1) 空输出：exit 2 是「输入错误」，其余（含 0 与信号终止）都是内部错误
  if (out.trim() === '') {
    const failureCode = code === 2 ? ERROR_CODES.INVALID_INPUT : ERROR_CODES.INTERNAL
    return failure(failureCode, `Python 脚本空输出（exitCode=${formatExitCode(code)}）${stderrTail === '' ? '' : `：${stderrTail}`}`, {
      exitCode: code,
      stderr: stderrTail,
    })
  }

  // 2) 取最后一行可解析 JSON（第三方库会往 stdout 打噪声）
  const envelope = findLastJsonObject(out)
  if (envelope === null) {
    return failure(
      ERROR_CODES.INTERNAL,
      `无法解析 Python 输出为信封 JSON（exitCode=${formatExitCode(code)}）：${stderrTail}`,
      { exitCode: code, stderr: stderrTail },
    )
  }

  // 3) ok 必须是布尔：缺字段或类型错误都无从判断成败
  if (typeof envelope.ok !== 'boolean') {
    return failure(ERROR_CODES.INTERNAL, `信封缺少布尔字段 ok（exitCode=${formatExitCode(code)}）`, {
      rawKeys: Object.keys(envelope),
      exitCode: code,
      stderr: stderrTail,
    })
  }

  // 4) 失败信封：以信封为准（退出码只做诊断）
  if (envelope.ok === false) return parseFailureEnvelope(envelope, code, stderrTail)

  // 5) 成功信封：退出码必须为 0，否则以退出码为准（R9 / §3.3）
  if (code !== 0) {
    return failure(
      ERROR_CODES.INTERNAL,
      `退出码与信封不一致：exitCode=${formatExitCode(code)} 但信封 ok=true（以退出码为准）`,
      {
        exitCode: code,
        envelopeOk: true,
        reason: 'exitCode 与信封 ok 不一致',
        stderr: stderrTail,
      },
    )
  }

  return parseSuccessEnvelope(envelope)
}

/**
 * 解析成功信封（R7）：data/artifacts/warnings 缺省按空处理。
 *
 * @param {Record<string, unknown>} envelope - 已确认 `ok === true` 的 JSON 对象。
 * @returns {EnvelopeSuccess} 归一后的成功结果。
 */
function parseSuccessEnvelope(envelope) {
  const rawWarnings = Array.isArray(envelope.warnings) ? envelope.warnings : []
  /** @type {string[]} */
  const warnings = rawWarnings.filter((warning) => typeof warning === 'string')

  const schemaVersion = typeof envelope.schemaVersion === 'number' ? envelope.schemaVersion : null
  if (schemaVersion !== null && schemaVersion > ENVELOPE_SCHEMA_VERSION) {
    // 版本更新是「提示」不是「错误」：旧 JS 仍按已知字段尽力解析
    warnings.push(`信封版本较新：收到 schemaVersion=${schemaVersion}，当前支持 ${ENVELOPE_SCHEMA_VERSION}`)
  }

  return {
    ok: true,
    data: isPlainObject(envelope.data) ? envelope.data : {},
    artifacts: Array.isArray(envelope.artifacts) ? envelope.artifacts : [],
    warnings,
  }
}

/**
 * 解析失败信封（R8）：码归一、details 结构化、保留 retryable。
 *
 * 未知错误码一律归一为 `UPSTREAM_ERROR`，原始码留在 `details.upstreamCode`，
 * 这样上游新增错误码时不会把插件打挂。
 *
 * @param {Record<string, unknown>} envelope - 已确认 `ok === false` 的 JSON 对象。
 * @param {number|null} exitCode - 子进程退出码。
 * @param {string} stderrTail - stderr 末 500 字符。
 * @returns {EnvelopeFailure} 归一后的失败结果。
 */
function parseFailureEnvelope(envelope, exitCode, stderrTail) {
  const rawError = isPlainObject(envelope.error) ? envelope.error : null
  if (rawError === null) {
    return failure(ERROR_CODES.INTERNAL, '失败信封缺少 error 对象', {
      rawKeys: Object.keys(envelope),
      exitCode,
      stderr: stderrTail,
    })
  }

  /** @type {Record<string, unknown>} */
  const details = isPlainObject(rawError.details) ? { ...rawError.details } : {}
  const code = normalizeErrorCode(rawError.code, details)
  const message = typeof rawError.message === 'string' && rawError.message !== ''
    ? rawError.message
    : 'Python 侧执行失败（信封未提供 message）'

  return {
    ok: false,
    error: {
      code,
      message,
      retryable: rawError.retryable === true,
      details,
    },
  }
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 从 stdout 里取**最后一行**可解析 JSON 对象（spec §3.3）。
 *
 * 只接受对象：`null`、数组、标量即使能解析也不算信封，继续向上找。
 *
 * @param {string} stdout - 子进程标准输出。
 * @returns {Record<string, unknown>|null} 最后一个 JSON 对象，找不到返回 null。
 */
function findLastJsonObject(stdout) {
  const lines = stdout.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const candidate = lines[index].trim()
    if (candidate === '') continue
    let parsed
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (isPlainObject(parsed)) return parsed
  }
  return null
}

/**
 * 构造失败结果，统一四字段形状（code / message / retryable / details）。
 *
 * @param {string} code - 已归一的错误码。
 * @param {string} message - 面向模型与用户的说明。
 * @param {Record<string, unknown>} [details] - 结构化细节。
 * @returns {EnvelopeFailure} 失败信封。
 */
function failure(code, message, details = {}) {
  return { ok: false, error: { code, message, retryable: false, details } }
}

/**
 * 取字符串末尾若干字符（诊断摘要用）。
 *
 * @param {string} text - 原始文本。
 * @returns {string} 去掉首尾空白后的末 {@link STDERR_TAIL_LIMIT} 个字符。
 */
function tail(text) {
  const trimmed = text.trim()
  return trimmed.length <= STDERR_TAIL_LIMIT ? trimmed : trimmed.slice(-STDERR_TAIL_LIMIT)
}

/**
 * 判断值是否为「普通对象」（排除 null 与数组）。
 *
 * @param {unknown} value - 待判断的值。
 * @returns {value is Record<string, unknown>} 是普通对象时为 true。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把退出码格式化成可读片段（null 表示被信号终止）。
 *
 * @param {number|null} exitCode - 退出码。
 * @returns {string} 可读文本。
 */
function formatExitCode(exitCode) {
  return exitCode === null ? 'null（被信号终止）' : String(exitCode)
}