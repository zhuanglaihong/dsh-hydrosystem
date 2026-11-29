// @ts-check
/**
 * 测试用模块解析垫片：把 `@deepseek-ai/dsh-tools` 指到本地最小实现。
 *
 * 用法：`node --import ./test/shims/register-dsh-tools.mjs <script>`
 *
 * 目的：让 `scripts/smoke-p4.mjs` 这类**仓库外集成脚本**能装配真实的注册层
 * （`packages/hydroutils/index.js` 及其 tools/*.js），而不需要在仓库里伪造
 * node_modules，也不影响生产解析（生产由 DSH 自身提供该包）。
 */

import { registerHooks } from 'node:module'

const SHIM_URL = new URL('./dsh-tools-shim.mjs', import.meta.url).href

registerHooks({
  /**
   * @param {string} specifier
   * @param {unknown} context
   * @param {(specifier: string, context?: unknown) => unknown} nextResolve
   */
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: SHIM_URL, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})