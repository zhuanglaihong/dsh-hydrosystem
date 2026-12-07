// @ts-check
/**
 * `hydro_model` 的**真实输出**必须能过自己的输出 schema（specs/15 §6）。
 *
 * 为什么单独一个文件：schema 与逻辑不同源是本仓库踩过的最贵的坑——
 * 单测用自己的校验器 ≠ 过真实 `defineTool`，返回值形状和 schema 一旦漂移，
 * 宿主会拒收整包（`hydro_dataset` 曾经整包消失）。这里把 logic 的真实返回体
 * 喂给 `createModelToolDefinition().output.schema`。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { createModelToolDefinition } from '../../src/packages/hydromodel/tools/model.js'
import { handleModelAction } from '../../src/packages/hydromodel/tools/model.logic.js'
import { validate } from '../support/schema-validator.mjs'

/** @returns {any} */
function schema() {
  return createModelToolDefinition({ config: {}, env: {}, paths: {} }).output.schema
}

/**
 * @param {Record<string, unknown>} data
 * @param {string[]} [warnings]
 */
function invokeResult(data, warnings = []) {
  return { data, warnings }
}

/**
 * @param {Record<string, unknown>} [overrides]
 */
function makeDeps(overrides = {}) {
  return {
    config: {},
    env: { status: async () => ({ ready: true }) },
    paths: { python: '/venv/bin/python', script: '/pkg/python/model_info.py' },
    invokePython: async (call) => {
      const params = call.params
      if (params.op === 'check') {
        return invokeResult({
          ready: true,
          imports: [
            { name: 'numba', ok: true, optional: false, problem: null },
            { name: 'deap', ok: false, optional: true, problem: 'ModuleNotFoundError: deap' },
          ],
          missing: [],
        })
      }
      return invokeResult({
        model: params.model,
        calibratable: true,
        parameters: [
          { name: 'x1', min: 100, max: 1200 },
          { name: 'x2', min: -5, max: 3 },
        ],
      }, ['上游提示'])
    },
    ...overrides,
  }
}

describe('hydro_model 输出 schema 与真实输出同源', () => {
  test('TC-15-20 list 的返回体能过 schema', async () => {
    const output = await handleModelAction({ action: 'list' }, makeDeps())
    assert.deepEqual(validate(output, schema()), [], '输出必须恰好命中一支且字段齐全')
  })

  test('TC-15-21 describe（可率定）能过 schema', async () => {
    const output = await handleModelAction({ action: 'describe', model: 'gr4j' }, makeDeps())
    assert.deepEqual(validate(output, schema()), [], '输出必须恰好命中一支且字段齐全')
  })

  test('TC-15-22 describe（不可率定，参数为空）能过 schema', async () => {
    const output = await handleModelAction({ action: 'describe', model: 'semi_xaj' }, makeDeps())
    assert.deepEqual(validate(output, schema()), [], '输出必须恰好命中一支且字段齐全')
  })

  test('TC-15-23 check（就绪）能过 schema', async () => {
    const output = await handleModelAction({ action: 'check' }, makeDeps())
    assert.deepEqual(validate(output, schema()), [], '输出必须恰好命中一支且字段齐全')
  })

  test('TC-15-24 check（未就绪，imports 为空）能过 schema', async () => {
    const deps = makeDeps({ env: { status: async () => ({ ready: false }) } })
    const output = await handleModelAction({ action: 'check' }, deps)
    assert.deepEqual(validate(output, schema()), [], '输出必须恰好命中一支且字段齐全')
  })

  test('TC-15-25 分支判别靠 action 的 const：把 action 改掉必须校验失败', async () => {
    const output = await handleModelAction({ action: 'list' }, makeDeps())
    const broken = { ...output, action: 'describe' }
    // 注意：`validate` 返回错误清单，不抛异常——早先写 `assert.doesNotThrow`
    // 会让这几条断言变成永远通过的空测试（本文件自己踩过）。
    assert.notDeepEqual(validate(broken, schema()), [])
  })
})