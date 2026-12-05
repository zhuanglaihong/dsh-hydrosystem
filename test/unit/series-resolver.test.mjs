// @ts-check
/**
 * DataSpec 第三形态的物化逻辑（specs/12 TC-12-23…28）。
 *
 * 覆盖三件事：
 *   1. 字段校验（dataset/basinId/variable/timeRange，且不能与 path/inline 同给）；
 *   2. 缓存键（含登记表 `updatedAt`，数据集重登记后自然失效）；
 *   3. 命中不跑 Python、未命中才跑，且物化结果被改写成 path 形态。
 */

import assert from 'node:assert/strict'
import { expectPaths } from '../support/paths.mjs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { datasetRecordPath } from '../../src/data/registry.js'
import {
  createDatasetResolver,
  isDatasetSpec,
  datasetLabel,
  datasetNotes,
  materializeKey,
  sharedDatasetName,
  normalizeDatasetSpec,
  prepareDataSpec,
  prepareDataSpecList,
} from '../../src/data/series-resolver.js'
import { createFakeIo, writeCount } from '../support/fake-io.mjs'

const REGISTRY_DIR = resolve('/home/u/hydrosystem/registry')
const CACHE_ROOT = resolve('/home/u/dsh/cache/hydrosystem')
const DATASETS_DIR = resolve('/home/u/hydrosystem/dataset')

/**
 * @param {Record<string, unknown>} [overrides]
 * @param {{files?: Record<string, string>, extraJson?: Record<string, unknown>}} [options]
 * @returns {any}
 */
function makeIo(overrides = {}, options = {}) {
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
    dirs: [REGISTRY_DIR, DATASETS_DIR, CACHE_ROOT],
    json: {
      [datasetRecordPath(REGISTRY_DIR, String(record.id))]: record,
      ...(options.extraJson ?? {}),
    },
    files: options.files ?? {},
    nowMs: Date.parse('2026-02-03T04:05:06.000Z'),
  })
}

/** 生产形状的 config（只含 resolver 用到的字段）。 */
function makeConfig() {
  return { registryDir: REGISTRY_DIR, cacheRoot: CACHE_ROOT, installTimeoutMs: 60_000 }
}

/**
 * @param {Record<string, unknown>} spec
 * @param {{io?: any, invoke?: Function}} [options]
 * @returns {{resolve: Function, calls: any[]}}
 */
function makeResolver(spec, options = {}) {
  const calls = []
  const invoke = options.invoke ?? (async (script, params, opts) => {
    calls.push({ script, params, opts })
    return {
      ok: true,
      data: {
        path: params.outPath,
        rows: 3,
        bytes: 42,
        timeUnit: '1D',
        unit: 'mm/d',
        timeRange: ['2020-01-01', '2020-01-03'],
        min: 1,
        max: 3,
        missingPct: 0,
      },
    }
  })
  const resolve = createDatasetResolver({
    config: makeConfig(),
    io: options.io ?? makeIo(),
    invoke,
  })
  return { resolve, calls }
}

describe('isDatasetSpec / prepareDataSpec：非第三形态原样透传', () => {
  it('path / inline 形态不动', async () => {
    const pathSpec = { path: 'data.csv' }
    const inlineSpec = { inline: [1, 2, 3] }
    assert.equal(isDatasetSpec(pathSpec), false)
    assert.equal(isDatasetSpec(inlineSpec), false)
    assert.equal(await prepareDataSpec(pathSpec, {}), pathSpec)
    assert.deepEqual(await prepareDataSpecList([pathSpec, inlineSpec], {}), [pathSpec, inlineSpec])
  })

  it('数组里混着第三形态时逐个替换', async () => {
    const prepared = await prepareDataSpecList(
      [{ path: 'a.csv' }, { dataset: 'd', basinId: 'b', variable: 'v' }],
      { resolveDataset: async (spec) => ({ path: '/tmp/x.csv', from: spec.dataset }) },
    )
    expectPaths(prepared, [{ path: 'a.csv' }, { path: '/tmp/x.csv', from: 'd' }])
  })

  it('是第三形态但没接线 → INTERNAL（装配问题，不是用户输入问题）', async () => {
    await assert.rejects(
      prepareDataSpec({ dataset: 'd', basinId: 'b', variable: 'v' }, {}),
      (error) => {
        assert.equal(error.code, 'INTERNAL')
        return true
      },
    )
  })
})

describe('normalizeDatasetSpec：字段校验', () => {
  it('path 与 dataset 同时给 → INVALID_INPUT', () => {
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', path: 'x.csv' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /三选一/)
        return true
      },
    )
  })

  it('inline 与 dataset 同时给 → INVALID_INPUT', () => {
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', inline: [1, 2] }),
      /三选一/,
    )
  })

  it('缺 basinId / variable → INVALID_INPUT 并给下一步', () => {
    assert.throws(() => normalizeDatasetSpec({ dataset: 'd', variable: 'v' }), (error) => {
      assert.equal(error.details.field, 'input.basinId')
      assert.match(error.details.hint, /object_ids/)
      return true
    })
    assert.throws(() => normalizeDatasetSpec({ dataset: 'd', basinId: 'b' }), (error) => {
      assert.equal(error.details.field, 'input.variable')
      return true
    })
  })

  it('时间列 / 列选择类参数不许塞进 input（提示放到工具参数）', () => {
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', column: 'flow' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.details.hint, /timeColumn/)
        return true
      },
    )
  })

  it('timeRange 格式与先后顺序都要校验', () => {
    assert.deepEqual(
      normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', timeRange: ['2020-01-01', '2020-12-31'] }).timeRange,
      ['2020-01-01', '2020-12-31'],
    )
    // ISO 时间戳取日期部分
    assert.deepEqual(
      normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', timeRange: ['2020-01-01T08:00:00Z', '2020-01-02'] }).timeRange,
      ['2020-01-01', '2020-01-02'],
    )
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', timeRange: ['2020-12-31', '2020-01-01'] }),
      /晚于终点/,
    )
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', timeRange: ['2020/01/01', '2020-02-01'] }),
      /YYYY-MM-DD/,
    )
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', timeRange: ['2020-13-01', '2020-12-01'] }),
      /不是合法日期/,
    )
    assert.throws(
      () => normalizeDatasetSpec({ dataset: 'd', basinId: 'b', variable: 'v', timeRange: ['2020-01-01'] }),
      /两个日期/,
    )
  })
})

describe('normalizeDatasetSpec：日历日期', () => {
  it('R22：日历上不存在的日期必须在 JS 侧就拒（2024-02-30 / 2023-02-29 / 2024-04-31）', () => {
    for (const bad of [['2024-02-30', '2024-03-01'], ['2023-02-29', '2023-03-01'], ['2024-04-31', '2024-05-01']]) {
      assert.throws(
        () => normalizeDatasetSpec({ dataset: 'ds', basinId: 'b1', variable: 'flow', timeRange: bad }),
        (error) => error.code === 'INVALID_INPUT' && /不是合法日期/.test(error.message),
        `${bad[0]} 应被拒`,
      )
    }
    // 闰年 2/29 合法
    assert.doesNotThrow(
      () => normalizeDatasetSpec({ dataset: 'ds', basinId: 'b1', variable: 'flow', timeRange: ['2024-02-29', '2024-03-01'] }),
    )
  })
})

describe('datasetNotes：物化告警必须能传出去', () => {
  it('R26：Python 返回的 warnings 变成 notes，并在结果对象上可取到', async () => {
    const { resolve } = makeResolver({}, {
      invoke: async (_script, params) => ({
        ok: true,
        data: { path: params.outPath, rows: 1, bytes: 20, timeUnit: '1D', unit: 'mm/d' },
        warnings: ['请求区间 2020-01-01 ~ 2020-12-31 超出了数据集范围，已裁剪到 2020-01-01 ~ 2020-12-31。'],
      }),
    })
    const resolved = await resolve({
      dataset: 'my-basins',
      basinId: 'b1',
      variable: 'flow',
      timeRange: ['2020-01-01', '2020-12-31'],
    })
    assert.equal(datasetNotes(resolved).length, 1)
    assert.match(datasetNotes(resolved)[0], /已裁剪/)
    // 非第三形态没有告警
    assert.deepEqual(datasetNotes({ path: 'x.csv' }), [])
    assert.deepEqual(datasetNotes(null), [])
  })
})

describe('datasetLabel：dataset 形态也能起图例名', () => {
  it('label 挂在返回值侧，不混进 DataSpec 字段白名单', async () => {
    const { resolve } = makeResolver({}, {
      invoke: async (_script, params) => ({
        ok: true,
        data: { path: params.outPath, rows: 1, bytes: 20, timeUnit: '1D', unit: 'mm/d' },
      }),
    })
    const resolved = await resolve({
      dataset: 'my-basins',
      basinId: 'b1',
      variable: 'flow',
      timeRange: ['2020-01-01', '2020-01-31'],
      label: '上游站',
    })
    assert.equal(datasetLabel(resolved), '上游站')
    // 关键：不能变成自己的可枚举字段，否则 assertDataSpec 会判"未知字段"
    assert.equal(Object.prototype.hasOwnProperty.call(resolved, 'label'), false)
    assert.deepEqual(datasetLabel({ path: 'x.csv' }), undefined)
    assert.deepEqual(datasetLabel(null), undefined)
  })

  it('label 为空字符串/非字符串时不产生图例名', async () => {
    const { resolve } = makeResolver({}, {
      invoke: async (_script, params) => ({
        ok: true,
        data: { path: params.outPath, rows: 1, bytes: 20, timeUnit: '1D' },
      }),
    })
    const base = {
      dataset: 'my-basins',
      basinId: 'b1',
      variable: 'flow',
      timeRange: ['2020-01-01', '2020-01-31'],
    }
    const empty = await resolve({ ...base, label: '   ' })
    assert.equal(datasetLabel(empty), undefined)
    const numeric = await resolve({ ...base, label: 42 })
    assert.equal(datasetLabel(numeric), undefined)
  })
})

describe('materializeKey：登记表 updatedAt 参与缓存键', () => {
  const spec = normalizeDatasetSpec({
    dataset: 'my-basins',
    basinId: 'b1',
    variable: 'flow',
    timeRange: null,
    unit: null,
  })

  it('同参数同版本 → 同 key；版本变了 → key 变', () => {
    const a = materializeKey(spec, '2026-01-01T00:00:00.000Z')
    const b = materializeKey(spec, '2026-01-01T00:00:00.000Z')
    const c = materializeKey(spec, '2026-03-01T00:00:00.000Z')
    assert.equal(a, b)
    assert.notEqual(a, c)
    assert.match(a, /^[0-9a-f]{16}$/)
  })

  it('变量 / 流域 / 区间任一不同 → key 不同', () => {
    const base = materializeKey(spec, 'v1')
    const otherVariable = materializeKey({ ...spec, variable: 'precip' }, 'v1')
    const otherBasin = materializeKey({ ...spec, basinId: 'b2' }, 'v1')
    const otherRange = materializeKey({ ...spec, timeRange: ['2020-01-01', '2020-01-02'] }, 'v1')
    assert.equal(new Set([base, otherVariable, otherBasin, otherRange]).size, 4)
  })
})

describe('createDatasetResolver：缓存与物化', () => {
  it('未命中 → 起一次 Python，返回 path 形态且带 column/timeColumn', async () => {
    const { resolve, calls } = makeResolver()
    const resolved = await resolve({ dataset: 'my-basins', basinId: 'b1', variable: 'flow' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].params.op, 'materialize_vector')
    assert.equal(calls[0].params.basinId, 'b1')
    assert.equal(calls[0].params.variable, 'flow')
    assert.equal(calls[0].params.reader, 'selfmade')
    assert.deepEqual(calls[0].params.timeUnits, ['1D'])
    assert.equal(resolved.column, 'value')
    assert.equal(resolved.timeColumn, 'time')
    assert.equal(resolved.unit, 'mm/d')
    assert.match(resolved.path, /[\\/]cache[\\/]hydrosystem[\\/]series[\\/][0-9a-f]{16}\.csv$/)
  })

  it('命中缓存 → 不跑 Python，副文件里的单位照常返回', async () => {
    const io0 = makeIo()
    const spec = normalizeDatasetSpec({ dataset: 'my-basins', basinId: 'b1', variable: 'flow' })
    // 省略 timeRange 时 resolver 会用登记表里的范围再算 key（这样"没给区间"和
    // "给了与登记表相同的区间"会命中同一份物化文件）。
    const key = materializeKey(
      { ...spec, timeRange: ['2020-01-01', '2020-12-31'] },
      '2026-01-01T00:00:00.000Z',
    )
    const target = join(CACHE_ROOT, 'series', `${key}.csv`)
    const sidecar = join(CACHE_ROOT, 'series', `${key}.json`)
    const io = makeIo({}, {
      files: {
        [target]: 'time,value\n2020-01-01,1\n',
        [sidecar]: JSON.stringify({ unit: 'mm/d', rows: 1 }),
      },
    })
    const { resolve, calls } = makeResolver(spec, { io })
    const resolved = await resolve({ dataset: 'my-basins', basinId: 'b1', variable: 'flow' })
    assert.equal(calls.length, 0, '命中缓存不该起 Python')
    assert.equal(resolved.path, target)
    assert.equal(resolved.unit, 'mm/d')
    assert.equal(resolved.cached, true)
    assert.equal(writeCount(io, target), 0, '命中不该重写 CSV')
  })

  it('物化成功后写副文件（单位可被下次命中读到）', async () => {
    const io = makeIo()
    const { resolve } = makeResolver(undefined, { io })
    const resolved = await resolve({ dataset: 'my-basins', basinId: 'b1', variable: 'flow' })
    const sidecar = resolved.path.replace(/\.csv$/, '.json')
    assert.equal(writeCount(io, sidecar), 1)
  })

  it('数据集未登记 → INVALID_INPUT 指向 register_local', async () => {
    const { resolve } = makeResolver(undefined, { io: makeIo() })
    await assert.rejects(resolve({ dataset: 'ghost', basinId: 'b', variable: 'v' }), (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.equal(error.details.field, 'input.dataset')
      assert.match(error.details.hint, /register_local/)
      return true
    })
  })

  it('登记表损坏 → DATA_PARSING_FAILED', async () => {
    const io = createFakeIo({
      dirs: [REGISTRY_DIR],
      files: { [datasetRecordPath(REGISTRY_DIR, 'broken')]: '{not json' },
      nowMs: Date.parse('2026-02-03T04:05:06.000Z'),
    })
    const { resolve } = makeResolver(undefined, { io })
    await assert.rejects(resolve({ dataset: 'broken', basinId: 'b', variable: 'v' }), (error) => {
      assert.equal(error.code, 'DATA_PARSING_FAILED')
      return true
    })
  })

  it('省略 timeRange 时用登记表的时间范围（物化默认窗口）', async () => {
    const { resolve, calls } = makeResolver()
    const resolved = await resolve({ dataset: 'my-basins', basinId: 'b1', variable: 'flow' })
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].params.timeRange, ['2020-01-01', '2020-12-31'])
    assert.equal(resolved.column, 'value')
  })

  it('登记表也没有时间范围 → INVALID_INPUT 且提示显式给出', async () => {
    const io = makeIo({ timeRange: null })
    const { resolve, calls } = makeResolver(undefined, { io })
    await assert.rejects(
      resolve({ dataset: 'my-basins', basinId: 'b1', variable: 'flow' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /时间范围/)
        assert.match(error.details.hint, /timeRange/)
        return true
      },
    )
    assert.equal(calls.length, 0, '参数不全时不该起子进程')
  })

  it('显式 timeRange 覆盖登记表范围', async () => {
    const { resolve, calls } = makeResolver()
    await resolve({
      dataset: 'my-basins',
      basinId: 'b1',
      variable: 'flow',
      timeRange: ['2020-03-01', '2020-03-31'],
    })
    assert.deepEqual(calls[0].params.timeRange, ['2020-03-01', '2020-03-31'])
  })

  it('显式 unit 优先于上游实测单位（供下游单位一致性检查使用）', async () => {
    const { resolve } = makeResolver()
    const resolved = await resolve({
      dataset: 'my-basins',
      basinId: 'b1',
      variable: 'flow',
      unit: 'mm/d',
    })
    assert.equal(resolved.unit, 'mm/d')
  })
})
describe('sharedDatasetName：数据集形态决定产物归到哪个数据集目录', () => {
  it('所有条目指向同一数据集时返回它', () => {
    assert.equal(
      sharedDatasetName([{ dataset: 'live-basin', basinId: 'a', variable: 'flow' }, { dataset: 'live-basin', basinId: 'b', variable: 'flow' }]),
      'live-basin',
    )
  })

  it('混用多个数据集时返回 undefined（交给显式 dataset 参数）', () => {
    assert.equal(
      sharedDatasetName([{ dataset: 'one', basinId: 'a', variable: 'flow' }, { dataset: 'two', basinId: 'a', variable: 'flow' }]),
      undefined,
    )
  })

  it('一个数据集都没给（path/inline 形态）时返回 undefined', () => {
    assert.equal(sharedDatasetName([{ path: 'a.csv' }, { inline: [1, 2, 3] }]), undefined)
    assert.equal(sharedDatasetName(undefined), undefined)
    assert.equal(sharedDatasetName([null, 42, 'x']), undefined)
  })

  it('单个对象与数组两种形状都支持', () => {
    assert.equal(sharedDatasetName({ dataset: 'solo', basinId: 'a', variable: 'flow' }), 'solo')
  })
})
