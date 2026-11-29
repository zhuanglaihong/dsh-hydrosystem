// @ts-check
/**
 * tools/plot.js — `hydro_plot`：水文图（PLAN §7.4）。
 *
 * | 项 | 内容 |
 * |---|---|
 * | 参数 | `{ kind, series, layout? = 'auto', separate? = false, title?, xlabel?, ylabel?, legend?, dpi?, format? = 'png', timeRange?, dataset?, reuse? = true, force? = false }` |
 * | 输出 | `{ images:[{ path, artifactId, kind, basinIds, width, height, bytes, workspacePath? }] }`（**永远数组**） |
 * | 边界 | **只出图，绝不算指标** |
 *
 * `kind` 映射上游：
 *
 * | kind | 上游 | 备注 |
 * |---|---|---|
 * | `timeseries` | `plot_ts` | 多序列叠加 |
 * | `rainfall_runoff` | `plot_rainfall_runoff` | 双轴、降水倒挂 |
 * | `scatter` | `plot_scatter_with_11line` | 观测-模拟 1:1 |
 * | `box` | `plot_boxes_matplotlib` | 多组对比 |
 * | `ecdf` | `plot_ecdfs_matplot` | 经验累积分布 |
 * | `heatmap` | `plot_heat_map` | 矩阵 |
 * | `fdc` | `cal_fdc` + 自绘 | 上游只算不画 |
 * | `map` | `plot_map_carto` | **需 cartopy；可选能力，缺失则该 kind 从能力列表剔除** |
 *
 * 多流域布局：≤4 条且同单位 → `overlay`；>4 条或量级差 >10 倍 → `facet`（共享 x 轴）；
 * `kind='rainfall_runoff'` **强制 facet**；`separate: true` 每流域独立文件；
 * 单位不一致 → **拒绝**并提示先 `hydro_convert`。
 *
 * 必须处理的三个上游陷阱：
 *   1. **中文字体**：`setup_matplotlib_chinese()` 依赖 SimHei，macOS 默认缺失 →
 *      探测字体，缺失回退英文标签并写 `warnings`。
 *   2. **`plot_ts` 的 `dash_lines` 长度 bug**：用 `len(t)` 建数组却按 `range(len(y))`
 *      索引 → bridge 统一 `t` 形态，避免 `IndexError`。
 *   3. **NaN 行为**：`plot_ts` 遇 NaN 整条序列改画散点（`"*"`）→ 在结果描述中说明。
 *
 * 产物：`plot/<kind>-<key8>/{figure.png, meta.json}`（plot 类，ttl 30 天，默认镜像到工作区）。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/plot
 */

/**
 * 工具注册所需的共享依赖。
 * @typedef {object} ToolDeps
 * @property {any} config - ResolvedConfig（见 src/config.js）。
 * @property {any} env - 环境层入口（能力列表决定 `map` 是否可用）。
 * @property {any} artifacts - 产物层入口（key / 复用 / 提交 / 镜像）。
 * @property {any} datasets - 数据集注册表。
 * @property {any} bridge - 桥接层 invoke。
 * @property {string|null} [workspaceRoot] - 会话工作区根（镜像目标）。
 * @property {{ warn: (msg: string) => void }} [logger]
 */

/**
 * 注册 `hydro_plot` 工具。
 *
 * 参数校验要点：`kind` 必须在能力列表内（缺 cartopy 时 `map` 直接报「不可用」并
 * 说明如何安装）；`series` 非空，每条含 DataSpec + 可选 `label`/`style`；
 * `dpi` 为 50–600；`format` 白名单（png/svg/pdf）；`layout` 为 auto/overlay/facet。
 *
 * @param {any} ctx - cordis Context；通过 ctx.tools 注册工具定义。
 * @param {ToolDeps} deps - 配置、环境层、产物层、数据集注册表、桥接层。
 * @returns {Array<() => void>} disposer 数组。
 */
export function registerPlotTool(ctx, deps) {
  throw new Error('not implemented: plot/registerPlotTool')
}