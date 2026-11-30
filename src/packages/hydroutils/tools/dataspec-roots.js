// @ts-check
/**
 * tools/dataspec-roots.js — DataSpec 路径的边界判定（集中一份）。
 *
 * ## 为什么需要"额外允许根"
 *
 * 四个消费工具都要求 `path` 落在**会话工作区**内，这是为了防止 agent 顺手读到
 * 用户机器上的任意文件。但 DataSpec 第三形态（`{dataset,basinId,variable}`）会由
 * 插件自己把序列物化成 CSV，写到 `<cacheRoot>/series/<key>.csv`——那是插件自己的
 * 缓存目录，通常在 `$DSH_HOME` 下，**必然在会话工作区之外**。
 *
 * 早期版本没有这条豁免，表现为 dataset 形态一旦真用就报
 * `input.path 越界：/…/cache/hydrosystem/series/xxx.csv 不在会话工作区 /ws 内`——
 * 也就是"参数校验通过、真跑必失败"。所以这里显式承认插件缓存是可信来源，
 * 并且**只**承认 `<cacheRoot>/series/` 这一个子目录，不放宽到整个 cacheRoot。
 *
 * 同理，`hydro_series` 的产物（`<artifactsDir>/<dataset>/…/series/<kind>-<key>/data.csv`）
 * 也是插件自己写出来的文件，用户读回来喂 diagnose/plot 是正常用法。所以产物库
 * 根目录也进白名单——但只到 `<artifactsDir>` 这一层，不是整个 `$DSH_HOME`。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/dataspec-roots
 */

import { isAbsolute, relative, resolve } from 'node:path'

/**
 * 判断 `target` 是否就是 `root` 或位于其下（纯词法，不做 realpath）。
 *
 * 权威校验仍在 Python 侧（`realpath` 后复核，能识别符号链接逃逸）。
 *
 * @param {string} root 绝对路径。
 * @param {string} target 绝对路径。
 * @returns {boolean}
 */
export function isWithin(root, target) {
  if (!isAbsolute(root) || !isAbsolute(target)) return false
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 物化缓存目录（`<cacheRoot>/series`）；`cacheRoot` 缺失时返回 null。
 *
 * @param {{cacheRoot?: string}} [config]
 * @returns {string|null}
 */
export function materializedRoot(config) {
  const cacheRoot = typeof config?.cacheRoot === 'string' ? config.cacheRoot : ''
  if (cacheRoot === '' || !isAbsolute(cacheRoot)) return null
  return resolve(cacheRoot, 'series')
}

/**
 * 路径是否在允许范围内：会话工作区，或（显式关闭边界检查时）任意位置，或插件物化缓存。
 *
 * @param {string} absolute 已解析成绝对路径的目标。
 * @param {{workspaceRoot: string, allowOutside: boolean, config?: any}} input
 * @returns {boolean}
 */
export function isSpecPathAllowed(absolute, { workspaceRoot, allowOutside, config }) {
  if (allowOutside) return true
  if (isWithin(workspaceRoot, absolute)) return true
  for (const root of readableRoots(config)) {
    if (isWithin(root, absolute)) return true
  }
  return false
}

/**
 * 产物库根目录（`<artifactsDir>`）；未配置或非绝对路径返回 null。
 *
 * 用途：`hydro_series` 落盘的宽表在产物库里，用户会直接把
 * `artifacts[0].path` 喂回 `hydro_diagnose` / `hydro_plot`。那不是"用户机器上的
 * 任意文件"，而是插件自己刚写出来的产物，拒之门外只会逼用户手动复制。
 *
 * @param {{artifactsDir?: string}} [config]
 * @returns {string|null}
 */
export function artifactsRootOf(config) {
  const dir = typeof config?.artifactsDir === 'string' ? config.artifactsDir : ''
  if (dir === '' || !isAbsolute(dir)) return null
  return resolve(dir)
}

/**
 * 可以读回的全部插件自有目录（物化缓存 + 产物库），去重后返回。
 *
 * 这是四个消费工具传入 Python `allowedRoots` 的唯一来源：目录名不再各写一份，
 * 否则改了豁免范围必然有一处漏掉（真机事故：plot 只在 JS 侧豁免）。
 *
 * @param {{cacheRoot?: string, artifactsDir?: string}} [config]
 * @returns {string[]}
 */
export function readableRoots(config) {
  const roots = []
  const cache = materializedRoot(config)
  if (cache !== null) roots.push(cache)
  const artifacts = artifactsRootOf(config)
  if (artifacts !== null && !roots.includes(artifacts)) roots.push(artifacts)
  return roots
}

/**
 * 需要传给 Python 侧 `allowedRoots` 的目录列表（当前只有物化缓存）。
 *
 * Python 侧每个脚本都会独立复核 `path` 的边界（`realpath` 后判包含），
 * 因此 JS 侧放行还不够——必须把同一份白名单传下去，否则数据集形态在真机上
 * 会死在脚本里那句「path 越界」。
 *
 * @param {{cacheRoot?: string}} [config]
 * @returns {string[]}
 */
export function materializedRoots(config) {
  const root = materializedRoot(config)
  return root === null ? [] : [root]
}
