// @ts-check
/**
 * probe-dataset-sizes.mjs — 查公开数据集在**上游发行地址**上的真实体积。
 *
 * 为什么需要它：界面上写「体积」，用户会据此判断「点一下要多久、要不要问人」。
 * 估出来的数字害人——CAMELS-US 曾被我写成 1.6 GB，真身是 13.6 GiB。
 *
 * 所以体积只有两种来源，别的都不许写：
 *   1. 上游有**固定发行地址**（Zenodo record / figshare article）→ 查 API 拿逐文件字节数；
 *   2. 没有固定地址（aqua_fetch 现场取、手工下载）→ 留 null，界面显示「下载时探测」。
 *
 * 记录号来自 hydrodataset 0.3.0 各 reader 模块与 aqua_fetch 1.1.0 `rr/_camels.py`，
 * 每条都写清出处；上游换版本时重跑本脚本即可，别手改数字。
 *
 * 用法：`node scripts/probe-dataset-sizes.mjs [--json]`
 * 产物只打印，不落盘（客户端是零构建 IIFE，数值需要人工贴进 client.js 的标记块）。
 */

/** 上游固定发行地址。`only` 表示只算某个文件（例如 caravan 只下 Caravan.zip）。 */
const SOURCES = Object.freeze({
  // hydrodataset 0.3.0
  camels_us: { kind: 'zenodo', id: 15529996, from: 'hydrodataset/camels_us.py:28' },
  camels_br: { kind: 'zenodo', id: 15025488, from: 'hydrodataset/camels_br.py:64' },
  camels_ch: { kind: 'zenodo', id: 15025258, from: 'hydrodataset/camels_ch.py:62' },
  camels_ind: { kind: 'zenodo', id: 14999580, from: 'hydrodataset/camels_ind.py:31' },
  caravan: { kind: 'zenodo', id: 7944025, only: 'Caravan.zip', from: 'hydrodataset/caravan.py:196' },
  caravan_dk: { kind: 'zenodo', id: 15200118, from: 'hydrodataset/caravan_dk.py:38' },
  grdc_caravan: { kind: 'zenodo', id: 15349031, from: 'hydrodataset/grdc_caravan.py:20' },
  camels_nz: { kind: 'figshare', id: 28827644, from: 'hydrodataset/camels_nz.py:25' },
  // aqua_fetch 1.1.0（hydrodataset 对这些没给下载地址，靠 aqua_fetch 现场取）
  camels_aus: { kind: 'zenodo', id: 14289037, from: 'aqua_fetch/rr/_camels.py CAMELS_AUS' },
  camels_de: { kind: 'zenodo', id: 16755906, from: 'aqua_fetch/rr/_camels.py CAMELS_DE（新版本）' },
  camels_lux: { kind: 'zenodo', id: 14910359, from: 'aqua_fetch/rr/_camels.py CAMELS_LUX' },
  camels_fi: { kind: 'zenodo', id: 16257216, from: 'aqua_fetch/rr/_camels.py CAMELS_FI' },
  camels_pe: { kind: 'zenodo', id: 21195425, from: 'aqua_fetch/rr/_camels.py CAMELS_PE' },
})

// Zenodo 的 Cloudflare 会按 UA 拦（node 的默认 UA 直接 403），带上一个正常的 UA 才通。
const HEADERS = Object.freeze({ 'user-agent': 'dsh-hydrosystem-probe/1.0 (dataset size check)', accept: 'application/json' })

async function zenodoSize(id, only) {
  const response = await fetch(`https://zenodo.org/api/records/${id}`, { headers: HEADERS })
  if (!response.ok) throw new Error(`Zenodo ${id} -> HTTP ${response.status}`)
  const body = await response.json()
  const files = Array.isArray(body.files) ? body.files : []
  const picked = only ? files.filter((file) => file.key === only) : files
  if (picked.length === 0) throw new Error(`Zenodo ${id} 里没有文件（可能受权限限制）`)
  return { bytes: picked.reduce((sum, file) => sum + Number(file.size || 0), 0), files: picked.length }
}

async function figshareSize(id) {
  const response = await fetch(`https://api.figshare.com/v2/articles/${id}`, { headers: HEADERS })
  if (!response.ok) throw new Error(`figshare ${id} -> HTTP ${response.status}`)
  const body = await response.json()
  const files = Array.isArray(body.files) ? body.files : []
  if (files.length === 0) throw new Error(`figshare ${id} 里没有文件`)
  return { bytes: files.reduce((sum, file) => sum + Number(file.size || 0), 0), files: files.length }
}

const out = {}
for (const [id, source] of Object.entries(SOURCES)) {
  try {
    const result = source.kind === 'zenodo' ? await zenodoSize(source.id, source.only) : await figshareSize(source.id)
    out[id] = { ...result, source: `${source.kind}:${source.id}`, from: source.from }
    process.stdout.write(`${id.padEnd(14)} ${String(result.bytes).padStart(14)}  ${result.files} 文件  ${source.kind}:${source.id}\n`)
  } catch (error) {
    out[id] = { bytes: null, source: `${source.kind}:${source.id}`, from: source.from, error: String(error.message || error) }
    process.stdout.write(`${id.padEnd(14)} ${'查询失败'.padStart(14)}  ${String(error.message || error)}\n`)
  }
}
if (process.argv.includes('--json')) process.stdout.write(`\n${JSON.stringify(out, null, 2)}\n`)
