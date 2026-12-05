// @ts-check
/**
 * 脚本命名约束的回归测试。
 *
 * 背景（真机踩坑）：Python 运行脚本时会把**脚本所在目录**插入 `sys.path[0]`。
 * 我们曾把工具脚本命名为 `inspect.py`，与标准库 `inspect` 同名，结果
 * `import hydroutils` → numpy → `import inspect` 拿到的是我们的文件，
 * 报 `AttributeError: module 'inspect' has no attribute 'cleandoc'`，
 * 表现为"所有依赖 numpy 的模块都导入失败"。
 *
 * 两层防护：
 *   1. 运行侧：子进程设置 `PYTHONSAFEPATH=1`（见 src/bridge/node-io.js）
 *   2. 命名侧：本测试禁止脚本与标准库模块同名
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')

/** 与标准库（含常用 C 模块）同名即视为危险；按需扩充。 */
const STDLIB_NAMES = new Set([
  'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'binascii', 'bisect',
  'calendar', 'cmath', 'code', 'codecs', 'collections', 'colorsys', 'compileall',
  'concurrent', 'configparser', 'contextlib', 'contextvars', 'copy', 'csv', 'ctype',
  'dataclasses', 'datetime', 'decimal', 'difflib', 'dis', 'email', 'enum', 'errno',
  'faulthandler', 'filecmp', 'fileinput', 'fnmatch', 'fractions', 'ftplib', 'functools',
  'gc', 'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'gzip', 'hashlib', 'heapq',
  'hmac', 'html', 'http', 'imaplib', 'importlib', 'inspect', 'io', 'ipaddress',
  'itertools', 'json', 'keyword', 'linecache', 'locale', 'logging', 'lzma', 'mailbox',
  'marshal', 'math', 'mimetypes', 'modulefinder', 'multiprocessing', 'netrc', 'numbers',
  'operator', 'optparse', 'os', 'pathlib', 'pdb', 'pickle', 'pkgutil', 'platform',
  'plistlib', 'poplib', 'posixpath', 'pprint', 'profile', 'pstats', 'pty', 'queue',
  'quopri', 'random', 're', 'reprlib', 'runpy', 'sched', 'secrets', 'select',
  'selectors', 'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtplib', 'socket',
  'socketserver', 'sqlite3', 'ssl', 'stat', 'statistics', 'string', 'stringprep',
  'struct', 'subprocess', 'sys', 'sysconfig', 'tabnanny', 'tarfile', 'tempfile',
  'textwrap', 'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize', 'trace',
  'traceback', 'tracemalloc', 'types', 'typing', 'unicodedata', 'unittest', 'urllib',
  'uuid', 'venv', 'warnings', 'wave', 'weakref', 'webbrowser', 'xml', 'xmlrpc',
  'zipfile', 'zipimport', 'zlib', 'zstandard',
])

/**
 * 递归收集所有 package 的 python 脚本。
 * @param {string} dir
 * @returns {string[]}
 */
function collectPythonScripts(dir) {
  /** @type {string[]} */
  const out = []
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry)
    let info
    try {
      info = statSync(full)
    } catch {
      continue
    }
    if (info.isDirectory()) out.push(...collectPythonScripts(full))
    else if (entry.endsWith('.py')) out.push(full)
  }
  return out
}

test('工具 python 脚本不得与标准库模块同名（防 sys.path 劫持）', () => {
  const scripts = collectPythonScripts(join(ROOT, 'src'))
  assert.ok(scripts.length > 0, '未找到任何 python 脚本，扫描逻辑可能失效')

  const offenders = scripts
    .map((path) => ({ path, name: path.split('/').pop().replace(/\.py$/, '') }))
    .filter(({ name }) => STDLIB_NAMES.has(name))

  assert.deepEqual(
    offenders.map(({ path }) => path.replace(`${ROOT}/`, '')),
    [],
    '以下脚本与标准库同名，会在脚本模式下劫持 import，请改名（例如 inspect.py → inspect_data.py）',
  )
})

test('子进程设置了 PYTHONSAFEPATH 防护', () => {
  // 命名约束是第一层；运行期防护是第二层，两者都必须存在。
  const source = readFileSyncUtf8(join(ROOT, 'src/bridge/node-io.js'))
  assert.match(source, /PYTHONSAFEPATH/, 'src/bridge/node-io.js 必须为 python 子进程设置 PYTHONSAFEPATH')
})

/**
 * @param {string} path
 * @returns {string}
 */
function readFileSyncUtf8(path) {
  return readFileSync(path, 'utf8')
}