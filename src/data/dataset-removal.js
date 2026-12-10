// @ts-check
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ERROR_CODES, HydroToolError } from '../bridge/errors.js'
import { listDatasetRecords, removeDatasetRecord } from './registry.js'

const operations = new Set()

export function lockDataset(config, id) {
  const key = join(config.registryDir, id)
  if (operations.has(key)) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, `数据集 ${id} 正在下载、登记、核查或删除，请等当前操作结束。`)
  }
  operations.add(key)
  return () => operations.delete(key)
}

function contains(parent, path) {
  const rel = relative(parent, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

function overlaps(first, second) {
  return contains(first, second) || contains(second, first)
}

/** Only a dataset directory inside the plugin's data root is eligible for source deletion. */
export async function managedDatasetSource({ io, config }, record, records) {
  if (!isAbsolute(config.hydrosystemRoot || '') || !isAbsolute(config.datasetsDir || '') ||
      typeof record.path !== 'string' || !isAbsolute(record.path)) return null
  const root = resolve(config.datasetsDir)
  const repository = resolve(config.hydrosystemRoot)
  const path = resolve(record.path)
  if (root === repository || !contains(repository, root) || path === root || !contains(root, path)) return null
  if ([config.registryDir, config.artifactsDir, config.calibrateDir, config.dataRoot, config.stateRoot, config.cacheRoot]
    .some((other) => typeof other === 'string' && overlaps(path, other))) return null
  try {
    if (!(await io.fs.lstat(repository)).isDirectory()) return null
    const realRepository = await io.fs.realpath(repository)
    const realRoot = await io.fs.realpath(root)
    const realPath = await io.fs.realpath(path)
    if (relative(realRepository, realRoot) !== relative(repository, root) ||
        relative(realRoot, realPath) !== relative(root, path) ||
        !(await io.fs.lstat(path)).isDirectory()) return null
    for (const other of records) {
      if (other.id === record.id || typeof other.path !== 'string' || !isAbsolute(other.path)) continue
      if (overlaps(path, other.path)) return null
      const existing = await io.fs.realpath(other.path).catch(() => null)
      if (existing && overlaps(realPath, existing)) return null
    }
    return path
  } catch {
    return null
  }
}

export async function removeManagedDataset(deps, record) {
  const { io, config } = deps
  const records = await listDatasetRecords(io, config.registryDir)
  if (records.skippedCorrupt) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT,
      `登记表里有 ${records.skippedCorrupt} 条损坏记录无法读取，暂时不能确认目录归属，为安全起见拒绝删除源文件。请先修复或移除损坏的登记，再重试；此处仍可只移除登记。`)
  }
  const path = await managedDatasetSource(deps, record, records.items)
  if (!path) {
    throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '这个目录位于插件数据根之外、路径无法确认或与其他登记共用。此处只能移除登记。')
  }

  // Move the directory aside first so a registry write failure can restore the original files.
  const temporary = await io.fs.mkdtemp(join(dirname(path), '.hydro-removal-'))
  const staged = join(temporary, 'source')
  try {
    await io.fs.rename(path, staged)
  } catch (error) {
    await io.fs.rm(temporary).catch(() => {})
    throw error
  }
  try {
    if (!await removeDatasetRecord(io, config.registryDir, String(record.id))) {
      throw new HydroToolError(ERROR_CODES.INVALID_INPUT, '登记已变更，请刷新后重试。')
    }
  } catch (error) {
    try {
      await io.fs.rename(staged, path)
    } catch {
      throw new HydroToolError(ERROR_CODES.INTERNAL, `登记未能移除，原始文件保留在 ${staged}。`, { cause: error })
    }
    await io.fs.rm(temporary).catch(() => {})
    throw error
  }
  try {
    await io.fs.rm(temporary)
    return null
  } catch {
    return `登记已移除，但部分文件无法清理。剩余目录：${temporary}。`
  }
}
