#!/usr/bin/env node
// @ts-check
/**
 * scripts/smoke-diagnose.mjs — `hydro_diagnose` 的**真机**冒烟脚本。
 *
 * 与 `scripts/smoke-ensure.mjs` 的分工：那个验证"环境能装出来"，这个验证
 * "装出来的 hydroutils 真能被 diagnose.py 驱动"。它刻意**不注入假 stat**，
 * 而是用真实的 `hydroutils.hydro_stat.stat_error_i` 跑完整链路：
 *
 *     .verify-venv/bin/python src/packages/hydroutils/python/diagnose.py <request.json>
 *
 * 为什么必须真跑（P0-A 的现场）：真实 `stat_error_i(targ_i, pred_i)` 第一行就是
 * `np.where(...)[0]`，传 list 会 `TypeError: only integer scalar arrays can be
 * converted to a scalar index`；只有 numpy.asarray 之后才可能算出来。用假 stat
 * 的成功不能证明这条链路可用。
 *
 * 用法（仓库根目录）：
 *
 *     node scripts/smoke-diagnose.mjs                      # 默认 8 行 + .verify-venv
 *     node scripts/smoke-diagnose.mjs --rows 40            # 更多行（FHV/FLV 需要更多样本）
 *     node scripts/smoke-diagnose.mjs --python /usr/bin/python3
 *     node scripts/smoke-diagnose.mjs --keep               # 保留 .smoke/ 下的夹具
 *
 * 退出码：0 成功（信封 ok:true 且请求的 9 个指标都出现在 data.metrics）；
 * 1 任何断言失败（含 stdout 不是单行 JSON）。
 *
 * 夹具写在仓库的 `.smoke/diagnose-smoke/`（`.gitignore` 已忽略），结束时删除。
 */

import { spawnSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根目录（本文件在 scripts/ 下）。 */
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
/** 被测脚本。 */
const SCRIPT = join(REPO_ROOT, 'src', 'packages', 'hydroutils', 'python', 'diagnose.py')
/** 夹具目录（gitignore 里的 `.smoke/`）。 */
const WORK_ROOT = join(REPO_ROOT, '.smoke', 'diagnose-smoke')

/** specs/07 §2.3 的全部指标。 */
const ALL_METRICS = ['NSE', 'KGE', 'RMSE', 'Bias', 'ubRMSE', 'Corr', 'R2', 'FHV', 'FLV']

/**
 * 解析命令行参数（零依赖，不引 process.argv 解析库）。
 * @param {string[]} argv
 * @returns {{ rows: number, python: string, keep: boolean }}
 */
function parseArgs(argv) {
  const options = {
    rows: 8,
    python: join(REPO_ROOT, '.verify-venv', 'bin', 'python'),
    keep: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--keep') {
      options.keep = true
      continue
    }
    if (arg === '--rows') {
      const value = Number(argv[index + 1])
      if (!Number.isInteger(value) || value < 2) {
        throw new Error(`--rows 需要 >= 2 的整数，收到 ${JSON.stringify(argv[index + 1])}`)
      }
      options.rows = value
      index += 1
      continue
    }
    if (arg === '--python') {
      const value = argv[index + 1]
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error('--python 需要一个解释器路径')
      }
      options.python = value
      index += 1
      continue
    }
    throw new Error(`未知参数 ${arg}；可用：--rows N / --python PATH / --keep`)
  }
  return options
}

/**
 * 造一对确定性的观测/模拟序列（模拟 = 观测的轻微偏差，便于核对指标量级）。
 * @param {number} rows
 * @returns {{ obs: number[], sim: number[] }}
 */
function makeSeries(rows) {
  const obs = []
  const sim = []
  for (let index = 0; index < rows; index += 1) {
    const value = 10 + 5 * Math.sin(index * 0.7) + 2 * Math.sin(index * 1.9)
    obs.push(Number(value.toFixed(3)))
    sim.push(Number((value * 0.98 + 0.8 * Math.cos(index * 1.3) + 0.4).toFixed(3)))
  }
  return { obs, sim }
}

/** @param {number} index @returns {string} 2020-01-01 起的连续日期。 */
function dateAt(index) {
  const base = Date.UTC(2020, 0, 1)
  return new Date(base + index * 86_400_000).toISOString().slice(0, 10)
}

/**
 * 写一份两列 CSV（`date,q`）。
 * @param {string} path
 * @param {number[]} values
 * @returns {Promise<void>}
 */
async function writeCsv(path, values) {
  const lines = ['date,q']
  values.forEach((value, index) => lines.push(`${dateAt(index)},${value}`))
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
}

/** 指标值的展示形式（null 表示上游无定义，specs/07 §2.2 允许）。 */
function formatMetric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(6) : String(value)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const { obs, sim } = makeSeries(options.rows)

  await mkdir(WORK_ROOT, { recursive: true })
  const obsPath = join(WORK_ROOT, 'obs.csv')
  const simPath = join(WORK_ROOT, 'sim.csv')
  const requestPath = join(WORK_ROOT, 'request.json')
  await writeCsv(obsPath, obs)
  await writeCsv(simPath, sim)

  // 请求信封与 JS 工具层实际下发的一致：路径已是绝对路径 + workspaceRoot 供 Python 复核边界。
  const request = {
    schemaVersion: 1,
    operation: 'diagnose',
    params: {
      observed: { path: obsPath, column: 'q', timeColumn: 'date', basinId: 'smoke-001', unit: 'mm/d' },
      simulated: { path: simPath, column: 'q', timeColumn: 'date', basinId: 'smoke-001', unit: 'mm/d' },
      metrics: ALL_METRICS,
      missingPolicy: 'error',
      dataset: `smoke-${options.rows}row`,
      workspaceRoot: WORK_ROOT,
      allowDataOutsideWorkspace: false,
      maxInputBytes: 268435456,
    },
    artifactDir: WORK_ROOT,
  }
  await writeFile(requestPath, `${JSON.stringify(request)}\n`, 'utf8')

  const command = [SCRIPT, requestPath]
  process.stdout.write(`$ ${options.python} ${command.join(' ')}\n`)

  const startedAt = Date.now()
  const proc = spawnSync(options.python, command, {
    cwd: WORK_ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      // 本机沙箱禁止写 ~/.matplotlib；hydroutils 会顺手 import matplotlib
      MPLCONFIGDIR: join(WORK_ROOT, '.mplconfig'),
    },
  })
  const elapsedMs = Date.now() - startedAt

  if (proc.error !== undefined) {
    throw new Error(`无法启动解释器 ${options.python}：${proc.error.message}`)
  }
  const stdout = (proc.stdout ?? '').trim()
  const stderr = (proc.stderr ?? '').trim()
  process.stdout.write(`--- exit=${proc.status} elapsed=${elapsedMs}ms\n`)

  const lines = stdout.split('\n').filter((line) => line.trim() !== '')
  if (lines.length !== 1) {
    throw new Error(`stdout 必须恰好一行信封 JSON，实际 ${lines.length} 行：\n${stdout}\n--- stderr:\n${stderr}`)
  }

  /** @type {any} */
  let envelope
  try {
    envelope = JSON.parse(lines[0])
  } catch (error) {
    throw new Error(`stdout 不是合法 JSON：${stdout}\n--- stderr:\n${stderr}`)
  }
  if (envelope.ok !== true) {
    throw new Error(`诊断失败：${JSON.stringify(envelope.error, null, 2)}\n--- stderr:\n${stderr}`)
  }

  const data = envelope.data ?? {}
  const metrics = data.metrics ?? {}
  const missing = ALL_METRICS.filter((name) => !(name in metrics))
  if (missing.length > 0) {
    throw new Error(`返回的 metrics 缺少 ${missing.join('、')}：${JSON.stringify(metrics)}`)
  }

  process.stdout.write('\n=== 9 个指标（真实 hydroutils）===\n')
  for (const name of ALL_METRICS) {
    process.stdout.write(`${name.padEnd(7)} ${formatMetric(metrics[name])}\n`)
  }
  process.stdout.write('\n=== 计数与回显 ===\n')
  process.stdout.write(`nValid    ${data.nValid}\n`)
  process.stdout.write(`nMissing  ${data.nMissing}\n`)
  process.stdout.write(`nDropped  ${data.nDropped}\n`)
  process.stdout.write(`dataset   ${data.dataset}\n`)
  process.stdout.write(`observed  ${JSON.stringify(data.observed)}\n`)
  process.stdout.write(`simulated ${JSON.stringify(data.simulated)}\n`)
  process.stdout.write(`warnings  ${JSON.stringify(envelope.warnings ?? [])}\n`)

  const nulls = ALL_METRICS.filter((name) => metrics[name] === null)
  if (nulls.length > 0) {
    process.stdout.write(
      `\n注：${nulls.join('、')} 为 null —— JSON 不能有 NaN，Python 侧已按 specs/07 §2.2 降级并给出 warning。\n`,
    )
  }

  return envelope
}

main()
  .then(async (envelope) => {
    if (!process.argv.includes('--keep')) {
      await rm(WORK_ROOT, { recursive: true, force: true })
    }
    process.stdout.write(`\n✅ hydroutils 真机链路通过（metrics=${Object.keys(envelope.data.metrics).length} 个）\n`)
  })
  .catch(async (error) => {
    process.stderr.write(`\n❌ ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })