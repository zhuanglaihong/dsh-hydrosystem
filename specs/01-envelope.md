# 01 — JS ↔ Python 信封协议

> 状态：approved
> 阶段：P2
> 依赖：无（最底层契约）
> 对应实现：`src/bridge/envelope.js`

## 1. 背景与范围

插件用子进程调用 Python 脚本。JS 与 Python 之间只有一个约定：**信封**。它必须稳定、可手工调试、可被第三方脚本复用。

范围：请求构造、响应解析、错误归一。**不含**进程启动、超时、取消（属 `bridge/invoke`，另立 spec）。

## 2. 接口契约

```js
export const ENVELOPE_SCHEMA_VERSION = 1

/**
 * 构造请求对象（由 invoke 写入临时文件，路径经 argv 传给脚本）。
 * @param {string} operation   操作名，如 'plot'
 * @param {object} params      工具参数（已剔除控制字段）
 * @param {string} artifactDir 本次调用的临时产物目录（绝对路径）
 * @returns {{schemaVersion: number, operation: string, params: object, artifactDir: string}}
 */
export function buildEnvelope(operation, params, artifactDir)

/**
 * 解析脚本输出。
 * @param {string} stdout  子进程 stdout（可能含多余文本）
 * @param {string} stderr  子进程 stderr（仅用于诊断）
 * @param {number|null} exitCode
 * @returns {{ok: true, data: object, artifacts: Array<object>, warnings: string[]}
 *          | {ok: false, error: {code: string, message: string, retryable: boolean, details: object}}}
 */
export function parseEnvelope(stdout, stderr, exitCode)
```

## 3. 行为规则

### 3.1 请求侧

| 规则 | 说明 |
|---|---|
| R1 | `params` 中的 `reuse` / `force` / `signal` 等**控制字段必须被剔除**，不进入 Python |
| R2 | `artifactDir` 为绝对路径，由 JS 侧决定；Python 不得自行选择位置 |
| R3 | 请求以 UTF-8 JSON 写入临时文件，**不通过 stdin**（避免与 python 缓冲/编码问题纠缠） |
| R4 | 路径统一用 `/`；Windows 下同样写 `/`，由 Python 侧归一 |

### 3.2 响应侧（Python 必须遵守）

| 规则 | 说明 |
|---|---|
| R5 | **stdout 只输出一行 JSON**，即信封；不允许 print 调试 |
| R6 | 一切诊断、警告、第三方库日志走 **stderr** |
| R7 | 成功信封：`{ok:true, data:{}, artifacts:[], warnings:[]}`；`data`/`artifacts`/`warnings` 缺省按空处理 |
| R8 | 失败信封：`{ok:false, error:{code,message,retryable,details}}` |
| R9 | 退出码：`0` 成功；`2` 输入/参数错误；`1` 执行失败 |

### 3.3 解析侧容错（parseEnvelope 的职责）

| 场景 | 期望行为 |
|---|---|
| stdout 为空 + exitCode=2 | 返回 `ok:false`，code=`INVALID_INPUT`，message 含 stderr 末尾片段 |
| stdout 多行（第三方库污染） | **取最后一行可解析 JSON**；其余视为诊断 |
| stdout 是 JSON 但缺 `ok` 字段 | 视为 `INTERNAL`，details 记录 `rawKeys` |
| exitCode≠0 但信封 `ok:true` | **以 exitCode 为准**判失败，code=`INTERNAL`，details 记录不一致 |
| exitCode=0 但信封 `ok:false` | 以信封为准，返回该错误 |
| 无法解析任何 JSON | `INTERNAL`，message 含退出码与 stderr 末 500 字符 |
| JSON 可解析但 `schemaVersion` 更大 | 仍按 `ok` 处理，附加 `warnings: ['信封版本较新']` |

## 4. 错误码（bridge 层枚举）

`ENV_NOT_READY` · `INVALID_INPUT` · `DATA_PARSING_FAILED` · `UNIT_MISMATCH` · `UPSTREAM_ERROR` · `TIMEOUT` · `INTERNAL`

未知 code 一律归一为 `UPSTREAM_ERROR`，原始 code 放入 `details.upstreamCode`。

## 5. 配置项

无（纯协议层）。

## 6. 验收用例

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-01-01 | — | `buildEnvelope('plot', {a:1, reuse:true, force:false}, '/tmp/x')` | 返回 `schemaVersion:1`、`operation:'plot'`、`params` 只剩 `{a:1}`、`artifactDir:'/tmp/x'` |
| TC-01-02 | — | `buildEnvelope('x', {}, '')` | 抛错：artifactDir 必须为非空绝对路径 |
| TC-01-03 | — | `parseEnvelope('{"ok":true,"data":{"n":1}}', '', 0)` | `ok:true`，`data.n===1`，`artifacts`/`warnings` 为 `[]` |
| TC-01-04 | — | stdout 含两行（首行 `noise`，次行合法信封）+ exit 0 | `ok:true`（取最后一行） |
| TC-01-05 | — | `parseEnvelope('', 'boom', 2)` | `ok:false`，`code='INVALID_INPUT'`，message 含 `boom` |
| TC-01-06 | — | 信封 `ok:true` 但 exit 1 | `ok:false`，`code='INTERNAL'`，details 标明不一致 |
| TC-01-07 | — | `parseEnvelope('', '', 0)` | `ok:false`，`code='INTERNAL'`，message 含"空输出" |
| TC-01-08 | — | `{ok:false,error:{code:'WEIRD',message:'x'}}` | `ok:false`，`code='UPSTREAM_ERROR'`，`details.upstreamCode='WEIRD'` |
| TC-01-09 | — | `{ok:true,schemaVersion:99}` | `ok:true` 且 `warnings` 含版本提示 |

## 7. 未决问题

- Q1：是否允许 Python 侧在信封里回传 `data` 超大（>1MB）？当前约定：大数据一律落盘进 `artifactDir`，信封只放摘要。P3 写 artifact spec 时确认体积阈值。