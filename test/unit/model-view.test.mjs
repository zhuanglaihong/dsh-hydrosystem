// 模型可视化：协议校验、布局、KaTeX 渲染、GR4J 描述数据的自洽性。
//
// 这些数据是「AI 读源码 → 结构化描述」的产物，最容易出的两类错是
// ①描述与源码对不上 ②描述内部引用对不上（step 引用不存在的节点之类）。
// 所以除了功能测试，这里有一组「数据自洽」断言。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderMath, colorizeParams, readKatexCss, katexFontDir, PARAM_CLASS } from '../../src/panel/model-views/math.js';
import { defineModelView, layoutDiagram, NODE_KINDS, EDGE_KINDS } from '../../src/panel/model-views/protocol.js';
import { GR4J_VIEW } from '../../src/panel/model-views/gr4j.js';
import { buildModelView, listModelViews } from '../../src/panel/model-views/index.js';

const GR4J_LATEX = GR4J_VIEW.steps.flatMap((step) => step.latex);

test('TC-19-01 KaTeX 从 vendor 载入并渲染（.cjs，不是 .js）', () => {
  const result = renderMath('Q = P - E');
  assert.equal(result.ok, true);
  assert.match(result.html, /class="katex"/);
  // MathML 也要有：屏幕阅读器与复制粘贴都靠它
  assert.match(result.html, /<math /);
});

test('TC-19-02 坏公式不抛错，返回 LATEX_ERROR 而不是红色原文', () => {
  const result = renderMath('\\frac{1}{');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LATEX_ERROR');
});

test('TC-19-03 空公式返回 EMPTY', () => {
  assert.deepEqual(renderMath('   '), { ok: false, code: 'EMPTY', reason: '公式是空的' });
});

test('TC-19-04 参数用 htmlClass 包裹（颜色交给客户端 CSS 变量）', () => {
  const wrapped = colorizeParams('S = x_1 \\cdot \\tanh(P)', ['x1']);
  assert.ok(wrapped.includes('\\htmlClass{' + PARAM_CLASS + '}{x_1}'), wrapped);
  // 已包过的不重复包
  assert.equal(colorizeParams(wrapped, ['x1']), wrapped);
  // 不碰 xx1 这种前缀相同但不同的标识
  assert.ok(!colorizeParams('xx_1', ['x1']).includes('htmlClass'));
  // 渲染结果里带上 class，客户端才能上色
  const html = renderMath('S = x_1', { params: ['x1'] });
  assert.equal(html.ok, true);
  // KaTeX 把 \htmlClass 展开成 class="enclosing hyd-param"（CSS 用 .hyd-param 就能选中）
  assert.match(html.html, /hyd-param/);
});

test('TC-19-05 GR4J 全部公式都能渲染（数据写错会在这里红）', () => {
  assert.equal(GR4J_LATEX.length, 19);
  const failed = GR4J_LATEX.map((latex) => ({ latex, result: renderMath(latex) }))
    .filter((item) => item.result.ok !== true);
  assert.deepEqual(failed.map((item) => item.latex), []);
});

test('TC-19-06 LaTeX 必须是纯 ASCII（KaTeX 字体没有中文，混排会量错宽）', () => {
  const bad = GR4J_LATEX.filter((latex) => /[^\x20-\x7E]/.test(latex));
  assert.deepEqual(bad, []);
});

test('TC-19-07 协议：未知图元 / 悬空连线 / 重复 id 都要报错', () => {
  const base = { schema: 'model-view/v1', model: 'gr4j', title: 't', steps: [{ id: 's1', title: 's', latex: ['x'] }], diagram: { nodes: [], edges: [] } };
  assert.throws(() => defineModelView({ ...base, diagram: { nodes: [{ id: 'a', kind: 'nope', label: 'A', layer: 0 }], edges: [] } }), /nope/);
  assert.throws(
    () => defineModelView({ ...base, diagram: { nodes: [{ id: 'a', kind: 'func', label: 'A', layer: 0 }], edges: [{ from: 'a', to: 'missing' }] } }),
    /missing/,
  );
  assert.throws(
    () => defineModelView({ ...base, diagram: { nodes: [{ id: 'a', kind: 'func', label: 'A', layer: 0 }, { id: 'a', kind: 'func', label: 'B', layer: 0 }], edges: [] } }),
    /重复/,
  );
});

test('TC-19-08 协议新增的 state / delay 图元与自环连线', () => {
  assert.ok(NODE_KINDS.includes('state'));
  assert.ok(NODE_KINDS.includes('delay'));
  assert.ok(EDGE_KINDS.includes('exchange'));
  const view = defineModelView({
    schema: 'model-view/v1',
    model: 'demo',
    title: 't',
    params: [{ name: 'x1', label: '容量' }],
    steps: [{ id: 's1', title: 's', latex: ['x'] }],
    diagram: {
      nodes: [
        { id: 'tank', kind: 'tank', label: 'S', layer: 0, sub: 'x1' },
        { id: 'lag', kind: 'delay', label: 'L', layer: 1, sub: 'z⁻¹' },
      ],
      edges: [
        { from: 'tank', to: 'tank', params: ['x1'] },
        { from: 'tank', to: 'lag' },
      ],
    },
  });
  const layout = layoutDiagram(view, { width: 400 });
  const loop = layout.edges[0];
  // 自环：四个点，首尾都贴在同一节点的右边，中间绕出去
  assert.equal(loop.points.length, 4);
  assert.equal(loop.points[0].x, loop.points[3].x);
  assert.ok(loop.points[1].x > loop.points[0].x);
  assert.deepEqual(loop.params, ['x1']);
  assert.equal(layout.nodes[1].kind, 'delay');
});

test('TC-19-09 布局不出界：所有节点与折线都落在画布内', () => {
  const view = buildModelView('gr4j', { width: 420 }).view;
  const diagram = view.diagram;
  assert.ok(diagram.width >= 420, '画布宽度应等于请求宽度');
  for (const node of diagram.nodes) {
    assert.ok(node.x >= 0 && node.x + node.w <= diagram.width, node.id + ' 越界');
    assert.ok(node.y >= 0 && node.y + node.h <= diagram.height, node.id + ' 越界');
  }
  for (const edge of diagram.edges) {
    for (const point of edge.points) {
      assert.ok(point.x >= 0 && point.x <= diagram.width, edge.from + '→' + edge.to + ' 出界');
      assert.ok(point.y >= 0 && point.y <= diagram.height, edge.from + '→' + edge.to + ' 出界');
    }
  }
});

test('TC-19-10 GR4J 描述自洽：步骤引用、节点引用、参数名全都对得上', () => {
  const stepIds = new Set(GR4J_VIEW.steps.map((step) => step.id));
  const nodeIds = new Set(GR4J_VIEW.diagram.nodes.map((node) => node.id));
  const paramNames = new Set(GR4J_VIEW.params.map((param) => param.name));
  for (const step of GR4J_VIEW.steps) {
    for (const param of step.params || []) {
      assert.ok(paramNames.has(param), 'step ' + step.id + ' 里的参数 ' + param + ' 不在 params[] 里');
    }
    for (const nodeId of step.nodes || []) {
      assert.ok(nodeIds.has(nodeId), 'step ' + step.id + ' 引用了不存在的节点 ' + nodeId);
    }
  }
  for (const node of GR4J_VIEW.diagram.nodes) {
    if (node.step) assert.ok(stepIds.has(node.step), '节点 ' + node.id + ' 引用了不存在的步骤 ' + node.step);
    for (const param of node.params || []) {
      assert.ok(paramNames.has(param), '节点 ' + node.id + ' 的参数 ' + param + ' 不存在');
    }
  }
  for (const edge of GR4J_VIEW.diagram.edges) {
    assert.ok(nodeIds.has(edge.from) && nodeIds.has(edge.to), '连线指向不存在的节点');
  }
});

test('TC-19-11 GR4J 的参数只有名字和单位（范围由 describe 提供，不在这里抄一份）', () => {
  assert.deepEqual(GR4J_VIEW.params.map((param) => param.name), ['x1', 'x2', 'x3', 'x4']);
  for (const param of GR4J_VIEW.params) {
    assert.equal(param.min, undefined);
    assert.equal(param.max, undefined);
    assert.ok(typeof param.unit === 'string' && param.unit.length > 0);
  }
});

test('TC-19-12 buildModelView：公式预渲染进 math[stepId]，未知模型返回 UNKNOWN_MODEL_VIEW', () => {
  const built = buildModelView('gr4j', { width: 380 });
  assert.equal(built.ok, true);
  assert.equal(built.view.schema, 'model-view/v1');
  assert.equal(built.view.steps.length, 7);
  for (const step of built.view.steps) {
    const items = built.view.math[step.id];
    assert.equal(items.length, step.latex.length);
    assert.ok(items.every((item) => item.ok === true));
  }
  const missing = buildModelView('no-such-model', { width: 380 });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'UNKNOWN_MODEL_VIEW');
});

test('TC-19-13 客户端拿到的就是清单里的那几个模型', () => {
  const views = listModelViews();
  assert.deepEqual(views, ['gr4j']);
});

test('TC-19-14 KaTeX 样式表与字体目录存在（静态路由靠它们下发）', async () => {
  const css = await readKatexCss();
  assert.match(css, /\.katex/);
  assert.match(css, /url\(fonts\//);
  assert.match(katexFontDir(), /vendor[\\/]katex[\\/]fonts$/);
});