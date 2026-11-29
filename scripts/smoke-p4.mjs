// @ts-check
/**
 * scripts/smoke-p4.mjs — P3-c/P3-d/P4 整体联调验收。
 *
 * 与单元测试的区别：**不造假 deps**。
 *   - 用真实的 `createNodeIo()` 与真实文件系统
 *   - 用真实的产物库 `createArtifactStore`
 *   - 用真实的 `registerHydroutils()` 装配（只把 ctx 换成一个最小假 ctx）
 *   - 用真实的生产 venv 跑 Python（含 hydroutils / matplotlib / cartopy）
 *
 * 覆盖：环境复用 → 数据体检 → 算指标 → 画图 → 单位换算 → 复用不重算 → 产物落库与镜像。
 *
 * 用法：node scripts/smoke-p4.mjs [rootDir]
 *   默认 rootDir = .smoke-p4（跑完可整体删除）
 */

import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { createNodeIo } from '../src/bridge/node-io.js'
import { normalizeConfig } from '../src/config.normalize.js'
import { ensureEnvironment } from '../src/env/provision.js'
import { registerHydroutils } from '../src/packages/hydroutils/index.js'

const root = resolve(process.argv[2] ?? '.smoke-p4')
const workspace = process.cwd()
const dataDir = join(root, 'data-in')

const config = normalizeConfig({
  dataRoot: join(root, 'data'),
  stateRoot: join(root, 'state'),
  cacheRoot: join(root, 'cache'),
  mirrorPlots: true,
  mirrorDir: join(workspace, '.dsh-hydrosystem'),
})

// 与生产接线保持一致：固定 matplotlib 字体缓存与字节码缓存目录，
// 否则每个 Python 子进程都会重建字体缓存（数十秒）并打印警告。
const io = createNodeIo({
  logger: { info() {}, debug() {}, warn: (m) => console.log('[warn]', m) },
  extraEnv: {
    MPLCONFIGDIR: join(root, 'cache', 'matplotlib'),
    PYTHONPYCACHEPREFIX: join(root, 'cache', 'pycache'),
  },
})

/** 收集注册出来的工具定义。 */
const tools = new Map()
const fakeCtx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
  get(name) {
    // 模拟 DSH 的可选服务：会话工作目录
    if (name === 'workingDirectory') {
      return { ensure: async () => workspace }
    }
    return undefined
  },
  effect(fn) {
    return fn()
  },
}

const line = (label, value) => console.log(`${label.padEnd(26)} ${value}`)

/** 造两个 CSV：观测与模拟。 */
function writeFixtures() {
  mkdirSync(dataDir, { recursive: true })
  const rows = 365
  const obs = ['date,flow']
  const sim = ['date,flow']
  for (let i = 0; i < rows; i += 1) {
    const date = new Date(Date.UTC(2018, 0, 1 + i)).toISOString().slice(0, 10)
    const base = 20 + 10 * Math.sin((2 * Math.PI * i) / 365) + 0.5 * Math.sin(i)
    obs.push(`${date},${base.toFixed(3)}`)
    sim.push(`${date},${(base * 1.05 + 0.3).toFixed(3)}`)
  }
  writeFileSync(join(dataDir, 'obs.csv'), obs.join('\n') + '\n', 'utf8')
  writeFileSync(join(dataDir, 'sim.csv'), sim.join('\n') + '\n', 'utf8')
}

async function main() {
  rmSync(root, { recursive: true, force: true })
  rmSync(join(workspace, '.dsh-hydrosystem'), { recursive: true, force: true })
  writeFixtures()

  console.log('\n=== 1. 环境 ===')
  const env = await ensureEnvironment({ config, io })
  line('ready', env.ready)
  line('python', env.python)
  line('venv 复用', env.changed?.reused === true ? '是' : '否（本次新建）')
  if (!env.ready) throw new Error('环境未就绪，后续无法验证')

  console.log('\n=== 2. 装配（真实 registerHydroutils）===')
  const disposers = registerHydroutils(fakeCtx, { config, io })
  line('注册工具', [...tools.keys()].join(', '))
  if (tools.size < 5) throw new Error(`应注册 5 个工具，实际 ${tools.size}`)
  line('disposer 数', disposers.length)

  /** 以模型调用的形状执行一个工具。 */
  const call = async (name, args) => {
    const definition = tools.get(name)
    if (!definition) throw new Error(`工具未注册：${name}`)
    return definition.execute(args, { agent: {}, signal: undefined })
  }

  console.log('\n=== 3. hydro_inspect ===')
  const inspected = await call('hydro_inspect', {
    input: { path: join(dataDir, 'obs.csv'), timeColumn: 'date' },
  })
  line('rows', inspected.rows)
  line('interval', inspected.interval)
  line('timeRange', `${inspected.timeRange?.start} ~ ${inspected.timeRange?.end}`)
  line('columns', inspected.columns.map((c) => `${c.name}:${c.type}`).join(' '))
  line('anomalies', JSON.stringify(inspected.anomalies ?? []))
  line('warnings', JSON.stringify(inspected.warnings ?? []))

  console.log('\n=== 4. hydro_diagnose ===')
  const diag = await call('hydro_diagnose', {
    observed: { path: join(dataDir, 'obs.csv'), column: 'flow', timeColumn: 'date', basinId: 'smoke-001', unit: 'mm/d' },
    simulated: { path: join(dataDir, 'sim.csv'), column: 'flow', timeColumn: 'date', basinId: 'smoke-001', unit: 'mm/day' },
    metrics: ['NSE', 'KGE', 'RMSE', 'Bias'],
    dataset: 'smoke-p4',
  })
  line('metrics', JSON.stringify(diag.metrics))
  line('nValid/nMissing/nDropped', `${diag.nValid}/${diag.nMissing}/${diag.nDropped}`)
  line('dataset 回显', diag.dataset ?? '(无)')

  console.log('\n=== 5. hydro_plot（process线）===')
  const plotArgs = {
    kind: 'timeseries',
    series: [
      { path: join(dataDir, 'obs.csv'), column: 'flow', timeColumn: 'date', basinId: 'smoke-001', label: 'obs', unit: 'mm/d' },
      { path: join(dataDir, 'sim.csv'), column: 'flow', timeColumn: 'date', basinId: 'smoke-001', label: 'sim', unit: 'mm/d' },
    ],
    title: 'Smoke runoff hydrograph',
    dataset: 'smoke-p4',
  }
  const plotted = await call('hydro_plot', plotArgs)
  const first = plotted.images?.[0]
  line('images', plotted.images?.length)
  line('figure', first ? `${first.path} (${first.width}x${first.height}, ${first.bytes}B)` : '(无)')
  line('artifactId', first?.artifactId)
  line('工作区镜像', first?.workspacePath ?? '(未镜像)')
  if (!first || !existsSync(first.path)) throw new Error('图未成功落盘')
  if (first.bytes < 1024) throw new Error(`图过小：${first.bytes}`)

  console.log('\n=== 6. 复用：同参数再画一次 ===')
  const plottedAgain = await call('hydro_plot', plotArgs)
  const second = plottedAgain.images?.[0]
  line('artifactId 相同', second?.artifactId === first?.artifactId ? '是' : '否')
  line('reused 标记', plottedAgain.reused === true ? '是' : plottedAgain.images?.[0]?.reused === true ? '是' : '(未标记)')

  console.log('\n=== 7. hydro_convert（mm/d → m^3/s，面积 1000 km^2）===')
  const converted = await call('hydro_convert', {
    input: { path: join(dataDir, 'obs.csv'), column: 'flow', timeColumn: 'date', basinId: 'smoke-001', unit: 'mm/d' },
    targetUnit: 'm^3/s',
    area: 1000,
    dataset: 'smoke-p4',
  })
  const conv = converted.converted?.[0]
  line('targetUnit', converted.targetUnit)
  line('factor', converted.factor)
  line('samples/min/max', `${conv?.samples} / ${conv?.min} / ${conv?.max}`)
  line('产物路径', conv?.path ?? '(仅内联)')

  console.log('\n=== 8. hydro_workspace list（产物库真实内容）===')
  const listed = await call('hydro_workspace', { action: 'list', limit: 50 })
  line('产物条数', listed.total)
  for (const item of listed.items ?? []) {
    line(`  ${item.class}/${item.kind}`, `${item.artifactId} (${item.bytes}B)`)
  }

  console.log('\n=== 9. 磁盘占用 ===')
  const artifactRoot = join(config.dataRoot, 'artifacts')
  line('artifacts 目录', existsSync(artifactRoot) ? `${readdirSync(artifactRoot).length} 个数据集` : '(空)')
  const mirrorRoot = join(workspace, '.dsh-hydrosystem')
  line('镜像目录', existsSync(mirrorRoot) ? '存在' : '(无)')
  if (existsSync(mirrorRoot)) {
    const pngs = []
    const walk = (dir) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) walk(full)
        else if (entry.endsWith('.png')) pngs.push(full)
      }
    }
    walk(mirrorRoot)
    line('镜像 PNG 数', pngs.length)
  }

  console.log('\nRESULT=OK')
}

main()
  .catch((error) => {
    console.error('\nRESULT=FAIL', error?.code ?? '', error?.message ?? String(error))
    if (error?.details) console.error('details=', JSON.stringify(error.details).slice(0, 500))
    process.exitCode = 1
  })
  .finally(() => {
    // 保留产物供人工检查；清理请手动 rm -rf .smoke-p4
    console.log(`\n(root 保留在 ${root}，如需清理：rm -rf ${root} ${join(workspace, '.dsh-hydrosystem')})`)
  })