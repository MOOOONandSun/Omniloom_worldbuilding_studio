
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildCalendarLevels } from '../../shared/projects.js'
import type { CalendarPreset } from '../../shared/projects.js'
import { migrate, transaction } from './migrations.js'

export const defaultDatabasePath = join(import.meta.dirname, '../../../data/omniloom.sqlite')

export function openStorage(path: string, migrationsDir?: string, maxVersion?: number): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  try {
    db.exec('PRAGMA recursive_triggers = ON; PRAGMA busy_timeout = 5000')
    migrate(db, migrationsDir, maxVersion)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function createProject(
  db: DatabaseSync,
  input: { name: string; timeUnit?: string; summary?: string; calendarPreset?: CalendarPreset },
) {
  return transaction(db, () => {
    const worldId = randomUUID()
    const branchId = randomUUID()
    const timeUnit = input.timeUnit ?? '年'
    const preset: CalendarPreset = input.calendarPreset ?? 'standard365'
    db.prepare('INSERT INTO worlds (id, name, time_unit, summary, main_branch_id) VALUES (?, ?, ?, ?, ?)')
      .run(worldId, input.name, timeUnit, input.summary ?? '', branchId)
    db.prepare('INSERT INTO branches (id, world_id, name, is_main) VALUES (?, ?, ?, 1)')
      .run(branchId, worldId, '主分支')
    const hasCalendars = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'calendars'").get())
    if (hasCalendars) {
      const calendarId = randomUUID()
      const eraId = randomUUID()
      const levelsJson = JSON.stringify(buildCalendarLevels(preset, timeUnit))
      db.prepare(`
        INSERT INTO calendars (id, world_id, name, is_default, base_tick_scale, has_year_zero, before_era_prefix, leap_rule, levels_json)
        VALUES (?, ?, '默认历法', 1, 1, 0, '前', 'none', ?)
      `).run(calendarId, worldId, levelsJson)
      db.prepare(`
        INSERT INTO calendar_eras (id, world_id, calendar_id, name, anchor_tick, epoch_tick, anchor_event_id)
        VALUES (?, ?, ?, '纪元', 0, 0, NULL)
      `).run(eraId, worldId, calendarId)
    }
    return { worldId, branchId }
  })
}

export function setEntityArchived(db: DatabaseSync, worldId: string, entityId: string, archived: boolean) {
  return db.prepare('UPDATE entities SET archived_at = ? WHERE world_id = ? AND id = ?')
    .run(archived ? new Date().toISOString() : null, worldId, entityId).changes === 1
}

type Boundary = { kind: 'known'; tick: number; precision?: number } | { kind: 'unknown' | 'unbounded' }
type FactValue =
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'reference'; value: string }
  | { kind: 'unknown' | 'null' }

interface StatementContext {
  branchId: string
  from: Boundary
  to: Boundary
  canonStatus: 'draft' | 'canon' | 'noncanon' | 'abandoned'
  source: string
}

interface Fact extends StatementContext {
  entityId: string
  fieldId: string
  value: FactValue
}

interface Relation extends StatementContext {
  typeId: string
  sourceId: string
  targetId: string
}

function encodeBoundary(boundary: Boundary) {
  if (boundary.kind !== 'known') return null
  if (!Number.isSafeInteger(boundary.tick)) throw new Error('时间刻度必须是安全整数')
  return boundary.tick
}

function encodePrecision(boundary: Boundary) {
  if (boundary.kind !== 'known') return null
  const precision = boundary.precision ?? 0
  if (!Number.isInteger(precision) || precision < 0 || precision > 5) {
    throw new Error('时间精度必须是 0 到 5 的整数')
  }
  return precision
}

function statementValues(statement: StatementContext, revision: number, withPrecision: boolean) {
  if (!withPrecision) {
    return [
      statement.branchId, statement.from.kind, encodeBoundary(statement.from),
      statement.to.kind, encodeBoundary(statement.to), statement.canonStatus, statement.source, revision,
    ] as const
  }
  return [
    statement.branchId, statement.from.kind, encodeBoundary(statement.from), encodePrecision(statement.from),
    statement.to.kind, encodeBoundary(statement.to), encodePrecision(statement.to),
    statement.canonStatus, statement.source, revision,
  ] as const
}

export function commitRevision(db: DatabaseSync, input: {
  worldId: string
  reason: string
  facts?: readonly Fact[]
  relations?: readonly Relation[]
  retireFactIds?: readonly string[]
  retireRelationIds?: readonly string[]
}) {
  const { worldId } = input
  return transaction(db, () => {
    const result = db.prepare(`
      INSERT INTO revisions (world_id, seq, recorded_at, reason)
      SELECT ?, coalesce(max(seq), 0) + 1, ?, ? FROM revisions WHERE world_id = ?
      RETURNING seq
    `).get(worldId, new Date().toISOString(), input.reason, worldId)
    if (typeof result?.seq !== 'number') throw new Error('无法获取创作修订序号')
    const revision = result.seq

    const retireFacts = db.prepare('UPDATE facts SET retired_rev = ? WHERE world_id = ? AND id = ? AND retired_rev IS NULL')
    for (const id of input.retireFactIds ?? []) {
      if (retireFacts.run(revision, worldId, id).changes !== 1) throw new Error('待替换事实已变更或不存在')
    }
    const retireRelations = db.prepare('UPDATE relations SET retired_rev = ? WHERE world_id = ? AND id = ? AND retired_rev IS NULL')
    for (const id of input.retireRelationIds ?? []) {
      if (retireRelations.run(revision, worldId, id).changes !== 1) throw new Error('待替换关系已变更或不存在')
    }

    const withPrecision = Boolean(
      db.prepare("SELECT 1 FROM pragma_table_info('facts') WHERE name = 'from_precision'").get(),
    )
    const insertFact = db.prepare(withPrecision
      ? `INSERT INTO facts (id, world_id, entity_id, field_id, value_state, text_value, number_value,
          bool_value, ref_entity_id, branch_id, from_kind, from_tick, from_precision, to_kind, to_tick, to_precision,
          canon_status, source, created_rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO facts (id, world_id, entity_id, field_id, value_state, text_value, number_value,
          bool_value, ref_entity_id, branch_id, from_kind, from_tick, to_kind, to_tick, canon_status, source, created_rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const factIds = (input.facts ?? []).map(fact => {
      const id = randomUUID()
      const value = fact.value
      if (value.kind === 'number' && !Number.isFinite(value.value)) throw new Error('事实数值必须有限')
      const state = value.kind === 'unknown' || value.kind === 'null' ? value.kind : 'known'
      insertFact.run(id, worldId, fact.entityId, fact.fieldId, state,
        value.kind === 'text' ? value.value : null, value.kind === 'number' ? value.value : null,
        value.kind === 'boolean' ? Number(value.value) : null, value.kind === 'reference' ? value.value : null,
        ...statementValues(fact, revision, withPrecision))
      return id
    })

    const insertRelation = db.prepare(withPrecision
      ? `INSERT INTO relations (id, world_id, type_id, source_id, target_id,
          branch_id, from_kind, from_tick, from_precision, to_kind, to_tick, to_precision, canon_status, source, created_rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO relations (id, world_id, type_id, source_id, target_id,
          branch_id, from_kind, from_tick, to_kind, to_tick, canon_status, source, created_rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const relationType = db.prepare('SELECT is_symmetric FROM relation_types WHERE world_id = ? AND id = ?')
    const relationIds = (input.relations ?? []).map(relation => {
      const id = randomUUID()
      let { sourceId, targetId } = relation
      if (relationType.get(worldId, relation.typeId)?.is_symmetric === 1 && sourceId > targetId) {
        [sourceId, targetId] = [targetId, sourceId]
      }
      insertRelation.run(id, worldId, relation.typeId, sourceId, targetId, ...statementValues(relation, revision, withPrecision))
      return id
    })

    return { revision, factIds, relationIds }
  })
}

export function listConflictIds(db: DatabaseSync, worldId: string, branchId: string): string[] {
  return db.prepare(`
    SELECT fact_id FROM current_single_canon_conflicts WHERE world_id = ? AND branch_id = ? ORDER BY fact_id
  `).all(worldId, branchId).map(row => row.fact_id as string)
}
