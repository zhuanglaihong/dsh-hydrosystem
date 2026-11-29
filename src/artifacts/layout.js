// @ts-check
/**
 * artifacts/layout.js — 产物库的路径布局与 artifactId 解析（PLAN §5.2）。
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
 * artifacts/_adhoc/<sourceHash8>/       未命名数据集：占 dataset 段的两级
 * ```
 *
 * 与 PLAN §5.2 示意图的差异（有意为之，已在交接中说明）：§5.2 把 diagnose/convert
 * 画成单文件（`metrics-<key8>.json`、`<key8>.csv`），而 §5.3 的原子性要求是
 * 「先写临时目录 → 原子 rename 到目标目录 → 写 meta.json」。统一成目录槽位后，
 * 三类产物的写入 / 复用校验 / 清理逻辑完全一致，且 meta 不会散落在目录里。
 * 若要回到单文件形态，只需改本文件与 store.js。
 *
 * @module dsh-hydrosystem/artifacts/layout
 */

/**
 * 布局计算只依赖 dataRoot（其余字段为兼容整体配置而放宽）。
 * @typedef {object} LayoutConfig
 * @property {string} dataRoot - 产物库根 `$DSH_HOME/data/hydrosystem`。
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
 * @property {string} artifactId - 相对 artifacts/ 的稳定 id，如 `demo-selfmade/001/plot/timeseries-a1b2c3d4`。
 * @property {string} dataset - 规范化后的 dataset 段。
 * @property {string} basin - `_multi` 或具体流域 id。
 * @property {string} className - 产物类。
 * @property {string} kind - 产物种类。
 * @property {string} key8 - content-key 前 8 位，用于人眼识别与目录名。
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

/**
 * 产物库根目录。
 *
 * 布局策略全部集中在本模块：其它模块一律不得自己拼 `dataRoot + '/artifacts'`。
 *
 * @param {LayoutConfig} config - 已规范化配置。
 * @returns {string} `<dataRoot>/artifacts` 的绝对路径。
 */
export function artifactRoot(config) {
  throw new Error('not implemented: layout/artifactRoot')
}

/**
 * 把数据集/流域/类/种类/key 解析成产物槽位目录。
 *
 * 校验：`scope==='multi-basin'` 时 basin 必须是 `_multi`（反之亦然）；
 * 各段经 {@link sanitizeSegment} 处理，`..`、路径分隔符、控制字符一律拒绝。
 *
 * @param {ArtifactLocationInput} input - 数据集、流域、类、种类与 content-key。
 * @returns {ArtifactLocation} 槽位目录、artifactId 与规范化后的各段。
 */
export function resolveArtifactDir(input) {
  throw new Error('not implemented: layout/resolveArtifactDir')
}

/**
 * 拆分 artifactId 为各段。
 *
 * artifactId 是 meta 与工具输出中面向人的稳定标识；解析失败返回 `null` 而非抛错，
 * 便于 `list` 时跳过损坏目录。
 *
 * @param {string} id - 形如 `demo-selfmade/001/plot/timeseries-a1b2c3d4`。
 * @returns {ArtifactIdParts|null} 拆分结果；格式不符时返回 null。
 */
export function parseArtifactId(id) {
  throw new Error('not implemented: layout/parseArtifactId')
}

/**
 * 把任意用户输入变成安全的单级路径段。
 *
 * 规则：转小写、非 `[a-z0-9._-]` 一律替换为 `-`、折叠连续 `-`、
 * 去掉首尾 `-` 与 `.`、超长截断并接 8 位哈希后缀；空值返回 `_`。
 * 中文与空格不会报错，而是被规范化或哈希化（PLAN §5.9 的 id 规则同源）。
 *
 * @param {string} value - 原始片段（dataset id、basin id、kind 等）。
 * @returns {string} 可直接作为单级目录名的字符串。
 */
export function sanitizeSegment(value) {
  throw new Error('not implemented: layout/sanitizeSegment')
}