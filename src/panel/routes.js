// @ts-check
/**
 * panel/routes.js — 面板的 HTTP 端点（Host 侧，只读）。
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
 * 只有一个端点：`GET /snapshot`。面板只读——会改磁盘的动作（下载、登记）不在这里，
 * 用户点「确定」后由 `client.js` 新开一个会话交给 agent 执行：过程在对话里可见、
 * 可随时停止、刷新页面也不会丢。端点越少，守门的面积越小。
 *
 * 用 `resource` 而不是 `handler`：宿主的 `WebResourceRoute` 只把 GET/HEAD 交给
 * resource（`dsh-host-webserver` 的 `serveResource`，其它方法 405 且不读 body），
 * 正好只读；写操作本来就不该出现在这条通道上。
 *
 * @module dsh-hydrosystem/panel/routes
 */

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
   * 把一个请求翻译成 HTTP 响应。
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async function handle(request) {
    const rejection = rejectionFor(request)
    if (rejection !== null) return json(403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })

    const url = new URL(request.url)
    if (url.pathname !== `${API_PREFIX}/snapshot`) {
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个端点。' } })
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '面板端点只读。' } })
    }
    try {
      return json(200, { ok: true, snapshot: await service.snapshot() })
    } catch (error) {
      return json(500, {
        ok: false,
        error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  return webServer.register({ kind: 'exact', path: `${API_PREFIX}/snapshot`, resource: handle })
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