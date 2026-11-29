// @ts-check
/**
 * scripts/debug-provision.mjs — 复刻 provision 的建环境步骤并**保留现场**，
 * 用于定位"pip 成功但 import 失败"的真实原因。
 *
 * 与 smoke-ensure 的区别：不删除 tmp venv，便于事后检查目录、链接与 sys.path。
 */

import { join, resolve } from 'node:path'

import { normalizeConfig } from '../src/config.normalize.js'
import { createNodeIo } from '../src/bridge/node-io.js'
import { locateBasePython } from '../src/env/locate.js'
import { probeCapabilities, venvPythonPath } from '../src/env/provision.js'

const root = resolve(process.argv[2] ?? '.dbg')
const config = normalizeConfig({
  dataRoot: join(root, 'data'),
  stateRoot: join(root, 'state'),
  cacheRoot: join(root, 'cache'),
})

const io = createNodeIo({
  logger: { info: (m) => console.log('[info]', m), warn: (m) => console.log('[warn]', m), debug: () => {} },
})

const log = (...args) => console.log(...args)

const base = await locateBasePython({ config, io })
log('base =', base.python, base.version, base.source)

const dataRoot = config.dataRoot
await io.fs.mkdir(dataRoot)
const tmpDir = join(dataRoot, 'venv.tmp-debug01')
const tmpPython = venvPythonPath(tmpDir, io.platform)

log('tmpPython =', tmpPython)

let r = await io.run([base.python, '-m', 'venv', tmpDir], { timeoutMs: 120_000 })
log('venv create code =', r.code, r.stderr.slice(-200))

r = await io.run([tmpPython, '-m', 'pip', 'install', '--disable-pip-version-check', 'hydroutils==0.2.0'], { timeoutMs: 900_000 })
log('pip code =', r.code)
log('pip stdout tail =', r.stdout.slice(-300))

r = await io.run([tmpPython, '-c', 'import sys,numpy;print("prefix",sys.prefix);print("numpy",numpy.__version__)'], { timeoutMs: 60_000 })
log('import numpy code =', r.code)
log('  stdout =', r.stdout.trim())
log('  stderr tail =', r.stderr.slice(-600))

r = await io.run([tmpPython, '-c', 'import hydroutils;print("hydroutils ok")'], { timeoutMs: 120_000 })
log('import hydroutils code =', r.code)
log('  stderr tail =', r.stderr.slice(-600))

const probe = await probeCapabilities({ python: tmpPython, io })
log('probe =', JSON.stringify(probe).slice(0, 500))

log('tmp 目录内容（site-packages 前 10 项）：')
try {
  const site = join(tmpDir, 'lib', 'python3.12', 'site-packages')
  const entries = await io.fs.readdir(site)
  log(' ', entries.slice(0, 10).join(', '))
  log('  numpy 存在?', await io.fs.exists(join(site, 'numpy')))
} catch (error) {
  log('  读取 site-packages 失败：', String(error))
}