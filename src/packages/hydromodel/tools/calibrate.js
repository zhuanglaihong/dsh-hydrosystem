// @ts-check
/**
 * tools/calibrate.js — `hydro_calibrate` 的注册层（specs/15 §2.2）。
 *
 * 单 action，所以根 schema 是**单个 object**（`oneOf` 只有一个分支是非法的）；
 * 必填靠属性级 `required: true`。
 *
 * @module dsh-hydrosystem/packages/hydromodel/tools/calibrate
 */
import { CALIBRATE_DESCRIPTION, handleCalibrate } from './run.logic.js'
import { calibrateOutputSchema, calibrateParameters } from './run-schemas.js'
import { buildRunTool, registerRunTool } from './run-tool.js'

/**
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {any}
 */
export function createCalibrateToolDefinition(deps) {
  return buildRunTool({
    name: 'hydro_calibrate',
    description: CALIBRATE_DESCRIPTION,
    parameters: calibrateParameters(),
    outputSchema: calibrateOutputSchema(),
    handler: (args) => handleCalibrate(args, deps),
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./run.logic.js').RunDeps} deps
 * @returns {() => void}
 */
export function registerCalibrateTool(ctx, deps) {
  return registerRunTool(ctx, createCalibrateToolDefinition(deps))
}
