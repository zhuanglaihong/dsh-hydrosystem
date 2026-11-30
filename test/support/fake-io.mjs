// @ts-check
/**
 * 测试用最小 io 假实现（内存文件系统）。
 *
 * 只实现 specs/01 §io 契约里被测模块真正用到的方法，行为向真实 fs 看齐：
 *   - `exists` 同时认文件与目录；
 *   - `readFile` 缺文件抛 ENOENT（不是返回空串，否则"损坏"用例测不出来）；
 *   - 所有写操作都记进 `ops`，供「不得写盘」这类断言使用；
 *   - `stat` 对目录返回 isDirectory=true、对文件返回 size=内容字节长度。
 *
 * **不用于生产**：不为性能优化，只为可断言。
 */

import path from 'node:path'

/**
 * @typedef {object} FakeIoOptions
 * @property {Record<string, string>} [files] - 初始文件（绝对路径 → 文本）。
 * @property {string[]} [dirs] - 初始目录（绝对路径）。
 * @property {Record<string, unknown>} [json] - 便捷入口：路径 → 会被 JSON.stringify 的对象。
 * @property {number} [nowMs] - `io.now()` 返回值。
 * @property {Record<string, string>} [env] - `io.env`。
 */

/**
 * 建一个内存 fs 假 io。
 * @param {FakeIoOptions} [options]
 * @returns {any} 满足被测模块所需最小 io 契约的对象。
 */
export function createFakeIo(options = {}) {
  /** @type {Map<string, string>} */
  const files = new Map(Object.entries(options.files ?? {}))
  for (const [filePath, value] of Object.entries(options.json ?? {})) {
    files.set(filePath, JSON.stringify(value, null, 2))
  }
  /** @type {Set<string>} */
  const dirs = new Set()
  /** @type {{op: string, args: string[]}[]} */
  const ops = []
  const nowMs = options.nowMs ?? 1_700_000_000_000

  /**
   * 递归登记父目录（真实 mkdir -p 语义）。
   * @param {string} target
   */
  function addDir(target) {
    const parts = target.split(path.sep)
    for (let i = 1; i <= parts.length; i += 1) {
      const partial = parts.slice(0, i).join(path.sep) || path.sep
      if (partial !== '') dirs.add(partial)
    }
  }

  for (const filePath of files.keys()) addDir(path.dirname(filePath))
  for (const dir of options.dirs ?? []) addDir(dir)

  const io = {
    files,
    dirs,
    ops,
    addDir,
    platform: 'linux',
    arch: 'x64',
    env: options.env ?? {},
    now: () => nowMs,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    fs: {
      /** @param {string} p */
      async exists(p) {
        return files.has(p) || dirs.has(p)
      },
      /** @param {string} p */
      async readFile(p) {
        if (!files.has(p)) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: 'ENOENT' })
        return /** @type {string} */ (files.get(p))
      },
      /** @param {string} p @param {string} text */
      async writeFile(p, text) {
        ops.push({ op: 'writeFile', args: [p] })
        files.set(p, text)
        addDir(path.dirname(p))
      },
      /** @param {string} p */
      async mkdir(p) {
        ops.push({ op: 'mkdir', args: [p] })
        addDir(p)
      },
      /** @param {string} p */
      async rm(p) {
        ops.push({ op: 'rm', args: [p] })
        files.delete(p)
        for (const key of [...files.keys()]) if (key.startsWith(p + path.sep)) files.delete(key)
        for (const dir of [...dirs]) if (dir === p || dir.startsWith(p + path.sep)) dirs.delete(dir)
      },
      /** @param {string} from @param {string} to */
      async rename(from, to) {
        ops.push({ op: 'rename', args: [from, to] })
        if (files.has(from)) {
          files.set(to, /** @type {string} */ (files.get(from)))
          files.delete(from)
        }
        addDir(path.dirname(to))
      },
      /** @param {string} p */
      async readdir(p) {
        if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
        const names = new Set()
        const prefix = p.endsWith(path.sep) ? p : p + path.sep
        for (const dir of dirs) {
          if (dir === p || !dir.startsWith(prefix)) continue
          names.add(dir.slice(prefix.length).split(path.sep)[0])
        }
        for (const file of files.keys()) {
          if (!file.startsWith(prefix)) continue
          names.add(file.slice(prefix.length).split(path.sep)[0])
        }
        return [...names]
      },
      /** @param {string} p */
      async stat(p) {
        const prefix = p.endsWith(path.sep) ? p : p + path.sep
        if (dirs.has(p)) return { size: 0, mtimeMs: nowMs, isFile: false, isDirectory: true }
        if (files.has(p)) {
          const text = /** @type {string} */ (files.get(p))
          return { size: Buffer.byteLength(text, 'utf8'), mtimeMs: nowMs, isFile: true, isDirectory: false }
        }
        // 目录存在但没显式登记：只要里面有东西就算存在
        for (const key of [...files.keys(), ...dirs]) {
          if (key.startsWith(prefix)) return { size: 0, mtimeMs: nowMs, isFile: false, isDirectory: true }
        }
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      },
    },
    async run() {
      throw new Error('fake io: run() 未实现，本文件的用例不应调用子进程')
    },
  }
  return io
}

/**
 * 只取某个文件路径的写操作次数（断言「不得写盘」用）。
 * @param {any} io
 * @param {string} filePath
 * @returns {number}
 */
export function writeCount(io, filePath) {
  return /** @type {{op: string, args: string[]}[]} */ (io.ops ?? []).filter(
    (op) => op.op === 'writeFile' && op.args[0] === filePath,
  ).length
}