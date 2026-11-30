// @ts-check
/**
 * `hydro_workspace` 的**输出 schema 一致性**测试。
 *
 * 真实事故（2026-11-29 端到端验证发现，P0）：
 *   输出 schema 里 `base.source` 的枚举手写成 `['config','bundled','system']`，
 *   漏了 `'standalone'`；而逻辑层 `BASE_SOURCES` 允许它。
 *   于是当基底解释器来自 uv/pyenv/conda（最常见的情况之一）时，
 *   `hydro_workspace({action:'status'})` 被 harness 判成
 *   `"value" must match exactly one oneOf branch (matched 0)` —— 用户彻底失去环境入口，
 *   而当时的单测全绿（没有任何用例把真实输出喂给 schema 校验）。
 *
 * 本测试的做法：把 logic 的真实输出，用工具定义里**同一份** output.schema 校验一遍，
 * 并遍历 `BASE_SOURCES` 全集（而不是只测某一个来源）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

// 先注册模块解析垫片，再**动态**导入注册层：
// workspace.js 会 `import { defineTool } from '@deepseek-ai/dsh-tools'`，
// 该包由 DSH 安装提供，仓库里没有 node_modules。垫片只在本测试进程内生效。
import '../../test/shims/register-dsh-tools.mjs'

import { BASE_SOURCES, handleWorkspaceAction } from '../../src/packages/hydroutils/tools/workspace.logic.js'

const { createWorkspaceToolDefinition } = await import('../../src/packages/hydroutils/tools/workspace.js')

/* ------------------------------------------------------------------ *
 * 最小 JSON Schema 校验器（只覆盖本项目输出 schema 用到的关键字）
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} value
 * @param {any} schema
 * @param {string} path
 * @returns {string[]} 失败原因
 */
function validate(value, schema, path = '$') {
  if (schema === null || typeof schema !== 'object') return []

  // oneOf：必须恰好命中一支
  if (Array.isArray(schema.oneOf)) {
    const results = schema.oneOf.map((branch) => validate(value, branch, path))
    const passed = results.filter((errors) => errors.length === 0).length
    if (passed !== 1) {
      const detail = results.map((errors, index) => `[${index}] ${errors.join('; ')}`).join(' | ')
      return [`${path}: oneOf 命中 ${passed} 支（应恰好 1 支）：${detail}`]
    }
    return []
  }

  if (schema.const !== undefined && value !== schema.const) {
    return [`${path}: 期望常量 ${JSON.stringify(schema.const)}，实际 ${JSON.stringify(value)}`]
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${path}: ${JSON.stringify(value)} 不在枚举 ${JSON.stringify(schema.enum)} 内`]
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const ok = types.some((type) => type === actual || (type === 'integer' && Number.isInteger(value)))
    if (!ok) return [`${path}: 期望类型 ${types.join('|')}，实际 ${actual}`]
  }

  /** @type {string[]} */
  const errors = []

  if (Array.isArray(value)) {
    if (schema.items !== undefined) {
      value.forEach((item, index) => {
        errors.push(...validate(item, schema.items, `${path}[${index}]`))
      })
    }
    return errors
  }

  if (value !== null && typeof value === 'object') {
    const properties = schema.properties ?? {}
    for (const [name, propertySchema] of Object.entries(properties)) {
      const present = Object.hasOwn(value, name)
      if (!present) {
        if (/** @type {any} */ (propertySchema)?.required === true) {
          errors.push(`${path}.${name}: 必填但缺失`)
        }
        continue
      }
      // DSH 的 required 是属性上的布尔标记，校验时忽略它本身
      const { required: _required, ...rest } = /** @type {any} */ (propertySchema)
      errors.push(...validate(/** @type {any} */ (value)[name], rest, `${path}.${name}`))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) errors.push(`${path}.${key}: additionalProperties=false 不允许`)
      }
    }
  }

  return errors
}

/* ------------------------------------------------------------------ *
 * 造真实形状的 deps
 * ------------------------------------------------------------------ */

/**
 * @param {string} source - BASE_SOURCES 之一
 * @param {boolean} ready
 */
function createDeps(source, ready = true) {
  const env = ready
    ? {
      ready: true,
      env: {
        python: '/venv/bin/python',
        version: '3.12.12',
        base: { python: '/base/python3', version: '3.12.12', source },
        own: true,
      },
      hydroutils: { version: '0.2.0' },
      capabilities: { plotKinds: ['timeseries', 'scatter'], missing: [], chineseFont: true },
    }
    : {
      ready: false,
      env: { python: null, version: null, base: null, own: false },
      hydroutils: null,
      capabilities: { plotKinds: [], missing: [], chineseFont: false },
      provisioning: { active: true, stage: 'install', percent: 60 },
    }

  return {
    config: { dataRoot: '/data', stateRoot: '/state', retention: { plot: 30, diagnose: 90, convert: 7 } },
    env: { status: async () => env, ensure: async () => ({ ready: true, changed: { venvCreated: false, packagesInstalled: [], reused: true }, elapsedMs: 1 }) },
    artifacts: {
      list: async () => ({ items: [], total: 0 }),
      prune: async () => ({ deleted: [], skipped: 0, bytesFreed: 0, kept: 0, dryRun: true, removed: [] }),
    },
    datasets: { list: async () => [] },
  }
}

/* ------------------------------------------------------------------ *
 * 用例
 * ------------------------------------------------------------------ */

const definition = createWorkspaceToolDefinition(createDeps('standalone'))
const outputSchema = definition.output?.schema

test('工具定义暴露了输出 schema（否则本测试无意义）', () => {
  assert.ok(outputSchema !== undefined, 'workspace 工具必须声明 output.schema')
})

test('BASE_SOURCES 全集都能通过 status 的输出 schema 校验（曾漏 standalone）', async () => {
  for (const source of BASE_SOURCES) {
    const value = await handleWorkspaceAction({ action: 'status' }, createDeps(source))
    const errors = validate(value, outputSchema)
    assert.deepEqual(errors, [], `source=${source} 时 status 输出不符合 schema：\n${errors.join('\n')}`)
  }
})

test('环境未就绪 + 准备中：status 输出同样符合 schema', async () => {
  const value = await handleWorkspaceAction({ action: 'status' }, createDeps('config', false))
  assert.deepEqual(validate(value, outputSchema), [])
})

test('list / datasets / prune 分支输出符合 schema', async () => {
  for (const action of ['list', 'datasets', 'prune']) {
    const value = await handleWorkspaceAction({ action }, createDeps('system'))
    const errors = validate(value, outputSchema)
    assert.deepEqual(errors, [], `action=${action} 输出不符合 schema：\n${errors.join('\n')}`)
  }
})
/* ------------------------------------------------------------------ *
 * dataLayer（specs/10 §2.5）—— 必须用**真实** collectDataLayer 输出喂 schema
 * ------------------------------------------------------------------ */

import { createFakeIo } from '../support/fake-io.mjs'
import { collectDataLayer } from '../../src/data/doctor.js'

/**
 * 构造带数据层的 deps：`collect` 直接调用真实 `collectDataLayer`。
 * @param {{registered?: boolean}} [options]
 */
async function createDataLayerDeps(options = {}) {
  const io = createFakeIo({
    dirs: ['/hydro/dataset/my-basin/timeseries/1D'],
    json: {
      '/hydro/registry/datasets/my-basin.json': {
        schemaVersion: 1,
        id: 'my-basin',
        kind: 'selfmade',
        reader: 'selfmade',
        path: '/hydro/dataset/my-basin',
        timeUnits: ['1D'],
        basinCount: 3,
        timeRange: ['2018-01-01', '2018-12-31'],
      },
    },
    files: {
      '/state/locations.json': JSON.stringify({
        schemaVersion: 1,
        hydrosystemRoot: '/hydro',
        datasetsDir: '/hydro/dataset',
        registryDir: '/hydro/registry',
        calibrateDir: '/hydro/calibrate',
        artifactsDir: '/hydro/artifacts',
        dataRoot: '/data',
        stateRoot: '/state',
        cacheRoot: '/cache',
      }),
    },
  })

  const config = {
    hydrosystemRoot: '/hydro',
    datasetsDir: '/hydro/dataset',
    registryDir: '/hydro/registry',
    calibrateDir: '/hydro/calibrate',
    artifactsDir: '/hydro/artifacts',
    dataRoot: '/data',
    stateRoot: '/state',
    cacheRoot: '/cache',
    retention: { plot: 30, diagnose: 90, convert: 7, series: 30 },
  }

  const dataLayer = await collectDataLayer({
    config,
    io,
    // 解释器为空 → imports 三项为 null（「不知道」不是「失败」）
    interpreter: '',
    defaults: config,
    home: '/home/u',
  })

  const deps = createDeps('config')
  deps.config = { ...deps.config, ...config }
  deps.data = { collect: async () => dataLayer }
  return { deps, dataLayer, options }
}

test('dataLayer 真实体检输出能通过 status 的输出 schema 校验（含 imports:null 三态）', async () => {
  const { deps, dataLayer } = await createDataLayerDeps()
  assert.equal(dataLayer.imports.hydrodataset, null)

  const value = await handleWorkspaceAction({ action: 'status' }, deps)
  assert.equal(value.dataLayer !== null, true, 'status 必须带上 dataLayer')

  const errors = validate(value, outputSchema)
  assert.deepEqual(errors, [], `dataLayer 真实输出不符合 schema：\n${errors.join('\n')}`)
})

test('dataLayer 取不到时降级为 null，status 仍符合 schema（体检绝不阻塞主流程）', async () => {
  const deps = createDeps('standalone')
  deps.data = {
    collect: async () => {
      throw new Error('locations.json 不可读')
    },
  }
  const value = await handleWorkspaceAction({ action: 'status' }, deps)
  const errors = validate(value, outputSchema)
  assert.deepEqual(errors, [], `dataLayer 失败时 status 输出不符合 schema：\n${errors.join('\n')}`)
})
