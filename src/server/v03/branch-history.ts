import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  causeLinkSchema, confirmEffectsSchema, effectsSchema, eventTimingWriteSchema, exceptionSchema, previewTokenSchema,
} from '../../shared/history.js'
import { canonStatuses, canonStatusSchema } from '../../shared/time.js'
import { applyEffects, previewEffects } from '../history/effects.js'
import { readChecks, readGraph, resolveReference, saveException } from '../history/knowledge.js'
import { previewReversal, reverseEffects } from '../history/reversal.js'
import { scope } from '../history/statements.js'
import { historyForEvent, linkEvent, readTimeline, saveTiming, unlinkEvent } from '../history/timeline.js'
import { currentSchemaVersion } from '../recovery/store.js'
import { baseParams, branchRevision, dbOf, id, revQuery, tickQuery, v03, version } from './core.js'

const root=v03+'/branches/:branchId'
const branch=baseParams.extend({branchId:id})
const event=branch.extend({eventId:id})
const batch=event.extend({batchId:id})
const issues=branch.extend({issueId:previewTokenSchema})
const statuses=z.string().transform(value=>value===''?[]:[...new Set(value.split(','))]).pipe(z.array(canonStatusSchema).max(4))
const range=z.strictObject({from:tickQuery.optional(),to:tickQuery.optional(),entityId:id.optional(),statuses:statuses.optional()})
const graph=z.strictObject({tick:tickQuery,revision:revQuery.pipe(version).optional(),typeId:id.optional(),statuses:statuses.optional(),
  pending:z.enum(['0','1']).optional()})
const ref=z.strictObject({tick:tickQuery,revision:revQuery.pipe(version).optional(),entityId:id,fieldId:id.optional()})
const checkQuery=z.strictObject({tick:tickQuery})
const reversed=z.strictObject({expectedRevision:version,token:previewTokenSchema})

export function registerBranchHistory(api:FastifyInstance) {
  api.get(v03+'/capabilities',async request=>{
    const {projectId}=baseParams.parse(request.params);scope(dbOf(request),projectId)
    return {api:'omniloom-v0.3-backend',schemaVersion:currentSchemaVersion,importProject:!request.server.publicMode,
      mainBranchFallback:true,features:['maps','worldlines','universes','snapshots','knowledge','novels','storyThreads']}
  })
  api.get(root+'/timeline',async request=>{
    const {projectId,branchId}=branch.parse(request.params),q=range.parse(request.query)
    return readTimeline(dbOf(request),projectId,{...q,branchId,statuses:q.statuses??[...canonStatuses]})
  })
  api.post(root+'/timeline/causes',async (request,reply)=>{
    const {projectId,branchId}=branch.parse(request.params)
    return reply.code(201).send(linkEvent(dbOf(request),projectId,causeLinkSchema.parse(request.body),branchId))
  })
  api.delete(root+'/timeline/causes/:linkId',async request=>{
    const {projectId,branchId,linkId}=branch.extend({linkId:id}).parse(request.params)
    return unlinkEvent(dbOf(request),projectId,linkId,branchId)
  })
  api.get(root+'/events/:eventId/history',async request=>{
    const {projectId,branchId,eventId}=event.parse(request.params)
    return historyForEvent(dbOf(request),projectId,eventId,branchId)
  })
  api.patch(root+'/events/:eventId/timing',async request=>{
    const {projectId,branchId,eventId}=event.parse(request.params)
    const {timing,expectedVersion}=eventTimingWriteSchema.parse(request.body)
    return saveTiming(dbOf(request),projectId,eventId,expectedVersion,timing,branchId)
  })
  api.post(root+'/events/:eventId/effects/preview',async request=>{
    const {projectId,branchId,eventId}=event.parse(request.params)
    return previewEffects(dbOf(request),projectId,eventId,effectsSchema.parse(request.body),branchId)
  })
  api.post(root+'/events/:eventId/effects',async (request,reply)=>{
    const {projectId,branchId,eventId}=event.parse(request.params)
    const {token,...input}=confirmEffectsSchema.parse(request.body)
    return reply.code(201).send(applyEffects(dbOf(request),projectId,eventId,input,token,branchId))
  })
  api.get(root+'/events/:eventId/effects/:batchId/reversal',async request=>{
    const {projectId,branchId,eventId,batchId}=batch.parse(request.params)
    return previewReversal(dbOf(request),projectId,eventId,batchId,branchId)
  })
  api.post(root+'/events/:eventId/effects/:batchId/reversal',async request=>{
    const {projectId,branchId,eventId,batchId}=batch.parse(request.params)
    const {expectedRevision,token}=reversed.parse(request.body)
    return reverseEffects(dbOf(request),projectId,eventId,batchId,expectedRevision,token,branchId)
  })
  api.get(root+'/graph',async request=>{
    const {projectId,branchId}=branch.parse(request.params), q=graph.parse(request.query),db=dbOf(request)
    if(q.revision!==undefined) branchRevision(db,projectId,branchId,q.revision)
    return readGraph(db,projectId,{...q,branchId,statuses:q.statuses??['canon'],
      includePending:q.pending==='1'})
  })
  api.get(root+'/checks',async request=>{
    const {projectId,branchId}=branch.parse(request.params)
    return readChecks(dbOf(request),projectId,checkQuery.parse(request.query).tick,branchId)
  })
  api.patch(root+'/checks/:issueId',async request=>{
    const {projectId,branchId,issueId}=issues.parse(request.params)
    return saveException(dbOf(request),projectId,checkQuery.parse(request.query).tick,issueId,exceptionSchema.parse(request.body).note,branchId)
  })
  api.get(root+'/reference',async request=>{
    const {projectId,branchId}=branch.parse(request.params), q=ref.parse(request.query), db=dbOf(request)
    if(q.revision!==undefined) branchRevision(db,projectId,branchId,q.revision)
    return resolveReference(db,projectId,{...q,branchId})
  })
}
