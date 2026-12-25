import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createApp } from '../src/server/app.js'
import { commitRevision, createProject, listConflictIds, openStorage, setEntityArchived } from '../src/server/storage/index.js'
import { defaultMigrationsDir } from '../src/server/storage/migrations.js'

const temporaryDirectories: string[] = []
const databases: DatabaseSync[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true })
  vi.restoreAllMocks()
})

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), 'omniloom-storage-'))
  temporaryDirectories.push(path)
  return path
}

function openMemory() {
  const db = openStorage(':memory:')
  databases.push(db)
  return db
}

function fixture(db: DatabaseSync, suffix = '') {
  const project = createProject(db, { name: '艾瑟兰', timeUnit: '秒' })
  const { worldId } = project
  const typeId = 'person' + suffix
  const entityId = 'arthur' + suffix
  const targetId = 'orlan' + suffix
  const fieldId = 'title' + suffix
  const relationTypeId = 'governs' + suffix
  db.prepare('INSERT INTO entity_types (id, world_id, name) VALUES (?, ?, ?)').run(typeId, worldId, '人物')
  const insertEntity = db.prepare('INSERT INTO entities (id, world_id, type_id, label) VALUES (?, ?, ?, ?)')
  insertEntity.run(entityId, worldId, typeId, '亚瑟')
  insertEntity.run(targetId, worldId, typeId, '奥兰')

  const insertField = db.prepare(`
    INSERT INTO field_definitions (id, world_id, type_id, key, value_kind, cardinality, temporal_mode)
    VALUES (?, ?, ?, ?, ?, ?, 'dynamic')
  `)
  insertField.run(fieldId, worldId, typeId, '身份', 'text', 'single')
  insertField.run('many' + suffix, worldId, typeId, '称号', 'text', 'multi')
  insertField.run('home' + suffix, worldId, typeId, '故乡', 'reference', 'single')
  insertField.run('number' + suffix, worldId, typeId, '计数', 'number', 'single')
  insertField.run('boolean' + suffix, worldId, typeId, '启用', 'boolean', 'single')

  db.prepare('INSERT INTO relation_types (id, world_id, name, inverse_label, is_symmetric) VALUES (?, ?, ?, ?, 0)')
    .run(relationTypeId, worldId, '统治', '受统治')
  return { ...project, entityId, targetId, fieldId, relationTypeId }
}

function known(tick: number) { return { kind: 'known', tick } as const }
const unbounded = { kind: 'unbounded' } as const
const unknown = { kind: 'unknown' } as const

function factFor(project: ReturnType<typeof fixture>, value: string, start = 130, end = 145) {
  return {
    branchId: project.branchId, entityId: project.entityId, fieldId: project.fieldId,
    from: known(start), to: known(end), canonStatus: 'canon', source: '作者录入',
    value: { kind: 'text', value },
  } as const
}

function relationFor(project: ReturnType<typeof fixture>) {
  return {
    branchId: project.branchId, typeId: project.relationTypeId,
    sourceId: project.entityId, targetId: project.targetId,
    from: known(130), to: known(145), canonStatus: 'canon', source: '作者录入',
  } as const
}

it('服务配置临时路径时初始化落盘数据库，关闭时释放连接', async () => {
  const path = join(tempDir(), 'isolated', 'studio.sqlite')
  const close = vi.spyOn(DatabaseSync.prototype, 'close')
  const app = createApp({ databasePath: path })
  try {
    await app.ready()
    const reader = new DatabaseSync(path, { readOnly: true })
    try {
      expect(reader.prepare('SELECT version FROM schema_migrations').get()?.version).toBe(1)
      expect(reader.prepare('SELECT count(*) AS size FROM worlds').get()?.size).toBe(0)
    } finally {
      reader.close()
    }
  } finally {
    await app.close()
  }
  expect(close).toHaveBeenCalledTimes(2)
})

it('迁移可重复执行，升级后保留项目与主分支，拒绝校验值漂移和未知版本', () => {
  const directory = tempDir()
  const first = join(directory, '001_initial.sql')
  const original = readFileSync(join(defaultMigrationsDir, '001_initial.sql'), 'utf8')
  writeFileSync(first, original)
  const file = join(directory, 'upgrade.sqlite')
  let db = openStorage(file, directory)
  const { worldId, branchId } = createProject(db, { name: '旧项目', timeUnit: '秒' })
  const before = db.prepare('SELECT * FROM schema_migrations').all()
  db.close()

  writeFileSync(join(directory, '002_upgrade.sql'), "ALTER TABLE worlds ADD COLUMN note TEXT NOT NULL DEFAULT '';")
  for (let attempt = 0; attempt < 2; attempt++) {
    db = openStorage(file, directory)
    try {
      expect(db.prepare('SELECT id, main_branch_id, note FROM worlds').get())
        .toEqual({ id: worldId, main_branch_id: branchId, note: '' })
      const versions = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
      expect(versions.map(row => row.version)).toEqual([1, 2])
      expect(versions[0]).toEqual(before[0])
    } finally {
      db.close()
    }
  }

  writeFileSync(first, original + '\n-- 已应用脚本的改动')
  expect(() => openStorage(file, directory)).toThrow(/校验值/)
  writeFileSync(first, original)
  const raw = new DatabaseSync(file)
  raw.exec("INSERT INTO schema_migrations VALUES (3, 'unknown', 'now')")
  raw.close()
  expect(() => openStorage(file, directory)).toThrow(/未知/)
})

it('后续迁移失败时回滚本次批次的 DDL、数据和版本', () => {
  const directory = tempDir()
  writeFileSync(join(directory, '001_initial.sql'), readFileSync(join(defaultMigrationsDir, '001_initial.sql')))
  const path = join(directory, 'rollback.sqlite')
  const prior = openStorage(path, directory)
  const { worldId } = createProject(prior, { name: '原名', timeUnit: '自定义刻度' })
  prior.close()
  writeFileSync(join(directory, '002_upgrade.sql'), "CREATE TABLE added (id INTEGER); UPDATE worlds SET name = '改名';")
  writeFileSync(join(directory, '003_fail.sql'), 'INSERT INTO missing VALUES (1);')
  expect(() => openStorage(path, directory)).toThrow(/missing/)

  const db = new DatabaseSync(path)
  databases.push(db)
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'added'").get()).toBeUndefined()
  expect(db.prepare('SELECT name FROM worlds WHERE id = ?').get(worldId)?.name).toBe('原名')
  expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 1 }])
})

it('无主分支的项目不能提交，主分支失败时不留下项目', () => {
  const db = openMemory()
  expect(() => db.exec("INSERT INTO worlds (id, name, time_unit, main_branch_id) VALUES ('orphan', '孤立', '秒', 'missing')"))
    .toThrow(/FOREIGN KEY/)
  db.exec(`CREATE TRIGGER fail_main BEFORE INSERT ON branches
    WHEN NEW.is_main = 1 BEGIN SELECT RAISE(ABORT, '主分支失败'); END`)
  expect(() => createProject(db, { name: '失败', timeUnit: '秒' })).toThrow(/主分支失败/)
  expect(db.prepare('SELECT count(*) AS size FROM worlds').get()?.size).toBe(0)
  db.exec('DROP TRIGGER fail_main')

  const { worldId, branchId } = createProject(db, { name: '新项目', timeUnit: '秒' })
  expect(db.prepare('SELECT main_branch_id FROM worlds WHERE id = ?').get(worldId)?.main_branch_id).toBe(branchId)
  expect(() => db.prepare("INSERT INTO branches (id,world_id,name,is_main) VALUES ('duplicate', ?, '第二个主分支', 1)").run(worldId)).toThrow()
  expect(() => db.prepare('UPDATE branches SET is_main = 0 WHERE id = ?').run(branchId)).toThrow()
  expect(() => db.prepare('DELETE FROM branches WHERE id = ?').run(branchId)).toThrow()
})

it('拒绝跨项目及缺失引用，归档后仍保留引用', () => {
  const db = openMemory()
  const a = fixture(db)
  const b = fixture(db, '-b')
  const fact = factFor(a, '国王')
  expect(() => commitRevision(db, { worldId: a.worldId, reason: '串分支', facts: [{ ...fact, branchId: b.branchId }] })).toThrow()
  expect(() => commitRevision(db, { worldId: a.worldId, reason: '串字段', facts: [{ ...fact, fieldId: b.fieldId }] })).toThrow()
  expect(() => commitRevision(db, {
    worldId: a.worldId, reason: '串引用',
    facts: [{ ...fact, fieldId: 'home', value: { kind: 'reference', value: b.entityId } }],
  })).toThrow()
  expect(() => commitRevision(db, {
    worldId: a.worldId, reason: '串关系', relations: [{ ...relationFor(a), targetId: b.targetId }],
  })).toThrow()
  expect(() => db.prepare("INSERT INTO entities (id, world_id, label, type_id) VALUES ('invalid', ?, '空', NULL)")
    .run(a.worldId)).toThrow(/NOT NULL/)
  expect(() => db.exec("INSERT INTO revisions VALUES ('missing-project', 1, 'now', '测试')")).toThrow(/FOREIGN KEY/)

  commitRevision(db, { worldId: b.worldId, reason: 'B1' })
  commitRevision(db, { worldId: b.worldId, reason: 'B2' })
  const { factIds, relationIds } = commitRevision(db, {
    worldId: a.worldId, reason: '关联', facts: [fact], relations: [relationFor(a)],
  })
  expect(() => db.prepare('UPDATE facts SET retired_rev = 2 WHERE id = ?').run(factIds[0]!)).toThrow(/FOREIGN KEY/)
  expect(setEntityArchived(db, b.worldId, a.entityId, true)).toBe(false)
  expect(setEntityArchived(db, a.worldId, a.entityId, true)).toBe(true)
  expect(db.prepare('SELECT archived_at FROM entities WHERE world_id = ? AND id = ?').get(a.worldId, a.entityId)?.archived_at)
    .toEqual(expect.any(String))
  expect(db.prepare('SELECT source_id FROM relations WHERE world_id = ? AND target_id = ? AND id = ?')
    .get(a.worldId, a.targetId, relationIds[0]!)?.source_id).toBe(a.entityId)
  expect(() => db.prepare('DELETE FROM entities WHERE id = ?').run(a.entityId)).toThrow(/FOREIGN KEY/)
})

it('保持类型、时间、修订与设定语义，失败时回滚整次替换', () => {
  const db = openMemory()
  const project = fixture(db)
  const fact = factFor(project, '国王')
  const options = { worldId: project.worldId, reason: '录入' }
  const initial = commitRevision(db, {
    ...options,
    facts: [
      { ...fact, from: unbounded, to: unknown },
      { ...fact, value: { kind: 'text', value: '' } },
      { ...fact, value: { kind: 'unknown' } },
      { ...fact, value: { kind: 'null' } },
      { ...fact, fieldId: 'number', value: { kind: 'number', value: 0 } },
      { ...fact, fieldId: 'boolean', value: { kind: 'boolean', value: false } },
    ],
    relations: [relationFor(project)],
  })
  expect(db.prepare('SELECT from_kind, from_tick, to_kind, to_tick FROM facts WHERE id = ?').get(initial.factIds[0]!))
    .toEqual({ from_kind: 'unbounded', from_tick: null, to_kind: 'unknown', to_tick: null })
  expect(db.prepare('SELECT value_state, text_value FROM facts WHERE id = ?').get(initial.factIds[1]!))
    .toEqual({ value_state: 'known', text_value: '' })
  expect(db.prepare('SELECT number_value FROM facts WHERE id = ?').get(initial.factIds[4]!)?.number_value).toBe(0)
  expect(db.prepare('SELECT bool_value FROM facts WHERE id = ?').get(initial.factIds[5]!)?.bool_value).toBe(0)
  expect(() => commitRevision(db, {
    ...options, retireFactIds: [initial.factIds[0]!], facts: [{ ...fact, to: known(130) }],
  })).toThrow(/CHECK/)
  expect(db.prepare('SELECT retired_rev FROM facts WHERE id = ?').get(initial.factIds[0]!)?.retired_rev).toBeNull()
  expect(db.prepare('SELECT count(*) AS size FROM revisions').get()?.size).toBe(1)
  expect(() => commitRevision(db, { ...options, facts: [{ ...fact, from: known(Number.MAX_SAFE_INTEGER + 1) }] })).toThrow(/安全整数/)
  expect(() => commitRevision(db, { ...options, facts: [{ ...fact, value: { kind: 'number', value: 10 } }] })).toThrow(/类型/)
  expect(() => commitRevision(db, { ...options, relations: [{ ...relationFor(project), to: known(129) }] })).toThrow(/CHECK/)

  const corrected = commitRevision(db, {
    ...options, reason: '更正',
    retireFactIds: [initial.factIds[0]!],
    retireRelationIds: initial.relationIds,
    facts: [{ ...fact, from: unbounded, to: unknown, value: { kind: 'text', value: '摄政' } }],
    relations: [relationFor(project)],
  })
  expect(corrected.revision).toBe(2)
  expect(db.prepare('SELECT text_value, created_rev, retired_rev, to_kind FROM facts WHERE id = ?').get(initial.factIds[0]!))
    .toEqual({ text_value: '国王', created_rev: 1, retired_rev: 2, to_kind: 'unknown' })
  expect(db.prepare('SELECT created_rev, retired_rev FROM relations WHERE id = ?').get(initial.relationIds[0]!))
    .toEqual({ created_rev: 1, retired_rev: 2 })
  expect(() => db.prepare("UPDATE field_definitions SET cardinality = 'multi' WHERE id = ?").run(project.fieldId))
    .toThrow(/字段语义/)
  expect(() => db.prepare('UPDATE relation_types SET is_symmetric = 1 WHERE id = ?').run(project.relationTypeId))
    .toThrow(/关系对称性/)
  db.prepare('UPDATE facts SET retired_rev = ? WHERE id = ?').run(corrected.revision, initial.factIds[4]!)
  expect(() => db.prepare("UPDATE field_definitions SET value_kind = 'text' WHERE id = 'number'").run())
    .toThrow(/字段语义/)
  expect(() => db.prepare(`
    INSERT INTO facts (id, world_id, entity_id, field_id, value_state, text_value, number_value,
      branch_id, from_kind, from_tick, from_precision, to_kind, canon_status, source, created_rev)
    VALUES ('invalid', ?, ?, ?, 'known', '双列', 1, ?, 'known', 100, 0, 'unbounded', 'canon', '测试', 2)
  `).run(project.worldId, project.entityId, project.fieldId, project.branchId)).toThrow(/CHECK/)
  expect(() => db.prepare(`
    INSERT INTO relations (id, world_id, type_id, source_id, target_id,
      branch_id, from_kind, from_tick, to_kind, canon_status, source, created_rev)
    VALUES ('invalid', ?, ?, ?, ?, ?, 'unknown', 100, 'unbounded', 'canon', '测试', 2)
  `).run(project.worldId, project.relationTypeId, project.entityId, project.targetId, project.branchId)).toThrow(/CHECK/)
  expect(() => db.prepare("UPDATE facts SET text_value = '覆盖' WHERE id = ?").run(initial.factIds[0]!))
    .toThrow(/历史记录/)
  expect(() => db.prepare('DELETE FROM relations WHERE id = ?').run(initial.relationIds[0]!)).toThrow(/历史记录/)
})

it('拒绝删除或替换仅被旧修订引用的定义，解锁时间单位但仍锁定项目 ID 和主分支', () => {
  const db = openMemory()
  const project = fixture(db)
  const { worldId, fieldId, relationTypeId } = project
  const { factIds, relationIds } = commitRevision(db, {
    worldId, reason: '旧记录', facts: [factFor(project, '国王')], relations: [relationFor(project)],
  })
  commitRevision(db, { worldId, reason: '退役', retireFactIds: factIds, retireRelationIds: relationIds })
  expect(db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers).toBe(1)

  expect(() => db.prepare('DELETE FROM field_definitions WHERE world_id = ? AND id = ?').run(worldId, fieldId))
    .toThrow(/不能删除或替换字段/)
  expect(() => db.prepare(`
    INSERT OR REPLACE INTO field_definitions
      (id, world_id, type_id, key, value_kind, cardinality, temporal_mode)
    SELECT id, world_id, type_id, key, value_kind, 'multi', temporal_mode
    FROM field_definitions WHERE world_id = ? AND id = ?
  `).run(worldId, fieldId)).toThrow(/不能删除或替换字段/)

  expect(() => db.prepare('DELETE FROM relation_types WHERE world_id = ? AND id = ?').run(worldId, relationTypeId))
    .toThrow(/不能删除或替换关系类型/)
  expect(() => db.prepare(`
    INSERT OR REPLACE INTO relation_types (id, world_id, name, inverse_label, is_symmetric)
    SELECT id, world_id, name, inverse_label, 1 FROM relation_types WHERE world_id = ? AND id = ?
  `).run(worldId, relationTypeId)).toThrow(/不能删除或替换关系类型/)

  db.prepare("UPDATE worlds SET time_unit = '星年' WHERE id = ?").run(worldId)
  expect(db.prepare('SELECT time_unit FROM worlds WHERE id = ?').get(worldId)?.time_unit).toBe('星年')

  expect(() => db.prepare("UPDATE worlds SET id = 'other-id' WHERE id = ?").run(worldId))
    .toThrow(/不能修改项目 ID 或主分支/)
  expect(() => db.prepare("UPDATE worlds SET main_branch_id = 'other-branch' WHERE id = ?").run(worldId))
    .toThrow(/不能修改项目 ID 或主分支/)
  expect(() => db.prepare(`
    INSERT OR REPLACE INTO worlds (id, name, summary, time_unit, archived_at, main_branch_id)
    SELECT id, name, summary, '分钟', archived_at, 'other-branch' FROM worlds WHERE id = ?
  `).run(worldId)).toThrow(/不能替换项目主分支/)

  expect(db.prepare('SELECT time_unit FROM worlds WHERE id = ?').get(worldId)?.time_unit).toBe('星年')
  expect(db.prepare('SELECT cardinality FROM field_definitions WHERE id = ?').get(fieldId)?.cardinality).toBe('single')
  expect(db.prepare('SELECT is_symmetric FROM relation_types WHERE id = ?').get(relationTypeId)?.is_symmetric).toBe(0)
  expect(db.prepare('SELECT text_value, from_tick, to_tick, created_rev, retired_rev FROM facts WHERE id = ?')
    .get(factIds[0]!)).toEqual({ text_value: '国王', from_tick: 130, to_tick: 145, created_rev: 1, retired_rev: 2 })
  expect(db.prepare('SELECT source_id, target_id, created_rev, retired_rev FROM relations WHERE id = ?')
    .get(relationIds[0]!)).toEqual({ source_id: project.entityId, target_id: project.targetId, created_rev: 1, retired_rev: 2 })
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('对称边统一排序且同一有效修订中只存一次', () => {
  const db = openMemory()
  const project = fixture(db)
  db.prepare('UPDATE relation_types SET is_symmetric = 1 WHERE id = ?').run(project.relationTypeId)
  const relation = relationFor(project)
  const options = { worldId: project.worldId, reason: '对称边' }
  const reverse = { ...relation, sourceId: relation.targetId, targetId: relation.sourceId }
  const { relationIds } = commitRevision(db, { ...options, relations: [reverse] })
  expect(db.prepare('SELECT source_id, target_id FROM relations WHERE id = ?').get(relationIds[0]!))
    .toEqual({ source_id: relation.sourceId, target_id: relation.targetId })
  expect(() => commitRevision(db, { ...options, relations: [relation] })).toThrow(/UNIQUE/)
})

it('只标记当前修订中确定重叠、值不同的单值正史，并返回所有涉事记录', () => {
  const db = openMemory()
  const a = fixture(db)
  const b = fixture(db, '-b')
  const options = { worldId: a.worldId, reason: '身份' }
  const fact = factFor(a, '国王')
  const { factIds } = commitRevision(db, {
    ...options,
    facts: [
      fact, factFor(a, '流亡者', 144, 145), factFor(a, '摄政', 143, 144),
      factFor(a, '继任者', 145, 155), { ...fact, from: unknown, value: { kind: 'text', value: '未知时间' } },
      { ...fact, canonStatus: 'draft', value: { kind: 'text', value: '草稿' } },
      { ...fact, fieldId: 'many' }, { ...factFor(a, '另一称号'), fieldId: 'many' },
    ],
  })
  commitRevision(db, { worldId: b.worldId, reason: '独立项目', facts: [factFor(b, '国王')] })
  expect(listConflictIds(db, b.worldId, b.branchId)).toEqual([])
  expect(listConflictIds(db, a.worldId, a.branchId)).toEqual(factIds.slice(0, 3).sort())
  commitRevision(db, { ...options, retireFactIds: factIds.slice(1, 3), facts: [fact] })
  expect(listConflictIds(db, a.worldId, a.branchId)).toEqual([])
  const timeless = commitRevision(db, {
    ...options, facts: [{ ...fact, from: unbounded, to: unbounded, value: { kind: 'text', value: '永任' } }],
  })
  expect(listConflictIds(db, a.worldId, a.branchId)).toContain(timeless.factIds[0]!)
})

it('004 至 007 串行迁移幂等，v3 升新版与从零建库一致并无损回填历法、纪元与精度', () => {
  const path = join(tempDir(), 'v3-to-v4.sqlite')
  const v3 = openStorage(path, defaultMigrationsDir, 3)
  const project = fixture(v3)
  const { factIds, relationIds } = commitRevision(v3, {
    worldId: project.worldId,
    reason: 'v3历史',
    facts: [
      factFor(project, '初任', 100, 120),
      { ...factFor(project, '无界', 100, 120), from: unbounded, to: unknown },
    ],
    relations: [relationFor(project)],
  })
  v3.prepare("INSERT INTO documents VALUES ('doc-1', ?, '旧文档', '正文', 1, '2026-01-01T00:00:00.000Z')").run(project.worldId)
  v3.prepare("INSERT INTO events VALUES ('ev-1', ?, ?, '有终点', '描述', 10, 20, NULL, '作者', 'canon', 1)")
    .run(project.worldId, project.branchId)
  v3.prepare("INSERT INTO events VALUES ('ev-2', ?, ?, '无终点', '描述', 30, NULL, NULL, '作者', 'canon', 1)")
    .run(project.worldId, project.branchId)
  v3.close()

  for (let attempt = 0; attempt < 2; attempt++) {
    const upgraded = openStorage(path)
    try {
      expect(upgraded.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version))
        .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      if (attempt === 0) {
        const fresh = openMemory()
        const shape = (conn: DatabaseSync) => JSON.stringify(conn.prepare(`
          SELECT type, name, tbl_name, sql FROM sqlite_schema
          WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name
        `).all())
        expect(shape(upgraded)).toBe(shape(fresh))
      }

      expect(upgraded.prepare('SELECT from_tick, from_precision, to_tick, to_precision FROM facts WHERE id = ?').get(factIds[0]!))
        .toEqual({ from_tick: 100, from_precision: 0, to_tick: 120, to_precision: 0 })
      expect(upgraded.prepare('SELECT from_precision, to_precision FROM facts WHERE id = ?').get(factIds[1]!))
        .toEqual({ from_precision: null, to_precision: null })
      expect(upgraded.prepare('SELECT from_tick, from_precision, to_tick, to_precision FROM relations WHERE id = ?').get(relationIds[0]!))
        .toEqual({ from_tick: 130, from_precision: 0, to_tick: 145, to_precision: 0 })
      expect(upgraded.prepare('SELECT start_tick, start_precision, end_tick, end_precision, archived_at FROM events WHERE id = ?').get('ev-1'))
        .toEqual({ start_tick: 10, start_precision: 0, end_tick: 20, end_precision: 0, archived_at: null })
      expect(upgraded.prepare('SELECT start_tick, start_precision, end_tick, end_precision, archived_at FROM events WHERE id = ?').get('ev-2'))
        .toEqual({ start_tick: 30, start_precision: 0, end_tick: null, end_precision: null, archived_at: null })
      expect(upgraded.prepare('SELECT archived_at FROM documents WHERE id = ?').get('doc-1')).toEqual({ archived_at: null })

      const calendar = upgraded.prepare('SELECT * FROM calendars WHERE world_id = ?').get(project.worldId) as Record<string, unknown>
      expect(z.uuid().safeParse(calendar.id).success).toBe(true)
      expect(calendar).toMatchObject({
        name: '默认历法', is_default: 1, base_tick_scale: 1, has_year_zero: 0, before_era_prefix: '前', leap_rule: 'none',
      })
      expect(JSON.parse(String(calendar.levels_json))).toEqual([{ name: '秒', base: 1 }])

      const era = upgraded.prepare('SELECT * FROM calendar_eras WHERE world_id = ? AND calendar_id = ?')
        .get(project.worldId, String(calendar.id)) as Record<string, unknown>
      expect(z.uuid().safeParse(era.id).success).toBe(true)
      expect(era).toMatchObject({ name: '纪元', anchor_tick: 0, epoch_tick: 0, anchor_event_id: null })
    } finally {
      upgraded.close()
    }
  }
})

it('历史触发器保护精度列不被篡改，并校验事实、关系与事件精度一致性', () => {
  const db = openMemory()
  const project = fixture(db)
  const { factIds, relationIds } = commitRevision(db, {
    worldId: project.worldId,
    reason: '带精度写入',
    facts: [{ ...factFor(project, '国王', 100, 200), from: { kind: 'known', tick: 100, precision: 2 }, to: { kind: 'known', tick: 200, precision: 3 } }],
    relations: [{ ...relationFor(project), from: { kind: 'known', tick: 100, precision: 1 }, to: { kind: 'known', tick: 200, precision: 4 } }],
  })
  const rev2 = commitRevision(db, { worldId: project.worldId, reason: '第二修订' }).revision

  expect(() => db.prepare('UPDATE facts SET from_precision = 5, retired_rev = ? WHERE id = ?').run(rev2, factIds[0]!))
    .toThrow(/历史记录/)
  expect(() => db.prepare('UPDATE facts SET to_precision = 5, retired_rev = ? WHERE id = ?').run(rev2, factIds[0]!))
    .toThrow(/历史记录/)
  expect(() => db.prepare('UPDATE relations SET from_precision = 5, retired_rev = ? WHERE id = ?').run(rev2, relationIds[0]!))
    .toThrow(/历史记录/)
  expect(() => db.prepare('UPDATE relations SET to_precision = 5, retired_rev = ? WHERE id = ?').run(rev2, relationIds[0]!))
    .toThrow(/历史记录/)

  // 仅修改 retired_rev 仍允许
  db.prepare('UPDATE facts SET retired_rev = ? WHERE id = ?').run(rev2, factIds[0]!)
  db.prepare('UPDATE relations SET retired_rev = ? WHERE id = ?').run(rev2, relationIds[0]!)

  // 精度触发器拦截边界与精度不匹配
  expect(() => db.prepare(`
    INSERT INTO facts (id, world_id, entity_id, field_id, value_state, text_value,
      branch_id, from_kind, from_tick, from_precision, to_kind, to_tick, to_precision, canon_status, source, created_rev)
    VALUES ('bad-f1', ?, ?, ?, 'known', '值', ?, 'known', 10, NULL, 'unbounded', NULL, NULL, 'canon', '测试', ?)
  `).run(project.worldId, project.entityId, project.fieldId, project.branchId, rev2)).toThrow(/精度/)
  expect(() => db.prepare(`
    INSERT INTO facts (id, world_id, entity_id, field_id, value_state, text_value,
      branch_id, from_kind, from_tick, from_precision, to_kind, to_tick, to_precision, canon_status, source, created_rev)
    VALUES ('bad-f2', ?, ?, ?, 'known', '值', ?, 'unbounded', NULL, 0, 'unbounded', NULL, NULL, 'canon', '测试', ?)
  `).run(project.worldId, project.entityId, project.fieldId, project.branchId, rev2)).toThrow(/精度/)
  expect(() => db.prepare(`
    INSERT INTO relations (id, world_id, type_id, source_id, target_id,
      branch_id, from_kind, from_tick, from_precision, to_kind, to_tick, to_precision, canon_status, source, created_rev)
    VALUES ('bad-r1', ?, ?, ?, ?, ?, 'known', 10, NULL, 'unbounded', NULL, NULL, 'canon', '测试', ?)
  `).run(project.worldId, project.relationTypeId, project.entityId, project.targetId, project.branchId, rev2)).toThrow(/精度/)
  expect(() => db.prepare(`
    INSERT INTO events (id, world_id, branch_id, title, description, start_tick, end_tick, location_id, source, canon_status, version, start_precision, end_precision)
    VALUES ('bad-e1', ?, ?, '缺结束精度', '', 10, 20, NULL, '作者', 'canon', 1, 0, NULL)
  `).run(project.worldId, project.branchId)).toThrow(/精度/)
  db.prepare(`
    INSERT INTO events (id, world_id, branch_id, title, description, start_tick, end_tick, location_id, source, canon_status, version, start_precision, end_precision)
    VALUES ('ok-e1', ?, ?, '正常事件', '', 10, NULL, NULL, '作者', 'canon', 1, 0, NULL)
  `).run(project.worldId, project.branchId)
  expect(() => db.prepare('UPDATE events SET end_tick = 20 WHERE id = ?').run('ok-e1')).toThrow(/精度/)
})
