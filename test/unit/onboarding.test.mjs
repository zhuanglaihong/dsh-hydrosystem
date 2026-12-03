// @ts-check
/**
 * test/unit/onboarding.test.mjs — 「用户不需要知道工具名」这条产品要求的守卫。
 *
 * 背景（用户原话）：
 *   「插件装完用户可能不知道有哪些工具可用……不应该在新对话的时候，预设用户输入
 *    『先跑 hydro_workspace 的 guide』这样明确工具名的指令吧……我觉得到时候可能需要
 *    agent 引导用户，或者干脆只管调用工具，用户只需要模糊的意图就行，不确定的
 *    （数据集路径、是否下载、绘图类型）等才需要选项的形式问用户，并且选项后附带说明。」
 *
 * 所以这里测的不是「文案好不好看」，而是三件会**直接影响模型行为**的事实：
 *   1. 系统提示里明确写着「不要要求用户输入工具名」；
 *   2. 系统提示里列出了「只有这四类才问用户」，且每类都要求附说明；
 *   3. guide 返回的 intents / canSay 都能被模型直接转述，且不含参数名式的填空题。
 *
 * 为什么放在单元测试里：这三条一旦被人「顺手精简文案」删掉，功能表面看不出来，
 * 只有真实用户第一次上手时才会发现——那时代价太高。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ASK_USER_CATEGORIES,
  GUIDE_EXAMPLES,
  GUIDE_INTENTS,
  HYDRO_PROMPT,
  PROMPT_SECTION_FALLBACK_ORDER,
  PROMPT_SECTION_NAME,
} from '../../src/data/onboarding.js'
import { DECISION_GUIDE } from '../../src/data/guidance.js'
import { handleWorkspaceAction } from '../../src/packages/hydroutils/tools/workspace.logic.js'

test('TC-14-01 系统提示必须写明「不要要求用户输入工具名」', () => {
  assert.match(HYDRO_PROMPT, /绝不要要求用户输入工具名或参数名/)
  assert.match(HYDRO_PROMPT, /用户只需要说出意图/)
})

test('TC-14-02 系统提示必须列出四类「才问用户」的信息，且要求每个选项附说明', () => {
  assert.equal(ASK_USER_CATEGORIES.length, 4, '四类是用户明确点名的范围，不要随意扩张')
  for (const category of ASK_USER_CATEGORIES) {
    assert.ok(HYDRO_PROMPT.includes(category), `系统提示缺少：${category}`)
  }
  // 「附一句说明」是用户的原话要求（选项后附带说明），不能退化成裸选项
  assert.match(HYDRO_PROMPT, /每个选项都要附一句说明/)
})

test('TC-14-03 系统提示必须给出「模糊意图直接开跑」的默认路径，而不是让模型反问', () => {
  assert.match(HYDRO_PROMPT, /直接开始做，不要先反问一串参数/)
  assert.match(HYDRO_PROMPT, /只有一个明显候选文件时直接用/)
  // 环境未就绪时不得让用户自己装包
  assert.match(HYDRO_PROMPT, /不要让用户自己装 Python 包/)
})

test('TC-14-04 系统提示必须自限长度（每个会话都在付这笔 token）', () => {
  const lines = HYDRO_PROMPT.split('\n').length
  assert.ok(lines <= 40, `提示过长：${lines} 行；超出说明在重复工具 schema 的内容`)
  assert.ok(HYDRO_PROMPT.length <= 2000, `提示过长：${HYDRO_PROMPT.length} 字符`)
})

test('TC-14-05 每个工具描述尾部都带「用户不知道工具名」这句', () => {
  assert.match(DECISION_GUIDE, /不要要求用户输入它们/)
  assert.match(DECISION_GUIDE, /附一句说明/)
})

test('TC-14-06 模糊意图表覆盖用户点名的三种场景（数据质量 / 绘图 / 下载）', () => {
  const all = GUIDE_INTENTS.map((item) => item.intent).join('\n')
  assert.match(all, /数据质量/)
  assert.match(all, /画图/)
  assert.match(all, /公开数据集/)
  assert.match(all, /单位不对/)

  for (const item of GUIDE_INTENTS) {
    assert.ok(item.chain.length > 0, `${item.intent} 必须给出可执行的动作链`)
    assert.ok(item.reply.length > 0, `${item.intent} 必须给出可转述给用户的说明`)
    // reply 是给用户看的：不能出现工具名，否则等于让用户记工具
    assert.doesNotMatch(item.reply, /hydro_/, `${item.intent} 的 reply 泄漏了工具名`)
  }
})

test('TC-14-07 「你可以这么说」示例不含任何参数名式的填空', () => {
  assert.ok(GUIDE_EXAMPLES.length >= 3)
  for (const example of GUIDE_EXAMPLES) {
    assert.doesNotMatch(example, /action:|hydro_|"dataset"/, `示例不该暴露参数：${example}`)
  }
})

test('TC-14-08 guide 输出携带 intents / canSay，且与常量同源', async () => {
  const value = await handleWorkspaceAction({ action: 'guide' }, {})
  assert.deepEqual(
    value.intents.map((item) => item.intent),
    GUIDE_INTENTS.map((item) => item.intent),
  )
  assert.deepEqual(value.canSay, [...GUIDE_EXAMPLES])
  // 「不确定就问用户」的场景必须包含四类，且每条都要求附说明
  const scenes = value.askUserInsteadOfGuessing.join('\n')
  for (const category of ASK_USER_CATEGORIES) {
    assert.ok(scenes.includes(category), `guide 的 askUser 缺：${category}`)
  }
  assert.match(scenes, /附一句说明/)
})

test('TC-14-09 提示节的稳定名字与兜底顺序', () => {
  assert.equal(PROMPT_SECTION_NAME, 'hydrosystem:onboarding')
  assert.ok(Number.isFinite(PROMPT_SECTION_FALLBACK_ORDER))
  // 必须落在内置工具节（1000–3100）之后、MCP（3100）之前或紧随其后，
  // 否则会插进工具说明中间，让模型把上下文割裂开。
  assert.ok(PROMPT_SECTION_FALLBACK_ORDER >= 3000)
})
/* ------------------------------------------------------------------ *
 * 系统提示注册（src/data/prompt-section.js 的 registerPromptSection）
 *
 * 这段代码在**激活期**跑，出错会让整个插件激活失败——但它在打包形态下用不到，
 * 所以只能靠单测守：三种退化路径都必须安静降级，只有真正注册时才动手。
 * ------------------------------------------------------------------ */

/**
 * 造一个最小 ctx。
 *
 * @param {{service?: unknown, throwOnSection?: boolean}} options
 */
function fakeCtx({ service, throwOnSection = false } = {}) {
  /** @type {any[]} */
  const registered = []
  const ctx = {
    get(name) {
      return name === 'systemPrompt' ? service : undefined
    },
  }
  if (service !== undefined) {
    service.registered = registered
    if (throwOnSection) {
      service.section = () => {
        throw new Error('section order conflict')
      }
    }
  }
  return { ctx, registered }
}

test('TC-14-10 宿主没有 systemPrompt 服务时静默跳过（只 warn，不抛）', async () => {
  const { registerPromptSection } = await import('../../src/data/prompt-section.js')
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }
  assert.equal(registerPromptSection({}, logger), null)
  assert.equal(registerPromptSection({ get: () => undefined }, logger), null)
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /没有 systemPrompt 服务/)
})

test('TC-14-11 注册时用稳定名字 + 宿主权威位置 + 同一份正文', async () => {
  const { registerPromptSection } = await import('../../src/data/prompt-section.js')
  /** @type {any[]} */
  const calls = []
  let disposed = 0
  const service = {
    getSectionOrder: (name) => (name === 'TOOL_COMPUTER_USE' ? 3000 : undefined),
    section: (section) => {
      calls.push(section)
      return () => {
        disposed += 1
      }
    },
  }
  const disposer = registerPromptSection({ get: () => service }, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, PROMPT_SECTION_NAME)
  assert.equal(calls[0].order, 3050, '必须紧跟内置工具节（3000 + 50）')
  assert.equal(calls[0].text, HYDRO_PROMPT)
  assert.equal(typeof disposer, 'function')
  disposer?.()
  assert.equal(disposed, 1, '返回值必须是可用的清理函数')
})

test('TC-14-12 getSectionOrder 缺失或抛错时退回兜底顺序，仍然注册成功', async () => {
  const { registerPromptSection } = await import('../../src/data/prompt-section.js')
  /** @type {any[]} */
  const calls = []
  const withoutGetter = { section: (section) => { calls.push(section); return () => {} } }
  registerPromptSection({ get: () => withoutGetter }, undefined)
  assert.equal(calls[0].order, PROMPT_SECTION_FALLBACK_ORDER)

  const throwing = {
    getSectionOrder: () => { throw new Error('unknown section') },
    section: (section) => { calls.push(section); return () => {} },
  }
  registerPromptSection({ get: () => throwing }, undefined)
  assert.equal(calls[1].order, PROMPT_SECTION_FALLBACK_ORDER)
})

test('TC-14-13 section() 抛错时不让插件激活失败（返回 null + warn）', async () => {
  const { registerPromptSection } = await import('../../src/data/prompt-section.js')
  const warnings = []
  const service = { section: () => { throw new Error('section order conflict') } }
  const result = registerPromptSection({ get: () => service }, { warn: (m) => warnings.push(m) })
  assert.equal(result, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /注入能力说明失败/)
  assert.match(warnings[0], /不影响工具/)
})
