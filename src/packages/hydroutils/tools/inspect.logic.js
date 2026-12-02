// @ts-check
/**
 * tools/inspect.logic.js — `hydro_inspect` 的**纯逻辑**（specs/06）。
 *
 * 分层与 `diagnose.logic.js` 完全同构（specs/README「纯核心 + 注入 I/O」）：
 *   - 本文件零第三方 import（只依赖仓库内零依赖的 `config.normalize.js` 与
 *     `bridge/errors.js`），因此 `test/unit/inspect.logic.test.mjs` 能在没有
 *     DSH、没有 Python、没有 venv 的环境里跑完 TC-06-01…14。
 *   - `inspect.js` 只保留 `defineTool` 包装与参数 DSL；`python/inspect_data.py`
 *     负责真正的数据读取与体检（R18：JS 侧只做参数归一、调用、结果整形）。
 *
 * 职责：
 *   1. 参数形状校验（specs/06 R1–R6）与字段级报错
 *   2. 路径解析与工作区边界（R8）
 *   3. 环境就绪判定（R17）
 *   4. 组装请求并调用注入的 `invokePython`，把返回整形为 specs/06 §2.2
 *   5. 透传 Python 侧错误码与 details
 *
 * **不做**：读写文件、起子进程、import `bridge/invoke`。I/O 一律由 `deps` 注入。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/inspect.logic
 */

import { isAbsolute, resolve as resolvePath, sep } from 'node:path'
import { DECISION_GUIDE } from '../../../data/guidance.js'

import {
  DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE,
  DEFAULT_MAX_INLINE_SAMPLES,
  DEFAULT_MAX_INPUT_BYTES,
  DEFAULT_MAX_INSPECT_COLUMNS,
} from '../../../config.normalize.js'
import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import { datasetNotes, prepareDataSpec } from '../../../data/series-resolver.js'
import { isSpecPathAllowed, readableRoots } from './dataspec-roots.js'

/* ------------------------------------------------------------------ *
 * 常量（单一事实来源：inspect.js 从这里取值）
 * ------------------------------------------------------------------ */

/**
 * `format` 合法枚举（specs/06 §2.1）。
 * @type {readonly ['auto', 'csv', 'json', 'npz']}
 */
export const SUPPORTED_FORMATS = Object.freeze(/** @type {const} */ (['auto', 'csv', 'json', 'npz']))

/** 支持的文件扩展名（`format:'auto'` 时按它推断）。 */
export const SUPPORTED_EXTENSIONS = Object.freeze(/** @type {const} */ (['.csv', '.json', '.npz']))

/**
 * anomaly 词表（specs/06 §2.3），顺序即输出顺序。
 *
 * Python 侧的 `ANOMALY_ORDER` 必须与本表完全相同（`test/python/test_inspect.py` 有静态比对）；
 * 未知 code 不丢，但会写一条 warning——契约漂移必须能被看见。
 * @type {readonly string[]}
 */
export const ANOMALY_CODES = Object.freeze([
  'EMPTY_TIMESTAMP',
  'UNPARSEABLE_TIME_COLUMN',
  'NON_MONOTONIC_TIME',
  'DUPLICATE_TIMESTAMPS',
  'IRREGULAR_INTERVAL',
  'CONSTANT_COLUMN',
  'ALL_MISSING_COLUMN',
  'UNPARSEABLE_CELLS',
  'SUSPECT_SENTINEL',
  'NEGATIVE_VALUES',
  'EXTREME_VALUES',
  'RAGGED_ROWS',
  'COLUMN_LENGTH_MISMATCH',
])

/**
 * 模型可读描述（specs/06 §2.3 的 description 要求）。
 *
 * 口径：说清「看什么 / 不看什么 / 要哪些参数 / 输出哪些字段」，不堆营销词。
 * @type {string}
 */
export const INSPECT_DESCRIPTION = [
  '体检一份水文数据的可用性，只读：不算指标、不画图、不落产物、不改写输入。',
  '',
  '输入：input 给一个 DataSpec 对象（path 与 inline 二选一）。',
  '照抄下面两种写法即可 —— DataSpec 就是个对象，里面放 inline 数组或文件路径：',
  '  内联：{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }',
  '  文件：{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }',
  '',
  '- path：.csv / .json / .npz；相对路径按**会话工作目录**解析，解析后必须落在工作区内（越界拒绝）；',
  '- inline：直接给数字数组（长度 2..maxInlineSamples，默认 4096），此时只有一列、没有时间轴；',
  '- format 默认 auto（按扩展名推断），显式给 csv/json/npz 时忽略扩展名（例如 .txt 当 csv 读）；',
  '- timeColumn 指定时间列（缺省自动识别 time/date/日期 等列名）；',
  '- valueColumns 指定"数值列"（缺省=所有能整体解析为数字的列），负值/极端值/常量只在数值列上判；',
  '- delimiter 仅对 CSV 有效，必须单字符（支持 "\\t"），缺省按表头自动探测 , ; \\t |；',
  '- unit 只回显到数值列，不参与任何计算。',
  '',
  '返回：rows（数据行数）、timeRange（原文本首尾）、interval（最常见步长，如 1d / 3h / 30m）、',
  'columns（每列 name/type/unit/missingPct；只有数值列另有 min/max）与 columnsTotal/columnsTruncated',
  '（超过 maxInspectColumns 时只返回前 N 列）、anomalies（空时间、整列不可解析时间、时间倒退、重复时间戳、',
  '间隔不齐、常量列、全缺测列、不可解析单元格、疑似缺测哨兵、负值、极端值、字段数不齐、列长不一致）、warnings。',
  '',
  '边界：重复列名会直接 INVALID_INPUT（同名两列无法按名字稳定取列）；valueColumns 只接受数值列；',
  '数值列里偶发的 n/a/--- 不会让整列降级为 string，而是报 UNPARSEABLE_CELLS。',
  '',
  '缺测定义与 hydro_diagnose 一致：空值、NaN、inf，以及 n/a、NA、null、—、- 这类无法解析的值都算缺测',
  '（计入 missingPct，不参与 min/max）。因此同一份脏数据在体检与指标里结论一致。',
  'CSV 数据行字段数**多于**表头会直接失败（常见原因：千分位逗号没加引号）；少于表头记为 RAGGED_ROWS。',
  '极端值需要至少 1000 个有限值才判（否则 p99.9 没有实际意义），跳过时写 warning；'
    + '同类 warning 会按 code 聚合（带数量与示例），不会每列刷一条。',
  '超过 maxInspectColumns（默认 500）的宽表只返回前 N 列，并给 columnsTruncated/columnsTotal。',
  '环境未准备时会报 ENV_NOT_READY，先调用 hydro_workspace({action:"ensure"}) 再重试。',
  '',
  DECISION_GUIDE,
].join('\n')

/** 内联样本的硬下限（少于 2 个无法判断步长/常量等）。 */
const MIN_INLINE_SAMPLES = 2

/** 环境未就绪时统一的自救提示（specs/06 R17）。 */
const ENSURE_HINT = '调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'

/** DataSpec 里只作回显/列选择的字符串字段。 */
const DATA_SPEC_STRING_FIELDS = Object.freeze(['column', 'timeColumn', 'basinId', 'unit'])

/** 列类型枚举（specs/06 §2.4）。 */
const COLUMN_TYPES = Object.freeze(['number', 'time', 'string'])

/**
 * 环境**正在准备**时的提示（specs/04 §3.5 A7）：不得再让模型 `ensure`，那只会撞安装锁。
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
 * `env.status()` 里的准备中状态。
 * @typedef {object} ProvisioningStatus
 * @property {string|null} stage
 * @property {number|null} etaSeconds
 */

/* ------------------------------------------------------------------ *
 * 依赖契约
 * ------------------------------------------------------------------ */

/**
 * 注入依赖（测试注入假实现，生产由 `packages/hydroutils/index.js` 接线）。
 *
 * 注意：本工具**不使用** `artifacts`（只读、不落产物，specs/06 R16）。
 *
 * @typedef {object} InspectDeps
 * @property {{ maxInlineSamples?: number, maxInspectColumns?: number, allowDataOutsideWorkspace?: boolean, maxInputBytes?: number }} [config]
 * @property {{ status?: () => Promise<{ ready: boolean, hints?: string[], provisioning?: unknown }> }} [env]
 * @property {{ ensure?: (agent: unknown, signal?: unknown) => Promise<string|undefined> }} [workingDirectory]
 * @property {unknown} [agent]
 * @property {unknown} [signal]
 * @property {(options: { python: string, script: string, operation: string, params: Record<string, unknown> }) => Promise<{
 *   ok: true, data?: Record<string, unknown>, artifacts?: Array<Record<string, unknown>>, warnings?: string[]
 * }>} [invokePython]
 * @property {{ python: string, script: string }} [paths]
 */

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 执行一次 `hydro_inspect`。
 *
 * 顺序固定：参数校验 → 路径解析与边界 → 环境就绪 → 调 Python → 结果整形。
 * 参数错时**不触碰环境**（不起子进程、不读 runtime.json），模型拿到的是可立即
 * 修正的 `INVALID_INPUT`，而不是被环境问题掩盖。
 *
 * @param {unknown} args - 模型给出的原始入参（可能是 null / 非对象）。
 * @param {InspectDeps} deps - 注入的环境层、桥接层与路径。
 * @returns {Promise<{
 *   rows: number,
 *   timeRange: { start: string, end: string } | null,
 *   interval: string | null,
 *   columnsTotal: number,
 *   columnsTruncated: boolean,
 *   columns: Array<Record<string, any>>,
 *   anomalies: Array<Record<string, any>>,
 *   warnings: string[],
 * }>} specs/06 §2.2 定义的普通对象。
 * @throws {HydroToolError} `INVALID_INPUT`、`ENV_NOT_READY`、Python 侧透传的
 *   `DATA_PARSING_FAILED`，以及接线问题的 `INTERNAL`。
 */
export async function handleInspect(args, deps) {
  const input = isPlainObject(args) ? args : {}
  const safeDeps = isPlainObject(deps) ? deps : {}
  const maxInlineSamples = normalizeMaxInlineSamples(safeDeps.config?.maxInlineSamples)
  const allowOutside = normalizeAllowDataOutsideWorkspace(safeDeps.config?.allowDataOutsideWorkspace)
  const maxInputBytes = normalizeMaxInputBytes(safeDeps.config?.maxInputBytes)

  // 0. DataSpec 第三形态（specs/12 §2.4）：先把数据集物化成 CSV，再走原有校验。
  const preparedInput = await prepareDataSpec(input.input, safeDeps)

  // 1. 参数形状（R1–R5）
  const spec = assertInputSpec(preparedInput, maxInlineSamples)
  const usesInline = Array.isArray(spec.inline)
  const format = assertFormat(input.format, usesInline)
  // R3：format:'auto' 时按扩展名推断；不受支持的扩展名必须尽早拒绝
  assertExtensionSupported(spec.path, format)
  // delimiter 只对 CSV 有效：先算出"生效格式"（auto 时按扩展名推断），再据此校验
  const delimiter = assertDelimiter(input.delimiter, effectiveFormat(format, spec.path))
  const valueColumns = assertValueColumns(input.valueColumns)
  const timeColumn = assertOptionalString(input.timeColumn, 'timeColumn')
  const unit = assertOptionalString(input.unit, 'unit')

  // 2. 路径解析与边界（R8）：只在用 path 时才需要会话工作目录
  let resolved = spec
  /** @type {string|undefined} */
  let workspaceRoot
  if (typeof spec.path === 'string') {
    workspaceRoot = await resolveWorkspaceRoot(safeDeps)
    resolved = resolveSpecPath(spec, workspaceRoot, allowOutside, safeDeps.config)
  }

  // 3. 环境就绪（R17）
  await assertEnvironmentReady(safeDeps)

  // 4. 组装请求并调用 Python（R18）
  const { python, script } = assertWiring(safeDeps)
  /** @type {Record<string, unknown>} */
  const params = {
    input: compactSpec(resolved),
    format,
  }
  if (timeColumn !== undefined) params.timeColumn = timeColumn
  if (valueColumns !== undefined) params.valueColumns = valueColumns
  if (delimiter !== undefined) params.delimiter = delimiter
  if (unit !== undefined) params.unit = unit
  if (workspaceRoot !== undefined) {
    params.workspaceRoot = workspaceRoot
    params.allowDataOutsideWorkspace = allowOutside
    // 物化缓存（<cacheRoot>/series）必须在 Python 侧也得到豁免，否则
    // 数据集形态一旦真跑就报「path 越界」（真机事故）。
    const allowedRoots = readableRoots(safeDeps.config)
    if (allowedRoots.length > 0) params.allowedRoots = allowedRoots
    params.maxInputBytes = maxInputBytes
  }
  // 列数上限：JS 侧只负责下发（D4）。放在 workspaceRoot 之外，因为 inline 也要生效。
  params.maxColumns = normalizeMaxInspectColumns(safeDeps.config?.maxInspectColumns)

  /** @type {Record<string, unknown>} */
  let response
  try {
    response = await safeDeps.invokePython({ python, script, operation: 'inspect', params })
  } catch (error) {
    throw translateInvokeError(error)
  }

  // 5. 整形（TC-06-11）
  // 物化告警（例如"区间超出数据集范围，已裁剪"）并进 warnings：用户指定的区间与
  // 真正参与分析的区间不同，必须在结果里看得到。
  const notes = datasetNotes(preparedInput)
  if (notes.length > 0) {
    response.warnings = [...(Array.isArray(response.warnings) ? response.warnings : []), ...notes]
  }
  return shapeResult(response)
}

/**
 * 从可选服务取得会话工作目录（R8）。
 *
 * 服务缺失或返回非绝对路径时一律报错，不做"退回进程 cwd"的猜测——那正是旧缺陷的来源。
 *
 * @param {InspectDeps} deps
 * @returns {Promise<string>}
 * @throws {HydroToolError} `INTERNAL`（接线缺失或服务不可用）。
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
      {
        cause: error,
        details: { hint: '若会话目录已被删除，先切回一个存在的目录再重试。' },
      },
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
 * 把 DataSpec 的 `path` 解析成绝对路径并做**词法**边界检查（R8）。
 *
 * 权威校验在 Python 侧（`realpath` 后复核，能识别符号链接逃逸）；这里只保证下发
 * 的永远是绝对路径，并在明显越界时尽早给出可行动的 `INVALID_INPUT`。
 *
 * @param {Record<string, any>} spec
 * @param {string} workspaceRoot
 * @param {boolean} allowOutside
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INVALID_INPUT`（越界）。
 */
function resolveSpecPath(spec, workspaceRoot, allowOutside, config) {
  if (typeof spec.path !== 'string') return spec
  const absolute = isAbsolute(spec.path) ? resolvePath(spec.path) : resolvePath(workspaceRoot, spec.path)
  if (!isSpecPathAllowed(absolute, { workspaceRoot, allowOutside, config })) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `input.path 越界：${spec.path} 解析为 ${absolute}，不在会话工作区 ${workspaceRoot} 内。`,
      {
        details: {
          field: 'input.path',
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
 * 判断 `target` 是否就是 `root` 或位于其下。
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function isWithin(root, target) {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

/* ------------------------------------------------------------------ *
 * 参数校验
 * ------------------------------------------------------------------ */

/**
 * 校验 `input`（R1/R2/R6）。`input` 是 DataSpec 的子集：`path` 或 `inline` 二选一。
 *
 * @param {unknown} raw
 * @param {number} maxInlineSamples
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertInputSpec(raw, maxInlineSamples) {
  if (raw === undefined || raw === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      '缺少必需参数 input（要体检的数据）。',
      { details: { field: 'input', hint: '传 input:{path:"data.csv"} 或 input:{inline:[…]}。' } },
    )
  }
  if (!isPlainObject(raw)) {
    throw invalidField('input', `必须是对象（DataSpec），收到 ${describeType(raw)}。`)
  }

  const hasPath = raw.path !== undefined && raw.path !== null
  const hasInline = raw.inline !== undefined && raw.inline !== null
  if (hasPath && hasInline) {
    throw invalidField('input', '的 path 与 inline 只能二选一（清空其中一个后重试）。')
  }
  if (!hasPath && !hasInline) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'input 需要 path（.csv/.json/.npz 文件）或 inline（数字数组）之一。',
      { details: { field: 'input', hint: '数据不大时用 inline；否则先写文件再用 path。' } },
    )
  }

  /** @type {Record<string, any>} */
  const spec = {}
  if (hasPath) {
    const path = pickString(raw.path)
    if (path === undefined) {
      throw invalidField('input.path', '必须是非空字符串（可为相对路径）。')
    }
    spec.path = path
  }
  if (hasInline) {
    spec.inline = assertInline(raw.inline, maxInlineSamples)
  }
  for (const field of DATA_SPEC_STRING_FIELDS) {
    const value = raw[field]
    if (value === undefined || value === null) continue
    const picked = pickString(value)
    if (picked === undefined) {
      throw invalidField(`input.${field}`, '必须是非空字符串（不填表示不使用该字段）。')
    }
    spec[field] = picked
  }
  return spec
}

/**
 * 校验 `inline`（R6）：长度在 `[2, maxInlineSamples]`，元素必须是有限数。
 * @param {unknown} raw
 * @param {number} maxInlineSamples
 * @returns {number[]}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertInline(raw, maxInlineSamples) {
  if (!Array.isArray(raw)) {
    throw invalidField('input.inline', `必须是数字数组，收到 ${describeType(raw)}。`)
  }
  if (raw.length < MIN_INLINE_SAMPLES) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `input.inline 的样本数必须在 ${MIN_INLINE_SAMPLES}–${maxInlineSamples} 之间，收到 ${raw.length}。`,
      {
        details: {
          field: 'input.inline',
          min: MIN_INLINE_SAMPLES,
          max: maxInlineSamples,
          received: raw.length,
          hint: `至少给 ${MIN_INLINE_SAMPLES} 个样本；样本较多时改用 path。`,
        },
      },
    )
  }
  if (raw.length > maxInlineSamples) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `input.inline 的样本数必须在 ${MIN_INLINE_SAMPLES}–${maxInlineSamples} 之间，收到 ${raw.length}。`,
      {
        details: {
          field: 'input.inline',
          min: MIN_INLINE_SAMPLES,
          max: maxInlineSamples,
          received: raw.length,
          hint: `把数据写入 .csv/.json/.npz 后用 path 传入，或截断到 ${maxInlineSamples} 条以内。`,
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
        `input.inline 的每个元素必须是有限数字，第 ${index} 项为 ${describeValue(value)}。`,
        {
          details: {
            field: 'input.inline',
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

/**
 * 校验 `format`（R3）：大小写不敏感；`inline` 时只接受缺省或 `auto`。
 *
 * @param {unknown} raw
 * @param {boolean} usesInline
 * @returns {'auto'|'csv'|'json'|'npz'}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertFormat(raw, usesInline) {
  if (raw === undefined || raw === null) return 'auto'
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  const canonical = /** @type {readonly string[]} */ (SUPPORTED_FORMATS).includes(text)
    ? /** @type {'auto'|'csv'|'json'|'npz'} */ (text)
    : undefined
  if (canonical === undefined) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `format 必须是 ${[...SUPPORTED_FORMATS].join(' / ')} 之一，收到 ${describeValue(raw)}。`,
      {
        details: {
          field: 'format',
          allowed: [...SUPPORTED_FORMATS],
          hint: 'auto 按扩展名推断；显式给人格式时会无视扩展名（例如 .txt 当 csv 读）。',
        },
      },
    )
  }
  if (usesInline && canonical !== 'auto') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `input.inline 与 format:${canonical} 不能同时使用：内联数组没有"格式"概念。`,
      {
        details: {
          field: 'format',
          hint: '去掉 format（或置为 auto），或改用 path 指向真实文件。',
        },
      },
    )
  }
  return canonical
}

/**
 * 校验文件扩展名：`format:'auto'` 时必须能从扩展名推断出受支持的格式（R3）。
 *
 * 显式给了 `format` 就跳过——这允许 `.txt` 当 CSV 读（TC-06-06c），
 * 也让 `.npz` 文件可以不靠扩展名传进来。
 *
 * @param {unknown} path - DataSpec 的 path（inline 时为 undefined）。
 * @param {'auto'|'csv'|'json'|'npz'} format
 * @returns {void}
 * @throws {HydroToolError} `INVALID_INPUT`，message 列出支持的格式。
 */
function assertExtensionSupported(path, format) {
  if (format !== 'auto' || typeof path !== 'string') return
  const extension = extensionOf(path)
  if (/** @type {readonly string[]} */ (SUPPORTED_EXTENSIONS).includes(extension)) return
  const supported = [...SUPPORTED_EXTENSIONS].join(' / ')
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `input.path 的文件类型 ${extension === '' ? '（无扩展名）' : JSON.stringify(extension)} 不受支持；`
      + `只支持 ${supported}，或显式传 format（csv/json/npz）指定真实格式。`
      + '如果 path 指向的是目录，请给出目录里的具体数据文件。',
    {
      details: {
        field: 'input.path',
        supported: [...SUPPORTED_EXTENSIONS],
        allowedFormats: [...SUPPORTED_FORMATS],
        hint: `把数据导出为 ${supported} 之一；非标准扩展名请用 format 明确指定。`,
      },
    },
  )
}

/**
 * 计算**生效格式**：显式 `format` 优先，`auto` 时按扩展名推断，inline 时为 `undefined`。
 * @param {'auto'|'csv'|'json'|'npz'} format
 * @param {unknown} path
 * @returns {'csv'|'json'|'npz'|undefined}
 */
function effectiveFormat(format, path) {
  if (format !== 'auto') return format
  if (typeof path !== 'string') return undefined
  const extension = extensionOf(path)
  if (extension === '.csv') return 'csv'
  if (extension === '.json') return 'json'
  if (extension === '.npz') return 'npz'
  return undefined
}

/**
 * 取文件扩展名（小写、带点）；没有扩展名返回空串。
 *
 * 只看**最后一段文件名**，且要求点在段内（`.csv` 这类隐藏文件视为无扩展名），
 * 避免把无扩展名路径的最后一位字母当成扩展名。
 *
 * @param {string} path
 * @returns {string}
 */
function extensionOf(path) {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 ? base.slice(dot).toLowerCase() : ''
}

/**
 * 校验 `delimiter`（R4）：必须单字符（`"\\t"` 先解成 tab）；非 CSV 不得给。
 *
 * @param {unknown} raw
 * @param {'csv'|'json'|'npz'|undefined} format - **生效**格式（inline 时为 undefined）。
 * @returns {string|undefined}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertDelimiter(raw, format) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw === '') {
    throw invalidField('delimiter', '必须是单个字符（制表符可写 "\\t"）。')
  }
  const value = raw === '\\t' ? '\t' : raw
  if ([...value].length !== 1) {
    throw invalidField('delimiter', `必须是单个字符，收到 ${JSON.stringify(raw)}。`)
  }
  if (format !== 'csv') {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'delimiter 只对 CSV 有效；当前输入不是 CSV（或格式未知）。',
      {
        details: {
          field: 'delimiter',
          format,
          hint: 'CSV 才需要分隔符；JSON/NPZ 请去掉 delimiter，或把 format 设为 csv。',
        },
      },
    )
  }
  return value
}

/**
 * 校验 `valueColumns`（R5）：非空字符串数组，去重保序。
 * @param {unknown} raw
 * @returns {string[]|undefined}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertValueColumns(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) {
    throw invalidField('valueColumns', `必须是字符串数组，收到 ${describeType(raw)}。`)
  }
  if (raw.length === 0) {
    throw invalidField('valueColumns', '不能是空数组（省略即自动识别数值列）。')
  }
  /** @type {string[]} */
  const columns = []
  for (const item of raw) {
    const name = pickString(item)
    if (name === undefined) {
      throw invalidField('valueColumns', `的每个元素必须是非空字符串，收到 ${describeValue(item)}。`)
    }
    if (!columns.includes(name)) columns.push(name)
  }
  return columns
}

/**
 * 校验可选字符串字段（`timeColumn` / `unit`）。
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

/* ------------------------------------------------------------------ *
 * 环境与接线
 * ------------------------------------------------------------------ */

/**
 * 环境就绪检查（R17）。`env.status()` 自身失败也归为 `ENV_NOT_READY`：
 * 对模型而言"环境不可用"是同一件事，区别只在 hints 里说明原因。
 *
 * @param {InspectDeps} deps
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
    'Python 环境尚未就绪，无法体检数据（本工具不会自行安装环境）。',
    { details: { hints, hint: ENSURE_HINT } },
  )
}

/**
 * 从 `env.status()` 里取出准备中状态；`active !== true` 或形状不对时返回 null。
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
 * 校验接线（解释器 / 脚本 / invokePython）。
 * @param {InspectDeps} deps
 * @returns {{ python: string, script: string }}
 * @throws {HydroToolError} `INTERNAL`。
 */
function assertWiring(deps) {
  if (typeof deps.invokePython !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '体检工具未接线（缺少 deps.invokePython）。', {
      details: { hint: '这是接线问题；请检查插件装配顺序（bridge/invoke）。' },
    })
  }
  const python = pickString(deps.paths?.python)
  const script = pickString(deps.paths?.script)
  if (python === undefined || script === undefined) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '体检工具未接线（缺少解释器或脚本路径：deps.paths.python / deps.paths.script）。',
      { details: { hint: '这是接线问题；环境就绪后由 index.js 解析 venv 解释器路径。' } },
    )
  }
  return { python, script }
}

/**
 * 把桥接层异常翻译成工具层错误：已是 `HydroToolError` 的原样透传。
 * @param {unknown} error
 * @returns {HydroToolError}
 */
function translateInvokeError(error) {
  if (isHydroToolError(error)) return error
  return new HydroToolError(
    ERROR_CODES.INTERNAL,
    `调用 Python 体检脚本失败：${summarizeError(error)}。`,
    {
      cause: error,
      details: { hint: '检查 venv 解释器与 python/inspect_data.py 是否可执行；必要时重新 ensure。' },
    },
  )
}

/* ------------------------------------------------------------------ *
 * 结果整形
 * ------------------------------------------------------------------ */

/**
 * 把 Python 返回整形为 specs/06 §2.2。
 *
 * 健壮性口径（TC-06-11）：可疑字段一律降级而不是抛错——体检工具本身不该因为
 * 一个字段形状不对就整体失败；但**未知 anomaly code 要写 warning**，让契约漂移可见。
 *
 * @param {unknown} response
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INTERNAL`（信封异常）。
 */
function shapeResult(response) {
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

  /** @type {string[]} */
  const warnings = []
  warnings.push(...normalizeStringArray(response.warnings))

  const data = isPlainObject(response.data) ? response.data : null
  if (data === null) {
    warnings.push('Python 成功信封缺少 data 对象，已按空体检结果返回。')
  }
  if (data !== null) warnings.push(...normalizeStringArray(data.warnings))

  const rows = toCount(data?.rows)
  const interval = pickString(data?.interval) ?? null
  const timeRange = shapeTimeRange(data?.timeRange)
  const columns = shapeColumns(data?.columns, warnings)
  const anomalies = shapeAnomalies(data?.anomalies, warnings)

  if (data !== null && !Array.isArray(data.columns)) {
    warnings.push('Python 未返回 columns 数组，已按空列表处理。')
  }

  // D4：列数上限必须**显式声明**，绝不允许悄悄少列。
  // columnsTotal 取 Python 给的真实列数；缺省时退化为本次 columns.length。
  const reportedTotal = toCount(data?.columnsTotal)
  const columnsTotal = data !== null && reportedTotal > 0 ? reportedTotal : columns.length
  const columnsTruncated = data?.columnsTruncated === true || columnsTotal > columns.length

  return { rows, timeRange, interval, columnsTotal, columnsTruncated, columns, anomalies, warnings }
}

/**
 * 整形 `timeRange`：两个非空字符串才认，否则降级为 `null`。
 * @param {unknown} raw
 * @returns {{ start: string, end: string }|null}
 */
function shapeTimeRange(raw) {
  if (!isPlainObject(raw)) return null
  const start = pickString(raw.start)
  const end = pickString(raw.end)
  if (start === undefined || end === undefined) return null
  return { start, end }
}

/**
 * 整形 `columns`：丢弃非对象项；`missingPct` 夹到 0–100；`min`/`max` 非有限→`null`。
 *
 * @param {unknown} raw
 * @param {string[]} warnings - 就地追加
 * @returns {Array<Record<string, any>>}
 */
function shapeColumns(raw, warnings) {
  if (!Array.isArray(raw)) return []
  /** @type {Array<Record<string, any>>} */
  const columns = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const name = typeof item.name === 'string' ? item.name : ''
    let type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : ''
    if (!COLUMN_TYPES.includes(type)) {
      type = 'string'
    }
    /** @type {Record<string, any>} */
    const column = {
      name,
      type,
      missingPct: clampPercent(item.missingPct),
    }
    // 只有数值列才下发 min/max（specs/06 §2.2）：time/string 列给 null 会被读成
    // "最小值是 0"，缺键才明确表示"不是数值列"。
    if (type === 'number') {
      column.min = toFiniteOrNull(item.min)
      column.max = toFiniteOrNull(item.max)
    }
    const unit = pickString(item.unit)
    if (unit !== undefined) column.unit = unit
    columns.push(column)
  }
  return columns
}

/**
 * 整形 `anomalies`：丢弃没有 `code` 的项；未知 code 保留原文并写 warning。
 * @param {unknown} raw
 * @param {string[]} warnings - 就地追加
 * @returns {Array<Record<string, any>>}
 */
function shapeAnomalies(raw, warnings) {
  if (!Array.isArray(raw)) return []
  /** @type {Array<Record<string, any>>} */
  const anomalies = []
  const unknown = new Set()
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const code = pickString(item.code)
    if (code === undefined) continue
    /** @type {Record<string, any>} */
    const anomaly = {
      code,
      count: toCount(item.count),
      message: pickString(item.message) ?? code,
    }
    const column = pickString(item.column)
    if (column !== undefined) anomaly.column = column
    if (Array.isArray(item.examples)) {
      anomaly.examples = item.examples
        .filter((example) => typeof example === 'string' || typeof example === 'number')
        .map((example) => String(example))
    }
    if (Array.isArray(item.columnNames)) {
      anomaly.columnNames = normalizeStringArray(item.columnNames)
    }
    anomalies.push(anomaly)
    if (!/** @type {readonly string[]} */ (ANOMALY_CODES).includes(code)) unknown.add(code)
  }
  if (unknown.size > 0) {
    warnings.push(
      `Python 返回了未知的 anomaly code：${[...unknown].join('、')}；已原样保留并写进 warnings。`,
    )
  }
  return anomalies
}

/**
 * 只保留 DataSpec 的已知字段（未知字段不进信封，避免把模型笔误带给 Python）。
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

/* ------------------------------------------------------------------ *
 * 小工具：归一与摘要（纯函数）
 * ------------------------------------------------------------------ */

/**
 * `missingPct` 归一：有限数才采用，夹到 0–100 并保留 2 位小数。
 * @param {unknown} raw
 * @returns {number}
 */
function clampPercent(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value)) return 0
  const clamped = Math.min(Math.max(value, 0), 100)
  return Math.round(clamped * 100) / 100
}

/**
 * 有限数原样返回，其余（含 NaN/±Infinity/字符串）为 `null`。
 * @param {unknown} raw
 * @returns {number|null}
 */
function toFiniteOrNull(raw) {
  // Number(null) === 0：min/max 的 null 必须原样保留，否则"没有有限值"
  // 会变成 "最小值是 0"（用户实测 P1-b 的直接原因）。
  if (raw === null || raw === undefined) return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

/**
 * `maxInlineSamples` 归一：非正数或非数字回落默认值。
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeMaxInlineSamples(raw) {
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value < MIN_INLINE_SAMPLES) return DEFAULT_MAX_INLINE_SAMPLES
  return value
}

/**
 * `allowDataOutsideWorkspace` 归一：只有显式 `true` 才放宽（R8）。
 * @param {unknown} raw
 * @returns {boolean}
 */
function normalizeAllowDataOutsideWorkspace(raw) {
  return raw === true ? true : DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE
}

/**
 * `maxInspectColumns` 归一：正整数才采用，其余回落 500。
 *
 * 0/负数不能采用——那会截断成"零列"，返回一个看起来成功、其实什么都没说的结果。
 *
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeMaxInspectColumns(raw) {
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value < 1) return DEFAULT_MAX_INSPECT_COLUMNS
  return value
}

/**
 * `maxInputBytes` 归一：正数才采用，其余回落 256 MiB。
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeMaxInputBytes(raw) {
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_INPUT_BYTES
  return value
}

/**
 * 计数归一：只有有限非负数才算数，其余为 0。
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
 * 非空字符串原样返回，其余归一为 `undefined`（表示"未提供"）。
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
 * 构造字段级 `INVALID_INPUT`，message 里带上字段名。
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
 * 类型描述（用于报错文案）。
 * @param {unknown} value
 * @returns {string}
 */
function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 值摘要：字符串/数字原样，其余给 JSON 片段（截断到 40 字符）。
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
 * 单行异常摘要：中文提示 + 原始 message，超长截断避免刷屏。
 * @param {unknown} error
 * @returns {string}
 */
function summarizeError(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
