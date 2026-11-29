// @ts-check
/**
 * scripts/smoke-ensure.mjs — P2 真机验收：在全新目录上完整跑一次环境供给。
 *
 * 用途：验证「定位解释器 → 建 venv → pip install hydroutils → 探测能力 →
 * 原子就位 → 写 runtime.json」在真实文件系统与真实 Python 上可用。
 *
 * 刻意使用**工作区内的临时 dataRoot**，因此不会写用户的 ~/.dsh，
 * 也不会触碰任何既有 Python 环境。
 *
 * 用法：
 *   node scripts/smoke-ensure.mjs [dataDir]
 *   默认 dataDir = .smoke
 */

import { join, resolve } from 'node:path'

import { normalizeConfig } from '../src/config.normalize.js'
import { createNodeIo } from '../src/bridge/node-io.js'
import { ensureEnvironment, probeCapabilities } from '../src/env/provision.js'
import { readRuntimeState } from '../src/env/runtime-state.js'

const dataDir = resolve(process.argv[2] ?? '.smoke')

const config = normalizeConfig({
  dataRoot: join(dataDir, 'data'),
  stateRoot: join(dataDir, 'state'),
  cacheRoot: join(dataDir, 'cache'),
  // 用镜像不可行时不指定；这里保持默认源，便于看清真实网络行为
  pipIndexUrl: process.env.HYDRO_PIP_INDEX_URL ?? '',
  hydroutilsVersion: process.env.HYDRO_HYDROUTILS_VERSION ?? '0.2.0',
  installTimeoutMs: 900_000,
})

const lines = []
const started = Date.now()

const io = createNodeIo({
  logger: {
    info: (message) => lines.push(`[info] ${message}`),
    warn: (message) => lines.push(`[warn] ${message}`),
    debug: (message) => lines.push(`[debug] ${message}`),
  },
})

const controller = new AbortController()

try {
  const result = await ensureEnvironment({ config, io, signal: controller.signal })
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)

  lines.push('')
  lines.push(`ensure.ready      = ${result.ready}`)
  lines.push(`ensure.busy       = ${result.busy ?? false}`)
  lines.push(`ensure.python     = ${result.python ?? '(none)'}`)
  lines.push(`ensure.base       = ${JSON.stringify(result.base ?? null)}`)
  lines.push(`ensure.packages   = ${JSON.stringify(result.packages ?? {})}`)
  lines.push(`ensure.caps       = ${JSON.stringify(result.capabilities ?? {})}`)
  lines.push(`ensure.changed    = ${JSON.stringify(result.changed ?? {})}`)
  lines.push(`ensure.hints      = ${JSON.stringify(result.hints ?? [])}`)
  lines.push(`elapsed           = ${elapsed}s`)

  const state = await readRuntimeState(config.stateRoot, io)
  lines.push(`state.fingerprint = ${state?.fingerprint ?? '(none)'}`)

  if (result.ready && result.python) {
    const probe = await probeCapabilities({ python: result.python, io })
    lines.push(`probe.available   = ${JSON.stringify(probe.packages ?? probe.available ?? {})}`)
    lines.push(`probe.missing     = ${JSON.stringify(probe.missing ?? [])}`)
    lines.push(`probe.plotKinds   = ${JSON.stringify(probe.plotKinds ?? [])}`)
    lines.push(`probe.chineseFont = ${probe.chineseFont}`)
  }

  lines.push('')
  lines.push('RESULT=OK')
} catch (error) {
  lines.push('')
  lines.push(`RESULT=FAIL ${error?.code ?? 'NO_CODE'} ${error?.message ?? String(error)}`)
  if (error?.details) lines.push(`details=${JSON.stringify(error.details)}`)
} finally {
  process.stdout.write(lines.join('\n') + '\n')
}