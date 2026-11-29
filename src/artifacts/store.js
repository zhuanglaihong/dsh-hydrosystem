// @ts-check
/**
 * artifacts/store.js — 产物写入、复用查找与 meta 读写（PLAN §5.3 / §5.4）。
 *
 * 复用流程（必须严格按此顺序）：
 *   1. 计算 contentKey（keys.js）
 *   2. 目标槽位存在 且 meta.contentKey 一致 且 文件校验通过 → 命中，直接返回
 *   3. 未命中 → 写入 `<cacheRoot>/tmp/<uuid>/` → 校验 → 原子 rename 到目标槽位 → 写 meta.json
 *
 * 原子性：先写临时目录再 rename，杜绝半成品产物被后续复用。
 * 并发：同 key 并发时后到者 rename 失败（目标已存在）应转为复用先到者结果。
 *
 * @module dsh-hydrosystem/artifacts/store
 */

/**
 * 产物记录（meta.json，PLAN §5.4）。
 * @typedef {object} ArtifactMeta
 * @property {1} schemaVersion - meta 形状版本。
 * @property {string} artifactId - 稳定标识，如 `demo-selfmade/001/plot/timeseries-a1b2c3d4`。
 * @property {string} class - 产物类（plot / diagnose / convert）。
 * @property {string} kind - 产物种类（timeseries / metrics / series …）。
 * @property {string} dataset - 已登记的 dataset_id（adhoc 为 `_adhoc/<hash8>`）。
 * @property {string[]} basins - 涉及的全部流域 id；跨流域产物列出所有。
 * @property {'single-basin'|'multi-basin'} scope - 单流域还是跨流域聚合。
 * @property {string} createdAt - ISO 8601 时间（UTC，`Z` 结尾）。
 * @property {{ tool: string, pluginVersion: string }} producer - 生产者工具与插件版本。
 * @property {string} contentKey - `sha256:<hex>`，复用判定依据。
 * @property {Record<string, unknown>} params - 归一化后的参数快照。
 * @property {Array<{ path: string, column?: string, bytes: number, mtime?: string, sha256?: string }>} inputs - 输入指纹。
 * @property {{ hydroutils: string, python: string }} env - 环境版本快照。
 * @property {Array<{ name: string, bytes: number, sha256?: string }>} files - 槽位内的负载文件。
 * @property {number|null} ttlDays - 保留天数；null 表示永不自动删除。
 */

/**
 * `list` 动作返回的轻量摘要（不含 params/inputs 全量）。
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
 * 复用查找的输入。
 * @typedef {object} ReuseLookupInput
 * @property {LayoutConfigLike} config - 配置。
 * @property {ArtifactLocationLike} location - 目标槽位（layout.resolveArtifactDir 的结果）。
 * @property {string} contentKey - 期望的 content-key。
 * @property {boolean} [force] - true 时跳过命中，强制重建。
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
 * @property {string} dataRoot
 * @property {string} [cacheRoot]
 * @property {string} [stateRoot]
 */

/**
 * 提交产物的输入。
 * @typedef {object} CommitInput
 * @property {LayoutConfigLike} config - 配置（提供 dataRoot / cacheRoot）。
 * @property {ArtifactLocationLike} location - 目标槽位。
 * @property {ArtifactMeta} meta - 待写入的 meta（contentKey 必须与槽位一致）。
 * @property {string} stagingDir - 已写好负载文件的临时目录，将被原子 rename。
 */

/**
 * `list` 的筛选条件。
 * @typedef {object} ListFilter
 * @property {LayoutConfigLike} config - 配置。
 * @property {string} [dataset] - 只列该数据集。
 * @property {string} [basin] - 只列涉及该流域的产物（按 meta.basins 过滤）。
 * @property {string} [className] - 只列该产物类。
 * @property {string} [kind] - 只列该产物种类。
 * @property {number} [limit] - 返回条数上限，默认 20；按 createdAt 倒序。
 * @property {number} [olderThanDays] - 只列早于该天数的产物（清理用）。
 */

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
  throw new Error('not implemented: store/findReusable')
}

/**
 * 把 staging 目录提交为正式产物。
 *
 * 步骤：校验 staging 内容 → rename 到槽位（目标已存在则视为并发命中并回退）→
 * 写 meta.json → 返回 meta。跨设备 rename 失败时应回退为「复制 + 校验 + 删除 staging」。
 *
 * @param {CommitInput} input - 槽位、meta 与临时目录。
 * @returns {Promise<ArtifactMeta>} 落盘后的 meta（含实际 createdAt）。
 */
export async function commitArtifact(input) {
  throw new Error('not implemented: store/commitArtifact')
}

/**
 * 读取槽位的 meta.json。
 *
 * 文件缺失、JSON 非法、`schemaVersion` 不认识时返回 null（视为不可复用），
 * 不抛错——损坏产物应能被 `list`/`prune` 静静跳过。
 *
 * @param {string} dir - 槽位目录绝对路径。
 * @returns {Promise<ArtifactMeta|null>} meta；不可读时 null。
 */
export async function readMeta(dir) {
  throw new Error('not implemented: store/readMeta')
}

/**
 * 原子写入 meta.json（先写 `meta.json.tmp` 再 rename）。
 * @param {string} dir - 槽位目录绝对路径（必须已存在）。
 * @param {ArtifactMeta} meta - 完整 meta；由本函数补齐 schemaVersion。
 * @returns {Promise<void>}
 */
export async function writeMeta(dir, meta) {
  throw new Error('not implemented: store/writeMeta')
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
  throw new Error('not implemented: store/listArtifacts')
}