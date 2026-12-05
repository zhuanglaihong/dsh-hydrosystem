// @ts-check
/**
 * tools/diagnose.logic.js 单元测试 —— specs/07 的 TC-07-01 … TC-07-12。
 *
 * 零 npm 依赖：只 import 仓库内部的纯模块（logic + bridge/errors）。
 * 所有 I/O 依赖（env / invokePython / paths）都由本文件注入假实现，
 * 因此这些用例不需要 Python、不需要 venv、不需要 DSH 运行时。
 *
 * 分层约定（见 specs/README「纯核心 + 注入 I/O」）：
 *   - 参数校验、环境就绪判定、请求组装、结果整形、错误透传都在 logic 层验证；
 *   - `diagnose.js`（defineTool 包装层）依赖 DSH，按既有约定不做单测，
 *     只做 `node --check` 静态检查；
 *   - `python/diagnose.py` 的 TC-07-13…20 在 `test/python/test_diagnose.py`。
 *
 * 断言口径：错误用 `HydroToolError.code`（稳定契约），不锁定完整 message，
 * 只断言 message/details 里模型必须看到的关键信息（缺哪个参数、支持列表、ensure 提示）。
 */

import { test } from 'node:test'
import { expectPaths } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import {
  DEFAULT_METRICS,
  DIAGNOSE_DESCRIPTION,
  SUPPORTED_METRICS,
  handleDiagnose,
} from '../../src/packages/hydroutils/tools/diagnose.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 测试夹具
 * ------------------------------------------------------------------ */

/** 假 Python 返回：全部 9 个指标 + 两侧摘要（形状对齐 python/diagnose.py 的 data）。 */
const PY_DATA = {
  metrics: {
    NSE: 0.78,
    KGE: 0.81,
    RMSE: 12.3,
    Bias: 0.5,
    ubRMSE: 9.9,
    Corr: 0.9,
    R2: 0.61,
    FHV: 0.2,
    FLV: 0.1,
  },
  nValid: 1826,
  nMissing: 0,
  observed: { basinId: '001', unit: 'mm/d', samples: 1838 },
  simulated: { basinId: '001', unit: 'mm/d', samples: 1838 },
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
 * 构造注入了假实现的 deps，并记录调用，便于断言「有没有调用、传了什么」。
 *
 * `workingDirectory` 是 specs/07 R15 引入的**可选服务**：这里给一个返回 `/ws`
 * 的假实现，相对路径因此解析成 `/ws/...`。需要验证「服务缺失」时显式传 null。
 *
 * @param {object} [options]
 * @param {() => Promise<any>} [options.status] - 假 env.status。
 * @param {(options: any) => Promise<any>} [options.invokePython] - 假 invokePython。
 * @param {{maxInlineSamples?: number, allowDataOutsideWorkspace?: boolean, maxInputBytes?: number}} [options.config]
 * @param {{python: string, script: string}} [options.paths]
 * @param {{ensure: (agent: unknown, signal?: unknown) => Promise<string|undefined>}|null} [options.workingDirectory]
 * @returns {{ deps: any, calls: { status: number, invoke: any[], workspace: any[] } }}
 */
function makeDeps({
  status = async () => ({ ready: true }),
  invokePython = async () => ({ ok: true, data: clone(PY_DATA), artifacts: [], warnings: [] }),
  config = { maxInlineSamples: 4096, allowDataOutsideWorkspace: false, maxInputBytes: 268435456 },
  paths = { python: '/tmp/venv/bin/python', script: '/pkg/python/diagnose.py' },
  workingDirectory = { ensure: async () => '/ws' },
} = {}) {
  const calls = { status: 0, invoke: [], workspace: [] }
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
  return { deps, calls }
}

/**
 * 合法内联 DataSpec（长度 4，元素为有限数）。
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, any>}
 */
function inlineSpec(overrides = {}) {
  return { inline: [1, 2, 3, 4], ...overrides }
}

/** 一对合法的 observed/simulated 内联序列。 */
function validArgs(overrides = {}) {
  return {
    observed: inlineSpec(),
    simulated: inlineSpec({ inline: [1.1, 2.1, 2.9, 4.2] }),
    ...overrides,
  }
}

/**
 * 断言调用抛出指定 code 的 HydroToolError，并返回该错误（便于继续断言 message/details）。
 *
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
 * A. 参数校验（TC-07-02 … TC-07-06、TC-07-12）
 * ------------------------------------------------------------------ */

test('TC-07-01 正常内联两组：metrics 只含请求的三项，nValid/nMissing 正确', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleDiagnose(validArgs(), deps)

  assert.equal(calls.status, 1, '必须先做一次环境就绪检查')
  assert.equal(calls.invoke.length, 1, '参数合法时应恰好调用一次 Python')

  // 默认指标即请求的三项，且不含 Python 多算的其余指标
  assert.deepEqual(Object.keys(result.metrics), ['NSE', 'KGE', 'RMSE'])
  assert.equal(result.metrics.NSE, 0.78)
  assert.equal(result.metrics.KGE, 0.81)
  assert.equal(result.metrics.RMSE, 12.3)
  assert.equal(result.nValid, 1826)
  assert.equal(result.nMissing, 0)
  assert.deepEqual(result.warnings, [])

  // 请求体：operation + 归一后的 params + 接线层给的解释器/脚本路径
  const sent = calls.invoke[0]
  assert.equal(sent.operation, 'diagnose')
  assert.equal(sent.python, '/tmp/venv/bin/python')
  assert.equal(sent.script, '/pkg/python/diagnose.py')
  assert.deepEqual(sent.params.metrics, DEFAULT_METRICS)
  assert.equal(sent.params.missingPolicy, 'error')
  assert.deepEqual(sent.params.observed, { inline: [1, 2, 3, 4] })
})

test('TC-07-02 只给 observed：INVALID_INPUT，message 指出缺少 simulated', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose({ observed: inlineSpec() }, deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /simulated/)
  assert.equal(calls.invoke.length, 0, '参数错时不得调用 Python')
})

test('TC-07-02b 只给 simulated：同样 INVALID_INPUT 并指出缺 observed', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose({ simulated: inlineSpec() }, deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /observed/)
})

test('TC-07-03 path 与 inline 同时给出：INVALID_INPUT', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(
      validArgs({ observed: { path: 'obs.csv', inline: [1, 2] } }),
      deps,
    ),
    'INVALID_INPUT',
  )
  assert.match(error.message, /二选一/)
  assert.equal(calls.invoke.length, 0)
})

test('TC-07-03b path 与 inline 都没给：INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ simulated: { column: 'q' } }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /observed|simulated/)
})

test('TC-07-04 inline 长度 1：INVALID_INPUT，提示长度范围', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { inline: [1] } }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /\b2\b/, 'message 应给出最小长度 2')
  assert.match(error.message, /4096/, 'message 应给出配置的长度上限')
})

test('TC-07-04b inline 超过 maxInlineSamples：INVALID_INPUT 并提示改用文件', async () => {
  const { deps } = makeDeps({ config: { maxInlineSamples: 3 } })
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { inline: [1, 2, 3, 4] } }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /\b3\b/)
  assert.match(error.details.hint, /path/)
})

test('TC-07-39 inline 4096 / 4097 边界（JS 侧闸门，不依赖 Python）', async () => {
  const { deps, calls } = makeDeps()
  const values = Array.from({ length: 4096 }, (_, index) => index)
  await handleDiagnose(validArgs({ observed: { inline: [...values] }, simulated: { inline: [...values] } }), deps)
  assert.equal(calls.invoke.length, 1, '4096 恰好在上限内')

  const tooLong = Array.from({ length: 4097 }, (_, index) => index)
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { inline: tooLong }, simulated: { inline: tooLong } }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /4096/)
  assert.equal(calls.invoke.length, 1, '4097 必须在 JS 侧被拦住')
})

test('TC-07-05 inline 含字符串：INVALID_INPUT', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { inline: [1, '2', 3, 4] } }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /数字/)
  assert.equal(calls.invoke.length, 0)
})

test('TC-07-05b inline 含 NaN/Infinity：INVALID_INPUT（JSON 无法表达非有限数）', async () => {
  const { deps } = makeDeps()
  await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { inline: [1, Number.NaN] } }), deps),
    'INVALID_INPUT',
  )
  await expectHydroError(
    () => handleDiagnose(validArgs({ simulated: { inline: [1, Number.POSITIVE_INFINITY] } }), deps),
    'INVALID_INPUT',
  )
})

test('TC-07-06 未知指标 FOO：INVALID_INPUT，message 含支持列表', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ metrics: ['NSE', 'FOO'] }), deps),
    'INVALID_INPUT',
  )
  for (const metric of SUPPORTED_METRICS) {
    assert.ok(error.message.includes(metric), `message 缺支持指标 ${metric}`)
  }
  assert.equal(calls.invoke.length, 0)
})

test('TC-07-06b metrics 不是数组 / 空数组：INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await expectHydroError(
    () => handleDiagnose(validArgs({ metrics: 'NSE' }), deps),
    'INVALID_INPUT',
  )
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ metrics: [] }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /至少.*一项/)
})

test('TC-07-07 metrics 省略：默认 NSE/KGE/RMSE', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleDiagnose(validArgs(), deps)
  assert.deepEqual(DEFAULT_METRICS, ['NSE', 'KGE', 'RMSE'])
  assert.deepEqual(Object.keys(result.metrics), ['NSE', 'KGE', 'RMSE'])
  assert.deepEqual(calls.invoke[0].params.metrics, ['NSE', 'KGE', 'RMSE'])
})

test('TC-07-07b metrics 大小写归一 + 去重，保持请求顺序', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleDiagnose(validArgs({ metrics: ['rmse', 'nse', 'RMSE'] }), deps)
  assert.deepEqual(calls.invoke[0].params.metrics, ['RMSE', 'NSE'])
  assert.deepEqual(Object.keys(result.metrics), ['RMSE', 'NSE'])
})

test('TC-07-12 path 指向 .xlsx：INVALID_INPUT 并列出 csv/json/npz', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ simulated: { path: 'data/sim.xlsx' } }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /csv/)
  assert.match(error.message, /json/)
  assert.match(error.message, /npz/)
  assert.equal(calls.invoke.length, 0)
})

/* ------------------------------------------------------------------ *
 * 环境与单位（TC-07-08、TC-07-09）
 * ------------------------------------------------------------------ */

test('TC-07-08 两侧单位不同：UNIT_MISMATCH，提示先换算', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(
      validArgs({
        observed: inlineSpec({ unit: 'mm/d' }),
        simulated: inlineSpec({ unit: 'm3/s' }),
      }),
      deps,
    ),
    'UNIT_MISMATCH',
  )
  assert.match(error.message, /mm\/d/)
  assert.match(error.message, /m3\/s/)
  assert.equal(calls.invoke.length, 0, '单位不一致不得调用 Python')
})

test('TC-07-08b 只有一侧给单位 / 两侧单位相同：放行', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: inlineSpec({ unit: 'mm/d' }),
    simulated: inlineSpec({ unit: 'mm/d' }),
  }), deps)
  await handleDiagnose(validArgs({ observed: inlineSpec({ unit: 'mm/d' }) }), deps)
  assert.equal(calls.invoke.length, 2)
})

test('TC-07-09 环境未就绪：ENV_NOT_READY，hints 含 ensure', async () => {
  const { deps, calls } = makeDeps({
    status: async () => ({ ready: false, hints: ['venv 尚未创建'] }),
  })
  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'ENV_NOT_READY')
  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /hydro_workspace/)
  assert.match(hints, /ensure/)
  assert.equal(error.retryable, false)
  assert.equal(calls.invoke.length, 0, '环境未就绪不得起 Python 进程')

  // env 适配器抛错时同样归为 ENV_NOT_READY（不得炸成 INTERNAL）
  const broken = makeDeps({
    status: async () => {
      throw new Error('runtime.json 读不到')
    },
  })
  const error2 = await expectHydroError(() => handleDiagnose(validArgs(), broken.deps), 'ENV_NOT_READY')
  assert.match(error2.message, /runtime\.json/)
})

test('TC-04-29（diagnose）环境正在准备：ENV_NOT_READY，hint 说明无需操作、不得再要 ensure', async () => {
  const { deps, calls } = makeDeps({
    status: async () => ({
      ready: false,
      provisioning: { active: true, stage: 'install', percent: 60, etaSeconds: 95 },
    }),
  })

  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'ENV_NOT_READY')

  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /正在准备/, `hints 必须说明正在准备：${hints}`)
  assert.match(hints, /95 秒/, `hints 必须给出剩余时间：${hints}`)
  assert.match(hints, /无需操作/, `hints 必须说明无需操作：${hints}`)
  // specs/04 §3.5 A7：准备期间不得让用户/模型再发起一次准备
  assert.doesNotMatch(hints, /ensure/, `准备中不得再提示 ensure：${hints}`)
  assert.match(String(error.details.hint), /正在准备/)
  assert.equal(error.retryable, false)
  assert.equal(calls.invoke.length, 0, '环境准备中不得起 Python 进程')
})

test('TC-04-29（diagnose）准备中但无剩余时间估计：仍说正在准备，不退回 ensure', async () => {
  const { deps } = makeDeps({
    status: async () => ({
      ready: false,
      provisioning: { active: true, stage: 'probe', percent: 90, etaSeconds: null },
    }),
  })
  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'ENV_NOT_READY')
  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /正在准备/)
  assert.doesNotMatch(hints, /ensure/)
})

test('TC-04-29（diagnose）provisioning 未激活（active:false）→ 退回原有 ensure 提示', async () => {
  const { deps } = makeDeps({
    status: async () => ({
      ready: false,
      provisioning: { active: false, stage: 'done', percent: 100, etaSeconds: null },
    }),
  })
  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'ENV_NOT_READY')
  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /hydro_workspace/)
  assert.match(hints, /ensure/)
})

/* ------------------------------------------------------------------ *
 * 结果整形与错误透传（TC-07-10、TC-07-11）
 * ------------------------------------------------------------------ */

test('TC-07-10 假 invoke 成功：只保留请求的指标键，并附加两侧摘要', async () => {
  const { deps } = makeDeps()
  const result = await handleDiagnose(validArgs({
    metrics: ['NSE', 'FHV'],
    observed: inlineSpec({ basinId: '001', unit: 'mm/d' }),
    simulated: inlineSpec({ basinId: '001', unit: 'mm/d' }),
  }), deps)

  assert.deepEqual(result.metrics, { NSE: 0.78, FHV: 0.2 })
  assert.deepEqual(result.observed, { basinId: '001', unit: 'mm/d', samples: 1838 })
  assert.deepEqual(result.simulated, { basinId: '001', unit: 'mm/d', samples: 1838 })
  assert.equal(result.nValid, 1826)
  assert.equal(result.nMissing, 0)
  assert.equal(result.nDropped, 0)

  // 输出必须严格是 spec §2.2 的七个键（dataset 仅在调用方给出时出现）
  assert.deepEqual(Object.keys(result).sort(), [
    'metrics', 'nDropped', 'nMissing', 'nValid', 'observed', 'simulated', 'warnings',
  ])
})

test('TC-07-10b Python 少回某个指标：补 null 并给 warning，不伪造数字', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      data: { metrics: { NSE: 0.5 }, nValid: 10, nMissing: 0 },
      artifacts: [],
      warnings: ['上游警告'],
    }),
  })
  const result = await handleDiagnose(validArgs({ metrics: ['NSE', 'KGE'] }), deps)
  assert.deepEqual(result.metrics, { NSE: 0.5, KGE: null })
  assert.equal(result.warnings.length, 2)
  assert.ok(result.warnings.some((line) => line.includes('KGE')))
  assert.ok(result.warnings.includes('上游警告'), 'Python 的 warnings 必须透传')
})

test('TC-07-10c invoke 契约被破坏（ok:false 未抛错）：INTERNAL，而不是静默当成 Python 错误', async () => {
  // 契约是「成功返回信封 / 失败抛 HydroToolError」，见 DiagnoseDeps typedef。
  // ok:false 分支不可达；真出现只能是桥接层违约，必须显式报 INTERNAL。
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: false,
      error: { code: 'DATA_PARSING_FAILED', message: '列 q 不存在', retryable: false, details: { column: 'q' } },
    }),
  })
  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /HydroToolError/)
})

test('TC-07-11 Python 返回数据解析类错误：透传 code 与 details', async () => {
  const { deps } = makeDeps({
    invokePython: async () => {
      throw new HydroToolError('DATA_PARSING_FAILED', '时间交集为空', {
        details: { stage: 'align', hint: '检查两路数据的时间列' },
      })
    },
  })
  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'DATA_PARSING_FAILED')
  assert.equal(error.message, '时间交集为空')
  assert.equal(error.details.stage, 'align')
  assert.equal(error.details.hint, '检查两路数据的时间列')
  assert.equal(error.retryable, false)
})

test('TC-07-11b invoke 抛非 HydroToolError：归一为 INTERNAL，原始信息保留', async () => {
  const { deps } = makeDeps({
    invokePython: async () => {
      throw new Error('spawn ENOENT')
    },
  })
  const error = await expectHydroError(() => handleDiagnose(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /spawn ENOENT/)
})

/* ------------------------------------------------------------------ *
 * 其余参数形状（spec §2.1 的 timeRange / missingPolicy / DataSpec 字段）
 * ------------------------------------------------------------------ */

test('TC-07-12b0 missingPolicy:drop 从 JS 层原样透传到 Python', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({ missingPolicy: 'drop' }), deps)
  assert.equal(calls.invoke[0].params.missingPolicy, 'drop', 'drop 必须真的到达 Python，而不是在 JS 层被归一成 error')
})

test('TC-07-12b missingPolicy 只接受 error/drop', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({ missingPolicy: 'pairwise' }), deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /error/)
  assert.match(error.message, /drop/)
  assert.equal(calls.invoke.length, 0)
})

test('TC-07-12c timeRange 形状与日期格式：非法即 INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await expectHydroError(() => handleDiagnose(validArgs({ timeRange: ['2020-01-01'] }), deps), 'INVALID_INPUT')
  await expectHydroError(() => handleDiagnose(validArgs({ timeRange: ['2020/01/01', '2020-02-01'] }), deps), 'INVALID_INPUT')
  const reversed = await expectHydroError(
    () => handleDiagnose(validArgs({ timeRange: ['2020-02-01', '2020-01-01'] }), deps),
    'INVALID_INPUT',
  )
  assert.match(reversed.message, /早于|晚于|顺序/)
})

test('TC-07-12d 合法 timeRange 与 dataset 透传给 Python', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    timeRange: ['2018-01-01', '2019-12-31'],
    dataset: 'camels-demo',
  }), deps)
  const params = calls.invoke[0].params
  assert.deepEqual(params.timeRange, ['2018-01-01', '2019-12-31'])
  assert.equal(params.dataset, 'camels-demo')
})

test('TC-07-12e DataSpec 的 column/timeColumn/basinId/unit 必须是非空字符串', async () => {
  const { deps } = makeDeps()
  await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { path: 'obs.csv', column: 42 } }), deps),
    'INVALID_INPUT',
  )
  await expectHydroError(
    () => handleDiagnose(validArgs({ observed: { path: 'obs.csv', timeColumn: '' } }), deps),
    'INVALID_INPUT',
  )
  await expectHydroError(
    () => handleDiagnose(validArgs({ observed: inlineSpec({ unit: 1 }) }), deps),
    'INVALID_INPUT',
  )
})

test('TC-07-12f 合法文件路径：扩展名大小写不敏感，params 只保留已知字段', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: { path: './data/OBS.CSV', column: 'q', timeColumn: 'date', basinId: '001', unit: 'mm/d', unknownField: 'x' },
    simulated: { path: 'data/sim.npz', column: 'q' },
  }), deps)
  // R15：相对路径先解析成「会话工作目录 + 相对路径」的绝对路径再下发
  assert.deepEqual(calls.invoke[0].params.observed, {
    path: '/ws/data/OBS.CSV',
    column: 'q',
    timeColumn: 'date',
    basinId: '001',
    unit: 'mm/d',
  })
  expectPaths(calls.invoke[0].params.simulated, { path: '/ws/data/sim.npz', column: 'q' })
  assert.equal(calls.invoke[0].params.workspaceRoot, '/ws', 'Python 侧要拿同一个 root 做 realpath 复核')
})

test('TC-07-12g 接线缺失（invokePython / paths）：INTERNAL 而不是炸穿宿主', async () => {
  const { deps } = makeDeps()
  const broken = { ...deps, invokePython: undefined }
  await expectHydroError(() => handleDiagnose(validArgs(), broken), 'INTERNAL')

  const noPaths = makeDeps({ paths: { python: '', script: '' } })
  await expectHydroError(() => handleDiagnose(validArgs(), noPaths.deps), 'INTERNAL')
})

test('TC-07-12h 两侧 inline 长度为 2 的最小合法样本：放行', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: { inline: [1, 2] },
    simulated: { inline: [1.5, 2.5] },
  }), deps)
  assert.equal(calls.invoke.length, 1)
})

/* ------------------------------------------------------------------ *
 * 描述文案（供模型可读性评审；不锁定完整文案，只锁定必备信息）
 * ------------------------------------------------------------------ */

test('TC-07-12i description：说明指标、不画图/不落产物、缺测策略与必需参数', () => {
  assert.equal(typeof DIAGNOSE_DESCRIPTION, 'string')
  assert.match(DIAGNOSE_DESCRIPTION, /NSE/)
  assert.match(DIAGNOSE_DESCRIPTION, /不画图/)
  assert.match(DIAGNOSE_DESCRIPTION, /不落产物/)
  assert.match(DIAGNOSE_DESCRIPTION, /missingPolicy/)
  assert.match(DIAGNOSE_DESCRIPTION, /observed/)
  assert.match(DIAGNOSE_DESCRIPTION, /simulated/)
  assert.match(DIAGNOSE_DESCRIPTION, /ensure/)
})

test('TC-07-35 description 给出可照抄的 DataSpec 示例（inline 与 path）', () => {
  assert.match(DIAGNOSE_DESCRIPTION, /"inline"/, '必须给 inline 写法')
  assert.match(DIAGNOSE_DESCRIPTION, /"path"/, '必须给 path 写法')
  assert.match(DIAGNOSE_DESCRIPTION, /"column"/, '文件示例应带 column')
  assert.match(DIAGNOSE_DESCRIPTION, /"unit"/, '内联示例应带 unit')
  assert.match(DIAGNOSE_DESCRIPTION, /"basinId"/, '内联示例应带 basinId')
})
/* ------------------------------------------------------------------ *
 * R15：路径解析与工作区边界（新增，真实缺陷 P0-B）
 * ------------------------------------------------------------------ */

test('TC-07-13a 相对路径按会话工作目录解析成绝对路径再下发', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: { path: 'data/obs.csv', column: 'q' },
    simulated: { path: 'data/sim.csv', column: 'q' },
  }), deps)

  const params = calls.invoke[0].params
  assert.equal(params.observed.path, resolve('/ws', 'data', 'obs.csv'), '相对路径必须以会话工作目录为基准')
  assert.equal(params.simulated.path, resolve('/ws', 'data', 'sim.csv'))
  assert.equal(params.workspaceRoot, '/ws', 'Python 侧需要用同一个 root 复核 realpath 边界')
  assert.equal(params.allowDataOutsideWorkspace, false)
  assert.equal(params.maxInputBytes, 268435456, '默认 256 MiB 必须显式下发给 Python')
  assert.equal(calls.workspace.length, 1, '解析路径前必须向 workingDirectory 服务取一次目录')
  assert.equal(calls.workspace[0].agent, deps.agent, 'agent 必须原样传给 ensure(agent, signal)')
})

test('TC-07-13b 绝对路径落在工作区内：放行', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: { path: '/ws/data/obs.csv', column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
  }), deps)
  assert.equal(calls.invoke[0].params.observed.path, resolve('/ws', 'data', 'obs.csv'))
})

test('TC-07-13c 相对路径越界 / 绝对路径在工作区外：INVALID_INPUT，不起 Python', async () => {
  const { deps, calls } = makeDeps()
  const escape = await expectHydroError(
    () => handleDiagnose(validArgs({
      observed: { path: '../outside/secret.csv', column: 'q' },
      simulated: { inline: [1, 2, 3, 4] },
    }), deps),
    'INVALID_INPUT',
  )
  assert.match(escape.message, /越界/)
  assert.equal(escape.details.workspaceRoot, '/ws')
  assert.equal(calls.invoke.length, 0)

  const absolute = await expectHydroError(
    () => handleDiagnose(validArgs({
      observed: { path: '/etc/passwd.csv', column: 'q' },
      simulated: { inline: [1, 2, 3, 4] },
    }), deps),
    'INVALID_INPUT',
  )
  assert.match(absolute.message, /越界/)
  assert.match(String(absolute.details.hint), /allowDataOutsideWorkspace/)
})

test('TC-07-13d config.allowDataOutsideWorkspace=true：工作区外绝对路径放行', async () => {
  const { deps, calls } = makeDeps({
    config: { maxInlineSamples: 4096, allowDataOutsideWorkspace: true, maxInputBytes: 1024 },
  })
  await handleDiagnose(validArgs({
    observed: { path: '/data/outside/obs.csv', column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
  }), deps)
  assert.equal(calls.invoke[0].params.observed.path, '/data/outside/obs.csv')
  assert.equal(calls.invoke[0].params.allowDataOutsideWorkspace, true)
  assert.equal(calls.invoke[0].params.maxInputBytes, 1024, '配置的 maxInputBytes 必须透传')
})

test('TC-07-13e 工作目录服务缺失：报错而不是猜 cwd（inline 不受影响）', async () => {
  const { deps, calls } = makeDeps({ workingDirectory: null })
  // 只用 inline 时不需要工作目录，照常调用
  await handleDiagnose(validArgs(), deps)
  assert.equal(calls.invoke.length, 1)
  assert.equal(calls.workspace.length, 0)

  const error = await expectHydroError(
    () => handleDiagnose(validArgs({
      observed: { path: 'obs.csv', column: 'q' },
      simulated: { inline: [1, 2, 3, 4] },
    }), deps),
    'INTERNAL',
  )
  assert.match(error.message, /工作目录/)
  assert.equal(calls.invoke.length, 1, '解析失败时不得调用 Python')
})

test('TC-07-13f workingDirectory.ensure 抛错 / 返回非绝对路径：INTERNAL', async () => {
  const broken = makeDeps({
    workingDirectory: {
      ensure: async () => {
        throw new Error('WORKING_DIRECTORY_UNAVAILABLE')
      },
    },
  })
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({
      observed: { path: 'obs.csv', column: 'q' },
      simulated: { inline: [1, 2, 3, 4] },
    }), broken.deps),
    'INTERNAL',
  )
  assert.match(error.message, /WORKING_DIRECTORY_UNAVAILABLE/)

  const relative = makeDeps({ workingDirectory: { ensure: async () => 'relative/dir' } })
  await expectHydroError(
    () => handleDiagnose(validArgs({
      observed: { path: 'obs.csv', column: 'q' },
      simulated: { inline: [1, 2, 3, 4] },
    }), relative.deps),
    'INTERNAL',
  )
})

/* ------------------------------------------------------------------ *
 * §2.2 返回字段：nDropped / dataset / metrics 允许 null
 * ------------------------------------------------------------------ */

test('TC-07-15a nDropped 与 dataset 按 §2.2 回显', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      data: {
        metrics: { NSE: 0.5 },
        nValid: 2,
        nMissing: 0,
        nDropped: 3,
        observed: { samples: 4 },
        simulated: { samples: 3 },
      },
      artifacts: [],
      warnings: ['按时间对齐丢弃了 2 行'],
    }),
  })
  const result = await handleDiagnose(validArgs({ metrics: ['NSE'], dataset: 'demo' }), deps)
  assert.equal(result.nDropped, 3)
  assert.equal(result.dataset, 'demo')
  assert.deepEqual(result.warnings, ['按时间对齐丢弃了 2 行'])
})

test('TC-07-15b 没有 dataset 时不得出现该键（JSON schema 是 optional）', async () => {
  const { deps } = makeDeps()
  const result = await handleDiagnose(validArgs(), deps)
  assert.equal(Object.hasOwn(result, 'dataset'), false)
})

test('TC-07-16 Python 已把指标降级为 null：保留 null，不再补"未返回"的假 warning', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      data: {
        metrics: { NSE: null, KGE: 0.5 },
        nValid: 4,
        nMissing: 0,
        nDropped: 0,
        observed: { samples: 4 },
        simulated: { samples: 4 },
      },
      artifacts: [],
      warnings: ['指标 NSE 不是有限数值，已置为 null。'],
    }),
  })
  const result = await handleDiagnose(validArgs({ metrics: ['NSE', 'KGE'] }), deps)
  assert.deepEqual(result.metrics, { NSE: null, KGE: 0.5 })
  assert.deepEqual(result.warnings, ['指标 NSE 不是有限数值，已置为 null。'], '不得重复解释同一个 null')
})

/* ------------------------------------------------------------------ *
 * R9：单位别名归一 + 未知差异降级为 warning
 * ------------------------------------------------------------------ */

test('TC-07-17a 单位大小写 / 别名视为同一单位：MM/D ≡ mm/d ≡ mm/day', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: inlineSpec({ unit: 'MM/D' }),
    simulated: inlineSpec({ unit: 'mm/d' }),
  }), deps)
  await handleDiagnose(validArgs({
    observed: inlineSpec({ unit: 'mm/d' }),
    simulated: inlineSpec({ unit: 'mm/day' }),
  }), deps)
  await handleDiagnose(validArgs({
    observed: inlineSpec({ unit: 'm3/s' }),
    simulated: inlineSpec({ unit: 'cms' }),
  }), deps)
  assert.equal(calls.invoke.length, 3, '别名等价时不得报 UNIT_MISMATCH')
})

test('TC-07-17b 已知单位不同（mm/d vs m3/s）：仍然 UNIT_MISMATCH', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(
    () => handleDiagnose(validArgs({
      observed: inlineSpec({ unit: 'mm/d' }),
      simulated: inlineSpec({ unit: 'm3/s' }),
    }), deps),
    'UNIT_MISMATCH',
  )
  assert.match(String(error.details.hint), /换算/)
})

test('TC-07-17c 无法确认的写法差异：不阻断，只写 warning', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleDiagnose(validArgs({
    observed: inlineSpec({ unit: 'inhabitants' }),
    simulated: inlineSpec({ unit: 'mm/d' }),
  }), deps)
  assert.equal(calls.invoke.length, 1)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /单位/)
})

/* ------------------------------------------------------------------ *
 * R3：无扩展名路径的报错文案（P2）
 * ------------------------------------------------------------------ */

test('TC-07-18a 无扩展名路径：报"（无扩展名）"，不得把最后一位字母当扩展名', async () => {
  const { deps } = makeDeps()
  for (const path of ['data/obs', './obs', '../x/y', 'obs.']) {
    const error = await expectHydroError(
      () => handleDiagnose(validArgs({ observed: { path } }), deps),
      'INVALID_INPUT',
    )
    assert.match(error.message, /无扩展名/, `${path} 的文案：${error.message}`)
    assert.doesNotMatch(error.message, /"s"|"obs"|"\."/)
  }
})

test('TC-07-18b 扩展名大小写不敏感，且只看最后一段文件名', async () => {
  const { deps, calls } = makeDeps()
  await handleDiagnose(validArgs({
    observed: { path: 'dir.with.dots/OBS.CSV', column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
  }), deps)
  assert.equal(calls.invoke.length, 1)
})

/* ------------------------------------------------------------------ *
 * TC-07-30：JS 与 Python 的 SUPPORTED_METRICS 静态一致（消除双写漂移）
 * ------------------------------------------------------------------ */

test('TC-07-30 JS 与 Python 的 SUPPORTED_METRICS 完全一致', async () => {
  const { readFileSync } = await import('node:fs')
  const pythonPath = new URL('../../src/packages/hydroutils/python/diagnose.py', import.meta.url)
  const source = readFileSync(pythonPath, 'utf8')
  const match = source.match(/SUPPORTED_METRICS\s*=\s*\[([^\]]*)\]/)
  assert.ok(match, '无法从 diagnose.py 解析 SUPPORTED_METRICS')
  const pythonMetrics = [...match[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((item) => item[1])
  assert.deepEqual(pythonMetrics, [...SUPPORTED_METRICS])
  assert.deepEqual([...DEFAULT_METRICS], ['NSE', 'KGE', 'RMSE'])
})
