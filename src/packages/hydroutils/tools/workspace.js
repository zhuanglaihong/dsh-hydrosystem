// @ts-check
/**
 * tools/workspace.js — `hydro_workspace` 的**注册层**（specs/05）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ action, dataset?, basin?, class?, kind?, limit?=20, offset?=0, dryRun?=false }` |
 * | 输出 | 按 action 返回：环境状态 / 安装结果 / 产物清单 / 清理结果 / 数据集清单 |
 * | 边界 | **唯一会写环境与删产物的工具**；不碰用户原始数据 |
 *
 * 本文件只做三件事：参数 DSL、输出 JSON Schema、把执行委派给纯逻辑层。
 * 全部业务逻辑（action 分发、降级、hints、分页、保留策略过滤）在
 * `./workspace.logic.js`——那里零 DSH import，因此可以在
 * `test/unit/workspace.logic.test.mjs` 里零依赖跑完 TC-05-01…15。
 *
 * 注册顺序：本工具必须**最先**注册 —— 环境不可用时它是 agent 唯一的自救入口。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/workspace
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  BASE_SOURCES,
  WORKSPACE_DESCRIPTION,
  WORKSPACE_CONCURRENCY,
  handleWorkspaceAction,
} from './workspace.logic.js'

/**
 * 注入依赖：环境层、产物层、数据集注册表与已解析配置。
 * 形状见 `workspace.logic.js` 的 `WorkspaceDeps`（本层只透传，不做校验）。
 *
 * @typedef {import('./workspace.logic.js').WorkspaceDeps} WorkspaceDeps
 */

/* ------------------------------------------------------------------ *
 * 输出 schema —— 按 action 分支（oneOf），字段与 logic 层归一后的形状一一对应
 * ------------------------------------------------------------------ */

/**
 * `string | null` 字段。
 * @returns {Record<string, any>}
 */
function nullableString() {
  return { oneOf: [{ type: 'string' }, { type: 'null' }] }
}

/**
 * 解释器来源块（spec 04 §3.1）。
 * @returns {Record<string, any>}
 */
function baseSchema() {
  return {
    oneOf: [
      { type: 'null' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          python: { type: 'string', required: true, description: '基底解释器绝对路径。' },
          version: { type: 'string', required: true, description: '基底解释器版本。' },
          // 枚举直接取 logic 层的 BASE_SOURCES：手写副本一定会漂移（曾漏 'standalone'，
          // 导致 status/ensure 在 uv/conda 基底上必崩）。
          source: { type: 'string', required: true, enum: [...BASE_SOURCES], description: '来源。' },
        },
      },
    ],
  }
}

/**
 * 环境块：status 与 ensure 共用。
 * @returns {Record<string, any>}
 */
function envSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      python: { ...nullableString(), required: true, description: 'venv 内解释器路径；未就绪为 null。' },
      version: { ...nullableString(), required: true, description: '解释器版本。' },
      base: { ...baseSchema(), required: true, description: '基底解释器；未定位到为 null。' },
      own: { type: 'boolean', required: true, description: 'venv 是否位于本插件 dataRoot 内。' },
    },
  }
}

/**
 * 能力探测块；环境未就绪时 `unknown` 为 true。
 * @returns {Record<string, any>}
 */
function capabilitiesSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      plotKinds: { type: 'array', items: { type: 'string' }, required: true, description: '可用的图种。' },
      missing: { type: 'array', items: { type: 'string' }, required: true, description: '缺失的依赖。' },
      chineseFont: { type: 'boolean', required: true, description: '是否有中文字体。' },
      unknown: { type: 'boolean', description: '未探测到能力时为 true。' },
    },
  }
}

/**
 * 后台准备进度块（specs/04 §3.5 A3 / specs/05 §2.2）。
 *
 * `null` 表示「没有在准备」——包括从未准备过、已就绪、以及上次准备已结束。
 * 准备中时给阶段与粗估剩余秒数，让模型不必再发起一次 ensure（A7）。
 *
 * @returns {Record<string, any>}
 */
function provisioningSchema() {
  return {
    oneOf: [
      { type: 'null' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          active: { type: 'boolean', required: true, description: '是否正在后台准备环境。' },
          stage: {
            ...nullableString(),
            required: true,
            description: '当前阶段：locate / venv / install / prune / probe。',
          },
          percent: { type: 'number', required: true, description: '阶段百分比（0–100，阶梯值）。' },
          etaSeconds: {
            oneOf: [{ type: 'number' }, { type: 'null' }],
            required: true,
            description: '粗估剩余秒数；估不出为 null。',
          },
        },
      },
    ],
  }
}

/**
 * 产物库统计块。
 * @returns {Record<string, any>}
 */
function artifactStatsSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      total: { type: 'number', required: true, description: '产物总数。' },
      bytes: { type: 'number', required: true, description: '占用字节数。' },
      byDataset: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description: '每个数据集的产物件数。',
      },
    },
  }
}

/**
 * 数据层体检块（specs/10 §2.5）。
 *
 * `null` 表示数据层未接线（老装配或缺 `deps.data`），**不是**"数据层坏了"——
 * 两者的 hint 完全不同，所以必须能区分。
 *
 * `imports` 的三项用 `true|false|null` 而不是布尔：`null` = 环境未就绪、
 * 根本没探测过。把"不知道"写成 `false` 会让模型误判成版本冲突。
 *
 * @returns {Record<string, any>}
 */
function dataLayerSchema() {
  /** @type {Record<string, any>} */
  const maybeBool = { oneOf: [{ type: 'boolean' }, { type: 'null' }] }
  return {
    oneOf: [
      { type: 'null' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          ready: { type: 'boolean', required: true, description: '路径表有效 + 生态桥同步 + 三个包导入成功。' },
          locations: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              exists: { type: 'boolean', required: true },
              valid: { type: 'boolean', required: true },
              source: {
                type: 'string',
                enum: ['generated', 'user'],
                required: true,
                description: 'generated = 全部路径为默认值；user = 配置里指过别处。',
              },
            },
            description: '路径表 locations.json 的状态。',
          },
          settings: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              exists: { type: 'boolean', required: true, description: '~/hydro_setting.yml 是否存在。' },
              synced: {
                type: 'boolean',
                required: true,
                description: '其 storage.local.root 是否等于插件的数据目录。',
              },
              source: {
                type: 'string',
                enum: ['generated', 'user'],
                required: true,
                description: 'generated = 插件生成的模板；user = 用户自己写的（永不覆盖）。',
              },
            },
            description: '生态桥 hydro_setting.yml 的状态。',
          },
          imports: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              hydrodataset: { ...maybeBool, required: true },
              aqua_fetch: { ...maybeBool, required: true },
              hydrodatasource_reader: { ...maybeBool, required: true },
            },
            description: '三个数据层包能否导入；null 表示环境未就绪、未探测。',
          },
          datasetDirBytes: {
            oneOf: [{ type: 'number' }, { type: 'null' }],
            required: true,
            description: '数据集目录占用字节；目录不存在为 null。',
          },
          registeredDatasets: { type: 'number', required: true, description: '已登记数据集数量。' },
          orphanDirs: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '数据目录里有目录但无登记表的数据集名（重装后可据此找回）。',
          },
          downloadOnlyDirs: {
            type: 'array',
            items: { type: 'string' },
            description: '默认数据根下下载或部分解压尚未完成的目录。',
          },
          removalResiduals: {
            type: 'array',
            items: { type: 'string' },
            description: '删除数据集后未能清理的 .hydro-removal-* 暂存目录（登记已移除，原文件仍在，可手动删除）。',
          },
          hints: {
            type: 'array',
            items: { type: 'string' },
            required: true,
            description: '数据层相关提示。',
          },
        },
      },
    ],
  }
}

/** 所有 action 共用的 hints 字段。 */
const HINTS_PROPERTY = {
  type: 'array',
  items: { type: 'string' },
  required: true,
  description: '下一步可执行的提示（中文，一句话一条）；无提示时为空数组。',
}

/** status 分支。 */
const STRING_ARRAY = { type: 'array', items: { type: 'string' }, required: true }

const GUIDE_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'guide', required: true },
    tools: {
      type: 'array',
      required: true,
      description: '九个工具各自能做什么、有哪些 action、从哪个 action 起步。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true, description: '工具名。' },
          purpose: { type: 'string', required: true, description: '一句话用途。' },
          actions: { ...STRING_ARRAY, description: '该工具支持的 action / kind；空数组表示没有子动作。' },
          startWith: { type: 'string', required: true, description: '最常见的起步方式。' },
        },
      },
    },
    readers: {
      type: 'array',
      required: true,
      description: '38 个 reader 各自支持的 catalog / series action（选 action 的依据，不用试错）。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reader: { type: 'string', required: true, description: 'reader 别名。' },
          kind: { type: 'string', required: true, description: '派生类别：public / selfmade / station / event / forecast / other。' },
          actions: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              catalog: { ...STRING_ARRAY, description: '可用的 hydro_catalog action。' },
              series: { ...STRING_ARRAY, description: '可用的 hydro_series action。' },
            },
          },
        },
      },
    },
    workflow: { ...STRING_ARRAY, description: '从登记到出图的五步主流程。' },
    intents: {
      type: 'array',
      required: true,
      description: '模糊意图 → 推荐动作链（用户说"看看数据""算准确度"时照着走，不必自己发明顺序）。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          intent: { type: 'string', required: true, description: '用户可能说的一句模糊需求。' },
          chain: { ...STRING_ARRAY, description: '推荐的动作顺序（给模型看，可直接执行）。' },
          reply: { type: 'string', required: true, description: '可转述给用户的说明（不含工具名）。' },
        },
      },
    },
    canSay: {
      ...STRING_ARRAY,
      description: '可以直接转述给用户的示例话术：首次接触时用它代替工具清单。',
    },
    askUserInsteadOfGuessing: {
      ...STRING_ARRAY,
      description: '这些情况下应当把选项摆给用户让他选（每个选项附一句说明），而不是自己猜。',
    },
    hints: HINTS_PROPERTY,
  },
}

const STATUS_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'status', required: true },
    ready: { type: 'boolean', required: true, description: '环境是否就绪（读取失败一律 false）。' },
    env: { ...envSchema(), required: true },
    hydroutils: {
      ...{
        oneOf: [
          { type: 'null' },
          {
            type: 'object',
            additionalProperties: false,
            properties: { version: { type: 'string', required: true } },
          },
        ],
      },
      required: true,
      description: '已安装的 hydroutils；未安装为 null。',
    },
    capabilities: { ...capabilitiesSchema(), required: true },
    provisioning: { ...provisioningSchema(), required: true },
    artifacts: { ...artifactStatsSchema(), required: true },
    dataLayer: {
      ...dataLayerSchema(),
      required: true,
      description: '数据层体检：路径表、生态桥、三个数据层包能否导入、数据集目录占用。',
    },
    hints: HINTS_PROPERTY,
  },
}

/** ensure 分支。 */
const ENSURE_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'ensure', required: true },
    ready: { type: 'boolean', required: true, description: '安装结束后环境是否就绪。' },
    busy: { type: 'boolean', description: '环境锁被其他会话占用时为 true（此时 ready 为 false）。' },
    changed: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        venvCreated: { type: 'boolean', required: true, description: '本次是否新建了 venv。' },
        packagesInstalled: { type: 'array', items: { type: 'string' }, required: true, description: '本次安装的包。' },
        reused: { type: 'boolean', required: true, description: '是否直接复用了已有环境。' },
      },
      description: '本次调用的实际变更。',
    },
    elapsedMs: { type: 'number', required: true, description: '耗时（毫秒）。' },
    env: { ...envSchema(), required: true },
    hydroutils: { ...STATUS_BRANCH.properties.hydroutils, required: true },
    capabilities: { ...capabilitiesSchema(), required: true },
    warnings: { type: 'array', items: { type: 'string' }, required: true, description: '非致命问题。' },
    hints: HINTS_PROPERTY,
  },
}

/** list 分支。 */
const LIST_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'list', required: true },
    items: {
      type: 'array',
      required: true,
      description: '按 createdAt 倒序的一页产物摘要。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          artifactId: { type: 'string', required: true },
          dataset: { type: 'string', required: true },
          basins: { type: 'array', items: { type: 'string' }, required: true },
          class: { type: 'string', required: true, description: '产物类：plot / diagnose / convert / series / qc。' },
          kind: { type: 'string', required: true },
          createdAt: { type: 'string', required: true },
          path: { type: 'string', required: true, description: '产物目录的绝对路径。' },
          bytes: { type: 'number', required: true },
        },
      },
    },
    total: { type: 'number', required: true, description: '过滤后的总数（分页前）。' },
    offset: { type: 'number', required: true, description: '本页起点。' },
    limit: { type: 'number', required: true, description: '本页条数上限（已夹到 1–200）。' },
    skippedCorrupt: {
      type: 'number',
      description: '元数据损坏、已跳过的产物数量（0 时省略）；可用 prune 隔离或 force:true 重建。',
    },
    hints: HINTS_PROPERTY,
  },
}

/** prune 分支。 */
const PRUNE_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'prune', required: true },
    dryRun: { type: 'boolean', required: true, description: '是否只是预演（未删除任何文件）。' },
    removed: { type: 'array', items: { type: 'string' }, required: true, description: '被删除（或预演将删除）的产物 id。' },
    kept: { type: 'number', required: true, description: '按保留策略保留的产物件数。' },
    bytesFreed: { type: 'number', required: true, description: '释放的字节数；preview 时为预计值。' },
    hints: HINTS_PROPERTY,
  },
}

/** datasets 分支。 */
const DATASETS_BRANCH = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', const: 'datasets', required: true },
    items: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          kind: {
            type: 'string',
            required: true,
            description: '数据集类别（由 reader 派生）：public / selfmade / station / event / forecast / other。',
          },
          reader: { type: 'string', required: true, description: '上游 reader 别名。' },
          path: { type: 'string', required: true, description: '数据目录绝对路径（登记时记录，不会被复制）。' },
          basinCount: {
            oneOf: [{ type: 'null' }, { type: 'number' }],
            required: true,
            description: '流域数；未体检过（只 register 过）为 null。',
          },
          timeRange: {
            oneOf: [
              { type: 'null' },
              { type: 'array', items: { type: 'string' } },
            ],
            required: true,
            description: '[起, 止]；未知为 null。',
          },
        },
      },
    },
    total: { type: 'number', required: true },
    hints: HINTS_PROPERTY,
  },
}

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

/**
 * 构造 `hydro_workspace` 的 DSH 工具定义（供注册层与静态检查复用）。
 *
 * @param {WorkspaceDeps} deps - 环境层、产物层、数据集注册表与配置。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition} 可直接交给 `ctx.tools.register`。
 */
export function createWorkspaceToolDefinition(deps) {
  return defineTool({
    name: 'hydro_workspace',
    description: WORKSPACE_DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: '要执行的动作：status 查状态（含数据层体检）、ensure 装环境、list 列产物、prune 清过期、datasets 列已登记的数据集、guide 列全部工具与能力清单（不确定该用哪个工具/参数时先看它）。',
        enum: ['status', 'ensure', 'list', 'prune', 'datasets', 'guide'],
      },
      dataset: {
        type: 'string',
        description: '限定数据集 id（list / prune 生效）；省略表示全部数据集。',
      },
      basin: {
        type: 'string',
        description: '限定流域 id（list 生效）；只返回涉及该流域的产物。',
      },
      class: {
        type: 'string',
        description: '限定产物类（list / prune 生效）：plot 图、diagnose 指标、convert 单位换算、series 时序切片、qc 质检结果。',
        enum: ['plot', 'diagnose', 'convert', 'series', 'qc'],
      },
      kind: {
        type: 'string',
        description: '限定产物种类（list 生效），如 timeseries、metrics。',
      },
      limit: {
        type: 'integer',
        description: 'list 每页条数，1–200，默认 20；超出会被夹到边界。',
        default: 20,
      },
      offset: {
        type: 'integer',
        description: 'list 分页起点，默认 0；配合 limit 翻页。',
        default: 0,
      },
      dryRun: {
        type: 'boolean',
        description: 'prune 只报告不删除，默认 false；首次清理建议先预演。',
        default: false,
      },
    },
    output: {
      schema: {
        oneOf: [STATUS_BRANCH, ENSURE_BRANCH, LIST_BRANCH, PRUNE_BRANCH, DATASETS_BRANCH, GUIDE_BRANCH],
      },
      // 面向模型：一次给全，不截断；产物清单一页最多 200 条，量级可控。
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 单一事实来源：并发安全标记只在 logic 层定义，这里只查表。
    isConcurrencySafe(args) {
      return WORKSPACE_CONCURRENCY[args.action] === true
    },
    async execute(args) {
      return handleWorkspaceAction(args, deps)
    },
  })
}

/**
 * 注册 `hydro_workspace` 工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - cordis Context；通过 `ctx.tools` 注册。
 * @param {WorkspaceDeps} deps - 配置、环境层、产物层、数据集注册表。
 * @returns {() => void} `ctx.tools.register` 返回的精确 disposer（调用即卸载工具）。
 */
export function registerWorkspaceTool(ctx, deps) {
  const definition = createWorkspaceToolDefinition(deps)
  return ctx.tools.register(definition)
}
