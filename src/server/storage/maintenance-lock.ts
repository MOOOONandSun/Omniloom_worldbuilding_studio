import fs from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { fileUsage, storageFiles } from './files.js'

const name = 'omniloom.sqlite'
const lockSuffix = '.maintenance-lock'
export const blockedSuffix = '.maintenance-blocked'

export class MaintenanceError extends Error {}

export function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new MaintenanceError(reason)
}

// mode=rw keeps a disappearing database from being recreated as an empty file.
export function openExisting(file: string) {
  return new DatabaseSync(pathToFileURL(file).href + '?mode=rw', { timeout: 0, enableForeignKeyConstraints: true })
}

export function stamp(file: string) {
  const stat = fs.lstatSync(file, { bigint: true })
  requireSafe(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n, '文件不是独立的普通文件，已停止。')
  return {
    identity: [stat.dev, stat.ino, stat.birthtimeNs].join('/'),
    bytes: Number(stat.size), modified: [stat.mtimeNs, stat.ctimeNs].join('/'),
  }
}

function canonicalPath(input: string, maintenance: boolean) {
  requireSafe(input && !/^file:|^[\\/]{2}/i.test(input) && !input.includes('\0'), '请使用本机数据库的普通文件路径。')
  if (process.platform === 'win32') {
    requireSafe(!input.replace(/^[A-Za-z]:[\\/]/, '').includes(':') &&
      !input.split(/[\\/]/).some(part => part !== '..' && part !== '.' && /[. ]$/.test(part)), '数据库路径不安全。')
  }
  if (maintenance) {
    requireSafe(isAbsolute(input) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(input)) &&
      basename(input) === name && !input.split(/[\\/]/).includes('..'),
      '整理只支持绝对路径的本机 omniloom.sqlite。')
  }
  const path = resolve(input)
  const status = fileUsage(path).status
  requireSafe(status !== 'unknown', '数据库路径含链接或无法安全访问。')
  if (status === 'present') return fs.realpathSync.native(path)
  requireSafe(!maintenance, '本机数据库不存在，未创建数据库。')
  fs.mkdirSync(dirname(path), { recursive: true })
  return resolve(fs.realpathSync.native(dirname(path)), basename(path))
}

export function maintenancePath(input: string) {
  const path = canonicalPath(input, true)
  requireSafe(basename(path) === name && !path.split(/[\\/]/).some(part =>
    /^(?:backups?|data_backup|test-spaces|snapshots|\.pending-.*)$/i.test(part)),
  '整理不支持备份、快照或邀请空间目录。')
  return path
}

function rejectBlocked(path: string) {
  requireSafe(fileUsage(path + blockedSuffix).status === 'missing',
    '上次整理可能中断，已停止打开数据库。请保留全部文件并先人工核验数据库和安全备份。')
}

// Keep this empty SQLite file in place. Unlinking it at shutdown could split the lock across two inodes.
// The OS releases the exclusive transaction on exit, even when the process was killed.
export function lockDatabase(path: string) {
  rejectBlocked(path)
  const file = path + lockSuffix
  if (fileUsage(file).status === 'missing') {
    try {
      fs.closeSync(fs.openSync(file, 'wx', 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  const { main, wal, shm, journal } = storageFiles(file)
  requireSafe(main.status === 'present' && main.bytes === 0 &&
    [wal, shm, journal].every(item => item.status === 'missing'), '维护锁文件异常，已停止。')
  const { identity } = stamp(file)
  const db = openExisting(file)
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
    const check = () => {
      requireSafe(db.isTransaction && stamp(file).identity === identity, '维护锁已改变，已停止。')
    }
    check()
    rejectBlocked(path)
    return { check, release: () => db.close() }
  } catch (error) {
    db.close()
    if (error instanceof MaintenanceError) throw error
    throw new MaintenanceError('数据库正由织界服务或其他维护进程使用，请先停服。')
  }
}

export function reserveLocalDatabase(input: string) {
  if (input === ':memory:') return { path: input, release: () => {} }
  const path = canonicalPath(input, false)
  requireSafe(!/\.maintenance-(?:blocked|lock)$/i.test(path), '请勿使用维护文件启动织界。')
  // Only the local database name supported by the maintenance CLI needs a lifetime guard.
  if (basename(path).toLowerCase() !== name) return { path, release: () => {} }
  const { release } = lockDatabase(path)
  return { path, release }
}
