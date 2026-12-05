// @ts-check
/**
 * tools/inspect.logic.js 单元测试 —— specs/06 的 TC-06-01 … TC-06-14。
 *
 * 零 npm 依赖：只 import 仓库内部的纯模块（logic + bridge/errors）。
 * 全部 I/O 依赖（env / invokePython / paths / workingDirectory / artifacts）
 * 都由本文件注入假实现，因此不需要 Python、不需要 venv、不需要 DSH 运行时。
 *
 * 分层约定（specs/README「纯核心 + 注入 I/O」）：
 *   - 参数校验、路径解析、环境就绪判定、请求组装、结果整形都在 logic 层验证；
 *   - `inspect.js`（defineTool 包装层）依赖 DSH，只做 `node --check` 静态检查；
 *   - `python/inspect_data.py` 的 TC-06-15…28 在 `test/python/test_inspect.py`。
 */

import { test } from 'node:test'
import { expectPaths } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import {
  INSPECT_DESCRIPTION,
  SUPPORTED_FORMATS,
  ANOMALY_CODES,
  handleInspect,
} from '../../src/packages/hydroutils/tools/inspect.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

/** 假 Python 返回（形状对齐 python/inspect_data.py 的 data）。 */
const PY_DATA = {
  rows: 4,
  timeRange: { start: '2020-01-01', end: '2020-01-04' },
  interval: '1d',
  columns: [
    { name: 'date', type: 'time', missingPct: 0, min: null, max: null },
    { name: 'q', type: 'number', unit: 'mm/d', missingPct: 25, min: 0, max: 4 },
  ],
  anomalies: [],
  warnings: [],
}

/**
 * 深拷贝，避免用例之间互相污染假数据。
 * @template T
 * @param {T} value
 * @returns {T}
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * 构造注入了假实现的 deps，并记录调用。
 *
 * @param {object} [options]
 * @param {() => Promise<any>} [options.status]
 * @param {(options: any) => Promise<any>} [options.invokePython]
 * @param {{maxInlineSamples?: number, allowDataOutsideWorkspace?: boolean, maxInputBytes?: number}} [options.config]
 * @param {{python: string, script: string}} [options.paths]
 * @param {{ensure: Function}|null} [options.workingDirectory]
 * @param {Record<string, Function>|null} [options.artifacts]
 * @returns {{ deps: any, calls: { status: number, invoke: any[], workspace: any[], artifacts: string[] } }}
 */
function makeDeps({
  status = async () => ({ ready: true }),
  invokePython = async () => ({ ok: true, data: clone(PY_DATA), artifacts: [], warnings: [] }),
  config = { maxInlineSamples: 4096, allowDataOutsideWorkspace: false, maxInputBytes: 268435456 },
  paths = { python: '/tmp/venv/bin/python', script: '/pkg/python/inspect_data.py' },
  workingDirectory = { ensure: async () => '/ws' },
  artifacts = null,
} = {}) {
  const calls = { status: 0, invoke: [], workspace: [], artifacts: [] }
  /** @type {Record<string, any>} */
  const deps = {
    config,
    agent: { id: 'agent-test' },
    env: {
      async status() {
        calls.status += 1
        return status()
      },
    },
    async invokePython(options) {
      calls.invoke.push(options)
      return invokePython(options)
    },
    paths,
    ...(workingDirectory === null ? {} : {
      workingDirectory: {
        async ensure(agent, signal) {
          calls.workspace.push({ agent, signal })
          return workingDirectory.ensure(agent, signal)
        },
      },
    }),
  }
  if (artifacts !== null) {
    deps.artifacts = {}
    for (const name of Object.keys(artifacts)) {
      deps.artifacts[name] = (...args) => {
        calls.artifacts.push(name)
        return artifacts[name](...args)
      }
    }
  }
  return { deps, calls }
}

/** 合法参数（默认走文件路径）。 */
function validArgs(overrides = {}) {
  return { input: { path: 'data/q.csv' }, ...overrides }
}

/**
 * 断言调用抛出指定 code 的 HydroToolError，并返回该错误。
 * @param {() => Promise<unknown>} fn
 * @param {string} code
 * @returns {Promise<HydroToolError>}
 */
async function expectHydroError(fn, code) {
  try {
    await fn()
  } catch (error) {
    assert.ok(error instanceof HydroToolError, `应抛 HydroToolError，实际：${String(error)}`)
    assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}：${error.message}`)
    return error
  }
  assert.fail(`应抛 ${code}，但没有抛错`)
}

/* ------------------------------------------------------------------ *
 * TC-06-01 正常调用与请求透传
 * ------------------------------------------------------------------ */

test('TC-06-01 正常调用：结果严格是 spec §2.2 的六个键，参数原样下发给 Python', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleInspect(
    validArgs({
      format: 'csv',
      timeColumn: 'date',
      valueColumns: ['q'],
      delimiter: ';',
      unit: 'mm/d',
    }),
    deps,
  )

  assert.equal(calls.status, 1, '必须先做一次环境就绪检查')
  assert.equal(calls.invoke.length, 1, '参数合法时应恰好调用一次 Python')
  // D4：columnsTotal / columnsTruncated 是本轮新增字段（specs/06 §2.2）。
  assert.deepEqual(Object.keys(result).sort(), [
    'anomalies', 'columns', 'columnsTotal', 'columnsTruncated',
    'interval', 'rows', 'timeRange', 'warnings',
  ])
  assert.equal(result.columnsTotal, 2, '未截断时 columnsTotal 等于 columns.length')
  assert.equal(result.columnsTruncated, false)
  assert.equal(result.rows, 4)
  assert.equal(result.interval, '1d')
  assert.deepEqual(result.timeRange, { start: '2020-01-01', end: '2020-01-04' })
  assert.equal(result.columns.length, 2)
  assert.deepEqual(result.anomalies, [])
  assert.deepEqual(result.warnings, [])

  const sent = calls.invoke[0]
  assert.equal(sent.operation, 'inspect')
  assert.equal(sent.python, '/tmp/venv/bin/python')
  assert.equal(sent.script, '/pkg/python/inspect_data.py')
  assert.equal(sent.params.format, 'csv')
  assert.equal(sent.params.timeColumn, 'date')
  assert.deepEqual(sent.params.valueColumns, ['q'])
  assert.equal(sent.params.delimiter, ';')
  assert.equal(sent.params.unit, 'mm/d')
  expectPaths(sent.params.input, { path: '/ws/data/q.csv' })
  assert.equal(sent.params.workspaceRoot, '/ws')
  assert.equal(sent.params.allowDataOutsideWorkspace, false)
  assert.equal(sent.params.maxInputBytes, 268435456)
  assert.equal(sent.params.maxColumns, 500, 'D4：列数上限必须随请求下发（默认 500）')
})

test('TC-06-01b 默认 format 为 auto，且未给的可选参数不出现在请求体里', async () => {
  const { deps, calls } = makeDeps()
  await handleInspect(validArgs(), deps)
  const params = calls.invoke[0].params
  assert.equal(params.format, 'auto')
  for (const field of ['timeColumn', 'valueColumns', 'delimiter', 'unit']) {
    assert.equal(Object.hasOwn(params, field), false, `${field} 未提供时不得下发`)
  }
})

test('TC-06-01c valueColumns 去重、保持请求顺序；input 内的兼容字段原样透传', async () => {
  const { deps, calls } = makeDeps()
  await handleInspect(validArgs({
    input: { path: 'q.csv', column: 'q', basinId: '001' },
    valueColumns: ['q', 'q', 'sim'],
  }), deps)
  assert.deepEqual(calls.invoke[0].params.valueColumns, ['q', 'sim'])
  assert.deepEqual(calls.invoke[0].params.input, {
    path: '/ws/q.csv', column: 'q', basinId: '001',
  })
})

/* ------------------------------------------------------------------ *
 * TC-06-02 / TC-06-03 input 形状
 * ------------------------------------------------------------------ */

test('TC-06-02 input 缺失 / 非对象 / 空对象：INVALID_INPUT，且不调用 Python', async () => {
  const { deps, calls } = makeDeps()
  await expectHydroError(() => handleInspect({}, deps), 'INVALID_INPUT')
  await expectHydroError(() => handleInspect({ input: 'q.csv' }, deps), 'INVALID_INPUT')
  await expectHydroError(() => handleInspect({ input: [] }, deps), 'INVALID_INPUT')
  const empty = await expectHydroError(() => handleInspect({ input: {} }, deps), 'INVALID_INPUT')
  assert.match(empty.message, /path|inline/)
  assert.equal(calls.invoke.length, 0)
  assert.equal(calls.status, 0, '参数错时不得触碰环境')
})

test('TC-06-03 path 与 inline 同时给 / 都不给：INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  const both = await expectHydroError(
    () => handleInspect({ input: { path: 'q.csv', inline: [1, 2] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(both.message, /二选一/)
  const neither = await expectHydroError(
    () => handleInspect({ input: { column: 'q' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(neither.message, /path|inline/)
})

test('TC-06-03b path 必须是非空字符串；扩展名不受支持时列出支持的格式', async () => {
  const { deps } = makeDeps()
  await expectHydroError(() => handleInspect({ input: { path: '' } }, deps), 'INVALID_INPUT')
  const error = await expectHydroError(
    () => handleInspect({ input: { path: 'data/q.xlsx' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /csv/)
  assert.match(error.message, /json/)
  assert.match(error.message, /npz/)
})

/* ------------------------------------------------------------------ *
 * TC-06-04 / TC-06-05 inline
 * ------------------------------------------------------------------ */

test('TC-06-04 inline 太短 / 太长：INVALID_INPUT 并提示长度范围与改用 path', async () => {
  const { deps, calls } = makeDeps()
  const tooShort = await expectHydroError(
    () => handleInspect({ input: { inline: [1] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(tooShort.message, /\b2\b/)
  assert.match(tooShort.message, /4096/)

  const small = makeDeps({ config: { maxInlineSamples: 3 } })
  const tooLong = await expectHydroError(
    () => handleInspect({ input: { inline: [1, 2, 3, 4] } }, small.deps),
    'INVALID_INPUT',
  )
  assert.match(tooLong.message, /\b3\b/)
  assert.match(String(tooLong.details.hint), /path/)
  assert.equal(calls.invoke.length, 0)
})

test('TC-06-05 inline 含字符串 / NaN / Infinity：INVALID_INPUT（不悄悄当成缺测）', async () => {
  const { deps } = makeDeps()
  const text = await expectHydroError(
    () => handleInspect({ input: { inline: [1, '2', 3] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(text.message, /数字/)
  await expectHydroError(
    () => handleInspect({ input: { inline: [1, Number.NaN] } }, deps),
    'INVALID_INPUT',
  )
  await expectHydroError(
    () => handleInspect({ input: { inline: [1, Number.POSITIVE_INFINITY] } }, deps),
    'INVALID_INPUT',
  )
})

test('TC-06-05b inline 合法：不下发 path/workspaceRoot，也不需要工作目录服务', async () => {
  const { deps, calls } = makeDeps({ workingDirectory: null })
  await handleInspect({ input: { inline: [1, 2, 3] } }, deps)
  const params = calls.invoke[0].params
  assert.deepEqual(params.input, { inline: [1, 2, 3] })
  assert.equal(Object.hasOwn(params, 'workspaceRoot'), false)
  assert.equal(calls.workspace.length, 0)
})

/* ------------------------------------------------------------------ *
 * TC-06-06 format / delimiter / valueColumns 形状
 * ------------------------------------------------------------------ */

test('TC-06-06 format 非法：INVALID_INPUT 并列出 auto/csv/json/npz', async () => {
  const { deps, calls } = makeDeps()
  assert.deepEqual([...SUPPORTED_FORMATS], ['auto', 'csv', 'json', 'npz'])
  const error = await expectHydroError(
    () => handleInspect(validArgs({ format: 'xlsx' }), deps),
    'INVALID_INPUT',
  )
  for (const item of ['auto', 'csv', 'json', 'npz']) {
    assert.ok(error.message.includes(item), `message 缺 ${item}`)
  }
  assert.deepEqual(error.details.allowed, ['auto', 'csv', 'json', 'npz'])
  assert.equal(calls.invoke.length, 0)
})

test('TC-06-06b inline 与显式 format 同时给：INVALID_INPUT（内联数组没有格式）', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(
    () => handleInspect({ input: { inline: [1, 2] }, format: 'csv' }, deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /inline/)
  assert.match(error.message, /format/)
})

test('TC-06-06c format 大小写归一；显式 format 会覆盖扩展名限制', async () => {
  const { deps, calls } = makeDeps()
  await handleInspect(validArgs({ format: ' CSV ' }), deps)
  assert.equal(calls.invoke[0].params.format, 'csv')
  // .txt + format:'csv'：允许（显式格式优先于扩展名）
  await handleInspect({ input: { path: 'data/q.txt' }, format: 'csv' }, deps)
  assert.equal(calls.invoke.length, 2)
})

test('TC-06-07 delimiter 非法 / 非 CSV 给 delimiter / valueColumns 非法：字段级定位', async () => {
  const { deps, calls } = makeDeps()

  const multi = await expectHydroError(
    () => handleInspect(validArgs({ delimiter: ';;' }), deps),
    'INVALID_INPUT',
  )
  assert.equal(multi.details.field, 'delimiter')

  const notCsv = await expectHydroError(
    () => handleInspect(validArgs({ format: 'json', delimiter: ',' }), deps),
    'INVALID_INPUT',
  )
  assert.match(notCsv.message, /csv/i)

  // format:'auto' 时按扩展名推断：.json 也不能给 delimiter
  const jsonAuto = await expectHydroError(
    () => handleInspect({ input: { path: 'data/q.json' }, delimiter: ',' }, deps),
    'INVALID_INPUT',
  )
  assert.match(jsonAuto.message, /csv/i)

  const notArray = await expectHydroError(
    () => handleInspect(validArgs({ valueColumns: 'q' }), deps),
    'INVALID_INPUT',
  )
  assert.equal(notArray.details.field, 'valueColumns')

  await expectHydroError(() => handleInspect(validArgs({ valueColumns: [] }), deps), 'INVALID_INPUT')
  await expectHydroError(() => handleInspect(validArgs({ valueColumns: [1] }), deps), 'INVALID_INPUT')

  const badUnit = await expectHydroError(
    () => handleInspect(validArgs({ unit: 42 }), deps),
    'INVALID_INPUT',
  )
  assert.equal(badUnit.details.field, 'unit')

  await expectHydroError(() => handleInspect(validArgs({ timeColumn: 42 }), deps), 'INVALID_INPUT')
  assert.equal(calls.invoke.length, 0)
})

test('TC-06-07b delimiter 支持字面 tab 与 "\\t" 转义写法', async () => {
  const { deps, calls } = makeDeps()
  await handleInspect(validArgs({ delimiter: '\t' }), deps)
  await handleInspect(validArgs({ delimiter: '\\t' }), deps)
  assert.equal(calls.invoke[0].params.delimiter, '\t')
  assert.equal(calls.invoke[1].params.delimiter, '\t', '"\\\\t" 必须解成真正的 tab 再下发')
})

/* ------------------------------------------------------------------ *
 * TC-06-08 环境就绪
 * ------------------------------------------------------------------ */

test('TC-06-08 环境未就绪：ENV_NOT_READY，hints 含 workspace/ensure 且不调用 Python', async () => {
  const { deps, calls } = makeDeps({ status: async () => ({ ready: false, hints: ['venv 未创建'] }) })
  const error = await expectHydroError(() => handleInspect(validArgs(), deps), 'ENV_NOT_READY')
  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /hydro_workspace/)
  assert.match(hints, /ensure/)
  assert.equal(error.retryable, false)
  assert.equal(calls.invoke.length, 0)
})

test('TC-06-08b 环境正在准备：只报告进度，不得再要 ensure', async () => {
  const { deps } = makeDeps({
    status: async () => ({
      ready: false,
      provisioning: { active: true, stage: 'install', percent: 50, etaSeconds: 120 },
    }),
  })
  const error = await expectHydroError(() => handleInspect(validArgs(), deps), 'ENV_NOT_READY')
  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /正在准备/)
  assert.match(hints, /120 秒/)
  assert.match(hints, /无需操作/)
  assert.doesNotMatch(hints, /ensure/)
})

test('TC-06-08c env.status 抛错 / 未接线：归为 ENV_NOT_READY 而不是 INTERNAL', async () => {
  const broken = makeDeps({
    status: async () => {
      throw new Error('runtime.json 读不到')
    },
  })
  const error = await expectHydroError(() => handleInspect(validArgs(), broken.deps), 'ENV_NOT_READY')
  assert.match(error.message, /runtime\.json/)

  const { deps } = makeDeps()
  delete deps.env
  await expectHydroError(() => handleInspect(validArgs(), deps), 'ENV_NOT_READY')
})

/* ------------------------------------------------------------------ *
 * TC-06-09 路径解析与边界
 * ------------------------------------------------------------------ */

test('TC-06-09 相对路径按会话工作目录解析成绝对路径再下发', async () => {
  const { deps, calls } = makeDeps()
  await handleInspect({ input: { path: 'data/q.csv' } }, deps)
  assert.equal(calls.invoke[0].params.input.path, resolve('/ws', 'data', 'q.csv'))
  assert.equal(calls.invoke[0].params.workspaceRoot, '/ws')
  assert.equal(calls.workspace.length, 1, '解析路径前必须向 workingDirectory 取一次目录')
  assert.equal(calls.workspace[0].agent, deps.agent)
})

test('TC-06-09b 绝对路径落在工作区内放行；越界 INVALID_INPUT 且不起 Python', async () => {
  const { deps, calls } = makeDeps()
  await handleInspect({ input: { path: '/ws/data/q.csv' } }, deps)
  assert.equal(calls.invoke[0].params.input.path, resolve('/ws', 'data', 'q.csv'))

  const escape = await expectHydroError(
    () => handleInspect({ input: { path: '../outside/secret.csv' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(escape.message, /越界/)
  assert.equal(escape.details.workspaceRoot, '/ws')
  assert.equal(calls.invoke.length, 1)

  const absolute = await expectHydroError(
    () => handleInspect({ input: { path: '/etc/passwd.csv' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(absolute.details.hint), /allowDataOutsideWorkspace/)
})

test('TC-06-09c allowDataOutsideWorkspace=true：工作区外绝对路径放行', async () => {
  const { deps, calls } = makeDeps({
    config: { maxInlineSamples: 4096, allowDataOutsideWorkspace: true, maxInputBytes: 1024 },
  })
  await handleInspect({ input: { path: '/data/outside/q.csv' } }, deps)
  assert.equal(calls.invoke[0].params.input.path, '/data/outside/q.csv')
  assert.equal(calls.invoke[0].params.allowDataOutsideWorkspace, true)
  assert.equal(calls.invoke[0].params.maxInputBytes, 1024)
})

test('TC-06-09d 工作目录服务缺失 / 返回非绝对路径：INTERNAL（不猜 cwd）', async () => {
  const missing = makeDeps({ workingDirectory: null })
  const error = await expectHydroError(() => handleInspect(validArgs(), missing.deps), 'INTERNAL')
  assert.match(error.message, /工作目录/)
  assert.equal(missing.calls.invoke.length, 0)

  const relative = makeDeps({ workingDirectory: { ensure: async () => 'relative/dir' } })
  await expectHydroError(() => handleInspect(validArgs(), relative.deps), 'INTERNAL')
})

/* ------------------------------------------------------------------ *
 * TC-06-10 错误透传
 * ------------------------------------------------------------------ */

test('TC-06-10 Python 的数据/环境错误原样透传', async () => {
  const data = makeDeps({
    invokePython: async () => {
      throw new HydroToolError('DATA_PARSING_FAILED', 'CSV 第 3 行有 4 个字段', {
        details: { row: 3, hint: '千分位逗号请加引号' },
      })
    },
  })
  const error = await expectHydroError(() => handleInspect(validArgs(), data.deps), 'DATA_PARSING_FAILED')
  assert.equal(error.message, 'CSV 第 3 行有 4 个字段')
  assert.equal(error.details.row, 3)
  assert.equal(error.retryable, false)

  const env = makeDeps({
    invokePython: async () => {
      throw new HydroToolError('ENV_NOT_READY', '读取 .npz 需要 numpy')
    },
  })
  await expectHydroError(() => handleInspect(validArgs(), env.deps), 'ENV_NOT_READY')
})

test('TC-06-10b 非 HydroToolError 归一为 INTERNAL，信息保留', async () => {
  const { deps } = makeDeps({
    invokePython: async () => {
      throw new Error('spawn ENOENT')
    },
  })
  const error = await expectHydroError(() => handleInspect(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /spawn ENOENT/)
})

test('TC-06-10c invoke 契约被破坏（ok:false 未抛错）：INTERNAL', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: false, error: { code: 'INVALID_INPUT', message: 'x' } }),
  })
  const error = await expectHydroError(() => handleInspect(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /HydroToolError/)
})

/* ------------------------------------------------------------------ *
 * TC-06-11 结果整形健壮性
 * ------------------------------------------------------------------ */

test('TC-06-32 列数截断：columnsTotal/columnsTruncated 透传，maxColumns 来自配置（D4）', async () => {
  const data = clone(PY_DATA)
  data.columnsTotal = 100_000
  data.columnsTruncated = true
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: [], warnings: [] }),
    config: { maxInlineSamples: 4096, maxInspectColumns: 12, allowDataOutsideWorkspace: false, maxInputBytes: 268435456 },
  })
  const result = await handleInspect(validArgs(), deps)
  assert.equal(result.columnsTruncated, true)
  assert.equal(result.columnsTotal, 100_000, '必须回显真实列数，不能只说被截断')
})

test('TC-06-33 无有限值的数值列不得编造 min:0/max:0（D3）', async () => {
  // 只有表头的 CSV / 整列缺测：Python 给 null（或缺键），JS 侧 Number(null)===0
  // 曾把它变成"零流量站点"，这是用户实测的 P1。
  const data = clone(PY_DATA)
  data.rows = 0
  data.timeRange = null
  data.interval = null
  data.columns = [
    { name: 'date', type: 'time', missingPct: 0 },
    { name: 'flow', type: 'number', missingPct: 0, min: null, max: null },
  ]
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: [], warnings: [] }),
  })
  const result = await handleInspect(validArgs(), deps)
  const flow = result.columns.find((column) => column.name === 'flow')
  assert.equal(flow.min, null, '没有有限值时 min 必须是 null（绝不能是 0）')
  assert.equal(flow.max, null, '没有有限值时 max 必须是 null（绝不能是 0）')
})

test('TC-06-36b 无扩展名路径的拒收提示要提到“目录”这种可能（W10）', async () => {
  const { deps } = makeDeps()
  // 目录名常常没有扩展名：JS 侧无法 stat（纯逻辑层零 I/O），但错误文案必须提示
  // "path 可能指向目录"，否则用户只会看到"（无扩展名）不受支持"。
  const error = await expectHydroError(
    () => handleInspect({ input: { path: 'data/some-directory' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /目录/)
})

test('TC-06-38 inline 4096 / 4097 边界（JS 侧闸门，不依赖 Python）', async () => {
  const { deps, calls } = makeDeps()
  const ok = await handleInspect({ input: { inline: Array.from({ length: 4096 }, (_, index) => index) } }, deps)
  assert.equal(typeof ok.rows, 'number', '4096 恰好在上限内，应进入 Python')
  assert.equal(calls.invoke.length, 1)

  const tooLong = await expectHydroError(
    () => handleInspect({ input: { inline: Array.from({ length: 4097 }, (_, index) => index) } }, deps),
    'INVALID_INPUT',
  )
  assert.match(tooLong.message, /4096/)
  assert.equal(calls.invoke.length, 1, '4097 必须在 JS 侧被拦住，不得交给 Python')
})

test('TC-06-11 脏返回：计数/百分比夹取、min/max 非有限→null、未知 anomaly 保留并提示', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      artifacts: [],
      warnings: ['Python 侧警告'],
      data: {
        rows: '12',
        interval: '   ',
        timeRange: { start: 2020, end: '2020-01-02' },
        columns: [
          { name: 'q', type: 'number', missingPct: 150.456, min: 1, max: -1 },
          { name: '', type: 'weird', missingPct: -3, min: Number.NaN, max: Number.POSITIVE_INFINITY },
          'not-an-object',
        ],
        anomalies: [
          { code: 'NEGATIVE_VALUES', column: 'q', count: '3', message: '含负值' },
          { code: 'SOMETHING_NEW', count: 1.9, message: '未知类型' },
          { message: '没有 code' },
        ],
        warnings: ['数据侧警告'],
      },
    }),
  })
  const result = await handleInspect(validArgs(), deps)

  assert.equal(result.rows, 12)
  assert.equal(result.interval, null, '空白 interval 必须归一为 null')
  assert.equal(result.timeRange, null, '形状不对的 timeRange 必须降级为 null')

  assert.equal(result.columns.length, 2, '非对象列必须被丢弃')
  assert.equal(result.columns[0].missingPct, 100, '超范围必须夹到 100')
  assert.equal(result.columns[0].min, 1)
  assert.equal(result.columns[0].max, -1)
  assert.equal(result.columns[1].missingPct, 0, '负数必须夹到 0')
  assert.ok(!('min' in result.columns[1]), '非数值列不下发 min（null 也不给）')
  assert.ok(!('max' in result.columns[1]), '非数值列不下发 max（Infinity 也不给）')
  assert.equal(result.columns[1].name, '', '空列名保留原文（由 Python 侧保证非空）')
  assert.equal(result.columns[1].type, 'string', '未知 type 降级为 string')

  assert.equal(result.anomalies.length, 2, '没有 code 的条目必须丢弃')
  assert.equal(result.anomalies[0].code, 'NEGATIVE_VALUES')
  assert.equal(result.anomalies[0].count, 3)
  assert.equal(result.anomalies[1].code, 'SOMETHING_NEW')
  assert.equal(result.anomalies[1].count, 1, '计数一律截断取整（1.9 → 1），不四舍五入')

  assert.ok(result.warnings.includes('Python 侧警告'), '信封 warnings 必须透传')
  assert.ok(result.warnings.includes('数据侧警告'), 'data.warnings 必须透传')
  assert.ok(
    result.warnings.some((line) => line.includes('SOMETHING_NEW')),
    '未知 anomaly code 必须写一条 warning（模型要能发现契约漂移）',
  )
})

test('TC-06-11b 返回缺 data 对象 / 缺 columns：仍返回合法结构（不炸）', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, artifacts: [], warnings: [] }),
  })
  const result = await handleInspect(validArgs(), deps)
  assert.equal(result.rows, 0)
  assert.deepEqual(result.columns, [])
  assert.deepEqual(result.anomalies, [])
  assert.equal(result.timeRange, null)
  assert.equal(result.interval, null)
  assert.ok(result.warnings.length > 0, '缺字段时应写 warning 说明')
})

test('TC-06-11c 合法 timeRange / interval 原样保留（含带时分秒的原始文本）', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      artifacts: [],
      warnings: [],
      data: {
        rows: 2,
        interval: '3h',
        timeRange: { start: '2020-01-01 00:00:00', end: '2020-01-02 03:00:00' },
        columns: [{ name: 't', type: 'time', missingPct: 0, min: null, max: null }],
        anomalies: [],
      },
    }),
  })
  const result = await handleInspect(validArgs(), deps)
  assert.equal(result.interval, '3h')
  assert.deepEqual(result.timeRange, { start: '2020-01-01 00:00:00', end: '2020-01-02 03:00:00' })
})

/* ------------------------------------------------------------------ *
 * TC-06-12 不落产物
 * ------------------------------------------------------------------ */

test('TC-06-12 不落产物：artifacts 任何方法都不被调用，请求体不含 dataset/reuse/force', async () => {
  const { deps, calls } = makeDeps({
    artifacts: {
      find: async () => ({ hit: false }),
      newStaging: async () => ({ dir: '/tmp/staging' }),
      commit: async () => ({ artifactId: 'x' }),
      mirror: async () => ({}),
    },
  })
  await handleInspect(validArgs(), deps)
  assert.deepEqual(calls.artifacts, [], 'inspect 必须只读：不得触碰产物层')

  const params = calls.invoke[0].params
  for (const field of ['dataset', 'reuse', 'force', 'targetUnit']) {
    assert.equal(Object.hasOwn(params, field), false, `inspect 不得下发 ${field}`)
  }
})

/* ------------------------------------------------------------------ *
 * TC-06-13 接线
 * ------------------------------------------------------------------ */

test('TC-06-13 接线缺失（invokePython / paths）：INTERNAL', async () => {
  const { deps } = makeDeps()
  const noInvoke = { ...deps, invokePython: undefined }
  await expectHydroError(() => handleInspect(validArgs(), noInvoke), 'INTERNAL')

  const noPaths = makeDeps({ paths: { python: '', script: '' } })
  const error = await expectHydroError(() => handleInspect(validArgs(), noPaths.deps), 'INTERNAL')
  assert.match(String(error.details.hint), /接线/)
})

/* ------------------------------------------------------------------ *
 * TC-06-14 description 质量
 * ------------------------------------------------------------------ */

test('TC-06-14 description：说明只读边界、必需参数、列选择与 ensure 自救', () => {
  assert.equal(typeof INSPECT_DESCRIPTION, 'string')
  assert.ok(INSPECT_DESCRIPTION.length > 200, 'description 太短，模型无法判断用法')
  for (const keyword of ['只读', '不算指标', '不画图', '不落产物']) {
    assert.ok(INSPECT_DESCRIPTION.includes(keyword), `description 缺「${keyword}」`)
  }
  for (const param of ['input', 'format', 'timeColumn', 'valueColumns', 'delimiter', 'unit']) {
    assert.ok(INSPECT_DESCRIPTION.includes(param), `description 缺参数 ${param}`)
  }
  for (const keyword of ['interval', 'timeRange', 'anomalies', 'missingPct']) {
    assert.ok(INSPECT_DESCRIPTION.includes(keyword), `description 缺输出字段 ${keyword}`)
  }
  assert.match(INSPECT_DESCRIPTION, /ensure/)
})

test('TC-06-14c description 与 anomaly 词表同步（D4 / W2 / W5）', () => {
  assert.ok(INSPECT_DESCRIPTION.includes('maxInspectColumns'), 'description 必须提到列数上限')
  assert.ok(INSPECT_DESCRIPTION.includes('columnsTruncated'), 'description 必须提到 columnsTruncated')
  const codes = new Set(ANOMALY_CODES)
  for (const code of ['UNPARSEABLE_TIME_COLUMN', 'SUSPECT_SENTINEL', 'ALL_MISSING_COLUMN']) {
    assert.ok(codes.has(code), `anomaly 词表缺少 ${code}`)
  }
  // 顺序是契约（时间轴类 → 列类 → 行/列一致性）
  const order = [...ANOMALY_CODES]
  assert.ok(order.indexOf('UNPARSEABLE_TIME_COLUMN') < order.indexOf('CONSTANT_COLUMN'))
  assert.ok(order.indexOf('SUSPECT_SENTINEL') > order.indexOf('UNPARSEABLE_CELLS'))
})

test('TC-06-14b description 给出可照抄的 DataSpec 示例（inline 与 path）', () => {
  assert.match(INSPECT_DESCRIPTION, /"inline"/, '必须给 inline 写法')
  assert.match(INSPECT_DESCRIPTION, /"path"/, '必须给 path 写法')
  assert.match(INSPECT_DESCRIPTION, /"column"/, '文件示例应带 column')
  assert.match(INSPECT_DESCRIPTION, /"unit"/, '内联示例应带 unit')
  assert.match(INSPECT_DESCRIPTION, /basinId/, '内联示例应带 basinId')
})