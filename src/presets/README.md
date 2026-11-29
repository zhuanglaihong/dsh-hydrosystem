# `src/presets/` — 预留：水文专家 preset（P6）

**当前阶段不实现**。本目录只有这份说明，没有任何可执行代码；P1–P5 的发布产物里
它不含 JS 文件，也不会被 `src/index.js` 引用。

## 未来放什么

P6 阶段在此新增 `hydro-expert.js`，导出 DSH agent preset 定义：

- **persona**：水文/水资源领域的工作方式约定（先 `hydro_inspect` 看数据、指标与图分开、
  单位不确定先 `hydro_convert` 等）
- **skill**：水文分析的操作性知识（NSE/KGE 的适用边界、缺测处理、`plot_ts` 的 NaN 陷阱）
- **工具子集**：只暴露 `hydro_workspace` / `hydro_inspect` / `hydro_diagnose` /
  `hydro_plot` / `hydro_convert`，不引入通用 shell 能力

计划文件：`src/presets/hydro-expert.js`（与 `src/client/` 一样，是**新增目录**而非重构，
PLAN §3.4「加 preset」一行：新建 `src/presets/`，不动全部工具代码）。

## 接入方式

在仓库根的 `cordis.patch.yml` 里**新增一行** `@deepseek-ai/dsh-agent-preset` 的 insert，
指向本目录导出的 preset 文件即可；插件主体（`invoice`/`diagnose`/`plot` 等 Host 代码）
与 `package.json` 的 `exports/files` 都**不需要改动**（`files` 已包含 `src`）。

示意（P6 实际落地时以当时的 DSH preset 方言为准）：

```yaml
- insert:
    - id: hydrosystem
      name: 'dsh-hydrosystem'
      config: { … }          # 现有行，保持不变
    - id: hydrosystem-preset
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        presets:
          - id: hydro-expert
            source: 'dsh-hydrosystem/src/presets/hydro-expert.js'
```

## 约束

- 不要在本目录放 `package.json` 或任何运行时依赖：P1 阶段禁止运行时依赖，
  否则本地无法做纯语法/加载检查（PLAN 硬性规则）。
- preset 里不得重复实现工具逻辑，只做「选择工具子集 + 写人设与提示」。