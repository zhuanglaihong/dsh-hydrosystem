# 04 — 环境：解释器定位、venv 供给与能力探测

> 状态：approved
> 阶段：P2
> 依赖：02-config
> 对应实现：`src/env/locate.js` · `src/env/provision.js` · `src/env/runtime-state.js`

## 1. 背景与范围

上游 `hydroutils` 及其依赖（matplotlib / cartopy / scipy / xarray …）体量大、平台相关，不能打进 npm 包。因此插件必须自建并自管一个 Python venv。

三条不可让渡的原则（来自 PLAN §2 D3 与社区实践）：

1. **绝不向 DSH 自带运行时安装任何包**——它是"应用所有"，升级会被整体替换（实测 `installPrimaryRuntime` 会删旧树）。
2. **绝不回退用系统 Python 执行工具**——环境缺失就报错，不静默降级（否则用户得到的是"莫名的 ModuleNotFoundError"而不是"请先准备环境"）。
3. **绝不覆盖已有 venv**——有则接管。

范围：解释器定位、venv 创建、依赖安装、能力探测、状态持久化、并发与取消。不含 Python 脚本内容。

## 2. 接口契约

三个模块均**注入 I/O**，以便零依赖单测：

```js
// locate.js
export async function discoverBundledRuntimes({ config, io })
  // 只读：枚举 $DSH_HOME/dsh-runtimes/*/runtime.json，返回 {version, pythonPath, dir} 列表
export function candidateInterpreters({ config, io, bundled })
  // 同步纯排序：把 [config.pythonPath?, ...bundled 按版本降序/目录名, system] 排成候选
export async function locateBasePython({ config, io })
  // → { python, version, source, candidates?, warnings? }

// provision.js
export async function ensureEnvironment({ config, io, signal, force })
  // → { ready, busy?, python, base, packages, capabilities, hints, changed, elapsedMs, warnings? }
export async function probeCapabilities({ python, io })
  // → { plotKinds, missing, chineseFont, packages, warnings?, unknown? }
export function derivePlotKinds(missing)      // 纯函数：missing → plotKinds
export function venvPythonPath(venvDir, platform)

// runtime-state.js
export function isStateUsable(state, expected)              // 纯谓词
export async function readRuntimeState(stateRoot, io)
export async function writeRuntimeState(stateRoot, state, io)
export function fingerprintForState(input) / computeFingerprint(input)   // 纯函数
```

> 与初版规格的差异（实现后回写）：`candidateInterpreters` 被拆成
> `discoverBundledRuntimes`（异步只读枚举）+ `candidateInterpreters`（同步纯排序），
> 因为纯函数无法自行枚举目录却又要保持可测。语义与 §3.1 的优先级完全一致。

`io` 注入面（测试传假实现，生产传真实 fs/runner）：

```js
{
  fs: { exists, readFile, writeFile, mkdir, rm, rename, stat, openExclusive, readdir },
  run: (argv, opts) => Promise<{ code, stdout, stderr }>,   // 起子进程
  now: () => number,
  logger: { info, warn, debug },
}
```

## 3. 行为规则

### 3.1 解释器定位优先级

### 3.1.0 签名约束（实测踩坑，决定优先级的关键）

**macOS 上 DSH 自带的 Python 是 hardened runtime**（`codesign -dv` 显示 `flags=0x10000(runtime)`）。
macOS 对加固进程强制 library validation：**只能加载同一 Team ID 签名的动态库**。
pip 下载的第三方 wheel（numpy / matplotlib / cartopy …）是 adhoc 或他方签名，
因此在这些解释器下 `dlopen` 一律失败：

```
dlopen(... numpy/_core/_multiarray_umath...so): code signature ... not valid for use
in process: mapping process and mapped file (non-platform) have different Team IDs
```

实测对照：

| 基底解释器 | 签名标志 | 能否加载 pip wheel |
|---|---|---|
| DSH 自带（`~/.dsh/dsh-runtimes/*/dependencies/python/bin/python3`） | `0x10000(runtime)` | ❌ 拒绝 |
| uv 独立版（`~/.local/share/uv/python/*/bin/python3.12`） | `0x20002(adhoc)` | ✅ 正常 |
| 系统 `/usr/bin/python3` | Apple 签名 | 版本过低（3.9），不可用 |

**结论：darwin 上不得把 hardened runtime 解释器作为 venv 基底**，否则环境"安装成功"但所有 import 失败——这正是本 spec 初版遗漏、由真机验收暴露的问题。

### 3.1.1 解释器优先级（按平台分化）

| 顺序 | 来源 | 适用平台 | 校验 |
|---|---|---|---|
| 1 | `config.pythonPath` | 全部 | 绝对路径、存在、可执行、`-V` ≥ 3.10；**失败即抛错，不降级** |
| 2 | **候选池**：独立解释器 + DSH 自带（后者在 darwin 默认不入池） | 全部 | 版本 ≥ 3.10；取**实测版本最高者**，同版本按路径字典序 |
| 3 | 系统 `PATH` | 全部 | `python3`（win32 亦试 `python`）`-V` ≥ 3.10 |
| — | 全部失败 | — | `ENV_NOT_READY` + hints |

> **第 2 项是"同池择优"，不是严格 tier**：独立解释器与 DSH 自带共处一个候选池，
> 由 `-V` 实测版本决定胜负（linux 上 bundled 3.12 会胜过 standalone 3.11，
> 见 TC-04-18）。darwin 上 bundled 默认不进入池（hardened runtime），
> 除非 `allowBundledPythonOnDarwin: true`。

**独立解释器的扫描位置**（按顺序，取版本最高者）：

```
uv      : ~/.local/share/uv/python/*/bin/python3.*
pyenv   : ~/.pyenv/versions/*/bin/python3.*
conda   : ~/miniconda3/bin/python3  ~/anaconda3/bin/python3
brew    : /opt/homebrew/bin/python3.*  /usr/local/bin/python3.*
```

darwin 上的 hints 必须明确说明 "DSH 自带 Python 为 hardened runtime，无法加载 pip wheel，
已改用独立解释器"，避免用户误判。

多个候选命中时，**取 python 版本最高者**；同版本按路径字典序取第一个（稳定、可预期）。

多个 bundled runtime 命中时，**取 python 版本最高者**；同版本按 runtime 目录名字典序取第一个（稳定、可预期）。

> **实测修正（踩过的坑）**：`runtime.json` 里的 `"python"` 字段是**版本号字符串**
> （本机为 `"3.12.14"`），**不是解释器路径**。初版按"路径"理解导致 `locateBasePython`
> 在本机直接失败。解释器路径只能由固定相对路径推导。此结论已固化为回归用例。

解释器路径推导规则：

```
posix: <runtimeDir>/dependencies/python/bin/python3
win32: <runtimeDir>/dependencies/python/python.exe
```

### 3.1.2 副产物（均在 `stateRoot` 内，便于排障）

| 文件 | 时机 | 用途 |
|---|---|---|
| `logs/pip-<时间戳>.log` | pip 失败时 | §4 的"指向 logs"提示落地于此，含完整 pip stderr |
| `last-failure.json` | 任何 ensure 失败 | 记录阶段、分类、退出码、stderr 末段，供 `status` 展示 |
| `ensure.lock` | 安装期间 | 独占锁；首次加锁前若 `stateRoot` 不存在需先 `mkdir` 再重试一次（否则 `open('wx')` 报 ENOENT，首次安装必失败——已修） |

### 3.2 venv 供给流程

```
1. readRuntimeState(stateRoot)
   └─ isStateUsable(state) 且 **实测 import 通过** → ready（不创建、不安装、不加锁）
      实测方式：<venv python> -c <IMPORT_CHECK_SCRIPT>（单次子进程，超时 60s）
      脚本内容 = 依次 import **全部能力域入口**（IMPORT_CHECK_MODULES）：
         hydroutils / hydrodataset / hydrodatasource.reader.data_source / aqua_fetch
      每一项导入前向 stderr 打 marker `checking <module>`，失败时据此定位罪魁
      失败 → 视为不可用，warning 点名缺失项（”缺少 hydrodataset”），继续走重建流程
      （不直接报错，因为可能是可修复的）

> **P8 修订（rev3）**：旧实现只 `import hydroutils`。装了较早版本插件的用户
> venv 里没有数据层三包，快速路径仍判「就绪」，直到真的调用数据工具才失败——
> 这正是 P4 修过一次的假绿在数据层重演。现在快速路径必须覆盖全部能力域入口，
> 否则「环境就绪」这个结论是假的。
2. 取 ensure.lock
   └─ 锁存在且 fresh（mtime 距今 < installTimeoutMs）→ 返回 { ready:false, busy:true, hints }，不做任何写入
   └─ 锁存在但 stale → 删除后重试一次
3. locateBasePython
4. 创建到 <dataRoot>/venv.tmp-<8hex>          ← 先写临时目录
5. 分两步安装（**最小依赖策略**，config.slimEnvironment 默认 true）：
   5a. pip install --no-deps hydroutils==<version>
   5b. pip install <显式运行时依赖清单>：
       numpy pandas scipy matplotlib seaborn cartopy xarray pint pint-xarray
       hydroerr tzfpy pytz requests async-retriever
   为何不能直接 `pip install hydroutils`：上游把**文档工具声明成了运行时依赖**
   （mkdocs 全家桶、mkdocstrings、gitpython、numba、rich、tqdm），实测多装约 190 MB
   且运行时完全用不到。
   5c. 清理（config.slimEnvironment）：**递归**删除 site-packages 内任意层级的
       `tests/`、`test/`、`__pycache__/`，以及顶层 `pip/`、`pip-*.dist-info/`
       与 venv `bin/pip*`（装完不再需要；修复靠重建 venv）。
       安全护栏：只在 site-packages 之内操作，`realpath` 校验，不跟随跳出该目录的符号链接。
       依据：运行时不会 import 包内测试目录；清理后由 probe 与冒烟兜底。
       实测：387 MB → 212 MB（其中嵌套 tests 占 156 MB、61 个目录）
6. probeCapabilities(<tmp>/bin/python)（清理之后再探测，确保削掉的不是运行必需）
7. 校验通过 → 删除旧 venv（若存在且不可用）→ rename(tmp → venv)   ← 原子就位
8. writeRuntimeState（含 fingerprint）
9. 释放锁
   └─ 任一步失败：rm -rf tmp，保留旧 venv 不动，写 failure 记录到 state，返回分类错误
```

**为什么先写 tmp 再 rename**：同时满足"绝不覆盖已有 venv"与"取消/失败不留半成品"。

### 3.3 状态与指纹

`runtime.json`（位于 `stateRoot`）：

```json
{
  "schemaVersion": 1,
  "base": { "python": "…", "version": "3.12.14", "source": "bundled" },
  "venv": { "python": "…", "createdAt": "…" },
  "packages": { "hydroutils": "0.2.0", "matplotlib": "3.9.2", "cartopy": "0.23.0" },
  "capabilities": { "plotKinds": ["timeseries","scatter"], "missing": ["cartopy"], "chineseFont": false },
  "fingerprint": "sha256:…"
}
```

`fingerprint` = sha256(`base.version` + `hydroutilsVersion` + 排序后的 `packages` 键值 + 插件版本
+ `slim=<true|false>`) 前 16 字节 hex。

`slimEnvironment` **必须**纳入指纹：它改变环境内容（是否含文档工具、是否清理），
不纳入会出现"切换开关后仍复用旧环境"的状态撒谎。`autoProvision` **不**纳入：
它不改变环境内容，纳入只会让"关掉自动安装"触发一次分钟级重建。

**锁文件摘要必须纳入指纹（rev4，P9 修订）**：`lockDigest = sha256(LOCK_PACKAGES.join('\n')).slice(0,16)`。
理由是一个真实的假绿：写入侧与期望侧都从 `state.packages` 复算，锁文件新增一个包时
两侧都"一致"，于是老环境被复用——新工具一调就 `ModuleNotFoundError`，而 `status` 仍报
`ready:true`。锁文件就是环境的**唯一权威内容清单**，它变了就必须重建。
（第一次踩到是给 `hydro_qc` 加 `pywavelets==1.10.0`：`streamflow_cleaner.py:12` 顶层
`import pywt`，缺它整个 `StreamflowCleaner` 都 import 不了。）

**探测后二次清扫**：`probe` 会 import 各包、重新生成 `.pyc`（实测约 43 MB）。因此在探测成功后再扫一次
`__pycache__`，使**安装痕迹**停在 211 MB；首次实际调用后 Python 会重新生成字节码，稳态约 254 MB
（属解释器缓存机制，与包内容无关）。

`isStateUsable(state, expected)` 为**纯谓词**：schemaVersion 匹配、fingerprint 与期望一致、`venv.python` 存在（存在性由调用方先查），三者皆真才复用。

### 3.4 能力探测

用**一次** python 子进程完成，避免多次启动（matplotlib 导入约 1 秒）：

```python
# 输入：模块名列表；输出：单行 JSON
{"available": {"hydroutils":"0.2.0","matplotlib":"3.9.2",...},
 "missing": ["cartopy"], "chineseFont": true}
```

`plotKinds` 由 `missing` 推导：

| 缺什么 | 移除的 kind |
|---|---|
| `cartopy` | `map` |
| `matplotlib` | 全部 8 类（环境不可用） |
| 其他（seaborn/scipy/xarray/pint/HydroErr） | 对应 kind 见 08-plot spec；此处只报告 `missing` |

**探测失败不等于安装失败**：`probeCapabilities` 抛错时，`ensure` 仍视为成功但 `capabilities` 标记 `unknown`，并写 warning。

**但有一条硬否决（P2 真机验收补充）**：只要探测结果显示 `hydroutils` 在 `missing` 里
（无论是否同时 `unknown`），`ensure` **必须失败**，返回 `ENV_NOT_READY`，而不是 ready。

理由：这正是"安装成功但不可用"的假绿——venv 建好、pip 报告成功，但二进制扩展加载失败
（darwin hardened runtime 的 Team ID 问题就是这样暴露的）。此时报 ready 会让模型和用户
都以为环境可用，后续每个工具都失败且无从解释。

错误应带可执行 hint：
- darwin：说明基底的 hardened runtime 与 wheel 签名冲突，建议改用独立解释器（uv/pyenv）或设置 `pythonPath`
- 其他平台：指向 `stateRoot/logs/` 与 pip stderr 末段

### 3.5 自动准备（autoProvision，默认 true）

插件**激活即开始准备环境**，不需要任何对话指令。这是产品要求：用户点完安装就应能用。

| 规则 | 说明 |
|---|---|
| A1 | `apply()` 中启动**后台**任务，绝不 `await`（否则 DSH 启动被阻塞 90 秒） |
| A2 | **同步轻量检查**：只读 `runtime.json` + 检查 venv python 存在，**零子进程**（启动不被拖慢） |
| A2b | **异步真实校验**：激活后不阻塞地跑一次 `[venvPython,'-c',IMPORT_CHECK_SCRIPT]`（60s 超时，覆盖四个能力域入口）。通过 → 不做任何事；失败 → 判定"假绿"，把 `runtime.json` 标记失效并启动后台重建。该校验同样受 `stop()` 约束 |
| A3 | 进度写入 `<stateRoot>/provision-progress.json`（阶段、百分比、开始时间、消息），供 `status` 读取 |
| A4 | 与手动 `ensure` 共用同一把锁；锁被占时后台任务直接退出（说明已有实例在装） |
| A5 | 失败不抛到激活流程，只写 `last-failure.json` + 日志；`status` 据此给出可执行提示 |
| A6 | `config.autoProvision: false` 时不启动后台任务，退回按需 `ensure` |
| A7 | 工具在准备期间被调用 → `ENV_NOT_READY`，但 hint 必须说明"正在准备，约剩 N 秒"，**不得**要求用户再发起一次准备 |

## 4. 错误与失败码

| 条件 | code | retryable | hints |
|---|---|---|---|
| 无可用解释器 | `ENV_NOT_READY` | false | 列出尝试过的来源；建议装 Python ≥3.10 或设 `pythonPath` |
| 加锁失败且锁新鲜 | 返回 `busy:true` | true | "已有安装进行中，稍后调用 status" |
| venv 创建失败 | `ENV_NOT_READY` | false | 检查 `dataRoot` 可写性 |
| 安装完成但 `import hydroutils` 失败 | `ENV_NOT_READY` | false | darwin 指向签名/解释器问题；其他平台指向 logs |
| 清理后探测缺件（瘦身削过头） | `ENV_NOT_READY` | false | 提示把 `slimEnvironment` 设为 false 后重试（自动重建 venv） |
| pip 失败（网络） | `UPSTREAM_ERROR` | true | 建议设 `pipIndexUrl` 镜像；附 stderr 末 500 字符 |
| pip 失败（编译/依赖） | `UPSTREAM_ERROR` | false | 指向 `stateRoot/logs/` 完整日志；提示可能是 cartopy/GEOS |
| 超时 | `TIMEOUT` | true | 已用时、建议重试或换镜像 |
| 取消（signal） | `INTERNAL` | true | tmp 已清理，环境未改变 |

## 5. 配置项

`pythonPath` · `allowBundledPythonOnDarwin` · `pipIndexUrl` · `hydroutilsVersion` · `installTimeoutMs` · `dataRoot` · `stateRoot`

## 6. 验收用例

全部用注入的假 `io`，**不真的安装任何东西**；真实安装在阶段验收时手工跑一次。

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-04-01 | config.pythonPath='/nope' | `locateBasePython` | 抛 `ENV_NOT_READY`，**不尝试** bundled/system |
| TC-04-02 | 两个 bundled runtime（3.12.14 / 3.11.9）+ 平台匹配 | `candidateInterpreters` | 顺序为 3.12 在前；`locateBasePython` 返回 3.12 |
| TC-04-03 | bundled runtime 的 `arch` 不匹配 | `locateBasePython` | 跳过该 runtime，降级到 system |
| TC-04-04 | 无 bundled、system 为 3.9 | `locateBasePython` | 抛 `ENV_NOT_READY`（版本过低），hints 含最低版本 |
| TC-04-05 | 无 bundled、system 为 3.12 | `locateBasePython` | `source==='system'` |
| TC-04-06 | 有效 runtime.json + venv 可 import | `ensureEnvironment` | `ready:true`；假 `run` **零调用**；`changed.venvCreated===false` |
| TC-04-07 | 首次安装 | `ensureEnvironment` | 先建 `venv.tmp-*`，成功后 rename 为 `venv`，tmp 不存在 |
| TC-04-08 | 安装成功后 | 检查写入路径 | 所有写入都在 `dataRoot`/`stateRoot` 内；**没有任何写入 `dsh-runtimes/`** |
| TC-04-09 | 锁存在且 fresh | `ensureEnvironment` | 返回 `busy:true`，未创建 tmp、未调用 pip |
| TC-04-10 | 锁存在但 mtime 早于超时 | `ensureEnvironment` | 删除 stale 锁并继续（假 run 被调用） |
| TC-04-11 | pip 返回 code 1 | `ensureEnvironment` | 抛 `UPSTREAM_ERROR`；`venv` 未被替换；tmp 已清理；错误含 stderr 片段 |
| TC-04-12 | signal 在 pip 期间 abort | `ensureEnvironment` | 抛错；tmp 已清理；旧 venv 完好；锁已释放 |
| TC-04-13 | 已存在旧 venv 且 state 失效 | `ensureEnvironment` | 新 venv 就位后旧目录被移除（不残留 `venv.old-*`） |
| TC-04-14 | 探测脚本返回 `missing:['cartopy']` | `probeCapabilities` | `plotKinds` 不含 `map`，其余 7 类仍在 |
| TC-04-15 | 探测脚本崩溃（非零退出） | `probeCapabilities` | 不抛；`capabilities.unknown===true`，`ensure` 仍 `ready:true` + warning |
| TC-04-16 | `isStateUsable` 纯谓词 | 传不同 schemaVersion/fingerprint | 仅完全一致时为 true |
| TC-04-17 | platform=darwin，存在 bundled 与 uv 独立解释器 | `locateBasePython` | 选 **uv 独立解释器**；`source==='standalone'`；**不得**选 bundled |
| TC-04-18 | platform=linux，存在 bundled（3.12）与 standalone（3.11） | `locateBasePython` | 选 **bundled**（linux 无 library validation 问题，优先用应用自带） |
| TC-04-19 | platform=darwin，`allowBundledPythonOnDarwin:true` | `locateBasePython` | 允许选 bundled |
| TC-04-20 | platform=darwin，仅有 bundled，未开开关 | `locateBasePython` | 抛 `ENV_NOT_READY`，hints 含 "hardened runtime" 与安装独立解释器的建议 |
| TC-04-21 | state 有效且必需 import 全部成功 | `ensureEnvironment` | `ready:true`、`reused:true`；仅一次 `-c` 调用，**不得** pip |
| TC-04-22 | state 有效但必需 import 失败（模拟签名不匹配） | `ensureEnvironment` | 视为不可用 → 走重建（pip 被调用） |
| TC-04-23 | 重建后探测结果 `missing` 含 `hydroutils` | `ensureEnvironment` | **抛 `ENV_NOT_READY`**（不得 ready）；hints 含签名/解释器或 logs 指引 |
| TC-04-24 | slimEnvironment=true | `ensureEnvironment` | pip 调用为两条：`--no-deps hydroutils` + 显式依赖清单；**不得**出现 `mkdocs`/`numba`/`rich`/`tqdm` |
| TC-04-25 | slimEnvironment=true | 清理阶段 | `tests/`、`test/`、`__pycache__`、`pip` 被删除；清理**在探测之前** |
| TC-04-26 | 清理后探测缺 hydroutils | `ensureEnvironment` | `ENV_NOT_READY`，hint 提示关闭 slimEnvironment 重试 |
| TC-04-27 | autoProvision=true 且环境就绪 | 激活 | 不启动后台任务、不建目录、零子进程 |
| TC-04-28 | autoProvision=true 且未就绪 | 激活 | **不阻塞**；进度文件出现；`apply` 立即返回 |
| TC-04-29 | 准备期间调用工具 | `status` | 返回 `provisioning:true` 与剩余时间；工具报 `ENV_NOT_READY` 且 hint 含"正在准备" |
| TC-04-30 | 轻量就绪 + 后台 import 失败 | 激活 | 状态被标记失效，并触发一次真实重建（pip 被调用） |
| TC-04-33 | 快速路径验证脚本 | 读 `IMPORT_CHECK_MODULES`/`IMPORT_CHECK_SCRIPT` | 四模块齐且有序；脚本遍历该清单且每项真的被 `__import__`；每项前打 marker |
| TC-04-34 | venv 只有 hydroutils、缺数据层三包 | `ensureEnvironment` | **不得复用**：`reused:false`、pip 被调用、warning 点名 `hydrodataset` |
| TC-04-35 | 锁文件新增一个包（`lockDigest` 变化） | `ensureEnvironment` | **不得复用**：指纹不匹配 → 重建；锁文件不变时仍可复用（防"每次都重建"） |
| TC-04-31 | 轻量就绪 + 后台 import 成功 | 激活 | 零写入、零 pip、零重建 |
| TC-04-32 | 仅切换 `slimEnvironment` | 指纹计算 | fingerprint 变化 → 不复用旧环境 |

## 7. 未决问题

- Q1：DSH 是否存在跨版本稳定的 API 让插件直接问"自带 Python 在哪"（而非扫描 `dsh-runtimes`）？若有，替换 §3.1 第 2 项的实现，接口不变。
- Q2：`hydroutils` 的 cartopy 依赖在无网络/无 wheel 环境下是否需要提前判平台？留待 P4 实测后决定是否加 `--only-binary`。
- Q3（待办）：win32 的独立解释器扫描位未覆盖（uv 在 `%APPDATA%\uv\python`、pyenv-win 在 `~/.pyenv/pyenv-win/versions`），当前会退化到 bundled/system。
- Q4（待办）：uv 别名目录（`cpython-3.12-…` 与 `cpython-3.12.12-…` 指向同一解释器）会被重复探测；建议用 `realpath` 去重，仅影响一次 `-V` 开销。
- Q5：`/usr/local/bin/python3*` 在 linux 也会命中系统解释器并被标为 `standalone`（无害，仅来源标签语义偏差）；可考虑把 brew 位限定为 darwin。