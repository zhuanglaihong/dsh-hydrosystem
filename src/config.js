// @ts-check
/**
 * 插件配置：**只做 schema 声明与再导出**。
 *
 * 设计原则（遵循 DSH 插件规范）：
 *   - 可调值放这里，用户通过 profile 的 cordis.patch.yml 覆盖；
 *     用户的 patch 层在插件升级后依然保留。
 *   - 路径类字段（dataRoot/stateRoot/cacheRoot）由 bundle patch 用
 *     `!!js dshHomePath(...)` 注入；**代码同时提供兜底**：字段缺省或为空串时
 *     按 $DSH_HOME 自行推导，因此不依赖某个 patch 表达式符号是否存在
 *     （实测 dshPath 在 0.2.2 系列的 patch 上下文里不可用）。
 *   - 保留期用「天」表示，`0` 表示永不自动删除（用户成果类产物）。
 *
 * 分层（specs/02-config.md §7-Q1）：
 *   语义归一（默认值推导、枚举校验、空串归一）在 `./config.normalize.js`。
 *   本文件顶层 import `@deepseek-ai/schemastery`，在零依赖环境下无法被 import；
 *   把纯逻辑拆出去后，那部分即可被单元测试直接覆盖。
 *
 * @module dsh-hydrosystem/config
 */

import z from '@deepseek-ai/schemastery'

/**
 * Loader 配置 schema。
 *
 * 三个根目录刻意声明为**可选**（默认空串）：patch 提供时以 patch 为准，
 * 未提供时由 `defaultRoots()` 推导。这样插件不会因为某个 `!!js` 助手在
 * 特定版本缺失而整个激活失败。
 */
export const Config = z.object({
  /** 插件空间：venv 的根；缺省为 $DSH_HOME/data/hydrosystem。 */
  dataRoot: z.string().default(''),
  /** 日志、runtime.json、锁与清理状态的根；缺省为 $DSH_HOME/state/hydrosystem。 */
  stateRoot: z.string().default(''),
  /** 临时请求与中间文件的根；缺省为 $DSH_HOME/cache/hydrosystem。 */
  cacheRoot: z.string().default(''),

  /**
   * **静态仓库根**（默认 `$DSH_HOME/hydrosystem`）：数据集 / 产物 / 率定结果 /
   * 数据集登记表。与上面三个根性质不同——它放的是**用户资产**，不随插件卸载消失，
   * 重装后重新指向同一目录即可接着用；上面的 data/state/cache 属于插件空间，
   * 卸载即删、可随时重建。
   */
  hydrosystemRoot: z.string().default(''),
  /** 数据集根；缺省为 `<hydrosystemRoot>/dataset`，同时写入 hydro_setting.yml 的 storage.local.root。 */
  datasetsDir: z.string().default(''),
  /** 数据集登记表根；缺省为 `<hydrosystemRoot>/registry`。 */
  registryDir: z.string().default(''),
  /** 率定结果根；缺省为 `<hydrosystemRoot>/calibrate`。 */
  calibrateDir: z.string().default(''),
  /** 产物库根；缺省为 `<hydrosystemRoot>/artifacts`。 */
  artifactsDir: z.string().default(''),

  /** 外部 Python 解释器绝对路径；非空时跳过自管环境（高级用法）。 */
  pythonPath: z.string().default(''),
  /**
   * darwin 上是否允许把 DSH 自带 Python 当 venv 基底。
   *
   * 默认 `false`：DSH 自带解释器是 hardened runtime（`codesign` 显示
   * `flags=0x10000(runtime)`），macOS 强制 library validation，只能加载同一
   * Team ID 签名的 `.so`，因此 pip 下载的 wheel 会 `dlopen` 失败（安装"成功"
   * 但 import 全挂）。仅在明确知道自己换过签名/不需要 pip wheel 时才打开。
   */
  allowBundledPythonOnDarwin: z.boolean().default(false),
  /**
   * 插件激活即在后台准备环境（默认 `true`，specs/04 §3.5）。
   *
   * 产品要求：用户装完插件就该能直接用，不需要在对话里让我们「准备环境」。
   * 后台任务不阻塞激活，失败只写 `last-failure.json` 与日志。
   */
  autoProvision: z.boolean().default(true),
  /**
   * 最小依赖安装 + 清理（默认 `true`，specs/04 §3.2 步骤 5a/5b/5c）。
   *
   * `hydroutils` 把文档工具声明成了运行时依赖（mkdocs 全家桶 / mkdocstrings /
   * gitpython / numba / rich / tqdm），实测多占约 190 MB。改为
   * `--no-deps` + 显式依赖清单，再清掉 site-packages 里的 tests/test/
   * __pycache__ 与 pip 后，venv 从 399 MB 降到 212 MB。
   * 若怀疑瘦身削掉了必需文件，把它设为 `false` 重试（会自动重建 venv）。
   */
  slimEnvironment: z.boolean().default(true),
  /** pip 索引地址；空表示使用 pip 默认源。 */
  pipIndexUrl: z.string().default(''),
  /** 固定的 hydroutils 版本。 */
  hydroutilsVersion: z.string().default('0.2.0'),
  /** 单次环境安装的超时（毫秒）。 */
  installTimeoutMs: z.natural().default(900_000),
  /**
   * 单次公开数据集下载的超时（毫秒，默认 6 小时）。
   *
   * 与安装超时分开：CAMELS-US 是 13.6 GiB，按 10 MB/s 也要 20 分钟以上，
   * 慢网可达数小时；沿用安装的 15 分钟会必然超时并把下载判成失败。
   */
  downloadTimeoutMs: z.natural().default(21_600_000),

  /**
   * 单次率定的超时上限（毫秒，默认 30 分钟）。
   *
   * 这是 fast/custom 档的安全网：fast 的评估预算本就按「约 30 分钟模型求值」反推，
   * 正常几秒到几分钟就收敛，30 分钟只用来兜住跑飞的进程。
   * **precise 档不受这个值限制**——它上限 10 万次评估、慢模型可能跑几小时，
   * 由 `run.logic.js` 单独给一个更宽的上限（默认 6 小时），否则会在 30 分钟被
   * SIGKILL、信封丢失、几小时计算全废（审阅 P0-4）。把它调大可同时放宽两档。
   */
  calibrateTimeoutMs: z.natural().default(1_800_000),

  /**
   * 可用性核查「准备阶段」的超时（毫秒，默认 2 分钟）。
   *
   * 准备阶段指从启动到第一条逐流域进度之间的读取/初始化。大数据集（如 caravan）
   * 或慢 reader 可能超过 45 秒才发首条进度，旧的 45 秒硬编码会把它们误判为失败。
   * 这里放宽到 2 分钟并允许配置；整体核查仍受 installTimeoutMs 兜底。
   */
  surveyPreparationTimeoutMs: z.natural().default(120_000),

  /** 允许内联数组的最大样本数；超出时要求使用文件路径。 */
  maxInlineSamples: z.natural().default(4096),
  /**
   * `hydro_inspect` 返回的最大列数（默认 500）。
   *
   * 10 万列宽表的体检信封曾达 23 MB、并产生近 10 万条重复 warning；截断后用
   * `columnsTruncated`/`columnsTotal` 显式声明，响应体积才可控。
   */
  maxInspectColumns: z.natural().default(500),
  /**
   * `hydro_series` 的规模守卫：`流域数 × 时间步数 × 变量数` 上限（默认 1e8）。
   *
   * 上游在缓存稀疏时是"整段切片 + 逐 batch 建缓存"的密集 IO，CAMELS
   * 671 站 × 35 年 × 8 变量一次拉全会 OOM。超限直接拒绝并提示缩小范围。
   */
  maxSeriesCells: z.natural().default(100_000_000),
  /**
   * 是否允许输入数据文件落在会话工作区之外。
   *
   * 默认 `false`（specs/07 R15）：`path` 解析后必须落在会话工作目录内，
   * `..` 或符号链接逃逸一律拒绝。只有在明确要读工作区外数据时才打开。
   */
  allowDataOutsideWorkspace: z.boolean().default(false),
  /** 单个输入文件的大小上限（字节，默认 256 MiB）；超限要求先切片/降采样。 */
  maxInputBytes: z.natural().default(268_435_456),
  /**
   * 输入文件指纹策略：默认 `sha256`（内容哈希，正确性优先）。
   *
   * `mtime-size` 只适合超大文件的显式选择：它不读内容，内容变了而大小与 mtime
   * 没变时会误判为同一输入（用户实测的 P0）。
   */
  hashStrategy: z.string().default('sha256'),

  /** 是否把图类产物镜像到会话工作区，方便用户直接查看。 */
  mirrorPlots: z.boolean().default(true),
  /** 镜像根目录；空表示 <session workspace>/.dsh-hydrosystem。 */
  mirrorDir: z.string().default(''),

  /** 图类产物保留天数；0 表示永不删除。 */
  retentionPlotDays: z.natural().default(30),
  /** 指标类产物保留天数；0 表示永不删除。 */
  retentionDiagnoseDays: z.natural().default(90),
  /** 单位换算产物保留天数；0 表示永不删除。 */
  retentionConvertDays: z.natural().default(7),
  /** 时序类产物保留天数；0 表示永不删除。 */
  retentionSeriesDays: z.natural().default(30),
  /** 质检产物的保留天数；0 表示永不删除（`hydro_qc` 的干净序列与报告）。 */
  retentionQcDays: z.natural().default(90),

  /**
   * 启用的水文包；后续新增包时在此追加。
   * `hydroutils` → hydro_inspect / hydro_diagnose / hydro_plot / hydro_convert / hydro_qc / hydro_workspace；
   * `hydrodataset` → hydro_dataset / hydro_catalog / hydro_series；
   * `hydromodel` → hydro_model / hydro_calibrate / hydro_simulate / hydro_evaluate（率定依赖是可选装）。
   */
  enabledPackages: z.array(z.string()).default(['hydroutils', 'hydrodataset', 'hydromodel']),
  /** 只启用部分工具；空数组表示全部启用。 */
  enabledTools: z.array(z.string()).default([]),
})

// 归一逻辑与相关常量的唯一实现在纯模块里，这里只做再导出，
// 保证 `import { normalizeConfig } from './config.js'` 的既有用法不变。
export * from './config.normalize.js'