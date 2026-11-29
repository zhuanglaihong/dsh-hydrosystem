// @ts-check
/**
 * `hydro_convert` 的真实场景健壮性测试 —— specs/09（TC-P4-16 / 17）。
 *
 * 只看"脏但合法"的输入：同单位换算（应恒等）、同族绝对深度、面积为 0/负、
 * 面积与序列不等长、单元素序列、全 0 序列（往返自检的除零风险）。
 *
 * 全部真跑 `python/convert.py`（生产 venv：需要 hydroutils 的换算函数），
 * 因此断言的是真实换算因子与真实错误码，不是纯逻辑层的假实现。
 *
 * 临时文件全部在 `test/robustness-p4/.tmp/`，本文件结束时递归删除。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import {
  VENV_PYTHON,
  VENV_PYTHON_OK,
  cleanupTmp,
  expectFailure,
  expectOk,
  freshDir,
  prepareTmp,
  runScript,
  writeText,
} from './helpers.mjs'

const SKIP_NO_VENV = '缺少生产 venv（需真机验证，跳过）'

before(prepareTmp)
after(cleanupTmp)

/**
 * 跑一次 `convert.py`。
 * @param {string} base
 * @param {Record<string, any>} params
 */
async function runConvert(base, params) {
  return runScript('convert.py', {
    params: { workspaceRoot: base, ...params },
    artifactDir: join(base, 'staging'),
  }, { python: VENV_PYTHON })
}

/** 浮点近似断言。 */
function assertClose(actual, expected, message, tolerance = 1e-9) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tolerance,
    `${message}：期望 ≈ ${expected}，实际 ${actual}`,
  )
}

/* ================================================================== *
 * C16. 同单位 / 同族 / 面积边界
 * ================================================================== */

test('TC-P4-16a 体积流量同单位换算（m^3/s → m^3/s）：恒等，factor=1', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v16a')
  const data = expectOk(await runConvert(base, {
    input: { inline: [1.5, 2.5], unit: 'm^3/s' },
    targetUnit: 'm^3/s',
  }))
  assert.equal(data.factor, 1, '同单位换算的因子必须是 1')
  assert.deepEqual(data.converted[0].inline, [1.5, 2.5], '数值必须原样返回')
  assert.equal(data.sourceUnit, 'm^3/s')
  assert.equal(data.targetUnit, 'm^3/s')
})

test('TC-P4-16b [RED] 绝对深度恒等换算（mm → mm）：不得报"无法把 mm 换算成 mm"', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v16b')
  const result = await runConvert(base, {
    input: { inline: [1, 2], unit: 'mm' },
    targetUnit: 'mm',
  })

  if (result.envelope?.ok !== true) {
    assert.fail(
      '把 mm 换算成 mm 必须成功（恒等，factor=1）；'
        + `实际 ${result.envelope?.error?.code}: ${result.envelope?.error?.message}。`
        + '根因：_expand_units 认为 depth→depth 不需要步长，于是直接把 mm/mm 交给上游 '
        + 'streamflow_unit_conv，而上游对绝对深度不做任何换算（连恒等都抛 ValueError）。',
    )
  }
  const data = result.envelope.data
  assert.equal(data.factor, 1)
  assert.deepEqual(data.converted[0].inline, [1, 2])
})

test('TC-P4-16c [RED] 同族绝对深度互换（mm ↔ in）：specs/09 R5 承诺不需要面积与步长', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v16c')

  // in → mm 是最常见的真实需求（USGS 资料是英寸，国内/Europe 用毫米）。
  const toMm = await runConvert(base, {
    input: { inline: [1, 2], unit: 'in' },
    targetUnit: 'mm',
  })
  assert.equal(
    toMm.envelope?.ok,
    true,
    'in→mm 属于同一量纲（绝对深度）内的换算，R5 明确"不需要面积与步长"；'
      + `实际 ${toMm.envelope?.error?.code}: ${toMm.envelope?.error?.message}`,
  )
  assertClose(toMm.envelope.data.converted[0].inline[0], 25.4, '1 in = 25.4 mm')

  const toIn = await runConvert(base, {
    input: { inline: [25.4, 50.8], unit: 'mm' },
    targetUnit: 'in',
  })
  assert.equal(toIn.envelope?.ok, true, `mm→in 同样必须成功，实际：${JSON.stringify(toIn.envelope)?.slice(0, 300)}`)
  assertClose(toIn.envelope.data.converted[0].inline[0], 1, '25.4 mm = 1 in')
})

test('TC-P4-16d 面积序列含 0 / 负数：INVALID_INPUT，点名字段且不静默降级', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v16d')
  const areaCsv = await writeText(base, 'area-bad.csv', 'area\n0\n-5\n')
  const error = expectFailure(await runConvert(base, {
    input: { inline: [1, 2], unit: 'm^3/s' },
    targetUnit: 'mm/d',
    area: { path: areaCsv, column: 'area' },
  }), 'INVALID_INPUT')

  assert.equal(error.details.field, 'area', 'details 必须定位到 area')
  assert.match(error.message, /> 0|正的/, 'message 必须说明面积必须为正')
})

test('TC-P4-16e 面积序列长度与输入不符：INVALID_INPUT，给出两侧样本数（不取均值）', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v16e')
  const areaCsv = await writeText(base, 'area-3.csv', 'area\n1\n2\n3\n')
  const error = expectFailure(await runConvert(base, {
    input: { inline: [1, 2], unit: 'm^3/s' },
    targetUnit: 'mm/d',
    area: { path: areaCsv, column: 'area' },
  }), 'INVALID_INPUT')

  assert.equal(error.details.areaSamples, 3, 'details.areaSamples 必须是面积的行数')
  assert.equal(error.details.inputSamples, 2, 'details.inputSamples 必须是输入行数')
  assert.match(error.message, /不匹配/)
  assert.match(String(error.details.hint), /不.*均值|不做均值/, 'hint 必须说明不会用均值静默降级')
})

/* ================================================================== *
 * C17. 往返自检的容忍度
 * ================================================================== */

test('TC-P4-17a 只有 1 个元素的序列（跨量纲）：正常换算，往返自检不崩', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v17a')
  const data = expectOk(await runConvert(base, {
    input: { inline: [0.5], unit: 'm^3/s' },
    targetUnit: 'mm/d',
    area: 1000,
  }))
  const item = data.converted[0]
  assert.equal(item.samples, 1)
  assert.equal(item.inline.length, 1, '单元素序列也要回 inline（长度 ≥1 即可）')
  assertClose(item.inline[0], 0.0432, '0.5 m^3/s × 0.0864 = 0.0432 mm/d')
  assertClose(data.factor, 0.0864, 'factor = conv(1.0)')
})

test('TC-P4-17b 全 0 序列（跨量纲）：往返自检的分母保护生效，不得除零', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v17b')
  const result = await runConvert(base, {
    input: { inline: [0, 0, 0], unit: 'm^3/s' },
    targetUnit: 'mm/d',
    area: 1000,
  })

  assert.equal(
    result.envelope?.ok,
    true,
    `全 0 是合法数据（不是缺测）：往返自检的分母 max(|orig|,|back|,1e-30) 必须挡住除零；`
      + `实际 ${result.envelope?.error?.code}: ${result.envelope?.error?.message}`,
  )
  const data = result.envelope.data
  const item = data.converted[0]
  assert.deepEqual(item.inline, [0, 0, 0])
  assert.equal(item.min, 0)
  assert.equal(item.max, 0)
  assert.equal(item.mean, 0)
  assert.equal(item.nMissing, 0, '0 不是缺测（只有 NaN/inf/空值才是）')
})

test('TC-P4-17c 单元素 + 全 0 同时出现（最脆的往返自检组合）：仍能给出 factor', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_VENV)
  const base = await freshDir('v17c')
  const data = expectOk(await runConvert(base, {
    input: { inline: [0], unit: 'm^3/s' },
    targetUnit: 'mm/d',
    area: 1000,
  }))
  assert.equal(data.converted[0].samples, 1)
  assert.deepEqual(data.converted[0].inline, [0])
  assertClose(data.factor, 0.0864, 'factor 与数据是否为 0 无关')
})