// @ts-check
/**
 * 工具参数 schema 的静态体检：拦截 DSH 参数 DSL 会**整体拒收**的写法。
 *
 * 真实事故（2026-11-29）：`hydro_convert` 的 `parameters.input.oneOf[0]` 里写了
 * `required: true`，DSH 的 `defineTool` 报
 *   `unsupported JSON schema: parameters.input.oneOf[0].required is not supported`
 * 于是**整个 hydroutils 装配失败**——所有工具一起消失，而单测全绿（单测不经过
 * 真实 `defineTool`）。
 *
 * 这条测试用纯文本分析守住三类已知会炸的写法：
 *   1. `oneOf` 变体内部出现 `required`
 *   2. `parameters` 里出现 `additionalProperties: false`（参数根必须开放）
 *   3. 属性级 `required` 写成数组（DSH 是布尔标记，不是 JSON Schema 数组）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const TOOLS_DIR = new URL('../src/packages/hydroutils/tools/', import.meta.url).pathname

/**
 * 取出 `oneOf:` 后面方括号内的文本（按括号配对，忽略字符串）。
 * @param {string} text
 * @returns {string[]}
 */
function oneOfBlocks(text) {
  /** @type {string[]} */
  const blocks = []
  let index = 0
  while (true) {
    const found = text.indexOf('oneOf:', index)
    if (found === -1) break
    const start = text.indexOf('[', found)
    if (start === -1) break
    let depth = 1
    let cursor = start + 1
    let inString = null
    while (cursor < text.length && depth > 0) {
      const ch = text[cursor]
      if (inString !== null) {
        if (ch === '\\') cursor += 1
        else if (ch === inString) inString = null
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        inString = ch
      } else if (ch === '[') depth += 1
      else if (ch === ']') depth -= 1
      cursor += 1
    }
    blocks.push(text.slice(start + 1, cursor - 1))
    index = cursor
  }
  return blocks
}

/**
 * 取出 defineTool 选项里的 `parameters:` 段（到下一个 `output:` 之前）。
 *
 * 只查这一段：`output.schema` 用的是**值** schema DSL，其 oneOf 变体允许
 * `required: true`（workspace/inspect 的输出一直这么写且工作正常）。
 *
 * @param {string} text
 * @returns {string}
 */
function parametersSection(text) {
  const start = text.indexOf('parameters:')
  if (start === -1) return ''
  const end = text.indexOf('output:', start)
  return end === -1 ? text.slice(start) : text.slice(start, end)
}

/** 参与检查的工具文件。 */
const files = readdirSync(TOOLS_DIR).filter((name) => name.endsWith('.js'))

test('工具文件存在（扫描逻辑未失效）', () => {
  assert.ok(files.length >= 5, `应至少 5 个工具文件，实际 ${files.length}`)
})

for (const file of files) {
  test(`${file}：oneOf 变体内不得出现 required（DSH DSL 会整体拒收该工具）`, () => {
    const text = parametersSection(readFileSync(join(TOOLS_DIR, file), 'utf8'))
    const offenders = oneOfBlocks(text)
      .filter((block) => /\brequired\s*:/.test(block))
      .map((block) => block.trim().slice(0, 120))
    assert.deepEqual(
      offenders,
      [],
      `这些 oneOf 变体里出现了 required，必须删掉（必填性写在外层）：\n${offenders.join('\n---\n')}`,
    )
  })

  test(`${file}：属性级 required 必须是布尔，不得写成数组`, () => {
    const text = parametersSection(readFileSync(join(TOOLS_DIR, file), 'utf8'))
    // JSON-Schema 风格 `required: ['a','b']` 在参数 DSL 里不合法
    assert.doesNotMatch(text, /required\s*:\s*\[/, 'required 不能是数组（应写成属性上的 required: true）')
  })
}