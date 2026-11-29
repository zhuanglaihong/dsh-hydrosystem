// @ts-check
/**
 * bridge/node-io.js — 生产环境 I/O 适配器（specs/01b §8）。
 *
 * 全仓库**只有本文件**直接接触 `node:fs` 与 `node:child_process`。
 * 其余模块一律经注入的 `io` 使用 I/O，从而可在零依赖、零进程的单元测试中
 * 覆盖超时、取消、清理、锁竞争等难以真实复现的分支。
 *
 * @module dsh-hydrosystem/bridge/node-io
 */

import { spawn } from 'node:child_process'
import { mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 单次子进程输出的内存上限（字节），超出后停止累积，防止 OOM。 */
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024

/**
 * @typedef {object} NodeIoOptions
 * @property {{info?: (m: string) => void, warn?: (m: string) => void, debug?: (m: string) => void}} [logger]
 * @property {string} [platform]
 * @property {string} [arch]
 * @property {Record<string, string|undefined>} [env]
 */

/**
 * 创建生产 I/O 实现。
 *
 * @param {NodeIoOptions} [options]
 * @returns {{
 *   fs: object, run: Function, now: () => number,
 *   logger: {info: Function, warn: Function, debug: Function},
 *   platform: string, arch: string, env: Record<string, string|undefined>, mkdtemp: Function
 * }}
 */
export function createNodeIo(options = {}) {
  const {
    logger = {},
    platform = process.platform,
    arch = process.arch,
    env = process.env,
  } = options

  const log = {
    info: typeof logger.info === 'function' ? logger.info : () => {},
    warn: typeof logger.warn === 'function' ? logger.warn : () => {},
    debug: typeof logger.debug === 'function' ? logger.debug : () => {},
  }

  return {
    fs: {
      /**
       * @param {string} path
       * @returns {Promise<boolean>}
       */
      async exists(path) {
        try {
          await stat(path)
          return true
        } catch (error) {
          if (codeOf(error) === 'ENOENT') return false
          throw error
        }
      },
      /** @param {string} path */
      readFile: (path) => readFile(path, 'utf8'),
      /**
       * @param {string} path
       * @param {string} text
       */
      writeFile: (path, text) => writeFile(path, text, 'utf8'),
      /** @param {string} path */
      mkdir: (path) => mkdir(path, { recursive: true }),
      /** @param {string} path */
      rm: (path) => rm(path, { recursive: true, force: true }),
      rename,
      /**
       * 解析符号链接到真实路径。
       *
       * 瘦身清理（specs/04 §3.2 5c）用它证明"没有跟随逃逸出 site-packages 的链接"；
       * 路径不存在时抛 ENOENT，由调用方降级处理。
       * @param {string} target
       */
      realpath: (target) => realpath(target),
      /**
       * 在系统临时目录下创建唯一目录。
       * @param {string} prefix
       */
      mkdtemp: (prefix) => mkdtemp(join(tmpdir(), prefix)),
      /**
       * @param {string} path
       * @returns {Promise<{mtimeMs: number, isDirectory: boolean, isFile: boolean, size: number}>}
       */
      async stat(path) {
        const info = await stat(path)
        return {
          mtimeMs: info.mtimeMs,
          isDirectory: info.isDirectory(),
          isFile: info.isFile(),
          size: info.size,
        }
      },
      /** @param {string} path */
      readdir: (path) => readdir(path),
      /**
       * 独占创建锁文件。
       *
       * `acquired:false` 时返回现有锁的 mtime，交由调用方判断是否 stale
       * （判定必须用注入的 `io.now()`，保证测试可控）。
       *
       * @param {string} path
       */
      async lock(path) {
        try {
          const handle = await open(path, 'wx')
          let released = false
          return {
            acquired: true,
            async release() {
              if (released) return
              released = true
              try {
                await handle.close()
              } catch {
                /* 关闭失败不阻塞释放 */
              }
              try {
                await rm(path, { force: true })
              } catch {
                /* 锁文件可能已被清理 */
              }
            },
          }
        } catch (error) {
          if (codeOf(error) !== 'EEXIST') throw error
          let mtimeMs = 0
          try {
            mtimeMs = (await stat(path)).mtimeMs
          } catch {
            /* 竞争者刚释放：按 stale 处理 */
            mtimeMs = 0
          }
          return { acquired: false, mtimeMs }
        }
      },
    },

    /**
     * 起子进程并收集输出。
     *
     * 拒绝（reject）仅用于**进程无法启动**；脚本自身失败通过 `code` 返回，
     * 由调用方按信封判定。
     *
     * @param {string[]} argv
     * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
     */
    run(argv, opts = {}) {
      const { timeoutMs = 0, signal } = opts
      const [command, ...args] = argv
      if (command === undefined) return Promise.reject(new Error('run 缺少可执行文件'))

      return new Promise((resolve, reject) => {
        /** @type {import('node:child_process').ChildProcess} */
        let child
        try {
          child = spawn(command, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: {
              ...process.env,
              // 不缓冲输出，否则超时/崩溃时拿不到半截诊断信息
              PYTHONUNBUFFERED: '1',
              PYTHONIOENCODING: 'utf-8',
              // 关键防护（真机踩坑）：默认情况下 Python 会把**脚本所在目录**插到
              // sys.path[0]，于是同目录下任何与标准库同名的文件都会劫持 import
              // （我们曾用 inspect.py 命名工具脚本，导致 numpy 内部
              //  `import inspect` 拿到我们的文件，报 cleandoc 缺失）。
              // PYTHONSAFEPATH=1 关闭该行为；Python 3.10 会忽略此变量，3.11+ 生效。
              PYTHONSAFEPATH: '1',
            },
          })
        } catch (error) {
          reject(error)
          return
        }

        let stdout = ''
        let stderr = ''
        let settled = false
        let timedOut = false
        let aborted = false

        const timer = timeoutMs > 0
          ? setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
          }, timeoutMs)
          : undefined
        if (timer !== undefined && typeof timer.unref === 'function') timer.unref()

        const onAbort = () => {
          aborted = true
          child.kill('SIGKILL')
        }
        signal?.addEventListener('abort', onAbort, { once: true })

        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }

        child.stdout?.on('data', (chunk) => {
          if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk) => {
          if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8')
        })

        child.once('error', (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        })

        child.once('close', (code) => {
          if (settled) return
          settled = true
          cleanup()
          resolve({
            code,
            stdout,
            stderr,
            ...(timedOut ? { timedOut: true } : {}),
            ...(aborted ? { aborted: true } : {}),
          })
        })
      })
    },

    now: () => Date.now(),
    logger: log,
    platform,
    arch,
    env,
  }
}

/**
 * @param {unknown} error
 * @returns {unknown}
 */
function codeOf(error) {
  return typeof error === 'object' && error !== null && 'code' in error
    ? /** @type {{code: unknown}} */ (error).code
    : undefined
}