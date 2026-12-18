
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export const defaultMigrationsDir = join(import.meta.dirname, '../../../migrations')

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT storage_write' : 'BEGIN IMMEDIATE')
  try {
    const result = write()
    db.exec(nested ? 'RELEASE storage_write' : 'COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      db.exec(nested ? 'ROLLBACK TO storage_write; RELEASE storage_write' : 'ROLLBACK')
    }
    throw error
  }
}

export function migrate(db: DatabaseSync, directory = defaultMigrationsDir, maxVersion?: number) {
  const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort()
  if (files.length === 0) throw new Error('缺少数据库迁移脚本')

  const all = files.map((name, index) => {
    const version = index + 1
    const prefix = String(version).padStart(3, '0')
    if (!name.startsWith(prefix + '_')) throw new Error('数据库迁移脚本编号不连续：' + name)
    const bytes = readFileSync(join(directory, name))
    return { version, sql: bytes.toString('utf8'), checksum: createHash('sha256').update(bytes).digest('hex') }
  })
  if (maxVersion !== undefined && (!Number.isInteger(maxVersion) || maxVersion < 1 || maxVersion > all.length)) {
    throw new Error('目标迁移版本超出可用范围：' + maxVersion)
  }
  const migrations = maxVersion === undefined ? all : all.slice(0, maxVersion)

  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL CHECK (version > 0),
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT
    `)
    const applied = db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all()
    for (const [index, row] of applied.entries()) {
      const migration = migrations[index]
      if (!migration || migration.version !== row.version) {
        throw new Error('数据库包含未知或不连续的迁移版本：' + row.version)
      }
      if (migration.checksum !== row.checksum) {
        throw new Error('已应用的数据库迁移校验值不一致：' + row.version)
      }
    }

    const record = db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)')
    for (const migration of migrations.slice(applied.length)) {
      db.exec(migration.sql)
      record.run(migration.version, migration.checksum, new Date().toISOString())
    }
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库外键校验失败')
    const integrity = db.prepare('PRAGMA integrity_check').all()
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error('数据库完整性校验失败')
    }
  })
}
