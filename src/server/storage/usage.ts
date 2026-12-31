import type { DatabaseSync } from 'node:sqlite'
import type { StorageProjectUsage, StorageTotals, StorageUsage } from '../../shared/storage-usage.js'
import { currentSchemaVersion, projectTables } from '../recovery/store.js'
import { storageFiles } from './files.js'

function emptyTotals(): StorageTotals {
  return {
    records: 0, logicalBytes: 0,
    attachments: { count: 0, bytes: 0, archivedCount: 0, archivedBytes: 0 },
  }
}

export function emptyStorageUsage(): StorageUsage {
  return { database: 'missing', sqlite: null, files: null, projects: [], totals: emptyTotals() }
}

// All table names come from the application whitelist. Quote each schema column as an identifier.
function valueBytes(db: DatabaseSync, table: typeof projectTables[number]) {
  // Include stored generated values such as worlds.main_branch_flag, excluding virtual columns.
  const columns = db.prepare('PRAGMA main.table_xinfo("' + table + '")').all()
    .filter(row => row.hidden === 0 || row.hidden === 3)
  if (!columns.length) throw new Error('数据库缺少存储统计所需的数据表')
  return columns.map(({ name }) =>
    'COALESCE(octet_length("' + String(name).replaceAll('"', '""') + '"), 0)').join(' + ')
}

function projectUsage(db: DatabaseSync) {
  const projects = new Map<string, StorageProjectUsage>()
  const worlds = db.prepare('SELECT id, archived_at IS NOT NULL AS archived, ' + valueBytes(db, 'worlds') +
    ' AS logicalBytes FROM main.worlds ORDER BY id')
  for (const row of worlds.iterate()) {
    const projectId = String(row.id)
    projects.set(projectId, {
      ...emptyTotals(), projectId, archived: row.archived === 1, records: 1, logicalBytes: Number(row.logicalBytes),
    })
  }

  for (const table of projectTables) {
    if (table === 'worlds') continue
    const attachments = table === 'attachments'
    // Project byte lengths before grouping, so even a temporary sort need not copy large content.
    const rows = db.prepare(
      'SELECT world_id, COUNT(*) AS records, SUM(valueBytes) AS logicalBytes' +
      (attachments ? ', SUM(bytes) AS bytes, SUM(deleted) AS archivedCount, SUM(bytes * deleted) AS archivedBytes' : '') +
      ' FROM (SELECT world_id, ' + valueBytes(db, table) + ' AS valueBytes' +
      (attachments ? ', bytes, archived_at IS NOT NULL AS deleted' : '') +
      ' FROM main."' + table + '" ORDER BY world_id) GROUP BY world_id',
    )
    for (const row of rows.iterate()) {
      const project = projects.get(String(row.world_id))
      if (!project) throw new Error('存储统计发现缺少所属世界观的记录')
      project.records += Number(row.records)
      project.logicalBytes += Number(row.logicalBytes)
      if (attachments) {
        project.attachments = {
          count: Number(row.records), bytes: Number(row.bytes),
          archivedCount: Number(row.archivedCount), archivedBytes: Number(row.archivedBytes),
        }
      }
    }
  }
  return [...projects.values()]
}

function snapshot(db: DatabaseSync): StorageUsage {
  const row = db.prepare('SELECT count(*) AS applied, max(version) AS version FROM main.schema_migrations').get()
  if (row?.applied !== currentSchemaVersion || row.version !== currentSchemaVersion) {
    throw new Error('数据库版本不支持只读统计')
  }
  const projects = projectUsage(db)
  const totals = emptyTotals()
  for (const project of projects) {
    totals.records += project.records
    totals.logicalBytes += project.logicalBytes
    for (const key of ['count', 'bytes', 'archivedCount', 'archivedBytes'] as const) {
      totals.attachments[key] += project.attachments[key]
    }
  }
  const pageSize = Number(db.prepare('PRAGMA main.page_size').get()!.page_size)
  const pageCount = Number(db.prepare('PRAGMA main.page_count').get()!.page_count)
  const freelistCount = Number(db.prepare('PRAGMA main.freelist_count').get()!.freelist_count)
  const sqlite = { pageSize, pageCount, freelistCount, reusableBytes: pageSize * freelistCount }
  const path = db.location()
  if (!path) return { database: 'memory', sqlite, files: null, projects, totals }
  // File lengths are point-in-time observations, independent of the logical database snapshot.
  return { database: 'disk', sqlite, files: storageFiles(path), projects, totals }
}

export function readStorageUsage(db: DatabaseSync): StorageUsage {
  if (db.isTransaction) return snapshot(db)
  db.exec('BEGIN DEFERRED')
  try {
    const result = snapshot(db)
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
