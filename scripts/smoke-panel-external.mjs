// 面板「接入本地模型」通道的真机冒烟：不经过 HTTP（本机无 cookie），
// 直接装配面板服务，用真实配置 / 真实 io / 真实 venv 走一遍
// 「静态检查 → 确认信任并试跑 → 入库 → 出现在模型清单 → 用真实流域率定 → 产物」。
//
// 为了不往用户的静态仓库里塞测试快照，这里把 hydrosystemRoot 指到临时目录。
//
// 用法：node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-panel-external.mjs \
//         [modelFile] [dataset] [basin] [preset]
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { createEnvAdapter } from '../src/packages/hydroutils/index.js';
import { createArtifactStore } from '../src/artifacts/store.js';
import { createPanelService } from '../src/panel/service.js';
import { createHydromodelCore } from '../src/packages/hydromodel/index.js';
import { makeDatasetInvoker } from '../src/packages/hydrodataset/index.js';

const MODEL_FILE = process.argv[2] || 'examples/model-onboarding/two_store_daily.py';
const DATASET = process.argv[3] || 'camels_us';
const BASIN = process.argv[4] || '02202600';
const PRESET = process.argv[5] || 'fast';

const home = process.env.HOME || os.homedir();
const base = normalizeConfig({ home, env: process.env }, defaultRoots(home));
// 快照写临时目录：这是一次性验收，不该留在 ~/.dsh/hydrosystem/models 里。
const config = { ...base, hydrosystemRoot: mkdtempSync(join(os.tmpdir(), 'hydro-models-')) };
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
  jobsDir: join(config.stateRoot, 'panel-jobs-smoke-external'),
  logger: io.logger,
});

const say = (label, value) => {
  console.log(label, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const step = (text) => console.log(`\n=== ${text} ===`);

step('0. 环境');
const catalog = await service.models();
say('env.ready =', catalog.ready);
say('率定依赖 =', catalog.calibration);
if (catalog.ready !== true) throw new Error('环境没准备好，先跑一次 ensure');

step('1. 静态检查（只读源码，不执行）');
const text = await readFile(MODEL_FILE, 'utf8');
const inspected = await service.inspectExternalModel({
  files: [{ name: MODEL_FILE.split('/').pop(), text }],
});
say('checked =', {
  id: inspected.id,
  version: inspected.version,
  nParams: inspected.nParams,
  params: inspected.parameters.map((item) => item.name),
  warmupSteps: inspected.warmupSteps,
  modelRef: inspected.modelRef,
});

step('2. 确认信任 → 试跑 → 入库');
const approved = await service.approveExternalModel({
  files: [{ name: MODEL_FILE.split('/').pop(), text }],
  modelRef: inspected.modelRef,
  trusted: true,
});
say('入库 =', { modelRef: approved.modelRef, id: approved.id, name: approved.name });

step('3. 出现在模型清单里');
const after = await service.models();
say('externalModels =', after.externalModels.map((item) => ({ id: item.id, version: item.version, nParams: item.nParams })));
// 接入模型单独一个分组（scope='external'），不混进内置清单。
const listed = (after.externalModels || []).filter((item) => item.modelRef === approved.modelRef)[0] || null;
say('external 分组里的条目 =', listed);

step('4. 同一份文件重复接入（应复用，不重复试跑）');
const again = await service.approveExternalModel({
  files: [{ name: MODEL_FILE.split('/').pop(), text }],
  modelRef: inspected.modelRef,
  trusted: true,
});
say('复用 =', { sameRef: again.modelRef === approved.modelRef });

step('5. 率定计划（预算来自清单参数个数）');
const plan = await service.calibrationPlan(DATASET, approved.id, undefined, approved.modelRef, 'SCE_UA');
say('plan =', {
  periods: plan.periods,
  basinCount: plan.basinCount,
  presets: plan.presets,
});

if (plan.periods.ok !== true) throw new Error('登记表没有可用时段，先跑一次 dataset status');

step('6. 起一次真实率定');
const started = await service.startCalibration({
  model: approved.id,
  modelRef: approved.modelRef,
  dataset: DATASET,
  basins: [BASIN],
  trainPeriod: plan.periods.trainPeriod,
  testPeriod: plan.periods.testPeriod,
  preset: PRESET,
  loss: 'NSE',
});
// startCalibration 直接返回任务本体（失败会抛 HydroToolError）。
const jobId = started.id;
say('job =', { id: jobId, kind: started.kind, status: started.status, modelRef: started.modelRef });

step('7. 跟进度（每 5 秒看一次快照）');
let last = null;
for (;;) {
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const snapshot = await service.snapshot();
  const job = snapshot.jobs.filter((item) => item.id === jobId)[0] || null;
  if (!job) {
    console.log('任务从列表里消失了（可能被清理）。');
    break;
  }
  const phase = (job.progress || []).map((item) => `${item.basinId}:${item.phase}${item.evaluations === undefined ? '' : `(第 ${item.evaluations} 次)`}`).join(' ');
  const line = `${job.status} ${job.elapsedSeconds}s ${phase}`;
  if (line !== last) {
    console.log(' ', line);
    last = line;
  }
  if (job.status !== 'running') {
    say('结束 =', { status: job.status, error: job.error, note: job.note });
    if (job.result) {
      say('指标（训练期） =', job.result.metrics);
      say('bestParams =', job.result.bestParams);
      say('budget =', job.result.evaluationBudget);
      say('artifactId =', job.result.artifactId);
      if (job.result.artifactId) {
        const detail = await service.artifactDetail(job.result.artifactId);
        say('产物 =', { dir: detail.dir, files: detail.files.map((file) => file.name || file) });
      }
    }
    break;
  }
}

step('8. 验证期评估（用同一份快照）');
{
  const evaluated = await service.startEvaluate(
    (await service.snapshot()).jobs.filter((item) => item.id === jobId)[0]?.result?.artifactId || '',
  ).catch((error) => ({ ok: false, message: error.message }));
  say('evaluate =', evaluated && evaluated.ok === true ? { job: evaluated.job.id, kind: evaluated.job.kind } : evaluated);
}

console.log('\n快照目录（可删）：', config.hydrosystemRoot);