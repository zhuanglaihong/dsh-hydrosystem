// @ts-check
/**
 * GR4J 的可视化描述数据。
 *
 * **公式全部逐行对照 `hydromodel/models/gr4j.py` 抄写**，不是照教科书画的；
 * 与教科书不同的地方（比如单位线的 S 曲线形式、4/9 这个常数）在 `note` 里点明。
 *
 * 这里只写「模型是什么」，不写任何界面代码。
 */

import { defineModelView } from './protocol.js';

export const GR4J_VIEW = defineModelView({
  model: 'gr4j',
  title: 'GR4J',
  summary: '四个参数的日尺度概念性模型：一个产流水箱、两条单位线、一个汇流水箱。',

  params: [
    // 只留名字与单位：范围（min/max）的唯一来源是运行时 describe，
    // 这里再抄一份就会在参数范围调整后悄悄对不上。
    { name: 'x1', label: '产流水箱容量', unit: 'mm' },
    { name: 'x2', label: '地下水交换系数', unit: 'mm/d' },
    { name: 'x3', label: '汇流水箱容量', unit: 'mm' },
    { name: 'x4', label: '单位线时基', unit: 'd' },
  ],

  steps: [
    {
      id: 'net',
      title: '净雨与净蒸散',
      purpose: '先把降水和潜在蒸散合成一个净输入，决定这一步是「进水」还是「出水」。',
      inputs: ['P 降水', 'E 潜在蒸散'],
      outputs: ['Pn 净雨', 'En 净蒸散'],
      latex: ['\\Delta = P - E', 'P_n = \\max\\left(\\Delta,\\ 0\\right)', 'E_n = \\max\\left(-\\Delta,\\ 0\\right)'],
      note: '同一个时段只可能有一个方向：要么产流，要么蒸散。',
      nodes: ['net'],
    },
    {
      id: 'production',
      title: '产流水箱 S',
      purpose: '净雨先补进产流水箱，箱里满出来的部分才形成径流；同时按箱内水位蒸发。',
      inputs: ['Pn 净雨', 'En 净蒸散', 'S 上一时段蓄量'],
      outputs: ['Ps 进入水箱的雨', 'Es 蒸发', "S' 更新后的蓄量"],
      latex: [
        'P_s = \\frac{x_1\\left(1-\\left(\\frac{S}{x_1}\\right)^{2}\\right)\\tanh\\left(\\frac{P_n}{x_1}\\right)}{1+\\frac{S}{x_1}\\tanh\\left(\\frac{P_n}{x_1}\\right)}',
        'E_s = \\frac{S\\left(2-\\frac{S}{x_1}\\right)\\tanh\\left(\\frac{E_n}{x_1}\\right)}{1+\\left(1-\\frac{S}{x_1}\\right)\\tanh\\left(\\frac{E_n}{x_1}\\right)}',
        "S' = \\mathrm{clip}\\left(S - E_s + P_s,\\ 0,\\ x_1\\right)",
      ],
      note: '水位越高越容易产流：S 接近 x1 时 Ps 趋近 Pn。',
      params: ['x1'],
      nodes: ['s'],
    },
    {
      id: 'percolation',
      title: '渗漏 Perc',
      purpose: '从箱底按固定比例渗漏，构成慢速的地下水补给。',
      inputs: ["S' 更新后的蓄量"],
      outputs: ['Perc 渗漏量'],
      latex: [
        "r = \\tfrac{4}{9}\\,\\frac{S'}{x_1}",
        "P_{erc} = S'\\left(1-\\left(1+r^{4}\\right)^{-1/4}\\right)",
      ],
      note: '式中的 4/9 是 GR4J 的固定常数，不是待率定参数。',
      params: ['x1'],
      nodes: ['s'],
    },
    {
      id: 'routing-input',
      title: '总产流 Pr',
      purpose: '直接径流 Pn−Ps 与渗漏 Perc 合成总产流，再交给两条单位线分配。',
      inputs: ['Pn 净雨', 'Ps 进入水箱的雨', 'Perc 渗漏量'],
      outputs: ['Pr 总产流'],
      latex: ['P_r = P_{erc} + \\left(P_n - P_s\\right)'],
      note: 'Pr 的 90% 进入汇流水箱，10% 作为快速分量直接出流。',
      params: ['x1'],
      nodes: ['pr'],
    },
    {
      id: 'uh',
      title: '单位线 UH1 / UH2',
      purpose: '把一场雨摊到若干天：UH1 的时基是 x4 天，UH2 是 2·x4 天而且更陡。',
      inputs: ['Pr 总产流', 'x4 时基'],
      outputs: ['q9 慢速分量', 'q1 快速分量'],
      latex: [
        'SC_1(t)=\\left(\\frac{t}{x_4}\\right)^{2.5},\\quad t<x_4;\\qquad SC_1(t)=1\\ \\text{otherwise}',
        'UH_1(i)=SC_1(i)-SC_1(i-1)',
        'SC_2(t)=\\tfrac{1}{2}\\left(\\frac{t}{x_4}\\right)^{2.5},\\quad t<x_4',
        'SC_2(t)=1-\\tfrac{1}{2}\\left(2-\\frac{t}{x_4}\\right)^{2.5},\\quad x_4\\le t<2x_4',
        'q_9=\\sum_i UH_1(i)\\,P_r(i),\\qquad q_1=\\sum_i UH_2(i)\\,P_r(i)',
      ],
      note: '两条单位线由同一条 S 曲线的差分得到，所以 UH2 的时基恰好是 UH1 的两倍。',
      params: ['x4'],
      nodes: ['uh1', 'uh2'],
    },
    {
      id: 'exchange',
      title: '地下水交换 F',
      purpose: '汇流水箱与模型外部交换水量，箱内水位越高交换越强。',
      inputs: ['R 汇流蓄量', 'x2 交换系数'],
      outputs: ['F 交换量（正为损失）'],
      latex: ['F = x_2\\left(\\frac{R}{x_3}\\right)^{3.5}'],
      note: 'x2 为负值时是外部补给，为正值时是本流域损失。',
      params: ['x2', 'x3'],
      nodes: ['f'],
    },
    {
      id: 'routing',
      title: '汇流与出口',
      purpose: '汇流水箱按非线性出流关系放水，再与快速分量相加得到总径流。',
      inputs: ['q9 慢速分量', 'q1 快速分量', 'F 交换量', 'R 汇流蓄量'],
      outputs: ['Q 径流'],
      latex: [
        "R' = \\max\\left(R + q_9 + F,\\ 0\\right)",
        "Q_r = R'\\left(1-\\left(1+\\left(\\frac{R'}{x_3}\\right)^{4}\\right)^{-1/4}\\right)",
        'Q_d = \\max\\left(q_1 + F,\\ 0\\right)',
        'Q = Q_r + Q_d',
      ],
      note: 'Qd 里同样含 F：交换项同时影响慢速与快速两个分量。',
      params: ['x3'],
      nodes: ['r', 'q'],
    },
  ],

  diagram: {
    nodes: [
      { id: 'p', kind: 'input', label: '降水 P', layer: 0, col: 0, step: 'net' },
      { id: 'e', kind: 'input', label: '蒸散 E', layer: 0, col: 1, step: 'net' },

      { id: 'net', kind: 'func', label: '净输入', sub: 'Pn / En', layer: 1, col: 0, step: 'net' },

      { id: 's', kind: 'tank', label: '产流水箱 S', sub: '容量 x1', layer: 2, col: 0, params: ['x1'], step: 'production' },

      { id: 'pr', kind: 'join', label: '总产流 Pr', layer: 3, col: 0, step: 'routing-input' },

      { id: 'uh1', kind: 'uh', label: 'UH1', sub: '90% · x4 天', layer: 4, col: 0, params: ['x4'], step: 'uh' },
      { id: 'uh2', kind: 'uh', label: 'UH2', sub: '10% · 2·x4 天', layer: 4, col: 1, params: ['x4'], step: 'uh' },

      { id: 'r', kind: 'tank', label: '汇流水箱 R', sub: '容量 x3', layer: 5, col: 0, params: ['x3'], step: 'routing' },
      { id: 'f', kind: 'exchange', label: '交换 F', sub: 'x2 · 由 R 算', layer: 5, col: 1, params: ['x2'], step: 'exchange' },

      { id: 'q', kind: 'output', label: '径流 Q', sub: 'Qr + Qd', layer: 6, col: 0, step: 'routing' },
    ],
    edges: [
      { from: 'p', to: 'net', label: 'P', kind: 'flow' },
      { from: 'e', to: 'net', label: 'E', kind: 'flow' },
      { from: 'net', to: 's', label: 'Ps', kind: 'flow' },
      // Pn−Ps 绕过产流水箱直接进总产流：走右侧旁路
      { from: 'net', to: 'pr', label: 'Pn−Ps', kind: 'flow', side: 'right' },
      { from: 's', to: 'pr', label: 'Perc', kind: 'flow' },
      { from: 'pr', to: 'uh1', label: '90%', kind: 'split' },
      { from: 'pr', to: 'uh2', label: '10%', kind: 'split' },
      { from: 'uh1', to: 'r', label: 'q9', kind: 'flow' },
      { from: 'r', to: 'f', label: 'F', kind: 'exchange' },
      { from: 'r', to: 'q', label: 'Qr', kind: 'flow' },
      { from: 'uh2', to: 'q', label: 'q1+F', kind: 'flow', side: 'right' },
    ],
  },
});