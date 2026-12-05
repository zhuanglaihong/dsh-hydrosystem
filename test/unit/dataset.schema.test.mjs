// @ts-check
/**
 * `hydro_dataset` 的**输出 schema 一致性**测试（specs/11）。
 *
 * 与 `workspace.schema.test.mjs` 同一个病根：schema 与逻辑各写一份，单测只看逻辑
 * → 端到端才炸。这里把 `dataset.logic.js` 六个 action 的**真实输出**喂给
 * `dataset.js` 里**同一份** `output.schema` 校验，六个分支全覆盖。
 *
 * 覆盖的边界：
 *   - `register_local` 的就绪/未就绪两种 hint 形态与 warnings 有无；
 *   - `status` 的 `basinCount/timeRange/variables` 全 null（数据目录被删）与全有值；
 *   - `list` 的空态与含损坏登记表；
 *   - `download` 的「未确认」（downloaded 全零 + registered:null + requiresUserConsent）。
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

// workspace 一样：先垫 @deepseek-ai/dsh-tools 的解析，再动态导入注册层。
import '../../test/shims/register-dsh-tools.mjs'

import { handleDatasetAction } from '../../src/packages/hydrodataset/tools/dataset.logic.js'
import { validate } from '../support/schema-validator.mjs'
import { createFakeIo } from '../support/fake-io.mjs'

const { createDatasetToolDefinition } = await import('../../src/packages/hydrodataset/tools/dataset.js')

const DATASETS_DIR = resolve('/home/u/hydrosystem/dataset')
const REGISTRY_DIR = resolve('/home/u/hydrosystem/registry')
const config = { datasetsDir: DATASETS_DIR, registryDir: REGISTRY_DIR, installTimeoutMs: 60_000 }

const definition = createDatasetToolDefinition({ config, io: createFakeIo() })
const outputSchema = definition.output?.schema

test('工具定义暴露了输出 schema（否则本测试无意义）', () => {
  assert.ok(outputSchema !== undefined, 'hydro_dataset 必须声明 output.schema')
})

/**
 * @param {Record<string, string>} [files]
 * @param {string[]} [dirs]
 * @param {Record<string, unknown>} [json]
 */
function makeIo(files = {}, dirs = [], json = {}) {
  return createFakeIo({
    dirs: [DATASETS_DIR, REGISTRY_DIR, ...dirs],
    files,
    json,
    nowMs: Date.parse('2026-01-02T03:04:05.000Z'),
  })
}

/**
 * @param {any} io
 * @param {Record<string, unknown>} args
 * @param {Record<string, unknown>} [extraDeps]
 */
function run(io, args, extraDeps = {}) {
  return handleDatasetAction(args, { config, io, ...extraDeps })
}

/** @param {any} value @param {string} label */
function assertSchema(value, label) {
  const errors = validate(value, outputSchema)
  assert.deepEqual(errors, [], `${label} 输出不符合 schema：\n${errors.join('\n')}`)
}

const SELF_ROOT = join(DATASETS_DIR, 'my-basins')

/** 就绪的自制数据集目录。 */
function goodSelfmadeIo() {
  return makeIo(
    {
      [join(SELF_ROOT, 'attributes', 'attributes.csv')]: 'basin_id,area\nb1,120.5\nb2,85\n',
      [join(SELF_ROOT, 'timeseries', '1D', 'b1.csv')]: 'time,flow\n2020-01-01,1.5\n2020-01-02,2.5\n',
      [join(SELF_ROOT, 'timeseries', '1D', 'b2.csv')]: 'time,flow\n2020-01-01,1.2\n2020-01-02,2.2\n',
    },
    [SELF_ROOT, join(SELF_ROOT, 'attributes'), join(SELF_ROOT, 'timeseries'), join(SELF_ROOT, 'timeseries', '1D')],
  )
}

test('register_local 分支：就绪与未就绪两种输出都合 schema', async () => {
  const io = goodSelfmadeIo()
  const ok = await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: SELF_ROOT, timeUnit: '1D' })
  assertSchema(ok, 'register_local(ready)')

  // attributes.csv 缺 area → ready:false + hints 非空
  const badRoot = join(DATASETS_DIR, 'bad')
  const badIo = makeIo(
    { [join(badRoot, 'attributes', 'attributes.csv')]: 'basin_id,precip\nb1,1\n' },
    [badRoot, join(badRoot, 'attributes'), join(badRoot, 'timeseries')],
  )
  const bad = await run(badIo, { action: 'register_local', id: 'bad', reader: 'selfmade', path: badRoot, timeUnit: '1D' })
  assert.equal(bad.registered.ready, false)
  assertSchema(bad, 'register_local(not ready)')

  // 重复登记 → warnings 非空
  const again = await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: SELF_ROOT, timeUnit: '1D' })
  assert.ok(again.warnings.length > 0)
  assertSchema(again, 'register_local(warnings)')
})

test('create_template 分支合 schema', async () => {
  const io = makeIo()
  const value = await run(io, { action: 'create_template', path: join(DATASETS_DIR, 'fresh'), timeUnit: '3h', basins: ['b1'] })
  assertSchema(value, 'create_template')
})

test('list 分支：空态、有数据、含损坏登记表都合 schema', async () => {
  const empty = await run(makeIo(), { action: 'list' })
  assertSchema(empty, 'list(empty)')

  const io = goodSelfmadeIo()
  await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: SELF_ROOT, timeUnit: '1D' })
  io.files.set(join(REGISTRY_DIR, 'datasets', 'broken.json'), '{oops')
  const listed = await run(io, { action: 'list' })
  assert.equal(listed.skippedCorrupt, 1)
  assertSchema(listed, 'list(with corrupt)')
})

test('status 分支：字段全有值与全 null 都合 schema', async () => {
  const io = goodSelfmadeIo()
  await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: SELF_ROOT, timeUnit: '1D' })
  io.files.set(join(SELF_ROOT, 'timeseries', '1D_units_info.json'), JSON.stringify({ flow: 'mm/d' }))
  const full = await run(io, { action: 'status', id: 'my-basins' })
  assert.equal(full.dataset.ready, true)
  assertSchema(full, 'status(ready)')

  // 数据目录整体消失 → missing 非空、basinCount/timeRange/variables 全 null
  await io.fs.rm(SELF_ROOT)
  const gone = await run(io, { action: 'status', id: 'my-basins' })
  assert.equal(gone.dataset.ready, false)
  assert.equal(gone.dataset.basinCount, null)
  assert.equal(gone.dataset.timeRange, null)
  assert.equal(gone.dataset.variables, null)
  assertSchema(gone, 'status(missing)')
})

test('remove 分支合 schema', async () => {
  const io = goodSelfmadeIo()
  await run(io, { action: 'register_local', id: 'my-basins', reader: 'selfmade', path: SELF_ROOT, timeUnit: '1D' })
  const value = await run(io, { action: 'remove', id: 'my-basins' })
  assertSchema(value, 'remove')
})

test('download 分支：未确认（占位）与确认后都合 schema', async () => {
  const io = makeIo()
  const pending = await run(io, { action: 'download', dataset: 'caravan' })
  assert.equal(pending.registered, null)
  assertSchema(pending, 'download(pending consent)')

  const done = await run(makeIo(), { action: 'download', dataset: 'caravan', confirm: true }, {
    invoke: async () => ({ data: { bytes: 10, files: 2, basinCount: 5, timeRange: ['1980-01-01', '2020-12-31'] } }),
  })
  assert.notEqual(done.registered, null)
  assertSchema(done, 'download(done)')
})