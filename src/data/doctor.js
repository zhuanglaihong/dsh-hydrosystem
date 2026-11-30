// @ts-check
/**
 * data/doctor.js — 数据层体检字段 `dataLayer`（specs/10 §2.5）。
 *
 * **"doctor" 不是独立命令**：它就是 `hydro_workspace {action:'status'}` 返回里
 * 多出来的一个 `dataLayer` 对象，让 agent 不用先撞一次 `ENV_NOT_READY`
 * 才知道数据层缺什么。
 *
 * 设计原则：**体检永不抛错**。任何一项取不到就填 `null`/`false` 并附 hint，
 * 因为"体检失败"本身就是最需要被看到的信息。
 *
 * @module dsh-hydrosystem/data/doctor
 */

import { join } from 'node:path'

import { LOCATION_PATH_KEYS, locationsSource, validateLocations } from './locations.js'
import { inspectSettings } from './settings-bridge.js'

/**
 * 递归求目录字节数（R13：目录不存在 → `null`，不是 0）。
 *
 * 设深度上限，避免符号链接自指或超深树把体检拖死。
 *
 * @param {any} io - io 契约。
 * @param {string} dir - 目录绝对路径。
 * @param {number} [depth] - 当前深度。
 * @returns {Promise<number|null>} 字节数；目录不存在或不可读 → null。
 */
export async function directoryBytes(io, dir, depth = 0) {
  if (depth > 12) return 0
  let stat = null
  try {
    stat = await io.fs.stat(dir)
  } catch {
    return null
  }
  if (!stat.isDirectory) return stat.size ?? null

  let total = 0
  /** @type {string[]} */
  let names = []
  try {
    names = await io.fs.readdir(dir)
  } catch {
    return total
  }
  for (const name of names) {
    const child = join(dir, name)
    const size = await directoryBytes(io, child, depth + 1)
    if (size !== null) total += size
  }
  return total
}

/**
 * 列出 `registryDir/datasets/` 下已登记的数据集 id（不含 `.json`）。
 *
 * @param {any} io - io 契约。
 * @param {string} registryDir - 登记表根。
 * @returns {Promise<{ids: string[], readable: boolean}>} 已登记 id；目录不存在时 `readable:false`。
 */
async function listRegistered(io, registryDir) {
  const dir = join(registryDir, 'datasets')
  try {
    if (!(await io.fs.exists(dir))) return { ids: [], readable: true }
    const names = await io.fs.readdir(dir)
    return { ids: names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).sort(), readable: true }
  } catch {
    return { ids: [], readable: false }
  }
}

/**
 * 探测三个数据层包能否导入。
 *
 * 解释器为空（venv 未就绪）时返回三项 `null`——"不知道"与"失败"是两件事，
 * 不能都写成 `false`，否则用户会以为是版本冲突。
 *
 * @param {object} input
 * @param {any} input.io - io 契约。
 * @param {string} input.interpreter - Python 解释器绝对路径；空串表示未就绪。
 * @param {number} [input.timeoutMs] - 单个探测超时。
 * @returns {Promise<{hydrodataset: boolean|null, aqua_fetch: boolean|null, hydrodatasource_reader: boolean|null}>}
 */
async function probeImports({ io, interpreter, timeoutMs = 60_000 }) {
  /** @type {{hydrodataset: boolean|null, aqua_fetch: boolean|null, hydrodatasource_reader: boolean|null}} */
  const result = { hydrodataset: null, aqua_fetch: null, hydrodatasource_reader: null }
  if (typeof interpreter !== 'string' || interpreter.trim() === '') return result

  /** @type {[keyof typeof result, string][]} */
  const checks = [
    ['hydrodataset', 'import hydrodataset'],
    ['aqua_fetch', 'import aqua_fetch'],
    ['hydrodatasource_reader', 'from hydrodatasource.reader import data_source'],
  ]
  for (const [key, statement] of checks) {
    try {
      const run = await io.run([interpreter, '-c', statement], { timeoutMs })
      result[key] = run.code === 0
    } catch {
      result[key] = false
    }
  }
  return result
}

/**
 * 汇总 `dataLayer` 体检结果（R12 / R13）。
 *
 * @param {object} input
 * @param {Record<string, any>} input.config - 归一后的配置。
 * @param {any} input.io - io 契约。
 * @param {object|null} input.locations - `ensureLocations()` 的路径表；null 表示不可用。
 * @param {string} [input.interpreter] - Python 解释器；空串/缺省表示 venv 未就绪。
 * @param {Record<string, string>} [input.defaults] - `defaultRoots()` 的结果；用于判定 `locations.source`。
 * @param {string} [input.home] - home 覆盖（测试注入）。
 * @param {Record<string, string>} [input.env] - home 兜底用的 env。
 * @param {number} [input.timeoutMs] - import 探测超时。
 * @returns {Promise<object>} `dataLayer` 对象。
 */
export async function collectDataLayer({
  config,
  io,
  locations,
  interpreter = '',
  defaults,
  home,
  env,
  timeoutMs,
}) {
  /** @type {string[]} */
  const hints = []

  // ── locations ──
  const locationsValid = locations !== null && locations !== undefined && validateLocations(locations).valid
  if (!locationsValid) hints.push('路径表 locations.json 不可用，数据层目录以当前配置为准。')
  const source = locationsValid && defaults ? locationsSource(/** @type {any} */ (locations), defaults) : 'generated'

  // ── 生态桥 ──
  const settings = await inspectSettings({ config, io, home, env })
  hints.push(...settings.hints)

  // ── 登记表 / 孤儿目录 ──
  const registered = await listRegistered(io, config.registryDir)
  if (!registered.readable) hints.push(`无法读取登记表目录 ${join(config.registryDir, 'datasets')}。`)

  /** @type {string[]} */
  let orphanDirs = []
  try {
    if (await io.fs.exists(config.datasetsDir)) {
      const entries = await io.fs.readdir(config.datasetsDir)
      const known = new Set(registered.ids)
      for (const name of entries.sort()) {
        const child = join(config.datasetsDir, name)
        let isDirectory = false
        try {
          isDirectory = (await io.fs.stat(child)).isDirectory
        } catch {
          isDirectory = false
        }
        if (isDirectory && !known.has(name)) orphanDirs.push(name)
      }
    }
  } catch {
    orphanDirs = []
  }
  if (orphanDirs.length > 0) {
    hints.push(
      `数据集目录里有 ${orphanDirs.length} 个目录没有登记表（${orphanDirs.slice(0, 5).join(', ')}` +
        `${orphanDirs.length > 5 ? ' …' : ''}）；如果这些是你的数据，可用 hydro_dataset register_local 重新登记。`,
    )
  }

  // ── 体积 / 导入 ──
  const datasetDirBytes = await directoryBytes(io, config.datasetsDir)
  const imports = await probeImports({ io, interpreter, timeoutMs })

  const importsKnown = Object.values(imports).every((value) => value !== null)
  const importsOk = importsKnown && Object.values(imports).every((value) => value === true)
  if (importsKnown && !importsOk) {
    const missing = Object.entries(imports)
      .filter(([, ok]) => ok !== true)
      .map(([name]) => name)
    hints.push(`数据层依赖已装但导入失败：${missing.join(', ')}；请检查 requirements.lock.txt 的版本是否匹配。`)
  }

  return {
    ready: locationsValid && settings.synced && importsOk,
    locations: {
      exists: locations !== null && locations !== undefined,
      valid: locationsValid,
      source,
    },
    settings: {
      exists: settings.exists,
      synced: settings.synced,
      source: settings.source,
    },
    imports,
    datasetDirBytes,
    registeredDatasets: registered.ids.length,
    orphanDirs,
    hints,
  }
}

/**
 * 路径字段清单（供 workspace 的 output schema 复用，避免 schema 与逻辑两处写死）。
 * @type {readonly string[]}
 */
export const DATA_LAYER_LOCATION_KEYS = LOCATION_PATH_KEYS