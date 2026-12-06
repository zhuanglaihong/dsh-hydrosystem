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
      subtitle: '把流域数据、率定与产物放在一处：读数据、算指标、调参、出图，每一步都留痕可复用。',
      demoTag: '演示数据',
      tabData: '数据',
      tabCalib: '模型率定',
      tabArtifacts: '产物',
      navAll: '全部',
      navPublic: '公开数据集',
      navSelfmade: '自制目录',
      navConverged: '已收敛',
      navUnconverged: '未收敛',
      navPlot: '图',
      navMetric: '指标',
      navQc: '质检',
      navSeries: '序列',
      statusEnv: '环境',
      envReady: '已就绪',
      envPreparing: '准备中',
      envMissing: '未安装',
      domains: '能力域',
      kpiDatasets: '数据集',
      kpiCalibs: '率定',
      kpiArtifacts: '产物',
      sectionSources: '数据源',
      sectionSourcesHint: '只登记路径，不复制数据',
      sectionNote: '登记过的数据目录；来源可以是公开数据集、自制目录或站点数据。未就绪会说明缺哪个文件。',
      colId: 'id',
      colKind: '类型',
      colBasins: '流域',
      colRange: '时间范围',
      colStatus: '状态',
      statusReady: '就绪',
      statusIncomplete: '缺文件',
      missingPrefix: '缺 ',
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
      emptyFiltered: '这个分类下暂时没有内容。',
      emptyAll: '这里现在是空的。让 agent 做一次就有了。',
      unitCalls: '评估次数',
    },
    en: {
      appName: 'Hydrology Workbench',
      subtitle: 'Basin data, calibration and artifacts in one place: read, score, tune, plot — every step reusable.',
      demoTag: 'Demo data',
      tabData: 'Data',
      tabCalib: 'Calibration',
      tabArtifacts: 'Artifacts',
      navAll: 'All',
      navPublic: 'Public',
      navSelfmade: 'Self-made',
      navConverged: 'Converged',
      navUnconverged: 'Open',
      navPlot: 'Plots',
      navMetric: 'Metrics',
      navQc: 'Quality',
      navSeries: 'Series',
      statusEnv: 'Env',
      envReady: 'Ready',
      envPreparing: 'Preparing',
      envMissing: 'Missing',
      domains: 'Domains',
      kpiDatasets: 'Datasets',
      kpiCalibs: 'Calibrations',
      kpiArtifacts: 'Artifacts',
      sectionSources: 'Data sources',
      sectionSourcesHint: 'Paths only — data stays where it is',
      sectionNote: 'Registered data directories. A source can be a public dataset, a self-made tree, or station data. Unready rows say which file is missing.',
      colId: 'id',
      colKind: 'Kind',
      colBasins: 'Basins',
      colRange: 'Period',
      colStatus: 'Status',
      statusReady: 'Ready',
      statusIncomplete: 'Incomplete',
      missingPrefix: 'missing ',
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
      emptyFiltered: 'Nothing in this category yet.',
      emptyAll: 'Empty for now. Ask the agent for one run.',
      unitCalls: 'evaluations',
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

  var DEMO_DATASETS = [
    { id: 'camels_us', kind: 'public', basins: 671, range: '1980-01-01 ~ 2014-12-31', ready: true, missing: '' },
    { id: 'accept-selfmade', kind: 'selfmade', basins: 2, range: '2005-01-01 ~ 2014-12-31', ready: true, missing: '' },
    { id: 'accept-broken', kind: 'selfmade', basins: 2, range: '—', ready: false, missing: 'timeseries/1D_units_info.json' },
  ];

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
      'display:flex;flex-direction:column;height:100%;min-height:0;background:var(--hyd-panel);}' +
      '.hyd-head{padding:18px 22px 0;display:flex;align-items:flex-start;gap:14px;flex-wrap:wrap;}' +
      '.hyd-brand{display:flex;align-items:flex-start;gap:12px;min-width:0;flex:1 1 420px;}' +
      '.hyd-logo{width:40px;height:40px;border-radius:12px;flex:none;display:flex;align-items:center;justify-content:center;' +
      'background:var(--hyd-water);color:#fff;box-shadow:0 1px 2px rgba(0,0,0,.12);}' +
      '.hyd-brand-txt{min-width:0;}' +
      '.hyd-title{margin:0;font-size:21px;font-weight:700;letter-spacing:.01em;line-height:1.3;display:flex;align-items:center;gap:8px;}' +
      '.hyd-badge{font-size:10.5px;font-weight:500;color:var(--hyd-mut);border:1px solid var(--hyd-line2);border-radius:999px;padding:1px 7px;}' +
      '.hyd-subtitle{margin:3px 0 0;font-size:12px;color:var(--hyd-mut);line-height:1.6;max-width:640px;}' +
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

      function DataTab(props) {
        var t = props.t;
        var [filter, setFilter] = React.useState('all');
        var chips = [
          { id: 'all', label: t('navAll') },
          { id: 'public', label: t('navPublic') },
          { id: 'selfmade', label: t('navSelfmade') },
        ];
        var rows = DEMO_DATASETS.filter(function (item) {
          return filter === 'all' ? true : item.kind === filter;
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
              h(SectionHead, { title: t('sectionSources'), hint: t('sectionSourcesHint') }),
              rows.length === 0
                ? h('div', { className: 'hyd-empty' }, t('emptyFiltered'))
                : h(
                    'table',
                    { className: 'hyd-table' },
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h('th', null, t('colId')),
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
                          { key: item.id },
                          h('td', null, h('span', { className: 'hyd-mono' }, item.id)),
                          h('td', null, item.kind === 'public' ? t('navPublic') : t('navSelfmade')),
                          h('td', { className: 'num' }, String(item.basins)),
                          h('td', { className: 'num' }, item.range),
                          h(
                            'td',
                            null,
                            h(StatusTag, { ready: item.ready, label: item.ready ? t('statusReady') : t('statusIncomplete') }),
                            item.missing ? h('span', { className: 'hyd-missing' }, t('missingPrefix') + item.missing) : null,
                          ),
                        );
                      }),
                    ),
                  ),
              h('div', { className: 'hyd-note' }, t('sectionNote')),
            ),
          ),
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
                h('h1', { className: 'hyd-title' }, t('appName'), h('span', { className: 'hyd-badge' }, t('demoTag'))),
                h('p', { className: 'hyd-subtitle' }, t('subtitle')),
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
        panelId: PANEL_ID,
        styleId: STYLE_ID,
        css: css,
      };

      return { name: 'dsh-hydrosystem', inject: ['slots'], apply: apply, __test: __test };
    },
  });
})();