import { mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { EventSummary } from '../src/shared/events.js'
import type { Trace } from '../src/shared/simulation.js'
import type { EntityState } from '../src/shared/time.js'
import { legacyColumns, backend, ctx, known } from './backend-fixture.js'
import type { Applied, Bundle, Imported } from './backend-fixture.js'
import { createProject, openStorage } from '../src/server/storage/index.js'

type API=Awaited<ReturnType<typeof backend>>
type P=Awaited<ReturnType<API['project']>>
type Exp={id:string;basisRevision:number;bindings:{baseFactId:string|null;value:unknown}[]}
type Run={id:string;fingerprint:string;trace:Trace;state:string;program:{rules:unknown[]};receipt:Receipt|null}
type Review={latestRevision:number;token:string|null;blockers:{key?:string;code:string}[];changes:{sandboxOnly:boolean}[]}
type Receipt={revision:number;factIds:string[];preservedPrefixFactIds:string[];eventIds:string[]}
const val=(value:number)=>({kind:'number',value})
const yes=(value:boolean)=>({kind:'boolean',value})
const parameter=(key:string,value:number|string|boolean)=>({kind:'parameter',key,value})
const makeBinding=(key:string,entityId:string,fieldId:string)=>({kind:'fact',key,entityId,fieldId,unit:'件'})
const setting=(key:string,value:number)=>({rules:[{name:'试算',set:{key,value}}]})
const manual=(key:string,value:number|string|boolean,steps=1)=>({mode:'manual',steps,manual:[{step:1,key,value}]})
function v04(p:P){return p.root+'/v04'}
async function field(api:API,p:P,key='库存',kind='number') {
  return api.write<{id:string}>(p.root+'/fields',{key,owner:{kind:'type',id:p.type.id},
    valueKind:kind,cardinality:'single',temporalMode:'dynamic'})
}
async function add(api:API,p:P,fieldId:string,value:object,last:number|null,begin=0,end=100) {
  return api.write<Applied>(p.time+'/facts',{operation:'add',fieldId,value,from:known(begin),to:known(end),...ctx(last)})
}
async function run(api:API,e:string,body:object){
  const r=await api.write<Run>(e+'/runs',body)
  return {r,url:e+'/runs/'+r.id}
}
function accept(api:API,url:string,review:Review) {
  return api.write<Receipt>(url+'/accept',{expectedRevision:review.latestRevision,token:review.token},200)
}
function latest(api:API,p:P){
  return api.db.prepare('SELECT max(seq) AS n FROM revisions WHERE world_id=?').get(p.row.id)?.n
}
async function byTick(api:API,path:string,id:string,tick:number,revision?:number) {
  const row=await api.read<EntityState>(path+'?tick='+tick+(revision===undefined?'':'&revision='+revision))
  return row.facts.find(f=>f.fieldId===id)?.value
}

it('手动推演在固定世界线预览，明确采纳后只向该线追加，支持审计和幂等重试',async()=>{
  const api=await backend(true),p=await api.project()
  const stock=await field(api,p)
  const start=await add(api,p,stock.id,val(10),null)
  const open=await field(api,p,'开门','boolean')
  const before=await add(api,p,open.id,yes(false),start.revision)
  const fork=await api.write<{id:string;createdRevision:number}>(p.root+'/v03/branches',{
    name:'港口实验线',parentId:p.row.mainBranchId,forkTick:4,basisRevision:before.revision,
  })
  const url=v04(p)+'/experiments'
  const ex=await api.write<Exp>(url,{title:'港口计划',branchId:fork.id,startTick:9,stepTicks:1,
    bindings:[makeBinding('stock',p.a.id,stock.id),makeBinding('open',p.a.id,open.id),parameter('notes','备选')]})
  expect(ex.basisRevision).toBe(fork.createdRevision)
  const branch=p.root+'/v03/branches/'+fork.id
  const state=branch+'/entities/'+p.a.id+'/state'
  const {r,url:rurl}=await run(api,url+'/'+ex.id,{mode:'manual',steps:3,manual:[
    {step:1,key:'stock',value:15},{step:3,key:'stock',value:11},{step:2,key:'open',value:true},
    {step:3,key:'notes',value:'仅在实验里使用'}],
    events:[{step:2,title:'商船到港',description:'计划事件'}]})
  expect(r.trace.timeline.map(x=>x.tick)).toEqual([10,11,12])
  expect(latest(api,p)).toBe(before.revision+1)
  expect(await byTick(api,state,stock.id,12)).toEqual(val(10))
  expect(await api.read(branch+'/events')).toEqual([])
  const review=await api.read<Review>(rurl+'/review')
  expect(review.blockers).toEqual([])
  expect(review.changes.filter(x=>x.sandboxOnly)).toHaveLength(1)
  const saved=await accept(api,rurl,review)
  expect(saved).toMatchObject({revision:fork.createdRevision+1,factIds:expect.any(Array),eventIds:expect.any(Array)})
  expect(saved.factIds).toHaveLength(3)
  expect(saved.preservedPrefixFactIds).toHaveLength(2)
  expect(await accept(api,rurl,review)).toEqual(saved)
  expect(await byTick(api,state,stock.id,9)).toEqual(val(10))
  expect(await byTick(api,state,stock.id,10)).toEqual(val(15))
  expect(await byTick(api,state,stock.id,12)).toEqual(val(11))
  expect(await byTick(api,state,stock.id,12,fork.createdRevision)).toEqual(val(10))
  expect(await byTick(api,state,open.id,11)).toEqual(yes(true))
  expect(await byTick(api,p.time,stock.id,12)).toEqual(val(10))
  expect((await api.read<EventSummary[]>(branch+'/events')).map(e=>[e.title,e.startTick])).toEqual([['商船到港',11]])
  expect(await api.read(p.root+'/events')).toEqual([])
  const other=await api.project('另一作品')
  expect((await api.call(rurl.replace(v04(p),v04(other)))).statusCode).toBe(404)
  await api.restart()
  expect((await api.read<Run>(rurl)).receipt).toMatchObject({revision:saved.revision,factIds:saved.factIds})
  expect((await api.read<{matches:boolean}>(rurl+'/reproduce')).matches).toBe(true)
})

it('过期令牌要求重读；现有未来事实阻止采纳而不妨碍保留和放弃实验',async()=>{
  const api=await backend(),p=await api.project(),stock=await field(api,p)
  const base=await add(api,p,stock.id,val(10),null)
  const url=v04(p)+'/experiments'
  const e=await api.write<Exp>(url,{title:'未来事实保护',startTick:5,stepTicks:1,
    bindings:[makeBinding('stock',p.a.id,stock.id)]})
  const {url:x}=await run(api,url+'/'+e.id,manual('stock',8))
  const old=await api.read<Review>(x+'/review')
  const unrelated=await p.add('另一不冲突的属性',base.revision)
  const outdated=await api.call(x+'/accept',{expectedRevision:old.latestRevision,token:old.token})
  expect(outdated.statusCode).toBe(409)
  expect(outdated.json().code).toBe('SIM_APPROVAL_STALE')
  const fresh=await api.read<Review>(x+'/review')
  expect(fresh.token).not.toBeNull()
  expect(fresh.latestRevision).toBe(unrelated.revision)
  const planned=await add(api,p,stock.id,val(40),unrelated.revision,40,80)
  const blocked=await api.read<Review>(x+'/review')
  expect(blocked).toMatchObject({token:null,blockers:[{key:'stock',code:'FUTURE_FACT_CONFLICT'}]})
  expect((await api.call(x+'/accept',{expectedRevision:fresh.latestRevision,token:fresh.token})).json().code).toBe('SIM_APPROVAL_BLOCKED')
  const discarded=await api.write<Run>(x+'/discard',{},200)
  expect(discarded.state).toBe('discarded')
  expect((await api.write<Run>(x+'/discard',{},200)).fingerprint).toBe(discarded.fingerprint)
  expect(await byTick(api,p.time,stock.id,6)).toEqual(val(10))
  expect(latest(api,p)).toBe(planned.revision)
  expect((await api.read<{matches:boolean}>(x+'/reproduce')).matches).toBe(true)
})

it('原区间的终点继续不含，终点上的作者值未被覆写，只有历史起点明确的单值可绑定',async()=>{
  const api=await backend(),p=await api.project(),stock=await field(api,p)
  const base=await add(api,p,stock.id,val(10),null,0,20)
  const scheduled=await add(api,p,stock.id,val(40),base.revision,20,60)
  const experiments=v04(p)+'/experiments'
  const e=await api.write<Exp>(experiments,{title:'临界点',startTick:15,stepTicks:2,
    bindings:[makeBinding('stock',p.a.id,stock.id)]})
  const {url:ok}=await run(api,experiments+'/'+e.id,manual('stock',8,2))
  await accept(api,ok,await api.read<Review>(ok+'/review'))
  expect(await byTick(api,p.time,stock.id,19)).toEqual(val(8))
  expect(await byTick(api,p.time,stock.id,20)).toEqual(val(40))
  const frozen=await api.write<Exp>(experiments,{title:'固定旧修订',basisRevision:scheduled.revision,startTick:15,stepTicks:5,
    bindings:[makeBinding('stock',p.a.id,stock.id)]})
  expect(frozen.bindings[0]?.value).toBe(10)
  const {url:stale}=await run(api,experiments+'/'+frozen.id,manual('stock',9))
  expect((await api.read<Review>(stale+'/review')).blockers[0]?.code).toBe('BASELINE_CHANGED')
  const err=await api.call(experiments,{title:'无来源',startTick:62,stepTicks:1,
    bindings:[makeBinding('stock',p.a.id,stock.id)]})
  expect(err.json().code).toBe('SIM_BASELINE_AMBIGUOUS')
})

it('规则版本只追加；种子与固定模板可重算，规则或变量输入不合约时不产生运行',async()=>{
  const api=await backend(),p=await api.project(),base=v04(p)
  const caps=await api.read<{schemaVersion:number;engineVersion:number}>(base+'/capabilities')
  expect(caps).toMatchObject({schemaVersion:10,engineVersion:1})
  const saved=await api.write<{id:string;latest:{id:string;version:number}}>(base+'/rule-sets',
    {name:'实验配方',program:setting('stock',23)})
  const v2=await api.write<{id:string;version:number}>(base+'/rule-sets/'+saved.id+'/versions',
    {expectedVersion:1,program:setting('stock',99)})
  expect(v2.version).toBe(2)
  expect((await api.call(base+'/rule-sets/'+saved.id+'/versions',{expectedVersion:1,program:setting('stock',30)})).json().code)
    .toBe('SIM_RULE_SET_CHANGED')
  const experiment=await api.write<Exp>(base+'/experiments',{title:'无外部输入',startTick:0,stepTicks:1,
    bindings:[parameter('stock',70)]})
  const exp=base+'/experiments/'+experiment.id
  const old=await run(api,exp,{mode:'rules',steps:2,template:{kind:'saved',ruleVersionId:saved.latest.id}})
  const next=await run(api,exp,{mode:'rules',steps:2,template:{kind:'saved',ruleVersionId:v2.id}})
  expect(old.r.trace.final).toEqual([{key:'stock',value:23}])
  expect(next.r.trace.final).toEqual([{key:'stock',value:99}])
  expect((await api.read<Review>(old.url+'/review')).blockers).toEqual([{code:'NO_WRITABLE_OUTPUT'}])
  const bad=await api.call(exp+'/runs',{mode:'rules',steps:1,program:{rules:[{name:'禁用表达式',set:{key:'stock', value:'text'}}]}})
  expect(bad.json().code).toBe('SIM_INVALID_FORMULA')
  const wrong=await api.project('跨项目的配方')
  const ex2=await api.write<Exp>(v04(wrong)+'/experiments',{title:'其他实验',startTick:0,stepTicks:1})
  const cross=await api.call(v04(wrong)+'/experiments/'+ex2.id+'/runs',{
    mode:'rules',steps:1,template:{kind:'saved',ruleVersionId:v2.id}})
  expect(cross.json().code).toBe('SIM_RULE_VERSION_NOT_FOUND')
  const first=await api.read<{items:Run[];nextOffset:number}>(exp+'/runs?limit=1')
  expect(first.items).toHaveLength(1)
  const nextPage=await api.read<{items:Run[];nextOffset:number|null}>(exp+'/runs?limit=1&offset='+first.nextOffset)
  expect(nextPage.items[0]?.id).not.toBe(first.items[0]?.id)
  expect(nextPage.nextOffset).toBeNull()
})

it('采纳晚期写入失败时回滚已追加的事实与事件，随后可用同一预览重试',async()=>{
  const api=await backend(),p=await api.project(),stock=await field(api,p)
  const base=await add(api,p,stock.id,val(10),null)
  const path=v04(p)+'/experiments'
  const e=await api.write<Exp>(path,{title:'事务夹具',startTick:5,stepTicks:1,bindings:[makeBinding('stock',p.a.id,stock.id)]})
  const {url}=await run(api,path+'/'+e.id,{...manual('stock',4),events:[{step:1,title:'验证回滚'}]})
  const review=await api.read<Review>(url+'/review')
  api.db.exec("CREATE TEMP TRIGGER simulated_disk_failure BEFORE INSERT ON simulation_outputs WHEN NEW.kind='event' BEGIN SELECT RAISE(ABORT,'test failure'); END")
  try {
    expect((await api.call(url+'/accept',{token:review.token,expectedRevision:review.latestRevision})).statusCode).toBe(500)
    expect(latest(api,p)).toBe(base.revision)
    expect(await api.read(p.root+'/events')).toEqual([])
    expect(await byTick(api,p.time,stock.id,6)).toEqual(val(10))
    expect((await api.read<Run>(url)).state).toBe('pending')
  } finally {api.db.exec('DROP TRIGGER simulated_disk_failure')}
  expect((await accept(api,url,review)).revision).toBe(base.revision+1)
  expect(await byTick(api,p.time,stock.id,6)).toEqual(val(4))
})

it('新版单世界复制和整库恢复保留规则、实验、采纳收据及冻结输入，不接受伪造摘要',async()=>{
  const api=await backend(true),p=await api.project(),stock=await field(api,p)
  const old=await add(api,p,stock.id,val(10),null)
  const base=v04(p), saved=await api.write<{latest:{id:string}}>(base+'/rule-sets',{name:'可搬运',program:setting('stock',23)})
  const e=await api.write<Exp>(base+'/experiments',{title:'搬运试算',startTick:5,stepTicks:1,
    bindings:[makeBinding('stock',p.a.id,stock.id)]})
  const {r,url}=await run(api,base+'/experiments/'+e.id,{mode:'mixed',steps:2,
    template:{kind:'saved',ruleVersionId:saved.latest.id},events:[{step:2,title:'码头开张'}]})
  const savedReceipt=await accept(api,url,await api.read<Review>(url+'/review'))
  const exported=await api.read<Bundle>(p.root+'/export')
  expect(exported).toMatchObject({version:8,schemaVersion:10})
  const copy=await api.write<Imported>('/projects/import',exported)
  const cloned='/projects/'+copy.projectId
  const data=(await api.read<Bundle>(cloned+'/export')).data
  const clonedExp=data.simulation_experiments![0]?.id
  const clonedRun=data.simulation_runs![0]?.id
  const clonedUrl=cloned+'/v04/experiments/'+clonedExp+'/runs/'+clonedRun
  expect(clonedExp).not.toBe(e.id)
  expect(clonedRun).not.toBe(r.id)
  const newRun=await api.read<Run>(clonedUrl)
  expect(newRun.fingerprint).toBe(r.fingerprint)
  expect(newRun.receipt?.revision).toBe(savedReceipt.revision)
  expect(newRun.receipt?.factIds[0]).not.toBe(savedReceipt.factIds[0])
  expect(newRun.receipt?.eventIds[0]).not.toBe(savedReceipt.eventIds[0])
  expect(data.simulation_bindings![0]?.base_fact_id).not.toBe(old.factIds[0])
  expect(data.simulation_runs![0]?.rule_version_id).toBe(data.simulation_rule_versions![0]?.id)
  expect((await api.read<{matches:boolean}>(clonedUrl+'/reproduce')).matches).toBe(true)
  const corrupt=structuredClone(exported)
  corrupt.data.simulation_runs![0]!.fingerprint='0'.repeat(64)
  expect((await api.call('/projects/import',corrupt)).json().code).toBe('INVALID_PROJECT_IMPORT')
  expect(await api.read<unknown[]>('/projects')).toHaveLength(2)
  const checkpoint=await api.write<{id:string;schemaVersion:number}>('/backups',{})
  expect(checkpoint.schemaVersion).toBe(10)
  const extra=await api.write<Exp>(base+'/experiments',{title:'恢复点之后',startTick:0,stepTicks:1})
  const preview=await api.read<{token:string}>('/backups/'+checkpoint.id+'/preview')
  await api.write('/backups/'+checkpoint.id+'/restore',{token:preview.token,confirm:'恢复整库'},200)
  await api.restart()
  expect((await api.call(base+'/experiments/'+extra.id)).statusCode).toBe(404)
  expect(await api.read<Run>(clonedUrl)).toEqual(newRun)
  expect((await api.read<Run>(url)).receipt?.eventIds).toEqual(savedReceipt.eventIds)
})

it('旧 v7 的实际 SQLite 启动时无损升级；v5 单世界 JSON 仍可导入',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'omniloom-v04-v7-')),file=join(dir,'legacy.sqlite')
  let db=openStorage(file,undefined,7)
  try {
    const created=createProject(db,{name:'v7 旧世界',calendarPreset:'single'})
    db.close()
    db=openStorage(file)
    expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get()?.version).toBe(10)
    expect(db.prepare('SELECT main_branch_id FROM worlds WHERE id=?').get(created.worldId)?.main_branch_id).toBe(created.branchId)
    expect(db.prepare('SELECT count(*) AS n FROM simulation_experiments').get()?.n).toBe(0)
  } finally { db.close(); rmSync(file,{force:true}); rmdirSync(dir) }
  const api=await backend(),p=await api.project()
  const portable=await api.read<Bundle>(p.root+'/export')
  legacyColumns(portable)
  portable.version=5;portable.schemaVersion=7
  for(const key of Object.keys(portable.data))if(key.startsWith('simulation_') || key==='attachments')delete portable.data[key]
  const copied=await api.write<Imported>('/projects/import',portable)
  expect(copied.schemaVersion).toBe(10)
  expect(copied.counts.simulation_experiments).toBe(0)
})

