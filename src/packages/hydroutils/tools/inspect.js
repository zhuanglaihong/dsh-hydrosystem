// @ts-check
/**
 * tools/inspect.js — `hydro_inspect`：输入数据体检（PLAN §7.2）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ input, format?: 'auto'|'csv'|'json'|'npz', timeColumn?, valueColumns?, delimiter? }` |
 * | 输出 | `{ rows, timeRange, interval, columns:[{name,type,unit,missingPct,min,max}], anomalies:[], warnings:[] }` |
 * | 边界 | **只读、不算、不画、不落产物** |
 *
 * `input` 为 DataSpec：`{ path?, inline?, column?, timeColumn?, basinId?, unit? }`。
 * 数据输入以文件路径为主、内联小数组为辅（水文序列常上万点，内联会爆 token）；
 * 超过 `config.maxInlineSamples` 的内联数组必须拒绝并提示改用文件。
 *
 * 检出项：时间步长、时间单调性、重复时间戳、缺测比例、全常量列、
 * 负值（径流不应为负）、极端值。
 *
 * 注意：本工具不产出产物，因此不吃 `dataset`/`reuse`/`force`，也不需要环境
 * 之外的任何状态；它是 agent 调用其余工具前最便宜的「先看一眼」。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/inspect
 */

/**
 * 工具注册所需的共享依赖。
 * @typedef {object} ToolDeps
 * @property {any} config - ResolvedConfig（见 src/config.js）。
 * @property {any} env - 环境层入口。
 * @property {any} artifacts - 产物层入口（本工具不写产物，仅取临时目录）。
 * @property {any} bridge - 桥接层 invoke。
 * @property {string|null} [workspaceRoot] - 会话工作区根（相对路径基准）。
 * @property {{ warn: (msg: string) => void }} [logger]
 */

/**
 * 注册 `hydro_inspect` 工具。
 *
 * 参数校验要点：`input` 必须且只能含 `path` 或 `inline` 之一；`format` 默认 auto
 * （按扩展名推断，`.npz` 需显式或用扩展名）；`valueColumns` 与 `timeColumn`
 * 不存在时以 INVALID_INPUT 报错并列出实际列名。
 *
 * @param {any} ctx - cordis Context；通过 ctx.tools 注册工具定义。
 * @param {ToolDeps} deps - 配置、环境层、桥接层。
 * @returns {Array<() => void>} disposer 数组。
 */
export function registerInspectTool(ctx, deps) {
  throw new Error('not implemented: inspect/registerInspectTool')
}