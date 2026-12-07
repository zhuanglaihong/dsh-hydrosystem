// @ts-check
/**
 * 真机冒烟：产物「打开文件夹」与「清除已结束任务」。
 *
 * 直接装配面板服务（绕过 HTTP，因为本机 curl 没有登录 cookie 必 403），
 * 用真实产物库找一个产物，调 revealArtifact 让系统真的打开那个目录，
 * 再调 clearFinishedJobs 看它是否只清掉已结束的任务。
 *
 * 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-reveal.mjs
 */

import { join } from 'node:path'

import { createNodeIo } from '../src/bridge/node-io.js'
import { normalizeConfig, defaultRoots } from '../src/config.normalize.js'
import { createArtifactStore } from '../src/artifacts/store.js'
import { createPanelService } from '../src/panel/service.js'

const logger = {
  info: (...args) => console.log('[info]', ...args),
  warn: (...args) => console.warn('[warn]', ...args),
  error: (...args) => console.error('[error]', ...args),
  debug: () => {},
}

const home = process.env.HOME || ''
const config = normalizeConfig({
  ...defaultRoots({ home, dshHome: join(home, '.dsh') }),
  hydrosystemRoot: join(home, '.dsh', 'hydrosystem'),
})

const io = createNodeIo({ logger })
const artifacts = createArtifactStore({ config, io })

const listing = await artifacts.list({ limit: 5 })
if (listing.items.length === 0) {
  console.log('产物库里没有产物，先跑一次率定或绘图再来。')
  process.exit(0)
}
const target = listing.items[0]
console.log('挑中的产物：', target.artifactId)
console.log('  目录：', target.path)

const service = createPanelService({
  config,
  io,
  artifacts,
  env: { status: async () => ({ ready: true }) },
  data: {
    collect: async () => ({ ready: true, locations: {}, settings: {}, imports: [], datasetDirBytes: null, registeredDatasets: 0, orphanDirs: [], hints: [] }),
  },
})

const revealed = await service.revealArtifact(target.artifactId)
console.log('revealArtifact →', revealed)

const cleared = await service.clearFinishedJobs()
console.log('clearFinishedJobs →', cleared)

service.dispose()