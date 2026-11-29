// @ts-check
/**
 * artifacts/prune.js — 产物库保留期清理（PLAN §5.7）。
 *
 * 执行时机：插件激活后异步跑一次（`ctx.effect` 内启动，不阻塞加载）
 *          + `hydro_workspace({ action: 'prune' })`。
 *
 * 规则：按类的 `ttlDays` / `keepPerKey` 删除；`ttlDays: null` 的类（未来的
 *      calibrate / model）**永远跳过**。
 *
 * 安全约束（任何一条不满足就跳过该目录，绝不删）：
 *   - 只处理 `<dataRoot>/artifacts/` 下、符合本仓库布局（4~5 段）的目录
 *   - 目录内必须有可读的 meta.json；无 meta 的目录视为损坏，只告警不删
 *   - 清理失败静默（写日志），下次再试，不向用户抛错
 *   - 清理状态记入 `<stateRoot>/prune-state.json`，避免每次激活全量扫描
 *
 * @module dsh-hydrosystem/artifacts/prune
 */

/**
 * 清理输入。
 * @typedef {object} PruneInput
 * @property {LayoutConfigLike} config - 配置（dataRoot / stateRoot）。
 * @property {string} [dataset] - 只清理该数据集。
 * @property {string} [className] - 只清理该产物类。
 * @property {string} [now] - 注入当前时间（ISO 8601），便于测试。
 * @property {boolean} [dryRun] - true 时只计算不删除，供 `workspace prune` 预演。
 */

/**
 * 配置的最小形状。
 * @typedef {object} LayoutConfigLike
 * @property {string} dataRoot
 * @property {string} stateRoot
 * @property {Record<string, number>} [retention] - 配置层对 TTL 的覆盖（天）。
 */

/**
 * 单条删除记录。
 * @typedef {object} PrunedArtifact
 * @property {string} artifactId - 被删除的产物 id。
 * @property {string} className - 产物类。
 * @property {number} bytes - 释放的字节数。
 * @property {string} reason - `'ttl'`（超期）或 `'keepPerKey'`（同 key 份数超限）。
 */

/**
 * 清理结果。
 * @typedef {object} PruneResult
 * @property {boolean} dryRun - 是否预演模式。
 * @property {PrunedArtifact[]} deleted - 被删除（或 dryRun 下将被删除）的产物。
 * @property {number} skipped - 因策略跳过（ttlDays 为 null、meta 损坏等）的目录数。
 * @property {number} bytesFreed - 释放的总字节数。
 * @property {string[]} warnings - 非致命问题（如某目录 meta 不可读）。
 */

/**
 * 按类策略清理过期产物。
 *
 * 顺序建议：先按 `keepPerKey` 收敛同一 key 的历史版本，再按 `ttlDays` 删超期目录；
 * 这样"最近重建过"的产物不会因原 key 的旧时间戳被误删。
 *
 * @param {PruneInput} input - 范围限定、注入时间与 dryRun 开关。
 * @returns {Promise<PruneResult>} 删除清单、跳过数与释放空间。
 */
export async function pruneArtifacts(input) {
  throw new Error('not implemented: prune/pruneArtifacts')
}