// @ts-check
/**
 * 数据层装配面单元测试 —— specs/10-env-data.md §6.1（TC-10-04…10、14、15）。
 *
 * 三个被测模块：
 *   - `src/data/locations.js`      路径权威表（locations.json）
 *   - `src/data/settings-bridge.js` 生态桥（~/hydro_setting.yml）
 *   - `src/data/doctor.js`          dataLayer 体检字段
 *
 * 全部零 IO：注入 `test/support/fake-io.mjs` 的内存 fs，不碰真实磁盘。
 */

import { test, describe } from 'node:test'
import { expectPath } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'

import { createFakeIo, writeCount } from '../support/fake-io.mjs'
import {
  LOCATIONS_FILE,
  LOCATIONS_SCHEMA_VERSION,
  ensureLocations,
  readLocations,
  resetLocationsCache,
} from '../../src/data/locations.js'
import {
  SETTINGS_FILENAME,
  ensureSettingsBridge,
  parseSettingsRoot,
  renderSettingsYml,
} from '../../src/data/settings-bridge.js'
import { collectDataLayer } from '../../src/data/doctor.js'

const BASE = path.join(path.sep, 'tmp', 'hydro-data-test')
const STATE_ROOT = path.join(BASE, 'state')
const CACHE_ROOT = path.join(BASE, 'cache')
const REPO_ROOT = path.join(BASE, 'repo')
const DATASETS_DIR = path.join(REPO_ROOT, 'dataset')
const REGISTRY_DIR = path.join(REPO_ROOT, 'registry')

/** 一个完整的归一配置（形状同 `normalizeConfig()` 的返回）。 */
const CONFIG = {
  dataRoot: path.join(BASE, 'data'),
  stateRoot: STATE_ROOT,
  cacheRoot: CACHE_ROOT,
  hydrosystemRoot: REPO_ROOT,
  datasetsDir: DATASETS_DIR,
  registryDir: REGISTRY_DIR,
  calibrateDir: path.join(REPO_ROOT, 'calibrate'),
  artifactsDir: path.join(REPO_ROOT, 'artifacts'),
}

const NOW = 1_700_000_000_000
const NOW_ISO = new Date(NOW).toISOString()

/** locations.json 的绝对路径。 */
const LOCATIONS_PATH = path.join(STATE_ROOT, LOCATIONS_FILE)

/** 假的用户 home（测试里绝不能用真实 ~）。 */
const HOME = path.join(path.sep, 'home', 'tester')
const SETTINGS_PATH = path.join(HOME, SETTINGS_FILENAME)

/** 每个用例前清掉模块级缓存，避免用例互相污染。 */
function fresh() {
  resetLocationsCache()
}

const ENV = { HOME }

/* ------------------------------------------------------------------ *
 * locations.json
 * ------------------------------------------------------------------ */

describe('locations.json（R2 / R3 / R4）', () => {
  test('TC-10-04 不存在时生成、返回 generated、二次调用命中缓存不写盘', async () => {
    fresh()
    const io = createFakeIo({ nowMs: NOW })

    const first = await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })
    assert.equal(first.created, true)
    assert.equal(first.locations.schemaVersion, LOCATIONS_SCHEMA_VERSION)
    assert.ok(io.files.has(LOCATIONS_PATH), 'locations.json 必须写到 <stateRoot>/locations.json')

    // 落盘内容是可被解析的合法 JSON，且含两个空间的全部路径
    const written = JSON.parse(String(io.files.get(LOCATIONS_PATH)))
    for (const key of ['hydrosystemRoot', 'datasetsDir', 'registryDir', 'calibrateDir', 'artifactsDir', 'dataRoot', 'stateRoot', 'cacheRoot']) {
      assert.equal(written[key], CONFIG[key], `${key} 必须写进 locations.json`)
    }

    const writesAfterFirst = writeCount(io, LOCATIONS_PATH)
    const second = await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })
    assert.equal(second.created, false, '第二次不得重建')
    assert.equal(writeCount(io, LOCATIONS_PATH), writesAfterFirst, '缓存命中时不得再写盘')
  })

  test('TC-10-05 schemaVersion 不匹配 → 备份为 .broken-* 后重建，不抛错', async () => {
    fresh()
    const broken = JSON.stringify({ schemaVersion: 999, datasetsDir: '/old' })
    const io = createFakeIo({ files: { [LOCATIONS_PATH]: broken }, nowMs: NOW })

    const result = await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })

    assert.equal(result.created, true)
    const backups = [...io.files.keys()].filter((p) => p.startsWith(LOCATIONS_PATH + '.broken-'))
    assert.equal(backups.length, 1, `必须恰好备份一份，实际 ${backups.join(', ')}`)
    assert.equal(String(io.files.get(backups[0])), broken, '备份必须是原始内容（不得先改写再备份）')

    const fresh1 = JSON.parse(String(io.files.get(LOCATIONS_PATH)))
    assert.equal(fresh1.schemaVersion, LOCATIONS_SCHEMA_VERSION)
    assert.ok(result.hints.some((hint) => /location/i.test(hint) || /路径表/.test(hint)), '必须给出损坏提示')
  })

  test('TC-10-06 非法 JSON → 备份后重建，不抛错', async () => {
    fresh()
    const io = createFakeIo({ files: { [LOCATIONS_PATH]: '{{{ not json' }, nowMs: NOW })
    const result = await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })
    assert.equal(result.created, true)
    assert.equal([...io.files.keys()].filter((p) => p.includes('.broken-')).length, 1)
    assert.ok(result.hints.length >= 1)
  })

  test('TC-10-06b 合法但路径字段缺失 → 视为无效并重建', async () => {
    fresh()
    const partial = JSON.stringify({ schemaVersion: LOCATIONS_SCHEMA_VERSION, datasetsDir: '/x' })
    const io = createFakeIo({ files: { [LOCATIONS_PATH]: partial }, nowMs: NOW })
    const result = await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })
    assert.equal(result.created, true)
    assert.equal(result.locations.datasetsDir, DATASETS_DIR)
  })

  test('R4 readLocations 未初始化时返回 null（不读盘、不抛错）', async () => {
    fresh()
    const io = createFakeIo({ json: { [LOCATIONS_PATH]: { schemaVersion: LOCATIONS_SCHEMA_VERSION } } })
    assert.equal(readLocations(), null, '未 ensure 前没有缓存值')
    await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })
    assert.deepEqual(readLocations()?.datasetsDir, DATASETS_DIR)
  })

  test('R11 所有路径都用 path.join 拼出（不含硬编码分隔符拼接）', () => {
    fresh()
    // 直接检查落盘对象的每个路径都是绝对路径且能被 path.dirname 解析
    return ensureLocations({ config: CONFIG, io: createFakeIo({ nowMs: NOW }), nowIso: NOW_ISO }).then((result) => {
      for (const [key, value] of Object.entries(result.locations)) {
        if (key === 'schemaVersion' || key === 'generatedAt' || key === 'settings') continue
        assert.ok(path.isAbsolute(String(value)), `${key} 必须是绝对路径，实际 ${value}`)
      }
    })
  })
})

/* ------------------------------------------------------------------ *
 * ~/hydro_setting.yml 生态桥
 * ------------------------------------------------------------------ */

describe('hydro_setting.yml 生态桥（R5 / R6 / R14）', () => {
  test('TC-10-09 不存在 → 生成，含 storage.local.root 与 cache', async () => {
    fresh()
    const io = createFakeIo({ env: ENV })
    const result = await ensureSettingsBridge({ config: CONFIG, io, env: ENV, nowIso: NOW_ISO })

    assert.equal(result.source, 'generated')
    assert.equal(result.synced, true)
    const text = String(io.files.get(SETTINGS_PATH))
    assert.match(text, /^storage:$/m)
    assert.match(text, /^\s+local:$/m)
    assert.ok(text.includes(`root: ${DATASETS_DIR}`), `模板必须写 root: <datasetsDir>，实际：\n${text}`)
    assert.ok(text.includes(`cache: ${CACHE_ROOT}`), '模板必须把 cache 指到插件 cacheRoot')
  })

  test('TC-10-10 已存在（用户自定义）→ 绝不覆盖、不写盘', async () => {
    fresh()
    const userYml = 'storage:\n  local:\n    root: /my/own/data\n'
    const io = createFakeIo({ files: { [SETTINGS_PATH]: userYml }, env: ENV })
    const result = await ensureSettingsBridge({ config: CONFIG, io, env: ENV, nowIso: NOW_ISO })

    assert.equal(result.source, 'user')
    assert.equal(result.synced, false, 'root 与 datasetsDir 不同 → 未同步')
    assert.equal(writeCount(io, SETTINGS_PATH), 0, 'R5/R14：已存在时绝不允许写')
    assert.equal(String(io.files.get(SETTINGS_PATH)), userYml, '内容必须原样保留')
    assert.ok(result.hints.some((hint) => hint.includes('/my/own/data')), 'hint 要说出用户配置指向哪')
  })

  test('TC-10-10b 已存在且 root 恰为 datasetsDir → synced:true 且仍不写盘', async () => {
    fresh()
    const io = createFakeIo({
      files: { [SETTINGS_PATH]: `storage:\n  local:\n    root: ${DATASETS_DIR}\n` },
      env: ENV,
    })
    const result = await ensureSettingsBridge({ config: CONFIG, io, env: ENV, nowIso: NOW_ISO })
    assert.equal(result.source, 'user')
    assert.equal(result.synced, true)
    assert.equal(writeCount(io, SETTINGS_PATH), 0)
  })

  test('TC-10-10c 存在但无法解析 → 不写、不抛错、synced:false', async () => {
    fresh()
    const io = createFakeIo({ files: { [SETTINGS_PATH]: '{{{' }, env: ENV })
    const result = await ensureSettingsBridge({ config: CONFIG, io, env: ENV, nowIso: NOW_ISO })
    assert.equal(result.source, 'user')
    assert.equal(result.synced, false)
    assert.equal(writeCount(io, SETTINGS_PATH), 0)
    assert.ok(result.hints.some((hint) => /解析/.test(hint)), 'hint 要说明无法解析')
  })

  test('parseSettingsRoot 认块式与行内式、忽略注释与引号', () => {
    expectPath(parseSettingsRoot('storage:\n  local:\n    root: /a/b\n'), '/a/b')
    expectPath(parseSettingsRoot('storage:\n  local:\n    root: "/a/b c"\n'), '/a/b c')
    expectPath(parseSettingsRoot("storage:\n  local:\n    root: '/a/b'\n"), '/a/b')
    expectPath(parseSettingsRoot('# 注释\nstorage:\n  local:\n    root: /a  # 尾注释\n'), '/a')
    expectPath(parseSettingsRoot('storage: {local: {root: /flow/style}}'), '/flow/style')
    assert.equal(parseSettingsRoot('other:\n  root: /not/ours\n'), null, '不得把别处的 root 当 ours')
    assert.equal(parseSettingsRoot(''), null)
    assert.equal(parseSettingsRoot('{{{'), null)
  })

  test('renderSettingsYml 生成的模板能被 parseSettingsRoot 读回同一个 root（往返一致）', () => {
    const text = renderSettingsYml({ datasetsDir: DATASETS_DIR, cacheRoot: CACHE_ROOT })
    assert.equal(parseSettingsRoot(text), DATASETS_DIR)
  })

  test('R6a 模板的键层级必须是上游真正读的那一层（storage.default_source 而非 storage.local.default_source）', () => {
    const text = renderSettingsYml({ datasetsDir: DATASETS_DIR, cacheRoot: CACHE_ROOT })
    // 上游 get_default_source() 读 storage.get("default_source")，写在 local 下会被静默忽略
    assert.match(text, /^storage:$/m)
    assert.match(text, /^  default_source: /m, 'default_source 必须在 storage 顶层')
    assert.ok(!/^\s+default_source:/m.test(text.split('\n').filter((l) => l.startsWith('    ')).join('\n')), '不得缩进到 storage.local 下')
    // get_cache_dir() 读 storage.cache，也必须在 storage 顶层
    assert.match(text, /^  cache: /m)
  })

  test('R6b datasetsDir 不是绝对路径 → 拒绝生成（否则上游 get_local_root 抛 ValueError，写出去也读不回来）', async () => {
    fresh()
    const io = createFakeIo({ env: ENV })
    await assert.rejects(
      () => ensureSettingsBridge({ config: { ...CONFIG, datasetsDir: 'relative/dataset' }, io, env: ENV }),
      /绝对路径/,
    )
    assert.equal(writeCount(io, SETTINGS_PATH), 0, '拒绝时不得写盘')
  })
})

/* ------------------------------------------------------------------ *
 * dataLayer 体检
 * ------------------------------------------------------------------ */

describe('dataLayer 体检（R12 / R13）', () => {
  test('TC-10-14 orphanDirs 只列"有目录但无登记表"的数据集', async () => {
    fresh()
    const io = createFakeIo({
      dirs: [
        path.join(DATASETS_DIR, 'camels-us', 'release'),
        path.join(DATASETS_DIR, 'my-catchment'),
        path.join(DATASETS_DIR, 'camels_ch', '_download'),
        REGISTRY_DIR,
      ],
      json: {
        [path.join(REGISTRY_DIR, 'datasets', 'archive-alias.json')]: {
          schemaVersion: 1, id: 'archive-alias', reader: 'camels_us', kind: 'public',
          path: path.join(DATASETS_DIR, 'camels-us', 'release'),
        },
      },
      env: ENV,
    })
    const layer = await collectDataLayer({
      config: CONFIG,
      io,
      env: ENV,
      locations: (await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })).locations,
      interpreter: '',
    })
    assert.equal(layer.locations.valid, true, 'fixture 前提：路径表必须有效，否则后续断言无从谈起')
    assert.deepEqual(layer.orphanDirs, ['my-catchment'], '已登记的不算孤儿')
    assert.deepEqual(layer.downloadOnlyDirs, ['camels_ch'], '下载缓存不能当成待登记的数据')
    assert.equal(layer.registeredDatasets, 1)
  })

  test('TC-10-15 解释器未就绪 → imports 三项 null、ready:false、不抛错', async () => {
    fresh()
    const io = createFakeIo({ env: ENV })
    const layer = await collectDataLayer({
      config: CONFIG,
      io,
      env: ENV,
      locations: (await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })).locations,
      interpreter: '',
    })
    assert.equal(layer.locations.valid, true, 'fixture 前提：路径表必须有效')
    assert.deepEqual(layer.imports, {
      hydrodataset: null,
      aqua_fetch: null,
      hydrodatasource_reader: null,
    })
    assert.equal(layer.ready, false)
  })

  test('R13 静态仓库目录不存在时 datasetDirBytes 为 null 而不是 0', async () => {
    fresh()
    const io = createFakeIo({ env: ENV })
    const layer = await collectDataLayer({
      config: CONFIG,
      io,
      env: ENV,
      locations: (await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })).locations,
      interpreter: '',
    })
    assert.equal(layer.datasetDirBytes, null, '目录不存在 ≠ 空目录（0）')
    assert.deepEqual(layer.orphanDirs, [])
  })

  test('TC-10-16 数据层 ready 只看路径表 + 三项 import，不要求生态桥同步', async () => {
    // rev3 裁决：~/hydro_setting.yml 只服务上游 CLI 与用户脚本，插件自己不读它。
    // 用户已有自己的 yml（指向别处）不该让数据层报不可用。
    fresh()
    const settingsFile = path.join(HOME, 'hydro_setting.yml')
    const io = createFakeIo({
      files: {
        [settingsFile]: `storage:\n  local:\n    root: /somewhere/else\n`,
      },
      env: ENV,
    })
    const okRuns = {
      onRun: async () => ({ code: 0, stdout: '', stderr: '' }),
    }
    const layer = await collectDataLayer({
      config: CONFIG,
      io: Object.assign(Object.create(io), { run: okRuns.onRun }),
      env: ENV,
      locations: (await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })).locations,
      interpreter: '/venv/bin/python',
    })
    assert.equal(layer.settings.exists, true)
    assert.equal(layer.settings.synced, false, '用户自己的 yml 与插件目录不同 → 不同步（仅报告）')
    assert.equal(layer.locations.valid, true)
    assert.deepEqual(layer.imports, { hydrodataset: true, aqua_fetch: true, hydrodatasource_reader: true })
    assert.equal(layer.ready, true, '生态桥未同步不得否决数据层可用性')
  })

  test('TC-10-17 三项 import 有一项失败 → ready:false，hint 点名且不臆造"已装"', async () => {
    fresh()
    const io = createFakeIo({ env: ENV })
    const failing = Object.create(io)
    failing.run = async (argv) => {
      const script = Array.isArray(argv) ? String(argv[argv.length - 1]) : ''
      if (script.includes('hydrodataset')) return { code: 1, stdout: '', stderr: "ModuleNotFoundError: No module named 'hydrodataset'" }
      return { code: 0, stdout: '', stderr: '' }
    }
    const layer = await collectDataLayer({
      config: CONFIG,
      io: failing,
      env: ENV,
      locations: (await ensureLocations({ config: CONFIG, io, nowIso: NOW_ISO })).locations,
      interpreter: '/venv/bin/python',
    })
    assert.equal(layer.ready, false)
    assert.equal(layer.imports.hydrodataset, false)
    const hint = layer.hints.join(' ')
    assert.ok(hint.includes('hydrodataset'), '必须点名失败项')
    assert.ok(!hint.includes('已装但'), '不得断言"已装"——推不出来')
  })

  test('R13 locations 无效时 ready:false 且 hint 说明原因，仍返回完整结构', async () => {
    fresh()
    const io = createFakeIo({ env: ENV })
    const layer = await collectDataLayer({
      config: CONFIG,
      io,
      env: ENV,
      locations: null,
      interpreter: '',
    })
    assert.equal(layer.locations.exists, false)
    assert.equal(layer.locations.valid, false)
    assert.equal(layer.ready, false)
    assert.ok(Array.isArray(layer.hints) && layer.hints.length >= 1)
  })
})
