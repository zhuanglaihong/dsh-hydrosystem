// 面板「每个按钮」的真机冒烟（只读 + 只验证拒绝路径，不启动重任务）。
//
// 背景：网上能点的每个按钮背后是一个 service 方法，这里逐个直调，避免用 HTTP
// （本机拿不到 cookie）。用法：
//   node --import ./test/shims/register-dsh-tools.mjs scripts/smoke-panel-buttons.mjs [model] [dataset] [basin]
import os from 'node:os';
import { join } from 'node:path';
import { createNodeIo } from '../src/bridge/node-io.js';
import { defaultRoots, normalizeConfig } from '../src/config.normalize.js';
import { createEnvAdapter } from '../src/packages/hydroutils/index.js';
import { createArtifactStore } from '../src/artifacts/store.js';
import { createPanelService } from '../src/panel/service.js';
import { createHydromodelCore } from '../src/packages/hydromodel/index.js';
import { makeDatasetInvoker } from '../src/packages/hydrodataset/index.js';

const MODEL = process.argv[2] || 'xaj';
const DATASET = process.argv[3] || 'camels_us';
const BASIN = process.argv[4] || '02202600';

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
  jobsDir: join(config.stateRoot, 'panel-jobs-smoke-buttons'),
  logger: io.logger,
});

const say = (label, value) => {
  console.log(label, typeof value === 'string' ? value : JSON.stringify(value));
};
const step = (text) => console.log(`\n=== ${text} ===`);
let failures = 0;
function expect(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ← ${detail ?? ''}`}`);
  if (!ok) failures += 1;
}
async function expectReject(label, run, codeWanted) {
  try {
    await run();
    expect(label, false, '没有报错，应该拒绝');
  } catch (error) {
    const code = error?.code ?? error?.details?.code ?? null;
    expect(label, codeWanted === undefined || code === codeWanted, `code=${code} message=${error?.message}`);
  }
}

step(`0. 模型目录（第二个模型应是 ${MODEL}）`);
const catalog = await service.models();
say('前三个可率定模型 =', catalog.models.slice(0, 3).map((m) => `${m.id}${m.badge ? '(' + m.badge + ')' : ''}`));
expect('xaj 排第二个', catalog.models[1] && catalog.models[1].id === 'xaj', JSON.stringify(catalog.models.slice(0, 3)));
const entry = catalog.models.find((m) => m.id === MODEL);
say('本次模型 =', entry);
say('环境 =', { ready: catalog.ready, calibration: catalog.calibration });

step('1. 参数表按钮（/model-params）');
const params = await service.modelParams(MODEL);
// service 直接返回 describe 的结果；HTTP 路由会再包一层 {ok, params}。
const table = params.parameters;
say('参数个数 =', table.length);
say('前三个 =', table.slice(0, 3));
expect('参数个数与模型一致', table.length === entry.nParams, `${table.length} vs ${entry.nParams}`);
expect('每个参数都有 min/max', table.every((p) => Number.isFinite(p.min) && Number.isFinite(p.max)), JSON.stringify(table.slice(0, 2)));

step('2. 静态检查按钮（/model-check）');
const check = await service.modelCheck();
say('检查 =', check);

step('3. 流域列表按钮（/basins）');
const basins = await service.basins(DATASET, 1000);
say('流域 =', { total: basins.total, first: basins.ids.slice(0, 3) });
expect('目标流域在列表里', basins.ids.includes(BASIN), BASIN);

step('4. 率定计划（/calibration-plan）：档位与算法各点一遍');
for (const [preset, algorithm] of [['fast', 'SCE_UA'], ['precise', 'SCE_UA'], ['fast', 'GA'], ['fast', 'scipy']]) {
  const plan = await service.calibrationPlan(DATASET, MODEL);
  const found = plan.presets.find((p) => p.preset === preset);
  say(`  plan(${MODEL}, ${preset}) =`, { periods: plan.periods, budget: found && found.budget });
}
const planDefault = await service.calibrationPlan(DATASET, MODEL);
expect('计划给出训练/验证期', planDefault.periods?.ok === true, JSON.stringify(planDefault.periods));
expect('fast 预算 6200（xaj）', planDefault.presets.find((p) => p.preset === 'fast')?.budget?.plannedEvaluations === 6200, JSON.stringify(planDefault.presets.map((p) => p.budget?.plannedEvaluations)));
expect('precise 预算 24800（xaj）', planDefault.presets.find((p) => p.preset === 'precise')?.budget?.plannedEvaluations === 24800, JSON.stringify(planDefault.presets.map((p) => p.budget?.plannedEvaluations)));

step('5. 开始按钮的拒绝路径（不该真起任务）');
const good = planDefault.periods;
await expectReject('训练期不足 365 天被拒', () => service.startCalibration({
  model: MODEL, dataset: DATASET, basins: [BASIN],
  trainPeriod: ['2000-01-01', '2000-06-01'], testPeriod: ['2001-01-01', '2001-06-01'], preset: 'fast',
}), 'INVALID_INPUT');
await expectReject('验证期早于训练期被拒', () => service.startCalibration({
  model: MODEL, dataset: DATASET, basins: [BASIN],
  trainPeriod: ['1990-01-01', '1995-12-31'], testPeriod: ['1992-01-01', '1992-12-31'], preset: 'fast',
}), 'INVALID_INPUT');
await expectReject('没选流域被拒', () => service.startCalibration({
  model: MODEL, dataset: DATASET, basins: [], trainPeriod: good.trainPeriod, testPeriod: good.testPeriod, preset: 'fast',
}), 'INVALID_INPUT');
await expectReject('33 个流域被拒', () => service.startCalibration({
  model: MODEL, dataset: DATASET, basins: Array.from({ length: 33 }, (_, i) => `B${i}`),
  trainPeriod: good.trainPeriod, testPeriod: good.testPeriod, preset: 'fast',
}), 'INVALID_INPUT');
await expectReject('参数范围下界≥上界被拒', () => service.startCalibration({
  model: MODEL, dataset: DATASET, basins: [BASIN],
  trainPeriod: good.trainPeriod, testPeriod: good.testPeriod, preset: 'fast',
  paramRanges: { K: [1.0, 1.0] },
}), 'INVALID_INPUT');
await expectReject('未知参数名被拒', () => service.startCalibration({
  model: MODEL, dataset: DATASET, basins: [BASIN],
  trainPeriod: good.trainPeriod, testPeriod: good.testPeriod, preset: 'fast',
  paramRanges: { NOT_A_PARAM: [1, 2] },
}), 'INVALID_INPUT');

step('6. 取不到的东西要报错而不是返回空');
await expectReject('不存在的模型参数表被拒', () => service.modelParams('nope_model'), 'INVALID_INPUT');
await expectReject('不存在的产物被拒', () => service.artifactDetail('calibration/__nope__/x/y'), 'INVALID_INPUT');
await expectReject('不存在的任务取消被拒', () => service.cancelCalibration('cal-nope-999'), 'INVALID_INPUT');

step('7. 快照（任务条数据源）');
const snapshot = await service.snapshot();
say('jobs =', snapshot.jobs.map((j) => ({ id: j.id, kind: j.kind, model: j.model, status: j.status })));
say('artifacts.byClass =', snapshot.artifacts && snapshot.artifacts.byClass);

service.dispose();
console.log(`\n${failures === 0 ? '全部通过' : `有 ${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);