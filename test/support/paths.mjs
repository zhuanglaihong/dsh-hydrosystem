// @ts-check
/**
 * 跨平台路径断言工具。
 *
 * 为什么需要它：Windows 上 `join('/ws', 'q.csv')` 得到 `\\ws\\q.csv`、
 * `resolve('/ws', 'q.csv')` 还会加盘符（`D:\\ws\\q.csv`）。测试里若写死 POSIX
 * 字面量，逻辑完全正确也会红——这类红只说明断言不跨平台，不说明实现有问题。
 *
 * 用法：把「期望是本机绝对路径」的断言换成 expectPath / expectPaths，
 * 它们在比较前把两侧都归一成 POSIX 形式并去掉盘符。
 */
import assert from 'node:assert/strict'
import { sep } from 'node:path'

/**
 * 归一路径字符串：本机分隔符 → '/'，去掉 Windows 盘符与前导重复斜杠。
 * @param {unknown} value
 * @returns {unknown}
 */
export function posixPath(value) {
  if (typeof value !== 'string') return value
  let out = value.split(sep).join('/')
  if (sep === '/') out = out.replace(/\\/g, '/')
  out = out.replace(/^[A-Za-z]:/, '')
  if (out.length > 1) out = out.replace(/\/+$/, '')
  return out
}

/**
 * 递归归一：字符串走 posixPath，数组/普通对象逐项处理，其余原样返回。
 * @param {unknown} value
 * @returns {unknown}
 */
export function posixDeep(value) {
  if (Array.isArray(value)) return value.map(posixDeep)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = posixDeep(item)
    return out
  }
  return posixPath(value)
}

/**
 * 断言两条路径等价（忽略分隔符与盘符差异）。
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} [message]
 */
export function expectPath(actual, expected, message) {
  assert.equal(posixPath(actual), posixPath(expected), message)
}

/**
 * 断言两个结构深等价，其中所有字符串按路径归一。
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} [message]
 */
export function expectPaths(actual, expected, message) {
  assert.deepEqual(posixDeep(actual), posixDeep(expected), message)
}
