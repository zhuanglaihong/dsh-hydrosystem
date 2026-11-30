// @ts-check
/**
 * data/series-resolver.js — DataSpec 第三形态 `{dataset, basinId, variable, timeRange?}` 的物化。
 *
 * 为什么是「物化成 CSV」而不是让四个工具直接读 .nc：
 *   - `hydro_inspect` / `hydro_diagnose` / `hydro_plot` / `hydro_convert` 的 Python 侧
 *     只认 `.csv/.json/.npz`（`inspect.logic.js` 的 `SUPPORTED_EXTENSIONS`）；
 *   - 让它们认识 NetCDF 要同时改四个脚本、四份错误分类、四组测试，收益是零——
 *     物化出来的 CSV 就是它们本来就在读的东西。
 *
 * 物化文件位置：`<cacheRoot>/series/<key16>.csv`（+ 同名 `.json` 记录单位与统计）。
 * 放在 cache 而不是产物库：它是**中间表示**，不是给人看的产物；删了能重算。
 *
 * @module dsh-hydrosystem/data/series-resolver
 */

import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { readDatasetRecord } from './registry.js'

/** DataSpec 第三形态允许出现的字段。 */
export const DATASET_SPEC_KEYS = Object.freeze([
  'dataset',
  'basinId',
  'variable',
  'timeRange',
  'unit',
])

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/

/**
 * 判断一个 DataSpec 是不是第三形态。
 *
 * @param {unknown} spec
 * @returns {boolean}
 */
export function isDatasetSpec(spec) {
  return spec !== null && typeof spec === 'object' && !Array.isArray(spec)
    && /** @type {any} */ (spec).dataset !== undefined
    && /** @type {any} */ (spec).dataset !== null
}

/**
 * 从一组（已准备好的）DataSpec 里推出共同的 dataset 名。
 *
 * 用途：数据集形态喂进 `hydro_plot` / `hydro_convert` 时，产物应该落在
 * `artifacts/<dataset>/...` 下，而不是退化成 `auto-<父目录>-<hash8>`（那样
 * 每换一个 basin 就会开一个新目录，用户找不到自己的产物）。
 *
 * 只有**所有**带 `dataset` 的条目都指向同一个数据集时才返回它；混用多个
 * 数据集或一个都没给时返回 `undefined`，把决定权交回显式 `dataset` 参数。
 *
 * @param {unknown} specs 单个或数组的 DataSpec（允许混入非对象元素）。
 * @returns {string|undefined}
 */
export function sharedDatasetName(specs) {
  const list = Array.isArray(specs) ? specs : [specs]
  /** @type {Set<string>} */
  const names = new Set()
  for (const item of list) {
    if (!isDatasetSpec(item)) continue
    const name = /** @type {any} */ (item).dataset
    if (typeof name === 'string' && name !== '') names.add(name)
  }
  if (names.size !== 1) return undefined
  return [...names][0]
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {string} field
 * @param {string} message
 * @param {string} [hint]
 * @returns {never}
 */
function invalid(field, message, hint) {
  throw new HydroToolError(ERROR_CODES.INVALID_INPUT, message, {
    details: { field, ...(hint === undefined ? {} : { hint }) },
  })
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requireText(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  return value.trim()
}

/**
 * 校验 `["YYYY-MM-DD","YYYY-MM-DD"]`：两端含、起点不得晚于终点。
 *
 * @param {unknown} raw
 * @returns {[string, string]|null}
 */
function normalizeTimeRange(raw) {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw) || raw.length !== 2) {
    invalid('input.timeRange', 'input.timeRange 必须是 [起, 止] 两个日期的数组。', '例：["2020-01-01","2020-12-31"]')
  }
  const [start, end] = raw.map((item) => {
    const text = requireText(item)
    const matched = DATE_PATTERN.exec(text)
    if (matched === null) {
      invalid('input.timeRange', `input.timeRange 里的 "${String(item)}" 不是 YYYY-MM-DD 格式的日期。`)
    }
    const month = Number(matched[2])
    const day = Number(matched[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      invalid('input.timeRange', `input.timeRange 里的 "${text}" 不是合法日期。`)
    }
    return text.slice(0, 10)
  })
  if (start > end) {
    invalid('input.timeRange', `input.timeRange 的起点 ${start} 晚于终点 ${end}。`)
  }
  return [start, end]
}

/**
 * 校验第三形态的字段，返回规整后的 spec。
 *
 * @param {Record<string, any>} spec
 * @returns {{dataset: string, basinId: string, variable: string, timeRange: [string,string]|null, unit: string|null}}
 */
export function normalizeDatasetSpec(spec) {
  if (spec.path !== undefined || spec.inline !== undefined) {
    invalid(
      'input',
      'input 的 dataset 不能与 path / inline 同时给（三选一）。',
      '要么用 dataset 指已登记数据集，要么直接给 path / inline。',
    )
  }
  const dataset = requireText(spec.dataset)
  if (dataset === '') invalid('input.dataset', 'input.dataset 必须是非空字符串（已登记的数据集 id）。')
  const basinId = requireText(spec.basinId)
  if (basinId === '') {
    invalid(
      'input.basinId',
      'input.basinId 必须是非空字符串：物化需要指明取哪个流域（或站点）。',
      '不知道有哪些 id 时先调 hydro_catalog 的 action:"object_ids"。',
    )
  }
  const variable = requireText(spec.variable)
  if (variable === '') {
    invalid(
      'input.variable',
      'input.variable 必须是非空字符串：物化需要指明取哪个变量。',
      '例：variable:"flow"。',
    )
  }
  const timeRange = normalizeTimeRange(spec.timeRange)
  const unit = requireText(spec.unit) || null

  for (const key of Object.keys(spec)) {
    if (!DATASET_SPEC_KEYS.includes(key)) {
      invalid(
        `input.${key}`,
        `input 的 dataset 形态只接受 ${DATASET_SPEC_KEYS.join(' / ')}，不认识 "${key}"。`,
        '列选择、时间列等参数放在工具自己的参数里（如 timeColumn），不要塞进 input。',
      )
    }
  }

  return { dataset, basinId, variable, timeRange, unit }
}

/**
 * 物化文件的缓存键：**包含登记表的 `updatedAt`**。
 *
 * 数据集目录被重新登记/改动后 `updatedAt` 会变，缓存自然失效——
 * 这比逐文件哈希便宜得多（CAMELS 上万文件），又不会用到过期数据。
 *
 * @param {Record<string, any>} spec
 * @param {string} recordUpdatedAt
 * @returns {string} 16 位十六进制
 */
export function materializeKey(spec, recordUpdatedAt) {
  const material = JSON.stringify({
    dataset: spec.dataset,
    basinId: spec.basinId,
    variable: spec.variable,
    timeRange: spec.timeRange,
    unit: spec.unit,
    recordUpdatedAt,
  })
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

/**
 * 把**工具参数里**的一个 DataSpec 换成可直接读的文件路径。
 *
 * 非第三形态原样返回；是第三形态但没接线（`deps.resolveDataset` 缺失）时报 INTERNAL，
 * 那是装配问题，不该让用户看到"参数不对"。
 *
 * @param {unknown} raw
 * @param {{resolveDataset?: (spec: unknown) => Promise<any>}} deps
 * @returns {Promise<any>}
 */
export async function prepareDataSpec(raw, deps) {
  if (!isDatasetSpec(raw)) return raw
  const resolve = deps?.resolveDataset
  if (typeof resolve !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      'DataSpec 的 dataset 形态没有接线（缺少 resolveDataset）。',
      { details: { hint: '这是装配问题；请升级插件或报告。path / inline 形态不受影响。' } },
    )
  }
  return resolve(raw)
}

/**
 * 同上，但支持数组（`hydro_plot` 的多序列、`hydro_convert` 的多输入）。
 *
 * @param {unknown} raw
 * @param {{resolveDataset?: (spec: unknown) => Promise<any>}} deps
 * @returns {Promise<any>}
 */
export async function prepareDataSpecList(raw, deps) {
  if (!Array.isArray(raw)) return prepareDataSpec(raw, deps)
  return Promise.all(raw.map((item) => prepareDataSpec(item, deps)))
}

/**
 * 造一个 `resolve(input)` 函数：把第三形态换成 `{path, column:'value', timeColumn:'time', unit}`。
 *
 * 非第三形态原样返回（不动 path/inline 形态）。
 *
 * @param {{config: any, io: any, invoke?: Function}} input
 *   `invoke` 只为测试注入；生产不传，由 `materialize.js` 现读 `runtime.json` 取解释器。
 * @returns {(spec: unknown) => Promise<any>}
 */
export function createDatasetResolver({ config, io, invoke }) {
  /**
   * @param {unknown} spec
   * @returns {Promise<any>}
   */
  return async function resolveDatasetSpec(spec) {
    if (!isDatasetSpec(spec)) return spec
    if (!isPlainObject(spec)) return spec
    const normalized = normalizeDatasetSpec(/** @type {any} */ (spec))

    const found = await readDatasetRecord(io, config.registryDir, normalized.dataset)
    if (found.ok !== true) {
      if (found.reason === 'corrupt') {
        throw new HydroToolError(
          ERROR_CODES.DATA_PARSING_FAILED,
          `数据集 "${normalized.dataset}" 的登记表已损坏，无法读取。`,
          {
            details: {
              field: 'input.dataset',
              hint: '用 hydro_dataset 重新 register_local 覆盖这份登记表（数据目录不会被动）。',
            },
          },
        )
      }
      invalid(
        'input.dataset',
        `数据集 "${normalized.dataset}" 还没有登记。`,
        '用 hydro_dataset {action:"register_local"} 登记，或用 hydro_dataset {action:"list"} 查看已登记的数据集。',
      )
    }
    const record = /** @type {any} */ (found).record
    // `timeRange` 在第三形态里是可选的：省略时用登记表扫描到的范围（`register_local`/`status`
    // 会填）。两处都没有就没法物化——总不能把整个 CAMELS 塞进一份 CSV。
    const effectiveTimeRange = normalized.timeRange
      ?? (Array.isArray(record.timeRange) ? record.timeRange : null)
    if (
      effectiveTimeRange === null
      || effectiveTimeRange.length !== 2
      || typeof effectiveTimeRange[0] !== 'string'
      || typeof effectiveTimeRange[1] !== 'string'
    ) {
      invalid(
        'input.timeRange',
        `数据集 "${normalized.dataset}" 没有登记时间范围，物化时无法确定读哪一段。`,
        '在 input.timeRange 里显式给出 ["YYYY-MM-DD","YYYY-MM-DD"]；'
          + '或先跑 hydro_dataset {action:"status"} 让插件扫描出范围。',
      )
    }
    const effective = { ...normalized, timeRange: /** @type {[string,string]} */ (effectiveTimeRange) }
    const key = materializeKey(effective, String(record.updatedAt ?? ''))
    const cacheDir = join(config.cacheRoot, 'series')
    const target = join(cacheDir, `${key}.csv`)
    const sidecar = join(cacheDir, `${key}.json`)

    if (await io.fs.exists(target)) {
      const cached = await readSidecar(io, sidecar)
      return buildResolved(effective, target, cached, true)
    }

    // 物化：真的要起 Python（要构造上游 reader）。
    const { materializeDatasetVector } = await import('./materialize.js')
    const data = await materializeDatasetVector({
      config,
      io,
      record,
      spec: effective,
      target,
      artifactDir: cacheDir,
      invoke,
    })
    await writeSidecar(io, sidecar, data)
    return buildResolved(effective, target, data, false)
  }
}

/**
 * @param {{dataset: string, basinId: string, variable: string, timeRange: [string,string]|null, unit: string|null}} spec
 * @param {string} path
 * @param {Record<string, any>|null} info
 * @param {boolean} cached
 * @returns {Record<string, any>}
 */
function buildResolved(spec, path, info, cached) {
  /** @type {Record<string, any>} */
  const resolved = {
    path,
    column: 'value',
    timeColumn: 'time',
    dataset: spec.dataset,
    basinId: spec.basinId,
    variable: spec.variable,
  }
  // 单位以**上游实测**为准（数据集登记表里的单位只是声明）；
  // 调用方显式给 unit 时保留它，让下游的单位一致性检查有依据。
  const unit = spec.unit ?? (typeof info?.unit === 'string' && info.unit !== '' ? info.unit : null)
  if (unit !== null) resolved.unit = unit
  if (cached && info !== null) resolved.cached = true
  return resolved
}

/**
 * @param {any} io
 * @param {string} file
 * @returns {Promise<Record<string, any>|null>}
 */
async function readSidecar(io, file) {
  try {
    if (!(await io.fs.exists(file))) return null
    const text = await io.fs.readFile(file)
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    // 副文件坏了不影响主文件：当作没缓存的元信息即可。
    return null
  }
}

/**
 * @param {any} io
 * @param {string} file
 * @param {Record<string, any>} info
 * @returns {Promise<void>}
 */
async function writeSidecar(io, file, info) {
  try {
    await io.fs.mkdir(dirname(file), { recursive: true })
    await io.fs.writeFile(file, `${JSON.stringify(info, null, 2)}\n`)
  } catch {
    // 写不了副文件只损失"下次命中时能否报告单位"，不阻断主流程。
  }
}