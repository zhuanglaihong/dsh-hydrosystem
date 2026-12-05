// @ts-check
/**
 * 锁文件一致性守卫。
 *
 * `src/env/lock.js` 是由 `scripts/sync-lock.mjs` 从 `packaging/requirements.lock.txt`
 * **编译生成**的。生成的目的是：发布时 `files` 只带 `src/`，运行期不该去猜
 * `packaging/` 的相对路径（DSH 会把包解到任意位置）。
 *
 * 代价是"两份真相"，所以必须有这个测试：任何一方被手改而没同步，立刻判红。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

import { LOCK_PACKAGES, KEY_PINS } from '../../src/env/lock.js'

const LOCK_TXT = fileURLToPath(new URL('../../packaging/requirements.lock.txt', import.meta.url))

/** 解析 `requirements.lock.txt`（与 scripts/sync-lock.mjs 同一算法）。 */
function parseLockText(text) {
  /** @type {string[]} */
  const specs = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    specs.push(line)
  }
  return specs.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
}

test('lock.txt 与 lock.js 的包清单完全一致（必须跑 node scripts/sync-lock.mjs）', () => {
  const fromFile = parseLockText(readFileSync(LOCK_TXT, 'utf8'))
  assert.deepEqual([...LOCK_PACKAGES], fromFile, '两边不一致：改了锁文件后忘了重新生成 src/env/lock.js')
})

test('每一条都是 name==version 且无重复', () => {
  const seen = new Set()
  for (const spec of LOCK_PACKAGES) {
    assert.match(spec, /^[A-Za-z0-9._-]+==[^\s=]+$/, `格式非法：${spec}`)
    const name = spec.split('==')[0].toLowerCase()
    assert.equal(seen.has(name), false, `重复声明：${name}`)
    seen.add(name)
  }
})

test('关键 pin 与清单自洽（防止改一处忘另一处）', () => {
  for (const [name, version] of Object.entries(KEY_PINS)) {
    const hit = LOCK_PACKAGES.find((spec) => spec.toLowerCase().startsWith(`${name}==`))
    assert.ok(hit !== undefined, `清单里没有 ${name}`)
    assert.equal(hit.split('==')[1], version, `${name} 的 KEY_PINS 与实际 pin 不一致`)
  }
})

test('三个能力域的核心包都在清单里，且版本符合审阅结论', () => {
  // aqua-fetch 钉 pandas <= 2.3.3，这是整个依赖图的硬交点，改它会连锁崩
  assert.equal(KEY_PINS.pandas, '2.3.3')
  assert.equal(KEY_PINS.polars, '1.30.0', 'polars 2.x 会多拉 145MB 的 polars-runtime-32')
  assert.equal(KEY_PINS.xarray, '2025.10.0')
  for (const name of ['hydroutils', 'hydrodataset', 'hydrodatasource']) {
    assert.ok(Object.hasOwn(KEY_PINS, name), `缺少 ${name}`)
  }
})

test('清单里不得出现运行期永不 import 的重包（全闭包实测 1.3GB）', () => {
  const text = LOCK_PACKAGES.join('\n').toLowerCase()
  const banned = [
    'mkdocs',
    'mkdocstrings',
    'gitpython',
    'numba',
    'llvmlite',
    'pyarrow',
    'rasterio',
    'fiona',
    'eccodes',
    'psycopg2',
    'dask',
    'bokeh',
    'pygeohydro',
  ]
  for (const name of banned) {
    assert.equal(text.includes(`${name}==`), false, `锁文件不应包含 ${name}`)
  }
})