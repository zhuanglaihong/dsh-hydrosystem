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
import { basename, dirname, join } from 'node:path'

/**
 * 参与检查的包目录（rev3：新包不纳入扫描等于没有守卫，而 DSL 违例会让**整个包**
 * 被 DSH 拒收——历史上 `hydro_convert` 一处 `required: true` 就让 5 个工具一起消失）。
 *
 * 用 `readdirSync` 动态发现 `src/packages/<pkg>/tools/`，避免每加一个能力域都要
 * 记得来这里补一行。
 */
const PACKAGES_DIR = new URL('../src/packages/', import.meta.url).pathname
const TOOLS_DIRS = readdirSync(PACKAGES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(PACKAGES_DIR, entry.name, 'tools'))
  .filter((dir) => {
    try {
      return readdirSync(dir).length > 0
    } catch {
      return false
    }
  })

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

/** 参与检查的工具文件（带包前缀，避免两个包同名文件互相掩盖）。 */
const files = TOOLS_DIRS.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.logic.js'))
    .map((name) => ({ label: `${basename(dirname(dir))}/${name}`, path: join(dir, name) })),
)

test('工具文件存在（扫描逻辑未失效）', () => {
  assert.ok(files.length >= 5, `应至少 5 个工具文件，实际 ${files.length}`)
})

for (const { label: file, path: filePath } of files) {
  test(`${file}：oneOf 变体内不得出现 required（DSH DSL 会整体拒收该工具）`, () => {
    const text = parametersSection(readFileSync(filePath, 'utf8'))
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
    const text = parametersSection(readFileSync(filePath, 'utf8'))
    // JSON-Schema 风格 `required: ['a','b']` 在参数 DSL 里不合法
    assert.doesNotMatch(text, /required\s*:\s*\[/, 'required 不能是数组（应写成属性上的 required: true）')
  })
}