// @ts-check
/**
 * packages/hydrodataset/index.js — 数据域（B 域）的装配入口（specs/11 §2.6）。
 *
 * 与 `packages/hydroutils/index.js` 是同构的：只接线，不含业务判断。
 *
 * 依赖注入只取三样：
 *   - `config`：`datasetsDir` / `registryDir` / `maxSeriesCells` 等；
 *   - `io`：真实 fs；
 *   - `isToolEnabled`：按 `enabledPackages` / `enabledTools` 过滤。
 *
 * 内部再各自建两样共享物：
 *   - `invoke`：**每次调用时**现读 `runtime.json` 取解释器；
 *   - `artifacts`：产物库（`hydro_series` 落 CSV，`hydro_catalog` 不落）。
 *
 * **解释器不在这里解析**：下载类动作（目前只有 `download`）在调用时才需要 Python，
 * 由 `makeDatasetInvoker` 每次现读 `runtime.json`——注册时 venv 往往还不存在。
 *
 * @module dsh-hydrosystem/packages/hydrodataset
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createArtifactStore } from '../../artifacts/store.js'
import { ERROR_CODES, HydroToolError } from '../../bridge/errors.js'
import { invokePython } from '../../bridge/invoke.js'
import { readRuntimeState } from '../../env/runtime-state.js'
import { registerCatalogTool } from './tools/catalog.js'
import { registerDatasetTool } from './tools/dataset.js'
import { registerSeriesTool } from './tools/series.js'

/**
 * @typedef {object} HydrodatasetDeps
 * @property {import('../../config.normalize.js').ResolvedConfig} config
 * @property {any} io - 生产 I/O（createNodeIo 的返回值）。
 * @property {(name: string) => boolean} [isToolEnabled]
 */

/**
 * 注册数据域工具。
 *
 * @param {any} ctx - cordis Context，工具经 `ctx.tools` 注册。
 * @param {HydrodatasetDeps} deps
 * @returns {Array<() => void>} 已注册工具的 disposer 列表（同步返回，便于 ctx.effect 收集）。
 */
export function registerHydrodataset(ctx, deps) {
  const { config, io } = deps
  const isToolEnabled = deps.isToolEnabled ?? (() => true)

  const invoke = makeDatasetInvoker({ config, io })
  // `series` 产物类 `mirror:false`（时序 CSV 可能几十 MB，不往用户仓库里镜像），
  // 所以这里不需要 workspaceRoot。
  const artifacts = createArtifactStore({ config, io })

  /** @type {Array<() => void>} */
  const disposers = []
  if (isToolEnabled('hydro_dataset')) {
    disposers.push(registerDatasetTool(ctx, { config, io, invoke, artifacts }))
  }
  if (isToolEnabled('hydro_catalog')) {
    disposers.push(registerCatalogTool(ctx, { config, io, invoke }))
  }
  if (isToolEnabled('hydro_series')) {
    disposers.push(registerSeriesTool(ctx, { config, io, artifacts, invoke }))
  }
  return disposers
}

/**
 * 数据域专用调用器：每次调用前现解析 venv 解释器（specs/04 R9：工具不自行装环境）。
 *
 * 与 hydroutils 的 `makeInvoker` 的区别：这里**没有**共享的 `runtime.python` 缓存，
 * 因为数据域里 `hydro_dataset` 的动作大多不需要 Python（登记/列表/体检全在 JS 侧
 * 完成），只有下载需要。少一份共享状态，少一类"路径写两份只回填一份"的事故。
 *
 * `hydro_catalog` / `hydro_series` 则需要 Python（要构造上游 reader 读数据），
 * 走的是同一个调用器：解释器缺失时统一报 `ENV_NOT_READY` + 指 `hydro_workspace ensure`。
 *
 * @param {{config: any, io: any}} input
 * @returns {(script: string, params: Record<string, unknown>, options?: {operation?: string, timeoutMs?: number, signal?: unknown, onStderr?: (chunk: string) => void}) => Promise<any>}
 */
export function makeDatasetInvoker({ config, io }) {
  return async function invokePythonForDataset(scriptRelative, params, options = {}) {
    const state = await readRuntimeState(config.stateRoot, io)
    const python = typeof state?.venv?.python === 'string' ? state.venv.python : ''
    if (python === '') {
      throw new HydroToolError(
        ERROR_CODES.ENV_NOT_READY,
        'Python 环境尚未就绪：找不到 venv 解释器（本工具不会自行安装环境）。',
        {
          details: {
            hints: ['调用 hydro_workspace({action:\'ensure\'}) 准备 Python 环境（约 3–8 分钟，需网络）。'],
            hint: '先 ensure 再重试 hydro_dataset 的下载动作。',
          },
        },
      )
    }
    const script = fileURLToPath(new URL(scriptRelative, import.meta.url))
    return invokePython({
      python,
      script,
      operation: options.operation ?? 'dataset',
      params,
      // 信封协议要求 artifactDir 是绝对路径；下载不落产物，给固定槽位即可。
      artifactDir: options.artifactDir ?? join(config.stateRoot, 'tmp', 'dataset'),
      timeoutMs: options.timeoutMs ?? config.installTimeoutMs,
      signal: options.signal,
      onStderr: options.onStderr,
      io,
    })
  }
}
