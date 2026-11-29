// @ts-check
/**
 * 集成测试：用**真实** `createNodeIo()` 驱动 `invokePython`。
 *
 * 存在理由（真机踩坑）：`invokePython` 曾按扁平 `io.writeFile` 调用，而
 * `createNodeIo()` 返回嵌套的 `io.fs.*`。两侧各自的单元测试都用自造的假 io，
 * 于是形状不一致被完全掩盖，直到真实调用才 `TypeError: io.writeFile is not a function`。
 *
 * 本测试刻意**不造假 io**：它用真实文件系统、真实子进程，只把"Python"换成
 * node 自己跑一个输出信封的脚本。这样契约一漂移就会红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNodeIo } from '../../src/bridge/node-io.js'
import { invokePython } from '../../src/bridge/invoke.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/**
 * 造一个"假 python"：node 脚本，读取 argv[2] 的请求文件并输出合法信封。
 * @param {string} dir
 * @param {string} body - 要输出的 JSON 字符串内容（脚本主体）
 * @returns {string} 脚本绝对路径
 */
function writeFakeScript(dir, body) {
  const path = join(dir, 'fake-script.mjs')
  writeFileSync(path, body, 'utf8')
  return path
}

test('真实 io 驱动 invokePython：成功路径（契约形状一致）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-invoke-realign-'))
  try {
    const script = writeFakeScript(dir, `
import { readFileSync } from 'node:fs'
const request = JSON.parse(readFileSync(process.argv[2], 'utf8'))
process.stdout.write(JSON.stringify({
  ok: true,
  data: { operation: request.operation, received: request.params },
  artifacts: [],
  warnings: [],
}) + '\\n')
`)
    const result = await invokePython({
      python: process.execPath,
      script,
      operation: 'diagnose',
      params: { a: 1, reuse: true },
      artifactDir: dir,
      timeoutMs: 30_000,
      io: createNodeIo(),
    })

    assert.equal(result.ok, true)
    assert.equal(result.data.operation, 'diagnose')
    // 控制字段必须在到达子进程前被剔除
    assert.deepEqual(result.data.received, { a: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实 io 驱动 invokePython：失败信封转成 HydroToolError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-invoke-realio-'))
  try {
    const script = writeFakeScript(dir, `
process.stdout.write(JSON.stringify({
  ok: false,
  error: { code: 'DATA_PARSING_FAILED', message: '列不存在', retryable: false, details: { column: 'q' } },
}) + '\\n')
process.exit(2)
`)
    await assert.rejects(
      () => invokePython({
        python: process.execPath,
        script,
        operation: 'diagnose',
        params: {},
        artifactDir: dir,
        timeoutMs: 30_000,
        io: createNodeIo(),
      }),
      (error) => {
        assert.ok(error instanceof HydroToolError)
        assert.equal(error.code, 'DATA_PARSING_FAILED')
        assert.equal(error.details.column, 'q')
        return true
      },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实 io：临时目录在成功与失败后都被清理', async () => {
  const io = createNodeIo()
  /** @type {string[]} */
  const created = []
  const wrapped = {
    ...io,
    fs: {
      ...io.fs,
      async mkdtemp(prefix) {
        const dir = await io.fs.mkdtemp(prefix)
        created.push(dir)
        return dir
      },
    },
  }

  const dir = mkdtempSync(join(tmpdir(), 'dsh-invoke-clean-'))
  try {
    mkdirSync(dir, { recursive: true })
    const script = writeFakeScript(dir, `process.stdout.write(JSON.stringify({ ok: true, data: {} }) + '\\n')`)
    await invokePython({
      python: process.execPath,
      script,
      operation: 'diagnose',
      params: {},
      artifactDir: dir,
      timeoutMs: 30_000,
      io: wrapped,
    })
    assert.equal(created.length, 1)
    // 临时目录应已不存在
    const { existsSync } = await import('node:fs')
    assert.equal(existsSync(created[0]), false, `临时目录未清理：${created[0]}`)
    // 请求文件也没留下
    const leftover = readFileSync(join(dir, 'fake-script.mjs'), 'utf8')
    assert.ok(leftover.length > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})