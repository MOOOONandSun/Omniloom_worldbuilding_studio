import type { DatabaseSync } from 'node:sqlite'
import { slotBounds } from '../../shared/calendar.js'
import type { CalendarEra, CalendarLevel, FactValue, WorldCalendar } from '../../shared/projects.js'
import { canonStatuses } from '../../shared/time.js'
import type {
  Boundary, CanonStatus, EntityState, Statement, TimeFact as Fact, TimeHistory, TimeRelation as Relation,
} from '../../shared/time.js'
export type { CanonStatus, EntityState } from '../../shared/time.js'

export interface StateQuery {
  worldId: string
  branchId: string
  entityId: string
  tick: number
  revision?: number
  canonStatuses?: readonly CanonStatus[]
  queryPrecision?: number
}

interface StatementRow {
  id: string
  from_kind: Boundary['kind']
  from_tick: number | null
  from_precision: number | null
  to_kind: Boundary['kind']
  to_tick: number | null
  to_precision: number | null
  canon_status: CanonStatus
  source: string
  created_rev: number
  retired_rev: number | null
}

interface FactRow extends StatementRow {
  field_id: string
  field_key: string
  cardinality: Fact['cardinality']
  value_state: 'known' | 'unknown' | 'null'
  text_value: string | null
  number_value: number | null
  bool_value: 0 | 1 | null
  ref_entity_id: string | null
}

interface RelationRow extends StatementRow {
  type_id: string
  source_id: string
  target_id: string
  name: string
  inverse_label: string | null
  is_symmetric: 0 | 1
}

const scopeSql = `
  SELECT
    (SELECT max(seq) FROM revisions WHERE world_id = w.id) AS latest,
    EXISTS (SELECT 1 FROM revisions WHERE world_id = w.id AND seq = $revision) AS has_revision,
    EXISTS (SELECT 1 FROM branches WHERE world_id = w.id AND id = $branchId) AS has_branch,
    EXISTS (SELECT 1 FROM entities WHERE world_id = w.id AND id = $entityId) AS has_entity
  FROM worlds AS w
  WHERE w.id = $worldId
`

// All statement data uses the same project, branch, revision and temporal predicate.
const visibleSql = `
  s.world_id = $worldId AND s.branch_id = $branchId
  AND s.created_rev <= $revision AND (s.retired_rev IS NULL OR s.retired_rev > $revision)
  AND s.canon_status IN (SELECT value FROM json_each($statuses))
  AND (s.from_kind <> 'known' OR s.from_tick <= $tick)
  AND (s.to_kind <> 'known' OR $tick < s.to_tick)
`

const factsSelect = `
  SELECT s.id, s.from_kind, s.from_tick, s.from_precision, s.to_kind, s.to_tick, s.to_precision, s.canon_status, s.source,
    s.created_rev, s.retired_rev, s.field_id, coalesce(n.display_name, f.key) AS field_key, f.cardinality, s.value_state, s.text_value,
    s.number_value, s.bool_value, s.ref_entity_id
  FROM facts AS s
  JOIN field_definitions AS f ON f.world_id = s.world_id AND f.id = s.field_id
  LEFT JOIN field_display_names n ON n.world_id=f.world_id AND n.field_id=f.id
`

const relationsSelect = `
  SELECT s.id, s.from_kind, s.from_tick, s.from_precision, s.to_kind, s.to_tick, s.to_precision, s.canon_status, s.source,
    s.created_rev, s.retired_rev, s.type_id, s.source_id, s.target_id, t.name, t.inverse_label, t.is_symmetric
  FROM relations AS s
  JOIN relation_types AS t ON t.world_id = s.world_id AND t.id = s.type_id
`
const factSubject = 's.entity_id = $entityId'
const relationSubject = '(s.source_id = $entityId OR s.target_id = $entityId)'
const factsSql = `${factsSelect} WHERE ${visibleSql} AND ${factSubject} ORDER BY s.field_id, s.created_rev, s.id`
const relationsSql = `${relationsSelect} WHERE ${visibleSql} AND ${relationSubject} ORDER BY s.type_id, s.created_rev, s.id`

function boundary(kind: Boundary['kind'], tick: number | null, precision: number | null): Boundary {
  // The T02/T10 constraints require tick and precision precisely when kind is known.
  return kind === 'known' ? { kind, tick: tick!, precision: precision ?? 0 } : { kind }
}

function statement(row: StatementRow): Statement {
  return {
    id: row.id,
    from: boundary(row.from_kind, row.from_tick, row.from_precision),
    to: boundary(row.to_kind, row.to_tick, row.to_precision),
    canonStatus: row.canon_status,
    source: row.source,
    createdRevision: row.created_rev,
  }
}

function factValue(row: FactRow): FactValue {
  if (row.value_state !== 'known') return { kind: row.value_state }
  if (row.text_value !== null) return { kind: 'text', value: row.text_value }
  if (row.number_value !== null) return { kind: 'number', value: row.number_value }
  if (row.bool_value !== null) return { kind: 'boolean', value: row.bool_value === 1 }
  if (row.ref_entity_id !== null) return { kind: 'reference', value: row.ref_entity_id }
  throw new Error('已知事实缺少值')
}

function fact(row: FactRow): Fact {
  return {
    ...statement(row), fieldId: row.field_id, fieldKey: row.field_key, cardinality: row.cardinality,
    value: factValue(row), conflict: false,
  }
}

export function readEditableFact(db: DatabaseSync, worldId: string, branchId: string, entityId: string, factId: string) {
  const row = db.prepare(`${factsSelect}
    WHERE s.world_id = $worldId AND s.branch_id = $branchId AND ${factSubject}
      AND s.id = $factId AND s.retired_rev IS NULL AND f.temporal_mode = 'dynamic'
  `).get({ $worldId: worldId, $branchId: branchId, $entityId: entityId, $factId: factId }) as unknown as FactRow | undefined
  return row && fact(row)
}

export function readEditableRelation(
  db: DatabaseSync, worldId: string, branchId: string, entityId: string, relationId: string,
) {
  const row = db.prepare(`${relationsSelect}
    WHERE s.world_id = $worldId AND s.branch_id = $branchId AND ${relationSubject}
      AND s.id = $relationId AND s.retired_rev IS NULL
  `).get({ $worldId: worldId, $branchId: branchId, $entityId: entityId, $relationId: relationId }) as
    unknown as RelationRow | undefined
  return row && relation(row, entityId)
}

export function readTimeHistory(db: DatabaseSync, worldId: string, branchId: string, entityId: string): TimeHistory {
  const params = { $worldId: worldId, $branchId: branchId, $entityId: entityId }
  const branch = 's.world_id = $worldId AND s.branch_id = $branchId'
  const facts = db.prepare(`${factsSelect} WHERE ${branch} AND ${factSubject}
    ORDER BY s.created_rev DESC, s.field_id, s.id`).all(params) as unknown as FactRow[]
  const relations = db.prepare(`${relationsSelect} WHERE ${branch} AND ${relationSubject}
    ORDER BY s.created_rev DESC, s.type_id, s.id`).all(params) as unknown as RelationRow[]
  const revisions = db.prepare(`SELECT seq AS revision, recorded_at AS recordedAt, reason
    FROM revisions WHERE world_id = ? ORDER BY seq DESC`).all(worldId) as unknown as TimeHistory['revisions']
  const relationTypes = db.prepare(`SELECT id, name, inverse_label AS inverseLabel, is_symmetric
    FROM relation_types WHERE world_id = ? ORDER BY name, id`).all(worldId)
  return {
    revisions,
    facts: facts.map(row => ({ ...fact(row), retiredRevision: row.retired_rev })),
    relations: relations.map(row => ({ ...relation(row, entityId), retiredRevision: row.retired_rev })),
    relationTypes: relationTypes.map(row => ({
      id: row.id as string, name: row.name as string, inverseLabel: row.inverseLabel as string | null,
      symmetric: row.is_symmetric === 1,
    })),
  }
}

function relation(row: RelationRow, entityId: string): Relation {
  const isSource = row.source_id === entityId
  let direction: Relation['direction'] = isSource ? 'outgoing' : 'incoming'
  if (row.is_symmetric === 1) direction = 'symmetric'
  else if (row.source_id === row.target_id) direction = 'self'
  return {
    ...statement(row),
    typeId: row.type_id,
    sourceId: row.source_id,
    targetId: row.target_id,
    otherEntityId: isSource ? row.target_id : row.source_id,
    direction,
    name: row.name,
    inverseLabel: row.inverse_label,
    label: direction === 'incoming' ? row.inverse_label : row.name,
  }
}

function timeIsPending(item: Statement): boolean {
  return item.from.kind === 'unknown' || item.to.kind === 'unknown'
}

function markConflicts(facts: Fact[]) {
  const groups = new Map<string, { facts: Fact[]; values: Set<string> }>()
  for (const fact of facts) {
    if (fact.cardinality !== 'single' || fact.canonStatus !== 'canon') continue
    let group = groups.get(fact.fieldId)
    if (!group) {
      group = { facts: [], values: new Set() }
      groups.set(fact.fieldId, group)
    }
    group.facts.push(fact)
    group.values.add(JSON.stringify(fact.value))
  }
  for (const group of groups.values()) {
    if (group.values.size > 1) {
      for (const fact of group.facts) fact.conflict = true
    }
  }
}

interface CalendarRow {
  id: string
  name: string
  isDefault: number
  baseTickScale: number
  hasYearZero: number
  beforeEraPrefix: string
  leapRule: 'none'
  levelsJson: string
}

export function readWorldCalendars(db: DatabaseSync, worldId: string): WorldCalendar[] {
  const erasByCalendar = new Map<string, CalendarEra[]>()
  const eras = db.prepare(`
    SELECT id, calendar_id AS calendarId, name, anchor_tick AS anchorTick, epoch_tick AS epochTick,
      anchor_event_id AS anchorEventId
    FROM calendar_eras WHERE world_id = ? ORDER BY anchor_tick ASC, id ASC
  `).all(worldId) as unknown as CalendarEra[]
  for (const era of eras) {
    const list = erasByCalendar.get(era.calendarId)
    if (list) list.push(era)
    else erasByCalendar.set(era.calendarId, [era])
  }
  const rows = db.prepare(`
    SELECT id, name, is_default AS isDefault, base_tick_scale AS baseTickScale, has_year_zero AS hasYearZero,
      before_era_prefix AS beforeEraPrefix, leap_rule AS leapRule, levels_json AS levelsJson
    FROM calendars WHERE world_id = ? ORDER BY is_default DESC, name ASC, id ASC
  `).all(worldId) as unknown as CalendarRow[]
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    isDefault: row.isDefault === 1,
    baseTickScale: row.baseTickScale,
    hasYearZero: row.hasYearZero === 1,
    beforeEraPrefix: row.beforeEraPrefix,
    leapRule: row.leapRule,
    levels: JSON.parse(row.levelsJson) as CalendarLevel[],
    eras: erasByCalendar.get(row.id) ?? [],
  }))
}

export function readDefaultCalendar(db: DatabaseSync, worldId: string): WorldCalendar | null {
  const calendars = readWorldCalendars(db, worldId)
  return calendars.find(calendar => calendar.isDefault) ?? calendars[0] ?? null
}

function boundaryContainsCoarse(calendar: WorldCalendar, bound: Boundary, tick: number, queryPrecision: number): boolean {
  if (bound.kind !== 'known') return false
  const precision = bound.precision ?? 0
  if (precision >= queryPrecision) return false
  const slot = slotBounds(calendar, bound.tick, precision)
  return slot.start <= tick && tick < slot.end
}

function hasCoarseBoundary(calendar: WorldCalendar, item: Statement, tick: number, queryPrecision: number): boolean {
  return boundaryContainsCoarse(calendar, item.from, tick, queryPrecision) ||
    boundaryContainsCoarse(calendar, item.to, tick, queryPrecision)
}

export function queryEntityState(db: DatabaseSync, input: StateQuery): EntityState {
  const { worldId, branchId, entityId, tick, revision, canonStatuses: statuses = ['canon'], queryPrecision } = input
  for (const id of [worldId, branchId, entityId]) {
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('项目、分支和实体 ID 必须是非空字符串')
  }
  if (!Number.isSafeInteger(tick)) throw new RangeError('时间刻度必须是安全整数')
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new RangeError('创作修订必须是正的安全整数')
  }
  if (queryPrecision !== undefined && (!Number.isInteger(queryPrecision) || queryPrecision < 0 || queryPrecision > 5)) {
    throw new RangeError('查询精度必须是 0 到 5 的整数')
  }
  if (!Array.isArray(statuses) || Array.from(statuses).some(status => !canonStatuses.includes(status))) {
    throw new TypeError('设定状态必须是 canon、draft、noncanon 或 abandoned 的数组')
  }

  const ids = { $worldId: worldId, $branchId: branchId, $entityId: entityId }
  const scope = db.prepare(scopeSql).get({ ...ids, $revision: revision ?? null })
  if (!scope) throw new Error('项目不存在')
  if (!scope.has_branch || !scope.has_entity) throw new Error('该项目中找不到指定分支或实体')
  if (revision !== undefined && !scope.has_revision) throw new RangeError('该项目中找不到指定创作修订')

  const state: EntityState = {
    worldId, branchId, entityId, tick,
    revision: revision ?? (scope.latest as number | null),
    facts: [], relations: [], timePending: { facts: [], relations: [] },
  }
  if (state.revision === null || statuses.length === 0) return state

  const defaultCalendar = queryPrecision === undefined ? null : readDefaultCalendar(db, worldId)
  const parameters = { ...ids, $revision: state.revision, $tick: tick, $statuses: JSON.stringify(statuses) }
  // The T02/T10 migrations define these column names, SQLite types and checked enums.
  const factRows = db.prepare(factsSql).all(parameters) as unknown as FactRow[]
  for (const row of factRows) {
    const item = fact(row)
    const pending = timeIsPending(item)
    if (!pending && defaultCalendar && queryPrecision !== undefined && hasCoarseBoundary(defaultCalendar, item, tick, queryPrecision)) {
      item.coarseBoundaryHint = true
    }
    const destination = pending ? state.timePending : state
    destination.facts.push(item)
  }
  markConflicts(state.facts)

  const relationRows = db.prepare(relationsSql).all(parameters) as unknown as RelationRow[]
  for (const row of relationRows) {
    const item = relation(row, entityId)
    const pending = timeIsPending(item)
    if (!pending && defaultCalendar && queryPrecision !== undefined && hasCoarseBoundary(defaultCalendar, item, tick, queryPrecision)) {
      item.coarseBoundaryHint = true
    }
    const destination = pending ? state.timePending : state
    destination.relations.push(item)
  }
  return state
}
