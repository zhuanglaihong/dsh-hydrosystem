// @ts-check
/**
 * env/runtime-state.js — runtime.json 的读写、指纹与可用性判断（specs/04 §3.3）。
 *
 * 存在的意义：避免每次调用都做 import 探测（matplotlib + cartopy 约 1–2 秒）。
 * 只要 `isStateUsable()` 为真且指纹与当前配置一致，provision 就直接复用
 * state 里记录的 venv python 起子进程；指纹变化（依赖升级、venv 被删、
 * 插件版本变化）即视为失效，走一次 ensure 重建。
 *
 * 位置：`<stateRoot>/runtime.json`（stateRoot = `$DSH_HOME/state/hydrosystem`）。
 *
 * 容错原则：读失败一律返回 null / false，绝不抛错——状态文件是最典型的
 * 「可以安全丢弃」的东西；反过来写失败必须抛错（否则下次仍会走全量探测）。
 *
 * 纯逻辑（指纹 / 谓词）不接触 I/O，因此可在零依赖下单测；读写函数只经
 * 注入的 `io.fs`，测试传内存假实现。`createFsIo()` 是给生产接线用的可选工厂，
 * 它内部用动态 import 引入 `node:fs`，模块顶层因此保持无副作用。
 *
 * @module dsh-hydrosystem/env/runtime-state
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { LOCK_PACKAGES } from './lock.js'

/** 状态形状版本；不匹配即视为失效。 */
export const SCHEMA_VERSION = 1

/**
 * 锁文件摘要（16 位 hex）。
 *
 * 为什么它必须进指纹：`state.packages` 只记录几个"能力探测"关心的包
 * （hydroutils / matplotlib / cartopy…），而**真正决定环境内容的是锁文件**。
 * 指纹若只由 `state.packages` 复算，锁文件新增一个包时两侧都"一致"，
 * 于是老环境被复用——新代码一 import 就 `ModuleNotFoundError`，而
 * `hydro_workspace status` 仍报 `ready:true`。这是 P9 实撞的假绿：
 * 给 `hydro_qc` 加 `pywavelets==1.10.0` 后，`streamflow_cleaner.py:12`
 * 的顶层 `import pywt` 老环境里没有。
 *
 * 取 16 位是为了够短（写进 runtime.json 可读），冲突概率在此用途下可忽略。
 */
export const LOCK_DIGEST = createHash('sha256')
  .update(LOCK_PACKAGES.join('\n'), 'utf8')
  .digest('hex')
  .slice(0, 16)

/**
 * 插件版本，参与指纹计算。
 *
 * 与 package.json 的 version 保持一致（发布脚本负责同步）；调用方也可通过
 * `computeFingerprint({ pluginVersion })` 显式传入覆盖。
 */
export const PLUGIN_VERSION = '0.1.1'

/** runtime.json 文件名。 */
export const STATE_FILE = 'runtime.json'

/**
 * 运行时状态（runtime.json）。
 * @typedef {object} RuntimeState
 * @property {number} schemaVersion - 形状版本；不认识即视为失效。
 * @property {{ python: string, version: string, source: 'config'|'standalone'|'bundled'|'system' }} base
 *   基底解释器：路径、版本、来源（DSH 自带 / 系统 / 用户配置）。
 * @property {{ python: string, createdAt: string }} venv - 插件自有 venv 的解释器与创建时间。
 * @property {Record<string, string>} packages - 关键包名 → 版本（hydroutils、matplotlib、cartopy…）。
 * @property {{ plotKinds: string[], missing: string[], chineseFont?: boolean, warnings?: string[], unknown?: boolean }} capabilities
 *   可选能力：可用 plot kind、缺失依赖。
 * @property {boolean} [slimEnvironment] - 建这个 venv 时是否启用了最小依赖 + 清理（参与指纹）。
 * @property {string} fingerprint - `sha256:…`；两端任一变化都视为失效。
 */

/**
 * 期望值：指纹必填，schemaVersion 可省（省则按当前版本）。
 * @typedef {object} UsableExpectation
 * @property {string} [fingerprint] - 期望指纹；省略时只要求状态自带非空指纹。
 * @property {number} [schemaVersion] - 期望形状版本；省略时按 {@link SCHEMA_VERSION}。
 */

/**
 * 计算运行时指纹。
 *
 * 摘要输入（各自成行拼接，取 sha256 前 16 字节 = 32 位 hex）：
 *   1. `base.version`（基底解释器版本）
 *   2. `hydroutilsVersion`（配置里锁定的版本）
 *   3. 排序后的 packages 键值（排序保证状态文件被重排不会误判失效）
 *   4. 插件版本
 *   5. **`slimEnvironment`**（是否最小依赖 + 清理）
 *   6. **`lockDigest`**（锁文件内容摘要 {@link LOCK_DIGEST}）
 *
 * 为什么锁文件摘要必须进指纹：决定环境内容的是 `packaging/requirements.lock.txt`
 * （105 个包的具体版本），而 `state.packages` 只记录少数被探测的包。锁文件新增
 * 一个包时，旧指纹算法会让两侧都"一致"→ 复用旧环境 → 新代码 import 立刻失败。
 * 详见 {@link LOCK_DIGEST} 的注释（P9 给 qc 加 pywavelets 时实撞）。
 *
 * 为什么瘦身开关必须进指纹：它会实打实改变环境内容——装不装文档工具
 * （mkdocs/gitpython/numba/rich/tqdm）、清不清 tests/__pycache__/pip。
 * 若不进指纹，用户从 `true` 切到 `false` 后仍会复用旧环境（旧 venv 里没有
 * 文档工具、pip 也被删了），既不符合配置、又会把「重建」藏起来不说。
 * 代价是老状态失效一次（一次性重建），本项目尚无外部用户，可接受。
 *
 * `autoProvision` **刻意不**进指纹：它只决定「激活时是否自动装」，
 * 不改变环境内容；纳入会让用户单纯关掉自动装也触发一次分钟级重建，纯亏。
 *
 * @param {object} input
 * @param {string} [input.baseVersion] - 基底解释器版本（如 `3.12.14`）。
 * @param {string} [input.hydroutilsVersion] - 配置里锁定的 hydroutils 版本。
 * @param {Record<string, string|null|undefined>} [input.packages] - 包名 → 版本。
 * @param {string} [input.pluginVersion] - 插件版本，默认 {@link PLUGIN_VERSION}。
 * @param {boolean} [input.slimEnvironment] - 是否采用最小依赖 + 清理；缺省 false（老状态兼容）。
 * @param {string} [input.lockDigest] - 锁文件摘要，默认 {@link LOCK_DIGEST}（**生产路径不要覆盖**）。
 * @returns {string} `sha256:<32 位 hex>`。
 */
export function computeFingerprint({
  baseVersion = '',
  hydroutilsVersion = '',
  packages = {},
  pluginVersion = PLUGIN_VERSION,
  slimEnvironment = false,
  lockDigest = LOCK_DIGEST,
} = {}) {
  const packageLines = Object.keys(packages)
    .sort()
    .map((name) => `${name}=${packages[name] ?? ''}`)
    .join(';')
  const slimLine = `slim=${slimEnvironment === true ? 'true' : 'false'}`
  const lockLine = `lock=${lockDigest}`
  const material = [baseVersion, hydroutilsVersion, packageLines, pluginVersion, slimLine, lockLine].join('\n')
  const digest = createHash('sha256').update(material, 'utf8').digest('hex')
  return `sha256:${digest.slice(0, 32)}`
}

/**
 * 用状态自身记录的数据复算指纹。
 *
 * 这样「已 ready 时零子进程」才成立：不需要先 locate 基底就能判断状态是否
 * 仍与 packages + 瘦身开关自洽（被手改或包被换掉会立刻暴露）。
 *
 * `slimEnvironment` 缺省取状态里记录的开关；老状态文件没有该字段时按 false，
 * 与 {@link computeFingerprint} 的缺省一致（升级后会因此触发一次重建）。
 *
 * @param {RuntimeState|null|undefined} state
 * @param {{ pluginVersion?: string, slimEnvironment?: boolean }} [options]
 * @returns {string} 复算出的指纹（状态为 null 时给出空输入的指纹）。
 */
export function fingerprintForState(state, { pluginVersion = PLUGIN_VERSION, slimEnvironment } = {}) {
  return computeFingerprint({
    baseVersion: typeof state?.base?.version === 'string' ? state.base.version : '',
    hydroutilsVersion: typeof state?.packages?.hydroutils === 'string' ? state.packages.hydroutils : '',
    packages: state?.packages ?? {},
    pluginVersion,
    slimEnvironment: slimEnvironment ?? state?.slimEnvironment === true,
  })
}

/**
 * 判断状态是否可直接复用（纯谓词，无 I/O）。
 *
 * 判据（specs/04 §3.3，三者皆真才复用）：
 *   1. `schemaVersion` 与期望一致（默认 {@link SCHEMA_VERSION}）；
 *   2. `fingerprint` 与期望一致（期望未给出时要求状态自带非空指纹）；
 *   3. `venv.python` 为非空字符串。
 *
 * **不校验文件是否真的存在**——那是 provision 里 `io.fs.exists` 的职责，
 * 避免热路径上多做一次 stat。
 *
 * @param {RuntimeState|null} state - readRuntimeState 的结果。
 * @param {UsableExpectation|string} [expected] - 期望值；传字符串等价于 `{ fingerprint }`。
 * @returns {boolean} 可复用为 true；null、结构不完整或与期望不符为 false。
 */
export function isStateUsable(state, expected) {
  if (state === null || typeof state !== 'object') return false

  const expectation = /** @type {UsableExpectation} */ (
    typeof expected === 'string' ? { fingerprint: expected } : expected ?? {}
  )

  const expectedSchema = expectation.schemaVersion ?? SCHEMA_VERSION
  if (state.schemaVersion !== expectedSchema) return false

  const venvPython = state.venv?.python
  if (typeof venvPython !== 'string' || venvPython === '') return false

  const stateFingerprint = state.fingerprint
  if (typeof stateFingerprint !== 'string' || stateFingerprint === '') return false
  const expectedFingerprint = expectation.fingerprint
  if (typeof expectedFingerprint === 'string' && expectedFingerprint !== '') {
    return stateFingerprint === expectedFingerprint
  }
  return true
}

/**
 * 读取 runtime.json。
 *
 * 返回 null 的四种情况：文件不存在、读不动、JSON 非法、schemaVersion 不认识。
 * 这四种都对应「重新 ensure 一次」，不需要让调用方区分。
 *
 * @param {string} stateRoot - 状态根目录（`$DSH_HOME/state/hydrosystem`）。
 * @param {{ fs: { readFile(path: string): Promise<string> } }} io - 注入的 I/O。
 * @returns {Promise<RuntimeState|null>} 状态对象；不可用时 null。
 */
export async function readRuntimeState(stateRoot, io) {
  /** @type {string} */
  let text
  try {
    text = await io.fs.readFile(join(stateRoot, STATE_FILE))
  } catch {
    return null
  }

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const state = /** @type {RuntimeState} */ (parsed)
  if (state.schemaVersion !== SCHEMA_VERSION) return null
  return state
}

/**
 * 原子写入 runtime.json（先写 `runtime.json.tmp` 再 rename）。
 *
 * 路径不存在时递归创建；写入或改名失败抛错（否则下次仍会走全量探测）。
 * rename 失败时尽力清掉 tmp，避免留下垃圾文件（失败本身仍然冒泡）。
 *
 * @param {string} stateRoot - 状态根目录。
 * @param {RuntimeState} state - 完整状态（由 ensureEnvironment 产出）。
 * @param {{ fs: {
 *   mkdir(path: string): Promise<void>,
 *   writeFile(path: string, text: string): Promise<void>,
 *   rename(from: string, to: string): Promise<void>,
 *   rm?(path: string): Promise<void>,
 * } }} io - 注入的 I/O。
 * @returns {Promise<void>}
 */
export async function writeRuntimeState(stateRoot, state, io) {
  const finalPath = join(stateRoot, STATE_FILE)
  const tmpPath = `${finalPath}.tmp`

  await io.fs.mkdir(stateRoot)
  await io.fs.writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`)
  try {
    await io.fs.rename(tmpPath, finalPath)
  } catch (error) {
    if (typeof io.fs.rm === 'function') {
      try {
        await io.fs.rm(tmpPath)
      } catch {
        // 清理失败不掩盖原始错误
      }
    }
    throw error
  }
}

/**
 * 生产用 I/O 工厂（可选，薄封装）。
 *
 * 全仓库**只有 `src/bridge/node-io.js` 直接接触 `node:fs` / `node:child_process`**，
 * 这里只是按 env 层的入口名做一次转出，避免出现第二个 fs 适配器而彼此漂移。
 * 动态 import 保证本模块顶层无副作用：单测 import 本文件时不会加载 fs。
 *
 * @returns {Promise<{fs: Record<string, Function>, run: Function, now: () => number, logger: {info: Function, warn: Function, debug: Function}, platform: string, arch: string, env: Record<string, string|undefined>}>}
 *   形如 `{ fs, run, now, logger, platform, arch, env }`，见 specs/04 §2。
 */
export async function createFsIo() {
  const { createNodeIo } = await import('../bridge/node-io.js')
  return createNodeIo()
}
