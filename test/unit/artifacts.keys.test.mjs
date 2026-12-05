// @ts-check
/**
 * artifacts/keys.js 单元测试 —— specs/03 的 TC-03-01 … TC-03-07。
 *
 * 零 npm 依赖：keys.js 是纯逻辑 + 注入 io，本文件用手写假 io 覆盖文件指纹分支。
 */

import { test } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'

import { computeContentKey, fingerprintFile, normalizeParams } from '../../src/artifacts/keys.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const ENV = { hydroutils: '0.2.0', plugin: '0.1.0', python: '3.12.12' }

/** 一条输入指纹（形状见 keys.js 的 InputFingerprint）。 */
const INPUT = { path: '/ws/demo/001.csv', column: 'q', bytes: 1234, mtime: '2026-01-01T00:00:00.000Z' }

/**
 * 构造 content-key 输入。
 * @param {Record<string, unknown>} [overrides]
 * @returns {any}
 */
function keyInput(overrides = {}) {
  return {
    toolName: 'hydro_plot',
    toolVersion: '0.1.0',
    kind: 'timeseries',
    params: { kind: 'timeseries', dpi: 150, format: 'png', layout: 'auto' },
    inputs: [INPUT],
    env: ENV,
    ...overrides,
  }
}

/** 匹配 `sha256:<64 hex>`。 */
const SHA256_KEY = /^sha256:[0-9a-f]{64}$/

/**
 * 假 io：`/a.csv` 可读（UTF-8 文本），其余抛 ENOENT。
 * @param {{ bytes?: string, mtimeMs?: number }} [options]
 * @returns {any}
 */
function fakeIo({ text = 'date,q\n2020-01-01,1\n', mtimeMs = Date.parse('2026-01-01T00:00:00Z') } = {}) {
  return {
    fs: {
      /**
       * @param {string} path
       * @returns {Promise<any>}
       */
      async stat(path) {
        if (path !== '/a.csv') throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        return { size: Buffer.byteLength(text, 'utf8'), mtimeMs, isFile: true, isDirectory: false }
      },
      /** @param {string} path */
      async readFile(path) {
        if (path !== '/a.csv') throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        return text
      },
    },
    now: () => mtimeMs,
  }
}

/* ------------------------------------------------------------------ *
 * TC-03-01 … 06：content-key
 * ------------------------------------------------------------------ */

test('TC-03-01 同一语义输入两次计算得到同一个 sha256 键', () => {
  const first = computeContentKey(keyInput())
  const second = computeContentKey(keyInput())
  assert.match(first, SHA256_KEY)
  assert.equal(first, second)
})

test('TC-03-01b 参数键序不同不改变 key（归一化后排序）', () => {
  const left = computeContentKey(keyInput({ params: { dpi: 150, format: 'png', layout: 'auto', kind: 'timeseries' } }))
  const right = computeContentKey(keyInput({ params: { kind: 'timeseries', layout: 'auto', format: 'png', dpi: 150 } }))
  assert.equal(left, right)
})

test('TC-03-02 input 顺序颠倒不改变 key；数组参数换序会改变 key', () => {
  const other = { path: '/ws/demo/002.csv', column: 'q', bytes: 9, mtime: '2026-01-02T00:00:00.000Z' }
  const forward = computeContentKey(keyInput({ inputs: [INPUT, other] }))
  const backward = computeContentKey(keyInput({ inputs: [other, INPUT] }))
  assert.equal(forward, backward, '输入指纹必须排序后参与哈希')

  const ordered = computeContentKey(keyInput({ params: { kind: 'timeseries', seriesIds: ['a', 'b'] } }))
  const reversed = computeContentKey(keyInput({ params: { kind: 'timeseries', seriesIds: ['b', 'a'] } }))
  assert.notEqual(ordered, reversed, '数组保序：顺序是语义的一部分')
})

test('TC-03-03 normalizeParams 剔除控制字段与 dataset', () => {
  const normalized = normalizeParams(
    {
      kind: 'timeseries',
      dpi: 150,
      reuse: true,
      force: false,
      signal: 'abort',
      dryRun: true,
      dataset: 'demo',
    },
    'timeseries',
  )
  assert.deepEqual(normalized, { dpi: 150, kind: 'timeseries' })
  assert.ok(!('reuse' in normalized))
  assert.ok(!('force' in normalized))
  assert.ok(!('signal' in normalized))
  assert.ok(!('dryRun' in normalized))
  assert.ok(!('dataset' in normalized))
})

test('TC-03-04 plot 类不剔除任何视觉参数：title/xlabel/ylabel/legend 全进 key', () => {
  const normalized = normalizeParams(
    {
      kind: 'timeseries',
      title: '径流过程',
      xlabel: '时间',
      ylabel: '流量',
      legend: false,
      dpi: 200,
      format: 'svg',
      layout: 'overlay',
      separate: true,
    },
    'timeseries',
  )
  assert.deepEqual(normalized, {
    dpi: 200,
    format: 'svg',
    kind: 'timeseries',
    layout: 'overlay',
    legend: false,
    separate: true,
    title: '径流过程',
    xlabel: '时间',
    ylabel: '流量',
  })
})

test('TC-03-04c legend / series[].label / series[].style / basinId 都会换 key', () => {
  const base = keyInput()
  const withLegend = computeContentKey({ ...base, params: { ...base.params, legend: false } })
  assert.notEqual(computeContentKey(base), withLegend, '关掉图例是另一张图，必须换 key')

  const labels = computeContentKey({
    ...base,
    params: { ...base.params, series: [{ label: '实测' }, { label: '模拟' }] },
  })
  const swapped = computeContentKey({
    ...base,
    params: { ...base.params, series: [{ label: '模拟' }, { label: '实测' }] },
  })
  assert.notEqual(labels, swapped, '换图例名必须换 key')

  const solid = computeContentKey({ ...base, params: { ...base.params, series: [{ style: '-' }] } })
  const dashed = computeContentKey({ ...base, params: { ...base.params, series: [{ style: '--' }] } })
  assert.notEqual(solid, dashed, '换线型必须换 key')

  const basinA = computeContentKey({ ...base, params: { ...base.params, series: [{ basinId: '001' }] } })
  const basinB = computeContentKey({ ...base, params: { ...base.params, series: [{ basinId: '002' }] } })
  assert.notEqual(basinA, basinB, '换流域（默认图例名）必须换 key')

  // title 也改像素：只换标题必须换 key（P0-c，旧实现把它当纯表现字段剔除，
  // 结果新标题被静默吞掉）。
  assert.deepEqual(
    normalizeParams({ title: 'A', kind: 'timeseries' }, 'timeseries'),
    { kind: 'timeseries', title: 'A' },
  )
  assert.notEqual(
    computeContentKey({ ...base, params: normalizeParams({ title: 'A', kind: 'timeseries' }, 'timeseries') }),
    computeContentKey({ ...base, params: normalizeParams({ title: 'B', kind: 'timeseries' }, 'timeseries') }),
    '只改 title 必须换 key',
  )
})

test('TC-03-04d 只改 title / xlabel / ylabel 都会换 key（不存在纯表现字段）', () => {
  const base = keyInput()
  const baseline = computeContentKey(base)
  for (const field of ['title', 'xlabel', 'ylabel']) {
    const changed = computeContentKey({
      ...base,
      params: { ...base.params, [field]: '改过的值' },
    })
    assert.notEqual(changed, baseline, `只改 ${field} 必须换 key`)
  }
})

test('TC-03-04b 非 plot 类只剔除控制字段（表现性字段表按类生效）', () => {
  const normalized = normalizeParams({ targetUnit: 'mm/d', title: '保留', reuse: true }, 'series')
  assert.deepEqual(normalized, { targetUnit: 'mm/d', title: '保留' })
})

test('TC-03-05 参数含 NaN / Infinity 抛 INVALID_INPUT', () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => normalizeParams({ kind: 'timeseries', dpi: value }, 'timeseries'),
      (error) => {
        assert.ok(error instanceof HydroToolError)
        assert.equal(error.code, 'INVALID_INPUT')
        assert.match(error.message, /dpi/)
        return true
      },
    )
  }
})

test('TC-03-05b 数值归一：-0 → 0，undefined 视为缺省，null 保留', () => {
  assert.deepEqual(normalizeParams({ a: -0, b: undefined, c: null }, 'x'), { a: 0, c: null })
})

test('TC-03-06 环境指纹或工具名变化都会换 key', () => {
  const base = computeContentKey(keyInput())
  const envChanged = computeContentKey(keyInput({ env: { ...ENV, hydroutils: '0.3.0' } }))
  const toolChanged = computeContentKey(keyInput({ toolName: 'hydro_convert' }))
  assert.notEqual(base, envChanged)
  assert.notEqual(base, toolChanged)
})

test('TC-03-06b 空 inputs（纯参数产物）也能算 key', () => {
  const key = computeContentKey(keyInput({ inputs: [] }))
  assert.match(key, SHA256_KEY)
})

/* ------------------------------------------------------------------ *
 * TC-03-07：文件指纹
 * ------------------------------------------------------------------ */

test('TC-03-07 mtime-size 策略只含 bytes + mtime', async () => {
  const io = fakeIo()
  const fingerprint = await fingerprintFile('/a.csv', 'mtime-size', io)
  expectPath(fingerprint.path, '/a.csv')
  assert.equal(fingerprint.bytes, 20)
  assert.equal(fingerprint.mtime, '2026-01-01T00:00:00.000Z')
  assert.equal(fingerprint.sha256, undefined)
})

test('TC-03-07b sha256 策略含内容哈希，内容变则哈希变', async () => {
  const one = await fingerprintFile('/a.csv', 'sha256', fakeIo())
  assert.match(String(one.sha256), /^[0-9a-f]{64}$/)
  assert.equal(one.mtime, undefined)

  const other = await fingerprintFile('/a.csv', 'sha256', fakeIo({ text: 'date,q\n2020-01-01,2\n' }))
  assert.notEqual(one.sha256, other.sha256)
})

test('TC-03-07c 文件不存在 → INVALID_INPUT（带路径）', async () => {
  await assert.rejects(
    () => fingerprintFile('/missing.csv', 'mtime-size', fakeIo()),
    (error) => {
      assert.ok(error instanceof HydroToolError)
      assert.equal(error.code, 'INVALID_INPUT')
      assert.match(error.message, /missing\.csv/)
      return true
    },
  )
})

test('TC-03-07d 非法 hashStrategy → INVALID_INPUT（不静默回退）', async () => {
  await assert.rejects(
    () => fingerprintFile('/a.csv', /** @type {any} */ ('md5'), fakeIo()),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'INVALID_INPUT')
      return true
    },
  )
})
