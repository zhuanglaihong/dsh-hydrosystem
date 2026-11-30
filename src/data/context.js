// @ts-check
/**
 * data/context.js — 数据层的一次性装配（specs/10 §2.2–§2.5）。
 *
 * 把「读/建 locations.json」「把静态仓库目录建出来」「把 `~/hydro_setting.yml`
 * 补齐」「体检」这四件启动期的事收成一个对象，供装配层与工具层共用。
 *
 * 两条硬约束：
 *   1. **启动期绝不阻塞、绝不抛错**。数据层出问题最多让 `dataLayer.ready` 为
 *      false 并附 hint，绝不能让插件激活失败——否则用户连
 *      `hydro_workspace {action:'status'}` 都调不出来，只能看日志。
 *   2. **`collect()` 每次现读**导入状态（不缓存），因为环境可能在两次 status
 *      之间刚装好；而 `locations` 是启动期算一次就固定的。
 *
 * @module dsh-hydrosystem/data/context
 */

import { buildLocations, ensureLocations } from './locations.js'
import { ensureSettingsBridge } from './settings-bridge.js'
import { collectDataLayer } from './doctor.js'

/**
 * 需要在启动时建出来的静态仓库目录。
 *
 * `venv/` 不在这里：它在插件空间（`dataRoot`），由环境层自己管。
 *
 * @param {Record<string, any>} config - 归一后的配置。
 * @returns {string[]} 目录绝对路径（顺序无关）。
 */
function staticDirs(config) {
  return [config.hydrosystemRoot, config.datasetsDir, config.registryDir, config.calibrateDir, config.artifactsDir]
}

/**
 * 建一个数据层上下文。
 *
 * @param {object} input
 * @param {Record<string, any>} input.config - 归一后的配置。
 * @param {any} input.io - io 契约。
 * @param {() => string} [input.getInterpreter] - 取当前解释器（调用时求值，环境可能后到）。
 * @param {Record<string, string>} [input.defaults] - `defaultRoots()` 结果；用于判定 `locations.source`。
 * @param {string} [input.home] - home 覆盖（测试注入）。
 * @param {Record<string, string>} [input.env] - home 兜底 env。
 * @param {{ warn?: Function }} [input.logger] - 日志器。
 * @returns {{ ready: Promise<void>, getLocations: () => object|null,
 *   collect: () => Promise<Record<string, any>>, hints: string[], dispose: () => void }}
 */
export function createDataContext({ config, io, getInterpreter, defaults, home, env, logger }) {
  /** @type {{ locations: any, hints: string[] }} */
  const state = { locations: null, hints: [] }
  let disposed = false

  /**
   * 启动期装配。**任何异常都在内部吞掉并转成 hint**。
   * @returns {Promise<void>}
   */
  const ready = (async () => {
    // 1) 路径表（本身已做到不抛错；这里再兜一层，防 io 实现异常）
    try {
      const result = await ensureLocations({ config, io })
      state.locations = result.locations
      for (const hint of result.hints) state.hints.push(hint)
    } catch (error) {
      state.locations = buildLocations(config)
      state.hints.push(`路径表不可用（${error instanceof Error ? error.message : String(error)}），已按当前配置继续。`)
    }
    if (disposed) return

    // 2) 静态仓库目录：先建出来，否则 register_local 第一次就要自己 mkdir
    for (const dir of staticDirs(config)) {
      try {
        await io.fs.mkdir(dir)
      } catch (error) {
        state.hints.push(
          `无法创建数据目录 ${dir}（${error instanceof Error ? error.message : String(error)}）；` +
            '写入数据集/产物时会失败，请检查该路径是否可写。',
        )
      }
    }
    if (disposed) return

    // 3) 生态桥：不存在则生成，存在则**只读检查、绝不覆盖**
    try {
      const bridge = await ensureSettingsBridge({ config, io, home, env })
      for (const hint of bridge.hints) state.hints.push(hint)
      if (!bridge.synced && bridge.source === 'user') {
        logger?.warn?.(`hydrosystem: ${bridge.hints.at(-1) ?? 'hydro_setting.yml 与插件数据目录不同步'}`)
      }
    } catch (error) {
      state.hints.push(`生成 hydro_setting.yml 失败（${error instanceof Error ? error.message : String(error)}）。`)
    }
  })()

  return {
    ready,
    /** @returns {object|null} 启动期算出的路径表；未就绪为 null。 */
    getLocations: () => state.locations,
    /** @returns {string[]} 启动期累积的非致命提示。 */
    hints: state.hints,
    /**
     * 现算数据层体检（导入状态每次都现探，环境可能刚就绪）。
     *
     * @param {{interpreter?: string}} [options] - 调用方直接给解释器（工具层持有的是
     *   最新值，比这里的 `getInterpreter` 更准，因为解释器可能在注册后才就绪）。
     * @returns {Promise<Record<string, any>>}
     */
    async collect(options) {
      await ready
      const interpreter = typeof options?.interpreter === 'string'
        ? options.interpreter
        : (typeof getInterpreter === 'function' ? getInterpreter() : '')
      const layer = await collectDataLayer({
        config,
        io,
        locations: state.locations,
        interpreter,
        defaults,
        home,
        env,
      })
      // 启动期提示（如目录建不出来）必须一并露出，否则只在日志里
      const merged = [...state.hints, ...(Array.isArray(layer.hints) ? layer.hints : [])]
      return { ...layer, hints: [...new Set(merged)] }
    },
    /** 标记已释放：未完成的启动准备不再继续写盘。 */
    dispose() {
      disposed = true
    },
  }
}