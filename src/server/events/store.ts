import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import type { EventDetail, EventInput, EventSummary } from '../../shared/events.js'
import type { EventTiming } from '../../shared/history.js'
import { ProjectRequestError } from '../projects/store.js'
import { transaction } from '../storage/migrations.js'

function worldScope(db: DatabaseSync, worldId: string, branch?: string) {
  const row = db.prepare('SELECT main_branch_id, archived_at FROM worlds WHERE id = ?').get(worldId)
  if (!row) throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
  if (branch && !db.prepare('SELECT 1 FROM branches WHERE world_id=? AND id=?').get(worldId,branch)) {
    throw new ProjectRequestError(404, 'BRANCH_NOT_FOUND', '找不到这个世界观的世界线')
  }
  return { branchId: branch ?? row.main_branch_id as string, archivedAt: row.archived_at as string | null }
}

function requireEditableBranch(db: DatabaseSync, worldId: string, branch?: string) {
  const { branchId, archivedAt } = worldScope(db, worldId, branch)
  if (archivedAt !== null) {
    throw new ProjectRequestError(409, 'PROJECT_ARCHIVED', '世界观已删除，请先恢复后再修改')
  }
  return branchId
}

const summary = `id, title, start_tick AS startTick, start_precision AS startPrecision,
  end_tick AS endTick, end_precision AS endPrecision, canon_status AS canonStatus, archived_at AS archivedAt`

export function listEvents(
  db: DatabaseSync,
  worldId: string,
  options: { entityId?: string; includeDeleted?: boolean; branchId?: string } = {},
): EventSummary[] {
  const { branchId } = worldScope(db, worldId, options.branchId)
  const includeDeleted = options.includeDeleted ? 1 : 0
  const uncertainty = new Map<string, EventTiming>()
  for (const row of db.prepare('SELECT * FROM event_uncertainty WHERE world_id = ?').iterate(worldId)) {
    uncertainty.set(row.event_id as string, row.earliest_tick === null ? { kind: 'unknown' } : {
      kind: 'range', earliestTick: row.earliest_tick as number, earliestPrecision: row.earliest_precision as number,
      latestTick: row.latest_tick as number, latestPrecision: row.latest_precision as number,
    })
  }
  const decorate = (rows: EventSummary[]) => {
    if (!uncertainty.size) return rows
    const items = rows.map(row => {
      const timing = uncertainty.get(row.id)
      return timing ? { ...row, timing } : row
    })
    const time = (row: EventSummary) => row.timing?.kind === 'unknown' ? Infinity :
      row.timing?.kind === 'range' ? row.timing.earliestTick : row.startTick
    const precision = (row: EventSummary) => row.timing?.kind === 'unknown' ? 0 :
      row.timing?.kind === 'range' ? row.timing.earliestPrecision : row.startPrecision
    return items.sort((a, b) => (time(a) - time(b)) || (precision(a) - precision(b)) || a.id.localeCompare(b.id))
  }
  if (options.entityId !== undefined) {
    return decorate(db.prepare(`SELECT ${summary} FROM events e
      WHERE e.world_id = ? AND e.branch_id = ?
        AND (? = 1 OR e.archived_at IS NULL)
        AND (e.location_id = ? OR EXISTS (
          SELECT 1 FROM event_participants p
          WHERE p.world_id = e.world_id AND p.event_id = e.id AND p.entity_id = ?
        ))
      ORDER BY e.start_tick ASC, e.start_precision ASC, e.id ASC`)
      .all(worldId, branchId, includeDeleted, options.entityId, options.entityId) as unknown as EventSummary[])
  }
  return decorate(db.prepare(`SELECT ${summary} FROM events e
    WHERE e.world_id = ? AND e.branch_id = ?
      AND (? = 1 OR e.archived_at IS NULL)
    ORDER BY e.start_tick ASC, e.start_precision ASC, e.id ASC`)
    .all(worldId, branchId, includeDeleted) as unknown as EventSummary[])
}

export function readEvent(db: DatabaseSync, worldId: string, id: string, branch?: string): EventDetail {
  const row = db.prepare(`SELECT ${summary}, description, location_id AS locationId, source, version,
    (SELECT json_group_array(p.entity_id ORDER BY p.position) FROM event_participants p
     WHERE p.world_id = e.world_id AND p.event_id = e.id) AS participantIds
    FROM events e WHERE world_id = ? AND branch_id = ? AND id = ?`)
    .get(worldId, worldScope(db, worldId, branch).branchId, id) as (Omit<EventDetail, 'participantIds'> & { participantIds: string }) | undefined
  if (!row) throw new ProjectRequestError(404, 'EVENT_NOT_FOUND', '当前项目的所选世界线中找不到该事件')
  return { ...row, participantIds: JSON.parse(row.participantIds) as string[] }
}

export function archiveEvent(db: DatabaseSync, worldId: string, id: string, archived: boolean, branch?: string): EventDetail {
  return transaction(db, () => {
    const branchId = requireEditableBranch(db, worldId, branch)
    const current = readEvent(db, worldId, id, branchId)
    if (Boolean(current.archivedAt) !== archived) {
      db.prepare('UPDATE events SET archived_at = ? WHERE world_id = ? AND branch_id = ? AND id = ?')
        .run(archived ? new Date().toISOString() : null, worldId, branchId, id)
    }
    return readEvent(db, worldId, id, branchId)
  })
}

export function saveEvent(
  db: DatabaseSync, worldId: string, input: EventInput, requestedId?: string, expectedVersion?: number, branch?: string,
): EventDetail {
  return transaction(db, () => {
    const branchId = requireEditableBranch(db, worldId, branch)
    const id = requestedId ?? randomUUID()
    const { title, description, startTick, endTick, locationId, source, canonStatus, participantIds } = input
    const startPrecision = input.startPrecision ?? 0
    const endPrecision = endTick === null ? null : (input.endPrecision ?? startPrecision)
    const values = [
      title, description, startTick, startPrecision, endTick, endPrecision, locationId, source, canonStatus,
    ] as const
    const entity = db.prepare('SELECT 1 FROM entities WHERE world_id = ? AND id = ?')
    if (locationId !== null && !entity.get(worldId, locationId)) {
      throw new ProjectRequestError(422, 'EVENT_LOCATION_NOT_FOUND', '地点必须是当前项目内的实体')
    }
    if (expectedVersion !== undefined) {
      const current = readEvent(db, worldId, id, branchId)
      if (current.archivedAt !== null) {
        throw new ProjectRequestError(409, 'EVENT_DELETED', '该事件已删除，请先恢复后再修改')
      }
      if (current.version !== expectedVersion) {
        throw new ProjectRequestError(409, 'EVENT_CHANGED', '事件已在其他会话更新。当前草稿仍保留，请核对已保存版本。')
      }
      db.prepare(`UPDATE events SET title = ?, description = ?, start_tick = ?, start_precision = ?, end_tick = ?,
        end_precision = ?, location_id = ?, source = ?, canon_status = ?, version = version + 1
        WHERE world_id = ? AND branch_id = ? AND id = ?`)
        .run(...values, worldId, branchId, id)
      db.prepare('DELETE FROM event_participants WHERE world_id = ? AND event_id = ?').run(worldId, id)
    } else {
      const existing = db.prepare('SELECT world_id, branch_id FROM events WHERE id = ?').get(id)
      if (existing) {
        if (existing.world_id === worldId && existing.branch_id === branchId) {
          const current = readEvent(db, worldId, id, branchId)
          if (isDeepStrictEqual(current, {
            ...input, startPrecision, endPrecision, id, version: 1, archivedAt: null,
          })) return current
        }
        throw new ProjectRequestError(409, 'EVENT_ID_CONFLICT', '无法再次创建此事件，请从目录核对已保存版本')
      }
      db.prepare(`INSERT INTO events (id, world_id, branch_id, title, description, start_tick, start_precision, end_tick,
        end_precision, location_id, source, canon_status, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
        .run(id, worldId, branchId, ...values)
    }
    const link = db.prepare('INSERT INTO event_participants (world_id, event_id, entity_id, position) VALUES (?, ?, ?, ?)')
    participantIds.forEach((entityId, position) => {
      if (!entity.get(worldId, entityId)) {
        throw new ProjectRequestError(422, 'EVENT_PARTICIPANT_NOT_FOUND', '参与实体必须属于当前项目')
      }
      link.run(worldId, id, entityId, position)
    })
    return readEvent(db, worldId, id, branchId)
  })
}
