// @ts-check
/**
 * TC-19-*：率定向导的 Host 纯函数（时间窗派生 / 校验 / 预算预估 / 模型目录）。
 *
 * 这些函数的「正确」标准有两条硬约束：
 * 1. 时间窗**只能**从登记表的真实 timeRange 派生——自制数据集只有 2015–2020 时，
 *    硬编码 1980–2000 会读到空窗（真机踩过）；
 * 2. 预算数字必须与 Python `_plan_algorithm` 同源（fast/precise 的 loops × R 与
 *    clamp），否则面板的「预计」和实际跑的对不上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_WARMUP_DAYS,
  MIN_TEST_DAYS,
  MIN_TRAIN_DAYS,
  derivePeriods,
  estimateBudget,
  modelCatalog,
  validatePeriods,
} from '../../src/panel/calibration-plan.js'

test('TC-19-01 派生时间窗：70/30 切，两段都满足天数下限、且不重叠', () => {
  const result = derivePeriods({ start: '1980-01-01', end: '2010-12-31' })
  assert.equal(result.ok, true)
  if (result.ok !== true) return
  const trainDays = (Date.parse(`${result.trainPeriod[1]}T00:00:00Z`) - Date.parse(`${result.trainPeriod[0]}T00:00:00Z`)) / 86_400_000 + 1
  const testDays = (Date.parse(`${result.testPeriod[1]}T00:00:00Z`) - Date.parse(`${result.testPeriod[0]}T00:00:00Z`)) / 86_400_000 + 1
  assert.equal(trainDays >= MIN_TRAIN_DAYS, true, `训练期 ${trainDays} 天应 ≥ ${MIN_TRAIN_DAYS}`)
  assert.equal(testDays >= MIN_TEST_DAYS, true, `验证期 ${testDays} 天应 ≥ ${MIN_TEST_DAYS}`)
  assert.equal(result.testPeriod[0] > result.trainPeriod[1], true, '验证期必须晚于训练期（不重叠）')
  // 训练期前面必须留出预热量：真机踩过，从数据第一天开跑会立刻报
  // 「训练期之前只有 0 天可用于预热（至少要 30 天）」。
  assert.equal(result.trainPeriod[0], '1980-12-31', '要从数据开头留出 365 天预热')
  assert.equal(result.warmupDays, DEFAULT_WARMUP_DAYS)
  assert.equal(result.testPeriod[1], '2010-12-31', '验证期必须一直用到数据的最后一天')
  assert.deepEqual(validatePeriods(result.trainPeriod, result.testPeriod), { ok: true })
})

test('TC-19-02 派生时间窗：跨度不足时如实拒绝，绝不给一个会读空的默认窗', () => {
  const short = derivePeriods({ start: '2015-01-01', end: '2015-06-30' })
  assert.equal(short.ok, false)
  if (short.ok === false) assert.match(short.reason, /181 天/)
  if (short.ok === false) assert.match(short.reason, /预热 365 天/, '要说清是预热吃掉了可用跨度')

  const missing = derivePeriods(null)
  assert.equal(missing.ok, false)
  if (missing.ok === false) assert.match(missing.reason, /时间范围/)
})

test('TC-19-03 派生时间窗：刚好够的边界也切得出来（预热 365 + 训练 365 + 验证 30 天）', () => {
  // 2015-01-01 起 365 天预热 → 2016-01-01 才有训练期；可用 395 天 = 训练 365 + 验证 30。
  const just = derivePeriods({ start: '2015-01-01', end: '2017-01-29' })
  assert.equal(just.ok, true, '预热 + 365 + 30 天必须能切出来')
  if (just.ok === true) {
    assert.equal(just.trainPeriod[0], '2016-01-01')
    assert.equal(just.usableDays, 395)
  }
  // 少一天就不行：说不清为什么，用户会以为是 bug。
  const tight = derivePeriods({ start: '2015-01-01', end: '2017-01-28' })
  assert.equal(tight.ok, false)
})

test('TC-19-03b 预热量可由调用方改（用户把 warmupLength 填小了，时间窗就该往前挪）', () => {
  const result = derivePeriods({ start: '2015-01-01', end: '2016-12-30' }, { warmupDays: 30 })
  assert.equal(result.ok, true)
  if (result.ok === true) {
    assert.equal(result.trainPeriod[0], '2015-01-31')
    assert.equal(result.warmupDays, 30)
  }
})

test('TC-19-04 区间校验：训练期/验证期天数与先后顺序，错误文案说人话', () => {
  assert.deepEqual(validatePeriods(['2000-01-01', '2005-12-31'], ['2006-01-01', '2010-12-31']), { ok: true })

  const shortTrain = validatePeriods(['2000-01-01', '2000-12-01'], ['2006-01-01', '2010-12-31'])
  assert.equal(shortTrain.ok, false)
  if (shortTrain.ok === false) assert.match(shortTrain.message, /训练期只有 \d+ 天/)

  const shortTest = validatePeriods(['2000-01-01', '2005-12-31'], ['2006-01-01', '2006-01-10'])
  assert.equal(shortTest.ok, false)
  if (shortTest.ok === false) assert.match(shortTest.message, /验证期只有 \d+ 天/)

  const overlap = validatePeriods(['2000-01-01', '2008-12-31'], ['2006-01-01', '2010-12-31'])
  assert.equal(overlap.ok, false)
  if (overlap.ok === false) assert.match(overlap.message, /重叠/)

  const badDate = validatePeriods(['2000-02-31', '2005-12-31'], ['2006-01-01', '2010-12-31'])
  assert.equal(badDate.ok, false)
  if (badDate.ok === false) assert.match(badDate.message, /YYYY-MM-DD/)

  const reversed = validatePeriods(['2005-12-31', '2000-01-01'], ['2006-01-01', '2010-12-31'])
  assert.equal(reversed.ok, false)
})

test('TC-19-05 预算预估与 Python 同源：gr4j fast=1800、xaj fast=6200、xaj precise=24800', () => {
  assert.deepEqual(estimateBudget('gr4j', 'fast'), { plannedEvaluations: 1800, perLoop: 36, loops: 50, ngs: 4 })
  assert.equal(estimateBudget('xaj', 'fast')?.plannedEvaluations, 6200)
  assert.equal(estimateBudget('xaj', 'precise')?.plannedEvaluations, 24800)
  // gr1a 只有 1 个参数 → 每轮 R=(2*1+1)*2=6，被 min_evals=1000 抬起来
  assert.equal(estimateBudget('gr1a', 'fast')?.plannedEvaluations, 1000)
  assert.equal(estimateBudget('gr4j', 'custom')?.plannedEvaluations, 0, 'custom 档不预估')
  assert.equal(estimateBudget('semi_xaj', 'fast'), null, '不可率定模型返回 null')
})

test('TC-19-06 模型目录：可率定的排前面（gr4j 快速上手、xaj 中文常用），不可率定的只给文字', () => {
  const catalog = modelCatalog()
  assert.equal(catalog.models.length, 10)
  assert.equal(catalog.models[0].id, 'gr4j')
  assert.equal(catalog.models[0].badge, '快速上手')
  assert.equal(catalog.models[1].id, 'xaj')
  assert.equal(catalog.models[1].badge, '中文流域常用')
  assert.equal(catalog.excluded.length, 4)
  assert.deepEqual(catalog.excluded.map((item) => item.id).sort(), ['categorized_unit_hydrograph', 'semi_xaj', 'unit_hydrograph', 'xaj_slw'])
  assert.equal(catalog.algorithms.length, 3)
  assert.equal(catalog.losses.length, 6)
  assert.deepEqual(catalog.presets.map((item) => item.id), ['fast', 'precise'])
})