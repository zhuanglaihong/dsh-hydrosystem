// @ts-check
/**
 * `hydro_calibrate` / `hydro_simulate` / `hydro_evaluate` 的纯逻辑测试。
 *
 * 用假 deps（假 io / 假 invokePython / 假产物库）把「校验 → 请求组装 → 整形 →
 * 落产物」整条链路跑一遍，不需要真 venv、不需要真数据集。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { CALIBRATION_CLASS, SIMULATION_CLASS, handleCalibrate, handleEvaluate, handleSimulate } from '../../src/packages/hydromodel/tools/run.logic.js'

const DATASET = { id: 'demo', reader: 'camels_us', path: '/data', timeUnits: ['1D'], updatedAt: '2026-12-01T00:00:00Z' }

function makeDeps(overrides = {}) {
  /** @type {any[]} */
  const calls = []
  /** @type {any[]} */
  const staged = []
  /** @type {any[]} */
  const committed = []
  const deps = {
    config: { cacheRoot: '/cache', artifactsDir: '/artifacts', dataRoot: '/data', calibrateTimeoutMs: 1000 },
    io: {},
    env: { status: async () => ({ ready: true }) },
    paths: { python: '/venv/bin/python', script: '/pkg/python/model_run.py' },
    datasets: {
      get: async (id) => (id === 'demo' ? DATASET : null),
    },
    artifacts: {
      find: async () => ({ hit: false }),
      newStaging: async () => {
        staged.push(true)
        return { dir: '/staging/abc', cleanup: async () => {} }
      },
      commit: async (input) => {
        committed.push(input)
        return {
          artifactId: `${input.dataset}/${input.basins[0]}/${input.class}/${input.kind}-deadbeef`,
          dir: '/artifacts/demo/01052500/calibration/run-deadbeef',
          payloads: input.payloads,
        }
      },
    },
    invokePython: async (call) => {
      calls.push(call)
      return { data: CALIBRATE_DATA, warnings: [] }
    },
    ...overrides,
  }
  // 覆盖 invokePython 时仍然记录调用（否则断言"跑了几次 Python"永远是 0）
  if (typeof overrides.invokePython === 'function') {
    const impl = overrides.invokePython
    deps.invokePython = async (call) => {
      calls.push(call)
      return impl(call)
    }
  }
  return { deps, calls, staged, committed }
}

const CALIBRATE_DATA = {
  op: 'calibrate',
  model: 'gr4j',
  algorithm: 'SCE_UA',
  basinId: '01052500',
  bestParams: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
  bestParamsNormalized: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
  bestParamsRaw: { x1: 0.2, x2: 0.6, x3: 0.3, x4: 0.2 },
  objectiveValue: -0.72,
  diverged: false,
  metrics: {
    NSE: 0.72, KGE: 0.7, RMSE: 1.9, Bias: -0.1, ubRMSE: 1.8, Corr: 0.86, R2: 0.75, FHV: -19.8, FLV: -50.8,
  },
  warmupWindow: { requested: 365, effective: 365, shortened: false },
  evalWindow: { start: '1981-01-01', end: '2004-12-31' },
  nValid: 8766,
  timeUnit: '1D',
  stepHours: 24,
  parameterNames: ['x1', 'x2', 'x3', 'x4'],
  files: [
    { path: '/staging/abc/simulated_series.csv', rows: 8766 },
    { path: '/staging/abc/calibration_results.json' },
  ],
  warnings: ['观测流量按 383.8 km² 折算成径流深。'],
}

const BASE = {
  model: 'gr4j',
  dataset: 'demo',
  basinId: '01052500',
  trainPeriod: ['1981-01-01', '2004-12-31'],
  testPeriod: ['2005-01-01', '2014-09-30'],
}

/* ------------------------------------------------------------------ *
 * 契约常量
 * ------------------------------------------------------------------ */

test('TC-15-20 产物类：率定永久保留、模拟 30 天', async () => {
  const { ARTIFACT_CLASSES } = await import('../../src/artifacts/classes.js')
  assert.equal(ARTIFACT_CLASSES.calibration.mirror, false)
  assert.equal(ARTIFACT_CLASSES.calibration.ttlDays, null, '率定结果绝不能自动删除')
  assert.equal(ARTIFACT_CLASSES.simulation.ttlDays, 30)
  assert.equal(CALIBRATION_CLASS, 'calibration')
  assert.equal(SIMULATION_CLASS, 'simulation')
})

/* ------------------------------------------------------------------ *
 * 参数校验
 * ------------------------------------------------------------------ */

test('TC-15-21 未知模型 / 未知算法 / 未知目标函数都被拦下', async () => {
  const { deps } = makeDeps()
  for (const patch of [{ model: 'vic' }, { algorithm: 'PSO' }, { loss: 'MSE2' }]) {
    await assert.rejects(() => handleCalibrate({ ...BASE, ...patch }, deps), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
})

test('TC-15-22 训练期不足 365 天 / 测试期不足 30 天 / 两段重叠 → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  const cases = [
    { ...BASE, trainPeriod: ['2004-02-01', '2004-12-31'] },
    { ...BASE, testPeriod: ['2005-01-01', '2005-01-20'] },
    { ...BASE, testPeriod: ['2004-01-01', '2004-12-31'] },
  ]
  for (const input of cases) {
    await assert.rejects(() => handleCalibrate(input, deps), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
})

test('TC-15-23 日期必须是真实存在的 YYYY-MM-DD', async () => {
  const { deps } = makeDeps()
  for (const trainPeriod of [['2001/01/01', '2004-12-31'], ['2001-02-30', '2004-12-31'], ['2005-01-01', '2004-12-31']]) {
    await assert.rejects(() => handleCalibrate({ ...BASE, trainPeriod }, deps), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
})

test('TC-15-24 未登记的数据集 / 缺 basinId → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await assert.rejects(() => handleCalibrate({ ...BASE, dataset: 'nope' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /还没登记/)
    return true
  })
  await assert.rejects(() => handleCalibrate({ ...BASE, basinId: ' ' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    return true
  })
})

test('TC-15-25 环境未就绪 → ENV_NOT_READY；接线缺失 → INTERNAL', async () => {
  const notReady = makeDeps({ env: { status: async () => ({ ready: false }) } })
  await assert.rejects(() => handleCalibrate(BASE, notReady.deps), (error) => {
    assert.equal(error.code, 'ENV_NOT_READY')
    assert.match(error.details.hint, /ensure/)
    return true
  })
  const noWiring = makeDeps({ invokePython: undefined })
  await assert.rejects(() => handleCalibrate(BASE, noWiring.deps), (error) => {
    assert.equal(error.code, 'INTERNAL')
    return true
  })
})

test('TC-15-26 SCE-UA 预算不足只在用户显式给参数时拦（(2n+1)·ngs > rep）', async () => {
  const { deps } = makeDeps()
  await assert.rejects(
    () => handleCalibrate({ ...BASE, algorithmParams: { rep: 100, ngs: 20 } }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.match(error.message, /SCE-UA/)
      return true
    },
  )
  // 不给 algorithmParams 就不拦（默认值由 defaultAlgorithmParams 保证）
  const ok = makeDeps()
  await handleCalibrate(BASE, ok.deps)
  assert.equal(ok.calls.length, 1)
})

test('TC-15-27 dhf 缺 basinArea / mainRiverLength → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await assert.rejects(() => handleCalibrate({ ...BASE, model: 'dhf' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /dhf/)
    return true
  })
})

/* ------------------------------------------------------------------ *
 * 请求组装与整形
 * ------------------------------------------------------------------ */

test('TC-15-28 calibrate 请求体：op/model/periods/reader/uri + 九项指标', async () => {
  const { deps, calls } = makeDeps()
  await handleCalibrate({ ...BASE, warmupLength: 200, loss: 'KGE' }, deps)
  const call = calls[0]
  assert.equal(call.operation, 'hydromodel-calibrate')
  assert.equal(call.params.op, 'calibrate')
  assert.equal(call.params.model, 'gr4j')
  assert.equal(call.params.loss, 'KGE')
  assert.equal(call.params.reader, 'camels_us')
  assert.equal(call.params.uri, '/data')
  assert.deepEqual(call.params.timeUnits, ['1D'])
  assert.equal(call.params.warmupLength, 200)
  assert.equal(call.params.metrics.length, 9)
  assert.equal(call.options.timeoutMs, 1000)
  assert.equal(call.options.artifactDir, '/staging/abc')
})

test('TC-15-29 calibrate 结果整形：物理参数 + 九项指标 + 产物', async () => {
  const { deps, committed } = makeDeps()
  const result = await handleCalibrate(BASE, deps)
  assert.equal(result.action, 'calibrate')
  assert.equal(result.state, 'done')
  assert.deepEqual(result.bestParams, CALIBRATE_DATA.bestParams)
  assert.equal(result.metrics.NSE, 0.72)
  assert.equal(result.metrics.FLV, -50.8)
  assert.equal(result.objectiveValue, -0.72)
  assert.equal(result.diverged, false)
  assert.equal(result.reused, false)
  assert.deepEqual(result.warmupWindow, { requested: 365, effective: 365, shortened: false })
  assert.match(result.artifactId, /^demo\/01052500\/calibration\/gr4j-SCE_UA-/)
  assert.equal(result.artifactId, committed[0].artifactId ?? result.artifactId)
  assert.equal(result.artifacts.length, 2)
  assert.equal(result.artifacts[0].path, '/artifacts/demo/01052500/calibration/run-deadbeef/simulated_series.csv')
  const commit = committed[0]
  assert.equal(commit.class, 'calibration')
  assert.equal(commit.kind, 'gr4j-SCE_UA')
  assert.equal(commit.dataset, 'demo')
  assert.deepEqual(commit.basins, ['01052500'])
  assert.equal(commit.params.datasetRecordUpdatedAt, DATASET.updatedAt)
  assert.equal(commit.force, false)
})

test('TC-15-30 指标缺失时给 null 而不是假数字', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({ data: { ...CALIBRATE_DATA, metrics: { NSE: 0.5 }, objectiveValue: null } }),
  })
  const result = await handleCalibrate(BASE, deps)
  assert.equal(result.metrics.NSE, 0.5)
  assert.equal(result.metrics.KGE, null)
  assert.equal(result.objectiveValue, null)
})

test('TC-15-31 复用命中直接返回上次结论，不跑 Python、不落新产物', async () => {
  const previous = {
    model: 'gr4j',
    algorithm: 'SCE_UA',
    basinId: '01052500',
    bestParams: { x1: 1 },
    metrics: { NSE: 0.9 },
    objectiveValue: -0.9,
    diverged: false,
    warnings: [],
  }
  const { deps, calls, committed } = makeDeps({
    artifacts: {
      find: async () => ({ hit: true, meta: { artifactId: 'demo/01052500/calibration/run-1', dir: '/artifacts/old', payloads: [], extra: { result: previous } } }),
      newStaging: async () => {
        throw new Error('不该新建 staging')
      },
      commit: async () => {
        throw new Error('不该提交')
      },
    },
  })
  const result = await handleCalibrate(BASE, deps)
  assert.equal(result.reused, true)
  assert.equal(result.metrics.NSE, 0.9)
  assert.equal(result.artifactId, 'demo/01052500/calibration/run-1')
  assert.equal(calls.length, 0)
  assert.equal(committed.length, 0)
})

test('TC-15-32 force:true 跳过复用', async () => {
  const { deps, committed } = makeDeps({
    artifacts: {
      find: async () => ({ hit: true, meta: { extra: { result: { model: 'gr4j' } } } }),
      newStaging: async () => ({ dir: '/staging/abc', cleanup: async () => {} }),
      commit: async (input) => {
        committed.push(input)
        return { artifactId: 'x', dir: '/d', payloads: input.payloads }
      },
    },
  })
  const result = await handleCalibrate({ ...BASE, force: true }, deps)
  assert.equal(result.reused, false)
  assert.equal(committed[0].force, true)
})

test('TC-15-33 率定没产出文件 → UPSTREAM_ERROR', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: { ...CALIBRATE_DATA, files: [] } }) })
  await assert.rejects(() => handleCalibrate(BASE, deps), (error) => {
    assert.equal(error.code, 'UPSTREAM_ERROR')
    return true
  })
})

test('TC-15-34 Python 抛普通 Error → INTERNAL（不把栈泄漏给模型）', async () => {
  const { deps } = makeDeps({
    invokePython: async () => {
      throw new Error('boom')
    },
  })
  await assert.rejects(() => handleCalibrate(BASE, deps), (error) => {
    assert.equal(error.code, 'INTERNAL')
    assert.match(error.message, /率定脚本执行失败/)
    return true
  })
})

/* ------------------------------------------------------------------ *
 * simulate / evaluate
 * ------------------------------------------------------------------ */

const SIM_INPUT = {
  model: 'gr4j',
  dataset: 'demo',
  basinId: '01052500',
  period: ['2005-01-01', '2005-06-30'],
  parameters: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
}

const SIM_DATA = {
  op: 'simulate',
  model: 'gr4j',
  basinId: '01052500',
  period: { start: '2005-01-01', end: '2005-06-30' },
  unit: 'mm/d',
  rows: 181,
  warmupSteps: 365,
  parameters: { x1: 300, x2: 0, x3: 100, x4: 1.5 },
  metrics: { NSE: 0.4, KGE: 0.5, RMSE: 2.2 },
  qsim: [{ time: '2005-01-01', simulated: 3.3 }],
  files: [{ path: '/staging/abc/simulated_series.csv' }],
  warnings: [],
}

test('TC-15-35 simulate：parameters 与 fromCalibration 必须二选一', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  await assert.rejects(() => handleSimulate({ ...SIM_INPUT, parameters: undefined }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    return true
  })
  await assert.rejects(
    () => handleSimulate({ ...SIM_INPUT, fromCalibration: '/artifacts/a/calibration.json' }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-15-36 simulate：请求体与整形（产物类 simulation）', async () => {
  const { deps, calls, committed } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  const result = await handleSimulate(SIM_INPUT, deps)
  assert.equal(calls[0].operation, 'hydromodel-simulate')
  assert.equal(calls[0].params.parameters.x1, 300)
  assert.equal(result.action, 'simulate')
  assert.equal(result.rows, 181)
  assert.deepEqual(result.period, { start: '2005-01-01', end: '2005-06-30' })
  assert.equal(result.qsim.length, 1)
  assert.equal(committed[0].class, 'simulation')
})

test('TC-15-37 simulate：fromCalibration 越界（不在插件产物库）→ INVALID_INPUT', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  await assert.rejects(
    () => handleSimulate({ ...SIM_INPUT, parameters: undefined, fromCalibration: '/etc/passwd' }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.deepEqual(error.details.readableRoots, ['/cache', '/artifacts', '/data'])
      return true
    },
  )
})

test('TC-15-38 simulate：未知 unit / 未知指标 → INVALID_INPUT', async () => {
  const { deps } = makeDeps({ invokePython: async () => ({ data: SIM_DATA }) })
  await assert.rejects(() => handleSimulate({ ...SIM_INPUT, unit: 'cfs' }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    return true
  })
  await assert.rejects(
    () => handleEvaluate({ ...SIM_INPUT, parameters: undefined, fromCalibration: '/artifacts/a/calibration.json', metrics: ['XYZ'] }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-15-39 evaluate：委托 simulate，动作名与指标透传', async () => {
  const { deps, calls } = makeDeps({ invokePython: async () => ({ data: { ...SIM_DATA, op: 'evaluate', metrics: { NSE: 0.6, KGE: 0.55 } } }) })
  const result = await handleEvaluate(
    { ...SIM_INPUT, parameters: undefined, fromCalibration: '/artifacts/a/calibration.json', metrics: ['NSE', 'KGE'] },
    deps,
  )
  assert.equal(calls[0].operation, 'hydromodel-evaluate')
  assert.deepEqual(calls[0].params.metrics, ['NSE', 'KGE'])
  assert.equal(result.action, 'evaluate')
  assert.equal(result.metrics.NSE, 0.6)
})

test('TC-15-40 evaluate 缺 fromCalibration → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await assert.rejects(() => handleEvaluate({ ...SIM_INPUT }, deps), (error) => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.match(error.message, /fromCalibration/)
    return true
  })
})