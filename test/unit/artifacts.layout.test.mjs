// @ts-check
/**
 * artifacts/layout.js 单元测试 —— specs/03 的 TC-03-08 … TC-03-12。
 *
 * 纯逻辑用例：不需要 io、不需要文件系统。
 */

import { test } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import {
  artifactRoot,
  normalizeDatasetId,
  parseArtifactId,
  resolveArtifactDir,
  sanitizeSegment,
} from '../../src/artifacts/layout.js'
import { HydroToolError } from '../../src/bridge/errors.js'

/** 与 ResolvedConfig 兼容的最小配置。 */
const CONFIG = { dataRoot: '/data', cacheRoot: '/cache', stateRoot: '/state' }

/** 合法 content-key（64 hex）。 */
const KEY = `sha256:${'a1b2c3d4'.padEnd(64, '0')}`
const KEY8 = 'a1b2c3d4'

/* ------------------------------------------------------------------ *
 * TC-03-08 / 09：段净化
 * ------------------------------------------------------------------ */

test('TC-03-08 sanitizeSegment 规范化：小写、非法字符→-、折叠、首尾修剪', () => {
  assert.equal(sanitizeSegment('DEMO'), 'demo')
  assert.equal(sanitizeSegment('001'), '001')
  assert.equal(sanitizeSegment('_multi'), '_multi')
  assert.equal(sanitizeSegment('a  b'), 'a-b')
  assert.equal(sanitizeSegment('a__b'), 'a__b', '下划线是合法字符')
  assert.equal(sanitizeSegment('..a..'), 'a')
})

test('TC-03-08b 空值与全非法输入 → `_`', () => {
  assert.equal(sanitizeSegment(''), '_')
  assert.equal(sanitizeSegment('   '), '_')
  assert.equal(sanitizeSegment('***'), '_')
})

test('TC-03-08c 超长段截断并接 8 位哈希，且同一输入稳定', () => {
  const long = 'x'.repeat(200)
  const first = sanitizeSegment(long)
  const second = sanitizeSegment(long)
  assert.equal(first, second)
  assert.ok(first.length <= 64, `截断后长度应 ≤64，实际 ${first.length}`)
  assert.match(first, /^x+-[0-9a-f]{8}$/)
})

test('TC-03-09 段含路径分隔符 / `..` / 控制字符 → INVALID_INPUT（拒绝而非净化）', () => {
  for (const value of ['a/b', 'a\\b', '..', '.', 'a\u0000b', '../etc']) {
    assert.throws(
      () => sanitizeSegment(value),
      (error) => {
        assert.ok(error instanceof HydroToolError, `${JSON.stringify(value)} 应抛 HydroToolError`)
        assert.equal(error.code, 'INVALID_INPUT')
        return true
      },
      `应拒绝 ${JSON.stringify(value)}`,
    )
  }
})

/* ------------------------------------------------------------------ *
 * TC-03-10 / 11：槽位布局
 * ------------------------------------------------------------------ */

test('TC-03-10 单流域槽位：目录形状与 artifactId', () => {
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY,
    scope: 'single-basin',
  })
  expectPath(artifactRoot(CONFIG), join('/data', 'artifacts'))
  expectPath(location.dir, join('/data', 'artifacts', 'demo', '001', 'plot', `timeseries-${KEY8}`))
  assert.equal(location.artifactId, `demo/001/plot/timeseries-${KEY8}`)
  assert.equal(location.key8, KEY8)
  assert.equal(location.scope, undefined, 'scope 不是返回值的一部分')

  const fromBareHex = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    contentKey: KEY8.padEnd(64, '0'),
  })
  assert.equal(fromBareHex.dir, location.dir, '裸 hex 与 sha256: 前缀等价')
})

test('TC-03-11 跨流域用 _multi；scope 与 basin 不一致 → INVALID_INPUT', () => {
  const multi = resolveArtifactDir({
    config: CONFIG,
    dataset: 'demo',
    basin: '_multi',
    className: 'plot',
    kind: 'ecdf',
    contentKey: KEY,
    scope: 'multi-basin',
  })
  expectPath(multi.dir, join('/data', 'artifacts', 'demo', '_multi', 'plot', `ecdf-${KEY8}`))

  assert.throws(
    () =>
      resolveArtifactDir({
        config: CONFIG,
        dataset: 'demo',
        basin: '001',
        className: 'plot',
        kind: 'ecdf',
        contentKey: KEY,
        scope: 'multi-basin',
      }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'INVALID_INPUT')
      return true
    },
  )
  assert.throws(
    () =>
      resolveArtifactDir({
        config: CONFIG,
        dataset: 'demo',
        basin: '_multi',
        className: 'plot',
        kind: 'ecdf',
        contentKey: KEY,
        scope: 'single-basin',
      }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-03-11b 非法 content-key 形状 → INVALID_INPUT', () => {
  assert.throws(
    () =>
      resolveArtifactDir({
        config: CONFIG,
        dataset: 'demo',
        basin: '001',
        className: 'plot',
        kind: 'timeseries',
        contentKey: 'sha256:zzzz',
      }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'INVALID_INPUT')
      return true
    },
  )
})

test('TC-03-12 parseArtifactId 往返一致；非法返回 null；_adhoc 两段 dataset', () => {
  const plain = parseArtifactId(`demo/001/plot/timeseries-${KEY8}`)
  assert.deepEqual(plain, {
    dataset: 'demo',
    basin: '001',
    className: 'plot',
    kind: 'timeseries',
    key8: KEY8,
  })

  const adhoc = parseArtifactId(`_adhoc/9f8e7d6c/001/plot/ecdf-${KEY8}`)
  assert.deepEqual(adhoc, {
    dataset: '_adhoc/9f8e7d6c',
    basin: '001',
    className: 'plot',
    kind: 'ecdf',
    key8: KEY8,
  })

  for (const broken of ['', 'demo/001/plot', 'demo/001/plot/timeseries', 'a/b/c/d/e/f', 42]) {
    assert.equal(parseArtifactId(/** @type {any} */ (broken)), null, `应返回 null：${JSON.stringify(broken)}`)
  }
})

test('TC-03-12b dataset 解析：合法原样、非法 hash 化', () => {
  assert.equal(normalizeDatasetId('demo-selfmade'), 'demo-selfmade')
  assert.equal(normalizeDatasetId('a'), 'a')
  const hashed = normalizeDatasetId('DEMO 中文')
  assert.match(hashed, /^ds-[0-9a-f]{8}$/)
  assert.equal(normalizeDatasetId('DEMO 中文'), hashed, '同一输入稳定')
  assert.match(normalizeDatasetId(''), /^ds-[0-9a-f]{8}$/)
})

test('TC-03-12c _adhoc 形态的 dataset 段透传到 artifactId', () => {
  const location = resolveArtifactDir({
    config: CONFIG,
    dataset: '_adhoc/9f8e7d6c',
    basin: '001',
    className: 'plot',
    kind: 'ecdf',
    contentKey: KEY,
  })
  assert.equal(location.artifactId, `_adhoc/9f8e7d6c/001/plot/ecdf-${KEY8}`)
  assert.deepEqual(parseArtifactId(location.artifactId), {
    dataset: '_adhoc/9f8e7d6c',
    basin: '001',
    className: 'plot',
    kind: 'ecdf',
    key8: KEY8,
  })
})

/* ------------------------------------------------------------------ *
 * TC-03-21 / 22：artifactsDir 双空间迁移（specs/10 §2.1 / specs/02 R2a）
 *
 * 产物是用户资产，必须落在静态仓库 `<hydrosystemRoot>/artifacts`，
 * 而不是插件空间 `<dataRoot>/artifacts`（后者随插件卸载消失）。
 * ------------------------------------------------------------------ */

test('TC-03-21 配置了 artifactsDir 时优先使用它', () => {
  const config = { dataRoot: '/data', hydrosystemRoot: '/repo', artifactsDir: '/repo/artifacts' }
  expectPath(artifactRoot(config), '/repo/artifacts')
})

test('TC-03-21b 未配置 artifactsDir 时回退 dataRoot/artifacts（向后兼容旧布局与旧测试）', () => {
  expectPath(artifactRoot({ dataRoot: '/data' }), join('/data', 'artifacts'))
  expectPath(artifactRoot({ dataRoot: '/data', artifactsDir: '' }), join('/data', 'artifacts'))
  expectPath(artifactRoot({ dataRoot: '/data', artifactsDir: '   ' }), join('/data', 'artifacts'))
})

test('TC-03-21c artifactsDir 为数字/对象等非字符串时不得静默变成路径', () => {
  expectPath(artifactRoot(/** @type {any} */ ({ dataRoot: '/data', artifactsDir: 42 })), join('/data', 'artifacts'))
})

test('TC-03-22 既无 artifactsDir 又无 dataRoot → INTERNAL', () => {
  assert.throws(
    () => artifactRoot(/** @type {any} */ ({})),
    (error) => {
      assert.ok(error instanceof HydroToolError)
      assert.equal(error.code, 'INTERNAL')
      return true
    },
  )
})

test('TC-03-22b artifactsDir 存在时即使没有 dataRoot 也能定位产物根', () => {
  expectPath(artifactRoot({ artifactsDir: '/repo/artifacts' }), '/repo/artifacts')
})
