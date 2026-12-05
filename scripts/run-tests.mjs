// @ts-check
/**
 * 用 `node --test` 跑测试，并让**子进程**也拿到 `@deepseek-ai/dsh-tools` 的测试替身。
 *
 * 为什么需要这层包装：
 *   - 工具层源码 `import { defineTool } from '@deepseek-ai/dsh-tools'`，仓库零 npm 依赖，
 *     所以测试时用 `test/shims/register-dsh-tools.mjs` 把裸包名映射到本地替身；
 *   - Node 22 的测试运行器会把每个测试文件**fork 成子进程**，而 `node --import <shim>`
 *     只作用于父进程 → 子进程里 `Cannot find package '@deepseek-ai/dsh-tools'`（Node 26
 *     不 fork，所以本地一直是绿的）；
 *   - `NODE_OPTIONS` 会被子进程继承，因此把它设在环境里再起子进程，父子都装上替身。
 *
 * 用法：`node scripts/run-tests.mjs <glob>`（默认 glob 就是 npm test 用的那个）。
 */
import { spawnSync } from 'node:child_process'

// 直接用 URL：`new URL(...).pathname` 在 Windows 上是 `/D:/...`，再转 file URL 会拼坏
const shim = new URL('../test/shims/register-dsh-tools.mjs', import.meta.url).href
const args = process.argv.slice(2)
const target = args.length > 0 ? args : ['test/**/*.test.mjs']

const inherited = process.env.NODE_OPTIONS ?? ''
const nodeOptions = `${inherited} --import=${shim}`.trim()

const result = spawnSync(process.execPath, ['--test', ...target], {
  stdio: 'inherit',
  env: { ...process.env, NODE_OPTIONS: nodeOptions },
})

process.exit(result.status ?? 1)
