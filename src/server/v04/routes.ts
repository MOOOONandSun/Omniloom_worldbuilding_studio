import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { experimentCreate, experimentNote, experimentTitle, runCreate, simulationEngineVersion,
  simulationLimits } from '../../shared/simulation.js'
import { sequenceSchema } from '../../shared/time.js'
import { scope } from '../history/statements.js'
import { currentSchemaVersion } from '../recovery/store.js'
import { baseParams, dbOf, id } from '../v03/core.js'
import { acceptRun, approvalPreview } from './approval.js'
import { createExperiment, createRuleSet, createRun, discardRun, experiment, largeRunLimit,
  listExperiments, listRuleSets, listRuns, newRuleVersion, reproduceRun, ruleSet, ruleVersion, runDetail, templates } from './store.js'

const experimentParams=baseParams.extend({ experimentId:id })
const runParams=experimentParams.extend({ runId:id })
const ruleParams=baseParams.extend({ ruleSetId:id })
const ruleVersionParams=baseParams.extend({ ruleVersionId:id })
const listPage=z.strictObject({
  limit:z.coerce.number().int().min(1).max(100).default(25),
  offset:z.coerce.number().int().min(0).max(1_000_000).default(0),
})
const projectFilter=listPage.extend({branchId:id.optional()})
const createSet=z.strictObject({name:experimentTitle,summary:experimentNote.default(''),program:z.unknown()})
const versionSet=z.strictObject({expectedVersion:sequenceSchema,program:z.unknown()})
const approve=z.strictObject({expectedRevision:z.number().int().nonnegative(),token:z.string().regex(/^[a-f0-9]{64}$/)})
const options={bodyLimit:largeRunLimit}
const exp='/experiments/:experimentId'
const run=exp+'/runs/:runId'

export function registerSimulation(api:FastifyInstance) {
  api.register(async routes=>{
    routes.addHook('preHandler',async (request,reply)=>{
      if(request.server.publicMode) return reply.code(403).send({
        code:'PUBLIC_MODE_DISABLED',message:'离线推演目前仅在本机工作台开放',
      })
    })
    routes.get('/capabilities',async request=>{
      const {projectId}=baseParams.parse(request.params); scope(dbOf(request),projectId)
      return {api:'omniloom-v0.4-backend',schemaVersion:currentSchemaVersion,engineVersion:simulationEngineVersion,
        features:['manual','rules','mixed','templates','reproduction','approval'],
        limits:simulationLimits}
    })
    routes.get('/templates',async request=>{
      scope(dbOf(request),baseParams.parse(request.params).projectId)
      return templates()
    })
    routes.get('/rule-sets',async request=>listRuleSets(dbOf(request),baseParams.parse(request.params).projectId,listPage.parse(request.query)))
    routes.post('/rule-sets',options,async (request,reply)=>reply.code(201).send(
      createRuleSet(dbOf(request),baseParams.parse(request.params).projectId,createSet.parse(request.body))))
    routes.get('/rule-sets/:ruleSetId',async request=>{
      const {projectId,ruleSetId}=ruleParams.parse(request.params)
      return ruleSet(dbOf(request),projectId,ruleSetId,listPage.parse(request.query))
    })
    routes.post('/rule-sets/:ruleSetId/versions',options,async (request,reply)=>{
      const {projectId,ruleSetId}=ruleParams.parse(request.params), input=versionSet.parse(request.body)
      return reply.code(201).send(newRuleVersion(dbOf(request),projectId,ruleSetId,input.expectedVersion,input.program))
    })
    routes.get('/rule-versions/:ruleVersionId',async request=>{
      const {projectId,ruleVersionId}=ruleVersionParams.parse(request.params)
      return ruleVersion(dbOf(request),projectId,ruleVersionId)
    })
    routes.get('/experiments',async request=>listExperiments(dbOf(request),baseParams.parse(request.params).projectId,projectFilter.parse(request.query)))
    routes.post('/experiments',options,async (request,reply)=>reply.code(201).send(
      createExperiment(dbOf(request),baseParams.parse(request.params).projectId,experimentCreate.parse(request.body))))
    routes.get(exp,async request=>{
      const {projectId,experimentId}=experimentParams.parse(request.params)
      return experiment(dbOf(request),projectId,experimentId)
    })
    routes.get(exp+'/runs',async request=>{
      const {projectId,experimentId}=experimentParams.parse(request.params)
      return listRuns(dbOf(request),projectId,experimentId,listPage.parse(request.query))
    })
    routes.post(exp+'/runs',options,async (request,reply)=>{
      const {projectId,experimentId}=experimentParams.parse(request.params)
      return reply.code(201).send(createRun(dbOf(request),projectId,experimentId,runCreate.parse(request.body)))
    })
    routes.get(run,async request=>{
      const {projectId,experimentId,runId}=runParams.parse(request.params)
      return runDetail(dbOf(request),projectId,experimentId,runId)
    })
    routes.get(run+'/reproduce',async request=>{
      const {projectId,experimentId,runId}=runParams.parse(request.params)
      return reproduceRun(dbOf(request),projectId,experimentId,runId)
    })
    routes.get(run+'/review',async request=>{
      const {projectId,experimentId,runId}=runParams.parse(request.params)
      return approvalPreview(dbOf(request),projectId,experimentId,runId)
    })
    routes.post(run+'/accept',async request=>{
      const {projectId,experimentId,runId}=runParams.parse(request.params)
      const {expectedRevision,token}=approve.parse(request.body)
      return acceptRun(dbOf(request),projectId,experimentId,runId,expectedRevision,token)
    })
    routes.post(run+'/discard',async request=>{
      const {projectId,experimentId,runId}=runParams.parse(request.params)
      z.strictObject({}).parse(request.body)
      return discardRun(dbOf(request),projectId,experimentId,runId)
    })
  },{prefix:'/projects/:projectId/v04'})
}
