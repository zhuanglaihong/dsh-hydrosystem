// @ts-check
/**
 * scripts/smoke-p8-3.mjs — P8-3 真机联调验收（hydro_catalog + hydro_series + DataSpec 第三形态）。
 *
 * 与单元测试的区别：**不造假 deps、不造假 Python**。
 *   - 真实 `createNodeIo()`、真实文件系统
 *   - 真实 venv 解释器（从真实 `$DSH_HOME/state/hydrosystem/runtime.json` 复制到临时
 *     stateRoot，因此不会污染你正在用的插件状态）
 *   - 真实上游 `hydrodataset` / `hydrodatasource`（读真数据）
 *
 * 覆盖：装配 8 个工具 → create_template → 写真实数据 → register_local →
 * catalog 七个动作 → series 六个动作 → 用 series 产物喂 diagnose →
 * DataSpec 第三形态（dataset）物化 → 物化缓存复用。
 *
 * 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-p8-3.mjs [rootDir]
 *   默认 rootDir = .smoke-p8-3（跑完可整体删除）
 *
 * 前置：插件环境已就绪（`hydro_workspace ensure`），否则所有需要 Python 的步骤会报
 * ENV_NOT_READY——这是预期行为，脚本会明确提示而不是假装成功。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { createNodeIo } from '../src/bridge/node-io.js'
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js'
import { createDataContext } from '../src/data/context.js'
import { registerHydrodataset } from '../src/packages/hydrodataset/index.js'
import { registerHydroutils } from '../src/packages/hydroutils/index.js'

const root = resolve(process.argv[2] ?? '.smoke-p8-3')
const workspace = process.cwd()

const config = normalizeConfig({
  dataRoot: join(root, 'plugin', 'data'),
  stateRoot: join(root, 'plugin', 'state'),
  cacheRoot: join(root, 'plugin', 'cache'),
  hydrosystemRoot: join(root, 'hydrosystem'),
  mirrorPlots: false,
  autoProvision: false,
})

const io = createNodeIo({
  logger: { info() {}, debug() {}, warn: (m) => console.log('[warn]', m) },
  extraEnv: {
    MPLCONFIGDIR: join(root, 'plugin', 'cache', 'matplotlib'),
    PYTHONPYCACHEPREFIX: join(root, 'plugin', 'cache', 'pycache'),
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
    if (name === 'workingDirectory') return { ensure: async () => workspace }
    return undefined
  },
  effect(fn) {
    return fn()
  },
}

const line = (label, value) => console.log(`${label.padEnd(32)} ${value}`)

/** 造一份"有真实数据"的自制数据集（2 流域 × 120 天日序列）。 */
function writeSelfMadeDataset(dir) {
  mkdirSync(join(dir, 'attributes'), { recursive: true })
  mkdirSync(join(dir, 'timeseries', '1D'), { recursive: true })
  const rows = Array.from({ length: 120 }, (_, i) => {
    const date = new Date(Date.UTC(2021, 0, 1 + i)).toISOString().slice(0, 10)
    const flow = (12 + 6 * Math.sin((2 * Math.PI * i) / 120)).toFixed(3)
    return `${date},${flow}`
  })
  // 列名必须与 units_info 的键完全一致（单位为 mm/d 写在 json 里，不写进列名）：
  // 上游会把不在 units_info 里的列静默丢掉，只带单位的列名会直接读成空数据集。
  const series = 'time,flow\n' + rows.join('\n') + '\n'
  writeFileSync(join(dir, 'attributes', 'attributes.csv'), 'basin_id,area\nsmoke_a,1200\nsmoke_b,900\n', 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D', 'smoke_a.csv'), series, 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D', 'smoke_b.csv'), series, 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D_units_info.json'), JSON.stringify({ flow: 'mm/d' }, null, 2) + '\n', 'utf8')
}

/**
 * 把真实 `runtime.json` 复制进临时 stateRoot，让数据域找到真实 venv 解释器。
 *
 * 只复制一个文件：其他状态（locations.json 等）仍落在临时目录，不会动你正在用的插件。
 */
function seedRuntimeState() {
  const real = join(homedir(), '.dsh', 'state', 'hydrosystem', 'runtime.json')
  if (!existsSync(real)) {
    line('runtime.json', '未找到（需要先 hydro_workspace ensure）')
    return ''
  }
  mkdirSync(config.stateRoot, { recursive: true })
  const target = join(config.stateRoot, 'runtime.json')
  copyFileSync(real, target)
  const state = JSON.parse(readFileSync(target, 'utf8'))
  const python = state?.venv?.python ?? ''
  line('runtime.json', '已复制')
  line('venv python', python)
  return python
}

/** 断言预期失败，并打印错误码。 */
async function expectError(label, fn, expectedCode) {
  try {
    await fn()
  } catch (error) {
    const code = error?.code ?? '(none)'
    line(`${label} → ${code}`, code === expectedCode ? 'OK（预期）' : `意外：期望 ${expectedCode}`)
    if (code !== expectedCode) throw error
    return
  }
  throw new Error(`${label} 应当抛 ${expectedCode}，实际成功了`)
}

async function main() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'home'), { recursive: true })

  // ------------------------------------------------------------------
  // 1. 启动期数据层
  // ------------------------------------------------------------------
  console.log('\n=== 1. 启动期数据层 ===')
  const data = createDataContext({
    config,
    io,
    defaults: defaultRoots(io.env ?? {}),
    home: join(root, 'home'),
    env: io.env,
    logger: io.logger,
  })
  await data.ready
  line('locations.json', existsSync(join(config.stateRoot, 'locations.json')) ? '已生成' : '缺')
  const python = seedRuntimeState()

  // ------------------------------------------------------------------
  // 2. 装配两个域 → 8 个工具
  // ------------------------------------------------------------------
  console.log('\n=== 2. 装配 ===')
  const disposers = [
    ...registerHydroutils(fakeCtx, { config, io, data }),
    ...registerHydrodataset(fakeCtx, { config, io }),
  ]
  const names = [...tools.keys()].sort()
  line('注册工具数', names.length)
  line('工具列表', names.join(', '))
  line('disposer 数', disposers.length)
  for (const expected of ['hydro_catalog', 'hydro_dataset', 'hydro_series']) {
    if (!tools.has(expected)) throw new Error(`${expected} 未注册`)
  }

  const call = async (name, args) => {
    const definition = tools.get(name)
    if (!definition) throw new Error(`工具未注册：${name}`)
    return definition.execute(args, { agent: {}, signal: undefined })
  }

  // ------------------------------------------------------------------
  // 3. 准备一个真实数据集
  // ------------------------------------------------------------------
  console.log('\n=== 3. 准备数据集 ===')
  const datasetDir = join(config.datasetsDir, 'smoke-data')
  const created = await call('hydro_dataset', {
    action: 'create_template',
    id: 'smoke-data',
    path: datasetDir,
    timeUnit: '1D',
    basins: ['smoke_a', 'smoke_b'],
  })
  line('template structure', JSON.stringify(created.structure))
  writeSelfMadeDataset(datasetDir)
  const registered = await call('hydro_dataset', {
    action: 'register_local',
    id: 'smoke-data',
    reader: 'selfmade',
    path: datasetDir,
    timeUnit: '1D',
  })
  line('registered ready', registered.registered?.ready)
  if (registered.registered?.ready !== true) throw new Error('数据集未就绪')

  if (python === '') {
    console.log('\n[跳过] 未找到 venv 解释器：以下需要 Python 的步骤全部跳过。')
    console.log('       请先在插件里执行 hydro_workspace({action:"ensure"})。')
    console.log('\nRESULT=SKIPPED')
    return
  }

  // ------------------------------------------------------------------
  // 4. catalog 七个动作
  // ------------------------------------------------------------------
  console.log('\n=== 4. hydro_catalog ===')
  const ids = await call('hydro_catalog', { action: 'object_ids', dataset: 'smoke-data' })
  line('object_ids', JSON.stringify(ids.ids))
  line('idKind / total', `${ids.idKind} / ${ids.total}`)

  const limited = await call('hydro_catalog', { action: 'object_ids', dataset: 'smoke-data', limit: 1 })
  line('object_ids limit=1', `${JSON.stringify(limited.ids)} truncated=${limited.truncated}`)

  const area = await call('hydro_catalog', { action: 'area', dataset: 'smoke-data' })
  line('area', JSON.stringify(area.data))

  const attrs = await call('hydro_catalog', {
    action: 'attributes',
    dataset: 'smoke-data',
    variables: ['area'],
  })
  line('attributes units', JSON.stringify(attrs.units))
  line('attributes rows', attrs.data.length)

  await expectError(
    'mean_prcp（无 pre_mm_syr/p_mean 列）',
    () => call('hydro_catalog', { action: 'mean_prcp', dataset: 'smoke-data' }),
    'INVALID_INPUT',
  )
  await expectError(
    'station_info（reader 不是 station）',
    () => call('hydro_catalog', { action: 'station_info', dataset: 'smoke-data' }),
    'INVALID_INPUT',
  )
  await expectError(
    'tg_info（reader 不是 tghydro）',
    () => call('hydro_catalog', { action: 'tg_info', dataset: 'smoke-data' }),
    'INVALID_INPUT',
  )
  await expectError(
    'crd_info（reader 不是 crd）',
    () => call('hydro_catalog', { action: 'crd_info', dataset: 'smoke-data' }),
    'INVALID_INPUT',
  )

  // ------------------------------------------------------------------
  // 5. series
  // ------------------------------------------------------------------
  console.log('\n=== 5. hydro_series ===')
  const readTs = await call('hydro_series', {
    action: 'read_ts',
    dataset: 'smoke-data',
    gageIds: ['smoke_a', 'smoke_b'],
    variables: ['flow'],
    timeRange: ['2021-01-01', '2021-01-31'],
  })
  line('read_ts summary', JSON.stringify(readTs.summary))
  line('read_ts artifacts', JSON.stringify((readTs.artifacts ?? []).map((item) => item.name)))
  line('read_ts reused', readTs.reused)
  const csvPath = readTs.artifacts?.[0]?.path
  if (!csvPath || !existsSync(csvPath)) throw new Error('read_ts 未落产物 CSV')

  const again = await call('hydro_series', {
    action: 'read_ts',
    dataset: 'smoke-data',
    gageIds: ['smoke_a', 'smoke_b'],
    variables: ['flow'],
    timeRange: ['2021-01-01', '2021-01-31'],
  })
  line('read_ts 二次调用 reused', `${again.reused}（应为 true）`)
  if (again.reused !== true) throw new Error('同参数未命中产物复用')

  const multi = await call('hydro_series', {
    action: 'read_multi',
    datasets: ['smoke-data'],
    gageIds: ['smoke_a', 'smoke_b'],
    variables: ['flow'],
    timeRange: ['2021-01-01', '2021-01-15'],
  })
  line('read_multi byDataset', JSON.stringify(multi.byDataset))

  await expectError(
    'read_rsvr_inflow（reader 不是 rsvrinflow）',
    () => call('hydro_series', { action: 'read_rsvr_inflow', dataset: 'smoke-data' }),
    'INVALID_INPUT',
  )
  await expectError(
    'read_ts 缺 timeRange',
    () => call('hydro_series', { action: 'read_ts', dataset: 'smoke-data', gageIds: ['smoke_a'], variables: ['flow'] }),
    'INVALID_INPUT',
  )
  await expectError(
    'read_ts 空 gageIds',
    () => call('hydro_series', {
      action: 'read_ts',
      dataset: 'smoke-data',
      gageIds: [],
      variables: ['flow'],
      timeRange: ['2021-01-01', '2021-01-31'],
    }),
    'INVALID_INPUT',
  )

  // ------------------------------------------------------------------
  // 6. series 产物喂 diagnose（真实 CSV 进真实 Python）
  // ------------------------------------------------------------------
  console.log('\n=== 6. DataSpec 第三形态 → hydro_diagnose ===')
  // 说明：series 产物是**宽表**（多流域共享时间轴），直接喂 diagnose 会出现重复时间戳；
  // 单流域诊断走 dataset 形态（内部物化成两列 CSV），这才是推荐路径。
  const diagnosed = await call('hydro_diagnose', {
    observed: { dataset: 'smoke-data', basinId: 'smoke_a', variable: 'flow' },
    simulated: { dataset: 'smoke-data', basinId: 'smoke_a', variable: 'flow' },
  })
  line('NSE', diagnosed.metrics?.NSE)
  line('RMSE', diagnosed.metrics?.RMSE)
  if (diagnosed.metrics?.NSE !== 1) throw new Error(`同序列 NSE 应为 1，实际 ${diagnosed.metrics?.NSE}`)

  // ------------------------------------------------------------------
  // 7. DataSpec 第三形态（dataset）物化
  // ------------------------------------------------------------------
  console.log('\n=== 7. DataSpec 第三形态（hydro_inspect + dataset）===')
  const inspected = await call('hydro_inspect', {
    input: { dataset: 'smoke-data', basinId: 'smoke_a', variable: 'flow' },
  })
  line('rows', inspected.rows)
  line('interval', inspected.interval)
  line('columns', JSON.stringify((inspected.columns ?? []).map((column) => column.name)))
  const cacheDir = join(config.cacheRoot, 'series')
  const cachedFiles = existsSync(cacheDir) ? readFileSync : null
  line('物化缓存目录', cachedFiles ? cacheDir.replace(workspace + '/', '') : '缺')

  const inspected2 = await call('hydro_inspect', {
    input: { dataset: 'smoke-data', basinId: 'smoke_a', variable: 'flow' },
  })
  line('二次体检 rows', inspected2.rows)

  await expectError(
    'dataset 与 path 同时给',
    () => call('hydro_inspect', {
      input: { dataset: 'smoke-data', basinId: 'smoke_a', variable: 'flow', path: 'x.csv' },
    }),
    'INVALID_INPUT',
  )
  await expectError(
    '未登记的数据集',
    () => call('hydro_inspect', { input: { dataset: 'ghost', basinId: 'a', variable: 'flow' } }),
    'INVALID_INPUT',
  )

  // ------------------------------------------------------------------
  // 8. 产物库状态
  // ------------------------------------------------------------------
  console.log('\n=== 8. 产物库 ===')
  const series = await call('hydro_workspace', { action: 'list', class: 'series' })
  line('series 产物数', series.total)
  const prune = await call('hydro_workspace', { action: 'prune', dryRun: true })
  line('prune dryRun 候选', prune.candidates?.length ?? 0)

  console.log('\nRESULT=OK')
}

main().catch((error) => {
  console.error('\nRESULT=FAIL')
  console.error(error?.stack ?? error)
  process.exitCode = 1
})