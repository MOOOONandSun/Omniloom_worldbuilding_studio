import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { fail, requireEntity, scope } from '../history/statements.js'
import { transaction } from '../storage/migrations.js'
import type { Row } from './core.js'
import {
  applicableAt, archiveBody, baseParams, branchOf, dbOf, id, name, patchRow, position, rowById,
  setArchived, summary, tick, tickQuery, validInterval, v03, version, writeable,
} from './core.js'

const root = v03 + '/maps'
const mapParams = baseParams.extend({ mapId: id })
const layerParams = mapParams.extend({ layerId: id })
const markerParams = layerParams.extend({ markerId: id })
const includeDeleted = z.enum(['0','1']).optional()
const mapListQuery = z.strictObject({ branchId: id.optional(), includeDeleted })
const mapViewQuery = z.strictObject({ tick: tickQuery.optional(), includeDeleted })
const size = z.number().int().min(1).max(16384)
const mapInput = z.strictObject({ name, summary: summary.default(''), width: size, height: size })
const mapCreate = mapInput.extend({ branchId: id.optional() })
const when = { fromTick: tick.nullable().default(null), toTick: tick.nullable().default(null) }
const image = z.strictObject({ mime: z.enum(['image/png','image/jpeg','image/webp']),
  base64: z.string().min(12).max(2796204) })
type Image = z.infer<typeof image>
const layerInput = z.strictObject({ name, sortIndex: position.default(0), ...when, image: image.nullable().optional() })
const markerInput = z.strictObject({ label: name, note: summary.default(''), entityId: id.nullable().default(null),
  x: z.number().min(0).max(1), y: z.number().min(0).max(1), ...when })

export function mapAssetBytes(mime: Image['mime'], value: string) {
  const bytes = Buffer.from(value, 'base64')
  const isPng = bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
  const isJpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  const isWebp = bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WEBP'
  if (bytes.length > 2*1024*1024 || bytes.toString('base64') !== value ||
    !(mime === 'image/png' ? isPng : mime === 'image/jpeg' ? isJpeg : mime === 'image/webp' && isWebp)) {
    fail(422, 'INVALID_MAP_IMAGE', '地图仅接受不超过 2 MiB、与 MIME 一致的 PNG、JPEG 或 WebP')
  }
  return bytes
}
function windows(input: { fromTick: number | null; toTick: number | null }) {
  validInterval(input.fromTick,input.toTick)
  return { from_tick: input.fromTick, to_tick: input.toTick }
}
function presentationMap(row: Row) {
  return { id:row.id, branchId:row.branch_id, name:row.name, summary:row.summary,
    width:row.width, height:row.height, version:row.version, archivedAt:row.archived_at }
}
function presentationLayer(row: Row) {
  return { id:row.id,mapId:row.map_id,name:row.name,sortIndex:row.sort_index,
    fromTick:row.from_tick,toTick:row.to_tick,imageMime:row.image_mime,version:row.version,archivedAt:row.archived_at }
}
function presentationMarker(row: Row) {
  return { id:row.id,mapId:row.map_id,layerId:row.layer_id,entityId:row.entity_id,label:row.label,note:row.note,
    x:row.x,y:row.y,fromTick:row.from_tick,toTick:row.to_tick,version:row.version,archivedAt:row.archived_at }
}
function layerOf(db:DatabaseSync, world:string, map:string, layer:string) {
  const row=rowById(db,'map_layers',world,layer)
  if(row.map_id!==map) fail(404,'V03_NOT_FOUND','这张地图上找不到所选图层')
  return row
}
function markerOf(db:DatabaseSync, world:string, map:string, layer:string, marker:string) {
  const row=rowById(db,'map_markers',world,marker)
  if(row.map_id!==map || row.layer_id!==layer) fail(404,'V03_NOT_FOUND','此图层内找不到所选标记')
  return row
}

function writableMap(db: DatabaseSync, world: string, id: string, expected?: number) {
  const map = rowById(db, 'world_maps', world, id)
  scope(db, world, true, String(map.branch_id))
  writeable(map, expected)
}

export function registerMaps(api:FastifyInstance) {
  api.get(root, async request => {
    const { projectId }=baseParams.parse(request.params); const db=dbOf(request); const project=scope(db,projectId)
    const args=mapListQuery.parse(request.query)
    const branch=branchOf(db,projectId,args.branchId??project.branchId)
    return db.prepare('SELECT * FROM world_maps WHERE world_id=? AND branch_id=? AND (?=1 OR archived_at IS NULL) ORDER BY name,id')
      .all(projectId,branch.id,args.includeDeleted==='1'?1:0).map(presentationMap)
  })
  api.post(root, async (request,reply) => transaction(dbOf(request), () => {
    const {projectId}=baseParams.parse(request.params); const db=dbOf(request); const project=scope(db,projectId,true)
    const args=mapCreate.parse(request.body), branch=branchOf(db,projectId,args.branchId??project.branchId)
    scope(db,projectId,true,branch.id)
    const row=db.prepare(`INSERT INTO world_maps (id,world_id,branch_id,name,summary,width,height,version)
      VALUES (?,?,?,?,?,?,?,1) RETURNING *`).get(randomUUID(),projectId,branch.id,args.name,args.summary,args.width,args.height)!
    return reply.code(201).send(presentationMap(row))
  }))
  api.get(root+'/:mapId', async request => {
    const {projectId,mapId}=mapParams.parse(request.params); const db=dbOf(request); scope(db,projectId)
    const args=mapViewQuery.parse(request.query), map=rowById(db,'world_maps',projectId,mapId)
    const visible=(r:Row)=> (args.includeDeleted==='1'||r.archived_at===null) &&
      (args.tick===undefined||applicableAt(args.tick,r.from_tick,r.to_tick))
    const layers=db.prepare('SELECT id,world_id,map_id,name,sort_index,from_tick,to_tick,image_mime,version,archived_at FROM map_layers WHERE world_id=? AND map_id=? ORDER BY sort_index,id')
      .all(projectId,mapId).filter(visible)
    const markerGroups=new Map<string,ReturnType<typeof presentationMarker>[]>()
    for(const row of db.prepare('SELECT * FROM map_markers WHERE world_id=? AND map_id=? ORDER BY label,id').all(projectId,mapId).filter(visible)) {
      const key=String(row.layer_id), group=markerGroups.get(key)??[]
      group.push(presentationMarker(row)); markerGroups.set(key,group)
    }
    return {...presentationMap(map),layers:layers.map(r=>({...presentationLayer(r),markers:markerGroups.get(String(r.id))??[]}))}
  })
  api.patch(root+'/:mapId', async request => transaction(dbOf(request), () => {
    const {projectId,mapId}=mapParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    const {expectedVersion,...data}=mapInput.extend({expectedVersion:version}).parse(request.body)
    writableMap(db,projectId,mapId,expectedVersion)
    return presentationMap(patchRow(db,'world_maps',projectId,mapId,data))
  }))
  api.patch(root+'/:mapId/archive', async request => transaction(dbOf(request), () => {
    const {projectId,mapId}=mapParams.parse(request.params); const db=dbOf(request)
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return presentationMap(setArchived(db,'world_maps',projectId,mapId,archived,expectedVersion))
  }))
  api.post(root+'/:mapId/layers',{bodyLimit:3*1024*1024},async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId,mapId}=mapParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    writableMap(db,projectId,mapId)
    const args=layerInput.parse(request.body); validInterval(args.fromTick,args.toTick)
    if(args.image) mapAssetBytes(args.image.mime,args.image.base64)
    const row=db.prepare(`INSERT INTO map_layers (id,world_id,map_id,name,sort_index,from_tick,to_tick,image_mime,image_base64,version)
      VALUES (?,?,?,?,?,?,?,?,?,1) RETURNING *`).get(randomUUID(),projectId,mapId,args.name,args.sortIndex,args.fromTick,args.toTick,
      args.image?.mime??null,args.image?.base64??null)!
    return reply.code(201).send(presentationLayer(row))
  }))
  api.patch(root+'/:mapId/layers/:layerId',{bodyLimit:3*1024*1024},async request=>transaction(dbOf(request),()=>{
    const {projectId,mapId,layerId}=layerParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    writableMap(db,projectId,mapId)
    const args=layerInput.extend({expectedVersion:version}).parse(request.body)
    writeable(layerOf(db,projectId,mapId,layerId),args.expectedVersion)
    if(args.image) mapAssetBytes(args.image.mime,args.image.base64)
    return presentationLayer(patchRow(db,'map_layers',projectId,layerId,{name:args.name,sort_index:args.sortIndex,...windows(args),
      ...(args.image===undefined?{}:{image_mime:args.image?.mime??null,image_base64:args.image?.base64??null})}))
  }))
  api.patch(root+'/:mapId/layers/:layerId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,mapId,layerId}=layerParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    writableMap(db,projectId,mapId); layerOf(db,projectId,mapId,layerId)
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return presentationLayer(setArchived(db,'map_layers',projectId,layerId,archived,expectedVersion))
  }))
  api.get(root+'/:mapId/layers/:layerId/image',async (request,reply)=>{
    const {projectId,mapId,layerId}=layerParams.parse(request.params); const db=dbOf(request); scope(db,projectId)
    const row=layerOf(db,projectId,mapId,layerId)
    if(!row.image_mime||!row.image_base64) fail(404,'MAP_IMAGE_NOT_FOUND','该图层没有本地图像')
    const mime=String(row.image_mime) as Image['mime']
    return reply.type(mime).send(mapAssetBytes(mime,String(row.image_base64)))
  })
  api.post(root+'/:mapId/layers/:layerId/markers',async (request,reply)=>transaction(dbOf(request),()=>{
    const {projectId,mapId,layerId}=layerParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    writableMap(db,projectId,mapId); writeable(layerOf(db,projectId,mapId,layerId))
    const args=markerInput.parse(request.body); validInterval(args.fromTick,args.toTick)
    if(args.entityId) requireEntity(db,projectId,args.entityId)
    const row=db.prepare(`INSERT INTO map_markers (id,world_id,map_id,layer_id,entity_id,label,note,x,y,from_tick,to_tick,version)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,1) RETURNING *`).get(randomUUID(),projectId,mapId,layerId,args.entityId,args.label,
      args.note,args.x,args.y,args.fromTick,args.toTick)!
    return reply.code(201).send(presentationMarker(row))
  }))
  api.patch(root+'/:mapId/layers/:layerId/markers/:markerId',async request=>transaction(dbOf(request),()=>{
    const {projectId,mapId,layerId,markerId}=markerParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    writableMap(db,projectId,mapId); writeable(layerOf(db,projectId,mapId,layerId))
    const args=markerInput.extend({expectedVersion:version}).parse(request.body)
    writeable(markerOf(db,projectId,mapId,layerId,markerId),args.expectedVersion)
    if(args.entityId) requireEntity(db,projectId,args.entityId)
    return presentationMarker(patchRow(db,'map_markers',projectId,markerId,
      {entity_id:args.entityId,label:args.label,note:args.note,x:args.x,y:args.y,...windows(args)}))
  }))
  api.patch(root+'/:mapId/layers/:layerId/markers/:markerId/archive',async request=>transaction(dbOf(request),()=>{
    const {projectId,mapId,layerId,markerId}=markerParams.parse(request.params); const db=dbOf(request); scope(db,projectId,true)
    writableMap(db,projectId,mapId); writeable(layerOf(db,projectId,mapId,layerId)); markerOf(db,projectId,mapId,layerId,markerId)
    const {expectedVersion,archived}=archiveBody.parse(request.body)
    return presentationMarker(setArchived(db,'map_markers',projectId,markerId,archived,expectedVersion))
  }))
}
