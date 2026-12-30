import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { fail, requireEntity, scope } from '../history/statements.js'
import { transaction } from '../storage/migrations.js'
import type { Row } from './core.js'
import { archiveBody, baseParams, dbOf, eventInBranch, id, name, patchRow, position, rowById, setArchived,
  summary, tick, v03, version, writeable } from './core.js'

const root=v03+'/novels'
const novels=baseParams.extend({novelId:id})
const kind=z.enum(['volumes','chapters','scenes'])
const children=novels.extend({kind})
const items=children.extend({itemId:id})
const includeDeleted=z.strictObject({includeDeleted:z.enum(['0','1']).optional()})
const novelInput=z.strictObject({title:name,summary:summary.default('')})
const outlineInput=z.strictObject({title:name,outline:summary.default(''),position:position.default(0)})
const chapterInput=outlineInput.extend({parentId:id})
const sceneInput=chapterInput.extend({
  body:z.string().max(150000).default(''),branchId:id.nullable().default(null),worldTick:tick.nullable().default(null),
  eventId:id.nullable().default(null),
  entityIds:z.array(id).max(100).default([]).transform(ids=>[...new Set(ids)]),
})
type Kind=z.infer<typeof kind>
const table={volumes:'novel_volumes',chapters:'novel_chapters',scenes:'novel_scenes'} as const

function novelDto(row:Row) {return {id:row.id,title:row.title,summary:row.summary,version:row.version,archivedAt:row.archived_at}}
function nodeDto(row:Row,k:Kind) {
  const base={id:row.id,novelId:row.novel_id,title:row.title,outline:row.outline,position:row.position,version:row.version,archivedAt:row.archived_at}
  if(k==='volumes') return base
  if(k==='chapters') return {...base,parentId:row.volume_id}
  return {...base,parentId:row.chapter_id,branchId:row.branch_id,worldTick:row.world_tick,eventId:row.event_id}
}
function sceneEntities(db:DatabaseSync,world:string,scene:string) {
  return db.prepare('SELECT entity_id FROM novel_scene_entities WHERE world_id=? AND scene_id=? ORDER BY position')
    .all(world,scene).map(r=>String(r.entity_id))
}
function nodeOf(db:DatabaseSync,world:string,novel:string,k:Kind,id:string) {
  const row=rowById(db,table[k],world,id)
  if(row.novel_id!==novel) fail(404,'OUTLINE_ITEM_NOT_FOUND','记录不在这部作品中')
  return row
}
function checkedParent(db:DatabaseSync,world:string,novel:string,k:'volumes'|'chapters',id:string) {
  const row=nodeOf(db,world,novel,k,id); writeable(row)
  if(k==='chapters') writeable(nodeOf(db,world,novel,'volumes',String(row.volume_id)))
  return row
}
function writeNode(db:DatabaseSync,world:string,novel:string,k:Kind,raw:unknown,editId?:string) {
  scope(db,world,true); writeable(rowById(db,'novels',world,novel))
  const existing=editId?nodeOf(db,world,novel,k,editId):undefined
  const nodeId=editId??randomUUID()
  if(k==='volumes') {
    const input=editId?outlineInput.extend({expectedVersion:version}).parse(raw):outlineInput.parse(raw)
    if(existing) {
      writeable(existing,'expectedVersion' in input?Number(input.expectedVersion):undefined)
      return nodeDto(patchRow(db,table[k],world,nodeId,{title:input.title,outline:input.outline,position:input.position}),k)
    }
    return nodeDto(db.prepare(`INSERT INTO novel_volumes (id,world_id,novel_id,title,outline,position,version)
      VALUES (?,?,?,?,?,?,1) RETURNING *`).get(nodeId,world,novel,input.title,input.outline,input.position)!,k)
  }
  if(k==='chapters') {
    const input=editId?chapterInput.extend({expectedVersion:version}).parse(raw):chapterInput.parse(raw)
    checkedParent(db,world,novel,'volumes',input.parentId)
    if(existing) {
      writeable(existing,'expectedVersion' in input?Number(input.expectedVersion):undefined)
      return nodeDto(patchRow(db,table[k],world,nodeId,
        {volume_id:input.parentId,title:input.title,outline:input.outline,position:input.position}),k)
    }
    return nodeDto(db.prepare(`INSERT INTO novel_chapters (id,world_id,novel_id,volume_id,title,outline,position,version)
      VALUES (?,?,?,?,?,?,?,1) RETURNING *`).get(nodeId,world,novel,input.parentId,input.title,input.outline,input.position)!,k)
  }
  const input=editId?sceneInput.extend({expectedVersion:version}).parse(raw):sceneInput.parse(raw)
  checkedParent(db,world,novel,'chapters',input.parentId)
  if((input.worldTick!==null||input.eventId)&&!input.branchId) fail(422,'SCENE_BRANCH_REQUIRED','有明确世界时间或关联事件的场景必须选择世界线')
  if(existing?.branch_id) scope(db,world,true,String(existing.branch_id))
  if(input.branchId) scope(db,world,true,input.branchId)
  if(input.eventId) eventInBranch(db,world,input.branchId!,input.eventId)
  for(const entity of input.entityIds) requireEntity(db,world,entity)
  let row:Row
  if(existing) {
    writeable(existing,'expectedVersion' in input?Number(input.expectedVersion):undefined)
    if (input.branchId && db.prepare('SELECT 1 FROM story_thread_nodes WHERE world_id=? AND scene_id=? AND branch_id IS NOT ?')
      .get(world,nodeId,input.branchId)) {
      fail(409,'SCENE_BRANCH_IN_USE','创作线节点仍引用原世界线的场景，请先解除关联')
    }
    row=patchRow(db,table[k],world,nodeId,{chapter_id:input.parentId,title:input.title,outline:input.outline,
      position:input.position,body:input.body,branch_id:input.branchId,world_tick:input.worldTick,event_id:input.eventId})
    db.prepare('DELETE FROM novel_scene_entities WHERE world_id=? AND scene_id=?').run(world,nodeId)
  } else {
    row=db.prepare(`INSERT INTO novel_scenes (id,world_id,novel_id,chapter_id,branch_id,title,outline,body,position,world_tick,event_id,version)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,1) RETURNING *`).get(nodeId,world,novel,input.parentId,input.branchId,input.title,input.outline,
      input.body,input.position,input.worldTick,input.eventId)!
  }
  const link=db.prepare('INSERT INTO novel_scene_entities (world_id,scene_id,entity_id,position) VALUES (?,?,?,?)')
  input.entityIds.forEach((entity,index)=>link.run(world,nodeId,entity,index))
  return {...nodeDto(row,k),body:row.body,entityIds:input.entityIds}
}

function outline(db:DatabaseSync,world:string,novel:string,archived:boolean) {
  const descriptor=novelDto(rowById(db,'novels',world,novel))
  const get=(k:Kind)=>db.prepare('SELECT * FROM '+table[k]+' WHERE world_id=? AND novel_id=? AND (?=1 OR archived_at IS NULL) ORDER BY position,id')
    .all(world,novel,archived?1:0)
  const sceneByChapter=new Map<string,ReturnType<typeof nodeDto>[]>()
  for(const row of get('scenes')) {
    const key=String(row.chapter_id), found=sceneByChapter.get(key)??[]
    found.push(nodeDto(row,'scenes')); sceneByChapter.set(key,found)
  }
  const chapterByVolume=new Map<string,(ReturnType<typeof nodeDto>&{scenes:ReturnType<typeof nodeDto>[]})[]>()
  for(const row of get('chapters')) {
    const key=String(row.volume_id), found=chapterByVolume.get(key)??[]
    found.push({...nodeDto(row,'chapters'),scenes:sceneByChapter.get(String(row.id))??[]}); chapterByVolume.set(key,found)
  }
  return {...descriptor,volumes:get('volumes').map(row=>({...nodeDto(row,'volumes'),chapters:chapterByVolume.get(String(row.id))??[]}))}
}

export function registerNovels(api:FastifyInstance) {
  api.get(root,async request=>{
    const {projectId}=baseParams.parse(request.params), db=dbOf(request); scope(db,projectId)
    const {includeDeleted:show}=includeDeleted.parse(request.query)
    return db.prepare('SELECT * FROM novels WHERE world_id=? AND (?=1 OR archived_at IS NULL) ORDER BY title,id')
      .all(projectId,show==='1'?1:0).map(novelDto)
  })
  api.post(root,async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId}=baseParams.parse(request.params), db=dbOf(request); scope(db,projectId,true)
    const input=novelInput.parse(request.body)
    const row=db.prepare('INSERT INTO novels (id,world_id,title,summary,version) VALUES (?,?,?,?,1) RETURNING *')
      .get(randomUUID(),projectId,input.title,input.summary)!
    return reply.code(201).send(novelDto(row))
  }))
  api.get(root+'/:novelId',async request=>{
    const {projectId,novelId}=novels.parse(request.params),db=dbOf(request);scope(db,projectId)
    return outline(db,projectId,novelId,includeDeleted.parse(request.query).includeDeleted==='1')
  })
  api.patch(root+'/:novelId',async request=>transaction(dbOf(request),()=>{
    const {projectId,novelId}=novels.parse(request.params),db=dbOf(request);scope(db,projectId,true)
    const {expectedVersion,...data}=novelInput.extend({expectedVersion:version}).parse(request.body)
    writeable(rowById(db,'novels',projectId,novelId),expectedVersion)
    return novelDto(patchRow(db,'novels',projectId,novelId,data))
  }))
  api.patch(root+'/:novelId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,novelId}=novels.parse(request.params)
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return novelDto(setArchived(dbOf(request),'novels',projectId,novelId,archived,expectedVersion))
  }))
  const nodePath=root+'/:novelId/outline/:kind'
  api.post(nodePath,async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId,novelId,kind}=children.parse(request.params)
    return reply.code(201).send(writeNode(dbOf(request),projectId,novelId,kind,request.body))
  }))
  api.get(nodePath+'/:itemId',async request=>{
    const {projectId,novelId,kind,itemId}=items.parse(request.params),db=dbOf(request);scope(db,projectId)
    const row=nodeOf(db,projectId,novelId,kind,itemId)
    return kind==='scenes'?{...nodeDto(row,kind),body:row.body,entityIds:sceneEntities(db,projectId,itemId)}:nodeDto(row,kind)
  })
  api.patch(nodePath+'/:itemId',async request=>transaction(dbOf(request),()=>{
    const {projectId,novelId,kind,itemId}=items.parse(request.params)
    return writeNode(dbOf(request),projectId,novelId,kind,request.body,itemId)
  }))
  api.patch(nodePath+'/:itemId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,novelId,kind,itemId}=items.parse(request.params),db=dbOf(request); scope(db,projectId,true)
    writeable(rowById(db,'novels',projectId,novelId))
    const row=nodeOf(db,projectId,novelId,kind,itemId)
    if(kind==='chapters') checkedParent(db,projectId,novelId,'volumes',String(row.volume_id))
    if(kind==='scenes') checkedParent(db,projectId,novelId,'chapters',String(row.chapter_id))
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return nodeDto(setArchived(db,table[kind],projectId,itemId,archived,expectedVersion),kind)
  }))
  api.get(root+'/:novelId/export',async (request,reply)=>{
    const {projectId,novelId}=novels.parse(request.params),db=dbOf(request);scope(db,projectId)
    const {format}=z.strictObject({format:z.enum(['json','markdown']).default('markdown')}).parse(request.query)
    const book=outline(db,projectId,novelId,false)
    const ready={...book,volumes:book.volumes.map(vol=>({...vol,chapters:vol.chapters.map(ch=>({...ch,scenes:ch.scenes.map(scene=>{
      const row=nodeOf(db,projectId,novelId,'scenes',String(scene.id))
      return {...scene,body:String(row.body),entityIds:sceneEntities(db,projectId,String(scene.id))}
    })}))}))}
    if(format==='json') return reply.header('Content-Disposition','attachment; filename="omniloom-novel-'+novelId+'.json"').send(ready)
    const header=(value:unknown)=>String(value).replace(/[\r\n]+/g,' ')
    const sections=['# '+header(ready.title),String(ready.summary)]
    for(const volume of ready.volumes) {
      sections.push('## '+header(volume.title))
      for(const chapter of volume.chapters) {
        sections.push('### '+header(chapter.title))
        for(const scene of chapter.scenes) sections.push('#### '+header(scene.title),scene.body)
      }
    }
    return reply.type('text/markdown; charset=utf-8')
      .header('Content-Disposition','attachment; filename="omniloom-novel-'+novelId+'.md"').send(sections.join('\n\n')+'\n')
  })
}
