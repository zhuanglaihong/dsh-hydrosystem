// 把 client.js 的界面静态渲染成一张 HTML，用于「没有浏览器」时检查排版。
// 做法：用 vm 加载 client.js → 用一个最小的假 React 把元素树转成 HTML 字符串
// → 套上宿主主题 token → 交给 vision_html_screenshot 截图。
// 限制：只验证静态排版与配色；useState 只取初值，点击、切换语言等交互看不到。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const LANG = process.argv[2] === 'en' ? 'en' : 'zh';
// 第三个参数可选 add / download：把对应的对话框一起渲出来。
// 可选：add / download 渲对话框；confirm / confirm-add 直接渲「待执行确认框」。
const ARG = process.argv[3] || '';
const PENDING = ARG === 'confirm' ? 'download' : ARG === 'confirm-add' ? 'add' : null;
const DIALOG = PENDING ? (PENDING === 'add' ? 'add' : 'download') : ARG === 'add' || ARG === 'download' ? ARG : null;
const OUT = new URL(
  `../.ui-preview/index-${LANG}${ARG ? '-' + ARG : ''}.html`,
  import.meta.url,
);

const FRAG = Symbol.for('hydrosystem.fragment');
const React = {
  Fragment: FRAG,
  createElement(type, props, ...children) {
    return { type, props: props || {}, children };
  },
  // 静态渲染：初值即可，state 的 setter 不做任何事。
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}];
  },
  // 静态渲染不跑副作用：轮询、事件订阅一律跳过（页面看着是「刚打开」那一帧）。
  useEffect() {},
  useMemo(factory) {
    return factory();
  },
};

const styleNodes = [];
const document = {
  getElementById: () => null,
  createElement: (tag) => ({ tag, id: '', textContent: '' }),
  head: { appendChild: (node) => styleNodes.push(node) },
  documentElement: { appendChild() {} },
};
const sandbox = {
  window: { __ModuleLoader__: { load(entry) { sandbox.__entry = entry; } } },
  document,
  navigator: { language: 'zh-CN' },
  localStorage: { getItem: (key) => (key === 'hydrosystem.locale' ? LANG : null), setItem() {} },
  console,
};
vm.createContext(sandbox);
vm.runInContext(SOURCE, sandbox, { filename: 'client.js' });
const module = sandbox.__entry.factory(() => React);

// 通过 apply() 拿到真实的渲染函数（和宿主拿到的是同一份），再渲一次。
let render = null;
const ctx = {
  slots: {
    inject(_key, run) {
      const iterator = run();
      let step = iterator.next();
      while (!step.done) step = iterator.next();
    },
    register(definition, component) {
      if (definition.name === 'main') render = component;
      return () => {};
    },
  },
};
module.apply(ctx);
if (!render) throw new Error('没拿到 main 面板的渲染函数');

const escapeHtml = (text) =>
  String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g', 'svg']);

function renderNode(node) {
  if (node == null || node === false || node === true) return '';
  if (Array.isArray(node)) return node.map(renderNode).join('');
  if (typeof node !== 'object') return escapeHtml(node);
  if (node.type === FRAG) return node.children.map(renderNode).join('');
  if (typeof node.type === 'function') return renderNode(node.type(node.props));
  const attrs = Object.entries(node.props || {})
    .filter(([key, value]) => !['key', 'children', 'onClick', 'dangerouslySetInnerHTML'].includes(key) && value != null && value !== false)
    .map(([key, value]) => {
      const name = key === 'className' ? 'class' : key;
      if (key === 'style' && typeof value === 'object') {
        return ` style="${Object.entries(value).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}:${v}`).join(';')}"`;
      }
      return ` ${name}="${escapeHtml(value === true ? '' : value)}"`;
    })
    .join('');
  const inner = node.children.map(renderNode).join('');
  if (node.type === 'svg') return `<svg${attrs}>${inner}</svg>`;
  if (VOID_TAGS.has(node.type)) return `<${node.type}${attrs}/>`;
  return `<${node.type}${attrs}>${inner}</${node.type}>`;
}

const css = styleNodes.map((node) => node.textContent).join('\n');
const body = renderNode(render({}));
const overlay = DIALOG
  ? renderNode(
      module.__test.dialog({
        t: module.__test.translator(LANG),
        mode: DIALOG,
        pending: PENDING,
        // 预览用一份像样的样例，否则路径与名字是空占位。
        picked: PENDING === 'download' ? 'camels_us' : null,
        dir: PENDING === 'add' ? '/Users/you/data/my-basin' : '',
        id: PENDING === 'add' ? 'my-basin' : '',
        kind: PENDING === 'add' ? 'selfmade' : 'auto',
        onClose() {},
      }),
    )
  : '';

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>hydrosystem UI preview</title>
<style>
:root{
  --dsw-alias-bg-layer-1:#ffffff; --dsw-alias-bg-layer-2:#f5f6f8;
  --dsw-alias-label-primary:#1b1d22; --dsw-alias-label-secondary:#4b5058;
  --dsw-alias-label-tertiary:#7c828c; --dsw-alias-label-caption:#9aa0a9;
  --dsw-alias-border-l1:rgba(20,20,30,.10); --dsw-alias-border-l2:rgba(20,20,30,.16);
  --dsw-alias-brand-primary:#1f6feb; --dsw-alias-state-success-primary:#1a7f37;
  --dsw-alias-state-warn-primary:#9a6700; --dsw-alias-state-error-primary:#b42318;
}
html,body{margin:0;padding:0;background:#eef0f3;font-family:-apple-system,"PingFang SC",system-ui,sans-serif;}
#frame{width:900px;height:820px;margin:0;background:#fff;overflow:hidden;display:flex;}
#frame > *{flex:1;min-width:0;}
#stage{position:relative;flex:1;min-width:0;display:flex;}
</style>
<style id="panel-css">${css}</style>
</head><body><div id="frame"><div id="stage">${body}${overlay}</div></div></body></html>`;

mkdirSync(new URL('../.ui-preview/', import.meta.url), { recursive: true });
writeFileSync(OUT, html);
console.log('written', fileURLToPath(OUT), html.length, 'bytes');
