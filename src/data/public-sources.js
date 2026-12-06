// @ts-check
/**
 * 公开数据集的**真实发行来源**（P8-2 `hydro_dataset {action:"download"}` 的数据表）。
 *
 * 为什么要自己维护这张表：上游 `hydrodataset` 只有 5 个类实现 `download_data_source`，
 * 其中 `camels.py:288` 明写「Now we only support CAMELS-US's downloading」；其余数据集
 * 上游只给论文 DOI 或人工下载页。插件要把「点一下就能下」做全，只能自己按各平台的
 * 公开 API 解析文件清单——本文件就是那份清单的唯一出处（体积见 `client.js` 里的
 * `PUBLIC_SIZES`，两者来源相同：`scripts/probe-dataset-sizes.mjs` 实测）。
 *
 * 约定：`kind` 决定 Python 侧用哪个解析器（`python/public_download.py` 的
 * `RESOLVERS`），新增一个 kind 必须两边一起加，否则下载会报 `INVALID_INPUT`。
 *
 * @module data/public-sources
 */

/**
 * @typedef {object} PublicSource
 * @property {'zenodo'|'figshare'|'dataverse'|'osf'|'hydroshare'|'direct'|'none'} kind
 * @property {string} [ref] zenodo record id / figshare article id / dataverse persistentId
 * @property {string} [host] dataverse 主机名
 * @property {string} [url] `direct` 的下载地址
 * @property {string[]} [files] OSF 的 file id 列表
 * @property {string} [home] 发布页（`none` 时这是唯一去处）
 * @property {string} [why] 不能自动下载的原因（仅 `none`）
 */

/** @type {Readonly<Record<string, PublicSource>>} */
export const PUBLIC_SOURCES = Object.freeze({
  camels_us: { kind: 'zenodo', ref: '15529996' },
  camels_aus: { kind: 'zenodo', ref: '14289037' },
  camels_br: { kind: 'zenodo', ref: '15025488' },
  camels_ch: { kind: 'zenodo', ref: '15025258' },
  camels_de: { kind: 'zenodo', ref: '16755906' },
  camels_dk: { kind: 'dataverse', host: 'dataverse.geus.dk', ref: 'doi:10.22008/FK2/AZXSYP' },
  camels_fi: { kind: 'zenodo', ref: '16257216' },
  camels_ind: { kind: 'zenodo', ref: '14999580' },
  camels_lux: { kind: 'zenodo', ref: '14910359' },
  camels_nz: { kind: 'figshare', ref: '28827644' },
  camels_pe: { kind: 'zenodo', ref: '21195425' },
  camels_gb: {
    kind: 'direct',
    url: 'https://data-package.ceh.ac.uk/data/8344e4f3-d2ea-44f5-8afa-86d2987543a9.zip',
    home: 'https://catalogue.ceh.ac.uk/documents/8344e4f3-d2ea-44f5-8afa-86d2987543a9',
  },
  camelsh: { kind: 'zenodo', ref: '16729675' },
  camelsh_kr: { kind: 'zenodo', ref: '14713275' },
  caravan: { kind: 'zenodo', ref: '7944025' },
  caravan_dk: { kind: 'zenodo', ref: '15200118' },
  grdc_caravan: { kind: 'zenodo', ref: '15349031' },
  lamah_ce: { kind: 'zenodo', ref: '5153305' },
  lamah_ice: { kind: 'hydroshare', ref: '86117a5f36cc4b7c90a5d54e18161c91' },
  hysets: {
    kind: 'osf',
    files: ['p8unw', 'us795', 'fdnc8', '4vt2s', '4jgpt', 'sc4ge', '46wa7', 'q8za6'],
  },
  bull: { kind: 'zenodo', ref: '10629809' },
  estreams: { kind: 'zenodo', ref: '13961394' },
  simbi: { kind: 'dataverse', host: 'dataverse.ird.fr', ref: 'doi:10.23708/02POK6' },

  // 以下三个没有可解析的文件清单，只能给发布页——不要假装能下。
  camels_cl: {
    kind: 'none',
    home: 'https://doi.org/10.5194/hess-22-5817-2018',
    why: '上游只提供论文，没有公开的文件清单或 API。',
  },
  camels_fr: {
    kind: 'none',
    home: 'https://doi.org/10.5194/essd-2024-415',
    why: '上游只提供论文，数据需向作者申请。',
  },
  camels_se: {
    kind: 'none',
    home: 'https://snd.se/en/catalogue/dataset/2023-173',
    why: 'SND 只提供网页下载，没有机器可读的文件清单。',
  },
  camels_col: {
    kind: 'none',
    home: 'https://zenodo.org/records/15554735',
    why: 'Zenodo 记录已发布但文件清单为空（作者尚未上传）。',
  },
})

/**
 * 实测体积（字节）。来源与 `client.js` 的 `PUBLIC_SIZES` 相同：`scripts/probe-dataset-sizes.mjs`
 * 逐个查各平台 API 得到（2026-12-06）。**没有出处的绝不填**——查不到就是 `undefined`，
 * 界面显示「以下载时为准」，不要编一个数字骗人。
 *
 * @type {Readonly<Record<string, number>>}
 */
export const PUBLIC_SIZE_BYTES = Object.freeze({
  camels_us: 14_565_262_987,
  camels_aus: 2_126_975_731,
  camels_br: 1_412_758_205,
  camels_ch: 793_112_473,
  camels_de: 2_223_097_922,
  camels_dk: 1_546_393_382,
  camels_fi: 382_293_821,
  camels_ind: 529_439_635,
  camels_lux: 1_418_404_208,
  camels_nz: 5_177_041_424,
  camels_pe: 122_152_289,
  camelsh: 4_176_462_827,
  caravan: 12_515_557_400,
  caravan_dk: 521_600_377,
  grdc_caravan: 16_418_477_976,
  lamah_ce: 16_322_360_486,
  lamah_ice: 9_985_793_151,
  hysets: 24_452_493_309,
  bull: 2_228_193_887,
  estreams: 11_507_767_716,
  simbi: 132_031_377,
})

/** 体积是近似值时（只对 lamah_ice 成立：HydroShare 页面只标 9.3 GB）。 */
export const PUBLIC_SIZE_APPROX = Object.freeze({ lamah_ice: true })

/** 上游 27 个公开别名里，能由插件自动下载的那些。 */
export const DOWNLOADABLE_IDS = Object.freeze(
  Object.keys(PUBLIC_SOURCES).filter((id) => PUBLIC_SOURCES[id].kind !== 'none'),
)

/**
 * 取某公开数据集的下载来源。非公开 id 返回 `undefined`。
 *
 * @param {string} id
 * @returns {PublicSource|undefined}
 */
export function sourceOf(id) {
  return Object.prototype.hasOwnProperty.call(PUBLIC_SOURCES, id) ? PUBLIC_SOURCES[id] : undefined
}

/**
 * 这个 id 能不能自动下载；不能时给出面向用户的理由与去处。
 *
 * @param {string} id
 * @returns {{downloadable: boolean, kind: string, why: string|null, home: string|null}}
 */
export function downloadability(id) {
  const source = sourceOf(id)
  if (source === undefined) {
    return { downloadable: false, kind: 'unknown', why: `未知数据集 ${id}。`, home: null }
  }
  if (source.kind === 'none') {
    return {
      downloadable: false,
      kind: 'none',
      why: source.why ?? '没有机器可读的文件清单。',
      home: source.home ?? null,
    }
  }
  return { downloadable: true, kind: source.kind, why: null, home: source.home ?? null }
}