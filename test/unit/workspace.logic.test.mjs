// @ts-check
/**
 * tools/workspace.logic.js 单元测试 —— specs/05 的 TC-05-01 … TC-05-15。
 *
 * 零 npm 依赖：只 import 仓库内部的纯模块（logic + bridge/errors）。
 * 所有 I/O 依赖（env / artifacts / datasets）都由本文件注入假实现，
 * 因此这些用例可以在没有 Python、没有产物库的环境里跑。
 *
 * 覆盖范围说明：
 *   - 工具层契约（handleWorkspaceAction 的入参与出参）在这里验证。
 *   - `workspace.js`（defineTool 包装层）被 DSH 依赖，按 specs/README 的分层
 *     不做单测；它的 description 文案以常量形式放在 logic.js，便于 TC-05-15 断言。
 */

import { test } from 'node:test'
import { expectPaths } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  handleWorkspaceAction,
  WORKSPACE_ACTIONS,
  WORKSPACE_CONCURRENCY,
  WORKSPACE_DESCRIPTION,
} from '../../src/packages/hydroutils/tools/workspace.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 测试夹具
 * ------------------------------------------------------------------ */

/** 默认配置：三个可清理类。 */
const CONFIG = {
  dataRoot: '/tmp/hydro/data',
  stateRoot: '/tmp/hydro/state',
  retention: { plot: 30, diagnose: 90, convert: 7 },
}

/** 环境就绪时的 env.status() 返回值（形状见 spec 04 §2）。 */
const READY_ENV = {
  ready: true,
  env: {
    python: '/tmp/hydro/data/venv/bin/python',
    version: '3.12.14',
    base: { python: '/usr/bin/python3', version: '3.12.14', source: 'system' },
    own: true,
  },
  hydroutils: { version: '0.2.0' },
  capabilities: { plotKinds: ['timeseries', 'scatter'], missing: [], chineseFont: true },
}

/** 环境未准备时的 env.status() 返回值。 */
const NOT_READY_ENV = {
  ready: false,
  env: { python: null, version: null, base: null, own: false },
  hydroutils: null,
  capabilities: { plotKinds: [], missing: ['matplotlib'], chineseFont: false },
}

/**
 * 构造一条产物摘要。
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, any>}
 */
function artifact(overrides = {}) {
  return {
    artifactId: 'demo/001/plot/timeseries-a1b2c3d4',
    dataset: 'demo',
    basins: ['001'],
    class: 'plot',
    kind: 'timeseries',
    createdAt: '2024-05-01T00:00:00Z',
    path: '/tmp/hydro/data/artifacts/demo/001/plot/timeseries-a1b2c3d4',
    bytes: 1024,
    ...overrides,
  }
}

/**
 * 按 spec 的「过滤条件 AND」语义筛产物；与真实产物层一样，**不做分页**
 * （分页是 logic 的职责，见 TC-05-09）。
 *
 * @param {Array<Record<string, any>>} items
 * @param {Record<string, any>} filter
 * @returns {{ items: Array<Record<string, any>>, total: number }}
 */
function filterArtifacts(items, filter) {
  const matched = items.filter((item) => (
    (filter.dataset === undefined || item.dataset === filter.dataset)
    && (filter.className === undefined || item.class === filter.className)
    && (filter.kind === undefined || item.kind === filter.kind)
    && (filter.basin === undefined || item.basins.includes(filter.basin))
  ))
  return { items: matched, total: matched.length }
}

/**
 * 构造注入了假实现的 deps，并记录每次调用，便于断言「有没有调用、传了什么」。
 *
 * @param {object} [options]
 * @param {() => Promise<any>} [options.status] - 假 env.status。
 * @param {(opts: any) => Promise<any>} [options.ensure] - 假 env.ensure。
 * @param {(filter: any) => Promise<any>} [options.list] - 假 artifacts.list。
 * @param {(filter: any) => Promise<any>} [options.prune] - 假 artifacts.prune。
 * @param {() => Promise<any[]>} [options.datasets] - 假 datasets.list。
 * @param {Record<string, any>} [options.config]
 * @returns {{ deps: any, calls: { status: number, ensure: any[], list: any[], prune: any[], datasets: number } }}
 */
function makeDeps({
  status = async () => NOT_READY_ENV,
  ensure = async () => {
    throw new Error('本用例不应调用 env.ensure')
  },
  list = async () => ({ items: [], total: 0 }),
  prune = async () => ({ removed: [], kept: 0, bytesFreed: 0 }),
  datasets = async () => [],
  config = CONFIG,
} = {}) {
  const calls = { status: 0, ensure: [], list: [], prune: [], datasets: 0 }
  const deps = {
    config,
    env: {
      status: async () => {
        calls.status += 1
        return status()
      },
      ensure: async (opts) => {
        calls.ensure.push(opts)
        return ensure(opts)
      },
    },
    artifacts: {
      list: async (filter) => {
        calls.list.push(filter)
        return list(filter)
      },
      prune: async (filter) => {
        calls.prune.push(filter)
        return prune(filter)
      },
    },
    datasets: {
      list: async () => {
        calls.datasets += 1
        return datasets()
      },
    },
  }
  return { deps, calls }
}

/**
 * 断言一个 Promise 以指定错误码的 HydroToolError 拒绝。
 *
 * @param {Promise<unknown>} promise
 * @param {string} code
 * @returns {Promise<HydroToolError>}
 */
async function expectHydroError(promise, code) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof HydroToolError, `应抛 HydroToolError，实际：${String(caught)}`)
  assert.equal(caught.code, code)
  return caught
}

/* ------------------------------------------------------------------ *
 * status
 * ------------------------------------------------------------------ */

test('TC-05-01 status：环境未准备时返回 ready:false、python:null，并提示 ensure', async () => {
  const { deps } = makeDeps()
  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.action, 'status')
  assert.equal(result.ready, false)
  assert.equal(result.env.python, null)
  assert.equal(result.env.own, false)
  assert.equal(result.hydroutils, null)
  // 提示必须把模型指向唯一自救入口
  assert.ok(result.hints.some((hint) => hint.includes('ensure')), `hints 应含 ensure：${result.hints}`)
  // 环境坏掉也要有产物统计字段（结构完整，模型可继续判断）
  assert.deepEqual(result.artifacts, { total: 0, bytes: 0, byDataset: {} })
})

test('TC-05-02 status：环境就绪时透传 own / plotKinds，并汇总产物占用', async () => {
  const items = [
    artifact({ artifactId: 'demo/001/plot/a', dataset: 'demo', bytes: 2048 }),
    artifact({ artifactId: 'demo/001/plot/b', dataset: 'demo', bytes: 1024 }),
    artifact({ artifactId: 'other/002/diagnose/c', dataset: 'other', class: 'diagnose', kind: 'metrics', bytes: 512 }),
  ]
  const { deps, calls } = makeDeps({
    status: async () => READY_ENV,
    list: async (filter) => {
      assert.deepEqual(filter.config, CONFIG, 'status 汇总产物时应带上 config')
      return filterArtifacts(items, filter)
    },
  })

  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.ready, true)
  assert.equal(result.env.own, true)
  assert.equal(result.env.version, '3.12.14')
  expectPaths(result.env.base, { python: '/usr/bin/python3', version: '3.12.14', source: 'system' })
  assert.deepEqual(result.hydroutils, { version: '0.2.0' })
  assert.ok(result.capabilities.plotKinds.length > 0)
  assert.equal(result.capabilities.chineseFont, true)
  // 产物汇总
  assert.equal(result.artifacts.total, 3)
  assert.equal(result.artifacts.bytes, 2048 + 1024 + 512)
  assert.deepEqual(result.artifacts.byDataset, { demo: 2, other: 1 })
  assert.deepEqual(result.hints, [], '就绪时不应有多余提示')
  assert.equal(calls.list.length, 1)
})

test('TC-05-03 status：环境层抛异常时不抛错，降级为未就绪并附异常摘要', async () => {
  const { deps } = makeDeps({
    status: async () => {
      throw new Error('runtime.json 损坏：Unexpected token')
    },
  })

  // 关键断言：绝不向模型抛错（R2）
  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.ready, false)
  assert.equal(result.env.python, null)
  assert.equal(result.capabilities.unknown, true)
  const hints = result.hints.join('\n')
  assert.ok(hints.includes('Unexpected token'), `hints 应含异常摘要：${hints}`)
  assert.ok(hints.includes('ensure'), `hints 应指向 ensure：${hints}`)
})

test('TC-05-03b status：产物层抛异常也不抛错，统计降级为零并在 hints 说明', async () => {
  const { deps } = makeDeps({
    status: async () => READY_ENV,
    list: async () => {
      throw new Error('artifacts 目录不可读')
    },
  })

  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.ready, true)
  assert.deepEqual(result.artifacts, { total: 0, bytes: 0, byDataset: {} })
  assert.ok(result.hints.join('\n').includes('artifacts 目录不可读'))
})

/* ------------------------------------------------------------------ *
 * ensure
 * ------------------------------------------------------------------ */

test('TC-05-04 ensure：已就绪时幂等复用，不重复安装且耗时 < 200ms', async () => {
  const { deps, calls } = makeDeps({ status: async () => READY_ENV })

  const startedAt = Date.now()
  const result = await handleWorkspaceAction({ action: 'ensure' }, deps)
  const wallMs = Date.now() - startedAt

  assert.equal(result.ready, true)
  assert.equal(result.changed.reused, true)
  assert.equal(result.changed.venvCreated, false)
  assert.deepEqual(result.changed.packagesInstalled, [])
  assert.ok(result.elapsedMs < 200, `elapsedMs 应 < 200：${result.elapsedMs}`)
  assert.ok(wallMs < 200, `真实耗时应 < 200ms：${wallMs}`)
  assert.equal(calls.ensure.length, 0, '已就绪时不得调用 env.ensure（R3 幂等）')
  assert.equal(result.env.own, true)
})

test('TC-05-05 ensure：锁被占时返回 busy:true、ready:false，并提示稍后重试', async () => {
  const { deps, calls } = makeDeps({
    status: async () => NOT_READY_ENV,
    ensure: async () => ({
      ready: false,
      busy: true,
      changed: { venvCreated: false, packagesInstalled: [], reused: false },
      elapsedMs: 12,
      warnings: [],
    }),
  })

  const result = await handleWorkspaceAction({ action: 'ensure' }, deps)

  assert.equal(result.action, 'ensure')
  assert.equal(result.busy, true)
  assert.equal(result.ready, false)
  assert.ok(result.hints.some((hint) => hint.includes('稍后')), `hints 应含「稍后」：${result.hints}`)
  assert.equal(calls.ensure.length, 1)
  // 不排队、不阻塞：把 config 交给环境层即可，不在这里等待
  assert.deepEqual(calls.ensure[0].config, CONFIG)
})

test('TC-05-05b ensure：安装成功后回读状态并透传 changed / warnings', async () => {
  let installed = false
  const { deps } = makeDeps({
    status: async () => (installed ? READY_ENV : NOT_READY_ENV),
    ensure: async () => {
      installed = true
      return {
        ready: true,
        changed: { venvCreated: true, packagesInstalled: ['hydroutils==0.2.0'], reused: false },
        elapsedMs: 1234,
        warnings: ['已使用镜像源'],
      }
    },
  })

  const result = await handleWorkspaceAction({ action: 'ensure' }, deps)

  assert.equal(result.ready, true)
  assert.equal(result.changed.venvCreated, true)
  assert.deepEqual(result.changed.packagesInstalled, ['hydroutils==0.2.0'])
  assert.equal(result.changed.reused, false)
  assert.equal(result.elapsedMs, 1234)
  assert.deepEqual(result.warnings, ['已使用镜像源'])
  assert.equal(result.env.own, true, '安装后应回读环境状态')
  assert.ok(result.hints.length > 0)
})

/* ------------------------------------------------------------------ *
 * action 校验
 * ------------------------------------------------------------------ */

test('TC-05-06 action 非法：抛 INVALID_INPUT 并列出五个合法 action', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(handleWorkspaceAction({ action: 'nope' }, deps), 'INVALID_INPUT')

  for (const action of WORKSPACE_ACTIONS) {
    assert.ok(error.message.includes(action), `message 应列出 ${action}：${error.message}`)
  }
  assert.deepEqual(error.details.allowed, [...WORKSPACE_ACTIONS])
  assert.equal(error.details.received, 'nope')
})

test('TC-05-06b action 缺失：同样抛 INVALID_INPUT', async () => {
  const { deps } = makeDeps()
  const error = await expectHydroError(handleWorkspaceAction({}, deps), 'INVALID_INPUT')
  for (const action of WORKSPACE_ACTIONS) assert.ok(error.message.includes(action))
})

/* ------------------------------------------------------------------ *
 * list
 * ------------------------------------------------------------------ */

/** list 用例共用的三条产物：跨两个 dataset，createdAt 故意乱序返回。 */
const LIST_FIXTURE = [
  artifact({ artifactId: 'a/001/plot/old', dataset: 'a', createdAt: '2024-01-01T00:00:00Z', bytes: 100 }),
  artifact({ artifactId: 'b/002/diagnose/newest', dataset: 'b', basins: ['002'], class: 'diagnose', kind: 'metrics', createdAt: '2024-03-01T00:00:00Z', bytes: 300 }),
  artifact({ artifactId: 'a/001/plot/mid', dataset: 'a', createdAt: '2024-02-01T00:00:00Z', bytes: 200 }),
]

test('TC-05-07 list：total===3、按 createdAt 倒序、字段齐全', async () => {
  const { deps, calls } = makeDeps({
    list: async (filter) => filterArtifacts(LIST_FIXTURE, filter),
  })

  const result = await handleWorkspaceAction({ action: 'list' }, deps)

  assert.equal(result.action, 'list')
  assert.equal(result.total, 3)
  assert.deepEqual(result.items.map((item) => item.artifactId), [
    'b/002/diagnose/newest',
    'a/001/plot/mid',
    'a/001/plot/old',
  ])
  for (const item of result.items) {
    assert.deepEqual(Object.keys(item).sort(), [
      'artifactId', 'basins', 'bytes', 'class', 'createdAt', 'dataset', 'kind', 'path',
    ])
  }
  // 默认分页参数
  assert.equal(result.offset, 0)
  assert.equal(result.limit, 20)
  assert.deepEqual(calls.list[0].config, CONFIG)
})

test('TC-05-08 list：dataset 过滤生效，total 是过滤后的数量', async () => {
  const { deps, calls } = makeDeps({
    list: async (filter) => filterArtifacts(LIST_FIXTURE, filter),
  })

  const result = await handleWorkspaceAction({ action: 'list', dataset: 'a' }, deps)

  assert.equal(calls.list[0].dataset, 'a')
  assert.equal(result.total, 2)
  assert.deepEqual(result.items.map((item) => item.artifactId), ['a/001/plot/mid', 'a/001/plot/old'])
  for (const item of result.items) assert.equal(item.dataset, 'a')
})

test('TC-05-16 list：损坏产物计入 skippedCorrupt，hint 给 prune 自救路径（D6）', async () => {
  const { deps } = makeDeps({
    list: async () => ({
      items: [artifact()],
      total: 1,
      skippedCorrupt: 2,
    }),
  })

  const result = await handleWorkspaceAction({ action: 'list' }, deps)
  assert.equal(result.items.length, 1, '正常产物照常返回')
  assert.equal(result.skippedCorrupt, 2, '损坏数量必须回显，不能静默漏报')
  const joined = result.hints.join('\n')
  assert.match(joined, /损坏/, 'hint 必须说明有产物元数据损坏')
  assert.match(joined, /prune/, 'hint 必须给出 prune 自救路径')
  assert.ok(!/diagnose/.test(joined), '不得给“先运行 diagnose”这种误导性提示')
})

test('TC-05-16b list：没有损坏产物时不出现 skippedCorrupt 字段', async () => {
  const { deps } = makeDeps({ list: async () => filterArtifacts(LIST_FIXTURE, {}) })
  const result = await handleWorkspaceAction({ action: 'list' }, deps)
  assert.equal(Object.hasOwn(result, 'skippedCorrupt'), false)
})

test('TC-05-08b list：多个过滤条件为 AND 关系', async () => {
  const { deps, calls } = makeDeps({
    list: async (filter) => filterArtifacts(LIST_FIXTURE, filter),
  })

  const result = await handleWorkspaceAction(
    { action: 'list', dataset: 'b', class: 'diagnose', kind: 'metrics', basin: '002' },
    deps,
  )

  assert.deepEqual(calls.list[0], {
    config: CONFIG,
    dataset: 'b',
    basin: '002',
    className: 'diagnose',
    kind: 'metrics',
  })
  assert.equal(result.total, 1)
  assert.equal(result.items[0].artifactId, 'b/002/diagnose/newest')
})

test('TC-05-09 list：limit/offset 分页，回显 offset/limit 并给出翻页提示', async () => {
  const five = Array.from({ length: 5 }, (_, index) => artifact({
    artifactId: `demo/001/plot/n${index + 1}`,
    dataset: 'demo',
    createdAt: `2024-01-0${index + 1}T00:00:00Z`,
    bytes: (index + 1) * 10,
  }))
  const { deps } = makeDeps({ list: async (filter) => filterArtifacts(five, filter) })

  const result = await handleWorkspaceAction({ action: 'list', limit: 2, offset: 2 }, deps)

  assert.equal(result.limit, 2)
  assert.equal(result.offset, 2)
  assert.equal(result.total, 5)
  // 倒序后第 3、4 条
  assert.deepEqual(result.items.map((item) => item.artifactId), [
    'demo/001/plot/n3',
    'demo/001/plot/n2',
  ])
  assert.ok(result.hints.some((hint) => hint.includes('offset=4')), `应提示继续翻页：${result.hints}`)
})

test('TC-05-09b list：limit 夹到 1–200，空结果给可执行提示', async () => {
  const { deps } = makeDeps({ list: async (filter) => filterArtifacts(LIST_FIXTURE, filter) })

  const small = await handleWorkspaceAction({ action: 'list', limit: 0 }, deps)
  assert.equal(small.limit, 1)
  assert.equal(small.items.length, 1)

  const huge = await handleWorkspaceAction({ action: 'list', limit: 9999 }, deps)
  assert.equal(huge.limit, 200)

  const empty = await handleWorkspaceAction({ action: 'list', dataset: 'missing' }, deps)
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.items, [])
  assert.ok(empty.hints.some((hint) => hint.includes('plot')), '应指出产物来源')
})

test('TC-05-09c list 无结果时文案与事实一致：diagnose 不落产物', async () => {
  const { deps } = makeDeps({ list: async () => ({ items: [], total: 0 }) })
  const result = await handleWorkspaceAction({ action: 'list', class: 'diagnose' }, deps)
  const hint = result.hints.join('\n')

  assert.ok(hint.includes('不落产物'), `必须说明指标结果不落产物：${hint}`)
  assert.ok(hint.includes('plot') && hint.includes('convert'), `必须指出真正的产物来源：${hint}`)
  assert.equal(/先运行\s*diagnose/.test(hint), false, `不得让用户去运行不落产物的 diagnose：${hint}`)
})

/* ------------------------------------------------------------------ *
 * prune
 * ------------------------------------------------------------------ */

test('TC-05-10 prune：dryRun:true 只列清单，明确告知未删除', async () => {
  const { deps, calls } = makeDeps({
    prune: async (filter) => ({
      removed: filter.dryRun ? ['demo/001/plot/expired'] : [],
      kept: 2,
      bytesFreed: 4096,
    }),
  })

  const result = await handleWorkspaceAction({ action: 'prune', dryRun: true }, deps)

  assert.equal(result.action, 'prune')
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.removed, ['demo/001/plot/expired'])
  assert.equal(calls.prune[0].dryRun, true, '必须把 dryRun 透传给产物层')
  assert.ok(result.hints.some((hint) => hint.includes('未删除')), `应说明未删除：${result.hints}`)
})

test('TC-05-11 prune：默认真删，bytesFreed>0 且 kept 反映未超期项', async () => {
  const { deps, calls } = makeDeps({
    prune: async () => ({ removed: ['demo/001/plot/a', 'demo/001/plot/b'], kept: 3, bytesFreed: 8192 }),
  })

  const result = await handleWorkspaceAction({ action: 'prune' }, deps)

  assert.equal(result.dryRun, false, 'dryRun 默认 false')
  assert.equal(calls.prune[0].dryRun, false)
  assert.deepEqual(result.removed, ['demo/001/plot/a', 'demo/001/plot/b'])
  assert.equal(result.kept, 3)
  assert.ok(result.bytesFreed > 0)
})

test('TC-05-12 prune：ttlDays 为 null / 0 的类绝不传给产物层', async () => {
  const config = {
    ...CONFIG,
    retention: { plot: 30, diagnose: 90, convert: 7, calibrate: null, model: 0 },
  }
  const { deps, calls } = makeDeps({
    config,
    prune: async () => ({ removed: [], kept: 5, bytesFreed: 0 }),
  })

  const result = await handleWorkspaceAction({ action: 'prune' }, deps)

  const filter = calls.prune[0]
  assert.deepEqual(filter.classes, ['plot', 'diagnose', 'convert'], '只保留可清理的类')
  assert.ok(!('calibrate' in filter.retention), 'null 类不得出现在传给产物层的保留策略里')
  assert.ok(!('model' in filter.retention), '0 天（永不删除）同样不得传入')
  assert.equal(filter.retention.plot, 30)
  assert.deepEqual(result.removed, [])

  // 显式指定一个永不删除的类：直接跳过，不调用产物层
  const second = makeDeps({
    config,
    prune: async () => ({ removed: [], kept: 0, bytesFreed: 0 }),
  })
  const skipped = await handleWorkspaceAction({ action: 'prune', class: 'calibrate' }, second.deps)
  assert.deepEqual(skipped.removed, [])
  assert.equal(second.calls.prune.length, 0, '永不删除的类不应触发清理')
  assert.ok(skipped.hints.some((hint) => hint.includes('永不')), `应说明永不删除：${skipped.hints}`)
})

test('TC-05-12b prune：无可删时提示保留策略', async () => {
  const { deps } = makeDeps({
    prune: async () => ({ removed: [], kept: 4, bytesFreed: 0 }),
  })

  const result = await handleWorkspaceAction({ action: 'prune' }, deps)
  const hints = result.hints.join('\n')
  assert.ok(hints.includes('没有超期产物'), `应说明没有超期产物：${hints}`)
  assert.ok(hints.includes('plot 30 天'), `应说明保留策略：${hints}`)
})

/* ------------------------------------------------------------------ *
 * datasets
 * ------------------------------------------------------------------ */

test('TC-05-13 datasets：注册表为空时返回空数组与说明，不报错', async () => {
  const { deps, calls } = makeDeps({ datasets: async () => [] })

  const result = await handleWorkspaceAction({ action: 'datasets' }, deps)

  assert.equal(result.action, 'datasets')
  assert.deepEqual(result.items, [])
  assert.equal(result.total, 0)
  assert.ok(result.hints.length > 0, '空登记表必须给说明')
  // 提示语必须与实现一致：datasets 读的是静态仓库里的登记表，没有登记就是空；
  // 不得暗示"会自动登记"，也不得出现里程碑代号。
  const hintText = result.hints.join('\n')
  assert.ok(hintText.includes('登记'), `提示应说明登记状态，实际：${hintText}`)
  assert.ok(hintText.includes('list'), `提示应指出可用的替代手段，实际：${hintText}`)
  assert.ok(hintText.includes('hydro_dataset'), `提示应指出如何登记数据集，实际：${hintText}`)
  assert.equal(hintText.includes('P8'), false, `提示不得出现内部里程碑代号：${hintText}`)
  assert.equal(calls.datasets, 1)
})

test('TC-05-13b datasets：非空时透传字段并统计 total', async () => {
  const { deps } = makeDeps({
    datasets: async () => [
      {
        id: 'demo',
        kind: 'selfmade',
        reader: 'selfmade',
        path: '/hydro/dataset/demo',
        basinCount: 2,
        timeRange: ['2020-01-01', '2020-12-31'],
        // 记录里可能还有别的字段（variables/createdAt 等），必须被丢掉
        variables: { streamflow: 'mm/d' },
      },
    ],
  })

  const result = await handleWorkspaceAction({ action: 'datasets' }, deps)

  assert.equal(result.total, 1)
  assert.deepEqual(result.items[0], {
    id: 'demo',
    kind: 'selfmade',
    reader: 'selfmade',
    path: '/hydro/dataset/demo',
    basinCount: 2,
    timeRange: ['2020-01-01', '2020-12-31'],
  })
  assert.deepEqual(result.hints, [])
})

/* ------------------------------------------------------------------ *
 * TC-04-29 —— 准备中的 status（specs/04 §3.5 A3/A7 · specs/05 §2.2）
 * ------------------------------------------------------------------ */

/** 环境未就绪且后台正在准备时的 env.status() 返回值。 */
const PROVISIONING_ENV = {
  ...NOT_READY_ENV,
  provisioning: { active: true, stage: 'install', percent: 60, etaSeconds: 95 },
}

test('TC-04-29 status：准备中返回 provisioning（阶段/百分比/剩余秒数），hint 说明无需操作', async () => {
  const { deps } = makeDeps({ status: async () => PROVISIONING_ENV })

  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.ready, false)
  assert.deepEqual(result.provisioning, { active: true, stage: 'install', percent: 60, etaSeconds: 95 })

  const hints = result.hints.join('\n')
  assert.ok(hints.includes('正在准备'), `hints 应说明正在准备：${hints}`)
  assert.ok(hints.includes('95'), `hints 应给出剩余时间：${hints}`)
  assert.ok(hints.includes('无需操作'), `hints 应说明无需操作：${hints}`)
  // A7：准备期间不得再要求用户/模型发起一次 ensure
  assert.equal(/action:'ensure'|action:"ensure"|action: 'ensure'/.test(hints), false, `准备中不得再提示 ensure：${hints}`)
})

test('TC-04-29 status：准备中但拿不到剩余时间 → 仍说明正在准备，不出现 ensure', async () => {
  const { deps } = makeDeps({
    status: async () => ({ ...NOT_READY_ENV, provisioning: { active: true, stage: 'venv', percent: 15, etaSeconds: null } }),
  })

  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.deepEqual(result.provisioning, { active: true, stage: 'venv', percent: 15, etaSeconds: null })
  const hints = result.hints.join('\n')
  assert.ok(hints.includes('正在准备'), hints)
  assert.equal(hints.includes('ensure'), false, `无剩余时间时也不得提示 ensure：${hints}`)
})

test('TC-04-29 status：没有进度（从未准备）→ provisioning 为 null，保留 ensure 自救提示', async () => {
  const { deps } = makeDeps()

  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.provisioning, null)
  assert.ok(result.hints.some((hint) => hint.includes('ensure')), `无进度时应指向 ensure：${result.hints}`)
})

test('TC-04-29 status：环境就绪时 provisioning 为 null（不展示历史进度）', async () => {
  const { deps } = makeDeps({
    status: async () => ({ ...READY_ENV, provisioning: { active: true, stage: 'install', percent: 60, etaSeconds: 30 } }),
  })

  const result = await handleWorkspaceAction({ action: 'status' }, deps)

  assert.equal(result.ready, true)
  assert.equal(result.provisioning, null, '已就绪时不得展示准备中状态')
  assert.deepEqual(result.hints, [])
})

test('TC-04-29 status：inactive / 非法 provisioning 一律归一为 null', async () => {
  for (const provisioning of [null, undefined, {}, { active: false }, 'install', 42]) {
    const { deps } = makeDeps({
      status: async () => ({ ...NOT_READY_ENV, provisioning }),
    })
    const result = await handleWorkspaceAction({ action: 'status' }, deps)
    assert.equal(result.provisioning, null, `provisioning=${JSON.stringify(provisioning)} 应归一为 null`)
    assert.ok(result.hints.some((hint) => hint.includes('ensure')))
  }
})

/* ------------------------------------------------------------------ *
 * 并发安全标记与描述质量
 * ------------------------------------------------------------------ */

test('TC-05-14 WORKSPACE_CONCURRENCY：只读类可并发，写盘类不可', () => {
  assert.deepEqual(WORKSPACE_CONCURRENCY, {
    status: true,
    ensure: false,
    list: true,
    prune: false,
    datasets: true,
    // guide 只读常量表，不起子进程、不写盘
    guide: true,
  })
  assert.ok(Object.isFrozen(WORKSPACE_CONCURRENCY), '必须是冻结常量，防止运行时被改写')
  // 与 action 枚举一一对应，避免新增 action 时漏标
  assert.deepEqual(Object.keys(WORKSPACE_CONCURRENCY).sort(), [...WORKSPACE_ACTIONS].sort())
})

test('TC-05-17 description：datasets 不得承诺“已登记数据集”（W7）', () => {
  const datasetsLine = WORKSPACE_DESCRIPTION
    .split('\n')
    .find((line) => line.startsWith('- datasets：'))
  assert.ok(datasetsLine !== undefined, 'description 必须有 datasets 一行')
  assert.match(datasetsLine, /已登记/, `datasets 的描述必须说明读的是登记表：${datasetsLine}`)
  assert.match(datasetsLine, /hydro_dataset|登记/, 'datasets 的描述必须指出用 hydro_dataset 登记')
  assert.ok(
    !/自动登记|恒返回空/.test(datasetsLine),
    `不得声称会自动登记、也不得声称恒为空（登记表现已实现）：${datasetsLine}`,
  )
})

test('TC-05-15 description：含每个 action 各自一句用途，以及四条必备信息', () => {
  const lines = WORKSPACE_DESCRIPTION.split('\n')

  for (const action of WORKSPACE_ACTIONS) {
    const line = lines.find((candidate) => candidate.startsWith(`- ${action}：`))
    assert.ok(line !== undefined, `description 缺少 ${action} 的独立说明行`)
    const usage = line.slice(`- ${action}：`.length).trim()
    assert.ok(usage.length >= 8, `${action} 的用途应是一句完整说明，实际：${usage}`)
    assert.ok(/[。；]/.test(usage), `${action} 的用途应是完整句子：${usage}`)
  }

  assert.ok(WORKSPACE_DESCRIPTION.includes('分钟'), '必须说明 ensure 首次约需数分钟')
  assert.ok(WORKSPACE_DESCRIPTION.includes('网络'), '必须说明 ensure 需要网络')
  assert.ok(WORKSPACE_DESCRIPTION.includes('不会修改'), '必须说明 status 只读')
  assert.ok(WORKSPACE_DESCRIPTION.includes('$DSH_HOME'), '必须说明产物不在工作区')
  assert.ok(WORKSPACE_DESCRIPTION.includes('镜像'), '必须说明工作区只有图的镜像')
})
/* ------------------------------------------------------------------ *
 * 工具定义层静态检查（workspace.js 含 DSH import，不能 import；
 * 按 specs/README 的做法只做静态断言，保证「注册的定义」与「被测试的常量」是同一份）
 * ------------------------------------------------------------------ */

/** workspace.js 源码：静态断言用（不 import，避免 DSH 依赖进单测）。 */
const WORKSPACE_SOURCE = readFileSync(
  join(import.meta.dirname, '../../src/packages/hydroutils/tools/workspace.js'),
  'utf8',
)

test('TC-05-14b 静态检查：isConcurrencySafe 从 WORKSPACE_CONCURRENCY 查表，未写死字面量', () => {
  assert.ok(
    /import\s*\{[^}]*WORKSPACE_CONCURRENCY[^}]*\}\s*from\s*'\.\/workspace\.logic\.js'/.test(WORKSPACE_SOURCE),
    'workspace.js 必须从 logic 层 import WORKSPACE_CONCURRENCY（单一事实来源）',
  )
  assert.ok(WORKSPACE_SOURCE.includes('isConcurrencySafe'), '必须声明 isConcurrencySafe')
  assert.ok(
    /isConcurrencySafe[\s\S]{0,200}WORKSPACE_CONCURRENCY\[/.test(WORKSPACE_SOURCE),
    'isConcurrencySafe 必须从 WORKSPACE_CONCURRENCY 取值',
  )
  // 防止有人绕开常量直接写死标记
  assert.ok(!/ensure:\s*false/.test(WORKSPACE_SOURCE), 'workspace.js 不得写死并发标记')
})

test('TC-05-15b 静态检查：description 直接引用 WORKSPACE_DESCRIPTION，参数覆盖 spec §2.1', () => {
  assert.ok(
    /import\s*\{[^}]*WORKSPACE_DESCRIPTION[^}]*\}\s*from\s*'\.\/workspace\.logic\.js'/.test(WORKSPACE_SOURCE),
    'description 必须引用 logic 层的 WORKSPACE_DESCRIPTION',
  )
  assert.ok(/description:\s*WORKSPACE_DESCRIPTION/.test(WORKSPACE_SOURCE), 'defineTool 应直接用该常量作 description')

  const start = WORKSPACE_SOURCE.indexOf('parameters: {')
  const end = WORKSPACE_SOURCE.indexOf('output: {')
  assert.ok(start !== -1 && end > start, '应能找到 parameters 块')
  const block = WORKSPACE_SOURCE.slice(start, end)
  for (const key of ['action', 'dataset', 'basin', 'class', 'kind', 'limit', 'offset', 'dryRun']) {
    assert.ok(new RegExp(`\\n\\s+${key}: \\{`).test(block), `parameters 缺少 ${key}（spec §2.1）`)
  }
  for (const action of WORKSPACE_ACTIONS) {
    assert.ok(block.includes(`'${action}'`), `action 的 enum 缺少 ${action}`)
  }
  assert.ok(/dryRun:\s*\{[\s\S]*?default:\s*false/.test(block), 'dryRun 默认 false')
  assert.ok(/limit:\s*\{[\s\S]*?default:\s*20/.test(block), 'limit 默认 20')
})
