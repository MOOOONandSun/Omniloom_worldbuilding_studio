import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { referenceSchema, verify, projectTables, fingerprint } from '../src/server/recovery/store.js'
import { backend } from './backend-fixture.js'

type API = Awaited<ReturnType<typeof backend>>
type Plan = { token: string; attachmentBytes: number; mapImageBytes: number
  counts: Record<string, { total: number; blocked: number; eligible: number; cascade: number }>
  items: { id: string; eligible: boolean; counts: Record<string, number> }[] }
type Result = { purged: Record<string, number>; skipped: Plan['items'] }
type Saved = { id: string; version: number }
const file = { filename: '附件.txt', mime: 'text/plain', contentBase64: 'YWJj' }
const archive = (api: API, url: string, version?: number) =>
  api.write(url + '/archive', { archived: true, ...(version && /\/v0[35]\//.test(url) ? { expectedVersion: version } : {}) }, 200, 'PATCH')

function bin(api: API, root: string) {
  const trash = root + '/trash'
  const preview = (kind: string, id: string) => api.write<Plan>(trash + '/preview', { kind, id }, 200)
  return {
    read: () => api.read<Plan>(trash),
    blocked: (kind: string, id: string, expected = 409) => api.write(trash + '/preview', { kind, id }, expected),
    purge: async (kind: string, id: string) => api.write<Result>(trash + '/purge',
      { kind, id, token: (await preview(kind, id)).token, confirm: '彻底删除' }, 200),
    empty: (plan: Plan, expected = 200) => api.write<Result>(trash + '/empty',
      { token: plan.token, confirm: '清空回收站' }, expected),
  }
}

it('附件只清理已删除版本，按归属与用途过滤，拒绝过期预览和跨项目请求', async () => {
  const api = await backend(), p = await api.project(), other = await api.project('另一库内项目')
  const path = p.root + '/v05/attachments'
  const create = (ownerId?: string) => api.write<Saved>(path, { ...file, ...(ownerId ? { ownerType: 'entity', ownerId } : {}) })
  const a = await create(p.a.id), b = await create(p.b.id), c = await create()
  const remove = (id: string, version: number) => api.call(path + '/' + id + '?expectedVersion=' + version, undefined, 'DELETE')
  expect((await remove(a.id, 1)).statusCode).toBe(409)
  expect(() => api.db.prepare('DELETE FROM attachments WHERE id=?').run(a.id)).toThrow()
  for (const item of [a,b,c]) await archive(api, path + '/' + item.id, 1)
  expect((await remove(a.id, 1)).json().code).toBe('ATTACHMENT_CHANGED')
  expect((await api.call(other.root + '/v05/attachments/' + a.id + '?expectedVersion=2', undefined, 'DELETE')).statusCode).toBe(404)
  const filter = { ownerType: 'entity', ownerId: p.a.id, role: 'attachment' }
  const plan = await api.write<Plan>(path + '/trash/preview', filter, 200)
  expect(plan).toMatchObject({ count: 1, releasedBytes: 3 })
  const clean = { ...filter, token: plan.token, confirm: '清空附件回收站' }
  expect(await api.write(path + '/trash/empty', { ...clean, ownerId: p.b.id }, 409)).toMatchObject({ code: 'PURGE_STALE' })
  expect(await api.write(path + '/trash/empty', clean, 200)).toEqual({ purged: 1, releasedBytes: 3 })
  expect((await remove(b.id, 2)).json()).toEqual({ id: b.id, purged: 1, releasedBytes: 3 })
  const trash = bin(api, p.root)
  expect((await trash.read()).attachmentBytes).toBe(3)
  expect((await trash.purge('attachment', c.id)).purged).toEqual({ attachment: 1 })
})

it('保留历史、正文动态引用及被其他内容引用的资料，批量清除其余内容', async () => {
  const api = await backend(), p = await api.project(), trash = bin(api, p.root)
  const fact = await p.add('正式身份', null)
  const unused = await p.createEntity('误建')
  const ref = await p.doc('[[资料:' + p.b.id + ']]', [])
  const event = await p.event(8)
  expect(await trash.blocked('entity', p.b.id)).toMatchObject({ code: 'NOT_ARCHIVED' })
  for (const row of [unused,p.a,p.b]) await archive(api,p.root + '/entities/' + row.id)
  expect(await trash.blocked('entity',p.a.id)).toMatchObject({ counts: { facts: 1, event_participants: 1 } })
  expect(await trash.blocked('entity',p.b.id)).toMatchObject({ counts: { documentReferences: 1 } })
  const plan = await trash.read()
  expect(plan.counts.entity).toMatchObject({ total: 3, eligible: 1, blocked: 2 })
  await archive(api,p.root + '/events/' + event.id,1)
  expect(await trash.empty(plan,409)).toMatchObject({ code: 'PURGE_STALE' })
  const result = await trash.empty(await trash.read())
  expect(result.purged).toEqual({ entity: 1, event: 1 })
  expect(result.skipped).toHaveLength(2)
  expect(api.db.prepare('SELECT id FROM facts').all()).toEqual([{ id: fact.factIds[0] }])
  await archive(api,p.root + '/documents/' + ref.id,1)
  expect((await trash.empty(await trash.read())).purged).toEqual({ document: 1, entity: 1 })
  expect(api.db.prepare('SELECT * FROM document_tags').all()).toEqual([])
  verify(api.db,referenceSchema().shape)
})

it('文档与附件分别确认，单件清理不能删除未选中的关联附件', async () => {
  const api = await backend(), p = await api.project(), trash = bin(api,p.root)
  const doc = await p.doc('正文')
  const path = p.root + '/v05/attachments'
  const a = await api.write<Saved>(path,{ ...file, ownerType: 'document', ownerId: doc.id })
  await archive(api,path + '/' + a.id,1)
  await archive(api,p.root + '/documents/' + doc.id,1)
  expect(await trash.blocked('document',doc.id)).toMatchObject({ counts: { attachments: 1 } })
  const other = await api.project('另一个世界')
  await bin(api,other.root).blocked('document',doc.id,404)
  expect((await trash.empty(await trash.read())).purged).toEqual({ attachment: 1, document: 1 })
  expect(api.db.prepare('SELECT * FROM document_links').all()).toEqual([])
})

it('认知传播保留引用链，所有相关项均选中后可一次清理', async () => {
  const api = await backend(), p = await api.project(), trash = bin(api,p.root)
  const path = p.root + '/v03/knowledge'
  const make = (receivedFromId?: string) => api.write<Saved>(path,
    { holderId: p.a.id, claim: '传言', attitude: 'believes', receivedFromId })
  const a = await make(), b = await make(a.id), c = await make(b.id)
  for (const record of [a,b]) await archive(api,path + '/' + record.id,1)
  expect(await trash.blocked('knowledge',b.id)).toMatchObject({ counts: { knowledge_records: 1 } })
  expect((await trash.read()).counts.knowledge?.blocked).toBe(2)
  await archive(api,path + '/' + c.id,1)
  expect((await trash.empty(await trash.read())).purged).toEqual({ knowledge: 3 })
})

async function hierarchy(api: API, p: Awaited<ReturnType<API['project']>>) {
  const root = p.root + '/v03'
  const made: Record<string, string> = {}
  async function add(kind: string, parent: string, input: object) {
    const { id } = await api.write<Saved>(parent, input)
    made[kind] = id
    return parent + '/' + id
  }
  const map = await add('map',root + '/maps',{ name: '地图', width: 600, height: 400 })
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nRIAAAAASUVORK5CYII='
  const layer = await add('layer',map + '/layers',{ name:'地图层', image:{ mime:'image/png', base64:png } })
  await add('marker',layer + '/markers',{ label:'城', x:0.1, y:0.5, entityId:p.a.id })
  const novel = await add('novel',root + '/novels',{ title:'小说' })
  await add('volume',novel + '/outline/volumes',{ title:'卷' })
  await add('chapter',novel + '/outline/chapters',{ title:'章', parentId:made.volume })
  await add('scene',novel + '/outline/scenes',{ title:'场景', parentId:made.chapter, entityIds:[p.a.id] })
  const thread = await add('thread',root + '/story-threads',{ kind:'storyline', title:'线', novelId:made.novel })
  await add('node',thread + '/nodes',{ title:'节点', sceneId:made.scene, phase:'beat' })
  return { made, png, map, novel, thread }
}

it('父级级联预览包括在用子层、标记、卷章和节点，其他创作线的引用会保留整棵在用子树', async () => {
  const api = await backend(), p = await api.project(), trash = bin(api,p.root)
  const { made, map, novel, thread, png } = await hierarchy(api,p)
  await archive(api,map,1)
  await archive(api,novel,1)
  const first = await trash.read()
  expect(first.counts.novel?.blocked).toBe(1)
  expect(first.counts.layer?.cascade).toBe(1)
  expect(first.mapImageBytes).toBe(Buffer.from(png,'base64').length)
  expect((await trash.empty(first)).purged).toEqual({ map:1, layer:1, marker:1 })
  expect(api.db.prepare('SELECT id FROM novel_scenes').get()?.id).toBe(made.scene)
  await archive(api,thread,1)
  expect((await trash.empty(await trash.read())).purged).toEqual({ novel:1,volume:1,chapter:1,scene:1,thread:1,node:1 })
  expect(api.db.prepare('SELECT * FROM novel_scene_entities').get()).toBeUndefined()
  verify(api.db,referenceSchema().shape)
})

it('逐项清理各层级，不接受在用对象、其他目标或批量令牌', async () => {
  const api = await backend(), p = await api.project(), trash = bin(api,p.root)
  const { made, map, novel, thread } = await hierarchy(api,p)
  const layer = map + '/layers/' + made.layer
  const doc = await p.doc('正文')
  const event = await p.event(30)
  const knowledge = await api.write<Saved>(p.root + '/v03/knowledge',{ holderId:p.b.id, claim:'观点', attitude:'unknown' })
  const paths = {
    marker: layer + '/markers/' + made.marker, layer, map, node:thread + '/nodes/' + made.node, thread,
    scene:novel + '/outline/scenes/' + made.scene, chapter:novel + '/outline/chapters/' + made.chapter,
    volume:novel + '/outline/volumes/' + made.volume, novel, knowledge:p.root + '/v03/knowledge/' + knowledge.id,
    document:p.root + '/documents/' + doc.id, event:p.root + '/events/' + event.id, entity:p.root + '/entities/' + p.a.id,
  }
  for (const [kind,path] of Object.entries(paths)) {
    const id = path.split('/').at(-1)!
    expect(await trash.blocked(kind,id)).toMatchObject({ code:'NOT_ARCHIVED' })
    await archive(api,path,kind === 'entity' ? undefined : 1)
    const all = await trash.read()
    expect(await api.write(p.root + '/trash/purge',{ kind,id,token:all.token,confirm:'彻底删除' },409))
      .toMatchObject({ code:'PURGE_STALE' })
    expect((await trash.purge(kind,id)).purged).toEqual({ [kind]:1 })
  }
  verify(api.db,referenceSchema().shape)
})

it('组件改名、并发、字段和资料依赖、空定义删除', async () => {
  const api = await backend(), p = await api.project()
  const make = (name:string) => api.write<Saved>(p.root + '/components',{ name })
  const a = await make('基础'), b = await make('其他')
  const path = p.root + '/definitions/component/'
  const edit = (expectedName:string,name:string,status:number) => api.write(path + a.id,{ name,expectedName },status,'PATCH')
  await edit('基础','描述',200)
  await edit('基础','旧稿',409)
  await edit('描述','其他',409)
  await api.write(p.root + '/fields',{ key:'成分', owner:{kind:'component',id:a.id}, valueKind:'text',
    cardinality:'single', temporalMode:'dynamic' })
  api.db.prepare('INSERT INTO entity_components VALUES (?,?,?)').run(p.row.id,p.a.id,a.id)
  expect(await api.read(path + a.id + '/dependencies')).toMatchObject({ counts:{ entities:1, fields:1 },canDelete:false })
  expect((await api.call(path + a.id,undefined,'DELETE')).json()).toMatchObject({ code:'DEFINITION_IN_USE',counts:{ entities:1 } })
  expect((await api.call(path + b.id,undefined,'DELETE')).statusCode).toBe(200)
})

it('整世界清理逐表隔离，令牌绑定范围和内容，失败回滚触发器，可备份恢复', async () => {
  const api = await backend(true), a = await api.project('删除'), b = await api.project('保留')
  const single = { projectId: a.row.id }
  const preview = (scope:object) => api.write<{ token:string;confirm:string }>('/projects/trash/preview',scope,200)
  const purge = (scope:object,status=200) => api.write<{purged:{id:string}[]}>('/projects/trash/purge',scope,status)
  await api.write('/projects/trash/preview',single,409)
  await api.write('/projects/trash/preview',{projectId:randomUUID()},404)
  for (const p of [a,b]) {
    await p.add('初稿',null)
    await p.event(10)
    await hierarchy(api,p)
    await p.doc('动态 [[资料:' + p.a.id + ']]')
    await api.write(p.root + '/v05/attachments',file)
  }
  const original = fingerprint(api.db,b.row.id)
  await archive(api,a.root)
  const first = await preview(single)
  const body = { ...single,token:first.token,confirm:first.confirm }
  await purge({token:first.token,confirm:'清空世界观回收站'},409)
  await purge({...body,confirm:'清空世界观回收站'},409)
  api.db.prepare("UPDATE worlds SET summary='变化' WHERE id=?").run(a.row.id)
  await purge(body,409)
  const fresh = await preview(single)
  const backup = await api.write<Saved>('/backups',{})
  const schema = referenceSchema()
  api.db.exec("CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON main.worlds BEGIN SELECT RAISE(ABORT,'stop'); END")
  const input = { ...single, token:fresh.token, confirm:fresh.confirm }
  await purge(input,500)
  api.db.exec('DROP TRIGGER temp.fail_cleanup')
  verify(api.db,schema.shape)
  expect(api.db.prepare('SELECT COUNT(*) AS n FROM facts').get()?.n).toBe(2)
  expect((await purge(input)).purged).toMatchObject([{ id:a.row.id }])
  for (const table of projectTables) {
    const col = table === 'worlds' ? 'id' : 'world_id'
    expect(api.db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + col + '=?').get(a.row.id),table).toBeUndefined()
  }
  expect(fingerprint(api.db,b.row.id)).toBe(original)
  expect(() => api.db.exec('DELETE FROM facts')).toThrow()
  verify(api.db,schema.shape)
  await api.write('/backups',{})
  const restore = '/backups/' + backup.id
  const plan = await api.read<Plan>(restore + '/preview')
  await api.write(restore + '/restore',{ token:plan.token, confirm:'恢复整库' },200)
  await purge(input,409)
  const extra = await api.project('也删除')
  await archive(api,extra.root)
  const all = await preview({})
  expect((await purge({token:all.token,confirm:all.confirm})).purged).toHaveLength(2)
  await api.restart()
  expect(fingerprint(api.db,b.row.id)).toBe(original)
  verify(api.db,schema.shape)
})

it('事件效果、已移除的事实和纪元锚点受保护，误建事件的因果边与诊断来源一起清理', async () => {
  const api = await backend(), p = await api.project(), trash = bin(api,p.root)
  const anchor = await p.event(10), applied = await p.event(11), draft = await p.event(12)
  api.db.prepare('UPDATE calendar_eras SET anchor_event_id=? WHERE world_id=?').run(anchor.id,p.row.id)
  const path = p.root + '/events/' + applied.id + '/effects'
  const input = { batchId: randomUUID(), expectedVersion:1, expectedRevision:null,
    actions:[{ action:'addFact', entityId:p.a.id, fieldId:p.field.id, value:{kind:'text',value:'守卫'} }] }
  const plan = await api.write<Plan>(path + '/preview', input, 200)
  await api.write(path, { ...input, token:plan.token })
  const fact = api.db.prepare('SELECT id FROM facts').get()!
  await api.write(p.time + '/facts',{ operation:'retire',factId:fact.id,expectedRevision:1 })
  const edge = await api.write<Saved>(p.root + '/timeline/causes',{ causeId:anchor.id,effectId:draft.id,note:'关联' })
  api.db.prepare("INSERT INTO diagnostic_origins (world_id,kind,record_id,origin_id) VALUES (?,'cause',?,?)")
    .run(p.row.id,edge.id,randomUUID())
  for (const event of [anchor,applied,draft]) await archive(api,p.root + '/events/' + event.id)
  await archive(api,p.root + '/entities/' + p.a.id)
  expect(await trash.blocked('event',anchor.id)).toMatchObject({counts:{calendar_eras:1}})
  expect(await trash.blocked('event',applied.id)).toMatchObject({counts:{event_effect_batches:1}})
  expect(await trash.blocked('entity',p.a.id)).toMatchObject({counts:{facts:1}})
  expect((await trash.empty(await trash.read())).purged).toEqual({event:1})
  expect(api.db.prepare('SELECT * FROM diagnostic_origins').all()).toEqual([])
  expect(api.db.prepare('SELECT * FROM event_causality').all()).toEqual([])
  expect(api.db.prepare('SELECT retired_rev FROM facts').get()?.retired_rev).toBe(2)
  verify(api.db,referenceSchema().shape)
})

it('活跃附件阻止文档清理，归档世界线保护下属地图，回收站演练不改变保存内容',async()=>{
  const api = await backend(), p = await api.project(), trash = bin(api,p.root)
  const doc = await p.doc('有附件')
  await api.write(p.root+'/v05/attachments',{...file,ownerType:'document',ownerId:doc.id})
  await archive(api,p.root+'/documents/'+doc.id)
  const fork = await api.write<Saved>(p.root+'/v03/branches',{name:'支线',parentId:p.row.mainBranchId,forkTick:1})
  const maps=p.root+'/v03/maps'
  const map=await api.write<Saved>(maps,{name:'区域',branchId:fork.id,width:20,height:20})
  const layerPath=maps+'/'+map.id+'/layers'
  const layer=await api.write<Saved>(layerPath,{name:'图层'})
  await archive(api,layerPath+'/'+layer.id,1)
  await archive(api,p.root+'/v03/branches/'+fork.id,1)
  const before=fingerprint(api.db)
  expect(await trash.blocked('document',doc.id)).toMatchObject({counts:{attachments:1}})
  expect(await trash.blocked('layer',layer.id)).toMatchObject({counts:{archivedBranch:1}})
  expect((await trash.empty(await trash.read())).purged).toEqual({})
  expect(fingerprint(api.db)).toBe(before)
})
