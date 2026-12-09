// @ts-check
/**
 * panel/register.test.mjs — 面板「登记已有数据集」直跑的单元测试。
 *
 * 这里的核心不是「能不能登记」（登记表自己有一整套测试），而是三条面板特有的承诺：
 * 1. 用户点完「登记」就结束了——不新开会话、不经过 agent；
 * 2. 目录名能推出 id 时不要让用户手填，公开数据集要认回上游别名；
 * 3. 失败必须给出**能照着改**的原因（code + hint），因为用户下一步要么自己改，
 *    要么点「让 agent 帮我」——没有原因他就只能干瞪眼。
 */

import assert from 'node:assert/strict'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'

import { ERROR_CODES, HydroToolError } from '../../src/bridge/errors.js'
import { createPanelService } from '../../src/panel/service.js'

/**
 * 一个内存里的假文件系统。
 *
 * `files` 的键是绝对路径，值是文件内容；值写成 `null` 表示这是一个目录。
 * 目录列表由键前缀推出来，所以只要把数据集骨架的文件全写进去就够了。
 *
 * @param {Record<string, string|null>} files
 */
function fakeIo(files) {
  /** @type {Array<{path: string, content: string}>} */
  const writes = []
  return {
    now: () => 1_700_000_000_000,
    env: {},
    logger: { warn() {}, info() {} },
    writes,
    fs: {
      async exists(path) {
        return Object.hasOwn(files, path)
      },
      async stat(path) {
        if (!Object.hasOwn(files, path)) {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        }
        const content = files[path]
        return {
          isDirectory: content === null,
          isFile: content !== null,
          size: content === null ? 0 : content.length,
          mtimeMs: 0,
        }
      },
      async readdir(path) {
        const prefix = path.endsWith(sep) ? path : path + sep
        /** @type {Set<string>} */
        const names = new Set()
        for (const key of Object.keys(files)) {
          if (key.startsWith(prefix) === false) continue
          const name = key.slice(prefix.length).split(sep)[0]
          if (name) names.add(name)
        }
        if (names.size === 0) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        return [...names].sort()
      },
      async readFile(path) {
        const content = files[path]
        if (typeof content !== 'string') throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        return content
      },
      async writeFile(path, content) {
        files[path] = String(content)
        writes.push({ path, content: String(content) })
      },
      async mkdir(path) {
        if (Object.hasOwn(files, path) === false) files[path] = null
      },
      async rename(from, to) {
        files[to] = files[from] ?? null
        delete files[from]
      },
      async realpath(path) {
        return path
      },
      async copyFile(from, to) {
        files[to] = files[from] ?? null
      },
      async rm(path) {
        delete files[path]
      },
      async readFileBytes(path) {
        return Buffer.from(String(files[path] ?? ''))
      },
    },
  }
}

// 测试里的绝对路径必须用真实盘符根：代码里会 resolve() 一次，
// 若这里写 POSIX 的 '/tmp'，Windows 上 resolve('\\tmp\\x') 会变成 'C:\\tmp\\x'，
// 假文件系统按字符串比对就永远查不到，测试会在 Windows 上假失败。
const ROOT = resolve(sep)
const registryDir = join(ROOT, 'data', 'registry')
const baseConfig = {
  datasetsDir: '/data/datasets',
  registryDir,
  artifactsDir: '/data/artifacts',
  calibrateDir: '/data/calibrate',
  cacheRoot: '/data/cache',
  stateRoot: '/data/state',
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
}

/**
 * 一份最小可读的自制数据集骨架（一个流域、日步长）。
 *
 * @param {string} root
 * @returns {Record<string, string|null>}
 */
function selfMadeTree(root) {
  return {
    [root]: null,
    [join(root, 'attributes')]: null,
    [join(root, 'attributes', 'attributes.csv')]: 'basin_id,area\nacc_mid,1200\n',
    [join(root, 'timeseries')]: null,
    [join(root, 'timeseries', '1D')]: null,
    // 上游硬要求：每个步长一份 units info（缺了上游会抛 StopIteration 而不是报错）。
    [join(root, 'timeseries', '1D_units_info.json')]: JSON.stringify({ flow: 'm^3/s' }),
    [join(root, 'timeseries', '1D', 'acc_mid.csv')]: 'time,flow\n2000-01-01,1.5\n2000-01-02,1.7\n2000-01-03,1.2\n',
  }
}

/**
 * @param {Record<string, string|null>} files
 * @param {{ready?: boolean}} [options]
 */
function makeService(files, options = {}) {
  const io = fakeIo(files)
  /** @type {string[]} */
  const calls = []
  const service = createPanelService({
    config: /** @type {any} */ (baseConfig),
    io: /** @type {any} */ (io),
    env: /** @type {any} */ ({
      status: async () => ({ ready: options.ready === true, python: null, script: null, missing: [] }),
      provision: async () => ({ ok: true }),
    }),
    artifacts: /** @type {any} */ ({ list: async () => ({ total: 0, items: [] }) }),
    data: /** @type {any} */ ({ collect: async () => ({ datasets: [] }) }),
    // 登记本身不应启动 Python。
    invoke: async (/** @type {string} */ script) => {
      calls.push(script)
      throw new HydroToolError(ERROR_CODES.INTERNAL, '测试里没有真解释器。')
    },
    logger: { info() {}, warn() {} },
  })
  return { service, io, calls }
}

test('目录名推 id：公开数据集认回上游别名，其余按目录名小写化', async () => {
  // 1) 公开数据集：目录名 CAMELS_US 必须认成上游别名 camels_us（reader 也随别名走）。
  const publicRoot = join(ROOT, 'tmp', 'CAMELS_US')
  const publicFiles = { [publicRoot]: null }
  const pub = makeService(publicFiles)
  const outcome = await pub.service.registerDataset({ path: publicRoot })
  assert.equal(outcome.dataset, 'camels_us', '目录名里的公开别名必须被认出来')
  const publicRecord = JSON.parse(String(publicFiles[join(registryDir, 'datasets', 'camels_us.json')]))
  assert.equal(publicRecord.reader, 'camels_us')

  // 2) 自制数据集：目录名原样小写化（不替用户猜），大小写与下划线都按原样保留。
  const root = join(ROOT, 'tmp', 'data', 'Acc-Mid')
  const files = selfMadeTree(root)
  const built = makeService(files)
  const result = await built.service.registerDataset({ path: root, dataType: 'selfmade' })
  assert.equal(result.dataset, 'acc-mid')
  assert.ok(files[join(registryDir, 'datasets', 'acc-mid.json')])
})

test('自制数据集：一次点击完成登记 + 就绪判定，不经过 agent', async () => {
  const root = join(ROOT, 'tmp', 'data', 'acc-mid')
  const files = selfMadeTree(root)
  const { service } = makeService(files)

  const result = await service.registerDataset({
    path: root,
    id: 'acc_mid',
    dataType: 'selfmade',
  })

  assert.equal(result.dataset, 'acc_mid')
  assert.equal(result.remote, false)
  assert.equal(result.registered === null, false)
  assert.equal(result.status?.ready, true, '骨架齐全时必须报就绪')
  assert.deepEqual(result.status?.timeUnits, ['1D'])
  // 登记表真的落盘了（不是只在内存里返回一个对象）。
  const record = JSON.parse(String(files[join(registryDir, 'datasets', 'acc_mid.json')]))
  assert.equal(record.id, 'acc_mid')
  assert.equal(record.path, root)
  assert.equal(record.reader, 'selfmade')
})

test('目录名比用户填的 id 更可信时，用户填的 id 仍然优先', async () => {
  const root = join(ROOT, 'tmp', 'data', 'acc-mid')
  const files = selfMadeTree(root)
  const { service } = makeService(files)

  const result = await service.registerDataset({ path: root, id: 'my_basin', dataType: 'selfmade' })
  assert.equal(result.dataset, 'my_basin')
  assert.ok(files[join(registryDir, 'datasets', 'my_basin.json')])
})

test('父目录包一层时自动指到数据集本体（descend-1），并把这件事说出来', async () => {
  const parent = join(ROOT, 'tmp', 'wrap')
  const root = join(parent, 'acc_mid')
  const files = { ...selfMadeTree(root), [parent]: null }
  const { service } = makeService(files)

  const result = await service.registerDataset({ path: parent, id: 'acc_mid', dataType: 'selfmade' })
  assert.equal(result.status?.ready, true)
  assert.equal(result.status?.path, root)
  const said = [...result.hints, ...result.warnings].join(' ')
  assert.match(said, /acc_mid/)
})

test('登记成功后由用户决定是否启动全量核查', async () => {
  const root = join(ROOT, 'tmp', 'data', 'acc-mid')
  const files = selfMadeTree(root)
  const { service, calls } = makeService(files, { ready: true })

  const result = await service.registerDataset({ path: root, id: 'acc_mid', dataType: 'selfmade' })
  assert.equal(result.dataset, 'acc_mid')
  assert.equal(result.check, null)
  assert.deepEqual(calls, [])
  assert.doesNotMatch(result.warnings.join(' '), /自查/)
})

test('路径不给、给相对路径、路径不存在：三种拒绝都要能照着改', async () => {
  const { service } = makeService({})

  await assert.rejects(
    service.registerDataset({}),
    (error) =>
      error instanceof HydroToolError &&
      error.code === ERROR_CODES.INVALID_INPUT &&
      /选一个文件夹/.test(error.message),
  )

  await assert.rejects(
    service.registerDataset({ path: 'data/acc-mid' }),
    (error) =>
      error instanceof HydroToolError &&
      error.code === ERROR_CODES.INVALID_INPUT &&
      /绝对路径/.test(error.message) &&
      typeof error.details?.hint === 'string',
  )

  await assert.rejects(
    service.registerDataset({ path: '/tmp/nope' }),
    (error) =>
      error instanceof HydroToolError &&
      error.code === ERROR_CODES.INVALID_INPUT &&
      /不存在或读不了/.test(error.message),
  )
})

test('给的是文件不是目录：明确拒绝，不要让它去当数据集读', async () => {
  const path = join(ROOT, 'tmp', 'data', 'flow.csv')
  const files = { [path]: 'time,flow\n2000-01-01,1\n' }
  const { service } = makeService(files)

  await assert.rejects(
    service.registerDataset({ path }),
    (error) => error instanceof HydroToolError && /不是一个文件夹/.test(error.message),
  )
})

test('id 不合法时告诉用户允许哪些字符', async () => {
  const root = join(ROOT, 'tmp', 'data', 'acc-mid')
  const files = selfMadeTree(root)
  const { service } = makeService(files)

  await assert.rejects(
    service.registerDataset({ path: root, id: 'Acc Mid!' }),
    (error) =>
      error instanceof HydroToolError &&
      error.code === ERROR_CODES.INVALID_INPUT &&
      /小写字母/.test(error.message),
  )
})

test('面板关闭后不再受理登记', async () => {
  const root = join(ROOT, 'tmp', 'data', 'acc-mid')
  const files = selfMadeTree(root)
  const { service } = makeService(files)
  const dispose = service.dispose?.() ?? null
  void dispose

  await assert.rejects(
    service.registerDataset({ path: root, id: 'acc_mid' }),
    (error) => error instanceof HydroToolError,
  )
})
