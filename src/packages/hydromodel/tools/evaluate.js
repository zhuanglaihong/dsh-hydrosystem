// @ts-check
/**
 * tools/evaluate.js — `hydro_evaluate` 的注册层（specs/15 §2.4）。
 *
 * 与 simulate 共用同一条执行路径（`handleSimulate(..., {evaluate:true})`）：
 * 评估 = 用率定参数在验证期跑一遍 + 算指标，没有第二套模型调用代码。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/evaluate
 */
import { EVALUATE_DESCRIPTION, handleEvaluate } from './run.logic.js'
import { evaluateParameters, simulateOutputSchema } from './run-schemas.js'
import { buildRunTool, registerRunTool } from './run-tool.js'

/**
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {any}
 */
export function createEvaluateToolDefinition(deps) {
  return buildRunTool({
    name: 'hydro_evaluate',
    description: EVALUATE_DESCRIPTION,
    parameters: evaluateParameters(),
    outputSchema: simulateOutputSchema(),
    handler: (args) => handleEvaluate(args, deps),
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {() => void}
 */
export function registerEvaluateTool(ctx, deps) {
  return registerRunTool(ctx, createEvaluateToolDefinition(deps))
}
