// @ts-check
/**
 * DataSpec 第三形态（`{dataset,basinId,variable}`）在四个消费工具里的接线（specs/12 TC-12-29…32）。
 *
 * 两层守护：
 *   1. **行为层**：`hydro_inspect` 走完整 handler，断言假 `resolveDataset` 被调用、
 *      并且下发给 Python 的是物化后的路径（而不是原始 dataset 字段）；
 *   2. **接线层**：另外三个工具的 logic 源码**必须**出现 `prepareDataSpec*` 调用——
 *      否则漏接的那个工具会把 `{dataset:…}` 当成"未知字段"静默忽略，
 *      而四个工具的参数表都已经声明了 `dataset`，用户看不出差别。
 */

import assert from 'node:assert/strict'
import { expectPaths } from '../support/paths.mjs'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { handleInspect } from '../../src/packages/hydroutils/tools/inspect.logic.js'
import {
  artifactsRootOf,
  isSpecPathAllowed,
  materializedRoot,
  materializedRoots,
  readableRoots,
} from '../../src/packages/hydroutils/tools/dataspec-roots.js'

/* ------------------------------------------------------------------ *
 * 1. 行为层：inspect 端到端
 * ------------------------------------------------------------------ */

/**
 * 假 Python 返回（形状对齐 python/inspect_data.py 的 data）。
 * @returns {any}
 */
function pyData() {
  return {
    rows: 2,
    timeRange: { start: '2020-01-01', end: '2020-01-02' },
    interval: '1d',
    columns: [
      { name: 'time', type: 'time', missingPct: 0, min: null, max: null },
      { name: 'value', type: 'number', unit: 'mm/d', missingPct: 0, min: 1, max: 2 },
    ],
    anomalies: [],
    warnings: [],
  }
}

/**
 * @param {Record<string, any>} options
 * @returns {any}
 */
function makeDeps({ resolveDataset, invokePython }) {
  const calls = { resolve: [], invoke: [] }
  return {
    calls,
    deps: {
      config: {
        maxInlineSamples: 4096,
        allowDataOutsideWorkspace: false,
        maxInputBytes: 268435456,
        // 物化 CSV 落在 cacheRoot/series 下，必须让边界检查认这个根（specs/12 §2.4）
        cacheRoot: '/cache/hydrosystem',
      },
      agent: { id: 'agent-test' },
      env: { async status() { return { ready: true } } },
      paths: { python: '/tmp/venv/bin/python', script: '/pkg/python/inspect_data.py' },
      workingDirectory: { async ensure() { return '/ws' } },
      resolveDataset: async (spec) => {
        calls.resolve.push(spec)
        return resolveDataset(spec)
      },
      async invokePython(options) {
        calls.invoke.push(options)
        return invokePython(options)
      },
    },
  }
}

test('TC-12-29 hydro_inspect：dataset 形态被物化成 path 再下发', async () => {
  const { deps, calls } = makeDeps({
    resolveDataset: async (spec) => ({
      path: '/cache/hydrosystem/series/abcdef0123456789.csv',
      column: 'value',
      timeColumn: 'time',
      dataset: spec.dataset,
      basinId: spec.basinId,
      variable: spec.variable,
      unit: 'mm/d',
    }),
    invokePython: async () => ({ ok: true, data: pyData(), artifacts: [], warnings: [] }),
  })

  const result = await handleInspect(
    { input: { dataset: 'my-basins', basinId: 'b1', variable: 'flow', timeRange: ['2020-01-01', '2020-01-02'] } },
    deps,
  )

  assert.equal(calls.resolve.length, 1, '必须先解析 dataset 形态')
  assert.deepEqual(calls.resolve[0], {
    dataset: 'my-basins',
    basinId: 'b1',
    variable: 'flow',
    timeRange: ['2020-01-01', '2020-01-02'],
  })
  assert.equal(calls.invoke.length, 1)
  const sent = calls.invoke[0].params.input
  assert.equal(sent.path, '/cache/hydrosystem/series/abcdef0123456789.csv')
  // 列名必须跟着换成物化后的列，否则 Python 找不到 flow 列
  assert.equal(sent.column, 'value')
  assert.equal(sent.timeColumn, 'time')
  assert.equal(sent.dataset, undefined, 'dataset 字段不该漏给 Python')
  assert.ok(result.rows >= 0)
})

test('TC-12-30 hydro_inspect：path 形态完全不触发物化', async () => {
  const { deps, calls } = makeDeps({
    resolveDataset: async () => {
      throw new Error('path 形态不该走物化')
    },
    invokePython: async () => ({ ok: true, data: pyData(), artifacts: [], warnings: [] }),
  })

  await handleInspect({ input: { path: 'data/q.csv' } }, deps)
  assert.equal(calls.resolve.length, 0)
  assert.equal(calls.invoke[0].params.input.path, resolve('/ws', 'data', 'q.csv'))
})

/* ------------------------------------------------------------------ *
 * 2. 接线层：四个工具都必须调用 prepareDataSpec*
 * ------------------------------------------------------------------ */

const LOGIC_FILES = {
  inspect: 'src/packages/hydroutils/tools/inspect.logic.js',
  diagnose: 'src/packages/hydroutils/tools/diagnose.logic.js',
  plot: 'src/packages/hydroutils/tools/plot.logic.js',
  convert: 'src/packages/hydroutils/tools/convert.logic.js',
}

for (const [name, relative] of Object.entries(LOGIC_FILES)) {
  test(`TC-12-31 ${name}.logic 必须调用 prepareDataSpec* 处理第三形态`, () => {
    const source = readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8')
    const usesPrepare = /prepareDataSpec(?:List)?\(/.test(source)
    const importsPrepare = /prepareDataSpec(?:List)?/.test(source)
    assert.ok(usesPrepare && importsPrepare, `${relative} 没有调用 prepareDataSpec*——dataset 形态会被静默忽略`)
    assert.match(source, /import \{[^}]*prepareDataSpec/, `${relative} 必须从 data/series-resolver.js 引入 prepareDataSpec*`)
  })
}

test('TC-12-32 四个工具的参数表都声明了 dataset / variable（timeRange 由共享模块给）', () => {
  for (const [name, relative] of Object.entries(LOGIC_FILES)) {
    const toolFile = relative.replace('.logic.js', '.js')
    const source = readFileSync(new URL(`../../${toolFile}`, import.meta.url), 'utf8')
    assert.match(
      source,
      /datasetSpecParameters\(\)/,
      `${name} 的 ${toolFile} 没有展开 datasetSpecParameters()——参数 schema 会拒收 dataset 字段`,
    )
  }
})

/* ------------------------------------------------------------------ *
 * 3. 边界豁免：插件物化缓存是可信根
 * ------------------------------------------------------------------ */

test('TC-12-33 物化缓存在工作区外，但必须被允许（否则 dataset 形态真跑必失败）', () => {
  const config = { cacheRoot: '/cache/hydrosystem' }
  const context = { workspaceRoot: '/ws', allowOutside: false, config }

  assert.equal(materializedRoot(config), '/cache/hydrosystem/series')
  assert.equal(isSpecPathAllowed('/cache/hydrosystem/series/abc.csv', context), true)
  assert.equal(isSpecPathAllowed('/ws/data/q.csv', context), true)
  // 只豁免 series 子目录，不放宽整个 cacheRoot
  assert.equal(isSpecPathAllowed('/cache/hydrosystem/matplotlib/font.json', context), false)
  // 工作区外、缓存外 → 拒绝
  assert.equal(isSpecPathAllowed('/etc/passwd', context), false)
  // 用户显式允许越界时一切放行
  assert.equal(isSpecPathAllowed('/etc/passwd', { ...context, allowOutside: true }), true)
  // 没有 cacheRoot（老配置）时不影响原有行为
  assert.equal(isSpecPathAllowed('/cache/hydrosystem/series/abc.csv', { workspaceRoot: '/ws', allowOutside: false }), false)
})

test('TC-12-34 前缀相同但不同目录不算在内（/ws-evil 不在 /ws 下）', () => {
  const context = { workspaceRoot: '/ws', allowOutside: false, config: { cacheRoot: '/cache/hydrosystem' } }
  assert.equal(isSpecPathAllowed('/ws-evil/q.csv', context), false)
  assert.equal(isSpecPathAllowed('/cache/hydrosystem/series-evil/q.csv', context), false)
})

test('TC-12-40 materializedRoots 返回要下发给 Python 的白名单（真机事故：只豁免 JS 侧不够）', () => {
  expectPaths(materializedRoots({ cacheRoot: '/cache/hydrosystem' }), ['/cache/hydrosystem/series'])
  assert.deepEqual(materializedRoots({}), [])
  assert.deepEqual(materializedRoots({ cacheRoot: 'relative/path' }), [])
})

test('TC-12-41 四个 Python 脚本都必须接受 allowedRoots 并据此放行', () => {
  const scripts = ['diagnose.py', 'inspect_data.py', 'plot.py', 'convert.py']
  for (const name of scripts) {
    const source = readFileSync(new URL(`../../src/packages/hydroutils/python/${name}`, import.meta.url), 'utf8')
    assert.match(source, /_EXTRA_ALLOWED_ROOTS = \(\)/, `${name} 缺少 _EXTRA_ALLOWED_ROOTS`)
    assert.match(source, /def _set_extra_allowed_roots\(/, `${name} 缺少 _set_extra_allowed_roots`)
    assert.match(source, /_set_extra_allowed_roots\(params\.get\('allowedRoots'\)\)/, `${name} 的 main 没有从请求里读 allowedRoots`)
    assert.match(source, /any\(_is_within\(resolved, item\) for item in _EXTRA_ALLOWED_ROOTS\)/, `${name} 的 _resolve_path 没有用白名单`)
  }
})

test('TC-12-42 四个工具的 logic 都必须把 allowedRoots 真正放进 Python 参数', () => {
  // 真机事故：plot 只把 allowedRoots 传进了 buildInvokeParams 的形参，
  // 忘了写进 params，于是 dataset 形态照样「path 越界」。
  for (const [name, relative] of Object.entries(LOGIC_FILES)) {
    const source = readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8')
    assert.match(source, /readableRoots\(/, `${name} 没有调用 readableRoots`)
    assert.match(
      source,
      /params\.allowedRoots = allowedRoots/,
      `${name} 计算了 allowedRoots 却没放进 params——Python 侧照样拒收`,
    )
  }
})

test('TC-12-43 产物库根目录也算可信来源（series 产物要能读回来喂 diagnose/plot）', () => {
  const config = { cacheRoot: '/cache/hydrosystem', artifactsDir: '/store/artifacts' }

  assert.equal(artifactsRootOf(config), '/store/artifacts')
  assert.equal(artifactsRootOf({}), null)
  assert.equal(artifactsRootOf({ artifactsDir: 'relative/artifacts' }), null)

  expectPaths(readableRoots(config), ['/cache/hydrosystem/series', '/store/artifacts'])
  expectPaths(readableRoots({ cacheRoot: '/c' }), ['/c/series'])
  assert.deepEqual(readableRoots({}), [])
  // 两者相同时不重复下发
  assert.deepEqual(
    readableRoots({ cacheRoot: '/x', artifactsDir: '/x/artifacts' }),
    ['/x/series', '/x/artifacts'],
  )

  const context = { workspaceRoot: '/ws', allowOutside: false, config }
  assert.equal(
    isSpecPathAllowed('/store/artifacts/live-basin/_multi/series/read-ts-3a2a89e7/data.csv', context),
    true,
    'hydro_series 的产物在产物库里，必须能读回来',
  )
  // 只豁免到 artifactsDir 这一层，不是整个 $DSH_HOME
  assert.equal(isSpecPathAllowed('/store/venv/bin/python', context), false)
  assert.equal(isSpecPathAllowed('/store/artifacts-evil/q.csv', context), false)
})
