// @ts-check
/**
 * tools/inspect.js — `hydro_inspect` 的**注册层**（specs/06）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ input: DataSpec, format?, timeColumn?, valueColumns?, delimiter?, unit? }` |
 * | 输出 | `{ rows, timeRange, interval, columns, anomalies, warnings }` |
 * | 边界 | **只读**：不算指标、不画图、不落产物、不改写输入 |
 *
 * 本文件只做三件事：参数 DSL、输出 JSON Schema、把执行委派给纯逻辑层。
 * 全部业务判断（参数校验、路径解析、环境就绪、请求组装、结果整形、Python
 * 错误透传）都在 `./inspect.logic.js`——那里零 DSH import，因此
 * `test/unit/inspect.logic.test.mjs` 能在零依赖环境跑完 TC-06-01…14。
 *
 * 注册顺序：在 `hydro_diagnose` 之后（两者都是只读工具，互不依赖）；
 * 环境未就绪时本工具只报 `ENV_NOT_READY`，不阻塞注册（specs/06 R17）。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/inspect
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  ANOMALY_CODES,
  INSPECT_DESCRIPTION,
  SUPPORTED_FORMATS,
  handleInspect,
} from './inspect.logic.js'
import { datasetSpecParameters } from './dataspec-params.js'

/**
 * 注入依赖：环境层、桥接层与路径（形状见 `inspect.logic.js` 的 `InspectDeps`）。
 * 本层只透传，不做校验。
 *
 * @typedef {import('./inspect.logic.js').InspectDeps} InspectDeps
 */

/* ------------------------------------------------------------------ *
 * 参数 DSL
 * ------------------------------------------------------------------ */

/**
 * `input`（DataSpec 子集）的字段表（specs/06 §2.1）。
 *
 * `column`/`timeColumn`/`unit` 保留为**兼容字段**：顶层同名参数优先，留给
 * 直接用 `{path, column}` 习惯的调用方；优先级由 Python 侧解析生效值。
 *
 * @returns {Record<string, any>}
 */
function inputSpecParameters() {
  return {
    ...datasetSpecParameters(),
    path: {
      type: 'string',
      description:
        '数据文件路径：相对路径按会话工作目录解析，解析后必须落在工作区内（越界拒绝，' +
        '除非配置允许）；支持 .csv / .json / .npz；与 inline 二选一。',
    },
    inline: {
      type: 'array',
      items: { type: 'number' },
      description: '内联数字数组（长度 2..maxInlineSamples，默认上限 4096）；与 path 二选一，缺测请改用文件表达。',
    },
    column: {
      type: 'string',
      description: '兼容字段：等价于 valueColumns:[column]（顶层 valueColumns 优先）。',
    },
    timeColumn: {
      type: 'string',
      description: '兼容字段：时间列名（顶层 timeColumn 优先）。',
    },
    basinId: {
      type: 'string',
      description: '流域标识，仅回显，不参与体检。',
    },
    unit: {
      type: 'string',
      description: '兼容字段：计量单位（顶层 unit 优先），只回显到数值列。',
    },
  }
}

/** `oneOf` 形式的可空字符串（与 workspace.js 的写法一致）。 */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
}

/** 单列画像的 schema。 */
function columnSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', required: true, description: '列名（CSV 表头 / JSON 键 / npz 数组名）。' },
      type: { type: 'string', required: true, description: '列类型：number / time / string。' },
      unit: { type: 'string', description: '计量单位（仅当调用方给了 unit 且该列是数值列）。' },
      missingPct: { type: 'number', required: true, description: '缺测比例（百分数，0–100，保留 2 位小数）。' },
      min: { ...ONE_OF_NUMBER, description: '有限值最小值；仅数值列下发。没有任何有限值时为 null 或缺键，绝不为 0。' },
      max: { ...ONE_OF_NUMBER, description: '有限值最大值；仅数值列下发。没有任何有限值时为 null 或缺键，绝不为 0。' },
    },
  }
}

/** 可空数字。 */
const ONE_OF_NUMBER = { oneOf: [{ type: 'number' }, { type: 'null' }] }

/** 一条 anomaly 的 schema。 */
function anomalySchema() {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      code: { type: 'string', required: true, description: `异常类型：${ANOMALY_CODES.join(' / ')}。` },
      count: { type: 'number', required: true, description: '命中数量（整数，截断取整）。' },
      message: { type: 'string', required: true, description: '人类可读说明。' },
      column: { type: 'string', description: '涉及的列（列类异常才有）。' },
      examples: { type: 'array', items: { type: 'string' }, description: '少量示例（时间戳 / 数值 / 行号）。' },
      columnNames: { type: 'array', items: { type: 'string' }, description: '涉及的列名（列长不一致时）。' },
    },
  }
}

/**
 * 构造 `hydro_inspect` 的 DSH 工具定义（供注册层与静态检查复用）。
 *
 * @param {InspectDeps} deps - 环境层、桥接层与解释器/脚本路径。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition}
 */
export function createInspectToolDefinition(deps) {
  return defineTool({
    name: 'hydro_inspect',
    description: INSPECT_DESCRIPTION,
    parameters: {
      input: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description: '要体检的数据（DataSpec）：path 与 inline 二选一。',
        properties: inputSpecParameters(),
      },
      format: {
        type: 'string',
        enum: [...SUPPORTED_FORMATS],
        default: 'auto',
        description: '输入格式：auto（按扩展名推断）/ csv / json / npz。显式给出时忽略扩展名。',
      },
      timeColumn: {
        type: 'string',
        description: '时间列列名；缺省按 time/date/日期 等列名自动识别。没有时间列时跳过时间轴体检。',
      },
      valueColumns: {
        type: 'array',
        items: { type: 'string' },
        description:
          '数值列列名（缺省=所有能整体解析为数字的列）。负值/极端值/常量/全缺测只在这些列上判；' +
          '列名不存在会报错并列出实际列名。',
      },
      delimiter: {
        type: 'string',
        description: 'CSV 分隔符，必须单字符（制表符写 "\\t"）；缺省按表头自动探测 , ; \\t |。',
      },
      unit: {
        type: 'string',
        description: '计量单位，仅回显到数值列（不参与计算、不换算）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rows: { type: 'number', required: true, description: '数据行数（不含表头）。' },
          timeRange: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  start: { type: 'string', required: true, description: '最早时间的原始文本。' },
                  end: { type: 'string', required: true, description: '最晚时间的原始文本。' },
                },
              },
              { type: 'null' },
            ],
            required: true,
            description: '时间范围（原文本首尾）；没有时间列时为 null。',
          },
          interval: {
            ...nullableString(),
            required: true,
            description: '最常见时间步长（如 1d / 3h / 30m）；没有时间列或只有 1 行时为 null。',
          },
          columnsTotal: {
            type: 'number',
            required: true,
            description: '真实列数（截断前）；等于 columns.length 表示没截断。',
          },
          columnsTruncated: {
            type: 'boolean',
            required: true,
            description: 'columns 是否被 maxInspectColumns 截断；true 时只返回前 N 列。',
          },
          columns: {
            type: 'array',
            required: true,
            description: '每列的画像（顺序同文件中的列顺序；超过 maxInspectColumns 时只含前 N 列）。',
            items: columnSchema(),
          },
          anomalies: {
            type: 'array',
            required: true,
            description: '结构化异常（有序：先时间轴类，再列类，最后行/列一致性）。',
            items: anomalySchema(),
          },
          warnings: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '非致命说明（无时间列、样本不足跳过极端值、步长探测降级等）。',
          },
        },
      },
      // 面向模型：体检结论是结构化小对象，一次给全，不做截断。
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 只读：不写文件、不共享状态，可与同批其他调用并行（specs/06 §1 边界）。
    isConcurrencySafe: true,
    async execute(args, exec) {
      // agent / signal 只用于解析会话工作目录（R8）。
      return handleInspect(args, { ...deps, agent: exec?.agent, signal: exec?.signal })
    },
  })
}

/* ------------------------------------------------------------------ *
 * 注册
 * ------------------------------------------------------------------ */

/**
 * 注册 `hydro_inspect` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - cordis Context；通过 `ctx.tools` 注册。
 * @param {InspectDeps} deps - 环境层、桥接层与解释器/脚本路径。
 * @returns {() => void} `ctx.tools.register` 返回的精确 disposer。
 */
export function registerInspectTool(ctx, deps) {
  const definition = createInspectToolDefinition(deps)
  return ctx.tools.register(definition)
}