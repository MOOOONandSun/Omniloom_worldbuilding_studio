import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { EventDetail } from '../src/shared/events.js'
import type { EffectBatch, EffectPreview, SnapshotStatement, Timeline } from '../src/shared/history.js'
import type { EntityState } from '../src/shared/time.js'
import type { Applied, Bundle, Imported } from './backend-fixture.js'
import { backend, ctx, text, unlimited } from './backend-fixture.js'

type Versioned = { id: string; version: number }
type Fork = { id: string; createdRevision: number; inherited: { facts:number; relations:number } }
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nRIAAAAASUVORK5CYII='
const stateValue=(state:EntityState)=>state.facts[0]?.value
const characterInput={ claim:'城门已经关闭', attitude:'believes', learnedTick:5 }

it('固定分叉复制历史基线，父子修改与事件效果隔离，基线以前和跨项目读取被拒绝', async()=>{
  const api=await backend(true),p=await api.project()
  const root=p.root+'/v03',main=p.row.mainBranchId
  const original=await p.add('守门人',null,0,50)
  const relation=await api.write<Applied>(p.time+'/relations',{typeId:p.relation.id,targetId:p.b.id,from:unlimited,to:unlimited,...ctx(original.revision)})
  const future=await p.add('未来获得的官职',relation.revision,50,90)
  const universe=await api.write<Versioned>(root+'/universes',{name:'样例宇宙'})
  const realm=await api.write<Versioned>(root+'/realms',{name:'内部世界',universeId:universe.id})
  const fork=await api.write<Fork>(root+'/branches',{
    name:'失位世界线',parentId:main,forkTick:20,basisRevision:future.revision,universeId:universe.id,realmId:realm.id,
  })
  expect(fork.inherited).toEqual({facts:1,relations:1})
  const f=root+'/branches/'+fork.id
  const childState=f+'/entities/'+p.a.id+'/state'
  const checkpoint=await api.write<{id:string}>(root+'/snapshots',{name:'分叉当时',branchId:fork.id,tick:25})
  expect((await api.call(childState+'?tick=25&revision='+future.revision)).json().code).toBe('BRANCH_NOT_YET_CREATED')
  expect((await api.read<EntityState>(childState+'?tick=60')).facts).toEqual([])
  const parentEdit=await api.write<Applied>(p.time+'/facts',{
    operation:'correct',factId:original.factIds[0],value:text('主线馆长'),...ctx(fork.createdRevision),
  })
  const child=await api.read<EntityState>(childState+'?tick=25')
  expect(stateValue(child)).toEqual(text('守门人'))
  const childEvent=await api.write<EventDetail>(f+'/events',{title:'出任领队',startTick:25,endTick:null,
    participantIds:[p.a.id],description:'',source:'',locationId:null,canonStatus:'canon'})
  expect((await api.call(p.root+'/events/'+childEvent.id)).statusCode).toBe(404)
  const effectUrl=f+'/events/'+childEvent.id+'/effects'
  const input={batchId:randomUUID(),expectedVersion:1,expectedRevision:parentEdit.revision,actions:[
    {action:'replaceFact',entityId:p.a.id,factId:child.facts[0]!.id,value:text('支线领队')},
  ]}
  const plan=await api.write<EffectPreview>(effectUrl+'/preview',input,200)
  const applied=await api.write<EffectBatch>(effectUrl,{...input,token:plan.token})
  expect((await api.call(p.root+'/events/'+childEvent.id+'/effects',{...input,token:plan.token})).statusCode).toBe(404)
  expect(stateValue(await api.read<EntityState>(childState+'?tick=25'))).toEqual(text('支线领队'))
  expect(stateValue(await api.read<EntityState>(p.time+'?tick=25'))).toEqual(text('主线馆长'))
  expect((await api.read<Timeline>(f+'/timeline')).events.map(row=>row.id)).toEqual([childEvent.id])
  expect((await api.read<Timeline>(p.root+'/timeline')).events).toEqual([])
  const diff=await api.write<{removed:SnapshotStatement[];added:SnapshotStatement[]}>(root+'/branches/compare',{
    from:{branchId:main,tick:25},to:{branchId:fork.id,tick:25},
  },200)
  expect(diff.removed).toMatchObject([{value:text('主线馆长')}])
  expect(diff.added).toMatchObject([{value:text('支线领队')}])
  const before=await api.read<{statements:SnapshotStatement[]}>(root+'/snapshots/'+checkpoint.id)
  expect(before.statements).toContainEqual(expect.objectContaining({value:text('守门人')}))
  const other=await api.project('另一个创作项目')
  const foreign=await api.call(other.root+'/v03/branches/'+fork.id+'/entities/'+other.a.id+'/state?tick=25')
  expect(foreign.statusCode).toBe(404)
  const revUrl=effectUrl+'/'+applied.id+'/reversal'
  const reversal=await api.read<{token:string;latestRevision:number}>(revUrl)
  await api.write(revUrl,{token:reversal.token,expectedRevision:reversal.latestRevision},200)
  await api.restart()
  expect(stateValue(await api.read<EntityState>(childState+'?tick=25'))).toEqual(text('守门人'))
  expect(stateValue(await api.read<EntityState>(p.time+'?tick=25'))).toEqual(text('主线馆长'))
  expect(await api.read(root+'/snapshots/'+checkpoint.id)).toEqual(expect.objectContaining({statements:before.statements}))
})

it('历史地图按图层和标注各自区间筛选，端点不含、只接受本地安全图像',async()=>{
  const api=await backend(),p=await api.project()
  const base=p.root+'/v03/maps'
  const map=await api.write<Versioned>(base,{name:'旧城图',width:1200,height:800})
  const layers=base+'/'+map.id+'/layers'
  const layer=await api.write<Versioned>(layers,{name:'城墙',fromTick:0,toTick:10,image:{mime:'image/png',base64:png}})
  const markers=layers+'/'+layer.id+'/markers'
  const mark=await api.write<Versioned>(markers,{label:'北门',entityId:p.a.id,x:.4,y:.7,fromTick:5,toTick:8})
  const get=(t:number)=>api.read<{layers:{id:string;markers:{id:string}[]}[]}>(base+'/'+map.id+'?tick='+t)
  expect((await get(4)).layers[0]?.markers).toEqual([])
  expect((await get(5)).layers[0]?.markers[0]?.id).toBe(mark.id)
  expect((await get(8)).layers[0]?.markers).toEqual([])
  expect((await get(10)).layers).toEqual([])
  const stored=await api.call(layers+'/'+layer.id+'/image')
  expect(stored.statusCode).toBe(200)
  expect(stored.headers['content-type']).toBe('image/png')
  expect(stored.rawPayload).toEqual(Buffer.from(png,'base64'))
  expect((await api.call(layers,{name:'错误格式',image:{mime:'image/jpeg',base64:png}})).json().code).toBe('INVALID_MAP_IMAGE')
  expect((await api.call(markers,{label:'越出地图',x:1.1,y:0})).statusCode).toBe(400)
  await api.write(markers+'/'+mark.id,{label:'新名',x:.4,y:.7,expectedVersion:1},200,'PATCH')
  expect((await api.call(markers+'/'+mark.id,{label:'旧请求',x:.4,y:.7,expectedVersion:1},'PATCH')).json().code).toBe('V03_CHANGED')
})

it('认知的传播、待定时间与观点变化独立于事实，来源不能越线',async()=>{
  const api=await backend(),p=await api.project()
  const truth=await p.add('事实：城门开放',null)
  const root=p.root+'/v03',url=root+'/knowledge',main=p.row.mainBranchId
  const a=await api.write<Versioned>(url,{...characterInput,holderId:p.a.id,basisFactId:truth.factIds[0]})
  const b=await api.write<Versioned>(url,{claim:'据说城门关闭了',attitude:'doubts',holderId:p.b.id,receivedFromId:a.id,learnedTick:8})
  const pending=await api.write<Versioned>(url,{claim:'传言',attitude:'unknown',holderId:p.b.id})
  const moved=await api.write<{previous:{endedTick:number};next:Versioned}>(url+'/'+a.id+'/transition',{
    expectedVersion:1,at:15,claim:'重新调查后否认传言',attitude:'rejects',
  })
  expect(moved.previous.endedTick).toBe(15)
  const view=(t:number)=>api.read<{records:{id:string;receivedFromId:string|null}[];timePending:{id:string}[]}>(url+'?tick='+t)
  expect((await view(14)).records.map(item=>item.id)).toEqual([a.id,b.id])
  expect((await view(15)).records.map(item=>item.id)).toEqual([b.id,moved.next.id])
  expect((await view(15)).timePending.map(item=>item.id)).toEqual([pending.id])
  expect(stateValue(await api.read<EntityState>(p.time+'?tick=15'))).toEqual(text('事实：城门开放'))
  const f=await api.write<Fork>(root+'/branches',{name:'另一个分支',parentId:main,forkTick:10})
  expect((await api.call(url,{...characterInput,holderId:p.b.id,branchId:f.id,receivedFromId:a.id})).json().code)
    .toBe('KNOWLEDGE_OUTSIDE_BRANCH')
  expect((await api.call(url,{...characterInput,holderId:p.b.id,branchId:f.id,basisFactId:truth.factIds[0]})).json().code)
    .toBe('FACT_OUTSIDE_BRANCH')
})

it('卷章场景保存、叙事顺序与世界时间分离；作品能导出且场景不能串联其他作品',async()=>{
  const api=await backend(true),p=await api.project()
  const root=p.root+'/v03',main=p.row.mainBranchId
  const n=await api.write<Versioned>(root+'/novels',{title:'样例长篇'})
  const book=root+'/novels/'+n.id, outline=book+'/outline'
  const v=await api.write<Versioned>(outline+'/volumes',{title:'卷一'})
  const c=await api.write<Versioned>(outline+'/chapters',{title:'章一',parentId:v.id})
  const e=await p.event(100)
  const first=await api.write<Versioned>(outline+'/scenes',{title:'先写后事',parentId:c.id,branchId:main,worldTick:100,
    eventId:e.id,body:'开篇正文',entityIds:[p.a.id]})
  const second=await api.write<Versioned>(outline+'/scenes',{title:'其后闪回',parentId:c.id,branchId:main,worldTick:5,
    position:5,body:'闪回正文',entityIds:[p.b.id]})
  const outlineShape=await api.read<{volumes:{chapters:{scenes:{id:string;body?:string}[]}[]}[]}>(book)
  const scenes=outlineShape.volumes[0]!.chapters[0]!.scenes
  expect(scenes.map(r=>r.id)).toEqual([first.id,second.id])
  expect(scenes[0]?.body).toBeUndefined()
  const markdown=await api.call(book+'/export?format=markdown')
  expect(markdown.statusCode).toBe(200)
  expect(markdown.body.indexOf('开篇正文')).toBeLessThan(markdown.body.indexOf('闪回正文'))
  const json=await api.read<{volumes:{chapters:{scenes:{body:string;entityIds:string[]}[]}[]}[]}>(book+'/export?format=json')
  expect(json.volumes[0]?.chapters[0]?.scenes[1]).toMatchObject({body:'闪回正文',entityIds:[p.b.id]})
  const arc=await api.write<Versioned>(root+'/story-threads',{title:'走出恐惧',kind:'characterArc',characterId:p.a.id,novelId:n.id})
  const path=root+'/story-threads/'+arc.id
  const node1=await api.write<Versioned>(path+'/nodes',{title:'揭晓',phase:'payoff',sceneId:first.id,worldTick:100})
  const node2=await api.write<Versioned>(path+'/nodes',{title:'伏笔',phase:'plant',sceneId:second.id,worldTick:5,narrativeOrder:10})
  const nodes=(order:string)=>api.read<{nodes:{id:string}[]}>(path+'?order='+order)
  expect((await nodes('narrative')).nodes.map(node=>node.id)).toEqual([node1.id,node2.id])
  expect((await nodes('world')).nodes.map(node=>node.id)).toEqual([node2.id,node1.id])
  const other=await api.write<Versioned>(root+'/novels',{title:'另一本书'})
  expect((await api.call(root+'/novels/'+other.id+'/outline/scenes',{title:'错误章节',parentId:c.id})).json().code).toBe('OUTLINE_ITEM_NOT_FOUND')
  const advanced=await api.write<Versioned>(outline+'/scenes/'+first.id,{title:'重写',parentId:c.id,body:'已保存新文本',expectedVersion:1},200,'PATCH')
  expect(advanced.version).toBe(2)
  expect((await api.call(outline+'/scenes/'+first.id,{title:'旧表单',parentId:c.id,expectedVersion:1},'PATCH')).json().code).toBe('V03_CHANGED')
  await api.restart()
  expect(await api.read(outline+'/scenes/'+first.id)).toMatchObject({title:'重写',body:'已保存新文本'})
})

it('当前 schema 导出、复制、整库备份与恢复保留 V0.3 外键及图像',async()=>{
  const api=await backend(true),p=await api.project()
  const base=p.root+'/v03'
  const fact=await p.add('母世界设定',null)
  const fork=await api.write<Fork>(base+'/branches',{name:'远方世界线',parentId:p.row.mainBranchId,forkTick:20})
  const child=await api.read<EntityState>(base+'/branches/'+fork.id+'/entities/'+p.a.id+'/state?tick=20')
  const event=await api.write<EventDetail>(base+'/branches/'+fork.id+'/events',{title:'支线事件',startTick:20,endTick:null,
    participantIds:[p.a.id],description:'',source:'',locationId:null,canonStatus:'canon'})
  const map=await api.write<Versioned>(base+'/maps',{name:'支线地图',branchId:fork.id,width:650,height:360})
  const layer=await api.write<Versioned>(base+'/maps/'+map.id+'/layers',{name:'参考图像',image:{mime:'image/png',base64:png}})
  await api.write(base+'/maps/'+map.id+'/layers/'+layer.id+'/markers',{label:'地标',entityId:p.b.id,x:.3,y:.7})
  await api.write(base+'/knowledge',{...characterInput,branchId:fork.id,holderId:p.b.id,sourceEventId:event.id,basisFactId:child.facts[0]?.id})
  await api.write(base+'/snapshots',{name:'记录点',branchId:fork.id,tick:20})
  const novel=await api.write<Versioned>(base+'/novels',{title:'支线故事'})
  const outline=base+'/novels/'+novel.id+'/outline'
  const vol=await api.write<Versioned>(outline+'/volumes',{title:'起始卷'})
  const chapter=await api.write<Versioned>(outline+'/chapters',{title:'第一章',parentId:vol.id})
  const scene=await api.write<Versioned>(outline+'/scenes',{title:'事发场景',parentId:chapter.id,branchId:fork.id,eventId:event.id,
    worldTick:20,body:'支线[[资料:'+p.a.id+'/'+p.field.id+']]',entityIds:[p.a.id]})
  const plot=await api.write<Versioned>(base+'/story-threads',{title:'线索',novelId:novel.id,kind:'foreshadowing'})
  await api.write(base+'/story-threads/'+plot.id+'/nodes',{title:'先埋线',phase:'plant',worldTick:10,sceneId:scene.id})
  const exported=await api.read<Bundle>(p.root+'/export')
  expect(exported.schemaVersion).toBe(10)
  const clone=await api.write<Imported>('/projects/import',exported)
  const copy=await api.read<Bundle>('/projects/'+clone.projectId+'/export')
  for(const name of ['worldline_forks','historical_snapshots','map_layers','map_markers','knowledge_records','novel_scenes','story_thread_nodes']) {
    expect(copy.data[name]).toHaveLength(1)
  }
  expect(copy.data.knowledge_records![0]?.source_event_id).toBe(copy.data.events![0]?.id)
  expect(copy.data.knowledge_records![0]?.basis_fact_id).not.toBe(fact.factIds[0])
  expect(copy.data.novel_scenes![0]?.event_id).toBe(copy.data.events![0]?.id)
  expect(copy.data.story_thread_nodes![0]?.scene_id).toBe(copy.data.novel_scenes![0]?.id)
  expect(copy.data.map_layers![0]?.image_base64).toBe(png)
  expect(copy.data.map_markers![0]?.map_id).toBe(copy.data.world_maps![0]?.id)
  expect(copy.data.novel_chapters![0]?.novel_id).toBe(copy.data.novels![0]?.id)
  expect(copy.data.novel_scenes![0]?.novel_id).toBe(copy.data.novels![0]?.id)
  const old=await api.write<{id:string}>('/backups',{})
  await api.write(base+'/maps/'+map.id+'/archive',{expectedVersion:1,archived:true},200,'PATCH')
  const prev=await api.read<{token:string}>('/backups/'+old.id+'/preview')
  await api.write('/backups/'+old.id+'/restore',{confirm:'恢复整库',token:prev.token},200)
  await api.restart()
  const restored=await api.read<Bundle>('/projects/'+clone.projectId+'/export')
  expect(restored.data).toEqual(copy.data)
  expect((await api.read<{archivedAt:null}>(base+'/maps/'+map.id)).archivedAt).toBeNull()
})
