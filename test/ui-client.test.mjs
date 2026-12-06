// 客户端插件（client.js）的契约测试。
// 没有浏览器：用 vm 造一个最小的 window/document，假 React 只保留 createElement，
// 然后用假的 ctx.slots 把 apply() 跑一遍，检查注册出来的 key/id 是否成对。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { PUBLIC_READERS } from '../src/data/readers.js';

const CLIENT_FILE = fileURLToPath(new URL('../client.js', import.meta.url));
const SOURCE = readFileSync(CLIENT_FILE, 'utf8');

/** 按 client.js 的用法造最小宿主环境，返回 { module, warnings, styles } */
function loadClient() {
  const warnings = [];
  const styles = [];
  let loaded = null;

  const document = {
    getElementById(id) {
      return styles.some((style) => style.id === id) ? styles.find((style) => style.id === id) : null;
    },
    createElement(tag) {
      return { tag, id: '', textContent: '' };
    },
    head: {
      appendChild(node) {
        styles.push(node);
      },
    },
    documentElement: { appendChild() {} },
  };

  const window = {
    __ModuleLoader__: {
      load(entry) {
        loaded = entry;
      },
    },
  };

  const sandbox = {
    window,
    document,
    navigator: { language: 'zh-CN' },
    localStorage: { getItem: () => null, setItem() {} },
    console: { warn: (...args) => warnings.push(args.join(' ')), log() {}, error() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: CLIENT_FILE });

  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load');
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  };
  const module = loaded.factory((name) => {
    assert.equal(name, 'react', '客户端只应 require("react")');
    return React;
  });
  return { entry: loaded, module, warnings, styles };
}

test('TC-17-01 client.js 注册的模块 id 等于包名，且 inject 只有 slots', () => {
  const { entry, module } = loadClient();
  assert.equal(entry.id, 'dsh-hydrosystem');
  assert.equal(module.name, 'dsh-hydrosystem');
  assert.deepEqual([...module.inject], ['slots']);
  assert.equal(typeof module.apply, 'function');
});

test('TC-17-02 样式只插一次，且带固定 id', () => {
  const { module, styles } = loadClient();
  const id = module.__test.styleId;
  assert.equal(styles.filter((style) => style.id === id).length, 1);
  assert.match(module.__test.css(), /--dsw-alias-bg-layer-1/);
});

test('TC-17-03 文案：三个模块名齐全，且不含内部路径', () => {
  const { module } = loadClient();
  const strings = module.__test.strings.zh;
  for (const key of ['tabData', 'tabCalib', 'tabArtifacts']) {
    assert.ok(strings[key], `缺文案 ${key}`);
  }
  const all = Object.values(module.__test.strings)
    .flatMap((dict) => Object.values(dict))
    .join('\n');
  assert.doesNotMatch(all, /specs\//);
  assert.doesNotMatch(all, /\/Users\//);
});

test('TC-17-03b 名字是「水文工作台」，中英字典键集合一致', () => {
  const { module } = loadClient();
  const { zh, en } = module.__test.strings;
  assert.equal(zh.appName, '水文工作台');
  assert.equal(en.appName, 'Hydrology Workbench');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(zh)) {
    assert.ok(String(en[key] || '').length > 0, `英文缺文案 ${key}`);
  }
});

test('TC-17-03c 图标是水流纹（SVG path），不再用「水」字', () => {
  const { module } = loadClient();
  const source = readFileSync(CLIENT_FILE, 'utf8');
  assert.match(source, /function WaterWaves/);
  assert.match(source, /viewBox: '0 0 24 24'/);
  assert.match(source, /strokeLinecap: 'round'/);
  assert.doesNotMatch(source, /hyd-glyph/, '不应再存在汉字图标样式');
  assert.match(module.__test.css(), /\.hyd-logo\{/);
});

test('TC-17-04 演示数据形状（骨架期硬编码，接真实路由时本用例同步删除）', () => {
  const { module } = loadClient();
  const demo = module.__test.demo;
  assert.ok(demo.datasets.length >= 3);
  for (const item of demo.datasets) {
    const fields = ['id', 'kind', 'reader', 'path', 'basins', 'range', 'step', 'ready', 'missing', 'variables', 'basinsSample'];
    for (const field of fields) assert.ok(field in item, `dataset 缺 ${field}`);
    assert.ok(Array.isArray(item.missing), 'missing 必须是数组');
    assert.ok(Array.isArray(item.variables), 'variables 必须是数组');
    for (const variable of item.variables) {
      for (const field of ['name', 'unit', 'missingPct']) assert.ok(field in variable, `变量缺 ${field}`);
    }
    if (item.ready !== true) assert.ok(item.missing.length > 0, '未就绪的记录必须写明缺什么');
  }
  const kinds = new Set(demo.datasets.map((item) => item.kind));
  for (const kind of ['public', 'selfmade', 'other']) assert.ok(kinds.has(kind), `演示数据缺 ${kind} 类型`);
  // 「其余数据」那一份是测站数据：类型归 other，具体形态由 dataType 说。
  const other = demo.datasets.find((item) => item.kind === 'other');
  assert.equal(other.dataType, 'station');
  assert.ok(demo.datasets.some((item) => item.kind === 'selfmade' && item.dataType === 'selfmade'));
  assert.ok(demo.calibrations.length >= 2);
  for (const item of demo.calibrations) {
    for (const field of ['model', 'basin', 'preset', 'nse', 'calls']) assert.ok(field in item, `calibration 缺 ${field}`);
  }
  assert.ok(demo.plots.length >= 3);
  assert.ok(demo.others.length >= 2);
});

test('TC-17-05 apply() 注册 main 与 sidebar.panellist，且 key 与侧栏 id 相同', () => {
  const { module } = loadClient();
  const panelId = module.__test.panelId;

  const registered = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(key, run) {
        injected.push(key);
        if (typeof run !== 'function') return;
        const iterator = run();
        let step = iterator.next();
        while (!step.done) step = iterator.next();
      },
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  };

  module.apply(ctx);

  assert.ok(injected.includes('sidebar.panellist'));
  assert.ok(injected.includes('settings.section'));

  const main = registered.find((item) => item.name === 'main');
  const sidebar = registered.find((item) => item.name === 'sidebar.panellist');
  assert.ok(main, '必须注册 main 面板');
  assert.ok(sidebar, '必须注册侧栏条目');
  assert.equal(main.key, panelId);
  assert.equal(sidebar.id, panelId, 'main.key 必须等于 sidebar 条目 id，否则点了侧栏不会开面板');
  assert.equal(typeof sidebar.label, 'function');
  assert.equal(typeof main.label, 'function');
});

test('TC-17-06 slot 全挂时不抛异常（契约变化只 warn）', () => {
  const { module, warnings } = loadClient();
  const ctx = {
    slots: {
      inject() {
        throw new Error('slot registry unavailable');
      },
      register() {
        throw new Error('should not reach');
      },
    },
  };
  assert.doesNotThrow(() => module.apply(ctx));
  assert.ok(warnings.length >= 1);
});

test('TC-17-08 数据页是「信息条 + 左表右详情」结构，页头不再有副标题与演示标签', () => {
  const { module } = loadClient();
  const css = module.__test.css();
  for (const rule of ['.hyd-databar{', '.hyd-pane{', '.hyd-detail{', '.hyd-misslist{', '.hyd-mini{', '.hyd-bchip{']) {
    assert.ok(css.includes(rule), `样式缺 ${rule}`);
  }
  assert.ok(SOURCE.includes("className: 'hyd-databar'"), '必须渲染数据根信息条');
  assert.ok(SOURCE.includes("className: 'hyd-pane'"), '必须是左右两栏');
  assert.ok(SOURCE.includes("className: 'hyd-detail'"), '必须有详情面板');
  assert.doesNotMatch(SOURCE, /hyd-badge|hyd-subtitle/, '页头不再有演示标签与副标题');
  const { zh } = module.__test.strings;
  assert.equal(zh.subtitle, undefined);
  assert.equal(zh.demoTag, undefined);
});

test('TC-17-09 数据集类型只有三种：公开 / 自制 / 其余，未知回落到「其余数据」', () => {
  const { module } = loadClient();
  const label = module.__test.kindLabel;
  assert.equal(label('public'), '公开数据集');
  assert.equal(label('selfmade'), '自制数据集');
  assert.equal(label('other'), '其余数据');
  assert.equal(label('station'), '其余数据', '站点数据归到「其余数据」，不再单独一类');
  assert.equal(label('whatever'), '其余数据');
  assert.deepEqual(
    Array.from(module.__test.datasetTypes, (item) => item.id),
    ['public', 'selfmade', 'other'],
    '数据集类型就是这三种，不再有「自动判断」',
  );
});

test('TC-17-09b 数据类型用 hydrodatasource 的 11 个 reader，并各有人话标签', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  const ids = Array.from(module.__test.dataTypes, (item) => item.id);
  assert.equal(ids.length, 11);
  assert.ok(!ids.includes('auto'), '读取器不接受 auto，界面就不该给这个选项');
  for (const id of ids) {
    const label = module.__test.dataTypeLabel(id);
    assert.ok(label && label !== id, `数据类型 ${id} 缺人话标签`);
  }
  assert.equal(module.__test.dataTypeLabel('longterm'), '长序列');
  assert.equal(module.__test.dataTypeLabel('floodevent'), '场次洪水');
  assert.equal(zh.fieldDatasetTypeLabel, '数据集类型');
  assert.equal(zh.fieldDataTypeLabel, '数据类型');
  assert.ok(zh.helpDatasetType.includes('公开数据集'), '数据集类型旁边要有解释');
  assert.ok(zh.helpDataType.includes('长序列'), '数据类型旁边要有解释');
});

test('TC-17-10 数据页有两个数据入口：添加已有数据集 / 下载公开数据集', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  assert.equal(zh.actionAdd, '添加已有数据集');
  assert.equal(zh.actionDownload, '下载公开数据集');
  assert.ok(SOURCE.includes("className: 'hyd-actions'"), '按钮组必须在筛选条右侧');
  assert.ok(SOURCE.includes("setDialog('add')"));
  assert.ok(SOURCE.includes("setDialog('download')"));
  assert.ok(module.__test.css().includes('.hyd-btn{'));
});

test('TC-17-11 对话框：登记表单与下载候选都按真实动作说清楚', () => {
  const { module } = loadClient();
  assert.equal(typeof module.__test.dialog, 'function');
  // 表单里写的是 agent 真正会调的动作名，不是编的接口路径。
  assert.ok(SOURCE.includes('register_local'));
  assert.ok(SOURCE.includes('action: "download"'));
  // 下载候选：27 个公开数据集一个不少，且与 src/data/readers.js 的 PUBLIC_READERS 同集合。
  const catalog = module.__test.publicCatalog;
  assert.equal(catalog.length, 27);
  // 跨 realm：vm 里的数组原型与这里不同，先搬成普通数组再比。
  const ids = Array.from(catalog, (item) => item.id).sort();
  assert.deepEqual(ids, [...PUBLIC_READERS].sort());
  // 体积：只有实测/上游文档分档才写，其余必须 null（显示「体积待查」）。
  const caravan = catalog.find((item) => item.id === 'caravan');
  assert.equal(caravan.bytes, 12515557400, 'caravan 必须写 Zenodo 实测字节数');
  assert.equal(caravan.auto, true);
  assert.equal(catalog.filter((item) => item.auto).length, 1, '只有 caravan 能一键下载');
  const camelsUs = catalog.find((item) => item.id === 'camels_us');
  assert.equal(camelsUs.bytes, 14565262987, 'CAMELS-US 用 Zenodo 实测字节数，不是估的分档');
  assert.equal(camelsUs.sizeSource, 'zenodo:15529996', '体积必须带出处，否则无法复核');
  assert.equal(module.__test.formatBytes(camelsUs.bytes), '13.6 GiB');
  assert.equal(module.__test.formatBytes(521600377), '497 MB');
  // 上游没有固定发行地址的，不许编数字：界面显示「下载时探测」。
  const noBytes = Array.from(catalog.filter((item) => item.bytes === null), (item) => item.id);
  assert.equal(noBytes.length, 14, `应只有 14 个无固定地址，实际 ${noBytes.length}`);
  assert.ok(noBytes.includes('lamah_ce') && noBytes.includes('hysets'));
  assert.equal(module.__test.strings.zh.sizeProbe, '下载时探测');
});

test('TC-17-11b 添加已有数据集：可拖拽、也可点开系统目录选择框', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  assert.ok(SOURCE.includes("className: 'hyd-drop'"), '要有拖拽区');
  assert.ok(SOURCE.includes('onDrop: onDrop'));
  assert.ok(SOURCE.includes('getPathForFile'), '新 Electron 要走 webUtils.getPathForFile');
  // 「点击后跳出文件目录」走宿主原生选择框，不是网页的 <input type=file>。
  assert.ok(SOURCE.includes('openDirectoryPicker'), '拖拽区点击要能打开目录选择框');
  assert.ok(SOURCE.includes("ctx.get('uiWorkspace')"), '绑定宿主的 uiWorkspace.pickDirectory');
  assert.ok(zh.dropPick.includes('选文件夹'));
  // 宿主没有这个服务时必须是「什么都不发生」，不能假装选中了一个目录。
  module.__test.setDirectoryPicker(null);
  return module.__test.openDirectoryPicker().then((value) => {
    assert.equal(value, null);
    module.__test.setDirectoryPicker(() => Promise.resolve('/tmp/x'));
    return module.__test.openDirectoryPicker().then((picked) => assert.equal(picked, '/tmp/x'));
  });
});

test('TC-17-11c 目录 → 数据集 id：自动起名，认出公开数据集别名', () => {
  const { module } = loadClient();
  const { zh } = module.__test.strings;
  assert.equal(zh.fieldId, '数据集 id');
  assert.ok(SOURCE.includes('idFromPath'), '目录名要能自动变成 id');
  assert.ok(SOURCE.includes('publicAliasOf'), '目录里带着公开数据集别名时要自动认出来');
  // 渲染数据页的登记片段必须和真实工具参数一致：公开数据集不写 reader。
  assert.ok(SOURCE.includes('kind !== \'public\''), '片段要按类型决定写不写 reader');
  assert.ok(zh.publicNoType.includes('不用选'), '公开数据集要说明不用选数据类型');
});

test('TC-17-12 对话框的遮罩、输入框、代码块样式齐全', () => {
  const { module } = loadClient();
  const css = module.__test.css();
  for (const rule of ['.hyd-modal{', '.hyd-dialog{', '.hyd-input,.hyd-select{', '.hyd-code{', '.hyd-pubrow{']) {
    assert.ok(css.includes(rule), `样式缺 ${rule}`);
  }
  assert.match(css, /\.hyd-root\{[^}]*position:relative/, '遮罩要有定位祖先');
});

test('TC-17-07 注册时抛错只 warn，不影响另一个 slot', () => {
  const { module, warnings } = loadClient();
  const registered = [];
  const ctx = {
    slots: {
      inject(key, run) {
        const iterator = run();
        let step = iterator.next();
        while (!step.done) step = iterator.next();
      },
      register(definition) {
        if (definition.name === 'main') throw new Error('main occupied');
        registered.push(definition);
        return () => {};
      },
    },
  };
  assert.doesNotThrow(() => module.apply(ctx));
  assert.ok(warnings.some((line) => line.includes('sidebar registration failed')));
  assert.ok(registered.some((item) => item.name === 'settings.section'));
});