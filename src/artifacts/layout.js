// @ts-check
/**
 * artifacts/layout.js — 产物库的路径布局与 artifactId 解析（PLAN §5.2，specs/03 §2.1/§2.2）。
 *
 * 目录形状（所有产物类统一为「目录槽位」——一个产物 = 一个目录，
 * 内含负载文件 + meta.json）：
 *
 * ```
 * artifacts/
 * └── <dataset>/                       数据集维度（已登记的 dataset_id）
 *     ├── <basin>/                    流域维度；跨流域产物用 _multi
 *     │   ├── plot/timeseries-<key8>/{figure.png, meta.json}
 *     │   ├── diagnose/metrics-<key8>/{metrics.json, meta.json}
 *     │   └── convert/series-<key8>/{series.csv, meta.json}
 *     └── _multi/plot/ecdf-<key8>/{figure.png, meta.json}
 * artifacts/_adhoc/<hash8>/<basin>/...  未命名数据集的兼容形态（两级 dataset）
 * ```
 *
 * 与 PLAN §5.2 示意图的差异（有意为之）：§5.2 把 diagnose/convert 画成单文件
 * （`metrics-<key8>.json`、`<key8>.csv`），而 §5.3 的原子性要求是「先写临时目录 →
 * 原子 rename 到目标目录 → 写 meta.json」。统一成目录槽位后，三类产物的写入 /
 * 复用校验 / 清理逻辑完全一致，且 meta 不会散落在目录里。
 *
 * **本模块纯逻辑**：不读写文件、不 import 任何第三方包，因此可零依赖单测。
 *
 * @module dsh-hydrosystem/artifacts/layout
 */

import { createHash } from 'node:crypto'
import { join, sep } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 跨流域聚合产物的固定 basin 段。 */
export const MULTI_BASIN = '_multi'

/** 未命名数据集的保留前缀（两级 dataset 形态）。 */
export const ADHOC_PREFIX = '_adhoc'

/** 单个路径段的最大长度（超过则截断 + 哈希后缀）。 */
const MAX_SEGMENT_LENGTH = 64

/** 合法 dataset id 的正则（specs/03 §2.2）。 */
const DATASET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** 合法 key8：8 位小写十六进制。 */
const KEY8_PATTERN = /^[0-9a-f]{8}$/

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/**
 * 布局计算只依赖 dataRoot（其余字段为兼容整体配置而放宽）。
 * @typedef {object} LayoutConfig
 * @property {string} [artifactsDir] - 产物库根（首选，指向静态仓库 `<hydrosystemRoot>/artifacts`）。
 * @property {string} [dataRoot] - 插件空间根；仅在未配置 `artifactsDir` 时作为回退依据。
 * @property {string} [hydrosystemRoot] - 静态仓库根（便于诊断时回显来源）。
 * @property {string} [cacheRoot] - 临时目录根；写入时用于 staging。
 * @property {string} [stateRoot] - 清理状态所在的根。
 */

/**
 * 解析一个产物槽位所需的输入。
 * @typedef {object} ArtifactLocationInput
 * @property {LayoutConfig} config - 配置（提供 dataRoot）。
 * @property {string} dataset - 已登记的 dataset_id；adhoc 数据集传 `_adhoc/<hash8>`。
 * @property {string} basin - 流域 id；跨流域产物传 `_multi`。
 * @property {string} className - 产物类（plot / diagnose / convert / …）。
 * @property {string} kind - 产物种类（timeseries / metrics / series / ecdf…）。
 * @property {string} contentKey - `sha256:<hex>` 或裸 hex；布局只用前 8 位。
 * @property {'single-basin'|'multi-basin'} [scope] - 与 basin 的一致性由本模块校验。
 */

/**
 * 一个产物槽位的解析结果。
 * @typedef {object} ArtifactLocation
 * @property {string} dir - 槽位目录的绝对路径（目录型产物直接 rename 到此）。
 * @property {string} artifactId - 相对 artifacts/ 的稳定 id，如 `demo/001/plot/timeseries-a1b2c3d4`。
 * @property {string} dataset - 规范化后的 dataset 段（`_adhoc/<hash8>` 形态保留两级）。
 * @property {string} basin - `_multi` 或具体流域 id。
 * @property {string} className - 产物类。
 * @property {string} kind - 产物种类。
 * @property {string} key8 - content-key 前 8 位，用于人眼识别与目录名。
 * @property {string[]} datasetSegments - dataset 段（1 或 2 级）。
 */

/**
 * artifactId 的拆分结果。
 * @typedef {object} ArtifactIdParts
 * @property {string} dataset - 数据集段（adhoc 时为 `_adhoc/<hash8>`）。
 * @property {string} basin - 流域段。
 * @property {string} className - 产物类段。
 * @property {string} kind - 产物种类段。
 * @property {string} key8 - content-key 前 8 位。
 */

/* ------------------------------------------------------------------ *
 * 根目录
 * ------------------------------------------------------------------ */

/**
 * 产物库根目录。
 *
 * 布局策略全部集中在本模块：其它模块一律不得自己拼 `... + '/artifacts'`。
 *
 * 两段式（specs/10 §2.1 双空间）：
 *   1. 配置了 `artifactsDir` → 用它。这是 P8 起的默认形态，指向**静态仓库**
 *      `<hydrosystemRoot>/artifacts`，属于用户资产，不随插件卸载消失。
 *   2. 未配置 → 回退 `<dataRoot>/artifacts`。仅为向后兼容旧布局与既有调用方；
 *      该位置在插件空间内，卸载即丢，不应作为新装机器的落点。
 *
 * @param {LayoutConfig} config - 已规范化配置。
 * @returns {string} 产物库根的绝对路径。
 * @throws {HydroToolError} 既没有 artifactsDir 也没有 dataRoot（`INTERNAL`，属装配问题）。
 */
export function artifactRoot(config) {
  const artifactsDir = typeof config?.artifactsDir === 'string' ? config.artifactsDir.trim() : ''
  if (artifactsDir !== '') return artifactsDir

  if (typeof config?.dataRoot !== 'string' || config.dataRoot.trim() === '') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '产物库缺少 config.artifactsDir 与 config.dataRoot（无法定位 artifacts/）。',
      {
        details: {
          hint: '这是接线问题；请检查配置归一是否产出 artifactsDir（默认 <hydrosystemRoot>/artifacts）。',
        },
      },
    )
  }
  return join(config.dataRoot, 'artifacts')
}

/* ------------------------------------------------------------------ *
 * 段净化
 * ------------------------------------------------------------------ */

/**
 * 把任意用户输入变成安全的单级路径段。
 *
 * 规则：转小写、非 `[a-z0-9._-]` 一律替换为 `-`、折叠连续 `-`、
 * 去掉首尾 `-` 与 `.`、超长截断并接 8 位哈希后缀；空值返回 `_`。
 *
 * **拒绝**而不是净化的情况（防路径穿越）：包含路径分隔符、控制字符、
 * 或整段是 `.` / `..`。
 *
 * @param {string} value - 原始片段（dataset id、basin id、kind 等）。
 * @returns {string} 可直接作为单级目录名的字符串。
 * @throws {HydroToolError} 形状非法（`INVALID_INPUT`）。
 */
export function sanitizeSegment(value) {
  if (typeof value !== 'string') {
    throw invalidInput(`segment 必须是字符串，收到 ${describe(value)}。`, { field: 'segment' })
  }
  const raw = value.trim()
  if (raw === '') return '_'
  assertNoPathSyntax(raw)

  const lowered = raw.toLowerCase()
  const replaced = lowered.replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-')
  const trimmed = replaced.replace(/^[-.]+/, '').replace(/[-.]+$/, '')
  if (trimmed === '') return '_'
  if (trimmed.length <= MAX_SEGMENT_LENGTH) return trimmed

  const digest = sha256Hex(raw).slice(0, 8)
  const head = trimmed.slice(0, MAX_SEGMENT_LENGTH - 9).replace(/[-.]+$/, '')
  return `${head}-${digest}`
}

/**
 * 规范化 dataset id（specs/03 §2.2）。
 *
 * 合法（`^[a-z0-9][a-z0-9._-]{0,63}$`）原样返回；否则 `ds-<hash8>`。
 * 空值也走 hash 化，避免把 `_` 之类与保留段混淆。
 *
 * @param {string} value - 调用方给的 dataset（可能是中文/大写/超长）。
 * @returns {string} 合法 dataset id。
 * @throws {HydroToolError} 非字符串（`INVALID_INPUT`）。
 */
export function normalizeDatasetId(value) {
  if (typeof value !== 'string') {
    throw invalidInput(`dataset 必须是字符串，收到 ${describe(value)}。`, { field: 'dataset' })
  }
  const trimmed = value.trim()
  if (DATASET_ID_PATTERN.test(trimmed)) return trimmed
  return `ds-${sha256Hex(trimmed).slice(0, 8)}`
}

/**
 * 由输入文件父目录名 + 指纹哈希派生 auto dataset id（specs/03 §2.2）。
 *
 * @param {string[]} parentNames - 输入文件的父目录 basename（可重复）。
 * @param {string} hash8 - 排序后指纹的 sha256 前 8 位。
 * @returns {string} `auto-<parent>-<hash8>`（单级，符合 dataset id 正则）。
 */
export function autoDatasetId(parentNames, hash8) {
  const unique = [...new Set((Array.isArray(parentNames) ? parentNames : []).map((name) => String(name)))]
  const base = unique.length === 1 ? unique[0] : unique.length === 0 ? 'adhoc' : 'mixed'
  const segment = sanitizeSegment(base) === '_' ? 'adhoc' : sanitizeSegment(base)
  const suffix = /^[0-9a-f]{8}$/.test(String(hash8)) ? String(hash8) : sha256Hex(String(hash8)).slice(0, 8)
  const id = `auto-${segment}-${suffix}`
  return id.length <= 64 ? id : `auto-${sha256Hex(id).slice(0, 8)}-${suffix}`
}

/* ------------------------------------------------------------------ *
 * 槽位解析
 * ------------------------------------------------------------------ */

/**
 * 把数据集/流域/类/种类/key 解析成产物槽位目录。
 *
 * 校验：`scope==='multi-basin'` 时 basin 必须是 `_multi`（反之亦然）；
 * 各段经 {@link sanitizeSegment} 处理，`..`、路径分隔符、控制字符一律拒绝。
 *
 * @param {ArtifactLocationInput} input - 数据集、流域、类、种类与 content-key。
 * @returns {ArtifactLocation} 槽位目录、artifactId 与规范化后的各段。
 * @throws {HydroToolError} 形状/一致性非法（`INVALID_INPUT`）。
 */
export function resolveArtifactDir(input) {
  if (typeof input !== 'object' || input === null) {
    throw invalidInput('resolveArtifactDir 需要对象参数。')
  }
  const config = /** @type {LayoutConfig} */ (input.config)
  const datasetSegments = datasetSegmentsOf(input.dataset)
  const basin = sanitizeSegment(requireText(input.basin, 'basin'))
  const className = sanitizeSegment(requireText(input.className, 'className'))
  const kind = sanitizeSegment(requireText(input.kind, 'kind'))
  const key8 = key8Of(input.contentKey)

  if (input.scope === 'multi-basin' && basin !== MULTI_BASIN) {
    throw invalidInput(
      `scope=multi-basin 时 basin 必须是 ${MULTI_BASIN}，收到 ${JSON.stringify(input.basin)}。`,
      { field: 'basin', scope: input.scope },
    )
  }
  if (input.scope === 'single-basin' && basin === MULTI_BASIN) {
    throw invalidInput(
      `scope=single-basin 时 basin 不能是 ${MULTI_BASIN}（跨流域产物请传 scope:'multi-basin'）。`,
      { field: 'basin', scope: input.scope },
    )
  }

  const segments = [...datasetSegments, basin, className, `${kind}-${key8}`]
  const artifactId = segments.join('/')
  return {
    dir: join(artifactRoot(config), ...segments),
    artifactId,
    dataset: datasetSegments.join('/'),
    basin,
    className,
    kind,
    key8,
    datasetSegments,
  }
}

/**
 * 拆分 artifactId 为各段。
 *
 * artifactId 是 meta 与工具输出中面向人的稳定标识；解析失败返回 `null` 而非抛错，
 * 便于 `list` 时跳过损坏目录。
 *
 * @param {string} id - 形如 `demo/001/plot/timeseries-a1b2c3d4`（或 `_adhoc/<hash8>/...`，5 段）。
 * @returns {ArtifactIdParts|null} 拆分结果；格式不符时返回 null。
 */
export function parseArtifactId(id) {
  if (typeof id !== 'string') return null
  const segments = id.split(/[\\/]/).filter((segment) => segment !== '')
  if (segments.length < 4 || segments.length > 5) return null

  const tail = segments[segments.length - 1]
  const classIndex = segments.length - 2
  const basinIndex = segments.length - 3
  const datasetSegments = segments.slice(0, basinIndex)
  if (datasetSegments.length === 0 || datasetSegments.length > 2) return null
  if (datasetSegments[0] === ADHOC_PREFIX && datasetSegments.length !== 2) return null

  const dash = tail.lastIndexOf('-')
  if (dash <= 0 || dash === tail.length - 1) return null
  const kind = tail.slice(0, dash)
  const key8 = tail.slice(dash + 1)
  if (!KEY8_PATTERN.test(key8)) return null
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(kind) || !/^[a-z0-9_][a-z0-9._-]*$/.test(segments[classIndex])) {
    return null
  }
  if (!/^[a-z0-9_][a-z0-9._-]*$/.test(segments[basinIndex])) return null
  for (const segment of datasetSegments) {
    if (!/^[a-z0-9_][a-z0-9._-]*$/.test(segment)) return null
  }

  return {
    dataset: datasetSegments.join('/'),
    basin: segments[basinIndex],
    className: segments[classIndex],
    kind,
    key8,
  }
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * dataset → 路径段数组（`_adhoc/<hash8>` 保留两级）。
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function datasetSegmentsOf(value) {
  const raw = requireText(value, 'dataset')
  const parts = raw.split('/').filter((part) => part !== '')
  if (parts.length === 1 && parts[0] !== ADHOC_PREFIX) return [requireSafeSegment(parts[0], 'dataset')]
  if (parts.length === 2 && parts[0] === ADHOC_PREFIX) {
    return [ADHOC_PREFIX, requireSafeSegment(parts[1], 'dataset')]
  }
  throw invalidInput(
    `dataset 只能是单段 id 或 ${ADHOC_PREFIX}/<hash8>，收到 ${JSON.stringify(value)}。`,
    { field: 'dataset' },
  )
}

/**
 * 段净化失败时给出带字段名的错误。
 *
 * @param {string} value
 * @param {string} field
 * @returns {string}
 */
function requireSafeSegment(value, field) {
  try {
    return sanitizeSegment(value)
  } catch (error) {
    throw invalidInput(`dataset 段非法：${(error instanceof Error ? error.message : String(error))}`, { field })
  }
}

/**
 * content-key → key8（`sha256:` 前缀可省；非 hex8 → INVALID_INPUT）。
 *
 * @param {unknown} contentKey
 * @returns {string}
 */
export function key8Of(contentKey) {
  const raw = requireText(contentKey, 'contentKey').replace(/^sha256:/i, '').toLowerCase()
  if (!KEY8_PATTERN.test(raw.slice(0, 8))) {
    throw invalidInput(
      `content-key 形状非法（需要 "sha256:<64 hex>" 或裸 hex）：${JSON.stringify(contentKey)}。`,
      { field: 'contentKey' },
    )
  }
  return raw.slice(0, 8)
}

/**
 * 路径语法检查：拒绝分隔符、控制字符与 `.` / `..`。
 *
 * @param {string} raw
 * @returns {void}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertNoPathSyntax(raw) {
  if (raw.includes('/') || raw.includes('\\') || raw.includes(sep)) {
    throw invalidInput(`路径段不得包含路径分隔符：${JSON.stringify(raw)}。`, { field: 'segment' })
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw invalidInput(`路径段不得包含控制字符：${JSON.stringify(raw)}。`, { field: 'segment' })
  }
  if (raw === '.' || raw === '..') {
    throw invalidInput(`路径段不得是 ${JSON.stringify(raw)}（路径穿越）。`, { field: 'segment' })
  }
}

/**
 * 取非空字符串。
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidInput(`${field} 必须是非空字符串，收到 ${describe(value)}。`, { field })
  }
  return value.trim()
}

/**
 * 构造字段级 `INVALID_INPUT`。
 *
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {HydroToolError}
 */
function invalidInput(message, details = {}) {
  return new HydroToolError(ERROR_CODES.INVALID_INPUT, message, {
    details: { ...details, hint: typeof details.hint === 'string' ? details.hint : '按参数说明修正后重试。' },
  })
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * @param {string} text
 * @returns {string} 十六进制 sha256。
 */
function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}
