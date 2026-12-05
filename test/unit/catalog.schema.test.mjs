// @ts-check
/**
 * `hydro_catalog` 输出 schema 契约测试（specs/12 TC-12-01…08 的 schema 侧）。
 *
 * 为什么单列一个文件：单测里的 shapecast 只能证明"逻辑没崩"，
 * **不能**证明 `output.schema` 认得逻辑的真实输出。这里把每个 action 的
 * 真实返回体喂给同一个 `output.schema` 校验，字段名/可空性/分支 `const`
 * 任何一处漂移都会当场失败（`workspace` 曾因漏一个枚举值整包崩过）。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { handleCatalogAction } from '../../src/packages/hydrodataset/tools/catalog.logic.js'
import { createCatalogToolDefinition } from '../../src/packages/hydrodataset/tools/catalog.js'
import { datasetRecordPath } from '../../src/data/registry.js'
import { validate } from '../support/schema-validator.mjs'
import { createFakeIo } from '../support/fake-io.mjs'

const DATASETS_DIR = resolve('/home/u/hydrosystem/dataset')
const REGISTRY_DIR = resolve('/home/u/hydrosystem/registry')

/** @returns {any} */
function makeConfig() {
  return { datasetsDir: DATASETS_DIR, registryDir: REGISTRY_DIR }
}

/**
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
 * @param {Record<string, unknown>} data
 * @returns {Function}
 */
function invokeReturning(data) {
  return async () => ({ ok: true, data, artifacts: [], warnings: [] })
}

const definition = createCatalogToolDefinition({ config: makeConfig(), io: {}, invoke: async () => ({}) })
const schema = definition.output.schema

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertMatchesSchema(value, label) {
  const errors = validate(value, schema, '$')
  assert.deepEqual(
    errors,
    [],
    `${label} 的返回体不合 output.schema：\n${JSON.stringify(errors, null, 2)}\n实际值：${JSON.stringify(value, null, 2)}`,
  )
}

/**
 * @param {any} io
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} data
 * @returns {Promise<any>}
 */
async function runAndCheck(io, args, data) {
  const value = await handleCatalogAction(args, {
    config: makeConfig(),
    io,
    invoke: invokeReturning(data),
  })
  assertMatchesSchema(value, String(args.action))
  return value
}

describe('hydro_catalog 输出 schema：真实返回体逐分支校验', () => {
  it('object_ids 未截断 / 已截断', async () => {
    await runAndCheck(registeredIo(), { action: 'object_ids', dataset: 'my-basins' }, {
      ids: ['b1', 'b2'],
      total: 2,
      idKind: 'basin',
    })
    await runAndCheck(registeredIo(), { action: 'object_ids', dataset: 'my-basins', limit: 1 }, {
      ids: ['b1', 'b2'],
      total: 2,
      idKind: 'basin',
    })
  })

  it('object_ids 空数据集（ids 为空数组）', async () => {
    await runAndCheck(registeredIo(), { action: 'object_ids', dataset: 'my-basins' }, {
      ids: [],
      total: 0,
      idKind: 'station',
    })
  })

  it('attributes 含空 units 与 null 属性值', async () => {
    await runAndCheck(
      registeredIo(),
      { action: 'attributes', dataset: 'my-basins', variables: ['area', 'p_mean'] },
      {
        gageIds: ['b1'],
        variables: ['area', 'p_mean'],
        units: {},
        data: [{ basinId: 'b1', attrs: { area: 120.5, p_mean: null } }],
      },
    )
  })

  it('area 含 null 面积', async () => {
    await runAndCheck(registeredIo(), { action: 'area', dataset: 'my-basins' }, {
      data: [{ basinId: 'b1', area_km2: null }, { basinId: 'b2', area_km2: 85 }],
    })
  })

  it('mean_prcp 两个 converted 分支', async () => {
    await runAndCheck(registeredIo(), { action: 'mean_prcp', dataset: 'my-basins' }, {
      unit: 'mm/d',
      converted: true,
      data: [{ basinId: 'b1', mean_prcp: 2.5 }],
    })
    await runAndCheck(registeredIo(), { action: 'mean_prcp', dataset: 'my-basins' }, {
      unit: 'mm/h',
      converted: false,
      data: [{ basinId: 'b1', mean_prcp: null }],
    })
  })

  it('station_info 含 null 经纬度与空列表', async () => {
    await runAndCheck(registeredIo({ reader: 'station' }), { action: 'station_info', dataset: 'my-basins' }, {
      stations: [{ id: 's1', basinId: 'b1', lat: null, lon: null, name: null }],
    })
    await runAndCheck(registeredIo({ reader: 'station' }), { action: 'station_info', dataset: 'my-basins' }, {
      stations: [],
    })
  })

  it('tg_info 有节点 / 空拓扑', async () => {
    await runAndCheck(registeredIo({ reader: 'tghydro' }), { action: 'tg_info', dataset: 'my-basins' }, {
      nodes: { total: 3, types: { outlet: 1, source: 2 }, sample: ['n1'] },
      edges: { total: 2 },
    })
    await runAndCheck(registeredIo({ reader: 'tghydro' }), { action: 'tg_info', dataset: 'my-basins' }, {
      nodes: { total: 0, types: {}, sample: [] },
      edges: { total: 0 },
    })
  })

  it('crd_info 有水库 / 空列表', async () => {
    await runAndCheck(registeredIo({ reader: 'crd' }), { action: 'crd_info', dataset: 'my-basins' }, {
      reservoirs: [{ id: 'r1', name: 'R1', capacity_m3: 1000 }],
    })
    await runAndCheck(registeredIo({ reader: 'crd' }), { action: 'crd_info', dataset: 'my-basins' }, {
      reservoirs: [],
    })
  })
})

describe('hydro_catalog 输出 schema：分支判别不会互相误吞', () => {
  it('七个分支的 action 常量互不相同', () => {
    const consts = schema.oneOf.map((/** @type {any} */ branch) => branch.properties.action.const)
    assert.deepEqual(consts, [
      'object_ids',
      'attributes',
      'area',
      'mean_prcp',
      'station_info',
      'tg_info',
      'crd_info',
    ])
    assert.equal(new Set(consts).size, consts.length)
  })

  it('把 object_ids 的返回体喂 attributes 分支必须失败（additionalProperties:false 起作用）', () => {
    const objectIdsValue = {
      action: 'object_ids',
      dataset: 'x',
      idKind: 'basin',
      ids: [],
      total: 0,
      truncated: false,
      hints: [],
    }
    const errors = validate(objectIdsValue, schema, '$')
    assert.deepEqual(errors, [])
    // 同值但换上 attributes 的 action 标签 → 必须报错
    const tampered = { ...objectIdsValue, action: 'attributes' }
    const tamperedErrors = validate(tampered, schema, '$')
    assert.notDeepEqual(tamperedErrors, [])
  })
})