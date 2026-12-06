// dsh-hydrosystem · 浏览器半（DSH Web 客户端插件）
// 零构建：整份文件是一个 IIFE，通过 window.__ModuleLoader__ 注册；React 由宿主提供。
//
// 当前阶段：骨架 UI（三个模块：数据 / 模型率定 / 产物），数据全部是**演示用常量**，
// 不发起任何网络请求。真实数据通道（Host 只读路由）在 specs/17-ui.md 的下一步接入。
(function () {
  'use strict';

  var PANEL_ID = 'hydrosystem';
  var STYLE_ID = 'hydrosystem-ui';

  // 界面文案：骨架阶段只有中文；接双语时在这里加 en，t() 按语言取（见 __test）。
  var STRINGS = {
    zh: {
      appName: '水文台账',
      subtitle: '只读 · 演示数据',
      tabData: '数据',
      tabCalib: '模型率定',
      tabArtifacts: '产物',
      kpiDatasets: '数据集',
      kpiBasins: '流域',
      kpiCalibs: '率定次数',
      kpiArtifacts: '产物',
      sectionSources: '数据源',
      sectionNote: '登记过的数据目录；来源可以是公开数据集、自制目录或站点数据。',
      colId: 'id',
      colKind: '类型',
      colBasins: '流域',
      colRange: '时间范围',
      colStatus: '状态',
      statusReady: '就绪',
      statusIncomplete: '缺文件',
      sectionRecords: '率定记录',
      calibIntro: '同一输入命中已有产物就跳过；改目标函数、时段或参数范围会重新算，并说明差在哪个字段。',
      fieldModel: '模型',
      fieldBasin: '流域',
      fieldPreset: '档位',
      fieldNSE: 'NSE',
      fieldCalls: '模型调用',
      fieldConverged: '收敛',
      convergedYes: '已收敛',
      convergedNo: '未收敛',
      convergedUnknown: '—',
      sectionGallery: '图',
      sectionOthers: '指标与序列',
      emptyHint: '这里现在是空的。让 agent 做一次就有了。',
      demoTag: '骨架',
    },
  };

  var lang = (function () {
    try {
      var saved = localStorage.getItem('hydrosystem.locale');
      if (saved === 'zh' || saved === 'en') return saved;
      return /^zh/i.test(navigator.language || '') ? 'zh' : 'zh';
    } catch (_error) {
      return 'zh';
    }
  })();

  function t(key) {
    var dict = STRINGS[lang] || STRINGS.zh;
    return dict[key] != null ? dict[key] : String(key);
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
    { kind: 'diagnose', title: 'NSE 0.729 · KGE 0.673', sub: 'camels_us / 01052500 · 观测 vs 模型 05', when: '2 小时前' },
    { kind: 'qc', title: 'verdict: clean · 7 项检查', sub: 'camels_us / 01052500 · 12692 行', when: '昨天' },
    { kind: 'series', title: 'read_ts · 12692 个时间步', sub: 'camels_us / 01052500 · streamflow m³/s', when: '昨天' },
    { kind: 'convert', title: 'm³/s → mm/d · 系数 0.2251055', sub: 'camels_us / 01052500 · 面积 383.82 km²', when: '3 天前' },
  ];

  // ---------------- 样式（全部走 DSH 语义 token；只作用于本插件节点） ----------------

  function css() {
    return (
      '.hyd-root{--hyd-fg:var(--dsw-alias-label-primary,#1b1d22);--hyd-fg2:var(--dsw-alias-label-secondary,#4b5058);' +
      '--hyd-mut:var(--dsw-alias-label-tertiary,#7c828c);--hyd-cap:var(--dsw-alias-label-caption,#9aa0a9);' +
      '--hyd-line:var(--dsw-alias-border-l1,rgba(20,20,30,.10));--hyd-line2:var(--dsw-alias-border-l2,rgba(20,20,30,.16));' +
      '--hyd-panel:var(--dsw-alias-bg-layer-1,#fff);--hyd-sunken:var(--dsw-alias-bg-layer-2,#f1f2f4);' +
      '--hyd-brand:var(--dsw-alias-brand-primary,#1f6feb);--hyd-ok:var(--dsw-alias-state-success-primary,#1a7f37);' +
      '--hyd-warn:var(--dsw-alias-state-warn-primary,#9a6700);--hyd-bad:var(--dsw-alias-state-error-primary,#b42318);' +
      '--hyd-water:#0d7ea8;color:var(--hyd-fg);font:13px/1.55 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;' +
      'display:flex;flex-direction:column;height:100%;min-height:0;background:var(--hyd-panel);}' +
      '.hyd-head{padding:16px 20px 0;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;}' +
      '.hyd-head h1{margin:0;font-size:16px;font-weight:650;letter-spacing:.01em;}' +
      '.hyd-tag{font-size:11px;color:var(--hyd-mut);border:1px solid var(--hyd-line2);border-radius:999px;padding:1px 8px;}' +
      '.hyd-sub{margin-left:auto;font-size:11.5px;color:var(--hyd-cap);}' +
      '.hyd-tabs{display:flex;gap:2px;padding:12px 20px 0;border-bottom:1px solid var(--hyd-line);}' +
      '.hyd-tab{appearance:none;border:0;background:transparent;color:var(--hyd-mut);font:inherit;font-size:12.5px;' +
      'padding:7px 12px;border-radius:8px 8px 0 0;cursor:pointer;position:relative;}' +
      '.hyd-tab:hover{color:var(--hyd-fg2);background:var(--hyd-sunken);}' +
      '.hyd-tab.is-on{color:var(--hyd-fg);font-weight:600;}' +
      '.hyd-tab.is-on:after{content:"";position:absolute;left:10px;right:10px;bottom:-1px;height:2px;' +
      'background:var(--hyd-brand);border-radius:2px 2px 0 0;}' +
      '.hyd-body{flex:1;min-height:0;overflow:auto;padding:16px 20px 28px;display:flex;flex-direction:column;gap:20px;}' +
      '.hyd-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;}' +
      '.hyd-kpi{border:1px solid var(--hyd-line);border-radius:10px;padding:10px 12px;background:var(--hyd-panel);}' +
      '.hyd-kpi b{display:block;font-size:20px;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:.01em;}' +
      '.hyd-kpi span{font-size:11.5px;color:var(--hyd-mut);}' +
      '.hyd-sec{display:flex;flex-direction:column;gap:8px;}' +
      '.hyd-sec-h{display:flex;align-items:baseline;gap:8px;}' +
      '.hyd-sec-h h2{margin:0;font-size:13px;font-weight:600;}' +
      '.hyd-sec-h em{font-style:normal;font-size:11.5px;color:var(--hyd-cap);}' +
      '.hyd-note{font-size:11.5px;color:var(--hyd-mut);}' +
      '.hyd-table{width:100%;border-collapse:collapse;font-size:12px;}' +
      '.hyd-table th{text-align:left;font-weight:500;color:var(--hyd-mut);padding:6px 8px;border-bottom:1px solid var(--hyd-line2);white-space:nowrap;}' +
      '.hyd-table td{padding:7px 8px;border-bottom:1px solid var(--hyd-line);color:var(--hyd-fg2);white-space:nowrap;}' +
      '.hyd-table td.num{font-variant-numeric:tabular-nums;}' +
      '.hyd-table tr:hover td{background:var(--hyd-sunken);}' +
      '.hyd-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--hyd-fg);}' +
      '.hyd-pill{display:inline-block;font-size:11px;line-height:1.5;padding:1px 8px;border-radius:999px;border:1px solid var(--hyd-line2);color:var(--hyd-fg2);}' +
      '.hyd-pill.ok{color:var(--hyd-ok);border-color:color-mix(in srgb,var(--hyd-ok) 40%,transparent);}' +
      '.hyd-pill.warn{color:var(--hyd-warn);border-color:color-mix(in srgb,var(--hyd-warn) 40%,transparent);}' +
      '.hyd-pill.bad{color:var(--hyd-bad);border-color:color-mix(in srgb,var(--hyd-bad) 40%,transparent);}' +
      '.hyd-missing{display:block;font-size:11px;color:var(--hyd-warn);}' +
      '.hyd-list{display:flex;flex-direction:column;gap:8px;}' +
      '.hyd-card{border:1px solid var(--hyd-line);border-radius:10px;padding:10px 12px;display:flex;align-items:center;gap:12px;}' +
      '.hyd-card:hover{border-color:var(--hyd-line2);}' +
      '.hyd-card .main{flex:1;min-width:0;}' +
      '.hyd-card .line1{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--hyd-fg);}' +
      '.hyd-card .line2{font-size:11.5px;color:var(--hyd-mut);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
      '.hyd-nse{font-size:15px;font-weight:650;font-variant-numeric:tabular-nums;min-width:62px;text-align:right;}' +
      '.hyd-nse.s1{color:var(--hyd-ok);}.hyd-nse.s2{color:var(--hyd-fg);}.hyd-nse.s3{color:var(--hyd-bad);}' +
      '.hyd-when{font-size:11px;color:var(--hyd-cap);min-width:58px;text-align:right;}' +
      '.hyd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;}' +
      '.hyd-thumb{border:1px solid var(--hyd-line);border-radius:9px;overflow:hidden;background:var(--hyd-sunken);}' +
      '.hyd-thumb .img{height:74px;position:relative;' +
      'background:repeating-linear-gradient(90deg,color-mix(in srgb,var(--hyd-water) 30%,transparent) 0 1.5px,transparent 1.5px 9px),' +
      'linear-gradient(180deg,transparent 58%,color-mix(in srgb,var(--hyd-water) 18%,transparent) 58%);}' +
      '.hyd-thumb .cap{padding:5px 7px;font-size:11px;color:var(--hyd-mut);border-top:1px solid var(--hyd-line);' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
      '.hyd-empty{border:1px dashed var(--hyd-line2);border-radius:10px;padding:22px;text-align:center;color:var(--hyd-cap);font-size:12px;}' +
      '.hyd-glyph{font-size:13px;font-weight:700;font-family:"Noto Serif SC","Songti SC",STSong,serif;line-height:1;}'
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
      var useState = React.useState;

      ensureStyles();

      function StatusPill(props) {
        var ready = props.ready;
        var cls = ready ? 'hyd-pill ok' : 'hyd-pill warn';
        return h('span', { className: cls }, ready ? t('statusReady') : t('statusIncomplete'));
      }

      function DataTab() {
        var kpis = [
          { v: '2', k: t('kpiDatasets') },
          { v: '673', k: t('kpiBasins') },
          { v: '38', k: 'reader 别名' },
          { v: '35 年', k: '最长跨度' },
        ];
        return h(
          'div',
          { className: 'hyd-sec' },
          h(
            'div',
            { className: 'hyd-kpis' },
            kpis.map(function (item) {
              return h('div', { className: 'hyd-kpi', key: item.k }, h('b', null, item.v), h('span', null, item.k));
            }),
          ),
          h(
            'div',
            { className: 'hyd-sec-h' },
            h('h2', null, t('sectionSources')),
            h('em', null, '登记表 · 只登记路径，不复制数据'),
          ),
          h(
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
              DEMO_DATASETS.map(function (item) {
                return h(
                  'tr',
                  { key: item.id },
                  h('td', null, h('span', { className: 'hyd-mono' }, item.id)),
                  h('td', null, item.kind),
                  h('td', { className: 'num' }, String(item.basins)),
                  h('td', { className: 'num' }, item.range),
                  h(
                    'td',
                    null,
                    h(StatusPill, { ready: item.ready }),
                    item.missing ? h('span', { className: 'hyd-missing' }, '缺 ' + item.missing) : null,
                  ),
                );
              }),
            ),
          ),
          h('div', { className: 'hyd-note' }, t('sectionNote')),
        );
      }

      function CalibrationTab() {
        return h(
          'div',
          { className: 'hyd-sec' },
          h(
            'div',
            { className: 'hyd-sec-h' },
            h('h2', null, t('sectionRecords')),
            h('em', null, '按时间倒序'),
          ),
          h(
            'div',
            { className: 'hyd-list' },
            DEMO_CALIBRATIONS.map(function (item, index) {
              var score = item.nse >= 0.5 ? 's1' : item.nse >= 0 ? 's2' : 's3';
              var conv = item.converged === true ? 'convergedYes' : item.converged === false ? 'convergedNo' : 'convergedUnknown';
              return h(
                'div',
                { className: 'hyd-card', key: item.model + item.basin + index },
                h('div', { className: 'main' },
                  h('div', { className: 'line1' },
                    h('b', null, item.model),
                    h('span', { className: 'hyd-pill' }, item.preset),
                    h('span', { className: 'hyd-mono' }, item.basin),
                    h('span', { className: 'hyd-pill' }, t(conv)),
                  ),
                  h('div', { className: 'line2' }, item.params),
                ),
                h('div', { className: 'hyd-nse ' + score }, item.nse.toFixed(3)),
                h('div', { className: 'hyd-when' }, String(item.calls) + ' 次'),
                h('div', { className: 'hyd-when' }, item.when),
              );
            }),
          ),
          h('div', { className: 'hyd-note' }, t('calibIntro')),
        );
      }

      function ArtifactsTab() {
        return h(
          'div',
          { className: 'hyd-sec' },
          h('div', { className: 'hyd-sec-h' }, h('h2', null, t('sectionGallery')), h('em', null, '点开看原图')),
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
          h('div', { className: 'hyd-sec-h' }, h('h2', null, t('sectionOthers'))),
          h(
            'div',
            { className: 'hyd-list' },
            DEMO_OTHERS.map(function (item, index) {
              return h(
                'div',
                { className: 'hyd-card', key: item.kind + index },
                h('div', { className: 'main' },
                  h('div', { className: 'line1' }, h('span', { className: 'hyd-pill' }, item.kind), h('span', null, item.title)),
                  h('div', { className: 'line2' }, item.sub),
                ),
                h('div', { className: 'hyd-when' }, item.when),
              );
            }),
          ),
        );
      }

      function App() {
        var [tab, setTab] = useState('data');
        var tabs = [
          { id: 'data', label: t('tabData') },
          { id: 'calib', label: t('tabCalib') },
          { id: 'artifacts', label: t('tabArtifacts') },
        ];
        return h(
          'div',
          { className: 'hyd-root' },
          h(
            'div',
            { className: 'hyd-head' },
            h('h1', null, t('appName')),
            h('span', { className: 'hyd-tag' }, t('demoTag')),
            h('span', { className: 'hyd-sub' }, t('subtitle')),
          ),
          h(
            'div',
            { className: 'hyd-tabs', role: 'tablist' },
            tabs.map(function (item) {
              return h(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tab === item.id,
                  className: 'hyd-tab' + (tab === item.id ? ' is-on' : ''),
                  onClick: function () {
                    setTab(item.id);
                  },
                },
                item.label,
              );
            }),
          ),
          h(
            'div',
            { className: 'hyd-body' },
            tab === 'data' ? h(DataTab) : null,
            tab === 'calib' ? h(CalibrationTab) : null,
            tab === 'artifacts' ? h(ArtifactsTab) : null,
          ),
        );
      }

      function SideGlyph() {
        return h('span', { className: 'hyd-glyph', 'aria-hidden': 'true' }, '水');
      }

      function apply(ctx) {
        // 主导航＋侧栏图标：两者必须成对注册，且 main 的 key 等于侧栏条目 id。
        try {
          ctx.slots.inject('sidebar.panellist', function* () {
            try {
              yield ctx.slots.register({ name: 'main', key: PANEL_ID, label: function () { return t('appName'); } }, function () {
                return h(App);
              });
              yield ctx.slots.register(
                { name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: function () { return t('appName'); } },
                function () {
                  return h(SideGlyph);
                },
              );
            } catch (error) {
              console.warn('[hydrosystem] sidebar registration failed:', error);
            }
          });
        } catch (error) {
          console.warn('[hydrosystem] sidebar.panellist unavailable:', error);
        }

        // 设置页兜底：侧栏 slot 不存在时仍能进（参考实现同款）。
        try {
          ctx.slots.inject('settings.section', function* () {
            try {
              yield ctx.slots.register(
                {
                  name: 'settings.section',
                  id: PANEL_ID,
                  order: 41,
                  label: function () { return t('appName'); },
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

      // 只给 test/ui-client.test.mjs 用（在 Node 里加载本文件，断言纯函数与注册契约）。
      var __test = {
        t: t,
        keys: function () {
          return Object.keys(STRINGS.zh);
        },
        strings: STRINGS,
        demo: { datasets: DEMO_DATASETS, calibrations: DEMO_CALIBRATIONS, plots: DEMO_PLOTS, others: DEMO_OTHERS },
        panelId: PANEL_ID,
        styleId: STYLE_ID,
        css: css,
      };

      return { name: 'dsh-hydrosystem', inject: ['slots'], apply: apply, __test: __test };
    },
  });
})();