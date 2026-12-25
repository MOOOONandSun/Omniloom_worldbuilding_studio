import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const host='127.0.0.1'
const port=await new Promise((res,rej)=>{
  const socket=createServer().once('error',rej)
  socket.listen(0,host,()=>{
    const {port}=socket.address()
    socket.close(error=>error?rej(error):res(port))
  })
})
const tmp=resolve(tmpdir())
const folder=mkdtempSync(join(tmp,'omniloom-v04-http-'))
const dbPath=join(folder,'fictional.sqlite')
const mark=relative(tmp,resolve(folder))
assert.match(mark,/^omniloom-v04-http-[a-zA-Z0-9]+$/)
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^OMNILOOM_/i.test(name)))
Object.assign(env,{OMNILOOM_PORT:String(port),OMNILOOM_DB_PATH:dbPath})
const base='http://'+host+':'+port+'/api'
let active
let generation
let log=''
async function start() {
  log=''
  const child=spawn(process.execPath,['dist/server/main.js','--no-open'],{env,windowsHide:true})
  active={child,closed:new Promise(res=>child.once('close',res))}
  child.once('error',err=>{log+=String(err)})
  for(const stream of [child.stdout,child.stderr])stream.on('data',value=>{log+=String(value)})
  for(let tries=0;tries<80;tries++) {
    if(child.exitCode!==null)break
    if(!log.includes('http://'+host+':'+port+'/')){await delay(75);continue}
    try{if((await fetch(base+'/health',{signal:AbortSignal.timeout(300)})).ok){await request('/projects');return}}catch{/* startup */}
    await delay(75)
  }
  throw Error('本机隔离服务启动失败：\n'+log)
}
async function stop() {
  if(!active)return
  const {child,closed}=active
  if(child.exitCode===null&&child.signalCode===null)child.kill()
  await closed;active=undefined
}
async function request(path,body,status=body===undefined?200:201) {
  const response=await fetch(base+path,{
    method:body===undefined?'GET':'POST',body:body===undefined?undefined:JSON.stringify(body),
    headers:body===undefined?{}:{'content-type':'application/json','x-omniloom-write':'1','x-omniloom-generation':generation},
    signal:AbortSignal.timeout(8000),
  })
  const parsed=await response.json()
  assert.equal(response.status,status,path+' '+JSON.stringify(parsed))
  if(body===undefined){
    generation=response.headers.get('x-omniloom-generation')
    assert.ok(generation)
  }
  return parsed
}
const value=value=>({kind:'number',value})
const when=tick=>({kind:'known',tick})
try {
  await start()
  const world=await request('/projects',{name:'离线推演虚构验收',calendarPreset:'single'})
  const p='/projects/'+world.id,api=p+'/v04'
  const capability=await request(api+'/capabilities')
  assert.equal(capability.api,'omniloom-v0.4-backend')
  assert.equal(capability.schemaVersion,10)
  const builtin=await request(api+'/templates')
  assert.ok(builtin.find(t=>t.key==='fixed-growth'))
  const type=await request(p+'/types',{name:'虚构仓库'})
  const entity=await request(p+'/entities',{typeId:type.id,label:'北仓'})
  const field=await request(p+'/fields',{owner:{kind:'type',id:type.id},key:'库存',
    cardinality:'single',temporalMode:'dynamic',valueKind:'number'})
  const t=p+'/entities/'+entity.id+'/time'
  const actual=await request(t+'/facts',{operation:'add',fieldId:field.id,value:value(10),expectedRevision:null,
    from:when(0),to:when(50),source:'作者基线',canonStatus:'canon'})
  const fork=await request(p+'/v03/branches',{name:'平行港口',parentId:world.mainBranchId,forkTick:1,basisRevision:actual.revision})
  const b=p+'/v03/branches/'+fork.id
  const e=await request(api+'/experiments',{title:'补给演练',branchId:fork.id,startTick:4,stepTicks:1,bindings:[
    {kind:'fact',key:'value',entityId:entity.id,fieldId:field.id,unit:'箱'},{kind:'parameter',key:'delta',value:3}]})
  const eUrl=api+'/experiments/'+e.id
  const r=await request(eUrl+'/runs',{mode:'mixed',steps:2,seed:170,template:{kind:'builtin',key:'fixed-growth'},
    events:[{step:2,title:'虚构补给抵达'}]})
  const rUrl=eUrl+'/runs/'+r.id
  const discarded=await request(eUrl+'/runs',{mode:'manual',steps:1,manual:[{step:1,key:'value',value:99}]})
  const result=await request(eUrl+'/runs/'+discarded.id+'/discard',{},200)
  assert.equal(result.state,'discarded')
  assert.deepEqual((await request(b+'/entities/'+entity.id+'/state?tick=6')).facts[0].value,value(10))
  assert.equal((await request(b+'/events')).length,0)
  const review=await request(rUrl+'/review')
  assert.equal(review.blockers.length,0)
  assert.deepEqual(review.changes.map(({tick,after})=>[tick,after]),[[5,13],[6,16]])
  const accepted=await request(rUrl+'/accept',{expectedRevision:review.latestRevision,token:review.token},200)
  assert.equal(accepted.factIds.length,2)
  assert.equal(accepted.eventIds.length,1)
  assert.deepEqual((await request(t+'?tick=6')).facts[0].value,value(10))
  const portable=await request(p+'/export')
  assert.equal(portable.version,8)
  const clone=await request('/projects/import',portable)
  const cloneBundle=await request('/projects/'+clone.projectId+'/export')
  const copiedExp=cloneBundle.data.simulation_experiments[0].id
  const copiedRun=cloneBundle.data.simulation_runs.find(item=>item.state==='accepted').id
  assert.notEqual(copiedRun,r.id)
  const before= generation
  await stop()
  await start()
  assert.notEqual(generation,before)
  assert.deepEqual((await request(b+'/entities/'+entity.id+'/state?tick=6')).facts[0].value,value(16))
  assert.deepEqual((await request(b+'/events')).map(e=>[e.title,e.startTick]),[['虚构补给抵达',6]])
  assert.equal((await request(rUrl+'/reproduce')).matches,true)
  const cloneUrl='/projects/'+clone.projectId+'/v04/experiments/'+copiedExp+'/runs/'+copiedRun
  const copy=await request(cloneUrl)
  assert.equal(copy.fingerprint,r.fingerprint)
  assert.notEqual(copy.receipt.eventIds[0],accepted.eventIds[0])
  assert.ok((await request(cloneUrl+'/reproduce')).matches)
  console.log('V0.4 实际 HTTP 入口通过：沙盒放弃/采纳、世界线隔离、单世界搬运与重启复算。')
} finally {
  await stop()
  // Only the already checked, fresh test directory under the system temp path.
  rmSync(folder,{recursive:true,force:true,maxRetries:4,retryDelay:100})
}
