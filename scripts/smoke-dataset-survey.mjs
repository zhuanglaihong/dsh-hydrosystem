// 数据页四个新动作的真机冒烟：size / basin_map / check_integrity / check_usability。
// 走面板服务（与侧边栏同一条通道），不经过 HTTP。
//
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-dataset-survey.mjs [dataset]
import os from 'node:os';
import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { createArtifactStore } from '../src/artifacts/store.js';
import { createPanelService } from '../src/panel/service.js';
import { createEnvAdapter } from '../src/packages/hydroutils/index.js';
import { makeDatasetInvoker } from '../src/packages/hydrodataset/index.js';

const DATASET = process.argv[2] || 'camels_us';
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

async function timed(label, run) {
  const start = Date.now();
  try {
    const value = await run();
    say(`${label}（${Date.now() - start} ms）=`, value);
    return value;
  } catch (error) {
    say(`${label}（${Date.now() - start} ms）失败 =`, {
      message: error && error.message ? error.message : String(error),
      code: error && error.code,
      details: error && error.details,
    });
    return null;
  }
}

const snapshot = await service.snapshot();
say('环境就绪 =', snapshot.env && snapshot.env.ready);
const row = (snapshot.datasets || []).filter((item) => item.id === DATASET)[0] || null;
say('数据集体积（列表里已有的字段）=', row && row.directoryBytes);
say('登记里记的时间覆盖 =', row && row.timeRange);

// 1) size
await timed('size', () => service.datasetAudits.sizeFor({ id: DATASET, path: row && row.path, reader: row && row.reader }));

// 2) basin_map
const mapped = await timed('basin_map', () => service.datasetAudits.map(DATASET));
if (mapped) {
  say('  几何来源 =', mapped.sources);
  say('  流域数 =', Array.isArray(mapped.features) ? mapped.features.length : null);
  const withPolygon = (mapped.features || []).filter((item) => Array.isArray(item.polygons) && item.polygons.length > 0).length;
  const withPoint = (mapped.features || []).filter((item) => item.point).length;
  say('  有边界 / 有点位 =', [withPolygon, withPoint]);
  const sample = (mapped.features || []).filter((item) => item.polygons && item.polygons.length)[0] || null;
  if (sample) say('  样例流域 =', { id: sample.id, name: sample.name, area: sample.area, rings: sample.polygons[0].length, firstPoint: sample.polygons[0][0] && sample.polygons[0][0][0] });
}

// 3) check_integrity / check_usability（后台任务 + 轮询）
async function audit(kind, timeRange) {
  say(`\n== ${kind} ==`);
  const started = await timed(`${kind} 启动`, () => service.datasetAudits.start({ dataset: DATASET, kind, timeRange }));
  if (!started) return null;
  for (let tick = 0; tick < 240; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const status = await service.datasetAudits.status(DATASET);
    const which = kind === 'check_integrity' ? status.integrity : status.usability;
    if (!which) continue;
    if (which.status === 'running') continue;
    say(`${kind} 结束 =`, {
      status: which.status,
      at: which.at,
      message: which.message,
      seconds: which.result && which.result.seconds,
      total: which.result && (which.result.total ?? (which.result.results || []).length),
      ready: which.result && (which.result.results || []).filter((item) => item.status === 'ready').length,
      review: which.result && (which.result.results || []).filter((item) => item.status === 'review').length,
      blocked: which.result && (which.result.results || []).filter((item) => item.status === 'blocked').length,
      missingGaps: which.result && Array.isArray(which.result.missing) ? which.result.missing.length : null,
    });
    const result = which.result || {};
    if (result.sources) say('  来源 =', result.sources);
    if (result.results) say('  前 3 个流域 =', result.results.slice(0, 3));
    if (result.missing) say('  缺件样例 =', result.missing.slice(0, 5));
    if (result.notes) say('  备注 =', result.notes);
    if (result.error) say('  错误 =', result.error);
    return which;
  }
  say(`${kind} 超时（60s 未结束）`);
  return null;
}

await audit('check_integrity');
await audit('check_usability', row && Array.isArray(row.timeRange) ? row.timeRange : ['1985-01-01', '1985-12-31']);

service.dispose();