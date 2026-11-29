// @ts-check
/**
 * artifacts/keys.js — content-key 计算与参数归一化（PLAN §5.3）。
 *
 * content-key 是产物复用的唯一依据：
 *
 *   contentKey = sha256( toolName + toolVersion + normalizedParams
 *                        + sorted(inputFingerprints) + envFingerprint )
 *
 * 三条影响正确性的规则：
 *   1. `normalizeParams` 必须**剔除**不影响结果的字段（`reuse` / `force`，
 *      以及按类决定是否计入的表现性字段如 `title`、`dpi`），否则同样输入算不出同样 key。
 *   2. `inputFingerprints` 必须**排序后**参与哈希，参数顺序变化不能改变 key。
 *   3. `envFingerprint` 含 hydroutils / 插件 / Python 版本 —— 依赖升级后旧产物自动失效。
 *
 * @module dsh-hydrosystem/artifacts/keys
 */

/**
 * 输入文件指纹。
 * @typedef {object} InputFingerprint
 * @property {string} path - 绝对路径（参与哈希，便于区分同名不同源文件）。
 * @property {string} [column] - 只用了某一列时记录列名。
 * @property {number} bytes - 文件字节数。
 * @property {string} [mtime] - ISO 时间；`mtime-size` 策略下参与哈希。
 * @property {string} [sha256] - 内容哈希；`sha256` 策略下参与哈希。
 */

/**
 * 环境指纹：依赖一变，旧产物即失效。
 * @typedef {object} EnvFingerprint
 * @property {string} hydroutils - hydroutils 版本，如 `0.2.0`。
 * @property {string} plugin - 插件自身版本，如 `0.1.0`。
 * @property {string} python - 解释器版本，如 `3.12.14`。
 */

/**
 * 计算 content-key 的全部输入。
 * @typedef {object} ContentKeyInput
 * @property {string} toolName - 工具名，如 `hydro_plot`；诊断与绘图必须区分。
 * @property {string} toolVersion - 工具的语义版本或形状版本。
 * @property {string} kind - 产物种类（timeseries / metrics / series…）。
 * @property {Record<string, unknown>} params - 已归一化的参数（见 normalizeParams）。
 * @property {InputFingerprint[]} inputs - 输入文件指纹，顺序无关。
 * @property {EnvFingerprint} env - 环境指纹。
 */

/**
 * 计算 content-key。
 *
 * 返回形状固定为 `sha256:<64 hex>`；目录名只取前 8 位（`key8`），
 * 完整值写入 meta.json 供校验，避免短哈希碰撞导致静默复用错误产物。
 *
 * @param {ContentKeyInput} input - 工具名、参数、输入指纹与环境指纹。
 * @returns {string} `sha256:<hex>` 形式的键值；对相同语义输入必须完全一致。
 */
export function computeContentKey(input) {
  throw new Error('not implemented: keys/computeContentKey')
}

/**
 * 归一化参数，使语义相同的调用得到相同的对象。
 *
 * 归一化动作：剔除控制字段、按类裁剪表现性字段、键名排序、`undefined` 视为缺省、
 * 数值统一为有限数（`NaN` → 抛 INVALID_INPUT）、数组保序、对象深度排序。
 *
 * @param {Record<string, unknown>} params - 工具层传入的原始参数。
 * @param {string} kind - 产物种类；不同类保留的表现性字段不同。
 * @returns {Record<string, unknown>} 可稳定序列化的新对象（不修改入参）。
 */
export function normalizeParams(params, kind) {
  throw new Error('not implemented: keys/normalizeParams')
}

/**
 * 计算单个输入文件的指纹。
 *
 * `mtime-size` 只读 stat，快；`sha256` 读全文，严格但大文件慢（PLAN §10 已知风险）。
 * 文件不存在或不可读时抛 INVALID_INPUT（由上层补路径信息）。
 *
 * @param {string} path - 输入文件绝对路径。
 * @param {'mtime-size'|'sha256'} hashStrategy - 指纹严格程度。
 * @returns {Promise<InputFingerprint>} 含 bytes 与所用策略对应的字段。
 */
export async function fingerprintFile(path, hashStrategy) {
  throw new Error('not implemented: keys/fingerprintFile')
}