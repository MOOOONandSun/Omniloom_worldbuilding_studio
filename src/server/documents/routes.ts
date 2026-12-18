import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { archiveDocumentSchema, documentCreateSchema, documentSearchSchema, documentUpdateSchema } from '../../shared/documents.js'
import { projectIdSchema } from '../../shared/projects.js'
import { archiveDocument, findDocuments, readDocument, saveDocument } from './store.js'

const project = z.object({ projectId: projectIdSchema })
const detail = project.extend({ documentId: projectIdSchema })
const root = '/projects/:projectId/documents'

function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

export function registerDocuments(app: FastifyInstance) {
  app.get(root, async request => findDocuments(
    database(request), project.parse(request.params).projectId, documentSearchSchema.parse(request.query),
  ))
  app.post(root, async (request, reply) => {
    const { id, ...input } = documentCreateSchema.parse(request.body)
    return reply.code(201).send(saveDocument(database(request), project.parse(request.params).projectId, input, { id }))
  })
  app.get(root + '/:documentId', async request => {
    const { projectId, documentId } = detail.parse(request.params)
    return readDocument(database(request), projectId, documentId)
  })
  app.patch(root + '/:documentId', async request => {
    const { projectId, documentId } = detail.parse(request.params)
    const input = documentUpdateSchema.parse(request.body)
    return saveDocument(database(request), projectId, input, { id: documentId, expectedVersion: input.expectedVersion })
  })
  app.patch(root + '/:documentId/archive', async request => {
    const { projectId, documentId } = detail.parse(request.params)
    const { archived } = archiveDocumentSchema.parse(request.body)
    return archiveDocument(database(request), projectId, documentId, archived)
  })
}
