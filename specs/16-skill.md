# 16 — 水文知识做成插件自带 skill

> 状态：implemented（真机重载后目录出现即生效；正文按需加载）
> 阶段：P11
> 依赖：05（guide 输出契约，`intents`/`canSay` 仍由工具提供）
> 对应实现：`src/skills/index.js`、`src/skills/hydrosystem/SKILL.md`、`src/index.js`（注册）、
> `src/data/onboarding.js`（只保留 guide 常量）

## 1. 背景与范围

### 1.1 两条用户要求（原话）

> 「P10打磨可以；然后我现在觉得就是不用preset了，本身加载插件以后，如果agent要调用工具
> 本身自己就回去看怎么使用，以及水文知识完全可以加在skill里，preset的意义何在？」

> 「实现完整的p11吧，但注意是用这插件才需要水文知识吧，而不是影响其余插件使用等」

拆成三条可验收的要求：

1. **不再有 preset**：知识归插件，不靠「专家人格」注入。
2. **不再有常驻系统提示**：与水文无关的会话不该因为装了插件而多付一段知识 token。
3. **知识按需加载**：模型判断任务匹配时才把正文读进来。

### 1.2 不在范围内

- 不做 UI（P12）。
- 不改工具契约；`hydro_workspace`（`action:"guide"`）的 `intents`/`canSay` 保持不变。

## 2. 宿主机制（实测事实，决定实现形态）

来源：`@deepseek-ai/dsh-tool-skill`、`@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-skill-badge` 的实现与文档。

| 事实 | 影响 |
|---|---|
| 会话第一次请求前，宿主把「可用 skill 目录」作为持久消息注入（名字 + 描述，描述截断到 500 字符） | 自动可发现，不需要用户或 agent 主动查询 |
| 目录只含摘要；正文必须由模型调用 `skill` 工具加载，或用户输入 `/<name>` 直接注入 | 常驻成本 = 一行条目；正文按需 |
| 目录存在的前提是 `skill` 工具可见，且存在模型可调用的 skill | 本插件只调用 `registerProvider`，不改工具可见性 |
| 候选必须满足：`name` 匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`、`description` 非空、`rank` 是有限数、`provider` 与 provider 名一致、`invocation` 两个布尔 | 任一不满足 → 该 skill 静默消失（工具仍在），所以必须有单测守住形状 |
| `BUNDLED_SKILL_RANK = 600`；文件系统提供方是 100–500（项目 `.dsh/skills`、`.agents/skills`、自定义、`<dshHome>/skills`、`<agentsHome>/skills`） | 用户放同名 skill 可覆盖我们，不必改插件 |
| 提供方工厂 `create(control)` 返回 `{ name, list, get }`；`registerProvider` 返回 Cordis effect disposer | 直接把它塞进插件的 disposers，卸载即撤销 |

## 3. 契约

### 3.1 `SKILL.md` 正文

路线是「给模型的操作手册」，不是用户文档。必须包含、且顺序稳定：

| 段 | 内容 | 为什么必须有 |
|---|---|---|
| 什么时候加载 | 触发场景（流域/流量/降雨/率定/NSE…） | 目录描述之外的二次确认，防止模型加载后仍不确定边界 |
| 用户只给模糊意图时 | 默认路径 3 步 + 四类才问的信息（逐字对齐 `ASK_USER_CATEGORIES`） | 这是原来常驻提示的核心，迁移时不能丢 |
| 环境未就绪时 | `ENV_NOT_READY` 自己 `ensure`，不要让用户装包 | 用户不看终端，让用户装包等于放弃 |
| 结果怎么讲 | 指标一句话解释；图给路径 | 避免把 JSON/二进制倒给用户 |
| 十三个工具的分工 | 一句一条 | 工具 schema 有参数，但没有「什么时候用它」 |
| 数据输入三形态 | path / inline / dataset，三选一 | 三个混淆点 |
| 单位口径 | 原生单位；同族自动换算；跨族必须 convert 带面积 | 历史上真踩过（NSE −0.616 不可察觉） |
| 自制数据四条硬要求 | attributes / 每流域 CSV / `_units_info.json` / id 字符集 | 四条全部会导致「静默空数据」 |
| 缺测与异常值 | 填充值读入层已置空；真负值用 `allowNegativeFlow`；强迫缺测已补齐 | 用户实测发现的隐形 bug，不能让模型再判一次 |
| 率定 | fast 默认 50 轮 / precise 200 轮；按调用次数不按墙钟；多流域自动并行；雪/喀斯特边界；贴边含义；复用与 force | 这些是「不看就知道会错」的判断 |
| 典型链路 | 三条 | 减少试错 |
| 常见坑 | 变量名、长表重复时间戳、产物位置、日期轴 | 都是真机踩出来的 |
| 边界 | 不做事件提取/水位校正；>1 GiB 下载要同意 | 防止模型承诺做不到的事 |

约束：≤200 行、≤12000 字符（一次加载的成本要可预期）；不得出现 `specs/` 路径与本机绝对路径。

### 3.2 `src/skills/index.js`

```js
export const SKILL_NAME = 'hydro-expert'
export const PROVIDER_NAME = 'dsh-hydrosystem'
export const BUNDLED_SKILL_RANK = 600
export const SKILL_DESCRIPTION = '…触发词齐备的一句话…'

export function skillCandidate()                        // 目录条目
export function createSkillProvider({ readContent })     // { name, list, get }
export function registerSkillProvider(ctx, logger)       // → disposer | null
```

### 3.3 注册方式

- 用 `ctx.get('skills')` 探测，**不**把 `'skills'` 写进 `inject`：可选服务写进 inject 会让插件在没有该服务的 profile 里整体不激活（13 个工具一起消失）。
- 缺失或 `ctx.get` 抛错 → 一条 warn，返回 `null`，激活继续。
- 注册在 `ctx.effect` 作用域内，disposer 进入插件的逆序释放链。

## 4. 规则

- **R1**：插件不再调用 `systemPrompt.section`。入口文件不得出现 `systemPrompt` 与 `prompt-section`（有测试守着）。
- **R2**：`skills` 是可选服务；缺失只 warn，不抛出、不阻塞激活。
- **R3**：候选形状必须满足宿主校验；`description` ≤500 字符且含触发词。
- **R4**：`get` 每次重新读盘（开发时改正文不需要重载插件）。
- **R5**：正文不含仓库内部路径与本机绝对路径。
- **R6**：不再引入 preset 目录/配置；`src/presets/` 已删除，`test/tree.test.mjs` 不再要求它。

## 5. 影响面

| 文件 | 改动 |
|---|---|
| `src/skills/index.js` | 新增：提供方与注册函数 |
| `src/skills/hydrosystem/SKILL.md` | 新增：正文 |
| `src/index.js` | 去掉 `registerPromptSection`，改为 `registerSkillProvider` |
| `src/data/onboarding.js` | 删除 `HYDRO_PROMPT` 与两个节常量；保留 `ASK_USER_CATEGORIES`/`GUIDE_INTENTS`/`GUIDE_EXAMPLES` |
| `src/data/prompt-section.js` | 删除 |
| `test/unit/skill-provider.test.mjs` | 新增：TC-16-01…10 |
| `test/unit/onboarding.test.mjs` | 改写：改为断言「知识已迁到 SKILL.md」+ guide 同源 |
| `test/tree.test.mjs` | 移除 `prompt-section.js`，加入 `src/skills/{index.js,hydrosystem/SKILL.md}` |
| `README.md` / `docs/ARCHITECTURE.md` | 描述从「注入系统提示」改为「自带 skill，按需加载」 |

## 6. 测试用例

| 编号 | 断言 |
|---|---|
| TC-16-01 | 候选字段满足宿主校验（名字正则、描述长度、provider/rank/source/invocation/resourceBase） |
| TC-16-02 | 描述含流域/流量/降雨/率定/NSE 等触发词 |
| TC-16-03 | `list` 返回 1 条；`get` 返回 >2000 字符正文且以标题开头 |
| TC-16-04 | `get` 每次重新读盘（注入 reader 计数） |
| TC-16-05 | 无 `skills` 服务 → 返回 null、一条 warn、不抛 |
| TC-16-06 | `ctx.get` 抛错 → 同样降级 |
| TC-16-07 | 有服务 → 注册一次，且原样返回 disposer |
| TC-16-08 | 正文无 `specs/`、无本机绝对路径 |
| TC-16-09 | 正文含 10 个关键事实（布局三件套、id 字符集、-999、allowNegativeFlow、fast/precise、模型调用次数、积雪） |
| TC-16-10 | 入口不含 `systemPrompt`/`prompt-section`，且调用 `registerSkillProvider` |
| TC-14-01…09 | 产品要求未丢：不要求工具名、四类才问、模糊意图直接跑、环境自修、长度上限、guide 同源 |

## 7. 验证方式与诚实边界

- 单测：`node scripts/run-tests.mjs "test/**/*.test.mjs"` 全绿。
- 真机：重载 bundle 后，**本会话上下文里应出现 `<available_skills>` 目录**，其中含 `hydro-expert`；用户输入 `/hydro-expert` 可直接注入正文。
- 诚实边界：我无法读取模型侧目录消息以外的渲染结果；「模型是否真的按需加载」只能靠行为观察（首轮是否调用 `skill` 工具），不能靠断言。

## 8. 未决问题

1. 描述文字是唯一的自动触发面。如果实际使用中发现模型在该加载时没加载，需要调 `description`（加同义词），而不是把知识再塞回常驻提示。
2. 用户自定义 skill 覆盖我们时，`resourceBase` 指向用户的目录，正文里的相对引用可能失效——当前正文不引用外部资源，暂时无影响。