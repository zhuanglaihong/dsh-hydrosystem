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
  camels_col: { kind: 'zenodo', id: 15554735, from: 'aqua_fetch/rr/_camels.py CAMELS_COL' },
  camels_gb: { kind: 'head', url: 'https://data-package.ceh.ac.uk/data/8344e4f3-d2ea-44f5-8afa-86d2987543a9.zip', from: 'aqua_fetch/rr/_camels.py CAMELS_GB' },
  // dataverse.geus 的文件 id 会变（83007… 是 aqua_fetch 里那批的旧编号，部分已 404），
  // 这里直接用官方 dataset API 列出来的当前文件 id。
  camels_dk: {
    kind: 'dataverse-listing',
    id: 'geus',
    persistentId: 'doi:10.22008/FK2/AZXSYP',
    from: 'aqua_fetch/rr/_camels.py CAMELS_DK（文件 id 会漂，按 dataset API 现列）',
  },
  camelsh: { kind: 'zenodo', id: 16729675, from: 'aqua_fetch/rr/_camels.py CAMELSH' },
  lamah_ce: { kind: 'zenodo', id: 5153305, from: 'aqua_fetch/rr/_lamah.py LamaHCE' },
  bull: { kind: 'zenodo', id: 10629809, from: 'aqua_fetch/rr/_bull.py' },
  estreams: { kind: 'zenodo', id: 13961394, from: 'aqua_fetch/rr/_estreams.py EStreams' },
  simbi: { kind: 'dataverse', id: 'ird', files: [44141, 43638, 43639, 43640, 43644, 43646], from: 'aqua_fetch/rr/_simbi.py Simbi' },
  hysets: {
    kind: 'osf',
    label: 'osf:8-files',
    files: ['p8unw', 'us795', 'fdnc8', '4vt2s', '4jgpt', 'sc4ge', '46wa7', 'q8za6'],
    from: 'aqua_fetch/rr/_hysets.py url dict',
  },
  // HydroShare 只给「资源总大小」文本（页面标 9.3 GB），没有逐文件字节数：
  // 这里按 9.3e9 记录近似值，界面用 ≈ 标出来，别伪装成精确值。
  lamah_ice: {
    kind: 'constant',
    id: 'hydroshare',
    label: 'hydroshare:86117a5f',
    bytes: 9985793151,
    note: 'HydroShare 页面只标 9.3 GB，无逐文件字节',
    from: 'aqua_fetch/rr/_lamah.py LamaHIce',
  },
  camels_cl: { kind: 'none', note: 'aqua_fetch 只给论文 DOI，无固定发行地址', from: 'aqua_fetch/rr/_camels.py CAMELS_CL' },
  camels_fr: { kind: 'none', note: 'aqua_fetch 只给论文 DOI，无固定发行地址', from: 'aqua_fetch/rr/_camels.py CAMELS_FR' },
  camels_se: { kind: 'none', note: 'SND 只有网页，无体积接口', from: 'aqua_fetch/rr/_camels.py CAMELS_SE' },
  camelsh_kr: { kind: 'none', note: '无固定发行地址', from: 'aqua_fetch/rr/_camels.py CAMELSH' },
})

// Zenodo 的 Cloudflare 会按 UA 拦（node 的默认 UA 直接 403），带上一个正常的 UA 才通。
const HEADERS = Object.freeze({ 'user-agent': 'dsh-hydrosystem-probe/1.0 (dataset size check)', accept: 'application/json' })

async function zenodoSize(id, only) {
  const response = await fetchWithRetry(`https://zenodo.org/api/records/${id}`, { headers: HEADERS })
  if (!response.ok) throw new Error(`Zenodo ${id} -> HTTP ${response.status}`)
  const body = await response.json()
  const files = Array.isArray(body.files) ? body.files : []
  const picked = only ? files.filter((file) => file.key === only) : files
  if (picked.length === 0) throw new Error(`Zenodo ${id} 里没有文件（可能受权限限制）`)
  return { bytes: picked.reduce((sum, file) => sum + Number(file.size || 0), 0), files: picked.length }
}

async function figshareSize(id) {
  const response = await fetchWithRetry(`https://api.figshare.com/v2/articles/${id}`, { headers: HEADERS })
  if (!response.ok) throw new Error(`figshare ${id} -> HTTP ${response.status}`)
  const body = await response.json()
  const files = Array.isArray(body.files) ? body.files : []
  if (files.length === 0) throw new Error(`figshare ${id} 里没有文件`)
  return { bytes: files.reduce((sum, file) => sum + Number(file.size || 0), 0), files: files.length }
}

// Zenodo 在短时间内连续请求时会掐掉连接（fetch failed 而不是 HTTP 码），重试一次即可。
async function fetchWithRetry(url, options, attempts = 3) {
  let last
  for (let index = 0; index < attempts; index += 1) {
    try {
      return await fetch(url, options)
    } catch (error) {
      last = error
      await new Promise((resolve) => setTimeout(resolve, 400 * (index + 1)))
    }
  }
  throw last
}

async function osfSize(files) {
  let total = 0
  for (const id of files) {
    const result = await headSize(`https://osf.io/download/${id}/`)
    total += result.bytes
  }
  return { bytes: total, files: files.length }
}

async function dataverseSize(host, files) {
  let total = 0
  for (const fileId of files) {
    const url = host === 'ird'
      ? `https://dataverse.ird.fr/api/access/datafile/${fileId}`
      : `https://dataverse.geus.dk/api/access/datafile/${fileId}`
    // dataverse 的 download API 支持 Range：取 1 字节，从 Content-Range 读总长。
    // dataverse 的 access API 只认 `*/*`：带 accept: application/json 会 406。
    const response = await fetchWithRetry(url, { headers: { 'user-agent': HEADERS['user-agent'], range: 'bytes=0-0' } })
    if (!response.ok) throw new Error(`dataverse ${fileId} -> HTTP ${response.status}`)
    const range = response.headers.get('content-range')
    if (!range) throw new Error(`dataverse ${fileId} 没有 content-range`)
    total += Number(String(range).split('/').pop())
  }
  return { bytes: total, files: files.length }
}

/**
 * dataverse 的 dataset 级 API：先列当前文件 id，再逐个取 Content-Range。
 * 为什么不用写死的 id：geus 那批 83007… 已部分 404，`:persistentId` 里给的是当前 id；
 * 而且 `dataFile.size` 字段为空，仍只能靠 range。
 */
async function dataverseListingSize(host, persistentId) {
  const base = host === 'ird' ? 'https://dataverse.ird.fr' : 'https://dataverse.geus.dk'
  const url = `${base}/api/datasets/:persistentId?persistentId=${encodeURIComponent(persistentId)}`
  const response = await fetchWithRetry(url, { headers: { 'user-agent': HEADERS['user-agent'], accept: 'application/json' } })
  if (!response.ok) throw new Error(`dataverse listing -> HTTP ${response.status}`)
  const payload = await response.json()
  const files = (payload?.data?.latestVersion?.files ?? []).map((item) => item?.dataFile?.id).filter(Boolean)
  if (files.length === 0) throw new Error('dataverse listing 里没有文件')
  return dataverseSize(host, files)
}

async function headSize(url) {
  const response = await fetch(url, { headers: HEADERS, method: 'HEAD', redirect: 'follow' })
  if (!response.ok) throw new Error(`HEAD ${url} -> HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length') || 0)
  if (!length) throw new Error(`HEAD ${url} 没有 content-length`)
  return { bytes: length, files: 1 }
}

const out = {}
for (const [id, source] of Object.entries(SOURCES)) {
  try {
    let result
    if (source.kind === 'zenodo') result = await zenodoSize(source.id, source.only)
    else if (source.kind === 'figshare') result = await figshareSize(source.id)
    else if (source.kind === 'dataverse') result = await dataverseSize(source.id, source.files)
    else if (source.kind === 'dataverse-listing') result = await dataverseListingSize(source.id, source.persistentId)
    else if (source.kind === 'osf') result = await osfSize(source.files)
    else if (source.kind === 'constant') result = { bytes: source.bytes, files: null, note: source.note }
    else if (source.kind === 'none') throw new Error(source.note)
    else result = await headSize(source.url)
    const label = source.label ?? `${source.kind}:${source.id}`
    out[id] = { ...result, source: label, from: source.from }
    process.stdout.write(`${id.padEnd(14)} ${String(result.bytes).padStart(14)}  ${result.files} 文件  ${label}\n`)
  } catch (error) {
    out[id] = { bytes: null, source: source.label ?? `${source.kind}:${source.id}`, from: source.from, error: String(error.message || error) }
    process.stdout.write(`${id.padEnd(14)} ${'查询失败'.padStart(14)}  ${String(error.message || error)}\n`)
  }
}
if (process.argv.includes('--json')) process.stdout.write(`\n${JSON.stringify(out, null, 2)}\n`)
