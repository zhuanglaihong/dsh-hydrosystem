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
  // 下载落点：宿主的静态仓库下，一个数据集一个子目录（与 register_local 的默认值一致）。
  var DATA_HOME_LABEL = '~/.dsh/hydrosystem/dataset';

  // ---------------- 文案 ----------------

  var STRINGS = {
    zh: {
      appName: '水文工作台',
      tabData: '数据',
      tabCalib: '模型',
      tabArtifacts: '产物',
      navAll: '全部',
      navPublic: '公开数据集',
      navSelfmade: '自制目录',
      navOther: '其余数据',
      statusEnv: '环境',
      envPreparing: '准备中',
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
      fieldInspect: '核查结果',
      inspectRows: '行数',
      inspectMissing: '缺测',
      inspectAnomalies: '异常项',
      inspectRun: '核查',
      inspectNever: '还没核查过。点「核查」会就地跑一次确定性体检（抽样几个流域），几秒出结果，不用开对话。',
      inspectHint: '刚下载或刚登记的数据先跑一次；读取报错时也值得先核查。',
      checkRunning: '正在核查…',
      checkFailed: '核查失败：',
      checkOk: '正常',
      checkWarn: '有异常',
      checkPartial: '部分失败',
      checkSampled: '抽样 {n}/{total} 个流域',
      checkAllBasins: '全部 {n} 个流域',
      checkMeta: '变量 {variable} · {range}',
      checkAt: '核查于 {at}',
      checkSummary: '{ok}/{n} 个流域正常 · {anomalies} 处异常 · 最高缺测 {pct}%',
      checkColBasin: '流域',
      checkColRows: '行数',
      checkColMissing: '缺测',
      checkColAnomalies: '异常',
      checkColStatus: '状态',
      checkBasinFailed: '读取失败',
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
      fieldDirHint: '仅记录路径，不复制文件。',
      fieldId: '数据集 id',
      fieldIdHint: '这份数据以后就叫这个名字：读它、算指标、画图都用它。公开数据集必须用它自己的名字。',
      fieldDatasetTypeLabel: '数据集类型',
      fieldDataTypeLabel: '数据类型',
      btnRegister: '登记',
      btnDownload: '下载',
      btnCancel: '取消',
      btnClose: '知道了',
      downloadHint: '下载会写进数据根下面的 dataset 目录。超过 1 GB 会先问你确认。',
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
      externalOnly: '需手工下载',
      externalWhy: '上游只给论文或申请入口，机器下不了；点名字去发布页。',
      downloadIntro: '共 27 个公开数据集，体积取自发布页。其中 23 个可在此直接下载（支持断点续传，完成后自动登记）；余下 4 个上游仅提供论文或申请入口，请通过名称链接前往发布页获取。',
      externalHint: '外部下载（例如用 aqua-fetch）之后，回到数据页点「添加已有数据集」把目录登记进来。',
      dropTitle: '将数据文件夹拖拽至此处',
      dropHint: '或点击此处选择文件夹',
      dropDone: '已取到路径',
      dropNameOnly: '拿到的是文件夹名「{name}」，宿主没给绝对路径，请在下面补全前缀。',
      helpHint: '点击查看说明',
      pendingAddLead: '会由 DSH Agent 调用工具执行：把该目录登记进数据台账，只记录路径、不搬动文件。',
      pendingDownloadLead: '会由 DSH Agent 调用工具执行：下载到目标目录，完成后自动登记。',
      pendingTarget: '目标目录',
      pendingPrompt: '提示词',
      panelOffline: '面板还没连上宿主：请重启 DSH 后再打开。',
      dlRunning: '正在下载',
      dlDone: '下载完成，已自动登记。',
      dlFailed: '下载失败',
      dlClose: '收起',
      handoffSent: '已在新会话里交给 agent，过程可以在那个对话里看，也可以随时停止。',
      handoffDraft: '已打开新会话，提示词填好了，按回车开始。',
      handoffFailed: '没能打开新会话',
      confirmDownload: '是否现在开始下载？',
      confirmRegister: '是否现在登记？',
      btnConfirm: '确定',
      promptAddTemplate: '请把这个目录登记为数据集（{kind}）：{dir}',
      promptDownloadPrefix: '请帮我下载公开数据集 ',
      promptSizeTemplate: '（约 {size}）',
      promptDownloadTail: '：先告诉我体积和预计耗时，我确认后再开始；下载完成后自动登记到数据台账。',
      helpDatasetType: '公开数据集＝上游已经发布、有固定格式的现成数据集（CAMELS、Caravan 这类）。自制数据集＝你自己按「attributes.csv + 每个流域一个 CSV」摆出来的目录。其余数据＝测站、场次洪水、预报、属性表这类静态数据，各自有一套现成格式。',
      helpDataType: '数据类型说的是「这份数据长什么样、该怎么读」，对应上游现成的读取器：长序列、场次洪水、测站、降雨……选错会读不出来或读成空。',
      publicNoType: '公开数据集自带格式，不用选数据类型。',
      dataTypeSelfmade: '自制数据集（attributes + 每流域一个 CSV）',
      dataTypeLongterm: '长序列',
      dataTypeFloodevent: '场次洪水',
      dataTypeStation: '测站',
      dataTypeRainfall: '降雨',
      kindAuto: '自动判断',
      dataTypeAuto: '自动判断',
      detectedAlias: '已认出公开数据集 {id}。',
      helpTitleDatasetType: '数据集类型是什么？',
      helpIntroDatasetType: '决定这份数据「从哪来」。选不定就留自动判断——插件会按目录结构认。',
      helpKind_auto: '不知道从哪来、也懒得挑时用。插件先看目录名是不是公开数据集，再看目录骨架猜一个最接近的类型。',
      helpKind_public: '有人维护、有版本号、能按名字直接读的公开数据集（CAMELS、Caravan…）。选它只需给目录，插件按名字找对应读取器。',
      helpKind_selfmade: '自己整理的数据：一个 attributes.csv 加一堆按流域拆开的 CSV。需要选下面的「数据类型」告诉插件 CSV 是怎么摆的。',
      helpKind_other: '不属于上面两类的东西：测站台账、场次洪水、预报产品、属性表、静态表格。同样要选「数据类型」。',
      helpTitleDataType: '数据类型是什么？',
      helpIntroDataType: '决定「这份数据的文件是怎么摆的」，也就是用哪套读取器去读。它描述的是目录布局，不是某个具体数据集。',
      helpDt_auto: '按最通用的自制布局读：attributes/attributes.csv + timeseries/<步长>/<流域>.csv。摆法特殊时才需要选具体的。',
      helpDt_selfmade: '通用的自制布局。属性表 + 按流域拆的时序 CSV，最常用。',
      helpDt_longterm: '同自制布局，但允许很长的时间序列（几十年日值），适合长序列研究。',
      helpDt_floodevent: '一场一场洪水分开摆：每场一个目录，起止时间由事件清单给出。',
      helpDt_station: '测站台账：站号、坐标、所属河流这类站点信息，配合站点时序读取。',
      helpDt_rainfall: '纯降雨数据，没有径流。',
      btnKnow: '知道了',
      homeLink: '去发布页',
      sizeUnknownProbe: '以发布页为准',
      renameHint: '点名字可改显示名，只影响这里，不动真实文件夹。',
      colName: '名称',
      browseTitle: '选择文件夹',
      browseHome: '主目录',
      browseLoading: '正在列目录…',
      browseEmpty: '这个目录下没有子文件夹。',
      browseUnavailable: '这台机器无法列目录，请在下面直接填完整路径。',
      browsePickThis: '选择这个文件夹',
    },
    en: {
      appName: 'Hydrology Workbench',
      tabData: 'Data',
      tabCalib: 'Model',
      tabArtifacts: 'Artifacts',
      navAll: 'All',
      navPublic: 'Public',
      navSelfmade: 'Self-made',
      navOther: 'Other data',
      statusEnv: 'Env',
      envPreparing: 'Preparing',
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
      fieldInspect: 'Check result',
      inspectRows: 'Rows',
      inspectMissing: 'Missing',
      inspectAnomalies: 'Anomalies',
      inspectRun: 'Check',
      inspectNever: 'Not checked yet. "Check" runs a deterministic inspection in place (a few sampled basins) and returns in seconds — no conversation needed.',
      inspectHint: 'Worth running once right after download or registration, and whenever reading it fails.',
      checkRunning: 'Checking…',
      checkFailed: 'Check failed: ',
      checkOk: 'OK',
      checkWarn: 'Anomalies',
      checkPartial: 'Partial failure',
      checkSampled: 'Sampled {n}/{total} basins',
      checkAllBasins: 'All {n} basins',
      checkMeta: 'Variable {variable} · {range}',
      checkAt: 'Checked at {at}',
      checkSummary: '{ok}/{n} basins OK · {anomalies} anomalies · max missing {pct}%',
      checkColBasin: 'Basin',
      checkColRows: 'Rows',
      checkColMissing: 'Missing',
      checkColAnomalies: 'Anomalies',
      checkColStatus: 'Status',
      checkBasinFailed: 'Read failed',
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
      fieldDirHint: 'Records the path only; files are not copied.',
      fieldId: 'Dataset id',
      fieldIdHint: 'This name is how you refer to the data later: reading, metrics and plots all use it. Public datasets must keep their own name.',
      fieldDatasetTypeLabel: 'Dataset type',
      fieldDataTypeLabel: 'Data type',
      btnRegister: 'Register',
      btnDownload: 'Download',
      btnCancel: 'Cancel',
      btnClose: 'Got it',
      downloadHint: 'Files go under the dataset directory of the data root. Anything over 1 GB is confirmed with you first.',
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
      externalOnly: 'Manual only',
      externalWhy: 'Upstream only offers a paper or request page, so it cannot be fetched automatically.',
      downloadIntro: 'All 27 public datasets are listed with sizes taken from their release pages. 23 download here directly (resumable, auto-registered on completion); the remaining 4 only offer a paper or request page upstream.',
      externalHint: 'Fetch it outside (e.g. with aqua-fetch), then register the folder with "Add existing dataset".',
      dropTitle: 'Drag the data folder here',
      dropHint: 'or click here to choose a folder',
      dropDone: 'Path captured',
      dropNameOnly: 'Only the folder name「{name}」came through — the host hid the absolute path, so complete it below.',
      helpHint: 'Click for an explanation',
      pendingAddLead: 'DSH Agent runs this by calling the plugin tool: it registers the folder in the dataset ledger. Only the path is recorded; files are not moved.',
      pendingDownloadLead: 'DSH Agent runs this by calling the plugin tool: it downloads into the target folder and registers the dataset when it finishes.',
      pendingTarget: 'Target folder',
      pendingPrompt: 'Prompt',
      panelOffline: 'The panel is not connected to the host yet. Restart DSH and reopen it.',
      dlRunning: 'Downloading',
      dlDone: 'Finished — registered automatically.',
      dlFailed: 'Download failed',
      dlClose: 'Hide',
      handoffSent: 'Handed to the agent in a new conversation — watch it there, and stop it any time.',
      handoffDraft: 'A new conversation is open with the prompt ready; press Enter to start.',
      handoffFailed: 'Could not open a new conversation',
      confirmDownload: 'Start the download now?',
      confirmRegister: 'Register it now?',
      btnConfirm: 'Confirm',
      promptAddTemplate: 'Please register this folder as a dataset ({kind}): {dir}',
      promptDownloadPrefix: 'Please download the public dataset ',
      promptSizeTemplate: ' (about {size})',
      promptDownloadTail: ' — tell me the size and the expected duration first, wait for my go-ahead, and register it in the dataset ledger when it finishes.',
      helpDatasetType: 'Public dataset: a published collection with a fixed layout (CAMELS, Caravan and friends). Self-made: a folder you assembled as attributes.csv plus one CSV per basin. Other data: stations, flood events, forecasts, attribute tables — each with its own laid-out format.',
      helpDataType: 'The data type says what the data looks like and how it must be read; it maps to an upstream reader — long-term, flood event, station, rainfall and so on. Picking the wrong one yields nothing or an empty dataset.',
      publicNoType: 'Public datasets carry their own layout, so no data type is needed.',
      dataTypeSelfmade: 'Self-made (attributes + one CSV per basin)',
      dataTypeLongterm: 'Long-term',
      dataTypeFloodevent: 'Flood event',
      dataTypeStation: 'Station',
      dataTypeRainfall: 'Rainfall',
      kindAuto: 'Auto',
      dataTypeAuto: 'Auto',
      detectedAlias: 'Recognised as public dataset {id}.',
      helpTitleDatasetType: 'What is a dataset type?',
      helpIntroDatasetType: 'It tells where the data came from. Leave it on Auto and the plugin reads the folder structure instead.',
      helpKind_auto: 'Use when you are not sure. The plugin first checks whether the folder name is a public dataset, then sniffs the layout.',
      helpKind_public: 'Maintained, versioned public datasets (CAMELS, Caravan, …). Give the folder and the plugin picks the matching reader.',
      helpKind_selfmade: 'Your own data: one attributes.csv plus per-basin CSVs. Pick a data type below so the plugin knows how they are laid out.',
      helpKind_other: 'Everything else: station tables, flood events, forecasts, attribute spreadsheets. Also needs a data type.',
      helpTitleDataType: 'What is a data type?',
      helpIntroDataType: 'It tells how the files are laid out — which reader to use. It describes a folder layout, not a specific dataset.',
      helpDt_auto: 'Read with the generic self-made layout: attributes/attributes.csv plus timeseries/<step>/<basin>.csv.',
      helpDt_selfmade: 'The generic self-made layout: attribute table plus per-basin CSV series.',
      helpDt_longterm: 'Same layout as self-made but for very long series (decades of daily values).',
      helpDt_floodevent: 'One folder per flood event, with an event list giving start and end times.',
      helpDt_station: 'Station tables: gauge id, coordinates, river — used with station time series.',
      helpDt_rainfall: 'Rainfall only, no streamflow.',
      btnKnow: 'Got it',
      homeLink: 'Release page',
      sizeUnknownProbe: 'see release page',
      renameHint: 'Click a name to rename it for display only — the folder on disk is untouched.',
      colName: 'Name',
      browseTitle: 'Pick a folder',
      browseHome: 'Home',
      browseLoading: 'Listing…',
      browseEmpty: 'No subfolders here.',
      browseUnavailable: 'Cannot list folders on this machine — type the full path below.',
      browsePickThis: 'Use this folder',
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
      name: 'CAMELS 美国',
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
      name: '自制验收集',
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
      name: '待补齐的自制集',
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
      name: '站点示例',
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
  // 上游发行地址上的真实体积（`node scripts/probe-dataset-sizes.mjs` 查得，2026-12-06）。
  // 一律是「压缩包合计字节数」，二进制进位显示成 GiB。
  var PUBLIC_SIZES = {
    camels_us: { bytes: 14565262987, source: 'zenodo:15529996' },
    camels_aus: { bytes: 2126975731, source: 'zenodo:14289037' },
    camels_br: { bytes: 1412758205, source: 'zenodo:15025488' },
    camels_ch: { bytes: 793112473, source: 'zenodo:15025258' },
    camels_de: { bytes: 2223097922, source: 'zenodo:16755906' },
    camels_dk: { bytes: 1546393382, source: 'dataverse:geus' },
    camels_fi: { bytes: 382293821, source: 'zenodo:16257216' },
    camels_ind: { bytes: 529439635, source: 'zenodo:14999580' },
    camels_lux: { bytes: 1418404208, source: 'zenodo:14910359' },
    camels_nz: { bytes: 5177041424, source: 'figshare:28827644' },
    camels_pe: { bytes: 122152289, source: 'zenodo:21195425' },
    camelsh: { bytes: 4176462827, source: 'zenodo:16729675' },
    caravan: { bytes: 12515557400, source: 'zenodo:7944025' },
    caravan_dk: { bytes: 521600377, source: 'zenodo:15200118' },
    grdc_caravan: { bytes: 16418477976, source: 'zenodo:15349031' },
    lamah_ce: { bytes: 16322360486, source: 'zenodo:5153305' },
    // HydroShare 页面只标「9.3 GB」，取不到逐文件字节数，按近似值展示。
    lamah_ice: { bytes: 9985793151, source: 'hydroshare:86117a5f', approx: true },
    hysets: { bytes: 24452493309, source: 'osf:2023-update' },
    bull: { bytes: 2228193887, source: 'zenodo:10629809' },
    estreams: { bytes: 11507767716, source: 'zenodo:13961394' },
    simbi: { bytes: 132031377, source: 'dataverse:ird' },
  };

  /**
   * 能由插件自己下载的公开数据集（23 个）。
   *
   * 剩下 4 个（camels_cl / camels_fr / camels_se / camels_col）上游只有论文页、
   * 申请入口或空文件清单，机器下不了——界面上照给发布页链接，但右边不放假按钮。
   *
   * 与 `src/data/public-sources.js` 的 `PUBLIC_SOURCES` 必须一致（那边是权威）。
   */
  var DOWNLOADABLE = {
    camels_us: true, camels_aus: true, camels_br: true, camels_ch: true, camels_de: true,
    camels_dk: true, camels_fi: true, camels_ind: true, camels_lux: true, camels_nz: true,
    camels_pe: true, camels_gb: true, camelsh: true, camelsh_kr: true, caravan: true,
    caravan_dk: true, grdc_caravan: true, lamah_ce: true, lamah_ice: true, hysets: true,
    bull: true, estreams: true, simbi: true,
  };

  // 发布页地址：查不到体积的那些，也要让人能自己去下。这是「上游只给了论文、
  // 没给 API」时唯一诚实的做法——不给链接，用户只剩一句「下载时才知道」。
  var PUBLIC_HOME = {
    camels_us: 'https://zenodo.org/records/15529996',
    camels_aus: 'https://zenodo.org/records/14289037',
    camels_br: 'https://zenodo.org/records/15025488',
    camels_ch: 'https://zenodo.org/records/15025258',
    camels_cl: 'https://doi.org/10.5194/hess-22-5817-2018',
    camels_col: 'https://zenodo.org/records/15554735',
    camels_de: 'https://zenodo.org/records/16755906',
    camels_dk: 'https://dataverse.geus.dk/dataset.xhtml?persistentId=doi:10.22008/FK2/AZXSYP',
    camels_fi: 'https://zenodo.org/records/16257216',
    camels_fr: 'https://doi.org/10.5194/essd-2024-415',
    camels_gb: 'https://data-package.ceh.ac.uk/data/8344e4f3-d2ea-44f5-8afa-86d2987543a9.zip',
    camels_ind: 'https://zenodo.org/records/14999580',
    camels_lux: 'https://zenodo.org/records/14910359',
    camels_nz: 'https://figshare.canterbury.ac.nz/articles/dataset/28827644',
    camels_pe: 'https://zenodo.org/records/21195425',
    camels_se: 'https://snd.se/en/catalogue/dataset/2023-173',
    camelsh: 'https://zenodo.org/records/16729675',
    camelsh_kr: 'https://zenodo.org/records/14713275',
    caravan: 'https://zenodo.org/records/7944025',
    caravan_dk: 'https://zenodo.org/records/15200118',
    grdc_caravan: 'https://zenodo.org/records/15349031',
    lamah_ce: 'https://zenodo.org/records/5153305',
    lamah_ice: 'https://www.hydroshare.org/resource/86117a5f36cc4b7c90a5d54e18161c91/',
    hysets: 'https://osf.io/p8unw/',
    bull: 'https://zenodo.org/records/10629809',
    estreams: 'https://zenodo.org/records/13961394',
    simbi: 'https://dataverse.ird.fr/dataset.xhtml?persistentId=doi:10.23708/02POK6',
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
        approx: known ? known.approx === true : false,
        home: PUBLIC_HOME[item.id] || null,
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

  /** 带近似标记的体积文本：`≈15.2 GiB` / `13.6 GiB`。 */
  function sizeText(entry) {
    if (!entry || !entry.bytes) return '';
    return (entry.approx === true ? '≈' : '') + formatBytes(entry.bytes);
  }

  // 数据集类型：用户只要认这三种。站点 / 场次洪水 / 预报 / 属性表这类静态数据都归「其余数据」，
  // 它们之间的差别交给下面的「数据类型」——那是用户能说清的东西（长序列？场次洪水？）。
  var DATASET_TYPES = [
    { id: 'auto', key: 'kindAuto' },
    { id: 'public', key: 'kindPublic' },
    { id: 'selfmade', key: 'kindSelfmade' },
    { id: 'other', key: 'kindOther' },
  ];

  // 数据类型：来自 hydrodatasource 的 11 个 reader 别名，按用户能认的说法排。
  // 公开数据集不需要选这个（它自带 reader），所以这里只列自制与其余数据这一侧。
  var DATA_TYPES = [
    { id: 'auto', key: 'dataTypeAuto' },
    { id: 'selfmade', key: 'dataTypeSelfmade' },
    { id: 'longterm', key: 'dataTypeLongterm' },
    { id: 'floodevent', key: 'dataTypeFloodevent' },
    { id: 'station', key: 'dataTypeStation' },
    { id: 'rainfall', key: 'dataTypeRainfall' },
  ];

  function fillText(template, vars) {
    return String(template).replace(/\{(\w+)\}/g, function (all, key) {
      return vars && Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : all;
    });
  }

  function dataTypeLabel(t, id) {
    for (var index = 0; index < DATA_TYPES.length; index += 1) {
      if (DATA_TYPES[index].id === id) return t(DATA_TYPES[index].key);
    }
    return id ? String(id) : '';
  }

  // 数据集显示名：只是这台机器上的叫法，绝不改真实文件夹名。
  // 键是数据集 id，值是用户起的名字；改坏了删掉 localStorage 这一项就回到原名。
  var DISPLAY_NAMES_KEY = 'hydrosystem.displayNames';

  function readDisplayNames() {
    try {
      var raw = window.localStorage ? window.localStorage.getItem(DISPLAY_NAMES_KEY) : null;
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return {};
    }
  }

  function saveDisplayNames(map) {
    try {
      if (window.localStorage) window.localStorage.setItem(DISPLAY_NAMES_KEY, JSON.stringify(map || {}));
    } catch (error) {
      /* 存储不可用就只在内存里生效 */
    }
  }

  // 打开系统目录选择框：宿主提供 uiWorkspace.pickDirectory 时才有；没有就返回 null。
  var directoryPicker = null;
  var directoryLister = null;
  function setDirectoryPicker(fn) {
    directoryPicker = typeof fn === 'function' ? fn : null;
  }
  function setDirectoryLister(fn) {
    directoryLister = typeof fn === 'function' ? fn : null;
  }

  /**
   * 打开目录选择。返回三态而不是 `string|null`：原生选择框「用户点了取消」和
   * 「这台机器压根没有原生选择框」是两件事——前者不该再弹应用内浏览器，后者必须弹。
   *
   * @returns {Promise<{status: 'picked'|'cancelled'|'unavailable', path?: string, reason?: string}>}
   */
  function openDirectoryPicker() {
    if (!directoryPicker) return Promise.resolve({ status: 'unavailable', reason: 'no-service' });
    var pending;
    try {
      pending = Promise.resolve(directoryPicker());
    } catch (error) {
      return Promise.resolve({ status: 'unavailable', reason: errorText(error) });
    }
    return pending.then(
      function (picked) {
        return typeof picked === 'string' && picked !== ''
          ? { status: 'picked', path: picked }
          : { status: 'cancelled' };
      },
      function (error) {
        // 宿主 pickDirectory 失败时是抛错（`directory picker failed: …`），
        // 把原话留下来：用户能看见，我们也能判断是后端选择问题还是原生命令失败。
        return { status: 'unavailable', reason: errorText(error) };
      },
    );
  }

  /** @param {unknown} error */
  function errorText(error) {
    if (error && typeof error.message === 'string' && error.message !== '') return error.message;
    return String(error === undefined ? 'unknown' : error);
  }

  /**
   * 列一层目录（应用内浏览器的数据来源）。宿主没给 listDirectory 时返回 null，
   * 界面据此显示「这台机器只能手填路径」，而不是转圈。
   *
   * @param {string} [path]
   * @returns {Promise<{path: string, home: string, crumbs: Array<{name: string, path: string}>, entries: Array<{name: string, path: string, hidden: boolean}>}|null>}
   */
  function browseDirectory(path) {
    if (!directoryLister) return Promise.resolve({ listing: null, reason: 'no-service' });
    try {
      return Promise.resolve(directoryLister(path)).then(
        function (result) {
          // 两种来源都要吃：宿主直接给 listing，或我们自己的兜底给 {listing, reason}。
          var listing = result && result.listing ? result.listing : result;
          var reason = result && result.reason ? String(result.reason) : '';
          if (!listing || typeof listing.path !== 'string') return { listing: null, reason: reason || 'empty' };
          return {
            listing: {
              path: listing.path,
              home: typeof listing.home === 'string' ? listing.home : listing.path,
              crumbs: Array.isArray(listing.crumbs) ? listing.crumbs : [],
              entries: Array.isArray(listing.entries) ? listing.entries : [],
            },
            reason: '',
          };
        },
        function (error) {
          return { listing: null, reason: errorText(error) };
        },
      );
    } catch (error) {
      return Promise.resolve({ listing: null, reason: errorText(error) });
    }
  }

  // 上游只接受这五种步长（`src/data/readers.js` 的 TIME_UNITS，逐项一致）。
  var TIME_UNITS = ['1h', '3h', '1D', '8D', '1M'];
  // 这三类 reader 必须带步长，其余不用（rest 的步长由数据文件自己带）。
  var TIME_UNIT_READERS = ['selfmade', 'longterm', 'floodevent'];

  /**
   * 生成「真正能跑」的登记片段。要点：
   * - `register_local` 没有 `kind` 参数（类别由 id / reader 派生），写上去会被拒；
   * - 公开数据集的 reader 必须留空；
   * - selfmade / longterm / floodevent 必须带 timeUnit。
   * 自动判断 → 落到通用自制布局（reader=selfmade），并把话说明白。
   */
function idFromPath(value) {
  // 目录名里带公开数据集别名时直接用别名当 id：`CAMELS_US` 不能变成 `camels-us`，
  // 那样就不是公开数据集了，登记时会被要求填 reader（真实参数是「公开数据集留空」）。
  var alias = publicAliasOf(value);
  if (alias !== '') return alias;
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

  function registerSnippet(input) {
    var kind = input && input.kind ? input.kind : 'auto';
    var dataType = input && input.dataType ? input.dataType : 'auto';
    // 公开数据集只能用自己的别名当 id，reader 必须留空——判据是 id 落在公开别名表里，
    // 不能只看用户选的下拉（他可能选「自动判断」，而目录名已经说明了它是公开数据集）。
    var isPublic = kind === 'public' || publicAliasOf((input && input.id) || (input && input.dir) || '') !== '';
    var reader = isPublic ? '' : dataType === 'auto' ? 'selfmade' : dataType;
    var lines = ['hydro_dataset {', '  action: "register_local",'];
    var snippetId = isPublic
      ? publicAliasOf((input && input.id) || (input && input.dir) || '') || (input && input.id)
      : input && input.id;
    if (snippetId) lines.push('  id: ' + JSON.stringify(snippetId) + ',');
    lines.push('  path: ' + JSON.stringify((input && input.dir) || '<目录绝对路径>'));
    if (!isPublic && reader) {
      lines[lines.length - 1] = lines[lines.length - 1] + ',';
      var needsUnit = TIME_UNIT_READERS.indexOf(reader) !== -1;
      lines.push('  reader: ' + JSON.stringify(reader) + (needsUnit ? ',' : ''));
      if (needsUnit) {
        var units = (input && input.timeUnits) || [];
        // 不选 = 让工具按目录里真实存在的步长识别，不替用户编一个。
        if (units.length === 1) lines.push('  timeUnit: ' + JSON.stringify(units[0]));
        else if (units.length > 1) lines.push('  timeUnits: ' + JSON.stringify(units));
      }
    }
    lines.push('}');
    return lines.join('\n');
  }

  var KIND_KEY = { auto: 'kindAuto', public: 'kindPublic', selfmade: 'kindSelfmade', other: 'kindOther' };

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
      '--hyd-water:#2a8ad8;'
      // 别名：样式表里用更叙述性的名字（card/ink/brand-soft），不必每处都回指面板色。
      + '--hyd-card:var(--hyd-panel);--hyd-ink:var(--hyd-fg);--hyd-ink2:var(--hyd-fg2);'
      + '--hyd-mutt:var(--hyd-cap);--hyd-brand-soft:rgba(42,138,216,.12);' +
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
      '.hyd-sec-h .hyd-btn{margin-left:auto;}' +
      '.hyd-btn.hyd-mini{font-size:11.5px;padding:3px 10px;}' +
      '.hyd-note{font-size:11.5px;color:var(--hyd-mut);}' +
      '.hyd-note.dim{font-size:11px;color:var(--hyd-cap);margin-top:4px;}' +
      '.hyd-table{width:100%;border-collapse:collapse;font-size:12px;}' +
      '.hyd-table th{text-align:left;font-weight:500;color:var(--hyd-mut);padding:6px 8px;border-bottom:1px solid var(--hyd-line2);white-space:nowrap;}' +
      '.hyd-table td{padding:8px;border-bottom:1px solid var(--hyd-line);color:var(--hyd-fg2);white-space:nowrap;}' +
      '.hyd-table td.num{font-variant-numeric:tabular-nums;}' +
      '.hyd-table tr:hover td{background:var(--hyd-sunken);}' +
      '.hyd-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--hyd-fg);}' +
      '.hyd-tag{display:inline-block;font-size:11px;line-height:1.5;padding:1px 8px;border-radius:999px;border:1px solid var(--hyd-line2);color:var(--hyd-fg2);}' +
      '.hyd-tag.ok{color:var(--hyd-ok);border-color:color-mix(in srgb,var(--hyd-ok) 40%,transparent);}' +
      '.hyd-tag.warn{color:var(--hyd-warn);border-color:color-mix(in srgb,var(--hyd-warn) 40%,transparent);}' +
      '.hyd-tag.bad{color:var(--hyd-bad);border-color:color-mix(in srgb,var(--hyd-bad) 40%,transparent);}' +
      '.hyd-check{margin:2px 0 4px;}' +
      '.hyd-check-h{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;}' +
      '.hyd-check-meta{font-size:11.5px;color:var(--hyd-mut);}' +
      '.hyd-check-sum{font-size:12px;color:var(--hyd-fg2);margin:0 0 8px;}' +
      '.hyd-check .hyd-table{width:100%;border-collapse:collapse;font-size:12px;}' +
      '.hyd-check .hyd-table td.num{text-align:right;font-variant-numeric:tabular-nums;}' +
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
      '.hyd-drop:hover{border-color:var(--hyd-brand);}' +
      '.hyd-drop:hover .sub{text-decoration:underline;}' +
      // 「这是什么？」挂在标签正下方，做成下划线链接（不放折叠块里，避免和行内控件抢空间）。
      '.hyd-dialog .row .lab{display:flex;flex-direction:column;align-items:flex-start;gap:2px;}' +
      '.hyd-label{font-size:12px;color:var(--hyd-mut);background:none;border:0;padding:0;cursor:pointer;font-family:inherit;text-decoration:underline;text-underline-offset:3px;text-decoration-style:dashed;}' +
      '.hyd-label:hover{color:var(--hyd-brand);text-decoration-style:solid;}' +
      '.hyd-more{margin-top:2px;font-size:11px;color:var(--hyd-mut);background:none;border:0;padding:0;cursor:pointer;font-family:inherit;text-decoration:underline;text-underline-offset:2px;align-self:flex-start;}' +
      '.hyd-more:hover{color:var(--hyd-brand);}' +
      '.hyd-target{display:flex;align-items:baseline;gap:6px;font-size:12px;color:var(--hyd-mut);margin:2px 0 6px;}' +
      '.hyd-target code{font-size:11px;color:var(--hyd-ink2);word-break:break-all;}' +
      '.hyd-prompt{display:flex;flex-direction:column;gap:5px;margin-top:4px;}' +
      '.hyd-prompt .k{font-size:12px;color:var(--hyd-mut);}' +
      '.hyd-progress{display:flex;align-items:center;gap:12px;margin:0 0 12px;padding:10px 13px;border:1px solid var(--hyd-line);border-radius:12px;background:#fff;font-size:12.5px;color:var(--hyd-ink2);}' +
      '.hyd-progress-h{display:flex;gap:8px;align-items:baseline;min-width:210px;}' +
      '.hyd-progress-h b{color:var(--hyd-ink);font-size:13px;}' +
      '.hyd-bar{flex:1;height:6px;border-radius:999px;background:#eef1f4;overflow:hidden;}' +
      '.hyd-bar i{display:block;height:100%;background:var(--hyd-water);border-radius:999px;transition:width .4s ease;}' +
      '.hyd-progress.ok .hyd-bar i{background:#2fa36b;}' +
      '.hyd-progress.bad .hyd-bar i{background:#d1495b;}' +
      '.hyd-pct{font-variant-numeric:tabular-nums;min-width:34px;text-align:right;}' +
      '.hyd-confirm{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:16px;padding-top:13px;border-top:1px solid var(--hyd-line);font-size:12.5px;color:var(--hyd-ink2);}' +
      '.hyd-confirm .acts{display:flex;gap:8px;flex-shrink:0;}' +
      '.hyd-help{display:inline-block;font-size:11px;color:var(--hyd-mut);background:none;border:0;padding:0;cursor:pointer;font-family:inherit;text-decoration:underline;text-underline-offset:2px;}' +
      '.hyd-help:hover{color:var(--hyd-brand);}' +
      '.hyd-modal-sub{z-index:30;background:rgba(15,20,28,.32);}' +
      '.hyd-helpdlg{width:100%;max-width:520px;max-height:82vh;overflow:auto;background:var(--hyd-card);border:1px solid var(--hyd-line);border-radius:16px;padding:18px 20px 16px;box-shadow:0 18px 48px rgba(15,20,28,.18);}' +
      '.hyd-helpdlg-h{display:flex;align-items:center;justify-content:space-between;gap:12px;}' +
      '.hyd-helpdlg-h h3{margin:0;font-size:15px;}' +
      '.hyd-x{width:26px;height:26px;border-radius:8px;border:1px solid var(--hyd-line);background:var(--hyd-card);color:var(--hyd-mut);font-size:16px;line-height:1;cursor:pointer;}' +
      '.hyd-x:hover{color:var(--hyd-ink);border-color:var(--hyd-line2);}' +
      '.hyd-helpdlg-intro{margin:8px 0 14px;font-size:12px;line-height:1.6;color:var(--hyd-mut);}' +
      '.hyd-helpdlg-list{display:flex;flex-direction:column;gap:12px;}' +
      '.hyd-helpdlg-item{display:grid;grid-template-columns:104px 1fr;gap:10px;align-items:start;padding:10px 12px;border:1px solid var(--hyd-line);border-radius:11px;background:var(--hyd-sunken);}' +
      '.hyd-helpdlg-item .chip{font-size:11px;font-weight:600;padding:3px 8px;border-radius:7px;background:var(--hyd-brand-soft);color:var(--hyd-brand);text-align:center;}' +
      '.hyd-helpdlg-item p{margin:0;font-size:12px;line-height:1.65;color:var(--hyd-ink2);}' +
      '.hyd-helpdlg-foot{display:flex;justify-content:flex-end;margin-top:16px;}' +
      '.hyd-browse{width:min(560px,100%);max-height:min(72vh,620px);display:flex;flex-direction:column;}' +
      '.hyd-crumbs{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin:0 0 10px;font-size:12px;}' +
      '.hyd-crumb{border:none;background:transparent;color:var(--hyd-mutt);font:inherit;padding:2px 4px;border-radius:6px;cursor:pointer;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
      '.hyd-crumb:hover{background:var(--hyd-sunken);color:var(--hyd-ink);}' +
      '.hyd-browse-list{flex:1;min-height:140px;max-height:min(52vh,420px);overflow:auto;border:1px solid var(--hyd-line);border-radius:12px;background:var(--hyd-sunken);padding:4px;display:flex;flex-direction:column;gap:2px;}' +
      '.hyd-browserow{display:flex;align-items:center;gap:10px;width:100%;border:none;background:transparent;font:inherit;font-size:13px;color:var(--hyd-ink);text-align:left;padding:8px 10px;border-radius:9px;cursor:pointer;}' +
      '.hyd-browserow:hover{background:var(--hyd-card);}' +
      '.hyd-browserow .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
      '.hyd-browserow .chev{color:var(--hyd-mutt);font-size:15px;line-height:1;}' +
      '.hyd-browsefoot{display:flex;align-items:center;gap:10px;margin-top:12px;padding-top:12px;border-top:1px solid var(--hyd-line);}' +
      '.hyd-browsefoot code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--hyd-mutt);}' +
      '.hyd-name{display:inline-flex;align-items:center;gap:6px;cursor:text;}' +
      '.hyd-name .pen{opacity:0;font-size:10px;color:var(--hyd-mutt);}' +
      '.hyd-name:hover .pen{opacity:1;}' +
      '.hyd-name input{font:inherit;font-size:12px;padding:2px 6px;border:1px solid var(--hyd-brand);border-radius:6px;background:var(--hyd-card);color:var(--hyd-ink);width:150px;}' +
      '.hyd-rename{font:inherit;font-size:12px;padding:2px 6px;border:1px solid var(--hyd-brand);border-radius:6px;background:var(--hyd-card);color:var(--hyd-ink);width:150px;}' +
      '.hyd-help summary{font-size:11px;color:var(--hyd-mut);cursor:pointer;list-style:none;border-bottom:1px dotted var(--hyd-line2);}' +
      '.hyd-help summary::-webkit-details-marker{display:none;}' +
      '.hyd-help[open] summary{color:var(--hyd-brand);}' +
      '.hyd-help .hyd-hint{margin-top:4px;}' +
      '.hyd-adv{margin-top:2px;}' +
      '.hyd-adv summary{font-size:11.5px;color:var(--hyd-fg2);cursor:pointer;}' +
      '.hyd-pubrow .main{flex:1;min-width:0;}' +
      '.hyd-pubrow b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;}' +
      '.hyd-pubrow .hyd-dlink{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;font-weight:700;color:inherit;text-decoration:underline;text-decoration-color:var(--hyd-line2);text-underline-offset:2px;}' +
      '.hyd-pubrow .hyd-dlink:hover{color:var(--hyd-brand);}' +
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

      // 确定性核查的结果：状态徽标 + 抽样范围 + 汇总 + 逐流域小表。
      // 新鲜结果带 basins 明细；登记表里的 lastCheck 只有汇总，两者都能渲染。
      function CheckResult(props) {
        var t = props.t;
        var check = props.check;
        if (!check) return null;
        var s = check.summary || {};
        var checked = s.basinsChecked || 0;
        var okCount = s.basinsOk || 0;
        var failed = checked - okCount;
        var anomalies = s.anomalyCount || 0;
        var tone = failed > 0 ? 'bad' : anomalies > 0 ? 'warn' : 'ok';
        var statusLabel = failed > 0 ? t('checkPartial') : anomalies > 0 ? t('checkWarn') : t('checkOk');
        var scope = s.sampled
          ? fillText(t('checkSampled'), { n: String(checked), total: String(s.basinCount || checked) })
          : fillText(t('checkAllBasins'), { n: String(s.basinCount || checked) });
        var pct = typeof s.missingPctMax === 'number' ? (s.missingPctMax * 100).toFixed(1) : '0';
        var summaryLine = fillText(t('checkSummary'), {
          ok: String(okCount),
          n: String(checked),
          anomalies: String(anomalies),
          pct: pct,
        });
        var meta = fillText(t('checkMeta'), { variable: check.variable || '—', range: check.range || '—' });
        var at = check.at ? String(check.at).slice(0, 16).replace('T', ' ') : '';
        return h(
          'div',
          { className: 'hyd-check' },
          h(
            'div',
            { className: 'hyd-check-h' },
            h('span', { className: 'hyd-tag ' + tone }, statusLabel),
            h('span', { className: 'hyd-check-meta' }, scope),
            h('span', { className: 'hyd-check-meta' }, meta),
          ),
          h('div', { className: 'hyd-check-sum' }, summaryLine),
          at ? h('div', { className: 'hyd-check-meta' }, fillText(t('checkAt'), { at: at })) : null,
          check.basins && check.basins.length
            ? h(
                'table',
                { className: 'hyd-table' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', null, t('checkColBasin')),
                    h('th', null, t('checkColRows')),
                    h('th', null, t('checkColMissing')),
                    h('th', null, t('checkColAnomalies')),
                    h('th', null, t('checkColStatus')),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  check.basins.map(function (basin) {
                    var bok = basin.ok === true;
                    var bmissing = typeof basin.missingPct === 'number' ? (basin.missingPct * 100).toFixed(1) + '%' : '—';
                    var bTone = bok ? (basin.anomalyCount > 0 ? 'warn' : 'ok') : 'bad';
                    var bLabel = bok ? (basin.anomalyCount > 0 ? t('checkWarn') : t('checkOk')) : t('checkBasinFailed');
                    return h(
                      'tr',
                      { key: basin.basinId },
                      h('td', { className: 'hyd-mono' }, String(basin.basinId)),
                      h('td', { className: 'num' }, bok ? String(basin.rows == null ? '—' : basin.rows) : '—'),
                      h('td', { className: 'num' }, bok ? bmissing : '—'),
                      h('td', { className: 'num' }, bok ? String(basin.anomalyCount || 0) : '—'),
                      h('td', null, h('span', { className: 'hyd-tag ' + bTone }, bLabel)),
                    );
                  }),
                ),
              )
            : null,
        );
      }

      /**
       * 「这是什么？」的小窗：比折叠说明好读——三四种类型并排讲清楚，
       * 用户不用先展开再收起，也不会把正文挤成一坨。
       */
      function HelpDialog(props) {
        var t = props.t;
        var isDataType = props.topic === 'dataType';
        var groups = isDataType
          ? DATA_TYPES.map(function (item) {
              return { id: item.id, label: t(item.key), text: t('helpDt_' + item.id) };
            })
          : DATASET_TYPES.map(function (item) {
              return { id: item.id, label: t(item.key), text: t('helpKind_' + item.id) };
            });
        return h(
          'div',
          { className: 'hyd-modal hyd-modal-sub', onClick: props.onClose },
          h(
            'div',
            {
              className: 'hyd-helpdlg',
              onClick: function (event) {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
              },
            },
            h(
              'div',
              { className: 'hyd-helpdlg-h' },
              h('h3', null, t(isDataType ? 'helpTitleDataType' : 'helpTitleDatasetType')),
              h('button', { type: 'button', className: 'hyd-x', onClick: props.onClose }, '×'),
            ),
            h('p', { className: 'hyd-helpdlg-intro' }, t(isDataType ? 'helpIntroDataType' : 'helpIntroDatasetType')),
            h(
              'div',
              { className: 'hyd-helpdlg-list' },
              groups.map(function (item) {
                return h(
                  'div',
                  { className: 'hyd-helpdlg-item', key: item.id },
                  h('span', { className: 'chip' }, item.label),
                  h('p', null, item.text),
                );
              }),
            ),
            h('div', { className: 'hyd-helpdlg-foot' }, h('button', { type: 'button', className: 'hyd-btn primary', onClick: props.onClose }, t('btnKnow'))),
          ),
        );
      }

      /**
       * 应用内目录浏览器。为什么要它：宿主原生选择框是 host 侧能力，纯浏览器访问
       * （或没授权）时 promise 直接 reject——界面上就等于「点了没反应」。这里用
       * `uiWorkspace.listDirectory` 自己列目录，任何宿主都能用。
       */
      function DirectoryBrowser(props) {
        var t = props.t;
        var onPick = props.onPick;
        var onClose = props.onClose;
        var [listing, setListing] = React.useState(null);
        var [busy, setBusy] = React.useState(true);
        var [failed, setFailed] = React.useState(false);

        function load(path) {
          setBusy(true);
          setFailed(false);
          browseDirectory(path).then(function (next) {
            var found = next && next.listing ? next.listing : null;
            if (found === null) {
              setFailed(true);
              setListing(null);
              // 原因只写控制台：界面不出现英文报错与宿主内部名词。
              if (typeof console === 'object' && console && typeof console.warn === 'function') {
                console.warn('[hydrosystem] 列目录失败：', (next && next.reason) || 'unknown');
              }
            } else {
              setListing(found);
            }
            setBusy(false);
          });
        }

        React.useEffect(function () {
          load(null);
        }, []);

        var crumbs = listing ? listing.crumbs || [] : [];
        var entries = listing ? listing.entries || [] : [];
        var body;
        if (busy) {
          body = h('div', { className: 'hyd-hint' }, t('browseLoading'));
        } else if (failed) {
          // 宿主原话只进控制台给开发者看；界面上不出现英文报错与内部名词。
          body = h('div', { className: 'hyd-hint' }, t('browseUnavailable'));
        } else if (entries.length === 0) {
          body = h('div', { className: 'hyd-hint' }, t('browseEmpty'));
        } else {
          body = h(
            'div',
            { className: 'hyd-browse-list' },
            entries.map(function (entry) {
              return h(
                'button',
                {
                  type: 'button',
                  className: 'hyd-browserow',
                  key: entry.path || entry.name,
                  onClick: function () {
                    load(entry.path);
                  },
                },
                h('span', { className: 'nm' }, entry.name),
                h('span', { className: 'chev' }, '›'),
              );
            }),
          );
        }

        return h(
          'div',
          { className: 'hyd-modal hyd-modal-sub', onClick: onClose },
          h(
            'div',
            {
              className: 'hyd-helpdlg hyd-browse',
              onClick: function (event) {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
              },
            },
            h(
              'div',
              { className: 'hyd-helpdlg-h' },
              h('h3', null, t('browseTitle')),
              h('button', { type: 'button', className: 'hyd-x', onClick: onClose }, '×'),
            ),
            h(
              'div',
              { className: 'hyd-crumbs' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'hyd-crumb',
                  onClick: function () {
                    if (listing) load(listing.home);
                  },
                },
                t('browseHome'),
              ),
              crumbs.map(function (crumb) {
                return h(
                  'button',
                  {
                    type: 'button',
                    className: 'hyd-crumb',
                    key: crumb.path || crumb.name,
                    onClick: function () {
                      load(crumb.path);
                    },
                  },
                  crumb.name,
                );
              }),
            ),
            body,
            h(
              'div',
              { className: 'hyd-browsefoot' },
              h('code', null, listing ? listing.path : ''),
              h(
                'button',
                {
                  type: 'button',
                  className: 'hyd-btn primary',
                  onClick: function () {
                    if (listing) onPick(listing.path);
                  },
                },
                t('browsePickThis'),
              ),
            ),
          ),
        );
      }

      function DataDialog(props) {
        var t = props.t;
        var mode = props.mode;
        // 同样只为静态预览：真实宿主不传这些初值。
        var [dir, setDir] = React.useState(props.dir || '');
        var [id, setId] = React.useState(props.id || '');
        var [idTouched, setIdTouched] = React.useState(false);
        var [kind, setKind] = React.useState(props.kind || 'auto');
        var [dataType, setDataType] = React.useState('auto');
        // 步长由目录自己决定（可能同时有 3h 和 1D），默认不声明 = 工具按实际存在的步长识别。
        var [help, setHelp] = React.useState(null);
        var [detected, setDetected] = React.useState('');
        // `props.pending` 只给静态预览脚本用（真实宿主不传），这样确认框也能截图核对。
        var [pending, setPending] = React.useState(props.pending || null);
        var [dropped, setDropped] = React.useState(null);
        var [picked, setPicked] = React.useState(props.picked || null);
        // 原生选择框拿不到时（浏览器访问 / 未授权）退到应用内浏览器。
        var [browsing, setBrowsing] = React.useState(false);
        // 宿主原话，排查「为什么弹不出系统选择框」用。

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

        function adoptPath(value) {
          if (typeof value !== 'string' || value === '') return;
          setDir(value);
          setDropped({ name: value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value, full: value });
          var alias = publicAliasOf(value);
          setDetected(alias);
          if (alias) {
            if (!idTouched) setId(alias);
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
          // 用户看不懂工具名与参数，所以这里只说人话：一句可以直接发给 agent 的请求。
          // 真正的动作名（register_local / download）由 agent 自己挑，界面不暴露。
          var pickedEntry = picked ? PUBLIC_BY_ID[picked] || null : null;
          var pendingTargetDir =
            pending === 'add'
              ? dir || '—'
              : DATA_HOME_LABEL + '/' + String(picked || '<数据集 id>');
          var code;
          if (pending === 'add') {
            code = fillText(t('promptAddTemplate'), { kind: kindLabel(t, kind), dir: dir || '—' });
          } else {
            code =
              t('promptDownloadPrefix') +
              String(picked || '') +
              fillText(t('promptSizeTemplate'), {
                size: pickedEntry && pickedEntry.bytes ? sizeText(pickedEntry) : t('sizeUnknownProbe'),
              }) +
              t('promptDownloadTail');
          }
          body = h(
            Frag,
            null,
            h('h3', null, pending === 'add' ? t('dialogAddTitle') : t('dialogDownloadTitle')),
            h(
              'div',
              { className: 'hyd-hint' },
              pending === 'add' ? t('pendingAddLead') : t('pendingDownloadLead'),
            ),
            h(
              'div',
              { className: 'hyd-target' },
              h('span', null, t('pendingTarget')),
              h('code', null, pendingTargetDir),
            ),
            h(
              'div',
              { className: 'hyd-prompt' },
              h('span', { className: 'k' }, t('pendingPrompt')),
              h('div', { className: 'hyd-code' }, code),
            ),
            h(
              'div',
              { className: 'hyd-confirm' },
              h('span', null, pending === 'add' ? t('confirmRegister') : t('confirmDownload')),
              h(
                'div',
                { className: 'acts' },
                h('button', { type: 'button', className: 'hyd-btn ghost', onClick: props.onClose }, t('btnCancel')),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'hyd-btn primary',
                    onClick: function () {
                      if (typeof props.onConfirm === 'function') {
                        props.onConfirm(pending, { dir: dir, picked: picked, kind: kind, prompt: code });
                      }
                      props.onClose();
                    },
                  },
                  t('btnConfirm'),
                ),
              ),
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
                    item.home
                      ? h(
                          'a',
                          {
                            className: 'hyd-dlink',
                            href: item.home,
                            target: '_blank',
                            rel: 'noreferrer',
                            title: t('homeLink'),
                          },
                          item.id,
                        )
                      : h('b', null, item.id),
                    item.noteKey ? h('div', { className: 'sub' }, t(item.noteKey)) : null,
                  ),
                  h(
                    'span',
                    {
                      className: 'size' + (item.bytes ? '' : ' probe'),
                      title: item.sizeSource ? t('sizeFrom') + ' ' + item.sizeSource : t('sizeProbeHint'),
                    },
                    item.bytes ? sizeText(item) : t('sizeUnknownProbe'),
                  ),
                  DOWNLOADABLE[item.id] === true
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
                    : h('span', { className: 'tag', title: t('externalWhy') }, t('externalOnly')),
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
                  openDirectoryPicker().then(function (outcome) {
                    if (outcome.status === 'picked') {
                      adoptPath(outcome.path);
                      return;
                    }
                    // 用户主动取消 ≠ 没有选择框：前者什么都不该弹。
                    if (outcome.status === 'unavailable') {
                      setBrowsing(true);
                    }
                  });
                },
              },
              h('div', { className: 'big' }, dropText),
              h('div', { className: 'sub' }, t('dropHint')),
            ),
            h(
              'div',
              { className: 'row' },
              h('label', null, t('fieldDir')),
              h('input', {
                className: 'hyd-input',
                value: dir,
                placeholder: '/Users/you/data/my-basin',
                onChange: function (event) {
                  setDir(pick(event));
                },
              }),
              h('div', { className: 'hyd-hint' }, t('fieldDirHint')),
            ),
            detected
              ? h('div', { className: 'hyd-hint' }, t('detectedAlias').replace('{id}', detected))
              : null,
            h(
              'div',
              { className: 'row' },
              h(
                'div',
                { className: 'lab' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'hyd-label',
                    title: t('helpHint'),
                    onClick: function () { setHelp('datasetType'); },
                  },
                  t('fieldDatasetTypeLabel'),
                ),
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
            ),
            kind === 'public'
              ? h('div', { className: 'row' }, h('div', { className: 'hyd-hint' }, t('publicNoType')))
              : h(
                  'div',
                  { className: 'row' },
                  h(
                    'div',
                    { className: 'lab' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'hyd-label',
                        title: t('helpHint'),
                        onClick: function () { setHelp('dataType'); },
                      },
                      t('fieldDataTypeLabel'),
                    ),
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

        return h(
          'div',
          { className: 'hyd-modal' },
          h('div', { className: 'hyd-dialog' }, body),
          help ? h(HelpDialog, { topic: help, t: t, onClose: function () { setHelp(null); } }) : null,
          browsing
            ? h(DirectoryBrowser, {
                t: t,
                onClose: function () {
                  setBrowsing(false);
                },
                onPick: function (value) {
                  setBrowsing(false);
                  adoptPath(value);
                },
              })
            : null,
        );
      }

      // ---- 交给 agent 的会话 ----
      // 面板不自己跑长任务。点「确定」= 新开一个会话，把提示词发出去，由它在对话里
      // 调工具执行：用户能看见每一步、能看进度、能随时按停止；刷新页面任务也不会
      // 消失（会话是宿主的持久对象，后台任务不是）。
      // 新会话跟用户手动新建的一样：落在当前工作区、用标准模式。宿主的 preset 注册表
      // 里 default 就是 standard（profile 的 agent-preset-registry 段）。
      var AGENT_PRESET = 'standard';
      /**
       * 用户当前在哪个项目目录下工作。
       *
       * 侧栏没有「当前工作区」这样的读接口，所以取最近更新的那个非子智能体会话的
       * cwd —— 用户点面板的时候，正在看的这个对话就是最近更新的那个。
       *
       * @param {any} sessions
       * @returns {string|null}
       */
      function currentProjectPath(sessions) {
        try {
          var snapshot = sessions.list.getSnapshot();
          var ids = (snapshot && snapshot.ids) || [];
          var best = null;
          for (var i = 0; i < ids.length; i += 1) {
            var row = snapshot.byId ? snapshot.byId[ids[i]] : null;
            if (!row || row.origin === 'subagent') continue;
            if (typeof row.cwd !== 'string' || !row.cwd) continue;
            if (!best || (row.updatedAt || 0) > (best.updatedAt || 0)) best = row;
          }
          return best ? best.cwd : null;
        } catch (error) {
          return null;
        }
      }
      var sessionStarter = null;
      function setSessionStarter(fn) {
        sessionStarter = fn;
      }
      /**
       * 新开一个会话并把提示词发出去。
       *
       * @param {string} prompt
       * @returns {{ok: boolean, mode?: string, reason?: string}}
       */
      function startAgentPrompt(prompt) {
        if (typeof sessionStarter !== 'function') return { ok: false, reason: 'no-service' };
        try {
          return sessionStarter(prompt) || { ok: true };
        } catch (error) {
          return { ok: false, reason: errorText(error) };
        }
      }


      // 数据页：上面一条「数据根」信息条，下面左表右详情。
      // 左表回答「我有哪些数据」，右详情回答「这一份到底得了什么病、能读到什么」。
      function DataTab(props) {
        var t = props.t;
        // 真实登记表由 App 传下来；只有静态预览（没有 fetch）才用演示数据。
        var source = Array.isArray(props.datasets) ? props.datasets : DEMO_DATASETS;
        var snapshot = props.snapshot || null;
        var download = props.download || null;
        var [filter, setFilter] = React.useState('all');
        var [selected, setSelected] = React.useState(source.length > 0 ? source[0].id : '');
        var [dialog, setDialog] = React.useState(null);
        // 显示名：只活在这台机器的 localStorage 里，不动磁盘上的目录名。
        var [names, setNames] = React.useState(readDisplayNames);
        var [editing, setEditing] = React.useState(null);
        var [draft, setDraft] = React.useState('');

        function displayNameOf(item) {
          return (names && names[item.id]) || item.name || item.id;
        }

        function commitRename() {
          if (editing) {
            var next = draft.trim();
            var patch = Object.assign({}, names || {});
            if (next && next !== editing) patch[editing] = next;
            else delete patch[editing];
            setNames(patch);
            saveDisplayNames(patch);
          }
          setEditing(null);
        }
        var chips = [
          { id: 'all', label: t('navAll') },
          { id: 'public', label: t('navPublic') },
          { id: 'selfmade', label: t('navSelfmade') },
          { id: 'other', label: t('navOther') },
        ];
        var rows = source.filter(function (item) {
          return filter === 'all' ? true : item.kind === filter;
        });
        // 选中的那行被筛选掉时，详情落到第一行，右半边不留空白。
        var current = null;
        for (var index = 0; index < rows.length; index += 1) {
          if (rows[index].id === selected) current = rows[index];
        }
        if (!current && rows.length > 0) current = rows[0];
        var checkState = props.check && props.check.state && current ? props.check.state[current.id] || null : null;

        var orphanCount = snapshot && snapshot.dataLayer && snapshot.dataLayer.orphanDirs
          ? snapshot.dataLayer.orphanDirs.length
          : 0;
        var orphans =
          orphanCount > 0
            ? h('span', { className: 'hyd-tag warn' }, String(orphanCount) + ' ' + t('orphanNote'))
            : null;
        var rootPath =
          snapshot && snapshot.paths && snapshot.paths.datasetsDir
            ? snapshot.paths.datasetsDir
            : DATA_HOME_LABEL;
        var rootBytes =
          snapshot && snapshot.dataLayer ? snapshot.dataLayer.datasetDirBytes : null;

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
                h('th', null, t('colName')),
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
                  h(
                    'td',
                    null,
                    editing === item.id
                      ? h('input', {
                          className: 'hyd-rename',
                          autoFocus: true,
                          value: draft,
                          onClick: function (event) {
                            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
                          },
                          onChange: function (event) {
                            setDraft(event.target.value);
                          },
                          onBlur: commitRename,
                          onKeyDown: function (event) {
                            var key = event && event.key;
                            if (key === 'Enter') commitRename();
                            else if (key === 'Escape') setEditing(null);
                          },
                        })
                      : h(
                          'span',
                          {
                            className: 'hyd-name',
                            title: t('renameHint'),
                            onClick: function (event) {
                              if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
                              setDraft(displayNameOf(item));
                              setEditing(item.id);
                            },
                          },
                          displayNameOf(item),
                          h('span', { className: 'pen' }, '✎'),
                        ),
                  ),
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
                    h(
                      'div',
                      { className: 'hyd-sec-h' },
                      h('h2', null, t('fieldInspect')),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'hyd-btn ghost hyd-mini',
                          disabled: !!(checkState && checkState.running),
                          onClick: function () {
                            if (props.check) props.check.run(current.id);
                          },
                        },
                        checkState && checkState.running ? t('checkRunning') : t('inspectRun'),
                      ),
                    ),
                    checkState && checkState.running
                      ? h('div', { className: 'hyd-note' }, t('checkRunning'))
                      : checkState && checkState.error
                        ? h('div', { className: 'hyd-note' }, t('checkFailed') + checkState.error)
                        : checkState && checkState.result
                          ? h(CheckResult, { t: t, check: normalizeCheck(checkState.result) })
                          : current.lastCheck
                            ? h(CheckResult, { t: t, check: normalizeCheck(current.lastCheck) })
                            : h('div', { className: 'hyd-note' }, t('inspectNever')),
                    h('div', { className: 'hyd-note dim' }, t('inspectHint')),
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
              h('span', { className: 'hyd-mono' }, rootPath),
              h('span', { className: 'sep' }, '·'),
              h('span', null, t('registered') + ' ', h('b', null, String(source.length)), ' ' + t('kpiDatasets')),
              h('span', { className: 'sep' }, '·'),
              h('span', null, t('diskUsage') + ' ', h('b', null, typeof rootBytes === 'number' ? formatBytesText(rootBytes) : t('notMeasured'))),
              orphans,
            ),
            orphans ? h('div', { className: 'hyd-orphan' }, t('orphanHint')) : null,
            props.handoff && props.handoff.state
              ? h(
                  'div',
                  {
                    className: 'hyd-progress ' + (props.handoff.state.ok ? 'ok' : 'bad'),
                  },
                  h(
                    'div',
                    { className: 'hyd-progress-h' },
                    h(
                      'b',
                      null,
                      props.handoff.state.ok
                        ? props.handoff.state.mode === 'draft'
                          ? t('handoffDraft')
                          : t('handoffSent')
                        : t('handoffFailed') + '：' + String(props.handoff.state.reason || ''),
                    ),
                  ),
                )
              : null,
            source.length === 0 && props.offline
              ? h('div', { className: 'hyd-empty' }, t('panelOffline'))
              : rows.length === 0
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
                onConfirm: function (kind, picked) {
                  // 确认框的「确定」= 开一个会话，把这段提示词发出去，由 agent 执行。
                  // 面板不自己下载、不自己登记：那样用户看不见过程，也没法中途停。
                  if (!picked || !props.handoff) return;
                  if (kind === 'download' && picked.picked) {
                    props.handoff.start(String(picked.prompt || ''), picked.picked);
                    return;
                  }
                  if (kind === 'add' && picked.dir) {
                    props.handoff.start(String(picked.prompt || ''), idFromPath(picked.dir));
                  }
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

      // ---- 真实数据通道（Host 端点 /hydrosystem/api） ----

      // 面板只读宿主给的三样东西：快照、下载任务、任务进度。业务判断全在 Host 侧
      // （src/panel/service.js），这里只做显示映射——同一件事不写两遍。
      var API_BASE = '/hydrosystem/api';

      function hasFetch() {
        return typeof fetch === 'function';
      }

      function readBody(response) {
        return response.json().then(function (body) {
          if (!response.ok || !body || body.ok !== true) {
            var message =
              body && body.error && typeof body.error.message === 'string'
                ? body.error.message
                : String(response.status);
            throw new Error(message);
          }
          return body;
        });
      }

      function apiGet(path) {
        return fetch(API_BASE + path, { headers: { accept: 'application/json' } }).then(readBody);
      }

      function apiPost(path, payload) {
        return fetch(API_BASE + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload || {}),
        }).then(readBody);
      }


      // 名字不能叫 sizeText：模块里已有一个同名函数（公开数据集条目 → 体积文案），
      // 函数声明会被提升，重名会让那个函数整体失效。
      function formatBytesText(bytes) {
        if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '—';
        var units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        var value = bytes;
        var index = 0;
        while (value >= 1024 && index < units.length - 1) {
          value = value / 1024;
          index += 1;
        }
        return (index === 0 ? String(value) : value.toFixed(value >= 100 ? 0 : 1)) + ' ' + units[index];
      }

      // 登记表一行 → 面板需要的形状。缺的字段显示「—」而不是编一个数字。
      function adaptDataset(item) {
        var range = '—';
        if (item && item.timeRange && item.timeRange.length === 2) {
          range = String(item.timeRange[0]) + ' ~ ' + String(item.timeRange[1]);
        }
        var step = '—';
        if (item && item.timeUnits && item.timeUnits.length > 0) step = item.timeUnits.join(' / ');
        return {
          id: String((item && item.id) || ''),
          name: String((item && item.id) || ''),
          kind: String((item && item.kind) || 'other'),
          reader: String((item && item.reader) || ''),
          dataType: null,
          path: String((item && item.path) || ''),
          basins: item && typeof item.basinCount === 'number' ? item.basinCount : null,
          range: range,
          step: step,
          ready: Boolean(item && item.ready === true),
          missing: item && item.hints && item.hints.length ? item.hints : [],
          variables: [],
          basinsSample: [],
          inspect: null,
          lastCheck: (item && item.lastCheck) || null,
        };
      }

      // 快照：进面板取一次；下载完成后由调用方再取一次（不轮询，避免无意义流量）。
      function useLiveData() {
        var [state, setState] = React.useState({ loading: true, snapshot: null, error: null });
        function refresh() {
          if (!hasFetch()) {
            setState({ loading: false, snapshot: null, error: 'no-fetch' });
            return Promise.resolve(null);
          }
          return apiGet('/snapshot')
            .then(function (body) {
              setState({ loading: false, snapshot: body.snapshot, error: null });
              return body.snapshot;
            })
            .catch(function (error) {
              setState({ loading: false, snapshot: null, error: errorText(error) });
              return null;
            });
        }
        React.useEffect(function () {
          void refresh();
        }, []);
        return { state: state, refresh: refresh };
      }

      // 交接状态：点了确定之后，界面只说「已经交给会话」，不再自造进度条——
      // 进度、日志、取消都在那个会话里，面板照抄一份只会过期。
      function useAgentHandoff(onStarted) {
        var [state, setState] = React.useState(null);
        function start(prompt, label) {
          var result = startAgentPrompt(prompt);
          setState({ ok: result.ok, mode: result.mode, label: label || '', reason: result.reason || '' });
          if (result.ok && typeof onStarted === 'function') onStarted();
          return result;
        }
        return { state: state, start: start };
      }

      // 确定性核查：点「核查」就地调 POST /check（与 hydro_inspect 同源），几秒出结果，
      // 不开会话。状态按数据集 id 存，切走再切回来还在；完成后刷一次快照拿 lastCheck。
      function useCheck(onDone) {
        var [state, setState] = React.useState({});
        function run(id) {
          if (!id) return;
          if (!hasFetch()) {
            setState(function (prev) {
              var next = Object.assign({}, prev);
              next[id] = { running: false, result: null, error: 'no-fetch' };
              return next;
            });
            return;
          }
          setState(function (prev) {
            var next = Object.assign({}, prev);
            next[id] = { running: true, result: null, error: null };
            return next;
          });
          apiPost('/check', { dataset: id })
            .then(function (body) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next[id] = { running: false, result: body.check, error: null };
                return next;
              });
              if (typeof onDone === 'function') onDone();
            })
            .catch(function (error) {
              setState(function (prev) {
                var next = Object.assign({}, prev);
                next[id] = { running: false, result: null, error: errorText(error) };
                return next;
              });
            });
        }
        return { state: state, run: run };
      }

      // 把「新鲜核查结果」与「登记表里的 lastCheck」统一成一个展示形状。
      function normalizeCheck(raw) {
        if (!raw) return null;
        if (raw.summary && typeof raw.summary === 'object') {
          return {
            at: raw.checkedAt || null,
            variable: raw.variable || null,
            range: raw.timeRange && raw.timeRange.length === 2 ? String(raw.timeRange[0]) + ' ~ ' + String(raw.timeRange[1]) : '—',
            summary: raw.summary,
            basins: Array.isArray(raw.basins) ? raw.basins : null,
          };
        }
        if (typeof raw.basinsChecked === 'number') {
          return {
            at: raw.at || null,
            variable: raw.variable || null,
            range: '—',
            summary: {
              basinsChecked: raw.basinsChecked,
              basinsOk: raw.basinsOk,
              basinCount: raw.basinCount,
              sampled: raw.sampled,
              ok: raw.ok,
              anomalyCount: raw.anomalyCount,
              missingPctMax: raw.missingPctMax,
            },
            basins: null,
          };
        }
        return null;
      }

      // ---- 外壳 ----

      function App() {
        var [lang, setLang] = React.useState(readLocale);
        var [tab, setTab] = React.useState('data');
        var t = translator(lang);
        // 快照进面板取一次；之后每 10 秒取一次——下载是 agent 在会话里做的，
        // 面板只能通过「磁盘真状态」知道它什么时候完成，所以这里必须轮询。
        var live = useLiveData();
        var snapshot = live.state.snapshot;
        React.useEffect(function () {
          var timer = setInterval(function () {
            void live.refresh();
          }, 10000);
          return function () {
            clearInterval(timer);
          };
        }, []);
        var handoff = useAgentHandoff(function () {
          void live.refresh();
        });
        var check = useCheck(function () {
          void live.refresh();
        });
        // 只有静态预览（没有 fetch）才显示演示数据；真实环境里没连上就是空的，
        // 宁可显示「没连上」也不编造数据集。
        var datasets =
          snapshot !== null
            ? snapshot.datasets.map(adaptDataset)
            : hasFetch()
              ? []
              : DEMO_DATASETS;

        var tabs = [
          { id: 'data', label: t('tabData') },
          { id: 'calib', label: t('tabCalib') },
          { id: 'artifacts', label: t('tabArtifacts') },
        ];

        var stats = [
          { value: snapshot !== null ? String(datasets.length) : hasFetch() ? '—' : String(DEMO_DATASETS.length), label: t('kpiDatasets') },
          { value: snapshot !== null ? String(0) : hasFetch() ? '—' : String(DEMO_CALIBRATIONS.length), label: t('kpiCalibs') },
          { value: snapshot !== null ? String(snapshot.artifacts.total) : hasFetch() ? '—' : String(DEMO_PLOTS.length + DEMO_OTHERS.length), label: t('kpiArtifacts') },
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
                h('b', null, !snapshot ? '—' : snapshot.env.ready ? t('envReady') : t('envPreparing')),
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
          tab === 'data'
            ? h(DataTab, {
                t: t,
                datasets: datasets,
                snapshot: snapshot,
                handoff: handoff,
                check: check,
                offline: live.state.error === 'no-fetch' || (!hasFetch()),
              })
            : null,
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
        // 关键点：**每次点击时现取服务**，不能在 apply 里取一次存起来——插件加载时
        // 这个服务可能还没提供，存下来的 undefined 会让点击静默失败（点了没反应）。
        setDirectoryPicker(function () {
          var service = null;
          try {
            service = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null;
            if (!service) service = ctx.uiWorkspace;
          } catch (error) {
            service = null;
          }
          if (!service || typeof service.pickDirectory !== 'function') return Promise.resolve(null);
          try {
            return Promise.resolve(service.pickDirectory());
          } catch (error) {
            return Promise.resolve(null);
          }
        });

        // 应用内浏览器：同一服务上的 listDirectory。原生选择框在浏览器访问时会 reject，
        // 这条是跨平台的兜底（host 侧列目录，纯 RPC，不需要任何原生能力）。
        setSessionStarter(function (prompt) {
          var uiWorkspace = ctx.get('uiWorkspace');
          var sessions = ctx.get('sessions');
          if (!uiWorkspace || typeof uiWorkspace.startSession !== 'function') {
            return { ok: false, reason: 'no-session' };
          }
          var draftOnly = function () {
            uiWorkspace.startSession(undefined, {
              prompt: prompt,
              whenDraftExists: 'append',
              clearPreviousDraft: false,
              agentPreset: AGENT_PRESET,
            });
            return { ok: true, mode: 'draft' };
          };
          if (!sessions || typeof sessions.create !== 'function' || typeof sessions.retain !== 'function') {
            return draftOnly();
          }
          // 新会话要落在用户平时用的那个工作区里（而不是「未分组」），并且用标准模式。
          // 工作区 id 拿不到时退一步：带上当前项目目录建会话，宿主仍会归到对应工作区。
          var projectPath = currentProjectPath(sessions);
          var workspaces = null;
          try {
            workspaces = ctx.get('workspaces');
          } catch {
            workspaces = null;
          }
          var resolveWorkspace = function () {
            if (!projectPath || !workspaces || typeof workspaces.create !== 'function') {
              return Promise.resolve(null);
            }
            return Promise.resolve(workspaces.create({ path: projectPath }))
              .then(function (view) {
                return view && view.workspaceId ? view.workspaceId : null;
              })
              .catch(function (error) {
                console.warn('[hydrosystem] 认不出当前工作区，改成按目录新建会话：', error);
                return null;
              });
          };
          var createOptions = function (resolved) {
            if (resolved) return { workspaceId: resolved, agentPreset: AGENT_PRESET };
            if (projectPath) return { cwd: projectPath, agentPreset: AGENT_PRESET };
            return { agentPreset: AGENT_PRESET };
          };
          // 先建会话并打开对话界面，再把它发出去；发送失败就退化成「提示词已填好」。
          resolveWorkspace()
            .then(function (resolved) {
              // 指定工作区仍可能被宿主拒（比如那个目录已经被删），退回按目录建。
              return Promise.resolve(sessions.create(createOptions(resolved))).catch(function (error) {
                if (!resolved) throw error;
                console.warn('[hydrosystem] 放进工作区失败，改成按目录新建会话：', error);
                return sessions.create(createOptions(null));
              });
            })
            .then(function (sessionId) {
              uiWorkspace.openSession(sessionId);
              var reference = sessions.retain(sessionId, { source: 'gateway' });
              return Promise.resolve(reference.ready)
                .then(function (binding) {
                  return binding.session.prompt([{ type: 'text', text: prompt }], 'queue');
                })
                .then(
                  function (result) {
                    if (result && result.ok === false) throw new Error('发送失败');
                  },
                )
                .then(function () {
                  reference.release();
                })
                .catch(function (error) {
                  try {
                    reference.release();
                  } catch {
                    /* 释放失败无意义 */
                  }
                  throw error;
                });
            })
            .catch(function (error) {
              console.warn('[hydrosystem] 自动发送没成功，改为填进新会话的草稿：', error);
              try {
                draftOnly();
              } catch (fallbackError) {
                console.warn('[hydrosystem] 连草稿也没打开：', fallbackError);
              }
            });
          return { ok: true, mode: 'session' };
        });

        setDirectoryLister(function (path) {
          var service = null;
          try {
            service = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null;
            if (!service) service = ctx.uiWorkspace;
          } catch (error) {
            service = null;
          }
          if (!service || typeof service.listDirectory !== 'function') {
            return Promise.resolve({ listing: null, reason: 'no-service' });
          }
          try {
            return Promise.resolve(service.listDirectory(path));
          } catch (error) {
            return Promise.resolve({ listing: null, reason: errorText(error) });
          }
        });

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
        apiBase: API_BASE,
        startAgentPrompt: startAgentPrompt,
        setSessionStarter: setSessionStarter,
        currentProjectPath: currentProjectPath,
        agentPreset: AGENT_PRESET,
        adaptDataset: adaptDataset,
        formatBytesText: formatBytesText,
        hasFetch: hasFetch,
        publicCatalog: PUBLIC_DATASETS,
        publicGroups: PUBLIC_GROUPS,
        datasetTypes: DATASET_TYPES,
        dataTypes: DATA_TYPES,
        dataTypeLabel: function (id) {
          return dataTypeLabel(translator('zh'), id);
        },
        publicSizes: PUBLIC_SIZES,
        formatBytes: formatBytes,
        registerSnippet: registerSnippet,
        helpTopics: ['datasetType', 'dataType'],
        timeUnits: TIME_UNITS.slice(),
        publicHome: PUBLIC_HOME,
        downloadable: DOWNLOADABLE,
        publicDatasets: PUBLIC_DATASETS,
        sizeText: sizeText,
        idFromPath: idFromPath,
        publicAliasOf: publicAliasOf,
        readDisplayNames: readDisplayNames,
        saveDisplayNames: saveDisplayNames,
        setDirectoryPicker: setDirectoryPicker,
        openDirectoryPicker: openDirectoryPicker,
        setDirectoryLister: setDirectoryLister,
        browseDirectory: browseDirectory,
        normalizeCheck: normalizeCheck,
        CheckResult: CheckResult,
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