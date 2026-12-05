// @ts-check
/**
 * `terminateChild` 的跨平台单元测试。
 *
 * 真实差异：Windows 没有 POSIX 信号语义，`child.kill()` 只终止直接子进程，
 * 杀不掉子进程树（python 会再拉起 pip / 后端进程），超时或取消时就会留下
 * 残留进程占着 venv 文件句柄。因此 win32 必须走 `taskkill /T /F`。
 */

import { test } from 'node:test'
import { expectPaths } from '../support/paths.mjs'
import assert from 'node:assert/strict'

import { terminateChild } from '../../src/bridge/node-io.js'

/**
 * @param {number} pid
 * @returns {{pid: number, killSignals: string[]}}
 */
function createFakeChild(pid = 4242) {
  const killSignals = []
  return {
    pid,
    killSignals,
    kill(signal) {
      killSignals.push(signal ?? 'default')
      return true
    },
  }
}

test('win32：先 taskkill 整棵树，再兜底 kill（两者都不应抛错）', () => {
  const child = createFakeChild()
  const spawned = []
  const spawnFn = (command, args, options) => {
    spawned.push({ command, args, options })
    return { on() {} }
  }

  assert.doesNotThrow(() => terminateChild(child, { platform: 'win32', spawnFn }))

  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].command, 'taskkill')
  expectPaths(spawned[0].args, ['/pid', '4242', '/T', '/F'])
  assert.equal(spawned[0].options.windowsHide, true)
  // 兜底 kill 仍然执行（taskkill 可能因权限失败）
  assert.deepEqual(child.killSignals, ['SIGKILL'])
})

test('posix：直接 SIGKILL，不调用 taskkill', () => {
  const child = createFakeChild()
  let called = false
  const spawnFn = () => {
    called = true
    return { on() {} }
  }

  terminateChild(child, { platform: 'linux', spawnFn })
  terminateChild(child, { platform: 'darwin', spawnFn })

  assert.equal(called, false)
  assert.deepEqual(child.killSignals, ['SIGKILL', 'SIGKILL'])
})

test('进程已退出 / kill 抛错：终止助手不得抛错（不能掩盖超时或取消）', () => {
  const child = {
    pid: 1,
    kill() {
      throw new Error('ESRCH')
    },
  }
  assert.doesNotThrow(() => terminateChild(child, { platform: 'linux' }))
  assert.doesNotThrow(() => terminateChild(undefined, { platform: 'win32', spawnFn: () => { throw new Error('spawn failed') } }))
  assert.doesNotThrow(() => terminateChild({ pid: undefined }, { platform: 'win32' }))
})