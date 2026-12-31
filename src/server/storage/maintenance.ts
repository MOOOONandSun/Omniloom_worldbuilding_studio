import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  backupDirectory, checksumFile, createBackup, fingerprint, projectTables, readManifest, referenceSchema, verify,
} from '../recovery/store.js'
import { storageFiles } from './files.js'
import { defaultDatabasePath } from './index.js'
import {
  blockedSuffix, lockDatabase, MaintenanceError, maintenancePath, openExisting, requireSafe, stamp,
} from './maintenance-lock.js'

const changed = '数据库或文件状态已变化，请重新运行 --check。'
const unsafe = '数据库不是独立的普通文件，或存在未处理的 SQLite 日志，请先人工检查。'

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function cleanFile(path: string) {
  const { main, wal, shm, journal } = storageFiles(path)
  requireSafe(main.status === 'present' && main.bytes >= 512 &&
    [wal, shm, journal].every(file => file.status === 'missing'), unsafe)
  return stamp(path)
}

// Never open or close an extra file descriptor for the main file once SQLite owns its POSIX locks.
function inspectHeader(path: string) {
  const file = cleanFile(path)
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const stat = fs.fstatSync(fd, { bigint: true })
    requireSafe(stat.isFile() && stat.nlink === 1n &&
      [stat.dev, stat.ino, stat.birthtimeNs].join('/') === file.identity, changed)
    const header = Buffer.alloc(100)
    requireSafe(fs.readSync(fd, header, 0, header.length, 0) === header.length &&
      header.toString('ascii', 0, 16) === 'SQLite format 3\0' && header[18] === 1 && header[19] === 1,
    '仅支持已正常关闭的 SQLite 回滚日志模式数据库，不支持 WAL。')
    return { file, header: header.toString('hex') }
  } finally {
    fs.closeSync(fd)
  }
}

function checkSpace(path: string, beforeBytes: number, includeBackup: boolean, env: NodeJS.ProcessEnv) {
  const parent = dirname(path)
  // Allow space for the safety snapshot up front, then recalculate immediately before VACUUM.
  const required = BigInt(beforeBytes) * (includeBackup ? 3n : 2n) + 1024n * 1024n
  const disk = fs.statfsSync(parent, { bigint: true })
  requireSafe(disk.bavail * disk.bsize >= required, '磁盘可用空间不足，无法预留整理和安全备份空间。')
  // SQLite may build its transient database on a different volume. Check all likely locations
  // without changing the process environment or adding their allowances to the main volume.
  const temp = process.platform === 'win32' ? [env.TMP, env.TEMP] : [env.SQLITE_TMPDIR, env.TMPDIR]
  for (const folder of new Set([...temp, tmpdir()])) {
    if (!folder) continue
    const drive = fs.statfsSync(folder, { bigint: true })
    requireSafe(drive.bavail * drive.bsize >= BigInt(beforeBytes) + 1024n * 1024n,
      '系统临时目录的磁盘可用空间不足，已停止整理。')
  }
  const root = join(parent, 'backups')
  const device = fs.lstatSync(parent, { bigint: true }).dev
  for (const folder of [root, join(root, hash(basename(path)))]) {
    const stat = fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false })
    if (!stat) break
    requireSafe(stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === device &&
      relative(folder, fs.realpathSync.native(folder)) === '', '备份目录不安全或不在同一磁盘。')
  }
}

function readState(db: DatabaseSync, shape: string) {
  verify(db, shape, 10)
  const counts = projectTables.map(table => Number(db.prepare('SELECT count(*) AS n FROM main.' + table).get()!.n))
  const history = db.prepare('SELECT version, checksum, applied_at FROM main.schema_migrations ORDER BY version').all()
  return { fingerprint: fingerprint(db), counts, history }
}

function readPages(db: DatabaseSync, bytes: number) {
  const pageSize = Number(db.prepare('PRAGMA main.page_size').get()!.page_size)
  const count = Number(db.prepare('PRAGMA main.page_count').get()!.page_count)
  const free = Number(db.prepare('PRAGMA main.freelist_count').get()!.freelist_count)
  const version = Number(db.prepare('PRAGMA main.schema_version').get()!.schema_version)
  requireSafe(count * pageSize === bytes && free >= 0 && free < count, '主文件尺寸与数据库页数不一致。')
  return { pageSize, count, free, version }
}

function verifyBackup(db: DatabaseSync, snapshot: ReturnType<typeof createBackup>, shape: string, expected: string) {
  const root = backupDirectory(db, false)
  const manifest = readManifest(root, snapshot.record.id)
  const path = join(root, manifest.id, 'snapshot.sqlite')
  cleanFile(path)
  const measured = checksumFile(path)
  requireSafe(JSON.stringify(manifest) === JSON.stringify(snapshot.record) &&
    measured.checksum === manifest.checksum && measured.bytes === manifest.bytes,
  '安全备份清单或校验和不一致，未整理。')
  const copy = new DatabaseSync(path, { readOnly: true, timeout: 0 })
  try {
    copy.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    requireSafe(JSON.stringify(readState(copy, shape)) === expected, '安全备份的记录与主库不一致，未整理。')
  } finally {
    copy.close()
  }
}

// Persist the interlock before the first operation that can rewrite the main file.
function blockRestart(path: string, backupId: string) {
  const marker = path + blockedSuffix
  const body = JSON.stringify({ backupId, operation: randomUUID(), startedAt: new Date().toISOString() })
  fs.writeFileSync(marker, body, { flag: 'wx', mode: 0o600, flush: true })
  if (process.platform !== 'win32') {
    const parent = fs.openSync(dirname(path), 'r')
    try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
  }
  const saved = stamp(marker)
  return () => {
    requireSafe(stamp(marker).identity === saved.identity && fs.readFileSync(marker, 'utf8') === body,
      '整理状态标记已改变，请人工核验。')
    fs.unlinkSync(marker)
  }
}

function acquireExclusive(db: DatabaseSync, path: string) {
  requireSafe(db.location() === path, changed)
  db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
  const mode = db.prepare('PRAGMA main.locking_mode=EXCLUSIVE').get()
  requireSafe(mode?.locking_mode === 'exclusive', '无法设置 SQLite 独占模式。')
  db.exec('BEGIN EXCLUSIVE; COMMIT')
  requireSafe(db.prepare('PRAGMA main.journal_mode').get()?.journal_mode === 'delete',
    '仅支持标准回滚日志模式。')
}

function run(path: string, checkLock: () => void, env: NodeJS.ProcessEnv, confirmation?: string) {
  const initial = inspectHeader(path)
  const beforeBytes = initial.file.bytes
  checkSpace(path, beforeBytes, true, env)
  const { shape } = referenceSchema(10)
  const db = openExisting(path)
  let backupId: string | undefined
  let writing = false
  try {
    acquireExclusive(db, path)
    const unchanged = () => {
      checkLock()
      requireSafe(JSON.stringify(cleanFile(path)) === JSON.stringify(initial.file), changed)
    }
    unchanged()
    const state = readState(db, shape)
    const pages = readPages(db, beforeBytes)
    const expected = JSON.stringify(state)
    const code = hash(JSON.stringify(['omniloom-vacuum-v1', path, initial, state, pages]))
    const summary = { beforeBytes, records: state.counts.reduce((sum, n) => sum + n, 0),
      reusableBytes: pages.free * pages.pageSize }
    unchanged()
    if (confirmation === undefined) return { ...summary, confirmation: code }
    requireSafe(confirmation === code, changed)

    const backup = createBackup(db, 'safety')
    backupId = backup.record.id
    requireSafe(backup.state === state.fingerprint && backup.record.projectCount === state.counts[0], changed)
    verifyBackup(db, backup, shape, expected)
    requireSafe(fingerprint(db) === state.fingerprint && !db.isTransaction, changed)
    checkSpace(path, beforeBytes, false, env)
    unchanged()
    writing = true
    const allowRestart = blockRestart(path, backupId)
    unchanged()
    db.exec('VACUUM main')
    checkLock()
    requireSafe(JSON.stringify(readState(db, shape)) === expected, '整理后业务内容或计数发生变化。')
    const after = stamp(path)
    const finalPages = readPages(db, after.bytes)
    requireSafe(after.identity === initial.file.identity && finalPages.pageSize === pages.pageSize, changed)
    // EXCLUSIVE retains its own rollback journal until SQLite closes the connection.
    db.close()
    checkLock()
    const final = cleanFile(path)
    requireSafe(final.identity === after.identity && final.bytes === after.bytes, changed)
    allowRestart()
    return { ...summary, afterBytes: final.bytes, backupId }
  } catch (error) {
    if (writing) {
      throw new MaintenanceError('整理或核验未完成，请勿重启或改动文件。请先人工核验主库及安全备份 ' + backupId + '。')
    }
    if (backupId) {
      const reason = error instanceof MaintenanceError ? error.message : '安全备份复核未通过，未整理。'
      throw new MaintenanceError(reason + ' 已保留安全备份 ' + backupId + '。')
    }
    throw error
  } finally {
    if (db.isOpen) db.close()
  }
}

export function maintainStorage(confirmation?: string, env: NodeJS.ProcessEnv = process.env) {
  requireSafe(!env.OMNILOOM_PUBLIC_MODE?.trim() && !env.OMNILOOM_SPACES_DIR?.trim(),
    '仅允许在本机模式停服后整理，不支持公网或邀请空间。')
  requireSafe(confirmation === undefined || /^[a-f0-9]{64}$/.test(confirmation), '确认码格式无效。')
  try {
    const path = maintenancePath(env.OMNILOOM_DB_PATH ?? defaultDatabasePath)
    const lock = lockDatabase(path)
    try {
      return run(path, lock.check, env, confirmation)
    } finally {
      lock.release()
    }
  } catch (error) {
    if (error instanceof MaintenanceError) throw error
    if (error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)) {
      throw new MaintenanceError('数据库正在使用，无法独占，请先关闭织界和其他数据库连接。')
    }
    throw new MaintenanceError('无法安全整理。请检查文件权限、磁盘、数据库完整性及结构版本（仅支持版本 10）。')
  }
}
