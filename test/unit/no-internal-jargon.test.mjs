// @ts-check
/**
 * 面向模型的文案（description / 参数说明 / 错误 message 与 hint）不得出现
 * 内部代号与实现术语：里程碑编号（P3/P4/P8…）、规格章节号（specs/07 §2.1）、
 * 规则编号、测试编号（TC-…）、实现术语（`槽位`/`边界条款`）。
 *
 * 用户实测发现：`datasets` 的 hint 里写着“P8 才实现”，模型完全无从理解；
 * `list` 的 hint 让用户去运行 `diagnose`，而 diagnose 根本不落产物。
 * 这类文案只服务开发者，对调用方是噪音甚至误导。
 *
 * 做法：读源码、去掉注释，再在**剩下的字符串与代码文本**里找这些记号。
 * 扫 `src/` 全树：错误文案可能来自产物层/环境层，不只是工具层。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC_DIR = join(import.meta.dirname, '../../src')

/**
 * 递归收集 `.js` 文件。
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
  /** @type {string[]} */
  const files = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else if (name.endsWith('.js')) files.push(path)
  }
  return files
}

/**
 * 去掉 C 风格块注释与整行注释，只留下会被执行/被字符串化的文本。
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .map((line) => line.replace(/\s\/\/\s.*$/, ''))
    .join('\n')
}

/** 内部代号/术语的正则（带说明，失败时能直接看出该删什么）。 */
const FORBIDDEN = [
  { pattern: /\bP[0-9]{1,2}\b/, label: '里程碑代号（P3/P4/P8…）' },
  { pattern: /specs\/[0-9]/, label: '规格文件路径（specs/07）' },
  { pattern: /spec\s*§/, label: '规格章节号（spec §2.1）' },
  { pattern: /边界条款/, label: '边界条款编号引用' },
  { pattern: /槽位/, label: '实现术语“槽位”' },
  { pattern: /\bTC-[0-9]/, label: '测试用例编号（TC-07-31）' },
]

test('面向模型的文案不含内部代号与实现术语', () => {
  const files = walk(SRC_DIR)
  assert.ok(files.length >= 20, '应扫到源码树')

  /** @type {string[]} */
  const violations = []
  for (const path of files) {
    const source = stripComments(readFileSync(path, 'utf8'))
    source.split('\n').forEach((line, index) => {
      for (const { pattern, label } of FORBIDDEN) {
        if (pattern.test(line)) {
          violations.push(`${relative(SRC_DIR, path)}:${index + 1} 含${label}：${line.trim()}`)
        }
      }
    })
  }

  assert.deepEqual(violations, [], `发现内部代号泄漏到模型可见文案：\n${violations.join('\n')}`)
})
