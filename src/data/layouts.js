// @ts-check
/**
 * data/layouts.js — 公开数据集在磁盘上的**目录骨架**（specs/11 R21 的数据源）。
 *
 * 为什么需要这张表：`hydrodataset` 的 reader 把 `uri` 当成"数据根"，再往下按固定
 * 相对路径找文件。用户手工下载官方发布包后，往往会点进数据集目录本身（例如
 * `~/data/CAMELS_US`）交给插件，而 reader 期望的是它的**上一级**（`~/data`）——
 * 于是上游拼成 `~/data/CAMELS_US/CAMELS_US/...` 找不到东西。
 *
 * 这类信息是确定性的，不该让 agent 反复试错猜（specs/11 R21）。
 *
 * 表里的每一条都必须来自真实上游源码（`~/.dsh/data/hydrosystem/venv/lib/python3.12/
 * site-packages/hydrodataset/<reader>.py`），不是猜的；没有把握的 reader 就不登记，
 * 探测时如实返回 `verified: false`。
 *
 * @module dsh-hydrosystem/data/layouts
 */

/**
 * reader → 该数据集在磁盘上的**顶层目录名**。
 *
 * 用途：用户把路径指到数据集目录本身时（`basename === 顶层目录名`），能判断出
 * 应该上溯一层。来自各 `camels_*.py` 里的相对路径常量。
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const PUBLIC_ROOT_DIRS = Object.freeze({
  camels_us: Object.freeze(['CAMELS_US']),
  camels_aus: Object.freeze(['CAMELS_AUS']),
  camels_br: Object.freeze(['CAMELS_BR']),
  camels_ch: Object.freeze(['CAMELS_CH']),
  camels_cl: Object.freeze(['CAMELS_CL']),
  camels_col: Object.freeze(['CAMELS_COL']),
  camels_de: Object.freeze(['CAMELS_DE']),
  camels_dk: Object.freeze(['CAMELS_DK']),
  camels_fi: Object.freeze(['CAMELS_FI']),
  camels_fr: Object.freeze(['CAMELS_FR']),
  camels_gb: Object.freeze(['CAMELS_GB']),
  camels_ind: Object.freeze(['CAMELS_IND']),
  camels_lux: Object.freeze(['CAMELS_LUX']),
  camels_nz: Object.freeze(['CAMELS_NZ']),
  camels_pe: Object.freeze(['CAMELS_PE']),
  camels_se: Object.freeze(['CAMELS_SE']),
  camelsh: Object.freeze(['CAMELSH']),
  camelsh_kr: Object.freeze(['CAMELS_SK']),
  caravan: Object.freeze(['CARAVAN']),
  hysets: Object.freeze(['HYSETS']),
  lamah_ce: Object.freeze(['LamaHCE']),
  lamah_ice: Object.freeze(['LamaH']),
})

/**
 * reader → 可以被"存在性检查"验证的完整相对后缀（用 `/` 分段）。
 *
 * 只登记核对过源码的 reader；其余读者探测时只能靠 `PUBLIC_ROOT_DIRS` 上溯，
 * 结果标 `verified: false`，并在 hint 里如实说明"没有校验布局"。
 *
 * 校验方式：`exists(join(uri, ...suffixParts))` 为真即认为 `uri` 选对了。
 *
 * @type {Readonly<Record<string, readonly (readonly string[])[]>>}
 */
export const CAMELS_CH_LAYOUT = Object.freeze(['CAMELS_CH', 'camels_ch', 'camels_ch'])

export const PUBLIC_SUFFIXES = Object.freeze({
  camels_us: Object.freeze([
    Object.freeze([
      'CAMELS_US',
      'basin_timeseries_v1p2_metForcing_obsFlow',
      'basin_dataset_public_v1p2',
      'usgs_streamflow',
    ]),
  ]),
  camels_ch: Object.freeze([Object.freeze([...CAMELS_CH_LAYOUT, 'static_attributes', 'CAMELS_CH_glacier_attributes.csv'])]),
  caravan: Object.freeze([Object.freeze(['CARAVAN', 'Caravan', 'Caravan'])]),
  hysets: Object.freeze([Object.freeze(['HYSETS', 'HYSETS_watershed_properties.txt'])]),
  lamah_ce: Object.freeze([
    Object.freeze(['LamaHCE', 'A_basins_total_upstrm', '2_timeseries', 'daily']),
  ]),
  lamah_ice: Object.freeze([
    Object.freeze(['LamaH', 'A_basins_total_upstrm', '2_timeseries', 'daily']),
  ]),
})

/**
 * 自查用：`PUBLIC_ROOT_DIRS` 里登记过的 reader 才能做上溯判断。
 *
 * @param {string} reader
 * @returns {readonly string[]}
 */
export function rootDirsFor(reader) {
  const value = PUBLIC_ROOT_DIRS[reader]
  return Array.isArray(value) ? value : []
}

/**
 * @param {string} reader
 * @returns {readonly (readonly string[])[]}
 */
export function suffixesFor(reader) {
  const value = PUBLIC_SUFFIXES[reader]
  return Array.isArray(value) ? value : []
}

/**
 * 这个 reader 是否**能**验证布局（决定 `layoutVerified` 是 `true` 还是"不知道"）。
 *
 * @param {string} reader
 * @returns {boolean}
 */
export function canVerifyLayout(reader) {
  return suffixesFor(reader).length > 0
}

/**
 * Published period and step of the US daily release identified by the CAMELS-US layout.
 * @param {Record<string, unknown>} record
 * @returns {{timeUnits: string[]|null, timeRange: [string, string]|null}}
 */
export function datasetTimeMetadata(record) {
  const camelsUs = record.reader === 'camels_us' && record.layoutVerified === true
  const range = record.timeRange
  const units = Array.isArray(record.timeUnits) ? record.timeUnits.map(String) : []
  return {
    timeUnits: units.length ? units : camelsUs ? ['1D'] : null,
    timeRange: Array.isArray(range) && range.length === 2 &&
      typeof range[0] === 'string' && range[0] && typeof range[1] === 'string' && range[1]
      ? [range[0], range[1]] : camelsUs ? ['1980-01-01', '2014-12-31'] : null,
  }
}
