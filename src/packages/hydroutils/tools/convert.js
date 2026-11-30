// @ts-check
/**
 * tools/convert.js — `hydro_convert` 的**注册层**（specs/09）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ input, targetUnit, sourceUnit?, area?, areaUnit?='km^2', dataset?, reuse?=true, force?=false }` |
 * | 输出 | `{ converted:[{path?, artifactId?, basinId?, unit, samples, nMissing, min, max, mean, inline?}], sourceUnit, targetUnit, factor, warnings }` |
 * | 边界 | **只改量纲**：不算指标、不画图、不改其它属性 |
 *
 * 本文件只做三件事：参数 DSL、输出 JSON Schema、把执行委派给纯逻辑层。
 * 全部业务判断（单位归一、量纲/面积检查、路径解析、环境就绪、产物编排
 * staging→commit→mirror、结果整形、Python 错误透传）都在 `./convert.logic.js`
 * ——那里零 DSH import，因此 `test/unit/convert.logic.test.mjs` 能在零依赖、
 * 且**产物库尚未接线**的环境里跑完 TC-09-01…16。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/convert
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  AREA_UNITS,
  CONVERT_DESCRIPTION,
  DEFAULT_AREA_UNIT,
  SUPPORTED_UNITS,
  handleConvert,
} from './convert.logic.js'
import { datasetSpecParameters } from './dataspec-params.js'

/**
 * 注入依赖：环境层、桥接层、产物层与路径（形状见 `convert.logic.js` 的 `ConvertDeps`）。
 * 本层只透传，不做校验。
 *
 * @typedef {import('./convert.logic.js').ConvertDeps} ConvertDeps
 */

/* ------------------------------------------------------------------ *
 * 参数 DSL
 * ------------------------------------------------------------------ */

/**
 * DataSpec 的字段表（与 specs/07 §2.1 同构）。
 *
 * @returns {Record<string, any>}
 */
function dataSpecParameters() {
  return {
    ...datasetSpecParameters(),
    path: {
      type: 'string',
      description:
        '序列文件路径：相对路径按会话工作目录解析，解析后必须落在工作区内（越界拒绝）；' +
        '支持 .csv / .json / .npz；与 inline 二选一。',
    },
    inline: {
      type: 'array',
      items: { type: 'number' },
      description: '内联数字数组（长度 1..maxInlineSamples）；与 path 二选一，缺测请改用文件表达。',
    },
    column: {
      type: 'string',
      description: '数值列名：CSV 表头列名 / JSON 键名 / npz 数组名；CSV 恰有两列时可省略。',
    },
    timeColumn: {
      type: 'string',
      description: '时间列名（绝对深度 mm/in 与速率互换时需要它来探测步长）；缺省按 time/date/日期 自动识别。',
    },
    basinId: {
      type: 'string',
      description: '流域标识，仅回显并用于产物组织。',
    },
    unit: {
      type: 'string',
      description: '源单位（缺省由 sourceUnit 提供；两处都给且不一致会报 UNIT_MISMATCH）。',
    },
  }
}

/**
 * 构造 `hydro_convert` 的 DSH 工具定义（供注册层与静态检查复用）。
 *
 * @param {ConvertDeps} deps
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition}
 */
export function createConvertToolDefinition(deps) {
  const dataSpec = {
    type: 'object',
    additionalProperties: false,
    description: '一份序列（DataSpec）：path 与 inline 二选一。',
    properties: dataSpecParameters(),
  }

  return defineTool({
    name: 'hydro_convert',
    description: CONVERT_DESCRIPTION,
    parameters: {
      input: {
        oneOf: [
          // 注意：DSH 的参数 DSL 不允许在 oneOf 变体内部写 required（会整体拒收该工具），
          // 必填性由外层的 required 表达。
          { ...dataSpec, description: '一份序列（DataSpec）。' },
          {
            type: 'array',
            items: dataSpec,
            description: '多份序列：逐项换算，共用同一个 targetUnit 与 sourceUnit。',
          },
        ],
        required: true,
        description: '要换算的序列：单个 DataSpec 或 DataSpec 数组。',
      },
      targetUnit: {
        type: 'string',
        required: true,
        description: `目标单位（大写/别名会归一）：${SUPPORTED_UNITS.join(' / ')}；`
          + '深度速率还支持 mm/<N>h、mm/<N>d 这类周期写法。',
      },
      sourceUnit: {
        type: 'string',
        description: '源单位；缺省取 input.unit。两处都没有会报 INVALID_INPUT（绝不按量级猜单位）。',
      },
      area: {
        oneOf: [
          { type: 'number' },
          {
            type: 'object',
            additionalProperties: false,
            description: '逐时步面积（DataSpec）：读到 1 个值视为常数，与输入等长视为逐行对应。',
            properties: dataSpecParameters(),
          },
        ],
        description: '流域面积：常数（单位由 areaUnit 决定）或逐时步序列。'
          + '体积流量 ↔ 深度换算必填；同族换算不需要。',
      },
      areaUnit: {
        type: 'string',
        default: DEFAULT_AREA_UNIT,
        description: `面积单位，默认 ${DEFAULT_AREA_UNIT}；必须是面积量纲（${Object.keys(AREA_UNITS).join(' / ')}）。`,
      },
      dataset: {
        type: 'string',
        description: '数据集标签，用于产物库组织与复用（convert 类产物保留 7 天、不镜像到工作区）。',
      },
      reuse: {
        type: 'boolean',
        default: true,
        description: '命中同 content-key 的已有产物时复用其 artifactId，并重算后覆盖同一产物目录（保证 path 内容与统计一致）。',
      },
      force: {
        type: 'boolean',
        default: false,
        description: '跳过复用，强制重新落盘（修好产物或想换一份统计时用）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          converted: {
            type: 'array',
            required: true,
            description: '逐份输入的换算结果（顺序同 input）。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', description: '落盘后的 series.csv 绝对路径（未落盘时缺省）。' },
                artifactId: { type: 'string', description: '产物 id（未落盘时缺省）。' },
                basinId: { type: 'string', description: '流域标识（仅当调用方给出时回显）。' },
                unit: { type: 'string', required: true, description: '换算后的规范单位。' },
                samples: { type: 'number', required: true, description: '输入数据行数（含缺测）。' },
                nMissing: { type: 'number', required: true, description: '缺测个数（原样保留在产物里，不参与统计）。' },
                min: { ...NUMBER_OR_NULL, required: true, description: '换算后有限值最小值；无有限值时 null。' },
                max: { ...NUMBER_OR_NULL, required: true, description: '换算后有限值最大值；无有限值时 null。' },
                mean: { ...NUMBER_OR_NULL, required: true, description: '换算后有限值均值；无有限值时 null。' },
                inline: {
                  type: 'array',
                  items: { oneOf: [{ type: 'number' }, { type: 'null' }] },
                  description: '换算后的数值（仅当 samples ≤ maxInlineSamples；null 表示缺测）。',
                },
              },
            },
          },
          sourceUnit: { type: 'string', required: true, description: '归一后的源单位。' },
          targetUnit: { type: 'string', required: true, description: '归一后的目标单位。' },
          datasetInput: {
            type: 'string',
            description: '调用方传的 dataset 原值（被规范化/哈希时靠它认出自己的项目）。',
          },
          factor: {
            ...NUMBER_OR_NULL,
            required: true,
            description: '换算关系：target = source × factor；面积为逐时步变化时为 null。',
          },
          warnings: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '非致命说明（复用产物、缺测个数、面积被忽略、产物库未接线等）。',
          },
        },
      },
      // 面向模型：统计量小、inline 已按 maxInlineSamples 截断，一次给全。
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 纯换算 + 可选产物写：产物库本身按 content-key 去重，可与同批其他调用并行。
    isConcurrencySafe: true,
    async execute(args, exec) {
      return handleConvert(args, { ...deps, agent: exec?.agent, signal: exec?.signal })
    },
  })
}

/** 可空数字。 */
const NUMBER_OR_NULL = { oneOf: [{ type: 'number' }, { type: 'null' }] }

/* ------------------------------------------------------------------ *
 * 注册
 * ------------------------------------------------------------------ */

/**
 * 注册 `hydro_convert` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - cordis Context；通过 `ctx.tools` 注册。
 * @param {ConvertDeps} deps - 环境层、桥接层、产物层与解释器/脚本路径。
 * @returns {() => void} `ctx.tools.register` 返回的精确 disposer。
 */
export function registerConvertTool(ctx, deps) {
  const definition = createConvertToolDefinition(deps)
  return ctx.tools.register(definition)
}