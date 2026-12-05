// @ts-check
/**
 * hydro_diagnose 真实场景健壮性测试 —— "真实水文工作里会遇到、但现有测试没覆盖"的边界。
 *
 * 与既有测试的分工
 * ================
 * - `test/unit/diagnose.logic.test.mjs`：只覆盖参数形状与结果整形（specs/07 TC-07-01…12）。
 * - `test/python/test_diagnose.py`：只覆盖干净数据的核心流程（TC-07-13…20）。
 * - 本文件：**脏数据 / 数值陷阱 / 规模 / 路径**。不加 npm 依赖，只用 node:test +
 *   node 内置模块 + 仓库内模块。
 *
 * 为什么要起 Python 子进程
 * ========================
 * `diagnose.logic.js` 本身**不读文件**（R12：数据解析在 Python 侧）。CSV 的 BOM、
 * 千分位、占位符、时间格式、路径解析等全部发生在 `python/diagnose.py`。因此这里
 * 用 `test/robustness/python/driver.py` 把**真脚本**跑起来，只注入假 `stat_fn`
 * （与 `test/python/test_diagnose.py` 同一手法），其余走真实现：
 *
 *     node -B driver.py <request.json>   →  stdout 一行信封 + 真实退出码
 *
 * 断言口径
 * ========
 * - "预期失败"场景断言**具体错误码 + 模型能看懂的关键信息**（不是只 assert.throws）；
 * - 本文件最初用 `[RED]` 标记"复现真实缺陷、预期会红"的用例；这些缺陷已在
 *   specs/07 R13–R19 的修复中转绿，现在它们是**回归护栏**（标题保留原 TC-ID，
 *   断言已改为"正确行为"）。仍标 `[PIN]` 的用例是 spec 未定义的灰区，按当前
 *   行为固化，防止悄悄漂移。
 * - 标 `[PIN]` 的用例把当前"能算但可疑"的行为固化下来（spec 未定义的灰色地带），
 *   它们本身是绿的，作用是防止行为悄悄漂移，并作为补 spec 的依据。
 *
 * 运行：`node --test test/robustness/` 或 `npm test`。
 * 临时文件全部在 `test/robustness/.tmp/`，本文件结束时递归删除。
 */

import { test, before, after } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  handleDiagnose,
} from '../../src/packages/hydroutils/tools/diagnose.logic.js'
import { HydroToolError } from '../../src/bridge/errors.js'
import { invokePython } from '../../src/bridge/invoke.js'
import { createNodeIo } from '../../src/bridge/node-io.js'

/* ------------------------------------------------------------------ *
 * 环境与夹具
 * ------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const TMP_ROOT = join(HERE, '.tmp')
const DRIVER = join(HERE, 'python', 'driver.py')
const PY_CACHE = join(TMP_ROOT, 'pycache')

/** 可用 `DIAG_PYTHON` 指定解释器；默认系统 python3（3.9.6）。 */
const PYTHON = process.env.DIAG_PYTHON || 'python3'

/** 该机器是否有可用的 python3（没有则相关用例 skip，而不是假装通过）。 */
const PYTHON_OK = spawnSync(PYTHON, ['--version'], { encoding: 'utf8' }).status === 0

let requestSeq = 0

before(async () => {
  await mkdir(PY_CACHE, { recursive: true })
})

after(async () => {
  // 夹具与探针一律不外泄：结束后整棵 .tmp 删除。
  await rm(TMP_ROOT, { recursive: true, force: true })
})

/**
 * 为单个用例分配独立夹具目录（用例间不共享文件，避免互相污染）。
 * @param {string} name
 * @returns {Promise<string>}
 */
async function fixtureDir(name) {
  const dir = join(TMP_ROOT, name)
  await mkdir(dir, { recursive: true })
  return dir
}

/**
 * 在夹具目录里写一个文件（utf-8，**不做换行归一**，用来构造 CRLF / BOM）。
 * @param {string} dir
 * @param {string} name
 * @param {string} text
 * @returns {Promise<string>}
 */
async function writeFixture(dir, name, text) {
  const path = join(dir, name)
  await writeFile(path, text, 'utf8')
  return path
}

/**
 * 跑一次**真** `diagnose.py`：写请求信封 → 起子进程 → 解析 stdout 的一行 JSON。
 *
 * 请求体固定写入 `workspaceRoot`（specs/07 R15）：Python 侧要用它做 realpath 边界校验。
 * 夹具默认把整个 `.tmp` 当作会话工作区；需要验证"工作区之外"时显式传 `root`。
 *
 * @param {Record<string, any>} params - diagnose 的 params（observed/simulated/...）
 * @param {object} [options]
 * @param {string} [options.cwd] - 子进程工作目录（不再影响相对路径解析）
 * @param {string} [options.root] - 会话工作目录（默认 TMP_ROOT）
 * @param {boolean} [options.allowOutside] - allowDataOutsideWorkspace
 * @param {number} [options.maxInputBytes] - 输入大小上限
 * @param {'normal'|'nan'|'zero_division'|'missing_key'} [options.stat] - 注入的假 stat
 * @returns {Promise<{code: number, envelope: any, stderr: string, elapsedMs: number}>}
 */
async function runDiagnose(params, {
  cwd = REPO_ROOT,
  stat = 'normal',
  root = TMP_ROOT,
  allowOutside = false,
  maxInputBytes,
} = {}) {
  const dir = await fixtureDir('requests')
  requestSeq += 1
  const requestPath = join(dir, `request-${requestSeq}.json`)
  /** @type {Record<string, any>} */
  const payloadParams = {
    ...params,
    workspaceRoot: params.workspaceRoot ?? root,
    allowDataOutsideWorkspace: params.allowDataOutsideWorkspace ?? allowOutside,
  }
  if (maxInputBytes !== undefined && payloadParams.maxInputBytes === undefined) {
    payloadParams.maxInputBytes = maxInputBytes
  }
  await writeFile(
    requestPath,
    JSON.stringify({
      schemaVersion: 1,
      operation: 'diagnose',
      params: payloadParams,
      artifactDir: TMP_ROOT,
    }),
    'utf8',
  )

  const startedAt = Date.now()
  const proc = spawnSync(PYTHON, ['-B', DRIVER, requestPath], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      ...process.env,
      // 本机沙箱禁止写 ~/Library/Caches / 源码目录旁的 __pycache__
      PYTHONPYCACHEPREFIX: PY_CACHE,
      PYTHONDONTWRITEBYTECODE: '1',
      DIAG_FAKE_STAT: stat,
    },
  })
  const elapsedMs = Date.now() - startedAt

  assert.equal(proc.error, undefined, `python3 子进程启动失败：${proc.error?.message}`)
  const stdout = (proc.stdout ?? '').trim()
  assert.equal(
    stdout.split('\n').length,
    1,
    `diagnose.py 的 stdout 必须恰好一行信封 JSON，实际：${JSON.stringify(proc.stdout)}`,
  )
  let envelope
  try {
    envelope = JSON.parse(stdout)
  } catch {
    assert.fail(`stdout 不是合法 JSON：${JSON.stringify(stdout)}\nstderr: ${proc.stderr}`)
  }
  return { code: proc.status ?? -1, envelope, stderr: proc.stderr ?? '', elapsedMs }
}

/**
 * 断言失败信封的 code / 关键信息，并返回 error 块。
 * @param {{code: number, envelope: any}} result
 * @param {string} expectedCode
 * @returns {any}
 */
function expectEnvelopeError(result, expectedCode) {
  assert.equal(result.envelope?.ok, false, `应返回失败信封，实际：${JSON.stringify(result.envelope)}`)
  assert.equal(result.code, 2, `输入类错误退出码必须是 2，实际 ${result.code}`)
  const error = result.envelope.error
  assert.equal(error.code, expectedCode, `期望 ${expectedCode}，实际 ${error.code}：${error.message}`)
  assert.equal(error.retryable, false, '数据/参数类错误不应标记为可重试')
  return error
}

/** 从成功信封里取 data（并断言 ok）。 */
function expectEnvelopeOk(result) {
  assert.equal(result.envelope?.ok, true, `应成功，实际：${JSON.stringify(result.envelope)}`)
  assert.equal(result.code, 0, `成功退出码必须是 0，实际 ${result.code}`)
  return result.envelope.data
}

/**
 * 成功信封里的 warnings 在**信封顶层**（spec §3.2），不在 data 里。
 * 单独取值，避免用例误以为在 data.warnings。
 * @param {{envelope: any}} result
 * @returns {string[]}
 */
function warningsOf(result) {
  return Array.isArray(result.envelope?.warnings) ? result.envelope.warnings : []
}

/** 浮点近似断言（指标可能带 1e-15 级误差）。 */
function assertClose(actual, expected, message, tolerance = 1e-9) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= tolerance,
    `${message}：期望 ≈ ${expected}，实际 ${actual}`,
  )
}

/**
 * 构造 handleDiagnose 的假 deps（不碰 Python，只验证 JS 层行为）。
 *
 * @param {object} [options]
 * @param {(options: any) => Promise<any>} [options.invokePython]
 * @param {{maxInlineSamples?: number}} [options.config]
 * @returns {{deps: any, calls: any[]}}
 */
function makeLogicDeps({ invokePython: answer, config = { maxInlineSamples: 4096, allowDataOutsideWorkspace: false, maxInputBytes: 268435456 } } = {}) {
  /** @type {any[]} */
  const calls = []
  const deps = {
    config,
    // R15：path 相对会话工作目录解析；假服务固定返回 /ws。
    workingDirectory: { ensure: async () => '/ws' },
    env: { status: async () => ({ ready: true }) },
    paths: { python: '/fake/venv/bin/python', script: '/fake/diagnose.py' },
    async invokePython(options) {
      calls.push(options)
      if (answer) return answer(options)
      return {
        ok: true,
        data: { metrics: { NSE: 0.5, KGE: 0.5, RMSE: 0.5 }, nValid: 2, nMissing: 0 },
        artifacts: [],
        warnings: [],
      }
    },
  }
  return { deps, calls }
}

/* ================================================================== *
 * A. 真实数据的脏乱差
 * ================================================================== */

test('TC-R01a CSV 带 BOM + CRLF + 末行空行 + 列名带空格：应正确读出', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R01a')
  // BOM + CRLF + 列名前后的空格 + 末尾空行，是 Excel「另存为 CSV」的常见产物
  const obs = await writeFixture(
    dir,
    'obs.csv',
    '\ufeff date , q \r\n2020-01-01,1.0\r\n2020-01-02,2.0\r\n\r\n',
  )
  const sim = await writeFixture(
    dir,
    'sim.csv',
    '\ufeff date , q \r\n2020-01-01,1.1\r\n2020-01-02,2.1\r\n\r\n',
  )
  const data = expectEnvelopeOk(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
    metrics: ['NSE', 'RMSE', 'Bias'],
  }))
  assert.equal(data.nValid, 2, '末行空行不得被当成一条缺测记录')
  assert.equal(data.nMissing, 0)
  assertClose(data.metrics.RMSE, 0.1, 'BOM/CRLF/空格不得污染数值')
  assertClose(data.metrics.Bias, 0.1, 'Bias 应为 sim-obs 的均值差')
  assert.deepEqual(data.observed, { basinId: '', unit: '', samples: 2 })
})

test('TC-R01b CSV 数值列含未加引号的千分位逗号：字段数超表头 → DATA_PARSING_FAILED', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R01b')
  // 现实里很常见：Excel 导出的 "1,234" 未加引号，CSV 会把它拆成两格。
  // specs/07 R17：字段数多于表头列数即解析异常，禁止静默截断成 1.0。
  const obs = await writeFixture(dir, 'obs.csv', 'q\n1234\n1,234\n5\n6\n')
  const sim = { inline: [1234, 1234, 5, 6] }

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: sim,
    metrics: ['NSE', 'RMSE', 'Bias'],
  }), 'DATA_PARSING_FAILED')
  assert.match(error.message, /千分位|引号|字段/, '必须解释字段数超表头的常见原因')
  assert.equal(error.details.headerColumns, 1)
  assert.equal(error.details.fields, 2)
  assert.match(String(error.details.hint), /1,234|引号/, 'hint 要给出可执行的修法')
})

test('TC-R01c 占位符 NA/null 视为缺测：error 策略给出可执行建议，drop 策略成功', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R01c')
  const na = await writeFixture(dir, 'na.csv', 'q\n1\nNA\n3\n4\n')
  const nulls = await writeFixture(dir, 'null.csv', 'q\n1\nnull\n3\n4\n')

  // P0-a：无法解析即缺测（与 hydro_inspect 口径统一）。error 策略下失败，但 message
  // 必须是可执行的：说清有几个、示例是什么、两条出路（改空值 / drop）。
  const errorNa = expectEnvelopeError(await runDiagnose({
    observed: { path: na, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
  }), 'DATA_PARSING_FAILED')
  assert.match(errorNa.message, /无法解析/, 'message 必须说明这是"无法解析"（缺测），不是格式灾难')
  assert.match(errorNa.message, /NA/, 'message 必须点出示例值本身')
  assert.match(errorNa.message, /空值/, '必须提示可以改成空值')
  assert.match(errorNa.message, /drop/, '必须提示 missingPolicy:drop 这条出路')
  assert.equal(errorNa.details.nUnparseable, 1)
  assert.match(String(errorNa.details.hint), /空单元格|drop/, '必须给出可执行的下一步')

  const errorNull = expectEnvelopeError(await runDiagnose({
    observed: { path: nulls, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
  }), 'DATA_PARSING_FAILED')
  assert.match(errorNull.message, /null/)

  // drop 策略必须成功，并把 NA/null 计入 nMissing（旧实现这两种数据 drop 也救不了）。
  const droppedNa = expectEnvelopeOk(await runDiagnose({
    observed: { path: na, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
    missingPolicy: 'drop',
  }))
  assert.equal(droppedNa.nMissing, 1, 'NA 必须计入 nMissing')
  assert.equal(droppedNa.nValid, 3)

  const droppedNull = expectEnvelopeOk(await runDiagnose({
    observed: { path: nulls, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
    missingPolicy: 'drop',
  }))
  assert.equal(droppedNull.nMissing, 1, 'null 必须计入 nMissing')
})

test('TC-R01d GBK 编码的 CSV（Excel 中文版默认）：应报解析失败且信息可指向编码', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R01d')
  const path = join(dir, 'gbk.csv')
  // 手工写 GBK 字节：中文表头 + 数值。Node 无内置 GBK 编码，直接写已知字节。
  const gbkHeader = Buffer.from([0xc8, 0xd5, 0xc6, 0xda, 0x2c, 0xc1, 0xf7, 0xc1, 0xbf, 0x0a]) // "日期,流量\n"
  const body = Buffer.from('2020-01-01,1.0\n2020-01-02,2.0\n', 'ascii')
  await writeFile(path, Buffer.concat([gbkHeader, body]))

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path, column: 'q' },
    simulated: { inline: [1, 2] },
  }), 'DATA_PARSING_FAILED')
  assert.match(error.message, /utf-8|codec|decode/, '应说明是解码失败，而不是"列不存在"')
  assert.match(error.message, /另存为 UTF-8/, 'R16：message 必须给出可直接执行的修法')
  assert.equal(error.details.path, path, 'details.path 应回显解析失败的文件')
})

test('TC-R02a 空单元格：error 策略报缺测数，drop 策略剔除并计数', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R02a')
  const obs = await writeFixture(dir, 'obs.csv', 'q\n1\n\n3\n4\n') // 第 2 行是空行 → 缺测

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
    missingPolicy: 'error',
  }), 'DATA_PARSING_FAILED')
  assert.equal(error.details.nMissing, 1, 'details.nMissing 必须给出准确的缺测数')
  assert.match(error.message, /1 个缺测/)

  const data = expectEnvelopeOk(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
    missingPolicy: 'drop',
  }))
  assert.equal(data.nMissing, 1)
  assert.equal(data.nValid, 3)
  assert.equal(data.observed.samples, 4, 'samples 是剔除前的样本数')
})

test('TC-R02b 占位符 -9999：被静默当成有效观测计入 [PIN]', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R02b')
  // CAMELS / GRDC / 国内整编资料常用 -9999 表示缺测。当前没有哨兵值识别。
  const obs = await writeFixture(dir, 'sentinel.csv', 'q\n10\n12\n-9999\n14\n')
  const result = await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { inline: [10, 12, 13, 14] },
    metrics: ['NSE', 'Bias', 'RMSE'],
  })
  const data = expectEnvelopeOk(result)
  // 行为固化：nValid=4、Bias 被 -9999 拉偏到 2503；不自动识别哨兵值（spec Q4）。
  // R19 之后至少会有一条"含负值"提示——用户由此能看到可疑值，但不会被静默剔除。
  assert.equal(data.nValid, 4, '当前实现把 -9999 当成有效值（spec Q4：不自动识别哨兵）')
  assertClose(data.metrics.Bias, 2503, 'Bias 被 -9999 放大，说明该值参与了计算')
  const warnings = warningsOf(result)
  assert.equal(warnings.length, 1, 'R19 应就负值给出提示')
  assert.match(warnings[0], /负/)
})

/* ================================================================== *
 * B. 时间对齐的真实坑
 * ================================================================== */

test('TC-R03a 一侧 date、一侧 datetime：交集为空时应给出可执行的错误', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R03a')
  const obs = await writeFixture(dir, 'obs.csv', 'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
  const sim = await writeFixture(
    dir,
    'sim.csv',
    'date,q\n2020-01-01 00:00:00,1.1\n2020-01-02 00:00:00,2.2\n',
  )
  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
  }), 'DATA_PARSING_FAILED')
  assert.match(error.message, /没有交集/)
  assert.match(String(error.details.hint), /格式|时区/, 'hint 必须把"日期 vs 日期时间"列为怀疑对象')
})

test('TC-R04a 时间列有重复日期：error 点名日期，drop 保留首条且不静默错配（R13）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R04a')
  // 真实场景：日尺度文件里混进了两条同日记录（重复导出 / 子日尺度未聚合）。
  const obs = await writeFixture(
    dir,
    'obs.csv',
    'date,q\n2020-01-01,1.0\n2020-01-01,2.0\n2020-01-02,3.0\n',
  )
  const sim = await writeFixture(
    dir,
    'sim.csv',
    'date,q\n2020-01-01,1.1\n2020-01-01,2.2\n2020-01-02,3.3\n',
  )

  // 1) 默认 error 策略：不能静默挑一条配对，必须点名日期与次数。
  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
    metrics: ['Bias', 'NSE'],
  }), 'DATA_PARSING_FAILED')
  assert.match(error.message, /2020-01-01/)
  assert.match(error.message, /2 次|重复/)

  // 2) drop 策略：两侧各保留 2020-01-01 的首条 → 正确配对 Bias = 2.2 - 2.0 = 0.2。
  //    旧实现把模拟侧"同一天的第一条"复用给两条观测（Bias = -0.1667），这正是缺陷。
  const data = expectEnvelopeOk(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
    metrics: ['Bias', 'NSE'],
    missingPolicy: 'drop',
  }))
  assert.equal(data.nValid, 2)
  assertClose(
    data.metrics.Bias,
    0.2,
    'Bias 偏离说明重复日期的配对仍然错了（应为 2.2-2.0）',
  )
})

test('TC-R04b 重复日期不再虚报样本数：samples 取各侧真实行数（R14）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R04b')
  // 观测侧同日两条、模拟侧同日一条：旧实现把两侧 samples 都填成 pairs 长度，
  // 模拟侧凭空多出 1 个样本。
  const obs = await writeFixture(
    dir,
    'obs.csv',
    'date,q\n2020-01-01,1.0\n2020-01-01,2.0\n2020-01-02,3.0\n',
  )
  const sim = await writeFixture(dir, 'sim.csv', 'date,q\n2020-01-01,1.1\n2020-01-02,3.3\n')
  const data = expectEnvelopeOk(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
    missingPolicy: 'drop',
  }))

  assert.deepEqual(
    { observedSamples: data.observed.samples, simulatedSamples: data.simulated.samples },
    { observedSamples: 3, simulatedSamples: 2 },
    'samples 必须描述各自序列的真实行数（不含表头、不含对齐）',
  )
  assert.equal(data.nDropped, 1, '观测侧重复日期丢弃 1 行必须披露')
})

test('TC-R05a 观测与模拟时间范围只部分重叠：nDropped 与 samples 必须披露（R14）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R05a')
  const obs = await writeFixture(
    dir,
    'obs.csv',
    'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020-01-03,3.0\n2020-01-04,4.0\n',
  )
  const sim = await writeFixture(dir, 'sim.csv', 'date,q\n2020-01-02,2.2\n2020-01-03,3.3\n')
  const result = await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
  })
  const data = expectEnvelopeOk(result)

  assert.equal(data.nValid, 2)
  // 观测 4 行、模拟 2 行 → 交集 2 行；观测丢了 2 行，必须写进 nDropped 且带 warning。
  assert.equal(data.nDropped, 2)
  assert.equal(data.observed.samples, 4, 'samples 必须是观测文件真实行数')
  assert.equal(data.simulated.samples, 2)
  assert.ok(warningsOf(result).length > 0, 'nDropped>0 时必须有 warning')
})

test('TC-R03b 单文件内日期格式混杂 + timeRange：丢弃数必须披露（R14）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R03b')
  // R6 明确"按日期字符串比较"，所以 `2020/01/03` 落在 hyphen 区间之外是符合契约的；
  // 但丢掉的行必须有信号（R14），否则会被误读为整段时期的诊断。
  const obs = await writeFixture(
    dir,
    'obs.csv',
    'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020/01/03,3.0\n2020-01-04,4.0\n',
  )
  const sim = await writeFixture(
    dir,
    'sim.csv',
    'date,q\n2020-01-01,1.1\n2020-01-02,2.1\n2020-01-03,3.1\n2020-01-04,4.1\n',
  )
  const result = await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { path: sim, column: 'q' },
    timeRange: ['2020-01-01', '2020-01-04'],
  })
  const data = expectEnvelopeOk(result)
  assert.equal(data.nValid, 3, '斜杠格式那条不参与对齐')
  assert.equal(data.nDropped, 2, '观测/模拟各丢 1 行（斜杠日期在另一侧无对应）')
  assert.ok(warningsOf(result).length > 0, '必须披露被丢弃的行')
})

test('TC-R06a 两侧都无时间列且行数不同：INVALID_INPUT，绝不再静默截断', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const error = expectEnvelopeError(await runDiagnose({
    observed: { inline: [1, 2, 3] },
    simulated: { inline: [1.1, 2.1] },
  }), 'INVALID_INPUT')

  assert.match(error.message, /3/, 'message 必须给出观测侧长度')
  assert.match(error.message, /2/, 'message 必须给出模拟侧长度')
  assert.match(error.message, /timeColumn/, '必须提示补 timeColumn 按时间对齐')
  assert.match(error.message, /等长/, '必须提示先把数据裁到等长')
  assert.equal(error.retryable, false)
})

/* ================================================================== *
 * C. 数值陷阱
 * ================================================================== */

test('TC-R07a 观测全为 0（numpy 语义返回 NaN）：指标降级为 null 并 warning，不崩', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const result = await runDiagnose({
    observed: { inline: [0, 0, 0, 0] },
    simulated: { inline: [1, 2, 3, 4] },
    metrics: ['NSE', 'KGE', 'Corr'],
  }, { stat: 'nan' })
  const data = expectEnvelopeOk(result)
  assert.deepEqual(data.metrics, { NSE: null, KGE: null, Corr: null })
  assert.equal(data.nValid, 4, '样本仍然有效，只是指标无定义')
  const warnings = warningsOf(result)
  assert.equal(warnings.length, 3)
  for (const name of ['NSE', 'KGE', 'Corr']) {
    assert.ok(warnings.some((line) => line.includes(name)), `${name} 的 null 必须有 warning 解释`)
  }
  // 信封必须仍是合法 JSON（allow_nan=False）：NaN 字面量一旦漏出去，JS 侧会解析失败
  assert.equal(JSON.stringify(data).includes('NaN'), false)
})

test('TC-R07b 观测全为 0（上游除零抛异常）：按数据问题报 DATA_PARSING_FAILED（R19）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const result = await runDiagnose({
    observed: { inline: [0, 0, 0, 0] },
    simulated: { inline: [1, 2, 3, 4] },
    metrics: ['FHV'],
  }, { stat: 'zero_division' })

  // 数据退化（常量/全零）是输入问题，不是上游故障：退出码 2 + DATA_PARSING_FAILED。
  const error = expectEnvelopeError(result, 'DATA_PARSING_FAILED')
  assert.match(error.message, /division by zero/)
  const hint = String(error.details.hint)
  assert.match(hint, /全零|常量/, 'hint 必须指向真实原因（数据退化），而不是上游版本')
  assert.doesNotMatch(hint, /hydroutils 版本/)
})

test('TC-R08a 观测为常量：相关系数类指标无定义，降级为 null 而不是 0 或崩溃', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const data = expectEnvelopeOk(await runDiagnose({
    observed: { inline: [5, 5, 5, 5] },
    simulated: { inline: [4, 6, 5, 5] },
    metrics: ['NSE', 'KGE', 'Corr', 'Bias', 'RMSE'],
  }, { stat: 'nan' }))
  assert.equal(data.metrics.NSE, null)
  assert.equal(data.metrics.Corr, null)
  assertClose(data.metrics.Bias, 0, 'Bias 仍然可算')
  assertClose(data.metrics.RMSE, Math.SQRT1_2, 'RMSE 仍然可算（SSE=2, n=4）')
})

test('TC-R09a 含负流量（物理上不合理）：不改变指标，但必须写 warning（R19）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const result = await runDiagnose({
    observed: { inline: [1, -2, 3, 4] },
    simulated: { inline: [1, 2, 3, 4] },
    metrics: ['NSE', 'Bias'],
  })
  const data = expectEnvelopeOk(result)
  assert.equal(data.nValid, 4, '负流量仍参与计算（R19：只提示不改变指标）')
  const warnings = warningsOf(result)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /负/)
})

test('TC-R10a 极大值/极小值同现（1e-12 与 1e9）：不崩，且提示量级异常（R19）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  // 典型成因：obs 用 mm/d、sim 用 m3/s，且都没填 unit（单位检查因此不触发）。
  const result = await runDiagnose({
    observed: { inline: [1e-12, 2e-12, 3e-12, 4e-12] },
    simulated: { inline: [1e9, 2e9, 3e9, 4e9] },
    metrics: ['NSE', 'KGE', 'RMSE', 'Bias'],
  })
  const data = expectEnvelopeOk(result)
  assert.equal(data.nValid, 4)
  assert.ok(Number.isFinite(data.metrics.NSE), 'NSE 应是有限数（不能是 NaN/Infinity 字面量）')
  assert.ok(data.metrics.NSE < -1e6, `量级差 21 个数量级时 NSE 必然极端，实际 ${data.metrics.NSE}`)
  const warnings = warningsOf(result)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /量级|单位/)
})

test('TC-R10b CSV 里的 1e400（溢出为 inf）：按缺测处理（R18）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R10b')
  const obs = await writeFixture(dir, 'inf.csv', 'q\n1e400\n2\n3\n4\n')

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
    metrics: ['RMSE'],
  }), 'DATA_PARSING_FAILED')
  assert.equal(error.details.nMissing, 1, 'inf 与 NaN 同等对待')

  const data = expectEnvelopeOk(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
    metrics: ['RMSE'],
    missingPolicy: 'drop',
  }))
  assert.equal(data.nValid, 3)
  assert.equal(data.nMissing, 1)
})

test('TC-R11a 只有 2 个有效样本：边界刚好够算，Corr 为 ±1', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const data = expectEnvelopeOk(await runDiagnose({
    observed: { inline: [1, 2] },
    simulated: { inline: [1.1, 2.1] },
    metrics: ['Corr', 'NSE'],
  }))
  assert.equal(data.nValid, 2)
  assertClose(data.metrics.Corr, 1, '两点必然完全相关')
  assertClose(data.metrics.NSE, 0.96, 'NSE 由两个样本算出')
})

test('TC-R12a 全部缺测：error 报缺测数，drop 报样本不足', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R12a')
  const path = await writeFixture(dir, 'allnull.json', JSON.stringify({ q: [null, null, null] }))

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path, column: 'q' },
    simulated: { inline: [1, 2, 3] },
  }), 'DATA_PARSING_FAILED')
  assert.equal(error.details.nMissing, 3)
  assert.equal(error.details.nValid, 0)
  assert.match(String(error.details.hint), /drop/)

  const dropError = expectEnvelopeError(await runDiagnose({
    observed: { path, column: 'q' },
    simulated: { inline: [1, 2, 3] },
    missingPolicy: 'drop',
  }), 'DATA_PARSING_FAILED')
  assert.equal(dropError.details.nValid, 0)
  assert.match(dropError.message, /样本不足|至少需要 2/)
})

/* ================================================================== *
 * D. 调用与规模（JS 层 + 真实子进程并发）
 * ================================================================== */

test('TC-R13a inline 恰好等于 maxInlineSamples（4096）：放行且原样透传', async () => {
  const { deps, calls } = makeLogicDeps()
  const values = Array.from({ length: 4096 }, (_, index) => index / 10)
  const result = await handleDiagnose(
    { observed: { inline: values }, simulated: { inline: values } },
    deps,
  )
  assert.equal(result.nValid, 2)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.observed.inline.length, 4096, '4096 是闭区间上界')
})

test('TC-R13b inline 超一位（4097）：INVALID_INPUT，details 给出 received/max', async () => {
  const { deps, calls } = makeLogicDeps()
  const values = Array.from({ length: 4097 }, (_, index) => index / 10)
  await assert.rejects(
    () => handleDiagnose({ observed: { inline: values }, simulated: { inline: values } }, deps),
    (error) => {
      assert.ok(error instanceof HydroToolError)
      assert.equal(error.code, 'INVALID_INPUT')
      assert.equal(error.details.received, 4097)
      assert.equal(error.details.max, 4096)
      assert.match(error.message, /4096/)
      return true
    },
  )
  assert.equal(calls.length, 0, '参数错时不得起 Python')
})

test('TC-R13c 自定义 maxInlineSamples=2：边界随配置收窄', async () => {
  const { deps, calls } = makeLogicDeps({ config: { maxInlineSamples: 2 } })
  await handleDiagnose({ observed: { inline: [1, 2] }, simulated: { inline: [1, 2] } }, deps)
  assert.equal(calls.length, 1)

  await assert.rejects(
    () => handleDiagnose({ observed: { inline: [1, 2, 3] }, simulated: { inline: [1, 2] } }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.equal(error.details.max, 2)
      return true
    },
  )
})

test('TC-R15a 同一请求并发 3 次（假 deps）：结果互不串台', async () => {
  /** @type {Array<() => void>} */
  const pending = []
  const { deps, calls } = makeLogicDeps({
    // 故意挂起：三次调用都进入 Python 阶段后再**乱序**放行，暴露共享可变状态。
    invokePython: (options) => new Promise((resolve) => {
      pending.push(() => resolve({
        ok: true,
        data: {
          metrics: { NSE: options.params.observed.inline.length },
          nValid: options.params.observed.inline.length,
          nMissing: 0,
        },
        artifacts: [],
        warnings: [],
      }))
    }),
  })

  const inputs = [
    { observed: { inline: [1, 2] }, simulated: { inline: [1, 2] } },
    { observed: { inline: [1, 2, 3] }, simulated: { inline: [1, 2, 3] } },
    { observed: { inline: [1, 2, 3, 4] }, simulated: { inline: [1, 2, 3, 4] } },
  ]
  const running = inputs.map((args) => handleDiagnose(args, deps))
  // 等到三次调用都真正进到 invokePython（每个 handleDiagnose 内部都会 await 一次 status）
  for (let waited = 0; waited < 100 && pending.length < 3; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(pending.length, 3, '三次并发调用都应进入 Python 阶段')
  pending.reverse().forEach((release) => release())
  const results = await Promise.all(running)

  assert.equal(calls.length, 3)
  assert.deepEqual(results.map((result) => result.nValid), [2, 3, 4], '每个结果必须对应自己的请求')
  assert.deepEqual(
    calls.map((call) => call.params.observed.inline.length).sort(),
    [2, 3, 4],
    '三次调用的请求体不得共享同一对象',
  )
})

test('TC-R15b 同一请求并发 3 次（真子进程 + bridge/invoke）：临时目录不串台', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const artifactDir = await fixtureDir('R15b/artifacts')
  const saved = {
    DIAG_FAKE_STAT: process.env.DIAG_FAKE_STAT,
    PYTHONPYCACHEPREFIX: process.env.PYTHONPYCACHEPREFIX,
    PYTHONDONTWRITEBYTECODE: process.env.PYTHONDONTWRITEBYTECODE,
  }
  process.env.DIAG_FAKE_STAT = 'normal'
  process.env.PYTHONPYCACHEPREFIX = PY_CACHE
  process.env.PYTHONDONTWRITEBYTECODE = '1'
  try {
    // invoke.js 的 io 契约（specs/01b）：文件操作在 io.fs.*，进程与时间在顶层。
    const nodeIo = createNodeIo()
    const io = {
      fs: {
        mkdtemp: nodeIo.fs.mkdtemp,
        writeFile: nodeIo.fs.writeFile,
        rm: nodeIo.fs.rm,
      },
      run: nodeIo.run,
      now: nodeIo.now,
      logger: nodeIo.logger,
    }
    const sizes = [4, 5, 6]
    const results = await Promise.all(sizes.map((size) => invokePython({
      python: PYTHON,
      script: DRIVER,
      operation: 'diagnose',
      params: {
        observed: { inline: Array.from({ length: size }, (_, index) => index + 1) },
        simulated: { inline: Array.from({ length: size }, (_, index) => index + 1.1) },
        metrics: ['NSE'],
      },
      artifactDir,
      io,
    })))
    assert.deepEqual(
      results.map((result) => result.data.nValid),
      sizes,
      '并发调用必须各自拿到自己的结果（临时请求文件不得撞名）',
    )
    for (const result of results) {
      assert.equal(result.ok, true)
      assert.equal(typeof result.data.metrics.NSE, 'number')
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('TC-R14a 超大 CSV（50 万行）：不超时、不崩、样本数准确', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R14a')
  const path = join(dir, 'big-500k.csv')

  // 逐块写出，避免在 Node 侧拼一个 7 MB 的字符串。
  const rows = 500_000
  const handle = await open(path, 'w')
  try {
    let buffer = 'date,q\n'
    const base = Date.UTC(1900, 0, 1)
    for (let index = 0; index < rows; index += 1) {
      const date = new Date(base + index * 86_400_000).toISOString().slice(0, 10)
      buffer += `${date},${index % 1000}\n`
      if (buffer.length > 1 << 20) {
        await handle.write(buffer)
        buffer = ''
      }
    }
    if (buffer !== '') await handle.write(buffer)
  } finally {
    await handle.close()
  }

  const result = await runDiagnose({
    observed: { path, column: 'q' },
    simulated: { path, column: 'q' },
    metrics: ['NSE'],
  })
  const data = expectEnvelopeOk(result)
  assert.equal(data.nValid, rows, '所有行都必须参与（时间列唯一，无重复）')
  assertClose(data.metrics.NSE, 1, '同一份文件对自身，NSE 必须为 1')
  assert.ok(
    result.elapsedMs < 15_000,
    `50 万行应在数秒内完成（含 python 启动），实际 ${result.elapsedMs}ms`,
  )
})

/* ================================================================== *
 * E. 环境与路径
 * ================================================================== */

test('TC-R16a 相对路径按子进程工作目录解析（cwd = 数据目录时成功）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const session = await fixtureDir('R16a/session')
  await writeFixture(session, 'obs.csv', 'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
  await writeFixture(session, 'sim.csv', 'date,q\n2020-01-01,1.1\n2020-01-02,2.1\n')

  // R15：相对路径以会话工作目录（root）为基准，不再是子进程 cwd。
  const data = expectEnvelopeOk(await runDiagnose({
    observed: { path: 'obs.csv', column: 'q' },
    simulated: { path: 'sim.csv', column: 'q' },
  }, { cwd: REPO_ROOT, root: session }))
  assert.equal(data.nValid, 2)
})

test('TC-R16b 相对路径按"会话工作目录"解析，而不是插件进程 cwd（R15）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  // spec §2.1：path 是"相对会话工作目录"的路径。这里让子进程 cwd = 仓库根，
  // 而 workspaceRoot = 会话目录，验证解析基准是后者。
  const session = join(TMP_ROOT, 'R16b', 'session')
  const fixtures = await fixtureDir('R16b/session/fixtures')
  await writeFixture(fixtures, 'obs.csv', 'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n')
  await writeFixture(fixtures, 'sim.csv', 'date,q\n2020-01-01,1.1\n2020-01-02,2.1\n')

  const result = await runDiagnose({
    observed: { path: 'fixtures/obs.csv', column: 'q' },
    simulated: { path: 'fixtures/sim.csv', column: 'q' },
  }, { cwd: REPO_ROOT, root: session })

  assert.equal(
    result.envelope?.ok,
    true,
    '相对路径应能按会话工作目录解析；实际报错：' + `${result.envelope?.error?.message}`,
  )
  assert.equal(result.envelope?.data?.nValid, 2)
})

test('TC-R17a 路径穿越（../outside/*.csv）：INVALID_INPUT，不读工作区之外的文件（R15）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const session = await fixtureDir('R17a/session')
  const outside = await fixtureDir('R17a/outside')
  await writeFixture(session, 'obs.csv', 'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020-01-03,3.0\n')
  // 会话目录之外的"机密"文件——模型给的 path 完全可控，必须有包含性校验。
  await writeFixture(outside, 'secret.csv', 'date,q\n2020-01-01,9.0\n2020-01-02,9.0\n2020-01-03,9.0\n')

  const result = await runDiagnose({
    observed: { path: '../outside/secret.csv', column: 'q' },
    simulated: { path: 'obs.csv', column: 'q' },
    metrics: ['NSE'],
  }, { cwd: session, root: session })

  const error = expectEnvelopeError(result, 'INVALID_INPUT')
  assert.match(error.message, /越界|工作区/)
  assert.match(String(error.details.hint), /allowDataOutsideWorkspace/)
})

test('TC-R18a 传入目录（名字以 .csv 结尾）：INVALID_INPUT 且明确说“指向的是目录”（W10）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R18a')
  const asFile = join(dir, 'a_directory.csv')
  await fixtureDir('R18a/a_directory.csv')
  const sim = await writeFixture(dir, 'sim.csv', 'date,q\n2020-01-01,1.1\n')

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: asFile, column: 'q' },
    simulated: { path: sim, column: 'q' },
  }), 'INVALID_INPUT')
  // W10 裁决：目录当文件时必须是"指向的是目录"，而不是把目录当普通文件去读后
  // 报 DATA_PARSING_FAILED（用户实测：旧行为让人以为是自己文件格式的问题）。
  assert.match(error.message, /目录/)
  assert.equal(error.details.path, asFile, '必须回显是哪个 path 出的问题')
})

test('TC-R18b 传入不存在的文件：DATA_PARSING_FAILED 且指明路径', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R18b')
  const missing = join(dir, 'nope.csv')
  const sim = await writeFixture(dir, 'sim.csv', 'date,q\n2020-01-01,1.1\n')

  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: missing, column: 'q' },
    simulated: { path: sim, column: 'q' },
  }), 'DATA_PARSING_FAILED')
  assert.match(error.message, /无法读取|No such file/)
  assert.equal(error.details.path, missing)
})

test('TC-R18c 传入空文件（.csv / .json）：报"为空/无法读取"，不是 INTERNAL', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R18c')
  const emptyCsv = await writeFixture(dir, 'empty.csv', '')
  const emptyJson = await writeFixture(dir, 'empty.json', '')

  const csvError = expectEnvelopeError(await runDiagnose({
    observed: { path: emptyCsv, column: 'q' },
    simulated: { inline: [1, 2] },
  }), 'DATA_PARSING_FAILED')
  assert.match(csvError.message, /CSV 为空/)

  const jsonError = expectEnvelopeError(await runDiagnose({
    observed: { path: emptyJson, column: 'q' },
    simulated: { inline: [1, 2] },
  }), 'DATA_PARSING_FAILED')
  assert.match(jsonError.message, /无法读取 JSON/)
  assert.match(jsonError.message, /Expecting value|JSON/)
})

test('TC-R18d JS 层：目录/不存在文件不做存在性检查，但相对路径会解析成绝对路径', async () => {
  const { deps, calls } = makeLogicDeps()
  // 逻辑层只做扩展名与边界校验，路径存在性归 Python；这里固定契约，避免有人
  // 误以为 JS 会在起进程前就拦住不存在的文件。
  await handleDiagnose({
    observed: { path: 'no/such/dir/obs.csv', column: 'q' },
    simulated: { path: 'no/such/dir/sim.csv', column: 'q' },
  }, deps)
  assert.equal(calls.length, 1, '扩展名合法、边界内即放行，存在性由 Python 判定')
  expectPath(calls[0].params.observed.path, resolve('/ws', 'no', 'such', 'dir', 'obs.csv'), 'R15：下发的必须是绝对路径')
  expectPath(calls[0].params.workspaceRoot, '/ws')
})

test('TC-R18e JS 层：无扩展名路径的文案必须说明"（无扩展名）"，不得报成 "s"', async () => {
  const { deps } = makeLogicDeps()
  await assert.rejects(
    () => handleDiagnose({
      observed: { path: 'data/obs' },
      simulated: { inline: [1, 2] },
    }, deps),
    (error) => {
      assert.ok(error instanceof HydroToolError)
      assert.equal(error.code, 'INVALID_INPUT')
      // 正确文案应是"（无扩展名）"；实际 slice(lastIndexOf('.')) 把 's' 当成了扩展名，
      // 对 './obs' 更会报成 './obs'，对 '../../x/y' 会报成 './x/y'。
      assert.match(
        error.message,
        /无扩展名/,
        `无扩展名路径的 message 应说明"（无扩展名）"，实际：${error.message}`,
      )
      return true
    },
  )
})

/* ================================================================== *
 * F. 生产接线：node-io 与 invoke 的 io 形状契约
 * ================================================================== */

test('TC-R19a 生产 io（createNodeIo）能直接驱动 invokePython（io 形状契约回归）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  // src/index.js 把 createNodeIo() 原样交给 registerHydroutils，后者再交给
  // invokePython。但 createNodeIo() 返回 { fs: {writeFile, rm, …}, run, mkdtemp, … }，
  // 而 invoke.js 期望的是扁平 io（io.writeFile / io.rm）。两者不一致。
  const artifactDir = await fixtureDir('R19a/artifacts')
  const io = createNodeIo()
  let thrown
  try {
    await invokePython({
      python: PYTHON,
      script: DRIVER,
      operation: 'diagnose',
      params: { observed: { inline: [1, 2] }, simulated: { inline: [1.1, 2.1] } },
      artifactDir,
      io,
    })
  } catch (error) {
    thrown = error
  }
  assert.equal(
    thrown,
    undefined,
    `生产 io 应能驱动一次 Python 调用；实际抛出 ${thrown?.constructor?.name}: ${thrown?.message}` +
      '（createNodeIo 把 writeFile/rm 放在 io.fs 下，invoke.js 却直接调用 io.writeFile）',
  )
})

test('TC-R19b 静态契约：invoke.js 需要的 io 形状，createNodeIo 应全部具备', () => {
  const io = createNodeIo()
  // specs/01b：文件操作在 io.fs.*，进程与时间在顶层（createNodeIo 已按此修正）。
  const missing = [
    ...['mkdtemp', 'writeFile', 'rm'].filter((name) => typeof io.fs?.[name] !== 'function'),
    ...['run', 'now', 'logger'].filter((name) => typeof io[name] === 'undefined'),
  ]
  assert.deepEqual(missing, [], `createNodeIo() 缺少 invoke.js 需要的 io 成员：${missing.join(', ')}`)
})

test('TC-R20a 输入文件超过 maxInputBytes：DATA_PARSING_FAILED 并提示先切片/降采样（§5）', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 不可用')
  const dir = await fixtureDir('R20a')
  const obs = await writeFixture(
    dir,
    'obs.csv',
    'date,q\n2020-01-01,1.0\n2020-01-02,2.0\n2020-01-03,3.0\n2020-01-04,4.0\n',
  )
  const error = expectEnvelopeError(await runDiagnose({
    observed: { path: obs, column: 'q' },
    simulated: { inline: [1, 2, 3, 4] },
  }, { maxInputBytes: 16 }), 'DATA_PARSING_FAILED')
  assert.match(error.message, /maxInputBytes/)
  assert.match(error.message, /切片|降采样/, 'message 必须给出可直接执行的下一步')
  assert.equal(error.details.maxInputBytes, 16)
  assert.ok(error.details.bytes > 16)
})
