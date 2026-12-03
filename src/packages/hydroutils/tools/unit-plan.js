// @ts-check
/**
 * 同一次调用内的单位规划（specs/07 §2.5、specs/08 §2.4）。
 *
 * 为什么需要它：单位不一致是水文数据里最容易"静默出错"的地方。真机实测过两侧
 * 单位不同却没声明时的后果——观测 m^3/s、模拟 mm/d 原样计算，NSE 变成 -0.616，
 * 看起来像"模型很差"，而不像"单位错了"（只有错到荒谬时才看得见）。
 *
 * 规则（用户 2026-12-03 拍板，方案 A）：
 *   1. 保持**数据原生单位**：不做全局归一，谁先声明用谁。
 *   2. 同族（体积流量 / 深度速率 / 绝对深度）自动换算——只差一个常数，
 *      不需要额外信息，也就不该打扰用户。
 *   3. 跨族必须流域面积（m^3/s ↔ mm/d），插件不猜 → 拒绝，并给出可执行的出路。
 *   4. 单位完全未知时允许继续，但必须 warning，且图上不能写假单位。
 *
 * 本文件零 IO、零 DSH import，纯函数，可单测。
 *
 * @module hydroutils/tools/unit-plan
 */

import { normalizeUnit as normalizeConvertUnit } from './convert.logic.js'

/** 各量纲的规范单位（也是族内换算的基准）。 */
export const CANONICAL_UNITS = Object.freeze({
  volume: 'm^3/s',
  depth_rate: 'mm/d',
  depth: 'mm',
})

/** 长度单位 → 毫米。 */
const LENGTH_MM = Object.freeze({ mm: 1, cm: 10, m: 1000, in: 25.4, inch: 25.4, inches: 25.4 })

/** 体积流量单位 → m^3/s。 */
const VOLUME_CUBIC_METRES = Object.freeze({
  'm^3/s': 1,
  'm3/s': 1,
  cms: 1,
  'l/s': 0.001,
  ls: 0.001,
  'ft^3/s': 0.028316846592,
  'ft3/s': 0.028316846592,
  cfs: 0.028316846592,
  'gal/s': 0.003785411784,
})

/** 深度速率：`<长度>/<N><h|d>` 或 `<长度><h|d>-1`。 */
const DEPTH_RATE_SLASH = /^(mm|cm|m|in|inch|inches)\/(\d*)(?:h|hr|hrs|hour|hours|d|day|days)$/
const DEPTH_RATE_DASHED = /^(mm|cm|m|in|inch|inches)(?:h|hr|hrs|hour|hours|d|day|days)-1$/

/**
 * 归一化（可由调用方替换成自己的等价写法表）。
 * @param {unknown} raw
 * @returns {string|undefined}
 */
function defaultNormalize(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text === '') return undefined
  const canonical = normalizeConvertUnit(text)
  if (canonical !== undefined) return canonical
  return text.toLowerCase().replace(/\s+/g, '')
}

/**
 * 量纲判定：体积流量 / 深度速率 / 绝对深度。
 *
 * 与 `convert.logic.js` 的 `unitKind` 相比多认了 `cm`、`m` 两种长度与
 * `mmd-1` 这类写法——diagnose 的别名表里有它们，两个工具不能对同一份数据
 * 给出不同结论。
 *
 * @param {string} canonical 归一后的写法
 * @returns {'volume'|'depth_rate'|'depth'|undefined}
 */
export function unitFamilyOf(canonical) {
  const text = canonical.trim()
  if (Object.prototype.hasOwnProperty.call(VOLUME_CUBIC_METRES, text)) return 'volume'
  if (Object.prototype.hasOwnProperty.call(LENGTH_MM, text)) return 'depth'
  if (DEPTH_RATE_SLASH.test(text) || DEPTH_RATE_DASHED.test(text)) return 'depth_rate'
  return undefined
}

/**
 * 单位到本族规范单位的系数；未收录返回 `undefined`。
 *
 * @param {string} canonical
 * @returns {number|undefined}
 */
function familyFactor(canonical) {
  const family = unitFamilyOf(canonical)
  if (family === undefined) return undefined
  if (family === 'volume') return VOLUME_CUBIC_METRES[/** @type {keyof typeof VOLUME_CUBIC_METRES} */ (canonical)]
  if (family === 'depth') return LENGTH_MM[/** @type {keyof typeof LENGTH_MM} */ (canonical)]

  const slash = DEPTH_RATE_SLASH.exec(canonical)
  if (slash !== null) {
    const lengthMm = LENGTH_MM[/** @type {keyof typeof LENGTH_MM} */ (slash[1])]
    const count = slash[2] === '' ? 1 : Number(slash[2])
    if (!Number.isFinite(count) || count <= 0) return undefined
    const perDay = /h/.test(canonical) ? 24 / count : 1 / count
    return lengthMm * perDay
  }
  const dashed = DEPTH_RATE_DASHED.exec(canonical)
  if (dashed !== null) {
    const lengthMm = LENGTH_MM[/** @type {keyof typeof LENGTH_MM} */ (dashed[1])]
    const perDay = /h/.test(canonical) ? 24 : 1
    return lengthMm * perDay
  }
  return undefined
}

/**
 * 同族换算系数：`from` 的一单位等于多少个 `to`。
 *
 * @param {string} from
 * @param {string} to
 * @param {{ normalize?: (raw: unknown) => string|undefined }} [options]
 * @returns {number|undefined} 跨族或未收录返回 `undefined`
 */
export function conversionFactor(from, to, options = {}) {
  const normalize = options.normalize ?? defaultNormalize
  const a = normalize(from)
  const b = normalize(to)
  if (a === undefined || b === undefined) return undefined
  if (unitFamilyOf(a) !== unitFamilyOf(b)) return undefined
  const fa = familyFactor(a)
  const fb = familyFactor(b)
  if (fa === undefined || fb === undefined || fb === 0) return undefined
  return fa / fb
}

/**
 * @typedef {object} UnitPlan
 * @property {string|null} targetUnit 目标单位（第一条显式声明的原生单位）；全都未声明为 `null`
 * @property {string[]} warnings 需要如实告诉用户的单位问题
 * @property {string[]} unknown 未收录的原始写法
 * @property {(rawUnit: unknown) => number} scaleOf 某条序列要乘的系数
 */

/**
 * 规划一组序列（同一坐标轴 / 同一次比较）的单位。
 *
 * 跨族直接抛错（调用方负责包装成 `UNIT_MISMATCH`）；同族自动换算。
 *
 * @param {Array<unknown>} rawUnits 与序列一一对应的原始单位（可为 `undefined`）
 * @param {{ labelFor?: (index: number) => string, normalize?: (raw: unknown) => string|undefined }} [options]
 * @returns {UnitPlan}
 * @throws {Error} 跨族时抛出：`error.name === 'UnitFamilyMismatch'`，`error.details` 带 units/hint
 */
export function planUnitConversion(rawUnits, options = {}) {
  const normalize = options.normalize ?? defaultNormalize
  const labelFor = options.labelFor ?? ((index) => `series-${index + 1}`)
  /** @type {Array<{ raw: string, canonical: string, index: number }>} */
  const known = []
  const unknown = new Set()
  rawUnits.forEach((raw, index) => {
    if (typeof raw !== 'string') return
    const text = raw.trim()
    if (text === '') return
    const canonical = normalize(text)
    if (canonical === undefined || unitFamilyOf(canonical) === undefined) {
      unknown.add(text)
      return
    }
    known.push({ raw: text, canonical, index })
  })

  const families = new Set(known.map((item) => unitFamilyOf(item.canonical)))
  if (families.size > 1) {
    const detail = known.map((item) => `${labelFor(item.index)}：${item.raw}`).join('；')
    const error = new Error(
      `同一张图/同一次比较里的单位跨了不同量纲（${detail}），无法直接换算；`
        + '体积流量（m^3/s、l/s、ft^3/s）与深度速率（mm/d、mm/h）互换需要流域面积；'
        + '请先用 hydro_convert 带 area 把一侧换算过去，或让每条序列写同一个单位。',
    )
    error.name = 'UnitFamilyMismatch';
    /** @type {any} */ (error).details = {
      units: [...new Set(known.map((item) => item.raw))],
      families: [...families],
      hint: '两条出路：①先用 hydro_convert 带 area 把其中一侧换算成另一侧的单位；'
        + '②在每条序列显式写同一个单位（不写就按 1:1 混算，绝对不要那样）。',
    }
    throw error
  }

  const targetUnit = known.length === 0 ? null : known[0].canonical

  return {
    targetUnit,
    warnings: [],
    unknown: [...unknown],
    /**
     * @param {unknown} rawUnit
     * @returns {number}
     */
    scaleOf(rawUnit) {
      if (targetUnit === null) return 1
      const canonical = normalize(rawUnit)
      if (canonical === undefined) return 1
      const from = familyFactor(canonical)
      const to = familyFactor(targetUnit)
      if (from === undefined || to === undefined || to === 0) return 1
      return from / to
    },
  }
}