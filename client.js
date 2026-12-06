// dsh-hydrosystem · 浏览器半（DSH Web 客户端插件）
// 零构建：整份文件是一个 IIFE，通过 window.__ModuleLoader__ 注册；React 由宿主提供。
//
// 当前阶段：骨架 UI（三个模块：数据 / 模型率定 / 产物），数据全部是**演示用常量**，
// 不发起任何网络请求。真实数据通道（Host 只读路由）在 specs/17-ui.md 的下一步接入。
(function () {
  'use strict';

  var PANEL_ID = 'hydrosystem';
  var STYLE_ID = 'hydrosystem-ui';
  var LOCALE_KEY = 'hydrosystem.locale';

  // ---------------- 文案 ----------------

  var STRINGS = {
    zh: {
      appName: '水文工作台',
      tabData: '数据',
      tabCalib: '模型率定',
      tabArtifacts: '产物',
      navAll: '全部',
      navPublic: '公开数据集',
      navSelfmade: '自制目录',
      navOther: '其余数据',
      statusEnv: '环境',
      envReady: '已就绪',
      domains: '能力域',
      kpiDatasets: '数据集',
      kpiCalibs: '率定',
      kpiArtifacts: '产物',
      dataRoot: '数据根',
      registered: '已登记',
      diskUsage: '占用',
      orphanNote: '个目录没登记',
      orphanHint: '数据根下面还有目录没有登记。登记之后才能读，不然它们只是硬盘上的文件。',
      kindPublic: '公开数据集',
      kindSelfmade: '自制数据集',
      kindOther: '其余数据',
      colDataset: '数据集',
      colKind: '类型',
      colBasins: '流域',
      colRange: '时间覆盖',
      colStatus: '状态',
      statusReady: '就绪',
      statusIncomplete: '缺文件',
      fieldPath: '路径',
      fieldDataType: '数据类型',
      fieldBasins: '流域数',
      fieldRange: '时间覆盖',
      fieldStep: '时间步长',
      fieldVars: '变量与单位',
      colVar: '变量',
      colUnit: '单位',
      colMissing: '缺测',
      fieldBasinsList: '流域',
      fieldInspect: '体检结果',
      inspectRows: '行数',
      inspectMissing: '缺测',
      inspectAnomalies: '异常项',
      inspectNever: '还没体检过。让 agent 检查一次就会显示行数、缺测和异常项。',
      fieldMissing: '缺少的文件',
      missingFix: '补齐后重新检查就能读。自制数据集需要 timeseries/<步长>_units_info.json，以及 attributes.csv 里每个流域同名的 CSV。',
      emptyFiltered: '这个分类下暂时没有内容。',
      sectionRecords: '率定记录',
      sectionRecordsHint: '按时间倒序',
      fieldPreset: '档位',
      convergedYes: '已收敛',
      convergedNo: '未收敛',
      convergedUnknown: '—',
      callsSuffix: ' 次',
      calibIntro: '同一输入命中已有产物就跳过；改目标函数、时段或参数范围会重新算，并说明差在哪个字段。',
      sectionGallery: '图',
      sectionGalleryHint: '缩略图 · 点开看原图',
      sectionOthers: '指标与序列',
      emptyAll: '这里现在是空的。让 agent 做一次就有了。',
      unitCalls: '评估次数',
      actionAdd: '添加已有数据集',
      actionDownload: '下载公开数据集',
      dialogAddTitle: '添加已有数据集',
      dialogDownloadTitle: '下载公开数据集',
      fieldDir: '目录路径',
      fieldDirHint: '只登记，不复制也不移动。登记时插件会自己上溯到真正的数据集根——拖 CAMELS 的某个子目录也能定位。',
      fieldId: '数据集 id',
      fieldIdHint: '这份数据以后就叫这个名字：读它、算指标、画图都用它。公开数据集必须用它自己的名字。',
      fieldDatasetTypeLabel: '数据集类型',
      fieldDataTypeLabel: '数据类型',
      btnRegister: '登记',
      btnDownload: '下载',
      btnCancel: '取消',
      btnClose: '知道了',
      downloadHint: '下载会写进数据根下面的 dataset 目录。超过 1 GB 会先问你确认。',
      pendingNote: '这一步还没接真实接口。现在由 agent 执行，它会调用下面这个动作：',
      sizeProbe: '下载时探测',
      sizeFrom: '来源',
      sizeProbeHint: '上游没有固定发行地址（现场取或手工下载），体积只能等下载时探测。',
      notMeasured: '待统计',
      groupCamels: 'CAMELS 系列',
      groupCamelsh: 'CAMELSH 系列',
      groupCaravan: 'Caravan 系列',
      groupLamah: 'LamaH 系列',
      groupOther: '其他',
      caravanNote: '全球集合 · 上游固化的下载地址',
      autoDownload: '可一键下载',
      externalOnly: '需外部下载',
      downloadIntro: '共 27 个公开数据集。现在只有 caravan 能一键下载，其余 26 个要现在外部下好，再用「添加已有数据集」登记目录。',
      externalHint: '外部下载（例如用 aqua-fetch）之后，回到数据页点「添加已有数据集」把目录登记进来。',
      dropTitle: '把数据文件夹拖进来',
      dropHint: '拖进来，或者点一下这里选文件夹。宿主没给出绝对路径时，把路径粘到下面的输入框。',
      dropDone: '已取到路径',
      dropNameOnly: '拿到的是文件夹名「{name}」，宿主没给绝对路径，请在下面补全前缀。',
      helpBtn: '这是什么？',
      helpDatasetType: '公开数据集＝上游已经发布、有固定格式的现成数据集（CAMELS、Caravan 这类）。自制数据集＝你自己按「attributes.csv + 每个流域一个 CSV」摆出来的目录。其余数据＝测站、场次洪水、预报、属性表这类静态数据，各自有一套现成格式。',
      fieldDatasetTypeHint: '决定插件用什么方式去认这个目录。',
      helpDataType: '数据类型说的是「这份数据长什么样、该怎么读」，对应上游现成的读取器：长序列、场次洪水、测站、降雨……选错会读不出来或读成空。',
      fieldDataTypeHint: '认不出来时按目录结构猜一个最接近的。',
      publicNoType: '公开数据集自带格式，不用选数据类型。',
      dataTypeSelfmade: '自制数据集（attributes + 每流域一个 CSV）',
      dataTypeLongterm: '长序列',
      dataTypeFloodevent: '场次洪水',
      dataTypeForecast: '预报',
      dataTypeStation: '测站',
      dataTypeTghydro: 'TG 水文站网',
      dataTypeGages: 'GAGES',
      dataTypeGrdc: 'GRDC',
      dataTypeRsvrinflow: '水库入流',
      dataTypeRainfall: '降雨',
      dataTypeCrd: 'CRD',
      dropPick: '点这里选文件夹…',
    },
    en: {
      appName: 'Hydrology Workbench',
      tabData: 'Data',
      tabCalib: 'Calibration',
      tabArtifacts: 'Artifacts',
      navAll: 'All',
      navPublic: 'Public',
      navSelfmade: 'Self-made',
      navOther: 'Other data',
      statusEnv: 'Env',
      envReady: 'Ready',
      domains: 'Domains',
      kpiDatasets: 'Datasets',
      kpiCalibs: 'Calibrations',
      kpiArtifacts: 'Artifacts',
      dataRoot: 'Data root',
      registered: 'Registered',
      diskUsage: 'On disk',
      orphanNote: 'unregistered dirs',
      orphanHint: 'There are directories under the data root that were never registered. Until then they are just files on disk.',
      kindPublic: 'Public',
      kindSelfmade: 'Self-made',
      kindOther: 'Other data',
      colDataset: 'Dataset',
      colKind: 'Kind',
      colBasins: 'Basins',
      colRange: 'Coverage',
      colStatus: 'Status',
      statusReady: 'Ready',
      statusIncomplete: 'Incomplete',
      fieldPath: 'Path',
      fieldDataType: 'Data type',
      fieldBasins: 'Basins',
      fieldRange: 'Coverage',
      fieldStep: 'Step',
      fieldVars: 'Variables and units',
      colVar: 'Variable',
      colUnit: 'Unit',
      colMissing: 'Missing',
      fieldBasinsList: 'Basins',
      fieldInspect: 'Health check',
      inspectRows: 'Rows',
      inspectMissing: 'Missing',
      inspectAnomalies: 'Anomalies',
      inspectNever: 'Not checked yet. Ask the agent to inspect it and rows, gaps and anomalies show up here.',
      fieldMissing: 'Missing files',
      missingFix: 'Fill these in and re-check. A self-made dataset needs timeseries/<step>_units_info.json plus one CSV per basin listed in attributes.csv.',
      emptyFiltered: 'Nothing in this category yet.',
      sectionRecords: 'Calibration runs',
      sectionRecordsHint: 'newest first',
      fieldPreset: 'Preset',
      convergedYes: 'Converged',
      convergedNo: 'Open',
      convergedUnknown: '—',
      callsSuffix: ' calls',
      calibIntro: 'Identical inputs reuse an existing artifact; changing the objective, period or parameter ranges recomputes and reports which field differed.',
      sectionGallery: 'Plots',
      sectionGalleryHint: 'thumbnail · click to open',
      sectionOthers: 'Metrics and series',
      emptyAll: 'Empty for now. Ask the agent for one run.',
      unitCalls: 'evaluations',
      actionAdd: 'Add existing dataset',
      actionDownload: 'Download public dataset',
      dialogAddTitle: 'Add an existing dataset',
      dialogDownloadTitle: 'Download a public dataset',
      fieldDir: 'Directory',
      fieldDirHint: 'Nothing is copied or moved. On registration the plugin walks up to the real dataset root — dropping a CAMELS subfolder still works.',
      fieldId: 'Dataset id',
      fieldIdHint: 'This name is how you refer to the data later: reading, metrics and plots all use it. Public datasets must keep their own name.',
      fieldDatasetTypeLabel: 'Dataset type',
      fieldDataTypeLabel: 'Data type',
      btnRegister: 'Register',
      btnDownload: 'Download',
      btnCancel: 'Cancel',
      btnClose: 'Got it',
      downloadHint: 'Files go under the dataset directory of the data root. Anything over 1 GB is confirmed with you first.',
      pendingNote: 'This is not wired to a real endpoint yet. The agent performs it today by calling:',
      sizeProbe: 'probed at download',
      sizeFrom: 'Source',
      sizeProbeHint: 'Upstream publishes no fixed release URL (fetched live or downloaded by hand), so the size is only known at download time.',
      notMeasured: 'not measured',
      groupCamels: 'CAMELS family',
      groupCamelsh: 'CAMELSH family',
      groupCaravan: 'Caravan family',
      groupLamah: 'LamaH family',
      groupOther: 'Others',
      caravanNote: 'Global collection · download URL pinned upstream',
      autoDownload: 'One-click',
      externalOnly: 'Download outside',
      downloadIntro: 'All 27 public datasets are listed. Only caravan can be downloaded here today; the other 26 need to be fetched outside and then registered as a directory.',
      externalHint: 'Fetch it outside (e.g. with aqua-fetch), then register the folder with "Add existing dataset".',
      dropTitle: 'Drop a data folder here',
      dropHint: 'Drop a folder here, or click to pick one. If the host hides the absolute path, paste it below.',
      dropDone: 'Path captured',
      dropNameOnly: 'Only the folder name「{name}」came through — the host hid the absolute path, so complete it below.',
      helpBtn: 'What is this?',
      helpDatasetType: 'Public dataset: a published collection with a fixed layout (CAMELS, Caravan and friends). Self-made: a folder you assembled as attributes.csv plus one CSV per basin. Other data: stations, flood events, forecasts, attribute tables — each with its own laid-out format.',
      fieldDatasetTypeHint: 'Decides how the plugin recognises this folder.',
      helpDataType: 'The data type says what the data looks like and how it must be read; it maps to an upstream reader — long-term, flood event, station, rainfall and so on. Picking the wrong one yields nothing or an empty dataset.',
      fieldDataTypeHint: 'When unsure, pick the closest layout; the plugin also sniffs the folder.',
      publicNoType: 'Public datasets carry their own layout, so no data type is needed.',
      dataTypeSelfmade: 'Self-made (attributes + one CSV per basin)',
      dataTypeLongterm: 'Long-term',
      dataTypeFloodevent: 'Flood event',
      dataTypeForecast: 'Forecast',
      dataTypeStation: 'Station',
      dataTypeTghydro: 'TG gauge network',
      dataTypeGages: 'GAGES',
      dataTypeGrdc: 'GRDC',
      dataTypeRsvrinflow: 'Reservoir inflow',
      dataTypeRainfall: 'Rainfall',
      dataTypeCrd: 'CRD',
      dropPick: 'Or pick a folder…',
    },
  };

  function readLocale() {
    try {
      var saved = localStorage.getItem(LOCALE_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
      return 'zh';
    } catch (_error) {
      return 'zh';
    }
  }

  function saveLocale(value) {
    try {
      localStorage.setItem(LOCALE_KEY, value);
    } catch (_error) {
      /* 存不下也不影响本次会话 */
    }
  }

  function translator(lang) {
    var dict = STRINGS[lang] || STRINGS.zh;
    return function t(key) {
      return dict[key] != null ? dict[key] : String(key);
    };
  }

  // ---------------- 演示数据（骨架阶段；接真实路由后整段删除） ----------------

  // 数据根：真实路径是 <插件静态仓库>/dataset。这里只是把结构演示出来。
  // size 是 null：占用要从真实目录现扫（`du` 级别的递归统计），没接接口前不写数字。
  var DEMO_DATA_ROOT = { path: '~/.dsh/hydrosystem/dataset', datasets: 4, size: null, orphans: 1 };

  // 一条记录对应一次「登记」（hydro_dataset list 的一行），字段与真实返回体同形：
  // id / kind / reader / path / basins / range / step / ready / missing / variables / basinsSample / inspect。
  var DEMO_DATASETS = [
    {
      id: 'camels_us',
      kind: 'public',
      reader: 'camels_us',
      dataType: null,
      path: '~/.dsh/hydrosystem/dataset/camels_us',
      basins: 671,
      range: '1980-01-01 ~ 2014-12-31',
      step: '1D',
      ready: true,
      missing: [],
      variables: [
        { name: 'streamflow', unit: 'm³/s', missingPct: '8.7%' },
        { name: 'prcp', unit: 'mm/d', missingPct: '0%' },
        { name: 'pet', unit: 'mm/d', missingPct: '0%' },
        { name: 'tmean', unit: '°C', missingPct: '0%' },
      ],
      basinsSample: ['01013500', '01022500', '01047000', '01052500', '02235200'],
      inspect: { rows: '12 784', missing: '8.7%', anomalies: '0' },
    },
    {
      id: 'accept-selfmade',
      kind: 'selfmade',
      dataType: 'selfmade',
      reader: 'selfmade',
      path: '~/.dsh/hydrosystem/dataset/accept-selfmade',
      basins: 2,
      range: '2005-01-01 ~ 2014-12-31',
      step: '1D',
      ready: true,
      missing: [],
      variables: [{ name: 'flow', unit: 'mm/d', missingPct: '0%' }],
      basinsSample: ['acc_mid', 'acc_snow'],
      inspect: { rows: '3 652', missing: '0%', anomalies: '0' },
    },
    {
      id: 'accept-broken',
      kind: 'selfmade',
      dataType: 'selfmade',
      reader: 'selfmade',
      path: '~/.dsh/hydrosystem/dataset/accept-broken',
      basins: 2,
      range: '—',
      step: '1D',
      ready: false,
      missing: ['timeseries/1D_units_info.json', 'timeseries/1D/acc_low.csv'],
      variables: [],
      basinsSample: [],
      inspect: null,
    },
    {
      id: 'station-demo',
      kind: 'other',
      dataType: 'station',
      reader: 'station',
      path: '~/.dsh/hydrosystem/dataset/station-demo',
      basins: 3,
      range: '2016-01-01 ~ 2020-12-31',
      step: '1h',
      ready: true,
      missing: [],
      variables: [{ name: 'flow', unit: 'm³/s', missingPct: '2.1%' }],
      basinsSample: ['01013500', '01022500', '01031500'],
      inspect: { rows: '43 824', missing: '2.1%', anomalies: '3' },
    },
  ];

  // 上游发行地址上的真实体积（`node scripts/probe-dataset-sizes.mjs` 查得，2026-12-06）。
  // 只收有固定发行地址的；没有固定地址的（aqua_fetch 现场取 / 手工下载）留空，
  // 界面显示「下载时探测」——写个猜的数字，用户会以为点一下就好。
  var PUBLIC_SIZES = {
    camels_us: { bytes: 14565262987, source: 'zenodo:15529996' },
    camels_aus: { bytes: 2126975731, source: 'zenodo:14289037' },
    camels_br: { bytes: 1412758205, source: 'zenodo:15025488' },
    camels_ch: { bytes: 793112473, source: 'zenodo:15025258' },
    camels_de: { bytes: 2223097922, source: 'zenodo:16755906' },
    camels_fi: { bytes: 382293821, source: 'zenodo:16257216' },
    camels_ind: { bytes: 529439635, source: 'zenodo:14999580' },
    camels_lux: { bytes: 1418404208, source: 'zenodo:14910359' },
    camels_nz: { bytes: 5177041424, source: 'figshare:28827644' },
    camels_pe: { bytes: 122152289, source: 'zenodo:21195425' },
    caravan: { bytes: 12515557400, source: 'zenodo:7944025' },
    caravan_dk: { bytes: 521600377, source: 'zenodo:15200118' },
    grdc_caravan: { bytes: 16418477976, source: 'zenodo:15349031' },
  };

  // 公开数据集：27 个 reader 别名，与 src/data/readers.js 的 PUBLIC_READERS 一一对应。
  // 体积只写有出处的：caravan 是 Zenodo 实测字节数；带区间的来自上游文档分档；
  // 其余写 null（显示「体积待查」）。估出来的数字会让人以为是「随手点一下」，
  // 而 CAMELS-US 全量压缩包就有十几个 GB（本地 5 个 zip 实测合计 13.6 GB）。
  var PUBLIC_GROUPS = [
    {
      id: 'camels',
      labelKey: 'groupCamels',
      items: [
        { id: 'camels_us' },
        { id: 'camels_aus' },
        { id: 'camels_br' },
        { id: 'camels_cl' },
        { id: 'camels_col' },
        { id: 'camels_ch' },
        { id: 'camels_de' },
        { id: 'camels_dk' },
        { id: 'camels_fi' },
        { id: 'camels_fr' },
        { id: 'camels_gb' },
        { id: 'camels_ind' },
        { id: 'camels_lux' },
        { id: 'camels_nz' },
        { id: 'camels_pe' },
        { id: 'camels_se' },
      ],
    },
    {
      id: 'camelsh',
      labelKey: 'groupCamelsh',
      items: [{ id: 'camelsh' }, { id: 'camelsh_kr' }],
    },
    {
      id: 'caravan',
      labelKey: 'groupCaravan',
      items: [{ id: 'caravan', auto: true, noteKey: 'caravanNote' }, { id: 'caravan_dk' }, { id: 'grdc_caravan' }],
    },
    {
      id: 'lamah',
      labelKey: 'groupLamah',
      items: [{ id: 'lamah_ce' }, { id: 'lamah_ice' }],
    },
    {
      id: 'other',
      labelKey: 'groupOther',
      items: [{ id: 'hysets' }, { id: 'bull' }, { id: 'estreams' }, { id: 'simbi' }],
    },
  ];

  // 拍平一份，测试与「下载候选」判定都读这个。
  var PUBLIC_DATASETS = [];
  PUBLIC_GROUPS.forEach(function (group) {
    group.items.forEach(function (item) {
      var known = PUBLIC_SIZES[item.id];
      PUBLIC_DATASETS.push({
        id: item.id,
        bytes: known ? known.bytes : null,
        sizeSource: known ? known.source : null,
        auto: item.auto === true,
        group: group.id,
      });
    });
  });

  // 按 id 查拍平后的那条（体积 / 来源 / 是否可一键下载都在里面）。
  var PUBLIC_BY_ID = {};
  PUBLIC_DATASETS.forEach(function (item) {
    PUBLIC_BY_ID[item.id] = item;
  });

  /** 字节 → 人能读的体积。二进制单位，和上游发行页一致。 */
  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    var gib = bytes / 1073741824;
    if (gib >= 1) return (Math.round(gib * 10) / 10) + ' GiB';
    return Math.round(bytes / 1048576) + ' MB';
  }

  // 数据集类型：用户只要认这三种。站点 / 场次洪水 / 预报 / 属性表这类静态数据都归「其余数据」，
  // 它们之间的差别交给下面的「数据类型」——那是用户能说清的东西（长序列？场次洪水？）。
  var DATASET_TYPES = [
    { id: 'public', key: 'kindPublic' },
    { id: 'selfmade', key: 'kindSelfmade' },
    { id: 'other', key: 'kindOther' },
  ];

  // 数据类型：来自 hydrodatasource 的 11 个 reader 别名，按用户能认的说法排。
  // 公开数据集不需要选这个（它自带 reader），所以这里只列自制与其余数据这一侧。
  var DATA_TYPES = [
    { id: 'selfmade', key: 'dataTypeSelfmade' },
    { id: 'longterm', key: 'dataTypeLongterm' },
    { id: 'floodevent', key: 'dataTypeFloodevent' },
    { id: 'forecast', key: 'dataTypeForecast' },
    { id: 'station', key: 'dataTypeStation' },
    { id: 'tghydro', key: 'dataTypeTghydro' },
    { id: 'gages', key: 'dataTypeGages' },
    { id: 'grdc', key: 'dataTypeGrdc' },
    { id: 'rsvrinflow', key: 'dataTypeRsvrinflow' },
    { id: 'rainfall', key: 'dataTypeRainfall' },
    { id: 'crd', key: 'dataTypeCrd' },
  ];

  function dataTypeLabel(t, id) {
    for (var index = 0; index < DATA_TYPES.length; index += 1) {
      if (DATA_TYPES[index].id === id) return t(DATA_TYPES[index].key);
    }
    return id ? String(id) : '';
  }

  // 打开系统目录选择框：宿主提供 uiWorkspace.pickDirectory 时才有；没有就返回 null。
  var directoryPicker = null;
  function setDirectoryPicker(fn) {
    directoryPicker = typeof fn === 'function' ? fn : null;
  }
  function openDirectoryPicker() {
    if (!directoryPicker) return Promise.resolve(null);
    try {
      return Promise.resolve(directoryPicker());
    } catch (error) {
      return Promise.resolve(null);
    }
  }

  var KIND_KEY = { public: 'kindPublic', selfmade: 'kindSelfmade', other: 'kindOther' };

  function kindLabel(t, kind) {
    return t(KIND_KEY[kind] || 'kindOther');
  }

  var DEMO_CALIBRATIONS = [
    { model: 'gr4j', basin: '02464000', preset: 'fast', nse: 0.6284, calls: 642, converged: true, params: 'x1 997.3 · x2 -4.60 · x3 89.4', when: '2 小时前' },
    { model: 'xaj', basin: '08013000', preset: 'fast', nse: 0.6025, calls: 1860, converged: true, params: 'SM 36.2 · KI 0.121 · CG 0.98', when: '昨天' },
    { model: 'hymod', basin: '02298123', preset: 'precise', nse: 0.7714, calls: 4820, converged: false, params: 'cmax 412 · bexp 0.31 · alpha 0.92', when: '2 天前' },
    { model: 'gr4j', basin: '02235200', preset: 'fast', nse: -4.285, calls: 642, converged: null, params: 'x1 1160.9 · x2 -4.86 · x3 209.4', when: '3 天前' },
  ];

  var DEMO_PLOTS = [
    { kind: 'timeseries', basin: '01013500', when: '2 小时前' },
    { kind: 'fdc', basin: '01052500', when: '昨天' },
    { kind: 'scatter', basin: '2010–2011', when: '昨天' },
    { kind: 'map', basin: '8 站', when: '2 天前' },
    { kind: 'rainfall_runoff', basin: '14301000', when: '2 天前' },
    { kind: 'box', basin: '4 站', when: '3 天前' },
  ];

  var DEMO_OTHERS = [
    { kind: 'diagnose', group: 'metric', title: 'NSE 0.729 · KGE 0.673', sub: 'camels_us / 01052500 · 观测 vs 模型 05', when: '2 小时前' },
    { kind: 'qc', group: 'qc', title: 'verdict: clean · 7 项检查', sub: 'camels_us / 01052500 · 12692 行', when: '昨天' },
    { kind: 'series', group: 'series', title: 'read_ts · 12692 个时间步', sub: 'camels_us / 01052500 · streamflow m³/s', when: '昨天' },
    { kind: 'convert', group: 'series', title: 'm³/s → mm/d · 系数 0.2251055', sub: 'camels_us / 01052500 · 面积 383.82 km²', when: '3 天前' },
  ];

  // 顶部「能力域」指示灯：三个域依次是 数据 / 模型率定 / 产物。
  var DEMO_DOMAINS = [
    { key: 'data', on: true },
    { key: 'calib', on: true },
    { key: 'artifacts', on: true },
  ];

  // ---------------- 样式 ----------------

  function css() {
    return (
      '.hyd-root{--hyd-fg:var(--dsw-alias-label-primary,#1b1d22);--hyd-fg2:var(--dsw-alias-label-secondary,#4b5058);' +
      '--hyd-mut:var(--dsw-alias-label-tertiary,#7c828c);--hyd-cap:var(--dsw-alias-label-caption,#9aa0a9);' +
      '--hyd-line:var(--dsw-alias-border-l1,rgba(20,20,30,.10));--hyd-line2:var(--dsw-alias-border-l2,rgba(20,20,30,.16));' +
      '--hyd-panel:var(--dsw-alias-bg-layer-1,#fff);--hyd-sunken:var(--dsw-alias-bg-layer-2,#f4f5f7);' +
      '--hyd-brand:var(--dsw-alias-brand-primary,#1f6feb);--hyd-ok:var(--dsw-alias-state-success-primary,#1a7f37);' +
      '--hyd-warn:var(--dsw-alias-state-warn-primary,#9a6700);--hyd-bad:var(--dsw-alias-state-error-primary,#b42318);' +
      '--hyd-water:#2a8ad8;' +
      'color:var(--hyd-fg);font:13px/1.55 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;' +
      'display:flex;flex-direction:column;height:100%;min-height:0;background:var(--hyd-panel);position:relative;}' +
      '.hyd-head{padding:18px 22px 0;display:flex;align-items:flex-start;gap:14px;flex-wrap:wrap;}' +
      '.hyd-brand{display:flex;align-items:flex-start;gap:12px;min-width:0;flex:1 1 420px;}' +
      '.hyd-logo{width:40px;height:40px;border-radius:12px;flex:none;display:flex;align-items:center;justify-content:center;' +
      'background:var(--hyd-water);color:#fff;box-shadow:0 1px 2px rgba(0,0,0,.12);}' +
      '.hyd-brand-txt{min-width:0;}' +
      '.hyd-title{margin:0;font-size:21px;font-weight:700;letter-spacing:.01em;line-height:1.3;display:flex;align-items:center;gap:8px;}' +
      '.hyd-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}' +
      '.hyd-seg{display:flex;align-items:center;border:1px solid var(--hyd-line2);border-radius:999px;background:var(--hyd-panel);overflow:hidden;}' +
      '.hyd-seg button{appearance:none;border:0;background:transparent;color:var(--hyd-mut);font:inherit;font-size:12px;' +
      'padding:4px 10px;cursor:pointer;line-height:1.5;}' +
      '.hyd-seg button.on{color:var(--hyd-fg);font-weight:600;background:var(--hyd-sunken);}' +
      '.hyd-pill{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--hyd-line2);border-radius:999px;' +
      'background:var(--hyd-panel);padding:4px 11px;font-size:12px;color:var(--hyd-mut);white-space:nowrap;}' +
      '.hyd-pill b{color:var(--hyd-fg);font-weight:600;}' +
      '.hyd-dots{display:inline-flex;gap:3px;}' +
      '.hyd-dots i{width:5px;height:5px;border-radius:50%;background:var(--hyd-line2);}' +
      '.hyd-dots i.on{background:var(--hyd-water);}' +
      '.hyd-stats{display:flex;align-items:stretch;border:1px solid var(--hyd-line2);border-radius:11px;background:var(--hyd-panel);overflow:hidden;}' +
      '.hyd-stat{padding:5px 15px;text-align:center;}' +
      '.hyd-stat+.hyd-stat{border-left:1px solid var(--hyd-line);}' +
      '.hyd-stat b{display:block;font-size:17px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums;letter-spacing:.01em;}' +
      '.hyd-stat span{font-size:10.5px;color:var(--hyd-cap);}' +
      '.hyd-nav{margin:14px 22px 0;display:flex;gap:2px;border:1px solid var(--hyd-line2);border-radius:12px;padding:4px;' +
      'background:var(--hyd-panel);}' +
      '.hyd-nav button{appearance:none;border:0;background:transparent;color:var(--hyd-fg2);font:inherit;font-size:13px;' +
      'padding:7px 22px;border-radius:9px;cursor:pointer;transition:background .12s ease;}' +
      '.hyd-nav button:hover{background:var(--hyd-sunken);}' +
      '.hyd-nav button.on{color:var(--hyd-fg);font-weight:650;background:var(--hyd-sunken);}' +
      '.hyd-subnav{padding:12px 22px 0;display:flex;gap:8px;flex-wrap:wrap;}' +
      '.hyd-chip{appearance:none;font:inherit;font-size:12px;padding:4px 13px;border-radius:999px;cursor:pointer;' +
      'border:1px solid var(--hyd-line2);background:var(--hyd-panel);color:var(--hyd-fg2);}' +
      '.hyd-chip:hover{border-color:var(--hyd-mut);}' +
      '.hyd-chip.on{background:var(--hyd-fg);border-color:var(--hyd-fg);color:var(--hyd-panel);font-weight:500;}' +
      '.hyd-body{flex:1;min-height:0;overflow:auto;padding:14px 22px 28px;display:flex;flex-direction:column;gap:20px;}' +
      '.hyd-sec{display:flex;flex-direction:column;gap:9px;}' +
      '.hyd-sec-h{display:flex;align-items:baseline;gap:8px;}' +
      '.hyd-sec-h h2{margin:0;font-size:13px;font-weight:650;}' +
      '.hyd-sec-h em{font-style:normal;font-size:11.5px;color:var(--hyd-cap);}' +
      '.hyd-note{font-size:11.5px;color:var(--hyd-mut);}' +
      '.hyd-table{width:100%;border-collapse:collapse;font-size:12px;}' +
      '.hyd-table th{text-align:left;font-weight:500;color:var(--hyd-mut);padding:6px 8px;border-bottom:1px solid var(--hyd-line2);white-space:nowrap;}' +
      '.hyd-table td{padding:8px;border-bottom:1px solid var(--hyd-line);color:var(--hyd-fg2);white-space:nowrap;}' +
      '.hyd-table td.num{font-variant-numeric:tabular-nums;}' +
      '.hyd-table tr:hover td{background:var(--hyd-sunken);}' +
      '.hyd-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--hyd-fg);}' +
      '.hyd-tag{display:inline-block;font-size:11px;line-height:1.5;padding:1px 8px;border-radius:999px;border:1px solid var(--hyd-line2);color:var(--hyd-fg2);}' +
      '.hyd-tag.ok{color:var(--hyd-ok);border-color:color-mix(in srgb,var(--hyd-ok) 40%,transparent);}' +
      '.hyd-tag.warn{color:var(--hyd-warn);border-color:color-mix(in srgb,var(--hyd-warn) 40%,transparent);}' +
      '.hyd-missing{display:block;font-size:11px;color:var(--hyd-warn);margin-top:1px;}' +
      '.hyd-list{display:flex;flex-direction:column;gap:8px;}' +
      '.hyd-card{border:1px solid var(--hyd-line);border-radius:11px;padding:10px 13px;display:flex;align-items:center;gap:14px;' +
      'transition:border-color .12s ease;}' +
      '.hyd-card:hover{border-color:var(--hyd-line2);}' +
      '.hyd-card .main{flex:1;min-width:0;}' +
      '.hyd-card .line1{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--hyd-fg);}' +
      '.hyd-card .line2{font-size:11.5px;color:var(--hyd-mut);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
      '.hyd-nse{font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;min-width:64px;text-align:right;}' +
      '.hyd-nse.s1{color:var(--hyd-ok);}.hyd-nse.s2{color:var(--hyd-fg);}.hyd-nse.s3{color:var(--hyd-bad);}' +
      '.hyd-when{font-size:11px;color:var(--hyd-cap);min-width:58px;text-align:right;}' +
      '.hyd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(156px,1fr));gap:10px;}' +
      '.hyd-thumb{border:1px solid var(--hyd-line);border-radius:10px;overflow:hidden;background:var(--hyd-sunken);cursor:pointer;}' +
      '.hyd-thumb:hover{border-color:var(--hyd-line2);}' +
      '.hyd-thumb .img{height:78px;position:relative;' +
      'background:repeating-linear-gradient(90deg,color-mix(in srgb,var(--hyd-brand) 26%,transparent) 0 1.5px,transparent 1.5px 9px),' +
      'linear-gradient(180deg,transparent 56%,color-mix(in srgb,var(--hyd-brand) 16%,transparent) 56%);}' +
      '.hyd-thumb .cap{padding:6px 8px;font-size:11px;color:var(--hyd-mut);border-top:1px solid var(--hyd-line);' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
      '.hyd-actions{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;}' +
      '.hyd-btn{appearance:none;font:inherit;font-size:12px;padding:5px 12px;border-radius:8px;cursor:pointer;' +
      'border:1px solid var(--hyd-line2);background:var(--hyd-panel);color:var(--hyd-fg);display:inline-flex;' +
      'align-items:center;gap:6px;white-space:nowrap;}' +
      '.hyd-btn:hover{border-color:var(--hyd-mut);}' +
      '.hyd-btn.primary{background:var(--hyd-water);border-color:var(--hyd-water);color:#fff;font-weight:500;}' +
      '.hyd-btn.primary:hover{filter:brightness(1.06);}' +
      '.hyd-btn.ghost{background:transparent;}' +
      '.hyd-modal{position:absolute;inset:0;background:rgba(16,18,24,.32);display:flex;align-items:flex-start;' +
      'justify-content:center;padding:70px 20px 20px;z-index:20;}' +
      '.hyd-dialog{width:100%;max-width:430px;background:var(--hyd-panel);border:1px solid var(--hyd-line2);border-radius:13px;' +
      'box-shadow:0 14px 36px rgba(0,0,0,.20);padding:16px;display:flex;flex-direction:column;gap:12px;}' +
      '.hyd-dialog h3{margin:0;font-size:14px;font-weight:650;}' +
      '.hyd-dialog .row{display:flex;flex-direction:column;gap:5px;}' +
      '.hyd-dialog label{font-size:11.5px;color:var(--hyd-cap);}' +
      '.hyd-input,.hyd-select{appearance:none;font:inherit;font-size:12px;padding:6px 9px;border-radius:8px;' +
      'border:1px solid var(--hyd-line2);background:var(--hyd-panel);color:var(--hyd-fg);width:100%;box-sizing:border-box;}' +
      '.hyd-hint{font-size:11px;color:var(--hyd-cap);line-height:1.6;}' +
      '.hyd-dialog .foot{display:flex;justify-content:flex-end;gap:8px;margin-top:2px;}' +
      '.hyd-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.6;' +
      'background:var(--hyd-sunken);border:1px solid var(--hyd-line);border-radius:8px;padding:9px 11px;' +
      'white-space:pre-wrap;overflow-wrap:anywhere;color:var(--hyd-fg);}' +
      '.hyd-pubrow{display:flex;align-items:center;gap:10px;border:1px solid var(--hyd-line);border-radius:9px;padding:8px 10px;}' +
      '.hyd-pubrow.external{opacity:.92;background:transparent;}' +
      '.hyd-pubrow .tag{font-size:10.5px;color:var(--hyd-mut);border:1px solid var(--hyd-line);border-radius:999px;padding:2px 7px;white-space:nowrap;}' +
      '.hyd-plist{display:flex;flex-direction:column;gap:6px;max-height:44vh;overflow:auto;padding-right:2px;}' +
      '.hyd-group{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--hyd-mut);margin:6px 0 0;}' +
      '.hyd-group .count{font-variant-numeric:tabular-nums;opacity:.7;}' +
      '.hyd-drop{display:flex;flex-direction:column;gap:4px;border:1px dashed var(--hyd-line2);border-radius:10px;padding:12px;text-align:center;background:var(--hyd-soft);}' +
      '.hyd-drop.filled{border-style:solid;border-color:var(--hyd-brand);}' +
      '.hyd-drop .big{font-size:12px;font-weight:600;}' +
      '.hyd-drop .sub{font-size:11px;color:var(--hyd-mut);}' +
      '.hyd-drop .pick{margin-top:2px;font-size:11.5px;color:var(--hyd-brand);}' +
      '.hyd-drop:hover{border-color:var(--hyd-brand);}' +
      '.hyd-drop:hover .pick{text-decoration:underline;}' +
      '.hyd-dialog .row .lab{display:flex;align-items:center;gap:6px;}' +
      '.hyd-help{display:inline-block;}' +
      '.hyd-help summary{font-size:11px;color:var(--hyd-mut);cursor:pointer;list-style:none;border-bottom:1px dotted var(--hyd-line2);}' +
      '.hyd-help summary::-webkit-details-marker{display:none;}' +
      '.hyd-help[open] summary{color:var(--hyd-brand);}' +
      '.hyd-help .hyd-hint{margin-top:4px;}' +
      '.hyd-adv{margin-top:2px;}' +
      '.hyd-adv summary{font-size:11.5px;color:var(--hyd-fg2);cursor:pointer;}' +
      '.hyd-pubrow .main{flex:1;min-width:0;}' +
      '.hyd-pubrow b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;}' +
      '.hyd-pubrow .sub{font-size:11px;color:var(--hyd-mut);margin-top:2px;}' +
      '.hyd-pubrow .size{font-size:11.5px;color:var(--hyd-fg2);font-variant-numeric:tabular-nums;white-space:nowrap;cursor:help;}' +
      '.hyd-pubrow .size.probe{color:var(--hyd-mut);}' +
      '.hyd-databar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;border:1px solid var(--hyd-line);border-radius:11px;' +
      'padding:8px 13px;background:var(--hyd-sunken);font-size:12px;color:var(--hyd-mut);}' +
      '.hyd-databar .k{color:var(--hyd-cap);}' +
      '.hyd-databar b{color:var(--hyd-fg);font-weight:600;font-variant-numeric:tabular-nums;}' +
      '.hyd-databar .sep{color:var(--hyd-line2);}' +
      '.hyd-orphan{margin-top:-10px;font-size:11.5px;color:var(--hyd-warn);}' +
      '.hyd-pane{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(258px,1fr);gap:16px;align-items:start;}' +
      '@media (max-width:760px){.hyd-pane{grid-template-columns:minmax(0,1fr);}}' +
      '.hyd-tbl{border:1px solid var(--hyd-line);border-radius:11px;overflow:hidden;}' +
      '.hyd-tbl .hyd-table td{border-bottom:1px solid var(--hyd-line);}' +
      '.hyd-tbl .hyd-table tr:last-child td{border-bottom:0;}' +
      '.hyd-tbl .hyd-table tbody tr{cursor:pointer;}' +
      '.hyd-tbl .hyd-table tr.sel td{background:var(--hyd-sunken);}' +
      '.hyd-tbl .hyd-table tr.sel td:first-child{box-shadow:inset 2px 0 0 var(--hyd-water);}' +
      '.hyd-detail{border:1px solid var(--hyd-line);border-radius:11px;padding:13px 14px;display:flex;flex-direction:column;gap:13px;' +
      'background:var(--hyd-panel);position:sticky;top:0;}' +
      '.hyd-detail-h{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}' +
      '.hyd-detail-h b{font-size:13.5px;}' +
      '.hyd-fields{display:flex;flex-direction:column;gap:7px;}' +
      '.hyd-field{display:grid;grid-template-columns:72px minmax(0,1fr);gap:10px;font-size:12px;align-items:baseline;}' +
      '.hyd-field>span{color:var(--hyd-cap);}' +
      '.hyd-field .hyd-mono{overflow-wrap:anywhere;}' +
      '.hyd-mini{width:100%;border-collapse:collapse;font-size:11.5px;}' +
      '.hyd-mini th{text-align:left;font-weight:500;color:var(--hyd-cap);padding:4px 6px;border-bottom:1px solid var(--hyd-line2);}' +
      '.hyd-mini td{padding:5px 6px;border-bottom:1px solid var(--hyd-line);color:var(--hyd-fg2);}' +
      '.hyd-mini tr:last-child td{border-bottom:0;}' +
      '.hyd-mini .num{text-align:right;font-variant-numeric:tabular-nums;}' +
      '.hyd-chipset{display:flex;flex-wrap:wrap;gap:5px;}' +
      '.hyd-bchip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:2px 7px;' +
      'border:1px solid var(--hyd-line2);border-radius:6px;color:var(--hyd-fg2);}' +
      '.hyd-bchip.more{font-family:inherit;color:var(--hyd-cap);border-style:dashed;}' +
      '.hyd-misslist{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:5px;}' +
      '.hyd-misslist li{font-size:11.5px;}' +
      '.hyd-misslist .hyd-mono{color:var(--hyd-bad);overflow-wrap:anywhere;}' +
      '.hyd-empty{border:1px dashed var(--hyd-line2);border-radius:11px;padding:26px;text-align:center;color:var(--hyd-cap);font-size:12px;}'
    );
  }

  function ensureStyles() {
    try {
      if (document.getElementById(STYLE_ID)) return;
      var el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = css();
      (document.head || document.documentElement).appendChild(el);
    } catch (_error) {
      /* 样式注入失败不该影响功能 */
    }
  }

  // ---------------- UI ----------------

  window.__ModuleLoader__.load({
    id: 'dsh-hydrosystem',
    factory: function (require) {
      var React = require('react');
      var h = React.createElement;
      // 组件尖括号的占位：正常宿主有 Fragment，缺了也能退化成 div（不影响布局时同理）。
      var Frag = React.Fragment || 'div';

      ensureStyles();

      // 水流图标：三条起伏的水纹，stroke 用 currentColor，跟随主题与容器颜色。
      function WaterWaves(props) {
        var size = props && props.size ? props.size : 22;
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
          h('path', {
            d: 'M2.5 8.4c2.1-2.2 3.9-2.2 6 0s3.9 2.2 6 0 3.9-2.2 6 0',
            stroke: 'currentColor',
            strokeWidth: 1.9,
            strokeLinecap: 'round',
          }),
          h('path', {
            d: 'M2.5 13.2c2.1-2.2 3.9-2.2 6 0s3.9 2.2 6 0 3.9-2.2 6 0',
            stroke: 'currentColor',
            strokeWidth: 1.9,
            strokeLinecap: 'round',
            opacity: 0.78,
          }),
          h('path', {
            d: 'M2.5 18c2.1-2.2 3.9-2.2 6 0s3.9 2.2 6 0 3.9-2.2 6 0',
            stroke: 'currentColor',
            strokeWidth: 1.9,
            strokeLinecap: 'round',
            opacity: 0.5,
          }),
        );
      }

      function StatusTag(props) {
        var ready = props.ready;
        return h('span', { className: 'hyd-tag ' + (ready ? 'ok' : 'warn') }, props.label);
      }

      function SectionHead(props) {
        return h('div', { className: 'hyd-sec-h' }, h('h2', null, props.title), props.hint ? h('em', null, props.hint) : null);
      }

      // ---- 数据 ----

      // 一行「字段 → 值」。数据页的详情面板全靠它排版。
      function Field(props) {
        return h(
          'div',
          { className: 'hyd-field' },
          h('span', null, props.label),
          h('div', { className: props.mono ? 'hyd-mono' : '' }, props.value),
        );
      }

      // 添加 / 下载的对话框。表单只收参数，真正的动作由 agent 调 hydro_dataset 执行。
      function DataDialog(props) {
        var t = props.t;
        var mode = props.mode;
        var [dir, setDir] = React.useState('');
        var [id, setId] = React.useState('');
        var [idTouched, setIdTouched] = React.useState(false);
        var [kind, setKind] = React.useState('selfmade');
        var [dataType, setDataType] = React.useState('selfmade');
        var [pending, setPending] = React.useState(null);
        var [dropped, setDropped] = React.useState(null);
        var [picked, setPicked] = React.useState(null);

        function pick(event) {
          return event && event.target ? event.target.value : '';
        }

        // 拖进来的文件夹：Electron 里 File 带 path；新版本要用 webUtils.getPathForFile。
        // 两条都拿不到就只留文件夹名，让用户在下面补全——绝不猜路径。
        function pathOfFile(file) {
          if (!file) return '';
          if (typeof file.path === 'string' && file.path) return file.path;
          try {
            var electron = require('electron');
            var webUtils = electron && electron.webUtils;
            if (webUtils && typeof webUtils.getPathForFile === 'function') {
              return webUtils.getPathForFile(file) || '';
            }
          } catch (error) {
            /* 非 Electron 宿主：拿不到绝对路径，走手工填写 */
          }
          return '';
        }

        // 目录名 → 数据集 id（小写、非字母数字折成 -）。用户改过就不再自动覆盖。
        function idFromPath(value) {
          var tail = String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
          return tail
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
        }

        // 目录名里直接带着公开数据集别名（CAMELS_US、camels_us_v2…）就认出来：
        // 公开数据集只能用它自己的名字，免得用户手打错一个字母后面全对不上。
        function publicAliasOf(value) {
          var text = String(value || '').toLowerCase();
          for (var index = 0; index < PUBLIC_DATASETS.length; index += 1) {
            var candidate = PUBLIC_DATASETS[index].id;
            if (text.indexOf(candidate) !== -1) return candidate;
          }
          return '';
        }

        function adoptPath(value) {
          if (typeof value !== 'string' || value === '') return;
          setDir(value);
          setDropped({ name: value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value, full: value });
          var alias = publicAliasOf(value);
          if (alias) {
            setKind('public');
            setId(alias);
            setIdTouched(true);
            return;
          }
          if (!idTouched) setId(idFromPath(value));
        }

        function onDrop(event) {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
          var files = event && event.dataTransfer ? event.dataTransfer.files : null;
          var first = files && files.length ? files[0] : null;
          if (!first) return;
          var full = pathOfFile(first);
          if (full) adoptPath(full);
          else setDropped({ name: first.name || '', full: '' });
        }

        var body;
        if (pending) {
          var code;
          if (pending === 'add') {
            // 公开数据集的 reader 必须留空（插件按 id 认），写上去反而会被拒，
            // 所以这里按类型决定写不写——片段要和真实工具参数一致，不能糊。
            var lines = [
              'hydro_dataset {',
              '  action: "register_local",',
              '  id: ' + JSON.stringify(id || '<数据集 id>') + ',',
              '  path: ' + JSON.stringify(dir || '<目录绝对路径>'),
            ];
            if (kind !== 'public') lines[3] = lines[3] + ',';
            if (kind !== 'public') lines.push('  reader: ' + JSON.stringify(dataType));
            lines.push('}');
            code = lines.join('\n');
          } else {
            code = 'hydro_dataset {\n  action: "download",\n  dataset: ' + JSON.stringify(String(picked || '<数据集 id>')) + '\n}';
          }
          body = h(
            Frag,
            null,
            h('h3', null, pending === 'add' ? t('dialogAddTitle') : t('dialogDownloadTitle')),
            h('div', { className: 'hyd-hint' }, t('pendingNote')),
            h('div', { className: 'hyd-code' }, code),
            h(
              'div',
              { className: 'foot' },
              h('button', { type: 'button', className: 'hyd-btn primary', onClick: props.onClose }, t('btnClose')),
            ),
          );
        } else if (mode === 'download') {
          var rows = [];
          PUBLIC_GROUPS.forEach(function (group) {
            rows.push(
              h(
                'div',
                { className: 'hyd-group', key: 'g-' + group.id },
                h('span', null, t(group.labelKey)),
                h('span', { className: 'count' }, String(group.items.length)),
              ),
            );
            group.items.forEach(function (raw) {
              var item = PUBLIC_BY_ID[raw.id] || raw;
              item = Object.assign({}, item, { noteKey: raw.noteKey });
              rows.push(
                h(
                  'div',
                  { className: 'hyd-pubrow' + (item.auto === true ? '' : ' external'), key: item.id },
                  h(
                    'div',
                    { className: 'main' },
                    h('b', null, item.id),
                    item.noteKey ? h('div', { className: 'sub' }, t(item.noteKey)) : null,
                  ),
                  h(
                    'span',
                    {
                      className: 'size' + (item.bytes ? '' : ' probe'),
                      title: item.sizeSource ? t('sizeFrom') + ' ' + item.sizeSource : t('sizeProbeHint'),
                    },
                    item.bytes ? formatBytes(item.bytes) : t('sizeProbe'),
                  ),
                  item.auto === true
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'hyd-btn',
                          onClick: function () {
                            setPicked(item.id);
                            setPending('download');
                          },
                        },
                        t('btnDownload'),
                      )
                    : h('span', { className: 'tag' }, t('externalOnly')),
                ),
              );
            });
          });
          body = h(
            Frag,
            null,
            h('h3', null, t('dialogDownloadTitle')),
            h('div', { className: 'hyd-hint' }, t('downloadIntro')),
            h('div', { className: 'hyd-plist' }, rows),
            h('div', { className: 'hyd-hint' }, t('externalHint')),
            h('div', { className: 'hyd-hint' }, t('downloadHint')),
            h('div', { className: 'foot' }, h('button', { type: 'button', className: 'hyd-btn ghost', onClick: props.onClose }, t('btnCancel'))),
          );
        } else {
          var dropText = dropped
            ? dropped.full
              ? t('dropDone') + ' ' + dropped.full
              : t('dropNameOnly').replace('{name}', dropped.name)
            : t('dropTitle');
          body = h(
            Frag,
            null,
            h('h3', null, t('dialogAddTitle')),
            h(
              'div',
              {
                className: 'hyd-drop' + (dropped ? ' filled' : ''),
                onDragOver: function (event) {
                  if (event && typeof event.preventDefault === 'function') event.preventDefault();
                },
                onDrop: onDrop,
                onClick: function () {
                  openDirectoryPicker().then(function (pickedPath) {
                    adoptPath(pickedPath);
                  });
                },
              },
              h('div', { className: 'big' }, dropText),
              h('div', { className: 'sub' }, t('dropHint')),
              h('div', { className: 'pick' }, t('dropPick')),
            ),
            h(
              'div',
              { className: 'row' },
              h('label', null, t('fieldDir')),
              h('input', {
                className: 'hyd-input',
                value: dir,
                placeholder: '/Users/you/data/CAMELS_US',
                onChange: function (event) {
                  setDir(pick(event));
                },
              }),
              h('div', { className: 'hyd-hint' }, t('fieldDirHint')),
            ),
            h(
              'div',
              { className: 'row' },
              h('label', null, t('fieldId')),
              h('input', {
                className: 'hyd-input',
                value: id,
                placeholder: 'camels_us',
                onChange: function (event) {
                  setIdTouched(true);
                  setId(pick(event));
                },
              }),
              h('div', { className: 'hyd-hint' }, t('fieldIdHint')),
            ),
            h(
              'div',
              { className: 'row' },
              h(
                'div',
                { className: 'lab' },
                h('label', null, t('fieldDatasetTypeLabel')),
                h('details', { className: 'hyd-help' }, h('summary', null, t('helpBtn')), h('div', { className: 'hyd-hint' }, t('helpDatasetType'))),
              ),
              h(
                'select',
                {
                  className: 'hyd-select',
                  value: kind,
                  onChange: function (event) {
                    setKind(pick(event));
                  },
                },
                DATASET_TYPES.map(function (option) {
                  return h('option', { key: option.id, value: option.id }, t(option.key));
                }),
              ),
              h('div', { className: 'hyd-hint' }, t('fieldDatasetTypeHint')),
            ),
            kind === 'public'
              ? h('div', { className: 'row' }, h('div', { className: 'hyd-hint' }, t('publicNoType')))
              : h(
                  'div',
                  { className: 'row' },
                  h(
                    'div',
                    { className: 'lab' },
                    h('label', null, t('fieldDataTypeLabel')),
                    h('details', { className: 'hyd-help' }, h('summary', null, t('helpBtn')), h('div', { className: 'hyd-hint' }, t('helpDataType'))),
                  ),
                  h(
                    'select',
                    {
                      className: 'hyd-select',
                      value: dataType,
                      onChange: function (event) {
                        setDataType(pick(event));
                      },
                    },
                    DATA_TYPES.map(function (option) {
                      return h('option', { key: option.id, value: option.id }, t(option.key));
                    }),
                  ),
                  h('div', { className: 'hyd-hint' }, t('fieldDataTypeHint')),
                ),
            h(
              'div',
              { className: 'foot' },
              h('button', { type: 'button', className: 'hyd-btn ghost', onClick: props.onClose }, t('btnCancel')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'hyd-btn primary',
                  onClick: function () {
                    setPending('add');
                  },
                },
                t('btnRegister'),
              ),
            ),
          );
        }

        return h('div', { className: 'hyd-modal' }, h('div', { className: 'hyd-dialog' }, body));
      }

      // 数据页：上面一条「数据根」信息条，下面左表右详情。
      // 左表回答「我有哪些数据」，右详情回答「这一份到底得了什么病、能读到什么」。
      function DataTab(props) {
        var t = props.t;
        var [filter, setFilter] = React.useState('all');
        var [selected, setSelected] = React.useState(DEMO_DATASETS[0].id);
        var [dialog, setDialog] = React.useState(null);
        var chips = [
          { id: 'all', label: t('navAll') },
          { id: 'public', label: t('navPublic') },
          { id: 'selfmade', label: t('navSelfmade') },
          { id: 'other', label: t('navOther') },
        ];
        var rows = DEMO_DATASETS.filter(function (item) {
          return filter === 'all' ? true : item.kind === filter;
        });
        // 选中的那行被筛选掉时，详情落到第一行，右半边不留空白。
        var current = null;
        for (var index = 0; index < rows.length; index += 1) {
          if (rows[index].id === selected) current = rows[index];
        }
        if (!current && rows.length > 0) current = rows[0];

        var orphans =
          DEMO_DATA_ROOT.orphans > 0
            ? h('span', { className: 'hyd-tag warn' }, String(DEMO_DATA_ROOT.orphans) + ' ' + t('orphanNote'))
            : null;

        var table = h(
          'div',
          { className: 'hyd-tbl' },
          h(
            'table',
            { className: 'hyd-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, t('colDataset')),
                h('th', null, t('colKind')),
                h('th', null, t('colBasins')),
                h('th', null, t('colRange')),
                h('th', null, t('colStatus')),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map(function (item) {
                return h(
                  'tr',
                  {
                    key: item.id,
                    className: current && item.id === current.id ? 'sel' : '',
                    onClick: function () {
                      setSelected(item.id);
                    },
                  },
                  h('td', null, h('span', { className: 'hyd-mono' }, item.id)),
                  h('td', null, kindLabel(t, item.kind)),
                  h('td', { className: 'num' }, String(item.basins)),
                  h('td', { className: 'num' }, item.range),
                  h(
                    'td',
                    null,
                    h(StatusTag, { ready: item.ready, label: item.ready ? t('statusReady') : t('statusIncomplete') }),
                  ),
                );
              }),
            ),
          ),
        );

        var detail = current
          ? h(
              'div',
              { className: 'hyd-detail' },
              h(
                'div',
                { className: 'hyd-detail-h' },
                h('b', null, current.id),
                h('span', { className: 'hyd-tag' }, kindLabel(t, current.kind)),
                h(StatusTag, {
                  ready: current.ready,
                  label: current.ready ? t('statusReady') : t('statusIncomplete'),
                }),
              ),
              h(
                'div',
                { className: 'hyd-fields' },
                h(Field, { label: t('fieldPath'), value: current.path, mono: true }),
                h(Field, {
                  label: t('fieldDataType'),
                  value: current.kind === 'public' ? current.reader : dataTypeLabel(t, current.dataType),
                  mono: current.kind === 'public',
                }),
                h(Field, { label: t('fieldBasins'), value: String(current.basins) }),
                h(Field, { label: t('fieldRange'), value: current.range }),
                h(Field, { label: t('fieldStep'), value: current.step }),
              ),
              current.variables.length > 0
                ? h(
                    'div',
                    null,
                    h('div', { className: 'hyd-sec-h' }, h('h2', null, t('fieldVars'))),
                    h(
                      'table',
                      { className: 'hyd-mini' },
                      h(
                        'thead',
                        null,
                        h(
                          'tr',
                          null,
                          h('th', null, t('colVar')),
                          h('th', null, t('colUnit')),
                          h('th', { className: 'num' }, t('colMissing')),
                        ),
                      ),
                      h(
                        'tbody',
                        null,
                        current.variables.map(function (variable) {
                          return h(
                            'tr',
                            { key: variable.name },
                            h('td', null, h('span', { className: 'hyd-mono' }, variable.name)),
                            h('td', null, variable.unit),
                            h('td', { className: 'num' }, variable.missingPct),
                          );
                        }),
                      ),
                    ),
                  )
                : null,
              current.basinsSample.length > 0
                ? h(
                    'div',
                    null,
                    h('div', { className: 'hyd-sec-h' }, h('h2', null, t('fieldBasinsList'))),
                    h(
                      'div',
                      { className: 'hyd-chipset' },
                      current.basinsSample.map(function (basin) {
                        return h('span', { key: basin, className: 'hyd-bchip' }, basin);
                      }),
                      current.basins > current.basinsSample.length
                        ? h(
                            'span',
                            { className: 'hyd-bchip more' },
                            '+' + String(current.basins - current.basinsSample.length),
                          )
                        : null,
                    ),
                  )
                : null,
              current.ready
                ? h(
                    'div',
                    null,
                    h('div', { className: 'hyd-sec-h' }, h('h2', null, t('fieldInspect'))),
                    current.inspect
                      ? h(
                          'div',
                          { className: 'hyd-fields' },
                          h(Field, { label: t('inspectRows'), value: current.inspect.rows }),
                          h(Field, { label: t('inspectMissing'), value: current.inspect.missing }),
                          h(Field, { label: t('inspectAnomalies'), value: current.inspect.anomalies }),
                        )
                      : h('div', { className: 'hyd-note' }, t('inspectNever')),
                  )
                : h(
                    'div',
                    null,
                    h('div', { className: 'hyd-sec-h' }, h('h2', null, t('fieldMissing'))),
                    h(
                      'ul',
                      { className: 'hyd-misslist' },
                      current.missing.map(function (item) {
                        return h('li', { key: item }, h('span', { className: 'hyd-mono' }, item));
                      }),
                    ),
                    h('div', { className: 'hyd-note' }, t('missingFix')),
                  ),
            )
          : null;

        return h(
          Frag,
          null,
          h(
            'div',
            { className: 'hyd-subnav' },
            chips.map(function (chip) {
              return h(
                'button',
                {
                  key: chip.id,
                  type: 'button',
                  className: 'hyd-chip' + (filter === chip.id ? ' on' : ''),
                  onClick: function () {
                    setFilter(chip.id);
                  },
                },
                chip.label,
              );
            }),
            h(
              'div',
              { className: 'hyd-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'hyd-btn',
                  onClick: function () {
                    setDialog('add');
                  },
                },
                '+ ' + t('actionAdd'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'hyd-btn primary',
                  onClick: function () {
                    setDialog('download');
                  },
                },
                t('actionDownload'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'hyd-body' },
            h(
              'div',
              { className: 'hyd-databar' },
              h('span', { className: 'k' }, t('dataRoot')),
              h('span', { className: 'hyd-mono' }, DEMO_DATA_ROOT.path),
              h('span', { className: 'sep' }, '·'),
              h('span', null, t('registered') + ' ', h('b', null, String(DEMO_DATA_ROOT.datasets)), ' ' + t('kpiDatasets')),
              h('span', { className: 'sep' }, '·'),
              h('span', null, t('diskUsage') + ' ', h('b', null, DEMO_DATA_ROOT.size || t('notMeasured'))),
              orphans,
            ),
            orphans ? h('div', { className: 'hyd-orphan' }, t('orphanHint')) : null,
            rows.length === 0
              ? h('div', { className: 'hyd-empty' }, t('emptyFiltered'))
              : h('div', { className: 'hyd-pane' }, table, detail),
          ),
          dialog
            ? h(DataDialog, {
                t: t,
                mode: dialog,
                onClose: function () {
                  setDialog(null);
                },
              })
            : null,
        );
      }

      // ---- 模型率定 ----

      function CalibrationTab(props) {
        var t = props.t;
        var [filter, setFilter] = React.useState('all');
        var chips = [
          { id: 'all', label: t('navAll') },
          { id: 'converged', label: t('navConverged') },
          { id: 'open', label: t('navUnconverged') },
        ];
        var rows = DEMO_CALIBRATIONS.filter(function (item) {
          if (filter === 'all') return true;
          if (filter === 'converged') return item.converged === true;
          return item.converged !== true;
        });
        return h(Frag,
          null,
          h(
            'div',
            { className: 'hyd-subnav' },
            chips.map(function (chip) {
              return h(
                'button',
                {
                  key: chip.id,
                  type: 'button',
                  className: 'hyd-chip' + (filter === chip.id ? ' on' : ''),
                  onClick: function () {
                    setFilter(chip.id);
                  },
                },
                chip.label,
              );
            }),
          ),
          h(
            'div',
            { className: 'hyd-body' },
            h(
              'div',
              { className: 'hyd-sec' },
              h(SectionHead, { title: t('sectionRecords'), hint: t('sectionRecordsHint') }),
              rows.length === 0
                ? h('div', { className: 'hyd-empty' }, t('emptyFiltered'))
                : h(
                    'div',
                    { className: 'hyd-list' },
                    rows.map(function (item, index) {
                      var score = item.nse >= 0.5 ? 's1' : item.nse >= 0 ? 's2' : 's3';
                      var conv = item.converged === true ? 'convergedYes' : item.converged === false ? 'convergedNo' : 'convergedUnknown';
                      return h(
                        'div',
                        { className: 'hyd-card', key: item.model + item.basin + index },
                        h('div', { className: 'main' },
                          h('div', { className: 'line1' },
                            h('b', null, item.model),
                            h('span', { className: 'hyd-tag' }, item.preset),
                            h('span', { className: 'hyd-mono' }, item.basin),
                            h('span', { className: 'hyd-tag' }, t(conv)),
                          ),
                          h('div', { className: 'line2' }, item.params),
                        ),
                        h('div', { className: 'hyd-nse ' + score }, item.nse.toFixed(3)),
                        h('div', { className: 'hyd-when' }, String(item.calls) + t('callsSuffix')),
                        h('div', { className: 'hyd-when' }, item.when),
                      );
                    }),
                  ),
              h('div', { className: 'hyd-note' }, t('calibIntro')),
            ),
          ),
        );
      }

      // ---- 产物 ----

      function ArtifactsTab(props) {
        var t = props.t;
        var [filter, setFilter] = React.useState('all');
        var chips = [
          { id: 'all', label: t('navAll') },
          { id: 'plot', label: t('navPlot') },
          { id: 'metric', label: t('navMetric') },
          { id: 'qc', label: t('navQc') },
          { id: 'series', label: t('navSeries') },
        ];
        var showPlots = filter === 'all' || filter === 'plot';
        var others = DEMO_OTHERS.filter(function (item) {
          return filter === 'all' || item.group === filter;
        });
        var showOthers = filter !== 'plot';
        var empty = (showPlots ? DEMO_PLOTS.length : 0) + (showOthers ? others.length : 0) === 0;
        return h(Frag,
          null,
          h(
            'div',
            { className: 'hyd-subnav' },
            chips.map(function (chip) {
              return h(
                'button',
                {
                  key: chip.id,
                  type: 'button',
                  className: 'hyd-chip' + (filter === chip.id ? ' on' : ''),
                  onClick: function () {
                    setFilter(chip.id);
                  },
                },
                chip.label,
              );
            }),
          ),
          h(
            'div',
            { className: 'hyd-body' },
            empty ? h('div', { className: 'hyd-empty' }, t('emptyFiltered')) : null,
            showPlots && DEMO_PLOTS.length > 0
              ? h(
                  'div',
                  { className: 'hyd-sec' },
                  h(SectionHead, { title: t('sectionGallery'), hint: t('sectionGalleryHint') }),
                  h(
                    'div',
                    { className: 'hyd-grid' },
                    DEMO_PLOTS.map(function (item, index) {
                      return h(
                        'div',
                        { className: 'hyd-thumb', key: item.kind + index },
                        h('div', { className: 'img' }),
                        h('div', { className: 'cap' }, item.kind + ' · ' + item.basin),
                      );
                    }),
                  ),
                )
              : null,
            showOthers && others.length > 0
              ? h(
                  'div',
                  { className: 'hyd-sec' },
                  h(SectionHead, { title: t('sectionOthers') }),
                  h(
                    'div',
                    { className: 'hyd-list' },
                    others.map(function (item, index) {
                      return h(
                        'div',
                        { className: 'hyd-card', key: item.kind + index },
                        h('div', { className: 'main' },
                          h('div', { className: 'line1' }, h('span', { className: 'hyd-tag' }, item.kind), h('span', null, item.title)),
                          h('div', { className: 'line2' }, item.sub),
                        ),
                        h('div', { className: 'hyd-when' }, item.when),
                      );
                    }),
                  ),
                )
              : null,
          ),
        );
      }

      // ---- 外壳 ----

      function App() {
        var [lang, setLang] = React.useState(readLocale);
        var [tab, setTab] = React.useState('data');
        var t = translator(lang);

        var tabs = [
          { id: 'data', label: t('tabData') },
          { id: 'calib', label: t('tabCalib') },
          { id: 'artifacts', label: t('tabArtifacts') },
        ];

        var stats = [
          { value: String(DEMO_DATASETS.length), label: t('kpiDatasets') },
          { value: String(DEMO_CALIBRATIONS.length), label: t('kpiCalibs') },
          { value: String(DEMO_PLOTS.length + DEMO_OTHERS.length), label: t('kpiArtifacts') },
        ];

        function pickLang(next) {
          saveLocale(next);
          setLang(next);
        }

        return h(
          'div',
          { className: 'hyd-root' },
          // 第一层：品牌 + 描述（左），语言 / 环境 / 统计（右）
          h(
            'div',
            { className: 'hyd-head' },
            h(
              'div',
              { className: 'hyd-brand' },
              h('span', { className: 'hyd-logo' }, h(WaterWaves, { size: 24 })),
              h(
                'div',
                { className: 'hyd-brand-txt' },
                h('h1', { className: 'hyd-title' }, t('appName')),
              ),
            ),
            h(
              'div',
              { className: 'hyd-controls' },
              h(
                'div',
                { className: 'hyd-seg', role: 'group' },
                h(
                  'button',
                  { type: 'button', className: lang === 'zh' ? 'on' : '', onClick: function () { pickLang('zh'); } },
                  '中',
                ),
                h(
                  'button',
                  { type: 'button', className: lang === 'en' ? 'on' : '', onClick: function () { pickLang('en'); } },
                  'EN',
                ),
              ),
              h(
                'span',
                { className: 'hyd-pill' },
                t('statusEnv'),
                h('b', null, t('envReady')),
                h(
                  'span',
                  { className: 'hyd-dots', title: t('domains') },
                  DEMO_DOMAINS.map(function (domain) {
                    return h('i', { key: domain.key, className: domain.on ? 'on' : '' });
                  }),
                ),
              ),
              h(
                'div',
                { className: 'hyd-stats' },
                stats.map(function (item) {
                  return h('div', { className: 'hyd-stat', key: item.label }, h('b', null, item.value), h('span', null, item.label));
                }),
              ),
            ),
          ),
          // 第二层：主导航
          h(
            'div',
            { className: 'hyd-nav', role: 'tablist' },
            tabs.map(function (item) {
              return h(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tab === item.id,
                  className: tab === item.id ? 'on' : '',
                  onClick: function () {
                    setTab(item.id);
                  },
                },
                item.label,
              );
            }),
          ),
          // 第三层：各模块自己的筛选条 + 内容
          tab === 'data' ? h(DataTab, { t: t }) : null,
          tab === 'calib' ? h(CalibrationTab, { t: t }) : null,
          tab === 'artifacts' ? h(ArtifactsTab, { t: t }) : null,
        );
      }

      // 侧栏图标：只有水纹，尺寸由宿主给（ownerProps.size）。
      function SideGlyph(props) {
        return h(WaterWaves, { size: props && props.size ? props.size : 18 });
      }

      function apply(ctx) {
        // 「点一下选文件夹」靠宿主的 uiWorkspace.pickDirectory（原生目录选择框）。
        // 这是可选服务：拿不到就退回拖拽 + 手填，绝不假装能点开。
        try {
          var workspaceService = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null;
          if (!workspaceService && ctx.uiWorkspace) workspaceService = ctx.uiWorkspace;
          if (workspaceService && typeof workspaceService.pickDirectory === 'function') {
            setDirectoryPicker(function () {
              return workspaceService.pickDirectory();
            });
          }
        } catch (error) {
          console.warn('[hydrosystem] uiWorkspace.pickDirectory unavailable:', error);
        }

        // 主面板 + 侧栏条目必须成对注册，且 main 的 key 等于侧栏条目 id。
        try {
          ctx.slots.inject('sidebar.panellist', function* () {
            try {
              yield ctx.slots.register({ name: 'main', key: PANEL_ID, label: function () { return translator(readLocale())('appName'); } }, function () {
                return h(App);
              });
              yield ctx.slots.register(
                { name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: function () { return translator(readLocale())('appName'); } },
                function (props) {
                  return h(SideGlyph, { size: props && props.size });
                },
              );
            } catch (error) {
              console.warn('[hydrosystem] sidebar registration failed:', error);
            }
          });
        } catch (error) {
          console.warn('[hydrosystem] sidebar.panellist unavailable:', error);
        }

        // 设置页兜底：侧栏 slot 不存在时仍能进。
        try {
          ctx.slots.inject('settings.section', function* () {
            try {
              yield ctx.slots.register(
                {
                  name: 'settings.section',
                  id: PANEL_ID,
                  order: 41,
                  label: function () { return translator(readLocale())('appName'); },
                  inject: function () {
                    return { embedded: true };
                  },
                },
                App,
              );
            } catch (error) {
              console.warn('[hydrosystem] settings.section registration failed:', error);
            }
          });
        } catch (error) {
          console.warn('[hydrosystem] settings.section unavailable:', error);
        }
      }

      // 只给 test/ui-client.test.mjs 用。
      var __test = {
        t: function (key) {
          return translator(readLocale())(key);
        },
        translator: translator,
        keys: function () {
          return Object.keys(STRINGS.zh);
        },
        strings: STRINGS,
        demo: {
          datasets: DEMO_DATASETS,
          calibrations: DEMO_CALIBRATIONS,
          plots: DEMO_PLOTS,
          others: DEMO_OTHERS,
          domains: DEMO_DOMAINS,
        },
        dialog: DataDialog,
        publicCatalog: PUBLIC_DATASETS,
        publicGroups: PUBLIC_GROUPS,
        datasetTypes: DATASET_TYPES,
        dataTypes: DATA_TYPES,
        dataTypeLabel: function (id) {
          return dataTypeLabel(translator('zh'), id);
        },
        publicSizes: PUBLIC_SIZES,
        formatBytes: formatBytes,
        setDirectoryPicker: setDirectoryPicker,
        openDirectoryPicker: openDirectoryPicker,
        kindLabel: function (kind) {
          return kindLabel(translator('zh'), kind);
        },
        root: DEMO_DATA_ROOT,
        panelId: PANEL_ID,
        styleId: STYLE_ID,
        css: css,
      };

      return { name: 'dsh-hydrosystem', inject: ['slots'], apply: apply, __test: __test };
    },
  });
})();