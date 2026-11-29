// @ts-check
/**
 * 测试用垫片：最小 `defineTool` 实现。
 *
 * 为什么需要：工具注册层（`tools/*.js`）会 `import { defineTool } from
 * '@deepseek-ai/dsh-tools'`。该包由 DSH 安装提供，仓库本身没有 node_modules，
 * 因此**在 DSH 进程之外**跑集成脚本时无法解析。
 *
 * 这个垫片只做两件事：原样返回定义、保留 `render` 可调用性。
 * 它**不参与生产**，也不进发布物（`files` 白名单不含 test/）。
 */

/**
 * @param {Record<string, unknown>} definition
 * @returns {Record<string, unknown>}
 */
export function defineTool(definition) {
  if (definition === null || typeof definition !== 'object') {
    throw new Error('defineTool 需要对象')
  }
  if (typeof definition.execute !== 'function') {
    throw new Error(`defineTool(${String(definition.name)}) 缺少 execute`)
  }
  return definition
}

/** 与 DSH 同名导出，供可能引用到的调用方使用。 */
export class ToolArgsError extends Error {}

/** 与 DSH 同名导出，供可能引用到的调用方使用。 */
export class ToolContextUnavailableError extends Error {}