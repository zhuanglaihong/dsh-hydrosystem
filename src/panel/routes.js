// @ts-check
/**
 * panel/routes.js — 面板的 HTTP 端点（Host 侧只读/受控写）。
 *
 * 为什么用 `webServer.register` 而不是 RPC：第三方静态 client bundle 只拿得到
 * `require('react')`，没有宿主 RPC 通道（`host.call` 属于动态 Cordis 插件）。
 * 页面与宿主同源（`http://127.0.0.1:<port>`），因此同源 `fetch('/hydrosystem/api/…')`
 * 是唯一在**已发布插件**里稳定可用的通路。
 *
 * 守门（`connection.requestRejection`）：只接受本机页面发起的请求，
 * 挡掉跨站 Origin 与未认证 peer；`connection` 服务不存在时退化为「只接受
 * 同源 + 无 Origin 的本机请求」，绝不因此把端点敞开到任意来源。
 *
 * 端点（前缀 `/hydrosystem/api`）：
 *   GET  /snapshot          → 面板快照（环境 + 路径 + 数据集 + 产物汇总 + 任务）
 *   POST /download          → { dataset, resume } 起下载任务，返回任务视图
 *   POST /register          → { id, path, kind?, reader? } 登记已有目录，返回登记结果
 *   GET  /job?id=<jobId>    → 任务进度
 *
 * 为什么下载要单独用 handler：宿主的 `WebResourceRoute` **只把 GET/HEAD 交给
 * resource**，其它方法一律 405 且请求体根本不读（`dsh-host-webserver` 的
 * `serveResource`）。文档的原话是「执行动作的路由应当是 handler」。所以：
 *   - 读（snapshot / job）→ resource，简单、可被 `readResource` 复用；
 *   - 写（download）→ handler，自己读 body、自己按同一套守门判定。
 * 两者共用 `rejectionFor()`，不出现两套鉴权。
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
        if (rejection !== undefined && rejection !== null) {
          return '这个请求不是来自本机 DSH 页面，已拒绝。'
        }
        return null
      }
    } catch {
      return '请求校验失败，已拒绝。'
    }
    const origin = request.headers.get('origin')
    if (origin === null) return null
    try {
      return new URL(origin).host === new URL(request.url).host ? null : '这个请求来自其它站点，已拒绝。'
    } catch {
      return '请求来源无法识别，已拒绝。'
    }
  }

  /**
   * @param {unknown} body
   * @param {number} [status]
   * @returns {Response}
   */
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        // 面板数据全是本机实时状态，禁止任何中间层缓存。
        'cache-control': 'no-store',
      },
    })

  /**
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async function handle(request) {
    const rejection = rejectionFor(request)
    if (rejection !== null) return json({ ok: false, error: { code: 'FORBIDDEN', message: rejection } }, 403)

    let url
    try {
      url = new URL(request.url)
    } catch {
      return json({ ok: false, error: { code: 'INVALID_INPUT', message: '无法解析请求地址。' } }, 400)
    }
    const route = url.pathname.slice(API_PREFIX.length) || '/'
    const method = request.method.toUpperCase()

    if (route === '/snapshot' && method === 'GET') {
      const snapshot = await service.snapshot()
      return json({ ok: true, snapshot })
    }

    if (route === '/download' && method === 'POST') {
      /** @type {any} */
      let payload = {}
      try {
        const text = await request.text()
        payload = text === '' ? {} : JSON.parse(text)
      } catch {
        return json({ ok: false, error: { code: 'INVALID_INPUT', message: '请求体不是合法 JSON。' } }, 400)
      }
      const result = await service.startDownload(payload)
      return json(result, result?.ok === true ? 200 : 400)
    }

    if (route === '/job' && method === 'GET') {
      const id = url.searchParams.get('id') ?? ''
      const result = await service.jobOf(id)
      return json(result, result?.ok === true ? 200 : 404)
    }

    return json({ ok: false, error: { code: 'NOT_FOUND', message: '没有这个端点。' } }, 404)
  }

  /**
   * `node:http` 的 IncomingMessage → Fetch Request。
   *
   * 只带方法、URL 与请求头：守门只读这三样（Host / Origin / Cookie）。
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

  /** @type {Array<() => void>} */
  const disposers = []

  // 读：resource（GET/HEAD）
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${API_PREFIX}/snapshot`,
    resource: (request) => handle(request),
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${API_PREFIX}/job`,
    resource: (request) => handle(request),
  }))
  // 写：handler（POST）。resource 拿不到 POST，这是宿主契约。
  /**
   * 造一个「POST + JSON」的 handler。
   *
   * @param {string} path
   * @param {(payload: any) => Promise<any>} run
   */
  function postRoute(path, run) {
    return {
      kind: 'exact',
      path,
      handler: async (req, res) => {
        const rejection = rejectionFor(toRequest(req))
        if (rejection !== null) {
          writeJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: rejection } })
          return
        }
        if (String(req.method ?? '').toUpperCase() !== 'POST') {
          writeJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '这个入口只接受 POST。' } })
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
          const result = await run(payload)
          writeJson(res, result?.ok === true ? 200 : 400, result)
        } catch (error) {
          writeJson(res, 500, {
            ok: false,
            error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) },
          })
        }
      },
    }
  }

  disposers.push(webServer.register(postRoute(`${API_PREFIX}/download`, (payload) => service.startDownload(payload))))
  disposers.push(webServer.register(postRoute(`${API_PREFIX}/register`, (payload) => service.registerDataset(payload))))
  const dispose = () => {
    for (const item of disposers.reverse()) {
      try {
        item()
      } catch {
        // 释放失败不影响卸载
      }
    }
  }

  io?.logger?.info?.(`hydrosystem: 面板端点已挂载 ${API_PREFIX}`)
  return typeof dispose === 'function' ? dispose : null
}