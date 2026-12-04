// @ts-check
/**
 * artifacts/classes.js 单元测试 —— specs/03 §2.8 产物类注册表。
 *
 * 纯数据 + 纯查询，无 I/O。
 *
 * 为什么单独立文件：产物类策略是"丢了要不要重跑昂贵计算"的唯一裁决点
 * （`ttlDays: null` = 永不自动删）。它一旦与配置项、spec、代码三处不同步，
 * 清理就会静默删掉用户成果，因此需要独立守护。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ARTIFACT_CLASSES, classPolicy } from '../../src/artifacts/classes.js'

test('TC-03-23 已注册产物类齐全（新增产物必须在这里显式登记，否则清理与镜像会静默失效）', () => {
  assert.deepEqual(Object.keys(ARTIFACT_CLASSES).sort(), [
    'calibration',
    'convert',
    'diagnose',
    'plot',
    'qc',
    'series',
    'simulation',
  ])
})

test('TC-03-23e 率定结果永不自动删除，模拟序列 30 天', () => {
  assert.equal(classPolicy('calibration').ttlDays, null, '一次率定可能几小时，删掉就是删用户工作')
  assert.equal(classPolicy('calibration').mirror, false)
  assert.equal(classPolicy('simulation').ttlDays, 30)
})

test('TC-03-23b series 类策略：不镜像、30 天、同 key 保留 5 份', () => {
  assert.deepEqual({ ...classPolicy('series') }, { mirror: false, ttlDays: 30, keepPerKey: 5 })
})

test('TC-03-23c 只有图类镜像到工作区（时序大文件不污染用户仓库）', () => {
  for (const [name, policy] of Object.entries(ARTIFACT_CLASSES)) {
    assert.equal(policy.mirror, name === 'plot', `${name}.mirror 与预期不符`)
  }
})

test('TC-03-23d 每个类都必须显式声明 ttlDays 与 keepPerKey，且值合法', () => {
  for (const [name, policy] of Object.entries(ARTIFACT_CLASSES)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(policy, 'ttlDays'),
      `${name} 必须显式声明 ttlDays（null 表示永不删，不能靠省略语义）`,
    )
    assert.ok(policy.ttlDays === null || (Number.isInteger(policy.ttlDays) && policy.ttlDays >= 0), `${name}.ttlDays 非法`)
    assert.ok(Number.isInteger(policy.keepPerKey) && policy.keepPerKey >= 1, `${name}.keepPerKey 必须是正整数`)
  }
})

test('TC-03-23e 未知类抛错且 message 列出全部已知类', () => {
  assert.throws(
    () => classPolicy('calibrate'),
    (error) => {
      assert.match(String(error.message), /未注册的产物类/)
      for (const name of Object.keys(ARTIFACT_CLASSES)) assert.match(String(error.message), new RegExp(name))
      return true
    },
  )
})
