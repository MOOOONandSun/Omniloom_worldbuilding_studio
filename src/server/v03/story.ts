import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { fail, requireEntity, scope } from '../history/statements.js'
import { transaction } from '../storage/migrations.js'
import type { Row } from './core.js'
import { archiveBody, baseParams, branchOf, dbOf, eventInBranch, id, name, patchRow, position, rowById,
  setArchived, summary, tick, v03, version, writeable } from './core.js'

const root=v03+'/story-threads'
const threadParams=baseParams.extend({threadId:id})
const nodeParams=threadParams.extend({nodeId:id})
const kind=z.enum(['storyline','foreshadowing','characterArc'])
const authored=z.strictObject({title:name,summary:summary.default('')})
const threadInput=authored.extend({kind,novelId:id.nullable().default(null),characterId:id.nullable().default(null)})
const threadQuery=z.strictObject({kind:kind.optional(),novelId:id.optional(),characterId:id.optional(),includeDeleted:z.enum(['0','1']).optional()})
const nodeQuery=z.strictObject({order:z.enum(['narrative','world']).default('narrative'),branchId:id.optional(),includeDeleted:z.enum(['0','1']).optional()})
const nodeInput=z.strictObject({
  title:name,note:summary.default(''),phase:z.enum(['beat','plant','payoff','turningPoint']).default('beat'),
  narrativeOrder:position.default(0),worldTick:tick.nullable().default(null),branchId:id.nullable().default(null),
  sceneId:id.nullable().default(null),eventId:id.nullable().default(null),
})
function threadDto(row:Row) {
  return {id:row.id,kind:row.kind,novelId:row.novel_id,characterId:row.character_id,title:row.title,summary:row.summary,
    version:row.version,archivedAt:row.archived_at}
}
function nodeDto(row:Row) {
  return {id:row.id,threadId:row.thread_id,branchId:row.branch_id,sceneId:row.scene_id,eventId:row.event_id,
    title:row.title,note:row.note,phase:row.phase,narrativeOrder:row.narrative_order,worldTick:row.world_tick,
    version:row.version,archivedAt:row.archived_at}
}
function nodeOf(db:DatabaseSync,world:string,thread:string,node:string) {
  const row=rowById(db,'story_thread_nodes',world,node)
  if(row.thread_id!==thread) fail(404,'STORY_NODE_NOT_FOUND','这条创作线中找不到所选节点')
  return row
}
function coordinates(db:DatabaseSync,world:string,thread:Row,body:z.infer<typeof nodeInput>) {
  let branch=body.branchId
  if(body.sceneId) {
    const scene=rowById(db,'novel_scenes',world,body.sceneId)
    if(thread.novel_id!==null&&scene.novel_id!==thread.novel_id) fail(422,'STORY_SCENE_OUTSIDE_NOVEL','所选场景不在创作线所属的作品里')
    if(scene.branch_id) {
      if(branch&&scene.branch_id!==branch) fail(422,'STORY_SCENE_OUTSIDE_BRANCH','所选场景不在节点的世界线上')
      branch=String(scene.branch_id)
    }
  }
  if((body.worldTick!==null||body.eventId)&&!branch) fail(422,'STORY_BRANCH_REQUIRED','指定世界时间或事件前，请先选择世界线')
  if(branch) scope(db,world,true,branch)
  if(body.eventId) eventInBranch(db,world,branch!,body.eventId)
  return branch
}
export function registerStoryThreads(api:FastifyInstance) {
  api.get(root,async request=>{
    const {projectId}=baseParams.parse(request.params), db=dbOf(request); scope(db,projectId)
    const args=threadQuery.parse(request.query)
    if(args.novelId) rowById(db,'novels',projectId,args.novelId)
    if(args.characterId) requireEntity(db,projectId,args.characterId)
    return db.prepare(`SELECT * FROM story_threads WHERE world_id=? AND (?=1 OR archived_at IS NULL)
      AND (? IS NULL OR kind=?) AND (? IS NULL OR novel_id=?) AND (? IS NULL OR character_id=?) ORDER BY title,id`)
      .all(projectId,args.includeDeleted==='1'?1:0,args.kind??null,args.kind??null,args.novelId??null,args.novelId??null,
        args.characterId??null,args.characterId??null).map(threadDto)
  })
  api.post(root,async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId}=baseParams.parse(request.params), db=dbOf(request); scope(db,projectId,true)
    const input=threadInput.parse(request.body)
    if((input.kind==='characterArc')!==!!input.characterId) fail(422,'STORY_CHARACTER_REQUIRED','人物成长弧须选择一个角色，其他创作线无需角色')
    if(input.novelId) writeable(rowById(db,'novels',projectId,input.novelId))
    if(input.characterId) requireEntity(db,projectId,input.characterId,true)
    const row=db.prepare(`INSERT INTO story_threads (id,world_id,novel_id,character_id,title,summary,kind,version)
      VALUES (?,?,?,?,?,?,?,1) RETURNING *`).get(randomUUID(),projectId,input.novelId,input.characterId,
      input.title,input.summary,input.kind)!
    return reply.code(201).send(threadDto(row))
  }))
  api.get(root+'/:threadId',async request=>{
    const {projectId,threadId}=threadParams.parse(request.params),db=dbOf(request); scope(db,projectId)
    const row=rowById(db,'story_threads',projectId,threadId), args=nodeQuery.parse(request.query)
    if(args.branchId) branchOf(db,projectId,args.branchId)
    const order=args.order==='world'?'world_tick IS NULL,world_tick,narrative_order,id':'narrative_order,id'
    const nodes=db.prepare(`SELECT * FROM story_thread_nodes WHERE world_id=? AND thread_id=?
      AND (?=1 OR archived_at IS NULL) AND (? IS NULL OR branch_id=?) ORDER BY ${order}`)
      .all(projectId,threadId,args.includeDeleted==='1'?1:0,args.branchId??null,args.branchId??null).map(nodeDto)
    return {...threadDto(row),order:args.order,nodes}
  })
  api.patch(root+'/:threadId',async request=>transaction(dbOf(request),()=>{
    const {projectId,threadId}=threadParams.parse(request.params),db=dbOf(request); scope(db,projectId,true)
    const {expectedVersion,...data}=authored.extend({expectedVersion:version}).parse(request.body)
    writeable(rowById(db,'story_threads',projectId,threadId),expectedVersion)
    return threadDto(patchRow(db,'story_threads',projectId,threadId,data))
  }))
  api.patch(root+'/:threadId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,threadId}=threadParams.parse(request.params)
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return threadDto(setArchived(dbOf(request),'story_threads',projectId,threadId,archived,expectedVersion))
  }))
  api.post(root+'/:threadId/nodes',async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId,threadId}=threadParams.parse(request.params),db=dbOf(request); scope(db,projectId,true)
    const thread=rowById(db,'story_threads',projectId,threadId); writeable(thread)
    const input=nodeInput.parse(request.body), branch=coordinates(db,projectId,thread,input)
    const row=db.prepare(`INSERT INTO story_thread_nodes (id,world_id,thread_id,branch_id,scene_id,event_id,title,note,
      narrative_order,world_tick,phase,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,1) RETURNING *`)
      .get(randomUUID(),projectId,threadId,branch,input.sceneId,input.eventId,input.title,input.note,input.narrativeOrder,input.worldTick,input.phase)!
    return reply.code(201).send(nodeDto(row))
  }))
  api.patch(root+'/:threadId/nodes/:nodeId',async request=>transaction(dbOf(request),()=>{
    const {projectId,threadId,nodeId}=nodeParams.parse(request.params),db=dbOf(request); scope(db,projectId,true)
    const thread=rowById(db,'story_threads',projectId,threadId);writeable(thread)
    const input=nodeInput.extend({expectedVersion:version}).parse(request.body)
    const previous=nodeOf(db,projectId,threadId,nodeId)
    if(previous.branch_id) scope(db,projectId,true,String(previous.branch_id))
    writeable(previous,input.expectedVersion)
    const branch=coordinates(db,projectId,thread,input)
    return nodeDto(patchRow(db,'story_thread_nodes',projectId,nodeId,{branch_id:branch,scene_id:input.sceneId,event_id:input.eventId,
      title:input.title,note:input.note,narrative_order:input.narrativeOrder,world_tick:input.worldTick,phase:input.phase}))
  }))
  api.patch(root+'/:threadId/nodes/:nodeId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,threadId,nodeId}=nodeParams.parse(request.params),db=dbOf(request);scope(db,projectId,true)
    writeable(rowById(db,'story_threads',projectId,threadId));nodeOf(db,projectId,threadId,nodeId)
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return nodeDto(setArchived(db,'story_thread_nodes',projectId,nodeId,archived,expectedVersion))
  }))
}
