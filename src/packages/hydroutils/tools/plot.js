// @ts-check
/**
 * tools/plot.js — `hydro_plot` 的**注册层**（specs/08）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ kind, series?/rainfall?+flows?, layout?, separate?, title?, xlabel?, ylabel?, legend?, dpi?, format?, timeRange?, dataset?, reuse?, force? }` |
 * | 输出 | `{ images:[{ path, artifactId, kind, basinIds, width, height, bytes, workspacePath? }], dataset, layout, warnings }` |
 * | 边界 | **只出图，绝不算指标** |
 *
 * 本文件只做三件事：参数 DSL、输出 JSON Schema、把执行委派给纯逻辑层。
 * 全部业务判断（参数校验、单位一致性、布局预判、分流域编排、复用/提交/镜像、
 * 结果整形）都在 `./plot.logic.js`——那里零 DSH import，因此
 * `test/unit/plot.logic.test.mjs` 能在零依赖环境跑完 TC-08-01…24。
 *
 * 注册顺序：必须在 `hydro_workspace` **之后**——环境未就绪时，模型需要先有
 * `workspace({action:'ensure'})` 这个自救入口（specs/08 R9）。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/plot
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  DEFAULT_DPI,
  MAX_DPI,
  MAX_SERIES,
  MIN_DPI,
  PLOT_DESCRIPTION,
  PLOT_FORMATS,
  PLOT_KINDS,
  PLOT_LAYOUTS,
  handlePlot,
} from './plot.logic.js'
import { datasetSpecParameters } from './dataspec-params.js'

/**
 * 注入依赖：环境层、桥接层、产物库与会话工作区
 * （形状见 `plot.logic.js` 的 `PlotDeps`）。本层只透传，不做校验。
 *
 * @typedef {import('./plot.logic.js').PlotDeps} PlotDeps
 */

/* ------------------------------------------------------------------ *
 * 参数 DSL
 * ------------------------------------------------------------------ */

/**
 * DataSpec 的字段表（specs/08 §2.1 / specs/07 §2.1）。
 *
 * 嵌套对象必须显式声明 `additionalProperties: false`，否则 DSH 的 schema DSL
 * 会把它当成"任意对象"，模型笔误就直接进 Python。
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
      description: '时间列名（可选，用于 x 轴与 timeRange）；缺省按 time/date/日期 自动识别。',
    },
    basinId: {
      type: 'string',
      description: '流域标识：决定产物归属（单流域 / _multi）与 separate 分组，并作为默认图例名。',
    },
    unit: {
      type: 'string',
      description: '计量单位，用于同图单位一致性检查（不一致会报 UNIT_MISMATCH）。',
    },
  }
}

/**
 * `series` 单项的字段表：DataSpec + 表现字段。
 *
 * @returns {Record<string, any>}
 */
function seriesItemParameters() {
  return {
    ...dataSpecParameters(),
    label: {
      type: 'string',
      description: '图例名（缺省用 basinId 或 series-N）。会改变图上文字，因此参与复用键：改了就会重新出图。',
    },
    style: {
      type: 'string',
      description: '线段样式（"-" 实线 / "--" 虚线 / ":" 点线 / "-." 点划线）。会改变像素，参与复用键：改了就会重新出图。',
    },
    latColumn: {
      type: 'string',
      description: 'kind=map 专用：纬度列名（默认 "lat"）。',
    },
    lonColumn: {
      type: 'string',
      description: 'kind=map 专用：经度列名（默认 "lon"）。',
    },
  }
}

/**
 * 构造 `hydro_plot` 的 DSH 工具定义（供注册层与静态检查复用）。
 *
 * @param {PlotDeps} deps - 环境层、桥接层、产物库与会话工作区。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition} 可直接交给 `ctx.tools.register`。
 */
export function createPlotToolDefinition(deps) {
  return defineTool({
    name: 'hydro_plot',
    description: PLOT_DESCRIPTION,
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: [...PLOT_KINDS],
        description: `图种：${PLOT_KINDS.join('、')}。map 需要 cartopy（缺失时不在可用列表）。`,
      },
      series: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: seriesItemParameters(),
        },
        description:
          `要画的序列（DataSpec[]，1..${MAX_SERIES} 条）：timeseries/scatter/box/ecdf/heatmap/fdc/map 用；`
          + 'kind=rainfall_runoff 请改用 rainfall + flows。',
      },
      rainfall: {
        type: 'object',
        additionalProperties: false,
        description: 'kind=rainfall_runoff 的降水序列（DataSpec），纵轴倒挂。',
        properties: dataSpecParameters(),
      },
      flows: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: seriesItemParameters(),
        },
        description: `kind=rainfall_runoff 的径流序列（1..${MAX_SERIES} 条）；与 rainfall 配对使用。`,
      },
      layout: {
        type: 'string',
        enum: [...PLOT_LAYOUTS],
        default: 'auto',
        description:
          'auto：≤4 条同单位叠加（overlay），超过 4 条或量级差 >10 倍自动分面（facet）；'
          + 'rainfall_runoff 单条流量为一屏双轴（降水倒挂），多条流量按流域分面。',
      },
      separate: {
        type: 'boolean',
        default: false,
        description: 'true 时每个流域单独出图（每图一个文件、独立 artifactId）。',
      },
      title: { type: 'string', description: '图标题。参与复用键：只改标题也会重新出图（不会命中旧图）。' },
      xlabel: { type: 'string', description: 'x 轴标签。' },
      ylabel: { type: 'string', description: 'y 轴标签。' },
      legend: { type: 'boolean', default: true, description: '是否画图例。' },
      dpi: {
        type: 'integer',
        default: DEFAULT_DPI,
        description: `输出分辨率（${MIN_DPI}–${MAX_DPI}，默认 ${DEFAULT_DPI}）；参与复用键。`,
      },
      format: {
        type: 'string',
        enum: [...PLOT_FORMATS],
        default: 'png',
        description: '输出格式：png（查看）或 svg（排版）；参与复用键。',
      },
      timeRange: {
        type: 'array',
        items: { type: 'string' },
        description: '时间过滤区间 [起始日, 结束日]，格式 YYYY-MM-DD，两端含；需要时间列。',
      },
      dataset: {
        type: 'string',
        description: '数据集 id（决定产物目录）；省略时按输入文件父目录 + 指纹自动派生。',
      },
      reuse: {
        type: 'boolean',
        default: true,
        description: '同参数 + 同输入时直接返回已有产物，不重画（默认 true）。',
      },
      force: {
        type: 'boolean',
        default: false,
        description: '忽略已有产物并强制重建（同 key 只有一份，会替换旧图）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          images: {
            type: 'array',
            required: true,
            description: '图列表（**永远数组**；0 张时为空数组并附 warning）。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true, description: '全局产物库内的绝对路径（权威副本）。' },
                artifactId: { type: 'string', required: true, description: '产物 id，可用于 hydro_workspace list 过滤。' },
                kind: { type: 'string', required: true, description: '图种。' },
                basinIds: {
                  type: 'array',
                  items: { type: 'string' },
                  required: true,
                  description: '涉及的流域（跨流域为多个）。',
                },
                width: { type: 'integer', required: true, description: '像素宽（无法读出时为 null）。' },
                height: { type: 'integer', required: true, description: '像素高（无法读出时为 null）。' },
                bytes: { type: 'integer', required: true, description: '文件字节数。' },
                workspacePath: { type: 'string', description: '工作区镜像副本路径（镜像成功时才有）。' },
                layout: { type: 'string', required: true, description: '最终布局（overlay / facet）。' },
                reused: { type: 'boolean', required: true, description: '本次是否复用已有产物。' },
              },
            },
          },
          dataset: { type: 'string', required: true, description: '产物所属数据集 id（跨多个时为最后一个可用值，见 datasets）。' },
          datasetInput: {
            type: 'string',
            description: '调用方传的 dataset 原值（被规范化/哈希时靠它认出自己的项目）。',
          },
          datasets: {
            type: 'array',
            items: { type: 'string' },
            description: '本次涉及的全部数据集 id；设计上只有一个（separate 不拆 dataset），跨多个时为 []。',
          },
          layout: { type: 'string', required: true, description: '本次（或命中产物记录的）最终布局。' },
          warnings: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '非致命提示（字体回退、量级差改布局、镜像失败等）。',
          },
        },
      },
      // 面向模型：图数量少、元信息小，一次给全；不返回二进制内容。
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 只读输入 + 产物按 content-key 原子落盘：可与同批其他调用并行。
    isConcurrencySafe: true,
    async execute(args, exec) {
      // 会话工作目录只能在**调用时**解析：插件进程内只注册一次，多个会话各有自己的目录。
      // workingDirectory 是可选服务；缺失时交给工具层给出明确的接线错误。
      let workspaceRoot = null
      if (typeof deps.workingDirectory?.ensure === 'function') {
        workspaceRoot = (await deps.workingDirectory.ensure(exec?.agent, exec?.signal)) ?? null
      }
      return handlePlot(args, { ...deps, workspaceRoot })
    },
  })
}

/* ------------------------------------------------------------------ *
 * 注册
 * ------------------------------------------------------------------ */

/**
 * 注册 `hydro_plot` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - cordis Context；通过 `ctx.tools` 注册。
 * @param {PlotDeps} deps - 环境层、桥接层、产物库与会话工作区。
 * @returns {() => void} `ctx.tools.register` 返回的精确 disposer（调用即卸载工具）。
 */
export function registerPlotTool(ctx, deps) {
  const definition = createPlotToolDefinition(deps)
  return ctx.tools.register(definition)
}
