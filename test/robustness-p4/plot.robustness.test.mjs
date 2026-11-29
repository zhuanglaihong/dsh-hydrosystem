// @ts-check
/**
 * `hydro_plot` 真实场景健壮性测试 —— specs/08（TC-P4-09 … 14 / 18）。
 *
 * 分两段：
 * - **真机 Python 段**（生产 venv，matplotlib + hydroutils）：数据形状极端（0/1/2 点、
 *   常量、NaN/inf、12 条序列）与写盘失败 —— 这些只有真渲染才看得出来。
 * - **JS 编排段**（假 invoke，真产物库）：13 条超限、separate + 多流域 + facet、
 *   两个会话交替调用。
 *
 * 另有一个假字体探测的夹具（`python/plot_font_driver.py`，系统 python3 可跑）：
 * 模拟"环境声明有字体但 matplotlib 探测不到"的过期快照。
 *
 * 临时文件全部在 `test/robustness-p4/.tmp/`，本文件结束时递归删除。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { handlePlot } from '../../src/packages/hydroutils/tools/plot.logic.js'
import {
  HERE,
  SYSTEM_PYTHON,
  SYSTEM_PYTHON_OK,
  VENV_PYTHON,
  VENV_PYTHON_OK,
  cleanupTmp,
  freshDir,
  makeArtifactEnv,
  plotDeps,
  prepareTmp,
  runScript,
  writeText,
} from './helpers.mjs'

before(prepareTmp)
after(cleanupTmp)

const FONT_DRIVER = join(HERE, 'python', 'plot_font_driver.py')
const SKIP_NO_PYTHON = '缺少解释器（需真机验证，跳过）'

/**
 * 用生产 venv 跑一次 `plot.py`。
 * @param {Record<string, any>} params
 * @param {string} artifactDir
 */
async function runRealPlot(params, artifactDir) {
  return runScript('plot.py', { params, artifactDir }, { python: VENV_PYTHON })
}

/**
 * 断言成功信封里有 1 张真实图片（尺寸/字节数都从文件头读回）。
 * @param {any} data
 * @returns {any}
 */
function assertOneRealImage(data) {
  assert.ok(Array.isArray(data.images), 'data.images 必须是数组')
  assert.equal(data.images.length, 1, `应出 1 张图，实际 ${data.images.length}`)
  const image = data.images[0]
  assert.ok(image.width > 0 && image.height > 0, `宽高必须从文件头读回，实际 ${image.width}x${image.height}`)
  assert.ok(image.bytes > 0, `图片字节数必须 > 0，实际 ${image.bytes}`)
  return image
}

/* ================================================================== *
 * B9. 极端小的序列 / 常量序列
 * ================================================================== */

test('TC-P4-09a 只有 2 个点：正常出图（overlay）', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p09a')
  const csv = await writeText(dir, 'two.csv', 'date,q\n2020-01-01,1\n2020-01-02,2\n')
  const result = await runRealPlot({
    kind: 'timeseries',
    series: [{ input: { path: csv, column: 'q' } }],
    chineseFont: false,
    dpi: 80,
  }, join(dir, 'staging'))
  assertOneRealImage(result.envelope?.data ?? {})
})

test('TC-P4-09b 只有 1 个点：不崩、出图（上游不应除零）', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p09b')
  const csv = await writeText(dir, 'one.csv', 'date,q\n2020-01-01,5\n')
  const result = await runRealPlot({
    kind: 'timeseries',
    series: [{ input: { path: csv, column: 'q' } }],
    chineseFont: false,
    dpi: 80,
  }, join(dir, 'staging'))
  const image = assertOneRealImage(result.envelope?.data ?? {})
  assert.ok(image.bytes > 0)
})

test('TC-P4-09c 只有表头（0 个数据点）：DATA_PARSING_FAILED，点名是哪条序列', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p09c')
  const csv = await writeText(dir, 'header-only.csv', 'date,q\n')
  const result = await runRealPlot({
    kind: 'timeseries',
    series: [{ input: { path: csv, column: 'q' } }],
    chineseFont: false,
    dpi: 80,
  }, join(dir, 'staging'))

  assert.equal(result.envelope?.ok, false, `0 行数据必须报错，实际：${JSON.stringify(result.envelope)}`)
  assert.equal(result.envelope.error.code, 'DATA_PARSING_FAILED')
  assert.equal(result.code, 2, '输入类错误的退出码必须是 2')
  assert.match(result.envelope.error.message, /没有读到任何数据/)
  assert.equal(result.envelope.error.details.field, 'series-1', 'details 必须指明是哪一条序列')
})

test('TC-P4-09d 全部相同值（常量序列）：出图且字节数正常，不出空白 0 字节文件', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p09d')
  const rows = Array.from({ length: 10 }, (_, index) => `2020-01-${String(index + 1).padStart(2, '0')},7.0`)
  const csv = await writeText(dir, 'constant.csv', `date,q\n${rows.join('\n')}\n`)
  const result = await runRealPlot({
    kind: 'timeseries',
    series: [{ input: { path: csv, column: 'q' } }],
    chineseFont: false,
    dpi: 80,
  }, join(dir, 'staging'))
  const image = assertOneRealImage(result.envelope?.data ?? {})
  assert.ok(image.bytes > 1000, `常量序列的图不应是空文件，实际 ${image.bytes} 字节`)
})

/* ================================================================== *
 * B10. NaN / inf / 空单元格
 * ================================================================== */

test('TC-P4-10 序列含 NaN / inf / 空单元格：不崩，仍出图（上游 plot_ts 会改画散点）', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p10')
  const csv = await writeText(
    dir,
    'nan.csv',
    'date,q\n2020-01-01,1\n2020-01-02,nan\n2020-01-03,inf\n2020-01-04,\n2020-01-05,5\n',
  )
  const result = await runRealPlot({
    kind: 'timeseries',
    series: [{ input: { path: csv, column: 'q' } }],
    chineseFont: false,
    dpi: 80,
  }, join(dir, 'staging'))

  assert.equal(
    result.envelope?.ok,
    true,
    `NaN/inf 是合法缺测（specs/08 R14：JS 不拦），不得崩溃：${JSON.stringify(result.envelope)}`,
  )
  const image = assertOneRealImage(result.envelope.data)
  assert.ok(image.bytes > 0)
  // 信封必须是合法 JSON（NaN 字面量不能漏出来，否则 JS 侧解析会失败）
  assert.equal(JSON.stringify(result.envelope).includes('NaN'), false)
})

/* ================================================================== *
 * B11. 序列数上限
 * ================================================================== */

test('TC-P4-11a 恰好 12 条序列（上限边界）：出图、按条数规则改 facet', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p11a')
  const series = Array.from({ length: 12 }, (_, index) => ({
    input: { inline: Array.from({ length: 10 }, (_, row) => row + index) },
    label: `s${index}`,
  }))
  const result = await runRealPlot({
    kind: 'timeseries', series, chineseFont: false, dpi: 60,
  }, join(dir, 'staging'))
  assert.equal(result.envelope?.ok, true, `12 条是闭区间上界，必须放行：${JSON.stringify(result.envelope)?.slice(0, 400)}`)
  assert.equal(result.envelope.data.layout, 'facet', '>4 条序列 auto 布局必须是 facet')
  assertOneRealImage(result.envelope.data)
})

test('TC-P4-11b 13 条序列（超限）：INVALID_INPUT，details 给出 max 且不起 Python', async () => {
  const env = await makeArtifactEnv('p11b')
  let invoked = 0
  const deps = plotDeps({
    config: env.config,
    artifacts: env.store,
    workspaceRoot: env.workspace,
    invokePython: async () => { invoked += 1; throw new Error('不应调用 Python') },
  })
  const series = Array.from({ length: 13 }, (_, index) => ({ inline: [index, index + 1] }))

  await assert.rejects(
    () => handlePlot({ kind: 'timeseries', series }, deps),
    (error) => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.equal(error.details.max, 12, 'details.max 必须是 12')
      assert.equal(error.details.field, 'series')
      assert.match(error.message, /最多 12 条.*13 条/)
      return true
    },
  )
  assert.equal(invoked, 0, '参数超限不得起 Python 子进程')
})

/* ================================================================== *
 * B12. 中文标签 / 字体
 * ================================================================== */

test('TC-P4-12a 无中文字体 + 中文标题/图例：回退英文默认值并写 warning，绝不画方块', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p12a')
  const result = await runRealPlot({
    kind: 'timeseries',
    series: [
      { input: { inline: [1, 2, 3, 4] }, label: '实测流量' },
      { input: { inline: [2, 3, 4, 5] }, label: '模拟流量' },
    ],
    title: '中文标题',
    xlabel: '日期',
    ylabel: '流量',
    chineseFont: false,
    dpi: 80,
  }, join(dir, 'staging'))

  assert.equal(result.envelope?.ok, true, `中文字体缺失不得让绘图失败：${JSON.stringify(result.envelope)?.slice(0, 400)}`)
  const warnings = result.envelope.warnings ?? []
  assert.ok(
    warnings.some((line) => /中文字体|中文/.test(line)),
    `必须写一条"中文回退"的 warning，实际：${JSON.stringify(warnings)}`,
  )
  assertOneRealImage(result.envelope.data)
})

test('TC-P4-12b [RED] 环境说 chineseFont:true 但 matplotlib 探测不到：不得 UnboundLocalError', async (t) => {
  if (!SYSTEM_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p12b')
  const result = await runScript(
    FONT_DRIVER,
    {
      params: {
        kind: 'timeseries',
        series: [
          { input: { inline: [1, 2, 3] }, label: '实测' },
          { input: { inline: [3, 2, 1] }, label: '模拟' },
        ],
        title: '中文标题',
        chineseFont: true,
        dpi: 60,
      },
      artifactDir: join(dir, 'staging'),
    },
    { python: SYSTEM_PYTHON },
  )

  // 注意：runScript 会把 SCRIPT_DIR 拼在前面，为让路径可读，这里直接校验结果。
  assert.equal(
    result.envelope?.ok,
    true,
    `字体探测失败必须回退英文 + warning（specs/08 R11），实际抛 ${result.envelope?.error?.type}: `
      + `${result.envelope?.error?.message}`,
  )
  const warnings = result.envelope.warnings ?? []
  assert.ok(
    warnings.some((line) => /中文字体/.test(line)),
    `必须写一条"字体不可用已回退"的 warning，实际：${JSON.stringify(warnings)}`,
  )
  assert.equal(result.envelope.jobs[0].chineseFont, false, '回退后下发给渲染器的 chineseFont 必须是 false')
})

/* ================================================================== *
 * B13. separate + 多流域 + facet
 * ================================================================== */

test('TC-P4-13 separate:true + 3 个流域 + facet：每流域一张图，各一次提交', async () => {
  const env = await makeArtifactEnv('p13')
  let invoked = 0
  const deps = plotDeps({
    config: env.config,
    artifacts: env.store,
    workspaceRoot: env.workspace,
    invokePython: async (options) => {
      invoked += 1
      const name = 'figure.png'
      const path = join(options.artifactDir, name)
      await writeFile(path, `PNG-${invoked}`)
      return {
        ok: true,
        data: { layout: options.params.layout, images: [{ name, path, width: 640, height: 480, bytes: 5 }] },
        artifacts: [{ name, path, kind: 'image', bytes: 5 }],
        warnings: [],
      }
    },
  })

  const result = await handlePlot({
    kind: 'timeseries',
    layout: 'facet',
    separate: true,
    series: [
      { inline: [1, 2, 3], basinId: 'b1' },
      { inline: [4, 5, 6], basinId: 'b2' },
      { inline: [7, 8, 9], basinId: 'b3' },
    ],
  }, deps)

  assert.equal(invoked, 3, 'separate 必须每流域起一次 Python')
  assert.equal(result.images.length, 3, `每流域一张图，共 3 张，实际 ${result.images.length}`)
  assert.deepEqual(
    result.images.map((image) => image.basinIds),
    [['b1'], ['b2'], ['b3']],
    '每张图只归属自己的流域',
  )
  assert.equal(new Set(result.images.map((image) => image.artifactId)).size, 3, '3 个 artifactId 互不相同')
  assert.ok(
    result.images.every((image) => image.layout === 'facet'),
    `请求 facet 时每张图都应记录 facet，实际：${result.images.map((image) => image.layout).join(',')}`,
  )
})

/* ================================================================== *
 * B14. 输出目录不可写
 * ================================================================== */

test('TC-P4-14 [RED] 输出目录不可写：应报"产物写不进去"（INTERNAL）而不是上游绘图故障', async (t) => {
  if (!VENV_PYTHON_OK) return t.skip(SKIP_NO_PYTHON)
  const dir = await freshDir('p14')
  const staging = join(dir, 'readonly')
  await mkdir(staging, { recursive: true })
  await chmod(staging, 0o500)
  let result
  try {
    result = await runRealPlot({
      kind: 'timeseries',
      series: [{ input: { inline: [1, 2, 3] } }],
      chineseFont: false,
      dpi: 60,
    }, staging)
  } finally {
    await chmod(staging, 0o700)
  }

  assert.equal(result.envelope?.ok, false, '不可写目录必须失败，不能假装成功')
  const error = result.envelope.error
  assert.equal(
    error.code,
    'INTERNAL',
    `写载荷失败属于"产物层读写失败"（specs/08 §4），应为 INTERNAL；实际 ${error.code}: ${error.message}`,
  )
  assert.match(
    String(error.details?.hint),
    /权限|不可写|产物库|目录/,
    `hint 必须指向"目录不可写"这个真实原因，实际：${error.details?.hint}`,
  )
})

/* ================================================================== *
 * D18. 两个会话交替调用
 * ================================================================== */

test('TC-P4-18a 两个会话（不同 workspaceRoot）画同一份数据：产物共用同一份', async () => {
  const env = await makeArtifactEnv('p18a')
  const wsB = join(dirname(env.workspace), 'wsB')
  await mkdir(wsB, { recursive: true })
  const args = {
    kind: 'timeseries',
    series: [{ inline: [1, 2, 3, 4, 5], unit: 'mm/d', label: 'a' }],
  }

  const first = await handlePlot(args, plotDeps({
    config: env.config, artifacts: env.store, workspaceRoot: env.workspace,
  }))
  const second = await handlePlot(args, plotDeps({
    config: env.config, artifacts: env.store, workspaceRoot: wsB,
  }))

  assert.equal(first.images.length, 1)
  assert.equal(second.images.length, 1)
  assert.equal(
    second.images[0].artifactId,
    first.images[0].artifactId,
    '同参数 + 同输入必须命中同一产物（跨会话共用，specs/03 §1）',
  )
  assert.equal(second.images[0].reused, true, '第二会话必须走复用路径')
})

test('TC-P4-18b [RED] 第二会话复用命中时也要把图镜像到自己的 .dsh-hydrosystem/', async () => {
  const env = await makeArtifactEnv('p18b')
  const wsB = join(dirname(env.workspace), 'wsB')
  await mkdir(wsB, { recursive: true })
  const args = {
    kind: 'timeseries',
    series: [{ inline: [1, 2, 3, 4, 5], unit: 'mm/d', label: 'a' }],
  }

  const first = await handlePlot(args, plotDeps({
    config: env.config, artifacts: env.store, workspaceRoot: env.workspace,
  }))
  assert.ok(first.images[0].workspacePath, '前置：第一会话应镜像成功')

  const second = await handlePlot(args, plotDeps({
    config: env.config, artifacts: env.store, workspaceRoot: wsB,
  }))
  const image = second.images[0]

  assert.ok(
    image.workspacePath,
    '复用命中时也必须给 workspacePath，否则第二个会话拿到的仍是全局路径、工作区里看不到图'
      + `（实际 image=${JSON.stringify({ artifactId: image.artifactId, reused: image.reused, workspacePath: image.workspacePath })}）`,
  )
  const bytes = await stat(image.workspacePath).then((info) => info.size).catch(() => -1)
  assert.ok(bytes > 0, `镜像文件必须真实存在，实际 size=${bytes}`)
  assert.equal(
    image.workspacePath.startsWith(wsB),
    true,
    `镜像必须落在第二个会话自己的工作区里，实际 ${image.workspacePath}`,
  )
})

/* ================================================================== *
 * 结果阵形：Python 没返回图
 * ================================================================== */

test('TC-P4-09e Python 未返回任何图片：images 为空数组 + warning，不抛错（specs/08 §2.2）', async () => {
  const env = await makeArtifactEnv('p09e')
  const deps = plotDeps({
    config: env.config,
    artifacts: env.store,
    workspaceRoot: env.workspace,
    invokePython: async () => ({ ok: true, data: { layout: 'overlay', images: [] }, artifacts: [], warnings: [] }),
  })
  const result = await handlePlot({
    kind: 'timeseries',
    series: [{ inline: [1, 2, 3] }],
  }, deps)
  assert.deepEqual(result.images, [], 'images 永远数组：0 张时返回 []')
  assert.ok(
    result.warnings.some((line) => /未返回任何图片/.test(line)),
    `0 张图必须有 warning，实际 ${JSON.stringify(result.warnings)}`,
  )
})