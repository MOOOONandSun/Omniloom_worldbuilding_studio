import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { slotBounds } from '../../shared/calendar.js'
import type { DatabaseSync } from 'node:sqlite'
import type { CauseLink, EventHistory, EventTiming, Timeline, TimelineEvent } from '../../shared/history.js'
import type { CanonStatus } from '../../shared/time.js'
import { listEvents, readEvent } from '../events/store.js'
import { transaction } from '../storage/migrations.js'
import { readDefaultCalendar } from '../time/index.js'
import { eventBatches } from './effects.js'
import { fail, requireEntity, scope } from './statements.js'

type TimingRow = { earliestTick: number | null; latestTick: number | null; earliestPrecision: number | null; latestPrecision: number | null }
const timingColumns = 'earliest_tick AS earliestTick, latest_tick AS latestTick, earliest_precision AS earliestPrecision, latest_precision AS latestPrecision'
function timing(row?: TimingRow): EventTiming {
  if (!row) return { kind: 'exact' }
  if (row.earliestTick === null || row.latestTick === null) return { kind: 'unknown' }
  return { kind: 'range', earliestTick: row.earliestTick, latestTick: row.latestTick,
    earliestPrecision: row.earliestPrecision!, latestPrecision: row.latestPrecision! }
}

export function historyForEvent(db: DatabaseSync, worldId: string, eventId: string, branch?: string): EventHistory {
  readEvent(db, worldId, eventId, branch)
  const row = db.prepare(`SELECT ${timingColumns} FROM event_uncertainty WHERE world_id = ? AND event_id = ?`)
    .get(worldId, eventId) as TimingRow | undefined
  return { timing: timing(row), latestRevision: scope(db, worldId).latest, batches: eventBatches(db, worldId, eventId) }
}

export function saveTiming(db: DatabaseSync, worldId: string, eventId: string, expectedVersion: number, value: EventTiming, branch?: string) {
  return transaction(db, () => {
    scope(db, worldId, true, branch)
    const event = readEvent(db, worldId, eventId, branch)
    if (event.archivedAt) fail(409, 'EVENT_DELETED', '请先恢复已删除的事件')
    if (event.version !== expectedVersion) fail(409, 'EVENT_CHANGED', '事件已变化，请重新打开再试')
    if (value.kind !== 'exact') {
      if (db.prepare('SELECT 1 FROM event_effect_batches WHERE world_id = ? AND event_id = ?').get(worldId, eventId)) {
        fail(409, 'EVENT_HAS_EFFECTS', '该事件已有按确切时间应用的效果，不能改为模糊或待定')
      }
      if (db.prepare('SELECT 1 FROM calendar_eras WHERE world_id = ? AND anchor_event_id = ?').get(worldId, eventId)) {
        fail(409, 'EVENT_IS_ERA_ANCHOR', '该事件已用于纪元锚点，不能改为模糊或待定')
      }
      const count = readDefaultCalendar(db, worldId)?.levels.length ?? 1
      if (value.kind === 'range' && (value.earliestPrecision >= count || value.latestPrecision >= count)) {
        fail(422, 'TIMING_PRECISION', '所选精度不属于当前默认历法')
      }
    }
    const current = historyForEvent(db, worldId, eventId, branch).timing
    if (!isDeepStrictEqual(current, value)) {
      if (value.kind === 'exact') {
        db.prepare('DELETE FROM event_uncertainty WHERE world_id = ? AND event_id = ?').run(worldId, eventId)
      } else {
        db.prepare(`INSERT INTO event_uncertainty (world_id, event_id, earliest_tick, earliest_precision, latest_tick, latest_precision)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(world_id, event_id) DO UPDATE SET earliest_tick=excluded.earliest_tick, earliest_precision=excluded.earliest_precision,
            latest_tick=excluded.latest_tick, latest_precision=excluded.latest_precision`)
          .run(worldId, eventId, value.kind === 'range' ? value.earliestTick : null, value.kind === 'range' ? value.earliestPrecision : null,
            value.kind === 'range' ? value.latestTick : null, value.kind === 'range' ? value.latestPrecision : null)
      }
      db.prepare('UPDATE events SET version = version + 1 WHERE world_id = ? AND id = ?').run(worldId, eventId)
    }
    return { event: readEvent(db, worldId, eventId, branch), history: historyForEvent(db, worldId, eventId, branch) }
  })
}

export function readTimeline(
  db: DatabaseSync, worldId: string,
  query: { entityId?: string; from?: number; to?: number; statuses: CanonStatus[]; branchId?: string },
): Timeline {
  scope(db, worldId)
  if (query.entityId) requireEntity(db, worldId, query.entityId)
  if (query.from !== undefined && query.to !== undefined && query.from >= query.to) {
    fail(422, 'TIMELINE_RANGE', '结束刻度须大于起始刻度（结束不含）')
  }
  const start = query.from ?? Number.NEGATIVE_INFINITY
  const end = query.to ?? Number.POSITIVE_INFINITY
  const calendar = readDefaultCalendar(db, worldId)
  const withEffects = new Set(db.prepare('SELECT DISTINCT event_id FROM event_effect_batches WHERE world_id = ?')
    .all(worldId).map(row => row.event_id))
  const sortTick = (item: TimelineEvent) => item.timing.kind === 'range' ? item.timing.earliestTick :
    item.timing.kind === 'exact' ? item.startTick : Number.POSITIVE_INFINITY
  const events = listEvents(db, worldId, { entityId: query.entityId, branchId: query.branchId })
    .filter(event => query.statuses.includes(event.canonStatus))
    .map(event => ({ ...event, timing: event.timing ?? { kind: 'exact' } as const, hasAppliedEffects: withEffects.has(event.id) }))
    .filter(event => {
      if (event.timing.kind === 'unknown') return true // No made-up position on the timeline.
      if (event.timing.kind === 'range') {
        // A coarse latest value includes that whole calendar slot, not just its first tick.
        let last = event.timing.latestTick + 1
        if (calendar) {
          try { last = Math.max(last, slotBounds(calendar, event.timing.latestTick, event.timing.latestPrecision).end) }
          catch { /* after later calendar edits, fall back to the stored coordinate */ }
        }
        return event.timing.earliestTick < end && last > start
      }
      return event.startTick < end && (event.endTick === null ? event.startTick >= start : event.endTick > start)
    })
    .sort((a, b) => a.timing.kind === 'unknown' && b.timing.kind === 'unknown'
      ? a.title.localeCompare(b.title) || a.id.localeCompare(b.id)
      : (sortTick(a) - sortTick(b)) || ((a.timing.kind === 'range' ? a.timing.earliestPrecision : a.startPrecision)
      - (b.timing.kind === 'range' ? b.timing.earliestPrecision : b.startPrecision)) || a.id.localeCompare(b.id))
  const ids = new Set(events.map(event => event.id))
  const links = (db.prepare(`SELECT id, cause_id AS causeId, effect_id AS effectId, note FROM event_causality
    WHERE world_id = ? ORDER BY cause_id, effect_id`).all(worldId) as unknown as CauseLink[])
    .filter(link => ids.has(link.causeId) && ids.has(link.effectId))
  return { events, links }
}

export function linkEvent(db: DatabaseSync, worldId: string, input: Omit<CauseLink, 'id'>, branch?: string): CauseLink {
  return transaction(db, () => {
    scope(db, worldId, true, branch)
    const cause = readEvent(db, worldId, input.causeId, branch)
    const effect = readEvent(db, worldId, input.effectId, branch)
    if (cause.archivedAt || effect.archivedAt) fail(409, 'EVENT_DELETED', '已删除的事件不能新增因果连接')
    const prior = db.prepare('SELECT id, note FROM event_causality WHERE world_id = ? AND cause_id = ? AND effect_id = ?')
      .get(worldId, cause.id, effect.id)
    if (prior && prior.note !== input.note) fail(409, 'CAUSE_ALREADY_EXISTS', '这两个事件之间已有同方向的因果连接')
    const id = (prior?.id as string | undefined) ?? randomUUID()
    if (!prior) db.prepare('INSERT INTO event_causality (id, world_id, cause_id, effect_id, note) VALUES (?, ?, ?, ?, ?)')
      .run(id, worldId, cause.id, effect.id, input.note)
    return { id, ...input }
  })
}

export function unlinkEvent(db: DatabaseSync, worldId: string, id: string, branch?: string) {
  return transaction(db, () => {
    const {branchId}=scope(db, worldId, true, branch)
    if (!db.prepare(`DELETE FROM event_causality WHERE world_id=? AND id=? AND EXISTS
      (SELECT 1 FROM events e WHERE e.world_id=event_causality.world_id AND e.id=event_causality.cause_id AND e.branch_id=?)`)
      .run(worldId,id,branchId).changes) {
      fail(404, 'CAUSE_NOT_FOUND', '找不到该世界观的因果连接')
    }
    return { removed: true }
  })
}
