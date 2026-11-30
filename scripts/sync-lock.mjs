#!/usr/bin/env node
// @ts-check
/**
 * sync-lock.mjs — 把 `packaging/requirements.lock.txt` 编译成 `src/env/lock.js`。
 *
 * 为什么要编译一份 JS 而不是运行时读文件：插件发布时 `files` 只带 `src/`，
 * 运行期去猜 `packaging/` 的相对路径容易在打包/安装形态下失效（DSH 会把包解到
 * 任意位置）。编译成模块后，安装清单与代码同生命周期，且由
 * `test/unit/lock-sync.test.mjs` 守着两边不许漂移。
 *
 * 用法：node scripts/sync-lock.mjs
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const lockPath = join(root, 'packaging', 'requirements.lock.txt')
const outPath = join(root, 'src', 'env', 'lock.js')

const text = await readFile(lockPath, 'utf8')
/** @type {string[]} */
const specs = []
for (const raw of text.split('\n')) {
  const line = raw.trim()
  if (line === '' || line.startsWith('#')) continue
  if (!/^[A-Za-z0-9._-]+==[^\s=]+$/.test(line)) {
    throw new Error(`requirements.lock.txt 里出现无法解析的行：${line}`)
  }
  specs.push(line)
}
specs.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))

const body = `// @ts-check
/**
 * 运行环境的版本权威清单（**自动生成，不要手改**）。
 *
 * 来源：\`packaging/requirements.lock.txt\`，由 \`node scripts/sync-lock.mjs\` 编译。
 * 两边不一致会被 \`test/unit/lock-sync.test.mjs\` 判红。
 *
 * 为什么是"够用闭包"而不是上游声明的全闭包：全闭包实测安装后 venv 1.3 GB，
 * 其中约 870 MB 是运行期永不 import 的东西（mkdocs 文档栈、dask/distributed、
 * pyarrow、llvmlite/numba、rasterio/fiona、eccodes/cfgrib、psycopg2/sqlalchemy、
 * bokeh、pygeohydro 等）。本清单是"逐个 import 尝试、缺谁补谁"得到的下界，
 * 装出来 433 MB，且 49 个 reader 模块全部可 import。
 *
 * 安装方式固定为 \`pip install --no-deps <这些包>\`：让 pip 自己解析会按
 * Requires-Dist 重新拉回那 870 MB。
 *
 * @module dsh-hydrosystem/env/lock
 */

/** @type {readonly string[]} */
export const LOCK_PACKAGES = Object.freeze(${JSON.stringify(specs, null, 2)})

/** 关键 pin（文档与守卫用；值必须与上面的清单一致）。 */
export const KEY_PINS = Object.freeze(${JSON.stringify(
  Object.fromEntries(
    [
      'pandas',
      'numpy',
      'xarray',
      'hydroutils',
      'hydrodataset',
      'hydrodatasource',
      'aqua-fetch',
      'polars',
    ].map((name) => {
      const hit = specs.find((s) => s.split('==')[0].toLowerCase() === name)
      if (hit === undefined) throw new Error(`锁文件缺少关键 pin：${name}`)
      return [name, hit.split('==')[1]]
    }),
  ),
  null,
  2,
)})
`

await writeFile(outPath, body, 'utf8')
console.log(`已写入 ${outPath}（${specs.length} 个包）`)