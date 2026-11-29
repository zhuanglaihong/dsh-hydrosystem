// @ts-check
/**
 * datasets/registry.js — 数据集注册表（PLAN §5.9）。
 *
 * 产物按 `dataset` 组织，所以 dataset 必须是一等公民而不是临时字符串：
 * 它决定产物库第一级目录名，并被 `hydro_workspace(list/datasets)` 用来筛选。
 *
 * 位置：`<dataRoot>/datasets/<dataset_id>/dataset.json`
 *
 * **三种数据集类型**
 *
 * | 类型 | 来源 | 何时出现 |
 * |---|---|---|
 * | `managed`  | 数据构建包注册（未来的 hydrodataset/hydrodatasource） | P8+ |
 * | `declared` | 调用时显式传 `dataset: "campos"`，注册表无记录则自动登记 | P3 |
 * | `auto`     | 未传 dataset，由输入文件父目录名 + hash 派生（`auto:<name>-<hash8>`） | P3 |
 *
 * **解析顺序（resolveDataset 必须严格按此实现）**
 *
 * ```
 * 1. 显式 dataset → 查注册表
 *    ├─ 命中且 type=managed → 使用，并校验 fingerprint（变化则 warning，不阻塞）
 *    └─ 未命中 → 登记为 declared（不阻塞调用）
 * 2. 未传 dataset → 从输入文件派生 auto 标识并登记
 * 3. 所有路径最终返回已登记的 dataset_id，保证目录名稳定可读
 * ```
 *
 * id 规则：`^[a-z0-9][a-z0-9._-]{0,63}$`；中文/空格等一律规范化或 hash 化。
 * 注册表被删除时产物仍可读（目录自解释），只是失去元数据——这是有意的解耦。
 *
 * 本模块是**未来数据构建包的接入点**：数据包只需调用 registerDataset()。
 *
 * @module dsh-hydrosystem/datasets/registry
 */

/**
 * 合法的 dataset id。
 *
 * 约束：小写字母或数字开头，总长 ≤ 64，只允许小写字母、数字、点、下划线、连字符。
 * 用连字符/hash 承载可读性，不用中文或空格做目录名。
 * @type {RegExp}
 */
export const DATASET_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/**
 * 数据集类型（见文件头表格）。
 * @typedef {'managed'|'declared'|'auto'} DatasetType
 */

/**
 * 数据来源描述。
 * @typedef {object} DatasetSource
 * @property {string} kind - 来源类型，如 `'local-files'`。
 * @property {string} [root] - 来源根目录的绝对路径。
 * @property {string} [layout] - 目录排布约定，如 `'selfmade'`。
 */

/**
 * 变量描述。
 * @typedef {object} DatasetVariable
 * @property {string} name - 列名，如 `q`。
 * @property {string} [unit] - 量纲，如 `mm/d`。
 * @property {string} [role] - 语义角色，如 `'streamflow'` / `'precipitation'`。
 */

/**
 * 数据集记录（dataset.json）。
 * @typedef {object} DatasetMeta
 * @property {1} schemaVersion - 形状版本。
 * @property {string} id - 已规范化的 dataset_id（符合 {@link DATASET_ID_PATTERN}）。
 * @property {string} title - 人类可读标题。
 * @property {DatasetType} type - managed / declared / auto。
 * @property {DatasetSource} source - 来源描述。
 * @property {string} createdAt - 登记时间（ISO 8601，UTC）。
 * @property {string} updatedAt - 最近更新时间。
 * @property {string[]} basins - 流域 id 列表。
 * @property {DatasetVariable[]} variables - 变量列表。
 * @property {{ start: string, end: string }} [timeRange] - 时间覆盖范围。
 * @property {string} [fingerprint] - 数据集内容指纹 `sha256:…`；变化即提示重建产物。
 * @property {{ package: string, version: string }} [producer] - managed 数据集的生产者包。
 */

/**
 * 引用数据集的两种写法：裸 id 或对象形式。
 * @typedef {string | { id: string }} DatasetRef
 */

/**
 * resolveDataset 的输入。
 * @typedef {object} ResolveDatasetInput
 * @property {LayoutConfigLike} config - 配置（dataRoot）。
 * @property {string} [dataset] - 调用方显式传入的 dataset。
 * @property {string[]} [inputPaths] - 输入文件路径，未显式传 dataset 时用于派生 auto 标识。
 * @property {DatasetType} [registerAs] - 显式登记时的类型，默认 declared。
 */

/**
 * 配置的最小形状。
 * @typedef {object} LayoutConfigLike
 * @property {string} dataRoot
 */

/**
 * registerDataset 的输入（数据构建包的唯一接入点）。
 * @typedef {object} RegisterDatasetInput
 * @property {LayoutConfigLike} config - 配置。
 * @property {string} id - 期望的 id；非法时由 normalizeDatasetId 规范化。
 * @property {string} [title] - 人类可读标题。
 * @property {DatasetType} [type] - 默认 managed（供数据包使用）。
 * @property {DatasetSource} source - 来源描述。
 * @property {string[]} [basins] - 流域列表。
 * @property {DatasetVariable[]} [variables] - 变量列表。
 * @property {{ start: string, end: string }} [timeRange] - 时间范围。
 * @property {string} [fingerprint] - 内容指纹。
 * @property {{ package: string, version: string }} [producer] - 生产者包与版本。
 */

/**
 * listDatasets 的筛选条件。
 * @typedef {object} DatasetFilter
 * @property {LayoutConfigLike} config - 配置。
 * @property {DatasetType} [type] - 只列该类型。
 * @property {string} [basin] - 只列包含该流域的数据集。
 * @property {number} [limit] - 条数上限，默认 50。
 */

/**
 * 把任意字符串规范化成合法 dataset id。
 *
 * 规则：转小写 → 非 `[a-z0-9._-]` 替换为 `-` → 折叠连续 `-` → 去首尾 `-`/`.` →
 * 超长截断并接 8 位哈希 → 仍非法（如空串、以数字开头的中文串被清空）则 hash 化。
 *
 * @param {string} raw - 用户输入的原始 dataset 名，如 `'Demo Selfmade'`。
 * @returns {string|null} 合法 id；完全无法规范化时返回 null（上层转 INVALID_INPUT）。
 */
export function normalizeDatasetId(raw) {
  throw new Error('not implemented: registry/normalizeDatasetId')
}

/**
 * 解析数据集引用，按 PLAN §5.9 的顺序产出「已登记的」dataset_id。
 *
 * 显式传入 → 查注册表（managed 校验 fingerprint，变化只警告）；未命中则登记为
 * declared。未传入 → 从 inputPaths 派生 `auto:<name>-<hash8>` 形态并登记。
 * 任何分支都返回已登记的 id，保证产物目录名稳定可读。
 *
 * @param {ResolveDatasetInput} input - 显式 dataset 或输入文件路径。
 * @returns {Promise<DatasetMeta>} 已登记的数据集记录（含规范化后的 id）。
 */
export async function resolveDataset(input) {
  throw new Error('not implemented: registry/resolveDataset')
}

/**
 * 登记数据集（数据构建包的接入点）。
 *
 * 幂等：已存在且内容一致则只刷新 updatedAt；内容不同则按 `type` 决定覆盖策略
 * （managed 可覆盖 declared/auto，反之不覆盖）。
 *
 * @param {RegisterDatasetInput} input - id、来源、流域、变量、时间范围与指纹。
 * @returns {Promise<DatasetMeta>} 落盘后的记录。
 */
export async function registerDataset(input) {
  throw new Error('not implemented: registry/registerDataset')
}

/**
 * 读取并校验一个已登记的数据集。
 *
 * 未登记、id 非法、dataset.json 损坏都应抛 INVALID_INPUT（附带可用数据集列表），
 * 因为调用方已经明确引用了某个数据集，静默降级会写错目录。
 *
 * @param {DatasetRef} input - 裸 id 或 `{ id }`。
 * @returns {Promise<DatasetMeta>} 校验通过的记录。
 */
export async function assertDataset(input) {
  throw new Error('not implemented: registry/assertDataset')
}

/**
 * 列出数据集（供 `hydro_workspace({ action: 'datasets' })` 使用）。
 *
 * P1–P4 不实现该动作，P8 随数据包一起落地；实现时按 updatedAt 倒序返回。
 *
 * @param {DatasetFilter} filter - 类型/流域/条数筛选。
 * @returns {Promise<DatasetMeta[]>} 数据集记录列表；注册表目录不存在时返回空数组。
 */
export async function listDatasets(filter) {
  throw new Error('not implemented: registry/listDatasets')
}