// @ts-check
/**
 * 目录结构自检：对照 PLAN.md §3.3 校验目录、hydroutils 工具文件与 Python 脚本齐全。
 *
 * 只做静态文件检查，不 import src/ 下任何文件（见 test/manifest.test.mjs 顶部说明）。
 * 表驱动写法：每行一项，缺哪项就报哪项。
 *
 * 运行：node --test test/
 * 环境：Node >= 22（使用 import.meta.dirname）
 */

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/** 仓库根目录 = 本文件所在目录的上一级。 */
const ROOT = path.resolve(import.meta.dirname, '..')

/**
 * 判断路径是存在的目录。
 * @param {string} relPath
 * @returns {boolean}
 */
function isDir(relPath) {
  try {
    return fs.statSync(path.join(ROOT, relPath)).isDirectory()
  } catch {
    return false
  }
}

/**
 * 判断路径是存在的普通文件。
 * @param {string} relPath
 * @returns {boolean}
 */
function isFile(relPath) {
  try {
    return fs.statSync(path.join(ROOT, relPath)).isFile()
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ *
 * 表定义
 * ------------------------------------------------------------------ */

/** PLAN §3.3 要求的目录。 */
const REQUIRED_DIRS = [
  'src',
  'src/bridge',
  'src/artifacts',
  'src/data',
  'src/env',
  'src/packages',
  'src/packages/hydroutils',
  'src/packages/hydroutils/tools',
  'src/packages/hydroutils/python',
  'src/packages/hydrodataset',
  'src/packages/hydrodataset/tools',
  'src/packages/hydrodataset/python',
  'src/client',
]

/** 5 个工具，一工具一文件。 */
const TOOL_NAMES = ['workspace', 'inspect', 'diagnose', 'plot', 'convert']

/**
 * 需要配套 Python 脚本的工具。
 * `workspace` 是纯 JS 控制面（环境/产物/数据集管理都在 JS 侧），因此没有脚本；
 * 其能力探测脚本是 `python/probe.py`，属于 env 层而非工具层。
 */
const PYTHON_TOOL_NAMES = ['inspect_data', 'diagnose', 'plot', 'convert']

/** PLAN §3.3 要求的仓库级配置文件。 */
const CONFIG_FILES = ['tsconfig.json', '.gitignore']

/** @type {string[]} */
const REQUIRED_FILES = [
  ...TOOL_NAMES.map((name) => `src/packages/hydroutils/tools/${name}.js`),
  ...PYTHON_TOOL_NAMES.map((name) => `src/packages/hydroutils/python/${name}.py`),
  'src/packages/hydroutils/python/probe.py',
  // B 域（P8）：数据集管理
  'src/data/locations.js',
  'src/data/settings-bridge.js',
  'src/data/registry.js',
  'src/data/readers.js',
  'src/data/doctor.js',
  // 上手引导（specs/14/16）：模糊意图默认路径；水文知识改为插件自带 skill
  'src/data/onboarding.js',
  'src/data/public-sources.js',
  'src/data/materialize.js',
  'src/skills/index.js',
  'src/skills/hydrosystem/SKILL.md',
  'src/packages/hydrodataset/tools/dataset.js',
  'src/packages/hydrodataset/python/public_download.py',
  // C 域（specs/15）：模型率定
  'src/packages/hydromodel/models.js',
  'src/packages/hydromodel/tools/model.js',
  'src/packages/hydromodel/tools/model.logic.js',
  'src/packages/hydromodel/python/model_info.py',
  ...CONFIG_FILES,
]

/* ------------------------------------------------------------------ *
 * 目录
 * ------------------------------------------------------------------ */

describe('PLAN §3.3 目录结构', () => {
  for (const relPath of REQUIRED_DIRS) {
    test(`目录存在：${relPath}/`, () => {
      assert.ok(isDir(relPath), `缺少目录：${relPath}/（PLAN §3.3 要求）`)
    })
  }
})

/* ------------------------------------------------------------------ *
 * hydroutils 工具与脚本
 * ------------------------------------------------------------------ */

describe('hydroutils 工具文件与 Python 脚本', () => {
  for (const name of TOOL_NAMES) {
    const jsFile = `src/packages/hydroutils/tools/${name}.js`
    test(`工具文件存在：${jsFile}`, () => {
      assert.ok(isFile(jsFile), `缺少工具文件：${jsFile}（应与 hydro_${name} / python/${name}.py 对应）`)
    })

    if (!PYTHON_TOOL_NAMES.includes(name)) continue
    const pyFile = `src/packages/hydroutils/python/${name}.py`
    test(`Python 脚本存在：${pyFile}`, () => {
      assert.ok(isFile(pyFile), `缺少 Python 脚本：${pyFile}（与 ${name}.js 同名，信封锁死契约见 PLAN §3.2）`)
    })
  }
})

/* ------------------------------------------------------------------ *
 * 仓库级配置
 * ------------------------------------------------------------------ */

describe('仓库级配置文件', () => {
  for (const relPath of CONFIG_FILES) {
    test(`配置文件存在：${relPath}`, () => {
      assert.ok(isFile(relPath), `缺少配置文件：${relPath}`)
    })
  }
})

/* ------------------------------------------------------------------ *
 * 汇总：一次性列出全部缺失项（便于在 CI 日志里一眼看到缺口）
 * ------------------------------------------------------------------ */

test('缺失清单为空', () => {
  const missingDirs = REQUIRED_DIRS.filter((relPath) => !isDir(relPath)).map((relPath) => `${relPath}/`)
  const missingFiles = REQUIRED_FILES.filter((relPath) => !isFile(relPath))
  const missing = [...missingDirs, ...missingFiles]

  assert.deepEqual(missing, [], `仍缺少以下 ${missing.length} 项：\n${missing.join('\n')}`)
})