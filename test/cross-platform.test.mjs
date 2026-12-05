// @ts-check
/**
 * 跨平台静态体检（Windows / Linux / macOS 都要能跑）。
 *
 * 为什么需要：开发机是 macOS，很多 POSIX 假设在别处才炸。真实已经踩到的坑：
 *   - DSH 自带 Python 在 Windows 是 `dependencies/python/python.exe`（没有 `bin/`）
 *   - Windows 没有 POSIX 信号语义，`child.kill()` 杀不掉子进程树
 *   - 独立解释器扫描位在 Windows 完全不同（`%APPDATA%\uv\python` 等）
 *
 * 本测试用**文本扫描**拦住最容易复发的几类：
 *   1. `src/` 里出现 POSIX 绝对路径字面量（白名单：locate.js 的 brew 扫描位）
 *   2. `src/` 里出现 Windows 盘符绝对路径字面量（`C:\`、`/Users/`、`/home/`）
 *   3. Python 脚本里出现硬编码 `/tmp`、`shell=True`
 *   4. 除 IO 适配层外，不得直接读 `process.platform`（应经注入的 `io.platform`，否则无法测）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')

/**
 * 递归收集文件。
 * @param {string} dir
 * @param {(name: string) => boolean} accept
 * @returns {string[]}
 */
function collect(dir, accept) {
  /** @type {string[]} */
  const out = []
  /** @param {string} current */
  const walk = (current) => {
    let entries
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry)
      let info
      try {
        info = statSync(full)
      } catch {
        continue
      }
      if (info.isDirectory()) walk(full)
      else if (accept(entry)) out.push(full)
    }
  }
  walk(dir)
  return out
}

/** 允许出现 POSIX 绝对路径的文件（扫描独立解释器的 brew 位置）。 */
const POSIX_PATH_ALLOWLIST = new Set(['src/env/locate.js'])

/** 仓库内相对路径，统一用 `/`——Windows 上 `join()` 给的是反斜杠。 */
function relativeOf(file) {
  return relative(ROOT, file).split(sep).join('/')
}

test('src/ 里不得出现 POSIX 绝对路径字面量（locate.js 的 brew 扫描位除外）', () => {
  const files = collect(join(ROOT, 'src'), (name) => name.endsWith('.js'))
  assert.ok(files.length > 10, '扫描逻辑可能失效')

  /** @type {string[]} */
  const offenders = []
  for (const file of files) {
    const rel = relativeOf(file)
    if (POSIX_PATH_ALLOWLIST.has(rel)) continue
    const text = readFileSync(file, 'utf8')
    for (const pattern of [/'\/bin\//, /"\/bin\//, /'\/usr\/(?:bin|local)/, /'\/tmp\//, /"\/tmp\//]) {
      if (pattern.test(text)) offenders.push(`${rel} → ${pattern}`)
    }
  }
  assert.deepEqual(offenders, [], `发现硬编码 POSIX 路径（应先经 path.join 或注入平台配置）：\n${offenders.join('\n')}`)
})

test('src/ 里不得出现开发机绝对路径（/Users/、/home/、盘符）', () => {
  const files = collect(join(ROOT, 'src'), (name) => name.endsWith('.js') || name.endsWith('.py'))
  /** @type {string[]} */
  const offenders = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const pattern of [/\/Users\/[A-Za-z]/, /\/home\/[A-Za-z]/, /[A-Za-z]:\\\\Users/]) {
      if (pattern.test(text)) offenders.push(`${relativeOf(file)} → ${pattern}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('Python 脚本不得硬编码 /tmp 或使用 shell=True', () => {
  const files = collect(join(ROOT, 'src'), (name) => name.endsWith('.py'))
  assert.ok(files.length >= 5, `应至少 5 个脚本，实际 ${files.length}`)
  /** @type {string[]} */
  const offenders = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    if (/['"]\/tmp\//.test(text)) offenders.push(`${relativeOf(file)} → /tmp/`)
    if (/shell\s*=\s*True/.test(text)) offenders.push(`${relativeOf(file)} → shell=True`)
  }
  assert.deepEqual(offenders, [])
})

test('process.platform 只允许出现在 IO 适配层（其余模块经注入 io.platform）', () => {
  const files = collect(join(ROOT, 'src'), (name) => name.endsWith('.js'))
  /** @type {string[]} */
  const offenders = []
  for (const file of files) {
    const rel = relativeOf(file)
    const text = readFileSync(file, 'utf8')
    if (!/process\.platform/.test(text)) continue
    // bridge/node-io.js 是唯一允许的地方（它把平台注入给其它模块）
    if (rel === 'src/bridge/node-io.js') continue
    offenders.push(rel)
  }
  assert.deepEqual(
    offenders,
    [],
    '直接读 process.platform 会绕过注入、无法在别的平台上测；请改用 io.platform',
  )
})