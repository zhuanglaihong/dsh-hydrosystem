// @ts-check
/**
 * DSH「值 schema DSL」的**本地镜像校验器**。
 *
 * 为什么需要：DSH 的 `defineTool` 用自己的一套 JSON-schema 子集编译工具定义
 * （`@deepseek-ai/dsh-tools` 的 `lib/types/schema.js`）。写了它不认识的键，
 * `defineTool` 会直接抛 `unsupported JSON schema: <path>.<key> is not supported
 * by the value schema DSL`，后果是**整个包装配失败**——注册层捕获后只留一行 warn，
 * 用户看到的是"工具凭空少了几个"。真实事故：`hydro_dataset` 的输出 schema 里
 * 用了 `minItems` / `maxItems`，于是 6 个动作全部消失，而 724 个单测全绿。
 *
 * 上游规则（逐条抄自 schema.js，`assertAuthorKeys` 的 allowed 列表）：
 *
 * | 节点 | 允许的键 |
 * |---|---|
 * | 任何节点 | `description` / `title` / `default` / `examples` |
 * | `oneOf` | 上面四个 + `oneOf`（且**不得**同时写 `type`） |
 * | `type: 'object'` | + `type` / `properties` / `additionalProperties`（必须显式布尔） |
 * | `type: 'array'` | + `type` / `items`（**没有** minItems / maxItems / uniqueItems） |
 * | 标量 | + `type` / `enum` / `const` |
 * | `type: 'json'` | + `type` |
 * | 属性（对象的 value） | 额外允许 `required: true`（布尔标记；只能是 true） |
 *
 * 这里是**镜像**，不是引用：插件运行时零依赖、发布物也不带 DSH 源码。
 * 为防止镜像漂移，`dsh-schema-dsl.test.mjs` 会在能找到 DSH 安装目录时，
 * 把真实 `schema.js` 的 allowed 列表解析出来与本表逐项比对（找不到就 skip）。
 */

/** 任何节点都允许的注解键。 */
export const DSH_ANNOTATION_KEYS = Object.freeze(['description', 'title', 'default', 'examples'])

/** 各节点类型额外允许的键（不含注解键与属性级 `required`）。 */
export const DSH_NODE_KEYS = Object.freeze({
  oneOf: Object.freeze(['oneOf', 'type']),
  object: Object.freeze(['type', 'properties', 'additionalProperties']),
  array: Object.freeze(['type', 'items']),
  scalar: Object.freeze(['type', 'enum', 'const']),
  json: Object.freeze(['type']),
})

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

/**
 * 校验一棵 schema 树是否落在 DSH DSL 内。
 *
 * @param {any} input - 待校验的 schema。
 * @param {string} [path] - 当前路径（错误信息用）。
 * @param {{allowRequired?: boolean, errors: string[]}} acc - 累加器。
 * @returns {string[]} 违规描述列表；空数组表示合规。
 */
export function collectDshSchemaErrors(input, path = 'schema', acc = { allowRequired: false, errors: [] }) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    acc.errors.push(`${path} 必须是对象`)
    return acc.errors
  }

  const allowed = new Set([...DSH_ANNOTATION_KEYS, ...(acc.allowRequired ? ['required'] : [])])
  /** @param {string[]} extra */
  const allow = (extra) => {
    for (const key of extra) allowed.add(key)
  }

  if (Object.hasOwn(input, 'required')) {
    if (acc.allowRequired !== true) {
      acc.errors.push(`${path}.required 只能出现在对象属性上（当前节点不允许）`)
    } else if (input.required !== true) {
      acc.errors.push(`${path}.required 只能是 true（布尔标记，不是数组或 false）`)
    }
  }

  if (Object.hasOwn(input, 'oneOf')) {
    allow(DSH_NODE_KEYS.oneOf)
    if (Object.hasOwn(input, 'type')) acc.errors.push(`${path} 不能同时声明 type 与 oneOf`)
    if (!Array.isArray(input.oneOf) || input.oneOf.length < 2) {
      acc.errors.push(`${path}.oneOf 必须是至少两个分支的数组`)
    } else {
      input.oneOf.forEach((branch, index) => {
        collectDshSchemaErrors(branch, `${path}.oneOf[${index}]`, { allowRequired: false, errors: acc.errors })
      })
    }
  } else {
    const type = Object.hasOwn(input, 'type') ? input.type : undefined
    if (type === 'object') {
      allow(DSH_NODE_KEYS.object)
      if (typeof input.additionalProperties !== 'boolean') {
        acc.errors.push(`${path}.additionalProperties 必须显式写明 true 或 false`)
      }
      if (Object.hasOwn(input, 'properties')) {
        const properties = input.properties
        if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
          acc.errors.push(`${path}.properties 必须是「属性名 → schema」的对象`)
        } else {
          for (const [name, child] of Object.entries(properties)) {
            collectDshSchemaErrors(child, `${path}.properties.${name}`, { allowRequired: true, errors: acc.errors })
          }
        }
      }
    } else if (type === 'array') {
      allow(DSH_NODE_KEYS.array)
      if (Object.hasOwn(input, 'items')) {
        collectDshSchemaErrors(input.items, `${path}.items`, { allowRequired: false, errors: acc.errors })
      }
    } else if (type === 'json') {
      allow(DSH_NODE_KEYS.json)
    } else if (typeof type === 'string' && SCALAR_TYPES.has(type)) {
      allow(DSH_NODE_KEYS.scalar)
    } else {
      acc.errors.push(`${path}.type 必须是 string/number/integer/boolean/null/array/object/json，或改用 oneOf`)
    }
  }

  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      acc.errors.push(`${path}.${key} 不被 DSH 值 schema DSL 支持`)
    }
  }

  return acc.errors
}

/**
 * 校验工具的 `parameters`。
 *
 * `parameters` 是**属性表本身**（`{ 参数名: schema }`），不是 `{type:'object',...}`
 * 节点——DSH 用 `compilePropertyMap` 编译它，所以每个顶层参数都按"对象属性"处理
 * （允许 `required: true`，其余同值 schema 规则）。
 *
 * @param {any} parameters
 * @param {string} [label]
 */
export function assertDshParameterMap(parameters, label = 'parameters') {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new Error(`${label} 必须是「参数名 → schema」的对象`)
  }
  /** @type {string[]} */
  const errors = []
  for (const [name, schema] of Object.entries(parameters)) {
    collectDshSchemaErrors(schema, `${label}.${name}`, { allowRequired: true, errors })
  }
  if (errors.length > 0) {
    throw new Error(`DSH 值 schema DSL 违例（会让整个包装配失败）：\n- ${errors.join('\n- ')}`)
  }
}

/**
 * 断言一棵 schema 树合规（不合规直接抛，带全部违规项）。
 *
 * @param {any} schema
 * @param {string} [label] - 出错时的前缀（工具名/位置）。
 */
export function assertDshSchema(schema, label = 'schema') {
  const errors = collectDshSchemaErrors(schema, label)
  if (errors.length > 0) {
    throw new Error(`DSH 值 schema DSL 违例（会让整个包装配失败）：\n- ${errors.join('\n- ')}`)
  }
}