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
import { copyFile, lstat, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * 单次子进程输出的内存上限（字节）。
 *
 * 64 MiB 而不是 8 MiB：合法信封可以很大——10 万列的 `hydro_inspect` 体检结果就有
 * 19 MB（specs/06 §2.2 没有列数上限）。旧值会把这类合法输出**静默截断**成半个
 * JSON，下游只能报"无法解析信封"，完全看不出真实原因。
 *
 * 仍保留上限防止 OOM；但**超限必须抛错**而不是截断（specs/06 §4 边界条款 B15）。
 */
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024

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
    extraEnv = {},
  } = options

  // 必须 `bind(logger)`：DSH 的 ctx.logger 是 cordis LoggerService，其方法靠 `this`
  // 取自身字段。解构出来直接调用会 `this` 丢失 → `TypeError: this is not a function`，
  // 而且它发生在装配失败的 catch 里，会把真正的装配错误掩盖掉。
  const log = {
    info: typeof logger.info === 'function' ? logger.info.bind(logger) : () => {},
    warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : () => {},
    debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : () => {},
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
       * 读原始字节（不按 UTF-8 解码）。
       *
       * 产物的 sha256 指纹要用它：若用 `readFile(path,'utf8')` 去哈希二进制
       * （如 .npz），字节会被解码/替换，指纹就不等于文件内容。
       * @param {string} path
       * @returns {Promise<Buffer>}
       */
      readFileBytes: (path) => readFile(path),
      /**
       * 复制文件（镜像与跨设备 rename 回退用）。
       * @param {string} from
       * @param {string} to
       */
      copyFile: (from, to) => copyFile(from, to),
      /**
       * @param {string} path
       * @param {string} text
       */
      writeFile: (path, text) => writeFile(path, text, 'utf8'),
      /** @param {string} path */
      mkdir: (path) => mkdir(path, { recursive: true }),
      /** @param {string} path */
      rm: (path) => rm(path, { recursive: true, force: true }),
      rmdir,
      rename,
      /**
       * 解析符号链接到真实路径。
       *
       * 瘦身清理（specs/04 §3.2 5c）用它证明"没有跟随逃逸出 site-packages 的链接"；
       * 路径不存在时抛 ENOENT，由调用方降级处理。
       * @param {string} target
       */
      realpath: (target) => realpath(target),
      lstat,
      /**
       * 相对前缀在系统临时目录下使用。绝对前缀用于需要同卷移动的暂存目录。
       * @param {string} prefix
       */
      mkdtemp: (prefix) => mkdtemp(isAbsolute(prefix) ? prefix : join(tmpdir(), prefix)),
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
     * @param {{timeoutMs?: number, signal?: AbortSignal, onStderr?: (chunk: string) => void}} [opts]
     */
    run(argv, opts = {}) {
      const { timeoutMs = 0, signal, onStderr } = opts
      const [command, ...args] = argv
      if (command === undefined) return Promise.reject(new Error('run 缺少可执行文件'))
      // 预检取消（审阅 P0-3）：signal 已 aborted 时 'abort' 事件不会再触发，
      // 照常 spawn 会让子进程跑满。这里直接以 aborted 结果返回，一个进程都不起。
      if (signal?.aborted === true) {
        return Promise.resolve({ code: null, stdout: '', stderr: '', aborted: true })
      }

      return new Promise((resolve, reject) => {
        /** @type {import('node:child_process').ChildProcess} */
        let child
        try {
          child = spawn(command, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: {
              ...process.env,
              // 插件注入的固定环境（如 MPLCONFIGDIR）：必须在所有子进程间一致，
              // 否则 matplotlib 每次都会重建字体缓存（数十秒）并打印警告，
              // 既拖慢调用，也会让"环境校验"因超时被误判为失败。
              ...extraEnv,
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
        let stdoutBytes = 0
        let stderrBytes = 0
        let overflow = false
        let settled = false
        let timedOut = false
        let aborted = false

        const timer = timeoutMs > 0
          ? setTimeout(() => {
            timedOut = true
            terminateChild(child, { platform })
          }, timeoutMs)
          : undefined
        if (timer !== undefined && typeof timer.unref === 'function') timer.unref()

        const onAbort = () => {
          aborted = true
          terminateChild(child, { platform })
        }
        signal?.addEventListener('abort', onAbort, { once: true })

        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }

        const overflowError = () => {
          const error = new Error(
            `Python 输出超过 ${formatMiB(MAX_CAPTURE_BYTES)}（已收到 ${formatMiB(stdoutBytes)}），`
            + '已中止本次调用；请缩小输入或减少列数后重试。',
          )
          error.code = 'EOUTPUTLIMIT'
          error.details = {
            limitBytes: MAX_CAPTURE_BYTES,
            receivedBytes: stdoutBytes,
            hint: '缩小输入或减少列（用 maxInputBytes / timeRange 切片，或减 valueColumns）；本上限是防止 OOM 的保护，不是可调参数。',
          }
          return error
        }

        child.stdout?.on('data', (chunk) => {
          if (overflow) return
          stdoutBytes += chunk.length
          if (stdoutBytes > MAX_CAPTURE_BYTES) {
            // 超限：立刻停掉子进程并标记，close 时抛明确错误（绝不返回半个 JSON）。
            overflow = true
            stdout = ''
            terminateChild(child, { platform })
            return
          }
          stdout += chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk) => {
          if (overflow) return
          const text = chunk.toString('utf8')
          if (onStderr) {
            try { onStderr(text) } catch (error) { log.warn('hydrosystem: 读取子进程进度失败：' + error) }
          }
          stderrBytes += chunk.length
          if (stderrBytes > MAX_CAPTURE_BYTES) return
          stderr += text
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
          if (overflow) {
            reject(overflowError())
            return
          }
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
 * 字节数 → 人类可读的 MiB 文本。
 *
 * @param {number} bytes
 * @returns {string}
 */
function formatMiB(bytes) {
  return `${(Number(bytes) / (1024 * 1024)).toFixed(1)} MiB`
}


/**
 * 终止子进程（跨平台）。
 *
 * 为什么不能只 `child.kill('SIGKILL')`：
 *   - Windows 没有 POSIX 信号语义，`kill()` 只终止**直接子进程**，杀不掉它的
 *     子进程树（比如 python 再拉起 pip / 后端进程）；
 *   - 超时/取消时必须整棵树退出，否则残留进程会一直占着 venv 文件句柄。
 *
 * 因此 win32 走 `taskkill /pid <pid> /T /F`（/T 整棵树），其余平台用 SIGKILL；
 * 两条路径都吞掉异常——终止失败不应掩盖真正的超时/取消错误。
 *
 * @param {{ kill?: (signal?: string) => boolean, pid?: number }} child
 * @param {{ platform?: string, spawnFn?: Function }} [options]
 */
export function terminateChild(child, options = {}) {
  const platform = options.platform ?? process.platform
  const spawnFn = options.spawnFn ?? spawn
  if (platform === 'win32' && typeof child?.pid === 'number') {
    try {
      const killer = spawnFn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      // 与主进程解耦：杀进程失败不能拖住事件循环
      killer?.on?.('error', () => {})
    } catch {
      /* 回退到 kill() */
    }
  }
  try {
    child?.kill?.('SIGKILL')
  } catch {
    /* 进程可能已退出 */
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
