// @ts-check
/**
 * `src/data/layout-probe.js` 的单元测试（specs/11 R21）。
 *
 * 背景：盲测里用户把 `~/data/CAMELS_US` 交给 `register_local`，上游要的是上一级
 * `~/data`；于是每次读取都拼成 `~/data/CAMELS_US/CAMELS_US/...` 找不到东西，
 * agent 只能反复试错。R21 要求这类确定性判断由插件完成。
 */

import assert from 'node:assert/strict'
import { expectPaths, expectPath } from '../support/paths.mjs'
import { describe, it } from 'node:test'

import { HydroToolError } from '../../src/bridge/errors.js'
import {
  probeDatasetRoot,
  probePublicRoot,
  probeSelfMadeRoot,
  rootCandidates,
} from '../../src/data/layout-probe.js'
import { canVerifyLayout, rootDirsFor, suffixesFor } from '../../src/data/layouts.js'
import { createFakeIo } from '../support/fake-io.mjs'
import { resolve } from 'node:path'

const CAMELS_DIRS = resolve('/Users/u/Projects/data')

/**
 * 造一个"官方 CAMELS 发布包"的目录形状（只造目录与一个标志文件）。
 *
 * @param {string} [root]
 * @returns {any}
 */
function camelsIo(root = CAMELS_DIRS) {
  const usgs = `${root}/CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2/usgs_streamflow`
  return createFakeIo({
    dirs: [
      root,
      `${root}/CAMELS_US`,
      `${root}/CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow`,
      `${root}/CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2`,
      usgs,
    ],
  })
}

describe('rootCandidates：祖先最多两级', () => {
  it('依次给出自身与两级祖先', () => {
    expectPaths(rootCandidates('/a/b/c'), [
      { path: '/a/b/c', how: 'as-given' },
      { path: '/a/b', how: 'ascend-1' },
      { path: '/a', how: 'ascend-2' },
    ])
  })

  it('根目录不会再上溯', () => {
    expectPaths(rootCandidates('/'), [{ path: '/', how: 'as-given' }])
  })
})

describe('layouts：表内容自洽', () => {
  it('登记了后缀的 reader 一定能验证布局', () => {
    for (const reader of ['camels_us', 'caravan', 'hysets', 'lamah_ce']) {
      assert.equal(canVerifyLayout(reader), true, reader)
      assert.ok(suffixesFor(reader).length > 0, reader)
    }
  })

  it('camels_us 的顶层目录名是 CAMELS_US（用于上溯判断）', () => {
    assert.deepEqual([...rootDirsFor('camels_us')], ['CAMELS_US'])
  })
})

describe('probePublicRoot：把路径换算成 reader 要的数据根', () => {
  it('TC-11-36 用户给的是数据集目录本身 → 上溯一层，并说明原因', async () => {
    const io = camelsIo()
    const result = await probePublicRoot({
      io,
      startPath: `${CAMELS_DIRS}/CAMELS_US`,
      reader: 'camels_us',
    })
    assert.equal(result.uri, CAMELS_DIRS)
    assert.equal(result.how, 'ascend-1')
    assert.equal(result.verified, true)
    assert.equal(result.matched, 'CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2/usgs_streamflow')
    assert.equal(result.hints.length, 1)
    assert.match(result.hints[0], /上一级/)
  })

  it('给对了就原样用（as-given），不加多余提示', async () => {
    const io = camelsIo()
    const result = await probePublicRoot({ io, startPath: CAMELS_DIRS, reader: 'camels_us' })
    assert.equal(result.uri, CAMELS_DIRS)
    assert.equal(result.how, 'as-given')
    assert.equal(result.verified, true)
    assert.deepEqual(result.hints, [])
  })

  it('指到了更深处（basin_dataset_public_v1p2）→ 锚点搜索反推出数据根', async () => {
    const io = camelsIo()
    const deep = `${CAMELS_DIRS}/CAMELS_US/basin_timeseries_v1p2_metForcing_obsFlow/basin_dataset_public_v1p2`
    const result = await probePublicRoot({ io, startPath: deep, reader: 'camels_us' })
    assert.equal(result.uri, CAMELS_DIRS)
    // basin_dataset_public_v1p2 → basin_timeseries_… → CAMELS_US → data：三层
    assert.equal(result.how, 'ascend-3')
    assert.equal(result.verified, true)
  })

  it('TC-11-37 路径完全不对 → 保留原路径但 verified:false，并说清期望结构', async () => {
    const io = createFakeIo({ dirs: ['/tmp/empty'] })
    const result = await probePublicRoot({ io, startPath: '/tmp/empty', reader: 'camels_us' })
    expectPath(result.uri, '/tmp/empty')
    assert.equal(result.verified, false)
    assert.match(result.hints.join(' '), /usgs_streamflow/)
  })

  it('没有核对过骨架的 reader：只按目录名推断，且如实标注未验证', async () => {
    const io = createFakeIo({ dirs: ['/data', '/data/Grdc'] })
    const result = await probePublicRoot({ io, startPath: '/data/Grdc', reader: 'grdc_caravan' })
    assert.equal(result.verified, false)
    expectPath(result.uri, '/data/Grdc')
  })
})

describe('probeSelfMadeRoot：找 attributes/attributes.csv', () => {
  /**
   * @param {string} root
   * @returns {any}
   */
  function selfmadeIo(root) {
    return createFakeIo({
      dirs: [`${root}/attributes`, `${root}/timeseries/1D`],
      files: { [`${root}/attributes/attributes.csv`]: 'basin_id,area\nb1,10\n' },
    })
  }

  it('TC-11-34 给的是父目录 → 下沉一层', async () => {
    const io = selfmadeIo('/data/my-basins')
    const result = await probeSelfMadeRoot({ io, startPath: '/data' })
    expectPath(result.uri, '/data/my-basins')
    assert.equal(result.how, 'descend-1')
    assert.equal(result.verified, true)
    assert.match(result.hints[0], /attributes\.csv/)
  })

  it('TC-11-35 两个候选 → INVALID_INPUT 并列出候选，不写任何东西', async () => {
    const io = createFakeIo({
      dirs: ['/data', '/data/a/attributes', '/data/b/attributes'],
      files: {
        '/data/a/attributes/attributes.csv': 'basin_id,area\nb1,10\n',
        '/data/b/attributes/attributes.csv': 'basin_id,area\nb1,10\n',
      },
    })
    await assert.rejects(
      async () => probeSelfMadeRoot({ io, startPath: '/data' }),
      (error) => {
        assert.ok(error instanceof HydroToolError)
        assert.equal(error.code, 'INVALID_INPUT')
        expectPaths(error.details?.candidates, ['/data/a', '/data/b'])
        return true
      },
    )
    assert.equal(io.ops.filter((entry) => entry.op === 'writeFile').length, 0)
  })

  it('给的是数据集目录本身 → as-given', async () => {
    const io = selfmadeIo('/data/my-basins')
    const result = await probeSelfMadeRoot({ io, startPath: '/data/my-basins' })
    assert.equal(result.how, 'as-given')
    assert.equal(result.verified, true)
  })

  it('给的是数据集内部子目录 → 上溯一层', async () => {
    const io = selfmadeIo('/data/my-basins')
    const result = await probeSelfMadeRoot({ io, startPath: '/data/my-basins/timeseries' })
    expectPath(result.uri, '/data/my-basins')
    assert.equal(result.how, 'ascend-1')
    assert.equal(result.verified, true)
  })
})

describe('probeDatasetRoot：按 reader 分派', () => {
  it('自制 reader 走 attributes 探测', async () => {
    const io = createFakeIo({
      dirs: ['/data/x/attributes', '/data/x/timeseries/1D'],
      files: { '/data/x/attributes/attributes.csv': 'basin_id,area\nb1,10\n' },
    })
    const result = await probeDatasetRoot({
      io,
      startPath: '/data/x',
      reader: 'selfmade',
      publicAlias: false,
    })
    expectPath(result.uri, '/data/x')
    assert.equal(result.verified, true)
  })

  it('station 等 reader 不做猜测，原样使用并说明', async () => {
    const io = createFakeIo({ dirs: ['/data/station'] })
    const result = await probeDatasetRoot({
      io,
      startPath: '/data/station',
      reader: 'station',
      publicAlias: false,
    })
    expectPath(result.uri, '/data/station')
    assert.equal(result.verified, false)
    assert.match(result.hints.join(' '), /上游包决定/)
  })

  it('相对路径 → INVALID_INPUT（不能让探测结果依赖进程 cwd）', async () => {
    const io = createFakeIo({})
    await assert.rejects(
      async () => probeDatasetRoot({ io, startPath: 'data/x', reader: 'selfmade', publicAlias: false }),
      (error) => {
        assert.ok(error instanceof HydroToolError)
        assert.equal(error.code, 'INVALID_INPUT')
        return true
      },
    )
  })
})