// @ts-check
/**
 * panel/routes.js — 面板的 HTTP 端点（Host 侧）。
 *
 * 为什么用 `webServer.register` 而不是 RPC：第三方静态 client bundle 只拿得到
 * `require('react')`，没有宿主 RPC 通道（`host.call` 属于动态 Cordis 插件）。
 * 页面与宿主同源（`http://127.0.0.1:<port>`），因此同源 `fetch('/hydrosystem/api/…')`
 * 是唯一在**已发布插件**里稳定可用的通路。
 *
 * 守门（`connection.requestRejection`）：只接受本机页面发起的请求，挡掉跨站
 * Origin 与未认证请求；`connection` 服务不存在时退化为「只接受同源」，绝不
 * 因此把端点敞开给任意来源。
 *
 * 端点（前缀 `/hydrosystem/api`）：
 *   GET  /snapshot  → 面板快照（环境 + 路径 + 数据集 + 产物汇总）
 *   POST /check     → { dataset, basinId?, variable?, timeRange? } 确定性核查
 *
 * 为什么核查走 POST 而不是交给 agent：核查是一次**有界、可重复、秒级**的只读
 * 分析（抽样流域→物化→体检），不需要模型推理，也不该让用户等一个会话。它调
 * 的是与 `hydro_inspect` 同一份 handleInspect，结果写回登记表 lastCheck。
 * 下载/登记这类**长时间、要决策**的动作仍由 client 开新会话交给 agent。
 *
 * 为什么读用 resource、写用 handler：宿主的 `WebResourceRoute` 只把 GET/HEAD
 * 交给 resource（其它方法 405 且不读 body）；POST 必须用 handler 自己读 body、
 * 自己写响应。两者共用 `rejectionFor()`，不出现两套鉴权。
 *
 * @module dsh-hydrosystem/panel/routes
 */

import { isHydroToolError } from '../bridge/errors.js'

/** 端点前缀（与 client.js 里的常量必须一致）。 */
export const API_PREFIX = '/hydrosystem/api'

/**
 * 注册面板端点。
 *
 * @param {{ctx: any, service: any, io: any}} input
 * @returns {(() => void)|null} 释放函数；宿主没有 `webServer` 时返回 null（面板降级为静态骨架）
 */
export function registerPanelRoutes({ ctx, service, io }) {
  const webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    io?.logger?.info?.('hydrosystem: 宿主没有 webServer 服务，面板保持静态（无法读取真实数据）。')
    return null
  }

  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined

  /**
   * 请求守门。
   *
   * `requestRejection` 由宿主给结论（Host/Origin fence + 已认证 peer）；它返回
   * 非空即拒绝。服务缺失时只做最小检查：带 Origin 就必须与请求自身 host 同源。
   *
   * @param {Request} request
   * @returns {string|null} 拒绝原因；null 表示放行
   */
  function rejectionFor(request) {
    try {
      if (typeof connection?.requestRejection === 'function') {
        const rejection = connection.requestRejection(request)
        if (rejection === undefined || rejection === null) return null
        return typeof rejection === 'string' ? rejection : '请求未通过宿主校验。'
      }
    } catch (error) {
      return error instanceof Error ? error.message : '请求校验失败。'
    }
    const origin = request.headers.get('origin')
    if (origin === null || origin === '') return null
    try {
      return new URL(origin).host === new URL(request.url).host ? null : '这个请求不是来自本机 DSH 页面，已拒绝。'
    } catch {
      return '请求的 Origin 无法解析，已拒绝。'
    }
  }

  /**
   * 读端点：GET /snapshot。
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async function handleSnapshot(request) {
    const rejection = rejectionFor(request)
    if (rejection !== null) return json(403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '快照端点只读。' } })
    }
    try {
      return json(200, { ok: true, snapshot: await service.snapshot() })
    } catch (error) {
      return json(500, { ok: false, error: { code: 'INTERNAL', message: errorText(error) } })
    }
  }

  /**
   * `node:http` 的 IncomingMessage → Fetch Request（守门只读方法/URL/头）。
   *
   * @param {any} req
   * @returns {Request}
   */
  function toRequest(req) {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === 'string') headers.append(name, item)
      }
    }
    return new Request(new URL(req.url ?? '/', 'http://placeholder'), { method: req.method ?? 'GET', headers })
  }

  /** @param {any} res @param {number} status @param {unknown} body */
  function writeJson(res, status, body) {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(payload)),
    })
    res.end(payload)
  }

  /** @param {any} req @returns {Promise<string>} */
  async function readBody(req) {
    /** @type {Buffer[]} */
    const chunks = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  }

  /**
   * 写端点：POST /check（确定性核查）。
   *
   * @param {any} req
   * @param {any} res
   * @returns {Promise<void>}
   */
  async function handleCheck(req, res) {
    const rejection = rejectionFor(toRequest(req))
    if (rejection !== null) {
      writeJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
      return
    }
    if (String(req.method ?? '').toUpperCase() !== 'POST') {
      writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '核查入口只接受 POST。' } })
      return
    }
    /** @type {any} */
    let payload = {}
    try {
      const text = await readBody(req)
      payload = text === '' ? {} : JSON.parse(text)
    } catch {
      writeJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message: '请求体不是合法 JSON。' } })
      return
    }
    try {
      const check = await service.checkDataset(payload)
      writeJson(res, 200, { ok: true, check })
    } catch (error) {
      // 业务错误（HydroToolError）带可行动的 code/message/hint，按语义选状态码；
      // 其它一律 500，且绝不把宿主英文原话直接抛给面板。
      if (isHydroToolError(error)) {
        const status = error.code === 'ENV_NOT_READY' ? 503 : 400
        writeJson(res, status, {
          ok: false,
          error: { code: error.code, message: error.message, details: error.details ?? {} },
        })
        return
      }
      writeJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: errorText(error) } })
    }
  }

  /** @type {Array<() => void>} */
  const disposers = []
  disposers.push(webServer.register({ kind: 'exact', path: `${API_PREFIX}/snapshot`, resource: handleSnapshot }))
  disposers.push(webServer.register({ kind: 'exact', path: `${API_PREFIX}/check`, handler: handleCheck }))

  io?.logger?.info?.(`hydrosystem: 面板端点已挂载 ${API_PREFIX}`)
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 释放失败不影响卸载
      }
    }
  }
}

/**
 * @param {number} status
 * @param {unknown} body
 * @returns {Response}
 */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}