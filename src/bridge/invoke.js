// @ts-check
/**
 * bridge/invoke.js — 一次 Python 脚本调用的完整生命周期（specs/01b）。
 *
 * 职责：分配临时目录 → 写入请求 → 起子进程 → 归一结果 → **无论如何都清理**。
 *
 * 边界：
 *   - 不决定产物落在哪（artifactDir 由产物层给）
 *   - 不决定超时策略（timeoutMs 由工具层给）
 *   - 不解析业务数据（信封解析交给 envelope）
 *
 * 所有 I/O 经 `io` 注入：单测可零进程、零文件系统地覆盖超时/取消/清理分支。
 *
 * @module dsh-hydrosystem/bridge/invoke
 */

import { join } from 'node:path'
import { buildEnvelope, parseEnvelope } from './envelope.js'
import { ERROR_CODES, HydroToolError } from './errors.js'

/** 默认单次调用超时（毫秒）。 */
export const DEFAULT_INVOKE_TIMEOUT_MS = 60_000

/**
 * @typedef {object} InvokeIo
 * 统一契约：文件系统操作一律在 `io.fs.*` 下（与 env/artifacts 层一致），
 * 进程与时间在顶层。历史上本文件曾按扁平结构调用，与 createNodeIo 的嵌套
 * 返回形状不一致，导致真实调用 `TypeError: io.writeFile is not a function`
 * —— 已修正并由 test/integration/invoke-real-io.test.mjs 守护。
 * @property {{ mkdtemp: (prefix: string) => Promise<string>, writeFile: (path: string, text: string) => Promise<void>, rm: (path: string) => Promise<void> }} fs
 * @property {(argv: string[], opts: {timeoutMs: number, signal?: AbortSignal, onStderr?: (chunk: string) => void}) =>
 *   Promise<{code: number|null, stdout: string, stderr: string, timedOut?: boolean, aborted?: boolean}>} run
 * @property {() => number} now
 * @property {{info: (m: string) => void, debug: (m: string) => void, warn: (m: string) => void}} logger
 */

/**
 * @typedef {object} InvokeOptions
 * @property {string} python - 解释器绝对路径。
 * @property {string} script - 脚本绝对路径。
 * @property {string} operation - 操作名，写入信封。
 * @property {Record<string, unknown>} params - 工具参数（控制字段会被剔除）。
 * @property {string} artifactDir - 产物目录绝对路径。
 * @property {number} [timeoutMs]
 * @property {AbortSignal} [signal]
 * @property {(chunk: string) => void} [onStderr]
 * @property {InvokeIo} io
 */

/**
 * 调用一个 Python 脚本并按信封协议归一结果。
 *
 * @param {InvokeOptions} options
 * @returns {Promise<{ok: true, data: Record<string, unknown>, artifacts: Array<Record<string, unknown>>, warnings: string[]}>}
 * @throws {HydroToolError} 超时、取消、脚本失败或启动失败。
 */
export async function invokePython(options) {
  const {
    python,
    script,
    operation,
    params,
    artifactDir,
    timeoutMs = DEFAULT_INVOKE_TIMEOUT_MS,
    signal,
    onStderr,
    io,
  } = options

  assertNonEmpty('python', python)
  assertNonEmpty('script', script)
  assertNonEmpty('operation', operation)
  assertNonEmpty('artifactDir', artifactDir)
  if (!io) throw new HydroToolError(ERROR_CODES.INTERNAL, 'invoke 缺少 io 注入')

  // 预检取消（审阅 P0-3）：signal 已经 aborted 时，'abort' 事件不会再触发，
  // 若照常起子进程它会跑满整个率定才结束。这里在分配目录/起进程**之前**即抛，
  // 已取消的任务一个子进程都不起。
  if (signal?.aborted === true) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '执行已取消', {
      retryable: true,
      details: { operation, cancelled: true },
    })
  }

  // 先分配目录再进入 try：目录一旦创建，就必须在 finally 里回收。
  const dir = await io.fs.mkdtemp('dsh-hydro-')
  try {
    const envelope = buildEnvelope(operation, params, artifactDir)
    const requestPath = join(dir, 'request.json')
    await io.fs.writeFile(requestPath, JSON.stringify(envelope))

    /** @type {{code: number|null, stdout: string, stderr: string, timedOut?: boolean, aborted?: boolean}} */
    let runResult
    try {
      runResult = await io.run([python, script, requestPath], {
        timeoutMs,
        ...(signal === undefined ? {} : { signal }),
        ...(onStderr === undefined ? {} : { onStderr }),
      })
    } catch (cause) {
      throw new HydroToolError(
        ERROR_CODES.INTERNAL,
        `无法启动 Python 子进程：${cause instanceof Error ? cause.message : String(cause)}`,
        { retryable: false, details: { operation }, cause },
      )
    }

    if (runResult.timedOut === true) {
      throw new HydroToolError(ERROR_CODES.TIMEOUT, `执行超时（${timeoutMs}ms），未取得结果`, {
        retryable: true,
        details: { operation, timeoutMs },
      })
    }
    if (runResult.aborted === true || signal?.aborted === true) {
      throw new HydroToolError(ERROR_CODES.INTERNAL, '执行已取消', {
        retryable: true,
        details: { operation },
      })
    }

    const parsed = parseEnvelope(runResult.stdout ?? '', runResult.stderr ?? '', runResult.code ?? null)
    if (parsed.ok !== true) {
      throw new HydroToolError(parsed.error.code, parsed.error.message, {
        retryable: parsed.error.retryable,
        details: parsed.error.details,
      })
    }
    return parsed
  } finally {
    // 清理失败不得覆盖主结果或主错误（specs/01b R4）。
    try {
      await io.fs.rm(dir)
    } catch (cause) {
      io.logger.warn(
        `临时目录清理失败（不影响本次结果）：${cause instanceof Error ? cause.message : String(cause)}`,
      )
    }
  }
}

/**
 * 校验必填字符串参数。
 * @param {string} name
 * @param {unknown} value
 * @returns {void}
 */
function assertNonEmpty(name, value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `invoke 缺少必需参数 ${name}`)
  }
}
