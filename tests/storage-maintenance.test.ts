import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp } from '../src/server/app.js'
import * as recovery from '../src/server/recovery/store.js'
import { createProject, openStorage } from '../src/server/storage/index.js'
import { blockedSuffix, lockDatabase } from '../src/server/storage/maintenance-lock.js'
import { maintainStorage } from '../src/server/storage/maintenance.js'

const fixtures: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of fixtures.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture(version = 10) {
  const root = fs.mkdtempSync(join(tmpdir(), 'omniloom-maintenance-'))
  fixtures.push(root)
  const file = join(root, 'omniloom.sqlite')
  const db = openStorage(file, undefined, version)
  try {
    createProject(db, { name: '隔离整理样例' })
    db.exec('CREATE TABLE scratch(data BLOB); INSERT INTO scratch VALUES(zeroblob(1048576)); DROP TABLE scratch')
  } finally {
    db.close()
  }
  const run = (token?: string) => maintainStorage(token, { OMNILOOM_DB_PATH: file })
  const check = () => {
    const result = run()
    if (!('confirmation' in result)) throw Error('检查结果缺少确认码')
    return result.confirmation
  }
  return { root, file, run, check, bytes: () => fs.readFileSync(file) }
}

it('仅显式确认才整理，业务数据不变，独立安全快照可再次预览，旧确认码不能重放', () => {
  const api = fixture()
  const before = api.bytes()
  const token = api.check()
  expect(api.check()).toBe(token)
  expect(api.bytes().equals(before)).toBe(true)
  expect(fs.existsSync(join(api.root, 'backups'))).toBe(false)
  const result = api.run(token)
  if (!('backupId' in result)) throw Error('整理结果缺少安全备份编号')
  expect(result.beforeBytes).toBe(before.length)
  expect(result.reusableBytes).toBeGreaterThan(0)
  expect(result.afterBytes).toBe(api.bytes().length)
  expect(result.afterBytes).toBeLessThan(result.beforeBytes)
  expect(result).not.toHaveProperty('confirmation')
  expect(fs.existsSync(api.file + blockedSuffix)).toBe(false)
  expect(() => api.run(token)).toThrow(/变化/)
  const db = openStorage(api.file)
  try {
    const summary = recovery.previewBackup(db, result.backupId)
    expect(summary.current).toEqual(summary.incoming)
    expect(summary.backup.kind).toBe('safety')
    expect(summary.backup.schemaVersion).toBe(10)
    expect(recovery.listBackups(db).entries).toHaveLength(1)
    recovery.verify(db, recovery.referenceSchema().shape)
  } finally {
    db.close()
  }
})

it('锁覆盖闲置服务、同一文件的路径别名和启动阶段，不影响另一库', async () => {
  const a = fixture(), b = fixture()
  const app = createApp({ databasePath: join(a.root, 'omniloom.sqlite') })
  try {
    await app.ready()
    expect(() => a.check()).toThrow(/停服|使用/)
    expect(b.check()).toHaveLength(64)
    if (process.platform === 'win32') {
      const alias = createApp({ databasePath: join(a.root, 'OMNILOOM.SQLITE') })
      try {
        await expect(alias.ready()).rejects.toThrow(/使用/)
      } finally {
        await alias.close()
      }
    }
  } finally {
    await app.close()
  }
  expect(a.check()).toHaveLength(64)
  const lock = lockDatabase(a.file)
  const blocked = createApp({ databasePath: a.file })
  try {
    await expect(blocked.ready()).rejects.toThrow(/使用/)
  } finally {
    lock.release()
    await blocked.close()
  }
})

it('其他 SQLite 连接正在读时立即拒绝整理，备份建立后仍持有主库独占锁', () => {
  const api = fixture()
  const reader = new DatabaseSync(api.file, { timeout: 0 })
  try {
    reader.exec('BEGIN; SELECT count(*) FROM worlds')
    expect(() => api.check()).toThrow(/独占/)
    reader.exec('ROLLBACK')
    const token = api.check()
    const exec = DatabaseSync.prototype.exec
    let checked = false
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'VACUUM main') {
        expect(() => reader.prepare('SELECT count(*) FROM worlds').get()).toThrow(/locked/)
        checked = true
      }
      exec.call(this, sql)
    })
    expect(api.run(token)).toHaveProperty('backupId')
    expect(checked).toBe(true)
  } finally {
    reader.close()
  }
})

it('同内容的另一库和检查后有写入的库不能复用确认码', () => {
  const a = fixture(), b = fixture()
  const token = a.check()
  fs.copyFileSync(a.file, b.file)
  expect(() => b.run(token)).toThrow(/变化/)
  const db = openStorage(a.file)
  try {
    createProject(db, { name: '新的世界' })
  } finally {
    db.close()
  }
  const before = a.bytes()
  expect(() => a.run(token)).toThrow(/变化/)
  expect(a.bytes().equals(before)).toBe(true)
  expect(fs.existsSync(join(a.root, 'backups'))).toBe(false)
})

it('不建缺失库，不迁移旧库，拒绝公网、备份、任意路径及内存库', () => {
  const api = fixture(9)
  const before = api.bytes()
  expect(() => api.check()).toThrow(/版本/)
  expect(api.bytes().equals(before)).toBe(true)
  const missing = join(api.root, 'missing', 'omniloom.sqlite')
  const backup = join(api.root, 'backups', 'omniloom.sqlite')
  fs.mkdirSync(join(api.root, 'backups'))
  fs.copyFileSync(api.file, backup)
  for (const input of [missing, 'omniloom.sqlite', ':memory:', backup, join(api.root, 'other.sqlite')]) {
    expect(() => maintainStorage(undefined, { OMNILOOM_DB_PATH: input })).toThrow()
  }
  expect(fs.existsSync(join(api.root, 'missing'))).toBe(false)
  expect(() => maintainStorage(undefined, {
    OMNILOOM_DB_PATH: api.file, OMNILOOM_PUBLIC_MODE: 'custom',
  })).toThrow(/公网/)
})

it.each(['-journal', '-wal', '-shm'])('拒绝已存在的 %s 并保留原始文件', suffix => {
  const api = fixture()
  const before = api.bytes()
  fs.writeFileSync(api.file + suffix, '日志')
  expect(() => api.check()).toThrow(/日志/)
  expect(api.bytes().equals(before)).toBe(true)
  expect(fs.readFileSync(api.file + suffix, 'utf8')).toBe('日志')
})

it('即使旁文件已消失也不打开 WAL 库', () => {
  const api = fixture()
  const db = openStorage(api.file)
  db.exec('PRAGMA journal_mode=WAL')
  db.close()
  const before = api.bytes()
  expect(() => api.check()).toThrow(/WAL/)
  expect(api.bytes().equals(before)).toBe(true)
  expect(fs.existsSync(api.file + '-wal')).toBe(false)
  expect(fs.existsSync(api.file + '-shm')).toBe(false)
})

it('不跟随主库硬链接、目录联接、假锁文件或备份目录链接', () => {
  const api = fixture()
  const other = fixture()
  const link = join(api.root, 'link')
  const before = api.bytes()
  fs.linkSync(api.file, link)
  expect(() => api.check()).toThrow(/链接/)
  fs.unlinkSync(link)
  fs.symlinkSync(other.root, link, 'junction')
  expect(() => maintainStorage(undefined, { OMNILOOM_DB_PATH: join(link, 'omniloom.sqlite') })).toThrow(/链接/)
  fs.linkSync(other.file, api.file + '.maintenance-lock')
  expect(() => api.check()).toThrow(/锁文件/)
  fs.unlinkSync(api.file + '.maintenance-lock')
  fs.symlinkSync(other.root, join(api.root, 'backups'), 'junction')
  expect(() => api.check()).toThrow(/备份目录/)
  expect(api.bytes().equals(before)).toBe(true)
})

it.each(['before', 'temp-before', 'after', 'temp-after'])('备份前后均校验主盘、临时盘余量，不足时不改写主库 %s', phase => {
  const api = fixture()
  const before = api.bytes()
  const token = api.check()
  const actual = fs.statfsSync(api.root, { bigint: true })
  const stat = vi.spyOn(fs, 'statfsSync')
  const after = phase.endsWith('after')
  if (after) stat.mockReturnValueOnce(actual).mockReturnValueOnce(actual)
  if (phase.startsWith('temp')) stat.mockReturnValueOnce(actual)
  stat.mockReturnValueOnce({ ...actual, bavail: 0n })
  expect(() => api.run(token)).toThrow(/空间不足/)
  expect(api.bytes().equals(before)).toBe(true)
  expect(fs.existsSync(api.file + blockedSuffix)).toBe(false)
  expect(fs.existsSync(join(api.root, 'backups'))).toBe(after)
})

it('备份落盘后若已损坏，保留证据且不执行 VACUUM', () => {
  const api = fixture()
  const before = api.bytes()
  const token = api.check()
  const create = recovery.createBackup
  vi.spyOn(recovery, 'createBackup').mockImplementationOnce((db, kind) => {
    const snapshot = create(db, kind)
    fs.writeFileSync(join(recovery.backupDirectory(db), snapshot.record.id, 'snapshot.sqlite'), '坏')
    return snapshot
  })
  expect(() => api.run(token)).toThrow(/备份/)
  expect(api.bytes().equals(before)).toBe(true)
  expect(fs.existsSync(api.file + blockedSuffix)).toBe(false)
})

it.each(['interrupted', 'mismatch'])('整理开始后中断或内容异常，保留备份和持久标记并禁止重开 %s', async phase => {
  const api = fixture()
  const token = api.check()
  const exec = DatabaseSync.prototype.exec
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql === 'VACUUM main') {
      if (phase === 'interrupted') throw Error('模拟中断')
      exec.call(this, sql)
      exec.call(this, "UPDATE worlds SET name='人为制造差异'")
    } else {
      exec.call(this, sql)
    }
  })
  expect(() => api.run(token)).toThrow(/人工核验/)
  const { backupId } = JSON.parse(fs.readFileSync(api.file + blockedSuffix, 'utf8'))
  const parent = join(api.root, 'backups')
  const saved = join(parent, fs.readdirSync(parent)[0]!, backupId, 'snapshot.sqlite')
  expect(fs.statSync(saved).size).toBeGreaterThan(0)
  expect(() => api.check()).toThrow(/人工核验/)
  const app = createApp({ databasePath: api.file })
  try {
    await expect(app.ready()).rejects.toThrow(/人工核验/)
  } finally {
    await app.close()
  }
})
