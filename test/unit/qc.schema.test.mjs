// @ts-check
/**
 * `hydro_qc` 的**输出 schema 一致性**测试（specs/13）。
 *
 * 做法与 `workspace.schema.test.mjs` / `dataset.schema.test.mjs` 相同：把
 * `qc.logic.js` 的**真实输出**喂给工具定义里**同一份** `output.schema`。
 *
 * 为什么必须这样：仓库历史上踩过两次「逻辑改了、schema 没跟上」的 P0——
 * 一次是 workspace 的 `source` 枚举漏了 `standalone`（用户直接失去环境入口），
 * 一次是 hydrodataset 的 `minItems` 被 DSH 值 schema DSL 拒收（整包工具消失）。
 * 单测如果是自己另写一份期望形状，这两类都抓不到。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import '../../test/shims/register-dsh-tools.mjs'

import { handleQcAction } from '../../src/packages/hydroutils/tools/qc.logic.js'
import { validate } from '../support/schema-validator.mjs'

const { createQcToolDefinition } = await import('../../src/packages/hydroutils/tools/qc.js')

/** @param {any} value @returns {any} */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

const PY_CHECK = {
  rows: 182,
  timeRange: { start: '2014-01-01', end: '2014-07-01' },
  interval: '1d',
  checks: [
    {
      id: 'missing', label: '缺测', severity: 'major', count: 1, hitsByCheck: 5,
      samples: [{ start: '2014-01-10', end: '2014-01-14', length: 5 }], truncated: false,
    },
    {
      id: 'spike', label: '尖峰', severity: 'major', count: 1, hitsByCheck: 1,
      samples: [{ at: '2014-01-06', value: 40 }], truncated: false,
    },
  ],
  verdict: 'dirty',
  warnings: [],
}

const PY_CLEAN = {
  ...PY_CHECK,
  fix: 'mask',
  summary: { masked: 6, interpolated: 0, maskedRows: 6, hitsByCheck: { missing: 5, spike: 1 } },
  upstream: { cleaner: null, method: null },
  volume: { observed: 444.7866, interpolated: 457.367, output: 444.9524 },
  resampled: null,
  report: PY_CHECK,
  files: [
    { name: 'data.csv', bytes: 2675 },
    { name: 'report.json', bytes: 2742 },
  ],
}

/** 构造注入了假实现的 deps。 */
function makeDeps({ data = PY_CHECK, artifacts = null, findHit = null } = {}) {
  /** @type {Record<string, any>} */
  const deps = {
    config: { allowDataOutsideWorkspace: false, maxInputBytes: 268435456 },
    env: { status: async () => ({ ready: true }) },
    workingDirectory: { ensure: async () => '/ws' },
    paths: { python: '/tmp/venv/bin/python', script: '/pkg/python/qc.py' },
    invokePython: async () => ({ ok: true, data: clone(data), artifacts: [], warnings: [] }),
  }
  if (artifacts !== null) {
    deps.artifacts = {
      find: async () => (findHit === null ? { hit: false, contentKey: 'k' } : { hit: true, meta: findHit, dir: findHit.dir, contentKey: 'k' }),
      newStaging: async () => ({ dir: '/tmp/staging-qc' }),
      commit: async (input) => ({
        artifactId: 'auto-q/_multi/qc/clean-deadbeef',
        dir: '/artifacts/auto-q/_multi/qc/clean-deadbeef',
        contentKey: 'k',
        files: input.payloads,
      }),
    }
  }
  return deps
}

/** 真实输出必须落在工具定义的 schema 内。 */
function assertSchema(value) {
  const definition = createQcToolDefinition({})
  assert.deepEqual(validate(value, definition.output.schema), [])
}

test('check 分支：真实输出过 schema', async () => {
  const result = await handleQcAction({ action: 'check', input: { path: 'q.csv' } }, makeDeps())
  assertSchema(result)
})

test('check 分支：无异常时 verdict=clean、checks 全零', async () => {
  const clean = {
    ...PY_CHECK,
    checks: [
      { id: 'missing', label: '缺测', severity: 'major', count: 0, hitsByCheck: 0, samples: [], truncated: false },
    ],
    verdict: 'clean',
  }
  const result = await handleQcAction({ action: 'check', input: { path: 'q.csv' } }, makeDeps({ data: clean }))
  assertSchema(result)
  assert.equal(result.verdict, 'clean')
})

test('check 分支：只有 info 级问题时 verdict 仍是 clean', async () => {
  const info = {
    ...PY_CHECK,
    checks: [
      { id: 'constant_zero', label: '恒定零', severity: 'info', count: 1, hitsByCheck: 30, samples: [], truncated: false },
    ],
    verdict: 'clean',
  }
  const result = await handleQcAction({ action: 'check', input: { path: 'q.csv' } }, makeDeps({ data: info }))
  assertSchema(result)
})

test('check 分支：inline 形态输出过 schema', async () => {
  const result = await handleQcAction({ action: 'check', input: { inline: [1, 2, 3, 4] } }, makeDeps())
  assertSchema(result)
  assert.equal(result.input.form, 'inline')
})

test('check 分支：dataset 形态输出过 schema', async () => {
  const resolved = { path: '/cache/series/x.csv', dataset: 'camels-us', basinId: 'b0', variable: 'flow' }
  const deps = makeDeps()
  deps.config = { ...deps.config, cacheRoot: '/cache' }
  deps.resolveDataset = async () => resolved
  const result = await handleQcAction(
    { action: 'check', input: { dataset: 'camels-us', basinId: 'b0', variable: 'flow' } },
    deps,
  )
  assertSchema(result)
  assert.equal(result.input.form, 'dataset')
})

test('clean 分支：新产物输出过 schema', async () => {
  const result = await handleQcAction(
    { action: 'clean', input: { path: 'q.csv' } },
    makeDeps({ data: PY_CLEAN, artifacts: {} }),
  )
  assertSchema(result)
  assert.equal(result.reused, false)
  assert.equal(result.artifacts.length, 2)
})

test('clean 分支：复用命中输出过 schema（meta 缺 extra.report 也不崩）', async () => {
  const meta = {
    artifactId: 'auto-q/_multi/qc/clean-deadbeef',
    dir: '/artifacts/auto-q/_multi/qc/clean-deadbeef',
    files: [{ name: 'data.csv', bytes: 10 }],
  }
  const result = await handleQcAction(
    { action: 'clean', input: { path: 'q.csv' } },
    makeDeps({ artifacts: {}, findHit: meta }),
  )
  assertSchema(result)
  assert.equal(result.reused, true)
})

test('clean 分支：smooth 档（resampled 非 null、upstream 有名）输出过 schema', async () => {
  const data = {
    ...clone(PY_CLEAN),
    fix: 'smooth',
    upstream: { cleaner: 'StreamflowCleaner', method: 'moving_average' },
    resampled: { from: '1d', to: '1d', rowsBefore: 180, rowsAfter: 182 },
  }
  const result = await handleQcAction(
    { action: 'clean', fix: 'smooth', smoothMethod: 'moving_average', input: { path: 'q.csv' } },
    makeDeps({ data, artifacts: {} }),
  )
  assertSchema(result)
  assert.equal(result.resampled.rowsBefore, 180)
})

test('两个分支互斥：action 判别字段与 schema 分支一一对应', () => {
  const definition = createQcToolDefinition({})
  const branches = definition.output.schema.oneOf
  assert.equal(branches.length, 2)
  assert.deepEqual(branches.map((branch) => branch.properties.action.const), ['check', 'clean'])
})

test('参数表必须暴露 input.column / input.timeColumn（多列 CSV 必需）', () => {
  // 真机事故（2026-12-03，CAMELS 验收）：hydro_series 落的序列产物是三列
  // `basin,time,streamflow`，直接喂 hydro_qc 会报
  // 「无法自动识别数值列（CSV 有 2 个非时间列）」——Python 侧早就支持
  // `input.column` / `input.timeColumn`，但工具参数表没暴露，DSH 会在进入
  // logic 之前就把这两个字段丢掉，用户没有任何合法写法能指定列。
  const definition = createQcToolDefinition({})
  const properties = definition.parameters.input.properties
  assert.ok(properties.column, 'input 缺 column 参数')
  assert.ok(properties.timeColumn, 'input 缺 timeColumn 参数')
})