import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { databaseGenerationHeader } from '../../shared/backups.js'
import type { Readable } from 'node:stream'
import { createBackup, listBackups, previewBackup, restoreBackup } from './store.js'
import { deleteBackup, previewBackupDeletion } from './backup-delete.js'
import { importProject, previewProjectImport } from './project-import.js'
import { exportFile, limits, measureProject, receiveFile, temporaryTransfer, TransferLimitError } from './project-file.js'

const params = z.strictObject({ id: z.uuid() })
const confirm = z.strictObject({ confirm: z.literal('恢复整库'), token: z.string().regex(/^[a-f0-9]{64}$/) })
const confirmDelete = confirm.extend({ confirm: z.literal('删除备份') })

function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

function exportSource(request: FastifyRequest) {
  const { id } = params.parse(request.params)
  const db = database(request)
  return { db, id }
}

export function registerBackups(api: FastifyInstance) {
  const instance = randomUUID()
  const revisions = new Map<string, number>()
  const pending = new WeakMap<FastifyRequest, string>()
  const spaceKey = (request: FastifyRequest) => request.publicSpace?.spaceId ?? 'local'
  const generationOf = (key: string) =>
    key === 'local' ? `${instance}:${revisions.get(key) ?? 0}` : `${instance}:${key}:${revisions.get(key) ?? 0}`
  const bumpGeneration = (key: string) => {
    const next = (revisions.get(key) ?? 0) + 1
    revisions.set(key, next)
    return generationOf(key)
  }
  api.addHook('onRequest', async (request, reply) => {
    const gen = generationOf(spaceKey(request))
    pending.set(request, gen)
    reply.header(databaseGenerationHeader, gen)
  })
  api.addHook('preHandler', async (request, reply) => {
    const key = spaceKey(request)
    const gen = generationOf(key)
    const path = request.url.split('?')[0]
    reply.header(databaseGenerationHeader, gen)
    if (request.method === 'GET' || request.method === 'HEAD' ||
      path === '/api/session/login' || path === '/api/session/logout') return
    const supplied = request.headers[databaseGenerationHeader]
    const browser = request.headers['sec-fetch-site'] !== undefined ||
      request.headers['sec-fetch-mode'] !== undefined || request.headers['user-agent']?.startsWith('Mozilla/')
    if (pending.get(request) !== gen || ((browser || supplied !== undefined) && supplied !== gen)) {
      if ((path === '/api/projects/import' || path === '/api/projects/import/preview') && request.method === 'POST') {
        if (Number(request.headers['content-length']) > limits.maxBytes) throw new TransferLimitError()
        await receiveFile((request.body as { stream: Readable }).stream)
      }
      return reply.code(409).send({ code: 'RESTORED', message: '服务已重启或整库已恢复，请保留输入并刷新页面后再保存' })
    }
  })
  api.addHook('onSend', async (request, reply, payload) => {
    reply.header(databaseGenerationHeader, generationOf(spaceKey(request)))
    return payload
  })
  api.get('/backups', async request => listBackups(database(request)))
  api.post('/backups', async (request, reply) => {
    z.strictObject({}).parse(request.body)
    return reply.code(201).send(createBackup(database(request)).record)
  })
  api.get('/backups/:id/preview', async request =>
    previewBackup(database(request), params.parse(request.params).id, generationOf(spaceKey(request))))
  api.get('/backups/:id/delete-preview', async request =>
    previewBackupDeletion(database(request), params.parse(request.params).id, generationOf(spaceKey(request))))
  api.delete('/backups/:id', async request => {
    const { id } = params.parse(request.params)
    const { token } = confirmDelete.parse(request.body)
    return deleteBackup(database(request), id, generationOf(spaceKey(request)), token)
  })
  api.post('/backups/:id/restore', async (request, reply) => {
    const { token } = confirm.parse(request.body)
    const result = restoreBackup(database(request), params.parse(request.params).id, token, generationOf(spaceKey(request)))
    reply.header(databaseGenerationHeader, bumpGeneration(spaceKey(request)))
    return result
  })
  api.register(async imports => {
    // Both import routes consume raw bytes after authorization.
    imports.removeContentTypeParser('application/json')
    imports.addContentTypeParser(['application/json', 'application/octet-stream'], (_request, stream, done) => {
      done(null, { stream })
    })
    type Upload = { Body: { stream: Readable } }
    async function upload(request: FastifyRequest<Upload>, reply: FastifyReply, preview: boolean) {
      if (Number(request.headers['content-length']) > limits.maxBytes) {
        throw new TransferLimitError()
      }
      const work = temporaryTransfer()
      try {
        await receiveFile(request.body.stream, work.file)
        if (pending.get(request) !== generationOf(spaceKey(request))) {
          return reply.code(409).send({ code: 'RESTORED', message: '上传期间已恢复整库，请刷新后重新导入' })
        }
        if (preview) return reply.code(200).send(previewProjectImport(work))
        return reply.code(201).send(importProject(database(request), work))
      } finally {
        work.cleanup()
      }
    }
    imports.post<Upload>('/projects/import', { bodyLimit: limits.maxBytes },
      (request, reply) => upload(request, reply, false))
    imports.post<Upload>('/projects/import/preview', { bodyLimit: limits.maxBytes },
      (request, reply) => upload(request, reply, true))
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
