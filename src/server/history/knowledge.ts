import type { DatabaseSync } from 'node:sqlite'
import type { Checks, ConsistencyIssue, GraphEdge, KnowledgeGraph, ReferenceLookup, SnapshotFact } from '../../shared/history.js'
import type { CanonStatus, RelationType } from '../../shared/time.js'
import { transaction } from '../storage/migrations.js'
import { queryEntityState } from '../time/index.js'
import { fail, lookupField, relation, requireEntity, requireRevision, scope, signature, snapshot } from './statements.js'

export function readGraph(db: DatabaseSync, worldId: string, query: {
  tick: number; revision?: number; statuses: CanonStatus[]; typeId?: string; includePending?: boolean; branchId?: string
}): KnowledgeGraph {
  const project = scope(db, worldId, false, query.branchId)
  const revision = query.revision ?? project.latest
  if (query.revision !== undefined) requireRevision(db, worldId, query.revision)
  const types = (db.prepare(`SELECT id, name, inverse_label AS inverseLabel, is_symmetric AS symmetric
    FROM relation_types WHERE world_id = ? ORDER BY name, id`).all(worldId) as unknown as (Omit<RelationType, 'symmetric'> & { symmetric: number })[])
    .map(row => ({ ...row, symmetric: row.symmetric === 1 }))
  if (query.typeId && !types.some(type => type.id === query.typeId)) fail(404, 'RELATION_TYPE_NOT_FOUND', '找不到该世界观的关系类型')
  const params = {
    $world: worldId, $branch: project.branchId, $rev: revision ?? 0, $tick: query.tick,
    $type: query.typeId ?? null, $statuses: JSON.stringify(query.statuses), $pending: query.includePending ? 1 : 0,
  }
  const limit = 400
  const rows = db.prepare(`SELECT r.* FROM relations r
    JOIN entities a ON a.world_id = r.world_id AND a.id = r.source_id
    JOIN entities b ON b.world_id = r.world_id AND b.id = r.target_id
    WHERE r.world_id = $world AND r.branch_id = $branch AND r.created_rev <= $rev AND (r.retired_rev IS NULL OR r.retired_rev > $rev)
      AND a.archived_at IS NULL AND b.archived_at IS NULL AND ($type IS NULL OR r.type_id = $type)
      AND r.canon_status IN (SELECT value FROM json_each($statuses))
      AND ($pending = 1 OR (r.from_kind <> 'unknown' AND r.to_kind <> 'unknown'))
      AND (r.from_tick IS NULL OR r.from_tick <= $tick) AND (r.to_tick IS NULL OR $tick < r.to_tick)
    ORDER BY (r.from_kind = 'unknown' OR r.to_kind = 'unknown'), r.type_id, r.source_id, r.target_id, r.id LIMIT ${limit + 1}`)
    .all(params) as unknown as Parameters<typeof relation>[0][]
  const edges: GraphEdge[] = rows.slice(0, limit).map(row => ({
    ...relation(row), pending: row.from_kind === 'unknown' || row.to_kind === 'unknown',
  }))
  return { revision, tick: query.tick, types, edges, truncated: rows.length > limit }
}

export function readChecks(db: DatabaseSync, worldId: string, tick: number, branch?: string): Checks {
  const { latest, branchId } = scope(db, worldId, false, branch)
  const maxIssues = 200
  const origins = new Map(db.prepare('SELECT kind, record_id, origin_id FROM diagnostic_origins WHERE world_id = ?')
    .all(worldId).map(row => [row.kind + '/' + row.record_id, row.origin_id as string]))
  const original = (kind: string, id: string) => origins.get(kind + '/' + id) ?? id
  const issues: ConsistencyIssue[] = []
  let truncated = false
  const exceptions = new Map(db.prepare(`SELECT issue_id AS id, note, recorded_at AS recordedAt
    FROM consistency_exceptions WHERE world_id = ?`).all(worldId).map(row => [
    row.id as string, { note: row.note as string, recordedAt: row.recordedAt as string },
  ]))
  function add(issue: Omit<ConsistencyIssue, 'id' | 'exception'>, key: unknown) {
    if (issues.length >= maxIssues) { truncated = true; return }
    const id = signature([issue.kind, key])
    issues.push({ id, ...issue, exception: exceptions.get(id) ?? null })
  }
  const known = snapshot(db, worldId, branchId, latest ?? 0, tick).filter(row => row.canonStatus === 'canon')
  const fields = new Map(db.prepare(`SELECT f.id, coalesce(n.display_name, f.key) AS key, f.cardinality FROM field_definitions f
    LEFT JOIN field_display_names n ON n.world_id=f.world_id AND n.field_id=f.id WHERE f.world_id = ?`)
    .all(worldId).map(row => [row.id as string, row]))
  const archived = new Set(db.prepare('SELECT id FROM entities WHERE world_id = ? AND archived_at IS NOT NULL')
    .all(worldId).map(row => row.id as string))
  const groups = new Map<string, SnapshotFact[]>()
  for (const item of known) {
    if (item.kind === 'fact' && !archived.has(item.entityId)) {
      const field = fields.get(item.fieldId)
      if (field?.cardinality === 'single') {
        const key = item.entityId + '/' + item.fieldId
        const group = groups.get(key) ?? []
        group.push(item)
        groups.set(key, group)
      }
      if (item.value.kind === 'reference' && archived.has(item.value.value)) add({
        kind: 'deletedReference', message: '属性「' + (field?.key ?? '') + '」引用了已删除资料，历史引用仍然保留。',
        entityIds: [item.entityId, item.value.value], eventIds: [], statements: [item],
      }, original('fact', item.id))
    } else if (item.kind === 'relation' && (archived.has(item.sourceId) !== archived.has(item.targetId))) {
      add({ kind: 'deletedReference', message: '关系指向已删除资料，历史引用仍然保留。',
        entityIds: [item.sourceId, item.targetId], eventIds: [], statements: [item] }, original('relation', item.id))
    }
  }
  for (const items of groups.values()) {
    if (new Set(items.map(item => signature(item.value))).size < 2) continue
    const first = items[0]!
    add({ kind: 'factConflict', message: '属性「' + (fields.get(first.fieldId)?.key ?? '') + '」在所选时点有多个不同的正史值。',
      entityIds: [first.entityId], eventIds: [], statements: items.slice(0, 20) }, items.map(item => original('fact', item.id)).sort())
  }
  for (const row of db.prepare(`SELECT l.id, l.cause_id AS causeId, l.effect_id AS effectId, a.title AS cause, b.title AS effect,
      a.start_tick AS causeTick, b.start_tick AS effectTick
    FROM event_causality l JOIN events a ON a.world_id = l.world_id AND a.id = l.cause_id
    JOIN events b ON b.world_id = l.world_id AND b.id = l.effect_id
    LEFT JOIN event_uncertainty u ON u.world_id = a.world_id AND u.event_id = a.id
    LEFT JOIN event_uncertainty v ON v.world_id = b.world_id AND v.event_id = b.id
    WHERE l.world_id = ? AND a.branch_id = ? AND b.branch_id = ?
      AND a.canon_status = 'canon' AND b.canon_status = 'canon' AND a.archived_at IS NULL AND b.archived_at IS NULL
      AND u.event_id IS NULL AND v.event_id IS NULL AND a.start_tick > b.start_tick ORDER BY l.id LIMIT ?`)
    .all(worldId, branchId, branchId, maxIssues + 1)) {
    add({ kind: 'causalOrder', message: '「' + row.effect + '」起点早于其原因「' + row.cause + '」。如为刻意设定，可标记例外。',
      entityIds: [], eventIds: [row.causeId as string, row.effectId as string], statements: [] }, [original('cause', String(row.id)), row.causeTick, row.effectTick])
  }
  for (const row of db.prepare(`SELECT b.id, b.event_id AS eventId, b.tick, b.precision, e.start_tick AS eventTick,
      e.start_precision AS eventPrecision, b.revision, e.title
    FROM event_effect_batches b JOIN events e ON e.world_id = b.world_id AND e.id = b.event_id
    WHERE b.world_id = ? AND e.branch_id = ? AND e.archived_at IS NULL AND (e.start_tick <> b.tick OR e.start_precision <> b.precision)
    ORDER BY b.revision DESC LIMIT ?`).all(worldId, branchId, maxIssues + 1)) {
    add({ kind: 'effectDateChanged', message: '事件「' + row.title + '」已改期；修订 ' + row.revision + ' 的已应用效果仍保留在原时点。',
      entityIds: [], eventIds: [row.eventId as string], statements: [] }, [original('batch', String(row.id)), row.eventTick, row.eventPrecision])
  }
  return { issues, truncated }
}

export function saveException(db: DatabaseSync, worldId: string, tick: number, issueId: string, note: string | null, branch?: string) {
  return transaction(db, () => {
    scope(db, worldId, true, branch)
    if (!readChecks(db, worldId, tick, branch).issues.some(row => row.id === issueId)) {
      fail(404, 'ISSUE_NOT_FOUND', '所选时点下已没有这条提示，请重新运行检查')
    }
    if (note === null) db.prepare('DELETE FROM consistency_exceptions WHERE world_id = ? AND issue_id = ?').run(worldId, issueId)
    else db.prepare(`INSERT INTO consistency_exceptions (world_id, issue_id, note, recorded_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(world_id, issue_id) DO UPDATE SET note=excluded.note, recorded_at=excluded.recorded_at`)
      .run(worldId, issueId, note, new Date().toISOString())
    return readChecks(db, worldId, tick, branch)
  })
}

export function resolveReference(db: DatabaseSync, worldId: string,
  input: { entityId: string; fieldId?: string; tick: number; revision?: number; branchId?: string }): ReferenceLookup {
  const { branchId } = scope(db, worldId, false, input.branchId)
  const entity = requireEntity(db, worldId, input.entityId)
  if (input.revision !== undefined) requireRevision(db, worldId, input.revision)
  const result: ReferenceLookup = { entityId: input.entityId, tick: input.tick, label: entity.label,
    archived: Boolean(entity.archivedAt), fieldKey: null, facts: [], pending: 0 }
  if (!input.fieldId) return result
  const field = lookupField(db, worldId, input.entityId, input.fieldId) ??
    db.prepare(`SELECT coalesce(n.display_name,d.key) AS key FROM field_definitions d
      LEFT JOIN field_display_names n ON n.world_id=d.world_id AND n.field_id=d.id WHERE d.world_id = ? AND d.id = ? AND EXISTS(
      SELECT 1 FROM facts f WHERE f.world_id = d.world_id AND f.field_id = d.id AND f.entity_id = ?)`)
      .get(worldId, input.fieldId, input.entityId)
  if (!field) fail(404, 'REFERENCE_FIELD_NOT_FOUND', '没有找到引用的资料属性')
  const state = queryEntityState(db, { worldId, branchId, entityId: input.entityId, tick: input.tick, revision: input.revision })
  return { ...result, fieldKey: field.key as string, pending: state.timePending.facts.filter(row => row.fieldId === input.fieldId).length,
    facts: state.facts.filter(row => row.fieldId === input.fieldId).map(({ value, conflict, source }) => ({ value, conflict, source })) }
}
