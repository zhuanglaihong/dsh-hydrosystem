# 19 — 模型可视化：公式渲染与机理示意图

状态：`shelved（实现已完成并通过测试，但 UI 暂不接线：模型页在真实侧栏里排版不可用，先回退到卡片内的文字版示意）`
依赖：`specs/18-model-artifacts-ui.md`（模型页与产物页）

## 1. 目标

模型详情里的「结构示意」要从「一段文字 + 方框链」升级成两件真东西：

1. **公式视图**：按模型源码的实际计算顺序，一步一块，每块给出「这一步在干什么、吃什么、算出什么、数学式、补充说明」，公式用 LaTeX 排版，可率定参数统一用强调色。
2. **图示视图**：水文机理示意图（不是矩形业务流程图）——蓄水库画成带水位的水箱、单位线画成响应曲线、输入输出是圆形节点、分流比例与中间变量标在水流路径上、箭头表达传递/分流/汇流/交换；模块可点，点开在图下方给出它的作用、参数与公式。

## 2. 非目标

- 不做「参数敏感性动画」「实时联动调参重算」。
- 不追求与教科书插图逐像素一致：示意图表达的是**计算结构**，不是物理剖面。
- 不引入前端构建步骤（仓库仍然零 npm 依赖、客户端仍是零构建 IIFE）。

## 3. 可行性结论（先做技术验证，再谈方案）

| 疑问 | 结论 | 依据 |
| --- | --- | --- |
| 能否在客户端引第三方公式库 | **不引**。客户端静态 bundle 只有 `factory(require)`，可用 `require('react')`，没有 `require.asset`，也没有宿主 RPC | `dsh-doc/references/ui-plugin.md`、client `Builtin` 清单（只有 ctx/React/host.call/styles.insert/console） |
| 那 LaTeX 谁来排版 | **Host 侧渲染**。KaTeX 的 dist 以 `vendor/katex/` 形式随包分发，Host 用 `createRequire` 载入 UMD 包，`renderToString` 出 HTML，客户端只管把 HTML 放上去 | Node 22 实测：`createRequire(...)('katex.min.js')` 可用，单式 3 ms、4.9 KB HTML |
| 字体怎么办 | KaTeX 的 CSS 用相对路径引 `fonts/*.woff2`；只发 woff2 共 20 个文件 296 KB（CSS 里 woff2 排第一，浏览器不会再去要 woff/ttf） | `du` 实测 |
| CSS 怎么进页面 | 客户端已有注入 `<style>` 的能力（现有面板就这么干），把 KaTeX CSS 取回来用同一通道插入 | 现有 `styles` 注入路径 |
| 会不会撑大包 | vendor 合计约 592 KB（272 KB JS + 24 KB CSS + 296 KB 字体），压缩包约 +230 KB | `npm pack` 实测 |

**为什么不把 LaTeX 预渲染成固定 HTML**：那样每加一个模型都要跑一次生成脚本、仓库里存两份数学（LaTeX 与 HTML）。Host 侧现算只多 3 ms，且「新增模型只写描述数据」这条才真的成立。

## 4. 架构

```
src/panel/model-views/
  protocol.js    描述协议：校验 + 归一化（纯函数，零 IO）
  math.js        KaTeX 包装：懒加载 UMD、参数上色、按 LaTeX 串缓存
  gr4j.js        GR4J 的描述数据（公式 + 拓扑）
  xaj.js         XAJ 的描述数据（验证通用性的第二个模型）
  index.js       注册表：list() / get(id)

src/panel/routes.js   GET /hydrosystem/api/model-view?id=  ；GET /hydrosystem/api/katex/css
client.js             通用渲染器（不含任何模型专属数据）
```

**关键取舍：描述数据放 Host，不放客户端。** 客户端只认协议、不认模型 —— 新增模型完全不改 `client.js`，这既满足「新增模型只加数据」，也避免往 client.js 里塞十几份模型数据。

## 5. 描述协议（`model-view/v1`）

```js
{
  schemaVersion: 1,
  id: 'gr4j',
  title: 'GR4J',
  source: 'hydromodel/models/gr4j.py',      // 依据，仅供人看
  params: [                                  // 可率定参数（强调色的唯一来源）
    { id: 'x1', name: '产流水箱容量', unit: 'mm', range: [100, 1200] },
  ],
  steps: [                                   // 顺序 = 源码计算顺序
    {
      id: 'net',
      title: '净雨 / 净蒸散',
      purpose: '先把降水与蒸散相抵，得到这天真正能产流的部分',
      inputs: ['P', 'E'],
      outputs: ['Pn', 'En'],
      latex: ['P_{n} = \\max(P - E,\\ 0)', 'E_{n} = \\max(E - P,\\ 0)'],
      note: '源码按 diff = P - E 的正负分支，不是两次独立取最大。',
      nodes: ['net'],                        // 与图示的联动：这一步对应图上哪些模块
      params: [],                            // 这一步用到的可率定参数
    },
  ],
  diagram: {
    nodes: [
      { id, kind, label, sub?, params?: ['x1'], step?: 'net',
        layer, col?, level?, ratio? }
    ],
    edges: [
      { from, to, label?, kind?: 'flow'|'split'|'join'|'exchange', side?: 'left'|'right' }
    ],
  },
}
```

### 5.1 图元（`kind`）

| kind | 画法 | 用途 |
| --- | --- | --- |
| `input` | 圆 + 短标签 | 降水、蒸散这类外部输入 |
| `output` | 圆 + 粗边 | 出口径流 |
| `tank` | 圆角矩形容器 + 内部水位填充 + 水面线 + 容量标注 | 蓄水库（产流水箱、汇流水箱） |
| `tank-multi` | 2–3 个叠放的子水箱 | 分层土壤（XAJ 三层） |
| `uh` | 小方框 + 内部响应曲线（面积归一） | 单位线 |
| `func` | 方框 + 函数符号（`max` / `tanh` / `clip`） | 非线性环节 |
| `split` | 分支节点 + 比例标签 | 分流 |
| `join` | 汇聚节点 | 汇流 |
| `exchange` | 虚线圆 + 双向箭头 | 地下水交换 |

`level`（0–1）只影响水箱水位的**画法**，不参与任何计算，仅用于表达「这是个有蓄水量的箱子」。

### 5.2 布局意图

默认**自动分层**：按 `layer` 从上到下排，同一层按 `col` 从左到右（缺省按出现顺序）。连线默认正交折线 + 箭头；`side` 指定走左侧还是右侧绕行。所有坐标由布局函数算出，SVG 不写死坐标 —— 这是「不针对 GR4J 硬编码」的关键。

## 6. 交互

- 分段控件：浅灰圆角轨道 + 白色滑块，滑块用 `transform` 过渡（`cubic-bezier(.2,.8,.2,1)`，180 ms），选中项文字加深。
- 公式视图：步骤卡按顺序排列，卡头是「序号 + 标题 + 这一步的输入 → 输出」，正文是公式，卡尾是一句话说明与本步用到的参数（强调色小标签）。
- 图示视图：点模块 → 该模块高亮，图下方出现「作用 / 参数 / 公式」三行；再点一次收起。点公式步骤卡头 → 图上对应模块同时高亮（`steps[].nodes`）。
- 两个视图共享同一份 `steps`，因此公式的强调色、参数、说明只有一处来源。

## 7. 渲染与失败路径

- Host 渲染公式失败（LaTeX 写错）：该行降级为等宽文本原文，并带一条 warning，不整页崩。
- KaTeX 未随包就位：`math.js` 返回 `{ok:false}`，Host 照常返回步骤数据但 `html` 为空，客户端降级为「原文 + 上下标」的旧排版。
- 客户端拿不到 `/model-view`：退回现有的模块方框链（`MODEL_FLOWS` 之前那套），不白屏。

## 8. 验收（TC-19-*）

1. 协议校验：缺 `id`/`steps` 空/`latex` 非数组/`edges` 指向不存在的节点 → 明确报错；未知 `kind` → 归一化成 `func` 并记 warning。
2. 布局：同一份描述连续跑两次坐标完全一致；节点不重叠；所有节点在画布内。
3. GR4J：6 步、覆盖 P/E/Pn/En/Ps/Es/S/Perc/Pr/UH1/UH2/q9/q1/F/R'/Qr/Qd/Q；每个 `x1..x4` 至少出现在一个公式里；每个 `steps[].nodes` 指向真实节点。
4. XAJ：能通过同一个协议校验并渲染，不改任何渲染代码（只加数据）。
5. 公式落地：`latex` 经 KaTeX 渲染后非空且含 `katex` 类；参数被包成强调色。
6. 联动：点步骤 → 图上节点高亮；点节点 → 出现作用/参数/公式。
7. 失败路径：坏 LaTeX 不崩、KaTeX 缺失降级、接口 404 退回旧视图。

## 9. 开放问题

- Q1 公式要不要「一步一屏」的分页？——先不做，纵向滚动即可。
- Q2 图上要不要显示流量数值？——不做，示意图不承载数值。
- Q3 参数强调色是否也用于图上标签？——是，图上参数用同一个强调色，保证「同一个参数在公式和图上长得一样」。

## 10. 审阅裁决与落实

独立审阅结论：**有条件通过**（骨架「Host 渲染 KaTeX + 协议描述数据 + 客户端只认协议」获认可）。7 条 P0 的落实去向：

| P0 | 问题 | 落实 |
| --- | --- | --- |
| 1 | `type:module` 仓库里 UMD 的 `katex.min.js` 被当 ESM，`require` 得到空对象 | 改名 `vendor/katex/katex.min.cjs`，只留这一份；TC-19-01 断言能渲染出 `class="katex"` |
| 2 | 注入 CSS 文本后 `url(fonts/…)` 会 404 | 走同源静态路由：`GET /hydrosystem/api/katex.css`（把 `url(fonts/` 改写成绝对路径）+ `prefix /hydrosystem/api/katex/fonts/`（白名单文件名，字体长缓存） |
| 3 | 详情列在 460–560px 侧栏下只有 129–167px，机理图必然被压死 | 结构示意从详情卡里搬出来，在 `.hyd-pane` 之后**单独占满正文宽**；画布宽度 `clamp(360, 520)`；SVG 显式给 `width/height`；容器 `overflow-x:auto`。实测 520px 侧栏：`hyd-view 413 → svg 462×626`，无横滚、无越界 |
| 4 | KaTeX 是 inline-block，不会自动断行 | 一行一条 `displayMode` 公式，行内 `overflow-x:auto`；字号降到 11.5px；实测 19 行 `scrollWidth == clientWidth` |
| 5 | `\textcolor{var(--x)}` 解析失败、写死 hex 在深色主题会瞎 | 参数改用 `\htmlClass{hyd-param}{…}`（`trust` 只放行这一个命令），颜色交给客户端 CSS 变量 `--hyd-brand` |
| 6 | 客户端 `MODEL_SHAPES/MODEL_FLOWS/MODEL_FORMULAS` 是第二份真相（旧 XAJ 参数名已错） | 主路径只认宿主下发的协议数据；旧结构**仅作离线兜底**。待 XAJ 描述数据补齐后删除兜底公式（记在 §11） |
| 7 | 参数范围抄进描述数据会与 `describe` 漂移 | `params[]` 只留 `{name,label,unit}`；范围唯一来源是运行时 `describe`；TC-19-11 断言没有 min/max |

P1 采纳：`prefers-reduced-motion` 关滑块动画、LaTeX 必须纯 ASCII（TC-19-06）、布局自带 `state/delay` 图元与自环边（P0-8 一并做）、`edges[].params` 把分流比例标在路径上。

未采纳：正交避障路由（图上节点少，直接折线更清楚）、砍字体子集（20 个 woff2 共 296K，按需加载，不值得为此引入构建步骤）。

## 11. 后续

- XAJ 描述数据（`model-views/xaj.js`）：15 参数、计算顺序按 `xaj.py` 行号标注，验证「只加数据不改 UI」。
- 兜底公式删除：XAJ 就位后，客户端 `MODEL_FORMULAS` 退化为「暂无分步公式」提示，彻底去掉第二份真相。

## 12. 搁置与恢复条件

2026-12-07：模型页接入本方案的公式页与机理图后，在真实侧栏里出现「排版撑乱 / 页面打不开」，
先回退到 `ModelShape` 的文字版双视图（`MODEL_SHAPES` / `MODEL_FORMULAS` / `MODEL_FLOWS`），
本方案的产物全部保留、不删：

- `vendor/katex/`（`katex.min.cjs` + woff2 字体）、`src/panel/model-views/{protocol,math,gr4j,index}.js`；
- 路由 `GET /model-view`、`GET /katex.css`、`GET /katex/fonts/*`（仍在，但界面不调用）；
- 客户端组件 `ModelViewPanel` / `FormulaPage` / `ModelDiagram` / `SegControl` / `useModelView`（已 `__test` 导出）。

恢复条件（满足其一再接线，且必须先解决排版）：

1. 面板能给出 ≥360px 的连续宽度（例如提供「放大/全屏查看」或独立窗口），而不是挤在右卡里；
2. 或者先做「点开弹层看示意」的交互，弹层宽度可控，不再受黄金分割两栏约束。

接线动作：在 `ModelShape` 里恢复 `useElementWidth` + `useModelView(...)` 与 `remote.status === 'ready'` 分支，
并保留取数失败时的可见提示（`modelViewFailed`）。相关测试 `TC-17-36/37/38` 需同步改回。
