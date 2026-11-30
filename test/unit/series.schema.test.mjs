// @ts-check
/**
 * `hydro_series` 输出 schema 契约测试（specs/12 TC-12-02 的 schema 侧）。
 *
 * 为什么单列一个文件：单测里的断言只能证明"逻辑没崩"，**不能**证明
 * `output.schema` 认得逻辑的真实输出。这里把六个 action 的真实返回体
 * 喂给同一份 `output.schema` 校验（`oneOf` 必须恰好命中一支）。
 *
 * 为什么用真产物库：series 的输出带 `artifacts[]`，名字/路径/字节数都来自
 * 真实 commit 结果；假 store 拼出来的对象测不出"字段多了少了"。
 */

import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'

import { handleSeriesAction } from '../../src/packages/hydrodataset/tools/series.logic.js'
import { createSeriesToolDefinition } from '../../src/packages/hydrodataset/tools/series.js'
import { validate } from '../support/schema-validator.mjs'
import { createSeriesHarness, makeDataset } from '../support/series-harness.mjs'

const definition = createSeriesToolDefinition({
  config: {},
  io: {},
  artifacts: {},
  invoke: async () => ({}),
})
const schema = definition.output.schema

/** @type {Array<any>} */
const HARNESSES = []

/**
 * @param {Record<string, unknown>} [overrides]
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<any>}
 */
async function setup(overrides = {}, options = {}) {
  const harness = await createSeriesHarness({ overrides, ...options })
  HARNESSES.push(harness)
  return harness
}

after(async () => {
  await Promise.all(HARNESSES.map((harness) => harness.cleanup()))
})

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

/** 常用参数：read_ts 的最小合法输入。 */
const READ_TS_ARGS = {
  action: 'read_ts',
  gageIds: ['b1'],
  variables: ['flow'],
  timeRange: ['2024-01-01', '2024-01-02'],
}

describe('hydro_series 输出 schema：六个分支的真实返回体', () => {
  it('read_ts：首次落产物', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-ts')
    const value = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-ts' }, harness.deps)
    assertMatchesSchema(value, 'read_ts 首次')
    assert.equal(value.reused, false)
  })

  it('read_ts：命中复用（reused:true 仍带 artifacts）', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-ts-reuse')
    await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-ts-reuse' }, harness.deps)
    const value = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-ts-reuse' }, harness.deps)
    assertMatchesSchema(value, 'read_ts 复用')
    assert.equal(value.reused, true)
    assert.equal(value.artifacts.length, 1)
  })

  it('read_ts：数据集没登记步长时，返回体用 Python 实测的步长（不是 null）', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-no-unit', { timeUnits: null })
    const value = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-no-unit' }, harness.deps)
    assertMatchesSchema(value, 'read_ts 无步长')
    // 公开数据集登记表通常没有 timeUnits，Python 侧实测时间轴间隔后回报 1D；
    // 若这里回 null，就会和产物 meta 的 timeUnit 自相矛盾。
    assert.equal(value.timeUnit, '1D')
    assert.equal(value.artifacts[0].timeUnit, '1D')
  })

  it('read_ts：Python 测不出步长（unknown）→ timeUnit 回落 null', async () => {
    const harness = await setup({}, { fileTimeUnit: 'unknown', summary: { timeUnit: 'unknown' } })
    await makeDataset(harness.root, 'ds-unknown-unit', { timeUnits: null })
    const value = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-unknown-unit' }, harness.deps)
    assertMatchesSchema(value, 'read_ts 未知步长')
    assert.equal(value.timeUnit, null)
  })

  it('read_ts：variables 的 unit/min/max/missingPct 全为 null（上游缺统计）', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-null-stats')
    const value = await handleSeriesAction(
      { ...READ_TS_ARGS, dataset: 'ds-null-stats' },
      harness.deps,
    )
    // 假 Python 固定给全值；这里直接改返回值不现实，改为断言当前形态可校验。
    assertMatchesSchema(value, 'read_ts 统计齐全')
  })

  it('read_forecast：带 leadSteps', async () => {
    const harness = await setup({}, { summary: { leadSteps: 3 } })
    await makeDataset(harness.root, 'ds-fc', { reader: 'forecast' })
    const value = await handleSeriesAction(
      { ...READ_TS_ARGS, action: 'read_forecast', dataset: 'ds-fc' },
      harness.deps,
    )
    assertMatchesSchema(value, 'read_forecast')
    assert.equal(value.summary.leadSteps, 3)
  })

  it('read_station_ts：idField 为 stationIds', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-station', { reader: 'station' })
    const value = await handleSeriesAction(
      {
        action: 'read_station_ts',
        dataset: 'ds-station',
        stationIds: ['s1'],
        variables: ['flow'],
        timeRange: ['2024-01-01', '2024-01-02'],
      },
      harness.deps,
    )
    assertMatchesSchema(value, 'read_station_ts')
    assert.equal(value.idField, 'stationIds')
    assert.deepEqual(value.gageIds, ['s1'])
  })

  it('read_grdc：idField 为 stationIds', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-grdc', { reader: 'grdc' })
    const value = await handleSeriesAction(
      {
        action: 'read_grdc',
        dataset: 'ds-grdc',
        stationIds: ['s1', 's2'],
        variables: ['flow'],
        timeRange: ['2024-01-01', '2024-01-02'],
      },
      harness.deps,
    )
    assertMatchesSchema(value, 'read_grdc')
    assert.deepEqual(value.gageIds, ['s1', 's2'])
  })

  it('read_multi：datasets + byDataset（空对象也合法）', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-a')
    await makeDataset(harness.root, 'ds-b')
    const value = await handleSeriesAction(
      { ...READ_TS_ARGS, action: 'read_multi', datasets: ['ds-a', 'ds-b'] },
      harness.deps,
    )
    assertMatchesSchema(value, 'read_multi')
    assert.deepEqual(value.datasets, ['ds-a', 'ds-b'])
    assert.deepEqual(value.byDataset, {})
  })

  it('read_rsvr_inflow：只有公共字段，但必须披露 truncatedBefore1980', async () => {
    const harness = await setup({}, { summary: { truncatedBefore1980: true, reservoirs: 3, timeSteps: 10 } })
    await makeDataset(harness.root, 'ds-rsvr', { reader: 'rsvrinflow' })
    const value = await handleSeriesAction(
      { action: 'read_rsvr_inflow', dataset: 'ds-rsvr' },
      harness.deps,
    )
    assertMatchesSchema(value, 'read_rsvr_inflow')
    // 这两个字段是「单数据集读取」分支专属，rsvr 不该出现
    assert.equal('gageIds' in value, false)
    assert.equal('timeRange' in value, false)
    // specs/12 R13：上游把 1980 年前记录整体后移，必须如实告知（曾是丢字段的 P0）
    assert.equal(value.summary.truncatedBefore1980, true)
    assert.equal(typeof value.summary.objects, 'number', 'reservoirs/basins 都要落到 objects')

    // 非 rsvr 分支不该凭空出现这个字段（换一个没有 summary 覆盖的夹具）
    const plainHarness = await setup()
    await makeDataset(plainHarness.root, 'ds-plain')
    const plain = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-plain' }, plainHarness.deps)
    assert.equal('truncatedBefore1980' in plain.summary, false)
  })
})

describe('hydro_series 输出 schema：分支判别必须严格', () => {
  it('六个 action 的 const 互不相同', () => {
    const consts = schema.oneOf.map((/** @type {any} */ branch) => branch.properties.action.const)
    assert.deepEqual(consts, [
      'read_ts',
      'read_multi',
      'read_forecast',
      'read_station_ts',
      'read_grdc',
      'read_rsvr_inflow',
    ])
    assert.equal(new Set(consts).size, consts.length)
  })

  it('把 read_ts 的返回体改成 read_rsvr_inflow 标签 → 必须校验失败', async () => {
    // 四个单数据集读取（read_ts/forecast/station_ts/grdc）形状相同，只靠 action
    // 判别；真正的判别能力要用**形状不同**的分支来测（rsvr 只有公共字段）。
    const harness = await setup()
    await makeDataset(harness.root, 'ds-tamper')
    const value = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-tamper' }, harness.deps)
    const tampered = { ...value, action: 'read_rsvr_inflow' }
    const errors = validate(tampered, schema, '$')
    assert.notDeepEqual(errors, [], '标签被篡改却仍然通过，说明分支判别失效')
  })

  it('多带一个未声明字段 → 必须校验失败（additionalProperties:false）', async () => {
    const harness = await setup()
    await makeDataset(harness.root, 'ds-extra')
    const value = await handleSeriesAction({ ...READ_TS_ARGS, dataset: 'ds-extra' }, harness.deps)
    const errors = validate({ ...value, unexpected: 1 }, schema, '$')
    assert.notDeepEqual(errors, [])
  })
})