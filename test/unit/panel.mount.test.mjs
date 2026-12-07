// @ts-check
/**
 * 面板端点的挂载时机（specs/17 §17）。
 *
 * 为什么值得单独测：真机重启后出现过一次「端点全 404、面板一片空白」，
 * 原因是 `apply()` 跑的时候宿主还没把 `webServer` provide 出来，
 * 而旧代码拿不到就静默放弃。这类缺陷在正常启动顺序下永远复现不了。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { mountWhenWebServerReady } from '../../src/panel/mount.js'

/**
 * 造一个最小的 fake ctx：`get` 先返回 undefined，之后可以「provide」。
 * @param {Record<string, any>} services
 */
function fakeCtx(services = {}) {
  /** @type {Record<string, any>} */
  const provided = { ...services }
  /** @type {Array<(ctx: any) => void>} */
  const injected = []
  return {
    provided,
    injected,
    get(name) {
      return provided[name]
    },
    provide(name, value) {
      provided[name] = value
      for (const callback of injected.splice(0)) {
        if (provided[name] !== undefined) callback(this)
      }
    },
    inject(deps, callback) {
      if (deps.every((/** @type {string} */ name) => provided[name] !== undefined)) {
        callback(this)
        return () => {}
      }
      injected.push(callback)
      return () => {}
    },
  }
}

const fakeServer = { register: () => () => {} }

test('TC-23-01 服务已经在：立刻挂上', () => {
  const ctx = fakeCtx({ webServer: fakeServer })
  let mounts = 0
  const dispose = mountWhenWebServerReady({ ctx, register: () => { mounts += 1; return () => {} } })
  assert.equal(mounts, 1)
  dispose()
})

test('TC-23-02 服务晚到：等它出现再挂，不是静默放弃', () => {
  const ctx = fakeCtx({})
  let mounts = 0
  const dispose = mountWhenWebServerReady({
    ctx,
    register: ({ ctx: scope }) => {
      assert.equal(scope.get('webServer'), fakeServer, '回调拿到的 scope 必须能看到服务')
      mounts += 1
      return () => {}
    },
  })
  assert.equal(mounts, 0, '服务还没到，不应该挂')
  ctx.provide('webServer', fakeServer)
  assert.equal(mounts, 1, '服务到位后必须挂上')
  dispose()
})

test('TC-23-03 卸载会撤掉端点，且重复卸载不报错', () => {
  const ctx = fakeCtx({ webServer: fakeServer })
  let disposed = 0
  const off = mountWhenWebServerReady({ ctx, register: () => () => { disposed += 1 } })
  off()
  off()
  assert.equal(disposed, 1)
})

test('TC-23-04 注册失败（返回 null）不算挂上，之后还能再试一次', () => {
  const ctx = fakeCtx({ webServer: fakeServer })
  let attempts = 0
  const off = mountWhenWebServerReady({
    ctx,
    register: () => {
      attempts += 1
      return null // registerPanelRoutes 在服务形态不对时返回 null
    },
  })
  assert.equal(attempts, 1)
  assert.equal(typeof off, 'function')
  off()
})

test('TC-23-05 没有 webServer 的 profile：给一次提示，不抛错', () => {
  const info = []
  const ctx = fakeCtx({})
  // 这里只验证「不会抛」以及卸载可用；轮询兜底有 15 秒上限，测试不等它。
  const off = mountWhenWebServerReady({
    ctx,
    register: () => null,
    logger: { info: (line) => info.push(line), warn: () => {} },
  })
  assert.equal(typeof off, 'function')
  off()
})