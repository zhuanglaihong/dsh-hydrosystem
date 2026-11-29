// @ts-check
/**
 * `env/locate.js` 的 **Windows 分支**单元测试。
 *
 * 为什么单列一个文件：Windows 的目录布局与 POSIX 完全不同，而这些差异
 * 只有在 Windows 上才会暴露。本文件用假 io 把 `platform` 固定为 `win32`，
 * 在 macOS/Linux 的开发机上就能验证 Windows 逻辑，CI 三平台矩阵直接复用。
 *
 * 覆盖三条真实差异：
 *   1. DSH 自带的 Python 在 Windows 上是 `dependencies/python/python.exe`（**没有** `bin/`）
 *   2. 独立解释器扫描位是 `%APPDATA%\uv\python\...`、`~/.pyenv/pyenv-win/...`、
 *      `%LOCALAPPDATA%\Programs\Python\...`（不是 POSIX 的 `bin/python3.x`）
 *   3. 可执行文件名带 `.exe`
 */

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { discoverBundledRuntimes, discoverStandaloneInterpreters, locateBasePython } from '../../src/env/locate.js'

const DSH_HOME = path.join('C:', 'Users', 'tester', '.dsh')
const APP_DATA = path.join('C:', 'Users', 'tester', 'AppData', 'Roaming')
const LOCAL_APP_DATA = path.join('C:', 'Users', 'tester', 'AppData', 'Local')
const HOME = path.join('C:', 'Users', 'tester')

/**
 * @param {object} [options]
 * @param {Record<string, string>} [options.files]
 * @param {Record<string, string[]>} [options.dirs]
 * @param {Record<string, string>} [options.versions]
 */
function createWindowsIo({ files = {}, dirs = {}, versions = {} } = {}) {
  const fileSet = new Set(Object.keys(files))
  const dirMap = new Map(Object.entries(dirs))
  const runs = []
  return {
    runs,
    platform: 'win32',
    arch: 'x64',
    env: { DSH_HOME, HOME, APPDATA: APP_DATA, LOCALAPPDATA: LOCAL_APP_DATA },
    now: () => 1_700_000_000_000,
    logger: { info() {}, warn() {}, debug() {} },
    fs: {
      async exists(p) {
        return fileSet.has(p) || dirMap.has(p)
      },
      async readFile(p) {
        if (!fileSet.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        return files[p]
      },
      async readdir(p) {
        return dirMap.get(p) ?? []
      },
      async stat() {
        throw new Error('stat 不应被调用')
      },
      async writeFile() {
        throw new Error('locate 不得写文件')
      },
      async mkdir() {
        throw new Error('locate 不得建目录')
      },
      async rm() {
        throw new Error('locate 不得删文件')
      },
      async lock() {
        throw new Error('locate 不得加锁')
      },
    },
    async run(argv) {
      runs.push({ argv })
      const python = argv[0]
      const stdout = versions[python]
      if (stdout === undefined) return { code: 1, stdout: '', stderr: 'not found' }
      return { code: 0, stdout, stderr: '' }
    },
  }
}

describe('Windows：DSH 自带解释器路径（无 bin/ 层）', () => {
  test('win32 下 bundled 解释器是 dependencies/python/python.exe', async () => {
    const runtimeDir = path.join(DSH_HOME, 'dsh-runtimes', 'rt-win')
    const expected = path.join(runtimeDir, 'dependencies', 'python', 'python.exe')
    const io = createWindowsIo({
      files: {
        [path.join(runtimeDir, 'runtime.json')]: JSON.stringify({ platform: 'win32', arch: 'x64', python: '3.12.14' }),
      },
      dirs: {
        [path.join(DSH_HOME, 'dsh-runtimes')]: ['rt-win'],
        [path.join(runtimeDir, 'dependencies', 'python')]: ['python.exe'],
      },
    })

    const runtimes = await discoverBundledRuntimes({ config: {}, io })
    assert.equal(runtimes.length, 1)
    assert.equal(runtimes[0].python, expected)
    // 关键回归：绝不能拼成 bin/python.exe
    assert.ok(!runtimes[0].python.includes(`${path.sep}bin${path.sep}`), 'win32 路径不应包含 bin/ 层')
  })

  test('win32 下能选中自带的 python.exe（版本满足下限）', async () => {
    const runtimeDir = path.join(DSH_HOME, 'dsh-runtimes', 'rt-win')
    const python = path.join(runtimeDir, 'dependencies', 'python', 'python.exe')
    const io = createWindowsIo({
      files: {
        [path.join(runtimeDir, 'runtime.json')]: JSON.stringify({ platform: 'win32', arch: 'x64', python: '3.12.14' }),
        [python]: '',
      },
      dirs: {
        [path.join(DSH_HOME, 'dsh-runtimes')]: ['rt-win'],
      },
      versions: { [python]: 'Python 3.12.14' },
    })

    const located = await locateBasePython({ config: {}, io })
    assert.equal(located.python, python)
    assert.equal(located.source, 'bundled')
  })
})

describe('Windows：独立解释器扫描位', () => {
  test('能发现 %APPDATA%\\uv\\python 下的解释器', async () => {
    const uvRoot = path.join(APP_DATA, 'uv', 'python')
    const versionDir = path.join(uvRoot, 'cpython-3.12.12-windows-x86_64-none')
    const python = path.join(versionDir, 'python.exe')
    const io = createWindowsIo({
      dirs: {
        [uvRoot]: ['cpython-3.12.12-windows-x86_64-none'],
        [versionDir]: ['python.exe', 'Lib', 'Scripts'],
      },
    })

    const found = await discoverStandaloneInterpreters({ config: {}, io })
    assert.deepEqual(found.map((entry) => entry.python), [python])
    assert.equal(found[0].kind, 'uv')
  })

  test('能发现 ~/.pyenv/pyenv-win/versions 下的解释器', async () => {
    const pyenvRoot = path.join(HOME, '.pyenv', 'pyenv-win', 'versions')
    const versionDir = path.join(pyenvRoot, '3.11.9')
    const python = path.join(versionDir, 'python.exe')
    const io = createWindowsIo({
      dirs: {
        [pyenvRoot]: ['3.11.9'],
        [versionDir]: ['python.exe'],
      },
    })

    const found = await discoverStandaloneInterpreters({ config: {}, io })
    assert.deepEqual(found.map((entry) => entry.python), [python])
    assert.equal(found[0].kind, 'pyenv')
  })

  test('能发现 python.org 安装器的 %LOCALAPPDATA%\\Programs\\Python\\Python3xx', async () => {
    const programsRoot = path.join(LOCAL_APP_DATA, 'Programs', 'Python')
    const versionDir = path.join(programsRoot, 'Python312')
    const python = path.join(versionDir, 'python.exe')
    const io = createWindowsIo({
      files: { [python]: '' },
      dirs: {
        [programsRoot]: ['Python312'],
        [versionDir]: ['python.exe', 'pythonw.exe'],
      },
    })

    const found = await discoverStandaloneInterpreters({ config: {}, io })
    assert.deepEqual(found.map((entry) => entry.python), [python])
  })

  test('conda 在 Windows 上是 <distro>/python.exe（不是 bin/python3）', async () => {
    const python = path.join(HOME, 'miniconda3', 'python.exe')
    const io = createWindowsIo({
      files: { [python]: '' },
      dirs: {},
    })

    const found = await discoverStandaloneInterpreters({ config: {}, io })
    assert.deepEqual(found.map((entry) => entry.python), [python])
    assert.equal(found[0].kind, 'conda')
  })

  test('Windows 不扫 POSIX 的 brew 路径', async () => {
    const io = createWindowsIo({
      dirs: {
        [path.join('/', 'opt', 'homebrew', 'bin')]: ['python3.12'],
      },
    })
    const found = await discoverStandaloneInterpreters({ config: {}, io })
    assert.deepEqual(found, [])
  })
})