import type { DatabaseSync } from 'node:sqlite'
import type { SnapshotStatement } from '../../shared/history.js'
import type { Boundary } from '../../shared/time.js'
import { readEvent } from '../events/store.js'
import { transaction } from '../storage/migrations.js'
import { eventBatches } from './effects.js'
import { applyStatements, fact, fail, lookupField, omitRecordId, relation, scope, signature, snapshot } from './statements.js'

function historyRecord(db: DatabaseSync, worldId: string, branchId: string, id: string, kind: SnapshotStatement['kind']) {
  const row = db.prepare('SELECT * FROM ' + (kind === 'fact' ? 'facts' : 'relations') +
    ' WHERE world_id = ? AND branch_id = ? AND id = ?').get(worldId, branchId, id)
  if (!row) return fail(409, 'EFFECT_HISTORY_MISSING', '这批效果记录的来源缺失，不能自动撤回')
  return kind === 'fact' ? fact(row as unknown as Parameters<typeof fact>[0]) : relation(row as unknown as Parameters<typeof relation>[0])
}

const endBefore = (to: Boundary, from: Boundary) => to.kind === 'known' && from.kind === 'known' && to.tick <= from.tick
const sameBoundary = (a: Boundary, b: Boundary) => signature(a) === signature(b)
const equalRelation = (a: SnapshotStatement, b: SnapshotStatement) => a.kind === 'relation' && b.kind === 'relation' &&
  a.sourceId === b.sourceId && a.targetId === b.targetId && a.typeId === b.typeId && a.canonStatus === b.canonStatus &&
  sameBoundary(a.from, b.from) && sameBoundary(a.to, b.to)

export function previewReversal(db: DatabaseSync, worldId: string, eventId: string, batchId: string, branch?: string) {
  const { branchId, latest } = scope(db, worldId, false, branch)
  readEvent(db, worldId, eventId, branchId)
  const batch = eventBatches(db, worldId, eventId).find(item => item.id === batchId)
  if (!batch) fail(404, 'EFFECT_BATCH_NOT_FOUND', '找不到这个事件的效果批次')
  const already = db.prepare('SELECT revision FROM event_effect_reversals WHERE world_id = ? AND batch_id = ?').get(worldId, batchId)
  const active = snapshot(db, worldId, branchId, latest ?? 0)
  const byId = new Map(active.map(item => [item.id, item]))
  const remove: SnapshotStatement[] = []
  const restore: SnapshotStatement[] = []
  const blockers: { recordId: string; code: 'LATER_EDIT' | 'FIELD_UNAVAILABLE' | 'RELATION_DUPLICATE' | 'ALREADY_REVERSED' }[] = []
  if (already) blockers.push({ recordId: batchId, code: 'ALREADY_REVERSED' })
  for (const change of batch.changes) {
    for (const id of [change.retainedId, change.afterId]) {
      if (!id) continue
      const record = byId.get(id)
      if (record) remove.push(record)
      else blockers.push({ recordId: id, code: 'LATER_EDIT' })
    }
    if (change.beforeId) {
      const previous = historyRecord(db, worldId, branchId, change.beforeId, change.kind)
      if (previous.kind === 'fact' && !lookupField(db, worldId, previous.entityId, previous.fieldId)) {
        blockers.push({ recordId: previous.id, code: 'FIELD_UNAVAILABLE' })
      }
      restore.push(previous)
    }
  }
  const removing = new Set(remove.map(item => item.id))
  const revisionById = db.prepare("SELECT created_rev FROM facts WHERE world_id = ? AND id = ?")
  for (const previous of restore) {
    if (previous.kind === 'relation') {
      if (active.some(row => !removing.has(row.id) && equalRelation(row, previous))) {
        blockers.push({ recordId: previous.id, code: 'RELATION_DUPLICATE' })
      }
      continue
    }
    // A later addition can supersede this slot without retiring the originally produced rows.
    // Do not restore an older single-value claim over that independent later authoring.
    if (lookupField(db, worldId, previous.entityId, previous.fieldId)?.cardinality !== 'single') continue
    const oldSpanStart = { kind: 'known', tick: batch.tick, precision: batch.precision } as const
    if (active.some(row => row.kind === 'fact' && row.entityId === previous.entityId && row.fieldId === previous.fieldId &&
      row.canonStatus === previous.canonStatus && !removing.has(row.id) &&
      !endBefore(row.to, oldSpanStart) && !endBefore(previous.to, row.from) &&
      Number(revisionById.get(worldId, row.id)?.created_rev ?? 0) > batch.revision)) {
      blockers.push({ recordId: previous.id, code: 'LATER_EDIT' })
    }
  }
  return { eventId, batchId, originalRevision: batch.revision, latestRevision: latest!, reversedRevision: already?.revision as number | undefined,
    remove, restore, blockers,
    token: signature([worldId, branchId, eventId, batchId, latest, remove, restore, blockers]) }
}

export function reverseEffects(db: DatabaseSync, worldId: string, eventId: string, batchId: string, expectedRevision: number, token: string, branch?: string) {
  return transaction(db, () => {
    const { branchId } = scope(db, worldId, true, branch)
    const plan = previewReversal(db, worldId, eventId, batchId, branchId)
    if (plan.reversedRevision !== undefined) return { batchId, revision: plan.reversedRevision }
    if (expectedRevision !== plan.latestRevision || plan.token !== token) fail(409, 'EFFECT_REVERSAL_STALE', '当前历史已变化，请重新预览后撤回')
    if (plan.blockers.length) fail(409, 'EFFECT_REVERSAL_CONFLICT', '有后续修改或引用冲突，无法安全撤回；请检查预览')
    const { revision } = applyStatements(db, worldId, branchId, '撤回事件效果：' + readEvent(db, worldId, eventId, branchId).title,
      plan.remove, plan.restore.map(omitRecordId))
    db.prepare('INSERT INTO event_effect_reversals (world_id, batch_id, revision, recorded_at) VALUES (?, ?, ?, ?)')
      .run(worldId, batchId, revision, new Date().toISOString())
    return { batchId, revision }
  })
}
