// @ts-check
/**
 * 最小 JSON Schema 校验器（只覆盖本项目输出 schema 用到的关键字）。
 *
 * 为什么自己写而不是拉 ajv：仓库**零 npm 依赖**（`package.json` 没有
 * `dependencies`），测试也必须能在没有 node_modules 的环境跑。这里只实现
 * `oneOf / const / enum / type / items / properties / required(布尔标记) /
 * additionalProperties:false`——正好是工具输出 schema 用到的全集。
 *
 * 用途（真实事故的守护，见 `workspace.schema.test.mjs` 头部）：
 * 把**逻辑层的真实输出**喂给工具定义里**同一份** `output.schema` 校验，
 * 抓「schema 与逻辑不同源」这类只有端到端才会暴露的 P0。
 */

/**
 * @param {unknown} value - 待校验的真实输出。
 * @param {any} schema - DSH 值 schema（属性上的 `required: true` 是布尔标记）。
 * @param {string} [path] - 出错路径前缀。
 * @returns {string[]} 失败原因（空数组 = 通过）。
 */
export function validate(value, schema, path = '$') {
  if (schema === null || typeof schema !== 'object') return []

  // oneOf：必须恰好命中一支
  if (Array.isArray(schema.oneOf)) {
    const results = schema.oneOf.map((branch) => validate(value, branch, path))
    const passed = results.filter((errors) => errors.length === 0).length
    if (passed !== 1) {
      const detail = results.map((errors, index) => `[${index}] ${errors.join('; ')}`).join(' | ')
      return [`${path}: oneOf 命中 ${passed} 支（应恰好 1 支）：${detail}`]
    }
    return []
  }

  if (schema.const !== undefined && value !== schema.const) {
    return [`${path}: 期望常量 ${JSON.stringify(schema.const)}，实际 ${JSON.stringify(value)}`]
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${path}: ${JSON.stringify(value)} 不在枚举 ${JSON.stringify(schema.enum)} 内`]
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const ok = types.some((type) => type === actual || (type === 'integer' && Number.isInteger(value)))
    if (!ok) return [`${path}: 期望类型 ${types.join('|')}，实际 ${actual}`]
  }

  /** @type {string[]} */
  const errors = []

  if (Array.isArray(value)) {
    if (schema.items !== undefined) {
      value.forEach((item, index) => {
        errors.push(...validate(item, schema.items, `${path}[${index}]`))
      })
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: 至少 ${schema.minItems} 项，实际 ${value.length}`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: 至多 ${schema.maxItems} 项，实际 ${value.length}`)
    }
    return errors
  }

  if (value !== null && typeof value === 'object') {
    const properties = schema.properties ?? {}
    for (const [name, propertySchema] of Object.entries(properties)) {
      const present = Object.hasOwn(value, name)
      if (!present) {
        if (/** @type {any} */ (propertySchema)?.required === true) {
          errors.push(`${path}.${name}: 必填但缺失`)
        }
        continue
      }
      // DSH 的 required 是属性上的布尔标记，校验时忽略它本身
      const { required: _required, ...rest } = /** @type {any} */ (propertySchema)
      errors.push(...validate(/** @type {any} */ (value)[name], rest, `${path}.${name}`))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) errors.push(`${path}.${key}: additionalProperties=false 不允许`)
      }
    } else if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        if (Object.hasOwn(properties, key)) continue
        errors.push(...validate(entry, schema.additionalProperties, `${path}.${key}`))
      }
    }
  }

  return errors
}