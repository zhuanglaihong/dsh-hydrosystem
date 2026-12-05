// @ts-check
/**
 * tools/convert.logic.js 单元测试 —— specs/09 的 TC-09-01 … TC-09-16。
 *
 * 零 npm 依赖：只 import 仓库内部的纯模块（logic + bridge/errors）。
 * env / invokePython / paths / workingDirectory / artifacts 全部注入假实现，
 * 因此不需要 Python、venv、DSH 运行时，也不需要真实的产物库
 * （`src/artifacts/*` 正由同事实现，本测试只用契约形状的假对象）。
 */

import { test } from 'node:test'
import { expectPaths } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'

import {
  AREA_UNITS,
  CONVERT_DESCRIPTION,
  SUPPORTED_UNITS,
  handleConvert,
  normalizeUnit,
  unitKind,
} from '../../src/packages/hydroutils/tools/convert.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

/** 假 Python 返回（形状对齐 python/convert.py 的 data）。 */
/** 把测试里的 POSIX 绝对路径按本机分隔符拼出来（production 用的是 join）。 */
const H = (value) => {
  const parts = value.split('/')
  return parts[0] === '' ? join('/', ...parts.slice(1)) : join(...parts)
}

const PY_DATA = {
  converted: [
    { unit: 'mm/d', samples: 4, nMissing: 0, min: 0.86, max: 3.46, mean: 2.16, inline: [0.86, 1.73, 2.59, 3.46] },
  ],
  sourceUnit: 'm^3/s',
  targetUnit: 'mm/d',
  factor: 0.0864,
}

/**
 * 假 Python 声明的负载文件（信封里的 `artifacts`）。
 * @type {Array<Record<string, unknown>>}
 */
const PY_ARTIFACTS = [{ name: 'series.csv', path: '/cache/tmp/staging-1/series.csv', kind: 'csv', bytes: 128 }]

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * 构造注入了假实现的 deps，并记录调用（顺序敏感的用例直接看 `calls.order`）。
 *
 * @param {object} [options]
 * @param {() => Promise<any>} [options.status]
 * @param {(options: any) => Promise<any>} [options.invokePython]
 * @param {object} [options.config]
 * @param {{python: string, script: string}} [options.paths]
 * @param {{ensure: Function}|null} [options.workingDirectory]
 * @param {Record<string, Function>|null} [options.artifacts]
 * @returns {{ deps: any, calls: { status: number, invoke: any[], workspace: any[], order: string[], artifacts: any[] } }}
 */
function makeDeps({
  status = async () => ({ ready: true }),
  invokePython = async () => ({ ok: true, data: clone(PY_DATA), artifacts: clone(PY_ARTIFACTS), warnings: [] }),
  config = { maxInlineSamples: 4096, allowDataOutsideWorkspace: false, maxInputBytes: 268435456 },
  paths = { python: '/tmp/venv/bin/python', script: '/pkg/python/convert.py' },
  workingDirectory = { ensure: async () => '/ws' },
  artifacts = defaultArtifacts(),
} = {}) {
  const calls = { status: 0, invoke: [], workspace: [], order: [], artifacts: [] }
  /** @type {Record<string, any>} */
  const deps = {
    config,
    agent: { id: 'agent-test' },
    env: {
      async status() {
        calls.status += 1
        return status()
      },
    },
    async invokePython(options) {
      calls.order.push('invoke')
      calls.invoke.push(options)
      return invokePython(options)
    },
    paths,
    ...(workingDirectory === null ? {} : {
      workingDirectory: {
        async ensure(agent, signal) {
          calls.workspace.push({ agent, signal })
          return workingDirectory.ensure(agent, signal)
        },
      },
    }),
  }
  if (artifacts !== null) {
    deps.artifacts = {}
    for (const [name, impl] of Object.entries(artifacts)) {
      deps.artifacts[name] = (...args) => {
        calls.order.push(name)
        calls.artifacts.push({ name, args })
        return impl(...args)
      }
    }
  }
  return { deps, calls }
}

/**
 * 假的产物层（契约见任务书：find / newStaging / commit / mirror）。
 * @param {object} [overrides]
 * @returns {Record<string, Function>}
 */
function defaultArtifacts(overrides = {}) {
  let stagingSeq = 0
  return {
    find: async () => ({ hit: false }),
    newStaging: async () => {
      stagingSeq += 1
      return { dir: `/cache/tmp/staging-${stagingSeq}` }
    },
    commit: async (input) => ({
      artifactId: `${input.dataset ?? '_adhoc'}/001/convert/series-abc12345`,
      dir: '/artifacts/demo/001/convert/series-abc12345',
      path: '/artifacts/demo/001/convert/series-abc12345/series.csv',
      files: [{ name: 'series.csv', bytes: 128 }],
      contentKey: 'sha256:deadbeef',
    }),
    mirror: async () => ({ warnings: [] }),
    ...overrides,
  }
}

/** 合法参数：m^3/s → mm/d，面积给常数。 */
function validArgs(overrides = {}) {
  return {
    input: { path: 'q.csv', column: 'q', unit: 'm^3/s' },
    targetUnit: 'mm/d',
    area: 1000,
    ...overrides,
  }
}

/**
 * @param {() => Promise<unknown>} fn
 * @param {string} code
 * @returns {Promise<HydroToolError>}
 */
async function expectHydroError(fn, code) {
  try {
    await fn()
  } catch (error) {
    assert.ok(error instanceof HydroToolError, `应抛 HydroToolError，实际：${String(error)}`)
    assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}：${error.message}`)
    return error
  }
  assert.fail(`应抛 ${code}，但没有抛错`)
}

/* ------------------------------------------------------------------ *
 * TC-09-01 单位别名归一
 * ------------------------------------------------------------------ */

test('TC-09-01 别名归一：mm/day ≡ mm/d、m3/s ≡ m^3/s ≡ cms；mm ≠ mm/d', async () => {
  const cases = [
    ['mm/day', 'mm/d'],
    ['MM/D', 'mm/d'],
    ['mm d-1', 'mm/d'],
    ['mm/d-1', 'mm/d'],
    ['mm/hr', 'mm/h'],
    ['mm/3hr', 'mm/3h'],
    ['m3/s', 'm^3/s'],
    ['m^3/s', 'm^3/s'],
    ['m³/s', 'm^3/s'],
    ['cms', 'm^3/s'],
    ['cumecs', 'm^3/s'],
    ['CFS', 'ft^3/s'],
    ['ft3/s', 'ft^3/s'],
    ['lps', 'l/s'],
    ['in/day', 'in/d'],
    ['inches', 'in'],
    ['mm', 'mm'],
  ]
  for (const [raw, expected] of cases) {
    assert.equal(normalizeUnit(raw), expected, `${raw} 应归一为 ${expected}`)
  }

  assert.notEqual(normalizeUnit('mm'), normalizeUnit('mm/d'), '绝对深度与深度速率绝不能相等')
  assert.equal(normalizeUnit('degC'), undefined)
  assert.equal(normalizeUnit('   '), undefined)
  assert.equal(normalizeUnit(42), undefined)

  assert.deepEqual([...SUPPORTED_UNITS].sort(), [
    'ft^3/s', 'gal/s', 'in', 'in/d', 'in/h', 'l/s', 'm^3/s', 'mm', 'mm/d', 'mm/h',
  ])
  assert.equal(unitKind('m^3/s'), 'volume')
  assert.equal(unitKind('mm/d'), 'depth_rate')
  assert.equal(unitKind('mm/3h'), 'depth_rate')
  assert.equal(unitKind('mm'), 'depth')
  assert.equal(unitKind('degC'), undefined)
})

/* ------------------------------------------------------------------ *
 * TC-09-02 input 形状
 * ------------------------------------------------------------------ */

test('TC-09-17 样本数超过回显上限时不返回 inline，并说明去哪拿逐点值', async () => {
  // 真机事故（2026-12-03）：3652 个样本被原样塞回响应（52 KB），
  // 除了吃上下文没有任何信息增量。回显上限 200，超过就只给统计 + 产物。
  const inline = Array.from({ length: 300 }, (_, index) => index * 0.01)
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      data: {
        converted: [
          { unit: 'mm/d', samples: 300, nMissing: 0, min: 0, max: 2.99, mean: 1.5, inline },
        ],
        sourceUnit: 'm^3/s',
        targetUnit: 'mm/d',
        factor: 0.0864,
      },
      artifacts: PY_ARTIFACTS,
      warnings: [],
    }),
  })
  const result = await handleConvert(
    { input: { path: '/ws/q.csv', unit: 'm^3/s' }, targetUnit: 'mm/d', area: 1000 },
    deps,
  )
  assert.equal(result.converted[0].inline, undefined, '超上限不得回显 300 个数')
  assert.equal(result.converted[0].samples, 300)
  assert.match(result.warnings.join(' '), /回显上限/)
  // 小序列仍然回显（不改变既有行为）
  const { deps: small } = makeDeps({
    invokePython: async () => ({ ok: true, data: clone(PY_DATA), artifacts: PY_ARTIFACTS, warnings: [] }),
  })
  const smallResult = await handleConvert(
    { input: { path: '/ws/q.csv', unit: 'm^3/s' }, targetUnit: 'mm/d', area: 1000 },
    small,
  )
  assert.deepEqual(smallResult.converted[0].inline, [0.86, 1.73, 2.59, 3.46])
})

test('TC-09-02 input 缺失 / 空数组 / 元素不完整 / path+inline 同时给：INVALID_INPUT', async () => {
  const { deps, calls } = makeDeps()
  await expectHydroError(() => handleConvert({ targetUnit: 'mm/d' }, deps), 'INVALID_INPUT')
  await expectHydroError(
    () => handleConvert({ input: [], targetUnit: 'mm/d' }, deps),
    'INVALID_INPUT',
  )
  const empty = await expectHydroError(
    () => handleConvert({ input: { column: 'q' }, targetUnit: 'mm/d' }, deps),
    'INVALID_INPUT',
  )
  assert.match(empty.message, /path|inline/)

  const both = await expectHydroError(
    () => handleConvert({
      input: { path: 'q.csv', inline: [1, 2] },
      targetUnit: 'mm/d',
      sourceUnit: 'm^3/s',
      area: 1,
    }, deps),
    'INVALID_INPUT',
  )
  assert.match(both.message, /二选一/)

  const notObject = await expectHydroError(
    () => handleConvert({ input: 'q.csv', targetUnit: 'mm/d' }, deps),
    'INVALID_INPUT',
  )
  assert.match(notObject.message, /input/)

  assert.equal(calls.invoke.length, 0, '参数错时不得调用 Python')
})

/* ------------------------------------------------------------------ *
 * TC-09-03 targetUnit
 * ------------------------------------------------------------------ */

test('TC-09-03 targetUnit 缺失 / 非字符串 / 空串：INVALID_INPUT 并点名字段', async () => {
  const { deps } = makeDeps()
  for (const args of [
    { input: { inline: [1, 2], unit: 'm^3/s' } },
    { input: { inline: [1, 2], unit: 'm^3/s' }, targetUnit: 42 },
    { input: { inline: [1, 2], unit: 'm^3/s' }, targetUnit: '   ' },
  ]) {
    const error = await expectHydroError(() => handleConvert(args, deps), 'INVALID_INPUT')
    assert.match(error.message, /targetUnit/)
  }
})

/* ------------------------------------------------------------------ *
 * TC-09-04 / TC-09-05 sourceUnit 解析与冲突
 * ------------------------------------------------------------------ */

test('TC-09-04 sourceUnit 与 input.unit 都缺：INVALID_INPUT，hint 要求显式传 sourceUnit', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleConvert({ input: { inline: [1, 2] }, targetUnit: 'mm/d' }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(error.details.hint), /sourceUnit/)
  assert.equal(calls.invoke.length, 0)
})

test('TC-09-05 sourceUnit 与 input.unit 冲突：UNIT_MISMATCH（不猜以哪个为准）', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(
    () => handleConvert(validArgs({ sourceUnit: 'mm/d' }), deps),
    'UNIT_MISMATCH',
  )
  assert.match(error.message, /m\^3\/s|mm\/d/)
  assert.deepEqual(
    [error.details.sourceUnit, error.details.inputUnit].sort(),
    ['m^3/s', 'mm/d'],
  )
})

test('TC-09-05b 多输入源单位不一致：UNIT_MISMATCH，details 列出每个输入的归一结果', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectHydroError(
    () => handleConvert({
      input: [
        { inline: [1, 2, 3, 4], unit: 'm^3/s' },
        { inline: [1, 2, 3, 4], unit: 'mm/d' },
      ],
      targetUnit: 'l/s',
    }, deps),
    'UNIT_MISMATCH',
  )
  assert.deepEqual(error.details.sourceUnits, ['m^3/s', 'mm/d'])
  assert.equal(calls.invoke.length, 0)
})

test('TC-09-05c 显式 sourceUnit 与 input.unit 归一后相同：放行', async () => {
  const { deps, calls } = makeDeps()
  await handleConvert(validArgs({ sourceUnit: 'm3/s' }), deps)
  assert.equal(calls.invoke.length, 1)
  assert.equal(calls.invoke[0].params.sourceUnit, 'm^3/s', '下发的必须是规范写法')
})

/* ------------------------------------------------------------------ *
 * TC-09-06 不支持的单位
 * ------------------------------------------------------------------ */

test('TC-09-06 不支持的单位：UNIT_MISMATCH，details 给出支持集合与量纲提示', async () => {
  const { deps, calls } = makeDeps()
  for (const targetUnit of ['degC', 'cm/d', 'm', 'kg/m^3']) {
    const error = await expectHydroError(
      () => handleConvert(validArgs({ targetUnit }), deps),
      'UNIT_MISMATCH',
    )
    assert.ok(Array.isArray(error.details.supported), 'details.supported 必须是数组')
    assert.ok(error.details.supported.includes('m^3/s'), `支持列表缺 m^3/s：${error.details.supported}`)
    assert.ok(error.details.supported.includes('mm/d'), `支持列表缺 mm/d：${error.details.supported}`)
  }
  assert.equal(calls.invoke.length, 0)

  const source = await expectHydroError(
    () => handleConvert(validArgs({ sourceUnit: 'celsius' }), deps),
    'UNIT_MISMATCH',
  )
  assert.match(source.message, /sourceUnit|celsius/)
})

/* ------------------------------------------------------------------ *
 * TC-09-07 / TC-09-08 / TC-09-09 面积
 * ------------------------------------------------------------------ */

test('TC-09-07 跨量纲缺 area：INVALID_INPUT，hint 说明需要 area 与默认单位 km^2', async () => {
  const { deps } = makeDeps()
  const forward = await expectHydroError(
    () => handleConvert({ input: { inline: [1, 2], unit: 'm^3/s' }, targetUnit: 'mm/d' }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(forward.details.hint), /area/)
  assert.match(String(forward.details.hint), /km\^2/)

  // 反向（目标是体积单位）同样需要面积
  const backward = await expectHydroError(
    () => handleConvert({ input: { inline: [1, 2], unit: 'mm/d' }, targetUnit: 'm^3/s' }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(backward.details.hint), /area/)
})

test('TC-09-08 area 非法（0 / 负数 / NaN / 字符串 / 长度不匹配）→ INVALID_INPUT', async () => {
  const { deps, calls } = makeDeps()

  for (const area of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000']) {
    const error = await expectHydroError(() => handleConvert(validArgs({ area }), deps), 'INVALID_INPUT')
    assert.equal(error.details.field, 'area', `area=${String(area)} 应定位到 area 字段`)
  }

  // 只有"输入与面积都内联"时才能静态确认长度匹配；输入是文件时由 Python 复核
  const badLength = await expectHydroError(
    () => handleConvert({
      input: { inline: [1, 2], unit: 'm^3/s' },
      targetUnit: 'mm/d',
      area: { inline: [1, 2, 3] },
    }, deps),
    'INVALID_INPUT',
  )
  assert.match(String(badLength.details.hint), /等长|常数/)
  assert.equal(calls.invoke.length, 0)
})

test('TC-09-08b area 为 DataSpec：路径按会话工作目录解析后下发', async () => {
  const { deps, calls } = makeDeps()
  await handleConvert(validArgs({ area: { path: 'area.csv', column: 'area' } }), deps)
  expectPaths(calls.invoke[0].params.area, { path: resolve('/ws', 'area.csv'), column: 'area' })
  assert.equal(calls.invoke[0].params.areaUnit, 'km^2')
})

test('TC-09-08c area 为 inline 且与输入等长：合法', async () => {
  const { deps, calls } = makeDeps()
  await handleConvert(validArgs({ input: { inline: [1, 2, 3], unit: 'm^3/s' }, area: { inline: [100, 200, 300] } }), deps)
  assert.deepEqual(calls.invoke[0].params.area, { inline: [100, 200, 300] })
})

test('TC-09-09 areaUnit 别名归一；非面积量纲拒绝', async () => {
  const { deps, calls } = makeDeps()
  await handleConvert(validArgs({ areaUnit: 'km2' }), deps)
  assert.equal(calls.invoke[0].params.areaUnit, 'km^2')

  await handleConvert(validArgs({ areaUnit: 'ha' }), deps)
  assert.equal(calls.invoke[1].params.areaUnit, 'ha')

  assert.ok(Object.hasOwn(AREA_UNITS, 'km^2'))
  assert.ok(Object.hasOwn(AREA_UNITS, 'ha'))

  for (const areaUnit of ['m3', 'kg', 'mm/d', '']) {
    const error = await expectHydroError(
      () => handleConvert(validArgs({ areaUnit }), deps),
      'INVALID_INPUT',
    )
    assert.match(error.message, /面积/)
  }
})

/* ------------------------------------------------------------------ *
 * TC-09-10 同族换算不需要面积
 * ------------------------------------------------------------------ */

test('TC-09-10 同族换算（体积↔体积、速率↔速率、深度↔深度）不需要 area', async () => {
  const { deps, calls } = makeDeps()

  await handleConvert({ input: { inline: [1, 2], unit: 'm^3/s' }, targetUnit: 'l/s' }, deps)
  await handleConvert({ input: { inline: [1, 2], unit: 'mm/d' }, targetUnit: 'mm/h' }, deps)
  await handleConvert({ input: { inline: [1, 2], unit: 'mm' }, targetUnit: 'in' }, deps)

  assert.equal(calls.invoke.length, 3)
  for (const sent of calls.invoke) {
    assert.equal(Object.hasOwn(sent.params, 'area'), false, '同族换算不得下发 area')
  }
})

test('TC-09-10b 绝对深度跨到速率需要时间信息：请求里带 maxInlineSamples，且不下发 area', async () => {
  const { deps, calls } = makeDeps()
  await handleConvert({
    input: { path: 'q.csv', column: 'q', timeColumn: 'date', unit: 'mm' },
    targetUnit: 'mm/d',
  }, deps)
  const params = calls.invoke[0].params
  assert.equal(params.input.unit, 'mm')
  assert.equal(params.targetUnit, 'mm/d')
  assert.equal(params.maxInlineSamples, 4096)
  assert.equal(Object.hasOwn(params, 'area'), false)
})

/* ------------------------------------------------------------------ *
 * TC-09-11 结果整形
 * ------------------------------------------------------------------ */

test('TC-09-11 结果整形：converted 字段齐全、factor/单位回显、小数据带 inline', async () => {
  const { deps } = makeDeps()
  const result = await handleConvert(validArgs({ dataset: 'demo' }), deps)

  // W8：调用方给了 dataset 时额外回显原值 datasetInput。
  assert.deepEqual(Object.keys(result).sort(), ['converted', 'datasetInput', 'factor', 'sourceUnit', 'targetUnit', 'warnings'])
  assert.equal(result.datasetInput, 'demo')
  assert.equal(result.sourceUnit, 'm^3/s')
  assert.equal(result.targetUnit, 'mm/d')
  assert.equal(result.factor, 0.0864)
  assert.equal(result.converted.length, 1)

  const item = result.converted[0]
  assert.equal(item.unit, 'mm/d')
  assert.equal(item.samples, 4)
  assert.equal(item.min, 0.86)
  assert.equal(item.max, 3.46)
  assert.equal(item.mean, 2.16)
  assert.deepEqual(item.inline, [0.86, 1.73, 2.59, 3.46])
  assert.equal(item.path, H('/artifacts/demo/001/convert/series-abc12345/series.csv'))
  assert.equal(item.artifactId, 'demo/001/convert/series-abc12345')
})

test('TC-09-11b 大数据（samples > maxInlineSamples）：不回 inline', async () => {
  const data = clone(PY_DATA)
  data.converted[0].samples = 5000
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: clone(PY_ARTIFACTS), warnings: [] }),
    config: { maxInlineSamples: 100, allowDataOutsideWorkspace: false, maxInputBytes: 1 },
  })
  const result = await handleConvert(validArgs(), deps)
  assert.equal(Object.hasOwn(result.converted[0], 'inline'), false, '大数据不得把数组塞回上下文')
  assert.equal(result.converted[0].samples, 5000)
})

test('TC-09-11c factor 为 null（逐时步面积）时原样回显 + warning 透传', async () => {
  const data = clone(PY_DATA)
  data.factor = null
  const { deps } = makeDeps({
    invokePython: async () => ({
      ok: true,
      data,
      artifacts: clone(PY_ARTIFACTS),
      warnings: ['面积逐时步变化，无法给出单一 factor'],
    }),
  })
  const result = await handleConvert(validArgs({ area: { inline: [1000, 2000, 3000, 4000] } }), deps)
  assert.equal(result.factor, null)
  assert.ok(result.warnings.some((line) => line.includes('factor')))
})

test('TC-09-11d basinId 只在调用方给出时回显；多输入顺序与入参一致', async () => {
  const data = clone(PY_DATA)
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: clone(PY_ARTIFACTS), warnings: [] }),
  })
  const result = await handleConvert({
    input: [
      { inline: [1, 2, 3, 4], unit: 'm^3/s', basinId: '001' },
      { inline: [2, 4, 6, 8], unit: 'm^3/s', basinId: '002' },
    ],
    targetUnit: 'mm/d',
    area: 1000,
  }, deps)
  assert.equal(result.converted.length, 2)
  assert.equal(result.converted[0].basinId, '001')
  assert.equal(result.converted[1].basinId, '002')

  const single = await handleConvert({ input: { inline: [1, 2, 3, 4], unit: 'm^3/s' }, targetUnit: 'mm/d', area: 1000 }, deps)
  assert.equal(Object.hasOwn(single.converted[0], 'basinId'), false)
})

/* ------------------------------------------------------------------ *
 * TC-09-12 环境就绪
 * ------------------------------------------------------------------ */

test('TC-09-12 环境未就绪 / 正在准备：ENV_NOT_READY + hints', async () => {
  const notReady = makeDeps({ status: async () => ({ ready: false, hints: ['未安装'] }) })
  const error = await expectHydroError(() => handleConvert(validArgs(), notReady.deps), 'ENV_NOT_READY')
  const hints = Array.isArray(error.details.hints) ? error.details.hints.join('\n') : ''
  assert.match(hints, /hydro_workspace/)
  assert.match(hints, /ensure/)
  assert.equal(notReady.calls.invoke.length, 0)

  const preparing = makeDeps({
    status: async () => ({
      ready: false,
      provisioning: { active: true, stage: 'install', percent: 30, etaSeconds: 200 },
    }),
  })
  const pending = await expectHydroError(() => handleConvert(validArgs(), preparing.deps), 'ENV_NOT_READY')
  const pendingHints = Array.isArray(pending.details.hints) ? pending.details.hints.join('\n') : ''
  assert.match(pendingHints, /正在准备/)
  assert.doesNotMatch(pendingHints, /ensure/)
})

/* ------------------------------------------------------------------ *
 * TC-09-13 路径解析与边界
 * ------------------------------------------------------------------ */

test('TC-09-13 相对路径解析成绝对路径并下发 workspaceRoot', async () => {
  const { deps, calls } = makeDeps()
  await handleConvert({ input: { path: 'data/q.csv', column: 'q', unit: 'm^3/s' }, targetUnit: 'mm/d', area: 1000 }, deps)
  const params = calls.invoke[0].params
  assert.equal(params.input.path, resolve('/ws', 'data', 'q.csv'))
  assert.equal(params.workspaceRoot, resolve('/ws'))
  assert.equal(params.allowDataOutsideWorkspace, false)
  assert.equal(params.maxInputBytes, 268435456)
  assert.equal(calls.workspace.length, 1)
})

test('TC-09-13b 越界路径 / 工作目录服务缺失：INVALID_INPUT / INTERNAL', async () => {
  const { deps, calls } = makeDeps()
  const escape = await expectHydroError(
    () => handleConvert({ input: { path: '../secret.csv', unit: 'm^3/s' }, targetUnit: 'mm/d', area: 1000 }, deps),
    'INVALID_INPUT',
  )
  assert.match(escape.message, /越界/)
  assert.equal(calls.invoke.length, 0)

  const missing = makeDeps({ workingDirectory: null })
  await expectHydroError(() => handleConvert(validArgs(), missing.deps), 'INTERNAL')
})

test('TC-09-13c allowDataOutsideWorkspace=true：工作区外路径放行', async () => {
  const { deps, calls } = makeDeps({
    config: { maxInlineSamples: 4096, allowDataOutsideWorkspace: true, maxInputBytes: 2048 },
  })
  await handleConvert({ input: { path: '/data/outside/q.csv', unit: 'm^3/s' }, targetUnit: 'mm/d', area: 1 }, deps)
  assert.equal(calls.invoke[0].params.input.path, resolve('/data', 'outside', 'q.csv'))
  assert.equal(calls.invoke[0].params.allowDataOutsideWorkspace, true)
  assert.equal(calls.invoke[0].params.maxInputBytes, 2048)
})

/* ------------------------------------------------------------------ *
 * TC-09-14 产物编排
 * ------------------------------------------------------------------ */

test('TC-09-14 产物编排：staging → invoke(带 artifactDir) → commit → mirror', async () => {
  const { deps, calls } = makeDeps()
  const result = await handleConvert(validArgs({ dataset: 'demo' }), deps)

  assert.deepEqual(calls.order, ['find', 'newStaging', 'invoke', 'commit', 'mirror'])

  const invoke = calls.invoke[0]
  assert.equal(invoke.params.outputDir, '/cache/tmp/staging-1', 'Python 必须把 series.csv 写进 staging')
  assert.equal(invoke.artifactDir, '/cache/tmp/staging-1')

  const find = calls.artifacts.find((entry) => entry.name === 'find')
  assert.ok(find, 'reuse 默认 true：必须先查一次是否命中')
  assert.equal(find.args[0].class, 'convert')
  assert.equal(find.args[0].kind, 'series')

  const commit = calls.artifacts.find((entry) => entry.name === 'commit')
  assert.ok(commit, '必须调用 commit')
  const commitInput = commit.args[0]
  assert.equal(commitInput.stagingDir, '/cache/tmp/staging-1')
  assert.equal(commitInput.class, 'convert')
  assert.equal(commitInput.kind, 'series')
  assert.equal(commitInput.dataset, 'demo')
  assert.deepEqual(commitInput.basins, [])
  assert.equal(commitInput.params.targetUnit, 'mm/d')
  assert.equal(commitInput.params.sourceUnit, 'm^3/s')
  assert.equal(commitInput.params.area, 1000)
  assert.equal(commitInput.params.areaUnit, 'km^2')
  // 指纹必须含"读哪一列/用哪个时间列"：只放 path 会让"同文件换列"命中旧产物，
  // 从而把旧列的数据当成新结果返回（审阅阻塞项）。
  // 本夹具只给了 path/column/unit（源单位 m^3/s）；有 timeColumn/basinId 时也会进指纹。
  assert.deepEqual(commitInput.inputs, [
    { path: '/ws/q.csv', column: 'q', unit: 'm^3/s' },
  ])
  assert.deepEqual(commitInput.payloads, [{ name: 'series.csv', bytes: 128 }])
  assert.equal(commitInput.extra.mean, 2.16, '统计量必须随产物落 meta（便于 list 复用）')

  const mirror = calls.artifacts.find((entry) => entry.name === 'mirror')
  assert.ok(mirror, '必须调用 mirror（convert 类不镜像，但契约要求调用）')
  assert.equal(mirror.args[0].artifactId, 'demo/001/convert/series-abc12345')

  assert.equal(result.converted[0].path, H('/artifacts/demo/001/convert/series-abc12345/series.csv'))
})

test('TC-09-14b commit 返回的 meta 缺 dir/path：artifactId 保留，path 缺省并写 warning', async () => {
  const { deps } = makeDeps({
    artifacts: defaultArtifacts({
      commit: async () => ({ artifactId: 'demo/001/convert/series-abc12345', files: [{ name: 'series.csv' }] }),
    }),
  })
  const result = await handleConvert(validArgs(), deps)
  assert.equal(result.converted[0].artifactId, 'demo/001/convert/series-abc12345')
  assert.equal(Object.hasOwn(result.converted[0], 'path'), false)
  assert.ok(result.warnings.some((line) => line.includes('path')), '缺 path 必须写 warning')
})

test('TC-09-14b2 兼容旧形状：commit 的 meta 不含 dir 时，用 find 返回的 location.dir 补 path', async () => {
  // 兼容路径：老适配器/假实现可能不给 commit 的 meta 补 dir。此时 find 在未命中时
  // 也返回 location（含目标槽位 dir），工具层靠它把 path 补全。
  const { deps, calls } = makeDeps({
    artifacts: defaultArtifacts({
      find: async () => ({
        hit: false,
        contentKey: 'sha256:deadbeef',
        location: { dir: '/artifacts/demo/002/convert/series-cafebabe', artifactId: 'demo/002/convert/series-cafebabe' },
      }),
      commit: async () => ({
        artifactId: 'demo/002/convert/series-cafebabe',
        files: [{ name: 'series.csv', bytes: 128 }],
      }),
    }),
  })
  const result = await handleConvert(validArgs({ dataset: 'demo' }), deps)
  assert.equal(result.converted[0].path, H('/artifacts/demo/002/convert/series-cafebabe/series.csv'))
  assert.equal(result.converted[0].artifactId, 'demo/002/convert/series-cafebabe')
  assert.equal(
    result.warnings.some((line) => line.includes('path')),
    false,
    '能补出 path 时不得再写"缺 path"的警告',
  )
  const commit = calls.artifacts.find((entry) => entry.name === 'commit')
  assert.equal(commit.args[0].force, false, 'force 必须显式下发给 commit（产物库支持强制替换槽位）')
})

test('TC-09-14c 产物层 newStaging 抛错：INTERNAL（不静默丢弃产物）', async () => {
  const { deps } = makeDeps({
    artifacts: defaultArtifacts({
      newStaging: async () => {
        throw new Error('cacheRoot 不可写')
      },
    }),
  })
  const error = await expectHydroError(() => handleConvert(validArgs(), deps), 'INTERNAL')
  assert.match(error.message, /cacheRoot 不可写/)
})

/* ------------------------------------------------------------------ *
 * TC-09-15 复用 / force / 未接线
 * ------------------------------------------------------------------ */

test('TC-09-15 reuse 命中：重算并覆盖同一槽位，path 必须与新统计一致（D2）', async () => {
  // 用户实测 P0：命中旧产物时 inline 是新值（777.6 起），path 指向的 CSV 还是旧值
  // （86.4 起）——同一响应自相矛盾。裁决：命中时重算并**覆盖同一槽位**，
  // 绝不允许"本次重算值 + 旧 path"混用。
  const { deps, calls } = makeDeps({
    artifacts: defaultArtifacts({
      find: async () => ({
        hit: true,
        meta: {
          artifactId: 'demo/001/convert/series-deadbeef',
          files: [{ name: 'series.csv', bytes: 120 }],
        },
        dir: '/artifacts/demo/001/convert/series-deadbeef',
      }),
    }),
  })
  const result = await handleConvert(validArgs(), deps)

  assert.deepEqual(calls.order, ['find', 'newStaging', 'invoke', 'commit', 'mirror'])
  assert.equal(typeof calls.invoke[0].params.outputDir, 'string', '命中也要 staging 并重写产物')
  const commitCall = calls.artifacts.find((call) => call.name === 'commit')
  assert.ok(commitCall !== undefined, '命中路径也必须 commit（覆盖同一槽位）')
  assert.equal(commitCall.args[0].force, true, '覆盖同一槽位必须带 force')
  assert.equal(result.converted[0].artifactId, '_adhoc/001/convert/series-abc12345')
  assert.equal(result.converted[0].path, H('/artifacts/demo/001/convert/series-abc12345/series.csv'))
  assert.deepEqual(result.converted[0].inline, [0.86, 1.73, 2.59, 3.46])
  const warning = result.warnings.find((line) => /输入指纹相同/.test(line))
  assert.ok(warning !== undefined, `命中 warning 必须点明“输入指纹相同”：${JSON.stringify(result.warnings)}`)
  assert.match(warning, /覆盖/, 'warning 必须说明已覆盖同一槽位')
  assert.ok(!result.warnings.some((line) => /未重新落盘/.test(line)), '不得再说“未重新落盘”（本次确实重写了）')
})

test('TC-09-15b force:true：跳过 find，重新 staging+commit', async () => {
  const { deps, calls } = makeDeps({
    artifacts: defaultArtifacts({
      find: async () => ({ hit: true, meta: { artifactId: 'stale' }, dir: '/artifacts/stale' }),
    }),
  })
  await handleConvert(validArgs({ force: true }), deps)
  assert.equal(calls.order.includes('find'), false)
  assert.deepEqual(calls.order, ['newStaging', 'invoke', 'commit', 'mirror'])

  // reuse:false 同样跳过 find
  const second = makeDeps()
  await handleConvert(validArgs({ reuse: false }), second.deps)
  assert.equal(second.calls.order.includes('find'), false)
})

test('TC-09-15c 产物层未接线：降级为 warning + 无 path/artifactId，inline 仍返回', async () => {
  const { deps, calls } = makeDeps({ artifacts: null })
  const result = await handleConvert(validArgs(), deps)
  assert.equal(Object.hasOwn(result.converted[0], 'path'), false)
  assert.equal(Object.hasOwn(result.converted[0], 'artifactId'), false)
  assert.deepEqual(result.converted[0].inline, [0.86, 1.73, 2.59, 3.46])
  assert.ok(result.warnings.some((line) => /产物/.test(line)))
  assert.equal(Object.hasOwn(calls.invoke[0].params, 'outputDir'), false)
})

test('TC-09-15d 产物层未接线 + 数据超过 maxInlineSamples：INTERNAL（落不了盘也带不回）', async () => {
  const data = clone(PY_DATA)
  data.converted[0].samples = 9999
  delete data.converted[0].inline
  const { deps } = makeDeps({
    artifacts: null,
    invokePython: async () => ({ ok: true, data, artifacts: clone(PY_ARTIFACTS), warnings: [] }),
    config: { maxInlineSamples: 100, allowDataOutsideWorkspace: false, maxInputBytes: 1 },
  })
  const error = await expectHydroError(() => handleConvert(validArgs(), deps), 'INTERNAL')
  assert.match(String(error.details.hint), /产物/)
})

test('TC-09-15e 逐时步面积的语义重叠 warning 只出一条（W9）', async () => {
  const data = clone(PY_DATA)
  data.converted[0].factor = null
  data.factor = null
  const pyWarnings = ['面积为逐时步变化，无法给出单一 factor（换算本身逐行正确）。']
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data, artifacts: clone(PY_ARTIFACTS), warnings: pyWarnings }),
  })
  const result = await handleConvert(validArgs(), deps)
  assert.equal(result.factor, null)
  const factorWarnings = result.warnings.filter((line) => /factor/.test(line))
  assert.equal(factorWarnings.length, 1, `同类 warning 必须合并成一条：${JSON.stringify(result.warnings)}`)
  assert.match(factorWarnings[0], /逐时步变化/)
})

test('TC-09-16e inline 4096 / 4097 边界（JS 侧闸门，W11）', async () => {
  const { deps, calls } = makeDeps()
  const values = Array.from({ length: 4096 }, (_, index) => index + 1)
  await handleConvert({ input: { inline: [...values], unit: 'mm/d' }, targetUnit: 'mm/h' }, deps)
  assert.equal(calls.invoke.length, 1, '4096 恰好在上限内')

  const tooLong = Array.from({ length: 4097 }, (_, index) => index + 1)
  const error = await expectHydroError(
    () => handleConvert({ input: { inline: tooLong, unit: 'mm/d' }, targetUnit: 'mm/h' }, deps),
    'INVALID_INPUT',
  )
  assert.match(error.message, /4096/)
  assert.equal(calls.invoke.length, 1, '4097 必须在 JS 侧被拦住')
})

test('TC-09-16d datasetInput 回显原值；未传 dataset 时没有该键（W8）', async () => {
  const withDataset = makeDeps()
  const result = await handleConvert(validArgs({ dataset: 'Demo Selfmade' }), withDataset.deps)
  assert.equal(result.datasetInput, 'Demo Selfmade')

  const without = makeDeps()
  const plain = await handleConvert(validArgs(), without.deps)
  assert.equal(Object.hasOwn(plain, 'datasetInput'), false)
})

/* ------------------------------------------------------------------ *
 * TC-09-16 错误透传、接线与 description
 * ------------------------------------------------------------------ */

test('TC-09-16 Python 错误透传；非 HydroToolError → INTERNAL；接线缺失 → INTERNAL', async () => {
  const unit = makeDeps({
    invokePython: async () => {
      throw new HydroToolError('UNIT_MISMATCH', '换算方向不一致', { details: { factor: 0.0864 } })
    },
  })
  const error = await expectHydroError(() => handleConvert(validArgs(), unit.deps), 'UNIT_MISMATCH')
  assert.equal(error.message, '换算方向不一致')
  assert.equal(error.details.factor, 0.0864)

  const broken = makeDeps({
    invokePython: async () => {
      throw new Error('spawn ENOENT')
    },
  })
  const internal = await expectHydroError(() => handleConvert(validArgs(), broken.deps), 'INTERNAL')
  assert.match(internal.message, /spawn ENOENT/)

  const { deps } = makeDeps()
  const noInvoke = { ...deps, invokePython: undefined }
  await expectHydroError(() => handleConvert(validArgs(), noInvoke), 'INTERNAL')

  const noPaths = makeDeps({ paths: { python: '', script: '' } })
  await expectHydroError(() => handleConvert(validArgs(), noPaths.deps), 'INTERNAL')

  const okFalse = makeDeps({ invokePython: async () => ({ ok: false, error: { code: 'INTERNAL' } }) })
  await expectHydroError(() => handleConvert(validArgs(), okFalse.deps), 'INTERNAL')
})

test('TC-09-16b description：说明只改量纲、必需参数、面积与别名、ensure 自救', () => {
  assert.equal(typeof CONVERT_DESCRIPTION, 'string')
  assert.ok(CONVERT_DESCRIPTION.length > 200, 'description 太短')
  for (const keyword of ['只改量纲', '不算指标', '不画图']) {
    assert.ok(CONVERT_DESCRIPTION.includes(keyword), `description 缺「${keyword}」`)
  }
  for (const param of ['input', 'targetUnit', 'sourceUnit', 'area', 'areaUnit']) {
    assert.ok(CONVERT_DESCRIPTION.includes(param), `description 缺参数 ${param}`)
  }
  assert.match(CONVERT_DESCRIPTION, /mm\/d/)
  assert.match(CONVERT_DESCRIPTION, /m\^3\/s/)
  assert.match(CONVERT_DESCRIPTION, /ensure/)
})

test('TC-09-16c description 给出可照抄的 DataSpec 示例（inline 与 path）', () => {
  assert.match(CONVERT_DESCRIPTION, /"inline"/, '必须给 inline 写法')
  assert.match(CONVERT_DESCRIPTION, /"path"/, '必须给 path 写法')
  assert.match(CONVERT_DESCRIPTION, /"column"/, '文件示例应带 column')
  assert.match(CONVERT_DESCRIPTION, /"unit"/, '内联示例应带 unit')
  assert.match(CONVERT_DESCRIPTION, /basinId/, '内联示例应带 basinId')
})

test('TC-09-14b3 force/reuse:false 时没有 find 的 location：commit 返回的 dir 必须能拼出 path', async () => {
  // 真实产物库已按 specs/03 §2.7 让 commit 的 meta 带 dir（不写进 meta.json）。
  const { deps, calls } = makeDeps({
    artifacts: defaultArtifacts({
      commit: async () => ({
        artifactId: 'demo/003/convert/series-feedface',
        dir: '/artifacts/demo/003/convert/series-feedface',
        files: [{ name: 'series.csv', bytes: 128 }],
      }),
    }),
  })
  const result = await handleConvert(validArgs({ force: true }), deps)

  assert.equal(calls.order.includes('find'), false, 'force:true 必须跳过 find（没有 location 可借）')
  assert.equal(
    result.converted[0].path,
    '/artifacts/demo/003/convert/series-feedface/series.csv',
    '必须用 commit 返回的 dir + files[0].name 拼出 path',
  )
  assert.equal(result.converted[0].artifactId, 'demo/003/convert/series-feedface')
  assert.equal(
    result.warnings.some((line) => line.includes('path')),
    false,
    '拼得出 path 时不得再写"缺 path"警告',
  )
})
