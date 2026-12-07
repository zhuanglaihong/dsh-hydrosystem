// 真机冒烟：面板「产物图片」这条通道能不能把磁盘上的真实 PNG 读出来。
//
//   node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-artifact-file.mjs
//
// 只读：不改登记表、不写产物。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createNodeIo } from '../src/bridge/node-io.js'
import { createArtifactStore } from '../src/artifacts/store.js'
import { createPanelService } from '../src/panel/service.js'

const home = join(homedir(), '.dsh', 'hydrosystem')
const config = {
  dataRoot: home,
  datasetsDir: join(home, 'dataset'),
  registryDir: join(home, 'registry'),
  artifactsDir: join(home, 'artifacts'),
  calibrateDir: join(home, 'calibrate'),
  cacheRoot: join(home, '.cache'),
  stateRoot: join(homedir(), '.dsh', 'state', 'hydrosystem'),
  installTimeoutMs: 900_000,
  downloadTimeoutMs: 21_600_000,
}
const io = createNodeIo()
const artifacts = createArtifactStore({ config, io })
const service = createPanelService({
  config,
  io,
  env: { status: async () => ({ ready: false }) },
  data: { collect: async () => ({ ready: false }) },
  artifacts,
  invoke: async () => ({ data: {} }),
})

const listing = await artifacts.list({ class: 'plot', limit: 5 })
if (listing.items.length === 0) {
  console.log(JSON.stringify({ ok: false, reason: '没有 plot 产物可测，先跑一次 hydro_plot' }))
  process.exit(1)
}
const pick = listing.items[0]
const artifactId = pick.artifactId ?? pick.id ?? ''
const detail = await service.artifactDetail(artifactId)
const image = detail.files.find((file) => /\.(png|svg)$/i.test(file.name))
if (!image) {
  console.log(JSON.stringify({ ok: false, reason: '这份 plot 产物里没有图片文件', id: artifactId, files: detail.files }))
  process.exit(1)
}
const file = await service.artifactFile(artifactId, image.name)
const isPng = file.bytes[0] === 0x89 && file.bytes[1] === 0x50 && file.bytes[2] === 0x4e && file.bytes[3] === 0x47
console.log(JSON.stringify({
  ok: isPng && file.bytes.length > 1000,
  artifactId,
  name: file.fileName,
  contentType: file.contentType,
  bytes: file.bytes.length,
  pngMagic: isPng,
  listingTotal: listing.total,
}, null, 2))
