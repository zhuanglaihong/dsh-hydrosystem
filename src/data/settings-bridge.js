// @ts-check
/**
 * data/settings-bridge.js — 生态桥 `~/hydro_setting.yml`（specs/10 §2.3）。
 *
 * 为什么必须写这个文件：上游 `hydrodataset.configs.settings` 启动时读
 * `~/hydro_setting.yml` 的 `storage.local.root` 来决定"数据集在哪"。
 * 我们不接管它，上游就会去找它自己的默认目录，和插件的 `datasetsDir` 对不上，
 * 于是 `open_dataset()` 永远找不到文件。
 *
 * 三条铁律：
 *   1. **已存在就绝不覆盖**（R5/R14）。用户可能已经指向真实数据盘。
 *   2. 无法解析时不覆盖、不抛错，只在体检里报 `synced:false` + hint。
 *   3. 只有"文件不存在"这一种情况才写盘，且写的是我们能读回来的模板。
 *
 * 零第三方依赖：YAML 只用「取 storage.local.root 一个值」的最小解析，
 * 不引 yaml 库（插件运行时不允许重量级依赖）。
 *
 * @module dsh-hydrosystem/data/settings-bridge
 */

import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

/** 生态桥文件名（放在用户 home 下，因此天然不随插件卸载消失）。 */
export const SETTINGS_FILENAME = 'hydro_setting.yml'

/**
 * 解析 home 目录：显式 `home` 优先，其次注入的 `env.HOME`，最后 `os.homedir()`。
 *
 * 为什么要认 `env`：真实 io 带 `env`（specs/01），而测试只注入 `env` 不注入
 * `home`；两条入口都支持才不会出现"生产走一个路径、测试走另一个"的偏差。
 *
 * @param {{home?: string, env?: Record<string, string>}} input
 * @returns {string} home 绝对路径。
 */
function resolveHome({ home, env }) {
  if (typeof home === 'string' && home.trim() !== '') return home
  const fromEnv = env?.HOME ?? env?.USERPROFILE
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return homedir()
}

/**
 * 生态桥的绝对路径。
 *
 * 统一用 Node 的 `os.homedir()`，**不读 `$HOME`**（spec 10 §7-Q2）：
 * 与 DSH 自身一致，也避免 `$HOME` 被改动后写到意外的位置。
 *
 * @param {string} [home] - 覆盖 home 目录（测试注入）；缺省用 `os.homedir()`。
 * @returns {string} `~/hydro_setting.yml` 的绝对路径。
 */
export function settingsPath(home = homedir()) {
  return join(home, SETTINGS_FILENAME)
}

/**
 * 生成生态桥模板。
 *
 * 结构与上游 `get_storage_config()` 读取的结构一致：
 * `storage.local.root` 是数据根，`storage.cache` 是缓存根。
 *
 * @param {{datasetsDir: string, cacheRoot: string}} input - 要写入的两个路径。
 * @returns {string} YAML 文本（以换行结尾）。
 */
export function renderSettingsYml({ datasetsDir, cacheRoot }) {
  // 键层级是上游硬事实（hydrodataset 0.3.0 configs/settings.py）：
  //   storage.local.root    ← get_local_root()，必须是绝对路径
  //   storage.default_source ← get_default_source()，读的是 storage 顶层
  //   storage.cache          ← get_cache_dir()
  // 把 default_source 写进 storage.local 下会被静默忽略，所以它必须在下面这一层。
  return [
    '# hydrosystem 自动生成 —— 可手动修改（修改后插件不会覆盖）',
    'storage:',
    '  local:',
    `    root: ${datasetsDir}`,
    '  default_source: local',
    `  cache: ${cacheRoot}`,
    '',
  ].join('\n')
}

/**
 * 去掉行尾注释（`#` 在引号内不算注释）。
 *
 * @param {string} line - 原始行。
 * @returns {string} 去注释后的行。
 */
function stripComment(line) {
  let out = ''
  /** @type {string|null} */
  let quote = null
  for (const char of line) {
    if (quote !== null) {
      out += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      out += char
      continue
    }
    if (char === '#') break
    out += char
  }
  return out
}

/**
 * 归一 YAML 标量：去空白与成对引号。
 *
 * @param {string} value - 原始值文本。
 * @returns {string} 取值（可能是空串）。
 */
function cleanScalar(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * 从 YAML 文本里取出 `storage.local.root`。
 *
 * 只做这一件事：支持块式（缩进映射）与行内 flow 式两种写法，忽略注释、
 * 列表项与其它分支的 `root` 键。取不到返回 `null`（不猜、不回退默认）。
 *
 * @param {string} text - YAML 文本。
 * @returns {string|null} 数据根；取不到为 null。
 */
export function parseSettingsRoot(text) {
  if (typeof text !== 'string' || text.trim() === '') return null

  // 行内式：storage: {local: {root: /x}}
  const flow = /storage\s*:\s*\{[^{}]*local\s*:\s*\{[^{}]*?root\s*:\s*([^,}\n]+)/.exec(text)
  if (flow) {
    const value = cleanScalar(flow[1])
    return value === '' ? null : value
  }

  /**
   * 缩进栈：只保留"还有子键"的层级。
   * @type {{indent: number, key: string}[]}
   */
  const stack = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine)
    if (line.trim() === '') continue
    // 列表项不是映射，跳过（我们的模板不用列表，但用户可能写）
    if (/^\s*-/.test(line)) continue
    const match = /^(\s*)([A-Za-z0-9_.\-$@]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const indent = match[1].length
    const key = match[2]
    const value = match[3].trim()

    while (stack.length > 0 && /** @type {{indent:number,key:string}} */ (stack[stack.length - 1]).indent >= indent) {
      stack.pop()
    }
    const pathKeys = [...stack.map((entry) => entry.key), key]
    if (pathKeys.join('.') === 'storage.local.root') {
      const cleaned = cleanScalar(value)
      return cleaned === '' ? null : cleaned
    }
    stack.push({ indent, key })
  }
  return null
}

/**
 * 只读地检查生态桥状态（doctor 用，**绝不写盘**）。
 *
 * @param {object} input
 * @param {Record<string, any>} input.config - 归一后的配置。
 * @param {any} input.io - io 契约。
 * @param {string} [input.home] - home 目录覆盖（测试注入）。
 * @param {Record<string, string>} [input.env] - 交给 `resolveHome` 兜底的 env。
 * @returns {Promise<{path: string, exists: boolean, synced: boolean, root: string|null,
 *   source: 'generated'|'user', hints: string[]}>}
 */
export async function inspectSettings({ config, io, home, env }) {
  const filePath = settingsPath(resolveHome({ home, env }))
  /** @type {string[]} */
  const hints = []
  const exists = await io.fs.exists(filePath)
  if (!exists) {
    return { path: filePath, exists: false, synced: false, root: null, source: 'generated', hints }
  }

  let text = ''
  try {
    text = await io.fs.readFile(filePath)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    hints.push(`${SETTINGS_FILENAME} 存在但无法读取（${message}），插件不会覆盖它。`)
    return { path: filePath, exists: true, synced: false, root: null, source: 'user', hints }
  }

  const root = parseSettingsRoot(text)
  if (root === null) {
    hints.push(
      `${SETTINGS_FILENAME} 存在但无法解析出 storage.local.root，已按你的文件保留（不会覆盖）；` +
        `插件数据目录是 ${config.datasetsDir}。`,
    )
    return { path: filePath, exists: true, synced: false, root: null, source: 'user', hints }
  }

  const synced = normalizeTrailing(root) === normalizeTrailing(config.datasetsDir)
  if (!synced) {
    hints.push(
      `${SETTINGS_FILENAME} 的 storage.local.root 指向 ${root}，与插件数据目录 ${config.datasetsDir} 不同；` +
        `插件自己不用这个文件（也不覆盖它），它只影响上游包 CLI 与用户脚本直连时读到哪个目录。` +
        `若想让上游 CLI 看到插件管理的数据集，把 root 改成 ${config.datasetsDir}。`,
    )
  }
  return { path: filePath, exists: true, synced, root, source: 'user', hints }
}

/**
 * 去掉末尾分隔符，便于比较两个路径是否指向同一目录。
 *
 * @param {string} value - 路径。
 * @returns {string} 去尾分隔符的路径。
 */
function normalizeTrailing(value) {
  return value.length > 1 ? value.replace(/[\\/]+$/, '') : value
}

/**
 * 确保生态桥存在：不存在就生成，存在就只读检查（R5 / R6 / R14）。
 *
 * @param {object} input
 * @param {Record<string, any>} input.config - 归一后的配置。
 * @param {any} input.io - io 契约。
 * @param {string} [input.home] - home 目录覆盖（测试注入）。
 * @returns {Promise<{path: string, exists: boolean, synced: boolean, root: string|null,
 *   source: 'generated'|'user', hints: string[]}>}
 */
export async function ensureSettingsBridge({ config, io, home, env }) {
  const status = await inspectSettings({ config, io, home, env })
  if (status.exists) return status

  const filePath = settingsPath(resolveHome({ home, env }))
  // 上游硬要求：storage.local.root 必须是绝对路径，否则 get_local_root() 抛
  // ValueError。宁可这里明确失败，也不要写一份读不回来的文件。
  if (!isAbsolute(config.datasetsDir)) {
    throw new Error(`datasetsDir 必须是绝对路径才能写入 ${SETTINGS_FILENAME}，实际：${config.datasetsDir}`)
  }
  await io.fs.mkdir(dirname(filePath))
  await io.fs.writeFile(filePath, renderSettingsYml({ datasetsDir: config.datasetsDir, cacheRoot: config.cacheRoot }))
  return {
    path: filePath,
    exists: true,
    synced: true,
    root: config.datasetsDir,
    source: 'generated',
    hints: [
      `已生成 ${SETTINGS_FILENAME}（storage.local.root → ${config.datasetsDir}），上游包据此找到数据集；` +
        '该文件可以手动修改，插件不会覆盖。',
    ],
  }
}