// @ts-check
/**
 * panel/routes.test.mjs — 面板端点：路由挂载、守门、响应形状。
 *
 * 用假的 webServer / connection，不起 HTTP 服务：这里要验的是「我们怎么用
 * 那两个服务」，而不是宿主自己的网络栈。
 *
 * 只有一个端点（`GET /snapshot`），因为面板只读：会改磁盘的动作由 agent 在
 * 会话里执行，不走这条通道。所以这里的用例也只剩「挂载 + 守门 + 四种状态码」。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { API_PREFIX, registerPanelRoutes } from '../../src/panel/routes.js'

/**
 * @param {{reject?: (request: Request) => unknown, noConnection?: boolean}} [options]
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
      if (name === 'connection') return options.noConnection ? undefined : connection
      return undefined
    },
  }
  return { ctx, routes, route: (path) => routes.get(path) }
}

/** @type {any} */
const stubService = {
  async snapshot() {
    return {
      generatedAt: '2026-12-07T00:00:00.000Z',
      env: { ready: true },
      paths: { datasetsDir: '/d' },
      datasets: [],
      artifacts: { total: 0, recent: [], byClass: {}, skippedCorrupt: 0 },
    }
  },
}

const io = { logger: { info() {}, warn() {} } }

/**
 * @param {any} h
 * @param {RequestInit} [init]
 */
function call(h, init = {}) {
  return h.route(`${API_PREFIX}/snapshot`).resource(
    new Request('http://127.0.0.1:5000' + API_PREFIX + '/snapshot', init),
  )
}

test('TC-18-10 端点挂在前缀上，且只有快照一个（面板只读）', () => {
  const h = harness()
  const dispose = registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  assert.equal(API_PREFIX, '/hydrosystem/api')
  assert.deepEqual(Array.from(h.routes.keys()), ['/hydrosystem/api/snapshot'])
  assert.equal(typeof h.route('/hydrosystem/api/snapshot').resource, 'function')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(h.routes.size, 0, '卸载必须撤掉路由，否则插件重载会撞 duplicate path')
})

test('TC-18-11 宿主没有 webServer 时不报错，返回 null（面板降级为静态骨架）', () => {
  const ctx = { get: () => undefined }
  assert.equal(registerPanelRoutes({ ctx, service: stubService, io }), null)
})

test('TC-18-12 正常请求 200，返回 { ok, snapshot }，响应禁止缓存', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await call(h)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(String(response.headers.get('content-type')), /application\/json/)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.snapshot.env.ready, true)
})

test('TC-18-13 宿主判定拒绝时 403，且不泄漏内部原因之外的任何数据', async () => {
  const h = harness({ reject: () => 403 })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await call(h)
  assert.equal(response.status, 403)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'FORBIDDEN')
  assert.equal(body.snapshot, undefined)
})

test('TC-18-14 守门抛错也当拒绝处理（宁可 403 不能放行）', async () => {
  const h = harness({
    reject: () => {
      throw new Error('boom')
    },
  })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  const response = await call(h)
  assert.equal(response.status, 403)
})

test('TC-18-15 没有 connection 服务时：跨站 Origin 拒绝，同源与无 Origin 放行', async () => {
  const h = harness({ noConnection: true })
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const cross = await call(h, { headers: { origin: 'https://evil.example' } })
  assert.equal(cross.status, 403)

  const same = await call(h, { headers: { origin: 'http://127.0.0.1:5000' } })
  assert.equal(same.status, 200)

  const bare = await call(h)
  assert.equal(bare.status, 200)
})

test('TC-18-16 非 GET/HEAD 405；未知路径 404；服务抛错 500', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const post = await call(h, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal((await post.json()).error.code, 'METHOD_NOT_ALLOWED')

  const head = await call(h, { method: 'HEAD' })
  assert.equal(head.status, 200)

  const unknown = await h
    .route(`${API_PREFIX}/snapshot`)
    .resource(new Request('http://127.0.0.1:5000/hydrosystem/api/nope'))
  assert.equal(unknown.status, 404)

  const h2 = harness()
  registerPanelRoutes({
    ctx: h2.ctx,
    service: {
      async snapshot() {
        throw new Error('数据库炸了')
      },
    },
    io,
  })
  const broken = await call(h2)
  assert.equal(broken.status, 500)
  assert.equal((await broken.json()).error.code, 'INTERNAL')
})