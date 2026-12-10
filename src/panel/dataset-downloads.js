// @ts-check
import { join } from 'node:path'
import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { lockDataset, managedDatasetSource } from '../data/dataset-removal.js'
import { downloadability } from '../data/public-sources.js'
import { listDatasetRecords } from '../data/registry.js'
import { handleDatasetAction } from '../packages/hydrodataset/tools/dataset.logic.js'

const progressPrefix = 'HYDRO_DATA_DOWNLOAD '
const interrupted = new Set(['running', 'pausing', 'cancelling', 'cleaning'])
const phases = new Set(['resolving', 'downloading', 'extracting', 'publishing', 'registering'])

export function createDatasetDownloads(deps) {
  const { config, io } = deps
  const dir = join(config.stateRoot || config.registryDir, 'dataset-downloads')
  const entries = new Map()
  let disposed = false
  let restorePromise

  function fresh(id) {
    return {
      job: { id, path: join(config.datasetsDir, id), status: 'paused', phase: 'resolving', received: 0, total: null },
      controller: null, intent: null, save: Promise.resolve(),
    }
  }

  function persist(entry) {
    const { id } = entry.job
    const body = JSON.stringify(entry.job)
    const file = join(dir, id + '.json')
    const saved = entry.save.then(async () => {
      await io.fs.mkdir(dir)
      await io.fs.writeFile(file + '.tmp', body)
      await io.fs.rename(file + '.tmp', file)
    })
    entry.save = saved.catch((error) => io.logger?.warn?.(`hydrosystem: 下载状态未保存：${error}`))
    return saved
  }

  function restore() {
    restorePromise ??= (async () => {
      if (!(await io.fs.exists(dir))) return
      for (const name of await io.fs.readdir(dir)) {
        if (!name.endsWith('.json')) continue
        const id = name.slice(0, -5)
        if (!downloadability(id).downloadable) continue
        try {
          const saved = JSON.parse(await io.fs.readFile(join(dir, name)))
          const entry = fresh(id)
          if (saved.path !== entry.job.path) continue
          entry.job = { ...entry.job, ...saved, id, path: entry.job.path }
          if (interrupted.has(entry.job.status)) {
            entry.job.status = saved.status === 'cancelling' || saved.status === 'cleaning' ? 'cancelled' : 'paused'
            entry.job.cleaned = false
          }
          entries.set(id, entry)
        } catch (error) {
          io.logger?.warn?.(`hydrosystem: 无法读取下载记录 ${id}：${error}`)
        }
      }
    })().catch((error) => { restorePromise = null; throw error })
    return restorePromise
  }

  async function list() {
    await restore()
    return [...entries.values()].map(({ job }) => ({ ...job }))
      .sort((first, second) => (second.updatedAt ?? '').localeCompare(first.updatedAt ?? ''))
  }

  function update(entry, fields) {
    Object.assign(entry.job, fields, { updatedAt: new Date(io.now()).toISOString() })
  }

  function progressFor(entry) {
    let tail = ''
    return (chunk) => {
      if (entry.job.status !== 'running') return
      const lines = (tail + chunk).split('\n')
      tail = lines.pop().slice(-8192)
      for (const line of lines) {
        if (!line.startsWith(progressPrefix)) continue
        let progress
        try {
          progress = JSON.parse(line.slice(progressPrefix.length))
        } catch {
          continue
        }
        if (!phases.has(progress.phase)) continue
        const number = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null
        update(entry, {
          phase: progress.phase, file: typeof progress.file === 'string' ? progress.file : null,
          received: number(progress.received) ?? entry.job.received,
          total: Object.hasOwn(progress, 'total') ? number(progress.total) : entry.job.total,
          filesDone: number(progress.filesDone), filesTotal: number(progress.filesTotal),
        })
        void persist(entry).catch(() => {})
      }
    }
  }

  async function purgeCache(entry) {
    const unlock = lockDataset(config, entry.job.id)
    try {
      const path = join(entry.job.path, '_download')
      if (!(await io.fs.exists(path))) return
      const records = await listDatasetRecords(io, config.registryDir)
      const unrelated = records.items.filter((record) => record.id !== entry.job.id || record.path !== entry.job.path)
      if (records.skippedCorrupt || !(await managedDatasetSource(deps, { id: '', path }, unrelated))) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '下载缓存不在插件可删除的目录内。')
      }
      await io.fs.rm(path)
      if (!records.items.some((record) => record.path === entry.job.path)) {
        try { await io.fs.rmdir?.(entry.job.path) } catch { /* Keep the directory if it still has files. */ }
      }
    } finally {
      unlock()
    }
  }

  async function run(entry) {
    const { id } = entry.job
    const controller = entry.controller
    const onStderr = progressFor(entry)
    try {
      await persist(entry)
      const result = await handleDatasetAction({ action: 'download', dataset: id, confirm: true, resume: true }, {
        ...deps, downloadOptions: { signal: controller.signal, onStderr },
      })
      update(entry, {
        status: 'completed', received: result.downloaded.bytes, total: result.downloaded.bytes,
        file: null, error: null, message: result.hints?.[0] ?? null, registered: Boolean(result.registered),
      })
    } catch (error) {
      if (controller.signal.aborted) {
        if (entry.intent === 'purge') {
          try {
            await purgeCache(entry)
            update(entry, { cleaned: true, received: 0 })
          } catch (failure) {
            update(entry, { error: failure.message ?? String(failure) })
          }
        }
        update(entry, { status: entry.intent === 'pause' ? 'paused' : 'cancelled', file: null })
      } else {
        update(entry, { status: 'failed', error: error.message ?? String(error) })
      }
    } finally {
      entry.controller = null
      entry.intent = null
      await persist(entry).catch(() => {})
    }
  }

  async function command(input) {
    await restore()
    const { dataset: id, action } = input ?? {}
    const cleanup = input?.cleanup === true
    if (disposed || typeof id !== 'string' || !downloadability(id).downloadable) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择支持自动下载的公开数据集。')
    }
    const existing = entries.get(id)
    let entry = existing ?? fresh(id)
    if (action === 'start' || action === 'resume') {
      if (input.confirm !== true) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请确认数据集和下载位置。')
      if (entry.controller || interrupted.has(entry.job.status)) return { ...entry.job }
      if (entry.job.status === 'completed') {
        if (action !== 'start' || await io.fs.exists(entry.job.path)) {
          throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这个下载已完成。')
        }
        if (entries.get(id) !== existing) return { ...entries.get(id).job }
        entry = fresh(id)
      }
      entries.set(id, entry)
      update(entry, { status: 'running', phase: 'resolving', file: null, error: null, cleaned: false })
      entry.controller = new AbortController()
      void run(entry)
      return { ...entry.job }
    }
    if (action !== 'pause' && action !== 'cancel') {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '不支持的下载操作。')
    }
    const finalizing = entry.controller && ['publishing', 'registering'].includes(entry.job.phase)
    if (entry.job.status === 'completed' || finalizing) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '正在保存或已完成，请在数据集详情中管理已保存文件。')
    }
    if (cleanup && (action !== 'cancel' || input.confirmDelete !== true)) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '删除下载文件需要再次确认。')
    }
    if (!existing) {
      if (action === 'pause') {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '没有找到可操作的下载任务或缓存。')
      }
      // 取消（不勾选清理）只是把这条未完成的下载标记为已取消，不需要缓存还在；
      // 否则缓存被手动清掉或快照过期时，界面上的「取消」会点了报错（死胡同）。
      const hasCache = await io.fs.exists(join(entry.job.path, '_download'))
      if (!hasCache && cleanup) {
        throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '没有找到可清理的下载缓存，可能已被清理。')
      }
      if (entries.has(id)) return command(input)
    }
    if (entry.controller) {
      if (entry.job.status !== 'running') return { ...entry.job }
      entry.intent = action === 'pause' ? 'pause' : cleanup ? 'purge' : 'cancel'
      update(entry, { status: action === 'pause' ? 'pausing' : cleanup ? 'cleaning' : 'cancelling', error: null })
      entry.controller.abort()
      void persist(entry).catch(() => {})
    } else if (action === 'cancel') {
      if (entry.job.status === 'cleaning') return { ...entry.job }
      entries.set(id, entry)
      update(entry, { status: cleanup ? 'cleaning' : 'cancelled', error: null })
      if (cleanup) {
        try {
          await purgeCache(entry)
          update(entry, { cleaned: true, received: 0 })
        } catch (error) {
          update(entry, { error: error.message ?? String(error) })
        } finally {
          update(entry, { status: 'cancelled' })
        }
      }
      await persist(entry).catch(() => {})
    }
    return { ...entry.job }
  }

  return {
    list, command,
    dispose() {
      disposed = true
      for (const entry of entries.values()) {
        if (entry.job.status !== 'running') continue
        entry.intent = 'pause'
        entry.controller?.abort()
      }
    },
  }
}
