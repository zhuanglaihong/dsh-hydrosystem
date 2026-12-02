// @ts-check
/**
 * scripts/smoke-determinism.mjs — 「确定性三条」真机联调验收。
 *
 * 三条都是为了让模型**不用试错**：
 *   1. `hydro_workspace {action:'guide'}` 给能力清单（查菜单）；
 *   2. `hydro_dataset status` 给 `supportedActions`（这个数据集能调什么）；
 *   3. dataset 形态支持 `label`（绘图起名不必退回 path 形态）。
 *
 * 与单测的区别：真实文件系统 + 真实 venv + 真实上游包（不造假 deps）。
 *
 * 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-determinism.mjs [rootDir]
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { createNodeIo } from '../src/bridge/node-io.js'
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js'
import { createDataContext } from '../src/data/context.js'
import { registerHydrodataset } from '../src/packages/hydrodataset/index.js'
import { registerHydroutils } from '../src/packages/hydroutils/index.js'

const root = resolve(process.argv[2] ?? '.smoke-determinism')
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

const line = (label, value) => console.log(`${label.padEnd(34)} ${value}`)

function writeSelfMadeDataset(dir) {
  mkdirSync(join(dir, 'attributes'), { recursive: true })
  mkdirSync(join(dir, 'timeseries', '1D'), { recursive: true })
  const rows = Array.from({ length: 90 }, (_, i) => {
    const date = new Date(Date.UTC(2022, 0, 1 + i)).toISOString().slice(0, 10)
    return `${date},${(10 + 5 * Math.sin((2 * Math.PI * i) / 90)).toFixed(3)}`
  })
  const series = 'time,flow\n' + rows.join('\n') + '\n'
  writeFileSync(join(dir, 'attributes', 'attributes.csv'), 'basin_id,area\ndet_a,800\ndet_b,650\n', 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D', 'det_a.csv'), series, 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D', 'det_b.csv'), series, 'utf8')
  writeFileSync(join(dir, 'timeseries', '1D_units_info.json'), JSON.stringify({ flow: 'mm/d' }, null, 2) + '\n', 'utf8')
}

function seedRuntimeState() {
  const real = join(homedir(), '.dsh', 'state', 'hydrosystem', 'runtime.json')
  if (!existsSync(real)) {
    line('runtime.json', '未找到（需要先准备一次环境）')
    return false
  }
  mkdirSync(config.stateRoot, { recursive: true })
  copyFileSync(real, join(config.stateRoot, 'runtime.json'))
  line('runtime.json', '已复制（沿用真实 venv）')
  return true
}

async function main() {
  const data = createDataContext({
    config,
    io,
    defaults: defaultRoots(io.env ?? {}),
    env: io.env,
    logger: io.logger,
  })
  await data.ready

  const disposers = [
    ...registerHydroutils(fakeCtx, { config, io, data }),
    ...registerHydrodataset(fakeCtx, { config, io, data }),
  ]
  line('注册工具', [...tools.keys()].sort().join(', '))
  if (tools.size !== 8) throw new Error(`工具数量应为 8，实际 ${tools.size}`)

  const call = async (name, args) => {
    const definition = tools.get(name)
    if (definition === undefined) throw new Error(`未注册：${name}`)
    return definition.execute(args, {})
  }

  // 1. guide：查菜单
  const guide = await call('hydro_workspace', { action: 'guide' })
  line('guide.tools', String(guide.tools.length))
  line('guide.readers', String(guide.readers.length))
  line('guide.askUser', String(guide.askUserInsteadOfGuessing.length))
  if (guide.tools.length !== 8) throw new Error('guide 必须列出 8 个工具')

  // 2. status.supportedActions：选择题的选项来源
  if (!seedRuntimeState()) {
    line('RESULT', 'SKIP（环境未准备）')
    return
  }
  const datasetDir = join(root, 'data', 'det-set')
  writeSelfMadeDataset(datasetDir)
  await call('hydro_dataset', { action: 'register_local', id: 'det-set', reader: 'selfmade', path: datasetDir, timeUnit: '1D' })
  const status = await call('hydro_dataset', { action: 'status', id: 'det-set' })
  line('status.supportedActions', JSON.stringify(status.dataset.supportedActions))
  if (!Array.isArray(status.dataset.supportedActions.catalog)) throw new Error('缺 supportedActions')

  // 3. dataset 形态 + label：图例名必须真的送到 Python
  const plot = await call('hydro_plot', {
    kind: 'timeseries',
    series: [
      { dataset: 'det-set', basinId: 'det_a', variable: 'flow', label: '甲流域' },
      { dataset: 'det-set', basinId: 'det_b', variable: 'flow', label: '乙流域' },
    ],
    title: '确定性验收',
  })
  const image = plot.images[0]
  line('plot image', `${image.path} ${image.width}x${image.height}`)
  const meta = JSON.parse(readFileSync(image.path.replace(/figure\.png$/, 'meta.json'), 'utf8'))
  const labels = (meta.params?.series ?? []).map((item) => item.label)
  line('meta.params.series[].label', JSON.stringify(labels))
  if (!labels.includes('甲流域')) throw new Error('dataset 形态的 label 没有送到 Python')

  for (const dispose of disposers) dispose()
  line('RESULT', 'OK')
}

main().catch((error) => {
  console.error('RESULT=FAILED', error)
  process.exitCode = 1
})
