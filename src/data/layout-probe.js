// @ts-check
/**
 * data/layout-probe.js — 把"用户给的路径"换算成"reader 要的 uri"（specs/11 R21）。
 *
 * 背景：`hydrodataset` 的 reader 把 `uri` 当数据根，再拼固定相对路径。用户手工下载
 * 官方包后常把路径指到数据集目录本身（`.../CAMELS_US`），而 reader 要的是它的上一级。
 * 让 agent 去猜是浪费：这是纯文件系统的确定性判断。
 *
 * 设计约束（R21）：
 * - 上界写死：祖先 ≤2 层、下沉 ≤1 层（最多 8 个候选）、候选总数有界。
 * - 只读文件系统，**不构造上游 reader、不联网**。
 * - 多候选且无法判定时不猜，抛 `INVALID_INPUT` 并列出候选。
 * - 结果如实标注 `verified`：只有命中 `PUBLIC_SUFFIXES` 里核对过的后缀才算验证过。
 *
 * @module dsh-hydrosystem/data/layout-probe
 */

import { dirname, basename, isAbsolute, join, resolve, sep } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { canVerifyLayout, rootDirsFor, suffixesFor } from './layouts.js'

/** 祖先最多上溯几层（R21 写死的上界）。 */
const MAX_ASCEND = 2

/** 下沉时最多看几个子目录（排序后取前 N，保证可复现）。 */
const MAX_DESCEND = 8

/** 锚点搜索的最大下沉层数：用户可能把路径指到 `usgs_streamflow` 的任一级祖先。 */
const MAX_ANCHOR_DEPTH = 4

/**
 * @typedef {object} ProbeResult
 * @property {string} uri          reader 应该拿到的数据根（绝对路径）
 * @property {string} how          `as-given` / `ascend-1` / `ascend-2` / `descend-1`
 * @property {boolean} verified    是否用核对过的后缀验证过布局
 * @property {string|null} matched 命中的相对后缀（`/` 连接），未验证时为 null
 * @property {string[]} hints      给用户的说明（为什么要调整路径）
 */

/**
 * 依次尝试的根候选：自身 → 祖先（最多 2 层）。
 *
 * @param {string} startPath 绝对路径
 * @returns {{ path: string, how: string }[]}
 */
export function rootCandidates(startPath) {
  const absolute = resolve(startPath)
  /** @type {{ path: string, how: string }[]} */
  const out = [{ path: absolute, how: 'as-given' }]
  let current = absolute
  for (let level = 1; level <= MAX_ASCEND; level += 1) {
    const parent = dirname(current)
    if (parent === current) break
    out.push({ path: parent, how: `ascend-${level}` })
    current = parent
  }
  return out
}

/**
 * @param {any} io
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function isDirectory(io, path) {
  try {
    const stat = await io.fs.stat(path)
    return stat?.isDirectory === true
  } catch {
    return false
  }
}

/**
 * 子目录候选（排序后取前 N）。
 *
 * @param {any} io
 * @param {string} parent
 * @returns {Promise<string[]>}
 */
async function childDirectories(io, parent) {
  let entries
  try {
    entries = await io.fs.readdir(parent)
  } catch {
    return []
  }
  /** @type {string[]} */
  const out = []
  for (const entry of entries ?? []) {
    const name = typeof entry === 'string' ? entry : entry?.name
    if (typeof name !== 'string' || name === '' || name.startsWith('.')) continue
    const full = join(parent, name)
    if (await isDirectory(io, full)) out.push(full)
  }
  out.sort()
  return out.slice(0, MAX_DESCEND)
}

/**
 * 判断 `uri` 下是否存在某个核对过的后缀。
 *
 * @param {any} io
 * @param {string} uri
 * @param {readonly (readonly string[])[]} suffixes
 * @returns {Promise<string|null>}
 */
async function matchSuffix(io, uri, suffixes) {
  for (const parts of suffixes) {
    const target = join(uri, ...parts)
    try {
      const stat = await io.fs.stat(target)
      if (stat?.isDirectory === true || stat?.isFile === true) return parts.join('/')
    } catch {
      // 不存在就是没命中，继续下一个后缀
    }
  }
  return null
}

/**
 * 在 `root` 自身及其下 ≤`maxDepth` 层里找名为 `name` 的目录（BFS，逐层有界）。
 *
 * @param {any} io
 * @param {string} root
 * @param {string} name
 * @param {number} maxDepth
 * @returns {Promise<string|null>}
 */
async function findAnchor(io, root, name, maxDepth) {
  if (basename(root) === name) return root
  /** @type {string[]} */
  let level = [root]
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    /** @type {string[]} */
    const next = []
    for (const dir of level) {
      for (const child of await childDirectories(io, dir)) {
        if (basename(child) === name) return child
        next.push(child)
      }
    }
    if (next.length === 0) break
    level = next
  }
  return null
}

/**
 * 锚点搜索：找到后缀的**最后一段**目录，再逐级上溯核对每一段，反推出数据根。
 *
 * 为什么需要它：只做"候选根 + 完整后缀"的存在性检查，要求用户给的路径恰好是数据根
 * 或其两级祖先；用户实际可能指到任意深（`.../basin_dataset_public_v1p2` 甚至
 * `usgs_streamflow` 本身）。锚点在目录树里是唯一的，从它上溯是精确的。
 *
 * @param {any} io
 * @param {string} startPath
 * @param {readonly (readonly string[])[]} suffixes
 * @returns {Promise<{ uri: string, matched: string } | null>}
 */
async function matchByAnchor(io, startPath, suffixes) {
  const absolute = resolve(startPath)
  for (const parts of suffixes) {
    const anchor = await findAnchor(io, absolute, parts[parts.length - 1], MAX_ANCHOR_DEPTH)
    if (anchor === null) continue
    let cursor = anchor
    let ok = true
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      if (basename(cursor) !== parts[index]) {
        ok = false
        break
      }
      if (index > 0) cursor = dirname(cursor)
    }
    if (ok) return { uri: dirname(cursor), matched: parts.join('/') }
  }
  return null
}

/**
 * 用两个绝对路径的层级差描述"怎么调整的"，供用户与登记表理解。
 *
 * @param {string} uri
 * @param {string} startPath
 * @returns {string}
 */
function howFor(uri, startPath) {
  const from = resolve(startPath)
  if (uri === from) return 'as-given'
  const fromParts = from.split(sep).filter(Boolean)
  const uriParts = uri.split(sep).filter(Boolean)
  let common = 0
  while (common < fromParts.length && common < uriParts.length && fromParts[common] === uriParts[common]) {
    common += 1
  }
  if (uriParts.length > fromParts.length) {
    return `descend-${uriParts.length - fromParts.length}`
  }
  return `ascend-${fromParts.length - uriParts.length}`
}

/**
 * 探测公开数据集的数据根。
 *
 * 顺序：
 * 1. 候选根（自身 → 祖先 ≤2）上直接存在完整后缀 → 命中；
 * 2. 锚点搜索（自身及下 ≤4 层找后缀末段，再上溯核对）；
 * 3. 自身之下的子目录名 == 数据集顶层目录名（未验证推断）；
 * 4. 全无 → 原样返回 + 说明期望结构。
 *
 * @param {{ io: any, startPath: string, reader: string }} input
 * @returns {Promise<ProbeResult>}
 */
export async function probePublicRoot({ io, startPath, reader }) {
  const suffixes = suffixesFor(reader)
  const rootDirs = rootDirsFor(reader)

  for (const candidate of rootCandidates(startPath)) {
    const matched = await matchSuffix(io, candidate.path, suffixes)
    if (matched !== null) {
      return describe(candidate.path, howFor(candidate.path, startPath), true, matched, startPath, suffixes)
    }
  }

  const anchored = await matchByAnchor(io, startPath, suffixes)
  if (anchored !== null) {
    return describe(anchored.uri, howFor(anchored.uri, startPath), true, anchored.matched, startPath, suffixes)
  }

  // 自身之内找：用户可能指到了 `~/data`，而数据集是 `~/data/CAMELS_US`。
  for (const child of await childDirectories(io, resolve(startPath))) {
    const name = basename(child)
    if (rootDirs.length > 0 && rootDirs.includes(name) === false) continue
    const matched = await matchSuffix(io, resolve(startPath), suffixes)
    if (matched !== null) {
      return describe(resolve(startPath), 'as-given', true, matched, startPath, suffixes)
    }
    // 没有核对过的后缀时，靠"子目录名 == 数据集顶层目录名"退一步判断（未验证）。
    if (!canVerifyLayout(reader) && rootDirs.includes(name)) {
      return {
        uri: resolve(startPath),
        how: 'as-given',
        verified: false,
        matched: null,
        hints: [
          `目录 ${startPath} 下有 ${name}/，看起来是 ${reader} 的数据根，但没有可核对的目录骨架，采用未验证的推断。`,
        ],
      }
    }
  }

  // 没有任何可核对的后缀：只能按"路径本身是否就是数据集目录"上溯一层。
  if (canVerifyLayout(reader) === false && rootDirs.length > 0) {
    const absolute = resolve(startPath)
    if (rootDirs.includes(basename(absolute))) {
      return {
        uri: dirname(absolute),
        how: 'ascend-1',
        verified: false,
        matched: null,
        hints: [
          `你给的路径是 ${basename(absolute)} 目录本身，而 ${reader} 期望它的上一级作为数据根；本数据集没有可核对的骨架，已按目录名推断，未验证。`,
        ],
      }
    }
  }

  return {
    uri: resolve(startPath),
    how: 'as-given',
    verified: false,
    matched: null,
    hints: [
      canVerifyLayout(reader)
        ? `${reader} 期望的数据根下有 ${suffixes[0].join('/')}，但在 ${startPath} 及其上下两级都没找到。`
        : `${reader} 没有可核对的目录骨架，按你给的路径原样使用，未验证。`,
    ],
  }
}

/**
 * 探测自制数据集（`selfmade` / `longterm`）的数据根：找 `attributes/attributes.csv`。
 *
 * @param {{ io: any, startPath: string }} input
 * @returns {Promise<ProbeResult>}
 */
export async function probeSelfMadeRoot({ io, startPath }) {
  const absolute = resolve(startPath)

  if (await hasAttributes(io, absolute)) {
    return { uri: absolute, how: 'as-given', verified: true, matched: 'attributes/attributes.csv', hints: [] }
  }

  const children = await childDirectories(io, absolute)
  /** @type {string[]} */
  const hits = []
  for (const child of children) {
    if (await hasAttributes(io, child)) hits.push(child)
  }
  if (hits.length === 1) {
    return {
      uri: hits[0],
      how: 'descend-1',
      verified: true,
      matched: 'attributes/attributes.csv',
      hints: [`已在你给的目录里找到数据集本体 ${basename(hits[0])}（含 attributes/attributes.csv），路径已指到它。`],
    }
  }
  if (hits.length > 1) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `你给的目录下有 ${hits.length} 个都像数据集（各自含 attributes/attributes.csv），不替你猜是哪一个。`,
      { details: { candidates: hits.slice(0, 10), hint: `请把 path 直接指向其中之一，例如 ${hits[0]}` } },
    )
  }

  for (const candidate of rootCandidates(absolute).slice(1)) {
    if (await hasAttributes(io, candidate.path)) {
      return {
        uri: candidate.path,
        how: candidate.how,
        verified: true,
        matched: 'attributes/attributes.csv',
        hints: [`你给的路径里没有 attributes/attributes.csv，但 ${candidate.how === 'ascend-1' ? '上一级' : '上两级'}目录有，已改用 ${candidate.path}。`],
      }
    }
  }

  return {
    uri: absolute,
    how: 'as-given',
    verified: false,
    matched: null,
    hints: [`没有在 ${absolute} 及其上下两级找到 attributes/attributes.csv——自制数据集必须有它（见 hydro_dataset create_template）。`],
  }
}

/**
 * @param {any} io
 * @param {string} root
 * @returns {Promise<boolean>}
 */
async function hasAttributes(io, root) {
  try {
    const stat = await io.fs.stat(join(root, 'attributes', 'attributes.csv'))
    return stat?.isFile === true || stat?.isDirectory !== true
  } catch {
    return false
  }
}

/**
 * @param {string} uri
 * @param {string} how
 * @param {boolean} verified
 * @param {string|null} matched
 * @param {string} startPath
 * @param {readonly (readonly string[])[]} suffixes
 * @returns {ProbeResult}
 */
function describe(uri, how, verified, matched, startPath, suffixes) {
  /** @type {string[]} */
  const hints = []
  if (resolve(startPath) !== uri) {
    hints.push(
      how.startsWith('ascend')
        ? `你给的路径是数据集目录本身，${how === 'ascend-1' ? '上一级' : '上两级'}才是上游要的数据根；已改用 ${uri}。`
        : `已把数据根调整到 ${uri}。`,
    )
  }
  return { uri, how, verified, matched, hints: hints.length > 0 ? hints : [] }
}

/**
 * 统一入口：按 reader 家族选探测策略。
 *
 * @param {{ io: any, startPath: string, reader: string, publicAlias: boolean }} input
 * @returns {Promise<ProbeResult>}
 */
export async function probeDatasetRoot({ io, startPath, reader, publicAlias }) {
  if (typeof startPath !== 'string' || startPath === '' || isAbsolute(startPath) === false) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `path 必须是绝对路径，收到 "${startPath}"。`)
  }
  if (publicAlias === true) return probePublicRoot({ io, startPath, reader })
  if (reader === 'selfmade' || reader === 'longterm') return probeSelfMadeRoot({ io, startPath })
  // 其余 reader（station / grdc / floodevent / …）的目录结构由上游包决定，不做猜测。
  return {
    uri: resolve(startPath),
    how: 'as-given',
    verified: false,
    matched: null,
    hints: [`reader=${reader} 的数据目录结构由上游包决定，插件没有核对过它的骨架，按你给的路径原样使用。`],
  }
}
