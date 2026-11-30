// @ts-check
/**
 * data/locations.js — 路径权威表 `locations.json`（specs/10-env-data.md §2.2）。
 *
 * 为什么需要它：插件有两个空间（插件空间可重建 / 静态仓库持久），加上生态桥
 * `~/hydro_setting.yml` 也要知道数据根。把「哪条路径是什么」集中成一张表，
 * 其它模块一律读表、不自己拼路径，才不会出现"某处改了目录、另一处还指老地方"。
 *
 * 放在**插件空间** `<stateRoot>/locations.json`：它是可重建的派生缓存——
 * 路径全部由配置推得出来，丢了下次启动按配置重写即可。真正的用户资产
 * （数据集/产物/率定结果/登记表）都在静态仓库里，与本文件无关。
 *
 * 硬约束：
 *   - 只允许 `node:path`，零第三方 import。
 *   - 不做任何 I/O 之外的事：读、校验、必要时备份重建。
 *
 * @module dsh-hydrosystem/data/locations
 */

import { isAbsolute, join } from 'node:path'

/** locations.json 的文件名（相对 `<stateRoot>`）。 */
export const LOCATIONS_FILE = 'locations.json'

/**
 * 当前 schema 版本。
 *
 * 路径字段变化时递增；版本不匹配会把旧文件备份成 `locations.json.broken-<ts>`
 * 后重建（R3：绝不抛错，用户不该因为一个派生缓存而看不到工具）。
 * @type {number}
 */
export const LOCATIONS_SCHEMA_VERSION = 1

/**
 * 必须有值的路径字段（缺一个就判定为无效并重建）。
 * @type {readonly string[]}
 */
export const LOCATION_PATH_KEYS = Object.freeze([
  // 静态仓库（持久用户资产）
  'hydrosystemRoot',
  'datasetsDir',
  'registryDir',
  'calibrateDir',
  'artifactsDir',
  // 插件空间（可重建）
  'dataRoot',
  'stateRoot',
  'cacheRoot',
])

/**
 * 模块级缓存（R4）：同进程内只读一次盘。
 *
 * 用 `{ key, locations }` 而不是裸对象，是为了在配置热改（极少见）时能发现
 * `stateRoot` 变了并重新加载，而不是把旧表用在新的根上。
 * @type {{ key: string, locations: Locations | null } | null}
 */
let cache = null

/**
 * 路径表。
 * @typedef {object} Locations
 * @property {number} schemaVersion
 * @property {string} generatedAt
 * @property {string} hydrosystemRoot
 * @property {string} datasetsDir
 * @property {string} registryDir
 * @property {string} calibrateDir
 * @property {string} artifactsDir
 * @property {string} dataRoot
 * @property {string} stateRoot
 * @property {string} cacheRoot
 */

/**
 * 按配置构造一张全新的路径表。
 *
 * @param {Record<string, any>} config - 归一后的配置。
 * @param {string} [nowIso] - `generatedAt`；测试注入固定值。
 * @returns {Locations} 路径表。
 */
export function buildLocations(config, nowIso = new Date().toISOString()) {
  /** @type {any} */
  const locations = { schemaVersion: LOCATIONS_SCHEMA_VERSION, generatedAt: nowIso }
  for (const key of LOCATION_PATH_KEYS) locations[key] = config[key]
  return /** @type {Locations} */ (locations)
}

/**
 * 校验读到的对象是否是当前版本的合法路径表。
 *
 * @param {unknown} raw - 解析后的 JSON 值。
 * @returns {{ valid: boolean, reason: string }} `valid:false` 时 `reason` 说明原因。
 */
export function validateLocations(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, reason: '不是对象' }
  }
  const record = /** @type {Record<string, unknown>} */ (raw)
  if (record.schemaVersion !== LOCATIONS_SCHEMA_VERSION) {
    return { valid: false, reason: `schemaVersion 是 ${JSON.stringify(record.schemaVersion)}，期望 ${LOCATIONS_SCHEMA_VERSION}` }
  }
  for (const key of LOCATION_PATH_KEYS) {
    const value = record[key]
    if (typeof value !== 'string' || value.trim() === '') {
      return { valid: false, reason: `缺少路径字段 ${key}` }
    }
    if (!isAbsolute(value)) {
      return { valid: false, reason: `路径字段 ${key} 不是绝对路径：${value}` }
    }
  }
  return { valid: true, reason: '' }
}

/**
 * 取当前进程内缓存的路径表（未 ensure 过则为 null）。
 *
 * @returns {Locations|null} 缓存的路径表（调用方不得就地修改）。
 */
export function readLocations() {
  return cache === null ? null : cache.locations
}

/**
 * 清空缓存。仅供测试与配置热改时使用。
 * @returns {void}
 */
export function resetLocationsCache() {
  cache = null
}

/**
 * 确保 `<stateRoot>/locations.json` 存在且是当前版本（R2 / R3 / R4）。
 *
 * 三种结果：
 *   - 不存在 → 生成（`created:true`）；
 *   - 存在且合法 → 直接采用（`created:false`，**不写盘**）；
 *   - 存在但损坏/版本不符 → 备份为 `locations.json.broken-<ts>` 后重建（`created:true` + hint）。
 *
 * 任何情况下都不抛错：这是派生缓存，坏了大不了重建。
 *
 * @param {object} input
 * @param {Record<string, any>} input.config - 归一后的配置。
 * @param {any} input.io - io 契约（`io.fs.*`）。
 * @param {string} [input.nowIso] - 时间戳；测试注入固定值。
 * @returns {Promise<{locations: Locations, created: boolean, hints: string[]}>}
 */
export async function ensureLocations({ config, io, nowIso }) {
  const filePath = join(config.stateRoot, LOCATIONS_FILE)
  const cacheKey = filePath

  // R4：命中缓存直接返回，不重复读盘、不重复写盘
  if (cache !== null && cache.key === cacheKey && cache.locations !== null) {
    return { locations: cache.locations, created: false, hints: [] }
  }

  /** @type {string[]} */
  const hints = []
  const exists = await io.fs.exists(filePath)

  if (exists) {
    let raw = null
    let parseError = ''
    try {
      raw = JSON.parse(await io.fs.readFile(filePath))
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error)
    }
    const checked = parseError === '' ? validateLocations(raw) : { valid: false, reason: `JSON 解析失败：${parseError}` }
    if (checked.valid) {
      const locations = /** @type {Locations} */ (raw)
      cache = { key: cacheKey, locations }
      return { locations, created: false, hints: [] }
    }
    // R3：备份后重建。备份是"改名"，因此原内容逐字节保留
    const stamp = String(nowIso ?? new Date().toISOString()).replace(/[:.]/g, '-')
    const backup = `${filePath}.broken-${stamp}`
    try {
      await io.fs.rename(filePath, backup)
      hints.push(`路径表 locations.json 无效（${checked.reason}），已备份为 ${backup} 并按当前配置重建。`)
    } catch {
      // 备份失败也不能挡住启动：直接把坏文件覆盖掉
      hints.push(`路径表 locations.json 无效（${checked.reason}），且备份失败，已按当前配置重建。`)
    }
  }

  const locations = buildLocations(config, nowIso)
  await io.fs.mkdir(config.stateRoot)
  // 原子写：先写 .tmp 再改名，避免半截 JSON 被下次启动读到
  const tmp = `${filePath}.tmp`
  await io.fs.writeFile(tmp, `${JSON.stringify(locations, null, 2)}\n`)
  await io.fs.rename(tmp, filePath)

  cache = { key: cacheKey, locations }
  return { locations, created: true, hints }
}

/**
 * 判断这批路径是否全是默认值（即用户没有自定义任何目录）。
 *
 * 用于 `dataLayer.locations.source`：全部等于 `defaults` → `generated`，
 * 否则说明用户在配置里指过别处 → `user`。这样 `source` 是可观测的事实，
 * 而不是"这次启动有没有写盘"这种跨启动就丢失的信息。
 *
 * @param {Locations} locations - 当前路径表。
 * @param {Record<string, string>} defaults - `defaultRoots()` 的返回。
 * @returns {'generated'|'user'} 来源。
 */
export function locationsSource(locations, defaults) {
  for (const key of LOCATION_PATH_KEYS) {
    if (locations[key] !== defaults[key]) return 'user'
  }
  return 'generated'
}