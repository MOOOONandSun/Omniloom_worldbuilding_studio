import type { DatabaseSync } from 'node:sqlite'
import type { RevisionDiff, RevisionInfo, SnapshotStatement } from '../../shared/history.js'
import { transaction } from '../storage/migrations.js'
import { applyStatements, fail, lookupField, omitRecordId, requireRevision, scope, signature, snapshot } from './statements.js'

export function revisionList(db: DatabaseSync, worldId: string): RevisionInfo[] {
  scope(db, worldId)
  return db.prepare(`SELECT seq AS revision, recorded_at AS recordedAt, reason
    FROM revisions WHERE world_id = ? ORDER BY seq DESC`).all(worldId) as unknown as RevisionInfo[]
}

function subtract(left: SnapshotStatement[], right: SnapshotStatement[]) {
  const rightIds = new Set(right.map(item => item.id))
  const leftIds = new Set(left.map(item => item.id))
  const copies = new Map<string, number>()
  for (const record of right) {
    if (leftIds.has(record.id)) continue
    const key = signature(omitRecordId(record))
    copies.set(key, (copies.get(key) ?? 0) + 1)
  }
  return left.filter(record => {
    if (rightIds.has(record.id)) return false
    const key = signature(omitRecordId(record))
    const count = copies.get(key) ?? 0
    if (count === 0) return true
    copies.set(key, count - 1)
    return false
  })
}

export function compareRevisions(db: DatabaseSync, worldId: string, options: { from: number; to: number; tick?: number }): RevisionDiff {
  const { branchId, latest } = scope(db, worldId)
  const { from, to, tick } = options
  requireRevision(db, worldId, from)
  requireRevision(db, worldId, to)
  const a = snapshot(db, worldId, branchId, from, tick)
  const b = snapshot(db, worldId, branchId, to, tick)
  const removed = subtract(a, b)
  const added = subtract(b, a)
  const blockers = added.flatMap(item => item.kind === 'fact' && !lookupField(db, worldId, item.entityId, item.fieldId)
    ? [{ entityId: item.entityId, fieldId: item.fieldId }] : [])
  return { from, to, tick, latest: latest ?? 0, removed, added, blockers,
    token: signature([worldId, branchId, from, to, tick ?? null, latest, removed, added, blockers]) }
}

export function rollBackRevision(db: DatabaseSync, worldId: string, target: number, expectedRevision: number, token: string) {
  return transaction(db, () => {
    const { branchId, latest } = scope(db, worldId, true)
    if (latest !== expectedRevision) fail(409, 'ROLLBACK_STALE', '最新修订已变化，请重新预览')
    const preview = compareRevisions(db, worldId, { from: expectedRevision, to: target })
    if (token !== preview.token) fail(409, 'ROLLBACK_STALE', '回滚范围与预览不一致，请重新预览')
    if (preview.blockers.length) fail(409, 'ROLLBACK_FIELD_MISSING', '目标修订包含已解绑的属性，请先重新关联对应组件或类别再回滚')
    if (preview.added.length === 0 && preview.removed.length === 0) fail(409, 'ROLLBACK_NO_CHANGE', '当前的事实和关系已与目标修订一致')
    const { revision } = applyStatements(db, worldId, branchId, '回滚事实与关系至修订 ' + target,
      preview.removed, preview.added.map(omitRecordId))
    return { revision, target }
  })
}
