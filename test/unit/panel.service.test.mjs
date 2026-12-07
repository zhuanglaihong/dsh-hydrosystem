// @ts-check
/**
 * panel/service.test.mjs — 面板服务的单元测试。
 *
 * 这个文件只测「面板这一层的编排」：并行取数、失败降级、字段合并。
 * 业务本身（登记表、就绪判定）已由各自模块的测试覆盖，这里不重复。
 * 面板不跑长任务：下载与登记由用户点「确定」后交给 agent 在会话里执行，
 * 所以这里没有任务视图/进度可言——那段能力已随设计一起删除。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
import { createPanelService, formatBytes } from '../../src/panel/service.js'

/**
 * 造一个够用的假 io：只实现面板用到的 stat/readdir/readFile/writeFile/mkdir。
 *
 * @param {Record<string, {size?: number, dirs?: string[]}>} tree
 */
function fakeIo(tree) {
  return {
    now: () => 1_700_000_000_000,
    env: {},
    logger: { warn() {}, info() {} },
    fs: {
      async stat(path) {
        const node = tree[path]
        if (node === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return { isDirectory: node.dirs !== undefined, size: node.size ?? 0 }
      },
      async readdir(path) {
        const node = tree[path]
        if (node === undefined || node.dirs === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return node.dirs
      },
      async readFile() {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      async writeFile() {},
      async mkdir() {},
      async exists() {
        return false
      },
    },
  }
}

const baseConfig = {
  datasetsDir: '/data/datasets',
  registryDir: '/data/registry',
  artifactsDir: '/data/artifacts',
  calibrateDir: '/data/calibrate',
  cacheRoot: '/data/cache',
  stateRoot: '/data/state',
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
}

test('TC-18-01 snapshot：环境、路径、数据集、产物四块一次给全', async () => {
  const io = fakeIo({})
  const service = createPanelService({
    config: baseConfig,
    io,
    env: {
      status: async () => ({
        ready: true,
        provisioning: null,
        env: { python: '/venv/bin/python', version: '3.12.12', own: true },
        hydroutils: { version: '0.2.0' },
        capabilities: { plotKinds: ['timeseries'], missing: [], chineseFont: true },
      }),
    },
    data: {
      collect: async () => ({
        ready: true,
        registeredDatasets: 0,
        datasetDirBytes: 1024,
        orphanDirs: [],
        hints: [],
      }),
    },
    artifacts: {
      list: async () => ({
        items: [
          { id: 'a1', class: 'plot', kind: 'timeseries' },
          { id: 'a2', class: 'diagnose', kind: 'metrics' },
        ],
        total: 9,
        skippedCorrupt: 1,
      }),
    },
    invoke: async () => ({ data: {} }),
  })

  const snapshot = await service.snapshot()
  assert.equal(snapshot.env.ready, true)
  assert.equal(snapshot.env.pythonVersion, '3.12.12')
  assert.equal(snapshot.paths.datasetsDir, '/data/datasets')
  assert.equal(snapshot.dataLayer.datasetDirBytes, 1024)
  assert.equal(snapshot.artifacts.total, 9)
  assert.equal(snapshot.artifacts.skippedCorrupt, 1)
  assert.deepEqual(snapshot.artifacts.byClass, { plot: 1, diagnose: 1 })
  assert.deepEqual(snapshot.datasets, [])
  // 率定任务列表随快照下发（没有接线率定内核时是空数组，不是缺字段——
  // 界面靠它决定「运行中」区块显不显示，缺字段会让界面报 undefined）。
  assert.deepEqual(snapshot.jobs, [], '未接线率定内核时任务列表为空数组')
  assert.match(snapshot.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('TC-18-02 snapshot：任何一块挂了都只降级、不整页失败', async () => {
  const service = createPanelService({
    config: baseConfig,
    io: fakeIo({}),
    env: { status: async () => { throw new Error('boom') } },
    data: { collect: async () => { throw new Error('boom') } },
    artifacts: { list: async () => { throw new Error('boom') } },
    invoke: async () => { throw new Error('不该被调用') },
  })

  const snapshot = await service.snapshot()
  assert.equal(snapshot.env.ready, false)
  assert.equal(snapshot.env.python, null)
  assert.equal(snapshot.dataLayer.ready, false)
  assert.equal(snapshot.artifacts.total, 0)
  assert.deepEqual(snapshot.datasets, [])
})

test('TC-18-07 formatBytes：面板与工具层同口径（二进制进位）', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1536), '1.5 KiB')
  assert.equal(formatBytes(14565262987), '13.6 GiB')
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(Number.NaN), '—')
})

/* ------------------------------------------------------------------ *
 * 确定性核查 checkDataset
 * ------------------------------------------------------------------ */

/** 一份够用的登记表记录（schemaVersion 必须是 1，否则 readDatasetRecord 判损坏）。 */
function checkRecord(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'camels_us',
    kind: 'public',
    reader: 'camels_us',
    path: '/data/CAMELS',
    timeUnits: ['1D'],
    variables: null,
    basinCount: 5,
    timeRange: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * 假 io：登记表记录可读，物化目标不存在（逼出 materialize 调用），写入被捕获。
 * @param {Record<string, any>} record
 * @param {{registered?: boolean}} [options]
 */
function checkIo(record, options = {}) {
  const registered = options.registered !== false
  const recordPath = `/data/registry/datasets/${record.id}.json`
  /** @type {Array<{path: string, content: string}>} */
  const writes = []
  return {
    now: () => 1_700_000_000_000,
    env: {},
    logger: { warn() {}, info() {} },
    writes,
    fs: {
      async exists(path) {
        return registered && path === recordPath
      },
      async readFile(path) {
        if (registered && path === recordPath) return JSON.stringify(record)
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      async writeFile(path, content) {
        writes.push({ path, content: String(content) })
      },
      async mkdir() {},
      async rename() {},
      async stat() {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      async readdir() {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
    },
  }
}

const defaultInspectData = {
  rows: 100,
  timeRange: { start: '2000-01-01', end: '2000-12-31' },
  interval: '1d',
  columns: [
    { name: 'time', type: 'time', missingPct: 0 },
    { name: 'value', type: 'number', missingPct: 0.02, min: 0, max: 10 },
  ],
  anomalies: [{ code: 'SUSPECT_SENTINEL', count: 2, message: '疑似哨兵值' }],
  warnings: [],
}

/**
 * 假 invoke：按脚本 + op 分流，返回信封 {ok:true,data,artifacts,warnings}。
 * @param {{ids?: string[], missingVariables?: string[], inspectData?: any}} [options]
 */
function checkInvoke(options = {}) {
  const ids = options.ids ?? ['b1', 'b2', 'b3', 'b4', 'b5']
  const missingVariables = options.missingVariables ?? []
  /** @type {Array<{script: string, params: any}>} */
  const calls = []
  const fn = async (script, params) => {
    calls.push({ script, params })
    if (script === 'python/dataset_ops.py' && params.op === 'catalog_object_ids') {
      return { ok: true, data: { ids, total: ids.length, idKind: 'basin' }, artifacts: [], warnings: [] }
    }
    if (script === 'python/dataset_ops.py' && params.op === 'materialize_vector') {
      if (missingVariables.includes(params.variable)) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 ${params.datasetId} 没有变量 "${params.variable}"。`)
      }
      return { ok: true, data: { path: params.outPath, rows: 100 }, artifacts: [], warnings: [] }
    }
    if (script.endsWith('inspect_data.py')) {
      return { ok: true, data: options.inspectData ?? defaultInspectData, artifacts: [], warnings: [] }
    }
    throw new Error(`假 invoke 收到未预期的脚本：${script}`)
  }
  fn.calls = calls
  return fn
}

/**
 * @param {{record?: Record<string, any>, registered?: boolean, ready?: boolean, invoke?: any}} [options]
 */
function checkService(options = {}) {
  const record = options.record ?? checkRecord()
  const io = checkIo(record, { registered: options.registered })
  const invoke = options.invoke ?? checkInvoke()
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: options.ready !== false }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: { list: async () => ({ items: [], total: 0 }) },
    invoke,
  })
  return { service, io, invoke, record }
}

test('TC-18-20 核查：抽样首/中/尾三个流域，汇总 ok，并把 lastCheck 写回登记表', async () => {
  const { service, io } = checkService()
  const result = await service.checkDataset({ dataset: 'camels_us' })

  assert.equal(result.dataset, 'camels_us')
  assert.equal(result.basinCount, 5)
  assert.equal(result.sampled, true)
  assert.deepEqual(result.basins.map((item) => item.basinId), ['b1', 'b3', 'b5'])
  assert.equal(result.variable, 'streamflow', 'variables 为空时优先试 streamflow')
  assert.equal(result.summary.ok, true)
  assert.equal(result.summary.basinsChecked, 3)
  assert.equal(result.summary.anomalyCount, 6, '三个流域各 2 个异常')
  assert.equal(result.summary.missingPctMax, 0.02)
  assert.deepEqual(result.timeRange, ['1900-01-01', '2030-12-31'], '登记无时间范围时用宽默认窗')

  // lastCheck 必须落盘（刷新页面后还在），且 updatedAt 不被核查改动。
  const recordWrite = io.writes
    .map((write) => {
      try {
        return JSON.parse(write.content)
      } catch {
        return null
      }
    })
    .find((parsed) => parsed && parsed.id === 'camels_us' && parsed.lastCheck)
  assert.ok(recordWrite, '核查必须把 lastCheck 写回登记表')
  assert.equal(recordWrite.lastCheck.ok, true)
  assert.equal(recordWrite.lastCheck.variable, 'streamflow')
  assert.equal(recordWrite.updatedAt, '2026-01-01T00:00:00.000Z', '核查不改 updatedAt（否则物化缓存白白失效）')
})

test('TC-18-21 核查：显式 basinId + variable 时只查那一个、用指定变量、不取 object_ids', async () => {
  const { service, invoke } = checkService()
  const result = await service.checkDataset({ dataset: 'camels_us', basinId: 'b2', variable: 'flow' })

  assert.equal(result.basins.length, 1)
  assert.equal(result.basins[0].basinId, 'b2')
  assert.equal(result.variable, 'flow')
  assert.equal(result.sampled, false)
  assert.equal(invoke.calls.filter((call) => call.params.op === 'catalog_object_ids').length, 0)
})

test('TC-18-22 核查：自动选变量遇到「没有变量」时换下一个候选', async () => {
  const invoke = checkInvoke({ missingVariables: ['streamflow'] })
  const { service } = checkService({ invoke })
  const result = await service.checkDataset({ dataset: 'camels_us' })

  assert.equal(result.variable, 'flow', 'streamflow 不存在时退回 flow')
  assert.equal(result.summary.ok, true)
  assert.equal(result.summary.basinsOk, 3)
})

test('TC-18-23 核查：环境未就绪报 ENV_NOT_READY（不在面板里自行装环境）', async () => {
  const { service } = checkService({ ready: false })
  await assert.rejects(
    () => service.checkDataset({ dataset: 'camels_us' }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.ENV_NOT_READY,
  )
})

test('TC-18-24 核查：未登记的数据集报 INVALID_INPUT', async () => {
  const { service } = checkService({ registered: false })
  await assert.rejects(
    () => service.checkDataset({ dataset: 'camels_us' }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
})

test('TC-18-25 核查：非法数据集 id 报 INVALID_INPUT', async () => {
  const { service } = checkService()
  await assert.rejects(
    () => service.checkDataset({ dataset: 'Bad ID!' }),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )
})

test('TC-18-26 核查：某流域物化失败时该流域记 ok:false，其余照常，汇总 ok:false', async () => {
  // 让 b3 的物化失败（模拟一个坏流域），b1/b5 正常。
  const base = checkInvoke()
  const invoke = async (script, params) => {
    if (script === 'python/dataset_ops.py' && params.op === 'materialize_vector' && params.basinId === 'b3') {
      throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '流域 b3 读不出来。')
    }
    return base(script, params)
  }
  const { service } = checkService({ invoke })
  const result = await service.checkDataset({ dataset: 'camels_us' })

  assert.equal(result.summary.ok, false)
  assert.equal(result.summary.basinsOk, 2)
  const failed = result.basins.find((item) => item.basinId === 'b3')
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'UPSTREAM_ERROR')
})
test('TC-18-31 artifactFile：只读产物清单里真实存在的文件，且按后缀给 Content-Type', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const io = fakeIo({})
  io.fs.readFileBytes = async (path) => {
    assert.equal(path, '/data/artifacts/demo/b1/plot/run-deadbeef/flow.png')
    return png
  }
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      async read(id) {
        return {
          artifactId: id,
          dir: '/data/artifacts/demo/b1/plot/run-deadbeef',
          meta: { class: 'plot' },
          files: [{ name: 'flow.png', bytes: png.length }, { name: 'meta.json', bytes: 10 }],
        }
      },
    },
    invoke: async () => ({ data: {} }),
  })

  const file = await service.artifactFile('demo/b1/plot/run-deadbeef', 'flow.png')
  assert.equal(file.contentType, 'image/png')
  assert.equal(file.fileName, 'flow.png')
  assert.deepEqual(file.bytes, png)

  // 清单里没有的名字（哪怕格式合法）一律拒绝：不能靠猜文件名读目录里的任意文件。
  await assert.rejects(
    () => service.artifactFile('demo/b1/plot/run-deadbeef', 'secrets.txt'),
    (error) => error.code === 'INVALID_INPUT',
  )
  // 路径穿越在文件名这一层就被挡掉，根本到不了磁盘。
  await assert.rejects(
    () => service.artifactFile('demo/b1/plot/run-deadbeef', '../meta.json'),
    (error) => error.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    () => service.artifactFile('demo/b1/plot/run-deadbeef', 'a/b.png'),
    (error) => error.code === 'INVALID_INPUT',
  )
})

test('TC-18-27 startEvaluate：只接受率定产物，从 meta 取参数起评估任务', async () => {
  /** @type {any[]} */
  const started = []
  const service = createPanelService({
    config: { ...baseConfig, stateRoot: '/data/state' },
    io: fakeIo({}),
    env: { status: async () => ({ ready: true }) },
    data: { collect: async () => ({ ready: true, registeredDatasets: 0, datasetDirBytes: 0, orphanDirs: [], hints: [] }) },
    artifacts: {
      list: async () => ({ items: [], total: 0, skippedCorrupt: 0 }),
      read: async (id) => {
        if (id !== 'ok-artifact') return null
        return {
          artifactId: id,
          dir: '/art/cal',
          meta: {
            class: 'calibration',
            dataset: 'camels_us',
            basins: ['01013500'],
            extra: { result: { model: 'gr4j', testPeriod: ['2006-01-01', '2010-12-31'], metrics: { NSE: 0.7 } } },
          },
          files: [{ name: 'calibration.json', bytes: 100 }],
        }
      },
    },
    hydromodel: {
      runDeps: () => ({ config: baseConfig, io: fakeIo({}) }),
    },
    jobsDir: '/data/state/panel-jobs',
    logger: { warn() {}, info() {} },
  })

  // 找不到产物 → INVALID_INPUT
  await assert.rejects(
    () => service.startEvaluate('missing'),
    (error) => error instanceof HydroToolError && error.code === ERROR_CODES.INVALID_INPUT,
  )

  const before = service.snapshot
  assert.equal(typeof before, 'function')
  // 真起任务要 spawn Python，这里只验证「参数能从产物里恢复出来」：runDeps 是假的，
  // 所以任务会立刻失败——但 payload 已经落盘，可用 disk 内容断言。
  const startedJob = await service.startEvaluate('ok-artifact')
  assert.equal(startedJob.ok, true)
  assert.equal(startedJob.job.kind, 'evaluate')
  assert.equal(startedJob.job.dataset, 'camels_us')
  assert.equal(startedJob.job.model, 'gr4j')
  started.push(startedJob.job)
  assert.equal(started.length, 1)
  service.dispose()
})

test('TC-18-28 核查把实测到的时间范围/步长补进登记表（公开数据集登记时是 null）', async () => {
  const { service, io } = checkService({ record: checkRecord({ timeRange: null, timeUnits: null }) })
  await service.checkDataset({ dataset: 'camels_us' })
  const recordWrite = io.writes
    .map((write) => {
      try {
        return JSON.parse(write.content)
      } catch {
        return null
      }
    })
    .find((parsed) => parsed && parsed.id === 'camels_us')
  assert.ok(recordWrite, '要写回登记表')
  assert.deepEqual(recordWrite.timeRange, ['2000-01-01', '2000-12-31'], '用实测区间补上时间覆盖')
  assert.deepEqual(recordWrite.timeUnits, ['1D'], '1d 归一成登记表认的 1D')
  assert.equal(recordWrite.updatedAt, '2026-01-01T00:00:00.000Z')
})

test('TC-18-28b 用户指定了窄时间窗时，不许把它当成数据集的时间覆盖写回', async () => {
  const { service, io } = checkService({ record: checkRecord({ timeRange: null, timeUnits: null }) })
  await service.checkDataset({ dataset: 'camels_us', timeRange: ['2000-01-01', '2002-12-31'] })
  const recordWrite = io.writes
    .map((write) => {
      try {
        return JSON.parse(write.content)
      } catch {
        return null
      }
    })
    .find((parsed) => parsed && parsed.id === 'camels_us')
  assert.equal(recordWrite.timeRange, null, '2000–2002 只是这次核查的窗口，不是数据集覆盖范围')
  assert.deepEqual(recordWrite.lastCheck.timeRange, { start: '2000-01-01', end: '2000-12-31' }, '窗口仍记在 lastCheck 里')
})

test('TC-18-29 登记表已有时间范围/步长时不被核查覆盖', async () => {
  const { service, io } = checkService({
    record: checkRecord({ timeRange: ['1999-01-01', '1999-12-31'], timeUnits: ['3h'] }),
  })
  await service.checkDataset({ dataset: 'camels_us' })
  const recordWrite = io.writes
    .map((write) => {
      try {
        return JSON.parse(write.content)
      } catch {
        return null
      }
    })
    .find((parsed) => parsed && parsed.id === 'camels_us')
  assert.deepEqual(recordWrite.timeRange, ['1999-01-01', '1999-12-31'])
  assert.deepEqual(recordWrite.timeUnits, ['3h'])
})

test('TC-18-30 核查汇总要能说清「哪一列、什么问题、几个例子」', async () => {
  const inspectData = {
    ...defaultInspectData,
    anomalies: [
      { code: 'EXTREME_VALUES', column: 'flow', count: 12, message: "列 'flow' 有 12 个极端值。", examples: ['1972-03-19', '1985-07-02'] },
      { code: 'CONSTANT_COLUMN', column: 'date', count: 100, message: '列 date 的有限值全部相同。' },
    ],
  }
  const { service } = checkService({ invoke: checkInvoke({ inspectData }) })
  const result = await service.checkDataset({ dataset: 'camels_us', basinId: 'b1' })
  const summary = result.summary
  assert.equal(summary.interval, '1d', '步长要汇总出来，卡片才有东西显示')
  assert.deepEqual(summary.timeRange, { start: '2000-01-01', end: '2000-12-31' })
  const extreme = summary.anomalies.find((item) => item.code === 'EXTREME_VALUES')
  assert.ok(extreme, '异常明细要留在汇总里')
  assert.equal(extreme.column, 'flow', '必须带列名，否则用户不知道哪儿坏了')
  assert.equal(extreme.count, 12)
  assert.deepEqual(extreme.examples, ['1972-03-19', '1985-07-02'])
  const constant = summary.anomalies.find((item) => item.code === 'CONSTANT_COLUMN')
  assert.equal(constant.column, 'date')
})

test('TC-18-32 revealArtifact：目录由产物 id 重算，用系统「打开」命令，失败也把路径带回来', async () => {
  const calls = []
  const io = fakeIo({})
  io.platform = 'darwin'
  io.run = async (argv, opts) => {
    calls.push({ argv, opts })
    return { code: 0, stdout: '', stderr: '' }
  }
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      async read(id) {
        if (id !== 'demo/b1/plot/run-deadbeef') return null
        return { artifactId: id, dir: '/data/artifacts/demo/b1/plot/run-deadbeef', meta: {}, files: [] }
      },
    },
    invoke: async () => ({ data: {} }),
  })

  const revealed = await service.revealArtifact('demo/b1/plot/run-deadbeef')
  assert.equal(revealed.path, '/data/artifacts/demo/b1/plot/run-deadbeef')
  assert.equal(revealed.command, 'open')
  assert.deepEqual(calls[0].argv, ['open', '/data/artifacts/demo/b1/plot/run-deadbeef'])

  // 找不到产物 → 明确的业务错误（不是 500）
  await assert.rejects(
    () => service.revealArtifact('nope'),
    (error) => error.code === 'INVALID_INPUT',
  )
})

test('TC-18-33 revealArtifact：系统没有打开命令时报错但给路径，不让前端一片空白', async () => {
  const io = fakeIo({})
  io.platform = 'plan9'
  io.run = async () => ({ code: 0, stdout: '', stderr: '' })
  const service = createPanelService({
    config: baseConfig,
    io,
    env: { status: async () => ({ ready: true, env: {}, hydroutils: {} }) },
    data: { collect: async () => ({ ready: true }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      async read(id) { return { artifactId: id, dir: '/data/artifacts/x', meta: {}, files: [] } },
    },
    invoke: async () => ({ data: {} }),
  })
  await assert.rejects(
    () => service.revealArtifact('x'),
    (error) => error.code === 'INTERNAL' && String(error.details.path) === '/data/artifacts/x',
  )
})
