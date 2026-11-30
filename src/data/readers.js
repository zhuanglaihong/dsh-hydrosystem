// @ts-check
/**
 * data/readers.js — reader 别名 → `kind` 的**唯一来源**（specs/11 §2.4a）。
 *
 * 为什么需要这张表：`kind` 不是用户输入，而是由 `reader` 派生（用户填
 * `kind:"selfmade"` 却填 `reader:"grdc"` 就自相矛盾，而 `reader` 已经决定了
 * 全部行为）。表放在这里、文档与工具描述都引用它，避免两处写死漂移。
 *
 * **两份表必须分开**（rev3，来自 0.3.0 wheel 源码核对）：
 * - 公开数据集：`hydrodataset.configs.data_resolver.READER_ALIASES` → **27 条**
 * - 自制/外部：`hydrodatasource.configs.data_resolver._HDS_READER_ALIASES` → **11 条**
 *
 * 上游 `hydrodatasource` 里也有一个 `READER_ALIASES`，但它是两者**合并后的 38 条**；
 * 用它判断"是不是公开数据集"会把 `grdc`/`selfmade`/`station` 误判成公开数据集。
 *
 * @module dsh-hydrosystem/data/readers
 */

/**
 * `hydrodataset` 的 27 个公开数据集别名（0.3.0 `_DEFAULT_REGISTRY` 的活条目）。
 * 注释里的 camels_deby / camels_es / mopex / hype 等在上游已被注释掉，不算。
 * @type {readonly string[]}
 */
export const PUBLIC_READERS = Object.freeze([
  // CAMELS 系列（16）
  'camels_us',
  'camels_aus',
  'camels_br',
  'camels_ch',
  'camels_cl',
  'camels_col',
  'camels_de',
  'camels_dk',
  'camels_fi',
  'camels_pe',
  'camels_fr',
  'camels_gb',
  'camels_ind',
  'camels_lux',
  'camels_nz',
  'camels_se',
  // CAMELSH 系列（2）
  'camelsh',
  'camelsh_kr',
  // Caravan 系列（3）
  'caravan',
  'caravan_dk',
  'grdc_caravan',
  // LamaH 系列（2）
  'lamah_ce',
  'lamah_ice',
  // 其他（4）
  'hysets',
  'bull',
  'estreams',
  'simbi',
])

/**
 * `hydrodatasource` 的 11 个别名（自制 / 长序列 / 测站 / 场次洪水 / 预报）。
 * @type {readonly string[]}
 */
export const SELFMADE_READERS = Object.freeze([
  'selfmade',
  'longterm',
  'forecast',
  'station',
  'tghydro',
  'gages',
  'grdc',
  'rainfall',
  'crd',
  'rsvrinflow',
  'floodevent',
])

/**
 * `kind` 取值。`public` 之外的都来自 `hydrodatasource`。
 * @typedef {'public'|'selfmade'|'station'|'event'|'forecast'|'other'} DatasetKind
 */

/**
 * reader → kind（specs/11 §2.4a 的表，逐项一致）。
 * @type {Readonly<Record<string, DatasetKind>>}
 */
export const READER_KIND = Object.freeze({
  // hydrodatasource：自制 / 长序列，走 SelfMadeHydroDataset 家族
  selfmade: 'selfmade',
  longterm: 'selfmade',
  // 测站类（维度名是 station，不是 basin）
  station: 'station',
  grdc: 'station',
  gages: 'station',
  tghydro: 'station',
  crd: 'station',
  // 场次洪水
  floodevent: 'event',
  // 预报
  forecast: 'forecast',
  // 读法与上面都不同：先允许登记，不保证 catalog/series 全支持
  rainfall: 'other',
  rsvrinflow: 'other',
})

/** 全部合法 kind（供 output schema 枚举与过滤参数复用）。 @type {readonly DatasetKind[]} */
export const DATASET_KINDS = Object.freeze(['public', 'selfmade', 'station', 'event', 'forecast', 'other'])

/** 全部合法 reader 别名（公开 + 自制），按字母序便于错误信息阅读。 */
export const ALL_READERS = Object.freeze([...PUBLIC_READERS, ...SELFMADE_READERS].sort())

/**
 * 判断 reader 别名是否属于 `hydrodataset` 的公开数据集。
 * @param {unknown} reader
 * @returns {boolean}
 */
export function isPublicReader(reader) {
  return typeof reader === 'string' && PUBLIC_READERS.includes(reader)
}

/**
 * 判断 reader 别名是否被插件识别（公开或自制）。
 * @param {unknown} reader
 * @returns {boolean}
 */
export function isKnownReader(reader) {
  return typeof reader === 'string' && (PUBLIC_READERS.includes(reader) || SELFMADE_READERS.includes(reader))
}

/**
 * reader → kind。未识别的 reader → `null`（调用方负责报错，不要静默兜底成 `other`）。
 * @param {unknown} reader
 * @returns {DatasetKind|null}
 */
export function kindForReader(reader) {
  if (typeof reader !== 'string') return null
  if (PUBLIC_READERS.includes(reader)) return 'public'
  return READER_KIND[reader] ?? null
}

/**
 * 需要 `timeUnit` 的 reader（这些 reader 构造时必须给 `time_unit`）。
 *
 * 判定依据（0.3.0 源码）：`SelfMadeHydroDataset(uri, time_unit)` 的 `time_unit`
 * 是必需语义；`floodevent` 的 `read_ts_xrdataset_augmented(..., time_unit="3h")`
 * 也有默认值但数据目录按步长分目录，登记时必须明确。
 *
 * 反例：`station`/`grdc`/`gages`/`forecast` 等不按步长分目录，不需要。
 * @type {readonly string[]}
 */
export const READERS_REQUIRING_TIME_UNIT = Object.freeze(['selfmade', 'longterm', 'floodevent'])

/**
 * 合法时间步长（与上游 `time_unit` 允许值逐项一致）。
 * @type {readonly string[]}
 */
export const TIME_UNITS = Object.freeze(['1h', '3h', '1D', '8D', '1M'])

/**
 * 时间步长 → 径流单位（上游 `SelfMadeHydroDataset.streamflow_unit` 的映射）。
 * @type {Readonly<Record<string, string>>}
 */
export const STREAMFLOW_UNIT_BY_TIME_UNIT = Object.freeze({
  '1h': 'mm/h',
  '3h': 'mm/3h',
  '1D': 'mm/d',
  '8D': 'mm/8d',
  '1M': 'mm/M',
})