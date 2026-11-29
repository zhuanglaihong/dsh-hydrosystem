// @ts-check
/**
 * `bridge/node-io.js` 的单元测试。
 *
 * 真实踩坑（2026-11-29 激活失败）：DSH 的 `ctx.logger` 方法依赖 `this`
 * （cordis 的 LoggerService 用 computed 属性转发）。`createNodeIo` 当初把
 * `logger.warn` **解构出来**存进新对象，调用时 `this` 变成新对象 →
 * `TypeError: this is not a function`，而且它发生在装配失败的 catch 里，
 * 把真正的装配错误掩盖成 "this is not a function"。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createNodeIo } from '../../src/bridge/node-io.js'

test('依赖 this 的 logger 方法必须被正确绑定（否则 warn 会抛 this is not a function）', () => {
  /** 模拟 cordis LoggerService：方法内部用 this 取自己的字段。 */
  class FakeLogger {
    constructor() {
      this.lines = []
    }

    /** @param {string} message */
    warn(message) {
      // 这里如果用解构出来的方法调用，this 就不是 FakeLogger → 下面会抛
      this.lines.push(`[warn] ${message}`)
    }

    /** @param {string} message */
    info(message) {
      this.lines.push(`[info] ${message}`)
    }
  }

  const logger = new FakeLogger()
  const io = createNodeIo({ logger })

  // 不抛错，且写回到原 logger 实例
  assert.doesNotThrow(() => io.logger.warn('装配失败'))
  assert.deepEqual(logger.lines, ['[warn] 装配失败'])

  // info 同样
  assert.doesNotThrow(() => io.logger.info?.('启动'))
  assert.deepEqual(logger.lines, ['[warn] 装配失败', '[info] 启动'])
})

test('缺少 logger 时退化为静默实现（不得抛错）', () => {
  const io = createNodeIo()
  assert.doesNotThrow(() => io.logger.warn('x'))
  assert.doesNotThrow(() => io.logger.debug?.('x'))
})

test('io 契约包含产物层与瘦身清理需要的文件能力', () => {
  const io = createNodeIo()
  for (const name of ['exists', 'readFile', 'readFileBytes', 'writeFile', 'mkdir', 'rm', 'rename', 'stat', 'readdir', 'lock', 'mkdtemp', 'copyFile', 'realpath']) {
    assert.equal(typeof io.fs?.[name], 'function', `io.fs.${name} 必须是函数`)
  }
  assert.equal(typeof io.run, 'function')
  assert.equal(typeof io.now, 'function')
})