// @ts-check
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { runDatasetSurvey, surveyRecord } from '../data/dataset-survey.js'

const kinds = ['check_integrity', 'check_usability']
const prefix = 'HYDRO_DATA_AUDIT '

export function createDatasetAudits(deps) {
  const { config, io } = deps
  const measurements = new Map()
  const active = new Map()
  const storage = typeof config.stateRoot === 'string' ? join(config.stateRoot, 'dataset-audits') : null

  function keyFor(record) {
    return createHash('sha256').update(JSON.stringify([record.id, record.path, record.reader, record.updatedAt])).digest('hex')
  }

  async function sizeFor(record) {
    if (!record?.path) return null
    const key = record.path
    const cached = measurements.get(key)
    if (cached && io.now() - cached.at < 120_000) return cached.value
    const value = runDatasetSurvey('size', { dataset: record.id }, deps, { record }).then((size) => size.bytes)
    measurements.set(key, { at: io.now(), value })
    return value
  }

  function fileOf(key, kind) {
    return storage ? join(storage, key + '-' + kind + '.json') : null
  }

  async function readAudit(key, kind) {
    const live = active.get(key)
    if (live?.kind === kind) return live.state
    const file = fileOf(key, kind)
    if (!file) return null
    try {
      return JSON.parse(await io.fs.readFile(file))
    } catch {
      return null
    }
  }

  async function status(dataset) {
    const key = keyFor(await surveyRecord(dataset, deps))
    const [integrity, usability] = await Promise.all(kinds.map((kind) => readAudit(key, kind)))
    return { integrity, usability }
  }

  async function start(input) {
    const { dataset, kind, timeRange } = input ?? {}
    if (!kinds.includes(kind)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '请选择完整性核查或可用性核查。')
    const record = await surveyRecord(dataset, deps)
    const key = keyFor(record)
    if (active.has(key)) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '该数据集已有核查在进行。')
    if (active.size >= 2) throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '已有两个数据集在核查，请稍后再启动。')
    const controller = new AbortController()
    const job = { kind, controller, state: { status: 'running', done: 0, total: null } }
    active.set(key, job)
    let pending = ''
    const onStderr = (chunk) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop().slice(-4096)
      for (const line of lines) {
        if (!line.startsWith(prefix)) continue
        try {
          const { done, total } = JSON.parse(line.slice(prefix.length))
          if (Number.isInteger(done) && Number.isInteger(total) && done >= 0 && done <= total) {
            job.state = { ...job.state, done, total }
          }
        } catch {
          // Other stderr text has no effect on progress.
        }
      }
    }
    void (async () => {
      try {
        const result = await runDatasetSurvey(kind, { dataset, timeRange }, deps, {
          record, python: { signal: controller.signal, onStderr },
        })
        job.state = { status: 'done', at: new Date(io.now()).toISOString(), result }
      } catch (error) {
        job.state = { status: 'failed', at: new Date(io.now()).toISOString(), message: error.message ?? String(error) }
      }
      const file = fileOf(key, kind)
      if (!file || controller.signal.aborted) {
        active.delete(key)
        return
      }
      try {
        await io.fs.mkdir(storage)
        await io.fs.writeFile(file + '.tmp', JSON.stringify(job.state), 'utf8')
        await io.fs.rename(file + '.tmp', file)
      } catch (error) {
        io.logger?.warn?.(`hydrosystem: 未能保存数据集核查结果：${error}`)
      } finally {
        active.delete(key)
      }
    })()
    return job.state
  }

  return {
    sizeFor, status, start,
    map: (dataset) => runDatasetSurvey('basin_map', { dataset }, deps),
    dispose: () => { for (const job of active.values()) job.controller.abort() },
  }
}
