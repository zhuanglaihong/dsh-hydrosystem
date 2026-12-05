// @ts-check
/**
 * config.normalize.js 单元测试（specs/02-config.md §6）。
 *
 * 硬约束（specs/README.md §测试分层）：
 *   - 零 npm 依赖：只 import node: 内置模块与仓库内纯模块。
 *   - 纯函数：全部用例注入 `env`，不读写真实文件系统。
 *     （TC-02-14 / TC-02-15 是"源码文本回归"，只读不写，属 spec 明确要求。）
 *   - 期望值用 node:os 的 homedir() 组装，不硬编码本机路径。
 *
 * 测试名统一带 TC-ID，便于与 spec §6 的验收表逐条对照。
 */

import { describe, test } from 'node:test'
import { expectPath, expectPaths } from '../support/paths.mjs'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import path from 'node:path'

import {
  HASH_STRATEGIES,
  defaultRoots,
  normalizeConfig,
  resolveDshHome,
} from '../../src/config.normalize.js'

/** 仓库根目录 = 本文件所在目录的上一级。 */
const ROOT = path.resolve(import.meta.dirname, '../..')

/** 真实用户主目录——所有 `~/.dsh` 期望值都由它拼出来（不硬编码机器路径）。 */
const HOME = homedir()

/** 期望的默认 DSH home。 */
const DEFAULT_DSH_HOME = join(HOME, '.dsh')

/** 一个"未设置 DSH_HOME"的环境表（HOME 与 os.homedir() 一致）。 */
const ENV_NO_DSH_HOME = { HOME }

/** 期望的默认根目录（插件空间三根 + 静态仓库根与 4 个派生目录）。 */
const STATIC_ROOT = join(DEFAULT_DSH_HOME, 'hydrosystem')
const EXPECTED_ROOTS = {
  dataRoot: join(DEFAULT_DSH_HOME, 'data', 'hydrosystem'),
  stateRoot: join(DEFAULT_DSH_HOME, 'state', 'hydrosystem'),
  cacheRoot: join(DEFAULT_DSH_HOME, 'cache', 'hydrosystem'),
  hydrosystemRoot: STATIC_ROOT,
  datasetsDir: join(STATIC_ROOT, 'dataset'),
  registryDir: join(STATIC_ROOT, 'registry'),
  calibrateDir: join(STATIC_ROOT, 'calibrate'),
  artifactsDir: join(STATIC_ROOT, 'artifacts'),
}

/** 显式 DSH_HOME 的环境表（用于验证「patch/环境变量优先」）。 */
const ENV_CUSTOM_HOME = { DSH_HOME: join('/opt', 'dsh') }

/** 只含空白 DSH_HOME 的环境表（用于验证「空白串按未设置处理」）。 */
const ENV_BLANK_DSH_HOME = { DSH_HOME: '   ', HOME }

/**
 * 断言值是「非空绝对路径字符串」。
 * @param {unknown} value
 * @param {string} label
 */
function assertAbsolutePath(value, label) {
  assert.equal(typeof value, 'string', `${label} 必须是字符串`)
  assert.ok(String(value).trim() !== '', `${label} 不能是空白串`)
  assert.ok(path.isAbsolute(String(value)), `${label} 必须是绝对路径，实际：${value}`)
}

/* ------------------------------------------------------------------ *
 * §2 导出面
 * ------------------------------------------------------------------ */

describe('导出面（spec §2）', () => {
  test('HASH_STRATEGIES 恰为 mtime-size / sha256', () => {
    assert.deepEqual([...HASH_STRATEGIES], ['mtime-size', 'sha256'])
  })
})

/* ------------------------------------------------------------------ *
 * resolveDshHome —— TC-02-01 / 02 / 03
 * ------------------------------------------------------------------ */

describe('resolveDshHome（R3）', () => {
  test('TC-02-01 env 无 DSH_HOME → 回退 ~/.dsh', () => {
    assert.equal(resolveDshHome(ENV_NO_DSH_HOME), DEFAULT_DSH_HOME)
  })

  test('TC-02-02 env.DSH_HOME 非空 → 原样采用', () => {
    expectPath(resolveDshHome(ENV_CUSTOM_HOME), join('/opt', 'dsh'))
  })

  test("TC-02-03 env.DSH_HOME='   ' → 回退 ~/.dsh，不得返回空白串或 cwd", () => {
    const resolved = resolveDshHome(ENV_BLANK_DSH_HOME)
    assert.equal(resolved, DEFAULT_DSH_HOME)
    assert.notEqual(resolved, '   ')
    assert.notEqual(resolved, process.cwd())
    assert.equal(resolved.trim(), resolved)
    assertAbsolutePath(resolved, 'resolveDshHome()')
  })

  test('R3 DSH_HOME 前后空白会被去掉后采用', () => {
    expectPath(resolveDshHome({ DSH_HOME: '  /opt/dsh  ' }), '/opt/dsh')
  })
})

/* ------------------------------------------------------------------ *
 * defaultRoots —— TC-02-04
 * ------------------------------------------------------------------ */

describe('defaultRoots（spec §2 默认列）', () => {
  test('TC-02-04 三个根分别是 data/state/cache 下的 hydrosystem', () => {
    assert.deepEqual(defaultRoots(ENV_NO_DSH_HOME), EXPECTED_ROOTS)
    // DSH_HOME 生效时同样按 data/state/cache 分类
    expectPaths(defaultRoots(ENV_CUSTOM_HOME), {
      dataRoot: join('/opt', 'dsh', 'data', 'hydrosystem'),
      stateRoot: join('/opt', 'dsh', 'state', 'hydrosystem'),
      cacheRoot: join('/opt', 'dsh', 'cache', 'hydrosystem'),
      hydrosystemRoot: join('/opt', 'dsh', 'hydrosystem'),
      datasetsDir: join('/opt', 'dsh', 'hydrosystem', 'dataset'),
      registryDir: join('/opt', 'dsh', 'hydrosystem', 'registry'),
      calibrateDir: join('/opt', 'dsh', 'hydrosystem', 'calibrate'),
      artifactsDir: join('/opt', 'dsh', 'hydrosystem', 'artifacts'),
    })
  })

  test('R3 空白 DSH_HOME 下 defaultRoots 仍落在 ~/.dsh', () => {
    assert.deepEqual(defaultRoots(ENV_BLANK_DSH_HOME), EXPECTED_ROOTS)
  })

  test('owner 可替换（默认 hydrosystem）', () => {
    expectPaths(defaultRoots(ENV_CUSTOM_HOME, 'other'), {
      dataRoot: join('/opt', 'dsh', 'data', 'other'),
      stateRoot: join('/opt', 'dsh', 'state', 'other'),
      cacheRoot: join('/opt', 'dsh', 'cache', 'other'),
      hydrosystemRoot: join('/opt', 'dsh', 'other'),
      datasetsDir: join('/opt', 'dsh', 'other', 'dataset'),
      registryDir: join('/opt', 'dsh', 'other', 'registry'),
      calibrateDir: join('/opt', 'dsh', 'other', 'calibrate'),
      artifactsDir: join('/opt', 'dsh', 'other', 'artifacts'),
    })
  })
})

/* ------------------------------------------------------------------ *
 * normalizeConfig —— TC-02-05 .. 13
 * ------------------------------------------------------------------ */

describe('normalizeConfig 默认值与形状', () => {
  test('TC-02-05 raw={} → 默认根、hydroutilsVersion=0.2.0、mirrorPlots=true', () => {
    const config = normalizeConfig({}, ENV_NO_DSH_HOME)
    assert.equal(config.dataRoot, EXPECTED_ROOTS.dataRoot)
    assert.equal(config.stateRoot, EXPECTED_ROOTS.stateRoot)
    assert.equal(config.cacheRoot, EXPECTED_ROOTS.cacheRoot)
    assert.equal(config.hydroutilsVersion, '0.2.0')
    assert.equal(config.mirrorPlots, true)
    // specs/04 §3.1.1：darwin 默认不用 hardened 自带 Python
    assert.equal(config.allowBundledPythonOnDarwin, false)
    // spec §2 其余默认值
    assert.equal(config.pythonPath, null)
    assert.equal(config.pipIndexUrl, null)
    assert.equal(config.installTimeoutMs, 900_000)
    assert.equal(config.maxInlineSamples, 4096)
    // D2（specs/02 修订）：默认改为内容哈希 sha256；mtime-size 只作为显式选项。
    assert.equal(config.hashStrategy, 'sha256')
    assert.equal(config.mirrorDir, null)
    assert.deepEqual(config.retention, { plot: 30, diagnose: 90, convert: 7, series: 30, qc: 90 })
    // P8：数据域默认开启，hydro_dataset 才会注册
    assert.deepEqual(config.enabledPackages, ['hydroutils', 'hydrodataset', 'hydromodel'])
    assert.deepEqual(config.enabledTools, [])
    // 三个根都是非空绝对路径
    for (const key of ['dataRoot', 'stateRoot', 'cacheRoot']) assertAbsolutePath(config[key], key)
  })

  test('R1 raw 为 null / undefined 时按 {} 处理', () => {
    assert.deepEqual(normalizeConfig(null, ENV_NO_DSH_HOME), normalizeConfig({}, ENV_NO_DSH_HOME))
    assert.deepEqual(normalizeConfig(undefined, ENV_NO_DSH_HOME), normalizeConfig({}, ENV_NO_DSH_HOME))
  })
})

describe('normalizeConfig 路径字段（R2 / R4）', () => {
  test("TC-02-06 raw={dataRoot:'  '} → 回退默认根", () => {
    const config = normalizeConfig({ dataRoot: '  ' }, ENV_NO_DSH_HOME)
    assert.equal(config.dataRoot, EXPECTED_ROOTS.dataRoot)
  })

  test("TC-02-07 raw={dataRoot:'/custom'} → patch 优先", () => {
    const config = normalizeConfig({ dataRoot: '/custom' }, ENV_NO_DSH_HOME)
    expectPath(config.dataRoot, '/custom')
  })

  test('R2 非字符串路径一律回退默认（不抛错）', () => {
    const config = normalizeConfig(
      { dataRoot: 42, stateRoot: null, cacheRoot: {} },
      ENV_NO_DSH_HOME,
    )
    assert.equal(config.dataRoot, EXPECTED_ROOTS.dataRoot)
    assert.equal(config.stateRoot, EXPECTED_ROOTS.stateRoot)
    assert.equal(config.cacheRoot, EXPECTED_ROOTS.cacheRoot)
  })

  test("TC-02-08 raw={pythonPath:''} → null", () => {
    assert.equal(normalizeConfig({ pythonPath: '' }, ENV_NO_DSH_HOME).pythonPath, null)
  })

  test('R4 pipIndexUrl / mirrorDir 空串 → null，非空值保留', () => {
    const empty = normalizeConfig({ pipIndexUrl: '   ', mirrorDir: '' }, ENV_NO_DSH_HOME)
    assert.equal(empty.pipIndexUrl, null)
    assert.equal(empty.mirrorDir, null)

    const filled = normalizeConfig(
      { pythonPath: '/usr/bin/python3', pipIndexUrl: 'https://mirror/simple', mirrorDir: '/m' },
      ENV_NO_DSH_HOME,
    )
    expectPath(filled.pythonPath, '/usr/bin/python3')
    assert.equal(filled.pipIndexUrl, 'https://mirror/simple')
    expectPath(filled.mirrorDir, '/m')
  })
})

describe('normalizeConfig hashStrategy（R5）', () => {
  test("TC-02-09 raw={hashStrategy:'md5'} → 抛错，message 列出合法值", () => {
    assert.throws(
      () => normalizeConfig({ hashStrategy: 'md5' }, ENV_NO_DSH_HOME),
      (error) => {
        assert.ok(error instanceof Error, '必须抛 Error')
        assert.match(error.message, /mtime-size/)
        assert.match(error.message, /sha256/)
        return true
      },
    )
  })
})

describe('normalizeConfig 数值字段（R6）', () => {
  test("TC-02-10 raw={installTimeoutMs:'abc'} → 回退 900000", () => {
    assert.equal(normalizeConfig({ installTimeoutMs: 'abc' }, ENV_NO_DSH_HOME).installTimeoutMs, 900_000)
  })

  test('R6 负数 / 非有限数回退默认，合法数值原样采用', () => {
    assert.equal(normalizeConfig({ installTimeoutMs: -1 }, ENV_NO_DSH_HOME).installTimeoutMs, 900_000)
    assert.equal(normalizeConfig({ maxInlineSamples: Infinity }, ENV_NO_DSH_HOME).maxInlineSamples, 4096)
    assert.equal(normalizeConfig({ maxInlineSamples: '128' }, ENV_NO_DSH_HOME).maxInlineSamples, 128)
    // 0 是合法值（布尔边界：不是负数也不算缺失）
    assert.equal(normalizeConfig({ maxInlineSamples: 0 }, ENV_NO_DSH_HOME).maxInlineSamples, 0)
  })

  test('TC-02-13 retentionPlotDays:0 → retention.plot===0（永不删除，不得回退 30）', () => {
    const config = normalizeConfig({ retentionPlotDays: 0 }, ENV_NO_DSH_HOME)
    assert.equal(config.retention.plot, 0)
    assert.notEqual(config.retention.plot, 30)
    // 未覆盖的保留期仍取默认
    assert.equal(config.retention.diagnose, 90)
    assert.equal(config.retention.convert, 7)
  })

  test('R6 retention 三个字段的非法值各自回退', () => {
    const config = normalizeConfig(
      { retentionPlotDays: 'x', retentionDiagnoseDays: -5, retentionConvertDays: '0' },
      ENV_NO_DSH_HOME,
    )
    assert.deepEqual(config.retention, { plot: 30, diagnose: 90, convert: 0, series: 30, qc: 90 })
  })
})

describe('normalizeConfig 字符串数组（R7）', () => {
  test('TC-02-11b 显式空数组表示“一个包都不启用”，不得回退默认', () => {
    assert.deepEqual(normalizeConfig({ enabledPackages: [] }, ENV_NO_DSH_HOME).enabledPackages, [])
  })

  test("TC-02-11 raw={enabledPackages:['hydroutils',3,' x ']} → ['hydroutils','x']", () => {
    const config = normalizeConfig({ enabledPackages: ['hydroutils', 3, ' x '] }, ENV_NO_DSH_HOME)
    assert.deepEqual(config.enabledPackages, ['hydroutils', 'x'])
  })

  test('TC-02-12 raw={enabledTools:null} → []', () => {
    assert.deepEqual(normalizeConfig({ enabledTools: null }, ENV_NO_DSH_HOME).enabledTools, [])
  })

  test('R7 非数组回退默认，空白元素被丢弃', () => {
    assert.deepEqual(
      normalizeConfig({ enabledPackages: 'hydroutils' }, ENV_NO_DSH_HOME).enabledPackages,
      ['hydroutils', 'hydrodataset', 'hydromodel'],
    )
    assert.deepEqual(
      normalizeConfig({ enabledTools: [' inspect ', '   ', 7] }, ENV_NO_DSH_HOME).enabledTools,
      ['inspect'],
    )
  })

  test('R7 返回值是副本，改动不影响默认值', () => {
    const first = normalizeConfig({}, ENV_NO_DSH_HOME)
    first.enabledPackages.push('polluted')
    const second = normalizeConfig({}, ENV_NO_DSH_HOME)
    assert.deepEqual(second.enabledPackages, ['hydroutils', 'hydrodataset', 'hydromodel'])
  })
})

describe('normalizeConfig 其他字段', () => {
  test('TC-02-05b 新字段默认值：allowDataOutsideWorkspace=false、maxInputBytes=256 MiB', () => {
    const config = normalizeConfig({}, ENV_NO_DSH_HOME)
    assert.equal(config.allowDataOutsideWorkspace, false, 'specs/07 R15：默认不得允许越界读取')
    assert.equal(config.maxInputBytes, 268_435_456, 'specs/07 §5：默认 256 MiB')
  })

  test('allowDataOutsideWorkspace 只有显式 true 才生效，非布尔真值按 false', () => {
    assert.equal(
      normalizeConfig({ allowDataOutsideWorkspace: true }, ENV_NO_DSH_HOME).allowDataOutsideWorkspace,
      true,
    )
    for (const value of ['true', 1, [], {}]) {
      assert.equal(
        normalizeConfig({ allowDataOutsideWorkspace: value }, ENV_NO_DSH_HOME).allowDataOutsideWorkspace,
        false,
        `非布尔值 ${JSON.stringify(value)} 不得放宽路径边界`,
      )
    }
  })

  test('maxInputBytes 非法值回退 256 MiB，合法数值原样采用', () => {
    assert.equal(normalizeConfig({ maxInputBytes: -1 }, ENV_NO_DSH_HOME).maxInputBytes, 268_435_456)
    assert.equal(normalizeConfig({ maxInputBytes: 'abc' }, ENV_NO_DSH_HOME).maxInputBytes, 268_435_456)
    assert.equal(normalizeConfig({ maxInputBytes: Infinity }, ENV_NO_DSH_HOME).maxInputBytes, 268_435_456)
    assert.equal(normalizeConfig({ maxInputBytes: '1024' }, ENV_NO_DSH_HOME).maxInputBytes, 1024)
    assert.equal(normalizeConfig({ maxInputBytes: 0 }, ENV_NO_DSH_HOME).maxInputBytes, 0)
  })

  test('mirrorPlots 只有显式 false 才关闭', () => {
    assert.equal(normalizeConfig({ mirrorPlots: false }, ENV_NO_DSH_HOME).mirrorPlots, false)
    assert.equal(normalizeConfig({ mirrorPlots: true }, ENV_NO_DSH_HOME).mirrorPlots, true)
  })

  test('hydroutilsVersion 空值回退固定版本', () => {
    assert.equal(normalizeConfig({ hydroutilsVersion: '' }, ENV_NO_DSH_HOME).hydroutilsVersion, '0.2.0')
    assert.equal(
      normalizeConfig({ hydroutilsVersion: '0.3.1' }, ENV_NO_DSH_HOME).hydroutilsVersion,
      '0.3.1',
    )
  })
})

describe('normalizeConfig allowBundledPythonOnDarwin（specs/04 §3.1.1）', () => {
  test('默认 false：darwin 上默认不得把 DSH 自带 hardened 解释器当基底', () => {
    assert.equal(normalizeConfig({}, ENV_NO_DSH_HOME).allowBundledPythonOnDarwin, false)
  })

  test('显式 true 生效；非布尔真值（"true"）按 false 处理，不静默放宽', () => {
    assert.equal(
      normalizeConfig({ allowBundledPythonOnDarwin: true }, ENV_NO_DSH_HOME).allowBundledPythonOnDarwin,
      true,
    )
    assert.equal(
      normalizeConfig({ allowBundledPythonOnDarwin: 'true' }, ENV_NO_DSH_HOME).allowBundledPythonOnDarwin,
      false,
    )
  })
})

describe('normalizeConfig autoProvision / slimEnvironment（specs/02 §2 新字段）', () => {
  test('TC-02-16 默认都是 true：装完即自动准备、默认走最小依赖安装', () => {
    const config = normalizeConfig({}, ENV_NO_DSH_HOME)
    assert.equal(config.autoProvision, true, 'specs/04 §3.5：插件激活即后台准备环境')
    assert.equal(config.slimEnvironment, true, 'specs/04 §3.2 步骤 5a/5b：默认最小依赖安装')
  })

  test('TC-02-17 raw {autoProvision:false, slimEnvironment:false} → 均为 false，且不被默认值覆盖', () => {
    const config = normalizeConfig({ autoProvision: false, slimEnvironment: false }, ENV_NO_DSH_HOME)
    assert.equal(config.autoProvision, false)
    assert.equal(config.slimEnvironment, false)
  })

  test('TC-02-16b 非布尔真值不改变默认（实现侧补充：只有显式 false 才关闭）', () => {
    for (const value of ['false', 0, null]) {
      assert.equal(
        normalizeConfig({ autoProvision: value }, ENV_NO_DSH_HOME).autoProvision,
        true,
        `autoProvision=${JSON.stringify(value)} 应按默认 true 处理`,
      )
      assert.equal(
        normalizeConfig({ slimEnvironment: value }, ENV_NO_DSH_HOME).slimEnvironment,
        true,
        `slimEnvironment=${JSON.stringify(value)} 应按默认 true 处理`,
      )
    }
  })

  test('TC-02-17b（静态）apply 侧装配：src/index.js 后台启动自动准备且不 await', () => {
    const source = fs.readFileSync(join(ROOT, 'src/index.js'), 'utf8')
    assert.match(source, /startAutoProvision/, 'src/index.js 必须启动后台环境准备（specs/04 §3.5 A1）')
    assert.equal(/await\s+startAutoProvision/.test(source), false, 'A1：激活流程绝不 await 安装')
    assert.match(source, /\.stop\(\)/, '卸载时必须停止后台任务，不留悬挂引用')
  })

  test('TC-02-17c（静态）配置 schema 声明了 autoProvision / slimEnvironment', () => {
    const source = fs.readFileSync(join(ROOT, 'src/config.js'), 'utf8')
    assert.match(source, /autoProvision:\s*z\.boolean\(\)\.default\(true\)/)
    assert.match(source, /slimEnvironment:\s*z\.boolean\(\)\.default\(true\)/)
  })
})

describe('D2 / D4：hashStrategy 默认与 maxInspectColumns（specs/02 TC-02-18/19/20）', () => {
  test("TC-02-18 默认 hashStrategy 是 'sha256'（内容哈希，正确性优先）", () => {
    const config = normalizeConfig({}, ENV_NO_DSH_HOME)
    assert.equal(config.hashStrategy, 'sha256', '默认必须走内容哈希：mtime-size 会把“内容变了但大小/mtime 没变”误判为同一输入')
    assert.ok(HASH_STRATEGIES.includes(config.hashStrategy))
    assert.equal(config.maxInspectColumns, 500, 'maxInspectColumns 默认 500')
  })

  test("TC-02-19 显式 'mtime-size' 仍然可用（超大文件的显式选项）", () => {
    const config = normalizeConfig({ hashStrategy: 'mtime-size' }, ENV_NO_DSH_HOME)
    assert.equal(config.hashStrategy, 'mtime-size')
  })

  test('TC-02-20 maxInspectColumns 只接受正整数，非法值回退 500', () => {
    for (const raw of [0, -1, 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
      const config = normalizeConfig({ maxInspectColumns: raw }, ENV_NO_DSH_HOME)
      assert.equal(config.maxInspectColumns, 500, `maxInspectColumns=${String(raw)} 必须回退 500`)
    }
    assert.equal(normalizeConfig({ maxInspectColumns: 12 }, ENV_NO_DSH_HOME).maxInspectColumns, 12)
  })

  test('TC-02-20b 配置 schema 默认值同步（config.js 源码）', () => {
    const source = fs.readFileSync(join(ROOT, 'src/config.js'), 'utf8')
    assert.match(source, /hashStrategy:\s*z\.string\(\)\.default\('sha256'\)/, 'schema 默认必须改为 sha256')
    assert.match(source, /maxInspectColumns:\s*z\.natural\(\)\.default\(500\)/, 'schema 必须声明 maxInspectColumns')
  })
})

describe('纯函数约束（R8）', () => {
  test('R8 归一过程不触碰文件系统：源码不 import fs', () => {
    const source = fs.readFileSync(join(ROOT, 'src/config.normalize.js'), 'utf8')
    const imports = [...source.matchAll(/^import\s+(?:[^'\n]*from\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1])
    for (const specifier of imports) {
      assert.ok(
        specifier === 'node:os' || specifier === 'node:path',
        `config.normalize.js 只允许 import node:os / node:path（零第三方依赖），实际：${specifier}`,
      )
    }
    assert.ok(!/['"]node:fs['"]/.test(source), 'config.normalize.js 不得 import node:fs（R8：纯计算）')
  })
})

/* ------------------------------------------------------------------ *
 * P1 缺陷回归 —— TC-02-14 / 15
 * （spec §6 允许留在静态测试里：只读源码文本，不 import 依赖 schemastery）
 * ------------------------------------------------------------------ */

describe('P1 缺陷回归（spec §6 TC-02-14/15）', () => {
  test("TC-02-14 src/index.js 导出 Config（防止再次漏导出）", () => {
    const source = fs.readFileSync(join(ROOT, 'src/index.js'), 'utf8')
    assert.match(source, /export\s*\{\s*Config\s*\}/, 'src/index.js 必须包含 export { Config }')
  })

  test('TC-02-15 cordis.patch.yml 不使用 !!js dshPath(', () => {
    const source = fs.readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
    assert.ok(
      !/!!js\s+dshPath\(/.test(source),
      'cordis.patch.yml 不得使用 !!js dshPath(...)（该助手在 0.2.2 系列缺失）',
    )
  })
})
/* ------------------------------------------------------------------ *
 * 双空间：静态仓库根与 4 个派生目录（specs/10-env-data.md §2.1 / specs/02 R2a）
 *
 * TC-02-21…26 是 P8-1 的先行测试（先红后绿）。
 * 设计意图（用户裁定 m01134，原话"就像计算机的硬盘和CPU内存一样"）：
 *   - 插件空间 data/state/cache 可重建，卸载即消失；
 *   - 静态仓库 hydrosystemRoot 是用户资产，卸载不消失，数据接着用。
 * 因此 artifactsDir **绝不能**再挂在 dataRoot 下（TC-02-22 守这一条）。
 * ------------------------------------------------------------------ */

describe('双空间根：hydrosystemRoot 与派生目录（TC-02-21…26）', () => {
  test('TC-02-21 defaultRoots 额外返回静态仓库根与 4 个子目录', () => {
    const roots = defaultRoots(ENV_NO_DSH_HOME)
    const home = join(homedir(), '.dsh')
    assert.equal(roots.hydrosystemRoot, join(home, 'hydrosystem'))
    assert.equal(roots.datasetsDir, join(home, 'hydrosystem', 'dataset'))
    assert.equal(roots.registryDir, join(home, 'hydrosystem', 'registry'))
    assert.equal(roots.calibrateDir, join(home, 'hydrosystem', 'calibrate'))
    assert.equal(roots.artifactsDir, join(home, 'hydrosystem', 'artifacts'))
  })

  test('TC-02-21b defaultRoots 的 owner 同时作用于静态仓库根', () => {
    const roots = defaultRoots(ENV_CUSTOM_HOME, 'other')
    expectPath(roots.hydrosystemRoot, join('/opt', 'dsh', 'other'))
    expectPath(roots.datasetsDir, join('/opt', 'dsh', 'other', 'dataset'))
  })

  test('TC-02-22 默认 artifactsDir 不在插件空间（不含 data 段）', () => {
    const config = normalizeConfig({}, ENV_NO_DSH_HOME)
    const home = join(homedir(), '.dsh')
    assert.equal(config.artifactsDir, join(home, 'hydrosystem', 'artifacts'))
    assert.ok(
      !config.artifactsDir.split(/[\\/]/).includes('data'),
      `artifactsDir 不得落在插件空间 data/ 下（卸载即丢），实际：${config.artifactsDir}`,
    )
  })

  test('TC-02-23 设定 hydrosystemRoot 时 4 个派生目录按它现算（R2a）', () => {
    const config = normalizeConfig({ hydrosystemRoot: '/data/hydro' }, ENV_NO_DSH_HOME)
    expectPath(config.hydrosystemRoot, '/data/hydro')
    expectPath(config.datasetsDir, join('/data/hydro', 'dataset'))
    expectPath(config.registryDir, join('/data/hydro', 'registry'))
    expectPath(config.calibrateDir, join('/data/hydro', 'calibrate'))
    expectPath(config.artifactsDir, join('/data/hydro', 'artifacts'))
    // 插件空间三根不受影响
    assert.equal(config.dataRoot, join(homedir(), '.dsh', 'data', 'hydrosystem'))
  })

  test('TC-02-24 派生目录可单点覆盖，其余仍按 hydrosystemRoot 现算', () => {
    const config = normalizeConfig(
      { hydrosystemRoot: '/data/hydro', datasetsDir: '/mnt/big/ds' },
      ENV_NO_DSH_HOME,
    )
    expectPath(config.datasetsDir, '/mnt/big/ds')
    expectPath(config.artifactsDir, join('/data/hydro', 'artifacts'))
    expectPath(config.registryDir, join('/data/hydro', 'registry'))
    expectPath(config.calibrateDir, join('/data/hydro', 'calibrate'))
  })

  test('TC-02-24b 派生目录传空白串时回退到 hydrosystemRoot 现算值', () => {
    const config = normalizeConfig(
      { hydrosystemRoot: '/data/hydro', datasetsDir: '   ' },
      ENV_NO_DSH_HOME,
    )
    expectPath(config.datasetsDir, join('/data/hydro', 'dataset'))
  })

  test('TC-02-25 maxSeriesCells 非负约束，0/负数回退 1e8', () => {
    assert.equal(normalizeConfig({}, ENV_NO_DSH_HOME).maxSeriesCells, 100000000)
    assert.equal(normalizeConfig({ maxSeriesCells: 0 }, ENV_NO_DSH_HOME).maxSeriesCells, 100000000)
    assert.equal(normalizeConfig({ maxSeriesCells: -1 }, ENV_NO_DSH_HOME).maxSeriesCells, 100000000)
    assert.equal(normalizeConfig({ maxSeriesCells: 'abc' }, ENV_NO_DSH_HOME).maxSeriesCells, 100000000)
    assert.equal(normalizeConfig({ maxSeriesCells: 5000 }, ENV_NO_DSH_HOME).maxSeriesCells, 5000)
  })

  test('TC-02-26 retentionSeriesDays=0 表示永不删，不回退 30', () => {
    assert.equal(normalizeConfig({}, ENV_NO_DSH_HOME).retention.series, 30)
    assert.equal(normalizeConfig({ retentionSeriesDays: 0 }, ENV_NO_DSH_HOME).retention.series, 0)
    assert.equal(normalizeConfig({ retentionSeriesDays: 7 }, ENV_NO_DSH_HOME).retention.series, 7)
  })
})
