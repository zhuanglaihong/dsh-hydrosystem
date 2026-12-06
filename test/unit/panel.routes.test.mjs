// @ts-check
/**
 * panel/routes.test.mjs — 面板端点：路由挂载、守门、三条端点的响应形状。
 *
 * 用假的 webServer / connection，不起 HTTP 服务：这里要验的是「我们怎么用
 * 那两个服务」，而不是宿主自己的网络栈。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { API_PREFIX, registerPanelRoutes } from '../../src/panel/routes.js'

/**
 * @param {{reject?: (request: Request) => unknown, route?: any}} [options]
 */
function harness(options = {}) {
  /** @type {Map<string, any>} */
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
      }
    },
  }
  const connection = {
    requestRejection(request) {
      return options.reject ? options.reject(request) : undefined
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      return undefined
    },
  }
  return {
    ctx,
    routes,
    route: (path) => routes.get(path),
  }
}

/**
 * 走一个 resource 路由（GET/HEAD）。
 *
 * @param {any} h
 * @param {string} path
 * @param {RequestInit} [init]
 */
function get(h, path, init = {}) {
  // path 可以带查询串（端点要读 query），但路由表按不带查询的路径登记。
  const routePath = path.split('?')[0]
  const route = h.route(routePath)
  // 真实宿主的未匹配路径会落到 fallback（静态站），这里等价成 404。
  if (route === undefined) return Promise.resolve(new Response(null, { status: 404 }))
  return route.resource(new Request('http://127.0.0.1:5000' + path, init))
}

/**
 * 走下载 handler 路由（POST）。假的 IncomingMessage 用 async iterable 提供 body。
 *
 * @param {any} h
 * @param {Record<string, unknown>} payload
 * @param {{method?: string, cookie?: string}} [options]
 */
async function postDownload(h, payload, options = {}) {
  const body = Buffer.from(JSON.stringify(payload))
  const req = {
    method: options.method ?? 'POST',
    url: '/hydrosystem/api/download',
    headers: { 'content-type': 'application/json', ...(options.cookie ? { cookie: options.cookie } : {}) },
    async *[Symbol.asyncIterator]() {
      yield body
    },
  }
  let status = 0
  let text = ''
  const res = {
    writeHead(code) {
      status = code
      return res
    },
    end(chunk) {
      text = typeof chunk === 'string' ? chunk : ''
    },
  }
  await h.route('/hydrosystem/api/download').handler(req, res)
  return { status, body: text === '' ? null : JSON.parse(text) }
}

/** @type {any} */
const stubService = {
  async snapshot() {
    return { generatedAt: '2026-12-07T00:00:00.000Z', env: { ready: true }, paths: {}, datasets: [], artifacts: {}, jobs: [] }
  },
  async startDownload(payload) {
    if (payload?.dataset !== 'camels_us') {
      return { ok: false, error: { code: 'INVALID_INPUT', message: '没有这个数据集。' } }
    }
    return { ok: true, job: { id: 'dl-1', dataset: 'camels_us', status: 'running', percent: 0 } }
  },
  async registerDataset(payload) {
    if (payload?.id !== 'my-basin') {
      return { ok: false, error: { code: 'INVALID_INPUT', message: '缺少目录路径。' } }
    }
    return { ok: true, registered: { id: 'my-basin', kind: 'selfmade' }, hints: [] }
  },
  async jobOf(id) {
    if (id !== 'dl-1') return { ok: false, error: { code: 'INVALID_INPUT', message: '没有这个任务。' } }
    return { ok: true, job: { id, status: 'done', percent: 100 } }
  },
}

const io = { logger: { info() {}, warn() {} } }

test('TC-18-10 三个端点各自挂载；读用 resource、写用 handler（宿主 resource 拿不到 POST）', () => {
  const h = harness()
  const dispose = registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  assert.equal(API_PREFIX, '/hydrosystem/api')
  assert.deepEqual(
    Array.from(h.routes.keys()).sort(),
    [
      '/hydrosystem/api/download',
      '/hydrosystem/api/job',
      '/hydrosystem/api/register',
      '/hydrosystem/api/snapshot',
    ],
  )
  assert.equal(typeof h.route('/hydrosystem/api/snapshot').resource, 'function')
  assert.equal(typeof h.route('/hydrosystem/api/job').resource, 'function')
  assert.equal(typeof h.route('/hydrosystem/api/download').handler, 'function')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(h.routes.size, 0)
})

test('TC-18-11 宿主没有 webServer：返回 null，不抛（面板退化为静态）', () => {
  const dispose = registerPanelRoutes({
    ctx: { get: () => undefined },
    service: stubService,
    io,
  })
  assert.equal(dispose, null)
})

test('TC-18-12 GET /snapshot 返回 {ok:true,snapshot}，并带 no-store', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await get(h, '/hydrosystem/api/snapshot')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.snapshot.env.ready, true)
})

test('TC-18-13 守门：requestRejection 给出结论 → 403，且不触碰业务', async () => {
  const h = harness({ reject: () => ({ reason: 'cross-origin' }) })
  let called = 0
  registerPanelRoutes({
    ctx: h.ctx,
    service: {
      async snapshot() {
        called += 1
        return {}
      },
      async startDownload() {
        called += 1
        return { ok: true }
      },
      async jobOf() {
        called += 1
        return { ok: true }
      },
    },
    io,
  })
  const response = await get(h, '/hydrosystem/api/snapshot')
  assert.equal(response.status, 403)
  assert.equal(called, 0)
  const body = await response.json()
  assert.equal(body.error.code, 'FORBIDDEN')
})

test('TC-18-14 没有 connection 服务时：跨站 Origin 仍被拒绝，同源放行', async () => {
  const ctx = {
    get(name) {
      if (name !== 'webServer') return undefined
      return { register: (route) => { ctx._routes = Object.assign(ctx._routes || {}, { [route.path]: route }); return () => {} } }
    },
    _routes: {},
  }
  registerPanelRoutes({ ctx, service: stubService, io })
  const resource = /** @type {any} */ (ctx)._routes['/hydrosystem/api/snapshot'].resource

  const cross = await resource(
    new Request('http://127.0.0.1:5000/hydrosystem/api/snapshot', { headers: { origin: 'https://evil.example' } }),
  )
  assert.equal(cross.status, 403)

  const same = await resource(
    new Request('http://127.0.0.1:5000/hydrosystem/api/snapshot', { headers: { origin: 'http://127.0.0.1:5000' } }),
  )
  assert.equal(same.status, 200)
})

test('TC-18-15 POST /download：合法请求起任务，未知数据集 400，非 POST 405', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const okResponse = await postDownload(h, { dataset: 'camels_us' })
  assert.equal(okResponse.status, 200)
  assert.equal(okResponse.body.job.id, 'dl-1')

  const badResponse = await postDownload(h, { dataset: 'nope' })
  assert.equal(badResponse.status, 400)
  assert.equal(badResponse.body.error.code, 'INVALID_INPUT')

  const wrongMethod = await postDownload(h, {}, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
})

test('TC-18-16 GET /job：有任务 200，没有 404；未知端点 404', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const found = await get(h, '/hydrosystem/api/job?id=dl-1')
  assert.equal(found.status, 200)
  assert.equal((await found.json()).job.status, 'done')

  const missing = await get(h, '/hydrosystem/api/job?id=zzz')
  assert.equal(missing.status, 404)

  const unknown = await get(h, '/hydrosystem/api/nope')
  assert.equal(unknown.status, 404)
})