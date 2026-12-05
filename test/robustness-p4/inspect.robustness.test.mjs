// @ts-check
/**
 * `hydro_inspect` 的真实场景健壮性测试 —— specs/06（TC-P4-15）。
 *
 * 体检是最便宜的探路工具：模型拿到的第一份陌生数据往往就是脏的/怪形状的。
 * 这里专挑"干净数据测试看不到"的形状：0 行、只有表头、重复列名、超宽表、
 * 单列、时间列全空。
 *
 * 全部用**系统 python3（3.9.6）**真跑 `python/inspect_data.py`（CSV 路径不依赖
 * hydroutils/numpy），因此这些用例在任何环境都能跑；超宽表那条经生产桥接层
 * `bridge/invoke`，因此会经历真实的 8 MiB stdout 上限。
 *
 * 临时文件全部在 `test/robustness-p4/.tmp/`，本文件结束时递归删除。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { createNodeIo } from '../../src/bridge/node-io.js'

import {
  SYSTEM_PYTHON,
  SYSTEM_PYTHON_OK,
  cleanupTmp,
  expectFailure,
  expectOk,
  freshDir,
  invokeScript,
  prepareTmp,
  runScript,
  writeText,
} from './helpers.mjs'

const SKIP_NO_PYTHON = '缺少系统 python3（跳过）'

before(prepareTmp)
after(cleanupTmp)

/**
 * 体检一个 CSV。
 * @param {string} base
 * @param {string} csvPath
 * @param {Record<string, any>} [extraParams]
 */
async function inspectCsv(base, csvPath, extraParams = {}) {
  return runScript('inspect_data.py', {
    params: {
      input: { path: csvPath },
      workspaceRoot: base,
      ...extraParams,
    },
    artifactDir: join(base, 'staging'),
  }, { python: SYSTEM_PYTHON })
}

/* ================================================================== *
 * C15. 形状极端的数据
 * ================================================================== */

test('TC-P4-15a 只有表头（0 数据行）：rows=0、无除零、columns 齐全', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const base = await freshDir('i15a')
  const csv = await writeText(base, 'header-only.csv', 'date,q\n')
  const data = expectOk(await inspectCsv(base, csv))

  assert.equal(data.rows, 0, 'rows 是数据行数（不含表头）')
  assert.equal(data.columns.length, 2, '两列都要列出来')
  for (const column of data.columns) {
    assert.equal(column.missingPct, 0, `0 行时 missingPct 必须是 0（不得除零得 NaN），列 ${column.name}`)
  }
  assert.deepEqual(data.columns.map((column) => column.type), ['time', 'number'])
  // 时间列不下发 min/max（否则会被读成"日期最小值是 0"）；数值列确实没有有限值才给 null。
  assert.ok(!('min' in data.columns[0]) && !('max' in data.columns[0]), '时间列不应有 min/max')
  assert.equal(data.columns[1].min, null, '0 行时数值列没有有限值 → null')
  assert.equal(data.columns[1].max, null)
  assert.equal(data.timeRange, null, '没有数据行就没有时间范围')
  assert.equal(data.interval, null)
  // D3（用户实测 P1）：0 行不是"零流量站点"，必须显式说明"只有表头/没有数据行"，
  // 并用 ALL_MISSING_COLUMN 表达"该列没有任何可解析数值"（旧断言是"无异常"，
  // 那会让用户只看到 rows:0 + min:null 而读不出原因）。
  assert.ok(
    data.anomalies.some((anomaly) => anomaly.code === 'ALL_MISSING_COLUMN'),
    `只有表头时应报 ALL_MISSING_COLUMN，实际：${JSON.stringify(data.anomalies)}`,
  )
  assert.ok(
    data.warnings.some((line) => /表头|没有数据行/.test(line)),
    `只有表头时必须显式 warning，实际：${JSON.stringify(data.warnings)}`,
  )
})

test('TC-P4-15b 完全空文件：DATA_PARSING_FAILED，message 指出"CSV 为空"', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const base = await freshDir('i15b')
  const csv = await writeText(base, 'empty.csv', '')
  const error = expectFailure(await inspectCsv(base, csv), 'DATA_PARSING_FAILED')
  assert.match(error.message, /CSV 为空/)
  assert.equal(error.details.path, csv, 'details 必须回显是哪个文件')
})

test('TC-P4-15c [BOUNDARY] 重复列名 → INVALID_INPUT，不再静默取第一列', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const base = await freshDir('i15c')
  // 现实成因：拼接两段导出、或 Excel 里复制了列。同名两列按名字取列必然有歧义：
  // 静默取第一列会让 valueColumns:['q'] 落到错的列上（specs/06 边界条款 B17）。
  const csv = await writeText(base, 'dup.csv', 'date,q,q\n2020-01-01,1,2\n2020-01-02,3,-4\n')
  const error = expectFailure(await inspectCsv(base, csv, { valueColumns: ['q'] }), 'INVALID_INPUT')

  assert.deepEqual(error.details.duplicates, ['q'], 'details.duplicates 必须点名重复列')
  assert.deepEqual(error.details.columns, ['date', 'q', 'q'], 'details.columns 回显原始表头')
  assert.match(error.message, /重复/, 'message 必须说明是重复列名')
  assert.match(String(error.details.hint), /唯一|改名/, 'hint 必须给出可执行下一步')
})

test('TC-P4-15d [RED] 10 万列的 CSV：截断到 maxInspectColumns 且显式声明（D4）', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const base = await freshDir('i15d')
  const columns = 100_000
  const header = ['date'].concat(Array.from({ length: columns }, (_, index) => `c${index}`)).join(',')
  const row1 = ['2020-01-01'].concat(Array.from({ length: columns }, () => '1')).join(',')
  const row2 = ['2020-01-02'].concat(Array.from({ length: columns }, () => '2')).join(',')
  const csv = await writeText(base, 'wide.csv', `${header}\n${row1}\n${row2}\n`)

  const result = await invokeScript(
    'inspect_data.py',
    { input: { path: csv }, workspaceRoot: base },
    join(base, 'staging'),
    // 10 万列要真解析一遍（约 30 MB CSV），CI 的 macOS runner 比开发机慢一截，
    // 用生产默认 60s 会超时；这里给足 4 分钟，超时才算真的退化。
    { python: SYSTEM_PYTHON, timeoutMs: 240_000 },
  )

  assert.equal(
    result.ok,
    true,
    '宽表仍是合法输入；经生产桥接层不得因 stdout 截断而报 INTERNAL；'
      + `实际 ${result.error}: ${String(result.message).slice(0, 400)}。`,
  )
  // D4（用户实测 P1）：10 万列曾返回 23 MB + 近 10 万条重复 warning。
  // 现在只返回前 maxInspectColumns（默认 500）列，并用 columnsTruncated/columnsTotal 显式声明。
  assert.equal(result.data.columns.length, 500, '只返回前 500 列')
  assert.equal(result.data.columnsTruncated, true, '必须显式声明被截断')
  assert.equal(result.data.columnsTotal, columns + 1, '必须回显真实列数')
  assert.equal(result.data.rows, 2)
  const envelopeBytes = Buffer.byteLength(JSON.stringify(result.data), 'utf8')
  assert.ok(envelopeBytes < 4 * 1024 * 1024, `响应体积必须可控（此前 23 MB），实际 ${envelopeBytes} 字节`)
})

test('TC-P4-15e 单列 CSV（没有时间列）：正常体检 + 明确 warning', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const base = await freshDir('i15e')
  const csv = await writeText(base, 'single.csv', 'q\n1\n2\n3\n')
  const result = await inspectCsv(base, csv)
  const data = expectOk(result)

  assert.equal(data.rows, 3)
  assert.equal(data.columns.length, 1)
  assert.equal(data.columns[0].type, 'number')
  assert.equal(data.timeRange, null, '没有时间列 → timeRange 为 null')
  assert.equal(data.interval, null)
  const warnings = result.envelope.data.warnings ?? []
  assert.ok(
    warnings.some((line) => /未识别到时间列/.test(line)),
    `必须写 warning 说明跳过了时间轴体检，实际：${JSON.stringify(warnings)}`,
  )
})

test('TC-P4-15f 时间列全部为空：EMPTY_TIMESTAMP + missingPct=100，不崩', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const base = await freshDir('i15f')
  const csv = await writeText(base, 'empty-time.csv', 'date,q\n,1\n,2\n,3\n')
  const data = expectOk(await inspectCsv(base, csv))

  assert.equal(data.rows, 3)
  const timeColumn = data.columns.find((column) => column.type === 'time')
  assert.ok(timeColumn, 'date 列仍应被识别为时间列')
  assert.equal(timeColumn.missingPct, 100, '时间列全空 → missingPct=100')
  assert.equal(data.timeRange, null, '没有可解析时间 → timeRange 为 null')
  const emptyTimestamps = data.anomalies.find((anomaly) => anomaly.code === 'EMPTY_TIMESTAMP')
  assert.ok(emptyTimestamps, `必须报 EMPTY_TIMESTAMP，实际：${JSON.stringify(data.anomalies)}`)
  assert.equal(emptyTimestamps.count, 3)
  assert.deepEqual(emptyTimestamps.examples, ['1', '2', '3'], 'examples 是行号')
})

/* ================================================================== *
 * C17b. 桥接层输出上限（specs/06 §4 边界条款 B4）
 * ================================================================== */

test('TC-P4-15g 输出超过 64 MiB：抛明确错误（EOUTPUTLIMIT），绝不返回截断的半个信封', async () => {
  const io = createNodeIo()
  const script = "process.stdout.write('x'.repeat(70 * 1024 * 1024))"

  await assert.rejects(
    () => io.run([process.execPath, '-e', script], { timeoutMs: 60_000 }),
    (error) => {
      assert.equal(error.code, 'EOUTPUTLIMIT', `超限必须是明确错误，实际 ${error.code}: ${error.message}`)
      assert.match(error.message, /输出超过 64\.0 MiB/, `message 必须说明上限，实际：${error.message}`)
      assert.match(String(error.details?.hint), /缩小输入|减少列/, 'hint 必须给出可执行下一步')
      return true
    },
  )
})
