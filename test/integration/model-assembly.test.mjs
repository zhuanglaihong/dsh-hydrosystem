// @ts-check
/**
 * 集成测试：hydro_model 的**真实装配**签名契约。
 *
 * 存在理由（审阅 P0-1，探针实证）：`model.logic.js` 曾按位置签名
 * `invokePython(script, params, options)` 调用，而装配层 `makeInvoker` 是对象签名
 * `invoke({script, params, options})`。于是真实装配下 describe/check 必挂
 * （call 是字符串 → call.script undefined → bridge 抛 INVALID_INPUT），
 * 而单测用位置 stub 完全掩盖了它。
 *
 * 本测试刻意用**真实** makeInvoker + 真实 invokePython + 真实 createNodeIo，
 * 只把「Python」换成 node 自己跑一个输出信封的脚本。签名一漂移就会红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNodeIo } from '../../src/bridge/node-io.js'
import { makeInvoker } from '../../src/packages/hydromodel/index.js'
import { createModelToolDefinition } from '../../src/packages/hydromodel/tools/model.js'

/**
 * 假「model_info.py」：node 脚本，读 argv[2] 请求文件，按 params.op 输出信封。
 * @param {string} dir
 */
function writeFakeModelScript(dir) {
  const path = join(dir, 'fake-model-info.mjs')
  writeFileSync(path, `
import { readFileSync } from 'node:fs'
const request = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const op = request.params && request.params.op
if (op === 'check') {
  process.stdout.write(JSON.stringify({
    ok: true,
    data: { ready: true, imports: [{ name: 'numba', ok: true, optional: false, problem: null }], missing: [] },
    artifacts: [], warnings: [],
  }) + '\\n')
} else {
  process.stdout.write(JSON.stringify({
    ok: true,
    data: { model: request.params.model, calibratable: true, parameters: [
      { name: 'x1', min: 100, max: 1200 }, { name: 'x2', min: -5, max: 3 },
      { name: 'x3', min: 10, max: 300 }, { name: 'x4', min: 0.5, max: 5 },
    ] },
    artifacts: [], warnings: [],
  }) + '\\n')
}
`, 'utf8')
  return path
}

/**
 * 用真实 makeInvoker 装配 hydro_model 工具定义。
 * @param {string} script
 */
function assemble(script) {
  const io = createNodeIo()
  const runtime = { python: process.execPath }
  const config = { stateRoot: join(tmpdir(), 'dsh-model-assembly-state'), installTimeoutMs: 30_000 }
  const invoke = makeInvoker({ config, io, runtime })
  const deps = {
    config,
    env: { status: async () => ({ ready: true, hints: [] }) },
    paths: { python: process.execPath, script },
    invokePython: invoke,
  }
  return createModelToolDefinition(deps)
}

test('真实装配：describe 经 makeInvoker 对象签名触达子进程并返回参数表', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-assembly-'))
  try {
    const definition = assemble(writeFakeModelScript(dir))
    const result = await definition.execute({ action: 'describe', model: 'gr4j' })
    assert.equal(result.action, 'describe')
    assert.equal(result.calibratable, true)
    assert.equal(result.nParams, 4)
    assert.deepEqual(result.parameters.map((p) => p.name), ['x1', 'x2', 'x3', 'x4'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实装配：check 经 makeInvoker 对象签名触达子进程并报告依赖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-assembly-'))
  try {
    const definition = assemble(writeFakeModelScript(dir))
    const result = await definition.execute({ action: 'check' })
    assert.equal(result.action, 'check')
    assert.equal(result.ready, true)
    assert.equal(result.imports.length, 1)
    assert.deepEqual(result.missing, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实装配：list 不起子进程（纯函数）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-model-assembly-'))
  try {
    const definition = assemble(writeFakeModelScript(dir))
    const result = await definition.execute({ action: 'list' })
    assert.equal(result.models.length, 14)
    assert.equal(result.algorithms.length, 3)
    assert.equal(result.losses.length, 6)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})