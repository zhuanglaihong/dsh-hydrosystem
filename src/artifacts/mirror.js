// @ts-check
/**
 * artifacts/mirror.js — 工作区镜像（PLAN §5.6，specs/03 §3.4）。
 *
 * 全局产物库是唯一权威副本；工作区镜像只是「让用户能在仓库里直接看到图」的
 * 便利副本。因此本模块的三条铁律：
 *   1. **失败不影响主流程**：镜像出错只写 warnings，绝不让工具调用失败。
 *   2. 只镜像 `classes.js` 中 `mirror: true` 的类（当前只有 plot）。
 *   3. 镜像目录不存在时自动创建，并写入自忽略的 `.gitignore`
 *      （内容 `*` + `!.gitignore`，**不碰用户仓库根的 .gitignore**）。
 *
 * 镜像路径：
 * `<workspace>/<mirrorDir|.dsh-hydrosystem>/<class>/<dataset>/<basin>/<kind>-<key8>.<ext>`
 *
 * I/O 全部经注入的 `io`（契约见 specs/03 §1.1）。
 *
 * @module dsh-hydrosystem/artifacts/mirror
 */

import { extname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path'

import { classPolicy } from './classes.js'
import { MULTI_BASIN, parseArtifactId, sanitizeSegment } from './layout.js'

/** 可镜像的文件类型：只复制"用户会直接看"的图，不复制数据/指标。 */
const IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.pdf'])

/** 自忽略的 .gitignore 内容（`*` 让整个镜像目录对 git 不可见）。 */
const GITIGNORE_CONTENT = '*\n!.gitignore\n'

/** 复制回退时给系统命令的超时（毫秒）。 */
const COPY_TIMEOUT_MS = 60_000

/**
 * 镜像输入。
 *
 * @typedef {object} MirrorInput
 * @property {LayoutConfigLike} config - 配置（mirrorDir 已生效）。
 * @property {MirrorIo} io - 注入的 I/O。
 * @property {ArtifactMetaLike} meta - 刚提交的产物 meta。
 * @property {string} artifactDir - 产物槽位目录的绝对路径。
 * @property {string|null} workspaceRoot - 当前会话工作区根；null 时跳过镜像。
 * @property {boolean} [enabled] - 配置开关；false 时直接返回未镜像。
 */

/**
 * 配置的最小形状（避免跨模块 typedef 耦合）。
 * @typedef {object} LayoutConfigLike
 * @property {string} dataRoot
 * @property {string} [mirrorDir]
 */

/**
 * 产物 meta 的最小形状。
 * @typedef {object} ArtifactMetaLike
 * @property {string} artifactId
 * @property {string} class
 * @property {string} kind
 * @property {string} dataset
 * @property {string[]} basins
 * @property {'single-basin'|'multi-basin'} [scope]
 * @property {string} [contentKey]
 * @property {Array<{ name: string, bytes: number }>} files
 */

/**
 * 镜像所需的 I/O 能力（可选能力缺失时有回退，见 specs/03 §1.1）。
 * @typedef {object} MirrorIo
 * @property {{ exists: (path: string) => Promise<boolean>,
 *   mkdir: (path: string) => Promise<void>,
 *   readFile?: (path: string) => Promise<string>,
 *   writeFile: (path: string, text: string) => Promise<void>,
 *   stat: (path: string) => Promise<{ size: number, isFile: boolean, isDirectory: boolean }>,
 *   copyFile?: (from: string, to: string) => Promise<void> }} fs
 * @property {((argv: string[], opts: { timeoutMs: number }) => Promise<{ code: number|null, stdout?: string, stderr?: string }>)} [run]
 * @property {string} [platform]
 * @property {{ warn?: (message: string) => void }} [logger]
 */

/**
 * 镜像结果。
 *
 * @typedef {object} MirrorResult
 * @property {boolean} mirrored - 是否真的镜像了文件（目标已存在同尺寸也算 true）。
 * @property {string} [workspacePath] - 镜像后的绝对路径（多图时为首图）。
 * @property {string[]} [paths] - 全部镜像路径（多图产物）。
 * @property {string[]} warnings - 失败原因，需原样透传。
 */

/**
 * 把一个产物镜像到会话工作区。
 *
 * 行为：读取类策略 → 类不镜像则跳过 → 只复制图片类文件（png/jpg/svg/webp）
 * → 目标同名文件大小一致则跳过（幂等）→ 失败只记 warning。
 *
 * @param {MirrorInput} input - 产物槽位、meta 与工作区根。
 * @returns {Promise<MirrorResult>} 是否镜像、镜像路径与 warnings。
 */
export async function mirrorArtifact(input) {
  const warnings = []
  const source = isPlainObject(input) ? input : {}
  const meta = /** @type {ArtifactMetaLike|undefined} */ (source.meta)
  const io = /** @type {MirrorIo|undefined} */ (source.io)
  const config = /** @type {LayoutConfigLike|undefined} */ (source.config)

  if (!isPlainObject(meta) || typeof meta.artifactId !== 'string') {
    return { mirrored: false, warnings: ['镜像输入缺少合法的 meta.artifactId，已跳过。'] }
  }
  if (!isPlainObject(io) || !isPlainObject(io.fs)) {
    return { mirrored: false, warnings: ['镜像缺少 io 注入，已跳过（不影响产物库）。'] }
  }

  // 类策略：未知类只 warn（镜像绝不影响主流程）
  /** @type {Readonly<{mirror: boolean}>} */
  let policy
  try {
    policy = classPolicy(String(meta.class))
  } catch (error) {
    warnings.push(`镜像跳过：${summarize(error)}`)
    return { mirrored: false, warnings }
  }
  if (policy.mirror !== true) return { mirrored: false, warnings }
  if (source.enabled === false) return { mirrored: false, warnings }

  const workspaceRoot = typeof source.workspaceRoot === 'string' ? source.workspaceRoot.trim() : ''
  if (workspaceRoot === '') return { mirrored: false, warnings }

  // 会话工作区被删掉时**不得复活它**（边界条款 B6）：镜像只是便利副本，
  // `mkdir -p <workspace>/...` 会把整棵工作区目录树重建出来，用户会以为
  // "删掉的目录自己长回来了"。所以先 stat，工作区不存在就跳过 + warning。
  /** @type {{isDirectory: boolean}|null} */
  let workspaceInfo = null
  try {
    workspaceInfo = await io.fs.stat(workspaceRoot)
  } catch {
    workspaceInfo = null
  }
  if (workspaceInfo === null || workspaceInfo.isDirectory !== true) {
    warnings.push(`镜像跳过：会话工作区不存在或不是目录（${workspaceRoot}）；不再自动创建，请确认会话目录是否已被删除。`)
    return { mirrored: false, warnings }
  }

  const images = (Array.isArray(meta.files) ? meta.files : [])
    .filter((file) => isPlainObject(file) && typeof file.name === 'string')
    .filter((file) => IMAGE_EXTENSIONS.includes(extname(file.name).toLowerCase()))
  if (images.length === 0) return { mirrored: false, warnings }

  const parsed = parseArtifactId(meta.artifactId)
  const key8 = parsed?.key8 ?? key8OfMeta(meta)
  const className = parsed?.className ?? String(meta.class)
  const kind = parsed?.kind ?? String(meta.kind)
  const datasetSegment = sanitizeSegment(String(meta.dataset ?? parsed?.dataset ?? 'unknown').replace(/\//g, '-'))
  const basinSegment = basinSegmentOf(meta, parsed)

  const rootDir = resolveMirrorRoot(config, workspaceRoot)
  // 路径边界（边界条款 B7）：解析后必须仍落在会话工作区内。
  // 相对 `mirrorDir` 含 `..`、或绝对 `mirrorDir` 指到工作区外 → 跳过 + warning，
  // 绝不把图写到用户仓库之外（那可能是系统目录）。
  const rootReal = await resolveExistingPrefix(io, rootDir)
  const workspaceReal = await resolveExistingPrefix(io, workspaceRoot)
  if (!isWithin(workspaceReal, rootReal)) {
    warnings.push(
      `镜像跳过：镜像目录越出会话工作区（mirrorDir=${JSON.stringify(String(config?.mirrorDir ?? ''))} `
        + `解析为 ${rootReal}，工作区为 ${workspaceReal}）。`,
    )
    return { mirrored: false, warnings }
  }

  // 后续一律用 realpath 后的根，避免经符号链接"绕回"工作区外。
  const targetDir = join(rootReal, sanitizeSegment(className), datasetSegment, basinSegment)
  if (!isWithin(rootReal, resolvePath(targetDir))) {
    warnings.push(`镜像跳过：目标目录越出镜像根（${targetDir}）。`)
    return { mirrored: false, warnings }
  }

  /** @type {string[]} */
  const paths = []
  try {
    await io.fs.mkdir(targetDir)
    await ensureGitignore(io, rootReal, warnings)
  } catch (error) {
    warnings.push(`镜像目录创建失败（不影响产物库）：${summarize(error)}`)
    return { mirrored: false, warnings }
  }

  for (const image of images) {
    const extension = extname(image.name).toLowerCase()
    const targetName = `${kind}-${key8}${extension}`
    const from = join(source.artifactDir ?? '', image.name)
    const to = join(targetDir, targetName)
    try {
      if (await isUpToDate(io, to, image.bytes)) {
        paths.push(to)
        continue
      }
      await copyFileThrough(io, from, to)
      paths.push(to)
    } catch (error) {
      warnings.push(`镜像 ${image.name} 失败（不影响产物库）：${summarize(error)}`)
    }
  }

  if (paths.length === 0) return { mirrored: false, warnings }
  return { mirrored: true, workspacePath: paths[0], paths, warnings }
}

/**
 * 复制一个文件，按可用能力逐级回退（specs/03 §1.1）。
 *
 * 顺序：`io.fs.copyFile` → `io.run(['cp','-p','--',from,to])`（POSIX）/
 * `powershell Copy-Item`（win32）→ 抛错（由调用方降级为 warning）。
 *
 * @param {MirrorIo} io - 注入的 I/O。
 * @param {string} from - 源文件绝对路径。
 * @param {string} to - 目标文件绝对路径。
 * @returns {Promise<void>}
 * @throws {Error} 三种能力都不可用或复制命令失败。
 */
export async function copyFileThrough(io, from, to) {
  if (typeof io?.fs?.copyFile === 'function') {
    await io.fs.copyFile(from, to)
    return
  }
  if (typeof io?.run === 'function') {
    const platform = typeof io.platform === 'string' ? io.platform : 'linux'
    const argv = platform === 'win32'
      ? [
        'powershell',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Copy-Item -LiteralPath '${quotePowerShell(from)}' -Destination '${quotePowerShell(to)}' -Force`,
      ]
      : ['cp', '-p', '--', from, to]
    const result = await io.run(argv, { timeoutMs: COPY_TIMEOUT_MS })
    if (!result || (typeof result.code === 'number' && result.code !== 0)) {
      const stderr = typeof result?.stderr === 'string' ? result.stderr.trim() : ''
      throw new Error(`复制命令失败（exitCode=${String(result?.code)}）${stderr === '' ? '' : `：${stderr}`}`)
    }
    return
  }
  throw new Error('io 既不提供 fs.copyFile 也不提供 run，无法复制文件；请接线层补 fs.copyFile')
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/**
 * 解析镜像根：`config.mirrorDir` 为空 → `<workspace>/.dsh-hydrosystem`；
 * 绝对路径原样用；相对路径以工作区为基准。
 *
 * @param {LayoutConfigLike|undefined} config
 * @param {string} workspaceRoot
 * @returns {string}
 */
function resolveMirrorRoot(config, workspaceRoot) {
  const configured = typeof config?.mirrorDir === 'string' ? config.mirrorDir.trim() : ''
  if (configured === '') return join(workspaceRoot, '.dsh-hydrosystem')
  return isAbsolute(configured) ? configured : join(workspaceRoot, configured)
}

/**
 * 首次镜像时写自忽略的 .gitignore（已存在则不动）。
 *
 * @param {MirrorIo} io
 * @param {string} rootDir
 * @param {string[]} warnings
 * @returns {Promise<void>}
 */
async function ensureGitignore(io, rootDir, warnings) {
  const target = join(rootDir, '.gitignore')
  try {
    if (await io.fs.exists(target)) return
    await io.fs.writeFile(target, GITIGNORE_CONTENT)
  } catch (error) {
    warnings.push(`镜像 .gitignore 写入失败（不影响镜像）：${summarize(error)}`)
  }
}

/**
 * 目标已存在且大小一致 → 幂等跳过。
 *
 * @param {MirrorIo} io
 * @param {string} target
 * @param {number} expectedBytes
 * @returns {Promise<boolean>}
 */
async function isUpToDate(io, target, expectedBytes) {
  try {
    if (!(await io.fs.exists(target))) return false
    const info = await io.fs.stat(target)
    if (info.isFile !== true) return false
    const expected = Number(expectedBytes)
    return Number.isFinite(expected) ? info.size === expected : true
  } catch {
    return false
  }
}

/**
 * 镜像路径里的 basin 段（specs/03 §3.4 边界条款 B8）。
 *
 * 跨流域产物（`scope: 'multi-basin'` 或 `basins.length > 1`）在产物库里的槽位段是
 * `_multi`，镜像**必须保持一致**；用 `basins[0]` 会让 `_multi` 的图看起来只属于
 * 第一个流域（而且与 `hydro_workspace list --basin` 的过滤结果对不上）。
 *
 * @param {ArtifactMetaLike} meta
 * @param {import('./layout.js').ArtifactIdParts|null} parsed
 * @returns {string}
 */
function basinSegmentOf(meta, parsed) {
  const basins = (Array.isArray(meta.basins) ? meta.basins : [])
    .filter((basin) => typeof basin === 'string' && basin.trim() !== '')
  const multi = meta.scope === 'multi-basin' || basins.length > 1
  if (multi) return MULTI_BASIN
  if (basins.length === 1) return sanitizeSegment(basins[0])
  if (parsed !== null && typeof parsed.basin === 'string' && parsed.basin !== '') {
    return sanitizeSegment(parsed.basin)
  }
  return MULTI_BASIN
}

/**
 * 尽量用 `realpath` 归一已有路径；路径不存在时退回词法 `resolvePath`。
 *
 * 用 realpath 的理由：符号链接可以让"看起来在工作区内"的路径实际指向工作区外，
 * 词法比较挡不住（边界条款 B7）。
 *
 * @param {MirrorIo} io
 * @param {string} target
 * @returns {Promise<string>}
 */
async function resolveExistingPrefix(io, target) {
  const resolved = resolvePath(target)
  if (typeof io?.fs?.realpath !== 'function') return resolved
  /** @type {string} */
  let cursor = resolved
  /** @type {string[]} */
  const tail = []
  // 逐级向上找第一个存在的祖先，再做 realpath + 拼接剩余段。
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = await io.fs.realpath(cursor)
      return tail.length === 0 ? resolvePath(real) : join(resolvePath(real), ...tail.reverse())
    } catch {
      const index = cursor.lastIndexOf(sep)
      if (index <= 0) return resolved
      tail.push(cursor.slice(index + 1))
      cursor = cursor.slice(0, index)
    }
  }
  return resolved
}

/**
 * `target` 是否就是 `root` 或位于其下（纯词法比较，两侧都应是绝对路径）。
 *
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
function isWithin(root, target) {
  const base = resolvePath(root)
  const value = resolvePath(target)
  if (value === base) return true
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`
  return value.startsWith(prefix)
}

/**
 * 从 meta 里推导 key8（artifactId 解析失败时的兜底）。
 *
 * @param {ArtifactMetaLike} meta
 * @returns {string}
 */
function key8OfMeta(meta) {
  const fromKey = String(meta.contentKey ?? '').replace(/^sha256:/i, '').toLowerCase()
  if (/^[0-9a-f]{8}$/.test(fromKey.slice(0, 8))) return fromKey.slice(0, 8)
  return '00000000'
}

/**
 * PowerShell 单引号字符串转义。
 *
 * @param {string} value
 * @returns {string} 已转义内容（不含外层引号）。
 */
function quotePowerShell(value) {
  return String(value).replace(/'/g, "''")
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 单行异常摘要。
 *
 * @param {unknown} error
 * @returns {string}
 */
function summarize(error) {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  const text = oneLine === '' ? '未知错误' : oneLine
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
