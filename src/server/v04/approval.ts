import type { DatabaseSync } from 'node:sqlite'
import type { SnapshotFact, WithoutRecordId } from '../../shared/history.js'
import type { FactValue } from '../../shared/projects.js'
import type { Boundary } from '../../shared/time.js'
import type { Change, ProjectedEvent, SimulationScalar } from '../../shared/simulation.js'
import { saveEvent } from '../events/store.js'
import { applyStatements, fail, omitRecordId, scope, signature } from '../history/statements.js'
import { transaction } from '../storage/migrations.js'
import { execute } from './engine.js'
import { boundField, bumpExperimentVersion, experiment, outputReceipt, readPossibleFacts, runDetail, scalarOf,
  writableExperiment } from './store.js'

const known=(tick:number):Boundary=>({kind:'known',tick,precision:0})
function typed(value:SimulationScalar):FactValue {
  if(typeof value==='string')return {kind:'text',value}
  if(typeof value==='boolean')return {kind:'boolean',value}
  return {kind:'number',value}
}
type Issue={code:'RUN_CLOSED'|'PROJECT_ARCHIVED'|'EXPERIMENT_ARCHIVED'|'BRANCH_ARCHIVED'|
  'BASELINE_CHANGED'|'FIELD_UNAVAILABLE'|'FUTURE_FACT_CONFLICT'|'NO_WRITABLE_OUTPUT'; key?:string}
type StepEdit=Change&{tick:number}
type TimelineEvent=ProjectedEvent&{tick:number}

function planApproval(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  const e=experiment(db,world,experimentId)
  const r=runDetail(db,world,experimentId,runId)
  const {latest,archivedAt}=scope(db,world,false,e.branchId)
  const revision=latest??0
  const replay=execute(e.startTick,e.stepTicks,e.bindings.map(({key,value})=>({key,value})),r.config,r.program)
  if(r.fingerprint!==replay.fingerprint||JSON.stringify(r.trace)!==JSON.stringify(replay.trace)) {
    fail(409,'SIM_TRACE_MISMATCH','实验记录复算不一致，不能采纳')
  }
  const blockers:Issue[]=[]
  if(r.state!=='pending')blockers.push({code:'RUN_CLOSED'})
  if(archivedAt)blockers.push({code:'PROJECT_ARCHIVED'})
  if(e.archivedAt!==null)blockers.push({code:'EXPERIMENT_ARCHIVED'})
  const branch=db.prepare('SELECT archived_at,version FROM branches WHERE world_id=? AND id=?').get(world,e.branchId)!
  if(branch.archived_at!==null)blockers.push({code:'BRANCH_ARCHIVED'})
  const events:TimelineEvent[]=r.trace.timeline.flatMap(row=>row.events.map(event=>({...event,tick:row.tick})))
  const edits=new Map<string,StepEdit[]>()
  for(const step of r.trace.timeline)for(const change of step.changes) {
    const values=edits.get(change.key)??[]
    values.push({...change,tick:step.tick});edits.set(change.key,values)
  }
  const removed:SnapshotFact[]=[]
  const added:{kind:'preservedPrefix'|'fact';row:WithoutRecordId<SnapshotFact>}[]=[]
  const source=('推演：'+e.title).slice(0,120)
  if(r.state==='pending')for(const b of e.bindings) {
    if(b.kind==='parameter')continue
    const block=(code:Issue['code'])=>blockers.push({key:b.key,code})
    const entity=db.prepare('SELECT archived_at FROM entities WHERE world_id=? AND id=?').get(world,b.entityId!)
    const field=boundField(db,world,b.entityId!,b.fieldId!)
    if(!entity||entity.archived_at!==null||!field||field.valueKind!==typed(b.value).kind) {
      block('FIELD_UNAVAILABLE');continue
    }
    const read=readPossibleFacts(db,world,e.branchId,revision,b.entityId!,b.fieldId!,e.startTick,e.startTick)
    const base=read[0]
    if(read.length!==1||!base||base.id!==b.baseFactId||scalarOf(base)!==b.value||
      base.from.kind==='unknown'||base.to.kind==='unknown') {
      block('BASELINE_CHANGED');continue
    }
    const change=edits.get(b.key)??[]
    const originalEnd=base.to.kind==='known'?base.to.tick:null
    // Since the simulation assumes a stable starting state, reject existing facts
    // scheduled during the run. If this value will be written, protect future authoring
    // up to the selected original fact's own boundary as well.
    const compareEnd=change.length?originalEnd:r.trace.endTick
    const other=readPossibleFacts(db,world,e.branchId,revision,b.entityId!,b.fieldId!,e.startTick,compareEnd)
      .filter(row=>row.id!==base.id&&!(change.length&&compareEnd!==null&&row.from.kind==='known'&&row.from.tick===compareEnd))
    if((originalEnd!==null&&originalEnd<=r.trace.endTick)||other.length) {
      block('FUTURE_FACT_CONFLICT');continue
    }
    if(!change.length)continue
    removed.push(base)
    const without=omitRecordId(base)
    added.push({kind:'preservedPrefix',row:{...without,to:known(change[0]!.tick)}})
    for(const [index,item] of change.entries()) {
      const next=change[index+1]
      added.push({kind:'fact',row:{...without,from:known(item.tick),to:next?known(next.tick):base.to,
        source,value:typed(item.after)}})
    }
  }
  const published=[...edits].flatMap(([key,steps])=>{
    const binding=e.bindings.find(b=>b.key===key)!
    return steps.map(item=>({...item,entityId:binding.entityId,fieldId:binding.fieldId,sandboxOnly:binding.kind==='parameter'}))
  }).sort((a,b)=>a.tick-b.tick||(a.key<b.key?-1:a.key>b.key?1:0))
  if(r.state==='pending'&&!published.some(change=>!change.sandboxOnly)&&!events.length) {
    blockers.push({code:'NO_WRITABLE_OUTPUT'})
  }
  const token=blockers.length?null:signature([world,e.branchId,branch.version,experimentId,e.version,runId,r.fingerprint,
    revision,removed,added,events])
  return {dto:{runId,branchId:e.branchId,state:r.state,latestRevision:revision,
    token,blockers,changes:published,events},removed,added,events,source,reason:'采纳推演：'+e.title}
}

export function approvalPreview(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  return planApproval(db,world,experimentId,runId).dto
}
export function acceptRun(db:DatabaseSync,world:string,experimentId:string,runId:string,expected:number,token:string) {
  return transaction(db,()=>{
    const e=writableExperiment(db,world,experimentId)
    const current=runDetail(db,world,experimentId,runId)
    if(current.state==='accepted')return {runId,state:'accepted' as const,...current.receipt!,experimentVersion:e.version}
    if(current.state!=='pending')fail(409,'SIM_RUN_CLOSED','已放弃的运行不能采纳')
    const {dto,removed,added,events,source,reason}=planApproval(db,world,experimentId,runId)
    if(dto.blockers.length)fail(409,'SIM_APPROVAL_BLOCKED','现有事实或运行状态阻止采纳，请刷新差异预览')
    if(dto.latestRevision!==expected||dto.token!==token)fail(409,'SIM_APPROVAL_STALE','世界历史或预览已变，请重新查看差异')
    const {revision,factIds}=applyStatements(db,world,dto.branchId,reason,removed,added.map(a=>a.row))
    const journal=db.prepare('INSERT INTO simulation_outputs VALUES (?,?,?,?,?,?)')
    for(const [index,record] of added.entries())journal.run(world,runId,index,record.kind,factIds[index]!,null)
    for(const [index,proposal] of events.entries()){
      const event=saveEvent(db,world,{title:proposal.title,description:proposal.description,startTick:proposal.tick,
        endTick:null,locationId:null,source,canonStatus:'canon',participantIds:[]},undefined,undefined,dto.branchId)
      journal.run(world,runId,added.length+index,'event',null,event.id)
    }
    db.prepare("UPDATE simulation_runs SET state='accepted',accepted_revision=?,reviewed_at=? WHERE world_id=? AND id=?")
      .run(revision,new Date().toISOString(),world,runId)
    return {runId,state:'accepted' as const,...outputReceipt(db,world,runId,revision),
      experimentVersion:bumpExperimentVersion(db,world,experimentId)}
  })
}
