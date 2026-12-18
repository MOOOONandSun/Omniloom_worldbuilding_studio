import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { databaseGenerationHeader } from '../../shared/backups.js'
import { fail } from '../history/statements.js'
import type { Readable } from 'node:stream'
import { createBackup, listBackups, previewBackup, restoreBackup } from './store.js'
import { importProject } from './project-import.js'
import { exportFile, limits, measureProject, receiveFile, temporaryTransfer, TransferLimitError } from './project-file.js'

const params = z.strictObject({ id: z.uuid() })
const confirm = z.strictObject({ confirm: z.literal('恢复整库'), token: z.string().regex(/^[a-f0-9]{64}$/) })

function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

function exportSource(request: FastifyRequest) {
  const { id } = params.parse(request.params)
  const db = database(request)
  if (request.server.publicMode && db.prepare('SELECT 1 FROM attachments WHERE world_id=? LIMIT 1').get(id)) {
    fail(409, 'LOCAL_EXPORT_REQUIRED', '该世界包含本机附件，请使用本机工作台导出完整项目')
  }
  return { db, id }
}

export function registerBackups(api: FastifyInstance) {
  const instance = randomUUID()
  let revision = 0
  let generation = instance + ':' + revision
  const pending = new WeakMap<FastifyRequest, string>()
  api.addHook('onRequest', async (request, reply) => {
    pending.set(request, generation)
    reply.header(databaseGenerationHeader, generation)
  })
  api.addHook('preHandler', async (request, reply) => {
    const path = request.url.split('?')[0]
    if (request.method === 'GET' || request.method === 'HEAD' ||
      path === '/api/session/login' || path === '/api/session/logout') return
    const supplied = request.headers[databaseGenerationHeader]
    const browser = request.headers['sec-fetch-site'] !== undefined ||
      request.headers['sec-fetch-mode'] !== undefined || request.headers['user-agent']?.startsWith('Mozilla/')
    if (pending.get(request) !== generation || ((browser || supplied !== undefined) && supplied !== generation)) {
      if (path === '/api/projects/import' && request.method === 'POST' && !request.server.publicMode) {
        if (Number(request.headers['content-length']) > limits.maxBytes) throw new TransferLimitError()
        await receiveFile((request.body as { stream: Readable }).stream)
      }
      return reply.code(409).send({ code: 'RESTORED', message: '服务已重启或整库已恢复，请保留输入并刷新页面后再保存' })
    }
  })
  api.get('/backups', async request => listBackups(database(request)))
  api.post('/backups', async (request, reply) => {
    z.strictObject({}).parse(request.body)
    return reply.code(201).send(createBackup(database(request)).record)
  })
  api.get('/backups/:id/preview', async request => previewBackup(database(request), params.parse(request.params).id))
  api.post('/backups/:id/restore', async (request, reply) => {
    const { token } = confirm.parse(request.body)
    const result = restoreBackup(database(request), params.parse(request.params).id, token)
    generation = instance + ':' + (++revision)
    reply.header(databaseGenerationHeader, generation)
    return result
  })
  api.register(async imports => {
    // Only this route consumes raw bytes. Authorization runs before any temporary files are opened.
    imports.removeContentTypeParser('application/json')
    imports.addContentTypeParser(['application/json', 'application/octet-stream'], (_request, stream, done) => {
      done(null, { stream })
    })
    imports.post<{ Body: { stream: Readable } }>('/projects/import', { bodyLimit: limits.maxBytes }, async (request, reply) => {
      if (request.server.publicMode) {
        return reply.code(403).send({ code: 'PUBLIC_MODE_DISABLED', message: '公网内测仅开放导出，请在本机版导入' })
      }
      if (Number(request.headers['content-length']) > limits.maxBytes) {
        throw new TransferLimitError()
      }
      const work = temporaryTransfer()
      try {
        await receiveFile(request.body.stream, work.file)
        if (pending.get(request) !== generation) {
          return reply.code(409).send({ code: 'RESTORED', message: '上传期间已恢复整库，请刷新后重新导入' })
        }
        return reply.code(201).send(importProject(database(request), work))
      } finally {
        work.cleanup()
      }
    })
  })
  api.get('/projects/:id/export/preview', async request => {
    const { db, id } = exportSource(request)
    return measureProject(db, id)
  })
  api.get('/projects/:id/export', async (request, reply) => {
    const { db, id } = exportSource(request)
    const { stream, bytes } = exportFile(db, id)
    reply.raw.once('close', () => stream.destroy())
    return reply.header('Content-Disposition', `attachment; filename="omniloom-${id}.json"`)
      .header('Content-Length', bytes).type('application/json; charset=utf-8').send(stream)
  })
}
