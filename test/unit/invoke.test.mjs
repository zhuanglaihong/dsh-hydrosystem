// @ts-check
/**
 * invoke.js 单元测试（specs/01b）。
 *
 * 全部注入假 io：不创建真实临时目录、不起真实进程。
 */

import { test } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'

import { invokePython } from '../../src/bridge/invoke.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/** 构造假 io：记录调用，按队列返回预设结果。 */
function makeIo({ runResults = [], rmThrows = false } = {}) {
  const calls = { mkdtemp: [], writeFile: [], rm: [], run: [], warn: [] }
  let runIndex = 0
  return {
    calls,
    io: {
      fs: {
        async mkdtemp(prefix) {
          calls.mkdtemp.push(prefix)
          return `/tmp/dsh-hydro-test`
        },
        async writeFile(path, text) {
          calls.writeFile.push({ path, text })
        },
        async rm(path) {
          calls.rm.push(path)
          if (rmThrows) throw new Error('rm failed')
        },
      },
      async run(argv, opts) {
        calls.run.push({ argv, opts })
        const next = runResults[runIndex] ?? runResults[runResults.length - 1]
        runIndex += 1
        return next
      },
      now: () => 0,
      logger: {
        info() {},
        debug() {},
        warn(message) {
          calls.warn.push(message)
        },
      },
    },
  }
}

const BASE = {
  python: '/venv/bin/python',
  script: '/pkg/python/probe.py',
  operation: 'diagnose',
  params: { a: 1, reuse: true, force: false, dryRun: false },
  artifactDir: '/tmp/art',
  io: null,
}

/** 一个合法的成功信封输出。 */
const OK_STDOUT = JSON.stringify({ ok: true, data: { n: 1 }, artifacts: [], warnings: [] })

test('TC-01b-01 成功调用返回 ok:true 且只起一次进程', async () => {
  const f = makeIo({ runResults: [{ code: 0, stdout: OK_STDOUT, stderr: '' }] })
  const result = await invokePython({ ...BASE, io: f.io })
  assert.equal(result.ok, true)
  assert.equal(f.calls.run.length, 1)
})

test('TC-01b-02 argv 顺序为 [python, script, request.json]', async () => {
  const f = makeIo({ runResults: [{ code: 0, stdout: OK_STDOUT, stderr: '' }] })
  await invokePython({ ...BASE, io: f.io })
  const { argv } = f.calls.run[0]
  assert.equal(argv[0], BASE.python)
  assert.equal(argv[1], BASE.script)
  assert.ok(String(argv[2]).endsWith('request.json'), `argv[2] 应为请求文件，实际 ${argv[2]}`)
})

test('TC-01b-03 写入请求时剔除控制字段', async () => {
  const f = makeIo({ runResults: [{ code: 0, stdout: OK_STDOUT, stderr: '' }] })
  await invokePython({ ...BASE, io: f.io })
  const written = JSON.parse(f.calls.writeFile[0].text)
  assert.deepEqual(written.params, { a: 1 })
  assert.equal(written.operation, 'diagnose')
  expectPath(written.artifactDir, '/tmp/art')
})

test('TC-01b-04 脚本返回失败信封时抛 HydroToolError 并透传 code', async () => {
  const failStdout = JSON.stringify({
    ok: false,
    error: { code: 'INVALID_INPUT', message: '参数错', retryable: false, details: {} },
  })
  const f = makeIo({ runResults: [{ code: 2, stdout: failStdout, stderr: 'bad' }] })
  await assert.rejects(
    () => invokePython({ ...BASE, io: f.io }),
    (error) => {
      assert.ok(error instanceof HydroToolError)
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-01b-05 超时抛 TIMEOUT 且可重试', async () => {
  const f = makeIo({ runResults: [{ code: null, stdout: '', stderr: '', timedOut: true }] })
  await assert.rejects(
    () => invokePython({ ...BASE, timeoutMs: 1234, io: f.io }),
    (error) => {
      assert.equal(error.code, 'TIMEOUT')
      assert.equal(error.retryable, true)
      assert.equal(error.details.timeoutMs, 1234)
      return true
    },
  )
})

test('TC-01b-06 取消抛 INTERNAL 且信息含“取消”', async () => {
  const controller = new AbortController()
  controller.abort()
  const f = makeIo({ runResults: [{ code: null, stdout: '', stderr: '', aborted: true }] })
  await assert.rejects(
    () => invokePython({ ...BASE, signal: controller.signal, io: f.io }),
    (error) => {
      assert.equal(error.code, 'INTERNAL')
      assert.match(error.message, /取消/)
      return true
    },
  )
})

test('TC-01b-07 清理失败不影响成功返回，只记 warn', async () => {
  const f = makeIo({ runResults: [{ code: 0, stdout: OK_STDOUT, stderr: '' }], rmThrows: true })
  const result = await invokePython({ ...BASE, io: f.io })
  assert.equal(result.ok, true)
  assert.equal(f.calls.warn.length, 1)
})

test('TC-01b-08 进程无法启动时抛 INTERNAL 且已清理临时目录', async () => {
  const f = makeIo()
  f.io.run = async () => {
    throw new Error('spawn ENOENT')
  }
  await assert.rejects(
    () => invokePython({ ...BASE, io: f.io }),
    (error) => {
      assert.equal(error.code, 'INTERNAL')
      return true
    },
  )
  assert.equal(f.calls.rm.length, 1)
})

test('TC-01b-09 任意失败场景都恰好清理一次', async () => {
  const f = makeIo({ runResults: [{ code: 1, stdout: '', stderr: 'boom' }] })
  await assert.rejects(() => invokePython({ ...BASE, io: f.io }))
  assert.equal(f.calls.rm.length, 1)
  assert.equal(f.calls.mkdtemp.length, 1)
})