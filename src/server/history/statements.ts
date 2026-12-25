import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SnapshotFact, SnapshotRelation, SnapshotStatement, WithoutRecordId } from '../../shared/history.js'
import type { FactValue } from '../../shared/projects.js'
import type { Boundary, CanonStatus } from '../../shared/time.js'
import { ProjectRequestError } from '../projects/store.js'
import { commitRevision } from '../storage/index.js'

export function fail(status: 404 | 409 | 422, code: string, message: string): never {
  throw new ProjectRequestError(status, code, message)
}

export function signature(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

export function requireBranch(db: DatabaseSync, worldId: string, branchId: string, write = false) {
  // Older backup schemas lack archived_at. Their branches remain readable during verification.
  const branch = db.prepare('SELECT * FROM branches WHERE world_id=? AND id=?').get(worldId, branchId)
  if (!branch) fail(404, 'BRANCH_NOT_FOUND', '找不到这个世界观的世界线')
  if (write && branch.archived_at != null) fail(409, 'BRANCH_ARCHIVED', '世界线已删除，请先恢复后再修改')
}

export function scope(db: DatabaseSync, worldId: string, write = false, branchId?: string) {
  const row = db.prepare(`SELECT main_branch_id AS branchId, archived_at AS archivedAt,
    (SELECT max(seq) FROM revisions WHERE world_id = worlds.id) AS latest
    FROM worlds WHERE id = ?`).get(worldId) as { branchId: string; archivedAt: string | null; latest: number | null } | undefined
  if (!row) fail(404, 'PROJECT_NOT_FOUND', '找不到该世界观')
  if (write && row.archivedAt) fail(409, 'PROJECT_ARCHIVED', '世界观已删除，请先恢复后再修改')
  if (branchId) requireBranch(db, worldId, branchId, write)
  return branchId ? {...row,branchId} : row
}

export function requireRevision(db: DatabaseSync, worldId: string, revision: number) {
  if (revision !== 0 && !db.prepare('SELECT 1 FROM revisions WHERE world_id = ? AND seq = ?').get(worldId, revision)) {
    fail(404, 'TIME_REVISION_NOT_FOUND', '找不到该世界观的创作修订')
  }
}

export function requireEntity(db: DatabaseSync, worldId: string, entityId: string, write = false) {
  const found = db.prepare('SELECT label, archived_at AS archivedAt FROM entities WHERE world_id = ? AND id = ?')
    .get(worldId, entityId) as { label: string; archivedAt: string | null } | undefined
  if (!found) fail(404, 'ENTITY_NOT_FOUND', '找不到该世界观的资料')
  if (write && found.archivedAt) fail(409, 'ENTITY_DELETED', '资料已删除，请先恢复')
  return found
}

export function lookupField(db: DatabaseSync, worldId: string, entityId: string, fieldId: string) {
  return db.prepare(`SELECT coalesce(n.display_name, d.key) AS key, d.cardinality, d.temporal_mode AS temporalMode, d.value_kind AS valueKind
    FROM field_definitions d JOIN entities e ON e.world_id = d.world_id AND e.id = ?
    LEFT JOIN field_display_names n ON n.world_id=d.world_id AND n.field_id=d.id
    WHERE d.world_id = ? AND d.id = ? AND (e.type_id = d.type_id OR EXISTS(
      SELECT 1 FROM entity_components b WHERE b.world_id = d.world_id AND b.entity_id = e.id AND b.component_id = d.component_id
    ))`).get(entityId, worldId, fieldId) as {
      key: string; cardinality: 'single' | 'multi'; temporalMode: 'static' | 'dynamic'; valueKind: string
    } | undefined
}

interface Row {
  id: string; from_kind: Boundary['kind']; from_tick: number | null; from_precision: number | null
  to_kind: Boundary['kind']; to_tick: number | null; to_precision: number | null
  canon_status: CanonStatus; source: string
}
interface FactRow extends Row {
  entity_id: string; field_id: string; value_state: 'known' | 'unknown' | 'null'
  text_value: string | null; number_value: number | null; bool_value: 0 | 1 | null; ref_entity_id: string | null
}
interface RelationRow extends Row { type_id: string; source_id: string; target_id: string }
function boundary(kind: Boundary['kind'], tick: number | null, precision: number | null): Boundary {
  return kind === 'known' ? { kind, tick: tick!, precision: precision ?? 0 } : { kind }
}
function base(row: Row) {
  return {
    id: row.id, from: boundary(row.from_kind, row.from_tick, row.from_precision),
    to: boundary(row.to_kind, row.to_tick, row.to_precision), canonStatus: row.canon_status, source: row.source,
  }
}
export function fact(row: FactRow): SnapshotFact {
  let value: FactValue
  if (row.value_state !== 'known') value = { kind: row.value_state }
  else if (row.text_value !== null) value = { kind: 'text', value: row.text_value }
  else if (row.number_value !== null) value = { kind: 'number', value: row.number_value }
  else if (row.bool_value !== null) value = { kind: 'boolean', value: row.bool_value === 1 }
  else value = { kind: 'reference', value: row.ref_entity_id! }
  return { ...base(row), kind: 'fact', fieldId: row.field_id, entityId: row.entity_id, value }
}
export function relation(row: RelationRow): SnapshotRelation {
  return { ...base(row), kind: 'relation', typeId: row.type_id, sourceId: row.source_id, targetId: row.target_id }
}

export function editableFact(db: DatabaseSync, worldId: string, branchId: string, id: string) {
  const row = db.prepare('SELECT * FROM facts WHERE world_id = ? AND branch_id = ? AND id = ? AND retired_rev IS NULL')
    .get(worldId, branchId, id) as unknown as FactRow | undefined
  return row && fact(row)
}
export function editableRelation(db: DatabaseSync, worldId: string, branchId: string, id: string) {
  const row = db.prepare('SELECT * FROM relations WHERE world_id = ? AND branch_id = ? AND id = ? AND retired_rev IS NULL')
    .get(worldId, branchId, id) as unknown as RelationRow | undefined
  return row && relation(row)
}

export function snapshot(db: DatabaseSync, worldId: string, branchId: string, revision: number, tick?: number) {
  const when = tick === undefined ? '' :
    "AND from_kind <> 'unknown' AND to_kind <> 'unknown' AND (from_tick IS NULL OR from_tick <= ?) AND (to_tick IS NULL OR ? < to_tick)"
  const clause = `WHERE world_id = ? AND branch_id = ? AND created_rev <= ? AND (retired_rev IS NULL OR retired_rev > ?)
    ${when} ORDER BY id`
  const params = [worldId, branchId, revision, revision, ...(tick === undefined ? [] : [tick, tick])]
  return [
    ...(db.prepare('SELECT * FROM facts ' + clause).all(...params) as unknown as FactRow[]).map(fact),
    ...(db.prepare('SELECT * FROM relations ' + clause).all(...params) as unknown as RelationRow[]).map(relation),
  ]
}

export function omitRecordId<T extends SnapshotStatement>(record: T): WithoutRecordId<T> {
  const { id: _ignored, ...values } = record
  return values as WithoutRecordId<T>
}
export function applyStatements(db: DatabaseSync, worldId: string, branchId: string, reason: string,
  removed: SnapshotStatement[], added: readonly WithoutRecordId[]) {
  requireBranch(db, worldId, branchId, true)
  return commitRevision(db, {
    worldId, reason,
    retireFactIds: removed.filter(row => row.kind === 'fact').map(row => row.id),
    retireRelationIds: removed.filter(row => row.kind === 'relation').map(row => row.id),
    facts: added.filter(row => row.kind === 'fact').map(row => ({ ...row, branchId })),
    relations: added.filter(row => row.kind === 'relation').map(row => ({ ...row, branchId })),
  })
}
