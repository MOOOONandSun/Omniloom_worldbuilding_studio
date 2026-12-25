import { closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectFile, referenceCheck, TransferLimitError } from './project-file.js'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { z } from 'zod'
import { parseDynamicReferences } from '../../shared/history.js'
import { ProjectRequestError } from '../projects/store.js'
import { openStorage } from '../storage/index.js'
import { migrate, transaction } from '../storage/migrations.js'
import { currentSchemaVersion, projectTables, referenceSchema, verify } from './store.js'

const schemaVersions = { 1: 3, 2: 4, 3: 5, 4: 6, 5: 7, 6: 8, 7: 9, 8: 10 } as const
type FileVersion = keyof typeof schemaVersions
type Table = typeof projectTables[number]
type Scalar = null | string | number
type Row = Record<string, Scalar>
type Data = Map<Table, Iterable<Row>>

const envelope = z.strictObject({
  application: z.literal('omniloom'), format: z.literal('project-json'),
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8)]),
  schemaVersion: z.number().int().optional(), exportedAt: z.iso.datetime(),
  projectId: z.string().min(1).max(200), data: z.record(z.string(), z.unknown()),
})

function reject(message: string): never {
  throw new ProjectRequestError(422, 'INVALID_PROJECT_IMPORT', message)
}
const quote = (column: string) => '"' + column.replaceAll('"', '""') + '"'
function metadata(db: DatabaseSync, table: Table) {
  return db.prepare('PRAGMA main.table_xinfo(' + quote(table) + ')').all()
    .map(row => ({ name: String(row.name), type: String(row.type), generated: row.hidden !== 0 }))
}
function knownTables(db: DatabaseSync): Table[] {
  const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name))
  return projectTables.filter(name => present.has(name))
}
function readData(db: DatabaseSync, table: Table): Iterable<Row> {
  return db.prepare('SELECT * FROM main.' + quote(table) + ' ORDER BY rowid').iterate() as Iterable<Row>
}
function inputRows(db: DatabaseSync, file: ProjectFile, data: Record<string, unknown>, worldId: string): Data {
  const tables = knownTables(db)
  if (Object.keys(data).length !== tables.length || tables.some(name => !Object.hasOwn(data, name))) {
    reject('文件里的数据表与声明的导出版本不一致')
  }
  const parsed: Data = new Map()
  for (const table of tables) parsed.set(table, validatedRows(db, file, table, worldId))
  return parsed
}

function* validatedRows(db: DatabaseSync, file: ProjectFile, table: Table, worldId: string): Generator<Row> {
  const columns = metadata(db, table)
  let count = 0
  for (const entry of file.rows(table)) {
    count++
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) reject('存在无效数据行')
    if (Object.keys(entry).length !== columns.length || columns.some(col => !Object.hasOwn(entry, col.name))) {
      reject('数据表 ' + table + ' 的字段与导出版本不一致')
    }
    const row = entry as Record<string, unknown>
    if (row[table === 'worlds' ? 'id' : 'world_id'] !== worldId) reject('文件包含其他世界观的数据')
    for (const col of columns) {
      const scalar = row[col.name]
      if (table === 'attachments' && typeof scalar === 'string' && scalar.includes('\0')) reject('附件字段含非法空字符')
      if (scalar !== null && ((col.type === 'TEXT' && typeof scalar !== 'string') ||
        (col.type === 'INTEGER' && (typeof scalar !== 'number' || !Number.isSafeInteger(scalar))) ||
        (col.type === 'REAL' && (typeof scalar !== 'number' || !Number.isFinite(scalar))) ||
        !['TEXT', 'INTEGER', 'REAL'].includes(col.type))) reject('数据表 ' + table + ' 的值类型不合法')
      if (col.generated && col.name === 'main_branch_flag' && scalar !== 1) reject('主分支结构不合法')
    }
    yield row as Row
  }
  if (table === 'worlds' && count !== 1) reject('文件必须只包含一个世界观')
}

function insertRows(db: DatabaseSync, table: Table, rows: Iterable<Row>) {
  const columns = metadata(db, table).filter(col => !col.generated).map(col => col.name)
  const sql = 'INSERT INTO main.' + quote(table) + ' (' + columns.map(quote).join(', ') + ') VALUES (' +
    columns.map(() => '?').join(', ') + ')'
  const insert = db.prepare(sql)
  for (const row of rows) insert.run(...columns.map(col => row[col] as SQLInputValue))
}

function copyVerifiedRows(db: DatabaseSync, data: Data, check: () => void) {
  return transaction(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON')
    // Historical facts can legally outlive a removed component binding. Skip only the
    // current-binding insertion guard, within this transaction; validate portable invariants.
    const guard = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'facts_validate_field' AND type = 'trigger'").get()
    if (typeof guard?.sql !== 'string') throw Error('Missing local fact validation guard')
    db.exec('DROP TRIGGER main.facts_validate_field')
    for (const [table, rows] of data) insertRows(db, table, rows)
    db.exec(guard.sql)
    check()
  })
}

// Some compound links enforce their parent through an intermediate table only.
const nestedScopes: Partial<Record<Table, { column: string; owner: Table }>> = {
  map_markers: { column: 'map_id', owner: 'world_maps' },
  novel_chapters: { column: 'novel_id', owner: 'novels' },
  novel_scenes: { column: 'novel_id', owner: 'novels' },
}

const diagnosticTable = { fact: 'facts', relation: 'relations', cause: 'event_causality', batch: 'event_effect_batches' } as const
function remapData(db: DatabaseSync, original: string): { projectId: string; data: Data } {
  const tables = knownTables(db)
  const identities = new Map<Table, Map<string, string>>()
  for (const table of tables) {
    if (!metadata(db, table).some(column => column.name === 'id')) continue
    // Preserve relative UUID order as required by normalized symmetric relations.
    const count = Number(db.prepare('SELECT count(*) AS n FROM ' + quote(table)).get()!.n)
    const fresh = Array.from({ length: count }, () => randomUUID()).sort()
    const mapping = new Map<string, string>()
    for (const row of db.prepare('SELECT id FROM ' + quote(table) + ' ORDER BY id').iterate()) {
      mapping.set(String(row.id), fresh[mapping.size]!)
    }
    identities.set(table, mapping)
  }
  function replace(table: Table, old: Scalar) {
    if (old === null) return null
    const id = identities.get(table)?.get(String(old))
    if (!id) return reject('文件含失效或跨世界观的引用：' + table)
    return id
  }
  const projectId = replace('worlds', original)!
  const validReference = referenceCheck(db, original)
  const data: Data = new Map()
  for (const table of tables) {
    const refs = db.prepare('PRAGMA main.foreign_key_list(' + quote(table) + ')').all()
      .filter(ref => ref.to === 'id' && tables.includes(ref.table as Table))
    function* mappedRows(table: Table): Generator<Row> {
      for (const old of readData(db, table)) {
        const row = { ...old }
        if (typeof old.id === 'string') row.id = replace(table, old.id)
        if (old.world_id !== undefined) row.world_id = projectId
        for (const ref of refs) {
          const col = String(ref.from)
          row[col] = replace(ref.table as Table, old[col]!)
        }
        const nested = nestedScopes[table]
        if (nested) row[nested.column] = replace(nested.owner, old[nested.column]!)
        if (typeof old.body === 'string') {
          const body = old.body
          const parts: string[] = []
          let offset = 0
          for (const marker of parseDynamicReferences(body)) {
            const entity = replace('entities', marker.entityId)
            const field = marker.fieldId ? '/' + replace('field_definitions', marker.fieldId) : ''
            const fixed = marker.fixedTick ? '@' + marker.tick : ''
            if (!validReference(marker.entityId, marker.fieldId)) {
              reject('正文动态引用的属性不属于引用的资料')
            }
            parts.push(body.slice(offset, marker.at), '[[资料:' + entity + field + fixed + ']]')
            offset = marker.at + marker.raw.length
          }
          if (offset) row.body = parts.join('') + body.slice(offset)
        }
        yield row
      }
    }
    data.set(table, mappedRows(table))
  }
  function* aliases(): Generator<Row> {
    const hasExceptions = db.prepare('SELECT 1 FROM consistency_exceptions LIMIT 1').get()
    for (const [kind, table] of Object.entries(diagnosticTable)) {
      // Imported batches always need their origin for effect replay detection.
      if (kind !== 'batch' && !hasExceptions) continue
      const records = db.prepare(`SELECT t.id, coalesce(o.origin_id, t.id) AS origin
        FROM ${table} t LEFT JOIN diagnostic_origins o
          ON o.world_id=t.world_id AND o.kind=? AND o.record_id=t.id`)
      for (const item of records.iterate(kind)) {
        yield { world_id: projectId, kind, record_id: replace(table, String(item.id)), origin_id: String(item.origin) }
      }
    }
  }
  data.set('diagnostic_origins', aliases())
  return { projectId, data }
}

// Cleanup must never turn a committed import into a reported failure and prompt a duplicate retry.
function release(action: () => void) {
  try { action() }
  catch { console.warn('单世界导入临时资源关闭失败') }
}

type Transfer = { file: string; dir: string }
interface Summary {
  name: string
  version: FileVersion
  schemaVersion: number
  sourceSchemaVersion: number
  counts: Record<string, number>
}

function withCheckedProject<T>(work: Transfer, finish: (summary: Summary, checked: DatabaseSync,
  projectId: string, mainBranchId: string) => T): T {
  const fd = openSync(work.file, 'r')
  try {
    const input = new ProjectFile(fd)
    const header = envelope.safeParse(input.header())
    if (!header.success) reject('请选择织界导出的单世界 JSON 文件')
    const file = header.data
    const version = schemaVersions[file.version as FileVersion]
    if ((file.schemaVersion ?? (file.version === 1 ? 3 : null)) !== version) reject('不支持此版本的单世界 JSON 文件')
    const staged = openStorage(join(work.dir, 'source.sqlite'), undefined, version)
    try {
      const sourceReference = referenceSchema(version)
      copyVerifiedRows(staged, inputRows(staged, input, file.data, file.projectId), () => verify(staged, sourceReference.shape, version))
      migrate(staged)
      const mapped = remapData(staged, file.projectId)
      const checked = openStorage(join(work.dir, 'checked.sqlite'))
      try {
        const current = referenceSchema()
        copyVerifiedRows(checked, mapped.data, () => verify(checked, current.shape))
        const projectId = mapped.projectId
        const result = checked.prepare('SELECT name, main_branch_id AS mainBranchId FROM worlds WHERE id = ?').get(projectId)!
        const counts: Record<string, number> = {}
        for (const table of knownTables(checked)) {
          if (table !== 'diagnostic_origins') {
            counts[table] = Number(checked.prepare('SELECT count(*) AS n FROM ' + quote(table)).get()!.n)
          }
        }
        return finish({
          name: result.name as string, version: file.version, schemaVersion: currentSchemaVersion,
          sourceSchemaVersion: version, counts,
        }, checked, projectId, result.mainBranchId as string)
      } finally {
        release(() => checked.close())
      }
    } finally {
      release(() => staged.close())
    }
  } catch (error) {
    if (error instanceof TransferLimitError || (error instanceof ProjectRequestError && error.code === 'INVALID_PROJECT_IMPORT')) throw error
    reject('单世界 JSON 含无效记录、损坏引用或不兼容的历法，未写入数据')
  } finally {
    release(() => closeSync(fd))
  }
}

export function previewProjectImport(work: Transfer) {
  return withCheckedProject(work, summary => summary)
}

export function importProject(db: DatabaseSync, work: Transfer) {
  return withCheckedProject(work, ({ name, schemaVersion, counts }, checked, projectId, mainBranchId) => {
    const rows: Data = new Map()
    for (const table of knownTables(checked)) rows.set(table, readData(checked, table))
    copyVerifiedRows(db, rows, () => {
      if (db.prepare('PRAGMA foreign_key_check').get()) reject('导入的引用校验失败，未写入数据')
    })
    return { projectId, name, mainBranchId, schemaVersion, counts }
  })
}
