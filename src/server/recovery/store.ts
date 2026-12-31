import { createHash, randomUUID } from 'node:crypto'
import fs, {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, writeFileSync, openSync, closeSync, readSync, writeSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { BackupList, BackupProject, BackupRecord, RestorePreview, RestoreResult } from '../../shared/backups.js'
import { calendarLevelsSchema } from '../../shared/projects.js'
import { validateCalendarLevels } from '../../shared/calendar.js'
import { openStorage } from '../storage/index.js'
import { transaction } from '../storage/migrations.js'
import { ProjectRequestError } from '../projects/store.js'
import { verifyNewProjectData } from './project-integrity.js'
import { verifyAttachments } from '../v05/files.js'

export const currentSchemaVersion = 10 as const
export type SupportedSchemaVersion = 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10

export const projectTables = [
  'worlds', 'branches', 'entity_types', 'components', 'entities', 'entity_components',
  'field_definitions', 'revisions', 'facts', 'relation_types', 'relations',
  'documents', 'document_tags', 'document_links', 'events', 'event_participants',
  'calendars', 'calendar_eras', 'event_uncertainty', 'event_causality',
  'event_effect_batches', 'event_effect_items', 'consistency_exceptions',
  'field_display_names', 'event_effect_reversals', 'diagnostic_origins',
  'universes', 'realms', 'worldline_forks', 'historical_snapshots',
  'world_maps', 'map_layers', 'map_markers', 'knowledge_records',
  'novels', 'novel_volumes', 'novel_chapters', 'novel_scenes', 'novel_scene_entities',
  'story_threads', 'story_thread_nodes',
  'simulation_experiments', 'simulation_bindings', 'simulation_rule_sets', 'simulation_rule_versions',
  'simulation_runs', 'simulation_outputs',
  'attachments',
] as const
const tables = projectTables

const manifestSchema = z.strictObject({
  application: z.literal('omniloom'), format: z.literal('sqlite-backup'), version: z.literal(1),
  schemaVersion: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8), z.literal(9), z.literal(10)]), id: z.uuid(), createdAt: z.iso.datetime(),
  kind: z.enum(['manual', 'safety']), checksum: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(), projectCount: z.number().int().nonnegative(),
})

function rejectBackup(message: string): never {
  throw new ProjectRequestError(422, 'INVALID_BACKUP', message)
}

function digest(input: string | Uint8Array) {
  return createHash('sha256').update(input).digest('hex')
}

export function checksumFile(source: string, destination?: string) {
  const input = openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const file = fs.fstatSync(input)
    if (!file.isFile() || file.nlink !== 1) rejectBackup('备份文件须为独立的普通文件')
    const output = destination === undefined ? undefined : openSync(destination, 'wx', 0o600)
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(1024 * 1024)
      let bytes = 0
      for (;;) {
        const size = readSync(input, buffer, 0, buffer.length, null)
        if (size === 0) break
        hash.update(buffer.subarray(0, size))
        bytes += size
        if (output !== undefined) {
          let written = 0
          while (written < size) {
            const count = writeSync(output, buffer, written, size - written)
            if (count === 0) throw Error('无法写入隔离备份文件')
            written += count
          }
        }
      }
      return { checksum: hash.digest('hex'), bytes }
    } finally {
      if (output !== undefined) closeSync(output)
    }
  } finally {
    closeSync(input)
  }
}

function databaseShape(db: DatabaseSync) {
  const schema = db.prepare(`
    SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name
  `).all()
  const versions = db.prepare('SELECT version, checksum FROM schema_migrations ORDER BY version').all()
  return JSON.stringify({ schema, versions })
}

// Only local, version-controlled migrations supply executable schema and trigger SQL.
export function referenceSchema(version: SupportedSchemaVersion = currentSchemaVersion) {
  const db = openStorage(':memory:', undefined, version)
  try {
    return {
      shape: databaseShape(db),
      triggers: db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY rowid")
        .all() as unknown as { name: string; sql: string }[],
    }
  } finally {
    db.close()
  }
}

export function verify(db: DatabaseSync, expected: string, schemaVersion: SupportedSchemaVersion = currentSchemaVersion) {
  if (databaseShape(db) !== expected) rejectBackup('数据库结构或迁移版本与织界当前版本不符')
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) rejectBackup('数据库完整性或引用校验失败')
  const invalid = db.prepare(`
    SELECT 1 FROM worlds w LEFT JOIN branches b
      ON b.world_id = w.id AND b.id = w.main_branch_id AND b.is_main = 1
    WHERE b.id IS NULL LIMIT 1
  `).get()
  if (invalid) rejectBackup('项目主分支校验失败')
  // Field ownership may have changed since insertion (e.g. a detached component).
  // Value kinds and reference scope remain invariant across all revisions.
  const invalidFact = db.prepare(`
    SELECT 1 FROM facts f
    JOIN field_definitions d ON d.world_id = f.world_id AND d.id = f.field_id
    LEFT JOIN entities e ON e.world_id = f.world_id AND e.id = f.ref_entity_id
    WHERE f.value_state = 'known' AND CASE d.value_kind
      WHEN 'text' THEN f.text_value IS NULL
      WHEN 'number' THEN f.number_value IS NULL
      WHEN 'boolean' THEN f.bool_value IS NULL
      WHEN 'reference' THEN e.id IS NULL
      ELSE 1 END
    LIMIT 1
  `).get()
  if (invalidFact) rejectBackup('事实值类型或实体引用与字段定义不符')
  const reversed = db.prepare(`
    SELECT 1 FROM relations r JOIN relation_types t ON t.world_id = r.world_id AND t.id = r.type_id
    WHERE t.is_symmetric = 1 AND r.source_id > r.target_id LIMIT 1
  `).get()
  if (reversed) rejectBackup('对称关系端点顺序错误')
  if (schemaVersion >= 4) {
    const invalidFactPrecision = db.prepare(`
      SELECT 1 FROM facts
      WHERE (from_kind = 'known') <> (from_precision IS NOT NULL)
         OR (to_kind = 'known') <> (to_precision IS NOT NULL)
      LIMIT 1
    `).get()
    if (invalidFactPrecision) rejectBackup('事实时间精度与边界类型不符')
    const invalidRelationPrecision = db.prepare(`
      SELECT 1 FROM relations
      WHERE (from_kind = 'known') <> (from_precision IS NOT NULL)
         OR (to_kind = 'known') <> (to_precision IS NOT NULL)
      LIMIT 1
    `).get()
    if (invalidRelationPrecision) rejectBackup('关系时间精度与边界类型不符')
    const invalidEventPrecision = db.prepare(`
      SELECT 1 FROM events WHERE (end_tick IS NOT NULL) <> (end_precision IS NOT NULL) LIMIT 1
    `).get()
    if (invalidEventPrecision) rejectBackup('事件结束精度与结束时间不符')
    const invalidDefaultCalendar = db.prepare(`
      SELECT 1 FROM worlds w
      WHERE (SELECT count(*) FROM calendars c WHERE c.world_id = w.id AND c.is_default = 1) <> 1
      LIMIT 1
    `).get()
    if (invalidDefaultCalendar) rejectBackup('项目默认历法校验失败')
    for (const row of db.prepare('SELECT levels_json, base_tick_scale FROM calendars').iterate()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(String(row.levels_json))
      } catch {
        rejectBackup('历法层级结构无效')
      }
      const levels = calendarLevelsSchema.safeParse(parsed)
      if (!levels.success) rejectBackup('历法层级结构无效')
      // Some legacy presets reused a display unit name. Names do not affect chronology.
      try { validateCalendarLevels(levels.data.map((level, i) => ({ ...level, name: String(i + 1) })), Number(row.base_tick_scale)) }
      catch { rejectBackup('历法层级进制或基准单位不一致') }
    }
    const missingEra = db.prepare(`
      SELECT 1 FROM calendars c
      WHERE NOT EXISTS (SELECT 1 FROM calendar_eras e WHERE e.world_id = c.world_id AND e.calendar_id = c.id)
      LIMIT 1
    `).get()
    if (missingEra) rejectBackup('历法缺少纪元定义')
    const invalidEra = db.prepare('SELECT 1 FROM calendar_eras WHERE epoch_tick > anchor_tick LIMIT 1').get()
    if (invalidEra) rejectBackup('纪元起算刻度不能晚于生效刻度')
  }
  if (schemaVersion >= 5) {
    const invalidHistory = db.prepare(`
      SELECT 1 FROM event_uncertainty u WHERE
        EXISTS (SELECT 1 FROM calendar_eras e WHERE e.world_id = u.world_id AND e.anchor_event_id = u.event_id)
        OR EXISTS (SELECT 1 FROM event_effect_batches b WHERE b.world_id = u.world_id AND b.event_id = u.event_id)
      UNION ALL
      SELECT 1 FROM event_causality l JOIN events a ON a.world_id = l.world_id AND a.id = l.cause_id
      JOIN events b ON b.world_id = l.world_id AND b.id = l.effect_id WHERE a.branch_id <> b.branch_id
      UNION ALL
      SELECT 1 FROM event_effect_batches b WHERE NOT EXISTS (
        SELECT 1 FROM event_effect_items i WHERE i.world_id = b.world_id AND i.batch_id = b.id
      ) LIMIT 1
    `).get()
    if (invalidHistory) rejectBackup('历法锚点、事件效果或因果记录不一致')
    for (const [table, kind] of [['facts', 'fact'], ['relations', 'relation']] as const) {
      const invalidBatch = db.prepare(`
        SELECT 1 FROM event_effect_items i JOIN event_effect_batches b ON b.world_id = i.world_id AND b.id = i.batch_id
        JOIN events e ON e.world_id = b.world_id AND e.id = b.event_id
        JOIN ${table} s ON s.world_id = i.world_id AND s.id IN (i.before_${kind}_id, i.prefix_${kind}_id, i.after_${kind}_id)
        WHERE s.branch_id <> e.branch_id
          OR (s.id = i.before_${kind}_id AND s.retired_rev IS NOT b.revision)
          OR (s.id IN (i.prefix_${kind}_id, i.after_${kind}_id) AND s.created_rev <> b.revision)
        LIMIT 1
      `).get()
      if (invalidBatch) rejectBackup('事件效果引用的修订记录不一致')
    }
  }
  if (schemaVersion >= 6) verifyNewProjectData(db, schemaVersion, rejectBackup)
  if (schemaVersion >= 9) verifyAttachments(db, rejectBackup)
}

function inventory(db: DatabaseSync): BackupProject[] {
  return db.prepare(`
    SELECT w.id, w.name,
      (SELECT count(*) FROM entities WHERE world_id = w.id) AS entities,
      (SELECT count(*) FROM documents WHERE world_id = w.id) AS documents,
      (SELECT count(*) FROM events WHERE world_id = w.id) AS events
    FROM worlds w ORDER BY w.name, w.id
  `).all() as unknown as BackupProject[]
}

export function fingerprint(db: DatabaseSync, worldId?: string) {
  const hash = createHash('sha256')
  for (const table of tables) {
    hash.update(table)
    const order = table === 'revisions' ? 'world_id, seq'
      : table === 'entity_components' ? 'world_id, entity_id, component_id'
      : table === 'document_links' ? 'world_id, document_id, entity_id'
      : table === 'document_tags' ? 'world_id, document_id, tag'
      : table === 'event_participants' ? 'world_id, event_id, entity_id'
      : table === 'event_uncertainty' ? 'world_id, event_id'
      : table === 'event_effect_items' ? 'world_id, batch_id, position'
      : table === 'consistency_exceptions' ? 'world_id, issue_id'
      : table === 'field_display_names' ? 'world_id, field_id'
      : table === 'event_effect_reversals' ? 'world_id, batch_id'
      : table === 'diagnostic_origins' ? 'world_id, kind, record_id'
      : table === 'worldline_forks' ? 'world_id, branch_id'
      : table === 'novel_scene_entities' ? 'world_id, scene_id, position'
      : table === 'simulation_outputs' ? 'world_id, run_id, ordinal' : 'id'
    const where = worldId === undefined ? '' : table === 'worlds' ? ' WHERE id=?' : ' WHERE world_id=?'
    for (const row of db.prepare(`SELECT * FROM ${table}${where} ORDER BY ${order}`).iterate(...(worldId === undefined ? [] : [worldId]))) {
      hash.update(JSON.stringify(row))
    }
  }
  return hash.digest('hex')
}

export function backupDirectory(db: DatabaseSync, create = true) {
  const path = db.location()
  if (!path) throw new ProjectRequestError(409, 'MEMORY_DATABASE', '内存库无法建立持久备份')
  const base = dirname(path)
  if (!lstatSync(base).isDirectory()) rejectBackup('备份目录不可用')
  const parent = join(realpathSync.native(base), 'backups')
  const root = join(parent, digest(basename(path)))
  for (const folder of [parent, root]) {
    if (!lstatSync(folder, { throwIfNoEntry: false })) {
      if (!create) throw new ProjectRequestError(404, 'BACKUP_NOT_FOUND', '找不到该备份')
      mkdirSync(folder, { mode: 0o700 })
    }
    const stat = lstatSync(folder)
    if (!stat.isDirectory() || stat.isSymbolicLink() || relative(folder, realpathSync.native(folder)) !== '') {
      rejectBackup('备份目录不可用')
    }
  }
  return root
}

export function readManifest(root: string, id: string) {
  if (!z.uuid().safeParse(id).success) rejectBackup('备份编号无效')
  const folder = join(root, id)
  const file = join(folder, 'manifest.json')
  if (!lstatSync(folder).isDirectory()) rejectBackup('备份清单不可用')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) rejectBackup('备份清单不可用')
  const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
  if (!parsed.success || parsed.data.id !== id) rejectBackup('备份身份或格式版本错误')
  return parsed.data
}

export function listBackups(db: DatabaseSync): BackupList & { unreadableIds: string[] } {
  if (!db.location()) return { available: false, entries: [], unreadable: 0, unreadableIds: [] }
  const root = backupDirectory(db)
  const entries: BackupRecord[] = []
  const unreadableIds: string[] = []
  for (const id of readdirSync(root)) {
    if (!z.uuid().safeParse(id).success) continue
    try {
      const record = readManifest(root, id)
      const file = lstatSync(join(root, id, 'snapshot.sqlite'))
      if (!file.isFile() || file.nlink !== 1 || file.size !== record.bytes) rejectBackup('备份文件异常')
      entries.push(record)
    } catch {
      unreadableIds.push(id)
    }
  }
  return {
    available: true, entries: entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    unreadable: unreadableIds.length, unreadableIds: unreadableIds.sort(),
  }
}

// Finalizers must preserve the transaction outcome, including any original error.
function cleanup(action: () => void) {
  try {
    action()
  } catch {
    console.warn('备份临时资源清理失败，请检查临时目录。')
  }
}

function inspect<T>(
  file: string, shape: string, schemaVersion: SupportedSchemaVersion, action: (snapshot: DatabaseSync) => T,
): T {
  const snapshot = new DatabaseSync(file, { readOnly: true, enableForeignKeyConstraints: true })
  try {
    snapshot.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON')
    verify(snapshot, shape, schemaVersion)
    return action(snapshot)
  } finally {
    cleanup(() => snapshot.close())
  }
}

export function createBackup(db: DatabaseSync, kind: BackupRecord['kind'] = 'manual') {
  const root = backupDirectory(db)
  const id = randomUUID()
  const stage = mkdtempSync(join(root, '.pending-'))
  const file = join(stage, 'snapshot.sqlite')
  try {
    const { shape } = referenceSchema(currentSchemaVersion)
    db.prepare('VACUUM main INTO ?').run(file)
    const data = inspect(file, shape, currentSchemaVersion, snapshot => ({
      projectCount: inventory(snapshot).length, state: fingerprint(snapshot),
    }))
    const measured = checksumFile(file)
    const record = manifestSchema.parse({
      application: 'omniloom', format: 'sqlite-backup', version: 1, schemaVersion: currentSchemaVersion,
      id, createdAt: new Date().toISOString(), kind, ...measured,
      projectCount: data.projectCount,
    })
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify(record, null, 2), { flag: 'wx', flush: true })
    renameSync(stage, join(root, id))
    return { record, state: data.state }
  } finally {
    cleanup(() => fs.rmSync(stage, { recursive: true, force: true }))
  }
}

function withSnapshot<T>(db: DatabaseSync, id: string, action: (
  snapshot: DatabaseSync, backup: BackupRecord, schema: ReturnType<typeof referenceSchema>,
) => T) {
  const temp = mkdtempSync(join(tmpdir(), 'omniloom-verify-'))
  try {
    const root = backupDirectory(db)
    const backup = readManifest(root, id)
    const source = join(root, id, 'snapshot.sqlite')
    if (!lstatSync(source).isFile() || ['-wal', '-shm', '-journal'].some(suffix => existsSync(source + suffix))) {
      rejectBackup('备份文件异常或包含额外日志')
    }
    const copy = join(temp, 'verified.sqlite')
    const measured = checksumFile(source, copy)
    if (measured.bytes !== backup.bytes || measured.checksum !== backup.checksum) rejectBackup('备份校验和不符')
    if (backup.schemaVersion < currentSchemaVersion) {
      // Verify under the original schema before migrating the isolated copy forward.
      const olderSchema = referenceSchema(backup.schemaVersion)
      inspect(copy, olderSchema.shape, backup.schemaVersion, snapshot => {
        if (inventory(snapshot).length !== backup.projectCount) rejectBackup('备份项目数量与清单不符')
      })
      const upgraded = openStorage(copy)
      cleanup(() => upgraded.close())
    }
    const schema = referenceSchema(currentSchemaVersion)
    return inspect(copy, schema.shape, currentSchemaVersion, snapshot => {
      if (inventory(snapshot).length !== backup.projectCount) rejectBackup('备份项目数量与清单不符')
      return action(snapshot, backup, schema)
    })
  } catch (error) {
    if (error instanceof ProjectRequestError) throw error
    rejectBackup('备份读取或恢复失败，请检查文件、版本和磁盘空间')
  } finally {
    cleanup(() => fs.rmSync(temp, { recursive: true, force: true }))
  }
}

function restoreToken(backup: BackupRecord, state: string, generation: string) {
  return digest(JSON.stringify([generation, backup.id, backup.checksum, state]))
}

export function previewBackup(db: DatabaseSync, id: string, generation = ''): RestorePreview {
  return withSnapshot(db, id, (snapshot, backup) => transaction(db, () => ({
    backup, current: inventory(db), incoming: inventory(snapshot), token: restoreToken(backup, fingerprint(db), generation),
  })))
}

export function restoreBackup(db: DatabaseSync, id: string, token: string, generation = ''): RestoreResult {
  return withSnapshot(db, id, (snapshot, backup, schema) => {
    const stale = () => new ProjectRequestError(409, 'PREVIEW_CHANGED', '数据已改变，请重新预览恢复范围')
    if (restoreToken(backup, fingerprint(db), generation) !== token) throw stale()
    const safety = createBackup(db, 'safety')
    const expected = fingerprint(snapshot)
    return transaction(db, () => {
      verify(db, schema.shape)
      const current = fingerprint(db)
      if (current !== safety.state || restoreToken(backup, current, generation) !== token) throw stale()
      // Defer the world/main-branch cycle. DDL and data roll back together on any failure.
      db.exec('PRAGMA defer_foreign_keys = ON')
      for (const trigger of schema.triggers) db.exec(`DROP TRIGGER main."${trigger.name}"`)
      for (const table of [...tables].reverse()) db.exec(`DELETE FROM main.${table}`)
      for (const table of tables) {
        const columns = db.prepare(`PRAGMA main.table_info(${table})`).all().map(row => String(row.name))
        const names = columns.join(', ')
        const insert = db.prepare(`INSERT INTO main.${table} (${names}) VALUES (${columns.map(() => '?').join(', ')})`)
        for (const row of snapshot.prepare(`SELECT ${names} FROM ${table}`).iterate()) {
          insert.run(...columns.map(column => row[column]!))
        }
      }
      for (const trigger of schema.triggers) db.exec(trigger.sql)
      verify(db, schema.shape)
      if (fingerprint(db) !== expected) rejectBackup('恢复后的业务数据核对失败')
      return { safety: safety.record, projects: inventory(db) }
    })
  })
}
