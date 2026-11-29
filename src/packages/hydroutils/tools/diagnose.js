// @ts-check
/**
 * tools/diagnose.js — `hydro_diagnose`：模拟效果指标（PLAN §7.3）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ observed: DataSpec, simulated: DataSpec, metrics? = ['NSE','KGE','RMSE'], timeRange?, missingPolicy? = 'error', dataset?, reuse? = true, force? = false }` |
 * | 输出 | `{ metrics:{NSE,KGE,RMSE,Bias,ubRMSE,Corr,R2,FHV,FLV}, nValid, nMissing, artifactId, warnings }` |
 * | 边界 | **只出数，绝不出图** |
 *
 * 上游映射：`stat_error_i`。
 * 产物：`diagnose/metrics-<key8>/{metrics.json, meta.json}`（diagnose 类，ttl 90 天，不镜像）。
 *
 * 复用语义：同参数 + 同输入指纹 + 同环境指纹命中即直接返回同一 artifactId；
 * `force: true` 忽略已有产物重建。`missingPolicy` 默认 `'error'`，可选 `'pairwise'`
 * 之类的策略由工具层归一化后写入 params —— 它**计入** content-key。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/diagnose
 */

/**
 * 工具注册所需的共享依赖。
 * @typedef {object} ToolDeps
 * @property {any} config - ResolvedConfig（见 src/config.js）。
 * @property {any} env - 环境层入口。
 * @property {any} artifacts - 产物层入口（key / 复用 / 提交）。
 * @property {any} datasets - 数据集注册表。
 * @property {any} bridge - 桥接层 invoke。
 * @property {string|null} [workspaceRoot] - 会话工作区根。
 * @property {{ warn: (msg: string) => void }} [logger]
 */

/**
 * 注册 `hydro_diagnose` 工具。
 *
 * 参数校验要点：`observed`/`simulated` 各自必须是合法 DataSpec；`metrics` 必须在
 * 支持的指标集合内（大小写归一）；`timeRange` 为 `{start,end}` 半开区间；
 * 观测与模拟的单位不一致时以 UNIT_MISMATCH 拒绝并提示先跑 `hydro_convert`。
 *
 * @param {any} ctx - cordis Context；通过 ctx.tools 注册工具定义。
 * @param {ToolDeps} deps - 配置、环境层、产物层、数据集注册表、桥接层。
 * @returns {Array<() => void>} disposer 数组。
 */
export function registerDiagnoseTool(ctx, deps) {
  throw new Error('not implemented: diagnose/registerDiagnoseTool')
}