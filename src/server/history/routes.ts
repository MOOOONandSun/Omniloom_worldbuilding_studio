import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  causeLinkSchema, confirmEffectsSchema, effectsSchema, eventTimingWriteSchema, exceptionSchema,
  previewTokenSchema, referenceLookupSchema, revisionPairSchema, revisionRefSchema, revisionRestoreSchema,
} from '../../shared/history.js'
import { projectIdSchema as id } from '../../shared/projects.js'
import { canonStatuses, canonStatusSchema, sequenceSchema, tickSchema } from '../../shared/time.js'
import { applyEffects, previewEffects } from './effects.js'
import { readChecks, readGraph, resolveReference, saveException } from './knowledge.js'
import { compareRevisions, revisionList, rollBackRevision } from './revisions.js'
import { previewReversal, reverseEffects } from './reversal.js'
import { historyForEvent, linkEvent, readTimeline, saveTiming, unlinkEvent } from './timeline.js'

const root = '/projects/:projectId'
const params = z.object({ projectId: id })
const eventParams = params.extend({ eventId: id })
const batchParams = eventParams.extend({ batchId: id })
const reverseBody = z.strictObject({ expectedRevision: sequenceSchema, token: previewTokenSchema })
const linkParams = params.extend({ linkId: id })
const checkParams = params.extend({ issueId: previewTokenSchema })
const int = z.string().regex(/^[+-]?\d+$/).transform(Number)
const tick = int.pipe(tickSchema)
const revision = int.pipe(sequenceSchema)
const statuses = z.string().transform(value => [...new Set(value.split(','))]).pipe(z.array(canonStatusSchema).max(4))
const timelineQuery = z.strictObject({ from: tick.optional(), to: tick.optional(), entityId: id.optional(), statuses: statuses.optional() })
const graphQuery = z.strictObject({ tick, revision: revision.optional(), typeId: id.optional(), statuses: statuses.optional(),
  pending: z.enum(['0', '1']).optional() })
const diffQuery = z.strictObject({ from: int.pipe(revisionRefSchema), to: int.pipe(revisionRefSchema), tick: tick.optional() })
const checkQuery = z.strictObject({ tick })
const referenceQuery = z.strictObject({ entityId: id, fieldId: id.optional(), tick, revision: revision.optional() })
function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

export function registerHistory(app: FastifyInstance) {
  app.get(root + '/timeline', request => {
    const { projectId } = params.parse(request.params)
    const query = timelineQuery.parse(request.query)
    return readTimeline(database(request), projectId, { ...query, statuses: query.statuses ?? [...canonStatuses] })
  })
  app.post(root + '/timeline/causes', (request, reply) => {
    const { projectId } = params.parse(request.params)
    return reply.code(201).send(linkEvent(database(request), projectId, causeLinkSchema.parse(request.body)))
  })
  app.delete(root + '/timeline/causes/:linkId', request => {
    const { projectId, linkId } = linkParams.parse(request.params)
    return unlinkEvent(database(request), projectId, linkId)
  })
  app.get(root + '/events/:eventId/history', request => {
    const { projectId, eventId } = eventParams.parse(request.params)
    return historyForEvent(database(request), projectId, eventId)
  })
  app.patch(root + '/events/:eventId/timing', request => {
    const { projectId, eventId } = eventParams.parse(request.params)
    const input = eventTimingWriteSchema.parse(request.body)
    return saveTiming(database(request), projectId, eventId, input.expectedVersion, input.timing)
  })
  app.post(root + '/events/:eventId/effects/preview', request => {
    const { projectId, eventId } = eventParams.parse(request.params)
    return previewEffects(database(request), projectId, eventId, effectsSchema.parse(request.body))
  })
  app.post(root + '/events/:eventId/effects', (request, reply) => {
    const { projectId, eventId } = eventParams.parse(request.params)
    const { token, ...input } = confirmEffectsSchema.parse(request.body)
    return reply.code(201).send(applyEffects(database(request), projectId, eventId, input, token))
  })
  app.get(root + '/events/:eventId/effects/:batchId/reversal', request => {
    const { projectId, eventId, batchId } = batchParams.parse(request.params)
    return previewReversal(database(request), projectId, eventId, batchId)
  })
  app.post(root + '/events/:eventId/effects/:batchId/reversal', request => {
    const { projectId, eventId, batchId } = batchParams.parse(request.params)
    const { expectedRevision, token } = reverseBody.parse(request.body)
    return reverseEffects(database(request), projectId, eventId, batchId, expectedRevision, token)
  })
  app.get(root + '/graph', request => {
    const { projectId } = params.parse(request.params)
    const query = graphQuery.parse(request.query)
    return readGraph(database(request), projectId, { ...query, statuses: query.statuses ?? ['canon'], includePending: query.pending === '1' })
  })
  app.get(root + '/checks', request => {
    const { projectId } = params.parse(request.params)
    return readChecks(database(request), projectId, checkQuery.parse(request.query).tick)
  })
  app.patch(root + '/checks/:issueId', request => {
    const { projectId, issueId } = checkParams.parse(request.params)
    return saveException(database(request), projectId, checkQuery.parse(request.query).tick, issueId, exceptionSchema.parse(request.body).note)
  })
  app.get(root + '/reference', request => {
    const { projectId } = params.parse(request.params)
    const { revision, ...query } = referenceQuery.parse(request.query)
    return resolveReference(database(request), projectId, { ...referenceLookupSchema.parse(query), revision })
  })
  app.get(root + '/revisions', request => revisionList(database(request), params.parse(request.params).projectId))
  app.get(root + '/revisions/diff', request => {
    const { projectId } = params.parse(request.params)
    return compareRevisions(database(request), projectId, revisionPairSchema.parse(diffQuery.parse(request.query)))
  })
  app.post(root + '/revisions/rollback', request => {
    const { projectId } = params.parse(request.params)
    const { target, expectedRevision, token } = revisionRestoreSchema.parse(request.body)
    return rollBackRevision(database(request), projectId, target, expectedRevision, token)
  })
}
