// @ts-check
/**
 * tools/diagnose.js — `hydro_diagnose` 的**注册层**（specs/07）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ observed: DataSpec, simulated: DataSpec, metrics?, missingPolicy? = 'error', timeRange?, dataset? }` |
 * | 输出 | `{ metrics, nValid, nMissing, nDropped, dataset?, observed, simulated, warnings }` |
 * | 边界 | **只出数**：不画图、不落产物、不读目录、不做单位换算 |
 *
 * 本文件只做三件事：参数 DSL、输出 JSON Schema、把执行委派给纯逻辑层。
 * 全部业务判断（参数校验、环境就绪、单位一致性、请求组装、结果整形、
 * Python 错误透传）都在 `./diagnose.logic.js`——那里零 DSH import，
 * 因此 `test/unit/diagnose.logic.test.mjs` 能在零依赖环境跑完 TC-07-01…12。
 *
 * 注册顺序：必须在 `hydro_workspace` **之后**——环境未就绪时，模型需要先有
 * `workspace({action:'ensure'})` 这个自救入口；本工具在环境未就绪时只报
 * ENV_NOT_READY，不会阻塞注册（specs/07 R11）。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/diagnose
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  DEFAULT_METRICS,
  DIAGNOSE_DESCRIPTION,
  MISSING_POLICIES,
  SUPPORTED_METRICS,
  handleDiagnose,
} from './diagnose.logic.js'
import { datasetSpecParameters } from './dataspec-params.js'

/**
 * 注入依赖：环境层、桥接层与路径（形状见 `diagnose.logic.js` 的 `DiagnoseDeps`）。
 * 本层只透传，不做校验。
 *
 * @typedef {import('./diagnose.logic.js').DiagnoseDeps} DiagnoseDeps
 */

/* ------------------------------------------------------------------ *
 * 参数 DSL
 * ------------------------------------------------------------------ */

/**
 * DataSpec 的字段表（spec §2.1）。嵌套对象必须显式声明 `additionalProperties`，
 * 否则 DSH 的 schema DSL 会把它当成"任意对象"。
 *
 * @returns {Record<string, any>}
 */
function dataSpecParameters() {
  return {
    ...datasetSpecParameters(),
    path: {
      type: 'string',
      description:
        '序列文件路径：相对路径按会话工作目录解析，解析后必须落在工作区内（越界拒绝，' +
        '除非配置允许）；支持 .csv / .json / .npz；与 inline 二选一。',
    },
    inline: {
      type: 'array',
      items: { type: 'number' },
      description: '内联数字数组（长度 2..maxInlineSamples，默认上限 4096）；与 path 二选一，缺测请改用文件表达。',
    },
    column: {
      type: 'string',
      description: '数值列名：CSV 表头列名 / JSON 键名 / npz 数组名；CSV 恰有两列时可省略。',
    },
    timeColumn: {
      type: 'string',
      description: '时间列名（可选）；两侧都有时间时按时间取交集对齐，缺省按 time/date/日期 自动识别。',
    },
    basinId: {
      type: 'string',
      description: '流域标识，仅回显，不参与计算。',
    },
    unit: {
      type: 'string',
      description: '计量单位，仅用于两侧一致性检查与回显（不一致会报 UNIT_MISMATCH）。',
    },
  }
}

/**
 * 构造 `hydro_diagnose` 的 DSH 工具定义（供注册层与静态检查复用）。
 *
 * @param {DiagnoseDeps} deps - 环境层、桥接层与解释器/脚本路径。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition} 可直接交给 `ctx.tools.register`。
 */
export function createDiagnoseToolDefinition(deps) {
  return defineTool({
    name: 'hydro_diagnose',
    description: DIAGNOSE_DESCRIPTION,
    parameters: {
      observed: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description: '观测序列（DataSpec 对象）：path 与 inline 二选一，例 {inline:[1,2,3],unit:"mm/d"} 或 {path:"data/obs.csv",column:"flow",timeColumn:"date"}。',
        properties: dataSpecParameters(),
      },
      simulated: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description: '模拟序列（DataSpec 对象）：形状同 observed，例 {path:"data/sim.csv",column:"flow"}；按时间或按位置配对。',
        properties: dataSpecParameters(),
      },
      metrics: {
        type: 'array',
        items: { type: 'string' },
        // 不写 enum：logic 层支持大小写归一并给出带支持列表的错误，比 schema 拒绝更有指导性
        description: `要计算的指标子集（大小写不敏感），可选 ${SUPPORTED_METRICS.join('、')}；省略即 ${DEFAULT_METRICS.join('/')}。`,
      },
      missingPolicy: {
        type: 'string',
        enum: [...MISSING_POLICIES],
        default: 'error',
        description: '缺测处理：error（默认，任一侧有 NaN/空值/n/a 这类无法解析的值即失败）或 drop（剔除缺测并在 nMissing 汇报）。',
      },
      timeRange: {
        type: 'array',
        items: { type: 'string' },
        description: '时间过滤区间 [起始日, 结束日]，格式 YYYY-MM-DD，两端含；在时间对齐之后执行。',
      },
      dataset: {
        type: 'string',
        description: '数据集标签，仅回显，本阶段不用于存储。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          metrics: {
            type: 'object',
            additionalProperties: true,
            required: true,
            description: '请求的指标及其数值（键为指标名；无法计算时为 null）。',
          },
          nValid: { type: 'integer', required: true, description: '参与计算的样本数。' },
          nMissing: { type: 'integer', required: true, description: '被剔除的缺测数（error 策略下有缺测即失败）。' },
          nDropped: {
            type: 'integer',
            required: true,
            description: '因时间对齐（无交集/重复时间戳）或 timeRange 而未参与计算的样本数。',
          },
          dataset: { type: 'string', description: '数据集标签（仅当调用方给出时回显）。' },
          observed: { ...sideSchema(), required: true, description: '观测序列摘要与回显。' },
          simulated: { ...sideSchema(), required: true, description: '模拟序列摘要与回显。' },
          warnings: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '非致命提示（按位置对齐、指标非有限值等）。',
          },
        },
      },
      // 面向模型：指标体积极小（几百字节），一次给全，不做截断。
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 纯计算：不写文件、不共享状态，可与同批其他调用并行（spec §2 边界）。
    isConcurrencySafe: true,
    async execute(args, exec) {
      // agent / signal 只用于解析会话工作目录（R15），logic 层不做 I/O 以外的事。
      return handleDiagnose(args, { ...deps, agent: exec?.agent, signal: exec?.signal })
    },
  })
}

/**
 * 单侧摘要的 schema（`observed` / `simulated` 共用）。
 * @returns {Record<string, any>}
 */
function sideSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      basinId: { type: 'string', required: true, description: '流域标识（未提供为空串）。' },
      unit: { type: 'string', required: true, description: '计量单位（未提供为空串）。' },
      samples: { type: 'integer', required: true, description: '该侧文件真实行数（不含表头、不含 timeRange 过滤）。' },
    },
  }
}

/* ------------------------------------------------------------------ *
 * 注册
 * ------------------------------------------------------------------ */

/**
 * 注册 `hydro_diagnose` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - cordis Context；通过 `ctx.tools` 注册。
 * @param {DiagnoseDeps} deps - 环境层、桥接层与解释器/脚本路径。
 * @returns {() => void} `ctx.tools.register` 返回的精确 disposer（调用即卸载工具）。
 */
export function registerDiagnoseTool(ctx, deps) {
  const definition = createDiagnoseToolDefinition(deps)
  return ctx.tools.register(definition)
}