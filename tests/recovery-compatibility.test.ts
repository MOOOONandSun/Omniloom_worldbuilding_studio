import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { commitRevision, createProject, openStorage } from '../src/server/storage/index.js'
import { createRuleSet } from '../src/server/v04/store.js'
import { currentSchemaVersion } from '../src/server/recovery/store.js'
import { backend, known, text, unlimited, type Imported } from './backend-fixture.js'

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const now = '2026-01-01T00:00:00.000Z'
const schemas = [3, 4, 5, 6, 7, 8, 9, 10] as const

// Build fixtures with exactly the migrations shipped at each version. Never open a user's files.
function seed(db: DatabaseSync, schema: number) {
  const { worldId, branchId } = createProject(db, { name: '隔离样例 ' + schema, timeUnit: '轮', calendarPreset: 'single' })
  const type = randomUUID(), entity = randomUUID(), field = randomUUID(), event = randomUUID(), doc = randomUUID()
  db.prepare("INSERT INTO entity_types VALUES (?, ?, '人物')").run(type, worldId)
  db.prepare("INSERT INTO entities VALUES (?, ?, ?, '记录员', NULL)").run(entity, worldId, type)
  db.prepare("INSERT INTO field_definitions VALUES (?, ?, ?, NULL, '职务', 'text', 'single', 'dynamic')")
    .run(field, worldId, type)
  const input = { branchId, entityId: entity, fieldId: field, from: known(-10), to: unlimited,
    canonStatus: 'canon' as const, source: '旧稿' }
  const first = commitRevision(db, { worldId, reason: '初稿', facts: [{ ...input, value: text('学徒') }] })
  commitRevision(db, { worldId, reason: '纠正', retireFactIds: first.factIds,
    facts: [{ ...input, value: text('记录员') }] })
  db.prepare(`INSERT INTO documents (id, world_id, title, body, version, updated_at)
    VALUES (?, ?, '日志', ?, 3, ?)`).run(doc, worldId, '🌊\n[[资料:' + entity + '/' + field + '@-7]]', now)
  db.prepare('INSERT INTO document_links VALUES (?, ?, ?, 0)').run(worldId, doc, entity)
  db.prepare(`INSERT INTO events (id, world_id, branch_id, title, description, start_tick, source, canon_status, version)
    VALUES (?, ?, ?, '值班', '', 12, '手稿', 'canon', 1)`).run(event, worldId, branchId)
  db.prepare('INSERT INTO event_participants VALUES (?, ?, ?, 0)').run(worldId, event, entity)
  if (schema >= 4) db.prepare("UPDATE calendar_eras SET name='新纪' WHERE world_id=?").run(worldId)
  if (schema >= 5) db.prepare('INSERT INTO event_uncertainty VALUES (?, ?, 11, 0, 13, 0)').run(worldId, event)
  if (schema >= 6) db.prepare("INSERT INTO field_display_names VALUES (?, ?, '岗位')").run(worldId, field)
  if (schema >= 7) db.prepare("INSERT INTO novels VALUES (?, ?, '日志集', '', 1, NULL)").run(randomUUID(), worldId)
  if (schema >= 8) createRuleSet(db, worldId, { name: '样例', summary: '',
    program: { rules: [{ name: '定量', set: { key: 'stock', value: 23 } }] } })
  if (schema >= 9) {
    const file = Buffer.from('跨版本核验')
    db.prepare(`INSERT INTO attachments (id,world_id,document_id,role,filename,description,mime,bytes,sha256,
      content_base64,created_at,updated_at,archived_at,version)
      VALUES (?,?,?,'attachment','说明.txt','','text/plain',?,?,?,?,?,?,2)`)
      .run(randomUUID(), worldId, doc, file.length, digest(file), file.toString('base64'), now, now, now)
  }
  // Use the on-disk table set, independent of the current exporter and its projectTables list.
  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name NOT GLOB 'sqlite_*' AND name <> 'schema_migrations'`).all()
  const data = Object.fromEntries(tables.map(({ name }) => {
    expect(name).toMatch(/^[a-z_]+$/)
    return [String(name), db.prepare('SELECT * FROM "' + name + '"').all()]
  }))
  const file = { application: 'omniloom', format: 'project-json', projectId: worldId,
    version: schema - 2, ...(schema === 3 ? {} : { schemaVersion: schema }), exportedAt: now, data }
  return { worldId, entity, file }
}

function verifyWorld(db: DatabaseSync, world: string, schema: number) {
  expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()?.v).toBe(currentSchemaVersion)
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
  const facts = db.prepare(`SELECT f.text_value, f.from_tick, f.from_precision, f.retired_rev,
    f.entity_id, f.field_id FROM facts f JOIN worlds w ON w.id=f.world_id AND w.main_branch_id=f.branch_id
    WHERE w.id=? ORDER BY f.created_rev`).all(world)
  expect(facts).toMatchObject([
    { text_value: '学徒', from_tick: -10, from_precision: 0, retired_rev: 2 },
    { text_value: '记录员', from_tick: -10, from_precision: 0, retired_rev: null },
  ])
  const { entity_id: entity, field_id: field } = facts[1]!
  const doc = db.prepare(`SELECT d.id,d.body,d.version FROM documents d JOIN document_links l
    ON l.world_id=d.world_id AND l.document_id=d.id WHERE d.world_id=? AND l.entity_id=?`).get(world, entity!)
  expect(doc).toMatchObject({ version: 3, body: '🌊\n[[资料:' + entity + '/' + field + '@-7]]' })
  expect(db.prepare(`SELECT e.start_tick FROM events e JOIN event_participants p ON p.event_id=e.id
    AND p.world_id=e.world_id WHERE e.world_id=? AND p.entity_id=?`).get(world, entity!)?.start_tick).toBe(12)
  expect(db.prepare('SELECT name FROM calendar_eras WHERE world_id=?').get(world)?.name).toBe(schema >= 4 ? '新纪' : '纪元')
  const features = [
    [5, 'event_uncertainty'], [6, 'field_display_names'], [7, 'novels'],
    [8, 'simulation_rule_versions'], [9, 'attachments'],
  ] as const
  for (const [since, table] of features) {
    const count = db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE world_id=?').get(world)?.n
    expect(count, table).toBe(schema >= since ? 1 : 0)
  }
  if (schema >= 9) {
    expect(db.prepare('SELECT document_id, sha256, archived_at FROM attachments WHERE world_id=?').get(world))
      .toEqual({ document_id: doc!.id, sha256: digest('跨版本核验'), archived_at: now })
  }
  return entity
}

it.each(schemas)('schema %i 的落盘升级、单世界搬运和快照恢复都保留历史与引用', async schema => {
  const api = await backend(true)
  expect(await api.read('/projects')).toEqual([])
  const live = api.db.location()!
  const id = randomUUID()
  const folder = join(dirname(live), 'backups', digest(basename(live)), id)
  mkdirSync(folder, { recursive: true })
  const snapshot = join(folder, 'snapshot.sqlite')
  const original = openStorage(snapshot, undefined, schema)
  const fixture = (() => {
    try { return seed(original, schema) }
    finally { original.close() }
  })()
  const bytes = readFileSync(snapshot)
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
    application: 'omniloom', format: 'sqlite-backup', version: 1, schemaVersion: schema, id,
    kind: 'manual', createdAt: now, checksum: digest(bytes), bytes: bytes.length, projectCount: 1,
  }))
  const disk = join(dirname(live), 'upgrade.sqlite')
  copyFileSync(snapshot, disk)
  const upgraded = openStorage(disk)
  try { expect(verifyWorld(upgraded, fixture.worldId, schema)).toBe(fixture.entity) }
  finally { upgraded.close() }

  const preview = await api.write<{ counts: Imported['counts'] }>('/projects/import/preview', fixture.file, 200)
  expect(preview).toMatchObject({ name: '隔离样例 ' + schema, version: schema - 2,
    sourceSchemaVersion: schema, schemaVersion: currentSchemaVersion })
  expect(await api.read('/projects')).toEqual([])
  const copy = await api.write<Imported>('/projects/import', fixture.file)
  expect(copy.counts).toEqual(preview.counts)
  expect(copy.projectId).not.toBe(fixture.worldId)
  expect(verifyWorld(api.db, copy.projectId, schema)).not.toBe(fixture.entity)
  const restore = async (key: string) => {
    const path = '/backups/' + key
    const plan = await api.read<{ token: string }>(path + '/preview')
    return api.write<{ safety: { id: string } }>(path + '/restore', { token: plan.token, confirm: '恢复整库' }, 200)
  }
  const result = await restore(id)
  await api.restart()
  expect(verifyWorld(api.db, fixture.worldId, schema)).toBe(fixture.entity)
  expect(api.db.prepare('SELECT id FROM worlds').all()).toEqual([{ id: fixture.worldId }])
  expect(digest(readFileSync(snapshot))).toBe(digest(bytes))
  await restore(result.safety.id)
  expect(api.db.prepare('SELECT id FROM worlds').all()).toEqual([{ id: copy.projectId }])
  expect(verifyWorld(api.db, copy.projectId, schema)).not.toBe(fixture.entity)
}, 20_000)
