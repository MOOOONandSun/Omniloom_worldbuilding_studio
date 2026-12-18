import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { databaseGenerationHeader } from '../../shared/backups.js'
import { createBackup, exportProject, listBackups, previewBackup, restoreBackup } from './store.js'
import { importProject, projectImportLimit } from './project-import.js'

const params = z.strictObject({ id: z.uuid() })
const confirm = z.strictObject({ confirm: z.literal('恢复整库'), token: z.string().regex(/^[a-f0-9]{64}$/) })

function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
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
  api.post('/projects/import', { bodyLimit: projectImportLimit }, async (request, reply) => {
    if (request.server.publicMode) {
      return reply.code(403).send({ code: 'PUBLIC_MODE_DISABLED', message: '公网内测仅开放导出；请在本机版导入' })
    }
    return reply.code(201).send(importProject(database(request), request.body))
  })
  api.get('/projects/:id/export', async (request, reply) => {
    const { id } = params.parse(request.params)
    const data = exportProject(database(request), id)
    return reply.header('Content-Disposition', `attachment; filename="omniloom-${id}.json"`)
      .type('application/json; charset=utf-8').send(JSON.stringify(data, null, 2))
  })
}
