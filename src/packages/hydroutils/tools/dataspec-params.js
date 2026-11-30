// @ts-check
/**
 * tools/dataspec-params.js — DataSpec 第三形态（`dataset`）共用的参数声明。
 *
 * 四个消费工具（inspect / diagnose / plot / convert）的 DataSpec 都允许多一种写法：
 *
 * ```jsonc
 * { "dataset": "my-basins", "basinId": "b1", "variable": "flow", "timeRange": ["2020-01-01","2020-12-31"] }
 * ```
 *
 * 插件会把它物化成两列 CSV（`time,value`）再交给下游，所以下游完全不用知道
 * 数据是从 NetCDF 数据集来的（specs/12 §2.4）。
 *
 * **为什么集中成一份**：四个工具的 DataSpec 是同一份契约，分散声明必然漂移——
 * 曾经就因为 `basinId` 与 `basin` 两种命名并存，逼得审阅者逐文件核。
 *
 * @module dsh-hydrosystem/packages/hydroutils/tools/dataspec-params
 */

/**
 * 第三形态的三个参数（`basinId` 各工具已单独声明，这里不重复）。
 *
 * @returns {Record<string, any>}
 */
export function datasetSpecParameters() {
  return {
    dataset: {
      type: 'string',
      description:
        '已登记的数据集 id（用 hydro_dataset 的 list 动作查看）。'
        + '给了 dataset 时不要再给 path / inline：三者只能选一个。',
    },
    variable: {
      type: 'string',
      description: 'dataset 形态必填：取哪个变量（如 "flow"）。',
    },
    timeRange: {
      type: 'array',
      items: { type: 'string' },
      description:
        'dataset 形态可选：["YYYY-MM-DD","YYYY-MM-DD"]，两端含，只读这段。'
        + '省略则读整个数据集（数据大时慢）。',
    },
  }
}

/** `path` / `inline` 二选一 → 三选一的描述文本（四个工具共用，避免说法不一）。 */
export const PATH_DESCRIPTION =
  '序列文件路径：相对路径按会话工作目录解析，解析后必须落在工作区内（越界拒绝，'
  + '除非配置允许）；支持 .csv / .json / .npz；与 inline / dataset 三选一。'

/** 同上，`inline` 版。 */
export const INLINE_DESCRIPTION =
  '内联数字数组（长度 2..maxInlineSamples，默认上限 4096）；与 path / dataset 三选一，缺测请改用文件表达。'