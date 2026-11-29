// @ts-check
/**
 * `hydro_plot` 工具定义（描述 + 输出 schema）的契约测试。
 *
 * 为什么单独成文件：`plot.js` 会 `import { defineTool } from '@deepseek-ai/dsh-tools'`，
 * 该包由 DSH 安装提供、仓库里没有 node_modules。先注册模块解析垫片再动态导入，
 * 就能在零依赖环境里拿到**真实**工具定义（而不是断言源码文本）。
 *
 * 覆盖缺陷 D1：实测"只改标题仍命中旧图"后，源码里 content-key 已修好，
 * 但参数说明仍然写着"纯表现字段，不参与复用键"——**描述是模型唯一的契约**，
 * 这句话会直接误导模型以为改标题不用 force。必须删掉。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import '../../test/shims/register-dsh-tools.mjs'

const { createPlotToolDefinition } = await import('../../src/packages/hydroutils/tools/plot.js')

/**
 * 收集工具定义里所有面向模型的字符串（description / 参数说明）。
 *
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} out
 * @returns {string[]}
 */
function collectDescriptions(value, path = '$', out = []) {
  if (value === null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectDescriptions(item, `${path}[${index}]`, out))
    return out
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description' && typeof child === 'string') {
      out.push(`${path}.${key}: ${child}`)
      continue
    }
    // 只深入参数/输出 schema 这类结构，避免把 execute 闭包也走一遍
    if (['parameters', 'properties', 'items', 'output', 'schema', 'oneOf', 'anyOf'].includes(key)
      || typeof child === 'object') {
      collectDescriptions(child, `${path}.${key}`, out)
    }
  }
  return out
}

const definition = createPlotToolDefinition(/** @type {any} */ ({
  config: {},
  env: { status: async () => ({ ready: false }) },
  paths: { python: '', script: '' },
  artifacts: null,
}))

test('TC-08-44 工具描述不得出现“纯表现字段/不参与复用键”（D1）', () => {
  const descriptions = collectDescriptions({
    description: definition.description,
    parameters: definition.parameters,
  })
  assert.ok(descriptions.length > 10, '应收集到参数说明，否则本测试没有意义')

  const joined = descriptions.join('\n')
  for (const forbidden of ['不参与复用键', '纯表现字段', '不影响复用']) {
    assert.ok(
      !joined.includes(forbidden),
      `工具描述仍在误导模型「${forbidden}」——描述是模型唯一的契约，改标题/图例名同样进 content-key`,
    )
  }

  const titleLine = descriptions.find((line) => line.includes('图标题'))
  assert.ok(titleLine !== undefined, '缺少 title 参数说明')
  assert.ok(
    /复用|参与|重画/.test(titleLine),
    `title 的说明应明确它影响产物复用：${titleLine}`,
  )
})

test('TC-08-44b 输出 schema 声明 datasetInput（W8）', () => {
  const schema = /** @type {any} */ (definition.output?.schema)
  assert.ok(schema?.properties !== undefined, '工具定义必须暴露输出 schema')
  assert.ok(
    Object.hasOwn(schema.properties, 'datasetInput'),
    '输出 schema 必须声明 datasetInput（dataset 被哈希后回显原值）',
  )
  const datasets = schema.properties.datasets
  assert.ok(datasets !== undefined, '输出 schema 应保留 datasets 数组')
})
