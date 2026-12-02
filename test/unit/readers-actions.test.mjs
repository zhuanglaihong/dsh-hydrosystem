// @ts-check
/**
 * readers.js 的 action 能力表（specs/11 §2.4a 的延伸）。
 *
 * 为什么需要：模型只能靠 `hydro_dataset status` 的 `supportedActions` 知道
 * "这个数据集能干什么"。表要是错了，插件会推荐一个必然失败的 action，用户
 * 得靠报错反推——这正是用户要求消灭的"试错"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ALL_READERS,
  PUBLIC_READERS,
  SELFMADE_READERS,
  actionsForReader,
  kindForReader,
} from '../../src/data/readers.js'

test('每个已知 reader 都必须给出 catalog / series 两个数组', () => {
  for (const reader of ALL_READERS) {
    const actions = actionsForReader(reader)
    assert.ok(Array.isArray(actions.catalog), `${reader}.catalog 必须是数组`)
    assert.ok(Array.isArray(actions.series), `${reader}.series 必须是数组`)
    // 至少能读点什么，否则这个 reader 在插件里毫无用处
    assert.ok(
      actions.catalog.length + actions.series.length > 0,
      `${reader} 既不能 catalog 也不能 series，说明能力表漏了`,
    )
  }
})

test('未知 reader 返回空能力（不猜、不抛错）', () => {
  assert.deepEqual(actionsForReader('nope'), { catalog: [], series: [] })
  assert.deepEqual(actionsForReader(undefined), { catalog: [], series: [] })
})

test('公开数据集：camels_us 能取元数据也能读时序', () => {
  const actions = actionsForReader('camels_us')
  assert.deepEqual(actions.catalog, ['object_ids', 'attributes', 'area', 'mean_prcp'])
  assert.deepEqual(actions.series, ['read_ts', 'read_multi'])
  assert.equal(kindForReader('camels_us'), 'public')
})

test('station 有 station_info，但 read_ts 会走错维度（只能用 read_station_ts）', () => {
  const actions = actionsForReader('station')
  assert.ok(actions.catalog.includes('station_info'))
  assert.deepEqual(actions.series, ['read_station_ts'])
})

test('tghydro 有河网拓扑，时序走通用读法', () => {
  const actions = actionsForReader('tghydro')
  assert.ok(actions.catalog.includes('tg_info'))
  assert.deepEqual(actions.series, ['read_ts', 'read_multi'])
})

test('grdc / crd / rsvrinflow 没有 read_object_ids，不许推荐 catalog', () => {
  for (const reader of ['grdc', 'rsvrinflow']) {
    assert.deepEqual(actionsForReader(reader).catalog, [], `${reader} 不该有 catalog 动作`)
  }
  // crd 的元数据不来自 read_object_ids，只有专属的 crd_info 一条。
  assert.deepEqual(actionsForReader('crd').catalog, ['crd_info'])
  assert.deepEqual(actionsForReader('grdc').series, ['read_grdc'])
  assert.deepEqual(actionsForReader('crd').series, [])
  assert.deepEqual(actionsForReader('rsvrinflow').series, ['read_rsvr_inflow'])
})

test('forecast 只能用专属读法（它的维度是 lead_step）', () => {
  assert.deepEqual(actionsForReader('forecast').series, ['read_forecast'])
})

test('动作名必须落在真实 action 清单里（防止手滑拼错）', () => {
  const catalogActions = new Set([
    'object_ids',
    'attributes',
    'area',
    'mean_prcp',
    'station_info',
    'tg_info',
    'crd_info',
  ])
  const seriesActions = new Set([
    'read_ts',
    'read_multi',
    'read_forecast',
    'read_station_ts',
    'read_grdc',
    'read_rsvr_inflow',
  ])
  for (const reader of ALL_READERS) {
    const actions = actionsForReader(reader)
    for (const action of actions.catalog) {
      assert.ok(catalogActions.has(action), `${reader} 的 catalog 动作 ${action} 不存在`)
    }
    for (const action of actions.series) {
      assert.ok(seriesActions.has(action), `${reader} 的 series 动作 ${action} 不存在`)
    }
  }
})

test('两个别名表不重叠（重叠会让 kind 判定摇摆）', () => {
  const overlap = PUBLIC_READERS.filter((reader) => SELFMADE_READERS.includes(reader))
  assert.deepEqual(overlap, [])
})
