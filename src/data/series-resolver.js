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
  // `label` 不是 DataSpec 的一部分，而是"图例名"这类表现字段。放行它是为了让
  // dataset 形态和 path 形态一样能起名；值本身由 `datasetLabel()` 侧挂（见下），
  // 不会混进下游 `assertDataSpec` 的严格字段白名单。
  'label',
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
 * 某年某月的天数（含闰年规则）。
 *
 * @param {number} year
 * @param {number} month - 1..12
 * @returns {number} 不合法月份返回 0。
 */
function daysInMonth(year, month) {
  if (!Number.isInteger(month) || month < 1 || month > 12) return 0
  if ([4, 6, 9, 11].includes(month)) return 30
  if (month !== 2) return 31
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return leap ? 29 : 28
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
    const year = Number(matched[1])
    const month = Number(matched[2])
    const day = Number(matched[3])
    // 逐月天数必须校验：`2024-02-30` 能过"1..31"这关，随后 pandas 抛
    // `TypeError: cannot do slice indexing on DatetimeIndex` → INTERNAL，
    // 用户看到的是"插件坏了"（真机边界测试抓到的 P1）。
    const limit = daysInMonth(year, month)
    if (limit === 0 || day < 1 || day > limit) {
      invalid(
        'input.timeRange',
        `input.timeRange 里的 "${text}" 不是合法日期（${year} 年 ${month} 月只有 ${limit || '—'} 天）。`,
      )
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
 * 单位别名表：只收「写法不同但是同一个量」的对子。
 *
 * 为什么需要：用户凭记忆写 `mm/day`、`m3/s`，而登记表里是 `mm/d`、`m^3/s`。
 * 若按字面比较，这些**等价**写法会被判成"单位不一致"，把合法调用挡掉。
 * 反过来，`mm/d` 与 `m^3/s` 这种真不同量纲必须报错——下游按错单位算数会差
 * 十几倍且毫无提示（P0 真机事故）。
 */
const UNIT_ALIASES = Object.freeze({
  'mm/day': 'mm/d',
  'mm/d': 'mm/d',
  'mm/hour': 'mm/h',
  'mm/h': 'mm/h',
  'mm/3hour': 'mm/3h',
  'mm/3h': 'mm/3h',
  'mm/8day': 'mm/8d',
  'mm/8d': 'mm/8d',
  'mm/month': 'mm/m',
  'mm/m': 'mm/m',
  'in/day': 'in/d',
  'in/d': 'in/d',
  'in/hour': 'in/h',
  'in/h': 'in/h',
  'm3/s': 'm^3/s',
  'm^3/s': 'm^3/s',
  'cms': 'm^3/s',
  'ft3/s': 'ft^3/s',
  'ft^3/s': 'ft^3/s',
  'cfs': 'ft^3/s',
  'l/s': 'l/s',
  'gal/s': 'gal/s',
})

/**
 * 把单位写成可比对的规范形式（小写、去空格、别名归一）。
 *
 * @param {string} unit
 * @returns {string}
 */
export function canonicalUnit(unit) {
  const key = String(unit).trim().toLowerCase().replace(/\s+/g, '')
  return UNIT_ALIASES[key] ?? key
}

/**
 * 两个单位是否指同一个量。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameUnit(a, b) {
  return canonicalUnit(a) === canonicalUnit(b)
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
    // 表现字段不进 DataSpec（下游会按"未知字段即报错"校验），单独挂在返回值上。
    const label = typeof spec.label === 'string' && spec.label.trim() !== '' ? spec.label.trim() : null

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
    // `unit` 是**声明**不是事实：它必须与数据集登记的单位一致，否则下游会按
    // 错单位算数（convert 会真的乘换算因子，差 14 倍也不报错）。
    // 规格要求「不静默换算」——让用户先自己 convert，所以这里直接拒绝。
    const declaredUnit = readDeclaredUnit(record, normalized.variable)
    if (normalized.unit !== null && declaredUnit !== null && !sameUnit(normalized.unit, declaredUnit)) {
      throw new HydroToolError(
        ERROR_CODES.UNIT_MISMATCH,
        `input.unit 与数据集登记的变量单位不一致：数据集 "${normalized.dataset}" 的 `
          + `${normalized.variable} 是 ${declaredUnit}，而 input.unit 写的是 ${normalized.unit}。`,
        {
          details: {
            field: 'input.unit',
            declaredUnit,
            givenUnit: normalized.unit,
            hint: '插件不做静默换算：要么去掉 input.unit（用登记的单位），'
              + '要么先用 hydro_convert 把数据换到目标单位再分析。',
          },
        },
      )
    }
    const effective = {
      ...normalized,
      timeRange: /** @type {[string,string]} */ (effectiveTimeRange),
      declaredUnit,
    }
    const key = materializeKey(effective, String(record.updatedAt ?? ''))
    const cacheDir = join(config.cacheRoot, 'series')
    const target = join(cacheDir, `${key}.csv`)
    const sidecar = join(cacheDir, `${key}.json`)

    if (await io.fs.exists(target)) {
      const cached = await readSidecar(io, sidecar)
      return buildResolved(effective, target, cached, true, label)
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
    return buildResolved(effective, target, data, false, label)
  }
}

/**
 * 物化时产生的告警（例如"请求区间超出数据集范围，已裁剪"）挂在返回值外面。
 *
 * 为什么用 WeakMap 而不是给返回对象加字段：返回对象会被 `assertDataSpec` 之类
 * 做"未知字段即报错"的校验，多一个字段就变成 `INVALID_INPUT`；而告警本身又必须
 * 出现在用户的 `warnings` 里，不能悄悄丢掉。
 *
 * @type {WeakMap<object, string[]>}
 */
const DATASET_NOTES = new WeakMap()

/**
 * 取某个已解析 DataSpec 上挂的告警（没有则空数组）。
 *
 * @param {unknown} spec
 * @returns {string[]}
 */
export function datasetNotes(spec) {
  if (spec === null || typeof spec !== 'object') return []
  return [...(DATASET_NOTES.get(/** @type {object} */ (spec)) ?? [])]
}

/**
 * 物化时用户给的图例名（`{dataset, basinId, variable, label}` 里的 label）。
 *
 * 与 `datasetNotes` 同样的理由用 WeakMap：解析后的 DataSpec 要过
 * `assertDataSpec` 的严格字段白名单，多一个 `label` 就变成 `INVALID_INPUT`；
 * 但绘图确实需要这个名字（真机报过"dataset 形态不认识 label"）。
 *
 * @type {WeakMap<object, string>}
 */
const DATASET_LABELS = new WeakMap()

/**
 * 取某个已解析 DataSpec 上挂的图例名（没有则 `undefined`）。
 *
 * @param {unknown} spec
 * @returns {string|undefined}
 */
export function datasetLabel(spec) {
  if (spec === null || typeof spec !== 'object') return undefined
  return DATASET_LABELS.get(/** @type {object} */ (spec))
}

/**
 * 从登记表里读出某个变量的声明单位。
 *
 * 登记表的 `variables` 是 `{变量名: 单位}`；自制数据来自 `units_info.json`，
 * 公开数据集来自登记时扫描的属性/单位信息。读不到就是 `null`（不猜）。
 *
 * @param {Record<string, any>} record
 * @param {string} variable
 * @returns {string|null}
 */
function readDeclaredUnit(record, variable) {
  const variables = record?.variables
  if (variables === null || typeof variables !== 'object') return null
  const value = /** @type {Record<string, unknown>} */ (variables)[variable]
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * @param {{dataset: string, basinId: string, variable: string, timeRange: [string,string]|null, unit: string|null}} spec
 * @param {string} path
 * @param {Record<string, any>|null} info
 * @param {boolean} cached
 * @returns {Record<string, any>}
 */
function buildResolved(spec, path, info, cached, label = null) {
  /** @type {Record<string, any>} */
  const resolved = {
    path,
    column: 'value',
    timeColumn: 'time',
    dataset: spec.dataset,
    basinId: spec.basinId,
    variable: spec.variable,
  }
  // 单位优先级：登记表声明（人工可读、和 units_info 一致）→ 上游实测 → 调用方声明。
  // 调用方的 unit 只有在"没有别的依据"时才被采用；它与登记不一致早已在上游
  // 被 UNIT_MISMATCH 挡掉，走到这里的 spec.unit 一定是等价写法。
  const declared = typeof spec.declaredUnit === 'string' && spec.declaredUnit !== '' ? spec.declaredUnit : null
  const measured = typeof info?.unit === 'string' && info.unit !== '' ? info.unit : null
  const unit = declared ?? measured ?? spec.unit
  if (unit !== null) resolved.unit = unit
  if (cached && info !== null) resolved.cached = true
  const notes = Array.isArray(info?.notes) ? info.notes.map(String) : []
  if (notes.length > 0) DATASET_NOTES.set(resolved, notes)
  if (typeof label === 'string' && label !== '') DATASET_LABELS.set(resolved, label)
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