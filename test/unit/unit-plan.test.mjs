/**
 * `unit-plan.js`：同一次调用内的单位规划（方案 A）。
 *
 * 覆盖：量纲判定、族内系数、跨族拒绝、未知写法、目标单位选择。
 * 这些数值直接决定"图上的线和指标"对不对，所以逐个用可手算的锚点钉住。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CANONICAL_UNITS,
  conversionFactor,
  planUnitConversion,
  unitFamilyOf,
} from '../../src/packages/hydroutils/tools/unit-plan.js'

test('TC-15-01 量纲判定：体积流量 / 深度速率 / 绝对深度', () => {
  for (const unit of ['m^3/s', 'm3/s', 'cms', 'l/s', 'ft^3/s', 'cfs', 'gal/s']) {
    assert.equal(unitFamilyOf(unit), 'volume', unit)
  }
  for (const unit of ['mm/d', 'mm/h', 'mm/day', 'mm/3h', 'in/d', 'cm/day', 'm/day', 'mmd-1', 'mmh-1']) {
    assert.equal(unitFamilyOf(unit), 'depth_rate', unit)
  }
  for (const unit of ['mm', 'cm', 'm', 'in', 'inches']) {
    assert.equal(unitFamilyOf(unit), 'depth', unit)
  }
  assert.equal(unitFamilyOf('inhabitants'), undefined)
  assert.equal(unitFamilyOf(''), undefined)
})

test('TC-15-02 族内换算系数用可手算的锚点', () => {
  // 深度速率 → mm/d
  assert.equal(conversionFactor('mm/h', 'mm/d'), 24)
  assert.equal(conversionFactor('mm/d', 'mm/h'), 1 / 24)
  assert.equal(conversionFactor('mm/3h', 'mm/d'), 8)
  assert.equal(conversionFactor('in/d', 'mm/d'), 25.4)
  assert.equal(conversionFactor('mm', 'in'), 1 / 25.4)
  assert.equal(conversionFactor('cm/d', 'mm/d'), 10)
  // 体积流量 → m^3/s
  assert.equal(conversionFactor('l/s', 'm^3/s'), 0.001)
  assert.equal(conversionFactor('cfs', 'm^3/s'), 0.028316846592)
  // 跨族 / 未收录
  assert.equal(conversionFactor('mm/d', 'm^3/s'), undefined)
  assert.equal(conversionFactor('inhabitants', 'mm/d'), undefined)
})

test('TC-15-03 目标单位 = 第一条显式声明的原生单位（不擅自归一）', () => {
  // 第一条声明的是 l/s，就画 l/s：不因为"m^3/s 更常见"就改用户的单位。
  const plan = planUnitConversion(['l/s', 'm^3/s'])
  assert.equal(plan.targetUnit, 'l/s')
  assert.equal(plan.scaleOf('l/s'), 1)
  assert.equal(plan.scaleOf('m^3/s'), 1000, '1 m^3/s = 1000 l/s')

  const reverse = planUnitConversion(['ft^3/s', 'l/s'])
  assert.equal(reverse.targetUnit, 'ft^3/s')
  assert.ok(Math.abs(reverse.scaleOf('l/s') - 0.001 / 0.028316846592) < 1e-12)
})

test('TC-15-04 未声明单位 → targetUnit 为空、所有系数为 1（不阻断）', () => {
  const plan = planUnitConversion([undefined, null, '   '])
  assert.equal(plan.targetUnit, null)
  assert.deepEqual(plan.unknown, [])
  assert.equal(plan.scaleOf(undefined), 1)
  assert.equal(plan.scaleOf('mm/h'), 1)
  assert.deepEqual(plan.warnings, [])
})

test('TC-15-05 跨族必须拒绝，并在 details 里给出两条出路', () => {
  assert.throws(
    () => planUnitConversion(['m^3/s', 'mm/d'], { labelFor: (i) => (i === 0 ? 'observed' : 'simulated') }),
    (error) => {
      assert.equal(error.name, 'UnitFamilyMismatch')
      assert.match(error.message, /hydro_convert/)
      assert.match(error.message, /observed：m\^3\/s/)
      assert.match(error.message, /simulated：mm\/d/)
      assert.deepEqual(error.details.families.sort(), ['depth_rate', 'volume'])
      assert.match(error.details.hint, /换算/)
      return true
    },
  )
})

test('TC-15-06 未收录写法进 unknown，不影响已知单位的换算', () => {
  const plan = planUnitConversion(['inhabitants', 'mm/h', 'mm/d'])
  assert.deepEqual(plan.unknown, ['inhabitants'])
  // unknown 不计入已知单位，目标单位仍是第一条**已知**单位（这里是 mm/h）
  assert.equal(plan.targetUnit, 'mm/h')
  assert.equal(plan.scaleOf('mm/h'), 1)
  assert.equal(plan.scaleOf('mm/d'), 1 / 24)
  assert.equal(plan.scaleOf('inhabitants'), 1, '未知写法绝不猜系数')
})

test('TC-15-07 规范单位表与族基准一致', () => {
  assert.deepEqual(CANONICAL_UNITS, { volume: 'm^3/s', depth_rate: 'mm/d', depth: 'mm' })
  assert.equal(conversionFactor(CANONICAL_UNITS.volume, 'm^3/s'), 1)
  assert.equal(conversionFactor(CANONICAL_UNITS.depth_rate, 'mm/d'), 1)
  assert.equal(conversionFactor(CANONICAL_UNITS.depth, 'mm'), 1)
})

test('TC-15-08 大小写与空白不影响判定（MM/D ≡ mm/d）', () => {
  const plan = planUnitConversion(['MM/D', 'mm/h'])
  assert.equal(plan.targetUnit, 'mm/d')
  assert.equal(plan.scaleOf('mm/h'), 24)
})