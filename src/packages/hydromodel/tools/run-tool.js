// @ts-check
/**
 * 三个运行类工具（calibrate / simulate / evaluate）共用的注册外壳。
 *
 * 三者形状一致：单 action、单 object 根 schema、串行执行（率定/模拟都会写产物，
 * 并发跑同一个流域没有意义还会互相覆盖），差别只在 `name` / `description` /
 * 参数表 / 输出 schema / 处理函数。抽出来是为了让 schema 与 logic 的接线只有
 * 一处，不会出现"改了一个工具忘了另一个"。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

import { DECISION_GUIDE } from '../../../data/guidance.js'

/**
 * @param {object} input
 * @param {string} input.name
 * @param {string} input.description
 * @param {Record<string, any>} input.parameters
 * @param {Record<string, any>} input.outputSchema
 * @param {(args: any) => Promise<any>} input.handler
 * @returns {any}
 */
export function buildRunTool(input) {
  return defineTool({
    name: input.name,
    description: [input.description, DECISION_GUIDE].join('\n\n'),
    parameters: input.parameters,
    output: {
      schema: input.outputSchema,
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // 三个动作都会写产物且耗时长；并发执行只会互相覆盖同一槽位。
    isConcurrencySafe() {
      return false
    },
    async execute(args) {
      return input.handler(args)
    },
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} definition
 * @returns {() => void}
 */
export function registerRunTool(ctx, definition) {
  return ctx.tools.register(definition)
}
