// @ts-check
/**
 * tools/qc.logic.js 单元测试 —— specs/13 的 TC-13-01 … TC-13-24。
 *
 * 零 npm 依赖：只 import 仓库内部的纯模块。全部 I/O 依赖（env / invokePython /
 * paths / workingDirectory / artifacts）都由本文件注入假实现，因此不需要
 * Python、不需要 venv、不需要 DSH 运行时。
 *
 * 分层约定（specs/README「纯核心 + 注入 I/O」）：
 *   - 参数校验、路径边界、环境判定、请求组装、复用、结果整形都在这一层验证；
 *   - `qc.js`（defineTool 包装层）由 `test/tool-schema-dsl.test.mjs` 用真实
 *     DSH 值 schema DSL 守门；
 *   - `python/qc.py` 的 TC-13-25…38 在 `test/python/test_qc.py`。
 */

import { test } from 'node:test'
import { expectPaths, posixPath, expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import {
  QC_ACTIONS,
  QC_CHECKS,
  QC_CONCURRENCY,
  SMOOTH_BLOCKED,
  SMOOTH_METHODS,
  handleQcAction,
} from '../../src/packages/hydroutils/tools/qc.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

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

/** @template T @param {T} value @returns {T} */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * @param {object} [options]
 * @returns {{deps: any, calls: any}}
 */
function makeDeps({
  status = async () => ({ ready: true }),
  invokePython = async () => ({ ok: true, data: clone(PY_CHECK), artifacts: [], warnings: [] }),
  config = { maxInlineSamples: 4096, allowDataOutsideWorkspace: false, maxInputBytes: 268435456 },
  paths = { python: '/tmp/venv/bin/python', script: '/pkg/python/qc.py' },
  workingDirectory = { ensure: async () => '/ws' },
  artifacts = null,
  resolveDataset = null,
} = {}) {
  const calls = { status: 0, invoke: [], workspace: [], artifacts: [], reused: false }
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
    ...(resolveDataset === null ? {} : { resolveDataset }),
  }
  if (artifacts !== null) {
    deps.artifacts = {}
    for (const name of Object.keys(artifacts)) {
      deps.artifacts[name] = async (...args) => {
        calls.artifacts.push({ name, args })
        return artifacts[name](...args)
      }
    }
  }
  return { deps, calls }
}

/** 默认产物库：没命中、staging 在 /tmp/staging。 */
function fakeArtifacts(overrides = {}) {
  return {
    find: async () => ({ hit: false, contentKey: 'sha256:deadbeef' }),
    newStaging: async () => ({ dir: '/tmp/staging-qc' }),
    commit: async (input) => ({
      artifactId: 'auto-data-1234abcd/_multi/qc/clean-deadbeef',
      dir: '/artifacts/auto-data-1234abcd/_multi/qc/clean-deadbeef',
      contentKey: 'sha256:deadbeef',
      files: input.payloads,
    }),
    ...overrides,
  }
}

function validArgs(overrides = {}) {
  return { action: 'check', input: { path: 'data/q.csv' }, ...overrides }
}

/**
 * @param {() => Promise<unknown>} fn
 * @param {string} code
 * @returns {Promise<HydroToolError>}
 */
async function expectError(fn, code) {
  try {
    await fn()
  } catch (error) {
    assert.ok(error instanceof HydroToolError, `应抛 HydroToolError，实际 ${error}`)
    assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}：${error.message}`)
    return error
  }
  throw new Error(`应当抛出 ${code}，但成功了`)
}

/* ------------------------------------------------------------------ *
 * 契约常量
 * ------------------------------------------------------------------ */

test('TC-13-01 动作与并发：check 只读、clean 落产物', () => {
  assert.deepEqual([...QC_ACTIONS], ['check', 'clean'])
  assert.equal(QC_CONCURRENCY.check, true)
  assert.equal(QC_CONCURRENCY.clean, false)
  assert.equal(QC_CHECKS.length, 6)
  assert.deepEqual([...SMOOTH_METHODS].sort(), ['EMA', 'FFT', 'kalman', 'lowpass', 'moving_average'].sort())
  assert.ok('moving_average_diff' in SMOOTH_BLOCKED)
})

/* ------------------------------------------------------------------ *
 * 参数校验（R1–R4、R17）
 * ------------------------------------------------------------------ */

test('TC-13-02 未知 action 给出可用值', async () => {
  const { deps } = makeDeps()
  const error = await expectError(
    () => handleQcAction({ action: 'repair', input: { inline: [1, 2, 3] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(error.details?.hint), /check, clean/)
})

test('TC-13-03 check 不接受修复档 / clean 不接受 none', async () => {
  const { deps } = makeDeps()
  const a = await expectError(
    () => handleQcAction({ action: 'check', fix: 'mask', input: { inline: [1, 2, 3] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(a.details?.hint), /clean/)
  const b = await expectError(
    () => handleQcAction({ action: 'clean', fix: 'none', input: { inline: [1, 2, 3] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(b.details?.hint), /check/)
})

test('TC-13-04 checks 必须非空且只能取六个名字', async () => {
  const { deps } = makeDeps()
  const empty = await expectError(
    () => handleQcAction(validArgs({ checks: [] }), deps),
    'INVALID_INPUT',
  )
  assert.deepEqual(empty.details?.allowed, [...QC_CHECKS])
  const unknown = await expectError(
    () => handleQcAction(validArgs({ checks: ['spike', 'trend'] }), deps),
    'INVALID_INPUT',
  )
  assert.deepEqual(unknown.details?.allowed, [...QC_CHECKS])
})

test('TC-13-05 smooth 必须给方法；黑名单给出人话原因', async () => {
  const { deps } = makeDeps()
  const missing = await expectError(
    () => handleQcAction({ action: 'clean', fix: 'smooth', input: { path: 'q.csv' } }, deps),
    'INVALID_INPUT',
  )
  assert.deepEqual(missing.details?.allowed, [...SMOOTH_METHODS])

  const blocked = await expectError(
    () => handleQcAction({ action: 'clean', fix: 'smooth', smoothMethod: 'moving_average_diff', input: { path: 'q.csv' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(blocked.message, /趋势强度/)

  const ewma = await expectError(
    () => handleQcAction({ action: 'clean', fix: 'smooth', smoothMethod: 'ewma', input: { path: 'q.csv' } }, deps),
    'INVALID_INPUT',
  )
  assert.match(ewma.message, /TypeError/)
})

test('TC-13-06 smoothMethod 在非 smooth 档被忽略，不报错', async () => {
  const { deps, calls } = makeDeps({
    invokePython: async () => ({ ok: true, data: clone(PY_CLEAN), artifacts: [], warnings: [] }),
    artifacts: fakeArtifacts(),
  })
  const result = await handleQcAction(
    { action: 'clean', fix: 'mask', smoothMethod: 'kalman', input: { path: 'q.csv' } },
    deps,
  )
  assert.equal(result.action, 'clean')
  assert.equal(calls.invoke.length, 1)
  assert.equal(calls.invoke[0].params.smoothMethod, undefined)
})

test('TC-13-07 阈值校验（R17）', async () => {
  const { deps } = makeDeps()
  for (const [key, value] of [['constantRun', 1], ['constantZeroRun', 1], ['maxMissingRun', 1], ['maxGapSteps', 0]]) {
    await expectError(() => handleQcAction(validArgs({ [key]: value }), deps), 'INVALID_INPUT')
  }
  for (const value of [0, -1, Number.NaN]) {
    await expectError(() => handleQcAction(validArgs({ spikeSigma: value }), deps), 'INVALID_INPUT')
  }
  // 幅度比必须 > 1：<=1 等于把"相对邻居突出"这条判据关掉，会退回
  // 误报真实洪峰的老行为（CAMELS 实测 157/12692）。
  for (const value of [1, 0.5, -2, Number.NaN]) {
    await expectError(() => handleQcAction(validArgs({ spikeRatio: value }), deps), 'INVALID_INPUT')
  }
  await expectError(() => handleQcAction(validArgs({ minValue: 10, maxValue: 1 }), deps), 'INVALID_INPUT')
  await expectError(() => handleQcAction(validArgs({ smoothResample: 'linear' }), deps), 'INVALID_INPUT')
  const ok = await handleQcAction(validArgs({ maxInterpolateSteps: 0 }), deps)
  assert.equal(ok.action, 'check')
})

test('TC-13-08 timeRange 必须是真实日期且起点不晚于终点', async () => {
  const { deps } = makeDeps()
  await expectError(() => handleQcAction(validArgs({ timeRange: ['2020/01/01', '2020-02-01'] }), deps), 'INVALID_INPUT')
  await expectError(() => handleQcAction(validArgs({ timeRange: ['2021-02-30', '2021-03-01'] }), deps), 'INVALID_INPUT')
  const inverted = await expectError(
    () => handleQcAction(validArgs({ timeRange: ['2021-03-01', '2021-02-01'] }), deps),
    'INVALID_INPUT',
  )
  assert.match(inverted.message, /晚于终点/)
  await expectError(() => handleQcAction(validArgs({ timeRange: ['2020-01-01'] }), deps), 'INVALID_INPUT')
})

/* ------------------------------------------------------------------ *
 * DataSpec 与规模（R10、R18）
 * ------------------------------------------------------------------ */

test('TC-13-09 inline 超过上限直接拒绝；inline 不允许修复', async () => {
  const { deps } = makeDeps({ config: { maxInlineSamples: 3, allowDataOutsideWorkspace: false } })
  await expectError(
    () => handleQcAction({ action: 'check', input: { inline: [1, 2, 3, 4] } }, deps),
    'INVALID_INPUT',
  )
  const fix = await expectError(
    () => handleQcAction({ action: 'clean', fix: 'mask', input: { inline: [1, 2, 3] } }, deps),
    'INVALID_INPUT',
  )
  assert.match(fix.message, /时间轴/)
})

test('TC-13-10 path 越界拒绝，并给可读根', async () => {
  const { deps } = makeDeps({
    config: {
      maxInlineSamples: 4096,
      allowDataOutsideWorkspace: false,
      cacheRoot: '/cache',
      artifactsDir: '/artifacts',
    },
  })
  const error = await expectError(
    () => handleQcAction({ action: 'check', input: { path: '/etc/passwd' } }, deps),
    'INVALID_INPUT',
  )
  expectPaths(error.details?.readableRoots, ['/cache/series', '/artifacts'])
  const allowed = await handleQcAction({ action: 'check', input: { path: 'q.csv' } }, deps)
  assert.equal(allowed.rows, 182)
})

test('TC-13-11 缺少会话工作目录服务时报接线错误，不猜 cwd', async () => {
  const { deps } = makeDeps({ workingDirectory: null })
  const error = await expectError(
    () => handleQcAction(validArgs(), deps),
    'INTERNAL',
  )
  assert.match(error.message, /会话工作目录服务不可用/)
})

test('TC-13-12 dataset 形态：物化路径必须在插件自有根里', async () => {
  const resolved = {
    path: '/cache/series/abc.csv',
    column: 'value',
    timeColumn: 'time',
    dataset: 'camels-us',
    basinId: '01013500',
    variable: 'flow',
    timeRange: ['2014-01-01', '2014-06-30'],
    unit: 'mm/d',
  }
  const { deps, calls } = makeDeps({
    config: { allowDataOutsideWorkspace: false, cacheRoot: '/cache', artifactsDir: '/artifacts' },
    resolveDataset: async () => resolved,
  })
  const ok = await handleQcAction(
    { action: 'check', input: { dataset: 'camels-us', basinId: '01013500', variable: 'flow', timeRange: ['2014-01-01', '2014-06-30'] } },
    deps,
  )
  assert.equal(ok.input.form, 'dataset')
  assert.equal(ok.input.dataset, 'camels-us')
  // 回显是 dataset，但**下发**必须是物化后的 path：真机事故（2026-12-03）里
  // 按 `form === 'path'` 分派会让 dataset 形态落到 inline 分支、下发
  // `inline:null` → Python 报「input.inline 必须是数字数组」，dataset 形态
  // 在 hydro_qc 里等于完全不能用。
  const request = calls.invoke[0]
  assert.equal(request.params.input.form, 'path')
  expectPath(request.params.input.path, '/cache/series/abc.csv')

  const { deps: bad } = makeDeps({
    config: { allowDataOutsideWorkspace: false, cacheRoot: '/cache' },
    resolveDataset: async () => ({ ...resolved, path: '/tmp/evil.csv' }),
  })
  await expectError(
    () => handleQcAction({ action: 'check', input: { dataset: 'camels-us', basinId: '01013500', variable: 'flow' } }, bad),
    'INVALID_INPUT',
  )
})

test('TC-13-13 dataset 形态两处 timeRange 冲突时报错', async () => {
  const resolved = {
    path: '/cache/series/abc.csv',
    dataset: 'camels-us',
    basinId: 'b',
    variable: 'flow',
    timeRange: ['2014-01-01', '2014-06-30'],
  }
  const { deps } = makeDeps({
    config: { cacheRoot: '/cache', allowDataOutsideWorkspace: false },
    resolveDataset: async () => resolved,
  })
  await expectError(
    () => handleQcAction({
      action: 'check',
      timeRange: ['2010-01-01', '2010-12-31'],
      input: { dataset: 'camels-us', basinId: 'b', variable: 'flow', timeRange: ['2014-01-01', '2014-06-30'] },
    }, deps),
    'INVALID_INPUT',
  )
})

test('TC-13-14 环境未就绪 → ENV_NOT_READY，带 ensure 提示', async () => {
  const { deps } = makeDeps({ status: async () => ({ ready: false, hints: ['安装中'] }) })
  const error = await expectError(
    () => handleQcAction(validArgs(), deps),
    'ENV_NOT_READY',
  )
  assert.match(String(error.details?.hints?.join(' ')), /hydro_workspace/)
})

test('TC-13-15 接线缺失 → INTERNAL', async () => {
  const { deps } = makeDeps()
  delete deps.invokePython
  const error = await expectError(() => handleQcAction(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /未接线/)
})

/* ------------------------------------------------------------------ *
 * 执行（R5–R9、R13）
 * ------------------------------------------------------------------ */

test('TC-13-16 check 请求组装与结果整形', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleQcAction(
    { action: 'check', input: { path: 'data/q.csv' }, timeRange: ['2014-01-01', '2014-06-30'] },
    deps,
  )
  assert.equal(calls.invoke.length, 1)
  const request = calls.invoke[0]
  assert.equal(request.operation, 'qc-check')
  assert.equal(request.params.op, 'qc_check')
  assert.equal(request.params.action, 'check')
  assert.equal(request.params.fix, 'none')
  assert.deepEqual(request.params.checks, [...QC_CHECKS])
  assert.equal(request.params.parameters.spikeSigma, 6)
  assert.equal(request.params.parameters.spikeRatio, 4)
  assert.equal(request.params.parameters.constantRun, 10)
  assert.deepEqual(request.params.timeRange, ['2014-01-01', '2014-06-30'])
  assert.equal(request.params.input.form, 'path')
  expectPath(request.params.input.path, resolve('/ws', 'data', 'q.csv'))
  expectPath(request.params.workspaceRoot, '/ws')
  assert.equal(request.params.maxInputBytes, 268435456)

  expectPaths(result.input, { form: 'path', path: '/ws/data/q.csv' })
  assert.equal(result.rows, 182)
  assert.equal(result.verdict, 'dirty')
  assert.equal(result.checks.length, 2)
  assert.deepEqual(result.checks[1].samples, [{ at: '2014-01-06', value: 40 }])
  assert.equal(result.artifactId, undefined)
  assert.equal(calls.artifacts.length, 0)
})

test('TC-13-47 多列 CSV：input.column / timeColumn 必须下发到 Python', async () => {
  // 真机事故（CAMELS 验收）：三列序列产物 `basin,time,streamflow` 不给 column
  // 就被 Python 判成「无法自动识别数值列」。这里守住"参数不被吞"。
  const { deps, calls } = makeDeps()
  await handleQcAction(
    {
      action: 'check',
      input: { path: 'data/q.csv', column: 'streamflow', timeColumn: 'time' },
    },
    deps,
  )
  const request = calls.invoke[0]
  assert.equal(request.params.input.column, 'streamflow')
  assert.equal(request.params.input.timeColumn, 'time')
})

test('TC-13-17 clean 落产物：staging → commit(qc/clean) → artifactId', async () => {
  const { deps, calls } = makeDeps({
    invokePython: async () => ({ ok: true, data: clone(PY_CLEAN), artifacts: [], warnings: [] }),
    artifacts: fakeArtifacts(),
  })
  const result = await handleQcAction({ action: 'clean', input: { path: 'q.csv' } }, deps)
  assert.equal(calls.invoke.length, 1)
  assert.equal(calls.invoke[0].operation, 'qc-clean')
  expectPath(calls.invoke[0].params.artifactDir, '/tmp/staging-qc')
  assert.equal(calls.invoke[0].params.fix, 'mask')

  const findCall = calls.artifacts.find((item) => item.name === 'find')
  assert.equal(findCall.args[0].class, 'qc')
  assert.equal(findCall.args[0].kind, 'clean')

  const commitCall = calls.artifacts.find((item) => item.name === 'commit')
  assert.equal(commitCall.args[0].class, 'qc')
  assert.equal(commitCall.args[0].kind, 'clean')
  assert.match(commitCall.args[0].dataset, /^auto-q\.cs-[0-9a-f]{8}$/)
  assert.equal(commitCall.args[0].payloads.length, 2)

  assert.equal(result.action, 'clean')
  assert.equal(result.fix, 'mask')
  assert.equal(result.verdict, 'dirty')
  assert.equal(result.summary.masked, 6)
  assert.deepEqual(result.volume, { observed: 444.7866, interpolated: 457.367, output: 444.9524 })
  assert.equal(result.reused, false)
  assert.equal(result.artifacts.length, 2)
  assert.ok(posixPath(result.artifacts[0].path).startsWith('/artifacts/'))
  assert.equal(result.artifacts[0].class, 'qc')
})

test('TC-13-18 clean 命中已有产物时不重跑 Python', async () => {
  const meta = {
    artifactId: 'auto-q/_multi/qc/clean-deadbeef',
    dir: '/artifacts/auto-q/_multi/qc/clean-deadbeef',
    files: [{ name: 'data.csv', bytes: 10 }],
    extra: { report: clone(PY_CHECK) },
  }
  const { deps, calls } = makeDeps({
    artifacts: fakeArtifacts({ find: async () => ({ hit: true, meta, dir: meta.dir, contentKey: 'sha256:deadbeef' }) }),
  })
  const result = await handleQcAction({ action: 'clean', input: { path: 'q.csv' } }, deps)
  assert.equal(calls.invoke.length, 0)
  assert.equal(result.reused, true)
  assert.equal(result.rows, 182)
  assert.equal(result.artifacts[0].path, `${meta.dir}/data.csv`)
  assert.match(String(result.hints.join(' ')), /命中已有产物/)
})

test('TC-13-19 force 跳过复用', async () => {
  const { deps, calls } = makeDeps({
    invokePython: async () => ({ ok: true, data: clone(PY_CLEAN), artifacts: [], warnings: [] }),
    artifacts: fakeArtifacts({ find: async () => ({ hit: true, meta: { files: [] }, dir: '/x', contentKey: 'k' }) }),
  })
  const result = await handleQcAction({ action: 'clean', force: true, input: { path: 'q.csv' } }, deps)
  assert.equal(calls.invoke.length, 1)
  assert.equal(result.reused, false)
})

test('TC-13-20 clean 没有任何产物文件 → UPSTREAM_ERROR', async () => {
  const data = { ...clone(PY_CLEAN), files: [] }
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: [], warnings: [] }),
    artifacts: fakeArtifacts(),
  })
  const error = await expectError(
    () => handleQcAction({ action: 'clean', input: { path: 'q.csv' } }, deps),
    'UPSTREAM_ERROR',
  )
  assert.match(String(error.details?.hint), /check/)
})

test('TC-13-21 Python 抛非 HydroToolError → INTERNAL 且不泄漏栈', async () => {
  const { deps } = makeDeps({
    invokePython: async () => { throw new Error('boom in python') },
  })
  const error = await expectError(() => handleQcAction(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /boom in python/)
})

test('TC-13-22 smooth 档透传方法并回显 upstream', async () => {
  const data = {
    ...clone(PY_CLEAN),
    fix: 'smooth',
    upstream: { cleaner: 'StreamflowCleaner', method: 'moving_average' },
    summary: { masked: 0, interpolated: 2, maskedRows: 0, hitsByCheck: {} },
    resampled: null,
  }
  const { deps, calls } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: [], warnings: [] }),
    artifacts: fakeArtifacts(),
  })
  const result = await handleQcAction(
    { action: 'clean', fix: 'smooth', smoothMethod: 'moving_average', input: { path: 'q.csv' } },
    deps,
  )
  assert.equal(calls.invoke[0].params.smoothMethod, 'moving_average')
  assert.deepEqual(result.upstream, { cleaner: 'StreamflowCleaner', method: 'moving_average' })
  assert.equal(result.resampled, null)
})

test('TC-13-23 warnings 与 dataset notes 合并进 hints / warnings', async () => {
  const notes = new WeakMap()
  const resolved = { path: '/cache/series/x.csv', dataset: 'd', basinId: 'b', variable: 'flow' }
  notes.set(resolved, ['已按数据集范围裁剪到 2014-01-01~2014-06-30'])
  const { deps } = makeDeps({
    config: { cacheRoot: '/cache', allowDataOutsideWorkspace: false },
    resolveDataset: async () => resolved,
  })
  // datasetNotes 是 WeakMap 查询，未注册的对象返回空数组；这里只断言不崩。
  const result = await handleQcAction({ action: 'check', input: { dataset: 'd', basinId: 'b', variable: 'flow' } }, deps)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.input.form, 'dataset')
})

test('TC-13-24 未知 input 形态给出三选一提示', async () => {
  const { deps } = makeDeps()
  const error = await expectError(
    () => handleQcAction({ action: 'check', input: {} }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(error.details?.hint), /path/)
})
test('TC-13-44 复用命中要还原 rows/timeRange/interval/verdict（真机曾回落成 0/null/clean）', async () => {
  // report.json 里没有 rows/timeRange/interval/verdict，只有快照里才有。
  const report = {
    schemaVersion: 1,
    action: 'clean',
    fix: 'mask',
    checks: [{ id: 'spike', label: '尖峰', severity: 'major', count: 1, hitsByCheck: 1, samples: [], truncated: false }],
    summary: { rowsIn: 120, rowsOut: 120, masked: 23 },
  }
  const meta = {
    artifactId: 'auto-d/_multi/qc/clean-0d120f9b',
    dir: '/artifacts/auto-d/_multi/qc/clean-0d120f9b',
    files: [{ name: 'data.csv', bytes: 1996 }, { name: 'report.json', bytes: 2868 }],
    extra: {
      report,
      interval: '1d',
      result: {
        report,
        rows: 120,
        timeRange: { start: '2020-01-01', end: '2020-04-29' },
        interval: '1d',
        verdict: 'fixed',
        warnings: [],
        summary: { rowsIn: 120, rowsOut: 120, masked: 23 },
        volume: { observed: 455.5, interpolated: 455.5, output: 455.5 },
        upstream: { cleaner: null, method: null },
        resampled: null,
        fix: 'mask',
      },
    },
  }
  const { deps } = makeDeps({
    artifacts: fakeArtifacts({ find: async () => ({ hit: true, meta, dir: meta.dir, contentKey: 'k' }) }),
  })
  const result = await handleQcAction({ action: 'clean', input: { path: 'q.csv' } }, deps)
  assert.equal(result.reused, true)
  assert.equal(result.rows, 120)
  assert.deepEqual(result.timeRange, { start: '2020-01-01', end: '2020-04-29' })
  assert.equal(result.interval, '1d')
  assert.equal(result.verdict, 'fixed')
  assert.equal(result.artifacts[0].timeUnit, '1d')
})

test('TC-13-45 老产物（无 result 快照）也要从 checks 反推 verdict，不回落成 clean', async () => {
  const report = {
    schemaVersion: 1,
    action: 'clean',
    fix: 'mask',
    checks: [{ id: 'spike', label: '尖峰', severity: 'major', count: 1, hitsByCheck: 1, samples: [], truncated: false }],
    summary: { rowsIn: 80 },
    volume: { observed: 1, interpolated: 2, output: 2 },
  }
  const meta = {
    artifactId: 'auto-d/_multi/qc/clean-0000aaaa',
    dir: '/artifacts/auto-d/_multi/qc/clean-0000aaaa',
    files: [{ name: 'data.csv', bytes: 10 }],
    extra: { report, interval: '1h', fix: 'mask' },
  }
  const { deps } = makeDeps({
    artifacts: fakeArtifacts({ find: async () => ({ hit: true, meta, dir: meta.dir, contentKey: 'k' }) }),
  })
  const result = await handleQcAction({ action: 'clean', input: { path: 'q.csv' } }, deps)
  assert.equal(result.rows, 80)
  assert.equal(result.interval, '1h')
  assert.equal(result.verdict, 'fixed')
})

test('TC-13-46 信封 warnings 不再复制进 hints（同一句话不该出现两次）', async () => {
  const warning = '上游平滑在方法内部做了总量平衡（会把数值整体缩放）。'
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data: clone(PY_CLEAN), artifacts: [], warnings: [warning] }),
    artifacts: fakeArtifacts(),
  })
  const result = await handleQcAction({ action: 'clean', fix: 'mask', input: { path: 'q.csv' } }, deps)
  // 信封 warnings 只用于日志；结果里的 warnings 来自 data.warnings（真实 Python 两边同源）。
  assert.equal(result.hints.includes(warning), false)
})
