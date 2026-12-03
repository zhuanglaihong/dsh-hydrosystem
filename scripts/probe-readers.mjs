// @ts-check
/**
 * scripts/probe-readers.mjs — 38 个 reader 别名的**能力矩阵实测**。
 *
 * 为什么要有这个脚本：单测只能证明「代码按我写的那样跑」，不能证明「另一族 reader 也能
 * 登记 / 给出可读的错误」。38 个别名里只有 camels_us 和 selfmade 有真实数据，其余的必须
 * 逐个确认「登记校验、能力声明、报错可读性」三件事，而不是假装它们都能读。
 *
 * 判据（对每个别名都记一行）：
 *   1. 不存在的目录 → 必须是 INVALID_INPUT，且消息里带路径（不是 INTERNAL / 不是裸异常）；
 *   2. 需要 timeUnit 的别名不给 timeUnit → 必须 INVALID_INPUT 并列出可用步长；
 *   3. 存在的空目录 → 登记成功与否，以及 ready / missing 说了什么；
 *   4. 登记成功后调 `hydro_catalog object_ids` → 记录真实结果或真实错误（这是「错误可读性」的实测）。
 *      **公开数据集只做 1–3 步**：它们的 reader 构造会触发下载（Caravan 11.7 GiB、CAMELS-US 10–20 GB），
 *      绝不会在探测脚本里碰。
 *
 * 不联网、不下载、不写用户的静态仓库：全部用临时 root（默认 `.probe-readers`），跑完可整体删除。
 *
 * 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/probe-readers.mjs [rootDir]
 */

import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { createNodeIo } from '../src/bridge/node-io.js'
import { normalizeConfig } from '../src/config.normalize.js'
import {
  ALL_READERS,
  READERS_REQUIRING_TIME_UNIT,
  TIME_UNITS,
  isPublicReader,
} from '../src/data/readers.js'
import { registerHydrodataset } from '../src/packages/hydrodataset/index.js'

const root = resolve(process.argv[2] ?? '.probe-readers')
rmSync(root, { recursive: true, force: true })
const workspace = process.cwd()

const config = normalizeConfig({
  dataRoot: join(root, 'plugin', 'data'),
  stateRoot: join(root, 'plugin', 'state'),
  cacheRoot: join(root, 'plugin', 'cache'),
  hydrosystemRoot: join(root, 'hydrosystem'),
  mirrorPlots: false,
  autoProvision: false,
})

// 让工具能拿到真实 venv 解释器：temp stateRoot 里没有 runtime.json 时，数据域工具会
// 一律报 ENV_NOT_READY（那是"环境没装"而不是"这个 reader 不支持"，会把能力矩阵测成一片同色）。
const realRuntime = join(homedir(), '.dsh', 'state', 'hydrosystem', 'runtime.json')
if (existsSync(realRuntime)) {
  mkdirSync(join(root, 'plugin', 'state'), { recursive: true })
  copyFileSync(realRuntime, join(root, 'plugin', 'state', 'runtime.json'))
}

const io = createNodeIo({
  logger: { info() {}, debug() {}, warn() {} },
  extraEnv: {
    MPLCONFIGDIR: join(root, 'plugin', 'cache', 'matplotlib'),
    PYTHONPYCACHEPREFIX: join(root, 'plugin', 'cache', 'pycache'),
  },
})

/** @type {Map<string, any>} */
const tools = new Map()
const fakeCtx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
  get(name) {
    if (name === 'workingDirectory') return { ensure: async () => workspace }
    return undefined
  },
  effect(fn) {
    return fn()
  },
}

registerHydrodataset(fakeCtx, { config, io })

const call = async (name, args) => {
  const definition = tools.get(name)
  if (!definition) throw new Error(`工具未注册：${name}`)
  return definition.execute(args, { agent: {}, signal: undefined })
}

/**
 * 把一次调用压成 `{ok, code, message}`：错误分「可读」与「不可读」两类。
 *
 * @param {() => Promise<any>} fn
 * @returns {Promise<{ok: boolean, code?: string, message?: string}>}
 */
async function attempt(fn) {
  try {
    await fn()
    return { ok: true }
  } catch (error) {
    const err = /** @type {any} */ (error)
    return {
      ok: false,
      code: typeof err?.code === 'string' ? err.code : '(无 code)',
      message: typeof err?.message === 'string' ? err.message : String(err),
    }
  }
}

/** 判定「这条错误对用户有没有用」：有 code 且消息不是空的内部异常。 */
function verdict(result) {
  if (result.ok) return 'ok'
  if (result.code === '(无 code)') return 'BAD(无错误码)'
  if (result.code === 'INTERNAL') return 'BAD(内部错误)'
  if (!result.message || result.message.length < 4) return 'BAD(无消息)'
  return result.code
}

const rows = []

for (const reader of ALL_READERS) {
  const id = `probe-${reader.replace(/_/g, '-')}`
  const dir = join(root, 'data', reader)
  const needsUnit = READERS_REQUIRING_TIME_UNIT.includes(reader)
  const base = { reader, public: isPublicReader(reader), needsUnit }

  // 1. 目录不存在
  const absent = await attempt(() => call('hydro_dataset', {
    action: 'register_local',
    id,
    reader,
    path: join(root, 'data', 'no-such-dir', reader),
    ...(needsUnit ? { timeUnit: '1D' } : {}),
  }))

  // 2. 需要 timeUnit 却不给
  const noUnit = needsUnit
    ? await attempt(() => call('hydro_dataset', {
      action: 'register_local',
      id,
      reader,
      path: dir,
    }))
    : null

  // 3. 存在的空目录
  mkdirSync(dir, { recursive: true })
  const emptyDir = await attempt(() => call('hydro_dataset', {
    action: 'register_local',
    id,
    reader,
    path: dir,
    ...(needsUnit ? { timeUnit: '1D' } : {}),
  }))
  const emptyPayload = emptyDir.ok
    ? await call('hydro_dataset', { action: 'status', id }).catch(() => null)
    : null

  // 4. 能力声明 + （非公开）实际调一次 object_ids 看错误可读性
  let catalogResult = null
  if (!base.public && emptyDir.ok) {
    catalogResult = await attempt(() => call('hydro_catalog', {
      action: 'object_ids',
      dataset: id,
      limit: 3,
    }))
  }

  // 收尾：删登记表（数据目录留在临时 root 里，整体删除由脚本结尾负责）
  await attempt(() => call('hydro_dataset', { action: 'remove', id }))

  rows.push({
    ...base,
    absent: verdict(absent),
    absentMsg: absent.message ?? '',
    noUnit: noUnit === null ? '-' : verdict(noUnit),
    emptyDir: verdict(emptyDir),
    emptyMsg: emptyDir.ok ? '' : (emptyDir.message ?? ''),
    ready: emptyPayload?.ready ?? null,
    missing: emptyPayload?.missing ?? null,
    catalog: catalogResult === null ? '-' : verdict(catalogResult),
    catalogMsg: catalogResult?.message ?? '',
  })
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
const pad = (value, width) => String(value).padEnd(width)
console.log('\nreader 别名的三件事：登记校验 / timeUnit 要求 / 空目录与能力声明\n')
console.log(
  pad('reader', 16), pad('public', 7), pad('unit?', 6),
  pad('缺目录', 18), pad('缺unit', 18), pad('空目录', 18), pad('object_ids', 18),
)
for (const row of rows) {
  console.log(
    pad(row.reader, 16), pad(String(row.public), 7), pad(String(row.needsUnit), 6),
    pad(row.absent, 18), pad(row.noUnit, 18), pad(row.emptyDir, 18), pad(row.catalog, 18),
  )
}

const bad = rows.filter((row) => [row.absent, row.noUnit, row.emptyDir, row.catalog]
  .some((value) => String(value).startsWith('BAD')))
console.log(`\n合计 ${rows.length} 个别名；错误不可读 ${bad.length} 个`)
for (const row of bad) {
  console.log('\n---', row.reader)
  console.log('  缺目录  :', row.absent, row.absentMsg)
  console.log('  缺unit  :', row.noUnit)
  console.log('  空目录  :', row.emptyDir, row.emptyMsg)
  console.log('  catalog :', row.catalog, row.catalogMsg)
}

// 空目录竟然直接 ready 的别名（对公开数据集是预期的：布局由上游决定；对自制是缺陷）
const selfMadeReadyWithEmptyDir = rows.filter((row) => !row.public && row.needsUnit && row.ready === true)
if (selfMadeReadyWithEmptyDir.length > 0) {
  console.log(
    '\n需要人工看：这些自制类 reader 在空目录上 ready=true →',
    selfMadeReadyWithEmptyDir.map((row) => row.reader).join(', '),
  )
}

const catalogErrors = rows.filter((row) => row.catalog !== '-' && row.catalog !== 'ok')
if (catalogErrors.length > 0) {
  console.log('\n非公开 reader 的 object_ids 错误消息（这是用户会看到的原文）：')
  for (const row of catalogErrors) console.log(`  ${row.reader}: [${row.catalog}] ${row.catalogMsg}`)
}

const available = `全部可用 reader（${ALL_READERS.length}）：${ALL_READERS.join(', ')}`
console.log(`\n${available}`)
console.log(`需要 timeUnit 的 reader：${READERS_REQUIRING_TIME_UNIT.join(', ')}（可用 ${TIME_UNITS.join(' / ')}）`)
console.log(`\nROOT=${root}（跑完可直接删除）`)