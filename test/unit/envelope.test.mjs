// @ts-check
/**
 * bridge/envelope.js 单元测试（specs/01-envelope.md §6）。
 *
 * 硬约束：零 npm 依赖，只 import node: 内置模块与仓库内纯模块；
 * 信封构造/解析是纯函数，不碰文件系统、不启动子进程。
 *
 * 测试名统一带 TC-ID，便于与 spec §6 验收表逐条对照。
 */

import { describe, test } from 'node:test'
import { expectPaths, expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'

import {
  ENVELOPE_SCHEMA_VERSION,
  buildEnvelope,
  parseEnvelope,
} from '../../src/bridge/envelope.js'
import { ERROR_CODES, isHydroToolError } from '../../src/bridge/errors.js'

/**
 * 把值序列化成单行 JSON，模拟 Python 的 `json.dumps(..., ensure_ascii=False)`。
 * @param {unknown} value
 * @returns {string}
 */
const line = (value) => JSON.stringify(value)

/** 断言解析结果是一个失败信封，且返回指定错误码。 */
function assertFailure(result, code, label) {
  assert.equal(result.ok, false, `${label}：应判失败`)
  assert.equal(typeof result.error, 'object', `${label}：必须带 error 对象`)
  assert.equal(result.error.code, code, `${label}：错误码应为 ${code}，实际 ${result.error.code}`)
  assert.equal(typeof result.error.message, 'string', `${label}：error.message 必须是字符串`)
  assert.equal(typeof result.error.retryable, 'boolean', `${label}：error.retryable 必须是布尔`)
  assert.equal(typeof result.error.details, 'object', `${label}：error.details 必须是对象`)
}

/* ------------------------------------------------------------------ *
 * 请求侧 —— TC-01-01 / 02（R1–R4）
 * ------------------------------------------------------------------ */

describe('buildEnvelope（spec §3.1）', () => {
  test('TC-01-01 剔除控制字段 reuse/force，保留业务参数', () => {
    const envelope = buildEnvelope('plot', { a: 1, reuse: true, force: false }, '/tmp/x')
    assert.equal(envelope.schemaVersion, 1)
    assert.equal(envelope.operation, 'plot')
    assert.deepEqual(envelope.params, { a: 1 })
    expectPath(envelope.artifactDir, '/tmp/x')
  })

  test('TC-01-02 artifactDir 为空串 → 抛 INVALID_INPUT', () => {
    assert.throws(
      () => buildEnvelope('x', {}, ''),
      (error) => {
        assert.ok(isHydroToolError(error), '必须抛 HydroToolError')
        assert.equal(error.code, ERROR_CODES.INVALID_INPUT)
        assert.match(error.message, /artifactDir/)
        assert.match(error.message, /绝对路径/)
        return true
      },
    )
  })

  test('R1 同时剔除 signal 与 dryRun（控制字段不进 Python）', () => {
    const envelope = buildEnvelope(
      'inspect',
      { path: '/data/a.csv', reuse: true, force: true, signal: { aborted: false }, dryRun: true },
      '/tmp/x',
    )
    expectPaths(envelope.params, { path: '/data/a.csv' })
    for (const key of ['reuse', 'force', 'signal', 'dryRun']) {
      assert.equal(key in envelope.params, false, `params 不应含控制字段 ${key}`)
    }
  })

  test('R1 不修改调用方传入的 params（纯函数）', () => {
    const params = { a: 1, reuse: true }
    buildEnvelope('plot', params, '/tmp/x')
    assert.deepEqual(params, { a: 1, reuse: true })
  })

  test('R1 只剔除顶层控制字段，嵌套业务字段原样保留', () => {
    const envelope = buildEnvelope('plot', { options: { force: true }, reuse: true }, '/tmp/x')
    assert.deepEqual(envelope.params, { options: { force: true } })
  })

  test('params 为 null/undefined 时按 {} 处理', () => {
    expectPaths(buildEnvelope('plot', null, '/tmp/x').params, {})
    expectPaths(buildEnvelope('plot', undefined, '/tmp/x').params, {})
  })

  test('R2 artifactDir 必须是绝对路径：相对路径/空白/非字符串都拒绝', () => {
    for (const bad of ['tmp/x', '  ', '   /tmp/x  ', 42, null, undefined, {}]) {
      assert.throws(
        () => buildEnvelope('x', {}, /** @type {any} */ (bad)),
        (error) => isHydroToolError(error) && error.code === ERROR_CODES.INVALID_INPUT,
        `artifactDir=${JSON.stringify(bad)} 应被拒绝`,
      )
    }
  })

  test('R3/R4 请求体可直接 JSON 序列化，schemaVersion 取自常量', () => {
    assert.equal(ENVELOPE_SCHEMA_VERSION, 1)
    const envelope = buildEnvelope('diagnose', { b: '中文' }, '/tmp/产物 目录')
    assert.equal(envelope.schemaVersion, ENVELOPE_SCHEMA_VERSION)
    assert.doesNotThrow(() => JSON.parse(line(envelope)))
    // 请求体字段集合固定，不允许悄悄多出字段
    assert.deepEqual(Object.keys(envelope).sort(), ['artifactDir', 'operation', 'params', 'schemaVersion'])
  })
})

/* ------------------------------------------------------------------ *
 * 响应侧 —— TC-01-03 .. 09
 * ------------------------------------------------------------------ */

describe('parseEnvelope 成功路径（R7）', () => {
  test('TC-01-03 最小成功信封：data/artifacts/warnings 补齐为空', () => {
    const result = parseEnvelope('{"ok":true,"data":{"n":1}}', '', 0)
    assert.equal(result.ok, true)
    assert.equal(result.data.n, 1)
    assert.deepEqual(result.artifacts, [])
    assert.deepEqual(result.warnings, [])
  })

  test('TC-01-04 stdout 混入噪声行 → 取最后一行可解析 JSON', () => {
    const stdout = ['noise', 'Fontconfig warning: something', line({ ok: true, data: { n: 2 } })].join('\n')
    const result = parseEnvelope(stdout, 'third-party log', 0)
    assert.equal(result.ok, true)
    assert.equal(result.data.n, 2)
  })

  test('TC-01-09 schemaVersion 更大仍按 ok 处理，warnings 追加版本提示', () => {
    const result = parseEnvelope(line({ ok: true, schemaVersion: 99, data: {} }), '', 0)
    assert.equal(result.ok, true)
    assert.ok(
      result.warnings.some((warning) => warning.includes('信封版本较新')),
      `warnings 应含版本提示，实际：${JSON.stringify(result.warnings)}`,
    )
    // 版本号只经 warning 透出（返回形状锁定为 ok/data/artifacts/warnings）
    assert.ok(result.warnings.some((warning) => warning.includes('99')))
  })

  test('信封自带 warnings/artifacts 时原样透传，schemaVersion=当前版本不额外警告', () => {
    const artifact = { name: 'figure.png', path: '/tmp/x/figure.png', kind: 'image', bytes: 12 }
    const result = parseEnvelope(
      line({ ok: true, schemaVersion: 1, data: { m: 1 }, artifacts: [artifact], warnings: ['字体缺失'] }),
      '',
      0,
    )
    assert.deepEqual(result.artifacts, [artifact])
    assert.deepEqual(result.warnings, ['字体缺失'])
  })
})

describe('parseEnvelope 失败路径与容错（spec §3.3）', () => {
  test('TC-01-05 stdout 为空 + exit 2 → INVALID_INPUT，message 含 stderr 末尾', () => {
    const result = parseEnvelope('', 'boom', 2)
    assertFailure(result, 'INVALID_INPUT', 'TC-01-05')
    assert.ok(result.error.message.includes('boom'), `message 应含 stderr 片段，实际：${result.error.message}`)
  })

  test('TC-01-06 exitCode≠0 但信封 ok:true → INTERNAL，details 记录不一致', () => {
    const result = parseEnvelope(line({ ok: true, data: {} }), '', 1)
    assertFailure(result, 'INTERNAL', 'TC-01-06')
    assert.equal(result.error.details.exitCode, 1)
    assert.match(JSON.stringify(result.error.details), /不一致/)
  })

  test('TC-01-07 空输出 + exit 0 → INTERNAL，message 含"空输出"', () => {
    const result = parseEnvelope('', '', 0)
    assertFailure(result, 'INTERNAL', 'TC-01-07')
    assert.ok(result.error.message.includes('空输出'), `message 应含"空输出"，实际：${result.error.message}`)
  })

  test('TC-01-08 未知错误码 → UPSTREAM_ERROR + details.upstreamCode', () => {
    const stdout = line({ ok: false, error: { code: 'WEIRD', message: 'x' } })
    const result = parseEnvelope(stdout, '', 0)
    assertFailure(result, 'UPSTREAM_ERROR', 'TC-01-08')
    assert.equal(result.error.details.upstreamCode, 'WEIRD')
    assert.equal(result.error.message, 'x')
  })

  test('exitCode=0 但信封 ok:false → 以信封为准（保留已知码与 retryable）', () => {
    const stdout = line({
      ok: false,
      error: { code: 'ENV_NOT_READY', message: '环境未准备', retryable: true, details: { hint: '调用 ensure' } },
    })
    const result = parseEnvelope(stdout, 'traceback...', 0)
    assertFailure(result, 'ENV_NOT_READY', '信封优先')
    assert.equal(result.error.retryable, true)
    assert.equal(result.error.details.hint, '调用 ensure')
  })

  test('exitCode=2 且信封给出 INVALID_INPUT → 保留 INVALID_INPUT', () => {
    const stdout = line({ ok: false, error: { code: 'INVALID_INPUT', message: '缺少 time 列' } })
    assertFailure(parseEnvelope(stdout, '', 2), 'INVALID_INPUT', 'exit 2 一致')
  })

  test('stdout 有内容但无法解析任何 JSON → INTERNAL，message 含退出码与 stderr 末段', () => {
    const stderr = `Traceback: ${'x'.repeat(600)}END-OF-STDERR`
    const result = parseEnvelope('this is not json at all', stderr, 1)
    assertFailure(result, 'INTERNAL', '无法解析')
    assert.match(result.error.message, /1/, 'message 应含退出码')
    assert.ok(result.error.message.includes('END-OF-STDERR'), 'message 应含 stderr 末尾片段')
    // stderr 摘要上限 500 字符：只保留尾部
    assert.ok(!result.error.message.includes('Traceback:'), 'message 只应包含 stderr 末尾 500 字符')
  })

  test('JSON 可解析但缺 ok 字段 → INTERNAL，details 记录 rawKeys', () => {
    const result = parseEnvelope(line({ data: { n: 1 }, artifacts: [] }), '', 0)
    assertFailure(result, 'INTERNAL', '缺 ok')
    assert.deepEqual(result.error.details.rawKeys, ['data', 'artifacts'])
  })

  test('空输出 + exit 1 → INTERNAL，仍带上 stderr 诊断', () => {
    const result = parseEnvelope('   \n  ', 'ModuleNotFoundError: hydroutils', 1)
    assertFailure(result, 'INTERNAL', 'exit 1 空输出')
    assert.ok(result.error.message.includes('空输出'))
    assert.ok(result.error.message.includes('ModuleNotFoundError'))
  })

  test('失败信封缺 error 对象 → INTERNAL，details 记录 rawKeys', () => {
    const result = parseEnvelope(line({ ok: false }), '', 1)
    assertFailure(result, 'INTERNAL', '缺 error')
    assert.deepEqual(result.error.details.rawKeys, ['ok'])
  })

  test('输入非法（null / undefined / 非字符串）不抛错', () => {
    for (const bad of [null, undefined, 42]) {
      assert.doesNotThrow(() => {
        const result = parseEnvelope(/** @type {any} */ (bad), /** @type {any} */ (bad), 0)
        assert.equal(result.ok, false)
      }, `parseEnvelope(${JSON.stringify(bad)}) 不应抛错`)
    }
  })

  test('被信号终止（exitCode=null）但信封 ok:true → 判失败，不误报成功', () => {
    const result = parseEnvelope(line({ ok: true, data: {} }), '', null)
    assertFailure(result, 'INTERNAL', 'exitCode=null')
    assert.equal(result.error.details.exitCode, null)
  })

  test('R6 stderr 永不进入成功结果（诊断只走 stderr，不污染 data）', () => {
    const result = parseEnvelope(line({ ok: true, data: { n: 1 } }), 'noisy log', 0)
    assert.equal(result.ok, true)
    assert.deepEqual(result.data, { n: 1 })
    assert.deepEqual(result.warnings, [])
  })
})