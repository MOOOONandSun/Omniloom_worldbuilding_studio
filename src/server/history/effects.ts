import type { DatabaseSync } from 'node:sqlite'
import type {
  EffectWriteAction, EffectBatch, EffectImpact, EffectPreview, EffectsInput, SnapshotStatement, WithoutRecordId,
} from '../../shared/history.js'
import type { FactValue } from '../../shared/projects.js'
import type { Boundary } from '../../shared/time.js'
import { readEvent } from '../events/store.js'
import { transaction } from '../storage/migrations.js'
import { applyStatements, editableFact, editableRelation, fact, fail, lookupField, omitRecordId, relation, requireEntity, scope, signature } from './statements.js'

const unbounded: Boundary = { kind: 'unbounded' }
function currentField(db: DatabaseSync, worldId: string, entityId: string, fieldId: string, value: FactValue) {
  requireEntity(db, worldId, entityId, true)
  const field = lookupField(db, worldId, entityId, fieldId)
  if (!field || field.temporalMode !== 'dynamic') fail(422, 'EFFECT_FIELD', '事件效果只能修改该资料当前可用的动态属性')
  if (value.kind !== 'unknown' && value.kind !== 'null' && field.valueKind !== value.kind) {
    fail(422, 'EFFECT_VALUE', '新值与属性类型不符')
  }
  if (value.kind === 'reference') requireEntity(db, worldId, value.value, true)
}
function endpoints(db: DatabaseSync, worldId: string, typeId: string, sourceId: string, targetId: string) {
  requireEntity(db, worldId, sourceId, true)
  requireEntity(db, worldId, targetId, true)
  const type = db.prepare('SELECT is_symmetric FROM relation_types WHERE world_id = ? AND id = ?').get(worldId, typeId)
  if (!type) fail(404, 'RELATION_TYPE_NOT_FOUND', '找不到该世界观的关系类型')
  return type.is_symmetric === 1 && sourceId > targetId ? { sourceId: targetId, targetId: sourceId } : { sourceId, targetId }
}
function overlap(at: number, from: Boundary, to: Boundary) {
  return from.kind !== 'unknown' && to.kind !== 'unknown' &&
    (from.kind === 'unbounded' || from.tick <= at) && (to.kind === 'unbounded' || at < to.tick)
}
function eventPlan(db: DatabaseSync, worldId: string, eventId: string, input: EffectsInput, branch?: string) {
  const { branchId, latest } = scope(db, worldId, true, branch)
  const event = readEvent(db, worldId, eventId, branchId)
  if (event.archivedAt) fail(409, 'EVENT_DELETED', '请先恢复已删除的事件')
  if (event.version !== input.expectedVersion || latest !== input.expectedRevision) {
    fail(409, 'EFFECT_STALE', '事件或创作修订已变化，请重新读取并预览')
  }
  if (db.prepare('SELECT 1 FROM event_uncertainty WHERE world_id = ? AND event_id = ?').get(worldId, eventId)) {
    fail(422, 'EFFECT_TIME_UNKNOWN', '模糊或待定的起点不能直接应用效果，请先确定事件起点')
  }
  if (event.canonStatus === 'abandoned') fail(422, 'EVENT_ABANDONED', '废弃事件不能应用效果')
  const at: Boundary = { kind: 'known', tick: event.startTick, precision: event.startPrecision }
  const origin = '事件：' + event.title
  const started = { from: at, to: unbounded, canonStatus: event.canonStatus, source: origin }
  const retired = new Set<string>()
  const seen = new Set<string>()
  const plannedFields = new Map<string, NonNullable<EffectPreview['createdFields']>[number]>()

  function cut(before: SnapshotStatement): WithoutRecordId | null {
    if (retired.has(before.id)) fail(422, 'EFFECT_REPEAT_TARGET', '同一条记录在一批效果中只能结束或替换一次')
    if (before.canonStatus !== event.canonStatus) {
      fail(422, 'EFFECT_STATUS', '待替换的记录与事件的正史、草稿或非正史状态必须一致')
    }
    if (!overlap(event.startTick, before.from, before.to)) {
      fail(422, 'EFFECT_OUTSIDE_INTERVAL', '事件起点必须位于该记录确定生效的区间内（结束点不含）')
    }
    retired.add(before.id)
    return before.from.kind === 'known' && before.from.tick === event.startTick
      ? null : { ...omitRecordId(before), to: at }
  }

  function impact(action: EffectWriteAction): EffectImpact {
    if (action.action === 'quickAddFact') {
      const { entityId, fieldKey, value } = action
      requireEntity(db, worldId, entityId, true)
      const typeId = db.prepare('SELECT type_id FROM entities WHERE world_id=? AND id=?').get(worldId, entityId)!.type_id as string
      const existing = db.prepare(`SELECT f.id FROM field_definitions f LEFT JOIN field_display_names n ON n.world_id=f.world_id AND n.field_id=f.id
        WHERE f.world_id=? AND f.type_id=? AND (f.key=? OR n.display_name=?)`).get(worldId, typeId, fieldKey, fieldKey)
      const key = typeId + '/' + fieldKey
      let fieldId: string
      if (existing) {
        fieldId = String(existing.id)
        currentField(db, worldId, entityId, fieldId, value)
      } else {
        let planned = plannedFields.get(key)
        if (!planned) {
          const digest = signature([worldId, eventId, input.batchId, key])
          const id = digest.slice(0,8)+'-'+digest.slice(8,12)+'-4'+digest.slice(13,16)+'-8'+digest.slice(17,20)+'-'+digest.slice(20,32)
          planned = { id, key: fieldKey, typeId, valueKind: value.kind === 'unknown' || value.kind === 'null' ? 'text' : value.kind }
          plannedFields.set(key, planned)
        }
        if (value.kind !== 'unknown' && value.kind !== 'null' && planned.valueKind !== value.kind) {
          fail(422, 'EFFECT_VALUE', '同批新增属性的值类型不一致')
        }
        if (value.kind === 'reference') requireEntity(db, worldId, value.value, true)
        fieldId = planned.id
      }
      return { before: null, retained: null, after: { kind: 'fact', entityId, fieldId, value, ...started } }
    }
    if (action.action === 'addFact') {
      const { entityId, fieldId, value } = action
      currentField(db, worldId, entityId, fieldId, value)
      return { before: null, retained: null, after: { kind: 'fact', entityId, fieldId, value, ...started } }
    }
    if (action.action === 'addRelation') {
      const { typeId, sourceId, targetId } = action
      return { before: null, retained: null, after: {
        kind: 'relation', typeId, ...endpoints(db, worldId, typeId, sourceId, targetId), ...started,
      } }
    }
    if ('factId' in action) {
      const before = editableFact(db, worldId, branchId, action.factId)
      if (!before || before.entityId !== action.entityId) fail(404, 'EFFECT_FACT_NOT_FOUND', '找不到该资料当前有效的事实记录')
      currentField(db, worldId, before.entityId, before.fieldId, action.action === 'replaceFact' ? action.value : { kind: 'unknown' })
      const retained = cut(before)
      if (action.action === 'replaceFact' && signature(action.value) === signature(before.value)) {
        fail(422, 'EFFECT_NO_CHANGE', '替换后的事实值与原来相同')
      }
      return { before, retained, after: action.action === 'endFact' ? null :
        { ...omitRecordId(before), from: at, source: origin, value: action.value } }
    }
    const before = editableRelation(db, worldId, branchId, action.relationId)
    if (!before || before.sourceId !== action.sourceId) fail(404, 'EFFECT_RELATION_NOT_FOUND', '找不到从该资料发出的当前关系记录')
    requireEntity(db, worldId, before.sourceId, true)
    const retained = cut(before)
    const next = action.action === 'replaceRelation'
      ? endpoints(db, worldId, before.typeId, before.sourceId, action.targetId) : null
    if (next && next.sourceId === before.sourceId && next.targetId === before.targetId) {
      fail(422, 'EFFECT_NO_CHANGE', '替换后的关系指向与原来相同')
    }
    return { before, retained, after: next ? { ...omitRecordId(before), ...next, from: at, source: origin } : null }
  }

  const changes = input.actions.map(action => {
    const key = signature(action)
    if (seen.has(key)) fail(422, 'EFFECT_DUPLICATE', '同一批次中有重复效果')
    seen.add(key)
    return impact(action)
  })

  // Check the exact uniqueness used by the stored relationship index, before showing a confirmation.
  const relationKeys = new Set<string>()
  const locate = db.prepare(`SELECT id FROM relations WHERE world_id = ? AND branch_id = ? AND type_id = ?
    AND source_id = ? AND target_id = ? AND canon_status = ? AND retired_rev IS NULL
    AND from_kind = ? AND from_tick IS ? AND from_precision IS ? AND to_kind = ? AND to_tick IS ? AND to_precision IS ?`)
  const encode = (b: Boundary) => [b.kind, b.kind === 'known' ? b.tick : null, b.kind === 'known' ? b.precision ?? 0 : null] as const
  for (const change of changes) for (const record of [change.retained, change.after]) {
    if (record?.kind !== 'relation') continue
    const key = [record.typeId, record.sourceId, record.targetId, record.canonStatus, ...encode(record.from), ...encode(record.to)] as const
    if (relationKeys.has(signature(key)) || locate.all(worldId, branchId, ...key).some(row => !retired.has(row.id as string))) {
      fail(409, 'EFFECT_RELATION_EXISTS', '其中一条关系与现有关系或同批次结果重复')
    }
    relationKeys.add(signature(key))
  }
  const createdFields = [...plannedFields.values()]
  return { branchId, tick: event.startTick, precision: event.startPrecision, changes,
    ...(createdFields.length ? { createdFields } : {}),
    token: signature([worldId, eventId, input, event.startTick, event.startPrecision, changes, createdFields]) }
}

export function previewEffects(db: DatabaseSync, worldId: string, eventId: string, input: EffectsInput, branch?: string): EffectPreview {
  const { branchId: _, ...preview } = eventPlan(db, worldId, eventId, input, branch)
  return preview
}

export function eventBatches(db: DatabaseSync, worldId: string, eventId: string): EffectBatch[] {
  const batches = db.prepare(`SELECT b.id, b.event_id AS eventId, b.revision, b.tick, b.precision, b.event_version AS eventVersion,
    r.revision AS reversal FROM event_effect_batches b LEFT JOIN event_effect_reversals r ON r.world_id=b.world_id AND r.batch_id=b.id
    WHERE b.world_id = ? AND b.event_id = ? ORDER BY b.revision DESC`)
  const changes = db.prepare(`SELECT kind, operation, coalesce(before_fact_id, before_relation_id) AS beforeId,
    coalesce(prefix_fact_id, prefix_relation_id) AS retainedId, coalesce(after_fact_id, after_relation_id) AS afterId
    FROM event_effect_items WHERE world_id = ? AND batch_id = ? ORDER BY position`)
  return (batches.all(worldId, eventId) as unknown as (Omit<EffectBatch, 'changes'> & { reversal: number | null })[]).map(({ reversal, ...batch }) =>
    ({ ...batch, ...(reversal === null ? {} : { reversedRevision: reversal }), changes: changes.all(worldId, batch.id) as unknown as EffectBatch['changes'] }))
}

// A copied batch carries its original hash. Its journal has the newly mapped
// IDs, so compare pure additions to the immutable journal before accepting one again.
function copiedAdditionsMatch(db: DatabaseSync, worldId: string, eventId: string, changes: EffectImpact[]) {
  if (changes.some(change => change.before || !change.after)) return false
  const identity = (record: WithoutRecordId) => JSON.stringify(record.kind === 'fact'
    ? ['fact', record.entityId, record.fieldId, record.value]
    : ['relation', record.typeId, record.sourceId, record.targetId])
  const expected = signature(changes.map(change => identity(change.after!)).sort())
  const prior = db.prepare(`SELECT id FROM event_effect_batches b JOIN diagnostic_origins d
    ON d.world_id=b.world_id AND d.kind='batch' AND d.record_id=b.id
    WHERE b.world_id=? AND b.event_id=?`).all(worldId, eventId)
  const items = db.prepare(`SELECT operation,after_fact_id,after_relation_id FROM event_effect_items
    WHERE world_id=? AND batch_id=? ORDER BY position`)
  const facts = db.prepare('SELECT * FROM facts WHERE world_id=? AND id=?')
  const relations = db.prepare('SELECT * FROM relations WHERE world_id=? AND id=?')
  return prior.some(batch => {
    const rows = items.all(worldId, batch.id!)
    if (rows.length !== changes.length || rows.some(item => item.operation !== 'add')) return false
    const keys = rows.map(item => item.after_fact_id
      ? identity(fact(facts.get(worldId, item.after_fact_id) as unknown as Parameters<typeof fact>[0]))
      : identity(relation(relations.get(worldId, item.after_relation_id!) as unknown as Parameters<typeof relation>[0])))
    return signature(keys.sort()) === expected
  })
}

export function applyEffects(db: DatabaseSync, worldId: string, eventId: string, input: EffectsInput, token: string, branch?: string) {
  return transaction(db, () => {
    scope(db, worldId, true, branch)
    const event = readEvent(db, worldId, eventId, branch)
    // Display order is retained in the journal, but a reordered batch is still the same work.
    const hash = signature(input.actions.map(action => JSON.stringify(action)).sort())
    const existing = db.prepare('SELECT world_id, event_id, signature FROM event_effect_batches WHERE id = ?').get(input.batchId)
    if (existing) {
      if (existing.world_id !== worldId || existing.event_id !== eventId || existing.signature !== hash) {
        fail(409, 'EFFECT_ID_CONFLICT', '该效果批次编号已用于另一项提交')
      }
      return eventBatches(db, worldId, eventId).find(batch => batch.id === input.batchId)!
    }
    if (db.prepare('SELECT 1 FROM event_effect_batches WHERE world_id = ? AND event_id = ? AND signature = ?')
      .get(worldId, eventId, hash)) fail(409, 'EFFECT_ALREADY_APPLIED', '这个事件已应用过完全相同的效果')
    const plan = eventPlan(db, worldId, eventId, input, branch)
    if (token !== plan.token) fail(409, 'EFFECT_PREVIEW_CHANGED', '效果与预览不一致，请重新预览后再提交')
    if (copiedAdditionsMatch(db, worldId, eventId, plan.changes)) {
      fail(409, 'EFFECT_ALREADY_APPLIED', '这个事件已应用过完全相同的效果')
    }
    for (const field of plan.createdFields ?? []) {
      db.prepare(`INSERT INTO field_definitions (id, world_id, type_id, key, value_kind, cardinality, temporal_mode)
        VALUES (?, ?, ?, ?, ?, 'single', 'dynamic')`).run(field.id, worldId, field.typeId, field.key, field.valueKind)
    }
    const removed = plan.changes.flatMap(change => change.before ? [change.before] : [])
    const added = plan.changes.flatMap(change => [change.retained, change.after].filter(item => item !== null))
    const { revision, factIds, relationIds } = applyStatements(
      db, worldId, plan.branchId, '应用事件效果：' + event.title, removed, added,
    )
    db.prepare(`INSERT INTO event_effect_batches (id, world_id, event_id, revision, event_version, tick, precision, signature)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(input.batchId, worldId, eventId, revision, input.expectedVersion, plan.tick, plan.precision, hash)
    const insert = db.prepare(`INSERT INTO event_effect_items (world_id, batch_id, position, kind, operation,
      before_fact_id, prefix_fact_id, after_fact_id, before_relation_id, prefix_relation_id, after_relation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    let fi = 0, ri = 0
    plan.changes.forEach((change, position) => {
      const kind = (change.before ?? change.after)!.kind
      const id = (record: WithoutRecordId | null) => record === null ? null : record.kind === 'fact' ? factIds[fi++]! : relationIds[ri++]!
      const values = [change.before?.id ?? null, id(change.retained), id(change.after)] as const
      insert.run(worldId, input.batchId, position, kind, change.before ? change.after ? 'replace' : 'end' : 'add',
        ...(kind === 'fact' ? [...values, null, null, null] as const : [null, null, null, ...values] as const))
    })
    return eventBatches(db, worldId, eventId).find(batch => batch.id === input.batchId)!
  })
}
