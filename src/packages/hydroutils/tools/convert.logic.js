// @ts-check
/**
 * tools/convert.logic.js — `hydro_convert` 的**纯逻辑**（specs/09）。
 *
 * 分层与 `diagnose.logic.js` / `inspect.logic.js` 同构（specs/README「纯核心 + 注入 I/O」）：
 *
 *   - 本文件零第三方 import（只依赖仓库内零依赖的 `config.normalize.js`、
 *     `bridge/errors.js`），因此 `test/unit/convert.logic.test.mjs` 能在没有 DSH、
 *     没有 Python、没有 venv、**也没有产物库**的环境里跑完 TC-09-01…16。
 *   - `convert.js` 只保留 `defineTool` 包装与参数 DSL；`python/convert.py` 负责
 *     真正的换算与文件写入（R16：JS 只做单位/参数校验、路径解析、编排与整形）。
 *
 * 职责：
 *   1. 单位别名归一与量纲判定（R1）——**只识别，不换算**：换算因子由上游给
 *   2. 参数形状校验（input / targetUnit / sourceUnit / area / areaUnit / reuse / force）
 *   3. 跨量纲是否缺面积、同族是否需要面积（R4/R5）
 *   4. 路径解析与工作区边界（R13）
 *   5. 环境就绪（R15）与产物编排（R11/R12：staging → invoke → commit → mirror）
 *   6. 结果整形为 specs/09 §2.2
 *
 * **不做**：数值换算、读写文件、起子进程、import `bridge/invoke`。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/convert.logic
 */

import { isAbsolute, join as joinPath, resolve as resolvePath, sep } from 'node:path'
import { DECISION_GUIDE } from '../../../data/guidance.js'

import {
  DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE,
  DEFAULT_MAX_INLINE_SAMPLES,
  DEFAULT_MAX_INPUT_BYTES,
} from '../../../config.normalize.js'
import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import { datasetNotes, prepareDataSpecList, sharedDatasetName } from '../../../data/series-resolver.js'
import { isSpecPathAllowed, readableRoots } from './dataspec-roots.js'

/* ------------------------------------------------------------------ *
 * 单位表（单一事实来源；Python 侧有一份逐项相同的表，由 TC-09-25 静态比对）
 * ------------------------------------------------------------------ */

/**
 * 别名 → 规范写法。
 *
 * 建表而不是做量纲推导：水文里实际会遇到的写法很有限，显式表最不容易误判。
 * 键为**已归一**的写法（小写、去空白、`³`→`3`、`²`→`2`）。
 *
 * `mm` 与 `mm/d` **不在同一行**——绝对深度与深度速率是两个量纲（specs/09 §2.3）。
 *
 * @type {ReadonlyArray<readonly [string, string]>}
 */
export const UNIT_ALIAS_PAIRS = Object.freeze(/** @type {const} */ ([
  ['mm/d', 'mm/d'],
  ['mm/day', 'mm/d'],
  ['mmd-1', 'mm/d'],
  ['mm/d-1', 'mm/d'],
  ['mm·d-1', 'mm/d'],
  ['mm/day-1', 'mm/d'],
  ['mm/h', 'mm/h'],
  ['mm/hr', 'mm/h'],
  ['mm/hour', 'mm/h'],
  ['mmh-1', 'mm/h'],
  ['mm/h-1', 'mm/h'],
  ['in/d', 'in/d'],
  ['in/day', 'in/d'],
  ['ind-1', 'in/d'],
  ['in/d-1', 'in/d'],
  ['in/h', 'in/h'],
  ['in/hr', 'in/h'],
  ['in/hour', 'in/h'],
  ['inh-1', 'in/h'],
  ['m^3/s', 'm^3/s'],
  ['m3/s', 'm^3/s'],
  ['m3s-1', 'm^3/s'],
  ['m^3s-1', 'm^3/s'],
  ['cms', 'm^3/s'],
  ['cumec', 'm^3/s'],
  ['cumecs', 'm^3/s'],
  ['m^3/sec', 'm^3/s'],
  ['ft^3/s', 'ft^3/s'],
  ['ft3/s', 'ft^3/s'],
  ['ft^3s-1', 'ft^3/s'],
  ['cfs', 'ft^3/s'],
  ['l/s', 'l/s'],
  ['ls-1', 'l/s'],
  ['l/s-1', 'l/s'],
  ['lps', 'l/s'],
  ['gal/s', 'gal/s'],
  ['gal/s-1', 'gal/s'],
  ['gals', 'gal/s'],
  ['mm', 'mm'],
  ['millimeter', 'mm'],
  ['millimeters', 'mm'],
  ['in', 'in'],
  ['inch', 'in'],
  ['inches', 'in'],
]))

/** 归一后的别名 → 规范写法的查询表。 */
export const UNIT_ALIASES = new Map(UNIT_ALIAS_PAIRS)

/**
 * 支持的规范单位（体积流量 / 深度速率 / 绝对深度）。
 *
 * `mm/<N>h`、`mm/<N>d` 这类带周期的写法由 :func:`normalizeUnit` 按模式识别，
 * 不在此表中逐条列出（N 是任意正整数）。
 */
export const SUPPORTED_UNITS = Object.freeze([
  'm^3/s', 'ft^3/s', 'l/s', 'gal/s', 'mm/d', 'mm/h', 'in/d', 'in/h', 'mm', 'in',
])

/** 体积流量单位（量纲 L³/T）。 */
const VOLUME_UNITS = new Set(['m^3/s', 'ft^3/s', 'l/s', 'gal/s'])

/** 绝对深度单位（量纲 L）。 */
const DEPTH_UNITS = new Set(['mm', 'in'])

/**
 * 深度速率模式（量纲 L/T）。
 *
 * 只接受 `mm/<N>h`、`mm/<N>d`、`in/h`、`in/d`：上游 `hydro_units` 的自定义周期
 * 只处理 `mm/(\d+)(h|d)`，`in/3h` 这类写法它不认，所以插件也不认（`UNIT_MISMATCH`）。
 */
const DEPTH_RATE_PATTERN = /^(mm|in)\/(\d*)(?:h|hr|hrs|hour|hours|d|day|days)$/

/**
 * 面积单位别名 → 规范写法（specs/09 §2.4）。
 * @type {ReadonlyArray<readonly [string, string]>}
 */
export const AREA_UNIT_PAIRS = Object.freeze(/** @type {const} */ ([
  ['km^2', 'km^2'],
  ['km2', 'km^2'],
  ['m^2', 'm^2'],
  ['m2', 'm^2'],
  ['ha', 'ha'],
  ['hectare', 'ha'],
  ['hectares', 'ha'],
  ['mi^2', 'mi^2'],
  ['mi2', 'mi^2'],
  ['ft^2', 'ft^2'],
  ['ft2', 'ft^2'],
  ['acre', 'acre'],
  ['acres', 'acre'],
]))

/** 面积单位查询表。 */
export const AREA_UNITS = Object.freeze(Object.fromEntries(AREA_UNIT_PAIRS))

/** 默认面积单位（specs/09 §2.1）。 */
export const DEFAULT_AREA_UNIT = 'km^2'

/**
 * 模型可读描述（specs/09 §2.1 的 description 要求）。
 * @type {string}
 */
/**
 * 回显 inline 的样本上限。
 *
 * 与 `config.maxInlineSamples`（**输入**允许的长度，默认 4096）是两件事：
 * 真机事故（2026-12-03）里 3652 个样本被原样塞进响应，单次输出 52 KB，
 * 把 agent 的上下文吃光却没有任何新增信息——统计值、factor 与产物路径都在。
 * 超过这个上限只返回统计与产物，并用 warning 说明去哪拿逐点值。
 */
export const INLINE_ECHO_LIMIT = 200

export const CONVERT_DESCRIPTION = [
  '流量/径流深的量纲换算，只改量纲：不算指标、不画图、不改其它属性。',
  '',
  '典型用法：把实测流量 m^3/s 与 CAMELS 的径流深 mm/d 换到同一量纲；或 mm/d ↔ mm/h。',
  '',
  '输入怎么填：input 是 DataSpec 对象（或它的数组），里面放 inline 数组或文件路径：',
  '  内联：{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }',
  '  文件：{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }',
  '例：{ "input": { "path": "data/obs.csv", "column": "flow", "unit": "m^3/s" }, "targetUnit": "mm/d", "area": 1200 }',
  '',
  '参数：',
  '- input：DataSpec 或 DataSpec 数组（path 与 inline 二选一；相对路径按会话工作目录解析，越界拒绝）；',
  '- targetUnit：目标单位，必填；',
  '- sourceUnit：源单位（缺省取 input.unit；两处都没有会报错，绝不按量级猜）；',
  '- area：流域面积，`number`（单位由 areaUnit 决定）或 DataSpec（逐时步面积）；',
  '- areaUnit：面积单位，默认 km^2，必须是面积量纲（km^2 / m^2 / ha / mi^2 / ft^2 / acre）；',
  '- dataset / reuse（默认 true，命中已有产物时复用 artifactId）/ force（跳过复用重新落盘）。',
  '',
  '支持的单位（别名会归一，例如 mm/day≡mm/d、m3/s≡cms≡m^3/s、CFS≡ft^3/s）：',
  '- 体积流量：m^3/s、ft^3/s、l/s、gal/s；',
  '- 深度速率：mm/d、mm/h、mm/<N>h、mm/<N>d、in/d、in/h；',
  '- 绝对深度：mm、in（按时间步长补成群速率，需要 timeColumn 能识别出日/小时步长）。',
  '',
  '注意 mm ≠ mm/d：绝对深度与深度速率是两个量纲，能否互换取决于时间步长。',
  '跨量纲（体积流量 ↔ 深度）必须给 area；同族换算（体积↔体积、速率↔速率）不需要。',
  '换算后会把结果反算回源单位做往返自检（相对误差 > 1e-9 视为"单位搞反"并报 INTERNAL）。',
  '缺测原样保留、不参与统计；小序列（≤ 200 个样本）同时返回 inline 逐点值，超过则只给统计与产物文件（逐点值读产物 CSV）。',
  '环境未准备时会报 ENV_NOT_READY，先调用 hydro_workspace({action:"ensure"}) 再重试。',
  '',
  DECISION_GUIDE,
].join('\n')

/** 内联样本下限：单个元素就是合法序列（换算不需要相关性）。 */
const MIN_INLINE_SAMPLES = 1

/** 环境未就绪时的自救提示（specs/09 R15）。 */
const ENSURE_HINT = '调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'

/** DataSpec 里只作回显/列选择的字符串字段。 */
const DATA_SPEC_STRING_FIELDS = Object.freeze(['column', 'timeColumn', 'basinId', 'unit'])

/**
 * 环境**正在准备**时的提示（specs/04 §3.5 A7）。
 * @param {{stage: string|null, etaSeconds: number|null}} provisioning
 * @returns {string}
 */
function provisioningHint(provisioning) {
  const stage = provisioning.stage === null ? '' : `阶段 ${provisioning.stage}，`
  if (typeof provisioning.etaSeconds === 'number' && Number.isFinite(provisioning.etaSeconds)) {
    return `Python 环境正在准备（${stage}约剩 ${provisioning.etaSeconds} 秒），无需操作，稍后重试即可。`
  }
  return `Python 环境正在准备（${stage}暂时估不出剩余时间），无需操作，稍后重试即可。`
}

/**
 * @typedef {object} ProvisioningStatus
 * @property {string|null} stage
 * @property {number|null} etaSeconds
 */

/* ------------------------------------------------------------------ *
 * 单位归一（纯函数，导出供测试与 Python 侧静态比对）
 * ------------------------------------------------------------------ */

/**
 * 单位文本归一：小写、去空白、`³`→`3`、`²`→`2`（幂符号在不同输入法下写法不同）。
 * @param {unknown} raw
 * @returns {string|undefined}
 */
function normalizeUnitText(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/³/g, '3')
    .replace(/²/g, '2')
  return text === '' ? undefined : text
}

/**
 * 把任意写法归一成规范单位；不认识返回 `undefined`（由调用方决定报什么错）。
 *
 * @param {unknown} raw - 例如 `'mm/day'` / `'M3/S'` / `'cms'` / `'mm/3hr'`。
 * @returns {string|undefined} 规范写法；`mm` 与 `mm/d` 绝不会互相归一。
 */
export function normalizeUnit(raw) {
  const text = normalizeUnitText(raw)
  if (text === undefined) return undefined
  const aliased = UNIT_ALIASES.get(text)
  if (aliased !== undefined) return aliased

  const depthRate = DEPTH_RATE_PATTERN.exec(text)
  if (depthRate !== null) {
    const [, base, digits] = depthRate
    const count = digits === '' ? 1 : Number(digits)
    if (!Number.isFinite(count) || count < 1) return undefined
    // 上游只认 in/h、in/d（自定义周期只支持 mm/<N>X）
    if (base === 'in' && count !== 1) return undefined
    const suffix = text.endsWith('d') || text.includes('day') ? 'd' : 'h'
    return count === 1 ? `${base}/${suffix}` : `${base}/${count}${suffix}`
  }
  return undefined
}

/**
 * 单位所属量纲。
 *
 * @param {unknown} raw - 规范写法（也接受别名）。
 * @returns {'volume'|'depth_rate'|'depth'|undefined}
 */
export function unitKind(raw) {
  const canonical = normalizeUnit(raw)
  if (canonical === undefined) return undefined
  if (VOLUME_UNITS.has(canonical)) return 'volume'
  if (DEPTH_UNITS.has(canonical)) return 'depth'
  if (DEPTH_RATE_PATTERN.test(canonical)) return 'depth_rate'
  return undefined
}

/**
 * 面积单位归一；不是面积量纲返回 `undefined`。
 * @param {unknown} raw
 * @returns {string|undefined}
 */
export function normalizeAreaUnit(raw) {
  const text = normalizeUnitText(raw)
  if (text === undefined) return undefined
  return AREA_UNITS[/** @type {keyof typeof AREA_UNITS} */ (text)]
}

/* ------------------------------------------------------------------ *
 * 依赖契约
 * ------------------------------------------------------------------ */

/**
 * 产物层依赖（契约见 specs/09 R11；`src/artifacts/*` 由产物库模块实现）。
 *
 * @typedef {object} ConvertArtifacts
 * @property {(query: Record<string, unknown>) => Promise<{ hit: boolean, meta?: Record<string, any>, dir?: string }>} find
 * @property {() => Promise<{ dir: string }>} newStaging
 * @property {(input: Record<string, unknown>) => Promise<Record<string, any>>} commit
 * @property {(meta: Record<string, any>) => Promise<{ workspacePath?: string, warnings?: string[] }>} mirror
 */

/**
 * 注入依赖（测试注入假实现，生产由 `packages/hydroutils/index.js` 接线）。
 *
 * `invokePython` 是**收窄过的**桥接签名：接线层负责补 `io`，并**必须**在
 * `options.artifactDir` 存在时把它原样交给 `bridge/invoke`（否则 Python 写不到
 * staging 目录，产物会空）。
 *
 * @typedef {object} ConvertDeps
 * @property {{ maxInlineSamples?: number, allowDataOutsideWorkspace?: boolean, maxInputBytes?: number }} [config]
 * @property {{ status?: () => Promise<{ ready: boolean, hints?: string[], provisioning?: unknown }> }} [env]
 * @property {{ ensure?: (agent: unknown, signal?: unknown) => Promise<string|undefined> }} [workingDirectory]
 * @property {unknown} [agent]
 * @property {unknown} [signal]
 * @property {(options: { python: string, script: string, operation: string, params: Record<string, unknown>, artifactDir?: string }) => Promise<{
 *   ok: true, data?: Record<string, unknown>, artifacts?: Array<Record<string, unknown>>, warnings?: string[]
 * }>} [invokePython]
 * @property {{ python: string, script: string }} [paths]
 * @property {ConvertArtifacts} [artifacts]
 */

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 执行一次 `hydro_convert`。
 *
 * 顺序固定：单位与参数校验 → 路径解析 → 环境就绪 → 逐份输入（复用查询 →
 * staging → Python 换算 → commit → mirror）→ 结果整形。
 *
 * @param {unknown} args
 * @param {ConvertDeps} deps
 * @returns {Promise<{
 *   converted: Array<Record<string, any>>,
 *   sourceUnit: string,
 *   targetUnit: string,
 *   factor: number|null,
 *   warnings: string[],
 * }>}
 * @throws {HydroToolError} `INVALID_INPUT` / `UNIT_MISMATCH` / `ENV_NOT_READY` /
 *   `DATA_PARSING_FAILED`（Python 透传）/ `INTERNAL`。
 */
export async function handleConvert(args, deps) {
  const input = isPlainObject(args) ? args : {}
  const safeDeps = isPlainObject(deps) ? deps : {}
  const maxInlineSamples = normalizeMaxInlineSamples(safeDeps.config?.maxInlineSamples)
  const allowOutside = normalizeAllowDataOutsideWorkspace(safeDeps.config?.allowDataOutsideWorkspace)
  const maxInputBytes = normalizeMaxInputBytes(safeDeps.config?.maxInputBytes)

  /** @type {string[]} */
  const warnings = []

  // 0. DataSpec 第三形态（specs/12 §2.4）：先把数据集物化成 CSV，再走原有校验。
  const preparedInput = await prepareDataSpecList(input.input, safeDeps)
  // 物化可能裁剪了请求区间（超出数据集覆盖范围），这类告警必须让用户看到。
  // prepareDataSpecList 对非数组入参原样返回（可能是 undefined），先归一成数组。
  for (const spec of Array.isArray(preparedInput) ? preparedInput : [preparedInput]) {
    warnings.push(...datasetNotes(spec))
  }

  // 1. 参数形状
  const specs = assertInputList(preparedInput, maxInlineSamples)
  const targetUnit = assertTargetUnit(input.targetUnit)
  const explicitSource = assertSourceUnit(input.sourceUnit)
  const areaUnit = assertAreaUnit(input.areaUnit)
  // 数据集形态喂进来的语料，产物落 artifacts/<dataset>/ 更符合用户预期
  // （否则会退化成一个 auto-* 目录，每次换 basin 都变）。
  const dataset = assertOptionalString(input.dataset, 'dataset') ?? sharedDatasetName(specs)
  const reuse = input.reuse === undefined || input.reuse === null ? true : input.reuse === true
  const force = input.force === true

  // 2. 单位解析与量纲检查（R1–R7）
  const targetKind = unitKind(targetUnit)
  /** @type {string[]} */
  const sourceUnits = []
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]
    const label = specs.length > 1 ? `input[${index}]` : 'input'
    const fromSpec = spec.unit === undefined ? undefined : assertKnownUnit(spec.unit, `${label}.unit`)
    let effective = explicitSource
    if (fromSpec !== undefined) {
      if (explicitSource !== undefined && fromSpec !== explicitSource) {
        throw new HydroToolError(
          ERROR_CODES.UNIT_MISMATCH,
          `sourceUnit (${explicitSource}) 与 ${label}.unit (${fromSpec}) 不一致，无法确定源单位。`,
          {
            details: {
              sourceUnit: explicitSource,
              inputUnit: fromSpec,
              hint: '去掉其中一个，或把它们改成同一个单位后重试。',
            },
          },
        )
      }
      effective = fromSpec
    }
    if (effective === undefined) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `${label} 没有可用的源单位：请显式传 sourceUnit（或在 DataSpec 里给 unit）。`,
        {
          details: {
            field: 'sourceUnit',
            hint: '显式传 sourceUnit（例如 "m^3/s" 或 "mm/d"），或在 DataSpec 里给 unit：'
              + '本工具不会按数值量级猜单位（猜错的代价是把水量算错一个量级）。',
          },
        },
      )
    }
    sourceUnits.push(effective)
  }
  const uniqueSources = [...new Set(sourceUnits)]
  if (uniqueSources.length > 1) {
    throw new HydroToolError(
      ERROR_CODES.UNIT_MISMATCH,
      `多份输入的源单位不一致（${sourceUnits.join(' / ')}）：一次调用只能用一个 sourceUnit。`
        + '请分组调用，或先把它们换到同一单位。',
      {
        details: {
          sourceUnits,
          hint: '拆成多次调用（每次一个单位），或先统一单位。',
        },
      },
    )
  }
  const sourceUnit = uniqueSources[0]

  // R4/R5：跨量纲（体积 ↔ 深度）必须给面积；同族换算不需要
  const needsArea = (sourceKindIsVolume(sourceUnit) !== (targetKind === 'volume'))
  const area = needsArea ? assertArea(input.area, specs, maxInlineSamples) : undefined
  if (!needsArea) {
    if (input.area !== undefined && input.area !== null) {
      warnings.push('本次换算在同族单位之间（不需要流域面积），已忽略 area 参数。')
    }
    const sourceKinds = unitKind(sourceUnit)
    const targetKinds = targetKind
    if (
      (sourceKinds === 'depth' || targetKinds === 'depth')
      && sourceKinds !== targetKinds
    ) {
      warnings.push(
        '绝对深度（mm/in）与速率/体积互换需要时间步长：会按输入的时间列探测步长后补全，'
          + '探测不到会报 INVALID_INPUT。',
      )
    }
  }

  // 3. 路径解析与边界（R13）
  const usesPath = specs.some((spec) => typeof spec.path === 'string')
    || (isPlainObject(area) && typeof area.path === 'string')
  /** @type {string|undefined} */
  let workspaceRoot
  let resolvedSpecs = specs
  let resolvedArea = area
  if (usesPath) {
    workspaceRoot = await resolveWorkspaceRoot(safeDeps)
    resolvedSpecs = specs.map((spec) => resolveSpecPath(spec, workspaceRoot, allowOutside, 'input', safeDeps.config))
    if (isPlainObject(area)) {
      resolvedArea = resolveSpecPath(area, workspaceRoot, allowOutside, 'area', safeDeps.config)
    }
  }

  // 4. 环境就绪（R15）
  await assertEnvironmentReady(safeDeps)

  // 5. 接线与产物层可用性
  const { python, script } = assertWiring(safeDeps)
  const artifacts = resolveArtifacts(safeDeps.artifacts)
  if (artifacts === null) {
    warnings.push(
      '产物库未接线：本次换算不落产物（只返回统计与 inline）。'
        + '大数据（超过 maxInlineSamples）在这种情况下无法交付值，请先接入产物库。',
    )
  }

  // 6. 逐份输入换算 + 落产物（R11/R12）
  /** @type {Array<Record<string, any>>} */
  const converted = []
  /** @type {number[]} */
  const factors = []
  for (let index = 0; index < resolvedSpecs.length; index += 1) {
    const spec = resolvedSpecs[index]
    const label = resolvedSpecs.length > 1 ? `input[${index}]` : 'input'
    const item = await convertOne({
      deps: safeDeps,
      artifacts,
      python,
      script,
      spec,
      label,
      sourceUnit,
      targetUnit,
      area: resolvedArea,
      areaUnit,
      dataset,
      reuse,
      force,
      workspaceRoot,
      allowOutside,
      maxInputBytes,
      maxInlineSamples,
      allowedRoots: readableRoots(safeDeps.config),
      warnings,
    })
    converted.push(item.item)
    if (item.factor !== null) factors.push(item.factor)
    else factors.push(Number.NaN)
  }

  // 7. 整形（§2.2）
  /** @type {Record<string, any>} */
  const result = {
    converted,
    sourceUnit,
    targetUnit,
    factor: pickFactor(factors, warnings),
    warnings,
  }
  // W8：dataset 会被规范化（中文/大写/超长 → ds-<hash8>），回显原值用户才认得出项目。
  if (dataset !== undefined) result.datasetInput = dataset
  return result
}

/**
 * 换算一份输入并按需落产物。
 *
 * @param {Record<string, any>} options
 * @returns {Promise<{ item: Record<string, any>, factor: number|null }>}
 */
async function convertOne(options) {
  const {
    deps, artifacts, python, script, spec, label, sourceUnit, targetUnit,
    area, areaUnit, dataset, reuse, force, workspaceRoot, allowOutside,
    maxInputBytes, maxInlineSamples, allowedRoots, warnings,
  } = options

  /** @type {Record<string, unknown>} */
  const contentParams = {
    sourceUnit,
    targetUnit,
    areaUnit,
    area: isPlainObject(area) ? { ...area } : (area === undefined ? null : area),
  }
  // 输入指纹：源数据 + （逐时步）面积文件都进 content-key，
  // 否则"换了面积文件但路径没变"会命中旧产物（面积值本身会改量级）。
  // 指纹必须含"读哪一列/用哪个时间列/哪个流域"：只放 path 的话，
  // 同一文件换 column 会算出同一个 content-key，从而命中旧产物，
  // 返回的 path 指向**旧列**的数据（用旧数据冒充新结果）。
  const inputs = [isPlainObject(spec)
    ? {
      ...(typeof spec.path === 'string' ? { path: spec.path } : {}),
      ...(spec.inline === undefined ? {} : { inline: spec.inline }),
      ...(spec.column === undefined ? {} : { column: spec.column }),
      ...(spec.timeColumn === undefined ? {} : { timeColumn: spec.timeColumn }),
      ...(spec.basinId === undefined ? {} : { basinId: spec.basinId }),
      ...(spec.unit === undefined ? {} : { unit: spec.unit }),
    }
    : { inline: spec?.inline }]
  if (isPlainObject(area) && typeof area.path === 'string') {
    inputs.push({
      path: area.path,
      ...(area.column === undefined ? {} : { column: area.column }),
      ...(area.timeColumn === undefined ? {} : { timeColumn: area.timeColumn }),
    })
  }
  const basins = spec.basinId === undefined ? [] : [spec.basinId]

  /** @type {Record<string, any>|null} */
  let meta = null
  /** @type {string|undefined} */
  let stagingDir
  /** @type {string|undefined} 命中/未命中都能拿到的产物槽位目录（用于补 path） */
  let locatedDir
  /**
   * 本次是否命中了已有产物。
   *
   * 命中**不代表可以直接返回旧 path**：命中只说明输入指纹相同，本次仍会重算。
   * 若把本次统计与旧文件拼在一起，一旦指纹误判（`mtime-size` 下内容变了而
   * 大小/mtime 没变），同一响应里 `inline` 是新的、`path` 指向的 CSV 是旧的
   * （用户实测的 P0）。裁决：命中时重算并**覆盖同一槽位**，保证 path 与统计一致。
   * @type {boolean}
   */
  let reuseHit = false

  if (artifacts !== null) {
    if (reuse && !force) {
      const hit = await callArtifacts('find', () => artifacts.find({
        class: 'convert',
        kind: 'series',
        ...(dataset === undefined ? {} : { dataset }),
        basins,
        params: contentParams,
        inputs,
      }))
      if (isPlainObject(hit)) {
        // 产物库门面在"未命中"时也会返回 location（含目标槽位 dir）；
        // commit 返回的 meta 不含 dir，靠它把 path 补全（不必再算一次 content-key）。
        const candidateDir = typeof hit.dir === 'string' && hit.dir !== ''
          ? hit.dir
          : (isPlainObject(hit.location) && typeof hit.location.dir === 'string' ? hit.location.dir : undefined)
        if (candidateDir !== undefined) locatedDir = candidateDir
      }
      if (isPlainObject(hit) && hit.hit === true && isPlainObject(hit.meta)) {
        reuseHit = true
        warnings.push(
          `命中已有产物 ${String(hit.meta.artifactId ?? '')}（输入指纹相同）：`
            + '已按本次输入重算并覆盖同一产物目录，path 内容与返回的统计一致。',
        )
      }
    }
    if (meta === null) {
      const staging = await callArtifacts('newStaging', () => artifacts.newStaging())
      if (!isPlainObject(staging) || typeof staging.dir !== 'string' || staging.dir === '') {
        throw new HydroToolError(ERROR_CODES.INTERNAL, '产物层 newStaging 未返回目录。', {
          details: { hint: '这是产物库接线问题；请检查 artifacts 适配器的 newStaging 实现。' },
        })
      }
      stagingDir = staging.dir
    }
  }

  /** @type {Record<string, unknown>} */
  const params = {
    input: compactSpec(spec),
    targetUnit,
    sourceUnit,
    areaUnit,
    maxInlineSamples,
  }
  if (area !== undefined) params.area = isPlainObject(area) ? compactSpec(area) : area
  if (stagingDir !== undefined) params.outputDir = stagingDir
  if (workspaceRoot !== undefined) {
    params.workspaceRoot = workspaceRoot
    params.allowDataOutsideWorkspace = allowOutside
    // 物化缓存（<cacheRoot>/series）必须在 Python 侧也得到豁免，否则
    // 数据集形态一旦真跑就报「path 越界」（真机事故）。
    if (Array.isArray(allowedRoots) && allowedRoots.length > 0) params.allowedRoots = allowedRoots
    params.maxInputBytes = maxInputBytes
  }

  /** @type {Record<string, unknown>} */
  let response
  try {
    response = await deps.invokePython({
      python,
      script,
      operation: 'convert',
      params,
      ...(stagingDir === undefined ? {} : { artifactDir: stagingDir }),
    })
  } catch (error) {
    throw translateInvokeError(error, label)
  }

  const shaped = shapeConversion(response, { targetUnit, sourceUnit, label, maxInlineSamples, warnings })

  if (artifacts !== null && stagingDir !== undefined) {
    const payloads = normalizeArtifacts(response?.artifacts)
    const committed = await callArtifacts('commit', () => artifacts.commit({
      stagingDir,
      class: 'convert',
      kind: 'series',
      ...(dataset === undefined ? {} : { dataset }),
      basins,
      params: contentParams,
      inputs,
      payloads,
      // 命中时也要覆盖同一槽位（D2）：否则会返回"新统计 + 旧文件"。
      force: force || reuseHit,
      extra: {
        unit: targetUnit,
        samples: shaped.samples,
        min: shaped.min,
        max: shaped.max,
        mean: shaped.mean,
        factor: shaped.factor,
      },
    }))
    if (!isPlainObject(committed)) {
      throw new HydroToolError(ERROR_CODES.INTERNAL, '产物层 commit 未返回 meta。', {
        details: { hint: '这是产物库接线问题；请检查 artifacts 适配器的 commit 实现。' },
      })
    }
    meta = committed
  }

  /** @type {Record<string, any>} */
  const item = {
    unit: shaped.unit,
    samples: shaped.samples,
    nMissing: shaped.nMissing,
    min: shaped.min,
    max: shaped.max,
    mean: shaped.mean,
  }
  if (spec.basinId !== undefined) item.basinId = spec.basinId
  if (Array.isArray(shaped.inline)) item.inline = shaped.inline

  if (meta !== null) {
    const artifactId = pickString(meta.artifactId)
    if (artifactId !== undefined) item.artifactId = artifactId
    const path = artifactPath(meta) ?? (locatedDir === undefined
      ? undefined
      : joinPath(locatedDir, firstPayloadName(response?.artifacts)))
    if (path !== undefined) {
      item.path = path
    } else {
      warnings.push(
        `产物 ${artifactId ?? ''} 未返回可用的 path（meta 缺 dir/path），已只保留 artifactId。`,
      )
    }
  } else if (artifacts === null && !Array.isArray(shaped.inline)) {
    // 既落不了盘、又带不回数值：不能静默返回一个"看起来成功"的空结果
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `换算结果有 ${shaped.samples} 行，超过 maxInlineSamples=${maxInlineSamples}，`
        + '而产物库未接线，无法交付数值。',
      {
        details: {
          samples: shaped.samples,
          maxInlineSamples,
          hint: '接入产物库（artifacts）后再试；或先切片/降采样到 maxInlineSamples 以内。',
        },
      },
    )
  }

  if (meta !== null && artifacts !== null) {
    const mirrored = await callArtifacts('mirror', () => artifacts.mirror(meta))
    if (isPlainObject(mirrored)) {
      warnings.push(...normalizeStringArray(mirrored.warnings))
    }
  }

  return { item, factor: shaped.factor }
}

/**
 * 把 Python 返回整形（specs/09 §2.2）。
 *
 * @param {unknown} response
 * @param {{targetUnit: string, sourceUnit: string, label: string, maxInlineSamples: number, warnings: string[]}} ctx
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INTERNAL`（信封异常）。
 */
function shapeConversion(response, ctx) {
  if (!isPlainObject(response)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'Python 未返回信封对象。', {
      details: { hint: '这是桥接层问题；请检查 invokePython 的实现。' },
    })
  }
  if (response.ok !== true) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      'invokePython 返回了非成功信封：失败必须以 HydroToolError 抛出（桥接层契约被破坏）。',
      { details: { hint: '这是桥接层问题；请检查 bridge/invoke.js 的返回契约。' } },
    )
  }
  ctx.warnings.push(...normalizeStringArray(response.warnings))

  const data = isPlainObject(response.data) ? response.data : {}
  ctx.warnings.push(...normalizeStringArray(data.warnings))
  const first = Array.isArray(data.converted) && isPlainObject(data.converted[0])
    ? data.converted[0]
    : {}
  for (const extra of Array.isArray(data.converted) ? data.converted.slice(1) : []) {
    if (isPlainObject(extra) && Array.isArray(extra.inline)) {
      ctx.warnings.push(`${ctx.label} 返回了多段结果，只采用第一段（每次调用应只换算一份输入）。`)
      break
    }
  }

  const samples = toCount(first.samples)
  const factor = first.factor === undefined ? data.factor : first.factor
  const shaped = {
    unit: pickString(first.unit) ?? ctx.targetUnit,
    samples,
    nMissing: toCount(first.nMissing),
    min: toFiniteOrNull(first.min),
    max: toFiniteOrNull(first.max),
    mean: toFiniteOrNull(first.mean),
    factor: toFiniteOrNull(factor),
  }
  if (Array.isArray(first.inline) && samples <= INLINE_ECHO_LIMIT) {
    // 信封里 NaN 已被 Python 降级为 null（JSON 不能有 NaN 字面量）；两者都原样保留
    shaped.inline = first.inline.filter((value) => value === null
      || (typeof value === 'number' && Number.isFinite(value)))
  } else if (Array.isArray(first.inline)) {
    // 回显上限与"输入允许多长"是两件事：输入可以到 maxInlineSamples，
    // 但把几千个数塞回对话会直接吃掉上下文（真机 3652 个样本 = 52 KB 输出）。
    // 统计、factor 与产物文件已经够用，这里只解释为什么没有 inline。
    ctx.warnings.push(
      `序列共 ${samples} 个样本，超过 ${INLINE_ECHO_LIMIT} 的内联回显上限，`
        + '已只返回统计与产物文件；要逐点数值请读产物 CSV（或用 path 形态）。',
    )
  }
  if (typeof data.targetUnit === 'string') {
    // Python 回显的 targetUnit 只用于交叉核对；不一致说明契约漂移
    const echoed = normalizeUnit(data.targetUnit)
    if (echoed !== undefined && echoed !== normalizeUnit(ctx.targetUnit)) {
      ctx.warnings.push(
        `Python 回显的 targetUnit（${data.targetUnit}）与请求（${ctx.targetUnit}）不一致。`,
      )
    }
  }
  return shaped
}

/**
 * `factor` 汇总：全部一致才给数字，否则 `null` + warning。
 * @param {number[]} factors
 * @param {string[]} warnings
 * @returns {number|null}
 */
function pickFactor(factors, warnings) {
  if (factors.length === 0) return null
  if (factors.some((value) => !Number.isFinite(value))) {
    // W9：Python 侧在逐时步面积时已经写过原因（"面积为逐时步变化…"）。
    // 同一语义只出一条 warning，避免"factor 为 null"被说两遍。
    if (!warnings.some((line) => line.includes('factor'))) {
      warnings.push('面积为逐时步变化（或上游未给出单一因子），factor 为 null。')
    }
    return null
  }
  const first = factors[0]
  const same = factors.every((value) => Math.abs(value - first) <= Math.abs(first) * 1e-12)
  if (!same) {
    warnings.push('多份输入的换算因子不同，factor 无法用单一值表达，已置为 null。')
    return null
  }
  return first
}

/**
 * 从产物 meta 里推出 `series.csv` 的绝对路径。
 *
 * 优先 `meta.path`（产物层可直接给出），否则 `meta.dir + files[0].name`；
 * 两者都没有时返回 `undefined`（调用方会写 warning）。
 *
 * @param {Record<string, any>} meta
 * @returns {string|undefined}
 */
function artifactPath(meta) {
  if (typeof meta.path === 'string' && meta.path !== '') return meta.path
  const dir = typeof meta.dir === 'string' && meta.dir !== '' ? meta.dir : undefined
  if (dir === undefined) return undefined
  const files = Array.isArray(meta.files) ? meta.files : []
  const name = isPlainObject(files[0]) && typeof files[0].name === 'string' && files[0].name !== ''
    ? files[0].name
    : 'series.csv'
  return joinPath(dir, name)
}

/**
 * 取信封里声明的第一个载荷文件名（补 path 时用；缺省 `series.csv`）。
 * @param {unknown} raw
 * @returns {string}
 */
function firstPayloadName(raw) {
  const payloads = normalizeArtifacts(raw)
  return payloads.length > 0 ? payloads[0].name : 'series.csv'
}

/**
 * 把信封里的 `artifacts` 收成 commit 需要的 `payloads`。
 * @param {unknown} raw
 * @returns {Array<{name: string, bytes?: number}>}
 */
function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) return []
  /** @type {Array<{name: string, bytes?: number}>} */
  const payloads = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const name = pickString(item.name)
    if (name === undefined) continue
    /** @type {{name: string, bytes?: number}} */
    const payload = { name }
    const bytes = Number(item.bytes)
    if (Number.isFinite(bytes) && bytes >= 0) payload.bytes = bytes
    payloads.push(payload)
  }
  return payloads
}

/* ------------------------------------------------------------------ *
 * 产物层与错误包装
 * ------------------------------------------------------------------ */

/**
 * 检查产物层是否完整可用。
 * @param {unknown} artifacts
 * @returns {ConvertArtifacts|null}
 */
function resolveArtifacts(artifacts) {
  if (!isPlainObject(artifacts)) return null
  const required = ['find', 'newStaging', 'commit', 'mirror']
  const complete = required.every((name) => typeof artifacts[name] === 'function')
  return complete ? /** @type {ConvertArtifacts} */ (artifacts) : null
}

/**
 * 调一次产物层方法；产物层故障归 `INTERNAL`（基础设施问题，不是模型能修的参数错）。
 *
 * @template T
 * @param {string} name
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @throws {HydroToolError} `INTERNAL`。
 */
async function callArtifacts(name, fn) {
  try {
    return await fn()
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `产物层 ${name} 失败：${summarizeError(error)}。`,
      {
        cause: error,
        details: { stage: `artifacts.${name}`, hint: '检查产物库（$DSH_HOME/data/hydrosystem）是否可写。' },
      },
    )
  }
}

/**
 * 把桥接层异常翻译成工具层错误。
 * @param {unknown} error
 * @param {string} label
 * @returns {HydroToolError}
 */
function translateInvokeError(error, label) {
  if (isHydroToolError(error)) return error
  return new HydroToolError(
    ERROR_CODES.INTERNAL,
    `调用 Python 换算脚本失败（${label}）：${summarizeError(error)}。`,
    {
      cause: error,
      details: { hint: '检查 venv 解释器与 python/convert.py 是否可执行；必要时重新 ensure。' },
    },
  )
}

/* ------------------------------------------------------------------ *
 * 参数校验
 * ------------------------------------------------------------------ */

/**
 * 校验 `input`：单对象或非空对象数组，逐项按 DataSpec 校验（R1/R2）。
 * @param {unknown} raw
 * @param {number} maxInlineSamples
 * @returns {Array<Record<string, any>>}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertInputList(raw, maxInlineSamples) {
  if (raw === undefined || raw === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      '缺少必需参数 input（要换算的序列）。',
      { details: { field: 'input', hint: '传 input:{path:"q.csv", unit:"m^3/s"}，或 DataSpec 数组。' } },
    )
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, 'input 数组不能为空。', {
        details: { field: 'input', hint: '至少给一份序列；空数组没有可换算的内容。' },
      })
    }
    return raw.map((item, index) => assertDataSpec(item, `input[${index}]`, maxInlineSamples))
  }
  if (!isPlainObject(raw)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `input 必须是 DataSpec 对象或 DataSpec 数组，收到 ${describeType(raw)}。`,
      { details: { field: 'input', hint: '传 input:{path:…} 或 input:[{path:…},{path:…}]。' } },
    )
  }
  return [assertDataSpec(raw, 'input', maxInlineSamples)]
}

/**
 * 校验一个 DataSpec（`path` / `inline` 二选一 + 已知字符串字段）。
 * @param {unknown} raw
 * @param {string} field
 * @param {number} maxInlineSamples
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertDataSpec(raw, field, maxInlineSamples) {
  if (!isPlainObject(raw)) {
    throw invalidField(field, `必须是对象（DataSpec），收到 ${describeType(raw)}。`)
  }
  const hasPath = raw.path !== undefined && raw.path !== null
  const hasInline = raw.inline !== undefined && raw.inline !== null
  if (hasPath && hasInline) {
    throw invalidField(field, '的 path 与 inline 只能二选一（清空其中一个后重试）。')
  }
  if (!hasPath && !hasInline) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${field} 需要 path（.csv/.json/.npz 文件）或 inline（数字数组）之一。`,
      { details: { field, hint: '序列较少时用 inline；否则先写文件再用 path。' } },
    )
  }

  /** @type {Record<string, any>} */
  const spec = {}
  if (hasPath) {
    const path = pickString(raw.path)
    if (path === undefined) {
      throw invalidField(`${field}.path`, '必须是非空字符串（可为相对路径）。')
    }
    spec.path = path
  }
  if (hasInline) {
    spec.inline = assertInlineArray(raw.inline, `${field}.inline`, maxInlineSamples, MIN_INLINE_SAMPLES)
  }
  for (const name of DATA_SPEC_STRING_FIELDS) {
    const value = raw[name]
    if (value === undefined || value === null) continue
    const picked = pickString(value)
    if (picked === undefined) {
      throw invalidField(`${field}.${name}`, '必须是非空字符串（不填表示不使用该字段）。')
    }
    spec[name] = picked
  }
  return spec
}

/**
 * 校验 `area`（数量或 DataSpec）。
 *
 * 只有"输入与面积都内联"时才能静态确认长度匹配；输入是文件时长度未知，
 * 由 Python 侧在读完数据后复核（不静默降级）。
 *
 * @param {unknown} raw
 * @param {Array<Record<string, any>>} specs
 * @param {number} maxInlineSamples
 * @returns {number|Record<string, any>|undefined}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertArea(raw, specs, maxInlineSamples) {
  if (raw === undefined || raw === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      '跨量纲换算缺少 area（流域面积）：体积流量与径流深之间必须知道面积。',
      {
        details: {
          field: 'area',
          hint: '传 area:1000（单位由 areaUnit 决定，默认 km^2），'
            + '或传 area:{path:"area.csv", column:"area"} 给逐时步面积。',
        },
      },
    )
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw invalidField('area', `必须是正的有限数（km^2 等面积单位），收到 ${describeValue(raw)}。`)
    }
    return raw
  }

  if (!isPlainObject(raw)) {
    throw invalidField('area', `必须是数字或 DataSpec，收到 ${describeType(raw)}。`)
  }

  const spec = assertDataSpec(raw, 'area', maxInlineSamples)
  if (Array.isArray(spec.inline)) {
    for (let index = 0; index < spec.inline.length; index += 1) {
      if (spec.inline[index] <= 0) {
        throw invalidField('area.inline', `的每个元素必须 > 0（面积），第 ${index} 项为 ${spec.inline[index]}。`)
      }
    }
    const inlineInputs = specs.filter((item) => Array.isArray(item.inline))
    if (inlineInputs.length === specs.length && spec.inline.length !== 1) {
      for (const item of inlineInputs) {
        if (item.inline.length !== spec.inline.length) {
          throw new HydroToolError(
            ERROR_CODES.INVALID_INPUT,
            `area 有 ${spec.inline.length} 个值，与输入的 ${item.inline.length} 行不匹配；`
              + '面积要么是单个常数，要么与输入逐行等长。',
            {
              details: {
                field: 'area.inline',
                areaSamples: spec.inline.length,
                inputSamples: item.inline.length,
                hint: '给单个常数面积，或给与输入等长的逐时步面积；不做均值等静默降级。',
              },
            },
          )
        }
      }
    }
  }
  return spec
}

/**
 * 校验 `targetUnit`：必须存在且是字符串；是否认识由 `assertKnownUnit` 判。
 * @param {unknown} raw
 * @returns {string}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertTargetUnit(raw) {
  if (raw === undefined || raw === null) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '缺少必需参数 targetUnit（目标单位）。', {
      details: {
        field: 'targetUnit',
        hint: `例如 targetUnit:"mm/d" 或 "m^3/s"；支持 ${SUPPORTED_UNITS.join(' / ')}（含别名）。`,
      },
    })
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidField('targetUnit', `必须是非空字符串，收到 ${describeValue(raw)}。`)
  }
  return assertKnownUnit(raw, 'targetUnit')
}

/**
 * 校验 `sourceUnit`（可缺省）。
 * @param {unknown} raw
 * @returns {string|undefined}
 * @throws {HydroToolError} `INVALID_INPUT` / `UNIT_MISMATCH`。
 */
function assertSourceUnit(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidField('sourceUnit', `必须是非空字符串，收到 ${describeValue(raw)}。`)
  }
  return assertKnownUnit(raw, 'sourceUnit')
}

/**
 * 把单位字符串归一成规范写法；不认识 → `UNIT_MISMATCH`（specs/09 R1）。
 *
 * @param {string} raw
 * @param {string} field
 * @returns {string}
 * @throws {HydroToolError} `UNIT_MISMATCH`。
 */
function assertKnownUnit(raw, field) {
  const canonical = normalizeUnit(raw)
  if (canonical !== undefined) return canonical
  throw new HydroToolError(
    ERROR_CODES.UNIT_MISMATCH,
    `${field} 的单位 ${JSON.stringify(raw)} 不受支持；`
      + `支持 ${SUPPORTED_UNITS.join(' / ')}（以及 mm/<N>h、mm/<N>d 这类周期写法与常见别名）。`,
    {
      details: {
        field,
        unit: raw,
        supported: [...SUPPORTED_UNITS],
        hint: '把单位写成规范形式（例如 mm/d、m^3/s），或先用支持的单位表达同一量纲。'
          + '注意 mm（绝对深度）与 mm/d（深度速率）不是同一单位。',
      },
    },
  )
}

/**
 * 校验 `areaUnit`（默认 `km^2`）：必须是面积量纲。
 * @param {unknown} raw
 * @returns {string}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertAreaUnit(raw) {
  if (raw === undefined || raw === null) return DEFAULT_AREA_UNIT
  if (typeof raw !== 'string') {
    throw invalidField('areaUnit', `必须是字符串，收到 ${describeValue(raw)}。`)
  }
  const canonical = normalizeAreaUnit(raw)
  if (canonical === undefined) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `areaUnit ${JSON.stringify(raw)} 不是面积单位：面积必须是面积量纲。`,
      {
        details: {
          field: 'areaUnit',
          allowed: Object.keys(AREA_UNITS),
          hint: '支持 km^2（默认）/ m^2 / ha / mi^2 / ft^2 / acre 及其常见写法（km2、km²）。',
        },
      },
    )
  }
  return canonical
}

/**
 * 校验可选字符串。
 * @param {unknown} raw
 * @param {string} field
 * @returns {string|undefined}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertOptionalString(raw, field) {
  if (raw === undefined || raw === null) return undefined
  const value = pickString(raw)
  if (value === undefined) {
    throw invalidField(field, '必须是非空字符串（不填表示不使用该字段）。')
  }
  return value
}

/**
 * 校验内联数组：长度在 `[min, maxInlineSamples]`，元素必须是有限数。
 * @param {unknown} raw
 * @param {string} field
 * @param {number} maxInlineSamples
 * @param {number} minSamples
 * @returns {number[]}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertInlineArray(raw, field, maxInlineSamples, minSamples) {
  if (!Array.isArray(raw)) {
    throw invalidField(field, `必须是数字数组，收到 ${describeType(raw)}。`)
  }
  if (raw.length < minSamples || raw.length > maxInlineSamples) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${field} 的样本数必须在 ${minSamples}–${maxInlineSamples} 之间，收到 ${raw.length}。`,
      {
        details: {
          field,
          min: minSamples,
          max: maxInlineSamples,
          received: raw.length,
          hint: '样本较多时改用 path（CSV/JSON/NPZ 文件）。',
        },
      },
    )
  }
  /** @type {number[]} */
  const values = []
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `${field} 的每个元素必须是有限数字，第 ${index} 项为 ${describeValue(value)}。`,
        {
          details: {
            field,
            index,
            received: describeValue(value),
            hint: '缺测请用文件（CSV 空单元格 / JSON null）表达，不要在内联数组里放字符串或 NaN。',
          },
        },
      )
    }
    values.push(value)
  }
  return values
}

/* ------------------------------------------------------------------ *
 * 路径、环境与接线
 * ------------------------------------------------------------------ */

/**
 * 从可选服务取得会话工作目录（R13）。
 * @param {ConvertDeps} deps
 * @returns {Promise<string>}
 * @throws {HydroToolError} `INTERNAL`。
 */
async function resolveWorkspaceRoot(deps) {
  if (typeof deps.workingDirectory?.ensure !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '无法解析 path：会话工作目录服务不可用（缺少 deps.workingDirectory.ensure）。',
      {
        details: {
          hint: '这是接线问题：path 必须相对会话工作目录解析。请确认注册层从 ctx.get("workingDirectory") 注入了服务。',
        },
      },
    )
  }

  /** @type {unknown} */
  let directory
  try {
    directory = await deps.workingDirectory.ensure(deps.agent, deps.signal)
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `无法确定会话工作目录：${summarizeError(error)}。`,
      { cause: error, details: { hint: '若会话目录已被删除，先切回一个存在的目录再重试。' } },
    )
  }

  const root = pickString(directory)
  if (root === undefined || !isAbsolute(root)) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      `会话工作目录服务返回了无效路径：${describeValue(directory)}（需要非空绝对路径）。`,
      { details: { hint: '这是接线问题；请检查 workingDirectory 服务的实现。' } },
    )
  }
  return resolvePath(root)
}

/**
 * 解析 DataSpec 的 `path` 并做词法边界检查（R13）。
 * @param {Record<string, any>} spec
 * @param {string} workspaceRoot
 * @param {boolean} allowOutside
 * @param {string} [label]
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function resolveSpecPath(spec, workspaceRoot, allowOutside, label = 'input', config) {
  if (typeof spec.path !== 'string') return spec
  const absolute = isAbsolute(spec.path) ? resolvePath(spec.path) : resolvePath(workspaceRoot, spec.path)
  if (!isSpecPathAllowed(absolute, { workspaceRoot, allowOutside, config })) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${label}.path 越界：${spec.path} 解析为 ${absolute}，不在会话工作区 ${workspaceRoot} 内。`,
      {
        details: {
          field: `${label}.path`,
          path: spec.path,
          resolvedPath: absolute,
          workspaceRoot,
          hint: '把数据放进会话工作区（用相对路径），或显式开启 config.allowDataOutsideWorkspace 后重试。',
        },
      },
    )
  }
  return { ...spec, path: absolute }
}

/**
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function isWithin(root, target) {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

/**
 * 环境就绪检查（R15）。
 * @param {ConvertDeps} deps
 * @returns {Promise<void>}
 * @throws {HydroToolError} `ENV_NOT_READY`。
 */
async function assertEnvironmentReady(deps) {
  if (typeof deps.env?.status !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '无法确认 Python 环境状态：环境层未接线（缺少 deps.env.status）。',
      { details: { hints: [ENSURE_HINT], hint: ENSURE_HINT } },
    )
  }

  /** @type {{ ready?: boolean, hints?: unknown }} */
  let status
  try {
    status = await deps.env.status()
  } catch (error) {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `无法确认 Python 环境是否就绪：${summarizeError(error)}。`,
      { cause: error, details: { hints: [ENSURE_HINT], hint: ENSURE_HINT } },
    )
  }

  if (isPlainObject(status) && status.ready === true) return

  const hints = normalizeStringArray(isPlainObject(status) ? status.hints : undefined)
  const provisioning = normalizeProvisioningStatus(status)

  if (provisioning !== null) {
    const hint = provisioningHint(provisioning)
    hints.push(hint)
    const eta = typeof provisioning.etaSeconds === 'number' && Number.isFinite(provisioning.etaSeconds)
      ? `（约剩 ${provisioning.etaSeconds} 秒）`
      : ''
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `Python 环境正在准备中${eta}，无需操作，稍后重试。`,
      { retryable: false, details: { hints, hint, provisioning } },
    )
  }

  hints.push(ENSURE_HINT)
  throw new HydroToolError(
    ERROR_CODES.ENV_NOT_READY,
    'Python 环境尚未就绪，无法换算单位（本工具不会自行安装环境）。',
    { details: { hints, hint: ENSURE_HINT } },
  )
}

/**
 * @param {unknown} status
 * @returns {ProvisioningStatus|null}
 */
function normalizeProvisioningStatus(status) {
  if (!isPlainObject(status)) return null
  const raw = status.provisioning
  if (!isPlainObject(raw) || raw.active !== true) return null
  const stage = typeof raw.stage === 'string' && raw.stage.trim() !== '' ? raw.stage.trim() : null
  /** @type {number|null} */
  let etaSeconds = null
  if (typeof raw.etaSeconds === 'number' && Number.isFinite(raw.etaSeconds) && raw.etaSeconds >= 0) {
    etaSeconds = Math.round(raw.etaSeconds)
  }
  return { stage, etaSeconds }
}

/**
 * @param {ConvertDeps} deps
 * @returns {{ python: string, script: string }}
 * @throws {HydroToolError} `INTERNAL`。
 */
function assertWiring(deps) {
  if (typeof deps.invokePython !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '换算工具未接线（缺少 deps.invokePython）。', {
      details: { hint: '这是接线问题；请检查插件装配顺序（bridge/invoke）。' },
    })
  }
  const python = pickString(deps.paths?.python)
  const script = pickString(deps.paths?.script)
  if (python === undefined || script === undefined) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '换算工具未接线（缺少解释器或脚本路径：deps.paths.python / deps.paths.script）。',
      { details: { hint: '这是接线问题；环境就绪后由 index.js 解析 venv 解释器路径。' } },
    )
  }
  return { python, script }
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 源单位是否是体积流量（量纲 L³/T）。
 * @param {string} unit
 * @returns {boolean}
 */
function sourceKindIsVolume(unit) {
  return unitKind(unit) === 'volume'
}

/**
 * 只保留 DataSpec 的已知字段。
 * @param {Record<string, any>} spec
 * @returns {Record<string, any>}
 */
function compactSpec(spec) {
  /** @type {Record<string, any>} */
  const out = {}
  if (Array.isArray(spec.inline)) out.inline = spec.inline
  if (typeof spec.path === 'string') out.path = spec.path
  for (const field of DATA_SPEC_STRING_FIELDS) {
    if (typeof spec[field] === 'string') out[field] = spec[field]
  }
  return out
}

/**
 * 有限数原样返回，其余为 `null`。
 * @param {unknown} raw
 * @returns {number|null}
 */
function toFiniteOrNull(raw) {
  // 注意 Number(null) === 0：factor/min/max/mean 的 null 必须原样保留为 null，
  // 否则"逐时步面积导致 factor 为 null"会变成 0 这种灾难性假值。
  if (raw === null || raw === undefined) return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

/**
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeMaxInlineSamples(raw) {
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value < MIN_INLINE_SAMPLES) return DEFAULT_MAX_INLINE_SAMPLES
  return value
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
function normalizeAllowDataOutsideWorkspace(raw) {
  return raw === true ? true : DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE
}

/**
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeMaxInputBytes(raw) {
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_INPUT_BYTES
  return value
}

/**
 * @param {unknown} raw
 * @returns {number}
 */
function toCount(raw) {
  const value = Math.trunc(Number(raw))
  return Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {string|undefined}
 */
function pickString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeStringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []
}

/**
 * @param {string} field
 * @param {string} reason
 * @returns {HydroToolError}
 */
function invalidField(field, reason) {
  return new HydroToolError(ERROR_CODES.INVALID_INPUT, `${field} ${reason}`, {
    details: { field, hint: '按参数说明修正后重试。' },
  })
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (typeof text !== 'string') return describeType(value)
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function summarizeError(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}