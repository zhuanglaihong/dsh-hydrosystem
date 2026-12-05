// @ts-check
/**
 * tools/plot.logic.js 单元测试 —— specs/08 的 TC-08-01 … TC-08-24。
 *
 * 零 npm 依赖：只 import 仓库内部的纯模块（logic + bridge/errors）。
 * env / invokePython / artifacts 门面全部注入假实现，因此不需要 Python、不需要 venv。
 *
 * 分层约定（specs/README「纯核心 + 注入 I/O」）：
 *   - 参数校验、单位校验、布局预判、分流域编排、复用/提交/镜像、结果整形都在 logic 层验证；
 *   - `plot.js`（defineTool 包装层）依赖 DSH，按既有约定不做单测，只做 `node --check`；
 *   - `python/plot.py` 的 TC-08-25…34 在 `test/python/test_plot.py`。
 */

import { test } from 'node:test'
import { expectPaths, expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_DPI,
  PLOT_DESCRIPTION,
  PLOT_FORMATS,
  PLOT_KINDS,
  PLOT_LAYOUTS,
  handlePlot,
} from '../../src/packages/hydroutils/tools/plot.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

const CONFIG = {
  dataRoot: '/data',
  stateRoot: '/state',
  cacheRoot: '/cache',
  maxInlineSamples: 4096,
  allowDataOutsideWorkspace: false,
  maxInputBytes: 268435456,
}

const READY_STATUS = {
  ready: true,
  capabilities: { plotKinds: [...PLOT_KINDS], missing: [], chineseFont: true },
}

/** 一条合法的内联序列。 */
function series(overrides = {}) {
  return { inline: [1, 2, 3, 4], basinId: '001', unit: 'm3/s', ...overrides }
}

/**
 * Python 成功信封（单图）。
 * @param {{ layout?: string, width?: number, height?: number, artifacts?: any[], images?: any[] }} [options]
 * @returns {any}
 */
function envelope({ layout = 'overlay', width = 1200, height = 600, artifacts, images } = {}) {
  const payload = artifacts ?? [
    { name: 'figure.png', path: '/cache/tmp/s1/figure.png', kind: 'image', bytes: 1024 },
  ]
  const imageList = images ?? payload.map((item) => ({
    name: item.name ?? 'figure.png',
    width,
    height,
    bytes: item.bytes ?? 1024,
  }))
  return {
    ok: true,
    data: { layout, images: imageList, warnings: [] },
    artifacts: payload,
    warnings: [],
  }
}

/**
 * 构造假 deps 并记录调用。
 *
 * @param {object} [options]
 * @param {any} [options.status] - env.status 的返回值。
 * @param {(options: any) => Promise<any>} [options.invokePython]
 * @param {{ hit?: boolean, meta?: any }} [options.find]
 * @param {string|null} [options.workspaceRoot]
 * @param {any[]} [options.seriesInput] - 用于替换 args.series 的便捷字段（不用）
 * @returns {{ deps: any, calls: any }}
 */
function makeDeps({
  status = READY_STATUS,
  invokePython = async () => envelope(),
  find = { hit: false },
  workspaceRoot = '/ws',
} = {}) {
  const calls = {
    status: 0,
    invoke: [],
    resolve: [],
    find: [],
    staging: 0,
    commit: [],
    mirror: [],
    mirrorOptions: [],
  }
  let commitCounter = 0

  const deps = {
    config: CONFIG,
    workspaceRoot,
    env: {
      async status() {
        calls.status += 1
        return status
      },
    },
    async invokePython(options) {
      calls.invoke.push(options)
      return invokePython(options)
    },
    paths: { python: '/venv/bin/python', script: '/pkg/python/plot.py' },
    artifacts: {
      async resolve(input) {
        calls.resolve.push(input)
        return { id: input.dataset ?? 'auto-case-a-12345678', type: input.dataset ? 'explicit' : 'auto' }
      },
      async find(input) {
        calls.find.push(input)
        return find.hit === true ? { hit: true, meta: find.meta, dir: `/data/artifacts/${find.meta.artifactId}` } : { hit: false }
      },
      async newStaging() {
        calls.staging += 1
        return { dir: `/cache/tmp/s${calls.staging}` }
      },
      async commit(input) {
        calls.commit.push(input)
        commitCounter += 1
        const artifactId = [
          input.dataset,
          input.basins.join('+'),
          input.class,
          `${input.kind}-${String(commitCounter).padStart(8, '0')}`,
        ].join('/')
        return {
          schemaVersion: 1,
          artifactId,
          class: input.class,
          kind: input.kind,
          dataset: input.dataset,
          basins: input.basins,
          scope: input.basins.length === 1 ? 'single-basin' : 'multi-basin',
          createdAt: '2026-01-01T00:00:00.000Z',
          producer: { tool: 'hydro_plot', pluginVersion: '0.1.0' },
          contentKey: `sha256:${'0'.repeat(64)}`,
          params: input.params,
          inputs: [],
          env: { hydroutils: '0.2.0', plugin: '0.1.0', python: '3.12.12' },
          files: (input.payloads ?? []).map((payload) => ({
            name: typeof payload === 'string' ? payload : payload.name,
            bytes: typeof payload === 'string' ? 1024 : payload.bytes ?? 1024,
          })),
          ttlDays: 30,
          extra: input.extra,
        }
      },
      async mirror(meta, options) {
        calls.mirror.push(meta)
        calls.mirrorOptions.push(options)
        return {
          mirrored: true,
          workspacePath: `/ws/.dsh-hydrosystem/${meta.artifactId}.png`,
          paths: [`/ws/.dsh-hydrosystem/${meta.artifactId}.png`],
          warnings: [],
        }
      },
    },
  }
  return { deps, calls }
}

/**
 * 调用工具并断言它抛出指定错误码。
 * @param {any} args
 * @param {any} deps
 * @param {string} code
 * @param {RegExp} [pattern]
 * @returns {Promise<HydroToolError>}
 */
async function expectError(args, deps, code, pattern) {
  try {
    await handlePlot(args, deps)
  } catch (error) {
    assert.ok(error instanceof HydroToolError, `应抛 HydroToolError，实际 ${error}`)
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return error
  }
  assert.fail(`应当抛出 ${code}，但调用成功了`)
}

/* ------------------------------------------------------------------ *
 * TC-08-01 … 06：参数形状
 * ------------------------------------------------------------------ */

test('TC-08-01 kind 缺失或未知 → INVALID_INPUT，message 列出 8 种 kind', async () => {
  const { deps } = makeDeps()
  await expectError({ series: [series()] }, deps, 'INVALID_INPUT', /kind/)
  const error = await expectError({ kind: 'pie', series: [series()] }, deps, 'INVALID_INPUT')
  for (const kind of PLOT_KINDS) assert.match(error.message, new RegExp(kind))
})

test('TC-08-02 series 为空或非数组 → INVALID_INPUT（1..12 条）', async () => {
  const { deps } = makeDeps()
  await expectError({ kind: 'timeseries', series: [] }, deps, 'INVALID_INPUT', /1/)
  await expectError({ kind: 'timeseries', series: 'abc' }, deps, 'INVALID_INPUT', /数组/)
})

test('TC-08-02b scatter / heatmap 序列数不足 → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await expectError({ kind: 'scatter', series: [series()] }, deps, 'INVALID_INPUT', /2/)
  await expectError({ kind: 'heatmap', series: [series()] }, deps, 'INVALID_INPUT', /2/)
})

test('TC-08-03 DataSpec 同时给 path 与 inline → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await expectError(
    { kind: 'timeseries', series: [{ path: '/ws/a.csv', inline: [1, 2] }] },
    deps,
    'INVALID_INPUT',
    /二选一/,
  )
})

test('TC-08-04 layout 非法 → INVALID_INPUT，列出三个合法值', async () => {
  const { deps } = makeDeps()
  const error = await expectError(
    { kind: 'timeseries', series: [series()], layout: 'grid' },
    deps,
    'INVALID_INPUT',
  )
  for (const layout of PLOT_LAYOUTS) assert.match(error.message, new RegExp(layout))
})

test('TC-08-05 dpi 越界 → INVALID_INPUT；省略时按默认 150 下发', async () => {
  const { deps, calls } = makeDeps()
  await expectError({ kind: 'timeseries', series: [series()], dpi: 20 }, deps, 'INVALID_INPUT', /dpi/)
  await expectError({ kind: 'timeseries', series: [series()], dpi: 900 }, deps, 'INVALID_INPUT', /dpi/)

  await handlePlot({ kind: 'timeseries', series: [series()] }, deps)
  assert.equal(calls.invoke[0].params.dpi, DEFAULT_DPI)
  assert.equal(DEFAULT_DPI, 150)
})

test('TC-08-06 format 非法 → INVALID_INPUT；svg 正常下发', async () => {
  const { deps, calls } = makeDeps()
  await expectError({ kind: 'timeseries', series: [series()], format: 'pdf' }, deps, 'INVALID_INPUT', /png/)
  assert.deepEqual([...PLOT_FORMATS].sort(), ['png', 'svg'])

  await handlePlot({ kind: 'timeseries', series: [series()], format: 'svg' }, deps)
  assert.equal(calls.invoke[0].params.format, 'svg')
})

/* ------------------------------------------------------------------ *
 * TC-08-07 … 11：单位、环境、能力
 * ------------------------------------------------------------------ */

test('TC-08-07 单位不一致（m3/s vs mm/d）→ UNIT_MISMATCH 并指向 hydro_convert', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectError(
    {
      kind: 'timeseries',
      series: [series({ unit: 'm3/s', basinId: '001' }), series({ unit: 'mm/d', basinId: '002' })],
    },
    deps,
    'UNIT_MISMATCH',
  )
  assert.match(error.message, /hydro_convert/)
  assert.equal(calls.invoke.length, 0, '单位不一致时不得启动 Python')
})

test('TC-08-08 单位别名等价（mm/d ≡ mm/day）→ 放行', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot(
    {
      kind: 'timeseries',
      series: [series({ unit: 'mm/d', basinId: '001' }), series({ unit: 'mm/day', basinId: '002' })],
    },
    deps,
  )
  assert.equal(calls.invoke.length, 1)
  assert.ok(Array.isArray(result.images))
})

test('TC-08-09 环境未就绪 → ENV_NOT_READY + ensure 提示，且不调用 Python', async () => {
  const { deps, calls } = makeDeps({ status: { ready: false, capabilities: { plotKinds: [] } } })
  const error = await expectError({ kind: 'timeseries', series: [series()] }, deps, 'ENV_NOT_READY')
  assert.match(error.message + JSON.stringify(error.details), /ensure/)
  assert.equal(calls.invoke.length, 0)
  assert.equal(calls.find.length, 0)
})

test('TC-08-10 map 不可用（缺 cartopy）→ INVALID_INPUT + cartopy 提示', async () => {
  const { deps } = makeDeps({
    status: {
      ready: true,
      capabilities: { plotKinds: PLOT_KINDS.filter((kind) => kind !== 'map'), missing: ['cartopy'], chineseFont: true },
    },
  })
  const error = await expectError(
    { kind: 'map', series: [{ inline: [1, 2], latColumn: 'lat', lonColumn: 'lon' }] },
    deps,
    'INVALID_INPUT',
    /cartopy/,
  )
  assert.ok(Array.isArray(error.details.available))
})

test('TC-08-11 rainfall_runoff 缺 rainfall / flows → INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  await expectError({ kind: 'rainfall_runoff', flows: [series()] }, deps, 'INVALID_INPUT', /rainfall/)
  await expectError({ kind: 'rainfall_runoff', rainfall: series() }, deps, 'INVALID_INPUT', /flows/)
})

/* ------------------------------------------------------------------ *
 * TC-08-12 … 15：布局与分流域
 * ------------------------------------------------------------------ */

test('TC-08-12 rainfall_runoff 单条流量 → overlay（一屏双轴，不假称 facet）', async () => {
  // 单条流量走上游 plot_rainfall_runoff：一个面板 + 次坐标轴，降水倒挂画在同一屏。
  // 早期实现无条件下发 facet，会把单图描述成两张图，还与实际渲染矛盾。
  const { deps, calls } = makeDeps({ invokePython: async () => envelope({ layout: 'overlay' }) })
  const result = await handlePlot(
    {
      kind: 'rainfall_runoff',
      rainfall: { inline: [1, 2, 3, 4], unit: 'mm/d' },
      flows: [series()],
      layout: 'overlay',
    },
    deps,
  )
  assert.equal(calls.invoke[0].params.layout, 'overlay')
  assert.equal(result.layout, 'overlay')
  assert.ok(!result.warnings.some((warning) => /facet/.test(warning)))
})

test('TC-08-12b rainfall_runoff 多条流量 → facet（即使传 overlay）', async () => {
  const { deps, calls } = makeDeps({ invokePython: async () => envelope({ layout: 'facet' }) })
  const result = await handlePlot(
    {
      kind: 'rainfall_runoff',
      rainfall: { inline: [1, 2, 3, 4], unit: 'mm/d' },
      flows: [series(), series({ basinId: 'b2' })],
      layout: 'overlay',
    },
    deps,
  )
  assert.equal(calls.invoke[0].params.layout, 'facet')
  assert.equal(result.layout, 'facet')
  assert.ok(result.warnings.some((warning) => /分面/.test(warning)))
})

test('TC-08-13 layout 省略 → 下发 auto，最终布局取 Python 的 data.layout', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot({ kind: 'timeseries', series: [series()] }, deps)
  assert.equal(calls.invoke[0].params.layout, 'auto')
  assert.equal(result.layout, 'overlay')
})

test('TC-08-14 5 条序列 → 条数规则预判为 facet 下发', async () => {
  const { deps, calls } = makeDeps({ invokePython: async () => envelope({ layout: 'facet' }) })
  const many = Array.from({ length: 5 }, (_unused, index) => series({ basinId: `00${index + 1}` }))
  const result = await handlePlot({ kind: 'timeseries', series: many }, deps)
  assert.equal(calls.invoke[0].params.layout, 'facet')
  assert.equal(result.layout, 'facet')
})

test('TC-08-15 separate:true 每流域一次提交、artifactId 互不相同、各图单流域', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot(
    {
      kind: 'timeseries',
      separate: true,
      series: [series({ basinId: '001' }), series({ basinId: '002' }), series({ basinId: '003' })],
    },
    deps,
  )
  assert.equal(result.images.length, 3)
  assert.equal(calls.invoke.length, 3)
  assert.equal(calls.commit.length, 3)
  assert.deepEqual(
    calls.commit.map((call) => call.basins),
    [['001'], ['002'], ['003']],
  )
  const ids = result.images.map((image) => image.artifactId)
  assert.equal(new Set(ids).size, 3, 'artifactId 必须互不相同')
  assert.ok(result.images.every((image) => image.basinIds.length === 1))
})

test('TC-08-15b separate:false 多流域 → 归入 _multi', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot(
    { kind: 'timeseries', series: [series({ basinId: '001' }), series({ basinId: '002' })] },
    deps,
  )
  assert.equal(result.images.length, 1)
  assert.deepEqual(calls.commit[0].basins, ['001', '002'])
  assert.deepEqual(result.images[0].basinIds, ['001', '002'])
})

/* ------------------------------------------------------------------ *
 * TC-08-16 … 19：复用 / 提交 / 镜像
 * ------------------------------------------------------------------ */

/** 复用命中用的 meta（模拟产物库里的老产物）。 */
const HIT_META = {
  artifactId: 'demo/001/plot/timeseries-a1b2c3d4',
  class: 'plot',
  kind: 'timeseries',
  dataset: 'demo',
  basins: ['001'],
  scope: 'single-basin',
  contentKey: `sha256:${'0'.repeat(64)}`,
  files: [{ name: 'figure.png', bytes: 2048 }],
  extra: { width: 1200, height: 600, layout: 'overlay' },
}

test('TC-08-16 命中已有产物 → 不调用 Python，返回同 artifactId 与尺寸', async () => {
  const { deps, calls } = makeDeps({ find: { hit: true, meta: HIT_META } })
  const result = await handlePlot({ kind: 'timeseries', series: [series({ basinId: '001' })] }, deps)

  assert.equal(calls.invoke.length, 0, '命中时绝不能启动 Python')
  assert.equal(calls.commit.length, 0)
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].artifactId, HIT_META.artifactId)
  assert.equal(result.images[0].path, `/data/artifacts/${HIT_META.artifactId}/figure.png`)
  assert.equal(result.images[0].width, 1200)
  assert.equal(result.images[0].height, 600)
  assert.equal(result.images[0].bytes, 2048)
  assert.equal(result.images[0].reused, true)
})

test('TC-08-17 未命中 → newStaging → invokePython(artifactDir) → commit(payloads) → mirror', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot({ kind: 'timeseries', series: [series({ basinId: '001' })], dataset: 'demo' }, deps)

  assert.equal(calls.staging, 1)
  assert.equal(calls.invoke.length, 1)
  expectPath(calls.invoke[0].artifactDir, '/cache/tmp/s1', 'Python 必须写进本次 staging 目录')
  assert.equal(calls.invoke[0].operation, 'plot')
  assert.equal(calls.commit.length, 1)
  assert.deepEqual(
    calls.commit[0].payloads.map((payload) => payload.name),
    ['figure.png'],
  )
  assert.equal(calls.commit[0].class, 'plot')
  assert.equal(calls.commit[0].kind, 'timeseries')
  assert.equal(calls.commit[0].extra.width, 1200)
  assert.equal(calls.commit[0].extra.layout, 'overlay')
  assert.equal(calls.mirror.length, 1)
  assert.equal(result.images[0].reused, false)
  assert.match(result.images[0].workspacePath, /\.dsh-hydrosystem/)
})

test("TC-08-18 force:true 跳过 find、仍调用 Python，并把 force 传给 commit", async () => {
  const { deps, calls } = makeDeps()
  await handlePlot({ kind: 'timeseries', series: [series()], force: true }, deps)
  assert.equal(calls.find.length, 0, 'force 必须跳过复用查找')
  assert.equal(calls.invoke.length, 1)
  assert.equal(calls.commit[0].force, true)
})

test('TC-08-19 只改 title 也会换 key（标题类字段必须进 params，否则新标题被静默吞掉）', async () => {
  const { deps, calls } = makeDeps()
  await handlePlot({ kind: 'timeseries', series: [series()], title: '标题 A' }, deps)
  await handlePlot({ kind: 'timeseries', series: [series()], title: '标题 B' }, deps)

  assert.equal(calls.find.length, 2)
  assert.notDeepEqual(calls.find[0].params, calls.find[1].params, '只改标题就必须是不同的 key')
  assert.equal(calls.find[0].params.title, '标题 A')
  assert.equal(calls.find[1].params.title, '标题 B')
  assert.equal(calls.commit[0].params.title, '标题 A')
  assert.equal(calls.commit[1].params.title, '标题 B')
  // 标题也仍要下发给 Python（否则图画出来还是没有标题）
  assert.equal(calls.invoke[0].params.title, '标题 A')
  assert.equal(calls.invoke[1].params.title, '标题 B')
})

test('TC-08-41 未给 basinId → basinIds 为 []、槽位用 _multi，禁止虚构 s1/s2', async () => {
  const { deps, calls } = makeDeps()
  const bare = () => series({ basinId: undefined })

  const merged = await handlePlot({ kind: 'timeseries', series: [bare(), bare()] }, deps)
  assert.deepEqual(merged.images[0].basinIds, [], '未给 basinId 时 basinIds 必须是空数组')
  assert.deepEqual(calls.commit[0].basins, [], '产物槽位靠 basins=[] 落到 _multi')
  assert.deepEqual(calls.find[0].basins, [])

  const separated = await handlePlot(
    { kind: 'timeseries', separate: true, series: [bare(), bare()] },
    deps,
  )
  assert.equal(separated.images.length, 2, 'separate:true 仍按条拆图')
  assert.ok(separated.images.every((image) => image.basinIds.length === 0))
  assert.ok(calls.commit.slice(1).every((call) => Array.isArray(call.basins) && call.basins.length === 0))

  const rendered = JSON.stringify({ merged, separated, basins: calls.commit.map((call) => call.basins) })
  assert.equal(/["']s1["']|["']s2["']/.test(rendered), false, `不得出现虚构的 s1/s2：${rendered}`)
})

test('TC-08-42 datasetInput 回显用户原值（dataset 被哈希后仍认得出项目，W8）', async () => {
  const { deps } = makeDeps()
  const result = await handlePlot(
    { kind: 'timeseries', series: [series({ basinId: '001' })], dataset: 'Demo Selfmade' },
    deps,
  )
  assert.equal(result.datasetInput, 'Demo Selfmade', '必须回显调用方传的原值')

  const noDataset = await handlePlot({ kind: 'timeseries', series: [series({ basinId: '001' })] }, deps)
  assert.equal(Object.hasOwn(noDataset, 'datasetInput'), false, '未传 dataset 时不应出现该键')
})

test('TC-08-43 提交失败给自救路径：force:true 重建或 prune 清理损坏槽位（D6/W6）', async () => {
  const { deps } = makeDeps()
  deps.artifacts.commit = async () => {
    throw new Error('目标槽位 meta 不可读')
  }
  const error = await expectError({ kind: 'timeseries', series: [series()] }, deps, 'INTERNAL')
  const hint = String(error.details?.hint ?? '')
  assert.match(hint, /force/, 'hint 必须提到 force:true 重建')
  assert.match(hint, /prune/, 'hint 必须提到 prune 清理损坏槽位')
})

/* ------------------------------------------------------------------ *
 * TC-08-20 … 24：错误透传与边界
 * ------------------------------------------------------------------ */

test('TC-08-20 Python 侧错误原样透传（DATA_PARSING_FAILED）', async () => {
  const failure = new HydroToolError('DATA_PARSING_FAILED', 'CSV 没有 time 列', { details: { path: '/ws/a.csv' } })
  const { deps } = makeDeps({
    invokePython: async () => {
      throw failure
    },
  })
  const error = await expectError({ kind: 'timeseries', series: [series()] }, deps, 'DATA_PARSING_FAILED')
  assert.equal(error, failure, '同一个错误对象应原样抛出')
})

test('TC-08-21 用 path 但 workspaceRoot 为 null → INTERNAL（不猜 cwd）', async () => {
  const { deps } = makeDeps({ workspaceRoot: null })
  await expectError(
    { kind: 'timeseries', series: [{ path: 'data/001.csv', column: 'q' }] },
    deps,
    'INTERNAL',
    /工作目录/,
  )
})

test('TC-08-21b workspaceRoot 为空时回退 workingDirectory 服务，并把镜像目标按次传入', async () => {
  const { deps, calls } = makeDeps({ workspaceRoot: null })
  deps.workingDirectory = { ensure: async () => '/ws-from-service' }
  await handlePlot({ kind: 'timeseries', series: [{ path: 'data/001.csv', column: 'q' }] }, deps)

  expectPath(calls.invoke[0].params.series[0].input.path, resolve('/ws-from-service', 'data', '001.csv'))
  expectPath(calls.invoke[0].params.workspaceRoot, '/ws-from-service')
  expectPaths(calls.mirrorOptions[0], { workspaceRoot: '/ws-from-service' })
})

test('TC-08-21c 纯 inline 且没有任何工作区 → 不报错，只是不镜像', async () => {
  const { deps, calls } = makeDeps({ workspaceRoot: null })
  const result = await handlePlot({ kind: 'timeseries', series: [series()] }, deps)
  assert.equal(result.images.length, 1)
  assert.deepEqual(calls.mirrorOptions[0], undefined)
})

test('TC-08-22 description 说清 8 种 kind、NaN 行为、中文回退、map 限制与复用', () => {
  for (const kind of PLOT_KINDS) assert.ok(PLOT_DESCRIPTION.includes(kind), `描述缺少 kind ${kind}`)
  assert.match(PLOT_DESCRIPTION, /NaN/)
  assert.match(PLOT_DESCRIPTION, /散点/)
  assert.match(PLOT_DESCRIPTION, /中文字体/)
  assert.match(PLOT_DESCRIPTION, /cartopy/)
  assert.match(PLOT_DESCRIPTION, /复用/)
  assert.match(PLOT_DESCRIPTION, /只出图/)
})

test('TC-08-22b description 给出可照抄的 DataSpec 示例（inline 与 path）', () => {
  assert.match(PLOT_DESCRIPTION, /"inline"/, '必须给 inline 写法')
  assert.match(PLOT_DESCRIPTION, /"path"/, '必须给 path 写法')
  assert.match(PLOT_DESCRIPTION, /"column"/, '文件示例应带 column')
  assert.match(PLOT_DESCRIPTION, /"unit"/, '内联示例应带 unit')
  assert.match(PLOT_DESCRIPTION, /basinId/, '内联示例应带 basinId')
})

test('TC-08-23 Python 返回 0 个产物 → images 为空数组 + warning，不抛错', async () => {
  const { deps } = makeDeps({
    invokePython: async () => ({ ok: true, data: { layout: 'overlay', images: [] }, artifacts: [], warnings: [] }),
  })
  const result = await handlePlot({ kind: 'timeseries', series: [series()] }, deps)
  assert.deepEqual(result.images, [])
  assert.ok(result.warnings.some((warning) => /未返回/.test(warning)))
})

test('TC-08-24 命中老产物缺 width/height → 尺寸降级为 null', async () => {
  const metaWithoutSize = { ...HIT_META, extra: undefined, files: [{ name: 'figure.png' }] }
  const { deps } = makeDeps({ find: { hit: true, meta: metaWithoutSize } })
  const result = await handlePlot({ kind: 'timeseries', series: [series()] }, deps)
  assert.equal(result.images[0].width, null)
  assert.equal(result.images[0].height, null)
  assert.equal(result.images[0].bytes, 0)
})

/* ------------------------------------------------------------------ *
 * 附加：静态检查（TC-08-35 侧）
 * ------------------------------------------------------------------ */

test('附加：logic 层零 DSH import（describeTool / defineTool 只出现在注册层）', () => {
  const source = readFileSync(
    join(import.meta.dirname, '..', '..', 'src', 'packages', 'hydroutils', 'tools', 'plot.logic.js'),
    'utf8',
  )
  assert.ok(!/@deepseek-ai\//.test(source), 'logic 层不得 import DSH 包')
  assert.ok(!/node:fs|node:child_process/.test(source), 'logic 层不得直接接触 fs/子进程')
})

test('附加：map 的 latColumn/lonColumn 有默认值并下发给 Python', async () => {
  const { deps, calls } = makeDeps()
  await handlePlot({ kind: 'map', series: [{ inline: [1, 2], latColumn: 'latitude', lonColumn: 'longitude' }] }, deps)
  assert.equal(calls.invoke[0].params.series[0].latColumn, 'latitude')
  assert.equal(calls.invoke[0].params.series[0].lonColumn, 'longitude')

  const { deps: second, calls: secondCalls } = makeDeps()
  await handlePlot({ kind: 'map', series: [{ inline: [1, 2] }] }, second)
  assert.equal(secondCalls.invoke[0].params.series[0].latColumn, 'lat')
  assert.equal(secondCalls.invoke[0].params.series[0].lonColumn, 'lon')
})

test('附加：timeRange 透传、chineseFont 能力透传', async () => {
  const { deps, calls } = makeDeps()
  await handlePlot(
    { kind: 'timeseries', series: [series()], timeRange: ['2020-01-01', '2020-12-31'] },
    deps,
  )
  assert.deepEqual(calls.invoke[0].params.timeRange, ['2020-01-01', '2020-12-31'])
  assert.equal(calls.invoke[0].params.chineseFont, true)
})

/* ------------------------------------------------------------------ *
 * 边界条款（specs/08 §4 / specs/03 §3）
 * ------------------------------------------------------------------ */

test('TC-08-36 复用命中也要镜像：workspacePath 填回 images[]（specs/03 边界条款 B12）', async () => {
  const { deps, calls } = makeDeps({ find: { hit: true, meta: HIT_META } })
  const result = await handlePlot({ kind: 'timeseries', series: [series({ basinId: '001' })] }, deps)

  assert.equal(calls.mirror.length, 1, '命中路径必须调用 mirror（第二会话才能在工作区看到图）')
  expectPaths(calls.mirrorOptions[0], { workspaceRoot: '/ws' }, '镜像目标必须是本次会话工作区')
  assert.equal(result.images[0].workspacePath, `/ws/.dsh-hydrosystem/${HIT_META.artifactId}.png`)
})

test('TC-08-36b 命中但 meta 缺图片文件名：补 warning，不静默返回空 images', async () => {
  const broken = { ...HIT_META, files: [] }
  const { deps } = makeDeps({ find: { hit: true, meta: broken } })
  const result = await handlePlot({ kind: 'timeseries', series: [series()] }, deps)
  assert.deepEqual(result.images, [])
  assert.ok(
    result.warnings.some((warning) => /命中/.test(warning) && /prune|损坏/.test(warning)),
    `必须说明为什么没有 images 项：${JSON.stringify(result.warnings)}`,
  )
})

test('TC-08-37 separate 不拆 dataset：全部输入只在循环外解析一次', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot(
    {
      kind: 'timeseries',
      separate: true,
      series: [series({ basinId: 'b1' }), series({ basinId: 'b2' }), series({ basinId: 'b3' })],
    },
    deps,
  )
  assert.equal(calls.resolve.length, 1, 'dataset 必须只解析一次')
  const datasetId = result.dataset
  assert.match(datasetId, /^auto-/)
  assert.deepEqual(result.datasets, [datasetId], 'datasets 必须与 dataset 一致')
  for (const commit of calls.commit) {
    assert.equal(commit.dataset, datasetId, '每组的槽位必须落在同一个 dataset 下（不再各自派生）')
  }
})

test('TC-08-38 scatter 奇数条：必须 warning 点名被忽略的那条，不静默丢', async () => {
  const { deps } = makeDeps()
  const result = await handlePlot(
    {
      kind: 'scatter',
      series: [series({ label: 'obs' }), series({ label: 'sim' }), series({ label: 'orphan' })],
    },
    deps,
  )
  assert.ok(
    result.warnings.some((warning) => /没有配对/.test(warning) && /orphan/.test(warning)),
    `必须点名孤儿序列：${JSON.stringify(result.warnings)}`,
  )
})

test('TC-08-39 同族单位自动换算（方案 A）：mm/h + mm/3h 不再报错，系数随请求下发', async () => {
  const { deps, calls } = makeDeps()
  const result = await handlePlot(
    {
      kind: 'timeseries',
      series: [
        series({ unit: 'mm/h', basinId: 'b1' }),
        series({ unit: 'mm/3h', basinId: 'b2' }),
      ],
    },
    deps,
  )
  assert.equal(calls.invoke.length, 1, '同族单位应自动换算而不是拒绝')
  const params = calls.invoke[0].params
  const scales = params.series.map((item) => item.unitScale ?? 1)
  // 目标单位 = 第一条序列的 mm/h；mm/3h = 8 mm/d = 1/3 mm/h
  assert.equal(params.series[0].input.unit, 'mm/h')
  assert.equal(params.series[1].input.unit, 'mm/h')
  assert.equal(scales[0], 1)
  assert.ok(Math.abs(scales[1] - 1 / 3) < 1e-9, `mm/3h → mm/h 应为 1/3，实际 ${scales[1]}`)
  assert.deepEqual(result.images.length, 1)
})

test('TC-08-39a 同族单位自动换算：gal/s + m^3/s 允许，gal/s 乘以 0.003785411784', async () => {
  const { deps, calls } = makeDeps()
  await handlePlot(
    {
      kind: 'timeseries',
      series: [
        series({ unit: 'm^3/s', basinId: 'b1' }),
        series({ unit: 'gal/s', basinId: 'b2' }),
      ],
    },
    deps,
  )
  const params = calls.invoke[0].params
  assert.equal(params.series[1].input.unit, 'm^3/s')
  assert.ok(Math.abs((params.series[1].unitScale ?? 1) - 0.003785411784) < 1e-12)
})

test('TC-08-39b 未知单位与已知单位混用：拒绝（UNIT_MISMATCH），不再只 warning', async () => {
  const { deps, calls } = makeDeps()
  const error = await expectError(
    {
      kind: 'timeseries',
      series: [series({ unit: 'mm/d', basinId: 'b1' }), series({ unit: 'weird-unit', basinId: 'b2' })],
    },
    deps,
    'UNIT_MISMATCH',
  )
  assert.ok(Array.isArray(error.details.unknown))
  assert.match(String(error.details.hint), /统一|规范/)
  assert.equal(calls.invoke.length, 0, '单位无法核对时不得起 Python')
})

test('TC-08-40 legend / series label/style 进 content-key（会改像素）', async () => {
  const { deps, calls } = makeDeps()
  await handlePlot({ kind: 'timeseries', series: [series({ label: 'A', style: '-' })], legend: true }, deps)
  await handlePlot({ kind: 'timeseries', series: [series({ label: 'A', style: '-' })], legend: false }, deps)
  await handlePlot({ kind: 'timeseries', series: [series({ label: 'B', style: '--' })], legend: true }, deps)

  assert.equal(calls.find.length, 3)
  assert.equal(calls.find[0].params.legend, true)
  assert.equal(calls.find[1].params.legend, false, 'legend 必须进 find 的 params')
  assert.deepEqual(calls.find[0].params.series, [{ basinId: '001', label: 'A', style: '-' }])
  assert.deepEqual(calls.find[2].params.series, [{ basinId: '001', label: 'B', style: '--' }])
  assert.notDeepEqual(calls.find[0].params, calls.find[1].params)
  assert.notDeepEqual(calls.find[0].params, calls.find[2].params)
})
