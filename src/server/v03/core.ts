import type { DatabaseSync, SQLOutputValue, SQLInputValue } from 'node:sqlite'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'
import { definitionNameSchema, projectIdSchema } from '../../shared/projects.js'
import { parseTick, sequenceSchema, tickSchema } from '../../shared/time.js'
import { fail, requireRevision, scope } from '../history/statements.js'

export const v03 = '/projects/:projectId/v03'
export const id = projectIdSchema
export const baseParams = z.object({ projectId: id })
export const name = definitionNameSchema.shape.name
export const summary = z.string().max(10000)
export const position = z.number().int().min(0).max(1_000_000)
export const version = sequenceSchema
export const tick = tickSchema
export const textInt = z.string().transform(parseTick)
export const tickQuery = textInt.pipe(tickSchema)
export const revision = z.number().int().nonnegative()
export const revQuery = textInt.pipe(revision)
export const archiveBody = z.strictObject({ expectedVersion: version, archived: z.boolean() })

const writableTables = [
  'universes', 'realms', 'branches', 'historical_snapshots', 'world_maps', 'map_layers', 'map_markers', 'knowledge_records',
  'novels', 'novel_volumes', 'novel_chapters', 'novel_scenes', 'story_threads', 'story_thread_nodes',
] as const
export type Table = typeof writableTables[number]
export type Row = Record<string, SQLOutputValue>

export function dbOf(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw Error('存储连接尚未就绪')
  return db
}

export function rowById(db: DatabaseSync, table: Table, worldId: string, id: string): Row {
  const found = db.prepare('SELECT * FROM ' + table + ' WHERE world_id=? AND id=?').get(worldId, id)
  if (!found) fail(404, 'V03_NOT_FOUND', '在这个世界观中找不到指定记录')
  return found
}

export function writeable(row: Row, expected?: number) {
  if (row.archived_at) fail(409, 'V03_ARCHIVED', '该记录已删除，请先恢复')
  if (expected !== undefined && row.version !== expected) fail(409, 'V03_CHANGED', '记录已被修改，请重新读取后再保存')
}

export function patchRow(db: DatabaseSync, table: Table, worldId: string, id: string, data: Record<string, SQLInputValue>) {
  // Keys are explicit server-owned columns. Inputs are always bound values.
  const entries = Object.entries(data)
  db.prepare('UPDATE ' + table + ' SET ' + entries.map(([key]) => '"' + key + '"=?').join(', ') +
    ', version=version+1 WHERE world_id=? AND id=?').run(...entries.map(([, value]) => value), worldId, id)
  return rowById(db, table, worldId, id)
}

export function setArchived(db: DatabaseSync, table: Table, worldId: string, id: string, archived: boolean, expected: number) {
  const row = rowById(db, table, worldId, id)
  scope(db, worldId, true, row.branch_id == null ? undefined : String(row.branch_id))
  if (row.version !== expected) fail(409, 'V03_CHANGED', '记录已被修改，请重新读取')
  if ((row.archived_at != null) === archived) return row
  return patchRow(db, table, worldId, id, { archived_at: archived ? new Date().toISOString() : null })
}

export function branchOf(db: DatabaseSync, worldId: string, branchId: string) {
  const row = db.prepare(`SELECT b.*, w.parent_id AS parentId,
    coalesce(w.basis_revision,0) AS basisRevision, coalesce(w.created_revision,0) AS createdRevision,
    w.fork_tick AS forkTick,w.universe_id AS universeId,w.realm_id AS realmId
    FROM branches b LEFT JOIN worldline_forks w ON w.world_id=b.world_id AND w.branch_id=b.id
    WHERE b.world_id=? AND b.id=?`).get(worldId, branchId)
  if (!row) fail(404, 'BRANCH_NOT_FOUND', '找不到这个世界观的世界线')
  return { id: row.id as string, name: row.name as string, isMain: row.is_main === 1,
    version: Number(row.version ?? 1), archivedAt: (row.archived_at ?? null) as string | null,
    parentId: row.parentId as string | null, forkTick: row.forkTick as number | null,
    basisRevision: row.basisRevision as number, createdRevision: row.createdRevision as number,
    universeId: row.universeId as string | null, realmId: row.realmId as string | null }
}

export function branchRevision(db: DatabaseSync, worldId: string, branchId: string, sequence: number) {
  const branch = branchOf(db, worldId, branchId)
  requireRevision(db, worldId, sequence)
  if (sequence < branch.createdRevision) fail(404, 'BRANCH_NOT_YET_CREATED', '所选修订早于世界线创建')
  return branch
}

export function eventInBranch(db: DatabaseSync, worldId: string, branch: string, id: string) {
  if (!db.prepare('SELECT id FROM events WHERE world_id=? AND branch_id=? AND id=?').get(worldId, branch, id)) {
    fail(422, 'EVENT_OUTSIDE_BRANCH', '所选事件不在此世界线')
  }
}

export function validInterval(fromTick: number | null, toTick: number | null) {
  if (fromTick !== null && toTick !== null && toTick <= fromTick) fail(422, 'INVALID_INTERVAL', '结束时间须晚于开始时间')
}

export const applicableAt = (tick: number, begin: unknown, end: unknown) =>
  (typeof begin !== 'number' || begin <= tick) && (typeof end !== 'number' || tick < end)
