// @ts-check
/**
 * artifacts/prune.js — 产物库保留期清理（PLAN §5.7，specs/03 §3.5）。
 *
 * 执行时机：插件激活后异步跑一次（`ctx.effect` 内启动，不阻塞加载）
 *          + `hydro_workspace({ action: 'prune' })`。
 *
 * 规则：按类的 `ttlDays` / `keepPerKey` 删除；`ttlDays: null`（未来的
 *      calibrate / model）与 `0` **永远跳过**。
 *
 * 安全约束（任何一条不满足就跳过该目录，绝不删）：
 *   - 只处理 `<dataRoot>/artifacts/` 下、符合本仓库布局（4~5 段）的目录
 *   - 目录内必须有可读的 meta.json；无 meta 的目录视为损坏，只告警不删
 *   - 清理失败静默（写 warnings），下次再试，不向用户抛错
 *   - 清理状态记入 `<stateRoot>/prune-state.json`（best-effort）
 *
 * @module dsh-hydrosystem/artifacts/prune
 */

import { join } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { classPolicy } from './classes.js'
import { readMeta, scanArtifactSlots } from './store.js'

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/**
 * 清理输入。
 *
 * @typedef {object} PruneInput
 * @property {LayoutConfigLike} config - 配置（dataRoot / stateRoot）。
 * @property {PruneIo} io - 注入的 I/O。
 * @property {string} [dataset] - 只清理该数据集。
 * @property {string} [className] - 只清理该产物类。
 * @property {string[]} [classes] - 允许清理的类白名单（workspace 层已剔除永不删的类）。
 * @property {Record<string, number|null>} [retention] - 配置层对 TTL 的覆盖（天）。
 * @property {string} [now] - 注入当前时间（ISO 8601），便于测试。
 * @property {boolean} [dryRun] - true 时只计算不删除，供 `workspace prune` 预演。
 */

/**
 * 配置的最小形状。
 *
 * @typedef {object} LayoutConfigLike
 * @property {string} dataRoot
 * @property {string} stateRoot
 * @property {string} [cacheRoot]
 */

/**
 * 清理所需的 I/O（契约见 specs/03 §1.1）。
 *
 * @typedef {object} PruneIo
 * @property {{ exists: (path: string) => Promise<boolean>,
 *   mkdir: (path: string) => Promise<void>,
 *   readFile: (path: string) => Promise<string>,
 *   writeFile: (path: string, text: string) => Promise<void>,
 *   readdir: (path: string) => Promise<string[]>,
 *   stat: (path: string) => Promise<{ size: number, mtimeMs: number, isFile: boolean, isDirectory: boolean }>,
 *   rm: (path: string) => Promise<void>,
 *   rename: (from: string, to: string) => Promise<void> }} fs
 * @property {(() => number)} [now]
 * @property {{ warn?: (message: string) => void }} [logger]
 */

/**
 * 单条删除记录。
 *
 * @typedef {object} PrunedArtifact
 * @property {string} artifactId - 被删除的产物 id。
 * @property {string} className - 产物类。
 * @property {number} bytes - 释放的字节数。
 * @property {string} reason - `'ttl'`（超期）或 `'keepPerKey'`（同 key 份数超限）。
 */

/**
 * 清理结果。
 *
 * @typedef {object} PruneResult
 * @property {boolean} dryRun - 是否预演模式。
 * @property {PrunedArtifact[]} deleted - 被删除（或 dryRun 下将被删除）的产物。
 * @property {number} skipped - 因策略跳过（ttlDays 为 null/0、meta 损坏等）的目录数。
 * @property {number} kept - 本次未删除的产物件数。
 * @property {number} bytesFreed - 释放的总字节数。
 * @property {string[]} warnings - 非致命问题（如某目录 meta 不可读）。
 */

/* ------------------------------------------------------------------ *
 * 清理
 * ------------------------------------------------------------------ */

/**
 * 按类策略清理过期产物。
 *
 * 顺序：先按 `keepPerKey` 收敛同一 key 的历史版本，再按 `ttlDays` 删超期目录；
 * 这样"最近重建过"的产物不会因原 key 的旧时间戳被误删。
 *
 * @param {PruneInput} input - 范围限定、注入时间与 dryRun 开关。
 * @returns {Promise<PruneResult>} 删除清单、跳过数与释放空间。
 * @throws {HydroToolError} 缺少 config/io（`INTERNAL`，属装配问题）。
 */
export async function pruneArtifacts(input) {
  const config = /** @type {LayoutConfigLike|undefined} */ (input?.config)
  const io = /** @type {PruneIo|undefined} */ (input?.io)
  if (!isPlainObject(config) || typeof config.dataRoot !== 'string' || config.dataRoot === '') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'pruneArtifacts 需要 config.dataRoot。')
  }
  if (!isPlainObject(io) || !isPlainObject(io.fs)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '内部接线缺少文件系统适配器：pruneArtifacts 需要可用的 io。')
  }

  const dryRun = input?.dryRun === true
  assertRetention(input?.retention)
  const nowIso = typeof input?.now === 'string' && input.now !== ''
    ? input.now
    : new Date(nowMs(io)).toISOString()
  const now = Date.parse(nowIso)
  const nowTimestamp = Number.isFinite(now) ? now : nowMs(io)

  /** @type {Array<{artifactId: string, dir: string, className: string, kind: string,
   *   dataset: string, basin: string, contentKey: string, createdAtMs: number,
   *   bytes: number, ttl: number|null}>} */
  const candidates = []
  /** @type {string[]} */
  const warnings = []
  let skipped = 0

  for (const slot of await scanArtifactSlots(config, io)) {
    if (typeof input?.dataset === 'string' && input.dataset !== '' && slot.dataset !== input.dataset) continue
    if (typeof input?.className === 'string' && input.className !== '' && slot.className !== input.className) continue
    if (Array.isArray(input?.classes) && input.classes.length > 0 && !input.classes.includes(slot.className)) continue

    const meta = await readMeta(slot.dir, io)
    if (meta === null) {
      // 两种"meta 不可读"必须区别对待（specs/03 §3.5 边界条款 B4）：
      //   - meta.json 存在但坏掉 → 原样保留，只告警（用户可能手工修）；
      //   - meta.json 缺失但目录里有载荷 → 半成品（提交中断/外部删除），
      //     隔离到 <cacheRoot>/tmp/quarantine/，不再"永远 skip"占着槽位。
      const hasMetaFile = await existsSafe(io, join(slot.dir, META_FILE_NAME))
      if (!hasMetaFile && (await listDirSafe(io, slot.dir)).length > 0) {
        const moved = await quarantineSlot(config, io, slot, dryRun)
        skipped += 1
        warnings.push(
          moved
            ? `产物缺少 meta.json（半成品），已隔离到 ${moved}：${slot.artifactId}`
            : `产物缺少 meta.json（半成品），隔离失败（下次再试）：${slot.artifactId}`,
        )
        continue
      }
      skipped += 1
      warnings.push(`产物 meta 不可读，已跳过（不删除）：${slot.artifactId}`)
      continue
    }

    const className = typeof meta.class === 'string' && meta.class !== '' ? meta.class : slot.className
    /** @type {Readonly<{ttlDays: number|null, keepPerKey: number}>} */
    let policy
    try {
      policy = classPolicy(className)
    } catch (error) {
      skipped += 1
      warnings.push(`未知产物类，已跳过（不删除）：${slot.artifactId}（${summarize(error)}）`)
      continue
    }

    const createdAtMs = Date.parse(String(meta.createdAt ?? ''))
    if (!Number.isFinite(createdAtMs)) {
      skipped += 1
      warnings.push(`产物 createdAt 非法，已跳过（不删除）：${slot.artifactId}`)
      continue
    }

    candidates.push({
      artifactId: slot.artifactId,
      dir: slot.dir,
      className,
      kind: typeof meta.kind === 'string' ? meta.kind : slot.kind,
      // dataset/basin 参与 keepPerKey 分组：同一 content-key 出现在不同项目/流域下
      // 时它们是**不同产物**，不是冗余副本（用户实测的 D5）。
      dataset: typeof meta.dataset === 'string' && meta.dataset !== '' ? meta.dataset : slot.dataset,
      basin: slot.basin,
      contentKey: typeof meta.contentKey === 'string' ? meta.contentKey : '',
      createdAtMs,
      bytes: sumFileBytes(meta),
      ttl: effectiveTtl(policy, className, input?.retention),
    })
  }

  /** @type {Map<string, {artifactId: string, className: string, bytes: number, reason: string}>} */
  const doomed = new Map()

  // 1) keepPerKey：同一 (class, dataset, basin, contentKey) 只留最新 N 份。
  //    分组键必须含 dataset+basin——只按 contentKey 分组会把**别的项目**里
  //    参数与输入都相同的产物当"冗余副本"删掉（用户实测的 P1 事故）。
  /** @type {Map<string, typeof candidates>} */
  const groups = new Map()
  for (const candidate of candidates) {
    if (candidate.contentKey === '') continue
    const key = [
      candidate.className, candidate.dataset, candidate.basin, candidate.contentKey,
    ].join('\u0000')
    const bucket = groups.get(key)
    if (bucket === undefined) groups.set(key, [candidate])
    else bucket.push(candidate)
  }
  for (const bucket of groups.values()) {
    const keep = classPolicy(bucket[0].className).keepPerKey
    if (!Number.isFinite(keep) || keep <= 0 || bucket.length <= keep) continue
    const ordered = [...bucket].sort((left, right) => right.createdAtMs - left.createdAtMs)
    for (const candidate of ordered.slice(keep)) {
      doomed.set(candidate.artifactId, {
        artifactId: candidate.artifactId,
        className: candidate.className,
        bytes: candidate.bytes,
        reason: 'keepPerKey',
      })
    }
  }

  // 2) ttlDays：超期删除；null / 0 永不删
  for (const candidate of candidates) {
    if (doomed.has(candidate.artifactId)) continue
    if (candidate.ttl === null || candidate.ttl === 0) {
      skipped += 1
      continue
    }
    const ageDays = (nowTimestamp - candidate.createdAtMs) / 86_400_000
    if (ageDays <= candidate.ttl) continue
    doomed.set(candidate.artifactId, {
      artifactId: candidate.artifactId,
      className: candidate.className,
      bytes: candidate.bytes,
      reason: 'ttl',
    })
  }

  /** @type {PrunedArtifact[]} */
  const deleted = []
  let bytesFreed = 0

  for (const record of doomed.values()) {
    const candidate = candidates.find((item) => item.artifactId === record.artifactId)
    if (candidate === undefined) continue
    if (!dryRun) {
      try {
        await io.fs.rm(candidate.dir)
      } catch (error) {
        warnings.push(`删除失败（下次再试）：${record.artifactId}（${summarize(error)}）`)
        continue
      }
    }
    deleted.push({
      artifactId: record.artifactId,
      className: record.className,
      bytes: record.bytes,
      reason: record.reason,
    })
    bytesFreed += record.bytes
  }

  const result = /** @type {PruneResult} */ ({
    dryRun,
    deleted,
    skipped,
    kept: Math.max(0, candidates.length - deleted.length),
    bytesFreed,
    warnings,
  })

  if (!dryRun) await writePruneState(config, io, { now: nowIso, result })
  return result
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 校验 `retention` 覆盖表（specs/03 §3.5 边界条款 B5）。
 *
 * 每个值必须是 `null`（永不删）或 **有限且非负** 的天数。负数/`NaN`/`Infinity`
 * 一律 `INVALID_INPUT` —— 绝不退化成"类默认 30 天"去删产物：那会把用户
 * 明确拒绝的配置解释成"更短的保留期"，属于静默破坏数据。
 *
 * @param {unknown} retention
 * @returns {void}
 * @throws {HydroToolError} 形状或数值非法（`INVALID_INPUT`）。
 */
function assertRetention(retention) {
  if (retention === undefined || retention === null) return
  if (!isPlainObject(retention)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'retention 必须是 "产物类 → 天数" 的对象（值可以是 null 表示永不删除）。',
      { details: { field: 'retention' } },
    )
  }
  for (const [className, value] of Object.entries(retention)) {
    if (value === null) continue
    const days = Number(value)
    if (!Number.isFinite(days) || days < 0) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `retention.${className} 必须是 ≥ 0 的天数或 null（永不删除），收到 ${JSON.stringify(value)}。`,
        {
          details: {
            field: `retention.${className}`,
            value,
            hint: '负数/NaN/Infinity 不会退化成类默认值；想永不删除请显式给 null（或 0）。',
          },
        },
      )
    }
  }
}

/**
 * 有效 TTL：`retention` 覆盖优先，否则用类策略。
 *
 * @param {Readonly<{ttlDays: number|null}>} policy
 * @param {string} className
 * @param {unknown} retention
 * @returns {number|null} 天数；null/0 表示永不删。
 */
function effectiveTtl(policy, className, retention) {
  if (isPlainObject(retention) && Object.prototype.hasOwnProperty.call(retention, className)) {
    const value = retention[className]
    if (value === null) return null
    const days = Number(value)
    // 已由 assertRetention 验证；仍保守处理非法值（永不删 > 误删）。
    return Number.isFinite(days) && days >= 0 ? days : null
  }
  return policy.ttlDays
}

/**
 * meta.files 的字节数合计。
 *
 * @param {Record<string, any>} meta
 * @returns {number}
 */
function sumFileBytes(meta) {
  const files = Array.isArray(meta.files) ? meta.files : []
  let total = 0
  for (const file of files) {
    const bytes = Number(file?.bytes)
    if (Number.isFinite(bytes) && bytes > 0) total += bytes
  }
  return total
}

/**
 * 写入清理状态（best-effort：失败只 warn）。
 *
 * @param {LayoutConfigLike} config
 * @param {PruneIo} io
 * @param {{now: string, result: PruneResult}} input
 * @returns {Promise<void>}
 */
async function writePruneState(config, io, { now, result }) {
  const stateRoot = typeof config.stateRoot === 'string' ? config.stateRoot : ''
  if (stateRoot === '') return
  try {
    await io.fs.mkdir(stateRoot)
    await io.fs.writeFile(
      join(stateRoot, 'prune-state.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        lastRunAt: now,
        deleted: result.deleted.length,
        bytesFreed: result.bytesFreed,
        skipped: result.skipped,
      }, null, 2)}\n`,
    )
  } catch (error) {
    result.warnings.push(`清理状态写入失败（不影响本次清理）：${summarize(error)}`)
  }
}

/**
 * meta 文件名（与 store.js 的 `META_FILE` 一致；此处不 import 以免循环依赖）。
 * @type {string}
 */
const META_FILE_NAME = 'meta.json'

/**
 * 把"有载荷无 meta"的半成品槽位挪到 `<cacheRoot>/tmp/quarantine/`。
 *
 * 不直接删：载荷是用户数据，隔离后仍可人工取回；隔离目录在 tmp 下，
 * 由系统/后续清理负责最终回收。
 *
 * @param {LayoutConfigLike} config
 * @param {PruneIo} io
 * @param {{artifactId: string, dir: string}} slot
 * @param {boolean} dryRun
 * @returns {Promise<string|null>} 隔离后的路径；dryRun 或失败时 null。
 */
async function quarantineSlot(config, io, slot, dryRun) {
  const destination = join(quarantineRoot(config), `${safeName(slot.artifactId)}-${Date.now().toString(36)}`)
  if (dryRun) return destination
  try {
    await io.fs.mkdir(quarantineRoot(config))
    await io.fs.rename(slot.dir, destination)
    return destination
  } catch {
    return null
  }
}

/**
 * 隔离根：`<cacheRoot>/tmp/quarantine`（cacheRoot 缺失时退回 `<dataRoot>/tmp/quarantine`）。
 *
 * @param {LayoutConfigLike} config
 * @returns {string}
 */
function quarantineRoot(config) {
  const cacheRoot = typeof config.cacheRoot === 'string' && config.cacheRoot !== ''
    ? config.cacheRoot
    : join(config.dataRoot, 'cache')
  return join(cacheRoot, 'tmp', 'quarantine')
}

/**
 * artifactId → 可做单级目录名的安全文本。
 *
 * @param {string} artifactId
 * @returns {string}
 */
function safeName(artifactId) {
  const text = String(artifactId).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+/, '')
  return text === '' ? 'artifact' : text.slice(0, 96)
}

/**
 * @param {PruneIo} io
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function existsSafe(io, path) {
  try {
    return await io.fs.exists(path)
  } catch {
    return false
  }
}

/**
 * @param {PruneIo} io
 * @param {string} path
 * @returns {Promise<string[]>}
 */
async function listDirSafe(io, path) {
  try {
    const names = await io.fs.readdir(path)
    return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
  } catch {
    return []
  }
}

/**
 * @param {PruneIo} io
 * @returns {number}
 */
function nowMs(io) {
  const value = typeof io?.now === 'function' ? Number(io.now()) : Date.now()
  return Number.isFinite(value) ? value : Date.now()
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 单行异常摘要。
 *
 * @param {unknown} error
 * @returns {string}
 */
function summarize(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
