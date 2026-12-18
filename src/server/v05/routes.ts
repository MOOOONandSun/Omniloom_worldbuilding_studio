import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { fail, scope } from '../history/statements.js'
import { currentSchemaVersion } from '../recovery/store.js'
import { transaction } from '../storage/migrations.js'
import { archiveBody, baseParams, dbOf, id, version } from '../v03/core.js'
import { checkName, content, decodeFile, description, filename, maxBytes, mime, role } from './files.js'

const owners = {
  entity: 'entities', document: 'documents', event: 'events', novel: 'novels',
} as const
const ownerType = z.enum(['world', 'entity', 'document', 'event', 'novel'])
type Owner = z.infer<typeof ownerType>
type Role = z.infer<typeof role>
const params = baseParams.extend({ attachmentId: id })
const upload = z.strictObject({
  ownerType: ownerType.default('world'), ownerId: id.optional(), role: role.default('attachment'),
  filename, mime, contentBase64: content, description: description.default(''),
})
const edit = z.strictObject({ expectedVersion: version, filename: filename.optional(), description: description.optional() })
  .refine(input => input.filename !== undefined || input.description !== undefined, '请填写文件名或说明')
const filters = z.strictObject({
  ownerType: ownerType.optional(), ownerId: id.optional(), role: role.optional(),
  archived: z.enum(['true', 'false', 'all']).default('false'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
})
const columns = `id, role, filename, description, mime, bytes, sha256, version,
  created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt,
  CASE WHEN entity_id IS NOT NULL THEN 'entity' WHEN document_id IS NOT NULL THEN 'document'
       WHEN event_id IS NOT NULL THEN 'event' WHEN novel_id IS NOT NULL THEN 'novel' ELSE 'world' END AS ownerType,
  coalesce(entity_id, document_id, event_id, novel_id) AS ownerId`
interface Item {
  id: string
  ownerType: Owner
  ownerId: string | null
  role: Role
  filename: string
  mime: z.infer<typeof mime>
  description: string
  archivedAt: string | null
  version: number
  sha256: string
  bytes: number
}

function detail(db: DatabaseSync, world: string, attachment: string): Item {
  const row = db.prepare(`SELECT ${columns} FROM attachments WHERE world_id=? AND id=?`).get(world, attachment)
  if (!row) fail(404, 'ATTACHMENT_NOT_FOUND', '当前世界观中找不到此附件')
  return row as unknown as Item
}

function writableOwner(db: DatabaseSync, world: string, owner: Owner, target: string | null) {
  scope(db, world, true)
  if (owner === 'world') {
    if (target !== null) fail(422, 'INVALID_OWNER', '世界观附件请省略 ownerId')
    return
  }
  if (!target) fail(422, 'INVALID_OWNER', '请提供所属对象编号')
  const row = db.prepare(`SELECT archived_at FROM ${owners[owner]} WHERE world_id=? AND id=?`).get(world, target)
  if (!row) fail(404, 'OWNER_NOT_FOUND', '当前世界观中找不到所属对象')
  if (row.archived_at !== null) fail(409, 'OWNER_ARCHIVED', '请先恢复所属对象')
}

function checkSlot(db: DatabaseSync, world: string, kind: Role, target: string | null) {
  if (kind === 'attachment') return
  if (db.prepare(`SELECT 1 FROM attachments WHERE world_id=? AND role=? AND archived_at IS NULL
    AND coalesce(entity_id,novel_id) IS ?`).get(world, kind, target)) {
    fail(409, 'ATTACHMENT_SLOT_TAKEN', '已有使用中的头像或封面，请先移入回收站')
  }
}

function create(db: DatabaseSync, world: string, input: z.infer<typeof upload>) {
  const { ownerType: owner, role: kind, filename: name, mime: type } = input
  const target = input.ownerId ?? null
  if ((kind === 'avatar' && owner !== 'entity') || (kind === 'cover' && owner !== 'world' && owner !== 'novel') ||
      (kind !== 'attachment' && !type.startsWith('image/'))) {
    fail(422, 'INVALID_ATTACHMENT_ROLE', '头像仅用于实体，封面仅用于世界观或小说，两者均需图片')
  }
  const decoded = decodeFile(name, type, input.contentBase64)
  return transaction(db, () => {
    writableOwner(db, world, owner, target)
    checkSlot(db, world, kind, target)
    const attachment = randomUUID()
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO attachments (id,world_id,entity_id,document_id,event_id,novel_id,role,filename,
      description,mime,bytes,sha256,content_base64,created_at,updated_at,version)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(attachment, world,
      owner === 'entity' ? target : null, owner === 'document' ? target : null,
      owner === 'event' ? target : null, owner === 'novel' ? target : null,
      kind, name, input.description, type, decoded.bytes.length, decoded.sha256, input.contentBase64, now, now)
    return detail(db, world, attachment)
  })
}

function change(db: DatabaseSync, world: string, attachment: string, input: z.infer<typeof edit> | z.infer<typeof archiveBody>) {
  return transaction(db, () => {
    const row = detail(db, world, attachment)
    writableOwner(db, world, row.ownerType, row.ownerId)
    if (row.version !== input.expectedVersion) fail(409, 'ATTACHMENT_CHANGED', '附件已更新，请刷新后重试')
    const now = new Date().toISOString()
    if ('archived' in input) {
      if (input.archived === (row.archivedAt !== null)) return row
      if (!input.archived) checkSlot(db, world, row.role, row.ownerId)
      db.prepare('UPDATE attachments SET archived_at=?, updated_at=?, version=version+1 WHERE world_id=? AND id=?')
        .run(input.archived ? now : null, now, world, attachment)
    } else {
      if (row.archivedAt) fail(409, 'ATTACHMENT_ARCHIVED', '请先恢复此附件')
      checkName(input.filename ?? row.filename, row.mime)
      db.prepare('UPDATE attachments SET filename=?,description=?,updated_at=?,version=version+1 WHERE world_id=? AND id=?')
        .run(input.filename ?? row.filename, input.description ?? row.description, now, world, attachment)
    }
    return detail(db, world, attachment)
  })
}

function list(db: DatabaseSync, world: string, query: z.infer<typeof filters>) {
  scope(db, world)
  const clauses = ['world_id=?']
  const args: SQLInputValue[] = [world]
  if (query.ownerId && (!query.ownerType || query.ownerType === 'world')) fail(422, 'INVALID_OWNER', '请指定所属对象类型')
  if (query.ownerType === 'world') clauses.push('coalesce(entity_id,document_id,event_id,novel_id) IS NULL')
  else if (query.ownerType) {
    clauses.push(query.ownerType + '_id ' + (query.ownerId ? '= ?' : 'IS NOT NULL'))
    if (query.ownerId) args.push(query.ownerId)
  }
  if (query.role) {
    clauses.push('role=?')
    args.push(query.role)
  }
  if (query.archived !== 'all') clauses.push(query.archived === 'true' ? 'archived_at IS NOT NULL' : 'archived_at IS NULL')
  const from = ' FROM attachments WHERE ' + clauses.join(' AND ')
  const total = db.prepare('SELECT count(*) AS n' + from).get(...args)!.n
  const items = db.prepare('SELECT ' + columns + from + ' ORDER BY created_at DESC,id LIMIT ? OFFSET ?')
    .all(...args, query.limit, query.offset)
  return { items, total, limit: query.limit, offset: query.offset }
}

export function registerAttachments(api: FastifyInstance) {
  api.register(async routes => {
    routes.addHook('preHandler', async (request, reply) => {
      if (request.server.publicMode) return reply.code(403).send({ code: 'PUBLIC_MODE_DISABLED', message: '附件仅限本机使用' })
    })
    routes.get('/capabilities', async request => {
      scope(dbOf(request), baseParams.parse(request.params).projectId)
      return { api: 'omniloom-v0.5-backend', schemaVersion: currentSchemaVersion, maxBytes,
        mimeTypes: mime.options, roles: role.options, ownerTypes: ownerType.options }
    })
    routes.get('/attachments', async request =>
      list(dbOf(request), baseParams.parse(request.params).projectId, filters.parse(request.query)))
    routes.post('/attachments', { bodyLimit: 14 * 1024 * 1024 }, async (request, reply) =>
      reply.code(201).send(create(dbOf(request), baseParams.parse(request.params).projectId, upload.parse(request.body))))
    const path = '/attachments/:attachmentId'
    routes.get(path, async request => {
      const { projectId, attachmentId } = params.parse(request.params)
      return detail(dbOf(request), projectId, attachmentId)
    })
    routes.patch(path, async request => {
      const { projectId, attachmentId } = params.parse(request.params)
      return change(dbOf(request), projectId, attachmentId, edit.parse(request.body))
    })
    routes.patch(path + '/archive', async request => {
      const { projectId, attachmentId } = params.parse(request.params)
      return change(dbOf(request), projectId, attachmentId, archiveBody.parse(request.body))
    })
    routes.get(path + '/content', async (request, reply) => {
      const { projectId, attachmentId } = params.parse(request.params)
      const { inline } = z.strictObject({ inline: z.enum(['true', 'false']).default('false') }).parse(request.query)
      const db = dbOf(request)
      const row = detail(db, projectId, attachmentId)
      if (row.archivedAt) fail(409, 'ATTACHMENT_ARCHIVED', '请先恢复此附件')
      const file = db.prepare('SELECT content_base64 FROM attachments WHERE world_id=? AND id=?').get(projectId, attachmentId)!
      const decoded = decodeFile(row.filename, row.mime, String(file.content_base64))
      if (decoded.sha256 !== row.sha256 || decoded.bytes.length !== row.bytes) fail(422, 'INVALID_ATTACHMENT', '文件校验失败')
      const disposition = inline === 'true' && row.mime.startsWith('image/') ? 'inline' : 'attachment'
      const filename = encodeURIComponent(row.filename).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
      return reply.header('Content-Disposition', disposition + "; filename*=UTF-8''" + filename)
        .header('Cross-Origin-Resource-Policy', 'same-origin').type(row.mime).send(decoded.bytes)
    })
  }, { prefix: '/projects/:projectId/v05' })
}
