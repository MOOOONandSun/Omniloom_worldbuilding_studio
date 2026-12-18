import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DocumentDetail, DocumentInput, DocumentSearch, DocumentSummary } from '../../shared/documents.js'
import { ProjectRequestError } from '../projects/store.js'
import { transaction } from '../storage/migrations.js'

export function findDocuments(db: DatabaseSync, worldId: string, search: DocumentSearch): DocumentSummary[] {
  if (!db.prepare('SELECT 1 FROM worlds WHERE id = ?').get(worldId)) {
    throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
  }
  const tag = search.tag ?? null
  const includeDeleted = search.includeDeleted === '1' ? 1 : 0
  const rows = db.prepare(`
    SELECT d.id, d.title, d.updated_at AS updatedAt, d.archived_at AS archivedAt,
      (SELECT json_group_array(t.tag ORDER BY t.position) FROM document_tags t
       WHERE t.world_id = d.world_id AND t.document_id = d.id) AS tags
    FROM documents d
    WHERE d.world_id = ?
      AND (? = 1 OR d.archived_at IS NULL)
      AND (? = '' OR instr(lower(d.title), lower(?)) > 0 OR instr(lower(d.body), lower(?)) > 0)
      AND (? IS NULL OR EXISTS (
        SELECT 1 FROM document_tags t WHERE t.world_id = d.world_id AND t.document_id = d.id AND t.tag = ?
      ))
    ORDER BY d.updated_at DESC, d.id
  `).all(worldId, includeDeleted, search.q, search.q, search.q, tag, tag) as
    unknown as (Omit<DocumentSummary, 'tags'> & { tags: string })[]
  return rows.map(row => ({ ...row, tags: JSON.parse(row.tags) as string[] }))
}

export function readDocument(db: DatabaseSync, worldId: string, id: string): DocumentDetail {
  const row = db.prepare(`
    SELECT d.id, d.title, d.body, d.version, d.updated_at AS updatedAt, d.archived_at AS archivedAt,
      (SELECT json_group_array(t.tag ORDER BY t.position) FROM document_tags t
       WHERE t.world_id = d.world_id AND t.document_id = d.id) AS tags,
      (SELECT json_group_array(l.entity_id ORDER BY l.position) FROM document_links l
       WHERE l.world_id = d.world_id AND l.document_id = d.id) AS entityIds
    FROM documents d WHERE d.world_id = ? AND d.id = ?
  `).get(worldId, id) as (Omit<DocumentDetail, 'tags' | 'entityIds'> & {
    tags: string
    entityIds: string
  }) | undefined
  if (!row) throw new ProjectRequestError(404, 'DOCUMENT_NOT_FOUND', '当前项目中找不到该文档')
  return { ...row, tags: JSON.parse(row.tags) as string[], entityIds: JSON.parse(row.entityIds) as string[] }
}

function requireEditableWorld(db: DatabaseSync, worldId: string) {
  const row = db.prepare('SELECT archived_at AS archivedAt FROM worlds WHERE id = ?').get(worldId) as
    { archivedAt: string | null } | undefined
  if (!row) throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
  if (row.archivedAt !== null) {
    throw new ProjectRequestError(409, 'PROJECT_ARCHIVED', '世界观已删除，请先恢复后再修改')
  }
}

export function archiveDocument(db: DatabaseSync, worldId: string, id: string, archived: boolean): DocumentDetail {
  return transaction(db, () => {
    requireEditableWorld(db, worldId)
    const current = readDocument(db, worldId, id)
    if (Boolean(current.archivedAt) !== archived) {
      db.prepare('UPDATE documents SET archived_at = ? WHERE world_id = ? AND id = ?')
        .run(archived ? new Date().toISOString() : null, worldId, id)
    }
    return readDocument(db, worldId, id)
  })
}

export function saveDocument(
  db: DatabaseSync, worldId: string, input: DocumentInput, options: { id?: string; expectedVersion?: number },
): DocumentDetail {
  return transaction(db, () => {
    requireEditableWorld(db, worldId)
    const id = options.id ?? randomUUID()
    const now = new Date().toISOString()
    if (options.expectedVersion !== undefined) {
      const current = readDocument(db, worldId, id)
      if (current.archivedAt !== null) {
        throw new ProjectRequestError(409, 'DOCUMENT_DELETED', '该文档已删除，请先恢复后再修改')
      }
      if (current.version !== options.expectedVersion) {
        throw new ProjectRequestError(409, 'DOCUMENT_CHANGED', '文档已在其他会话更新。请核对已保存内容，当前草稿仍保留。')
      }
      db.prepare(`
        UPDATE documents SET title = ?, body = ?, updated_at = ?, version = version + 1
        WHERE world_id = ? AND id = ?
      `).run(input.title, input.body, now, worldId, id)
      db.prepare('DELETE FROM document_tags WHERE world_id = ? AND document_id = ?').run(worldId, id)
      db.prepare('DELETE FROM document_links WHERE world_id = ? AND document_id = ?').run(worldId, id)
    } else {
      const existing = options.id && db.prepare('SELECT world_id FROM documents WHERE id = ?').get(id)
      if (existing) {
        if (existing.world_id === worldId) {
          const current = readDocument(db, worldId, id)
          if (current.title === input.title && current.body === input.body &&
              JSON.stringify(current.tags) === JSON.stringify(input.tags) &&
              JSON.stringify(current.entityIds) === JSON.stringify(input.entityIds)) return current
        }
        throw new ProjectRequestError(409, 'DOCUMENT_ID_CONFLICT', '无法再次创建此文档。请搜索已保存版本并核对草稿。')
      }
      const created = db.prepare(`
        INSERT INTO documents (id, world_id, title, body, version, updated_at)
        SELECT ?, id, ?, ?, 1, ? FROM worlds WHERE id = ?
      `).run(id, input.title, input.body, now, worldId)
      if (!created.changes) throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
    }
    const addLink = db.prepare(`
      INSERT INTO document_links (world_id, document_id, entity_id, position)
      SELECT world_id, ?, id, ? FROM entities WHERE world_id = ? AND id = ?
    `)
    input.entityIds.forEach((entityId, position) => {
      if (!addLink.run(id, position, worldId, entityId).changes) {
        throw new ProjectRequestError(422, 'DOCUMENT_ENTITY_NOT_FOUND', '关联实体必须属于当前项目且仍然存在')
      }
    })
    const addTag = db.prepare('INSERT INTO document_tags (world_id, document_id, tag, position) VALUES (?, ?, ?, ?)')
    input.tags.forEach((tag, position) => addTag.run(worldId, id, tag, position))
    return readDocument(db, worldId, id)
  })
}
