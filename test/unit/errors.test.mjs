// @ts-check
/**
 * bridge/errors.js 单元测试。
 *
 * 注意：本文件（及 test/unit 下全部用例）必须在**零 npm 依赖**下运行，
 * 因此只 import 仓库内的纯模块。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  HydroToolError,
  isHydroToolError,
  normalizeErrorCode,
  toEnvelopeError,
  toModelMessage,
} from '../../src/bridge/errors.js'

test('ERROR_CODES 覆盖 spec 约定的七个码', () => {
  assert.deepEqual(Object.keys(ERROR_CODES).sort(), [
    'DATA_PARSING_FAILED',
    'ENV_NOT_READY',
    'INTERNAL',
    'INVALID_INPUT',
    'TIMEOUT',
    'UNIT_MISMATCH',
    'UPSTREAM_ERROR',
  ])
  // 枚举值即码名，避免 code/key 不一致
  for (const [key, value] of Object.entries(ERROR_CODES)) assert.equal(key, value)
})

test('HydroToolError 保留 code / retryable / details', () => {
  const error = new HydroToolError(ERROR_CODES.ENV_NOT_READY, '环境未准备', {
    retryable: true,
    details: { hint: '调用 ensure' },
  })
  assert.equal(error.name, 'HydroToolError')
  assert.equal(error.code, 'ENV_NOT_READY')
  assert.equal(error.retryable, true)
  assert.equal(error.details.hint, '调用 ensure')
  assert.ok(error instanceof Error)
})

test('未知错误码归一为 UPSTREAM_ERROR 并记录原始码', () => {
  const details = {}
  assert.equal(normalizeErrorCode('SOMETHING_NEW', details), ERROR_CODES.UPSTREAM_ERROR)
  assert.equal(details.upstreamCode, 'SOMETHING_NEW')

  const error = new HydroToolError('SOMETHING_NEW', 'x')
  assert.equal(error.code, ERROR_CODES.UPSTREAM_ERROR)
  assert.equal(error.details.upstreamCode, 'SOMETHING_NEW')
})

test('isHydroToolError 只认本类实例', () => {
  assert.equal(isHydroToolError(new HydroToolError(ERROR_CODES.INTERNAL, 'x')), true)
  assert.equal(isHydroToolError(new Error('x')), false)
  assert.equal(isHydroToolError(null), false)
})

test('toModelMessage 带重试标记与 hint', () => {
  const msg = toModelMessage(
    new HydroToolError(ERROR_CODES.ENV_NOT_READY, '环境未准备', {
      retryable: false,
      details: { hint: '调用 ensure' },
    }),
  )
  assert.equal(msg, 'ENV_NOT_READY: 环境未准备（不可重试） 建议：调用 ensure')
})

test('toModelMessage 对普通错误归为 INTERNAL', () => {
  assert.equal(toModelMessage(new Error('boom')), 'INTERNAL: boom')
})

test('toEnvelopeError 输出可直接序列化的四字段', () => {
  const payload = toEnvelopeError(new HydroToolError(ERROR_CODES.INVALID_INPUT, '参数错'))
  assert.deepEqual(Object.keys(payload).sort(), ['code', 'details', 'message', 'retryable'])
  assert.equal(payload.code, 'INVALID_INPUT')
  assert.equal(payload.retryable, false)
  // 必须能被 JSON 序列化（信封要过 stdout）
  assert.doesNotThrow(() => JSON.stringify(payload))
})