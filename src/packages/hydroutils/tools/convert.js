// @ts-check
/**
 * tools/convert.js — `hydro_convert`：量纲换算（PLAN §7.5）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ input: DataSpec | DataSpec[], targetUnit, sourceUnit?, area?: number | DataSpec, areaUnit? = 'km^2', dataset?, reuse? = true, force? = false }` |
 * | 输出 | `{ converted:[{ path, artifactId, unit, samples, min, max, mean }], sourceUnit, targetUnit, factor, warnings }` |
 * | 边界 | **只改量纲**，不算指标、不画图 |
 *
 * 典型换算：`m^3/s` ↔ `mm/d`（需要流域面积）、`mm/d` ↔ `mm/month`（按天数）。
 * 面积既可给常数（`number`，单位由 `areaUnit` 决定），也可给 DataSpec（逐时间步面积）。
 * 单位不兼容（如 `mm/d` → `degC`）→ `UNIT_MISMATCH`，并在 details 里给出两侧量纲。
 *
 * 产物：`convert/series-<key8>/{series.csv, meta.json}`（convert 类，ttl 7 天，不镜像）。
 * 小数据（≤ `config.maxInlineSamples`）同时返回 `inline`，避免让模型为此再读一次文件。
 *
 * 上游映射：`unit_conversion` 类工具；换算因子由上游给出，插件不自己维护单位表。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/convert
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
 * 注册 `hydro_convert` 工具。
 *
 * 参数校验要点：`targetUnit` 必填；`sourceUnit` 缺省时从输入文件头/列元数据推断，
 * 推断不出则以 INVALID_INPUT 要求显式传入；`input` 为数组时逐项换算但共用同一个
 * `targetUnit`；`area` 为 DataSpec 时其时间轴必须能被对齐，否则写 warnings 并降级。
 *
 * @param {any} ctx - cordis Context；通过 ctx.tools 注册工具定义。
 * @param {ToolDeps} deps - 配置、环境层、产物层、数据集注册表、桥接层。
 * @returns {Array<() => void>} disposer 数组。
 */
export function registerConvertTool(ctx, deps) {
  throw new Error('not implemented: convert/registerConvertTool')
}