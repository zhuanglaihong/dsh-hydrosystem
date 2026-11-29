// @ts-check
/**
 * scripts/check-upstream-deps.mjs — 手动校验「上游运行时依赖」与我们的显式清单是否漂移。
 *
 * 背景（specs/04 §3.2 步骤 5a/5b）：为了省掉约 190 MB 的文档工具，安装时用
 * `pip install --no-deps hydroutils==<ver>` + 一份**显式**运行时依赖清单
 * （`SLIM_DEPENDENCIES`）。这份清单是手写的，上游若新增运行时依赖，我们不会
 * 自动跟上——那会表现为「环境装好了但某个能力莫名缺失」。
 *
 * 本脚本把这个漂移显式化：
 *   1. 在**已装好的 venv** 里读 `importlib.metadata.requires('hydroutils')`；
 *   2. 只取**基础依赖**（忽略 `extra == '...'` 这类可选组，如 docs/test）；
 *   3. 与 `SLIM_DEPENDENCIES` 按 PEP 503 归一后比对；
 *   4. 打印「上游新增但清单缺失」的项，退出码 1 表示有漂移。
 *
 * 刻意**不**进 `package.json.files`、不参与 CI：它需要网络装好的真实环境。
 *
 * 用法：
 *   node scripts/check-upstream-deps.mjs
 *   node scripts/check-upstream-deps.mjs --python /path/to/venv/bin/python
 *   node scripts/check-upstream-deps.mjs --package macholib   # 自检解析逻辑用
 *   HYDRO_VENV_PYTHON=/path/to/python node scripts/check-upstream-deps.mjs
 *
 * 退出码：0 无漂移 / 1 有漂移 / 2 环境不可用（找不到解释器或目标包未安装）。
 *
 * @module dsh-hydrosystem/scripts/check-upstream-deps
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { SLIM_DEPENDENCIES } from '../src/env/provision.js'
import { resolveDshHome } from '../src/config.normalize.js'

const run = promisify(execFile)

/**
 * 读取 `importlib.metadata.requires()` 的 Python 片段（包名由 argv 传入）。
 *
 * 只输出一行 JSON（stdout），所有异常走非零退出，避免把 pip 噪音混进解析。
 * @type {string}
 */
const PROBE_PYTHON = [
  'import json, sys',
  'import importlib.metadata as md',
  'name = sys.argv[1]',
  'try:',
  '    version = md.version(name)',
  '    requires = md.requires(name) or []',
  'except Exception as exc:',
  '    print(json.dumps({"error": str(exc)}, ensure_ascii=False))',
  '    sys.exit(2)',
  'print(json.dumps({"version": version, "requires": requires}, ensure_ascii=False))',
].join('\n')

/**
 * 解析命令行参数。
 * @param {string[]} argv
 * @returns {{python: string|null, packageName: string, help: boolean}}
 */
function parseArgs(argv) {
  /** @type {string|null} */
  let python = process.env.HYDRO_VENV_PYTHON ?? null
  let packageName = 'hydroutils'
  let help = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--python') {
      const next = argv[i + 1]
      if (typeof next === 'string' && next.trim() !== '') {
        python = next.trim()
        i += 1
      }
      continue
    }
    if (arg.startsWith('--python=')) {
      const value = arg.slice('--python='.length).trim()
      if (value !== '') python = value
      continue
    }
    if (arg === '--package') {
      const next = argv[i + 1]
      if (typeof next === 'string' && next.trim() !== '') {
        packageName = next.trim()
        i += 1
      }
      continue
    }
    if (arg.startsWith('--package=')) {
      const value = arg.slice('--package='.length).trim()
      if (value !== '') packageName = value
    }
  }
  return { python, packageName, help }
}

/**
 * 默认解释器：插件自有 venv（`$DSH_HOME/data/hydrosystem/venv`），不存在再退回 PATH。
 * @returns {string} 候选解释器路径或命令名。
 */
function defaultPython() {
  const venv = join(resolveDshHome(process.env), 'data', 'hydrosystem', 'venv')
  const candidates = process.platform === 'win32'
    ? [join(venv, 'Scripts', 'python.exe'), 'python']
    : [join(venv, 'bin', 'python'), 'python3']
  for (const candidate of candidates) {
    if (candidate === 'python' || candidate === 'python3') return candidate
    if (existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

/**
 * PEP 503 归一：小写、`[-_.]+` → `-`。
 * @param {string} name
 * @returns {string}
 */
function normalizeName(name) {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-')
}

/**
 * 把一条 requirement 拆成 `{name, marker}`。
 *
 * 形如 `cartopy>=0.22; extra == "docs"`、`numpy`、`HydroErr (>=1.0)`。
 * @param {string} requirement
 * @returns {{name: string, marker: string}|null}
 */
function parseRequirement(requirement) {
  if (typeof requirement !== 'string' || requirement.trim() === '') return null
  const [specPart, ...markerParts] = requirement.split(';')
  const spec = specPart.trim()
  // 取开头的包名：允许 extras 标记 `[a,b]` 与版本约束 `(>=1.0)` / `>=1.0`
  const matched = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)
  if (matched === null) return null
  return { name: normalizeName(matched[1]), marker: markerParts.join(';').trim() }
}

/**
 * 判断 marker 是否只是「某个 extra 专属」的依赖（如 docs / test / dev）。
 * @param {string} marker
 * @returns {boolean}
 */
function isExtraOnly(marker) {
  return /(^|[\s(])extra\s*==/.test(marker)
}

/**
 * 主流程。
 * @returns {Promise<number>} 退出码。
 */
async function main() {
  const { python, packageName, help } = parseArgs(process.argv.slice(2))
  if (help) {
    console.log('用法：node scripts/check-upstream-deps.mjs [--python <解释器>] [--package <包名>]')
    console.log('  --python  默认取插件自有 venv（$DSH_HOME/data/hydrosystem/venv），否则 PATH 上的 python3。')
    console.log('  --package 默认 hydroutils；仅用于自检解析逻辑。')
    console.log('环境变量：HYDRO_VENV_PYTHON 覆盖默认解释器。')
    return 0
  }

  const interpreter = python ?? defaultPython()
  /** @type {{version: string, requires: string[]}|null} */
  let payload = null
  try {
    const { stdout } = await run(interpreter, ['-c', PROBE_PYTHON, packageName], { timeout: 60_000 })
    payload = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? '')
  } catch (error) {
    const stderr = typeof /** @type {any} */ (error)?.stderr === 'string' ? /** @type {any} */ (error).stderr.trim() : ''
    const detail = stderr !== '' ? stderr.split(/\r?\n/).at(-1) : (error instanceof Error ? error.message.split('\n')[0] : String(error))
    console.error(`[FAIL] 无法读取 ${packageName} 的依赖：${interpreter}`)
    console.error(`       ${detail}`)
    console.error(`       请确认解释器可用，且该环境里已安装 ${packageName}（先跑一次 ensure）。`)
    return 2
  }

  if (payload === null || typeof payload !== 'object' || 'error' in payload) {
    const message = payload !== null && typeof payload === 'object' && 'error' in payload
      ? String(/** @type {any} */ (payload).error)
      : '返回内容不是合法 JSON'
    console.error(`[FAIL] 读取 hydroutils 元数据失败：${message}`)
    return 2
  }

  const upstream = Array.isArray(payload.requires) ? payload.requires : []
  /** @type {string[]} */
  const baseNames = []
  /** @type {string[]} */
  const extraOnlyNames = []
  for (const requirement of upstream) {
    const parsed = parseRequirement(requirement)
    if (parsed === null) continue
    if (isExtraOnly(parsed.marker)) {
      extraOnlyNames.push(parsed.name)
      continue
    }
    if (!baseNames.includes(parsed.name)) baseNames.push(parsed.name)
  }

  const ours = new Set(SLIM_DEPENDENCIES.map(normalizeName))
  const upstreamSet = new Set(baseNames)
  const missing = baseNames.filter((name) => !ours.has(name)).sort()
  const extra = [...ours].filter((name) => !upstreamSet.has(name)).sort()

  console.log(`解释器        = ${interpreter}`)
  console.log(`目标包        = ${packageName} ${payload.version}`)
  console.log(`上游基础依赖  = ${baseNames.length} 项：${baseNames.join(', ')}`)
  console.log(`显式清单      = ${SLIM_DEPENDENCIES.length} 项`)
  if (extraOnlyNames.length > 0) {
    console.log(`上游可选依赖  = ${extraOnlyNames.length} 项（extra 专属，忽略）：${[...new Set(extraOnlyNames)].sort().join(', ')}`)
  }

  if (missing.length > 0) {
    console.error('')
    console.error(`[DRIFT] 上游新增但清单缺失（${missing.length}）：${missing.join(', ')}`)
    console.error('        请把它们加进 src/env/provision.js 的 SLIM_DEPENDENCIES，')
    console.error('        否则 --no-deps 安装会缺这些运行时依赖。')
  }
  if (extra.length > 0) {
    console.log('')
    console.log(`[INFO] 清单里有、上游未声明（${extra.length}）：${extra.join(', ')}`)
    console.log('       可能是我们额外需要的（如 pytz），确认无误即可忽略。')
  }

  if (missing.length > 0) return 1
  console.log('')
  console.log('[OK] 无漂移：显式清单覆盖了上游全部基础运行时依赖。')
  return 0
}

process.exitCode = await main()