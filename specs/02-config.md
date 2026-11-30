# 02 — 配置：声明、归一与路径兜底

> 状态：approved
> 阶段：P2（回溯补齐 P1 已写代码的契约）
> 依赖：无
> 对应实现：`src/config.js`（schema）+ `src/config.normalize.js`（纯逻辑，待拆分）

## 1. 背景与范围

配置是插件唯一的外部可调面。两条硬要求：

1. **可覆盖**：用户 profile patch 能给的值必须生效，且升级不丢（用户 patch 层独立于插件）。
2. **可兜底**：bundle patch 里用到的 `!!js` 助手在不同 DSH 版本可能缺失（实测 `dshPath` 在 0.2.2 系列不可用，直接导致激活失败）。因此**路径必须有代码侧默认值**，不能把激活成功寄托在助手存在上。

范围：字段声明、默认值、归一、路径解析。不含「配置持久化」（DSH 的 config editor 负责）。

## 2. 接口契约

拆分理由见 §7-Q1。

```js
// src/config.normalize.js —— 纯函数，仅依赖 node:os / node:path，零第三方 import
export const HASH_STRATEGIES = ['mtime-size', 'sha256']  // 枚举顺序无关；默认见常量
export const DEFAULT_HASH_STRATEGY = 'sha256'             // 内容哈希（D2 裁决）
export const DEFAULT_MAX_INSPECT_COLUMNS = 500
export function resolveDshHome(env = process.env): string
export function defaultRoots(env = process.env, owner = 'hydrosystem'):
  // 插件空间（可重建）
  {dataRoot, stateRoot, cacheRoot,
  // 静态仓库（持久用户资产，不随卸载消失）
   hydrosystemRoot, datasetsDir, registryDir, calibrateDir, artifactsDir}
export function normalizeConfig(raw, env = process.env): ResolvedConfig

// src/config.js —— 只做 schema 声明与再导出
export const Config  // schemastery schema
export * from './config.normalize.js'
```

`ResolvedConfig` 字段：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| dataRoot | string | `$DSH_HOME/data/hydrosystem` | **仅 venv**（插件空间：装错可重建）。产物已迁至 `artifactsDir` |
| stateRoot | string | `$DSH_HOME/state/hydrosystem` | runtime.json / locations.json / 锁 / 日志 / 下载进度 |
| cacheRoot | string | `$DSH_HOME/cache/hydrosystem` | 临时请求与中间文件 |
| hydrosystemRoot | string | `$DSH_HOME/hydrosystem` | **静态仓库根**：数据集/产物/率定结果/登记表。**不随插件卸载消失** |
| datasetsDir | string | `<hydrosystemRoot>/dataset` | 数据集根；同时是 `hydro_setting.yml` 的 `storage.local.root` |
| registryDir | string | `<hydrosystemRoot>/registry` | 数据集登记表 `datasets/<id>.json` |
| calibrateDir | string | `<hydrosystemRoot>/calibrate` | 率定结果 `<basin>/<model>/<run-id>/`（P11） |
| artifactsDir | string | `<hydrosystemRoot>/artifacts` | 产物库根。未配置时 `artifactRoot()` 回退 `<dataRoot>/artifacts`（向后兼容） |
| maxSeriesCells | number | `100000000` | `hydro_series` 规模守卫：`流域数 × 时间步数 × 变量数` 上限 |
| pythonPath | string\|null | null | 非空则跳过自管环境 |
| allowBundledPythonOnDarwin | boolean | false | darwin 上是否允许用 DSH 自带（hardened）解释器作 venv 基底；默认禁用，因为其无法加载 pip wheel |
| autoProvision | boolean | true | 插件激活即后台准备环境，无需对话指令 |
| slimEnvironment | boolean | true | 最小依赖安装 + 清理测试目录/字节码/pip，实测 399 MB → 212 MB |
| pipIndexUrl | string\|null | null | pip 镜像 |
| hydroutilsVersion | string | `'0.2.0'` | 固定版本 |
| installTimeoutMs | number | 900000 | ensure 超时 |
| maxInlineSamples | number | 4096 | 内联数组上限 |
| maxInspectColumns | number | 500 | `hydro_inspect` 返回的最大列数（正整数）；超出时截断并给 `columnsTruncated`/`columnsTotal` |
| hashStrategy | `'sha256'\|'mtime-size'` | `'sha256'` | 输入指纹策略。**默认内容哈希**：数据工具正确性优先于毫秒级开销；`'mtime-size'` 仅作为超大文件的显式选项（跳过读文件，但可能把"内容改了、大小与 mtime 没变"误判为同一输入） |
| mirrorPlots | boolean | true | 图类镜像到工作区 |
| mirrorDir | string\|null | null → `<ws>/.dsh-hydrosystem` | 镜像根 |
| retention.plot/diagnose/convert/series | number | 30/90/7/30 | 天；0 = 永不删 |
| enabledPackages | string[] | `['hydroutils']` | 启用水文包 |
| enabledTools | string[] | `[]` | 空 = 全部 |

## 3. 行为规则

| 规则 | 说明 |
|---|---|
| R1 | `raw` 为 null/undefined 时按 `{}` 处理，不抛错 |
| R2 | 路径字段：patch 给出非空值 → 采用；空串/空白/非字符串 → 回退到 `defaultRoots(env)` |
| R2a | `hydrosystemRoot` 与 4 个派生目录（`datasetsDir`/`registryDir`/`calibrateDir`/`artifactsDir`）独立归一：各自可显式覆盖；未覆盖时**按归一后的 `hydrosystemRoot` 现算**（不是按默认的 `$DSH_HOME/hydrosystem`），否则用户设了 `hydrosystemRoot:'/data/hydro'` 而子目录还指向 `~/.dsh/hydrosystem/...` |
| R3 | `$DSH_HOME`：去空白后非空则用，否则 `join(homedir(), '.dsh')`；**空白串按未设置处理**（避免解析成 cwd） |
| R4 | `pythonPath` / `pipIndexUrl` / `mirrorDir`：空串→null |
| R5 | `hashStrategy` 非法值 → **抛错**（配置错误应尽早暴露，不做静默回退）。缺省取默认值 `'sha256'`（内容哈希） |
| R6 | 数值字段：`Number(v)`；非有限数或负数 → 回退默认值。`maxInspectColumns` 要求**正整数**（0 / 负数 / 非数字都回退 500，避免"截断到 0 列"这种静默空结果） |
| R7 | `enabledPackages`/`enabledTools`：**非数组**才回退默认；数组一律按过滤结果采用（元素去空白、丢弃非字符串）。**显式 `[]` 表示"一个也不要"**，不得回退默认 |
| R8 | 归一过程**不触碰文件系统**（不 mkdir、不 stat），纯计算 |

## 4. 错误

| 条件 | 结果 |
|---|---|
| `hashStrategy` 不在枚举内 | `throw Error`，message 列出合法值 |
| 其他字段异常 | 回退默认，不抛错（配置容错优先，保证插件能激活） |

## 5. 配置项

本 spec 即配置项定义。

## 6. 验收用例

纯函数，测试文件 `test/unit/config.normalize.test.mjs`，注入 `env`。

| ID | 前置 | 动作 | 期望 |
|---|---|---|---|
| TC-02-01 | env 无 DSH_HOME | `resolveDshHome(env)` | `join(homedir(), '.dsh')`（用 `node:os` 的 `homedir()` 组装期望值；**不接受 env.HOME**） |
| TC-02-02 | env.DSH_HOME='/opt/dsh' | `resolveDshHome(env)` | `/opt/dsh` |
| TC-02-03 | env.DSH_HOME='   ' | `resolveDshHome(env)` | 回退 `~/.dsh`（不得返回 `'   '` 或 cwd） |
| TC-02-04 | 同上 | `defaultRoots(env)` | 返回 8 个字段：`data/state/cache` 下 `hydrosystem`（插件空间）+ `hydrosystemRoot=<home>/hydrosystem`（静态仓库）+ 其下 `datasetsDir/registryDir/calibrateDir/artifactsDir` |
| TC-02-05 | raw `{}` | `normalizeConfig(raw, env)` | 三个根与 5 个静态字段取默认；`hydroutilsVersion='0.2.0'`；`mirrorPlots=true`；`maxSeriesCells=100000000`；`retention.series=30` |
| TC-02-06 | raw `{dataRoot:'  '}` | 同上 | `dataRoot` 回退默认 |
| TC-02-07 | raw `{dataRoot:'/custom'}` | 同上 | `dataRoot='/custom'`（patch 优先） |
| TC-02-08 | raw `{pythonPath:''}` | 同上 | `pythonPath===null` |
| TC-02-09 | raw `{hashStrategy:'md5'}` | 同上 | 抛错，message 含 `mtime-size` 与 `sha256` |
| TC-02-10 | raw `{installTimeoutMs:'abc'}` | 同上 | 回退 900000 |
| TC-02-11 | raw `{enabledPackages:['hydroutils', 3, ' x ']}` | 同上 | `['hydroutils','x']` |
| TC-02-11b | raw `{enabledPackages: []}` | 同上 | `[]`（显式空即关闭全部包，**不回退** `['hydroutils']`） |
| TC-02-12 | raw `{enabledTools:null}` | 同上 | `[]` |
| TC-02-13 | raw `{retentionPlotDays:0}` | 同上 | `retention.plot===0`（表示永不删除，**不得**回退 30） |
| TC-02-14 | 回归：P1 缺陷 | 读 `src/index.js` 源码文本 | 含 `export { Config }`（防止再次漏导出） |
| TC-02-15 | 回归：P1 缺陷 | 读 `cordis.patch.yml` | 不含 `!!js dshPath(` |
| TC-02-16 | raw `{}` | `normalizeConfig` | `autoProvision===true`、`slimEnvironment===true` |
| TC-02-17 | raw `{autoProvision:false, slimEnvironment:false}` | 同上 | 均为 false，且不被默认值覆盖 |
| TC-02-18 | raw `{}` | `normalizeConfig` | `hashStrategy==='sha256'`（**默认内容哈希**）、`maxInspectColumns===500` |
| TC-02-19 | raw `{hashStrategy:'mtime-size'}` | 同上 | 原样保留（显式选项仍然可用） |
| TC-02-20 | raw `{maxInspectColumns:0}` / `{-1}` / `{'abc'}` | 同上 | 一律回退 500（正整数约束） |
| TC-02-21 | `defaultRoots(env)` | — | 除 data/state/cache 外还返回 `hydrosystemRoot=~/.dsh/hydrosystem` 与 `datasetsDir/registryDir/calibrateDir/artifactsDir` 四个子目录 |
| TC-02-22 | raw `{}` | `normalizeConfig` | `artifactsDir` 以 `hydrosystemRoot` 为前缀，**不含** `data` 段（产物已从插件空间迁出） |
| TC-02-23 | raw `{hydrosystemRoot:'/data/hydro'}` | 同上 | 4 个派生目录全部前缀为 `/data/hydro`（R2a：按归一后的根现算） |
| TC-02-24 | raw `{hydrosystemRoot:'/data/hydro', datasetsDir:'/mnt/big/ds'}` | 同上 | `datasetsDir='/mnt/big/ds'`；其余 3 个仍为 `/data/hydro/*`（可单点覆盖） |
| TC-02-25 | raw `{maxSeriesCells:0}` / `{-1}` | 同上 | 回退 1e8（非负约束） |
| TC-02-26 | raw `{retentionSeriesDays:0}` | 同上 | `retention.series===0`（永不删，不回退 30） |

TC-02-14/15 属回归保护，可留在静态测试文件里。

## 7. 未决问题

- **Q1（已决定）**：`config.js` 直接 import `@deepseek-ai/schemastery`，导致零依赖环境下无法 import，无法 TDD。处理：拆出 `config.normalize.js` 纯逻辑，`config.js` 只保留 schema。P2 第一批改动即执行。
- Q2（已决定，rev2）：**支持**独立配置 `artifactsDir`（来自 10-env-data 的双空间裁决）。默认 `<hydrosystemRoot>/artifacts`；未配置时 `artifactRoot()` 回退 `<dataRoot>/artifacts` 以兼容旧布局与旧测试。旧产物不自动迁移，只给 hint。