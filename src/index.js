// @ts-check
/**
 * dsh-hydrosystem — Host 入口。
 *
 * 职责边界：本文件只做「装配」，不实现任何水文逻辑。
 *   - 解析并规范化配置（./config.normalize.js）
 *   - 构造生产 I/O（唯一接触 node:fs / node:child_process 的地方在 bridge/node-io.js）
 *   - 按 enabledPackages / enabledTools 装配各水文包的注册函数
 *   - 统一管理生命周期：插件卸载时逆序释放全部注册
 *
 * @module dsh-hydrosystem
 */

import { normalizeConfig } from './config.normalize.js'
import { createNodeIo } from './bridge/node-io.js'
import { registerHydroutils } from './packages/hydroutils/index.js'

/**
 * 导出 Config 供 Loader 在激活时校验并填充默认值。
 *
 * 不导出时配置会未经校验直接进入 `apply`，插件行在 inspect 中会显示为
 * `status: absent`，Plugin Manager 的设置面板也拿不到表单。
 */
export { Config } from './config.js'

/** Cordis 插件名，用于 Loader 诊断显示。 */
export const name = 'hydrosystem'

/**
 * 必需服务。
 * `tools` 是工具注册表的宿主；缺失时插件不应激活。
 */
export const inject = ['tools']

/**
 * 已知水文包的装配函数表。
 *
 * 新增水文包只需在此加一项 + 新建 `src/packages/<name>/`，
 * 桥接层、产物层、环境层全部复用，无需改动本文件其余部分。
 *
 * @type {Record<string, (ctx: any, deps: any) => Array<() => void>>}
 */
const PACKAGE_REGISTRARS = {
  hydroutils: registerHydroutils,
}

/**
 * 激活插件。
 *
 * 所有注册都包在 `ctx.effect()` 内并返回清理函数，确保禁用插件或 profile
 * 变更时完整卸载、无残留。
 *
 * @param {any} ctx - cordis Context（注册作用域）。
 * @param {Record<string, unknown>} config - 已由 Config 校验的 Loader 配置。
 */
export function apply(ctx, config) {
  const resolved = normalizeConfig(config)

  ctx.effect(() => {
    const io = createNodeIo({ logger: pickLogger(ctx) })
    const isToolEnabled = (toolName) =>
      resolved.enabledTools.length === 0 || resolved.enabledTools.includes(toolName)

    /** @type {Array<() => void>} */
    const disposers = []

    for (const packageName of resolved.enabledPackages) {
      const register = PACKAGE_REGISTRARS[packageName]
      if (register === undefined) {
        io.logger.warn(
          `hydrosystem: 未知的水文包 "${packageName}"，已跳过（已知：${Object.keys(PACKAGE_REGISTRARS).join(', ')}）`,
        )
        continue
      }
      try {
        disposers.push(...register(ctx, { config: resolved, io, isToolEnabled }))
      } catch (error) {
        io.logger.warn(
          `hydrosystem: 装配 "${packageName}" 失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    return () => {
      // 逆序释放：后注册的先卸载，避免依赖顺序倒挂
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (error) {
          io.logger.warn(
            `hydrosystem: 卸载失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  })
}

/**
 * 从 Context 上挑出可用日志器；拿不到就退化为静默实现。
 *
 * 只在 `warn` 存在时采用，避免不同 DSH 版本的 logger 形状差异导致报错。
 *
 * @param {any} ctx
 * @returns {{info?: Function, warn?: Function, debug?: Function} | undefined}
 */
function pickLogger(ctx) {
  const logger = ctx?.logger
  return typeof logger?.warn === 'function' ? logger : undefined
}