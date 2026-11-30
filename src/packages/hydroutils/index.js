// @ts-check
/**
 * packages/hydroutils/index.js — hydroutils 适配层的装配入口。
 *
 * 职责：把「环境层 / 产物层 / 数据集层」拼成工具层需要的 `deps`，并按固定顺序
 * 注册工具。**本文件不含水文算法，也不含业务判断**——判断都在各自模块里。
 *
 * 注册顺序（不可调换）：
 *   1. `hydro_workspace` 必须先注册：环境不可用时，模型仍需要一个可调用的入口
 *      去 ensure / 看 status，否则只能看到一堆 ENV_NOT_READY 而无从自救。
 *   2. `hydro_diagnose` 在 workspace 之后注册。环境未就绪时**不阻塞注册**：
 *      工具始终可调用，调用时才报 ENV_NOT_READY（specs/07 R11）。
 *   3. 其余工具（inspect / plot / convert）在 P3–P4 加入。
 *
 * @module dsh-hydrosystem/packages/hydroutils
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ERROR_CODES, HydroToolError } from '../../bridge/errors.js'
import { invokePython } from '../../bridge/invoke.js'
import { readRuntimeState } from '../../env/runtime-state.js'
import { ensureEnvironment, readProvisioning, startAutoProvision } from '../../env/provision.js'
import { createArtifactStore } from '../../artifacts/store.js'
import { listDatasetRecords } from '../../data/registry.js'
import { createDatasetResolver } from '../../data/series-resolver.js'
import { registerConvertTool } from './tools/convert.js'
import { registerDiagnoseTool } from './tools/diagnose.js'
import { registerInspectTool } from './tools/inspect.js'
import { registerPlotTool } from './tools/plot.js'
import { registerWorkspaceTool } from './tools/workspace.js'

/**
 * 装配所需依赖。
 * @typedef {object} HydroutilsDeps
 * @property {import('../../config.normalize.js').ResolvedConfig} config
 * @property {any} io - 生产 I/O（createNodeIo 的返回值）。
 * @property {(name: string) => boolean} [isToolEnabled] - 工具启用判定。
 * @property {{info?: Function, warn?: Function, debug?: Function}} [logger]
 */

/**
 * 注册 hydroutils 的已实现工具。
 *
 * 同步返回 disposer 数组，便于 `ctx.effect` 的清理函数同步收集。
 *
 * @param {any} ctx - cordis Context，工具经 `ctx.tools` 注册。
 * @param {HydroutilsDeps} deps
 * @returns {Array<() => void>} 已注册工具的 disposer 列表。
 */
export function registerHydroutils(ctx, deps) {
  const { config, io } = deps
  const isToolEnabled = deps.isToolEnabled ?? (() => true)

  // 解释器路径只能在调用时确定：venv 可能在插件注册之后才 ensure 出来。
  // **所有工具共用同一份 runtime**——历史上 diagnose 与其它工具各持一份引用，
  // 导致 env.status() 只回填了 diagnose 的那份，新工具读到空路径而报"未接线"。
  const toolRuntime = { python: '' }
  const env = createEnvAdapter({
    config,
    io,
    onInterpreter(python) {
      toolRuntime.python = python
    },
  })

  // 会话工作目录与解释器都必须在**调用时**解析（插件进程内只注册一次）：
  //  - workspaceRef：任何工具解析出会话目录后写回，产物层镜像据此确定目标
  //  - toolRuntime.python：env.status() 解析出解释器后写回（venv 可能晚于注册才就绪）
  // 固定 Python 侧缓存目录（specs/04 §3.2）：
  //  - MPLCONFIGDIR：matplotlib 字体缓存。不注入时每个子进程都重建（数十秒）且无法写 ~/.matplotlib
  //  - PYTHONPYCACHEPREFIX：字节码缓存，避免散落到 site-packages 里把瘦身成果又涨回去
  const pythonEnv = {
    MPLCONFIGDIR: join(config.cacheRoot, 'matplotlib'),
    PYTHONPYCACHEPREFIX: join(config.cacheRoot, 'pycache'),
  }

  const workspaceRef = { value: null }
  const workingDirectory = createWorkingDirectoryView(ctx, workspaceRef)
  const artifacts = createArtifactStore({
    config,
    io,
    getWorkspaceRoot: () => workspaceRef.value,
  })

  const adapters = {
    config,
    env,
    artifacts,
    datasets: createDatasetAdapter({ io: deps.io, config }),
    // 数据层体检（specs/10 §2.5）。解释器必须**调用时**取，否则首次 status 时
    // 环境还没就绪，imports 会被写死成 null 并一直这样报下去。
    data: {
      collect: () => deps.data.collect({ interpreter: toolRuntime.python }),
    },
  }

  /**
   * 为单个工具构造 deps：绑定该工具的 Python 脚本与共享的调用器。
   * @param {string} scriptRelative - 相对本文件的脚本路径。
   */
  // DataSpec 第三形态（`{dataset,basinId,variable}`）的物化器：四个消费工具共用。
  // 解释器在**调用时**才解析（物化要起 Python），所以这里只传 config/io。
  const resolveDataset = createDatasetResolver({ config, io })

  const toolDeps = (scriptRelative) => {
    const script = fileURLToPath(new URL(scriptRelative, import.meta.url))
    return {
      config,
      env,
      workingDirectory,
      artifacts,
      resolveDataset,
      paths: {
        get python() {
          return toolRuntime.python
        },
        script,
      },
      invokePython: makeInvoker({ config, io, runtime: toolRuntime, script }),
    }
  }

  /** @type {Array<() => void>} */
  const disposers = []
  if (isToolEnabled('hydro_workspace')) {
    disposers.push(registerWorkspaceTool(ctx, adapters))
  }
  // 顺序在 workspace 之后：环境不可用时先让模型有 ensure 入口（specs/07 R11）
  if (isToolEnabled('hydro_diagnose')) {
    disposers.push(registerDiagnoseTool(ctx, createDiagnoseDeps({
      config,
      io,
      env,
      runtime: toolRuntime,
      // 必须复用同一个视图实例：它负责把解析到的会话目录写回 workspaceRef，
      // 产物层镜像依赖该值。另建一个不传 ref 的实例会直接抛 TypeError。
      workingDirectory,
      // DataSpec 第三形态要物化成 CSV 再读；不传就会报「dataset 形态没有接线」。
      resolveDataset,
    })))
  }

  // P3-d / P4：数据体检、画图、单位换算
  if (isToolEnabled('hydro_inspect')) {
    disposers.push(registerInspectTool(ctx, toolDeps('./python/inspect_data.py')))
  }
  if (isToolEnabled('hydro_plot')) {
    disposers.push(registerPlotTool(ctx, toolDeps('./python/plot.py')))
  }
  if (isToolEnabled('hydro_convert')) {
    disposers.push(registerConvertTool(ctx, toolDeps('./python/convert.py')))
  }

  // specs/04 §3.5 A1：激活即在后台准备环境。
  // `startAutoProvision` 按 stateRoot 幂等，因此与 src/index.js 的那次启动会
  // 汇成同一个任务（不会并行装两遍）；这里保留一次是为了让本包在
  // 「不经 src/index.js 装配」的场景下也自洽。
  // 只登记、不 await；卸载时 stop() 中止后台任务，不留悬挂引用。
  const autoProvision = startAutoProvision({ config, io })
  disposers.push(() => autoProvision.stop())
  return disposers
}

/**
 * 会话工作目录服务的**收窄视图**（specs/07 R15）。
 *
 * `workingDirectory` 是 DSH 的**可选服务**：用 `ctx.get('workingDirectory')` 取，
 * 取不到时返回 `undefined`。工具层只在有 `path` 时才需要它；缺失时工具层会报错
 * （而不是退回进程 cwd 猜测基准）。这里保留 `ensure(agent, signal)` 的形状，
 * 由工具层把每次调用的 agent / signal 传进来。
 *
 * @param {any} ctx - cordis Context。
 * @returns {{ ensure: (agent: unknown, signal?: unknown) => Promise<string|undefined> }}
 */
function createWorkingDirectoryView(ctx, workspaceRef) {
  return {
    /**
     * @param {unknown} agent - 本次调用所属 Agent。
     * @param {unknown} [signal] - 取消信号。
     * @returns {Promise<string|undefined>} 会话工作目录；服务不可用时 undefined。
     */
    async ensure(agent, signal) {
      const service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
      if (!service || typeof service.ensure !== 'function') return undefined
      const directory = await service.ensure(agent, signal)
      const resolved = typeof directory === 'string' && directory !== '' ? directory : undefined
      // 产物层镜像需要"本次调用"的会话目录，因此在这里顺手记录。
      workspaceRef.value = resolved ?? null
      return resolved
    },
  }
}

/**
 * 构造收窄的 `invokePython`：每次调用前重新解析解释器，并**转发 artifactDir**。
 *
 * `artifactDir` 是信封协议要求字段：
 *   - 画图/换算会传自己的 staging 目录（产物必须落在那里才能被 commit）
 *   - 不落产物的工具（诊断/体检）缺省落到 stateRoot/tmp/<operation>，Python 侧不写文件
 *
 * @param {{config: any, io: any, runtime: {python: string}, script: string}} input
 * @returns {(options: {operation: string, params: Record<string, unknown>, artifactDir?: string}) => Promise<any>}
 */
function makeInvoker({ config, io, runtime, script }) {
  return async function invokePythonForTool(options) {
    const state = await readRuntimeState(config.stateRoot, io)
    const resolved = typeof state?.venv?.python === 'string' ? state.venv.python : ''
    const python = resolved !== '' ? resolved : runtime.python
    if (python === '') {
      throw new HydroToolError(
        ERROR_CODES.ENV_NOT_READY,
        'Python 环境尚未就绪：找不到 venv 解释器（本工具不会自行安装环境）。',
        {
          details: {
            hints: ['调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'],
            hint: '先 ensure 再重试。',
          },
        },
      )
    }
    runtime.python = python
    const artifactDir = typeof options.artifactDir === 'string' && options.artifactDir !== ''
      ? options.artifactDir
      : join(config.stateRoot, 'tmp', options.operation ?? 'tool')
    return invokePython({
      python,
      script,
      operation: options.operation,
      params: options.params,
      artifactDir,
      io,
    })
  }
}

/**
 * 构造 `hydro_diagnose` 的 deps：环境层 + 收窄过的 `invokePython` + 路径。
 *
 * 两处接线细节：
 *   1. `paths.python` 是 getter，指向 `runtime.python`。注册时 venv 往往还不存在，
 *      因此不能在注册时就固化路径；`handleDiagnose` 会先 await `env.status()`
 *      （由上面的适配器写回解释器），再读取 `paths.python`。
 *   2. `invokePython` 每次调用前再读一次 runtime.json：注册后环境才 ensure 好的
 *      常见路径下，这次读到的就是刚装好的 venv 解释器（find 不到时退回缓存值）。
 *
 * @param {{config: any, io: any, env: any, runtime: {python: string}, workingDirectory?: {ensure: Function}}} input
 * @returns {import('./tools/diagnose.logic.js').DiagnoseDeps} 工具层可直接消费的 deps。
 */
function createDiagnoseDeps({ config, io, env, runtime, workingDirectory, resolveDataset }) {
  const script = fileURLToPath(new URL('./python/diagnose.py', import.meta.url))
  // diagnose 不落产物（specs/07 §1），但信封协议要求 artifactDir 是绝对路径；
  // 给 stateRoot 下一个固定槽位，Python 侧不会写入任何文件。
  const artifactDir = join(config.stateRoot, 'tmp', 'diagnose')
  return {
    config: {
      maxInlineSamples: config.maxInlineSamples,
      allowDataOutsideWorkspace: config.allowDataOutsideWorkspace === true,
      maxInputBytes: config.maxInputBytes,
      // 物化 CSV 落在 <cacheRoot>/series 下，边界检查要认这个可信根（specs/12 §2.4）。
      cacheRoot: config.cacheRoot,
    },
    ...(resolveDataset === undefined ? {} : { resolveDataset }),
    env,
    // R15：path 相对会话工作目录解析；服务缺失时工具层报错（不猜 cwd）。
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    paths: {
      /** @returns {string} 最近一次 status() 解析到的 venv 解释器（未就绪时为 ''）。 */
      get python() {
        return runtime.python
      },
      script,
    },
    async invokePython(options) {
      const state = await readRuntimeState(config.stateRoot, io)
      const resolved = typeof state?.venv?.python === 'string' ? state.venv.python : ''
      const python = resolved !== '' ? resolved : runtime.python
      if (python === '') {
        throw new HydroToolError(
          ERROR_CODES.ENV_NOT_READY,
          'Python 环境尚未就绪：找不到 venv 解释器（本工具不会自行安装环境）。',
          {
            details: {
              hints: ['调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'],
              hint: '先 ensure 再重试 hydro_diagnose。',
            },
          },
        )
      }
      runtime.python = python
      return invokePython({
        python,
        script,
        operation: options.operation,
        params: options.params,
        artifactDir,
        io,
      })
    },
  }
}

/**
 * 环境层适配器：把 `env/*` 的底层 API 收成工具层需要的 `{ status, ensure }`。
 *
 * `status` 必须是**只读**的：只读 `runtime.json`（未就绪时再读一次进度文件）
 * 并做一次存在性检查，不探测能力、不起子进程——工具层的 `status` 要求快且永不失败。
 * 未就绪时补一项 `provisioning`（specs/04 §3.5 A3）：后台自动准备在跑时，
 * 工具层据此给出「正在准备，约剩 N 秒」，而不是让模型再发起一次 ensure。
 *
 * `onInterpreter` 是给 diagnose 的旁路回调：每次 status() 把解析到的解释器路径
 * 写回接线层，工具层不必自己读 runtime.json（读文件属于 env 层职责）。
 *
 * @param {{config: any, io: any, onInterpreter?: (python: string) => void}} input
 * @returns {{status: () => Promise<any>, ensure: (opts?: any) => Promise<any>}}
 */
function createEnvAdapter({ config, io, onInterpreter }) {
  const publish = typeof onInterpreter === 'function' ? onInterpreter : () => {}
  return {
    async status() {
      const state = await readRuntimeState(config.stateRoot, io)
      const python = typeof state?.venv?.python === 'string' ? state.venv.python : null
      const exists = python !== null && await io.fs.exists(python)
      const hydroutilsVersion = state?.packages?.hydroutils ?? null
      const ready = Boolean(state) && exists && hydroutilsVersion !== null

      // 未就绪也给 diagnose 一个可用的解释器路径兜底（它自己会先判 ready）
      publish(python ?? '')

      // specs/04 §3.5 A3 / specs/05 §2.2：未就绪时补一份「是否正在准备」的只读快照。
      // 已就绪时不展示（避免把历史进度当成正在发生的事）。
      const provisioning = ready
        ? null
        : await readProvisioning({ stateRoot: config.stateRoot, io, installTimeoutMs: config.installTimeoutMs })

      return {
        ready,
        provisioning,
        env: {
          python: ready ? python : null,
          version: state?.base?.version ?? null,
          base: state?.base ?? null,
          // own：解释器位于本插件 dataRoot 内，而非系统或 DSH 自带运行时
          own: python !== null && String(python).startsWith(config.dataRoot),
        },
        hydroutils: hydroutilsVersion === null ? null : { version: hydroutilsVersion },
        capabilities: state?.capabilities ?? { plotKinds: [], missing: [], chineseFont: false },
      }
    },

    async ensure(opts = {}) {
      const result = await ensureEnvironment({ config, io, signal: opts.signal, force: opts.force })
      return {
        ready: result.ready === true,
        ...(result.busy === true ? { busy: true } : {}),
        changed: result.changed ?? { venvCreated: false, packagesInstalled: [], reused: true },
        elapsedMs: result.elapsedMs ?? 0,
        warnings: result.warnings ?? [],
        hints: result.hints ?? [],
        env: {
          python: result.python ?? null,
          version: result.base?.version ?? null,
          base: result.base ?? null,
          own: typeof result.python === 'string' && result.python.startsWith(config.dataRoot),
        },
        hydroutils: result.packages?.hydroutils === undefined
          ? null
          : { version: result.packages.hydroutils },
        capabilities: result.capabilities ?? { plotKinds: [], missing: [], chineseFont: false },
      }
    },
  }
}

/**
 * 产物层适配器（P3 前的最小实现）。
 *
 * 当前没有任何工具会产出产物，因此"空列表 / 无可删"是**事实**而非占位。
 * P3 实现 artifact store 后，把这两个方法替换为真实读写即可，工具层无需改动。
 *
 * @returns {{list: Function, prune: Function}}
 */
function createArtifactAdapter() {
  return {
    /** @param {Record<string, unknown>} _filter */
    async list(_filter) {
      // TODO(P3): 替换为 artifacts/store.js 的目录扫描 + meta 读取
      return { items: [], total: 0 }
    },
    /** @param {Record<string, unknown>} _filter */
    async prune(_filter) {
      // TODO(P3): 替换为 artifacts/prune.js
      return { deleted: [], skipped: 0, bytesFreed: 0 }
    },
  }
}

/**
 * 数据集注册表适配器（P8 前的最小实现）。
 *
 * 尚未注册任何数据集时返回空列表是正确行为；`hydro_workspace({action:'datasets'})`
 * 会据此给出"尚无已注册数据集"的提示。
 *
 * @returns {{list: Function}}
 */
function createDatasetAdapter(deps) {
  return {
    /**
     * 列出已登记数据集（specs/05 R8b：与 `hydro_dataset list` 同源）。
     *
     * 直接复用 `data/registry.js` 的枚举，不另建一份——两套注册表会让 agent
     * 看到"这里没有、那里有三个"，比没有功能更有害（specs/11 §2.7）。
     */
    async list() {
      const listed = await listDatasetRecords(deps.io, deps.config.registryDir)
      return listed.items
    },
  }
}