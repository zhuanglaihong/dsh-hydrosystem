// @ts-check
/**
 * tools/plot.logic.js — `hydro_plot` 的**纯逻辑**（specs/08）。
 *
 * 为什么单独一层（specs/README「纯核心 + 注入 I/O」）：
 *   - 本文件零 DSH import；env / invokePython / 产物库全部经 `deps` 注入，
 *     因此 `test/unit/plot.logic.test.mjs` 能在没有 DSH、没有 Python、
 *     没有 venv 的环境里跑完整的 TC-08-01…24。
 *   - `plot.js` 只保留 `defineTool` 包装与参数 DSL；`python/plot.py` 负责真正绘图。
 *
 * 职责：
 *   1. 参数形状校验（kind / series / layout / dpi / format / timeRange）
 *   2. 单位一致性（别名归一；不一致拒绝并指向 hydro_convert）
 *   3. 布局预判（>4 条 → facet；rainfall_runoff 多条流量 → facet；量级由 Python 解析）
 *   4. 分流域编排（separate → 每流域一次提交）
 *   5. 复用查找 → staging → 调 Python → 提交 → 镜像 → 结果整形
 *
 * **不做**：读写文件、起子进程、绘图、算指标。I/O 一律由 `deps` 注入。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/plot.logic
 */

import { isAbsolute, join, resolve as resolvePath, sep } from 'node:path'
import { DECISION_GUIDE } from '../../../data/guidance.js'

import {
  DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE,
  DEFAULT_MAX_INLINE_SAMPLES,
  DEFAULT_MAX_INPUT_BYTES,
} from '../../../config.normalize.js'
import { ERROR_CODES, HydroToolError, isHydroToolError } from '../../../bridge/errors.js'
import {
  datasetLabel,
  datasetNotes,
  prepareDataSpec,
  prepareDataSpecList,
  sharedDatasetName,
} from '../../../data/series-resolver.js'
import { isSpecPathAllowed, readableRoots } from './dataspec-roots.js'
import { artifactRoot } from '../../../artifacts/layout.js'
// 单位表以 convert 为**单一事实来源**（specs/08 §2.4 / 边界条款 B9）：
// plot 不再维护自己的别名表，避免"convert 认得 mm/h、plot 不认得"这类漂移。
import { normalizeUnit as normalizeCanonicalUnit, unitKind } from './convert.logic.js'
import { planUnitConversion } from './unit-plan.js'

/* ------------------------------------------------------------------ *
 * 常量（单一事实来源：plot.js 与 python/plot.py 从这里对齐）
 * ------------------------------------------------------------------ */

/**
 * 全部 plot kind（顺序即 PLAN §7.4 的文档顺序）。
 *
 * **必须与 `python/plot.py` 的 `SUPPORTED_KINDS` 完全一致**（TC-08-34 静态比对）。
 * `map` 是唯一依赖 cartopy 的可选能力：缺 cartopy 时不在 `capabilities.plotKinds` 里。
 *
 * @type {readonly ['timeseries', 'rainfall_runoff', 'scatter', 'box', 'ecdf', 'heatmap', 'fdc', 'map']}
 */
export const PLOT_KINDS = Object.freeze(
  /** @type {const} */ ([
    'timeseries',
    'rainfall_runoff',
    'scatter',
    'box',
    'ecdf',
    'heatmap',
    'fdc',
    'map',
  ]),
)

/**
 * 合法布局（specs/08 §2.4）。
 * @type {readonly ['auto', 'overlay', 'facet']}
 */
export const PLOT_LAYOUTS = Object.freeze(/** @type {const} */ (['auto', 'overlay', 'facet']))

/**
 * 合法输出格式。
 * @type {readonly ['png', 'svg']}
 */
export const PLOT_FORMATS = Object.freeze(/** @type {const} */ (['png', 'svg']))

/** 默认 DPI（specs/08 §2.1）。 */
export const DEFAULT_DPI = 150

/** DPI 下限。 */
export const MIN_DPI = 50

/** DPI 上限。 */
export const MAX_DPI = 600

/** 单次调用的序列数上限（上游调色板长度 + 图面可读性）。 */
export const MAX_SERIES = 12

/** 支持的文件扩展名（与 diagnose 同一套）。 */
export const SUPPORTED_EXTENSIONS = Object.freeze(/** @type {const} */ (['.csv', '.json', '.npz']))

/** 内联样本的硬下限（一个点画不出趋势）。 */
const MIN_INLINE_SAMPLES = 2

/** `YYYY-MM-DD` 形状校验。 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** 环境未就绪时统一的自救提示（specs/08 R9）。 */
const ENSURE_HINT = '调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'

/**
 * 模型可读描述（specs/08 R14、TC-08-22）。
 *
 * 写作口径：说清「画什么 / 不做什么 / 8 种 kind / 三个上游陷阱 / 复用语义」。
 *
 * @type {string}
 */
export const PLOT_DESCRIPTION = [
  '把水文序列画成图并存进全局产物库；只出图，绝不算指标（指标请用 hydro_diagnose）。',
  '',
  '八种 kind：',
  '- timeseries：时间序列叠加（最常用）；',
  '- rainfall_runoff：降水-径流双轴图（降水倒挂；单流量一屏双轴，多流量按流域分面）；',
  '- scatter：观测-模拟 1:1 散点（需要 2 条序列）；',
  '- box：多组箱线图；',
  '- ecdf：经验累积分布；',
  '- heatmap：矩阵热图（行=序列，需要 ≥2 条）；',
  '- fdc：流量历时曲线；',
  '- map：经纬度散点地图（需要 cartopy；缺失时该 kind 不在可用列表，会提示如何恢复）。',
  '',
  '输入怎么填：series 是 DataSpec 数组，每一项都是下面这样的对象（不是数字数组）：',
  '  内联：{ "inline": [1,2,3], "unit": "mm/d", "basinId": "demo" }',
  '  文件：{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }',
  '例：{ "kind": "timeseries", "series": [{ "path": "data/obs.csv", "column": "flow", "timeColumn": "date" }] }',
  '',
  '布局：layout=auto 时 ≤4 条同单位序列叠加（overlay），超过 4 条或量级差 >10 倍改为分面（facet）；'
    + 'separate:true 则每个流域单独出一张图。同图单位不一致会直接拒绝（先 hydro_convert 换成同一单位）。',
  '',
  '已知行为（务必知悉）：',
  '- 上游 plot_ts 遇到 NaN 会把整条序列改画散点（"*"），这是上游行为，不是本工具的错误；',
  '- 中文字体缺失时标题与轴标签自动回退英文并给出 warning（绝不画方块）；',
  '- 上游不支持多面板时本工具自绘（rainfall_runoff 多流量序列、map 底图）。',
  '',
  '产物与复用：图写在 $DSH_HOME 的全局产物库并镜像到会话工作区的 .dsh-hydrosystem/ 下；'
    + '同参数 + 同输入再次调用直接返回已有产物（reused:true），不重画；force:true 强制重建。',
  '',
  '返回 images 数组（每张图含 path、artifactId、basinIds、width、height、bytes，镜像成功时含 workspacePath）。',
  '环境未准备时会报 ENV_NOT_READY，先调用 hydro_workspace({action:"ensure"}) 再重试。',
  '',
  DECISION_GUIDE,
].join('\n')

/* ------------------------------------------------------------------ *
 * 单位别名
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 依赖契约
 * ------------------------------------------------------------------ */

/**
 * 注入依赖（测试注入假实现，生产由接线层组装）。
 *
 * **`invokePython` 必须支持 `options.artifactDir`**：plot 的图要写进本次 staging
 * 目录，不能落到固定目录（specs/08 §2.6）。
 *
 * @typedef {object} PlotDeps
 * @property {{ maxInlineSamples?: number, allowDataOutsideWorkspace?: boolean, maxInputBytes?: number }} [config]
 * @property {{ status?: () => Promise<{ ready: boolean, capabilities?: { plotKinds?: string[], missing?: string[], chineseFont?: boolean } }> }} [env]
 * @property {(options: { python: string, script: string, operation: string, params: Record<string, unknown>,
 *   artifactDir: string }) => Promise<{ ok: true, data: Record<string, unknown>,
 *   artifacts?: Array<Record<string, unknown>>, warnings?: string[] }>} [invokePython]
 * @property {{ python: string, script: string }} [paths]
 * @property {string|null} [workspaceRoot] - 会话工作区根；为空时回退 `workingDirectory.ensure`。
 * @property {{ ensure?: (agent: unknown, signal?: unknown) => Promise<string|undefined> }} [workingDirectory]
 *   会话工作目录服务（与 diagnose 同形，**可选**）；用于解析 path 与确定镜像目标。
 * @property {unknown} [agent] - 本次调用所属 Agent（原样交给 `workingDirectory.ensure`）。
 * @property {unknown} [signal] - 取消信号（原样交给 `workingDirectory.ensure`）。
 * @property {{ resolve: Function, find: Function, newStaging: Function, commit: Function, mirror: Function }} [artifacts]
 *   产物库门面（specs/03 §2.6）。`resolve` 只在**全部输入**上调用一次；
 *   `mirror` 在"新建"与"复用命中"两条路径上都要调用（specs/03 §3.4）。
 */

/**
 * 一条归一后的序列（DataSpec + 表现字段）。
 * @typedef {object} SeriesItem
 * @property {Record<string, any>} spec - 归一后的 DataSpec（path 已是绝对路径）。
 * @property {string} [label] - 图例名。
 * @property {string} [style] - 线段样式。
 * @property {string} [latColumn] - kind=map 的纬度列。
 * @property {string} [lonColumn] - kind=map 的经度列。
 */

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 执行一次 `hydro_plot`。
 *
 * 顺序固定：参数校验 → 路径解析 → 单位检查 → 环境/能力 → dataset 解析 →
 * 逐组（复用 | staging + Python + 提交 + 镜像）→ 结果整形。
 *
 * @param {unknown} args - 模型给出的原始入参（可能是 null / 非对象）。
 * @param {PlotDeps} deps - 注入的环境层、桥接层、产物库与会话工作区。
 * @returns {Promise<{ images: Array<Record<string, any>>, dataset: string, datasets: string[],
 *   layout: string, warnings: string[] }>} `datasets` 与 `dataset` 一致（设计上只有一个；
 *   确实跨多个时给 `[]`，绝不只报最后一个）。
 * @throws {HydroToolError} `INVALID_INPUT`/`UNIT_MISMATCH`/`ENV_NOT_READY`/`DATA_PARSING_FAILED`/`UPSTREAM_ERROR`/`INTERNAL`。
 */
export async function handlePlot(args, deps) {
  const input = isPlainObject(args) ? args : {}
  const d = isPlainObject(deps) ? deps : {}
  const config = isPlainObject(d.config) ? d.config : {}
  const maxInlineSamples = normalizeMaxInlineSamples(config.maxInlineSamples)
  const allowOutside = normalizeAllow(config.allowDataOutsideWorkspace)
  const maxInputBytes = normalizeMaxInputBytes(config.maxInputBytes)

  // 0. DataSpec 第三形态（specs/12 §2.4）：先把数据集物化成 CSV，再走原有校验。
  const preparedRainfall = await prepareDataSpec(input.rainfall, d)
  const preparedFlows = await prepareDataSpecList(input.flows, d)
  const preparedSeries = await prepareDataSpecList(input.series, d)

  // 1. 参数形状
  const kind = assertKind(input.kind)
  const layout = assertLayout(input.layout)
  const format = assertFormat(input.format)
  const dpi = assertDpi(input.dpi)
  const separate = input.separate === true
  const legend = input.legend !== false
  const title = pickString(input.title)
  const xlabel = pickString(input.xlabel)
  const ylabel = pickString(input.ylabel)
  const timeRange = assertTimeRange(input.timeRange)
  // 数据集形态（DatasetSpec）已经指明了数据集，产物就该落进 artifacts/<dataset>/，
  // 而不是退化成 auto-<父目录>-<hash8>（那样每个 basin 都会开一个新目录）。
  const dataset = assertOptionalDataset(input.dataset)
    ?? sharedDatasetName([
      preparedRainfall,
      ...(Array.isArray(preparedFlows) ? preparedFlows : [preparedFlows]),
      ...(Array.isArray(preparedSeries) ? preparedSeries : [preparedSeries]),
    ])

  // 2. 序列（按 kind 取不同形状）
  /** @type {SeriesItem[]} */
  let items = []
  /** @type {Record<string, any>|undefined} */
  let rainfallSpec
  /** @type {SeriesItem[]} */
  let flowItems = []
  if (kind === 'rainfall_runoff') {
    if (input.series !== undefined && input.series !== null) {
      // 给了也忽略，但要让调用方知道
    }
    if (input.rainfall === undefined || input.rainfall === null) {
      throw invalidField('rainfall', 'kind=rainfall_runoff 需要 rainfall（降水序列 DataSpec）。')
    }
    if (input.flows === undefined || input.flows === null) {
      throw invalidField('flows', 'kind=rainfall_runoff 需要 flows（一条或多条径流序列 DataSpec）。')
    }
    rainfallSpec = assertDataSpec(preparedRainfall, 'rainfall', maxInlineSamples)
    flowItems = normalizeSeriesList(withDatasetLabels(preparedFlows), 'flows', maxInlineSamples)
  } else {
    items = normalizeSeriesList(withDatasetLabels(preparedSeries), 'series', maxInlineSamples)
    if (kind === 'scatter' && items.length < 2) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        'kind=scatter 需要 2 条序列（观测与模拟配对）；收到 1 条。',
        {
          details: {
            field: 'series',
            hint: '至少给 2 条：第 1 条作 x 轴、第 2 条作 y 轴；多条时逐对分面板。',
          },
        },
      )
    }
    if (kind === 'heatmap' && items.length < 2) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        'kind=heatmap 需要至少 2 条序列（行=序列，列=样本）。',
        { details: { field: 'series', hint: '热图的行来自多条序列；单序列请改用 timeseries/fdc。' } },
      )
    }
  }

  const warnings = []
  // 物化时可能裁剪了请求区间（超出数据集覆盖范围），这类告警必须让用户看到。
  // prepareDataSpecList 对非数组入参原样返回（可能就是 undefined），先归一成数组。
  const notesOf = (value) => {
    const items = Array.isArray(value) ? value : [value]
    return items.flatMap((item) => datasetNotes(item))
  }
  warnings.push(...notesOf(preparedRainfall), ...notesOf(preparedFlows), ...notesOf(preparedSeries))
  if (kind === 'rainfall_runoff' && input.series !== undefined && input.series !== null) {
    warnings.push('kind=rainfall_runoff 只使用 rainfall + flows，已忽略 series。')
  }
  // scatter 按"相邻两条一对"绘制；奇数条的最后一条没有配对，不能静默丢掉（specs/08 边界条款 B10）。
  if (kind === 'scatter' && items.length % 2 === 1) {
    const orphan = items[items.length - 1]
    const name = orphan.label ?? orphan.spec.basinId ?? `series-${items.length}`
    warnings.push(
      `kind=scatter 收到 ${items.length} 条序列（奇数）：最后一条「${name}」没有配对序列，`
        + '不会出现在图里；请补齐为偶数条（观测/模拟成对）。',
    )
  }

  // 3. 路径解析（path 相对会话工作目录）
  const usesPath = [...items, ...flowItems, ...(rainfallSpec === undefined ? [] : [{ spec: rainfallSpec }])]
    .some((item) => typeof item.spec.path === 'string')
  const workspaceRoot = await resolveWorkspaceRoot(d)
  if (usesPath && workspaceRoot === null) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '无法解析 series.path：会话工作目录不可用（deps.workspaceRoot 为空）。',
      {
        details: {
          hint: '这是接线问题：path 必须相对会话工作目录解析。请确认注册层注入了 workspaceRoot。',
        },
      },
    )
  }
  if (workspaceRoot !== null) {
    items = items.map((item, index) => ({ ...item, spec: resolveSpecPath(item.spec, `series[${index}]`, workspaceRoot, allowOutside, config) }))
    flowItems = flowItems.map((item, index) => ({ ...item, spec: resolveSpecPath(item.spec, `flows[${index}]`, workspaceRoot, allowOutside, config) }))
    if (rainfallSpec !== undefined) rainfallSpec = resolveSpecPath(rainfallSpec, 'rainfall', workspaceRoot, allowOutside, config)
  }

  // 4. 单位一致性 + 布局预判
  //
  // 方案 A（用户 2026-12-03 拍板）：保持数据原生单位，同族自动换算，跨族拒绝。
  // 因此这里得到的是"计划"而不是"布尔判断"——每条序列要乘的系数会随请求下发。
  const valueItems = kind === 'rainfall_runoff' ? flowItems : items
  const unitPlan = buildUnitPlan(valueItems)
  warnings.push(...unitPlan.warnings)
  if (kind === 'rainfall_runoff') {
    warnings.push(...assertRainfallUnit(rainfallSpec))
  }

  /** @type {string} */
  let requestedLayout = layout
  const count = valueItems.length
  if (kind === 'rainfall_runoff') {
    // 单条流量走上游 plot_rainfall_runoff：**一个面板 + 次坐标轴**，降水倒挂画在同一屏里
    // （这是水文上图惯例，也是上游唯一支持的形态）。只有多条流量时才按流域分面，
    // 因为上游只画单面板。所以"强制 facet"是错的：会把单流量图描述成两张图。
    if (count > 1) {
      if (layout !== 'facet') {
        warnings.push('kind=rainfall_runoff 有 ' + count + ' 条流量序列，按流域分面（共享时间轴）；'
          + '每个面板内降水都倒挂画在自己的次坐标轴上。')
      }
      requestedLayout = 'facet'
    } else {
      requestedLayout = 'overlay'
    }
  } else if (layout === 'auto' && count > 4) {
    requestedLayout = 'facet'
  }

  // 5. 环境与能力
  const capabilities = await requireCapabilities(d, kind)

  // 6. 逐组编排
  /** @type {Array<{items: SeriesItem[], flows: SeriesItem[], basins: string[], rainfall?: Record<string, any>}>} */
  const groups = kind === 'rainfall_runoff'
    ? groupByBasin(flowItems, separate).map((group) => ({ ...group, rainfall: rainfallSpec }))
    : groupByBasin(items, separate)

  // dataset **按全部输入解析一次**：`separate` 只是把图拆开，不是把数据集拆开
  // （specs/08 边界条款 B11）。逐组各解析一次会让同一个 dataset 的产物散到多个
  // `auto-*` 目录里，第二次调用就再也命中不了。
  const allInputSpecs = kind === 'rainfall_runoff'
    ? [...flowItems.map((item) => item.spec), ...(rainfallSpec === undefined ? [] : [rainfallSpec])]
    : items.map((item) => item.spec)
  const datasetResolution = await d.artifacts.resolve({ dataset, inputs: allInputSpecs })
  /** @type {string} */
  let resolvedDataset = typeof datasetResolution?.id === 'string' ? datasetResolution.id : ''
  // 未显式给 dataset 时，把派生出的 id 当显式 dataset 下发，保证每组的槽位一致。
  const datasetForStorage = dataset !== undefined ? dataset : (resolvedDataset === '' ? undefined : resolvedDataset)

  /** @type {Array<Record<string, any>>} */
  const images = []
  let finalLayout = requestedLayout

  for (const group of groups) {
    const groupInputs = kind === 'rainfall_runoff'
      ? groupFlows(group).map((item) => item.spec)
      : group.items.map((item) => item.spec)
    const groupSeries = groupFlows(group)
    const groupParams = buildStorageParams({
      kind,
      layout: requestedLayout,
      separate,
      dpi,
      format,
      timeRange,
      legend,
      title,
      xlabel,
      ylabel,
      series: groupSeries,
    })

    // 6a. 复用
    if (input.reuse !== false && input.force !== true) {
      const found = await d.artifacts.find({
        class: 'plot',
        kind,
        dataset: datasetForStorage,
        basins: group.basins,
        params: groupParams,
        inputs: groupInputs,
      })
      if (found?.hit === true && isPlainObject(found.meta)) {
        // 命中也要镜像：第二个会话的工作区里同样要能看到图（specs/03 §3.4 / 边界条款 B12）。
        // 幂等（同尺寸跳过），失败只进 warnings，绝不让复用路径报错。
        const mirrored = typeof d.artifacts.mirror === 'function'
          ? await d.artifacts.mirror(found.meta, workspaceRoot === null ? undefined : { workspaceRoot })
          : null
        warnings.push(...normalizeStrings(mirrored?.warnings))
        const shaped = imageFromMeta(found.meta, {
          config,
          kind,
          layout: effectiveLayoutOf(found.meta, requestedLayout),
          reused: true,
          workspacePath: pickString(mirrored?.workspacePath),
        })
        finalLayout = effectiveLayoutOf(found.meta, finalLayout)
        if (shaped !== null) {
          images.push(shaped)
        } else {
          warnings.push(
            '命中了已有产物，但 meta.files 里没有可用的图片文件名，无法给出 images 项；'
              + '建议运行 hydro_workspace({action:"prune"}) 清理损坏产物后重画。',
          )
        }
        continue
      }
    }

    // 6b. staging + Python
    const { python, script } = assertWiring(d)
    const staging = await d.artifacts.newStaging()
    const invokeParams = buildInvokeParams({
      kind,
      layout: requestedLayout,
      dpi,
      format,
      legend,
      title,
      xlabel,
      ylabel,
      timeRange,
      workspaceRoot,
      allowOutside,
      maxInputBytes,
      chineseFont: capabilities.chineseFont,
      group,
      unitPlan,
      // 物化缓存要在 Python 侧也豁免，否则数据集形态一跑就报「path 越界」。
      allowedRoots: readableRoots(config),
    })

    /** @type {Record<string, any>} */
    let response
    try {
      response = await d.invokePython({
        python,
        script,
        operation: 'plot',
        params: invokeParams,
        artifactDir: staging.dir,
      })
    } catch (error) {
      throw translateInvokeError(error)
    }
    const data = isPlainObject(response?.data) ? response.data : {}
    const pythonWarnings = normalizeStrings(response?.warnings).concat(normalizeStrings(data.warnings))
    warnings.push(...pythonWarnings)
    const pythonImages = Array.isArray(data.images) ? data.images.filter(isPlainObject) : []
    const returnedLayout = pickString(data.layout)
    if (returnedLayout !== undefined) finalLayout = returnedLayout
    if (pythonImages.length === 0) {
      warnings.push('Python 未返回任何图片（data.images 为空）；本次没有可提交的产物。')
    }
    const firstImage = pythonImages[0]
    const payloads = Array.isArray(response?.artifacts) ? response.artifacts.filter(isPlainObject) : pythonImages
    if (payloads.length === 0) {
      // 没有载荷就没有可提交的产物；已记录 warning，继续处理其它分组。
      continue
    }

    // 6c. 提交。失败必须给自救路径（用户实测的 W6：只抛“提交失败”等于没说）。
    /** @type {Record<string, any>} */
    let meta
    try {
      meta = await d.artifacts.commit({
        stagingDir: staging.dir,
        class: 'plot',
        kind,
        dataset: datasetForStorage,
        basins: group.basins,
        params: groupParams,
        inputs: groupInputs,
        payloads,
        extra: {
          layout: returnedLayout ?? requestedLayout,
          width: toFiniteOrNull(firstImage?.width),
          height: toFiniteOrNull(firstImage?.height),
          ...(payloads.length > 1 ? { imageCount: payloads.length } : {}),
        },
        force: input.force === true,
      })
    } catch (error) {
      throw commitFailedError(error)
    }

    // 6d. 镜像
    const mirrored = await d.artifacts.mirror(meta, workspaceRoot === null ? undefined : { workspaceRoot })
    warnings.push(...normalizeStrings(mirrored?.warnings))
    const shaped = imageFromMeta(meta, {
      config,
      kind,
      layout: effectiveLayoutOf(meta, finalLayout),
      reused: false,
      workspacePath: pickString(mirrored?.workspacePath),
    })
    if (shaped !== null) images.push(shaped)
  }

  /** @type {Record<string, any>} */
  const result = {
    images,
    dataset: resolvedDataset,
    // 本次涉及的 dataset 列表。设计上**只会有一个**（dataset 在循环外解析一次）；
    // 若将来真的跨多个 dataset，这里给 `[]` 也不撒谎——绝不只报最后一个
    // （specs/08 边界条款 B11）。
    datasets: resolvedDataset === '' ? [] : [resolvedDataset],
    layout: finalLayout,
    warnings: dedupeWarnings(warnings),
  }
  // W8：dataset 会被规范化（中文/大写/超长 → ds-<hash8>），回显原值用户才认得出
  // 自己的项目。
  if (dataset !== undefined) result.datasetInput = dataset
  return result
}

/**
 * 产物提交失败 → `INTERNAL` + 可执行自救路径。
 *
 * 提交失败通常意味着目标目录里有半成品/损坏 meta，用户唯一的出路是
 * `force:true` 重建或 `prune` 隔离；错误里必须写出来，否则用户只能反复重试。
 *
 * @param {unknown} error
 * @returns {HydroToolError}
 */
function commitFailedError(error) {
  const hint = '加 force:true 重建，或运行 hydro_workspace({action:"prune"}) 清理损坏的产物目录后重试。'
  if (isHydroToolError(error)) {
    const details = isPlainObject(error.details) ? { ...error.details } : {}
    details.hint = typeof details.hint === 'string' && details.hint !== ''
      ? `${details.hint} ${hint}`
      : hint
    return new HydroToolError(error.code, error.message, { cause: error, details })
  }
  return new HydroToolError(
    ERROR_CODES.INTERNAL,
    `提交产物失败：${summarizeError(error)}。`,
    { cause: error, details: { hint } },
  )
}

/* ------------------------------------------------------------------ *
 * 参数校验
 * ------------------------------------------------------------------ */

/**
 * @param {unknown} raw
 * @returns {string} 合法 kind。
 * @throws {HydroToolError} `INVALID_INPUT`，message 列出全部 kind。
 */
function assertKind(raw) {
  if (raw === undefined || raw === null) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `缺少必需参数 kind；支持：${[...PLOT_KINDS].join('、')}。`,
      { details: { field: 'kind', allowed: [...PLOT_KINDS] } },
    )
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidField('kind', `必须是字符串，收到 ${describeType(raw)}。`)
  }
  const value = raw.trim()
  if (!/** @type {readonly string[]} */ (PLOT_KINDS).includes(value)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `未知的 kind ${JSON.stringify(value)}；支持：${[...PLOT_KINDS].join('、')}。`,
      {
        details: {
          field: 'kind',
          allowed: [...PLOT_KINDS],
          hint: 'kind 区分大小写；地图请用 map（需要 cartopy）。',
        },
      },
    )
  }
  return value
}

/**
 * @param {unknown} raw
 * @returns {string} `auto` | `overlay` | `facet`。
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertLayout(raw) {
  if (raw === undefined || raw === null) return 'auto'
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!/** @type {readonly string[]} */ (PLOT_LAYOUTS).includes(value)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `layout 必须是 ${[...PLOT_LAYOUTS].join(' / ')} 之一，收到 ${JSON.stringify(raw)}。`,
      { details: { field: 'layout', allowed: [...PLOT_LAYOUTS] } },
    )
  }
  return value
}

/**
 * @param {unknown} raw
 * @returns {string} `png` | `svg`。
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertFormat(raw) {
  if (raw === undefined || raw === null) return 'png'
  const value = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^\./, '') : ''
  if (!/** @type {readonly string[]} */ (PLOT_FORMATS).includes(value)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `format 必须是 ${[...PLOT_FORMATS].join(' / ')} 之一，收到 ${JSON.stringify(raw)}。`,
      {
        details: {
          field: 'format',
          allowed: [...PLOT_FORMATS],
          hint: 'pdf/jpg 暂不支持：png 适合查看，svg 适合排版。',
        },
      },
    )
  }
  return value
}

/**
 * @param {unknown} raw
 * @returns {number} 合法 dpi。
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertDpi(raw) {
  if (raw === undefined || raw === null) return DEFAULT_DPI
  const value = typeof raw === 'number' ? raw : Number.NaN
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < MIN_DPI || value > MAX_DPI) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `dpi 必须是 ${MIN_DPI}–${MAX_DPI} 之间的整数，收到 ${describeValue(raw)}。`,
      { details: { field: 'dpi', min: MIN_DPI, max: MAX_DPI, default: DEFAULT_DPI } },
    )
  }
  return value
}

/**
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
    throw invalidField('timeRange', `两个日期都必须是 YYYY-MM-DD 格式，收到 ${describeValue(raw)}。`)
  }
  if (start > end) {
    throw invalidField('timeRange', `起止顺序颠倒：起始日 ${start} 晚于结束日 ${end}。`)
  }
  return [start, end]
}

/**
 * @param {unknown} raw
 * @returns {string|undefined}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertOptionalDataset(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidField('dataset', '必须是非空字符串（不填表示按输入文件自动派生）。')
  }
  return raw.trim()
}

/**
 * DataSpec 的字符串字段（顺序即输出顺序）。
 * @type {readonly string[]}
 */
const DATA_SPEC_STRING_FIELDS = Object.freeze(['column', 'timeColumn', 'basinId', 'unit'])

/**
 * 校验并归一一个 DataSpec（与 specs/07 §2.1 同规则）。
 *
 * @param {unknown} raw
 * @param {string} side
 * @param {number} maxInlineSamples
 * @returns {Record<string, any>}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
function assertDataSpec(raw, side, maxInlineSamples) {
  if (!isPlainObject(raw)) {
    throw invalidField(side, `必须是 DataSpec 对象，收到 ${describeType(raw)}。`)
  }
  const hasPath = raw.path !== undefined && raw.path !== null
  const hasInline = raw.inline !== undefined && raw.inline !== null
  if (hasPath && hasInline) {
    throw invalidField(side, '的 path 与 inline 只能二选一（清空其中一个后重试）。')
  }
  if (!hasPath && !hasInline) {
    throw invalidField(side, '需要 path（.csv/.json/.npz 文件）或 inline（数字数组）之一。')
  }

  /** @type {Record<string, any>} */
  const spec = {}
  if (hasPath) {
    const path = pickString(raw.path)
    if (path === undefined) throw invalidField(`${side}.path`, '必须是非空字符串（可为相对路径）。')
    const extension = extensionOf(path)
    if (!/** @type {readonly string[]} */ (SUPPORTED_EXTENSIONS).includes(extension)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `${side}.path 的文件类型 ${extension === '' ? '（无扩展名）' : JSON.stringify(extension)} 不受支持；`
          + '如果 path 指向的是目录，请给出目录里的具体数据文件；'
          + `只支持 ${[...SUPPORTED_EXTENSIONS].join(' / ')}。`,
        {
          details: {
            field: `${side}.path`,
            supported: [...SUPPORTED_EXTENSIONS],
            hint: '把序列导出为 csv/json/npz 后再传入；Excel 文件请先另存为 CSV。',
          },
        },
      )
    }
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
    spec[field] = picked
  }
  return spec
}

/**
 * 校验 series/flows 数组（1..MAX_SERIES 条）。
 *
 * @param {unknown} raw
 * @param {string} field
 * @param {number} maxInlineSamples
 * @returns {SeriesItem[]}
 * @throws {HydroToolError} `INVALID_INPUT`。
 */
/**
 * dataset 形态的图例名补回序列条目上（`{dataset, basinId, variable, label}`）。
 *
 * `label` 不是 DataSpec 的一部分：物化器把它侧挂在解析结果上（`datasetLabel()`），
 * 而 `normalizeSeriesList()` 是从**原始入参对象**上读 `label` 的，所以在这里补一次。
 * 只加一个字段、不改其它内容，下游 `assertDataSpec` 会忽略它。
 *
 * @param {unknown} value - 单条或数组（`prepareDataSpec(List)` 的返回值）。
 * @returns {unknown}
 */
function withDatasetLabels(value) {
  const wasArray = Array.isArray(value)
  const list = wasArray ? /** @type {any[]} */ (value) : value === undefined || value === null ? [] : [value]
  /** @type {any[]} */
  const out = []
  let changed = false
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.label === 'string') {
      out.push(item)
      continue
    }
    const label = datasetLabel(item)
    if (label === undefined) {
      out.push(item)
      continue
    }
    changed = true
    out.push({ ...item, label })
  }
  if (!changed) return value
  return wasArray ? out : out[0]
}

function normalizeSeriesList(raw, field, maxInlineSamples) {
  if (!Array.isArray(raw)) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${field} 必须是 DataSpec 数组（1..${MAX_SERIES} 条），收到 ${describeType(raw)}。`,
      { details: { field, min: 1, max: MAX_SERIES } },
    )
  }
  if (raw.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${field} 至少需要 1 条序列（最多 ${MAX_SERIES} 条）。`,
      { details: { field, min: 1, max: MAX_SERIES } },
    )
  }
  if (raw.length > MAX_SERIES) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${field} 最多 ${MAX_SERIES} 条序列，收到 ${raw.length} 条。`,
      {
        details: {
          field,
          max: MAX_SERIES,
          hint: '分组过多请拆成多次调用，或先用 hydro_workspace({action:"list"}) 看已有产物。',
        },
      },
    )
  }
  return raw.map((item, index) => {
    const spec = assertDataSpec(item, `${field}[${index}]`, maxInlineSamples)
    /** @type {SeriesItem} */
    const normalized = { spec }
    const label = pickString(item?.label)
    const style = pickString(item?.style)
    if (label !== undefined) normalized.label = label
    if (style !== undefined) normalized.style = style
    const latColumn = pickString(item?.latColumn)
    const lonColumn = pickString(item?.lonColumn)
    if (latColumn !== undefined) normalized.latColumn = latColumn
    if (lonColumn !== undefined) normalized.lonColumn = lonColumn
    return normalized
  })
}

/**
 * 内联数组校验（长度与有限数）。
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
  if (raw.length < MIN_INLINE_SAMPLES || raw.length > maxInlineSamples) {
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      `${side}.inline 的样本数必须在 ${MIN_INLINE_SAMPLES}–${maxInlineSamples} 之间，收到 ${raw.length}。`,
      {
        details: {
          field: `${side}.inline`,
          min: MIN_INLINE_SAMPLES,
          max: maxInlineSamples,
          received: raw.length,
          hint: `样本较多时改用 path（.csv/.json/.npz）传入。`,
        },
      },
    )
  }
  /** @type {number[]} */
  const values = []
  for (const [index, value] of raw.entries()) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new HydroToolError(
        ERROR_CODES.INVALID_INPUT,
        `${side}.inline 的每个元素必须是有限数字，第 ${index} 项为 ${describeValue(value)}。`,
        {
          details: {
            field: `${side}.inline`,
            index,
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
 * 路径
 * ------------------------------------------------------------------ */

/**
 * 把 DataSpec 的 `path` 解析成绝对路径并做词法边界检查（与 specs/07 R15 同规则）。
 *
 * 权威校验在 Python 侧（`realpath` 后复核）；这里保证下发的永远是绝对路径，
 * 并在明显越界时尽早给出可行动的 `INVALID_INPUT`。
 *
 * @param {Record<string, any>} spec
 * @param {string} side
 * @param {string} workspaceRoot
 * @param {boolean} allowOutside
 * @returns {Record<string, any>}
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
 * 单位
 * ------------------------------------------------------------------ */

/**
 * 规划同一张图里各序列的单位（specs/08 §2.4，方案 A）。
 *
 * - 同族（体积流量 / 深度速率 / 绝对深度）自动换算：只差一个常数，不打扰用户。
 * - 跨族（m^3/s ↔ mm/d）需要流域面积，插件不猜 → `UNIT_MISMATCH` + 两条出路。
 * - 已收录单位与未收录写法混用同样拒绝：无法确认是否等价，静默叠加会画出错图。
 *
 * @param {SeriesItem[]} items
 * @returns {import('./unit-plan.js').UnitPlan}
 * @throws {HydroToolError} `UNIT_MISMATCH`。
 */
function buildUnitPlan(items) {
  const rawUnits = items.map((item) => pickString(item?.spec?.unit))
  /** @type {import('./unit-plan.js').UnitPlan} */
  let plan
  try {
    plan = planUnitConversion(rawUnits, {
      labelFor: (index) => pickString(items[index]?.label)
        ?? pickString(items[index]?.spec?.basinId)
        ?? `series-${index + 1}`,
    })
  } catch (error) {
    const details = /** @type {any} */ (error)?.details
    if (error instanceof Error && error.name === 'UnitFamilyMismatch') {
      throw new HydroToolError(ERROR_CODES.UNIT_MISMATCH, error.message, { details })
    }
    throw error
  }
  const providedUnits = items
    .map((item) => pickString(item?.spec?.unit))
    .filter((raw) => raw !== undefined)
  const known = items.filter((item) => {
    const raw = pickString(item?.spec?.unit)
    return raw !== undefined && !plan.unknown.includes(raw)
  })
  void providedUnits
  if (plan.unknown.length > 0 && known.length > 0) {
    throw new HydroToolError(
      ERROR_CODES.UNIT_MISMATCH,
      `同一张图里既有已收录单位（${[...new Set(known.map((item) => pickString(item.spec.unit)))].join('、')}），`
        + `又有未收录单位（${plan.unknown.join('、')}），无法确认两者是否等价；`
        + '请把它们统一成 hydro_convert 认得的写法后再画图。',
      {
        details: {
          units: [...new Set([...known.map((item) => pickString(item.spec.unit)), ...plan.unknown])],
          unknown: plan.unknown,
          hint: '把未知单位改写成规范写法（如 mm/d、m^3/s、mm/h、mm/3h），或先用 hydro_convert 统一后再画。',
        },
      },
    )
  }
  if (plan.unknown.length > 1) {
    plan.warnings.push(
      `序列单位写法不同（${plan.unknown.join(' vs ')}）且无法确认是否等价；已按原始数值绘制。`,
    )
  }
  return plan
}

/**
 * rainfall_runoff 的降水单位检查：长度单位缺失只 warning（不阻断）。
 *
 * @param {Record<string, any>|undefined} rainfall
 * @returns {string[]}
 */
function assertRainfallUnit(rainfall) {
  const raw = pickString(rainfall?.unit)
  if (raw === undefined) {
    return ['rainfall 未给 unit，已按 mm/day 标注纵轴；如不是请显式传入 unit。']
  }
  const canonical = canonicalUnitOf(raw)
  const kind = unitKind(canonical)
  if (kind === 'depth' || kind === 'depth_rate') return []
  return [`rainfall 的单位 ${raw} 看起来不是降水深度单位（mm/in 或 mm/d、mm/h、mm/3h）；请确认。`]
}

/**
 * 单位归一（复用 `convert.logic.js` 的单一事实来源）。
 *
 * 未收录写法会退回"trim + 小写 + 去空白"的原文，保持可读的 warning/错误文本。
 *
 * @param {string} value
 * @returns {string}
 */
function canonicalUnitOf(value) {
  const canonical = normalizeCanonicalUnit(value)
  if (canonical !== undefined) return canonical
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

/**
 * 单位归一（兼容旧调用点：只返回规范写法或原文）。
 * @param {string} value
 * @returns {string}
 */
function normalizeUnit(value) {
  return canonicalUnitOf(value)
}

/* ------------------------------------------------------------------ *
 * 环境与能力
 * ------------------------------------------------------------------ */

/**
 * 环境就绪 + kind 可用性检查（specs/08 R9/R10）。
 *
 * @param {PlotDeps} deps
 * @param {string} kind
 * @returns {Promise<{plotKinds: string[], chineseFont: boolean}>}
 * @throws {HydroToolError} `ENV_NOT_READY` / `INVALID_INPUT`。
 */
async function requireCapabilities(deps, kind) {
  if (typeof deps.env?.status !== 'function') {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      '无法确认 Python 环境状态：环境层未接线（缺少 deps.env.status）。',
      { details: { hints: [ENSURE_HINT], hint: ENSURE_HINT } },
    )
  }
  /** @type {Record<string, any>} */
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
  if (!isPlainObject(status) || status.ready !== true) {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `Python 环境尚未就绪，无法画图（本工具不会自行安装环境）。${ENSURE_HINT}`,
      { details: { hints: [ENSURE_HINT], hint: ENSURE_HINT } },
    )
  }

  const capabilities = isPlainObject(status.capabilities) ? status.capabilities : {}
  const plotKinds = Array.isArray(capabilities.plotKinds)
    ? capabilities.plotKinds.filter((item) => typeof item === 'string')
    : []
  const chineseFont = capabilities.chineseFont === true

  if (plotKinds.length === 0) {
    throw new HydroToolError(
      ERROR_CODES.ENV_NOT_READY,
      `环境能力探测为空（matplotlib/hydroutils 可能未装好），无法画图。${ENSURE_HINT}`,
      { details: { hints: [ENSURE_HINT], hint: ENSURE_HINT, capabilities } },
    )
  }
  if (!plotKinds.includes(kind)) {
    const cartopyMissing = Array.isArray(capabilities.missing) && capabilities.missing.includes('cartopy')
    throw new HydroToolError(
      ERROR_CODES.INVALID_INPUT,
      kind === 'map' && cartopyMissing
        ? 'kind=map 需要 cartopy，但当前环境缺少它；map 已从可用 kind 中剔除。'
        : `当前环境不支持 kind=${kind}（可用：${plotKinds.join('、')}）。`,
      {
        details: {
          field: 'kind',
          available: plotKinds,
          missing: Array.isArray(capabilities.missing) ? capabilities.missing : [],
          hint: kind === 'map' && cartopyMissing
            ? '调用 hydro_workspace({action:"ensure"}) 重装环境以装上 cartopy，或改用 timeseries/scatter 等 kind。'
            : '换一个可用 kind，或调用 hydro_workspace({action:"ensure"}) 修复环境。',
        },
      },
    )
  }
  return { plotKinds, chineseFont }
}

/**
 * 解析会话工作目录（specs/08 R4）。
 *
 * 优先用接线层直接给的 `deps.workspaceRoot`；为空时回退诊断工具同款的
 * `workingDirectory.ensure(agent, signal)`（DSH 的可选服务）。两者都拿不到时返回
 * `null` —— 调用方只在**确实需要**时（用了 path / 要镜像）报错，不猜 cwd。
 *
 * @param {PlotDeps} deps
 * @returns {Promise<string|null>} 已归一的绝对路径；不可用时 null。
 * @throws {HydroToolError} 服务抛错时 `INTERNAL`（接线/会话问题，不静默降级）。
 */
async function resolveWorkspaceRoot(deps) {
  const direct = pickString(deps.workspaceRoot)
  if (direct !== undefined && isAbsolute(direct)) return resolvePath(direct)
  if (typeof deps.workingDirectory?.ensure !== 'function') return null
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
  const resolved = pickString(directory)
  return resolved !== undefined && isAbsolute(resolved) ? resolvePath(resolved) : null
}

/**
 * 校验接线（解释器 / 脚本 / invokePython）。缺失属装配问题，归 INTERNAL。
 *
 * @param {PlotDeps} deps
 * @returns {{python: string, script: string}}
 * @throws {HydroToolError} `INTERNAL`。
 */
function assertWiring(deps) {
  if (typeof deps.invokePython !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '画图工具未接线（缺少 deps.invokePython）。', {
      details: { hint: '这是接线问题；请检查插件装配顺序（bridge/invoke）。' },
    })
  }
  if (!isPlainObject(deps.artifacts) || typeof deps.artifacts.newStaging !== 'function') {
    throw new HydroToolError(ERROR_CODES.INTERNAL, '画图工具未接线（缺少 deps.artifacts 产物库门面）。', {
      details: { hint: '这是接线问题；请检查 createArtifactStore 是否注入。' },
    })
  }
  const python = pickString(deps.paths?.python)
  const script = pickString(deps.paths?.script)
  if (python === undefined || script === undefined) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '画图工具未接线（缺少解释器或脚本路径：deps.paths.python / deps.paths.script）。',
      { details: { hint: '这是接线问题；环境就绪后由接线层解析 venv 解释器路径。' } },
    )
  }
  return { python, script }
}

/**
 * 把桥接异常翻译成工具层错误：已是 `HydroToolError` 的原样透传（TC-08-20）。
 *
 * @param {unknown} error
 * @returns {HydroToolError}
 */
function translateInvokeError(error) {
  if (isHydroToolError(error)) return error
  return new HydroToolError(ERROR_CODES.INTERNAL, `调用 Python 画图脚本失败：${summarizeError(error)}。`, {
    cause: error,
    details: { hint: '检查 venv 解释器与 python/plot.py 是否可执行；必要时重新 ensure。' },
  })
}

/* ------------------------------------------------------------------ *
 * 编排
 * ------------------------------------------------------------------ */

/**
 * 按流域分组（specs/08 R7/R8）。
 *
 * - `separate:false` → 一组：`basins` 是**实际给出的** basinId 去重列表
 *   （一个都没给就是 `[]`，槽位由产物层落到 `_multi`）；
 * - `separate:true` → 每个 basin 一组；**没给 basinId 时每条序列自成一组、`basins`
 *   为 `[]`**，绝不虚构 `s1…sN` 这类占位流域名（用户实测 P1-a：凭空出现的
 *   `"basinIds": ["s1","s2"]` 没人看得懂，也没处查）。
 *
 * @param {SeriesItem[]} items
 * @param {boolean} separate
 * @returns {Array<{items: SeriesItem[], flows: SeriesItem[], basins: string[]}>}
 */
function groupByBasin(items, separate) {
  /** @param {SeriesItem} item @returns {string|undefined} */
  const basinOf = (item) => pickString(item.spec.basinId)

  if (!separate) {
    const keys = items.map(basinOf).filter((basin) => basin !== undefined)
    return [{ items, flows: items, basins: [...new Set(keys)] }]
  }

  // 有 basinId 的按 id 合并；**没有 basinId 的每条自成一组**（separate 的语义
  // 是"每条序列一张图"），但组内 basins 保持 `[]` —— 绝不用 s1/s2 之类占位名。
  /** @type {Array<{basin: string|undefined, groupItems: SeriesItem[]}>} */
  const buckets = []
  for (const item of items) {
    const basin = basinOf(item)
    const existing = basin === undefined
      ? undefined
      : buckets.find((bucket) => bucket.basin === basin)
    if (existing !== undefined) existing.groupItems.push(item)
    else buckets.push({ basin, groupItems: [item] })
  }
  return buckets.map(({ basin, groupItems }) => ({
    items: groupItems,
    flows: groupItems,
    basins: basin === undefined ? [] : [basin],
  }))
}

/**
 * 取一组的流量/径流序列（rainfall_runoff 与非 rainfall_runoff 同形）。
 * @param {any} group
 * @returns {SeriesItem[]}
 */
function groupFlows(group) {
  return Array.isArray(group?.flows) ? group.flows : group?.items ?? []
}

/**
 * content-key 用的参数快照。
 *
 * **所有会改像素的字段都计入 key**（specs/03 §2.3 / 边界条款 B11）：
 *   - `title` / `xlabel` / `ylabel`：图面文字（只改标题也必须重画，用户实测 P0-c）；
 *   - `legend`：画不画图例；
 *   - `series[].label`：图例文字；
 *   - `series[].style`：线型（实线/虚线…）；
 *   - `series[].basinId`：决定默认图例名与流域归属。
 *
 * @param {{kind: string, layout: string, separate: boolean, dpi: number, format: string,
 *   timeRange?: [string, string], legend: boolean, title?: string, xlabel?: string,
 *   ylabel?: string, series: Array<Record<string, any>>}} input
 * @returns {Record<string, unknown>}
 */
function buildStorageParams({ kind, layout, separate, dpi, format, timeRange, legend, title, xlabel, ylabel, series }) {
  /** @type {Record<string, unknown>} */
  const params = { kind, layout, separate, dpi, format, legend }
  if (timeRange !== undefined) params.timeRange = timeRange
  // 缺省（undefined）不写入：同一个请求两次调用必须得到同一个 key。
  if (title !== undefined) params.title = title
  if (xlabel !== undefined) params.xlabel = xlabel
  if (ylabel !== undefined) params.ylabel = ylabel
  params.series = (Array.isArray(series) ? series : []).map((item) => {
    /** @type {Record<string, unknown>} */
    const descriptor = {}
    const basinId = pickString(item?.spec?.basinId)
    if (basinId !== undefined) descriptor.basinId = basinId
    const label = pickString(item?.label)
    if (label !== undefined) descriptor.label = label
    const style = pickString(item?.style)
    if (style !== undefined) descriptor.style = style
    return descriptor
  })
  return params
}

/**
 * 组装下发给 Python 的请求参数（specs/08 §2.6 / plot.py 的 job）。
 *
 * @param {object} input
 * @param {string} input.kind
 * @param {string} input.layout
 * @param {number} input.dpi
 * @param {string} input.format
 * @param {boolean} input.legend
 * @param {string|undefined} input.title
 * @param {string|undefined} input.xlabel
 * @param {string|undefined} input.ylabel
 * @param {[string, string]|undefined} input.timeRange
 * @param {string|null} input.workspaceRoot
 * @param {boolean} input.allowOutside
 * @param {number} input.maxInputBytes
 * @param {boolean} input.chineseFont
 * @param {any} input.group
 * @returns {Record<string, unknown>}
 */
function buildInvokeParams({
  kind,
  layout,
  dpi,
  format,
  legend,
  title,
  xlabel,
  ylabel,
  timeRange,
  workspaceRoot,
  allowOutside,
  maxInputBytes,
  chineseFont,
  group,
  unitPlan,
  allowedRoots,
}) {
  /** @type {Record<string, unknown>} */
  const params = {
    kind,
    layout,
    dpi,
    format,
    legend,
    chineseFont,
    workspaceRoot,
    allowDataOutsideWorkspace: allowOutside,
    maxInputBytes,
  }
  // 物化缓存（<cacheRoot>/series）也要在 Python 侧豁免，否则 DatasetSpec 形态
  // 会死在脚本里那句「path 越界」（真机事故）。这不是内容参数，不进 reuse key。
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) params.allowedRoots = allowedRoots
  if (title !== undefined) params.title = title
  if (xlabel !== undefined) params.xlabel = xlabel
  if (ylabel !== undefined) params.ylabel = ylabel
  if (timeRange !== undefined) params.timeRange = timeRange

  if (kind === 'rainfall_runoff') {
    params.rainfall = compactSeriesPayload({ spec: group.rainfall ?? {} }, 'rainfall', null)
    params.flows = groupFlows(group).map((item, index) => compactSeriesPayload(item, `flow-${index + 1}`, unitPlan))
  } else {
    params.series = group.items.map((item, index) => compactSeriesPayload(item, `series-${index + 1}`, unitPlan))
  }
  return params
}

/**
 * 一条序列的下发形状：`{ input: DataSpec, label?, style?, latColumn?, lonColumn? }`。
 *
 * @param {SeriesItem} item
 * @param {string} fallbackLabel
 * @returns {Record<string, unknown>}
 */
function compactSeriesPayload(item, fallbackLabel, unitPlan) {
  const spec = isPlainObject(item?.spec) ? item.spec : {}
  /** @type {Record<string, unknown>} */
  const payload = { input: compactSpec(spec) }
  // 方案 A：把每条序列换算到本图的目标单位（同族只差一个常数），并把 unit
  // 改写成目标单位——否则 Python 会按各自的原始单位标注纵轴，图里出现两套单位。
  const rawUnit = pickString(spec.unit)
  if (unitPlan !== null && unitPlan !== undefined && unitPlan.targetUnit !== null && rawUnit !== undefined) {
    const scale = unitPlan.scaleOf(rawUnit)
    if (scale !== 1) payload.unitScale = scale
    payload.input = { .../** @type {Record<string, unknown>} */ (payload.input), unit: unitPlan.targetUnit }
  }
  payload.label = pickString(item?.label) ?? pickString(spec.basinId) ?? fallbackLabel
  if (item?.style !== undefined) payload.style = item.style
  if (item?.latColumn !== undefined) payload.latColumn = item.latColumn
  if (item?.lonColumn !== undefined) payload.lonColumn = item.lonColumn
  // map 的默认列名（specs/08 §2.3）
  if (payload.latColumn === undefined) payload.latColumn = 'lat'
  if (payload.lonColumn === undefined) payload.lonColumn = 'lon'
  return payload
}

/**
 * 只保留 DataSpec 的已知字段（未知字段不进信封）。
 *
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
 * 结果整形
 * ------------------------------------------------------------------ */

/**
 * 从 meta 整形一条 `images[]`。
 *
 * @param {Record<string, any>} meta
 * @param {{config: Record<string, any>, kind: string, layout: string, reused: boolean, workspacePath?: string}} input
 * @returns {Record<string, any>|null} meta 不合法时返回 null。
 */
function imageFromMeta(meta, { config, kind, layout, reused, workspacePath }) {
  const artifactId = typeof meta.artifactId === 'string' ? meta.artifactId : ''
  const files = Array.isArray(meta.files) ? meta.files.filter(isPlainObject) : []
  const file = files.find((item) => typeof item.name === 'string')
  if (artifactId === '' || file === undefined) return null
  const extra = isPlainObject(meta.extra) ? meta.extra : {}
  /** @type {Record<string, any>} */
  const image = {
    path: join(artifactRoot(config), ...artifactId.split('/'), file.name),
    artifactId,
    kind: typeof meta.kind === 'string' ? meta.kind : kind,
    basinIds: Array.isArray(meta.basins) ? meta.basins.filter((item) => typeof item === 'string') : [],
    width: toFiniteOrNull(extra.width),
    height: toFiniteOrNull(extra.height),
    bytes: Math.max(0, Math.trunc(Number(file.bytes) || 0)),
    layout,
    reused,
  }
  if (workspacePath !== undefined) image.workspacePath = workspacePath
  return image
}

/**
 * 取产物记录的布局（`meta.extra.layout` 优先），否则用给定兜底。
 *
 * @param {Record<string, any>} meta
 * @param {string} fallback
 * @returns {string}
 */
function effectiveLayoutOf(meta, fallback) {
  const extra = isPlainObject(meta?.extra) ? meta.extra : {}
  return pickString(extra.layout) ?? fallback
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 取文件扩展名（小写、带点）；没有扩展名返回空串。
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
 * 数值归一：有限数原样，其余 null（JSON 里 null 表示"未知"）。
 * @param {unknown} value
 * @returns {number|null}
 */
function toFiniteOrNull(value) {
  // Number(null) === 0：宽高缺省必须保持 null，不能变成 0（老产物没有尺寸记录）。
  if (value === null || value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 非空字符串原样返回，其余归一为 `undefined`。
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
function normalizeStrings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []
}

/**
 * 去重但保序（同一 warning 可能来自 JS 预检与 Python 两侧）。
 * @param {string[]} warnings
 * @returns {string[]}
 */
function dedupeWarnings(warnings) {
  return [...new Set(warnings.filter((item) => typeof item === 'string' && item !== ''))]
}

/**
 * 构造字段级 `INVALID_INPUT`。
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
 * `maxInputBytes` 归一：正数才采用，其余回落默认值。
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeMaxInputBytes(raw) {
  const value = Math.trunc(Number(raw))
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_INPUT_BYTES
  return value
}

/**
 * `allowDataOutsideWorkspace` 归一：只有显式 `true` 才放宽。
 * @param {unknown} raw
 * @returns {boolean}
 */
function normalizeAllow(raw) {
  return raw === true ? true : DEFAULT_ALLOW_DATA_OUTSIDE_WORKSPACE
}

/**
 * 单行异常摘要。
 * @param {unknown} error
 * @returns {string}
 */
function summarizeError(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
