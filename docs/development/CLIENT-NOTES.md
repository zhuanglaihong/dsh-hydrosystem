# `src/client/` — 预留：专属 UI（P7）

**当前阶段不实现**。本目录只有这份说明，没有任何客户端代码；P1 阶段
`package.json` 的 `exports` 里**没有** `./client`，`dsh.client` 字段也**不存在**，
因此 DSH 不会尝试加载任何客户端 bundle。

## 未来放什么

P7 阶段在此实现插件专属 UI（纯客户端，与 Host 代码分离）：

- **设置页**：环境状态（`ready`、解释器来源与版本、`missing: ["cartopy"]`）、
  一键 `ensure` 的进度与失败 hints、镜像开关、保留期配置
- **产物浏览**：按 `dataset` / `basin` / `class` 浏览全局产物库，
  预览 plot 图、查看 diagnose 指标、打开产物目录
- **主题一致 + 可卸载**：只用 DSH 提供的主题 token；卸载后无 DOM/监听器残留

## 接入方式

两处改动，且**都不动 Host 代码**（PLAN §3.4「加 UI」）：

1. `package.json` 的 `exports` 增加客户端入口：

   ```json
   "exports": {
     ".": "./src/index.js",
     "./client": "./src/client/index.js",
     "./locale/*.json": "./locale/*.json",
     "./icon": "./icon.svg",
     "./package.json": "./package.json"
   }
   ```

2. `package.json` 增加 `dsh.client` 字段指向该入口：

   ```json
   "dsh": {
     "bundle": { "patch": "./cordis.patch.yml" },
     "engines": { "dsh": ">=0.2.2-rc.1 <0.3.0-0" },
     "client": { "entry": "./client" }
   }
   ```

`files` 已包含 `src`，因此客户端产物随包发布，无需再改打包清单。

## 约束

- 客户端代码必须在 `src/client/` 内自包含，**不得 import Host 侧模块**
  （`src/bridge/`、`src/artifacts/`、`src/env/` 都不能出现在客户端依赖图里）；
  需要数据时通过工具调用或插件自有 RPC 获取。
- 不要引入运行时 npm 依赖：P7 之前一律保持零依赖，保证可安装、可打包、可语法检查。