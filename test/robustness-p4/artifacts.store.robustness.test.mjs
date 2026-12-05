// @ts-check
/**
 * 产物库真实场景健壮性测试 —— specs/03 的边界与竞争条件（TC-P4-01 … 08）。
 *
 * 与既有测试的分工
 * ================
 * - `test/unit/artifacts.store.test.mjs`：用**内存假 fs** 覆盖 TC-03-13…18 的分支
 *   （复用命中、原子 rename、EXDEV 回退、meta 读写、list 过滤）。
 * - 本文件：**真实磁盘 + 真实 node io**，模拟"外部世界动手脚"的真实场景：
 *   并发提交、目录被删一半、meta 被手改、跨设备、极端 dataset 名。
 *
 * 内存假 fs 会把 `copyFile` 写成 `mkdirp(parentOf(target))`，因此天然掩盖
 * "真实 fs 不会替调用方建目录"的缺陷 —— TC-P4-04 就是这样被掩盖的。
 *
 * 红/绿口径
 * =========
 * - `[RED]` 是**复现缺陷**的用例：断言的是 spec 要求的行为，当前实现不满足。
 * - `[PIN]` 是 spec 未定义、按当前行为固化的灰色地带（本身是绿的），
 *   作用是防漂移，并作为"补 spec 条目"的依据。
 *
 * 临时文件全部在 `test/robustness-p4/.tmp/`，本文件结束时递归删除。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { sep, join } from 'node:path'

import { normalizeDatasetId } from '../../src/artifacts/layout.js'
import { pruneArtifacts } from '../../src/artifacts/prune.js'
import { resolveArtifactDir } from '../../src/artifacts/layout.js'
import { readMeta, writeMeta } from '../../src/artifacts/store.js'
import {
  cleanupTmp,
  commitPlot,
  errnoError,
  freshDir,
  makeArtifactEnv,
  prepareTmp,
  withFaults,
  writeText,
} from './helpers.mjs'

before(prepareTmp)
after(cleanupTmp)

/** 参与 content-key 的固定 plot 参数。 */
const PARAMS = Object.freeze({ kind: 'timeseries', layout: 'auto', separate: false, dpi: 150, format: 'png' })

/**
 * 在真实产物库里造一个"输入文件 + DataSpec 数组"。
 * @param {any} env
 * @param {string} [name]
 * @param {string} [text]
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function makeInputs(env, name = '001.csv', text = 'date,q\n2020-01-01,1\n2020-01-02,2\n') {
  const csv = await writeText(env.workspace, name, text)
  return [{ path: csv, column: 'q' }]
}

/**
 * 读取槽位 meta 并就地改写（模拟用户手工编辑）。
 * @param {string} slotDir
 * @param {(meta: any) => any} mutate
 * @returns {Promise<any>} 改写后的 meta
 */
async function mutateMeta(slotDir, mutate) {
  const metaPath = join(slotDir, 'meta.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  const next = mutate(meta)
  await writeFile(metaPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/** 槽位目录（artifactId → 绝对路径）。 */
function slotOf(env, artifactId) {
  return join(env.dataRoot, 'artifacts', ...artifactId.split('/'))
}

/* ================================================================== *
 * A1. 并发提交
 * ================================================================== */

test('TC-P4-01 同一输入并发提交 5 次：只落一份产物、结果一致、缓存目录不留半成品', async () => {
  const env = await makeArtifactEnv('c01')
  const inputs = await makeInputs(env)

  // 真的并发：5 个 staging 同时写、同时 rename 到同一个槽位。
  const payloads = Array.from({ length: 5 }, (_, index) => `PNG-PAYLOAD-${index}`)
  const metas = await Promise.all(
    payloads.map((payload) => commitPlot(env.store, { payload, params: PARAMS, inputs })),
  )

  const ids = new Set(metas.map((meta) => meta.artifactId))
  assert.equal(ids.size, 1, `并发提交必须落到同一 artifactId，实际：${[...ids].join(' / ')}`)
  assert.equal(new Set(metas.map((meta) => meta.contentKey)).size, 1, 'contentKey 必须一致')
  assert.equal(
    new Set(metas.map((meta) => meta.createdAt)).size,
    1,
    '并发后到者必须返回先到者的 meta（createdAt 应相同）',
  )

  const slotNames = await readdir(join(env.dataRoot, 'artifacts', 'demo', '001', 'plot'))
  assert.deepEqual(slotNames, [metas[0].artifactId.split('/').pop()], `同一 key 只允许一个槽位，实际：${slotNames}`)

  const slot = slotOf(env, metas[0].artifactId)
  assert.deepEqual(
    (await readdir(slot)).sort(),
    ['figure.png', 'meta.json'],
    '槽位内只允许载荷 + meta.json（不得留下 meta.json.tmp / 半成品）',
  )

  const written = await readFile(join(slot, 'figure.png'), 'utf8')
  assert.ok(payloads.includes(written), `落盘的必须是某一次调用的完整载荷，实际：${JSON.stringify(written)}`)
  const bytes = (await stat(join(slot, 'figure.png'))).size
  for (const meta of metas) {
    assert.equal(meta.files[0].bytes, bytes, 'meta.files 的字节数必须与磁盘一致')
  }

  const tmpLeft = await readdir(join(env.cacheRoot, 'tmp'))
  assert.deepEqual(tmpLeft, [], `提交完成后缓存目录不得残留 staging（实际：${tmpLeft.join(', ')}）`)
})

/* ================================================================== *
 * A2. 产物目录被外部删掉一半
 * ================================================================== */

test('TC-P4-02a [PIN] 删图留 meta：不复用，但 list 仍把缺载荷的产物当成存在', async () => {
  const env = await makeArtifactEnv('c02a')
  const inputs = await makeInputs(env)
  const meta = await commitPlot(env.store, { payload: 'PNG-BYTES', params: PARAMS, inputs })
  const slot = slotOf(env, meta.artifactId)
  await rm(join(slot, 'figure.png'))

  const find = await env.store.find({
    class: 'plot', kind: 'timeseries', dataset: 'demo', basins: ['001'], params: PARAMS, inputs,
  })
  assert.equal(find.hit, false, '载荷缺失时必须判定为未命中（specs/03 §3.1 第 3 条）')

  // [PIN] 当前 list 只读 meta，不校验载荷是否存在：仍报告 bytes=9 与 files[figure.png]。
  // 这是 specs/03 §2.6 未定义的灰区；报告里作为"list 会撒谎"的补 spec 依据。
  const listed = await env.store.list({})
  assert.equal(listed.total, 1, '当前行为：meta 可读就列出（哪怕载荷已被删）')
  assert.deepEqual(listed.items[0].files, [{ name: 'figure.png', bytes: 9 }])
})

test('TC-P4-02b [RED] 载荷被删后重新提交：不得静默返回"声称文件存在"的旧 meta', async () => {
  const env = await makeArtifactEnv('c02b')
  const inputs = await makeInputs(env)
  const first = await commitPlot(env.store, { payload: 'PNG-BYTES', params: PARAMS, inputs })
  const slot = slotOf(env, first.artifactId)
  await rm(join(slot, 'figure.png')) // 外部清理/崩溃留下的半残槽位

  /** @type {string|null} */
  let violation = null
  try {
    const rebuilt = await commitPlot(env.store, { payload: 'REBUILT-PAYLOAD', params: PARAMS, inputs })
    // 允许两种正确行为：真的把载荷装回去（写到磁盘），或明确报错交给 prune。
    for (const file of rebuilt.files) {
      if (!(await env.io.fs.exists(join(slot, file.name)))) {
        violation = 'commit 返回成功，但 meta.files 声明的载荷不在槽位里：'
          + `meta.files=${JSON.stringify(rebuilt.files)}；磁盘上只有 ${(await readdir(slot)).join(', ')}`
          + `（artifactDir=${slot}）`
      }
    }
  } catch (error) {
    assert.equal(
      error?.code,
      'INTERNAL',
      `损坏槽位重建失败时必须是 INTERNAL（提示 prune），实际 ${error?.code}: ${error?.message}`,
    )
  }
  assert.equal(
    violation,
    null,
    `${violation}。根因：commitArtifact 的并发回退（ENOTEMPTY）直接返回 readMeta() 的结果，`
    + '没有按 specs/03 §3.1 重新校验 contentKey 与载荷，于是"槽位存在但已损坏"被当成"另一会话先到"。',
  )

  // 无论哪条路径，都不应残留本次 staging。
  assert.deepEqual(await readdir(join(env.cacheRoot, 'tmp')), [], '失败/回退后不得残留 staging')
})

/* ================================================================== *
 * A3. meta 被手改
 * ================================================================== */

test('TC-P4-03a [RED] meta.json 的 contentKey 被手改：复用不复用正确，但重新提交会返回被改过的 meta', async () => {
  const env = await makeArtifactEnv('c03a')
  const inputs = await makeInputs(env)
  const first = await commitPlot(env.store, { payload: 'ORIGINAL', params: PARAMS, inputs })
  const slot = slotOf(env, first.artifactId)

  // 用户手工编辑 meta：contentKey 改成"另一个合法的 sha256:<64hex>"（槽位目录名不变）。
  const corrupted = await mutateMeta(slot, (meta) => ({
    ...meta,
    contentKey: `${meta.contentKey.slice(0, 7)}${'f'.repeat(64)}`,
  }))
  assert.notEqual(corrupted.contentKey, first.contentKey)

  const lookup = await env.store.find({
    class: 'plot', kind: 'timeseries', dataset: 'demo', basins: ['001'], params: PARAMS, inputs,
  })
  assert.equal(lookup.hit, false, 'meta.contentKey 与期望不符时必须未命中（specs/03 §3.1 第 2 条）')

  const rebuilt = await commitPlot(env.store, { payload: 'NEW-PAYLOAD', params: PARAMS, inputs })
  assert.equal(
    rebuilt.contentKey,
    lookup.contentKey,
    '重新提交后返回的 meta 必须描述本次请求的内容，而不是被手改的旧 meta：'
      + `期望 ${lookup.contentKey}，实际 ${rebuilt.contentKey}`,
  )
  assert.equal(
    await readFile(join(slot, 'figure.png'), 'utf8'),
    'NEW-PAYLOAD',
    '槽位里的载荷必须被本次重建替换',
  )
})

test('TC-P4-03b meta.json 被改成非法 JSON：复用/列表/清理全部跳过且不删目录', async () => {
  const env = await makeArtifactEnv('c03b')
  const inputs = await makeInputs(env)
  const meta = await commitPlot(env.store, { payload: 'PNG-BYTES', params: PARAMS, inputs })
  const slot = slotOf(env, meta.artifactId)
  await writeFile(join(slot, 'meta.json'), '{ this is not json', 'utf8')

  const find = await env.store.find({
    class: 'plot', kind: 'timeseries', dataset: 'demo', basins: ['001'], params: PARAMS, inputs,
  })
  assert.equal(find.hit, false, '坏 meta 必须视为未命中（readMeta 返回 null）')

  assert.equal((await env.store.list({})).total, 0, 'list 必须跳过坏 meta')

  const pruned = await pruneArtifacts({
    config: env.config,
    io: env.io,
    now: '2027-01-01T00:00:00.000Z',
    retention: { plot: 1 },
  })
  assert.deepEqual(pruned.deleted, [], '清理绝不能删 meta 损坏的目录')
  assert.equal(pruned.skipped, 1, '损坏目录必须计入 skipped')
  assert.ok(
    pruned.warnings.some((line) => /meta 不可读/.test(line)),
    `warnings 必须点名损坏的产物，实际：${JSON.stringify(pruned.warnings)}`,
  )
  assert.equal(await env.io.fs.exists(slot), true, '损坏目录必须原地保留，交给用户处理')
})

test('TC-P4-03c 删 meta 留图：未命中、list 跳过、重新提交报 INTERNAL 并指向 prune', async () => {
  const env = await makeArtifactEnv('c03c')
  const inputs = await makeInputs(env)
  const meta = await commitPlot(env.store, { payload: 'PNG-BYTES', params: PARAMS, inputs })
  const slot = slotOf(env, meta.artifactId)
  await rm(join(slot, 'meta.json')) // 只删 meta，figure.png 还在

  const find = await env.store.find({
    class: 'plot', kind: 'timeseries', dataset: 'demo', basins: ['001'], params: PARAMS, inputs,
  })
  assert.equal(find.hit, false, '没有 meta 就不可能命中')
  assert.equal((await env.store.list({})).total, 0, 'list 必须跳过没有 meta 的槽位')

  await assert.rejects(
    () => commitPlot(env.store, { payload: 'REBUILT', params: PARAMS, inputs }),
    (error) => {
      assert.equal(
        error.code,
        'INTERNAL',
        '槽位存在但 meta 不可读 → INTERNAL（specs/03 §4 最后一行），实际 '
          + `${error.code}: ${error.message}`,
      )
      assert.match(String(error.details?.hint), /prune/, 'hint 必须给出可执行的下一步（prune 清理）')
      return true
    },
  )
  assert.equal(await env.io.fs.exists(join(slot, 'figure.png')), true, 'INTERNAL 不得顺手删掉用户的残留数据')
})

/* ================================================================== *
 * A4. 跨设备（EXDEV）
 * ================================================================== */

test('TC-P4-04 [RED] rename 抛 EXDEV：回退复制必须成功落盘，且不留 staging', async () => {
  const env = await makeArtifactEnv('c04')
  const inputs = await makeInputs(env)
  const artifactsRoot = join(env.dataRoot, 'artifacts')
  const exdevIo = withFaults(env.io, {
    /** 只让"staging → 正式槽位"的 rename 跨设备失败；meta.json.tmp → meta.json 照常。 */
    rename: async (original, from, to) => {
      if (String(to).startsWith(artifactsRoot)) throw errnoError('EXDEV', 'EXDEV: cross-device link not permitted')
      return original(from, to)
    },
  })
  const { createArtifactStore } = await import('../../src/artifacts/store.js')
  const store = createArtifactStore({
    config: env.config,
    io: exdevIo,
    pluginVersion: '0.1.0',
    envFingerprint: async () => env.env,
  })

  /** @type {any} */
  let thrown
  let meta
  const staging = await store.newStaging()
  await writeFile(join(staging.dir, 'figure.png'), 'CROSS-DEVICE', 'utf8')
  try {
    meta = await store.commit({
      stagingDir: staging.dir,
      class: 'plot',
      kind: 'timeseries',
      dataset: 'demo',
      basins: ['001'],
      params: PARAMS,
      inputs,
      payloads: [{ name: 'figure.png', bytes: Buffer.byteLength('CROSS-DEVICE', 'utf8') }],
    })
  } catch (error) {
    thrown = error
  }
  const stagingLeft = await env.io.fs.exists(staging.dir)
  assert.equal(
    thrown,
    undefined,
    'EXDEV 必须回退为"逐文件复制 + 写 meta"（specs/03 §3.2），'
      + `实际抛出 ${thrown?.code}: ${thrown?.message}；失败后 staging 是否残留=${stagingLeft}`,
  )

  const slot = slotOf(env, meta.artifactId)
  assert.equal(await readFile(join(slot, 'figure.png'), 'utf8'), 'CROSS-DEVICE', '载荷必须已复制到槽位')
  const stored = await readMeta(slot, env.io)
  assert.ok(stored !== null, 'meta.json 必须已写入槽位')
  assert.deepEqual(stored.files, meta.files, 'meta.files 必须与落盘结果一致')
  assert.deepEqual(await readdir(join(env.cacheRoot, 'tmp')), [], '回退成功后 staging 必须清掉')
})

/* ================================================================== *
 * A7. 清理边界
 * ================================================================== */

/**
 * 造 N 份 createdAt 可控的 plot 产物。
 * @param {any} env
 * @param {string[]} createdAts
 * @returns {Promise<any[]>}
 */
async function seedPlots(env, createdAts) {
  const inputs = await makeInputs(env)
  /** @type {any[]} */
  const metas = []
  for (const [index, createdAt] of createdAts.entries()) {
    const meta = await commitPlot(env.store, {
      payload: `PNG-${index}`,
      params: { ...PARAMS, dpi: 100 + index },
      inputs,
      dataset: 'demo',
    })
    await mutateMeta(slotOf(env, meta.artifactId), (raw) => ({ ...raw, createdAt }))
    metas.push(meta)
  }
  return metas
}

test('TC-P4-07a ttl 为 0 / null：永不删除，计入 skipped', async () => {
  const env = await makeArtifactEnv('c07a')
  const metas = await seedPlots(env, [
    '2020-01-01T00:00:00.000Z',
    '2020-06-01T00:00:00.000Z',
  ])
  const now = '2026-11-29T00:00:00.000Z'

  for (const retention of [{ plot: 0 }, { plot: null }]) {
    const result = await env.store.prune({ retention, now })
    assert.deepEqual(result.deleted, [], `retention=${JSON.stringify(retention)} 时不得删除任何产物`)
    assert.equal(result.kept, metas.length, '全部计入 kept')
    assert.ok(result.skipped >= metas.length, `永不删除的产物必须计入 skipped，实际 ${result.skipped}`)
    for (const meta of metas) {
      assert.equal(await env.io.fs.exists(slotOf(env, meta.artifactId)), true, '目录必须还在')
    }
  }
})

test('TC-P4-07b ttl 正数：超期删除，bytesFreed 与载荷字节数一致', async () => {
  const env = await makeArtifactEnv('c07b')
  const metas = await seedPlots(env, [
    '2020-01-01T00:00:00.000Z',
    '2026-11-28T00:00:00.000Z',
  ])
  const result = await env.store.prune({ retention: { plot: 30 }, now: '2026-11-29T00:00:00.000Z' })

  assert.equal(result.deleted.length, 1, '只有 2020 年那份超期')
  assert.equal(result.deleted[0], metas[0].artifactId)
  assert.equal(await env.io.fs.exists(slotOf(env, metas[0].artifactId)), false, '超期目录必须被删除')
  assert.equal(await env.io.fs.exists(slotOf(env, metas[1].artifactId)), true, '未超期的必须保留')
  assert.equal(result.bytesFreed, Buffer.byteLength('PNG-0', 'utf8'), 'bytesFreed 必须按 meta.files 统计')
})

test('TC-P4-07c [BOUNDARY] ttl 为负数/非有限值：INVALID_INPUT，绝不退化成类默认去删产物', async () => {
  const env = await makeArtifactEnv('c07c')
  const metas = await seedPlots(env, ['2020-01-01T00:00:00.000Z'])

  for (const value of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => env.store.prune({ retention: { plot: value }, now: '2026-11-29T00:00:00.000Z' }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT', `retention.plot=${value} 必须是 INVALID_INPUT`)
        assert.match(error.message, /retention\.plot/, '错误必须点名字段')
        return true
      },
    )
    assert.equal(
      await env.io.fs.exists(slotOf(env, metas[0].artifactId)),
      true,
      `retention.plot=${value} 被拒绝时不得删除任何产物`,
    )
  }

  // null / 0 仍然表示"永不删"，计入 skipped。
  const keep = await env.store.prune({ retention: { plot: null }, now: '2026-11-29T00:00:00.000Z' })
  assert.deepEqual(keep.deleted, [])
  assert.equal(await env.io.fs.exists(slotOf(env, metas[0].artifactId)), true)
})

test('TC-P4-07d keepPerKey：同一 contentKey 的 3 份历史只留最新 2 份', async () => {
  const env = await makeArtifactEnv('c07d')
  const sharedKey = `sha256:${'ab'.repeat(32)}`
  /** @type {string[]} */
  const dirs = []
  const createdAts = [
    '2026-11-27T00:00:00.000Z',
    '2026-11-28T00:00:00.000Z',
    '2026-11-29T00:00:00.000Z',
  ]
  for (const [index, key8] of ['a1a1a1a1', 'b2b2b2b2', 'c3c3c3c3'].entries()) {
    const location = resolveArtifactDir({
      config: env.config,
      dataset: 'demo',
      basin: '001',
      className: 'plot',
      kind: 'timeseries',
      contentKey: `sha256:${key8.repeat(16)}`,
      scope: 'single-basin',
    })
    await mkdir(location.dir, { recursive: true })
    await writeFile(join(location.dir, 'figure.png'), 'X', 'utf8')
    await writeMeta(location.dir, {
      schemaVersion: 1,
      artifactId: location.artifactId,
      class: 'plot',
      kind: 'timeseries',
      dataset: 'demo',
      basins: ['001'],
      scope: 'single-basin',
      createdAt: createdAts[index],
      producer: { tool: 'hydro_plot', pluginVersion: '0.1.0' },
      contentKey: sharedKey,
      params: {},
      inputs: [],
      env: env.env,
      files: [{ name: 'figure.png', bytes: 1 }],
      ttlDays: 30,
    }, env.io)
    dirs.push(location.dir)
  }

  const result = await pruneArtifacts({
    config: env.config,
    io: env.io,
    now: '2026-11-29T12:00:00.000Z',
    retention: { plot: 30 },
  })
  assert.equal(result.deleted.length, 1, '同 key 3 份只删最旧 1 份')
  assert.deepEqual(result.deleted[0].reason, 'keepPerKey', '删除原因必须是 keepPerKey')
  assert.match(result.deleted[0].artifactId, /a1a1a1a1$/, '删的是 createdAt 最旧的那份')
  assert.equal(await env.io.fs.exists(dirs[0]), false)
  assert.equal(await env.io.fs.exists(dirs[1]), true)
  assert.equal(await env.io.fs.exists(dirs[2]), true)
})

/* ================================================================== *
 * A8. 极端 dataset / basin id
 * ================================================================== */

test('TC-P4-08 极端 dataset 名：全部 hash 成合法段，且落盘不越出 artifacts/', async () => {
  const env = await makeArtifactEnv('c08')
  const inputs = await makeInputs(env)
  const cases = [
    { raw: 'a'.repeat(300), why: '超长' },
    { raw: '中文数据集', why: '中文' },
    { raw: '.leading-dot', why: '`.` 开头' },
    { raw: '..', why: '`..` 片段' },
    { raw: 'a/b', why: '含分隔符' },
    { raw: 'A B C', why: '大写 + 空格' },
    { raw: 'x\u0000y', why: 'NUL 控制字符' },
  ]

  const root = join(env.dataRoot, 'artifacts')
  for (const { raw, why } of cases) {
    const id = normalizeDatasetId(raw)
    assert.match(id, /^ds-[0-9a-f]{8}$/, `${why} 的 dataset 必须 hash 成 ds-<hash8>，实际 ${id}`)
    assert.equal(normalizeDatasetId(raw), id, '同一输入必须得到同一 id（可复现）')

    const meta = await commitPlot(env.store, {
      payload: `PAYLOAD-${why}`,
      params: { ...PARAMS, dpi: 150 },
      inputs,
      dataset: raw,
    })
    assert.match(meta.artifactId, /^ds-[0-9a-f]{8}\/001\/plot\/timeseries-[0-9a-f]{8}$/)
    const resolved = await realpath(slotOf(env, meta.artifactId))
    assert.ok(
      resolved === root || resolved.startsWith(`${root}${sep}`),
      `${why} 的产物目录必须落在 artifacts/ 内，实际 ${resolved}`,
    )
  }

  // 合法 id 必须原样保留（不 hash），否则跨对话复用会失效。
  assert.equal(normalizeDatasetId('demo'), 'demo')
  assert.equal(normalizeDatasetId('camels-671'), 'camels-671')
})

test('TC-P4-08b basin / kind 里的路径穿越与分隔符：INVALID_INPUT，绝不落盘', async () => {
  const env = await makeArtifactEnv('c08b')
  const inputs = await makeInputs(env)

  for (const basins of [['../evil'], ['..'], ['a/b'], ['a\\b']]) {
    await assert.rejects(
      () => commitPlot(env.store, { payload: 'X', params: PARAMS, inputs, basins }),
      (error) => {
        assert.equal(error.code, 'INVALID_INPUT', `basins=${JSON.stringify(basins)} 必须是 INVALID_INPUT`)
        assert.ok(
          /路径段|分隔符|穿越/.test(error.message),
          `错误信息必须说明是路径语法问题，实际：${error.message}`,
        )
        return true
      },
    )
  }

  // 槽位目录名由 kind 拼出：kind 含分隔符同样必须尽早拒绝。
  const staging = await env.store.newStaging()
  await writeFile(join(staging.dir, 'figure.png'), 'X', 'utf8')
  await assert.rejects(
    () => env.store.commit({
      stagingDir: staging.dir,
      class: 'plot',
      kind: '../timeseries',
      dataset: 'demo',
      basins: ['001'],
      params: PARAMS,
      inputs,
      payloads: ['figure.png'],
    }),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    },
  )
  assert.equal(
    await env.io.fs.exists(join(env.dataRoot, 'artifacts', 'demo', '001')),
    false,
    '被拒绝的提交不得在 artifacts/ 下留下任何目录',
  )
})

/* ================================================================== *
 * A1 补充：并发 + force 不应产生两份目录
 * ================================================================== */

test('TC-P4-01b force:true 替换槽位后仍只有一份产物（不留 trash / 旧目录）', async () => {
  const env = await makeArtifactEnv('c01b')
  const inputs = await makeInputs(env)
  const first = await commitPlot(env.store, { payload: 'OLD', params: PARAMS, inputs })
  const slot = slotOf(env, first.artifactId)

  const second = await commitPlot(env.store, { payload: 'NEW', params: PARAMS, inputs, force: true })
  assert.equal(second.artifactId, first.artifactId, 'force 重建仍落在同一槽位（key 未变）')
  assert.equal(await readFile(join(slot, 'figure.png'), 'utf8'), 'NEW', '载荷必须换成新的')
  assert.deepEqual(await readdir(join(env.cacheRoot, 'tmp')), [], '不得残留 trash-* / staging')
  assert.deepEqual(
    (await readdir(join(env.dataRoot, 'artifacts', 'demo', '001', 'plot'))).length,
    1,
    '同 key 只允许一份目录',
  )
})

/* ================================================================== *
 * 复用：内容相同但 mtime 变了（mtime-size 策略的真实坑，固化语义）
 * ================================================================== */

test('TC-P4-01c [PIN] mtime-size 策略：touch 一下文件就 miss 并多出一份同内容产物', async () => {
  const env = await makeArtifactEnv('c01c')
  const inputs = await makeInputs(env)
  const first = await commitPlot(env.store, { payload: 'PNG-1', params: PARAMS, inputs })

  // 只改 mtime（touch），内容一字不改。
  const now = new Date(Date.now() + 60_000)
  const { utimes } = await import('node:fs/promises')
  await utimes(inputs[0].path, now, now)

  const find = await env.store.find({
    class: 'plot', kind: 'timeseries', dataset: 'demo', basins: ['001'], params: PARAMS, inputs,
  })
  assert.equal(
    find.hit,
    false,
    'mtime-size 是默认策略（specs/03 §2.4），touch 后必然 miss —— 这是有意的严格性',
  )
  const rebuilt = await commitPlot(env.store, { payload: 'PNG-1', params: PARAMS, inputs })
  assert.notEqual(rebuilt.artifactId, first.artifactId, 'mtime 进 content-key，touch 后是另一个槽位')
  assert.equal(
    (await readdir(join(env.dataRoot, 'artifacts', 'demo', '001', 'plot'))).length,
    2,
    '同内容两份产物是 mtime-size 的已知代价（可选 hashStrategy:"sha256" 规避）',
  )
})
