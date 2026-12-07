// @ts-check
/**
 * artifacts/store.js — 产物写入、复用查找、meta 读写与工具层门面
 * （PLAN §5.3/§5.4，specs/03 §2.6/§3）。
 *
 * 复用流程（必须严格按此顺序）：
 *   1. 计算 contentKey（keys.js）
 *   2. 目标槽位存在 且 meta.contentKey 一致 且 文件校验通过 → 命中，直接返回
 *   3. 未命中 → 写入 `<cacheRoot>/tmp/<uuid>/` → 校验 → 原子 rename 到槽位 → 写 meta.json
 *
 * 原子性：先写临时目录再 rename，杜绝半成品产物被后续复用。
 * 并发：同 key 并发时后到者 rename 失败（目标已存在）转为复用先到者结果。
 *
 * **所有 I/O 经注入的 `io`**（契约见 specs/03 §1.1），因此可零依赖单测。
 * 工具层只消费本文件导出的门面 `createArtifactStore()`，不直接碰 fs。
 *
 * @module dsh-hydrosystem/artifacts/store
 */

import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { PLUGIN_VERSION, readRuntimeState } from '../env/runtime-state.js'
import { classPolicy } from './classes.js'
import {
  ADHOC_PREFIX,
  MULTI_BASIN,
  artifactRoot,
  autoDatasetId,
  normalizeDatasetId,
  parseArtifactId,
  resolveArtifactDir,
  sanitizeSegment,
} from './layout.js'
import {
  TOOL_BY_CLASS,
  computeContentKey,
  fingerprintFile,
  fingerprintInline,
  normalizeParams,
} from './keys.js'
import { copyFileThrough, mirrorArtifact } from './mirror.js'

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** meta.json 文件名。 */
export const META_FILE = 'meta.json'

/** 当前认识的 meta 形状版本。 */
export const META_SCHEMA_VERSION = 1

/** meta 的「结构字段」：调用方 `extra` 不得覆盖。 */
const STRUCTURAL_META_KEYS = Object.freeze([
  'schemaVersion', 'artifactId', 'class', 'kind', 'dataset', 'basins', 'scope',
  'createdAt', 'producer', 'contentKey', 'params', 'inputs', 'env', 'files', 'ttlDays',
])

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/**
 * 产物记录（meta.json，PLAN §5.4）。
 *
 * @typedef {object} ArtifactMeta
 * @property {1} schemaVersion - meta 形状版本。
 * @property {string} artifactId - 稳定标识，如 `demo/001/plot/timeseries-a1b2c3d4`。
 * @property {string} class - 产物类（plot / diagnose / convert）。
 * @property {string} kind - 产物种类（timeseries / metrics / series …）。
 * @property {string} dataset - 已登记的 dataset_id（adhoc 为 `_adhoc/<hash8>`）。
 * @property {string[]} basins - 涉及的全部流域 id；跨流域产物列出所有。
 * @property {'single-basin'|'multi-basin'} scope - 单流域还是跨流域聚合。
 * @property {string} createdAt - ISO 8601 时间（UTC，以 `Z` 结尾）。
 * @property {{ tool: string, pluginVersion: string }} producer - 生产者工具与插件版本。
 * @property {string} contentKey - `sha256:<hex>`，复用判定依据。
 * @property {Record<string, unknown>} params - 归一化后的参数快照。
 * @property {Array<{ path?: string, column?: string, timeColumn?: string, unit?: string,
 *   bytes: number, mtime?: string, sha256?: string, inline?: string }>} inputs - 输入指纹。
 * @property {{ hydroutils: string, plugin: string, python: string, capabilities?: string }} env - 环境版本快照。
 * @property {Array<{ name: string, bytes: number, sha256?: string }>} files - 槽位内的负载文件。
 * @property {number|null} ttlDays - 保留天数；null 表示永不自动删除。
 * @property {Record<string, unknown>} [extra] - 调用方透传的附加信息（图尺寸、解析后的布局等）。
 * @property {string} [dir] - **仅返回值**：槽位目录绝对路径；不写入 meta.json。
 */

/**
 * `list` 动作返回的轻量摘要（不含 params/inputs 全量）。
 *
 * @typedef {object} ArtifactSummary
 * @property {string} artifactId - 稳定标识。
 * @property {string} path - 槽位目录绝对路径。
 * @property {string} class - 产物类。
 * @property {string} kind - 产物种类。
 * @property {string} dataset - 数据集 id。
 * @property {string[]} basins - 流域 id 列表。
 * @property {string} createdAt - 创建时间。
 * @property {number} bytes - 槽位总字节数。
 * @property {Array<{ name: string, bytes: number }>} files - 文件名与大小。
 */

/**
 * 一个已解析的槽位目录（扫描结果）。
 *
 * @typedef {object} ArtifactSlot
 * @property {string} artifactId
 * @property {string} dir
 * @property {string} dataset
 * @property {string} basin
 * @property {string} className
 * @property {string} kind
 * @property {string} key8
 */

/**
 * 槽位信息的最小形状（避免跨模块 typedef 耦合）。
 * @typedef {object} ArtifactLocationLike
 * @property {string} dir
 * @property {string} artifactId
 * @property {string} dataset
 * @property {string} basin
 * @property {string} className
 * @property {string} kind
 * @property {string} key8
 */

/**
 * 配置的最小形状。
 * @typedef {object} LayoutConfigLike
 * @property {string} [artifactsDir]
 * @property {string} [hydrosystemRoot]
 * @property {string} [dataRoot]
 * @property {string} [stateRoot]
 * @property {string} [cacheRoot]
 * @property {string} [hashStrategy]
 * @property {string} [hydroutilsVersion]
 * @property {boolean} [mirrorPlots]
 * @property {string|null} [mirrorDir]
 */

/**
 * store 层需要的 I/O（契约见 specs/03 §1.1）。
 *
 * @typedef {object} StoreIo
 * @property {{ exists: (path: string) => Promise<boolean>,
 *   mkdir: (path: string) => Promise<void>,
 *   readFile: (path: string) => Promise<string>,
 *   writeFile: (path: string, text: string) => Promise<void>,
 *   readdir: (path: string) => Promise<string[]>,
 *   stat: (path: string) => Promise<{ size: number, mtimeMs: number, isFile: boolean, isDirectory: boolean }>,
 *   rm: (path: string) => Promise<void>,
 *   rename: (from: string, to: string) => Promise<void>,
 *   readFileBytes?: (path: string) => Promise<Uint8Array>,
 *   copyFile?: (from: string, to: string) => Promise<void> }} fs
 * @property {(() => number)} [now]
 * @property {((argv: string[], opts: { timeoutMs: number }) => Promise<{ code: number|null }>)} [run]
 * @property {string} [platform]
 * @property {{ info?: (message: string) => void, warn?: (message: string) => void, debug?: (message: string) => void }} [logger]
 */

/**
 * 复用查找的输入。
 *
 * @typedef {object} ReuseLookupInput
 * @property {LayoutConfigLike} config - 配置。
 * @property {StoreIo} io - 注入的 I/O。
 * @property {ArtifactLocationLike} location - 目标槽位（layout.resolveArtifactDir 的结果）。
 * @property {string} contentKey - 期望的 content-key。
 * @property {boolean} [force] - true 时跳过命中，强制重建。
 */

/**
 * 提交产物的输入。
 *
 * `force` 是本契约对 specs/03 §2.6 的**超集**：置 true 时替换已存在的槽位
 * （见 specs/03 §3.2 / §7-Q4）。
 *
 * @typedef {object} CommitInput
 * @property {LayoutConfigLike} config - 配置（提供 dataRoot / cacheRoot）。
 * @property {StoreIo} io - 注入的 I/O。
 * @property {ArtifactLocationLike} location - 目标槽位。
 * @property {ArtifactMeta} meta - 待写入的 meta（contentKey 必须与槽位一致）。
 * @property {string} stagingDir - 已写好负载文件的临时目录，将被原子 rename。
 * @property {Array<string|{ name: string, bytes?: number }>} [payloads] - Python 声明的载荷。
 * @property {boolean} [force] - true 时替换已存在的槽位。
 */

/**
 * `list` 的筛选条件。
 *
 * @typedef {object} ListFilter
 * @property {LayoutConfigLike} config - 配置。
 * @property {StoreIo} io - 注入的 I/O。
 * @property {string} [dataset] - 只列该数据集。
 * @property {string} [basin] - 只列涉及该流域的产物（按 meta.basins 过滤）。
 * @property {string} [className] - 只列该产物类。
 * @property {string} [kind] - 只列该产物种类。
 * @property {number} [limit] - 返回条数上限，默认 20；按 createdAt 倒序。
 * @property {number} [olderThanDays] - 只列早于该天数的产物（清理用）。
 * @property {string} [now] - 注入当前时间（ISO 8601）。
 */

/* ------------------------------------------------------------------ *
 * meta 读写
 * ------------------------------------------------------------------ */

/**
 * 读取槽位的 meta.json。
 *
 * 文件缺失、JSON 非法、`schemaVersion` 不认识时返回 null（视为不可复用），
 * 不抛错——损坏产物应能被 `list`/`prune` 静静跳过。
 *
 * @param {string} dir - 槽位目录绝对路径。
 * @param {StoreIo} io - 注入的 I/O。
 * @returns {Promise<ArtifactMeta|null>} meta；不可读时 null。
 */
export async function readMeta(dir, io) {
  if (!isPlainObject(io) || !isPlainObject(io.fs)) return null
  /** @type {string} */
  let text
  try {
    text = await io.fs.readFile(join(dir, META_FILE))
  } catch {
    return null
  }
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  if (parsed.schemaVersion !== META_SCHEMA_VERSION) return null
  if (typeof parsed.artifactId !== 'string' || parsed.artifactId === '') return null
  if (typeof parsed.contentKey !== 'string' || parsed.contentKey === '') return null
  return /** @type {ArtifactMeta} */ (parsed)
}

/**
 * 原子写入 meta.json（先写 `meta.json.tmp` 再 rename）。
 *
 * @param {string} dir - 槽位目录绝对路径（必须已存在）。
 * @param {ArtifactMeta} meta - 完整 meta；由本函数补齐 schemaVersion。
 * @param {StoreIo} io - 注入的 I/O。
 * @returns {Promise<void>}
 */
export async function writeMeta(dir, meta, io) {
  if (!isPlainObject(meta)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'writeMeta 需要一个 meta 对象。')
  }
  const payload = { ...meta, schemaVersion: META_SCHEMA_VERSION }
  const finalPath = join(dir, META_FILE)
  const tmpPath = `${finalPath}.tmp`
  await io.fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`)
  try {
    await io.fs.rename(tmpPath, finalPath)
  } catch (error) {
    try {
      await io.fs.rm(tmpPath)
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    throw error
  }
}

/* ------------------------------------------------------------------ *
 * 复用查找
 * ------------------------------------------------------------------ */

/**
 * 查找可复用的已有产物。
 *
 * 命中条件三者缺一不可：槽位存在、`meta.contentKey` 与期望一致、`meta.files`
 * 逐个存在且大小匹配。任何一项不符返回 null（不做删除，交给 prune）。
 *
 * @param {ReuseLookupInput} input - 槽位、content-key 与 force 标记。
 * @returns {Promise<ArtifactMeta|null>} 命中的 meta；未命中返回 null。
 */
export async function findReusable(input) {
  if (input?.force === true) return null
  const { config, io, location, contentKey } = input ?? {}
  if (!isPlainObject(io) || !isPlainObject(location) || typeof location.dir !== 'string') return null

  try {
    const info = await io.fs.stat(location.dir)
    if (info.isDirectory !== true) return null
  } catch {
    return null
  }

  const meta = await readMeta(location.dir, io)
  if (meta === null) return null
  if (meta.contentKey !== contentKey) return null

  return (await verifyPayloads(location.dir, meta, io)) ? meta : null
}

/**
 * 复核 meta.files 描述的载荷是否**真实存在**于槽位。
 *
 * 复用必须要求"真实载荷"（specs/03 §3.1 第 3 条 + 边界条款 B1）：
 *   - `meta.files` 至少 1 项（空 `files` 只说明"提交时没扫到载荷"，不可复用）；
 *   - 每项 `bytes` 是**有限数**且等于磁盘大小（`bytes:null` 之类一律视为损坏）；
 *   - 文件必须存在且是普通文件。
 *
 * @param {string} dir - 槽位目录。
 * @param {{files?: unknown}} meta - 已通过结构校验的 meta。
 * @param {StoreIo} io - 注入的 I/O。
 * @returns {Promise<boolean>} true 表示载荷完整。
 */
async function verifyPayloads(dir, meta, io) {
  const files = Array.isArray(meta?.files) ? meta.files : []
  if (files.length === 0) return false
  for (const file of files) {
    if (!isPlainObject(file) || typeof file.name !== 'string' || file.name === '') return false
    // 必须是**数字**且有限：`null`/`'9'` 之类的"看起来像大小"的值一律视为损坏记录
    // （`Number(null) === 0` 会骗过 lax 校验，从而在空文件上假命中）。
    if (typeof file.bytes !== 'number' || !Number.isFinite(file.bytes) || file.bytes < 0) return false
    const expected = file.bytes
    /** @type {{ size: number, isFile: boolean }} */
    let info
    try {
      info = await io.fs.stat(join(dir, file.name))
    } catch {
      return false
    }
    if (info.isFile !== true) return false
    if (Number(info.size) !== expected) return false
  }
  return true
}

/**
 * 复核一个"已存在的目标槽位"能否当作并发先到者复用。
 *
 * 与 {@link findReusable} 的区别：这里**由本次提交的期望 contentKey 兜底**
 * ——key8 只有 32 bit（目录名），两个不同 content-key 理论上会撞到同一目录，
 * 因此不能只看目录存在（specs/03 §2.1 边界条款 B2）。
 *
 * @param {string} dir - 目标槽位。
 * @param {string} expectedContentKey - 本次提交的 content-key。
 * @param {StoreIo} io - 注入的 I/O。
 * @returns {Promise<{ok: boolean, meta: ArtifactMeta|null, reason: string}>}
 *   `reason` ∈ `ok | no-dir | meta-unreadable | key-mismatch | no-payload | payload-mismatch`。
 */
async function inspectExistingSlot(dir, expectedContentKey, io) {
  try {
    const info = await io.fs.stat(dir)
    if (info.isDirectory !== true) return { ok: false, meta: null, reason: 'no-dir' }
  } catch {
    return { ok: false, meta: null, reason: 'no-dir' }
  }
  const meta = await readMeta(dir, io)
  if (meta === null) return { ok: false, meta: null, reason: 'meta-unreadable' }
  if (typeof expectedContentKey === 'string' && meta.contentKey !== expectedContentKey) {
    return { ok: false, meta, reason: 'key-mismatch' }
  }
  const files = Array.isArray(meta.files) ? meta.files : []
  if (files.length === 0) return { ok: false, meta, reason: 'no-payload' }
  if (!(await verifyPayloads(dir, meta, io))) return { ok: false, meta, reason: 'payload-mismatch' }
  return { ok: true, meta, reason: 'ok' }
}

/**
 * 槽位里是否有"用户数据"（meta.json 之外的任何条目）。
 *
 * 用于区分两种半成品：只残留 `meta.json.tmp`/空目录 → 可安全自愈；
 * 有载荷但 meta 不可读 → 我们不知道它是什么，**绝不替用户删**（specs/03 §4）。
 *
 * @param {StoreIo} io
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
async function hasForeignPayload(io, dir) {
  for (const name of await readdirSafe(io, dir)) {
    if (name === META_FILE || name === `${META_FILE}.tmp`) continue
    return true
  }
  return false
}

/* ------------------------------------------------------------------ *
 * 提交
 * ------------------------------------------------------------------ */

/**
 * 把 staging 目录提交为正式产物。
 *
 * 步骤：扫描 staging 得出 `files[]` → 校验声明的载荷 → 写 meta.json →
 * rename 到槽位（目标已存在则视为并发命中并回退到先到者）→ 返回 meta。
 * 跨设备 rename 失败（`EXDEV`）时回退为「逐文件复制 + 最后写 meta + 删 staging」。
 *
 * @param {CommitInput} input - 槽位、meta 与临时目录。
 * @returns {Promise<ArtifactMeta>} 落盘后的 meta（含实际 createdAt 与 files）。
 */
export async function commitArtifact(input) {
  const { config, io, location, meta, stagingDir, payloads, force } = input ?? {}
  if (!isPlainObject(io) || !isPlainObject(io.fs)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'commitArtifact 缺少 io 注入。')
  }
  if (!isPlainObject(location) || typeof location.dir !== 'string' || location.dir === '') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'commitArtifact 缺少合法的 location.dir。')
  }
  if (typeof stagingDir !== 'string' || stagingDir === '') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'commitArtifact 缺少 stagingDir。')
  }
  if (!(await existsSafe(io, stagingDir))) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, `提交失败：staging 目录不存在（${stagingDir}）。`, {
      details: { stagingDir, hint: '这是实现/接线问题；请检查 newStaging 与 Python 的 artifactDir 是否一致。' },
    })
  }

  const files = await scanPayloads(io, stagingDir)
  assertPayloads(io, payloads, files, stagingDir)
  if (files.length === 0) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, `提交失败：staging 目录没有载荷文件（${stagingDir}）。`, {
      details: { stagingDir, hint: 'Python 侧必须把图/数据写进请求里的 artifactDir。' },
    })
  }

  const finalMeta = /** @type {ArtifactMeta} */ ({
    ...meta,
    schemaVersion: META_SCHEMA_VERSION,
    createdAt: typeof meta.createdAt === 'string' && meta.createdAt !== ''
      ? meta.createdAt
      : new Date(nowMs(io)).toISOString(),
    files,
  })
  await writeMeta(stagingDir, finalMeta, io)

  await io.fs.mkdir(dirname(location.dir))

  if (force === true && (await existsSafe(io, location.dir))) {
    await displaceExisting(config, io, location.dir)
  }

  try {
    await io.fs.rename(stagingDir, location.dir)
    return withDir(finalMeta, location.dir)
  } catch (error) {
    const code = errorCode(error)
    // Windows 上 rename 到**已存在的目录**报 EPERM/EACCES（POSIX 给 EEXIST/ENOTEMPTY），
    // 同一语义必须走"槽位已占用"的收敛逻辑：并发先到者复用、损坏槽位隔离重建。
    // 少了这一条，Windows 上重复提交同一产物会直接 INTERNAL，TC-P4-03c 也拿不到 prune 提示。
    if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
      && (await existsSafe(io, location.dir))) {
      return resolveExistingSlot({ config, io, location, meta: finalMeta, stagingDir, cause: error })
    }
    if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') {
      return resolveExistingSlot({ config, io, location, meta: finalMeta, stagingDir, cause: error })
    }
    if (code === 'EXDEV') {
      return commitViaCopy({ config, io, location, meta: finalMeta, stagingDir, files })
    }
    throw new HydroToolError(ERROR_CODES.INTERNAL, `提交产物失败：${summarize(error)}。`, {
      cause: error,
      details: { dir: location.dir, stagingDir },
    })
  }
}

/**
 * 目标槽位已被占用（`EEXIST`/`ENOTEMPTY`/`ENOTDIR`）时的收敛逻辑。
 *
 * 三种可能，按顺序判定（specs/03 §3.2/§3.3 与边界条款 B2/B3）：
 *   1. **另一个会话真的先落地**：目录 + meta 可读 + contentKey 相等 + 每个载荷
 *      存在且字节数一致 → 丢弃本次 staging，返回先到者的 meta（并发语义）。
 *   2. **半成品/损坏槽位**：meta 可读但 key 不符或载荷缺失 → 隔离（挪到
 *      `<cacheRoot>/tmp/trash-*`，等价 `force` 的安全路径）后重建，让用户不必手工 prune。
 *   3. **meta 不可读且有载荷**：我们不知道目录里是什么，**绝不替用户删数据**
 *      → `INTERNAL` + prune 提示（`prune` 会把它隔离到 `tmp/quarantine/`）。
 *
 * 任何分支都保证本次 staging 被清理。
 *
 * @param {{config: LayoutConfigLike, io: StoreIo, location: ArtifactLocationLike,
 *   meta: ArtifactMeta, stagingDir: string, cause?: unknown}} input
 * @returns {Promise<ArtifactMeta>}
 */
async function resolveExistingSlot({ config, io, location, meta, stagingDir, cause }) {
  const check = await inspectExistingSlot(location.dir, meta.contentKey, io)
  if (check.ok && check.meta !== null) {
    await removeSafe(io, stagingDir)
    return /** @type {ArtifactMeta} */ ({ ...check.meta, dir: location.dir })
  }

  if (check.reason === 'meta-unreadable' && (await hasForeignPayload(io, location.dir))) {
    await removeSafe(io, stagingDir)
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `提交失败：目标产物目录已存在、meta 不可读，且目录里还有无法识别的载荷（${location.dir}）。`,
      {
        cause,
        details: {
          dir: location.dir,
          stagingDir,
          hint: '为避免删掉你的数据，本次不做覆盖：加 force:true 重建，或运行 hydro_workspace({action:"prune"}) 把它隔离到 tmp/quarantine/ 后重试。',
        },
      },
    )
  }

  // 可自愈：把半成品槽位挪走再安装本次产物（与 force 同一条安全路径）。
  await displaceExisting(config, io, location.dir)
  try {
    await io.fs.rename(stagingDir, location.dir)
    return withDir(meta, location.dir)
  } catch (retryError) {
    // 另一会话在隔离与重试之间抢先落地：再复核一次，符合条件就复用。
    const again = await inspectExistingSlot(location.dir, meta.contentKey, io)
    await removeSafe(io, stagingDir)
    if (again.ok && again.meta !== null) {
      return /** @type {ArtifactMeta} */ ({ ...again.meta, dir: location.dir })
    }
    throw new HydroToolError(ERROR_CODES.INTERNAL, `提交产物失败：${summarize(retryError)}。`, {
      cause: retryError,
      details: {
        dir: location.dir,
        stagingDir,
        hint: '目标产物目录反复被占用：加 force:true 重建，或运行 hydro_workspace({action:"prune"}) 清理损坏产物后重试。',
      },
    })
  }
}

/**
 * 跨设备回退：建目标目录 → 逐文件复制 → 最后写 meta → 删 staging。
 *
 * 两条容易踩空的点（specs/03 §3.2 边界条款 B3）：
 *   1. **必须自己 `mkdir` 目标目录**：`rename` 会顺带建目录，`copyFile` 不会；
 *      依赖"调用方已经建好目录"会在真实磁盘上失败（内存假 fs 会替实现建目录，掩盖它）。
 *   2. **失败路径也要清理**：复制到一半失败 → 删掉半个目标目录 **且** 删 staging，
 *      否则 `tmp/` 会永久留下垃圾。
 *
 * 复制期间目标目录里没有 meta.json，因此不会被 `findReusable` 误判为可复用。
 *
 * @param {{ config: LayoutConfigLike, io: StoreIo, location: ArtifactLocationLike,
 *   meta: ArtifactMeta, stagingDir: string, files: Array<{name: string, bytes: number}> }} input
 * @returns {Promise<ArtifactMeta>}
 */
async function commitViaCopy({ config, io, location, meta, stagingDir, files }) {
  if (await existsSafe(io, location.dir)) {
    const check = await inspectExistingSlot(location.dir, meta.contentKey, io)
    if (check.ok && check.meta !== null) {
      await removeSafe(io, stagingDir)
      return /** @type {ArtifactMeta} */ ({ ...check.meta, dir: location.dir })
    }
    if (check.reason === 'meta-unreadable' && (await hasForeignPayload(io, location.dir))) {
      await removeSafe(io, stagingDir)
      throw new HydroToolError(
        ERROR_CODES.INTERNAL,
        `提交失败：目标产物目录已存在、meta 不可读，且目录里还有无法识别的载荷（${location.dir}）。`,
        {
          details: {
            dir: location.dir,
            stagingDir,
            hint: '为避免删掉你的数据，本次不做覆盖：加 force:true 重建，或运行 hydro_workspace({action:"prune"}) 把它隔离到 tmp/quarantine/ 后重试。',
          },
        },
      )
    }
    await displaceExisting(config, io, location.dir)
  }
  try {
    await io.fs.mkdir(location.dir)
    for (const file of files) {
      await copyFileThrough(io, join(stagingDir, file.name), join(location.dir, file.name))
    }
    await writeMetaTolerant(location.dir, meta, io)
  } catch (error) {
    await removeSafe(io, location.dir)
    await removeSafe(io, stagingDir)
    throw new HydroToolError(ERROR_CODES.INTERNAL, `跨设备复制产物失败：${summarize(error)}。`, {
      cause: error,
      details: {
        dir: location.dir,
        stagingDir,
        hint: '产物库目录与临时目录不在同一文件系统且复制失败；检查磁盘空间/权限后重试。',
      },
    })
  }
  await removeSafe(io, stagingDir)
  return withDir(meta, location.dir)
}

/**
 * 跨设备场景下写 meta.json：优先复用原子写；`EXDEV` 时退化为直接覆盖写。
 *
 * 为什么需要这一层：`commitViaCopy` 只在"staging 与槽位不在同一文件系统"时被调用，
 * 而某些组合下连"同目录内 tmp→meta 的 rename"也会 `EXDEV`。此时 meta.json 仍然
 * 是**最后**写的那份文件，所以直接覆盖写不会让 `findReusable` 看到"半个产物"
 * （它要求载荷齐全才命中）。
 *
 * @param {string} dir - 目标槽位（已存在）。
 * @param {ArtifactMeta} meta - 完整 meta。
 * @param {StoreIo} io - 注入的 I/O。
 * @returns {Promise<void>}
 */
async function writeMetaTolerant(dir, meta, io) {
  try {
    await writeMeta(dir, meta, io)
    return
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error
  }
  await removeSafe(io, join(dir, `${META_FILE}.tmp`))
  const payload = { ...meta, schemaVersion: META_SCHEMA_VERSION }
  await io.fs.writeFile(join(dir, META_FILE), `${JSON.stringify(payload, null, 2)}\n`)
}

/**
 * force 语义：把已存在的槽位原子挪走（再尽力删除），给新产物腾位置。
 *
 * @param {LayoutConfigLike} config
 * @param {StoreIo} io
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function displaceExisting(config, io, dir) {
  const trashRoot = join(tmpRootOf(config), `trash-${randomUUID()}`)
  try {
    await io.fs.mkdir(dirname(trashRoot))
    await io.fs.rename(dir, trashRoot)
  } catch {
    // 挪不动（跨设备/权限）就直接删，失败也不阻塞新产物落地
    await removeSafe(io, dir)
    return
  }
  await removeSafe(io, trashRoot)
}

/**
 * 扫描 staging 里的载荷文件（排除 meta.json / 临时文件 / 隐藏文件）。
 *
 * @param {StoreIo} io
 * @param {string} stagingDir
 * @returns {Promise<Array<{name: string, bytes: number}>>}
 */
async function scanPayloads(io, stagingDir) {
  /** @type {string[]} */
  let names
  try {
    names = await io.fs.readdir(stagingDir)
  } catch (error) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, `无法读取 staging 目录（${stagingDir}）：${summarize(error)}。`, {
      cause: error,
      details: { stagingDir },
    })
  }
  /** @type {Array<{name: string, bytes: number}>} */
  const files = []
  for (const name of names) {
    if (name === META_FILE || name === `${META_FILE}.tmp` || name.startsWith('.')) continue
    /** @type {{ size: number, isFile: boolean }} */
    const info = await io.fs.stat(join(stagingDir, name))
    if (info.isFile !== true) continue
    files.push({ name, bytes: Math.max(0, Math.trunc(Number(info.size) || 0)) })
  }
  return files.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

/**
 * 校验调用方声明的载荷都在 staging 里、且字节数一致。
 *
 * @param {StoreIo} _io - 保留（未来用于内容哈希校验）。
 * @param {Array<string|{name: string, bytes?: number}>|undefined} payloads
 * @param {Array<{name: string, bytes: number}>} files
 * @param {string} stagingDir
 * @returns {void}
 */
function assertPayloads(_io, payloads, files, stagingDir) {
  if (!Array.isArray(payloads) || payloads.length === 0) return
  const byName = new Map(files.map((file) => [file.name, file]))
  for (const payload of payloads) {
    const name = typeof payload === 'string' ? payload : payload?.name
    if (typeof name !== 'string' || name === '') {
      throw new HydroToolError(ERROR_CODES.INTERNAL, '提交失败：payloads 里存在无名条目。', {
        details: { payloads, stagingDir },
      })
    }
    const actual = byName.get(name)
    if (actual === undefined) {
      throw new HydroToolError(
        ERROR_CODES.INTERNAL,
        `提交失败：声明的载荷 ${name} 不在 staging 目录（${stagingDir}）。`,
        { details: { name, stagingDir, hint: 'Python 侧返回的 artifacts 必须落在请求的 artifactDir 内。' } },
      )
    }
    const expected = typeof payload === 'string' ? Number.NaN : Number(payload.bytes)
    if (Number.isFinite(expected) && expected !== actual.bytes) {
      throw new HydroToolError(
        ERROR_CODES.INTERNAL,
        `提交失败：载荷 ${name} 的字节数不符（声明 ${expected}，实际 ${actual.bytes}）。`,
        { details: { name, expected, actual: actual.bytes } },
      )
    }
  }
}

/* ------------------------------------------------------------------ *
 * 扫描 / 列表
 * ------------------------------------------------------------------ */

/**
 * 扫描产物库，返回符合布局的槽位（meta 可能为 null：损坏或缺失）。
 *
 * 布局外目录（如用户手工放的文件）不会被返回，因此 `prune` 永远不会碰它们。
 *
 * @param {LayoutConfigLike} config
 * @param {StoreIo} io
 * @returns {Promise<ArtifactSlot[]>}
 */
export async function scanArtifactSlots(config, io) {
  const root = artifactRoot(config)
  /** @type {ArtifactSlot[]} */
  const slots = []
  for (const name of await readdirSafe(io, root)) {
    const topDir = join(root, name)
    if (name === ADHOC_PREFIX) {
      for (const hash of await readdirSafe(io, topDir)) {
        await collectDatasetSlots([ADHOC_PREFIX, hash], join(topDir, hash), slots, io)
      }
      continue
    }
    await collectDatasetSlots([name], topDir, slots, io)
  }
  return slots
}

/**
 * 收集一个 dataset 下所有槽位。
 *
 * @param {string[]} datasetSegments
 * @param {string} datasetDir
 * @param {ArtifactSlot[]} slots
 * @param {StoreIo} io
 * @returns {Promise<void>}
 */
async function collectDatasetSlots(datasetSegments, datasetDir, slots, io) {
  for (const basin of await readdirSafe(io, datasetDir)) {
    const basinDir = join(datasetDir, basin)
    for (const className of await readdirSafe(io, basinDir)) {
      const classDir = join(basinDir, className)
      for (const slotName of await readdirSafe(io, classDir)) {
        const artifactId = [...datasetSegments, basin, className, slotName].join('/')
        const parts = parseArtifactId(artifactId)
        if (parts === null) continue
        slots.push({
          artifactId,
          dir: join(classDir, slotName),
          dataset: parts.dataset,
          basin: parts.basin,
          className: parts.className,
          kind: parts.kind,
          key8: parts.key8,
        })
      }
    }
  }
}

/**
 * 扫描产物库并按条件筛选。
 *
 * 少量产物时直接扫目录 + 读 meta 即可，无需索引；规模变大后再加 `_catalog/`。
 *
 * @param {ListFilter} filter - 数据集/流域/类/种类/条数条件。
 * @returns {Promise<ArtifactSummary[]>} 按 createdAt 倒序的摘要列表。
 */
export async function listArtifacts(filter) {
  const config = filter?.config
  const io = filter?.io
  if (!isPlainObject(config) || !isPlainObject(io)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'listArtifacts 需要 config 与 io 注入。')
  }
  const nowIso = typeof filter.now === 'string' && filter.now !== '' ? filter.now : new Date(nowMs(io)).toISOString()
  const now = Date.parse(nowIso)
  const olderThanDays = Number(filter.olderThanDays)
  const cutoff = Number.isFinite(olderThanDays) && olderThanDays > 0
    ? (Number.isFinite(now) ? now : Date.now()) - olderThanDays * 86_400_000
    : null

  /** @type {ArtifactSummary[]} */
  const items = []
  // 元数据损坏的槽位不能静默消失：用户 list 时看不到它、也不知道为什么。
  // 计入 skippedCorrupt，由工具层提示"可用 prune 隔离/force 重建"（用户实测的 D6）。
  let skippedCorrupt = 0
  for (const slot of await scanArtifactSlots(config, io)) {
    const meta = await readMeta(slot.dir, io)
    if (meta === null) {
      // 损坏槽位读不到 meta.dataset/basins，只能用路径里的段做同口径过滤，
      // 保证 counted 与用户当前筛选条件一致。
      if (typeof filter.dataset === 'string' && filter.dataset !== '' && slot.dataset !== filter.dataset) continue
      if (typeof filter.className === 'string' && filter.className !== '' && slot.className !== filter.className) continue
      if (typeof filter.kind === 'string' && filter.kind !== '' && slot.kind !== filter.kind) continue
      if (typeof filter.basin === 'string' && filter.basin !== '' && slot.basin !== filter.basin) continue
      skippedCorrupt += 1
      continue
    }
    const dataset = typeof meta.dataset === 'string' && meta.dataset !== '' ? meta.dataset : slot.dataset
    const basins = Array.isArray(meta.basins) ? meta.basins.filter((basin) => typeof basin === 'string') : []
    const className = typeof meta.class === 'string' && meta.class !== '' ? meta.class : slot.className
    const kind = typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : slot.kind

    if (typeof filter.dataset === 'string' && filter.dataset !== '' && dataset !== filter.dataset) continue
    if (typeof filter.basin === 'string' && filter.basin !== '' && !basins.includes(filter.basin)) continue
    if (typeof filter.className === 'string' && filter.className !== '' && className !== filter.className) continue
    if (typeof filter.kind === 'string' && filter.kind !== '' && kind !== filter.kind) continue

    const createdAt = typeof meta.createdAt === 'string' ? meta.createdAt : ''
    if (cutoff !== null) {
      const timestamp = Date.parse(createdAt)
      if (!Number.isFinite(timestamp) || timestamp >= cutoff) continue
    }

    const files = (Array.isArray(meta.files) ? meta.files : [])
      .filter((file) => isPlainObject(file) && typeof file.name === 'string')
      .map((file) => ({ name: file.name, bytes: Math.max(0, Math.trunc(Number(file.bytes) || 0)) }))
    // 面板要在卡片上直接读到「哪个模型、训练期 NSE 多少」，所以把 extra.result 里
    // 少数几个字段摘要出来（不整个塞进列表，避免 meta 一大就把快照撑爆）。
    const extra = isPlainObject(meta.extra) ? meta.extra : {}
    const outcome = isPlainObject(extra.result) ? extra.result : null
    const metrics = outcome && isPlainObject(outcome.metrics) ? outcome.metrics : null
    const budget = outcome && isPlainObject(outcome.evaluationBudget) ? outcome.evaluationBudget : null
    const summary = outcome === null
      ? null
      : {
          model: typeof outcome.model === 'string' ? outcome.model : null,
          algorithm: typeof outcome.algorithm === 'string' ? outcome.algorithm : null,
          preset: typeof outcome.preset === 'string' ? outcome.preset : null,
          metrics: metrics === null ? null : { NSE: numberOrNull(metrics.NSE), KGE: numberOrNull(metrics.KGE), RMSE: numberOrNull(metrics.RMSE) },
          converged: budget === null || typeof budget.converged !== 'boolean' ? null : budget.converged,
          diverged: outcome.diverged === true,
        }

    items.push({
      artifactId: slot.artifactId,
      path: slot.dir,
      class: className,
      kind,
      dataset,
      basins,
      createdAt,
      bytes: files.reduce((total, file) => total + file.bytes, 0),
      files,
      summary,
    })
  }

  items.sort((left, right) => timestampOf(right.createdAt) - timestampOf(left.createdAt))
  const limit = Number(filter.limit)
  const page = Number.isFinite(limit) && limit >= 0 ? items.slice(0, Math.trunc(limit)) : items
  return { items: page, total: items.length, skippedCorrupt }
}

/** 指标摘要只留有限数字：NaN/Inf 在 JSON 里会变成 null，不如这里就说清楚。 */
function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/* ------------------------------------------------------------------ *
 * 门面
 * ------------------------------------------------------------------ */

/**
 * 门面工厂的输入。
 *
 * @typedef {object} ArtifactStoreOptions
 * @property {LayoutConfigLike} config - ResolvedConfig（至少含 dataRoot）。
 * @property {StoreIo} io - 生产 I/O（`createNodeIo()`）。
 * @property {string} [pluginVersion] - 插件版本（参与 content-key），默认取 runtime-state 的常量。
 * @property {(() => Promise<{hydroutils: string, plugin: string, python: string, capabilities?: string}>)} [envFingerprint]
 *   环境指纹提供者；缺省读 `<stateRoot>/runtime.json`。
 * @property {string|null} [workspaceRoot] - 会话工作区根（镜像目标）；null 表示不镜像。
 * @property {(() => string|null|undefined)} [getWorkspaceRoot] - 按次读取会话工作区
 *   （会话目录在注册后才确定；与 `workspaceRoot` 二选一，函数优先）。
 * @property {{ warn?: (message: string) => void }} [logger]
 */

/**
 * 门面：工具层唯一接触的产物库接口（specs/03 §2.6）。
 *
 * @typedef {object} ArtifactStore
 * @property {(input: {dataset?: string, inputs?: Array<Record<string, unknown>>}) => Promise<{id: string, type: 'explicit'|'auto'}>} resolve
 * @property {(input: {class: string, kind: string, dataset?: string, basins?: string[], params?: Record<string, unknown>, inputs?: Array<Record<string, unknown>>}) => Promise<{hit: boolean, meta?: ArtifactMeta, dir?: string, contentKey: string, location: ArtifactLocationLike}>} find
 * @property {() => Promise<{dir: string}>} newStaging
 * @property {(input: {stagingDir: string, class: string, kind: string, dataset?: string, basins?: string[], params?: Record<string, unknown>, inputs?: Array<Record<string, unknown>>, payloads?: Array<string|{name: string, bytes?: number}>, extra?: Record<string, unknown>, force?: boolean}) => Promise<ArtifactMeta>} commit
 * @property {(meta: ArtifactMeta, options?: {workspaceRoot?: string|null}) => Promise<{mirrored: boolean, workspacePath?: string, paths?: string[], warnings: string[]}>} mirror
 * @property {(filter?: Record<string, unknown>) => Promise<{items: ArtifactSummary[], total: number, skippedCorrupt: number}>} list
 * @property {(filter?: Record<string, unknown>) => Promise<{deleted: string[], removed: string[], skipped: number, kept: number, bytesFreed: number, dryRun: boolean, warnings: string[]}>} prune
 */

/**
 * 创建产物库门面。
 *
 * 接线层（`packages/hydroutils/index.js`）只做一件事：
 * `createArtifactStore({ config, io, workspaceRoot })`，然后把返回值放进工具 deps。
 *
 * @param {ArtifactStoreOptions} options - 配置、I/O、版本与镜像目标。
 * @returns {ArtifactStore} 工具层可直接消费的门面。
 */
export function createArtifactStore(options) {
  const config = /** @type {LayoutConfigLike} */ (options?.config)
  const io = /** @type {StoreIo} */ (options?.io)
  if (!isPlainObject(config) || typeof config.dataRoot !== 'string' || config.dataRoot === '') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'createArtifactStore 需要 config.dataRoot。')
  }
  if (!isPlainObject(io) || !isPlainObject(io.fs)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '内部接线缺少文件系统适配器：createArtifactStore 需要可用的 io。')
  }

  const pluginVersion = typeof options.pluginVersion === 'string' && options.pluginVersion !== ''
    ? options.pluginVersion
    : PLUGIN_VERSION
  // workspaceRoot 可以是字符串，也可以是 getter：插件在进程内只注册一次，
  // 而每个会话的工作目录不同，因此镜像目标必须在**调用时**解析，不能固化在注册时。
  const workspaceRootOption = options.workspaceRoot
  const getWorkspaceRoot = typeof options.getWorkspaceRoot === 'function'
    ? options.getWorkspaceRoot
    : () => (typeof workspaceRootOption === 'string' && workspaceRootOption.trim() !== ''
      ? workspaceRootOption
      : null)
  const envFingerprint = typeof options.envFingerprint === 'function'
    ? options.envFingerprint
    : async () => defaultEnvFingerprint(config, io, pluginVersion)

  /**
   * @param {{dataset?: string, inputs?: Array<Record<string, unknown>>}} input
   */
  async function resolve(input) {
    const resolved = await resolveDataset({
      dataset: input?.dataset,
      inputs: input?.inputs,
      config,
      io,
    })
    return { id: resolved.id, type: resolved.type }
  }

  /**
   * @param {{class: string, kind: string, dataset?: string, basins?: string[],
   *   params?: Record<string, unknown>, inputs?: Array<Record<string, unknown>>}} input
   */
  async function find(input) {
    const className = requireClass(input?.class)
    const kind = requireKind(input?.kind)
    const resolved = await resolveDataset({ dataset: input?.dataset, inputs: input?.inputs, config, io })
    const basinInfo = resolveBasin(input?.basins)
    const params = normalizeParams(input?.params ?? {}, kind)
    const env = await envFingerprint()
    const contentKey = computeContentKey({
      toolName: toolNameOf(className),
      toolVersion: pluginVersion,
      kind,
      params,
      inputs: resolved.fingerprints,
      env,
    })
    const location = resolveArtifactDir({
      config,
      dataset: resolved.id,
      basin: basinInfo.basin,
      className,
      kind,
      contentKey,
      scope: basinInfo.scope,
    })
    const meta = await findReusable({ config, io, location, contentKey })
    return meta === null
      ? { hit: false, contentKey, location }
      : { hit: true, meta, dir: location.dir, contentKey, location }
  }

  async function newStaging() {
    const dir = join(tmpRootOf(config), randomUUID())
    await io.fs.mkdir(dir)
    return { dir }
  }

  /**
   * @param {{stagingDir: string, class: string, kind: string, dataset?: string, basins?: string[],
   *   params?: Record<string, unknown>, inputs?: Array<Record<string, unknown>>,
   *   payloads?: Array<string|{name: string, bytes?: number}>, extra?: Record<string, unknown>,
   *   force?: boolean}} input
   */
  async function commit(input) {
    const className = requireClass(input?.class)
    const kind = requireKind(input?.kind)
    const resolved = await resolveDataset({ dataset: input?.dataset, inputs: input?.inputs, config, io })
    const basinInfo = resolveBasin(input?.basins)
    const params = normalizeParams(input?.params ?? {}, kind)
    const env = await envFingerprint()
    const contentKey = computeContentKey({
      toolName: toolNameOf(className),
      toolVersion: pluginVersion,
      kind,
      params,
      inputs: resolved.fingerprints,
      env,
    })
    const location = resolveArtifactDir({
      config,
      dataset: resolved.id,
      basin: basinInfo.basin,
      className,
      kind,
      contentKey,
      scope: basinInfo.scope,
    })

    const policy = classPolicy(className)
    /** @type {ArtifactMeta} */
    const meta = {
      schemaVersion: META_SCHEMA_VERSION,
      artifactId: location.artifactId,
      class: className,
      kind,
      dataset: resolved.id,
      basins: basinInfo.basins,
      scope: basinInfo.scope,
      createdAt: new Date(nowMs(io)).toISOString(),
      producer: { tool: toolNameOf(className), pluginVersion },
      contentKey,
      params,
      inputs: resolved.fingerprints,
      env,
      files: [],
      ttlDays: policy.ttlDays,
    }
    const extra = isPlainObject(input?.extra) ? input.extra : {}
    const sanitizedExtra = {}
    for (const [key, value] of Object.entries(extra)) {
      if (STRUCTURAL_META_KEYS.includes(key) || value === undefined) continue
      sanitizedExtra[key] = value
    }
    if (Object.keys(sanitizedExtra).length > 0) meta.extra = sanitizedExtra

    return commitArtifact({
      config,
      io,
      location,
      meta,
      stagingDir: input?.stagingDir,
      payloads: input?.payloads,
      force: input?.force === true,
    })
  }

  /**
   * 镜像到会话工作区。
   *
   * 第二参数 `options.workspaceRoot` 可**按次覆盖**门面创建时的工作区：
   * 会话工作区在注册时才确定，接线层通常拿不到，因此允许调用方（工具层）每次传入。
   *
   * @param {ArtifactMeta} meta
   * @param {{workspaceRoot?: string|null}} [options]
   */
  async function mirror(meta, options = {}) {
    const artifactId = typeof meta?.artifactId === 'string' ? meta.artifactId : ''
    const parsed = parseArtifactId(artifactId)
    if (parsed === null) {
      return { mirrored: false, warnings: ['镜像跳过：meta.artifactId 不是合法产物 id。'] }
    }
    return mirrorArtifact({
      config,
      io,
      meta,
      artifactDir: join(artifactRoot(config), ...artifactId.split('/')),
      // 按次覆盖（工具层每次调用时的会话工作区）优先；否则用 getWorkspaceRoot/静态值。
      workspaceRoot: typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim() !== ''
        ? options.workspaceRoot
        : getWorkspaceRoot(),
      enabled: config.mirrorPlots !== false,
    })
  }

  /** @param {Record<string, unknown>} [filter] */
  async function list(filter = {}) {
    const requestedLimit = Number(filter?.limit)
    // `class` 是产物视图里的字段名，`className` 是内部名。两者都给时以 className 为准；
    // 只给 `class` 时在这里补上——否则过滤条件会被静默忽略（拿到全部产物，还不报错）。
    const requestedClass = typeof filter?.className === 'string'
      ? filter.className
      : (typeof filter?.class === 'string' ? filter.class : undefined)
    const result = await listArtifacts({
      ...filter,
      ...(requestedClass === undefined ? {} : { className: requestedClass }),
      config,
      io,
      limit: Number.MAX_SAFE_INTEGER,
    })
    const items = Number.isFinite(requestedLimit) && requestedLimit >= 0
      ? result.items.slice(0, Math.trunc(requestedLimit))
      : result.items
    return { items, total: result.total, skippedCorrupt: result.skippedCorrupt }
  }

  /** @param {Record<string, unknown>} [filter] */
  async function prune(filter = {}) {
    // 动态 import：prune.js 反向依赖本文件的 meta 读写，静态 import 会形成循环。
    const { pruneArtifacts } = await import('./prune.js')
    const result = await pruneArtifacts({ ...filter, config, io })
    const deleted = (Array.isArray(result?.deleted) ? result.deleted : []).map((item) => item.artifactId)
    return {
      deleted,
      removed: deleted,
      skipped: Number(result?.skipped) || 0,
      kept: Number(result?.kept) || 0,
      bytesFreed: Number(result?.bytesFreed) || 0,
      dryRun: result?.dryRun === true,
      warnings: Array.isArray(result?.warnings) ? result.warnings : [],
    }
  }

  /**
   * 按产物 id 读回完整 meta（含 extra.result）与文件清单，供面板详情用。
   * id 先经 parseArtifactId 校验（拒 `..`/非法段），再从段重建目录，绝不拼接用户输入。
   * @param {string} artifactId
   * @returns {Promise<{artifactId: string, dir: string, meta: ArtifactMeta, files: Array<{name: string, bytes: number}>}|null>}
   */
  async function read(artifactId) {
    const parsed = parseArtifactId(artifactId)
    if (parsed === null) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '产物 id 不合法。', { details: { artifactId } })
    }
    const dir = join(artifactRoot(config), ...String(artifactId).split('/'))
    const meta = await readMeta(dir, io)
    if (meta === null) return null
    /** @type {Array<{name: string, bytes: number}>} */
    const files = []
    try {
      const names = await io.fs.readdir(dir)
      for (const name of names) {
        if (String(name) === META_FILE) continue
        try {
          const st = await io.fs.stat(join(dir, String(name)))
          files.push({ name: String(name), bytes: Number(st?.size) || 0 })
        } catch {
          // 单个文件读不到就跳过。
        }
      }
    } catch {
      // 目录读不到时仍返回 meta。
    }
    return { artifactId: String(artifactId), dir, meta, files }
  }

  return { resolve, find, newStaging, commit, mirror, list, prune, read }
}

/**
 * 解析 dataset：显式优先，否则由输入指纹派生 `auto-<parent>-<hash8>`。
 *
 * @param {{dataset?: string, inputs?: Array<Record<string, unknown>>, config: LayoutConfigLike, io: StoreIo}} input
 * @returns {Promise<{id: string, type: 'explicit'|'auto', fingerprints: Array<Record<string, any>>}>}
 */
async function resolveDataset({ dataset, inputs, config, io }) {
  const fingerprints = await fingerprintInputs(inputs, config, io)
  if (typeof dataset === 'string' && dataset.trim() !== '') {
    return { id: normalizeDatasetId(dataset), type: 'explicit', fingerprints }
  }
  const parents = fingerprints.map((item) => (typeof item.path === 'string' ? basename(dirname(item.path)) : 'inline'))
  const material = fingerprints
    .map((item) => stableJson(item))
    .sort()
    .join('\n')
  const hash8 = createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 8)
  return { id: autoDatasetId(parents, hash8), type: 'auto', fingerprints }
}

/**
 * 计算输入指纹（文件 stat / 内联数组哈希）。
 *
 * @param {Array<Record<string, unknown>>|undefined} inputs - DataSpec 数组。
 * @param {LayoutConfigLike} config
 * @param {StoreIo} io
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function fingerprintInputs(inputs, config, io) {
  if (inputs === undefined || inputs === null) return []
  if (!Array.isArray(inputs)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'inputs 必须是 DataSpec 数组。', {
      details: { field: 'inputs' },
    })
  }
  // 未配置时按内容哈希（specs/02：默认 sha256）；只有显式 'mtime-size' 才降级
  // ——它不读内容，会把"内容变了但大小/mtime 没变"误判为同一输入。
  const strategy = config.hashStrategy === 'mtime-size' ? 'mtime-size' : 'sha256'
  /** @type {Array<Record<string, any>>} */
  const out = []
  for (const [index, spec] of inputs.entries()) {
    if (!isPlainObject(spec)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `inputs[${index}] 必须是 DataSpec 对象。`)
    }
    /** @type {Record<string, any>} */
    let fingerprint
    if (Array.isArray(spec.inline)) {
      const values = []
      for (const [position, value] of spec.inline.entries()) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new HydroToolError(
            ERROR_CODES.INVALID_INPUT,
            `inputs[${index}].inline[${position}] 不是有限数字。`,
            { details: { field: `inputs[${index}].inline` } },
          )
        }
        values.push(value)
      }
      fingerprint = fingerprintInline(values)
    } else if (typeof spec.path === 'string' && spec.path !== '') {
      fingerprint = await fingerprintFile(spec.path, strategy, io)
    } else {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `inputs[${index}] 需要 path 或 inline 之一（无法为产物计算输入指纹）。`,
        { details: { field: `inputs[${index}]` } },
      )
    }
    if (typeof spec.column === 'string' && spec.column !== '') fingerprint.column = spec.column
    if (typeof spec.timeColumn === 'string' && spec.timeColumn !== '') fingerprint.timeColumn = spec.timeColumn
    if (typeof spec.unit === 'string' && spec.unit !== '') fingerprint.unit = spec.unit
    // basinId 决定默认图例名与流域归属，换一下就是另一张图 → 必须进指纹
    // （specs/03 §2.4 / 边界条款 B13）。
    if (typeof spec.basinId === 'string' && spec.basinId !== '') fingerprint.basinId = spec.basinId
    out.push(fingerprint)
  }
  return out
}

/**
 * 归一 basin 列表 → 单流域或 `_multi`。
 *
 * @param {string[]|undefined} basins
 * @returns {{basins: string[], basin: string, scope: 'single-basin'|'multi-basin'}}
 */
function resolveBasin(basins) {
  const list = (Array.isArray(basins) ? basins : [])
    .filter((basin) => typeof basin === 'string')
    .map((basin) => basin.trim())
    .filter((basin) => basin !== '')
  const unique = [...new Set(list)]
  if (unique.length === 1) {
    return { basins: unique, basin: unique[0], scope: 'single-basin' }
  }
  return { basins: unique, basin: MULTI_BASIN, scope: 'multi-basin' }
}

/**
 * 默认环境指纹：读 runtime.json；读不到时退回配置里的锁定版本。
 *
 * @param {LayoutConfigLike} config
 * @param {StoreIo} io
 * @param {string} pluginVersion
 * @returns {Promise<{hydroutils: string, plugin: string, python: string, capabilities?: string}>}
 */
async function defaultEnvFingerprint(config, io, pluginVersion) {
  const stateRoot = typeof config.stateRoot === 'string' ? config.stateRoot : ''
  const state = stateRoot === '' ? null : await readRuntimeState(stateRoot, io)
  const capabilities = state?.capabilities
  /** @type {{hydroutils: string, plugin: string, python: string, capabilities?: string}} */
  const fingerprint = {
    hydroutils: typeof state?.packages?.hydroutils === 'string'
      ? state.packages.hydroutils
      : String(config.hydroutilsVersion ?? ''),
    plugin: pluginVersion,
    python: typeof state?.base?.version === 'string' ? state.base.version : '',
  }
  if (isPlainObject(capabilities)) {
    const missing = Array.isArray(capabilities.missing) ? capabilities.missing : []
    fingerprint.capabilities = `cartopy=${!missing.includes('cartopy')};chineseFont=${capabilities.chineseFont === true}`
  }
  return fingerprint
}

/**
 * 临时目录根：`<cacheRoot>/tmp`（cacheRoot 缺失时退回 `<dataRoot>/tmp`）。
 *
 * @param {LayoutConfigLike} config
 * @returns {string}
 */
function tmpRootOf(config) {
  const cacheRoot = typeof config.cacheRoot === 'string' && config.cacheRoot !== ''
    ? config.cacheRoot
    : join(config.dataRoot, 'cache')
  return join(cacheRoot, 'tmp')
}

/**
 * @param {string} className
 * @returns {string}
 */
function toolNameOf(className) {
  return TOOL_BY_CLASS[className] ?? `hydro_${className}`
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requireClass(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'class 必须是非空字符串。', { details: { field: 'class' } })
  }
  classPolicy(value.trim())
  return value.trim()
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requireKind(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'kind 必须是非空字符串。', { details: { field: 'kind' } })
  }
  return value.trim()
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * @param {StoreIo} io
 * @returns {number}
 */
function nowMs(io) {
  const value = typeof io?.now === 'function' ? Number(io.now()) : Date.now()
  return Number.isFinite(value) ? value : Date.now()
}

/**
 * @param {StoreIo} io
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
 * @param {StoreIo} io
 * @param {string} path
 * @returns {Promise<string[]>}
 */
async function readdirSafe(io, path) {
  try {
    const names = await io.fs.readdir(path)
    return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
  } catch {
    return []
  }
}

/**
 * @param {StoreIo} io
 * @param {string} path
 * @returns {Promise<void>}
 */
async function removeSafe(io, path) {
  try {
    await io.fs.rm(path)
  } catch {
    /* 清理失败不阻塞主流程 */
  }
}

/**
 * 给返回给调用方的 meta 补上槽位目录。
 *
 * `dir` **不写入** `meta.json`（磁盘上的 meta 必须与文件内容无关、可搬移）；
 * 它只是"提交后立刻可用"的便利字段：`force`/`reuse:false` 时没有
 * `find` 返回的 location，convert 靠它拼出载荷 path（specs/03 §2.7 / specs/09 §2.2）。
 *
 * @param {ArtifactMeta} meta
 * @param {string} dir
 * @returns {ArtifactMeta}
 */
function withDir(meta, dir) {
  return /** @type {ArtifactMeta} */ ({ ...meta, dir })
}

/**
 * @param {string} value
 * @returns {number}
 */
function timestampOf(value) {
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 稳定 JSON（键已由 keys.normalizeParams 排序；这里只防御性排序一次）。
 *
 * @param {Record<string, any>} value
 * @returns {string}
 */
function stableJson(value) {
  return JSON.stringify(sortKeys(value))
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (!isPlainObject(value)) return value
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key])
  return out
}

/**
 * @param {unknown} error
 * @returns {string|undefined}
 */
function errorCode(error) {
  return isPlainObject(error) && typeof error.code === 'string' ? error.code : undefined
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
