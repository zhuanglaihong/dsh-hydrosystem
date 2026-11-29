# 01b — 桥接执行：子进程调用、超时、取消与清理

> 状态：approved
> 阶段：P2
> 依赖：01-envelope · errors
> 对应实现：`src/bridge/invoke.js`

## 1. 背景与范围

信封（01）只定义"说什么"，本 spec 定义"怎么说"：起进程、传参、限时、取消、清理。

范围：一次 Python 脚本调用的完整生命周期。不含脚本内容、不含产物落盘策略（P3 的 artifact-store 负责）。

## 2. 接口契约

```js
export async function invokePython(options)
```

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `python` | string | ✅ | 解释器绝对路径（插件 venv 内的） |
| `script` | string | ✅ | 脚本绝对路径 |
| `operation` | string | ✅ | 操作名，写入信封 |
| `params` | object | ✅ | 工具参数 |
| `artifactDir` | string | ✅ | 产物目录绝对路径（由 artifact-store 分配） |
| `timeoutMs` | number | — | 默认 60000 |
| `signal` | AbortSignal | — | 取消 |
| `io` | object | ✅ | **`{ fs: { mkdtemp, writeFile, rm, … }, run, now, logger }`** —— 文件系统操作一律在 `io.fs.*` 下（与 env/artifacts 层一致） |

`io.run(argv, { timeoutMs, signal })` → `{ code: number|null, stdout: string, stderr: string, timedOut?: boolean, aborted?: boolean }`

返回：`parseEnvelope` 的成功形状 `{ ok:true, data, artifacts, warnings }`；失败一律**抛** `HydroToolError`。

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | 每次调用创建独立临时目录 `<tmp>/dsh-hydro-<8hex>`，请求写入其中 `request.json` |
| R2 | argv 恒为 `[script, requestPath]`（解释器由 `run` 的实现注入，见 R7） |
| R3 | 临时目录在 `finally` 中删除，**无论成功/失败/取消** |
| R4 | 清理失败只记 warn，**不影响**返回值或已抛出的错误 |
| R5 | `timedOut` → 抛 `TIMEOUT`（retryable=true），details 含 `operation` 与 `timeoutMs` |
| R6 | `aborted`（或 signal.aborted） → 抛 `INTERNAL`（retryable=true），message 标明"已取消" |
| R7 | `run` 收到的 argv 首元素是 `python`，次元素是 `script`，第三是请求文件路径 |
| R8 | 非零退出/解析失败 → 由 `parseEnvelope` 判定，`invoke` 只负责把 `ok:false` 转成抛错 |
| R9 | 抛错时保留信封的 `details` 与 `retryable`，不吞字段 |

## 4. 错误

| 条件 | code | retryable |
|---|---|---|
| 超时 | `TIMEOUT` | true |
| 取消 | `INTERNAL` | true |
| 脚本返回失败信封 | 透传信封 code | 透传 retryable |
| 脚本崩溃且无可解析输出 | `INTERNAL` | false |
| 临时目录创建失败 | `INTERNAL` | false |

## 5. 配置项

`timeoutMs` 由调用方（工具层）按操作类型给定；本层默认 60000。

## 6. 验收用例

`test/unit/invoke.test.mjs`，全部注入假 io（不真起进程）。

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-01b-01 | 假 run 返回合法成功信封 | `invokePython(...)` | 返回 `ok:true`；`run` 调用 1 次 |
| TC-01b-02 | 同上 | 检查 run 的 argv | `argv[0]===python`、`argv[1]===script`、`argv[2]` 以 `request.json` 结尾 |
| TC-01b-03 | 同上 | 检查写入的请求内容 | `params` 中不含 `reuse`/`force`/`signal`/`dryRun` |
| TC-01b-04 | 假 run 返回 `{code:2, stderr:'bad'}` | 调用 | 抛 `HydroToolError`，code=`INVALID_INPUT` |
| TC-01b-05 | 假 run 返回 `{timedOut:true}` | 调用 | 抛 `TIMEOUT`，retryable=true，details.timeoutMs 存在 |
| TC-01b-06 | 假 run 返回 `{aborted:true}` 且 signal 已 abort | 调用 | 抛 `INTERNAL`，message 含"取消" |
| TC-01b-07 | 假 run 成功但 `rm` 抛错 | 调用 | 仍返回 `ok:true`；logger.warn 被调用 |
| TC-01b-08 | 假 run 抛异常（进程无法启动） | 调用 | 抛 `HydroToolError`，code=`INTERNAL`，且临时目录已清理 |
| TC-01b-09 | 任意失败场景 | 检查 io | `rm` 恰好被调用 1 次（临时目录） |

## 6b. 契约形状事故（已修复，保留记录）

初版实现按**扁平** `io.writeFile` / `io.rm` 调用，而生产 `createNodeIo()` 返回**嵌套** `io.fs.*`。
两侧的单元测试各自造假 io，形状不一致被完全掩盖 → 真实调用 `TypeError: io.writeFile is not a function`。

修复：统一为 `io.fs.*`，并新增 `test/integration/invoke-real-io.test.mjs`
**不造假 io**（真实文件系统 + 真实子进程）守护该契约。

## 7. 未决问题

- Q1：是否需要支持长任务转后台 job？当前同步；若 P4 实测 `ensure` 或大图渲染超时再评估。