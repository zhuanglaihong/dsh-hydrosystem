// @ts-check
/**
 * panel/mount.js — 把面板端点挂到宿主的 webServer 上，必要时等它就位。
 *
 * 为什么不能直接 `ctx.get('webServer')` 就完事：插件 `apply()` 跑的时候，
 * 宿主不一定已经把 `webServer` 服务 provide 出来。重启后激活顺序会变，
 * 我们就遇到过「这一次能挂上、下一次拿到 undefined」——端点数静默丢失，
 * 用户看到的就是「面板打开了但什么数据都没有」。
 *
 * 三种情况：
 * 1. 服务已在 → 立刻挂；
 * 2. 还没到但 ctx 支持 `inject`（Cordis 的等依赖写法）→ 等服务出现再挂；
 * 3. 两者都不成立 → 有界轮询（总共约 15 秒），超时就如实写日志，
 *    插件其余能力照常工作（面板退化为静态说明，不报错、不阻断激活）。
 *
 * @module dsh-hydrosystem/panel/mount
 */

/** 轮询兜底的总时长与间隔（毫秒）。只在没有 `ctx.inject` 时才用。 */
const POLL_TOTAL_MS = 15_000
const POLL_INTERVAL_MS = 250

/**
 * @param {object} input
 * @param {any} input.ctx
 * @param {(args: {ctx: any}) => (() => void)|null} input.register
 *   真正注册的函数；返回 disposer，或 null 表示没能注册。
 * @param {{info?: Function, warn?: Function}} [input.logger]
 * @returns {() => void} 卸载函数（可重复调用）
 */
export function mountWhenWebServerReady({ ctx, register, logger }) {
  /** @type {(() => void)|null} */
  let disposeRoutes = null
  /** @type {(() => void)|null} */
  let stopWaiting = null
  let disposed = false

  /** @returns {boolean} 是否已经挂上 */
  function attempt(target) {
    if (disposed || disposeRoutes !== null) return true
    const server = typeof target?.get === 'function' ? target.get('webServer') : undefined
    if (server === undefined || server === null || typeof server.register !== 'function') return false
    const dispose = register({ ctx: target })
    if (typeof dispose === 'function') {
      disposeRoutes = dispose
      return true
    }
    return false
  }

  const server = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined
  const serverReady = server !== undefined && server !== null && typeof server.register === 'function'
  if (!attempt(ctx) && !serverReady) {
    if (typeof ctx?.inject === 'function') {
      // Cordis：依赖出现时才跑回调；插件在缺少该服务的 profile 里也能正常激活。
      try {
        stopWaiting = ctx.inject(['webServer'], (inner) => {
          if (attempt(inner)) stopWaiting = null
        }) ?? null
      } catch (error) {
        stopWaiting = null
        logger?.warn?.(`hydrosystem: 等待 webServer 服务时出错：${messageOf(error)}`)
      }
    }
    if (stopWaiting === null && disposeRoutes === null) {
      // 兜底：有界轮询。宿主若始终没有 webServer（比如非 Web 形态），
      // 15 秒后放弃并说明一次，之后不再打扰。
      const startedAt = Date.now()
      const timer = setInterval(() => {
        if (disposed) {
          clearInterval(timer)
          return
        }
        if (attempt(ctx) || Date.now() - startedAt >= POLL_TOTAL_MS) {
          clearInterval(timer)
          if (disposeRoutes === null && !disposed) {
            logger?.info?.('hydrosystem: 宿主没有 webServer 服务，面板保持静态（插件其余能力不受影响）。')
          }
        }
      }, POLL_INTERVAL_MS)
      if (typeof timer?.unref === 'function') timer.unref()
      stopWaiting = () => clearInterval(timer)
    }
  }

  if (!serverReady && disposeRoutes === null && typeof ctx?.inject !== 'function') {
    // 上面两种等待都没走成（既没有服务、也没有 inject）：下面的轮询兜底会接手。
  } else if (serverReady && disposeRoutes === null) {
    // 服务在，但注册被拒（端点形态不对/重复注册）：这是真问题，说出来别装作挂上了。
    logger?.warn?.('hydrosystem: webServer 在，但面板端点没能注册；面板会退化为静态。')
  }

  return () => {
    disposed = true
    if (stopWaiting !== null) {
      try {
        stopWaiting()
      } catch {
        // 停止等待失败不影响卸载
      }
      stopWaiting = null
    }
    if (disposeRoutes !== null) {
      try {
        disposeRoutes()
      } catch {
        // 端点已经被宿主撤掉时不重复报错
      }
      disposeRoutes = null
    }
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}