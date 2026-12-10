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
import { datasetsRegistryDir, listDatasetRecords, scanManagedDatasetDirs } from './registry.js'

/**
 * 递归求目录字节数（R13：目录不存在 → `null`，不是 0）。
 *
 * 设深度上限，避免符号链接自指或超深树把体检拖死。
 *
 * @param {any} io - io 契约。
 * @param {string} dir - 目录绝对路径。
 * @param {number} [depth] - 当前深度。
 * @param {boolean} [strict] - 真正的数据集大小不跟随内部软链接，且不显示不完整的统计。
 * @returns {Promise<number|null>} 字节数；目录不存在或不可读 → null。
 */
export async function directoryBytes(io, dir, depth = 0, strict = false) {
  if (depth > (strict ? 64 : 12)) return strict ? null : 0
  let stat = null
  try {
    if (strict && depth > 0 && typeof io.fs.lstat === 'function') {
      const local = await io.fs.lstat(dir)
      if (local.isSymbolicLink()) return local.size
      stat = { isDirectory: local.isDirectory(), size: local.size }
    } else stat = await io.fs.stat(dir)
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
    return strict ? null : total
  }
  for (const name of names) {
    const child = join(dir, name)
    const size = await directoryBytes(io, child, depth + 1, strict)
    if (strict && size === null) return null
    if (size !== null) total += size
  }
  return total
}

/**
 * 列出 `registryDir/datasets/` 下已登记的数据集 id。
 *
 * 复用 `data/registry.js` 的枚举逻辑（同一份真源）：损坏的登记表会被跳过，
 * 数量由 `skippedCorrupt` 反映——体检要能看到"有登记表坏了"，而不是当作没有。
 *
 * @param {any} io - io 契约。
 * @param {string} registryDir - 登记表根。
 * @returns {Promise<{ids: string[], readable: boolean, skippedCorrupt: number}>}
 */
async function listRegistered(io, registryDir) {
  try {
    if (!(await io.fs.exists(datasetsRegistryDir(registryDir)))) return { items: [], readable: true, skippedCorrupt: 0 }
    const listed = await listDatasetRecords(io, registryDir)
    return {
      items: listed.items,
      readable: true,
      skippedCorrupt: listed.skippedCorrupt,
    }
  } catch {
    return { items: [], readable: false, skippedCorrupt: 0 }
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

  const { orphanDirs, downloadOnlyDirs, removalResiduals } = await scanManagedDatasetDirs(io, config.datasetsDir, registered.items)
  if (orphanDirs.length > 0) {
    hints.push(
      `数据集目录里有 ${orphanDirs.length} 个目录没有登记表（${orphanDirs.slice(0, 5).join(', ')}` +
        `${orphanDirs.length > 5 ? ' …' : ''}）；如果这些是你的数据，可用 hydro_dataset register_local 重新登记。`,
    )
  }

  if (downloadOnlyDirs.length > 0) {
    hints.push(`以下目录尚未完成下载或解压：${downloadOnlyDirs.join(', ')}。`)
  }

  if (removalResiduals.length > 0) {
    hints.push(
      `删除数据集时有 ${removalResiduals.length} 个目录未能清理（${removalResiduals.slice(0, 5).join(', ')}` +
        `${removalResiduals.length > 5 ? ' …' : ''}）。登记已移除，但这些 .hydro-removal-* 目录里还留着原文件，` +
        '确认不需要后可在文件管理器中手动删除。',
    )
  }

  // ── 体积 / 导入 ──
  const datasetDirBytes = await directoryBytes(io, config.datasetsDir)
  const imports = await probeImports({ io, interpreter, timeoutMs })

  const importsKnown = Object.values(imports).every((value) => value !== null)
  const importsOk = importsKnown && Object.values(imports).every((value) => value === true)
  if (!importsKnown) {
    hints.push('尚未探测数据层依赖（环境未就绪或正在准备中），就绪后会自动检查。')
  } else if (!importsOk) {
    const missing = Object.entries(imports)
      .filter(([, ok]) => ok !== true)
      .map(([name]) => name)
    hints.push(
      `数据层依赖导入失败：${missing.join(', ')}。` +
        '若环境是较早版本装的（只有 hydroutils），插件会在下次 ensure 时按锁文件重建；' +
        '若已成为新环境仍失败，请检查 requirements.lock.txt 的版本是否匹配。',
    )
  }

  return {
    // ready 只看「路径表可用 + 三个数据层依赖真的能 import」。
    // 生态桥（~/hydro_setting.yml）只服务上游 CLI 与用户脚本，插件自己不读它，
    // 因此它是否与我们同步**不影响**数据层可用性，只作为报告项。
    ready: locationsValid && importsOk,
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
    registeredDatasets: registered.items.length,
    orphanDirs,
    downloadOnlyDirs,
    removalResiduals,
    hints,
  }
}

/**
 * 路径字段清单（供 workspace 的 output schema 复用，避免 schema 与逻辑两处写死）。
 * @type {readonly string[]}
 */
export const DATA_LAYER_LOCATION_KEYS = LOCATION_PATH_KEYS
