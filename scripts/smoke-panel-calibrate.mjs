// 面板率定通道的真机冒烟：不经过 HTTP（本机无 cookie），直接装配面板服务，
// 用真实配置/真实 io/真实 venv 走一遍「建任务 → 跑率定 → 取消/完成 → 产物 → 验证期评估」。
//
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-panel-calibrate.mjs \
//         [dataset] [basin] [model] [preset]
import os from 'node:os';
import { join } from 'node:path';
import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { createEnvAdapter } from '../src/packages/hydroutils/index.js';
import { createArtifactStore } from '../src/artifacts/store.js';
import { createPanelService } from '../src/panel/service.js';
import { createHydromodelCore } from '../src/packages/hydromodel/index.js';
import { makeDatasetInvoker } from '../src/packages/hydrodataset/index.js';

const DATASET = process.argv[2] || 'camels_us';
const BASIN = process.argv[3] || '02202600';
const MODEL = process.argv[4] || 'gr4j';
const PRESET = process.argv[5] || 'fast';

const home = process.env.HOME || os.homedir();
const config = normalizeConfig({ home, env: process.env }, defaultRoots(home));
const io = createNodeIo();

const env = createEnvAdapter({ config, io });
const hydromodel = createHydromodelCore({ config, io });
const service = createPanelService({
  config,
  io,
  env,
  data: null,
  artifacts: createArtifactStore({ config, io }),
  invoke: makeDatasetInvoker({ config, io }),
  hydromodel,
  jobsDir: join(config.stateRoot, 'panel-jobs-smoke'),
  logger: io.logger,
});

function say(label, value) {
  console.log(label, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

const catalog = await service.models();
say('env.ready =', catalog.ready);
say('率定依赖 =', catalog.calibration);

// 率定依赖是可选装：没装就先走面板的「准备率定环境」，等它装完再继续。
if (catalog.calibration && catalog.calibration.ready !== true) {
  const prepared = await service.prepareCalibration();
  say('开始安装率定依赖 =', { ok: prepared.ok, ready: prepared.ready, job: prepared.job && { id: prepared.job.id, kind: prepared.job.kind } });
  if (prepared.ready !== true) {
    const pid = prepared.job.id;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const job = (await service.snapshot()).jobs.filter((item) => item.id === pid)[0] || null;
      if (!job) break;
      process.stdout.write(`  [安装] ${job.status} elapsed=${job.elapsedSeconds}s\n`);
      if (job.status !== 'running') {
        if (job.status !== 'done') {
          console.error('装率定依赖失败：', job.error || job.note);
          process.exit(1);
        }
        break;
      }
    }
  }
  say('装完后的率定依赖 =', (await service.models()).calibration);
}
say('可率定模型数 =', catalog.models.length);
say('不可率定 =', catalog.excluded.map((item) => item.id));

const plan = await service.calibrationPlan(DATASET, MODEL);
say('calibrationPlan =', { timeRange: plan.timeRange, timeRangeSource: plan.timeRangeSource, periods: plan.periods, presets: plan.presets });
if (!plan.periods || plan.periods.ok !== true) {
  console.error('这个数据集没法派生训练/验证期，停止。');
  process.exit(1);
}

const basins = await service.basins(DATASET, 20);
say('流域数（前 20 条）=', { total: basins.total, sample: basins.ids.slice(0, 5) });

const started = await service.startCalibration({
  model: MODEL,
  dataset: DATASET,
  basins: [BASIN],
  trainPeriod: plan.periods.trainPeriod,
  testPeriod: plan.periods.testPeriod,
  preset: PRESET,
});
say('任务 =', started);

const id = started.id;
const began = Date.now();
let view = null;
for (;;) {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  view = (await service.snapshot()).jobs.filter((job) => job.id === id)[0] || null;
  if (!view) break;
  process.stdout.write(`  [${Math.round((Date.now() - began) / 1000)}s] ${view.status} elapsed=${view.elapsedSeconds}s\n`);
  if (view.status !== 'running') break;
  if (Date.now() - began > 30 * 60 * 1000) {
    console.error('超过 30 分钟，主动取消。');
    await service.cancelCalibration(id);
  }
}
say('最终任务 =', view);

if (view && view.result && view.result.artifactId) {
  const detail = await service.artifactDetail(view.result.artifactId);
  say('产物 =', {
    artifactId: view.result.artifactId,
    class: detail.meta && detail.meta.class,
    kind: detail.meta && detail.meta.kind,
    files: detail.files.map((file) => file.name),
  });
  const evaluated = await service.startEvaluate(view.result.artifactId);
  say('验证期评估已入队 =', { ok: evaluated.ok, job: evaluated.job && { id: evaluated.job.id, kind: evaluated.job.kind } });
  const eid = evaluated.job.id;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const item = (await service.snapshot()).jobs.filter((job) => job.id === eid)[0] || null;
    if (!item || item.status !== 'running') {
      say('评估结果 =', item);
      break;
    }
  }
}

service.dispose();
process.exit(0);