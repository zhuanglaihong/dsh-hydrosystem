// @ts-check
/**
 * 模型可视化协议 `model-view/v1`：把「一个水文模型长什么样」做成**数据**，
 * 而不是每个模型写一份界面代码。
 *
 * 分层：
 *   1. 描述数据（本目录 `gr4j.js` / `xaj.js` …）只写「有什么步骤、公式、模块、怎么连」；
 *   2. 本文件负责校验 + 排版（纯函数、无 IO、可在 Node 里单测）；
 *   3. 客户端只按 kind 画图形（`client.js` 里的 `ModelDiagram`）。
 *
 * 因此新增一个模型 = 加一份描述数据，不改客户端。
 * 公式用 LaTeX 写在 Host，由 `math.js` 渲染成 HTML 一起下发。
 */

/** 支持的图元。客户端必须为每一种都提供画法。 */
export const NODE_KINDS = Object.freeze([
  'input', // 圆形节点：模型的输入（降水、蒸散）
  'output', // 圆形节点：模型出口（径流）
  'tank', // 带水位的水箱：单层蓄水库
  'tank-multi', // 多层水箱：分层土壤（XAJ 的上/下/深层）
  'uh', // 单位线：箱内画响应曲线
  'func', // 非线性函数块：箱内画曲线
  'split', // 分流点：按比例把水量分开
  'join', // 汇合点：多股水量相加
  'exchange', // 交换项：与模型外部的水量交换（虚线）
  'state', // 状态量：这一步算出的水箱状态要留给下一步（如 S_t → S_{t+1}）
  'delay', // 滞后：把序列整体平移若干步（XAJ 的 L 天河道平移）
]);

/** 连线类型。`exchange` 用虚线，其余用实线。 */
export const EDGE_KINDS = Object.freeze(['flow', 'split', 'join', 'exchange']);

/**
 * 每种图元的默认尺寸（宽 × 高，单位 px）。
 * 这些数字是版式的唯一来源：客户端不允许自己再定一套。
 */
const SIZES = Object.freeze({
  input: [76, 40],
  output: [76, 40],
  tank: [78, 96],
  'tank-multi': [86, 128],
  uh: [96, 46],
  func: [84, 42],
  split: [30, 30],
  join: [30, 30],
  exchange: [82, 38],
  state: [78, 44],
  delay: [70, 42],
});

/** 层与层之间的竖直留白：要能塞下连线上的比例标注（如「90%」）。 */
const LAYER_GAP = 34;

/** 同一层内两个节点之间的水平留白。 */
const NODE_GAP = 22;

/** 画布左右留白。 */
const PAD_X = 12;

/**
 * @typedef {{ name: string, label?: string, min?: number, max?: number, unit?: string, step?: string }} ParamSpec
 * @typedef {{ id: string, title: string, purpose?: string, inputs?: string[], outputs?: string[],
 *   latex: string[], note?: string, params?: string[], nodes?: string[] }} Step
 * @typedef {{ id: string, kind: string, label: string, sub?: string, params?: string[],
 *   step?: string, layer: number, col?: number }} DiagNode
 * @typedef {{ from: string, to: string, label?: string, kind?: string, side?: 'left'|'right' }} DiagEdge
 * @typedef {{
 *   schema: 'model-view/v1', model: string, title: string, summary?: string,
 *   params: ParamSpec[], steps: Step[],
 *   diagram: { nodes: DiagNode[], edges: DiagEdge[] },
 * }} ModelView
 */

/**
 * 校验并补全一份描述数据。**宁可在这里报错，也不要让坏数据画出一张错图**：
 * 图错了没人能发现，因为它看起来像是「模型本来就这样」。
 *
 * @param {any} raw
 * @returns {ModelView}
 */
export function defineModelView(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('模型描述必须是一个对象');
  const model = String(raw.model || '');
  if (!/^[a-z0-9_]+$/.test(model)) throw new Error('模型描述缺少合法 model id');

  const params = (Array.isArray(raw.params) ? raw.params : []).map(function (p, i) {
    if (!p || typeof p.name !== 'string' || p.name.length === 0) {
      throw new Error(model + ' 的第 ' + (i + 1) + ' 个参数没有 name');
    }
    return {
      name: p.name,
      label: String(p.label || p.name),
      min: typeof p.min === 'number' ? p.min : undefined,
      max: typeof p.max === 'number' ? p.max : undefined,
      unit: p.unit === undefined || p.unit === null ? undefined : String(p.unit),
      step: p.step === undefined || p.step === null ? undefined : String(p.step),
    };
  });
  const paramNames = new Set(params.map(function (p) { return p.name; }));

  const seenStep = new Set();
  const steps = (Array.isArray(raw.steps) ? raw.steps : []).map(function (s, i) {
    if (!s || typeof s.id !== 'string' || s.id.length === 0) {
      throw new Error(model + ' 的第 ' + (i + 1) + ' 个步骤没有 id');
    }
    if (seenStep.has(s.id)) throw new Error(model + ' 的步骤 id 重复：' + s.id);
    seenStep.add(s.id);
    const latex = (Array.isArray(s.latex) ? s.latex : [s.latex])
      .filter(function (x) { return typeof x === 'string' && x.trim().length > 0; });
    if (latex.length === 0) throw new Error(model + ' 的步骤 ' + s.id + ' 没有公式');
    const stepParams = (Array.isArray(s.params) ? s.params : []).filter(function (n) {
      return typeof n === 'string' && paramNames.has(n);
    });
    return {
      id: s.id,
      title: String(s.title || s.id),
      purpose: s.purpose === undefined ? undefined : String(s.purpose),
      inputs: (Array.isArray(s.inputs) ? s.inputs : []).map(String),
      outputs: (Array.isArray(s.outputs) ? s.outputs : []).map(String),
      latex,
      note: s.note === undefined ? undefined : String(s.note),
      params: stepParams,
      nodes: (Array.isArray(s.nodes) ? s.nodes : []).map(String),
    };
  });

  const diagramRaw = (raw.diagram && typeof raw.diagram === 'object') ? raw.diagram : { nodes: [], edges: [] };
  const seenNode = new Set();
  const nodes = (Array.isArray(diagramRaw.nodes) ? diagramRaw.nodes : []).map(function (n, i) {
    if (!n || typeof n.id !== 'string' || n.id.length === 0) {
      throw new Error(model + ' 的第 ' + (i + 1) + ' 个图元没有 id');
    }
    if (seenNode.has(n.id)) throw new Error(model + ' 的图元 id 重复：' + n.id);
    if (NODE_KINDS.indexOf(n.kind) < 0) {
      throw new Error(model + ' 的图元 ' + n.id + ' 使用未知类型：' + String(n.kind));
    }
    seenNode.add(n.id);
    const layer = Number(n.layer);
    if (!Number.isInteger(layer) || layer < 0) {
      throw new Error(model + ' 的图元 ' + n.id + ' 缺少合法的 layer');
    }
    const stepId = n.step === undefined || n.step === null ? undefined : String(n.step);
    if (stepId !== undefined && !seenStep.has(stepId)) {
      throw new Error(model + ' 的图元 ' + n.id + ' 指向不存在的步骤：' + stepId);
    }
    return {
      id: n.id,
      kind: n.kind,
      label: String(n.label || n.id),
      sub: n.sub === undefined || n.sub === null ? undefined : String(n.sub),
      params: (Array.isArray(n.params) ? n.params : []).filter(function (name) {
        return typeof name === 'string' && paramNames.has(name);
      }),
      step: stepId,
      layer,
      col: Number.isFinite(Number(n.col)) ? Number(n.col) : 0,
    };
  });

  const edges = (Array.isArray(diagramRaw.edges) ? diagramRaw.edges : []).map(function (e, i) {
    if (!e || typeof e.from !== 'string' || typeof e.to !== 'string') {
      throw new Error(model + ' 的第 ' + (i + 1) + ' 条连线缺少 from/to');
    }
    if (!seenNode.has(e.from)) throw new Error(model + ' 的连线指向不存在的图元：' + e.from);
    if (!seenNode.has(e.to)) throw new Error(model + ' 的连线指向不存在的图元：' + e.to);
    const kind = e.kind === undefined ? 'flow' : String(e.kind);
    if (EDGE_KINDS.indexOf(kind) < 0) {
      throw new Error(model + ' 的连线 ' + e.from + '→' + e.to + ' 使用未知类型：' + kind);
    }
    const side = e.side === 'left' || e.side === 'right' ? e.side : undefined;
    return {
      from: e.from,
      to: e.to,
      label: e.label === undefined || e.label === null ? undefined : String(e.label),
      // 分流比例本身就是参数（XAJ 的 IM / KI / KG）：标在路径上并上色
      params: (Array.isArray(e.params) ? e.params : []).filter(function (name) {
        return typeof name === 'string' && paramNames.has(name);
      }),
      kind,
      side,
    };
  });

  return {
    schema: 'model-view/v1',
    model,
    title: String(raw.title || model.toUpperCase()),
    summary: raw.summary === undefined ? undefined : String(raw.summary),
    params,
    steps,
    diagram: { nodes, edges },
  };
}

/**
 * 把「层 + 列」排成绝对坐标。**坐标由宿主算**，客户端只负责按 kind 画图形，
 * 这样版式可以在 Node 里用纯函数测，不需要打开浏览器。
 *
 * 规则（刻意简单，够用就好）：
 *   - 按 layer 从上到下堆；层内按 col 从左到右，整体居中；
 *   - 层高取该层最高图元；层间固定 34px；
 *   - 连线走竖直折线：出底边、下到中间高度、横移、再下到目标顶边；
 *   - 同层连线（左右并排）从右侧绕出去，避免压在节点上。
 *
 * @param {ModelView} view
 * @param {{ width?: number }} [options]
 * @returns {{
 *   width: number, height: number,
 *   nodes: Array<{ id: string, kind: string, label: string, sub?: string, params: string[],
 *     step?: string, x: number, y: number, w: number, h: number }>,
 *   edges: Array<{ from: string, to: string, kind: string, label?: string,
 *     points: Array<{ x: number, y: number }>, labelX: number, labelY: number }>,
 * }}
 */
export function layoutDiagram(view, options) {
  const width = Math.max(160, Math.round((options && options.width) || 320));
  const nodes = view.diagram.nodes;

  /** @type {Map<number, typeof nodes>} */
  const layers = new Map();
  for (const node of nodes) {
    const list = layers.get(node.layer);
    if (list) list.push(node);
    else layers.set(node.layer, [node]);
  }
  const layerIds = Array.from(layers.keys()).sort(function (a, b) { return a - b; });

  // 先按行宽决定整体缩放：窄侧栏里宁可整体缩小，也不要让画布出横向滚动条
  let widest = 0;
  for (const layerId of layerIds) {
    const list = /** @type {any[]} */ (layers.get(layerId));
    let rowWidth = 0;
    list.forEach(function (node, i) {
      const size = SIZES[node.kind] || SIZES.func;
      rowWidth += size[0];
      if (i > 0) rowWidth += NODE_GAP;
    });
    widest = Math.max(widest, rowWidth);
  }
  const available = width - PAD_X * 2;
  const scale = widest > available ? Math.max(0.62, available / widest) : 1;

  const placed = [];
  let y = 8;
  for (const layerId of layerIds) {
    const list = /** @type {any[]} */ (layers.get(layerId)).slice()
      .sort(function (a, b) { return (a.col || 0) - (b.col || 0); });
    const sizes = list.map(function (node) {
      const size = SIZES[node.kind] || SIZES.func;
      return [Math.round(size[0] * scale), Math.round(size[1] * scale)];
    });
    const rowWidth = sizes.reduce(function (sum, s, i) { return sum + s[0] + (i > 0 ? NODE_GAP * scale : 0); }, 0);
    let x = Math.max(PAD_X, Math.round((width - rowWidth) / 2));
    const rowHeight = sizes.reduce(function (m, s) { return Math.max(m, s[1]); }, 0);
    list.forEach(function (node, i) {
      placed.push({
        id: node.id,
        kind: node.kind,
        label: node.label,
        sub: node.sub,
        params: node.params,
        step: node.step,
        layer: node.layer,
        x: Math.round(x),
        y: Math.round(y + (rowHeight - sizes[i][1]) / 2),
        w: sizes[i][0],
        h: sizes[i][1],
      });
      x += sizes[i][0] + NODE_GAP * scale;
    });
    y += rowHeight + LAYER_GAP;
  }
  // 输入/输出图元的文字画在方框下面（+12px），底部要留够，否则最后一个节点会被裁掉
  const height = Math.max(80, Math.round(y - LAYER_GAP + 24));

  const byId = new Map();
  for (const node of placed) byId.set(node.id, node);

  const edges = view.diagram.edges.map(function (edge) {
    const a = breakByType(byId.get(edge.from));
    const b = breakByType(byId.get(edge.to));
    const sameLayer = a.layer === b.layer;
    /** @type {Array<{x:number,y:number}>} */
    let points;
    if (edge.from === edge.to) {
      // 自环：从右侧绕一圈回到自己，表示「这一步的状态就是下一步的输入」
      const topY = a.y + a.h * 0.28;
      const botY = a.y + a.h * 0.72;
      const outX = a.x + a.w + 20;
      points = [
        { x: a.x + a.w, y: topY },
        { x: outX, y: topY },
        { x: outX, y: botY },
        { x: a.x + a.w, y: botY },
      ];
    } else if (sameLayer && a.x !== b.x) {
      // 同层且左右并排：直接横着连，否则绕出去再绕回来会压在两个节点上
      const midY = a.y + a.h / 2;
      if (a.x < b.x) {
        points = [
          { x: a.x + a.w, y: midY },
          { x: b.x, y: midY },
        ];
      } else {
        points = [
          { x: a.x, y: midY },
          { x: b.x + b.w, y: midY },
        ];
      }
    } else if (sameLayer) {
      // 同层同一列（自环/往返）：从右侧绕出去再接回来
      const outX = Math.max(a.x + a.w, b.x + b.w) + 18;
      const midY = a.y + a.h / 2;
      points = [
        { x: a.x + a.w, y: midY },
        { x: outX, y: midY },
        { x: outX, y: b.y + b.h / 2 },
        { x: b.x + b.w, y: b.y + b.h / 2 },
      ];
    } else if (edge.side === 'right') {
      // 跨层但要走外侧：从右边出去，绕开中间的图元，再从右边进来。
      // 用于「跳过一层」的旁路（比如 Pn−Ps 绕过产流水箱直接进总产流）。
      const outX = Math.max(a.x + a.w, b.x + b.w) + 16;
      points = [
        { x: a.x + a.w, y: a.y + a.h / 2 },
        { x: outX, y: a.y + a.h / 2 },
        { x: outX, y: b.y + b.h / 2 },
        { x: b.x + b.w, y: b.y + b.h / 2 },
      ];
    } else {
      const down = b.y > a.y;
      const start = { x: a.x + a.w / 2, y: down ? a.y + a.h : a.y };
      const end = { x: b.x + b.w / 2, y: down ? b.y : b.y + b.h };
      const midY = Math.round((start.y + end.y) / 2);
      if (Math.abs(start.x - end.x) < 1) {
        points = [start, end];
      } else {
        points = [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end];
      }
    }
    const mid = points[Math.max(0, Math.floor(points.length / 2)) - 1];
    const seg = points[Math.floor(points.length / 2)];
    return {
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      label: edge.label,
      params: edge.params,
      points,
      labelX: Math.round((mid.x + seg.x) / 2),
      labelY: Math.round((mid.y + seg.y) / 2),
    };
  });

  return { width, height, nodes: placed, edges };
}

/**
 * @param {{ x: number, y: number, w: number, h: number }|undefined} box
 * @returns {{ x: number, y: number, w: number, h: number }}
 */
function breakByType(box) {
  if (!box) throw new Error('连线引用了未排版的图元');
  return box;
}