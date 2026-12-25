import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { canonStatusSchema } from '../../shared/time.js'
import { fail, requireEntity, scope } from '../history/statements.js'
import { transaction } from '../storage/migrations.js'
import type { Row } from './core.js'
import { archiveBody, baseParams, branchOf, dbOf, eventInBranch, id, patchRow, rowById,
  setArchived, tick, tickQuery, validInterval, v03, version, writeable } from './core.js'

const root=v03+'/knowledge'
const params=baseParams.extend({recordId:id})
const editable=z.strictObject({
  subjectId:id.nullable().default(null), sourceEventId:id.nullable().default(null), basisFactId:id.nullable().default(null),
  claim:z.string().trim().min(1).max(20000), source:z.string().trim().max(500).default(''),
  attitude:z.enum(['believes','doubts','rejects','unknown']),
  canonStatus:canonStatusSchema.default('canon'),
  learnedTick:tick.nullable().default(null), endedTick:tick.nullable().default(null),
})
const create=editable.extend({branchId:id.optional(),holderId:id,receivedFromId:id.nullable().default(null)})
const update=editable.extend({expectedVersion:version})
const transition=editable.omit({learnedTick:true,endedTick:true}).extend({at:tick,expectedVersion:version})
const listQuery=z.strictObject({branchId:id.optional(),holderId:id.optional(),tick:tickQuery.optional(),
  includeDeleted:z.enum(['0','1']).optional(),status:canonStatusSchema.optional()})
type Edit=z.infer<typeof editable>

function dto(row:Row) {
  return {id:row.id,branchId:row.branch_id,holderId:row.holder_id,subjectId:row.subject_id,
    sourceEventId:row.source_event_id,basisFactId:row.basis_fact_id,receivedFromId:row.received_from_id,
    claim:row.claim,source:row.source,attitude:row.attitude,canonStatus:row.canon_status,
    learnedTick:row.learned_tick,endedTick:row.ended_tick,version:row.version,archivedAt:row.archived_at}
}
function valid(db:DatabaseSync,world:string,branch:string,edit:Edit) {
  validInterval(edit.learnedTick,edit.endedTick)
  if(edit.subjectId) requireEntity(db,world,edit.subjectId)
  if(edit.sourceEventId) eventInBranch(db,world,branch,edit.sourceEventId)
  if(edit.basisFactId && !db.prepare('SELECT 1 FROM facts WHERE world_id=? AND branch_id=? AND id=?').get(world,branch,edit.basisFactId)) {
    fail(422,'FACT_OUTSIDE_BRANCH','相关事实不在此世界线')
  }
}
function insert(db:DatabaseSync,world:string,branch:string,holder:string,prior:string|null,edit:Edit) {
  valid(db,world,branch,edit)
  const inserted=db.prepare(`INSERT INTO knowledge_records (id,world_id,branch_id,holder_id,subject_id,source_event_id,
    basis_fact_id,received_from_id,claim,source,attitude,canon_status,learned_tick,ended_tick,version)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1) RETURNING *`).get(randomUUID(),world,branch,holder,edit.subjectId,edit.sourceEventId,
    edit.basisFactId,prior,edit.claim,edit.source,edit.attitude,edit.canonStatus,edit.learnedTick,edit.endedTick)!
  return dto(inserted)
}
export function registerKnowledge(api:FastifyInstance) {
  api.get(root,async request=>{
    const {projectId}=baseParams.parse(request.params), db=dbOf(request), project=scope(db,projectId)
    const args=listQuery.parse(request.query), branch=branchOf(db,projectId,args.branchId??project.branchId)
    if(args.holderId) requireEntity(db,projectId,args.holderId)
    const all=db.prepare(`SELECT * FROM knowledge_records WHERE world_id=? AND branch_id=?
      AND (? IS NULL OR holder_id=?) AND (? IS NULL OR canon_status=?) AND (?=1 OR archived_at IS NULL)
      ORDER BY learned_tick IS NULL,learned_tick,id`).all(projectId,branch.id,args.holderId??null,args.holderId??null,
      args.status??null,args.status??null,args.includeDeleted==='1'?1:0)
    const records=[], timePending=[]
    for(const row of all) {
      if(args.tick!==undefined && typeof row.ended_tick==='number' && args.tick>=row.ended_tick) continue
      if(row.learned_tick===null) timePending.push(dto(row))
      else if(args.tick===undefined || Number(row.learned_tick)<=args.tick) records.push(dto(row))
    }
    return {branchId:branch.id,tick:args.tick??null,records,timePending}
  })
  api.get(root+'/:recordId',async request=>{
    const {projectId,recordId}=params.parse(request.params), db=dbOf(request); scope(db,projectId)
    return dto(rowById(db,'knowledge_records',projectId,recordId))
  })
  api.post(root,async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId}=baseParams.parse(request.params), db=dbOf(request), project=scope(db,projectId,true)
    const input=create.parse(request.body), branch=branchOf(db,projectId,input.branchId??project.branchId)
    scope(db,projectId,true,branch.id)
    requireEntity(db,projectId,input.holderId,true)
    if(input.receivedFromId) {
      const prior=rowById(db,'knowledge_records',projectId,input.receivedFromId)
      if(prior.branch_id!==branch.id) fail(422,'KNOWLEDGE_OUTSIDE_BRANCH','传播来源不在此世界线')
    }
    return reply.code(201).send(insert(db,projectId,branch.id,input.holderId,input.receivedFromId,input))
  }))
  api.patch(root+'/:recordId',async request=>transaction(dbOf(request),()=>{
    const {projectId,recordId}=params.parse(request.params), db=dbOf(request); scope(db,projectId,true)
    const current=rowById(db,'knowledge_records',projectId,recordId), input=update.parse(request.body)
    scope(db,projectId,true,String(current.branch_id))
    writeable(current,input.expectedVersion); valid(db,projectId,String(current.branch_id),input)
    return dto(patchRow(db,'knowledge_records',projectId,recordId,{
      subject_id:input.subjectId,source_event_id:input.sourceEventId,basis_fact_id:input.basisFactId,
      claim:input.claim,source:input.source,attitude:input.attitude,canon_status:input.canonStatus,
      learned_tick:input.learnedTick,ended_tick:input.endedTick,
    }))
  }))
  api.post(root+'/:recordId/transition',async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId,recordId}=params.parse(request.params), db=dbOf(request); scope(db,projectId,true)
    const row=rowById(db,'knowledge_records',projectId,recordId), input=transition.parse(request.body)
    scope(db,projectId,true,String(row.branch_id))
    writeable(row,input.expectedVersion)
    if(typeof row.learned_tick!=='number'||input.at<=row.learned_tick|| (typeof row.ended_tick==='number' && input.at>=row.ended_tick)) {
      fail(422,'KNOWLEDGE_TRANSITION_OUTSIDE_INTERVAL','观点变化时间必须处于原记录确定区间内部')
    }
    const next=insert(db,projectId,String(row.branch_id),String(row.holder_id),recordId,
      {...input,learnedTick:input.at,endedTick:row.ended_tick===null?null:Number(row.ended_tick)})
    return reply.code(201).send({previous:dto(patchRow(db,'knowledge_records',projectId,recordId,{ended_tick:input.at})),next})
  }))
  api.patch(root+'/:recordId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,recordId}=params.parse(request.params)
    const {archived,expectedVersion}=archiveBody.parse(request.body)
    return dto(setArchived(dbOf(request),'knowledge_records',projectId,recordId,archived,expectedVersion))
  }))
}
