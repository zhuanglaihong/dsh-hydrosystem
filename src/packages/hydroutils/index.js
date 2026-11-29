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
 *   2. 其余工具（inspect / diagnose / plot / convert）在 P3–P4 加入。
 *
 * @module dsh-hydrosystem/packages/hydroutils
 */

import { readRuntimeState } from '../../env/runtime-state.js'
import { ensureEnvironment } from '../../env/provision.js'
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

  const adapters = {
    config,
    env: createEnvAdapter({ config, io }),
    artifacts: createArtifactAdapter(),
    datasets: createDatasetAdapter(),
  }

  /** @type {Array<() => void>} */
  const disposers = []
  if (isToolEnabled('hydro_workspace')) {
    disposers.push(registerWorkspaceTool(ctx, adapters))
  }
  return disposers
}

/**
 * 环境层适配器：把 `env/*` 的底层 API 收成工具层需要的 `{ status, ensure }`。
 *
 * `status` 必须是**只读**的：只读 `runtime.json` 并做一次存在性检查，
 * 不探测能力、不起子进程——工具层的 `status` 要求快且永不失败。
 *
 * @param {{config: any, io: any}} input
 * @returns {{status: () => Promise<any>, ensure: (opts?: any) => Promise<any>}}
 */
function createEnvAdapter({ config, io }) {
  return {
    async status() {
      const state = await readRuntimeState(config.stateRoot, io)
      const python = typeof state?.venv?.python === 'string' ? state.venv.python : null
      const exists = python !== null && await io.fs.exists(python)
      const hydroutilsVersion = state?.packages?.hydroutils ?? null
      const ready = Boolean(state) && exists && hydroutilsVersion !== null

      return {
        ready,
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
function createDatasetAdapter() {
  return {
    async list() {
      // TODO(P8): 扫描 $DSH_HOME/data/hydrosystem/datasets/*/dataset.json
      return []
    },
  }
}