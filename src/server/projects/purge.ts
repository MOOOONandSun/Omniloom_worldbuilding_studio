import { createHmac, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { databaseGenerationHeader } from '../../shared/backups.js'
import { fail } from '../history/statements.js'
import { fingerprint, projectTables, referenceSchema, verify } from '../recovery/store.js'
import { transaction } from '../storage/migrations.js'
import { dbOf, id } from '../v03/core.js'

// Short-lived server secret. A receipt is valid only for the same space, generation,
// operation, selection and contents. Confirmations always re-read under BEGIN IMMEDIATE.
const secret = randomBytes(32)
export const token = z.string().regex(/^[a-f0-9]{64}$/)
export function receipt(reply: FastifyReply, action: string, data: unknown) {
  const generation = reply.getHeader(databaseGenerationHeader)
  if (!generation) throw Error('缺少工作区代次')
  return createHmac('sha256', secret).update(JSON.stringify([generation, action, data])).digest('hex')
}
export function checkReceipt(supplied: string, expected: string) {
  if (supplied !== expected) fail(409, 'PURGE_STALE', '清理范围或内容已变化，请重新预览后确认')
}

const selection = z.strictObject({ projectId: id.optional() })
const confirm = selection.extend({ token, confirm: z.enum(['彻底删除世界观', '清空世界观回收站']) })

function plan(db: DatabaseSync, reply: FastifyReply, projectId?: string) {
  const projects = db.prepare(`SELECT id, name, archived_at AS archivedAt,
    (SELECT count(*) FROM entities WHERE world_id=w.id) AS entities,
    (SELECT count(*) FROM documents WHERE world_id=w.id) AS documents,
    (SELECT count(*) FROM events WHERE world_id=w.id) AS events,
    (SELECT count(*) FROM attachments WHERE world_id=w.id) AS attachments,
    (SELECT coalesce(sum(bytes),0) FROM attachments WHERE world_id=w.id) AS attachmentBytes
    FROM worlds w WHERE archived_at IS NOT NULL AND (? IS NULL OR id=?) ORDER BY id`)
    .all(projectId ?? null, projectId ?? null)
  if (projectId && !projects.length) {
    if (!db.prepare('SELECT 1 FROM worlds WHERE id=?').get(projectId)) fail(404, 'PROJECT_NOT_FOUND', '找不到该世界观')
    fail(409, 'PROJECT_NOT_ARCHIVED', '请先将世界观移入回收站')
  }
  const confirm = projectId ? '彻底删除世界观' : '清空世界观回收站'
  const state = projects.map(row => fingerprint(db, String(row.id)))
  return { projects, confirm, token: receipt(reply, confirm, [projectId, state]) }
}

function purge(db: DatabaseSync, reply: FastifyReply, input: z.infer<typeof confirm>) {
  return transaction(db, () => {
    const snapshot = plan(db, reply, input.projectId)
    checkReceipt(input.token, snapshot.token)
    if (input.confirm !== snapshot.confirm) fail(409, 'PURGE_CONFIRMATION', '请核对要彻底删除的世界观范围')
    if (!snapshot.projects.length) return { purged: [] }
    const schema = referenceSchema()
    verify(db, schema.shape)
    // Only the four unconditional history guards are suspended. Their SQL comes
    // from a clean, migrated reference database, never from imported content.
    const guards = schema.triggers.filter(t => [
      'facts_prevent_delete', 'relations_prevent_delete', 'revisions_prevent_delete', 'attachments_keep_history',
    ].includes(t.name))
    if (guards.length !== 4) throw Error('缺少预期的历史保护触发器')
    db.exec('PRAGMA defer_foreign_keys=ON')
    for (const guard of guards) db.exec('DROP TRIGGER main."' + guard.name + '"')
    for (const table of [...projectTables].reverse()) {
      const remove = db.prepare('DELETE FROM main.' + table +
        (table === 'worlds' ? ' WHERE id=? AND archived_at IS NOT NULL' : ' WHERE world_id=?'))
      for (const row of snapshot.projects) {
        const result = remove.run(row.id!)
        if (table === 'worlds' && result.changes !== 1) fail(409, 'PURGE_STALE', '世界观状态已变化')
      }
    }
    for (const guard of guards) db.exec(guard.sql)
    verify(db, schema.shape)
    return { purged: snapshot.projects }
  })
}

export function registerProjectPurge(api: FastifyInstance) {
  api.post('/projects/trash/preview', async (request, reply) => {
    const db = dbOf(request)
    return transaction(db, () => plan(db, reply, selection.parse(request.body).projectId))
  })
  api.post('/projects/trash/purge', async (request, reply) => purge(dbOf(request), reply, confirm.parse(request.body)))
}
