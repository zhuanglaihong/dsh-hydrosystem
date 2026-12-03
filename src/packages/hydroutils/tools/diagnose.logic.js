// @ts-check
/**
 * tools/diagnose.logic.js — `hydro_diagnose` 的**纯逻辑**（specs/07）。
 *
 * 为什么单独一层（specs/README「纯核心 + 注入 I/O」）：
 *   - 本文件零第三方 import（只依赖仓库内零依赖的 `bridge/errors.js`），
 *     因此 `test/unit/diagnose.logic.test.mjs` 能在没有 DSH、没有 Python、
 *     没有 venv 的环境里跑完整的 TC-07-01…12。
 *   - `diagnose.js` 只保留 `defineTool` 包装与参数 DSL；`python/diagnose.py`
 *     负责真正的数值计算（R12：JS 侧只做参数归一、调用、结果整形）。
 *
 * 职责：
 *   1. 参数形状校验（R1、R2、R3、R10 及 spec §2.1 的字段/枚举）
 *   2. 单位一致性（R9）与环境就绪（R11）
 *   3. 组装请求并调用注入的 `invokePython`，把返回整形为 spec §2.2
 *   4. 透传 Python 侧错误码与 details（TC-07-11）
 *
 * **不做**：读写文件、起子进程、import `bridge/invoke`。I/O 一律由 `deps` 注入。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/diagnose.logic
 */

import { isAbsolute, resolve as resolvePath, sep } from 'node:path'
import { DECISION_GUIDE } from '../../../data/guidance.js'
import { planUnitConversion } from './unit-plan.js'

import {
  DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE,
  DEFAULT_MAX_INLINE_SAMPLES,
  DEFAULT_MAX_INPUT_BYTES,
} from '../../../config.normalize.js'
import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import { datasetNotes, prepareDataSpec } from '../../../data/series-resolver.js'
import { isSpecPathAllowed, readableRoots } from './dataspec-roots.js'

/* ------------------------------------------------------------------ *
 * 常量（单一事实来源：diagnose.js 从这里取值）
 * ------------------------------------------------------------------ */

/**
 * 支持的指标，顺序即 spec §2.3 的文档顺序。
 *
 * 与 `hydroutils.hydro_stat.stat_error_i` 的返回键一致；Python 侧内部统一调用
 * 它一次，再按请求取子集（spec §2.3）。
 *
 * @type {readonly ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']}
 */
export const SUPPORTED_METRICS = Object.freeze(
  /** @type {const} */ (['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']),
)

/** `metrics` 省略时的默认值（spec §2.1）。 */
export const DEFAULT_METRICS = Object.freeze(/** @type {const} */ (['NSE', 'KGE', 'RMSE']))

/**
 * `missingPolicy` 合法枚举（spec §2.1）。
 * @type {readonly ['error', 'drop']}
 */
export const MISSING_POLICIES = Object.freeze(/** @type {const} */ (['error', 'drop']))

/** 支持的文件扩展名（spec R3）。 */
export const SUPPORTED_EXTENSIONS = Object.freeze(/** @type {const} */ (['.csv', '.json', '.npz']))

/**
 * 模型可读描述。
 *
 * 放在 logic 层的原因与 `workspace.logic.js` 一致：`diagnose.js` 直接引用同一常量，
 * 避免两处文案漂移，也便于零依赖测试做静态断言（TC-07-12i）。
 *
 * 写作口径：说清「算什么 / 不做什么 / 缺测怎么处理 / 必需哪些参数」，不堆营销词。
 *
 * @type {string}
 */
export const DIAGNOSE_DESCRIPTION = [
  '计算观测与模拟序列的水文指标（模拟效果诊断），只输出数字：不画图、不落产物、不读目录、不做单位换算。',
  '',
  '指标（metrics 可给子集，默认 NSE/KGE/RMSE）：NSE、KGE、RMSE、Bias、ubRMSE、Corr、R2、FHV、FLV。',
  '',
  '输入：observed 与 simulated 各给一个 DataSpec 对象（path 与 inline 二选一）。',
  '照抄下面两种写法即可 —— DataSpec 就是个对象，里面放 inline 数组或文件路径：',
  '  内联：{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }',
  '  文件：{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }',
  '（observed 与 simulated 各一个这样的对象；不能直接传数字数组。）',
  '',
  '- path：.csv / .json / .npz 文件；相对路径按**会话工作目录**解析，解析后必须落在工作区内（越界会被拒绝）；',
  '- inline：直接给数字数组，长度 2..maxInlineSamples（默认 4096）；',
  '- CSV 用 column 指定数值列（文件恰有两列时自动识别），JSON 用键名，.npz 用数组名；',
  '- 可选 timeColumn 指定时间列；两侧都有时间时按时间取交集对齐。',
  '  没有时间列时按位置对齐，两侧**长度必须相等**，否则报 INVALID_INPUT（不会静默截断）。',
  '',
  '缺测策略：missingPolicy 默认 "error"，任一序列含 NaN/inf/空值即失败；改成 "drop" 则剔除缺测并在 nMissing 汇报。',
  '数值列里 n/a、NA、null、—、- 这类无法解析的值与空值同等对待（算缺测，不是格式错误）。',
  '同一侧出现重复时间戳时：error 直接失败（点名日期），drop 保留首条并在 nDropped 汇报丢弃数。',
  '',
  '可选参数：timeRange 为 ["YYYY-MM-DD","YYYY-MM-DD"]（两端含，对齐后过滤）；dataset/basinId 仅作标签回显。',
  '',
  '返回 metrics（仅请求的键，无法计算时为 null）、nValid、nMissing、nDropped',
  '（因时间无交集/重复时间/timeRange 未参与的行数），以及 observed/simulated 各侧文件真实行数。',
  '环境未准备时会报 ENV_NOT_READY，先调用 hydro_workspace({action:"ensure"}) 再重试。',
  '',
  DECISION_GUIDE,
].join('\n')

/** 内联样本的硬下限：少于 2 个样本无法算相关系数（spec R8）。 */
const MIN_INLINE_SAMPLES = 2

/** 环境未就绪时统一的自救提示（spec R11）。 */
const ENSURE_HINT = '调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'

/**
 * 环境**正在准备**时的提示（specs/04 §3.5 A7）。
 *
 * 后台自动准备已经在跑时，绝不能再让模型 `ensure`：那只会撞安装锁。
 * 这里给出的动作是「不动作」——等它装完再重试。
 *
 * @param {ProvisioningStatus} provisioning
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
 * `env.status()` 里的准备中状态（specs/04 §3.5 A3 / specs/05 §2.2）。
 * @typedef {object} ProvisioningStatus
 * @property {string|null} stage
 * @property {number|null} etaSeconds
 */

/** `YYYY-MM-DD` 形状校验（spec §2.1）。 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/* ------------------------------------------------------------------ *
 * 依赖契约
 * ------------------------------------------------------------------ */

/**
 * 注入依赖（测试注入假实现，生产由 `packages/hydroutils/index.js` 接线）。
 *
 * 注意 `invokePython` 是**收窄过的**桥接签名：接线层负责补上 `io` 与
 * `artifactDir`（diagnose 不落产物，仍需要一个合法目录给信封协议），
 * logic 层只关心 operation / params / 解释器路径。
 *
 * @typedef {object} DiagnoseDeps
 * @property {{ maxInlineSamples?: number, allowDataOutsideWorkspace?: boolean, maxInputBytes?: number }} [config] - 已解析配置。
 * @property {{ status?: () => Promise<{ ready: boolean, hints?: string[], provisioning?: unknown }> }} [env] - 环境层适配器。
 * @property {{ ensure?: (agent: unknown, signal?: unknown) => Promise<string|undefined> }} [workingDirectory]
 *   `ctx.get('workingDirectory')` 的收窄视图（**可选服务**）；`ensure` 返回会话工作目录。
 * @property {unknown} [agent] - 本次调用所属 Agent（原样交给 `workingDirectory.ensure`）。
 * @property {unknown} [signal] - 取消信号（原样交给 `workingDirectory.ensure`）。
 * @property {(options: { python: string, script: string, operation: string, params: Record<string, unknown> }) => Promise<{
 *   ok: true, data: Record<string, unknown>, artifacts?: Array<Record<string, unknown>>, warnings?: string[]
 * }>} [invokePython] - **成功时返回信封；失败时抛 `HydroToolError`**（bridge/invoke 的契约）。
 * @property {{ python: string, script: string }} [paths] - 解释器与脚本的绝对路径（接线层提供）。
 */

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 执行一次 `hydro_diagnose`。
 *
 * 顺序固定：参数校验 → 单位检查 → 路径解析与边界 → 环境就绪 → 调 Python → 结果整形。
 * 参数错时**不触碰环境**（不起子进程、不读 runtime.json），这样模型拿到的是
 * 可立即修正的 `INVALID_INPUT`，而不是被环境问题掩盖。
 *
 * @param {unknown} args - 模型给出的原始入参（可能是 null / 非对象）。
 * @param {DiagnoseDeps} deps - 注入的环境层、桥接层与路径。
 * @returns {Promise<{
 *   metrics: Record<string, number|null>,
 *   nValid: number,
 *   nMissing: number,
 *   nDropped: number,
 *   dataset?: string,
 *   observed: { basinId: string, unit: string, samples: number },
 *   simulated: { basinId: string, unit: string, samples: number },
 *   warnings: string[],
 * }>} spec §2.2 定义的普通对象（不是 ContentBlock）。
 * @throws {HydroToolError} `INVALID_INPUT`（参数形状/枚举/路径越界）、`UNIT_MISMATCH`（单位不一致）、
 *   `ENV_NOT_READY`（环境未就绪或状态读取失败）、Python 侧透传的 `DATA_PARSING_FAILED` 等。
 */
export async function handleDiagnose(args, deps) {
  const input = isPlainObject(args) ? args : {}
  const safeDeps = isPlainObject(deps) ? deps : {}
  const maxInlineSamples = normalizeMaxInlineSamples(safeDeps.config?.maxInlineSamples)
  const allowOutside = normalizeAllowDataOutsideWorkspace(safeDeps.config?.allowDataOutsideWorkspace)
  const maxInputBytes = normalizeMaxInputBytes(safeDeps.config?.maxInputBytes)

  // 0. DataSpec 第三形态（specs/12 §2.4）：先把两种序列各自物化成 CSV。
  const preparedObserved = await prepareDataSpec(input.observed, safeDeps)
  const preparedSimulated = await prepareDataSpec(input.simulated, safeDeps)

  // 1. 参数形状（R1 / R2 / R3 / R10、spec §2.1）
  const rawObserved = assertDataSpec(preparedObserved, 'observed', maxInlineSamples)
  const rawSimulated = assertDataSpec(preparedSimulated, 'simulated', maxInlineSamples)
  const metrics = assertMetrics(input.metrics)
  const missingPolicy = assertMissingPolicy(input.missingPolicy)
  const timeRange = assertTimeRange(input.timeRange)
  const dataset = pickString(input.dataset)
  if (input.dataset !== undefined && input.dataset !== null && typeof input.dataset !== 'string') {
    throw invalidField('dataset', '必须是字符串（仅作标签回显）。')
  }

  // 2. 单位一致性（R9 + 方案 A）：同族自动换算、跨族拒绝、无法确认写 warning
  const unitPlan = planDiagnoseUnits(rawObserved, rawSimulated)
  const unitWarnings = unitPlan.warnings

  // 3. 路径解析与边界（R15）：相对路径以会话工作目录为基准，解析成绝对路径再下发；
  //    工作目录服务缺失时**报错而不是猜测**（不退回进程 cwd）。
  const usesPath = typeof rawObserved.path === 'string' || typeof rawSimulated.path === 'string'
  let workspaceRoot
  let observed = rawObserved
  let simulated = rawSimulated
  if (usesPath) {
    workspaceRoot = await resolveWorkspaceRoot(safeDeps)
    observed = resolveSpecPath(rawObserved, 'observed', workspaceRoot, allowOutside, safeDeps.config)
    simulated = resolveSpecPath(rawSimulated, 'simulated', workspaceRoot, allowOutside, safeDeps.config)
  }

  // 4. 环境就绪（R11）：未就绪时绝不让 Python 去装环境
  await assertEnvironmentReady(safeDeps)

  // 5. 组装请求并调用 Python（R12）
  const { python, script } = assertWiring(safeDeps)
  /** @type {Record<string, unknown>} */
  const params = {
    observed: compactSpec(observed),
    simulated: compactSpec(simulated),
    metrics,
    missingPolicy,
  }
  if (unitPlan.observedScale !== 1) params.observedScale = unitPlan.observedScale
  if (unitPlan.simulatedScale !== 1) params.simulatedScale = unitPlan.simulatedScale
  if (timeRange !== undefined) params.timeRange = timeRange
  if (dataset !== undefined) params.dataset = dataset
  if (usesPath) {
    // Python 侧用同一个 root 做 realpath 复核（JS 只做词法检查，符号链接由它兜住）
    params.workspaceRoot = workspaceRoot
    params.allowDataOutsideWorkspace = allowOutside
    // 物化缓存（<cacheRoot>/series）必须在 Python 侧也得到豁免，否则
    // 数据集形态一旦真跑就报「path 越界」（真机事故）。
    const allowedRoots = readableRoots(safeDeps.config)
    if (allowedRoots.length > 0) params.allowedRoots = allowedRoots
    params.maxInputBytes = maxInputBytes
  }

  /** @type {Record<string, unknown>} */
  let response
  try {
    response = await safeDeps.invokePython({
      python,
      script,
      operation: 'diagnose',
      params,
    })
  } catch (error) {
    throw translateInvokeError(error)
  }

  // 6. 整形（TC-07-10）
  return shapeResult(response, {
    observed,
    simulated,
    metrics,
    dataset,
    warnings: [...unitWarnings, ...datasetNotes(preparedObserved), ...datasetNotes(preparedSimulated)],
  })
}

/**
 * 从可选服务取得会话工作目录（R15）。
 *
 * 服务是**可选**的（`ctx.get('workingDirectory')` 可能返回 undefined）：缺失或
 * `ensure` 失败时一律报错，不做"退回进程 cwd"的猜测——那正是旧缺陷的来源。
 *
 * @param {DiagnoseDeps} deps
 * @returns {Promise<string>} 绝对路径（已归一）。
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
 * 把 DataSpec 的 `path` 解析成绝对路径并做**词法**边界检查（R15）。
 *
 * 权威校验在 Python 侧（`realpath` 后复核，能识别符号链接逃逸）；这里只保证
 * 下发的永远是绝对路径，并在明显越界时尽早给出可行动的 `INVALID_INPUT`。
 *
 * @param {{ path?: string }} spec - 已通过参数校验的 DataSpec。
 * @param {'observed'|'simulated'} side - 参数名，用于报错定位。
 * @param {string} workspaceRoot - 会话工作目录（绝对路径）。
 * @param {boolean} allowOutside - 是否允许越界（config.allowDataOutsideWorkspace）。
 * @returns {Record<string, any>} 复制后的 DataSpec（path 为绝对路径）。
 * @throws {HydroToolError} `INVALID_INPUT`（越界）。
 */
function resolveSpecPath(spec, side, workspaceRoot, allowOutside, config) {
  if (typeof spec.path !== 'string') return spec
  const absolute = isAbsolute(spec.path) ? resolvePath(spec.path) : resolvePath(workspaceRoot, spec.path)
  if (!isSpecPathAllowed(absolute, { workspaceRoot, allowOutside, config })) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${side}.path 越界：${spec.path} 解析为 ${absolute}，不在会话工作区 ${workspaceRoot} 内。`,
      {
        details: {
          field: `${side}.path`,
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
 * 判断 `target` 是否就是 `root` 或位于其下（两者都应是已归一的绝对路径）。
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
 * DataSpec 的已知字段（顺序即输出顺序；未知字段一律丢弃，不进 Python）。
 * @type {readonly string[]}
 */
const DATA_SPEC_STRING_FIELDS = Object.freeze(['column', 'timeColumn', 'basinId', 'unit'])

/**
 * 校验并归一一个 DataSpec（R1 / R2 / R3 与 spec §2.1）。
 *
 * @param {unknown} raw - 原始 DataSpec（可能是 undefined / 数组 / 字符串）。
 * @param {'observed'|'simulated'} side - 参数名，用于报错定位。
 * @param {number} maxInlineSamples - 内联长度上限。
 * @returns {{ path?: string, inline?: number[], column?: string, timeColumn?: string, basinId?: string, unit?: string }}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
export function assertDataSpec(raw, side, maxInlineSamples) {
  if (raw === undefined || raw === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `缺少必需参数 ${side}（观测与模拟必须各给一份序列）。`,
      { details: { field: side, hint: 'observed 与 simulated 都必须提供，且各自给 path 或 inline。' } },
    )
  }
  if (!isPlainObject(raw)) {
    throw invalidField(side, `必须是对象（DataSpec），收到 ${describeType(raw)}。`)
  }

  const hasPath = raw.path !== undefined && raw.path !== null
  const hasInline = raw.inline !== undefined && raw.inline !== null
  if (hasPath && hasInline) {
    throw invalidField(side, '的 path 与 inline 只能二选一（清空其中一个后重试）。')
  }
  if (!hasPath && !hasInline) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${side} 需要 path（.csv/.json/.npz 文件）或 inline（数字数组）之一。`,
      { details: { field: side, hint: '序列较少时用 inline；否则先写文件再用 path。' } },
    )
  }

  /** @type {{ path?: string, inline?: number[], column?: string, timeColumn?: string, basinId?: string, unit?: string }} */
  const spec = {}

  if (hasPath) {
    const path = pickString(raw.path)
    if (path === undefined) {
      throw invalidField(`${side}.path`, '必须是非空字符串（可为相对路径）。')
    }
    assertSupportedExtension(path, side)
    spec.path = path
  }

  if (hasInline) {
    spec.inline = assertInline(raw.inline, side, maxInlineSamples)
  }

  for (const field of DATA_SPEC_STRING_FIELDS) {
    const value = raw[field]
    if (value === undefined || value === null) continue
    const picked = pickString(value)
    if (picked === undefined) {
      throw invalidField(`${side}.${field}`, '必须是非空字符串（不填表示不使用该字段）。')
    }
    spec[/** @type {'column'|'timeColumn'|'basinId'|'unit'} */ (field)] = picked
  }

  return spec
}

/**
 * 校验文件扩展名（R3）。
 *
 * @param {string} path
 * @param {string} side
 * @returns {void}
 * @throws {HydroToolError} `INVALID_INPUT`，message 列出支持的扩展名。
 */
function assertSupportedExtension(path, side) {
  const raw = extensionOf(path)
  if (supportedExtensionList().includes(raw)) return
  const supported = supportedExtensionList().join(' / ')
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `${side}.path 的文件类型 ${raw === '' ? '（无扩展名）' : JSON.stringify(raw)} 不受支持；`
      + '如果 path 指向的是目录，请给出目录里的具体数据文件；' +
      `只支持 ${supported}。`,
    {
      details: {
        field: `${side}.path`,
        supported: supportedExtensionList(),
        hint: `把序列导出为 ${supported} 之一后再传入；Excel 文件请先另存为 CSV。`,
      },
    },
  )
}

/**
 * 取文件扩展名（小写、带点）；没有扩展名返回空串。
 *
 * 不能用 `path.slice(path.lastIndexOf('.'))`：无点路径会得到 `path.slice(-1)`，
 * 于是 `.../obs` 的"扩展名"被报成 `"s"`（历史缺陷）。这里只看**最后一段文件名**，
 * 且要求点在段内（`'.csv'` 这类隐藏文件视为无扩展名）。
 *
 * @param {string} path
 * @returns {string}
 */
function extensionOf(path) {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  // 点在段首（`.csv` 隐藏文件）或在段尾（`obs.`）都不算扩展名
  return dot > 0 && dot < base.length - 1 ? base.slice(dot).toLowerCase() : ''
}

/**
 * 校验 inline 数组（R2）：长度在 [2, maxInlineSamples]，元素必须是有限数。
 *
 * @param {unknown} raw
 * @param {string} side
 * @param {number} maxInlineSamples
 * @returns {number[]}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertInline(raw, side, maxInlineSamples) {
  if (!Array.isArray(raw)) {
    throw invalidField(`${side}.inline`, `必须是数字数组，收到 ${describeType(raw)}。`)
  }
  if (raw.length < MIN_INLINE_SAMPLES) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${side}.inline 的样本数必须在 ${MIN_INLINE_SAMPLES}–${maxInlineSamples} 之间，收到 ${raw.length}。`,
      {
        details: {
          field: `${side}.inline`,
          min: MIN_INLINE_SAMPLES,
          max: maxInlineSamples,
          received: raw.length,
          hint: `至少给 ${MIN_INLINE_SAMPLES} 个样本（1 个样本算不出相关系数）；样本较多时改用 path。`,
        },
      },
    )
  }
  if (raw.length > maxInlineSamples) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${side}.inline 的样本数必须在 ${MIN_INLINE_SAMPLES}–${maxInlineSamples} 之间，收到 ${raw.length}。`,
      {
        details: {
          field: `${side}.inline`,
          min: MIN_INLINE_SAMPLES,
          max: maxInlineSamples,
          received: raw.length,
          hint: `把序列写入 .csv/.json/.npz 后用 path 传入，或截断到 ${maxInlineSamples} 条以内。`,
        },
      },
    )
  }

  /** @type {number[]} */
  const values = []
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index]
    // JSON 无法表达 NaN/Infinity；非有限数说明上游已经出错，直接拒绝而不是悄悄替换
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `${side}.inline 的每个元素必须是有限数字，第 ${index} 项为 ${describeValue(value)}。`,
        {
          details: {
            field: `${side}.inline`,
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
 * 校验并归一 `metrics`（R10）：大小写不敏感、去重、保持请求顺序。
 *
 * @param {unknown} raw
 * @returns {string[]} 规范化后的指标名（`SUPPORTED_METRICS` 中的写法）。
 * @throws {HydroToolError} `INVALID_INPUT`，message 与 details 都列出支持集合。
 */
function assertMetrics(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_METRICS]
  if (!Array.isArray(raw)) {
    throw invalidField('metrics', `必须是字符串数组，收到 ${describeType(raw)}。`)
  }
  if (raw.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      'metrics 至少需要一项；省略即默认 NSE/KGE/RMSE。',
      {
        details: {
          field: 'metrics',
          allowed: [...SUPPORTED_METRICS],
          hint: '省略 metrics 使用默认三项，或从支持列表里挑一项以上。',
        },
      },
    )
  }

  /** @type {string[]} */
  const metrics = []
  for (const item of raw) {
    const canonical = typeof item === 'string' ? canonicalMetric(item) : undefined
    if (canonical === undefined) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `未知指标 ${describeValue(item)}；支持的指标：${supportedMetricList()}。`,
        {
          details: {
            field: 'metrics',
            allowed: [...SUPPORTED_METRICS],
            hint: '指标名大小写不敏感，但必须是支持列表中的一项。',
          },
        },
      )
    }
    if (!metrics.includes(canonical)) metrics.push(canonical)
  }
  return metrics
}

/**
 * 校验 `missingPolicy`（spec §2.1）。
 * @param {unknown} raw
 * @returns {'error'|'drop'}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertMissingPolicy(raw) {
  if (raw === undefined || raw === null) return 'error'
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (/** @type {readonly string[]} */ (MISSING_POLICIES).includes(value)) {
    return /** @type {'error'|'drop'} */ (value)
  }
  throw new HydroToolError(
    ERROR_CODES.INVALID_INPUT,
    `missingPolicy 必须是 error 或 drop，收到 ${describeValue(raw)}。`,
    {
      details: {
        field: 'missingPolicy',
        allowed: [...MISSING_POLICIES],
        hint: '默认 error（有缺测即失败）；确认要剔除缺测时传 "drop"。',
      },
    },
  )
}

/**
 * 校验 `timeRange`（spec §2.1 / R6）：两个 `YYYY-MM-DD`，起点不晚于终点。
 *
 * @param {unknown} raw
 * @returns {[string, string]|undefined}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertTimeRange(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw invalidField('timeRange', '必须是 [起始日, 结束日] 两个字符串，格式 YYYY-MM-DD。')
  }
  const [start, end] = raw.map((item) => (typeof item === 'string' ? item.trim() : ''))
  if (!DATE_PATTERN.test(start) || !DATE_PATTERN.test(end)) {
    throw invalidField(
      'timeRange',
      `两个日期都必须是 YYYY-MM-DD 格式，收到 ${describeValue(raw)}。`,
    )
  }
  if (start > end) {
    throw invalidField(
      'timeRange',
      `起止顺序颠倒：起始日 ${start} 晚于结束日 ${end}。`,
    )
  }
  return [start, end]
}

/**
 * 常见的计量单位别名 → 规范写法（spec R9 的「常见写法视为同一单位」）。
 *
 * 建表而不是做量纲推导：水文里实际会遇到的写法很有限，显式表最不容易误判。
 * 未收录的写法保留原文（小写、去空白），因此只会「无法确认」而不会被当成等价。
 * @type {ReadonlyMap<string, string>}
 */
const UNIT_ALIASES = new Map([
  ['mm/d', 'mm/day'], ['mm/day', 'mm/day'], ['mmd-1', 'mm/day'], ['mm/d-1', 'mm/day'],
  ['mmd^-1', 'mm/day'], ['mmday-1', 'mm/day'], ['mm·d-1', 'mm/day'],
  ['cm/d', 'cm/day'], ['cm/day', 'cm/day'], ['cmd-1', 'cm/day'], ['cm/d-1', 'cm/day'],
  ['m/d', 'm/day'], ['m/day', 'm/day'], ['md-1', 'm/day'], ['m/d-1', 'm/day'],
  ['in/d', 'in/day'], ['in/day', 'in/day'], ['ind-1', 'in/day'], ['in/d-1', 'in/day'],
  ['m3/s', 'm3/s'], ['m^3/s', 'm3/s'], ['m3s-1', 'm3/s'], ['m3/s-1', 'm3/s'], ['cms', 'm3/s'],
  ['l/s', 'l/s'], ['l/s-1', 'l/s'], ['ls-1', 'l/s'],
  ['ft3/s', 'ft3/s'], ['cfs', 'ft3/s'], ['ft^3/s', 'ft3/s'],
  ['mm', 'mm'], ['cm', 'cm'], ['m', 'm'], ['in', 'in'], ['inch', 'in'], ['inches', 'in'],
])

/**
 * 单位一致性（R9，方案 A：保持原生单位 + 同族自动换算 + 跨族拒绝）。
 *
 * 真机实测过"静默混算"的后果：观测 m^3/s、模拟 mm/d 原样计算，NSE 变成 -0.616，
 * 看起来像"模型很差"而不像"单位错了"。所以这一层必须给出确定结论：
 *   1. 同族（体积流量 / 深度速率 / 绝对深度）→ 把两侧折算到观测一侧的单位，
 *      系数随请求下发（`observedScale` / `simulatedScale`），Python 读完数据即乘。
 *   2. 跨族（m^3/s ↔ mm/d）需要流域面积 → 插件不猜，`UNIT_MISMATCH` + 两条出路。
 *   3. 未收录写法且两侧文本不同 → 不阻断，只 warning（无法确认是否等价）。
 *
 * @param {{unit?: string}} observed
 * @param {{unit?: string}} simulated
 * @returns {{ observedScale: number, simulatedScale: number, warnings: string[] }}
 * @throws {HydroToolError} `UNIT_MISMATCH`（跨族）。
 */
function planDiagnoseUnits(observed, simulated) {
  /** @type {import('./unit-plan.js').UnitPlan} */
  let plan
  try {
    plan = planUnitConversion([observed.unit, simulated.unit], {
      // 用本文件更全的别名表（含 cm/m、mmd-1 等），两个工具对同一份数据不能给出不同结论。
      normalize: normalizeUnit,
      labelFor: (index) => (index === 0 ? 'observed' : 'simulated'),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'UnitFamilyMismatch') {
      const details = /** @type {any} */ (error)?.details
      throw new HydroToolError(
        ERROR_CODES.UNIT_MISMATCH,
        `观测单位 ${observed.unit} 与模拟单位 ${simulated.unit} 跨了不同量纲，无法直接比较；`
          + '体积流量（m^3/s）与深度速率（mm/d）互换需要流域面积。',
        {
          details: {
            ...details,
            observedUnit: observed.unit,
            simulatedUnit: simulated.unit,
            hint: '两条出路：①用 hydro_convert 带 area 把其中一侧换算成另一侧的单位；'
              + '②先自行换算好、在两侧写同一个单位再算指标。',
          },
        },
      )
    }
    throw error
  }

  const warnings = [...plan.warnings]
  const provided = [observed.unit, simulated.unit].filter((unit) => typeof unit === 'string' && unit.trim() !== '')
  if (provided.length === 2 && plan.unknown.length > 0) {
    const left = normalizeUnit(observed.unit)
    const right = normalizeUnit(simulated.unit)
    if (left !== right) {
      warnings.push(
        `两侧单位写法不同（${observed.unit} vs ${simulated.unit}）且无法确认是否等价；`
          + '已按原始数值计算，请先确认单位一致。',
      )
    }
  }
  return {
    observedScale: plan.scaleOf(observed.unit),
    simulatedScale: plan.scaleOf(simulated.unit),
    warnings,
  }
}

/**
 * 环境就绪检查（R11）。
 *
 * `env.status()` 自身失败也归为 `ENV_NOT_READY`：对模型而言"环境不可用"是同一件事，
 * 区别只在 hints 里说明原因，避免把可自救的状态问题炸成 INTERNAL。
 *
 * @param {DiagnoseDeps} deps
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
      {
        cause: error,
        details: { hints: [ENSURE_HINT], hint: ENSURE_HINT },
      },
    )
  }

  if (isPlainObject(status) && status.ready === true) return

  const hints = normalizeStringArray(isPlainObject(status) ? status.hints : undefined)
  const provisioning = normalizeProvisioningStatus(status)

  // A7：后台自动准备已在跑 → 只报告进度，**不得**要求用户再发起一次准备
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
    'Python 环境尚未就绪，无法计算指标（本工具不会自行安装环境）。',
    { details: { hints, hint: ENSURE_HINT } },
  )
}

/**
 * 从 `env.status()` 里取出准备中状态；`active !== true` 或形状不对时返回 null。
 *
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

/* ------------------------------------------------------------------ *
 * 调用与整形
 * ------------------------------------------------------------------ */

/**
 * 校验接线（解释器 / 脚本 / invokePython）。缺失属装配问题，归 INTERNAL。
 *
 * @param {DiagnoseDeps} deps
 * @returns {{ python: string, script: string }}
 * @throws {HydroToolError} `INTERNAL`。
 */
function assertWiring(deps) {
  if (typeof deps.invokePython !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '诊断工具未接线（缺少 deps.invokePython）。', {
      details: { hint: '这是接线问题；请检查插件装配顺序（bridge/invoke）。' },
    })
  }
  const python = pickString(deps.paths?.python)
  const script = pickString(deps.paths?.script)
  if (python === undefined || script === undefined) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '诊断工具未接线（缺少解释器或脚本路径：deps.paths.python / deps.paths.script）。',
      { details: { hint: '这是接线问题；环境就绪后由 index.js 解析 venv 解释器路径。' } },
    )
  }
  return { python, script }
}

/**
 * 把桥接层异常翻译成工具层错误：已是 `HydroToolError` 的原样透传（TC-07-11）。
 *
 * @param {unknown} error
 * @returns {HydroToolError}
 */
function translateInvokeError(error) {
  if (isHydroToolError(error)) return error
  return new HydroToolError(
    ERROR_CODES.INTERNAL,
    `调用 Python 诊断脚本失败：${summarizeError(error)}。`,
    {
      cause: error,
      details: { hint: '检查 venv 解释器与 python/diagnose.py 是否可执行；必要时重新 ensure。' },
    },
  )
}

/**
 * 把 Python 返回整形为 spec §2.2（TC-07-10）。
 *
 * 整形口径：
 *   - `metrics` 只保留请求的键（顺序同请求）；Python 已降级的 `null` **原样保留**
 *     （它已给出解释性 warning，不再补一条"未返回"的假 warning）；只有缺少键或
 *     值不是数字时才补 null + warning；
 *   - `nValid` / `nMissing` / `nDropped` 取 Python 计数，缺失时降级为 0；
 *   - `dataset` 只在调用方给了时回显（spec §2.2）；
 *   - 两侧摘要的 `basinId` / `unit` 以 JS 侧入参为准，`samples` 取 Python 的
 *     文件真实行数。
 *
 * `invokePython` 的契约是「成功返回信封、失败抛 HydroToolError」：因此这里
 * `ok !== true` 只可能是桥接层实现违约，按 INTERNAL 处理（没有可达的 ok:false 分支）。
 *
 * @param {unknown} response - `invokePython` 的返回值。
 * @param {{ observed: Record<string, any>, simulated: Record<string, any>, metrics: string[], dataset?: string, warnings?: string[] }} request
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INTERNAL`（信封异常）。
 */
function shapeResult(response, request) {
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
  if (!isPlainObject(response.data)) {
    throw new HydroToolError(ERROR_CODES.INTERNAL, 'Python 成功信封缺少 data 对象。', {
      details: { hint: '这是信封协议问题；请检查 python/diagnose.py 的输出。' },
    })
  }

  const data = response.data
  const rawMetrics = isPlainObject(data.metrics) ? data.metrics : {}
  /** @type {string[]} */
  const warnings = []
  warnings.push(...normalizeStringArray(request.warnings))
  warnings.push(...normalizeStringArray(response.warnings))
  warnings.push(...normalizeStringArray(data.warnings))

  /** @type {Record<string, number|null>} */
  const metrics = {}
  for (const name of request.metrics) {
    const value = rawMetrics[name]
    if (value === null) {
      // Python 已经解释过原因（如观测全零时 KGE 无定义），不要再补假 warning
      metrics[name] = null
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      metrics[name] = value
      continue
    }
    metrics[name] = null
    warnings.push(`Python 未返回指标 ${name} 的有限数值，已置为 null。`)
  }

  /** @type {Record<string, any>} */
  const result = {
    metrics,
    nValid: toCount(data.nValid),
    nMissing: toCount(data.nMissing),
    nDropped: toCount(data.nDropped),
  }
  if (request.dataset !== undefined) result.dataset = request.dataset
  result.observed = shapeSide(data.observed, request.observed)
  result.simulated = shapeSide(data.simulated, request.simulated)
  result.warnings = warnings
  return result
}

/**
 * 组装一侧的摘要（spec §2.2 的 `observed` / `simulated`）。
 *
 * `samples` 用 Python 给的**该侧文件真实行数**（不含表头、不含 timeRange 过滤，
 * 也不是对齐后的长度）；Python 没给时退化为内联数组长度，避免报一个不存在的 0。
 *
 * @param {unknown} rawSide - Python 返回的一侧块。
 * @param {Record<string, any>} spec - JS 侧归一后的 DataSpec。
 * @returns {{ basinId: string, unit: string, samples: number }}
 */
function shapeSide(rawSide, spec) {
  const side = isPlainObject(rawSide) ? rawSide : {}
  const fallbackSamples = Array.isArray(spec.inline) ? spec.inline.length : 0
  const samples = Number.isFinite(Number(side.samples)) ? Number(side.samples) : fallbackSamples
  return {
    basinId: pickString(spec.basinId) ?? '',
    unit: pickString(spec.unit) ?? '',
    samples,
  }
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
 * 指标名归一：大小写不敏感映射到规范写法；未知返回 undefined。
 * @param {string} value
 * @returns {string|undefined}
 */
function canonicalMetric(value) {
  const lowered = value.trim().toLowerCase()
  if (lowered === '') return undefined
  return /** @type {readonly string[]} */ (SUPPORTED_METRICS)
    .find((metric) => metric.toLowerCase() === lowered)
}

/** @returns {string} 支持指标的中文顿号列表。 */
function supportedMetricList() {
  return [...SUPPORTED_METRICS].join('、')
}

/** @returns {string[]} 支持的扩展名（带点）。 */
function supportedExtensionList() {
  return [...SUPPORTED_EXTENSIONS]
}

/**
 * 单位比较用归一：trim + 小写，空白视为"未提供"。
 * @param {unknown} value
 * @returns {string|undefined}
 */
function normalizeUnit(value) {
  const text = pickString(value)
  if (text === undefined) return undefined
  const lowered = text.toLowerCase().replace(/\s+/g, '')
  return UNIT_ALIASES.get(lowered) ?? lowered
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
 * `allowDataOutsideWorkspace` 归一：只有显式 `true` 才放宽（R15）。
 * @param {unknown} raw
 * @returns {boolean}
 */
function normalizeAllowDataOutsideWorkspace(raw) {
  return raw === true ? true : DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE
}

/**
 * `maxInputBytes` 归一：正数才采用，其余回落 256 MiB（spec §5）。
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
 * 类型描述（用于报错文案，避免把对象整段塞进 message）。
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