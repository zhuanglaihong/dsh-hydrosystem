// @ts-check
/**
 * data/prompt-section.js — 把能力说明注册成一段系统提示（`systemPrompt.section`）。
 *
 * 为什么需要它：工具只有在模型**决定调用**时才出现在上下文里；而「用户不会说工具名、
 * 模糊意图该怎么起手」这件事必须**每轮都在**，否则模型会反问用户「你要用哪个工具」。
 * 用户明确要求过不要预设用户输入工具名指令，所以这段说明是给模型看的，不是给用户看的。
 *
 * 为什么单独成文件（不在 `src/index.js` 里）：`src/index.js` 会 import `config.js`，
 * 而 `config.js` 依赖 `@deepseek-ai/schemastery`（宿主提供、仓库无 node_modules）——
 * 放在 index 里就没法单测。本文件只依赖 onboarding 常量，可独立 import。
 *
 * 三个防御（都来自真实事故：激活期抛错 = 9 个工具全部消失）：
 *   - `systemPrompt` 是可选服务（精简组合里可能没有）→ 拿不到返回 null，不报错；
 *   - `section()` 抛错（同名节已有、order 非法）→ 只 warn，绝不让插件激活失败；
 *   - 返回值本身就是 Cordis 的 effect 清理函数，直接进 disposers。
 *
 * @module dsh-hydrosystem/data/prompt-section
 */

import {
  HYDRO_PROMPT,
  PROMPT_SECTION_FALLBACK_ORDER,
  PROMPT_SECTION_NAME,
} from './onboarding.js'

/**
 * 宿主 `SECTION_ORDERS` 里第一个「本插件该排在它之后」的名字。
 *
 * 内置工具节是 1000（TOOL_BASH）… 3000（TOOL_COMPUTER_USE），3100 起是 MCP。
 * 取最后一个内置工具节再 +50，让能力说明紧跟内置工具说明之后、MCP 之前。
 */
const ANCHOR_SECTION = 'TOOL_COMPUTER_USE'

/** 与锚点节之间留的间隔（宿主节之间普遍用 50/100 的间隔）。 */
const ORDER_GAP = 50

/**
 * @typedef {object} PromptSectionLike
 * @property {string} name
 * @property {number} order
 * @property {string} text
 */

/**
 * @typedef {object} PromptRegistryLike
 * @property {(section: PromptSectionLike) => () => void} section
 * @property {(name: string) => number | undefined} [getSectionOrder]
 */

/**
 * 把本插件的能力说明注册成一段系统提示。
 *
 * @param {any} ctx - cordis Context。
 * @param {{warn?: Function}} [logger]
 * @returns {(() => void) | null} 清理函数；无法注册时 null。
 */
export function registerPromptSection(ctx, logger) {
  const registry = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (registry === undefined || registry === null || typeof registry.section !== 'function') {
    logger?.warn?.(
      'hydrosystem: 宿主没有 systemPrompt 服务，跳过能力说明注入（工具本身仍可用，只是模型需要自己发现它们）。',
    )
    return null
  }

  let order = PROMPT_SECTION_FALLBACK_ORDER
  try {
    if (typeof registry.getSectionOrder === 'function') {
      const anchor = registry.getSectionOrder(ANCHOR_SECTION)
      if (typeof anchor === 'number' && Number.isFinite(anchor)) {
        order = anchor + ORDER_GAP
      }
    }
  } catch {
    // 名字不存在时宿主会抛，用兜底值即可
  }

  try {
    return registry.section({
      name: PROMPT_SECTION_NAME,
      order,
      text: HYDRO_PROMPT,
    })
  } catch (error) {
    logger?.warn?.(
      `hydrosystem: 注入能力说明失败（不影响工具）：${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}