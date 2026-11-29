// @ts-check
/**
 * 工作区镜像的真实场景健壮性测试 —— specs/03 §3.4（TC-P4-05 / 06 / 18b / 19）。
 *
 * 镜像的铁律是"失败只 warn，绝不影响产物库"，因此这里重点看两件事：
 *   1. 外部世界有问题（只读、旧文件、目录被删）时，是否**安全**（不抛错、不越界）；
 *   2. 镜像路径与 spec 契约是否一致（multi-basin 的 basin 段、mirrorDir 边界）。
 *
 * 临时文件全部在 `test/robustness-p4/.tmp/`，本文件结束时递归删除。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { mirrorArtifact } from '../../src/artifacts/mirror.js'
import { createNodeIo } from '../../src/bridge/node-io.js'
import {
  cleanupTmp,
  errnoError,
  freshDir,
  prepareTmp,
  withFaults,
} from './helpers.mjs'

before(prepareTmp)
after(cleanupTmp)

const KEY8 = 'deadbeef'

/**
 * 造一份"已提交的 plot 产物"（槽位目录 + figure.png）与对应 meta。
 *
 * @param {string} base
 * @param {object} [options]
 * @param {string} [options.dataset]
 * @param {string} [options.basins] - 逗号分隔
 * @param {string} [options.className]
 * @param {string} [options.bytes]
 * @returns {Promise<{meta: any, artifactDir: string, workspace: string}>}
 */
async function makePlotArtifact(base, {
  dataset = 'demo',
  basins = '001',
  className = 'plot',
  bytes = 'PNG-BYTES',
} = {}) {
  const basinList = basins.split(',')
  const basinSegment = basinList.length > 1 ? '_multi' : basinList[0]
  const artifactId = `${dataset}/${basinSegment}/${className}/timeseries-${KEY8}`
  const artifactDir = join(base, 'artifacts', ...artifactId.split('/'))
  await mkdir(artifactDir, { recursive: true })
  await writeFile(join(artifactDir, 'figure.png'), bytes, 'utf8')
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  return {
    artifactDir,
    workspace,
    meta: {
      schemaVersion: 1,
      artifactId,
      class: className,
      kind: 'timeseries',
      dataset,
      basins: basinList,
      scope: basinList.length > 1 ? 'multi-basin' : 'single-basin',
      createdAt: '2026-01-01T00:00:00.000Z',
      contentKey: `sha256:${KEY8}${'0'.repeat(56)}`,
      files: [{ name: 'figure.png', bytes: Buffer.byteLength(bytes, 'utf8') }],
    },
  }
}

/** 镜像配置（默认 `<ws>/.dsh-hydrosystem`）。 */
function mirrorConfig(overrides = {}) {
  return { dataRoot: '/unused', mirrorPlots: true, ...overrides }
}

/* ================================================================== *
 * A5. 镜像目标目录的脏状态
 * ================================================================== */

test('TC-P4-05a 镜像目标已有同名旧文件：大小不同则覆盖，大小相同则按幂等跳过', async () => {
  const base = await freshDir('m05a')
  const { meta, artifactDir, workspace } = await makePlotArtifact(base)
  const io = createNodeIo()
  const target = join(workspace, '.dsh-hydrosystem', 'plot', 'demo', '001', `timeseries-${KEY8}.png`)

  // 1) 旧文件比新产物大 → 必须覆盖成正确内容。
  await mkdir(join(workspace, '.dsh-hydrosystem', 'plot', 'demo', '001'), { recursive: true })
  await writeFile(target, 'STALE-AND-LONGER-CONTENT', 'utf8')
  const first = await mirrorArtifact({
    config: mirrorConfig(), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(first.mirrored, true)
  assert.equal(await readFile(target, 'utf8'), 'PNG-BYTES', '旧文件必须被正确覆盖')

  // 2) 有人手工把镜像文件改成"同样大小、不同内容" → 依 spec §3.4 幂等规则不重写（PIN）。
  await writeFile(target, 'XNG-BYTES', 'utf8') // 与 'PNG-BYTES' 等长（9 字节）
  const second = await mirrorArtifact({
    config: mirrorConfig(), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(second.mirrored, true)
  assert.equal(
    await readFile(target, 'utf8'),
    'XNG-BYTES',
    'spec §3.4：目标存在且大小一致 → 跳过（镜像只是便利副本，权威副本在产物库）',
  )
})

test('TC-P4-05b 工作区只读：镜像失败只写 warnings，绝不抛错', async () => {
  const base = await freshDir('m05b')
  const { meta, artifactDir, workspace } = await makePlotArtifact(base)
  const io = createNodeIo()
  const readOnlyIo = withFaults(io, {
    mkdir: async (original, path) => {
      if (String(path).startsWith(workspace)) throw errnoError('EACCES', 'EACCES: permission denied, mkdir')
      return original(path)
    },
  })

  let result
  await assert.doesNotReject(async () => {
    result = await mirrorArtifact({
      config: mirrorConfig(), io: readOnlyIo, meta, artifactDir, workspaceRoot: workspace, enabled: true,
    })
  }, '镜像失败必须降级为 warning，不得让工具调用失败（specs/03 §3.4）')

  assert.equal(result.mirrored, false)
  assert.equal(result.workspacePath, undefined, '没镜像成功就不能给 workspacePath')
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /镜像目录创建失败/, `warning 必须说明是镜像目录建不出来：${result.warnings[0]}`)
  assert.match(result.warnings[0], /不影响产物库/, 'warning 必须说明不影响权威副本')
})

test('TC-P4-05c [BOUNDARY] mirrorDir 越出工作区：跳过 + warning，绝不写到工作区外', async () => {
  const base = await freshDir('m05c')
  const { meta, artifactDir, workspace } = await makePlotArtifact(base)
  const io = createNodeIo()

  // 1) 绝对路径落在工作区外 → 跳过（specs/03 §3.4 边界条款 B7）。
  const absoluteOut = join(base, 'mirror-absolute')
  const first = await mirrorArtifact({
    config: mirrorConfig({ mirrorDir: absoluteOut }), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(first.mirrored, false, '工作区外的绝对 mirrorDir 不得写入')
  assert.equal(await io.fs.exists(absoluteOut), false, '越界目录不得被创建')
  assert.ok(
    first.warnings.some((line) => /越出会话工作区|镜像跳过/.test(line)),
    `跳过必须写可读 warning，实际：${JSON.stringify(first.warnings)}`,
  )

  // 2) 相对路径带 `..` → 解析后在工作区外，同样跳过。
  const second = await mirrorArtifact({
    config: mirrorConfig({ mirrorDir: '../mirror-relative-out' }), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(second.mirrored, false, '`..` 逃出工作区必须被挡住')
  assert.equal(
    await io.fs.exists(join(base, 'mirror-relative-out')),
    false,
    '越界目录不得被创建',
  )

  // 3) 工作区内的绝对 mirrorDir 仍然允许（不是禁止绝对路径，只禁止越界）。
  const insideOut = join(workspace, 'figures')
  const third = await mirrorArtifact({
    config: mirrorConfig({ mirrorDir: insideOut }), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(third.mirrored, true, '工作区内的镜像目录必须照常工作')
  assert.equal(relative(workspace, third.workspacePath).startsWith('..'), false)
})

test('TC-P4-06 用户改过 .gitignore：镜像不得覆盖', async () => {
  const base = await freshDir('m06')
  const { meta, artifactDir, workspace } = await makePlotArtifact(base)
  const io = createNodeIo()
  const gitignore = join(workspace, '.dsh-hydrosystem', '.gitignore')
  await mkdir(join(workspace, '.dsh-hydrosystem'), { recursive: true })
  await writeFile(gitignore, '# 用户自己维护的忽略规则\n*.cache\n', 'utf8')

  const result = await mirrorArtifact({
    config: mirrorConfig(), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(result.mirrored, true)
  assert.equal(
    await readFile(gitignore, 'utf8'),
    '# 用户自己维护的忽略规则\n*.cache\n',
    '已存在的 .gitignore 必须原样保留（specs/03 §3.4：首次创建才写）',
  )
})

/* ================================================================== *
 * 镜像路径与 spec 布局的一致性
 * ================================================================== */

test('TC-P4-20 [RED] 多流域产物（_multi）的镜像 basin 段必须是 _multi，而不是 basins[0]', async () => {
  const base = await freshDir('m18b')
  const { meta, artifactDir, workspace } = await makePlotArtifact(base, { basins: 'b1,b2' })
  assert.equal(meta.artifactId.split('/')[1], '_multi', '前置：产物本身是 _multi 槽位')

  const io = createNodeIo()
  const result = await mirrorArtifact({
    config: mirrorConfig(), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })
  assert.equal(result.mirrored, true)
  const rel = relative(join(workspace, '.dsh-hydrosystem'), result.workspacePath).split('\\').join('/')
  assert.equal(
    rel,
    `plot/demo/_multi/timeseries-${KEY8}.png`,
    'specs/03 §3.4 规定镜像路径为 <class>/<dataset>/<basin>/<kind>-<key8>.<ext>；'
      + '跨流域产物的 basin 段是 _multi。当前把 basins[0]（b1）写进路径：'
      + `实际 ${rel}`,
  )
})

/* ================================================================== *
 * D19. 会话工作区被删除
 * ================================================================== */

test('TC-P4-19 [RED] workspaceRoot 已被删除：镜像不得把整个工作区目录树重新创建出来', async () => {
  const base = await freshDir('m19')
  const { meta, artifactDir, workspace } = await makePlotArtifact(base)
  const io = createNodeIo()
  await rm(workspace, { recursive: true, force: true })
  assert.equal(await io.fs.exists(workspace), false, '前置：工作区已删除')

  const result = await mirrorArtifact({
    config: mirrorConfig(), io, meta, artifactDir, workspaceRoot: workspace, enabled: true,
  })

  assert.equal(
    await io.fs.exists(workspace),
    false,
    '工作区不存在时，镜像的 mkdir -p 会静默复活整棵目录树；'
      + `实际重建了 ${workspace}（mirrored=${result.mirrored}）`,
  )
  assert.ok(
    result.warnings.some((line) => /工作区|不存在/.test(line)),
    `跳过镜像必须写一条可读 warning，实际：${JSON.stringify(result.warnings)}`,
  )
})
