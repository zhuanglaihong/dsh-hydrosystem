// 真机冒烟：确定性核查（不开会话）。直接调面板 service.checkDataset，
// 走真实 venv 的 materialize + inspect，验证 camels_us 抽样流域能读出结果。
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-check.mjs
import { normalizeConfig } from '../src/config.normalize.js'
import { createNodeIo } from '../src/bridge/node-io.js'
import { createPanelService } from '../src/panel/service.js'
import { makeDatasetInvoker } from '../src/packages/hydrodataset/index.js'
import { createEnvAdapter } from '../src/packages/hydroutils/index.js'

const config = normalizeConfig({})
const io = createNodeIo({ logger: { info: () => {}, warn: (m) => console.warn(m), debug: () => {} } })
const env = createEnvAdapter({ config, io })
const status = await env.status()
console.log('env ready:', status.ready, 'python:', status.env && status.env.python)
if (!status.ready) {
  console.error('环境未就绪，先确保 venv 已安装')
  process.exit(1)
}

const service = createPanelService({
  config,
  io,
  env,
  data: { collect: async () => null, dispose: () => {} },
  artifacts: { list: async () => ({ items: [], total: 0 }) },
  invoke: makeDatasetInvoker({ config, io }),
})

const dataset = process.argv[2] || 'camels_us'
// 第三个参数：`start,end` 指定窗口；`none` 表示不传窗口（= 让服务用登记范围或宽默认窗，
// 这时查到的区间才会被当成数据集的时间覆盖写回登记表）。
const rangeArg = process.argv[3]
const timeRange = rangeArg === 'none' ? null : rangeArg ? rangeArg.split(',') : ['2000-01-01', '2005-12-31']
console.log('checkDataset', dataset, timeRange)
const t0 = Date.now()
try {
  const result = await service.checkDataset({ dataset, timeRange })
  console.log('耗时', ((Date.now() - t0) / 1000).toFixed(1) + 's')
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error('FAILED', error.code || '', error.message)
  if (error.details) console.error(JSON.stringify(error.details))
  process.exit(1)
} finally {
  service.dispose()
}