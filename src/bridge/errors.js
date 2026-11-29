// @ts-check
/**
 * bridge/errors.js — 统一错误类型与错误码归一（specs/01 §4）。
 *
 * 设计要点：
 *   - **纯模块**：不 import 任何第三方包，可在零依赖环境被单元测试直接引入。
 *   - 错误码是稳定契约：模型会看到 `code`，用户会按 code 搜索，因此新增码必须
 *     同时更新 spec 与本枚举。
 *   - 未知码一律归一为 `UPSTREAM_ERROR`，原始码保留在 `details.upstreamCode`，
 *     避免上游新增错误码时把插件打挂。
 *
 * @module dsh-hydrosystem/bridge/errors
 */

/**
 * 稳定的错误码枚举。
 * @readonly
 */
export const ERROR_CODES = Object.freeze({
  /** 插件 Python 环境未准备或损坏。 */
  ENV_NOT_READY: 'ENV_NOT_READY',
  /** 入参校验失败（模型给错了参数）。 */
  INVALID_INPUT: 'INVALID_INPUT',
  /** 输入数据无法解析（列缺失、时间不单调等）。 */
  DATA_PARSING_FAILED: 'DATA_PARSING_FAILED',
  /** 单位不兼容或缺失。 */
  UNIT_MISMATCH: 'UNIT_MISMATCH',
  /** 上游包执行失败。 */
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  /** 超时。 */
  TIMEOUT: 'TIMEOUT',
  /** 插件内部错误（含取消）。 */
  INTERNAL: 'INTERNAL',
})

/** 合法错误码集合。 */
const KNOWN_CODES = new Set(Object.values(ERROR_CODES))

/**
 * 插件内部统一错误。
 *
 * 与普通 `Error` 的区别：带稳定 `code`、`retryable` 与结构化 `details`，
 * 便于 bridge 层与工具层无歧义地转成信封 JSON 与模型可读文案。
 */
export class HydroToolError extends Error {
  /**
   * @param {string} code - ERROR_CODES 之一（未知值会被归一）。
   * @param {string} message - 面向模型与用户的简短说明。
   * @param {object} [options]
   * @param {boolean} [options.retryable=false] - 是否值得重试。
   * @param {Record<string, unknown>} [options.details={}] - 结构化细节。
   * @param {unknown} [options.cause] - 原始错误。
   */
  constructor(code, message, { retryable = false, details = {}, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'HydroToolError'
    /** @type {string} 归一后的稳定错误码。 */
    this.code = normalizeErrorCode(code, details)
    /** @type {boolean} */
    this.retryable = retryable === true
    /** @type {Record<string, unknown>} */
    this.details = details ?? {}
  }
}

/**
 * 归一错误码：已知码原样返回，未知码降级为 `UPSTREAM_ERROR`。
 *
 * 归一记录写入 `details.upstreamCode`（就地修改传入的 details），
 * 这样 bridge 层不必额外分支。
 *
 * @param {unknown} code - 待归一的值。
 * @param {Record<string, unknown>} [details] - 会被就地补充 `upstreamCode`。
 * @returns {string} 合法错误码。
 */
export function normalizeErrorCode(code, details = {}) {
  if (typeof code === 'string' && KNOWN_CODES.has(code)) return code
  const upstreamCode = typeof code === 'string' ? code : String(code)
  details.upstreamCode = upstreamCode
  return ERROR_CODES.UPSTREAM_ERROR
}

/**
 * 判断是否为插件自有错误。
 * @param {unknown} value
 * @returns {value is HydroToolError}
 */
export function isHydroToolError(value) {
  return value instanceof HydroToolError
}

/**
 * 把任意错误转成模型可读的一行文案。
 *
 * 约定：`CODE: message（可重试|不可重试） 建议：<hint>`。
 * `details.hint` 存在时附在末尾——这是让模型知道"下一步该做什么"的主要通道。
 *
 * @param {unknown} error
 * @returns {string}
 */
export function toModelMessage(error) {
  if (!isHydroToolError(error)) {
    const message = error instanceof Error ? error.message : String(error)
    return `${ERROR_CODES.INTERNAL}: ${message}`
  }
  const retry = error.retryable ? '（可重试）' : '（不可重试）'
  const hint = typeof error.details?.hint === 'string' && error.details.hint !== ''
    ? ` 建议：${error.details.hint}`
    : ''
  return `${error.code}: ${error.message}${retry}${hint}`
}

/**
 * 把任意错误转成信封里的 `error` 对象（供 Python 侧或桥接层复用）。
 *
 * @param {unknown} error
 * @returns {{code: string, message: string, retryable: boolean, details: Record<string, unknown>}}
 */
export function toEnvelopeError(error) {
  if (isHydroToolError(error)) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      details: error.details ?? {},
    }
  }
  const details = {}
  return {
    code: normalizeErrorCode(undefined, details),
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
    details,
  }
}