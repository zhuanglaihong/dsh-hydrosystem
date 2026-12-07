// @ts-check
/**
 * 率定能力的可选依赖（specs/15）：hydromodel + numba + llvmlite + spotpy。
 *
 * 为什么不在基础环境里：这三样加起来又大又慢（numba/llvmlite 带二进制扩展），
 * 而「读数据 / 画图 / 体检」用不到它们。装进基础环境会让每个只用数据页的人
 * 都多等几分钟、多占几百 MB。
 *
 * 面板因此把「率定依赖」做成一步一步能看见的准备动作：用户第一次点「准备率定环境」
 * 时安装，装完 `hydro_model check` 全绿，率定按钮才可用。
 *
 * @module dsh-hydrosystem/env/calibration-extras
 */

import { HydroToolError, ERROR_CODES } from '../bridge/errors.js'

/**
 * 版本与 specs/15 一致：`--no-deps` 装这四样，依赖由锁文件里的 numpy/scipy 提供。
 * numba 必须带 llvmlite（numba 的运行期库），否则 import 直接崩。
 */
export const CALIBRATION_PACKAGES = Object.freeze([
  'hydromodel==0.4.0',
  'numba==0.68.1',
  'llvmlite==0.50.0',
  'spotpy==1.6.7',
])

/** 装完要能 import 的模块（`hydro_model check` 用的同一份清单）。 */
export const CALIBRATION_IMPORTS = Object.freeze(['hydromodel', 'numba', 'spotpy'])

/** 探测脚本：只 import，不打印版本（避免版本差异带来的解析问题）。 */
const PROBE_SCRIPT = `import json,sys
mods=${JSON.stringify(CALIBRATION_IMPORTS)}
missing=[]
for name in mods:
    try:
        __import__(name)
    except Exception:
        missing.append(name)
print(json.dumps({'missing': missing}))
`

/**
 * 率定依赖是否齐全（只读探测，约 1–2 秒）。
 * @param {{run: Function}} io
 * @param {string} python
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ready: boolean, missing: string[]}>}
 */
export async function probeCalibrationExtras(io, python, signal) {
  const result = await io.run([python, '-c', PROBE_SCRIPT], { signal })
  if (result.code !== 0) {
    return { ready: false, missing: [...CALIBRATION_IMPORTS] }
  }
  try {
    const parsed = JSON.parse(String(result.stdout).trim().split('\n').pop() || '{}')
    const missing = Array.isArray(parsed.missing) ? parsed.missing.map(String) : []
    return { ready: missing.length === 0, missing }
  } catch {
    return { ready: false, missing: [...CALIBRATION_IMPORTS] }
  }
}

/**
 * 安装率定依赖。
 *
 * 为什么不走 `python -m pip`：瘦身后的 venv 里 pip 已被删掉（省 20 MB 且没人用）。
 * 有 `uv` 就用它（`uv pip install --python <venv python>` 直接写 venv 的 site-packages），
 * 没有 uv 再退回 venv 自带的 pip（非 slim 环境里还在）。
 *
 * @param {object} input
 * @param {{run: Function, logger?: any}} input.io
 * @param {string} input.python - venv 里的解释器绝对路径
 * @param {string} [input.pipIndexUrl]
 * @param {(line: string) => void} [input.onProgress]
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<{ok: true, method: 'uv'|'pip', packages: string[]}>}
 */
export async function installCalibrationExtras(input) {
  const { io, python, onProgress, signal } = input
  const spec = [...CALIBRATION_PACKAGES]
  const indexArgs = typeof input.pipIndexUrl === 'string' && input.pipIndexUrl !== ''
    ? ['--index-url', input.pipIndexUrl]
    : []

  /** @type {Array<{label: string, argv: string[]}>} */
  const attempts = [
    { label: 'uv', argv: ['uv', 'pip', 'install', '--python', python, '--no-deps', ...spec, ...indexArgs] },
    { label: 'pip', argv: [python, '-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', ...spec, ...indexArgs] },
  ]

  /** @type {string[]} */
  const failures = []
  for (const attempt of attempts) {
    if (onProgress) onProgress(`正在用 ${attempt.label} 安装率定依赖（${spec.length} 个包）`)
    const result = await io.run(attempt.argv, { signal })
    if (result.code === 0) {
      const probe = await probeCalibrationExtras(io, python, signal)
      if (probe.ready === true) return { ok: true, method: /** @type {'uv'|'pip'} */ (attempt.label), packages: spec }
      failures.push(`${attempt.label}：装完仍缺 ${probe.missing.join('、')}`)
      continue
    }
    const tail = String(result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' / ')
    failures.push(`${attempt.label} 退出码 ${result.code}：${tail}`)
  }

  throw new HydroToolError(ERROR_CODES.UPSTREAM_ERROR, '率定依赖安装失败。', {
    retryable: true,
    details: {
      hint: '检查网络与 pipIndexUrl；也可以在会话里让 agent 跑 hydro_workspace ensure 后重试。',
      attempts: failures,
      packages: spec,
    },
  })
}