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
 * 现在的分工（用户后续要求「用这插件才需要水文知识，不影响其余插件」）：
 *   - **不再有常驻系统提示**：与水文无关的会话不该付这笔 token；
 *   - 行为准则与领域知识都写进插件自带的 skill 正文，模型按需加载；
 *   - `guide` 的 intents / canSay 仍然存在，用于模型已经决定要做水文任务时找默认路径。
 *
 * 所以这里测的是「这条产品要求有没有在迁移中丢掉」，而不是文案好不好看。
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { ASK_USER_CATEGORIES, GUIDE_EXAMPLES, GUIDE_INTENTS } from '../../src/data/onboarding.js'
import { DECISION_GUIDE } from '../../src/data/guidance.js'
import { SKILL_BODY_PATH } from '../../src/skills/index.js'
import { handleWorkspaceAction } from '../../src/packages/hydroutils/tools/workspace.logic.js'

const SKILL = await readFile(SKILL_BODY_PATH, 'utf8')

test('TC-14-01 水文知识必须写明「不要要求用户输入工具名」', () => {
  assert.match(SKILL, /不要要求用户输入工具名/)
  assert.match(SKILL, /用户说人话/)
})

test('TC-14-02 必须列出四类「才问用户」的信息，且要求每个选项附说明', () => {
  assert.equal(ASK_USER_CATEGORIES.length, 4, '四类是用户明确点名的范围，不要随意扩张')
  for (const category of ASK_USER_CATEGORIES) {
    assert.ok(
      SKILL.includes(category),
      `skill 正文缺少「${category}」这一类，模型会去猜一个可能很贵的决定`,
    )
  }
  assert.match(SKILL, /每个选项后面附一句说明/)
})

test('TC-14-03 模糊意图要直接开跑，不要先反问一串参数', () => {
  assert.match(SKILL, /直接开始做，不要先反问一串参数/)
  assert.match(SKILL, /只有一个明显候选文件时直接用/)
})

test('TC-14-04 环境未就绪要自己修，不要让用户装包', () => {
  assert.match(SKILL, /ENV_NOT_READY/)
  assert.match(SKILL, /不要让用户自己装|不要让用户装/)
})

test('TC-14-05 正文要控制长度，避免加载一次就吃掉大量上下文', () => {
  const lines = SKILL.split('\n').length
  assert.ok(lines <= 200, `skill 正文过长：${lines} 行`)
  assert.ok(SKILL.length <= 12000, `skill 正文过长：${SKILL.length} 字符`)
})

test('TC-14-06 DECISION_GUIDE 必须仍然告诉模型「用户不知道工具名」', () => {
  assert.match(DECISION_GUIDE, /用户不知道工具名/)
  assert.match(DECISION_GUIDE, /guide/)
})

test('TC-14-07 推荐动作链要覆盖最常见的几类意图', () => {
  const intents = GUIDE_INTENTS.map((item) => `${item.intent} ${item.reply} ${item.chain.join(' ')}`).join('\n')
  for (const keyword of ['数据质量', '清洗', '画图', '单位']) {
    assert.match(intents, new RegExp(keyword), `意图表缺少「${keyword}」相关链路`)
  }
})

test('TC-14-08 示例话术必须是不含工具名的自然语言', () => {
  assert.ok(GUIDE_EXAMPLES.length >= 3)
  for (const example of GUIDE_EXAMPLES) {
    assert.ok(!example.includes('hydro_'), `示例不该出现工具名：${example}`)
    assert.ok(!example.includes('action:'), `示例不该出现参数名：${example}`)
  }
})

test('TC-14-09 guide 的 intents / canSay 必须与常量同源', async () => {
  const result = await handleWorkspaceAction({ action: 'guide' }, {})
  assert.equal(result.intents.length, GUIDE_INTENTS.length)
  assert.deepEqual(
    result.intents.map((item) => item.intent),
    GUIDE_INTENTS.map((item) => item.intent),
  )
  assert.deepEqual(result.canSay, [...GUIDE_EXAMPLES])
  assert.deepEqual(result.askUserInsteadOfGuessing.slice(0, 4), [
    ASK_USER_CATEGORIES[0] + '——列出候选并给每个选项附一句说明（体积/耗时/结果差别）',
    ASK_USER_CATEGORIES[1] + '——列出候选并给每个选项附一句说明（体积/耗时/结果差别）',
    ASK_USER_CATEGORIES[2] + '——列出候选并给每个选项附一句说明（体积/耗时/结果差别）',
    ASK_USER_CATEGORIES[3] + '——列出候选并给每个选项附一句说明（体积/耗时/结果差别）',
  ])
})