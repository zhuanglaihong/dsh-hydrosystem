// 面板「登记」的真机冒烟：不经过 HTTP（本机无 cookie），直接装配面板服务，
// 用真实配置 / 真实 io / 真实 venv 走一遍：造一个自制数据集目录 → 面板直跑登记
// → 就绪判定 → 自查（真的起 Python 体检）→ 清场。
//
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-register.mjs
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { createArtifactStore } from '../src/artifacts/store.js';
import { createPanelService } from '../src/panel/service.js';
import { createEnvAdapter } from '../src/packages/hydroutils/index.js';
import { makeDatasetInvoker } from '../src/packages/hydrodataset/index.js';

const home = process.env.HOME || os.homedir();
const config = normalizeConfig({ home, env: process.env }, defaultRoots(home));
const io = createNodeIo();

const env = createEnvAdapter({ config, io });
const service = createPanelService({
  config,
  io,
  env,
  data: null,
  artifacts: createArtifactStore({ config, io }),
  invoke: makeDatasetInvoker({ config, io }),
  logger: io.logger,
});

function say(label, value) {
  console.log(label, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

// 1) 造一个最小自制数据集：2 个流域 × 800 天日步长。
const root = join(os.tmpdir(), `hyd-register-smoke-${process.pid}`, 'smoke_selfmade');
const basins = ['smoke_a', 'smoke_b'];
await mkdir(join(root, 'attributes'), { recursive: true });
await mkdir(join(root, 'timeseries', '1D'), { recursive: true });

const DAYS = 800;
const start = Date.UTC(2018, 0, 1);
function dayText(index) {
  return new Date(start + index * 86_400_000).toISOString().slice(0, 10);
}
await writeFile(
  join(root, 'attributes', 'attributes.csv'),
  ['basin_id,area', `${basins[0]},120.5`, `${basins[1]},88.2`].join('\n') + '\n',
  'utf8',
);
await writeFile(join(root, 'timeseries', '1D_units_info.json'), JSON.stringify({ flow: 'mm/d' }), 'utf8');
for (const [index, basin] of basins.entries()) {
  const lines = ['time,flow'];
  for (let day = 0; day < DAYS; day += 1) {
    // 带一点季节性和噪声，免得被"恒定值"检查整条标成异常。
    const value = 1.2 + 0.6 * Math.sin((day / 365) * Math.PI * 2) + index * 0.1;
    lines.push(`${dayText(day)},${value.toFixed(3)}`);
  }
  await writeFile(join(root, 'timeseries', '1D', `${basin}.csv`), lines.join('\n') + '\n', 'utf8');
}
say('自造数据集目录 =', root);

const status = await env.status();
say('环境就绪 =', status.ready);

// 2) 面板直跑登记（不给 id，让它从目录名推）。
const started = Date.now();
const result = await service.registerDataset({ path: root, dataType: 'selfmade' });
say('登记耗时(ms) =', Date.now() - started);
say('推出来的 id =', result.dataset);
say('reader =', result.registered && result.registered.reader);
say('ready =', result.status && result.status.ready);
say('timeUnits =', result.status && result.status.timeUnits);
say('timeRange =', result.status && result.status.timeRange);
say('basinCount =', result.status && result.status.basinCount);
say('自查 =', result.check && result.check.summary);
say('warnings =', result.warnings);
say('hints =', result.hints);
say('remote（是否交给会话）=', result.remote);
say('missing =', result.status && result.status.missing);

// 3) 清场：删登记表与临时目录。
await rm(join(config.registryDir, 'datasets', `${result.dataset}.json`), { force: true });
await rm(join(os.tmpdir(), `hyd-register-smoke-${process.pid}`), { recursive: true, force: true });
say('清理完毕 =', result.dataset);