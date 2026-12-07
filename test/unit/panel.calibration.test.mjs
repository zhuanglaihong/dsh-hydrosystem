// @ts-check
/**
 * TC-21-*：面板的率定/产物方法（models / modelParams / modelCheck / basins /
 * calibrationPlan / startCalibration / cancelCalibration / artifactDetail）。
 *
 * 重点不是「能不能跑」，而是**诚实**：
 * - 环境没就绪时必须抛 ENV_NOT_READY 并给出口，而不是返回空数组让界面显示成"0 个流域"；
 * - 参数范围与依赖体检要缓存（面板反复刷新不该每次起 1.5s 的 Python）；
 * - 产物 id 非法要拒绝，不能把用户输入拼进路径。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
import { createPanelService } from '../../src/panel/service.js'

const config = {
  datasetsDir: '/data/datasets',
  registryDir: '/data/registry',
  artifactsDir: '/data/artifacts',
  calibrateDir: '/data/calibrate',
  cacheRoot: '/data/cache',
  stateRoot: '/data/state',
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
  calibrateTimeoutMs: 1_800_000,
}

/**
 * @param {{ready?: boolean, record?: any, invokePython?: Function, read?: Function}} [options]
 */
function makeService(options = {}) {
  /** @type {any[]} */
  const calls = []
  const registryFiles = new Map()
  if (options.record !== null) {
    registryFiles.set(
      `${config.registryDir}/datasets/camels_us.json`,
      JSON.stringify(options.record ?? {
        schemaVersion: 1,
        id: 'camels_us',
        kind: 'public',
        reader: 'camels_us',
        path: '/Users/x/Projects/data',
        timeUnits: ['1D'],
        variables: null,
        basinCount: 671,
        timeRange: ['1980-01-01', '2014-12-31'],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        lastCheck: null,
      }),
    )
  }
  const io = {
    now: () => 1_700_000_000_000,
    logger: { warn() {}, info() {} },
    fs: {
      async exists(path) { return registryFiles.has(path) },
      async readFile(path) {
        if (!registryFiles.has(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return registryFiles.get(path)
      },
      async writeFile() {},
      async mkdir() {},
      async readdir() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
      async stat() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
      async rm() {},
    },
  }
  const hydromodel = {
    env: { status: async () => ({ ready: options.ready !== false }) },
    pathsFor: (script) => ({ python: '/venv/bin/python', script: `/pkg/python/${script}` }),
    invoker: async (call) => {
      calls.push(call)
      if (options.invokePython) return options.invokePython(call)
      return {
        data: call.params.op === 'describe'
          ? { model: call.params.model, parameters: [{ name: 'x1', min: 100, max: 1200 }] }
          : { ready: true, imports: [] },
        warnings: [],
      }
    },
    runDeps: (script) => ({ config, io, paths: { python: '/venv/bin/python', script: `/pkg/python/${script}` }, invokePython: async () => ({ data: {} }) }),
  }
  const service = createPanelService({
    config,
    io,
    env: { status: async () => ({ ready: options.ready !== false, provisioning: null, env: { python: '/venv/bin/python' } }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0, skippedCorrupt: 0 }),
      read: options.read ?? (async () => null),
    },
    invoke: async (script, params) => {
      calls.push({ script, params })
      return { data: { ids: ['01013500', '06278300'], total: 2, idKind: 'basin' }, artifacts: [], warnings: [] }
    },
    hydromodel,
    jobsDir: '/state/panel-jobs',
    logger: { warn() {}, info() {} },
  })
  return { service, calls }
}

test('TC-21-01 models：纯函数目录 + 率定就绪状态，不起 Python', async () => {
  const { service, calls } = makeService()
  const catalog = await service.models()
  assert.equal(catalog.models.length, 10)
  assert.equal(catalog.ready, true)
  assert.equal(calls.length, 0, '列模型不该起子进程')
})

test('TC-21-02 modelParams：describe 结果缓存 60 秒，第二次刷新不再起 Python', async () => {
  const { service, calls } = makeService()
  const first = await service.modelParams('gr4j')
  const second = await service.modelParams('gr4j')
  assert.deepEqual(first, second)
  assert.equal(calls.filter((call) => call.params?.op === 'describe').length, 1, '同模型 60 秒内只探一次')
  await service.modelParams('xaj')
  assert.equal(calls.filter((call) => call.params?.op === 'describe').length, 2, '不同模型各探一次')
})

test('TC-21-03 modelParams：非法模型 id 直接拒绝，不把用户输入送进子进程', async () => {
  const { service, calls } = makeService()
  await assert.rejects(
    () => service.modelParams('../../etc/passwd'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
  assert.equal(calls.length, 0)
})

test('TC-21-04 modelCheck：依赖体检走 check 动作并缓存', async () => {
  const { service, calls } = makeService()
  await service.modelCheck()
  await service.modelCheck()
  assert.equal(calls.filter((call) => call.params?.op === 'check').length, 1)
})

test('TC-21-05 basins：环境未就绪抛 ENV_NOT_READY（不返回空列表骗人）', async () => {
  const { service, calls } = makeService({ ready: false })
  await assert.rejects(
    () => service.basins('camels_us'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.ENV_NOT_READY,
  )
  assert.equal(calls.length, 0, '未就绪时不该去起子进程')
})

test('TC-21-06 basins：就绪时返回 id 列表与是否截断', async () => {
  const { service } = makeService()
  const result = await service.basins('camels_us', 500)
  assert.deepEqual(result.ids, ['01013500', '06278300'])
  assert.equal(result.total, 2)
  assert.equal(result.truncated, false)
})

test('TC-21-07 calibrationPlan：从登记表真实 timeRange 派生时间窗，并给各档位预算', async () => {
  const { service } = makeService()
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.deepEqual(plan.timeRange, { start: '1980-01-01', end: '2014-12-31' })
  assert.equal(plan.periods.ok, true)
  if (plan.periods.ok === true) {
    assert.equal(plan.periods.trainPeriod[0], '1980-01-01')
    assert.equal(plan.periods.testPeriod[1], '2014-12-31')
  }
  const fast = plan.presets.find((item) => item.preset === 'fast')
  assert.equal(fast.budget.plannedEvaluations, 1800)
  assert.equal(plan.basinCount, 671)
})

test('TC-21-08 calibrationPlan：登记表没有时间范围时如实说「手动指定」，不给假默认窗', async () => {
  const { service } = makeService({ record: { schemaVersion: 1, id: 'camels_us', kind: 'public', reader: 'camels_us', path: '/x', timeUnits: ['1D'], variables: null, basinCount: 671, timeRange: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastCheck: null } })
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.equal(plan.timeRange, null)
  assert.equal(plan.periods.ok, false)
})

test('TC-21-09 startCalibration：环境未就绪拒绝；时间窗非法拒绝；超 32 流域拒绝', async () => {
  const notReady = makeService({ ready: false })
  await assert.rejects(
    () => notReady.service.startCalibration({ model: 'gr4j', dataset: 'camels_us', basins: ['b1'], trainPeriod: ['2000-01-01', '2009-12-31'], testPeriod: ['2010-01-01', '2012-12-31'] }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.ENV_NOT_READY,
  )

  const { service } = makeService()
  await assert.rejects(
    // 2000 是闰年：2000-01-01..2000-12-31 恰好 366 天，会通过下限——所以用 2000-12-01 造一个真正过短的训练期。
    () => service.startCalibration({ model: 'gr4j', dataset: 'camels_us', basins: ['b1'], trainPeriod: ['2000-01-01', '2000-12-01'], testPeriod: ['2010-01-01', '2012-12-31'] }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
  const many = Array.from({ length: 33 }, (_, index) => `b${index}`)
  await assert.rejects(
    () => service.startCalibration({ model: 'gr4j', dataset: 'camels_us', basins: many, trainPeriod: ['2000-01-01', '2009-12-31'], testPeriod: ['2010-01-01', '2012-12-31'] }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
})

test('TC-21-10 startCalibration → cancelCalibration：任务能被取消，状态是 cancelled', async () => {
  const { service } = makeService()
  const job = await service.startCalibration({
    model: 'gr4j',
    dataset: 'camels_us',
    basins: ['b1'],
    trainPeriod: ['2000-01-01', '2009-12-31'],
    testPeriod: ['2010-01-01', '2012-12-31'],
    preset: 'fast',
  })
  assert.equal(job.status, 'running')
  const cancelled = await service.cancelCalibration(job.id)
  assert.equal(cancelled.ok, true)
  const snapshot = await service.snapshot()
  assert.equal(snapshot.jobs.find((item) => item.id === job.id)?.status, 'cancelled')
})

test('TC-21-11 artifactDetail：找不到时报 INVALID_INPUT（不返回 null 让界面崩）', async () => {
  const { service } = makeService()
  await assert.rejects(
    () => service.artifactDetail('demo/b1/calibration/run-deadbeef'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
})

test('TC-21-12 artifactDetail：合法 id 返回 meta（含 extra.result 与 warnings）', async () => {
  const { service } = makeService({
    read: async (id) => ({
      artifactId: id,
      dir: '/data/artifacts/demo/b1/calibration/run-deadbeef',
      meta: { artifactId: id, contentKey: 'k', extra: { result: { metrics: { NSE: 0.72 }, warnings: ['NSE 偏低，可能是雪主导流域'] } } },
      files: [{ name: 'calibration.json', bytes: 2048 }],
    }),
  })
  const detail = await service.artifactDetail('demo/b1/calibration/run-deadbeef')
  assert.equal(detail.meta.extra.result.metrics.NSE, 0.72)
  assert.deepEqual(detail.meta.extra.result.warnings, ['NSE 偏低，可能是雪主导流域'])
  assert.equal(detail.files.length, 1)
})