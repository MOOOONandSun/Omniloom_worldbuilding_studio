import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { archiveEventSchema, eventCreateSchema, eventUpdateSchema } from '../../shared/events.js'
import { projectIdSchema } from '../../shared/projects.js'
import { archiveEvent, listEvents, readEvent, saveEvent } from './store.js'

const project = z.object({ projectId: projectIdSchema })
const detail = project.extend({ eventId: projectIdSchema })
const listQuery = z.strictObject({
  entityId: projectIdSchema.optional(),
  includeDeleted: z.enum(['0', '1']).optional(),
})
const root = '/projects/:projectId/events'

function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

export function registerEvents(app: FastifyInstance) {
  app.get(root, async request => {
    const { projectId } = project.parse(request.params)
    const { entityId, includeDeleted } = listQuery.parse(request.query)
    return listEvents(database(request), projectId, {
      entityId,
      includeDeleted: includeDeleted === '1',
    })
  })
  app.post(root, async (request, reply) => {
    const { id, ...input } = eventCreateSchema.parse(request.body)
    const event = saveEvent(database(request), project.parse(request.params).projectId, input, id)
    return reply.code(201).send(event)
  })
  app.get(root + '/:eventId', async request => {
    const { projectId, eventId } = detail.parse(request.params)
    return readEvent(database(request), projectId, eventId)
  })
  app.patch(root + '/:eventId', async request => {
    const { projectId, eventId } = detail.parse(request.params)
    const { expectedVersion, ...input } = eventUpdateSchema.parse(request.body)
    return saveEvent(database(request), projectId, input, eventId, expectedVersion)
  })
  app.patch(root + '/:eventId/archive', async request => {
    const { projectId, eventId } = detail.parse(request.params)
    const { archived } = archiveEventSchema.parse(request.body)
    return archiveEvent(database(request), projectId, eventId, archived)
  })
}
