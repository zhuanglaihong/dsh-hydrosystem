// @ts-check
/**
 * test/robustness-p4/helpers.mjs — P4 健壮性测试的公共夹具（不是测试文件）。
 *
 * 设计口径
 * ========
 * - **真实 I/O**：产物库测试全部走 `createNodeIo()` + 真实磁盘，而不是内存假 fs。
 *   内存假 fs 会顺手 `mkdirp(parentOf(target))`，把"真实 fs 不会替你建目录"这类
 *   缺陷掩盖掉（TC-P4-04 就是这么被掩盖的）。需要故障注入时用
 *   {@link withFaults} 包装真实 io，只改一个方法，其余照旧走磁盘。
 * - **真实 Python**：`python/*.py` 用 `runScript()` 起真子进程（stdout 一行信封）；
 *   `MPLCONFIGDIR` / `PYTHONPYCACHEPREFIX` 一律指到 `test/robustness-p4/.tmp/` 下，
 *   跑完由各测试文件的 `after()` 整棵删除。
 * - 零 npm 依赖：只用 `node:test` + node 内置 + 仓库内模块。
 *
 * @module test/robustness-p4/helpers
 */

import { spawnSync } from 'node:child_process'
import { mkdir, rmdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createArtifactStore } from '../../src/artifacts/store.js'
import { invokePython as bridgeInvoke } from '../../src/bridge/invoke.js'
import { createNodeIo } from '../../src/bridge/node-io.js'

/* ------------------------------------------------------------------ *
 * 路径与解释器
 * ------------------------------------------------------------------ */

export const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')
export const TMP_ROOT = join(HERE, '.tmp')

/**
 * 每个测试**进程**独占的子目录。
 *
 * `node --test test/` 会并行跑多个测试文件（一个文件一个子进程）。如果所有文件
 * 共用 `<.tmp>/requests` 与 `<.tmp>/pycache`，请求文件名（request-1.json）会互撞、
 * matplotlib 字体缓存也会互相踩。因此按 pid 分桶，各自清理各自的桶。
 */
export const PROC_ROOT = join(TMP_ROOT, `p${process.pid}`)
export const PY_CACHE = join(PROC_ROOT, 'pycache')
export const MPL_DIR = join(PROC_ROOT, 'mpl')
export const SCRIPT_DIR = join(REPO_ROOT, 'src', 'packages', 'hydroutils', 'python')

/** 系统 python3（3.9.6 —— 只能跑纯标准库场景）。 */
export const SYSTEM_PYTHON = process.env.P4_PYTHON || 'python3'

/** 生产 venv（已装 hydroutils + matplotlib；真实渲染/换算用它）。 */
export const VENV_PYTHON = process.env.P4_VENV_PYTHON
  || join(process.env.HOME || '', '.dsh', 'data', 'hydrosystem', 'venv', 'bin', 'python')

/**
 * 该解释器是否可用（不可用则该批用例 skip，而不是假装通过）。
 * @param {string} python
 * @returns {boolean}
 */
export function pythonWorks(python) {
  if (typeof python !== 'string' || python === '') return false
  return spawnSync(python, ['--version'], { encoding: 'utf8' }).status === 0
}

export const SYSTEM_PYTHON_OK = pythonWorks(SYSTEM_PYTHON)
export const VENV_PYTHON_OK = pythonWorks(VENV_PYTHON)

/* ------------------------------------------------------------------ *
 * 临时目录
 * ------------------------------------------------------------------ */

/** 建好 Python 缓存目录（matplotlib 字体缓存、__pycache__ 都落在这里）。 */
export async function prepareTmp() {
  await mkdir(PY_CACHE, { recursive: true })
  await mkdir(MPL_DIR, { recursive: true })
}

/** 删掉本进程的临时目录；`.tmp` 空了就顺手删掉（不碰别的进程的桶）。 */
export async function cleanupTmp() {
  await rm(PROC_ROOT, { recursive: true, force: true })
  await rmdir(TMP_ROOT).catch(() => {})
}

/**
 * 建一个用例专属目录（用例之间不共享文件）。
 * @param {string} name
 * @returns {Promise<string>}
 */
export async function freshDir(name) {
  const dir = join(PROC_ROOT, name)
  await mkdir(dir, { recursive: true })
  return dir
}

/**
 * 写一个文本夹具。
 * @param {string} dir
 * @param {string} name
 * @param {string} text
 * @returns {Promise<string>} 绝对路径
 */
export async function writeText(dir, name, text) {
  const path = join(dir, name)
  await writeFile(path, text, 'utf8')
  return path
}

/**
 * 子进程环境：Python 缓存与 matplotlib 配置目录都必须在仓库内。
 * @param {Record<string, string|undefined>} [extra]
 * @returns {NodeJS.ProcessEnv}
 */
export function pythonEnv(extra = {}) {
  return {
    ...process.env,
    MPLCONFIGDIR: MPL_DIR,
    PYTHONPYCACHEPREFIX: PY_CACHE,
    PYTHONDONTWRITEBYTECODE: '1',
    // Windows 上子进程 stdout 走 locale 编码（cp1252/cp936），信封里的中文会
    // UnicodeEncodeError；生产桥接层本来就会设这两项，测试助手必须保持一致。
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    ...extra,
  }
}

/* ------------------------------------------------------------------ *
 * 真脚本调用
 * ------------------------------------------------------------------ */

let requestSeq = 0

/**
 * 跑一次真实 Python 脚本（`python/*.py`），返回一行信封 JSON。
 *
 * @param {string} script - `src/packages/hydroutils/python` 下的脚本名。
 * @param {Record<string, any>} request - 请求体（`params` / `artifactDir` 由调用方给）。
 * @param {object} [options]
 * @param {string} [options.python] - 解释器（默认系统 python3）。
 * @param {Record<string, string|undefined>} [options.env] - 追加环境变量。
 * @param {string} [options.workDir] - 请求文件所在目录。
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{code: number, envelope: any, stdout: string, stderr: string, stdoutBytes: number}>}
 */
export async function runScript(script, request, {
  python = SYSTEM_PYTHON,
  env = {},
  workDir,
  timeoutMs = 300_000,
} = {}) {
  const base = workDir ?? await freshDir('requests')
  requestSeq += 1
  const requestPath = join(base, `request-${requestSeq}.json`)
  await writeFile(requestPath, JSON.stringify({ schemaVersion: 1, ...request }, null, 2), 'utf8')

  const scriptPath = isAbsolute(script) ? script : join(SCRIPT_DIR, script)
  const proc = spawnSync(python, ['-B', scriptPath, requestPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: pythonEnv(env),
  })

  const stdout = proc.stdout ?? ''
  const lines = stdout.trim().split('\n')
  let envelope = null
  if (lines.length === 1 && lines[0] !== '') {
    try {
      envelope = JSON.parse(lines[0])
    } catch {
      envelope = null
    }
  }
  return {
    code: proc.status ?? -1,
    envelope,
    stdout,
    stderr: proc.stderr ?? '',
    stdoutBytes: Buffer.byteLength(stdout, 'utf8'),
  }
}

/**
 * 经生产桥接层（`bridge/invoke`）调一次脚本。
 *
 * 与 {@link runScript} 的差别：这里走 `createNodeIo().run()`，因此会经历生产的
 * **stdout 上限**（8 MiB）与信封解析路径 —— TC-P4-15d 的缺陷就出在这里。
 *
 * @param {string} script
 * @param {Record<string, any>} params
 * @param {string} artifactDir
 * @param {object} [options]
 * @param {string} [options.python]
 * @param {any} [options.io]
 * @returns {Promise<{ok?: boolean, data?: any, artifacts?: any[], warnings?: string[],
 *   error?: string, message?: string, details?: any}>}
 */
export async function invokeScript(script, params, artifactDir, {
  python = SYSTEM_PYTHON,
  io = createNodeIo(),
  timeoutMs,
} = {}) {
  try {
    const result = await bridgeInvoke({
      python,
      script: join(SCRIPT_DIR, script),
      operation: 'robustness',
      params,
      artifactDir,
      io,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
    return {
      ok: result.ok,
      data: result.data,
      artifacts: result.artifacts,
      warnings: result.warnings,
    }
  } catch (error) {
    return {
      error: error?.code ?? error?.name ?? 'UNKNOWN',
      message: error?.message ?? String(error),
      details: error?.details,
    }
  }
}

/* ------------------------------------------------------------------ *
 * 断言小工具
 * ------------------------------------------------------------------ */

/**
 * 断言成功信封（退出码 0）。
 * @param {{code: number, envelope: any}} result
 * @returns {any} `data`
 */
export function expectOk(result) {
  if (result.envelope?.ok !== true) {
    throw new Error(
      `期望成功信封，实际退出码 ${result.code}：${JSON.stringify(result.envelope)?.slice(0, 800)}`
      + `\nstderr: ${result.stderr.slice(-800)}`,
    )
  }
  if (result.code !== 0) throw new Error(`成功信封的退出码必须是 0，实际 ${result.code}`)
  return result.envelope.data
}

/**
 * 断言失败信封的 code（退出码按 HydroError 规则：输入类 2，其余 1）。
 * @param {{code: number, envelope: any}} result
 * @param {string} expectedCode
 * @returns {any} `error`
 */
export function expectFailure(result, expectedCode) {
  const envelope = result.envelope
  if (envelope?.ok !== false) {
    throw new Error(
      `期望 ${expectedCode} 失败信封，实际：${JSON.stringify(envelope)?.slice(0, 800)}`,
    )
  }
  const error = envelope.error
  if (error.code !== expectedCode) {
    throw new Error(`期望 ${expectedCode}，实际 ${error.code}：${error.message}`)
  }
  const expectedExit = error.code === 'INVALID_INPUT'
    || error.code === 'DATA_PARSING_FAILED'
    || error.code === 'UNIT_MISMATCH'
    ? 2
    : 1
  if (result.code !== expectedExit) {
    throw new Error(`${expectedCode} 的退出码必须是 ${expectedExit}，实际 ${result.code}`)
  }
  return error
}

/* ------------------------------------------------------------------ *
 * 产物库夹具（真实磁盘）
 * ------------------------------------------------------------------ */

/**
 * 建一套独立的产物库（data/state/cache/workspace 四个根 + 真实 node io）。
 *
 * @param {string} name - 用例专属目录名。
 * @param {object} [options]
 * @param {Record<string, any>} [options.config] - 覆盖配置项。
 * @returns {Promise<{
 *   io: any, config: any, dataRoot: string, stateRoot: string, cacheRoot: string,
 *   workspace: string, store: any, env: any,
 * }>}
 */
export async function makeArtifactEnv(name, { config: overrides = {} } = {}) {
  const base = await freshDir(name)
  const dataRoot = join(base, 'data')
  const stateRoot = join(base, 'state')
  const cacheRoot = join(base, 'cache')
  const workspace = join(base, 'ws')
  for (const dir of [dataRoot, stateRoot, cacheRoot, workspace]) await mkdir(dir, { recursive: true })

  const config = {
    dataRoot,
    stateRoot,
    cacheRoot,
    hashStrategy: 'mtime-size',
    hydroutilsVersion: '0.2.0',
    mirrorPlots: true,
    ...overrides,
  }
  const env = { hydroutils: '0.2.0', plugin: '0.1.0', python: '3.12.12' }
  const io = createNodeIo()
  const store = createArtifactStore({
    config,
    io,
    pluginVersion: '0.1.0',
    envFingerprint: async () => env,
    workspaceRoot: workspace,
  })
  return { io, config, dataRoot, stateRoot, cacheRoot, workspace, store, env }
}

/**
 * 用真实 fs 包一层故障注入：只替换指定方法，其余照旧打到磁盘。
 *
 * `overrides` 的每个函数签名是 `(original, ...args) => result`：拿到"原方法"，
 * 可以决定抛错、改写参数或直接放行。这样 EXDEV / EACCES 只在指定路径上发生，
 * 不会破坏别的 I/O（writeMeta 的 tmp→rename 仍要正常工作）。
 *
 * @param {any} io
 * @param {{
 *   rename?: (original: Function, from: string, to: string) => Promise<void>,
 *   mkdir?: (original: Function, path: string) => Promise<void>,
 *   copyFile?: (original: Function, from: string, to: string) => Promise<void>,
 *   readdir?: (original: Function, path: string) => Promise<string[]>,
 *   stat?: (original: Function, path: string) => Promise<any>,
 * }} overrides
 * @returns {any}
 */
export function withFaults(io, overrides) {
  /** @type {Record<string, any>} */
  const fs = { ...io.fs }
  for (const [name, wrap] of Object.entries(overrides)) {
    if (typeof wrap !== 'function') continue
    const original = io.fs[name]
    if (typeof original !== 'function') continue
    fs[name] = (...args) => wrap(original.bind(io.fs), ...args)
  }
  return { ...io, fs }
}

/**
 * 构造一个带 errno code 的 Error（模拟 EXDEV / EACCES / ENOENT）。
 * @param {string} code
 * @param {string} [message]
 * @returns {Error & { code: string }}
 */
export function errnoError(code, message = `${code}: simulated`) {
  /** @type {any} */
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 提交一份 plot 产物（真实 staging + 真实 rename）。
 *
 * @param {any} store
 * @param {object} input
 * @param {string} input.payload - 写进 `figure.png` 的文本。
 * @param {Record<string, any>} input.params - 参与 content-key 的参数。
 * @param {Array<Record<string, any>>} input.inputs - DataSpec 数组。
 * @param {string} [input.dataset]
 * @param {string[]} [input.basins]
 * @param {boolean} [input.force]
 * @returns {Promise<any>} commit 返回的 meta
 */
export async function commitPlot(store, {
  payload,
  params,
  inputs,
  dataset = 'demo',
  basins = ['001'],
  force = false,
}) {
  const staging = await store.newStaging()
  await writeFile(join(staging.dir, 'figure.png'), payload, 'utf8')
  return store.commit({
    stagingDir: staging.dir,
    class: 'plot',
    kind: 'timeseries',
    dataset,
    basins,
    params,
    inputs,
    payloads: [{ name: 'figure.png', bytes: Buffer.byteLength(payload, 'utf8') }],
    force,
  })
}

/* ------------------------------------------------------------------ *
 * hydro_plot 的假 deps（只验证 JS 编排，不画图）
 * ------------------------------------------------------------------ */

/** 最小合法 PNG 头（宽高可解析；JS 侧不解析，但保持真实形状）。 */
export const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x02, 0x80, 0x00, 0x00, 0x01, 0xe0,
  0x08, 0x02, 0x00, 0x00, 0x00,
])

/**
 * 造一个"写了图"的假 `invokePython`：把 TINY_PNG 写进 `artifactDir` 并回信封。
 *
 * @param {{ width?: number, height?: number, layout?: string }} [options]
 * @returns {(options: any) => Promise<any>}
 */
export function fakePlotInvoke({ width = 640, height = 480, layout } = {}) {
  return async (options) => {
    const name = 'figure.png'
    const path = join(options.artifactDir, name)
    await writeFile(path, TINY_PNG)
    return {
      ok: true,
      data: {
        layout: layout ?? options.params.layout,
        images: [{ name, path, width, height, bytes: TINY_PNG.length, kind: 'image' }],
      },
      artifacts: [{ name, path, kind: 'image', bytes: TINY_PNG.length }],
      warnings: [],
    }
  }
}

/**
 * `handlePlot` 的假 deps：环境就绪 + 产物库真实 + Python 用假实现。
 *
 * @param {object} input
 * @param {Record<string, any>} input.config
 * @param {any} input.artifacts
 * @param {string} input.workspaceRoot
 * @param {(options: any) => Promise<any>} [input.invokePython]
 * @param {boolean} [input.chineseFont]
 * @returns {any}
 */
export function plotDeps({
  config,
  artifacts,
  workspaceRoot,
  invokePython = fakePlotInvoke(),
  chineseFont = true,
}) {
  return {
    config,
    env: {
      status: async () => ({
        ready: true,
        capabilities: {
          plotKinds: ['timeseries', 'rainfall_runoff', 'scatter', 'box', 'ecdf', 'heatmap', 'fdc', 'map'],
          chineseFont,
          missing: [],
        },
      }),
    },
    invokePython,
    paths: { python: '/fake/venv/bin/python', script: '/fake/plot.py' },
    workspaceRoot,
    artifacts,
  }
}