// @ts-check
/**
 * artifacts/mirror.js — 工作区镜像（PLAN §5.6）。
 *
 * 全局产物库是唯一权威副本；工作区镜像只是「让用户能在仓库里直接看到图」的
 * 便利副本。因此本模块的三条铁律：
 *   1. **失败不影响主流程**：镜像出错只写 warnings，绝不让工具调用失败。
 *   2. 只镜像 `classes.js` 中 `mirror: true` 的类（当前只有 plot）。
 *   3. 镜像目录不存在时自动创建，并写入只含 `.dsh-hydrosystem/` 的 `.gitignore`。
 *
 * 镜像路径：`<workspace>/.dsh-hydrosystem/plots/<dataset>/<basin>/<kind>-<key8>.png`
 *
 * @module dsh-hydrosystem/artifacts/mirror
 */

/**
 * 镜像输入。
 * @typedef {object} MirrorInput
 * @property {LayoutConfigLike} config - 配置（mirrorPlots / mirrorDir 已生效）。
 * @property {ArtifactMetaLike} meta - 刚提交的产物 meta。
 * @property {string} artifactDir - 产物槽位目录的绝对路径。
 * @property {string|null} workspaceRoot - 当前会话工作区根；null 时跳过镜像。
 * @property {boolean} [enabled] - 配置开关；false 时直接返回未镜像。
 */

/**
 * 配置文件的最小形状（避免跨模块 typedef 耦合）。
 * @typedef {object} LayoutConfigLike
 * @property {string} dataRoot
 * @property {string} [mirrorDir]
 */

/**
 * 产物 meta 的最小形状。
 * @typedef {object} ArtifactMetaLike
 * @property {string} artifactId
 * @property {string} class
 * @property {string} kind
 * @property {string} dataset
 * @property {string[]} basins
 * @property {Array<{ name: string, bytes: number }>} files
 */

/**
 * 镜像结果。
 * @typedef {object} MirrorResult
 * @property {boolean} mirrored - 是否真的复制了文件。
 * @property {string} [workspacePath] - 镜像后的绝对路径（多图时为首图）。
 * @property {string[]} warnings - 失败原因或跳过原因，需原样透传。
 */

/**
 * 把一个产物镜像到会话工作区。
 *
 * 行为：读取类策略 → 类不镜像则跳过 → 只复制图片类文件（png/jpg/svg/webp）
 * → 目标同名文件大小一致则跳过（幂等）→ 失败只记 warning。
 *
 * @param {MirrorInput} input - 产物槽位、meta 与工作区根。
 * @returns {Promise<MirrorResult>} 是否镜像、镜像路径与 warnings。
 */
export async function mirrorArtifact(input) {
  throw new Error('not implemented: mirror/mirrorArtifact')
}