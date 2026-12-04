// @ts-check
/**
 * tools/simulate.js — `hydro_simulate` 的注册层（specs/15 §2.3）。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/simulate
 */
import { SIMULATE_DESCRIPTION, handleSimulate } from './run.logic.js'
import { simulateOutputSchema, simulateParameters } from './run-schemas.js'
import { buildRunTool, registerRunTool } from './run-tool.js'

/**
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {any}
 */
export function createSimulateToolDefinition(deps) {
  return buildRunTool({
    name: 'hydro_simulate',
    description: SIMULATE_DESCRIPTION,
    parameters: simulateParameters(),
    outputSchema: simulateOutputSchema(),
    handler: (args) => handleSimulate(args, deps),
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {() => void}
 */
export function registerSimulateTool(ctx, deps) {
  return registerRunTool(ctx, createSimulateToolDefinition(deps))
}
