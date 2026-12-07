// @ts-check
/**
 * 模型可视化数据的注册表与装配。
 *
 * 客户端只说一句「我要 gr4j 的视图、宽度 320」，这里负责：
 *   1. 找到描述数据（`gr4j.js`、将来的 `xaj.js` …）；
 *   2. 把每条 LaTeX 在宿主侧渲染成 HTML（KaTeX）；
 *   3. 把「层 + 列」算成绝对坐标（`protocol.js`）。
 *
 * 因此客户端里没有任何模型知识——新增模型只需要在这里多加一行 import。
 */

import { GR4J_VIEW } from './gr4j.js';
import { layoutDiagram } from './protocol.js';
import { renderMath } from './math.js';

/** @type {Record<string, import('./protocol.js').ModelView>} */
const VIEWS = {
  [GR4J_VIEW.model]: GR4J_VIEW,
};

/** 哪些模型有「分步公式 + 机理图」。其余模型客户端会退回原来的模块方框链。 */
export function listModelViews() {
  return Object.keys(VIEWS).sort();
}

/**
 * 取一份可直接下发的视图：描述数据 + 排好版的坐标 + 渲染好的公式 HTML。
 *
 * @param {string} id
 * @param {{ width?: number }} [options]
 * @returns {{ ok: true, view: any } | { ok: false, code: string, message: string }}
 */
export function buildModelView(id, options) {
  const key = String(id === null || id === undefined ? '' : id);
  const view = VIEWS[key];
  if (!view) {
    return {
      ok: false,
      code: 'UNKNOWN_MODEL_VIEW',
      message: '还没有这个模型的分步说明与机理图：' + (key || '(空)'),
    };
  }

  // 公式在宿主侧渲染成 HTML：客户端拿到的就是成品，不需要公式库、不需要构建。
  const math = {};
  for (const step of view.steps) {
    math[step.id] = step.latex.map(function (latex) {
      const result = renderMath(latex, { params: step.params || [], displayMode: true });
      if (result.ok) return { ok: true, html: result.html, latex };
      // 失败也把原文带上，客户端降级显示成等宽文本，不让用户看到一片空白
      return { ok: false, code: result.code, reason: result.reason, latex };
    });
  }

  return {
    ok: true,
    view: {
      schema: view.schema,
      model: view.model,
      title: view.title,
      summary: view.summary,
      params: view.params,
      steps: view.steps,
      math,
      diagram: layoutDiagram(view, { width: options && options.width }),
    },
  };
}