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
import { join } from 'node:path'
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
      join(config.registryDir, 'datasets', 'camels_us.json'),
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
    run: options.ioExtras?.run ?? (async () => ({ code: 0, stdout: '{"missing": []}', stderr: '' })),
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
    invoke: options.invoke ?? (async (script, params) => {
      calls.push({ script, params })
      return { data: { ids: ['01013500', '06278300'], total: 2, idKind: 'basin' }, artifacts: [], warnings: [] }
    }),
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
    // 训练期从数据开头留出 365 天预热（2027 真机踩过：不留就会一开跑就失败）。
    assert.equal(plan.periods.trainPeriod[0], '1980-12-31')
    assert.equal(plan.periods.testPeriod[1], '2014-12-31')
  }
  const fast = plan.presets.find((item) => item.preset === 'fast')
  assert.equal(fast.budget.plannedEvaluations, 1800)
  assert.equal(plan.basinCount, 671)
  assert.equal(plan.timeRangeSource, 'registry')
})

test('TC-21-08 公开数据集没登记时间范围时，去读一个流域取真实首尾日期，而不是让用户自己填', async () => {
  // 公开数据集（camels_us 等）登记时不扫时间范围，登记表里就是 null。
  // 面板不能因此走不下去，也不能编一个默认年代——读一个流域出来看真实首尾。
  const record = { schemaVersion: 1, id: 'camels_us', kind: 'public', reader: 'camels_us', path: '/x', timeUnits: ['1D'], variables: null, basinCount: 671, timeRange: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastCheck: null }
  const seen = []
  const { service } = makeService({
    record,
    invoke: async (script, params) => {
      seen.push({ script, params })
      if (String(script).includes('inspect_data')) {
        return {
          ok: true,
          data: {
            rows: 12692,
            timeRange: { start: '1980-01-01', end: '2014-09-30' },
            interval: '1d',
            columns: [],
            anomalies: [],
            warnings: [],
          },
          artifacts: [],
          warnings: [],
        }
      }
      // dataset 形态的 DataSpec 要先物化成两列 CSV：给一条真实形状的成功响应。
      if (params && params.op === 'materialize_vector') {
        return { ok: true, data: { path: '/cache/series/abc123.csv', column: 'value', timeColumn: 'time' }, artifacts: [], warnings: [] }
      }
      return { ok: true, data: { ids: ['01013500', '06278300'], total: 2, idKind: 'basin' }, artifacts: [], warnings: [] }
    },
  })
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.equal(plan.timeRangeSource, 'probe')
  assert.deepEqual(plan.timeRange, { start: '1980-01-01', end: '2014-09-30' })
  assert.equal(plan.periods.ok, true)
  if (plan.periods.ok === true) assert.equal(plan.periods.trainPeriod[0], '1980-12-31')
  const inspected = seen.filter((item) => String(item.script).includes('inspect_data'))
  assert.equal(inspected.length, 1, '只读一个流域就够，不要给 671 个流域各跑一遍')
  const materialized = seen.filter((item) => item.params && item.params.op === 'materialize_vector')
  assert.equal(materialized.length, 1)
  assert.equal(materialized[0].params.basinId, '01013500', '取列表里第一个流域就够了')
})

test('TC-21-08b 探测也读不出来时，如实说「手动指定」，不编默认窗', async () => {
  const record = { schemaVersion: 1, id: 'camels_us', kind: 'public', reader: 'camels_us', path: '/x', timeUnits: ['1D'], variables: null, basinCount: 671, timeRange: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', lastCheck: null }
  const { service } = makeService({
    record,
    invoke: async (script) => {
      if (String(script).includes('inspect_data')) throw new Error('读不出来')
      return { data: { ids: ['01013500'], total: 1, idKind: 'basin' }, artifacts: [], warnings: [] }
    },
  })
  const plan = await service.calibrationPlan('camels_us', 'gr4j')
  assert.equal(plan.timeRange, null)
  assert.equal(plan.timeRangeSource, null)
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
test('TC-21-13 models：把「率定依赖齐不齐」和「环境就绪」分开报（否则用户点按钮只会拿到 No module named）', async () => {
  const { service } = makeService({
    ioExtras: {
      run: async () => ({ code: 0, stdout: '{"missing": ["numba"]}', stderr: '' }),
    },
  })
  const catalog = await service.models()
  assert.equal(catalog.ready, true, '基础环境是就绪的')
  assert.equal(catalog.calibration.ready, false, '但率定依赖不齐')
  assert.deepEqual(catalog.calibration.missing, ['numba'])
  assert.equal(catalog.calibration.python, '/venv/bin/python')
})

test('TC-21-14 prepareCalibration：已装好就直接 ready，不建任务；缺依赖才起 provision 任务', async () => {
  const okRun = async () => ({ code: 0, stdout: '{"missing": []}', stderr: '' })
  const ready = makeService({ ioExtras: { run: okRun } })
  assert.deepEqual(await ready.service.prepareCalibration(), { ok: true, ready: true })

  const missingRun = async (argv) => {
    // 第一次探测：缺 numba；装完之后（uv 调用等）仍旧缺 → 让安装失败，验证错误路径不静默。
    if (argv[1] === '-c') return { code: 0, stdout: '{"missing": ["numba"]}', stderr: '' }
    return { code: 1, stdout: '', stderr: 'network unreachable' }
  }
  const notReady = makeService({ ioExtras: { run: missingRun } })
  const started = await notReady.service.prepareCalibration()
  assert.equal(started.ok, true)
  assert.equal(started.ready, false)
  assert.equal(started.job.kind, 'provision')
  const view = (await notReady.service.snapshot()).jobs.filter((item) => item.id === started.job.id)[0]
  assert.equal(view.kind, 'provision', '任务要标明这是准备环境，不是率定')
})
