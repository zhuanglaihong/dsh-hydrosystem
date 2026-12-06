// @ts-check
/**
 * panel/routes.test.mjs — 面板端点：路由挂载、守门、响应形状。
 *
 * 用假的 webServer / connection，不起 HTTP 服务：这里要验的是「我们怎么用
 * 那两个服务」，而不是宿主自己的网络栈。
 *
 * 两个端点：
 *   GET  /snapshot → 只读快照（resource 形式，宿主只把 GET/HEAD 交给它）
 *   POST /check    → 确定性核查（handler 形式，自己读 body、自己写响应）
 * 会改磁盘的长任务（下载/登记）由 agent 在会话里执行，不走这条通道。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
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
  async checkDataset(params) {
    return { dataset: String(params?.dataset ?? ''), checkedAt: '2026-12-07T00:00:00.000Z', summary: { ok: true } }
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

/**
 * 造一个 node:http IncomingMessage 的替身：可读 headers/url/method，且可异步迭代出 body。
 * @param {{method?: string, body?: string, headers?: Record<string, string>, url?: string}} [options]
 */
function fakeReq(options = {}) {
  const body = options.body ?? ''
  const chunks = body === '' ? [] : [Buffer.from(body, 'utf8')]
  return {
    method: options.method ?? 'POST',
    url: options.url ?? `${API_PREFIX}/check`,
    headers: options.headers ?? {},
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        async next() {
          return index < chunks.length ? { value: chunks[index++], done: false } : { value: undefined, done: true }
        },
      }
    },
  }
}

/** 造一个 ServerResponse 替身，捕获 writeHead/end。 */
function fakeRes() {
  /** @type {{status: number|null, headers: any, body: string}} */
  const out = { status: null, headers: null, body: '' }
  return {
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(payload) {
      out.body = payload ?? ''
    },
    out,
  }
}

/**
 * 调 POST /check 的 handler，返回 {status, headers, body}。
 * @param {any} h
 * @param {any} service
 * @param {{method?: string, body?: string, headers?: Record<string, string>}} [reqOptions]
 */
async function callCheck(h, service, reqOptions = {}) {
  registerPanelRoutes({ ctx: h.ctx, service, io })
  const res = fakeRes()
  await h.route(`${API_PREFIX}/check`).handler(fakeReq(reqOptions), res)
  return {
    status: res.out.status,
    headers: res.out.headers,
    body: res.out.body === '' ? null : JSON.parse(res.out.body),
  }
}

test('TC-18-10 两个端点挂在前缀上：快照是 resource、核查是 handler', () => {
  const h = harness()
  const dispose = registerPanelRoutes({ ctx: h.ctx, service: stubService, io })
  assert.equal(API_PREFIX, '/hydrosystem/api')
  assert.deepEqual(Array.from(h.routes.keys()).sort(), ['/hydrosystem/api/check', '/hydrosystem/api/snapshot'])
  assert.equal(typeof h.route('/hydrosystem/api/snapshot').resource, 'function')
  assert.equal(h.route('/hydrosystem/api/snapshot').handler, undefined)
  assert.equal(typeof h.route('/hydrosystem/api/check').handler, 'function')
  assert.equal(h.route('/hydrosystem/api/check').resource, undefined)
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

test('TC-18-16 快照非 GET/HEAD 405；HEAD 放行；服务抛错 500', async () => {
  const h = harness()
  registerPanelRoutes({ ctx: h.ctx, service: stubService, io })

  const post = await call(h, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal((await post.json()).error.code, 'METHOD_NOT_ALLOWED')

  const head = await call(h, { method: 'HEAD' })
  assert.equal(head.status, 200)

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

test('TC-18-17 核查 POST 200，返回 { ok, check }，禁止缓存', async () => {
  const h = harness()
  const result = await callCheck(h, stubService, { body: JSON.stringify({ dataset: 'camels_us' }) })
  assert.equal(result.status, 200)
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.equal(result.body.ok, true)
  assert.equal(result.body.check.dataset, 'camels_us')
  assert.equal(result.body.check.summary.ok, true)
})

test('TC-18-18 核查守门拒绝 403；非 POST 405；坏 JSON 400', async () => {
  const rejected = await callCheck(harness({ reject: () => 'no' }), stubService, { body: '{}' })
  assert.equal(rejected.status, 403)
  assert.equal(rejected.body.error.code, 'FORBIDDEN')

  const get = await callCheck(harness(), stubService, { method: 'GET' })
  assert.equal(get.status, 405)
  assert.equal(get.body.error.code, 'METHOD_NOT_ALLOWED')

  const bad = await callCheck(harness(), stubService, { body: '{不是 json' })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'INVALID_INPUT')
})

test('TC-18-19 核查业务错误按语义选状态码：ENV_NOT_READY 503、INVALID_INPUT 400、其它 500', async () => {
  const envService = {
    async checkDataset() {
      throw new HydroToolError(ERROR_CODES.ENV_NOT_READY, '运行环境还没就绪。', { details: { hint: '先 ensure' } })
    },
  }
  const env = await callCheck(harness(), envService, { body: '{}' })
  assert.equal(env.status, 503)
  assert.equal(env.body.error.code, 'ENV_NOT_READY')
  assert.equal(env.body.error.details.hint, '先 ensure')

  const invalidService = {
    async checkDataset() {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '数据集 id 不合法。')
    },
  }
  const invalid = await callCheck(harness(), invalidService, { body: '{}' })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'INVALID_INPUT')

  const brokenService = {
    async checkDataset() {
      throw new Error('意外炸了')
    },
  }
  const broken = await callCheck(harness(), brokenService, { body: '{}' })
  assert.equal(broken.status, 500)
  assert.equal(broken.body.error.code, 'INTERNAL')
})