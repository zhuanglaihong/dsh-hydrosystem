// @ts-check
/**
 * scripts/smoke-p8-2.mjs — P8-1/P8-2 真机联调验收（数据层 + hydro_dataset）。
 *
 * 与单元测试的区别：**不造假 deps**。
 *   - 真实 `createNodeIo()`、真实文件系统
 *   - 真实 `createDataContext()`（会真的写 locations.json 与 ~/hydro_setting.yml）
 *   - 真实 `registerHydroutils()` + `registerHydrodataset()` 装配（只把 ctx 换成最小假 ctx）
 *   - 真实 venv 解释器（用于 dataLayer 的 import 探测；未就绪时会显示 null）
 *
 * 覆盖：locations.json 生成 → 静态目录建出 → workspace status 带 dataLayer →
 * dataset list 空态 → create_template → register_local → status → workspace datasets 一致 →
 * remove 不动数据 → download 未确认时请求授权。
 *
 * **不联网、不下载大数据集**：download 只验证"未确认就返回 requiresUserConsent"。
 *
 * 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-p8-2.mjs [rootDir]
 *   默认 rootDir = .smoke-p8（跑完可整体删除）
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { createNodeIo } from '../src/bridge/node-io.js'
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js'
import { createDataContext } from '../src/data/context.js'
import { registerHydrodataset } from '../src/packages/hydrodataset/index.js'
import { registerHydroutils } from '../src/packages/hydroutils/index.js'

const root = resolve(process.argv[2] ?? '.smoke-p8')
const workspace = process.cwd()

const config = normalizeConfig({
  dataRoot: join(root, 'plugin', 'data'),
  stateRoot: join(root, 'plugin', 'state'),
  cacheRoot: join(root, 'plugin', 'cache'),
  hydrosystemRoot: join(root, 'hydrosystem'),
  mirrorPlots: false,
  // 本脚本只验收数据层与 hydro_dataset，不验收环境安装：
  // 关掉后台自动建环境，否则每次冒烟都会真的去装 433MB（specs/04 A7）。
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

const line = (label, value) => console.log(`${label.padEnd(30)} ${value}`)

/** 造一份自制数据集骨架（attributes + 两个月的日序列）。 */
function writeSelfMadeDataset(dir) {
  mkdirSync(join(dir, 'attributes'), { recursive: true })
  mkdirSync(join(dir, 'timeseries', '1D'), { recursive: true })
  const header = 'basin_id,area\n'
  const rows = Array.from({ length: 120 }, (_, i) => {
    const date = new Date(Date.UTC(2021, 0, 1 + i)).toISOString().slice(0, 10)
    const flow = (12 + 6 * Math.sin((2 * Math.PI * i) / 120)).toFixed(3)
    return `${date},${flow}`
  })
  // 列名必须与 units_info 的键完全一致（单位为 mm/d 写在 json 里，不写进列名）：
  // 上游会把不在 units_info 里的列静默丢掉，只带单位的列名会直接读成空数据集。
  const series = 'time,flow\n' + rows.join('\n') + '\n'
  writeFileSync(join(dir, 'attributes', 'attributes.csv'), header + 'smoke-a,1200\nsmoke-b,900\n', 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D', 'smoke-a.csv'), series, 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D', 'smoke-b.csv'), series, 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D_units_info.json'), JSON.stringify({ flow: 'mm/d' }, null, 2) + '\n', 'utf8')
}

async function main() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'home'), { recursive: true })

  // ------------------------------------------------------------------
  // 1. 启动期数据层（locations.json + 静态目录 + 生态桥）
  // ------------------------------------------------------------------
  console.log('\n=== 1. 启动期数据层 ===')
  const data = createDataContext({
    config,
    io,
    defaults: defaultRoots(io.env ?? {}),
    // 必须指到临时 home，否则会往真实 ~ 写 hydro_setting.yml
    home: join(root, 'home'),
    env: io.env,
    logger: io.logger,
  })
  await data.ready
  const locationsPath = join(config.stateRoot, 'locations.json')
  line('locations.json 生成', existsSync(locationsPath) ? '是' : '否')
  const locations = JSON.parse(readFileSync(locationsPath, 'utf8'))
  line('schemaVersion', locations.schemaVersion)
  line('hydrosystemRoot', locations.hydrosystemRoot)
  for (const key of ['datasetsDir', 'registryDir', 'calibrateDir', 'artifactsDir']) {
    const dir = locations[key]
    line(`目录已建：${key}`, dir && existsSync(dir) ? '是' : '否')
  }
  const settingsPath = join(root, 'home', 'hydro_setting.yml')
  line('hydro_setting.yml', existsSync(settingsPath) ? '已生成' : '未生成')
  if (existsSync(settingsPath)) {
    const text = readFileSync(settingsPath, 'utf8')
    line('  含 local.root', text.includes(`root: ${config.datasetsDir}`) ? '是' : '否')
  }

  // ------------------------------------------------------------------
  // 2. 装配两个域
  // ------------------------------------------------------------------
  console.log('\n=== 2. 装配（真实 registerHydroutils + registerHydrodataset）===')
  const disposers = [
    ...registerHydroutils(fakeCtx, { config, io, data }),
    ...registerHydrodataset(fakeCtx, { config, io }),
  ]
  line('注册工具', [...tools.keys()].join(', '))
  line('disposer 数', disposers.length)
  if (!tools.has('hydro_dataset')) throw new Error('hydro_dataset 未注册')

  const call = async (name, args) => {
    const definition = tools.get(name)
    if (!definition) throw new Error(`工具未注册：${name}`)
    return definition.execute(args, { agent: {}, signal: undefined })
  }

  // ------------------------------------------------------------------
  // 3. workspace status 带 dataLayer
  // ------------------------------------------------------------------
  console.log('\n=== 3. hydro_workspace status（dataLayer）===')
  const status = await call('hydro_workspace', { action: 'status' })
  const layer = status.dataLayer
  if (!layer) throw new Error('status 缺少 dataLayer 字段')
  line('ready', layer.ready)
  line('locations', JSON.stringify(layer.locations))
  line('settings', JSON.stringify(layer.settings))
  line('imports', JSON.stringify(layer.imports))
  line('datasetDirBytes', layer.datasetDirBytes)
  line('registeredDatasets', JSON.stringify(layer.registeredDatasets))
  line('orphanDirs', JSON.stringify(layer.orphanDirs))
  line('hints 条数', Array.isArray(layer.hints) ? layer.hints.length : 0)

  // ------------------------------------------------------------------
  // 4. dataset list 空态
  // ------------------------------------------------------------------
  console.log('\n=== 4. hydro_dataset list（空态）===')
  const empty = await call('hydro_dataset', { action: 'list' })
  line('total', empty.total)
  line('hint', empty.hints?.[0] ?? '(无)')

  // ------------------------------------------------------------------
  // 5. create_template
  // ------------------------------------------------------------------
  console.log('\n=== 5. hydro_dataset create_template ===')
  const templateDir = join(config.datasetsDir, 'smoke-selfmade')
  const created = await call('hydro_dataset', {
    action: 'create_template',
    id: 'smoke-selfmade',
    path: templateDir,
    timeUnit: '1D',
    // 注意：basin id 只能用 [A-Za-z0-9_]（连字符会被上游缓存正则漏掉）
    basins: ['smoke_a', 'smoke_b'],
  })
  line('structure', JSON.stringify(created.structure))
  line('rows', created.rows)
  line('attributes', existsSync(join(templateDir, 'attributes', 'attributes.csv')) ? '有' : '缺')
  line('timeseries/1D', existsSync(join(templateDir, 'timeseries', '1D')) ? '有' : '缺')
  const unitsInfo = join(templateDir, 'timeseries', '1D_units_info.json')
  line('timeseries/1D_units_info.json', existsSync(unitsInfo) ? readFileSync(unitsInfo, 'utf8').replace(/\s+/g, '') : '缺')
  line('hint', created.hints?.[0] ?? '(无)')
  if (!existsSync(join(templateDir, 'attributes', 'attributes.csv'))) throw new Error('模板未创建')

  // 覆盖成"有真实数据"的样子（模板只有表头，扫描会得到空时间范围）
  writeSelfMadeDataset(templateDir)

  // ------------------------------------------------------------------
  // 6. register_local
  // ------------------------------------------------------------------
  console.log('\n=== 6. hydro_dataset register_local ===')
  const registered = await call('hydro_dataset', {
    action: 'register_local',
    id: 'smoke-selfmade',
    reader: 'selfmade',
    path: templateDir,
    timeUnit: '1D',
    license: 'internal-test-only',
  })
  line('registered.id', registered.registered?.id)
  line('registered.kind', registered.registered?.kind)
  line('registered.reader', registered.registered?.reader)
  line('timeUnits', JSON.stringify(registered.registered?.timeUnits))
  line('ready', registered.registered?.ready)
  line('warnings', JSON.stringify(registered.registered?.warnings ?? []))
  const recordPath = join(config.registryDir, 'datasets', 'smoke-selfmade.json')
  line('登记表落盘', existsSync(recordPath) ? recordPath.replace(workspace + '/', '') : '缺')
  if (!existsSync(recordPath)) throw new Error('登记表未写入')

  // ------------------------------------------------------------------
  // 7. status + list + workspace datasets 一致性
  // ------------------------------------------------------------------
  console.log('\n=== 7. status / list / workspace datasets ===')
  const detail = await call('hydro_dataset', { action: 'status', id: 'smoke-selfmade' })
  line('basinCount', detail.dataset?.basinCount)
  line('timeRange', JSON.stringify(detail.dataset?.timeRange))
  line('variables', JSON.stringify(detail.dataset?.variables))
  line('missing', JSON.stringify(detail.dataset?.missing ?? []))

  const listed = await call('hydro_dataset', { action: 'list' })
  line('list total', listed.total)
  line('list ids', JSON.stringify((listed.items ?? []).map((item) => item.id)))

  const fromWorkspace = await call('hydro_workspace', { action: 'datasets' })
  line('workspace datasets', JSON.stringify((fromWorkspace.items ?? []).map((item) => item.id)))
  // R8b：两处必须同源（同一份登记表、同一字段集合）
  if ((fromWorkspace.items ?? []).length !== (listed.items ?? []).length) {
    throw new Error('hydro_workspace datasets 与 hydro_dataset list 数量不一致')
  }
  if (JSON.stringify((fromWorkspace.items ?? []).map((item) => item.id))
      !== JSON.stringify((listed.items ?? []).map((item) => item.id))) {
    throw new Error('hydro_workspace datasets 与 hydro_dataset list 的 id 顺序不一致')
  }

  // ------------------------------------------------------------------
  // 8. download 未确认 → 必须请求用户授权
  // ------------------------------------------------------------------
  console.log('\n=== 8. hydro_dataset download（未确认）===')
  const consent = await call('hydro_dataset', { action: 'download', dataset: 'caravan' })
  line('requiresUserConsent', consent.requiresUserConsent)
  line('estimatedBytes', consent.estimatedBytes)
  line('hint', consent.hints?.[0] ?? '(无)')
  if (consent.requiresUserConsent !== true) throw new Error('下载未经确认就必须拒绝执行')

  const refused = await call('hydro_dataset', { action: 'download', dataset: 'camels_us' }).catch((error) => error)
  line('camels_us 拒绝', refused instanceof Error ? `${refused.code}: ${refused.message}` : '未拒绝')

  // ------------------------------------------------------------------
  // 9. remove：只删登记表，数据不动
  // ------------------------------------------------------------------
  console.log('\n=== 9. hydro_dataset remove ===')
  const removed = await call('hydro_dataset', { action: 'remove', id: 'smoke-selfmade' })
  line('removed', removed.removed)
  line('dataUntouched', removed.dataUntouched)
  line('登记表已删', existsSync(recordPath) ? '否' : '是')
  line('数据目录仍在', existsSync(templateDir) ? '是' : '否')
  if (!existsSync(templateDir)) throw new Error('remove 删掉了用户数据')
  if (existsSync(recordPath)) throw new Error('remove 未删登记表')

  // ------------------------------------------------------------------
  // 10. 磁盘布局回顾
  // ------------------------------------------------------------------
  console.log('\n=== 10. 双空间布局 ===')
  const walkTop = (dir) => (existsSync(dir) ? readdirSync(dir).join(', ') : '(不存在)')
  line('插件空间 data', walkTop(config.dataRoot))
  line('插件空间 state', walkTop(config.stateRoot))
  line('静态仓库', walkTop(config.hydrosystemRoot))
  line('registry/datasets', walkTop(join(config.registryDir, 'datasets')))

  data.dispose()
  for (const dispose of disposers.reverse()) dispose()

  console.log('\nRESULT=OK')
}

main().catch((error) => {
  console.error('\nRESULT=FAIL')
  console.error(error)
  process.exitCode = 1
})