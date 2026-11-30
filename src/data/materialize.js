// @ts-check
/**
 * data/materialize.js — 把「数据集 + 一个对象 + 一个变量」落成两列 CSV。
 *
 * 这里只做一件事：把请求组装好、调 `dataset_ops.py` 的 `materialize_vector`、
 * 把上游返回的统计写回。校验与缓存策略在 `series-resolver.js`。
 *
 * @module dsh-hydrosystem/data/materialize
 */

import { join } from 'node:path'

import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { makeDatasetInvoker } from '../packages/hydrodataset/index.js'

/**
 * @param {object} input
 * @param {any} input.config
 * @param {any} input.io
 * @param {Record<string, any>} input.record 数据集登记表。
 * @param {{dataset: string, basinId: string, variable: string, timeRange: [string,string]|null, unit: string|null}} input.spec
 * @param {string} input.target 目标 CSV 绝对路径。
 * @param {string} input.artifactDir 中间目录（Python 的 artifactDir，与 target 同目录）。
 * @param {Function} [input.invoke] 测试注入用的调用器；生产不传。
 * @returns {Promise<Record<string, any>>}
 */
export async function materializeDatasetVector({ config, io, record, spec, target, artifactDir, invoke: injected }) {
  const timeUnits = Array.isArray(record.timeUnits) ? record.timeUnits : null
  const invoke = typeof injected === 'function' ? injected : makeDatasetInvoker({ config, io })

  /** @type {Record<string, any>} */
  const params = {
    op: 'materialize_vector',
    datasetId: spec.dataset,
    reader: String(record.reader),
    uri: String(record.path),
    basinId: spec.basinId,
    variable: spec.variable,
    outPath: target,
  }
  if (timeUnits !== null) params.timeUnits = timeUnits
  if (spec.timeRange !== null) params.timeRange = spec.timeRange
  // 用户显式声明的单位交给 Python 与实测值比对：不一致必须报 UNIT_MISMATCH，
  // 不能带着错单位往下走（convert 会差 14 倍且没有任何警告）。
  if (typeof spec.unit === 'string' && spec.unit !== '') params.expectedUnit = spec.unit

  const result = await invoke('python/dataset_ops.py', params, {
    operation: 'materialize',
    artifactDir,
    timeoutMs: config.installTimeoutMs,
  })

  const data = result?.ok === true && typeof result.data === 'object' && result.data !== null
    ? result.data
    : null
  if (data === null) {
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '时序物化没有返回结果（上游信封里没有 data）。',
      { details: { hint: '这是接线问题；请重试，若持续出现请报告。' } },
    )
  }
  // 信封的 warnings（如"区间超出数据集范围，已裁剪"）必须转交给调用方：
  // 悄悄裁掉一段数据、却不告诉用户，等于让用户拿错假设做分析。
  const notes = Array.isArray(result?.warnings)
    ? result.warnings.filter((item) => typeof item === 'string' && item !== '')
    : []
  if (typeof data.path !== 'string' || data.path === '') {
    // 极端情况：Python 说成功但没写文件。别让下游拿到不存在的路径。
    throw new HydroToolError(
      ERROR_CODES.INTERNAL,
      '时序物化没有产出文件。',
      { details: { hint: `目标路径：${join(artifactDir, '')}` } },
    )
  }
  return notes.length > 0 ? { ...data, notes } : data
}