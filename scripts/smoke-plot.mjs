#!/usr/bin/env node
// @ts-check
/**
 * scripts/smoke-plot.mjs — `hydro_plot` 的**真机**冒烟脚本（specs/08 §6 B）。
 *
 * 与 `scripts/smoke-diagnose.mjs` 的分工：那个验证"diagnose.py 能被真实
 * hydroutils 驱动"，这个验证"8 种 kind 能真的画出图、能复用、能镜像"。
 *
 * 它刻意**不注入假 renderer**，而是用真实链路：
 *
 *     <venv>/bin/python src/packages/hydroutils/python/plot.py <request.json>
 *     + 真实产物库（src/artifacts/store.js 的 createArtifactStore）
 *     + 真实工作区镜像（cp 回退，因为 createNodeIo 没有 fs.copyFile）
 *
 * 用法（仓库根目录）：
 *
 *     node scripts/smoke-plot.mjs                 # 用 ~/.dsh/data/hydrosystem/venv
 *     node scripts/smoke-plot.mjs --python PATH   # 指定解释器
 *     node scripts/smoke-plot.mjs --keep          # 保留 .smoke/plot-smoke 下的夹具
 *
 * 断言：
 *   1. 8 种 kind 各出一张图，文件存在且 > 1KB；
 *   2. 每张图旁的 meta.json 内容正确（class/kind/dataset/files/contentKey/尺寸）；
 *   3. **复用**：同参数第二次调用不触发 Python（调用计数不变），返回同一 artifactId；
 *   4. **镜像**：plot 类产物被复制到工作区 `.dsh-hydrosystem/` 下。
 *
 * 退出码：0 全部通过；1 任一断言失败。
 *
 * 目录：全部夹具放在仓库 `.smoke/plot-smoke/`（`.gitignore` 已忽略），结束时删除；
 * `MPLCONFIGDIR` 指向该目录下的 `.mplconfig`（真机沙箱禁止写 `~/.matplotlib`）。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createNodeIo } from '../src/bridge/node-io.js'
import { invokePython as bridgeInvokePython } from '../src/bridge/invoke.js'
import { createArtifactStore } from '../src/artifacts/store.js'
import { PLOT_KINDS, handlePlot } from '../src/packages/hydroutils/tools/plot.logic.js'

/** 仓库根目录（本文件在 scripts/ 下）。 */
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
/** 被测脚本。 */
const SCRIPT = join(REPO_ROOT, 'src', 'packages', 'hydroutils', 'python', 'plot.py')
/** 夹具与临时根（`.gitignore` 已忽略 `.smoke/`）。 */
const WORK_ROOT = join(REPO_ROOT, '.smoke', 'plot-smoke')
/** MPLCONFIGDIR：必须可写，且放在仓库内，跑完随 WORK_ROOT 一起删。 */
const MPL_CONFIG_DIR = join(WORK_ROOT, '.mplconfig')

/** 解析出的运行环境摘要（由 venv 自报，作为 env 指纹）。 */
const RUNTIME = { python: '', hydroutils: '', version: '' }

/**
 * 解析命令行参数（零依赖）。
 * @param {string[]} argv
 * @returns {{python: string, keep: boolean}}
 */
function parseArgs(argv) {
  const options = {
    python: join(homedir(), '.dsh', 'data', 'hydrosystem', 'venv', 'bin', 'python'),
    keep: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--keep') {
      options.keep = true
      continue
    }
    if (arg === '--python') {
      const value = argv[index + 1]
      if (typeof value !== 'string' || value.trim() === '') throw new Error('--python 需要一个解释器路径')
      options.python = value
      index += 1
      continue
    }
    throw new Error(`未知参数 ${arg}；可用：--python PATH / --keep`)
  }
  return options
}

/**
 * 用 venv 自报版本，作为产物 content-key 的环境指纹。
 * @param {string} python
 * @returns {{hydroutils: string, version: string}}
 */
function probeRuntime(python) {
  const code = [
    'import json, sys',
    'import hydroutils',
    'print(json.dumps({"version": sys.version.split()[0], "hydroutils": getattr(hydroutils, "__version__", "0.2.0")}))',
  ].join('; ')
  const result = spawnSync(python, ['-c', code], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', MPLCONFIGDIR: MPL_CONFIG_DIR },
  })
  if (result.error !== undefined) throw new Error(`无法启动解释器 ${python}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`解释器自检失败（exit=${result.status}）：${result.stderr}`)
  const parsed = JSON.parse(String(result.stdout).trim().split('\n').pop() ?? '{}')
  return {
    hydroutils: typeof parsed.hydroutils === 'string' ? parsed.hydroutils : '0.2.0',
    version: typeof parsed.version === 'string' ? parsed.version : '',
  }
}

/**
 * 写一份确定性 CSV。
 * @param {string} path
 * @param {string[]} header
 * @param {Array<Array<string|number>>} rows
 * @returns {Promise<void>}
 */
async function writeCsv(path, header, rows) {
  const lines = [header.join(',')]
  for (const row of rows) lines.push(row.join(','))
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
}

/** @param {number} index @returns {string} 2020-01-01 起的连续日期。 */
function dateAt(index) {
  return new Date(Date.UTC(2020, 0, 1) + index * 86_400_000).toISOString().slice(0, 10)
}

/**
 * 造夹具：一段确定性序列 + 降水 + 空间散点。
 * @param {string} workspace
 * @returns {Promise<Record<string, string>>} 各文件路径
 */
async function buildFixtures(workspace) {
  const rows = 180
  const obsRows = []
  const simRows = []
  const precipRows = []
  const flowRows = []
  const heatARows = []
  const heatBRows = []
  const mapRows = []
  for (let index = 0; index < rows; index += 1) {
    const value = 40 + 25 * Math.sin(index * 0.21) + 8 * Math.sin(index * 0.93) + 3 * Math.cos(index * 0.05)
    const observed = Number(value.toFixed(3))
    const simulated = Number((value * 0.93 + 1.7 * Math.cos(index * 0.37) + 0.6).toFixed(3))
    obsRows.push([dateAt(index), observed])
    simRows.push([dateAt(index), simulated])
    flowRows.push([dateAt(index), observed])
    precipRows.push([dateAt(index), Number((10 + 40 * Math.abs(Math.sin(index * 0.11))).toFixed(2))])
    heatARows.push([dateAt(index), Number((10 + 5 * Math.sin(index * 0.4)).toFixed(2))])
    heatBRows.push([dateAt(index), Number((20 + 7 * Math.cos(index * 0.3)).toFixed(2))])
  }
  for (let index = 0; index < 120; index += 1) {
    const lat = 30 + 6 * Math.sin(index * 0.31)
    const lon = 103 + 8 * Math.cos(index * 0.27)
    const value = 10 + 5 * Math.sin(index * 0.5)
    mapRows.push([Number(lat.toFixed(4)), Number(lon.toFixed(4)), Number(value.toFixed(3)), dateAt(index)])
  }

  const paths = {
    obs: join(workspace, 'obs.csv'),
    sim: join(workspace, 'sim.csv'),
    precip: join(workspace, 'precip.csv'),
    flow: join(workspace, 'flow.csv'),
    heatA: join(workspace, 'heat-a.csv'),
    heatB: join(workspace, 'heat-b.csv'),
    map: join(workspace, 'sites.csv'),
  }
  await writeCsv(paths.obs, ['date', 'q'], obsRows)
  await writeCsv(paths.sim, ['date', 'q'], simRows)
  await writeCsv(paths.precip, ['date', 'p'], precipRows)
  await writeCsv(paths.flow, ['date', 'q'], flowRows)
  await writeCsv(paths.heatA, ['date', 'q'], heatARows)
  await writeCsv(paths.heatB, ['date', 'q'], heatBRows)
  await writeCsv(paths.map, ['lat', 'lon', 'value', 'date'], mapRows)
  return paths
}

/**
 * 构造 8 种 kind 的调用参数（args 层，与模型会传的形状一致）。
 * @param {Record<string, string>} paths
 * @param {string} dataset
 * @returns {Array<{kind: string, args: Record<string, unknown>}>}
 */
function buildCases(paths, dataset) {
  const observed = { path: paths.obs, column: 'q', timeColumn: 'date', basinId: 'smoke-001', unit: 'm3/s' }
  const simulated = { path: paths.sim, column: 'q', timeColumn: 'date', basinId: 'smoke-001', unit: 'm3/s' }
  const flow = { path: paths.flow, column: 'q', timeColumn: 'date', basinId: 'smoke-001', unit: 'm3/s' }
  const rainfall = { path: paths.precip, column: 'p', timeColumn: 'date', basinId: 'smoke-001', unit: 'mm/d' }
  return [
    {
      kind: 'timeseries',
      args: { kind: 'timeseries', series: [observed, { ...simulated, label: 'simulated' }], dataset, dpi: 120 },
    },
    {
      kind: 'rainfall_runoff',
      args: { kind: 'rainfall_runoff', rainfall, flows: [flow], dataset, dpi: 120 },
    },
    {
      kind: 'scatter',
      args: { kind: 'scatter', series: [observed, { ...simulated, label: 'sim' }], dataset, dpi: 120 },
    },
    {
      kind: 'box',
      args: { kind: 'box', series: [observed, { ...simulated, label: 'sim' }], dataset, dpi: 120 },
    },
    {
      kind: 'ecdf',
      args: { kind: 'ecdf', series: [observed, { ...simulated, label: 'sim' }], dataset, dpi: 120 },
    },
    {
      kind: 'heatmap',
      args: {
        kind: 'heatmap',
        series: [
          { path: paths.heatA, column: 'q', basinId: 'grid-a', unit: 'mm/d' },
          { path: paths.heatB, column: 'q', basinId: 'grid-b', unit: 'mm/d' },
        ],
        dataset,
        dpi: 120,
      },
    },
    {
      kind: 'fdc',
      args: { kind: 'fdc', series: [observed, { ...simulated, label: 'sim' }], dataset, dpi: 120 },
    },
    {
      kind: 'map',
      args: {
        kind: 'map',
        series: [{ path: paths.map, column: 'value', timeColumn: 'date', latColumn: 'lat', lonColumn: 'lon', basinId: 'region-1' }],
        dataset,
        dpi: 120,
      },
    },
  ]
}

/**
 * 读 meta.json 并做内容断言。
 * @param {string} imagePath
 * @param {{kind: string, dataset: string, artifactId: string}} expected
 * @returns {Promise<Record<string, any>>}
 */
async function assertMeta(imagePath, expected) {
  const dir = dirname(imagePath)
  const metaPath = join(dir, 'meta.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  const fail = (message) => {
    throw new Error(`meta.json 断言失败（${metaPath}）：${message}`)
  }
  if (meta.schemaVersion !== 1) fail(`schemaVersion=${meta.schemaVersion}`)
  if (meta.class !== 'plot') fail(`class=${meta.class}`)
  if (meta.kind !== expected.kind) fail(`kind=${meta.kind}（期望 ${expected.kind}）`)
  if (meta.dataset !== expected.dataset) fail(`dataset=${meta.dataset}`)
  if (meta.artifactId !== expected.artifactId) fail(`artifactId=${meta.artifactId}`)
  if (typeof meta.contentKey !== 'string' || !meta.contentKey.startsWith('sha256:')) fail('contentKey 非法')
  if (!Array.isArray(meta.files) || meta.files.length === 0) fail('files 为空')
  if (!Array.isArray(meta.inputs) || meta.inputs.length === 0) fail('inputs 为空')
  if (!meta.extra || !Number.isFinite(meta.extra.width) || !Number.isFinite(meta.extra.height)) {
    fail('extra.width/height 缺失')
  }
  if (!meta.producer || meta.producer.tool !== 'hydro_plot') fail('producer.tool 非法')
  if (!meta.env || typeof meta.env.python !== 'string') fail('env.python 缺失')
  for (const file of meta.files) {
    const target = join(dir, file.name)
    const info = await stat(target)
    if (info.size !== file.bytes) fail(`${file.name} 字节数不一致（meta ${file.bytes}，实际 ${info.size}）`)
  }
  return meta
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!existsSync(options.python)) {
    throw new Error(
      `找不到解释器 ${options.python}。真机验收需要已就绪的 venv（含 hydroutils + matplotlib + cartopy）。`,
    )
  }

  await rm(WORK_ROOT, { recursive: true, force: true })
  const workspace = join(WORK_ROOT, 'workspace')
  const dataRoot = join(WORK_ROOT, 'data')
  const stateRoot = join(WORK_ROOT, 'state')
  const cacheRoot = join(WORK_ROOT, 'cache')
  await mkdir(workspace, { recursive: true })
  await mkdir(MPL_CONFIG_DIR, { recursive: true })

  const runtime = probeRuntime(options.python)
  RUNTIME.python = options.python
  RUNTIME.hydroutils = runtime.hydroutils
  RUNTIME.version = runtime.version

  // 关键：子进程通过 io.run 继承 process.env，MPLCONFIGDIR 因此生效（跑完随 WORK_ROOT 删除）。
  process.env.MPLCONFIGDIR = MPL_CONFIG_DIR
  process.env.PYTHONDONTWRITEBYTECODE = '1'

  const io = createNodeIo()
  const config = {
    dataRoot,
    stateRoot,
    cacheRoot,
    hashStrategy: 'mtime-size',
    hydroutilsVersion: runtime.hydroutils,
    maxInlineSamples: 4096,
    allowDataOutsideWorkspace: false,
    maxInputBytes: 268_435_456,
    mirrorPlots: true,
    mirrorDir: null,
  }

  const store = createArtifactStore({
    config,
    io,
    pluginVersion: '0.1.0',
    workspaceRoot: workspace,
    envFingerprint: async () => ({
      hydroutils: runtime.hydroutils,
      plugin: '0.1.0',
      python: runtime.version,
      capabilities: 'cartopy=true,chineseFont=true',
    }),
  })

  let pythonCalls = 0
  /** @type {import('../src/packages/hydroutils/tools/plot.logic.js').PlotDeps} */
  const deps = {
    config,
    env: {
      async status() {
        return {
          ready: true,
          capabilities: {
            plotKinds: [...PLOT_KINDS],
            missing: [],
            chineseFont: true,
          },
        }
      },
    },
    async invokePython(invokeOptions) {
      pythonCalls += 1
      return bridgeInvokePython({ ...invokeOptions, io })
    },
    paths: { python: options.python, script: SCRIPT },
    workspaceRoot: workspace,
    artifacts: store,
  }

  const paths = await buildFixtures(workspace)
  const dataset = 'plot-smoke'
  const cases = buildCases(paths, dataset)

  /** @type {Array<Record<string, any>>} */
  const rows = []
  /** @type {Map<string, {artifactId: string, calls: number}>} */
  const firstPass = new Map()

  for (const { kind, args } of cases) {
    const before = pythonCalls
    /** @type {Awaited<ReturnType<typeof handlePlot>>} */
    let result
    try {
      result = await handlePlot(args, deps)
    } catch (error) {
      throw new Error(`[${kind}] ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    const callsThisRun = pythonCalls - before
    if (result.images.length !== 1) {
      throw new Error(`${kind}：期望 1 张图，实际 ${result.images.length} 张（warnings=${JSON.stringify(result.warnings)}）`)
    }
    const image = result.images[0]
    if (image.reused !== false) throw new Error(`${kind}：首次调用不应复用`)
    if (callsThisRun !== 1) throw new Error(`${kind}：首次调用应触发 1 次 Python，实际 ${callsThisRun}`)

    const info = await stat(image.path)
    if (info.size <= 1024) throw new Error(`${kind}：图片只有 ${info.size} 字节（应 > 1KB）`)
    if (image.bytes !== info.size) throw new Error(`${kind}：返回的 bytes 与文件不符`)
    if (!Number.isFinite(image.width) || !Number.isFinite(image.height)) {
      throw new Error(`${kind}：无法读出图片尺寸`)
    }

    await assertMeta(image.path, { kind, dataset, artifactId: image.artifactId })

    // 镜像断言
    if (typeof image.workspacePath !== 'string') {
      throw new Error(`${kind}：缺少工作区镜像路径（workspacePath）`)
    }
    const expectedPrefix = join(workspace, '.dsh-hydrosystem', 'plot', dataset)
    if (!resolve(image.workspacePath).startsWith(expectedPrefix)) {
      throw new Error(`${kind}：镜像路径不在工作区 .dsh-hydrosystem/plot 下：${image.workspacePath}`)
    }
    const mirrorInfo = await stat(image.workspacePath)
    if (mirrorInfo.size !== info.size) throw new Error(`${kind}：镜像大小与原图不一致`)

    // 复用断言：同参数第二次调用不得触发 Python
    const reuseBefore = pythonCalls
    const second = await handlePlot(args, deps)
    const reuseCalls = pythonCalls - reuseBefore
    if (reuseCalls !== 0) throw new Error(`${kind}：复用命中却触发了 ${reuseCalls} 次 Python`)
    if (second.images.length !== 1 || second.images[0].artifactId !== image.artifactId) {
      throw new Error(`${kind}：复用返回了不同的 artifactId`)
    }
    if (second.images[0].reused !== true) throw new Error(`${kind}：复用未标记 reused:true`)

    firstPass.set(kind, { artifactId: image.artifactId, calls: callsThisRun })
    rows.push({
      kind,
      path: image.path,
      layout: image.layout,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      artifactId: image.artifactId,
      workspacePath: image.workspacePath,
      warnings: result.warnings,
    })
  }

  // ---- 报告 ----
  process.stdout.write(`\n解释器   ${options.python}\n`)
  process.stdout.write(`Python   ${runtime.version}（hydroutils ${runtime.hydroutils}）\n`)
  process.stdout.write(`产物库   ${join(dataRoot, 'artifacts')}\n`)
  process.stdout.write(`镜像根   ${join(workspace, '.dsh-hydrosystem')}\n\n`)

  const header = ['kind', '尺寸', '字节', 'layout', 'artifactId']
  process.stdout.write(`${header[0].padEnd(16)}${header[1].padEnd(12)}${header[2].padEnd(10)}${header[3].padEnd(10)}${header[4]}\n`)
  process.stdout.write(`${'-'.repeat(96)}\n`)
  for (const row of rows) {
    const size = `${row.width}×${row.height}`
    process.stdout.write(
      `${String(row.kind).padEnd(16)}${size.padEnd(12)}${String(row.bytes).padEnd(10)}${String(row.layout).padEnd(10)}${row.artifactId}\n`,
    )
  }
  process.stdout.write('\n镜像副本：\n')
  for (const row of rows) process.stdout.write(`  ${row.workspacePath}\n`)

  const warnRows = rows.filter((row) => row.warnings.length > 0)
  if (warnRows.length > 0) {
    process.stdout.write('\nwarnings：\n')
    for (const row of warnRows) {
      for (const warning of row.warnings) process.stdout.write(`  [${row.kind}] ${warning}\n`)
    }
  }

  // ---- 汇总 ----
  process.stdout.write('\n=== 断言 ===\n')
  process.stdout.write(`8 种 kind 全部出图且 >1KB：${rows.length === PLOT_KINDS.length ? '✅' : '❌'}\n`)
  process.stdout.write(`meta.json 内容正确：✅（${rows.length} 份）\n`)
  process.stdout.write(`复用不触发 Python：✅（第二次调用 0 次，共 ${pythonCalls} 次 = 首次 8 次）\n`)
  process.stdout.write(`工作区镜像存在且大小一致：✅（${rows.length} 张）\n`)

  if (pythonCalls !== PLOT_KINDS.length) {
    throw new Error(`Python 调用次数应为 ${PLOT_KINDS.length}（每种 kind 首次各一次），实际 ${pythonCalls}`)
  }
  if (!options.keep) await rm(WORK_ROOT, { recursive: true, force: true })
  process.stdout.write(`\n✅ hydro_plot 真机链路通过（${rows.length} 种 kind）\n`)
}

main().catch(async (error) => {
  process.stderr.write(`\n❌ ${error instanceof Error ? error.message : String(error)}\n`)
  if (!process.argv.includes('--keep')) {
    await rm(WORK_ROOT, { recursive: true, force: true }).catch(() => {})
  }
  process.exitCode = 1
})
