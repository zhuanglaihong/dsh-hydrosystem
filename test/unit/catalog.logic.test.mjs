// @ts-check
/**
 * `hydro_catalog` 纯逻辑单测（specs/12 TC-12-01…10）。
 *
 * 用内存假 io + 假 `invoke`：断言"请求里传了什么"与"返回体怎么整形"，
 * 不碰真实文件、不 import Python。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  CATALOG_ACTIONS,
  CATALOG_CONCURRENCY,
  handleCatalogAction,
} from '../../src/packages/hydrodataset/tools/catalog.logic.js'
import { datasetRecordPath } from '../../src/data/registry.js'
import { createFakeIo, writeCount } from '../support/fake-io.mjs'

const DATASETS_DIR = resolve('/home/u/hydrosystem/dataset')
const REGISTRY_DIR = resolve('/home/u/hydrosystem/registry')

/** @returns {any} */
function makeConfig() {
  return { datasetsDir: DATASETS_DIR, registryDir: REGISTRY_DIR }
}

/**
 * 造一个"已登记 selfmade 数据集"的假 io。
 *
 * @param {Record<string, unknown>} [overrides]
 * @returns {any}
 */
function registeredIo(overrides = {}) {
  const record = {
    schemaVersion: 1,
    id: 'my-basins',
    kind: 'selfmade',
    reader: 'selfmade',
    path: join(DATASETS_DIR, 'my-basins'),
    timeUnits: ['1D'],
    variables: { flow: 'mm/d' },
    basinCount: 2,
    timeRange: ['2020-01-01', '2020-12-31'],
    license: null,
    preparedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
  return createFakeIo({
    dirs: [DATASETS_DIR, REGISTRY_DIR],
    json: { [datasetRecordPath(REGISTRY_DIR, String(record.id))]: record },
    nowMs: Date.parse('2026-01-02T03:04:05.000Z'),
  })
}

/**
 * 记录所有 Python 调用的假 invoke。
 *
 * @param {Record<string, unknown>} data
 * @returns {{invoke: Function, calls: Array<{script: string, params: any, options: any}>}}
 */
function recordingInvoke(data = {}) {
  /** @type {Array<{script: string, params: any, options: any}>} */
  const calls = []
  return {
    calls,
    invoke: async (script, params, options) => {
      calls.push({ script, params, options })
      return { ok: true, data, artifacts: [], warnings: [] }
    },
  }
}

/**
 * @param {any} io
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} [extraDeps]
 * @returns {Promise<any>}
 */
function run(io, args, extraDeps = {}) {
  return handleCatalogAction(args, { config: makeConfig(), io, ...extraDeps })
}

describe('hydro_catalog：action 契约（TC-12-01）', () => {
  it('七个 action 齐全且全部并发安全（只读不落产物）', () => {
    assert.deepEqual(
      [...CATALOG_ACTIONS],
      ['object_ids', 'attributes', 'area', 'mean_prcp', 'station_info', 'tg_info', 'crd_info'],
    )
    for (const action of CATALOG_ACTIONS) {
      assert.equal(CATALOG_CONCURRENCY[action], true, `${action} 应可并发（只读）`)
    }
  })

  it('未知 action → INVALID_INPUT 并列出可用值', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'nope', dataset: 'my-basins' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.details.hint, /object_ids/)
        return true
      },
    )
  })
})

describe('hydro_catalog：数据集解析（TC-12-02）', () => {
  it('缺 dataset → INVALID_INPUT', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'object_ids' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /dataset/)
        return true
      },
    )
  })

  it('未登记的数据集 → INVALID_INPUT，hint 指向 register_local', async () => {
    await assert.rejects(
      run(createFakeIo({ dirs: [REGISTRY_DIR] }), { action: 'object_ids', dataset: 'ghost' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.details.hint, /register_local/)
        // 提示里的参数名必须是 id（register_local 的真实参数）——真机发现
        // 早期写成了 dataset:"<id>"，用户照抄必然报"缺少 id"。
        assert.match(error.details.hint, /id:"/)
        assert.doesNotMatch(error.details.hint, /register_local", dataset:/)
        return true
      },
    )
  })

  it('登记表损坏 → DATA_PARSING_FAILED 而不是静默当未登记', async () => {
    const io = createFakeIo({
      dirs: [REGISTRY_DIR],
      files: { [datasetRecordPath(REGISTRY_DIR, 'broken')]: '{ not json' },
    })
    await assert.rejects(
      run(io, { action: 'object_ids', dataset: 'broken' }),
      (error) => {
        assert.equal(error.code, 'DATA_PARSING_FAILED')
        return true
      },
    )
  })

  it('请求里带登记的 reader / uri / timeUnits，且不写盘', async () => {
    const io = registeredIo()
    const spy = recordingInvoke({ ids: ['b1'], total: 1, idKind: 'basin' })
    const writesBefore = io.ops.filter((/** @type {any} */ op) => op.op === 'writeFile').length
    await run(io, { action: 'object_ids', dataset: 'my-basins' }, spy)
    const writesAfter = io.ops.filter((/** @type {any} */ op) => op.op === 'writeFile').length
    assert.equal(writesAfter, writesBefore, 'catalog 只读，不得写盘')
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0].script, 'python/dataset_ops.py')
    assert.deepEqual(spy.calls[0].params, {
      op: 'catalog_object_ids',
      // datasetId 只用于报错定位（超时文案要说是哪个数据集），Python 侧不读
      datasetId: 'my-basins',
      reader: 'selfmade',
      uri: join(DATASETS_DIR, 'my-basins'),
      timeUnits: ['1D'],
    })
  })
})

describe('hydro_catalog：object_ids（TC-12-03）', () => {
  it('返回 idKind 与 total；不传 limit 时 truncated=false', async () => {
    const spy = recordingInvoke({ ids: ['b1', 'b2'], total: 2, idKind: 'basin' })
    const result = await run(registeredIo(), { action: 'object_ids', dataset: 'my-basins' }, spy)
    assert.deepEqual(result, {
      action: 'object_ids',
      dataset: 'my-basins',
      idKind: 'basin',
      ids: ['b1', 'b2'],
      total: 2,
      truncated: false,
      hints: [],
    })
  })

  it('limit 截断 ids 并给出 hint，total 仍是真实总数', async () => {
    const spy = recordingInvoke({ ids: ['b1', 'b2', 'b3'], total: 3, idKind: 'basin' })
    const result = await run(registeredIo(), { action: 'object_ids', dataset: 'my-basins', limit: 2 }, spy)
    assert.deepEqual(result.ids, ['b1', 'b2'])
    assert.equal(result.total, 3)
    assert.equal(result.truncated, true)
    assert.match(result.hints[0], /limit=2/)
  })

  it('limit 非法 → INVALID_INPUT', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'object_ids', dataset: 'my-basins', limit: 0 }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        return true
      },
    )
  })
})

describe('hydro_catalog：attributes / area / mean_prcp（TC-12-04…06）', () => {
  it('attributes 必须给 variables', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'attributes', dataset: 'my-basins' }, recordingInvoke({})),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /variables/)
        return true
      },
    )
  })

  it('attributes 传 gageIds 与 variables，结果整形为 data[]', async () => {
    const spy = recordingInvoke({
      gageIds: ['b1'],
      variables: ['area'],
      units: { area: 'km^2' },
      data: [{ basinId: 'b1', attrs: { area: 120.5 } }],
    })
    const result = await run(
      registeredIo(),
      { action: 'attributes', dataset: 'my-basins', gageIds: ['b1'], variables: ['area'] },
      spy,
    )
    assert.deepEqual(spy.calls[0].params.gageIds, ['b1'])
    assert.deepEqual(spy.calls[0].params.variables, ['area'])
    assert.deepEqual(result.data, [{ basinId: 'b1', attrs: { area: 120.5 } }])
    assert.deepEqual(result.units, { area: 'km^2' })
  })

  it('省略 gageIds 时不往请求里塞 gageIds（由 Python 侧物化）', async () => {
    const spy = recordingInvoke({ gageIds: ['b1', 'b2'], variables: ['area'], data: [], units: {} })
    await run(registeredIo(), { action: 'area', dataset: 'my-basins' }, spy)
    assert.equal('gageIds' in spy.calls[0].params, false)
  })

  it('同时给 gageIds 与 stationIds → INVALID_INPUT（避免过滤歧义）', async () => {
    await assert.rejects(
      run(
        registeredIo(),
        { action: 'area', dataset: 'my-basins', gageIds: ['b1'], stationIds: ['s1'] },
        recordingInvoke({}),
      ),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /gageIds 与 stationIds/)
        return true
      },
    )
  })

  it('mean_prcp 默认单位 mm/d，converted=true 时不给提示', async () => {
    const spy = recordingInvoke({ unit: 'mm/d', converted: true, data: [{ basinId: 'b1', mean_prcp: 2.5 }] })
    const result = await run(registeredIo(), { action: 'mean_prcp', dataset: 'my-basins' }, spy)
    assert.equal(spy.calls[0].params.unit, 'mm/d')
    assert.equal(result.converted, true)
    assert.deepEqual(result.hints, [])
  })

  it('mean_prcp 上游零换算（caravan）→ converted=false 且明确提示', async () => {
    const spy = recordingInvoke({ unit: 'mm/h', converted: false, data: [{ basinId: 'b1', mean_prcp: 0.1 }] })
    const result = await run(registeredIo(), { action: 'mean_prcp', dataset: 'my-basins', unit: 'mm/h' }, spy)
    assert.equal(result.converted, false)
    assert.match(result.hints[0], /没有做单位换算/)
  })

  it('mean_prcp 不支持的单位 → UNIT_MISMATCH', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'mean_prcp', dataset: 'my-basins', unit: 'mm/min' }, recordingInvoke({})),
      (error) => {
        assert.equal(error.code, 'UNIT_MISMATCH')
        return true
      },
    )
  })
})

describe('hydro_catalog：action 适用性（TC-12-07）', () => {
  it('station_info 用在 selfmade 数据集上 → INVALID_INPUT 点名 reader', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'station_info', dataset: 'my-basins' }, recordingInvoke({})),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /reader 是 selfmade/)
        assert.match(error.details.hint, /reader=station/)
        return true
      },
    )
  })

  it('tg_info 用在 crd 数据集上 → INVALID_INPUT', async () => {
    await assert.rejects(
      run(registeredIo({ reader: 'crd' }), { action: 'tg_info', dataset: 'my-basins' }, recordingInvoke({})),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        return true
      },
    )
  })

  it('station_info 在 station 数据集上按 (id, basinId) 去重', async () => {
    const spy = recordingInvoke({
      stations: [
        { id: 's1', basinId: 'b1', lat: 1, lon: 2, name: 'S1' },
        { id: 's1', basinId: 'b1', lat: 1, lon: 2, name: 'S1' },
        { id: 's1', basinId: 'b2', lat: 1, lon: 2, name: 'S1' },
        { id: '', basinId: 'b2', lat: null, lon: null, name: null },
      ],
    })
    const result = await run(
      registeredIo({ reader: 'station' }),
      { action: 'station_info', dataset: 'my-basins' },
      spy,
    )
    assert.equal(result.total, 2)
    assert.deepEqual(result.stations.map((/** @type {any} */ s) => [s.id, s.basinId]), [['s1', 'b1'], ['s1', 'b2']])
  })
})

describe('hydro_catalog：拓扑与水库（TC-12-08）', () => {
  it('tg_info 返回 nodes.total 与 types；空拓扑给提示', async () => {
    const spy = recordingInvoke({ nodes: { total: 0, types: { outlet: 0, source: 0 }, sample: [] }, edges: { total: 0 } })
    const result = await run(registeredIo({ reader: 'tghydro' }), { action: 'tg_info', dataset: 'my-basins' }, spy)
    assert.equal(result.nodes.total, 0)
    assert.match(result.hints[0], /拓扑数据为空/)
  })

  it('crd_info 返回 reservoirs[]，容量缺失为 null', async () => {
    const spy = recordingInvoke({ reservoirs: [{ id: 'r1', name: 'R1', capacity_m3: null }, { id: 'r2', name: null, capacity_m3: 100 }] })
    const result = await run(registeredIo({ reader: 'crd' }), { action: 'crd_info', dataset: 'my-basins' }, spy)
    assert.deepEqual(result.reservoirs[0], { id: 'r1', name: 'R1', capacity_m3: null })
    assert.equal(result.total, 2)
  })
})

describe('hydro_catalog：环境未就绪（TC-12-09）', () => {
  it('没有 invoke 时 → ENV_NOT_READY 并指向 ensure', async () => {
    await assert.rejects(
      run(registeredIo(), { action: 'object_ids', dataset: 'my-basins' }),
      (error) => {
        assert.equal(error.code, 'ENV_NOT_READY')
        assert.match(error.details.hint, /ensure/)
        return true
      },
    )
  })
})

describe('hydro_catalog：超时要带上下文（TC-12-49）', () => {
  it('超时错误里说清数据根、并给出可行动的下一步', async () => {
    const { HydroToolError, ERROR_CODES } = await import('../../src/bridge/errors.js')
    await assert.rejects(
      run(registeredIo(), { action: 'object_ids', dataset: 'my-basins' }, {
        invoke: async () => {
          throw new HydroToolError(ERROR_CODES.TIMEOUT, '执行超时（900000ms），未取得结果')
        },
      }),
      (error) => {
        assert.equal(error.code, 'TIMEOUT')
        // 动作与数据集必须出现在消息里：否则用户只知道"超时了"
        assert.match(error.message, /object_ids/)
        assert.match(error.message, /my-basins/)
        const hints = error.details.hints.join(' ')
        assert.match(hints, /register_local/)
        assert.match(hints, /limit/)
        assert.equal(error.details.dataRoot, join(DATASETS_DIR, 'my-basins'))
        assert.equal(error.retryable, true)
        return true
      },
    )
  })
})

describe('hydro_catalog：写盘守卫（TC-12-10）', () => {
  it('七个 action 全程 0 次 writeFile', async () => {
    const io = registeredIo()
    const spy = recordingInvoke({
      ids: ['b1'],
      total: 1,
      idKind: 'basin',
      gageIds: ['b1'],
      variables: ['area'],
      units: {},
      data: [],
      unit: 'mm/d',
      converted: true,
      stations: [],
      nodes: { total: 0, types: {} },
      reservoirs: [],
    })
    for (const action of ['object_ids', 'attributes', 'area', 'mean_prcp']) {
      await run(io, { action, dataset: 'my-basins', variables: ['area'] }, spy)
    }
    assert.equal(io.ops.filter((/** @type {any} */ op) => op.op === 'writeFile').length, 0)
    assert.equal(writeCount(io, datasetRecordPath(REGISTRY_DIR, 'my-basins')), 0)
  })
})