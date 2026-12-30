import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SnapshotFact } from '../../shared/history.js'
import { scalar, simulationEngineVersion, executionConfig } from '../../shared/simulation.js'
import type { experimentCreate, experimentPatch, Program, ruleSetPatch, runCreate, SimulationScalar, Trace } from '../../shared/simulation.js'
import type { z } from 'zod'
import { fact, fail, lookupField, requireEntity, scope } from '../history/statements.js'
import { ProjectRequestError } from '../projects/store.js'
import { transaction } from '../storage/migrations.js'
import type { archiveBody } from '../v03/core.js'
import { branchRevision } from '../v03/core.js'
import { execute, normalizeProgram, numericKeys } from './engine.js'

type ExperimentInput = z.infer<typeof experimentCreate>
type RunInput = z.infer<typeof runCreate>
type Row = Record<string, unknown>
type Page = { limit: number; offset: number }
export type RunState = 'pending'|'accepted'|'discarded'

export const builtins = [
  { key:'fixed-growth', title:'定量变化', summary:'每步给数值 value 加上 delta，也可输入负值。',
    program: { rules:[{name:'定量变化',set:{key:'value',value:{op:'add',left:{variable:'value'},right:{variable:'delta'}}}}] } },
  { key:'bounded-stock', title:'有限库存', summary:'每步扣除 use，库存最低为零；耗尽时结束。',
    program: {rules:[{name:'消耗库存',set:{key:'stock',value:{op:'max',left:0,
      right:{op:'sub',left:{variable:'stock'},right:{variable:'use'}}}}}],
      stopWhen:{op:'lte',left:{variable:'stock'},right:0}} },
  { key:'variable-yield', title:'有波动的产出', summary:'每步把由 seed 决定的整数产量（low 到 high）累加到 total。',
    program: {rules:[{name:'产出入账',set:{key:'total',value:{op:'add',left:{variable:'total'},
      right:{op:'rand',left:{variable:'low'},right:{variable:'high'}}}}}]} },
] as const

export function templates() {
  return builtins.map(({key,title,summary,program})=>({key,title,summary,program:normalizeProgram(program),
    variables:numericKeys(normalizeProgram(program)),engineVersion:simulationEngineVersion}))
}
const readJson=(value:unknown):unknown=>JSON.parse(String(value)) as unknown
function experimentDto(row:Row) {
  return {id:String(row.id),title:String(row.title),note:String(row.note),branchId:String(row.branch_id),
    basisRevision:Number(row.basis_revision??0),startTick:Number(row.start_tick),stepTicks:Number(row.step_ticks),
    createdAt:String(row.created_at),version:Number(row.version??1),archivedAt:(row.archived_at??null) as string|null}
}
export function bindings(db:DatabaseSync,world:string,experimentId:string) {
  return db.prepare('SELECT * FROM simulation_bindings WHERE world_id=? AND experiment_id=? ORDER BY variable_key')
    .all(world,experimentId).map(row=>({
      id:String(row.id), kind:row.base_fact_id===null?'parameter' as const:'fact' as const,
      key:String(row.variable_key),unit:String(row.unit_label),value:scalar.parse(readJson(row.initial_json)),
      entityId:row.entity_id as string|null,fieldId:row.field_id as string|null,baseFactId:row.base_fact_id as string|null,
    }))
}
export function experiment(db:DatabaseSync,world:string,id:string) {
  scope(db,world)
  const row=db.prepare('SELECT * FROM simulation_experiments WHERE world_id=? AND id=?').get(world,id)
  if(!row)fail(404,'SIM_EXPERIMENT_NOT_FOUND','在这个世界观找不到推演实验')
  return {...experimentDto(row),bindings:bindings(db,world,id)}
}
export function listExperiments(db:DatabaseSync,world:string,query:Page&{branchId?:string;includeDeleted?:'0'|'1'}) {
  scope(db,world,false,query.branchId)
  const rows=db.prepare(`SELECT * FROM simulation_experiments WHERE world_id=? AND (? IS NULL OR branch_id=?)
    AND (?=1 OR archived_at IS NULL) ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`)
    .all(world,query.branchId??null,query.branchId??null,query.includeDeleted==='1'?1:0,query.limit+1,query.offset)
  return page(rows.map(experimentDto),query)
}
function page<T>(rows:T[],query:Page) {
  return {items:rows.slice(0,query.limit),nextOffset:rows.length>query.limit?query.offset+query.limit:null}
}

export function scalarOf(row:SnapshotFact) {
  const value=row.value
  if(value.kind!=='number'&&value.kind!=='text'&&value.kind!=='boolean') return undefined
  const parsed=scalar.safeParse(value.value)
  return parsed.success?parsed.data:undefined
}
export function readPossibleFacts(db:DatabaseSync,world:string,branch:string,rev:number,entity:string,field:string,
  from:number,to:number|null) {
  // Includes unresolved intervals unless a known boundary proves them disjoint.
  const rows=db.prepare(`SELECT * FROM facts WHERE world_id=? AND branch_id=? AND entity_id=? AND field_id=?
    AND canon_status='canon' AND created_rev<=? AND (retired_rev IS NULL OR retired_rev>?)
    AND (? IS NULL OR from_tick IS NULL OR from_tick<=?) AND (to_tick IS NULL OR to_tick>?) ORDER BY id LIMIT 201`)
    .all(world,branch,entity,field,rev,rev,to,to,from)
  if(rows.length===201)fail(422,'SIM_FACT_LIMIT','范围内有过多有效或待定事实，请缩小时间范围')
  return rows.map(row=>fact(row as unknown as Parameters<typeof fact>[0]))
}
export function boundField(db:DatabaseSync,world:string,entityId:string,fieldId:string) {
  const current=lookupField(db,world,entityId,fieldId)
  if(!current||current.temporalMode!=='dynamic'||current.cardinality!=='single'||
    !['number','text','boolean'].includes(current.valueKind)) return undefined
  return current
}
export function createExperiment(db:DatabaseSync,world:string,input:ExperimentInput) {
  return transaction(db,()=>{
    const p=scope(db,world,true,input.branchId), rev=input.basisRevision??p.latest??0
    const branch=branchRevision(db,world,p.branchId,rev)
    const now=new Date().toISOString(), id=randomUUID(), keySet=new Set<string>(), fields=new Set<string>()
    db.prepare(`INSERT INTO simulation_experiments
      (id,world_id,branch_id,basis_revision,title,note,start_tick,step_ticks,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id,world,branch.id,rev||null,input.title,input.note,input.startTick,input.stepTicks,now)
    const insert=db.prepare('INSERT INTO simulation_bindings VALUES (?,?,?,?,?,?,?,?,?)')
    for(const entry of input.bindings) {
      if(keySet.has(entry.key))fail(422,'SIM_DUPLICATE_VARIABLE','实验变量名不能重复：'+entry.key)
      keySet.add(entry.key)
      if(entry.kind==='parameter') {
        insert.run(randomUUID(),world,id,entry.key,entry.unit,null,null,null,JSON.stringify(entry.value))
        continue
      }
      const {entityId,fieldId}=entry, key=entityId+'/'+fieldId
      if(fields.has(key))fail(422,'SIM_DUPLICATE_BINDING','同一个资料的同一属性不能重复绑定')
      fields.add(key)
      requireEntity(db,world,entityId,true)
      if(!boundField(db,world,entityId,fieldId)){
        fail(422,'SIM_INELIGIBLE_FIELD','只能绑定当前资料的单值动态数值、文字或开关属性')
      }
      const candidates=readPossibleFacts(db,world,branch.id,rev,entityId,fieldId,input.startTick,input.startTick)
      const item=candidates[0],value=item?scalarOf(item):undefined
      if(candidates.length!==1||!item||item.from.kind==='unknown'||item.to.kind==='unknown'||value===undefined) {
        fail(422,'SIM_BASELINE_AMBIGUOUS','起点需要唯一且时间和值均已确定的正史事实：'+entry.key)
      }
      insert.run(randomUUID(),world,id,entry.key,entry.unit,entityId,fieldId,item.id,JSON.stringify(value))
    }
    return experiment(db,world,id)
  })
}

export function writableExperiment(db:DatabaseSync,world:string,id:string,allowArchived=false) {
  const e=experiment(db,world,id)
  scope(db,world,true,e.branchId)
  if(!allowArchived&&e.archivedAt!==null)fail(409,'SIM_EXPERIMENT_ARCHIVED','实验已归档，请先恢复')
  return e
}
function checkExperimentVersion(current:number,expected:number) {
  if(current!==expected)fail(409,'SIM_EXPERIMENT_CHANGED','实验或运行记录已变化，请重新读取')
}
// A cascaded delete must never silently remove runs added or reviewed in another tab.
export function bumpExperimentVersion(db:DatabaseSync,world:string,id:string) {
  const updated=db.prepare(`UPDATE simulation_experiments SET version=version+1
    WHERE world_id=? AND id=? AND version<? RETURNING version`).get(world,id,Number.MAX_SAFE_INTEGER)
  if(!updated)fail(409,'SIM_VERSION_LIMIT','实验已达到版本上限')
  return Number(updated.version)
}
type ExperimentEdit=z.infer<typeof experimentPatch>|z.infer<typeof archiveBody>
export function patchExperiment(db:DatabaseSync,world:string,id:string,input:ExperimentEdit) {
  return transaction(db,()=>{
    const e=writableExperiment(db,world,id,'archived' in input)
    checkExperimentVersion(e.version,input.expectedVersion)
    if('archived' in input) {
      if((e.archivedAt!==null)===input.archived)return e
      db.prepare('UPDATE simulation_experiments SET archived_at=? WHERE world_id=? AND id=?')
        .run(input.archived?new Date().toISOString():null,world,id)
    } else {
      db.prepare('UPDATE simulation_experiments SET title=?,note=? WHERE world_id=? AND id=?')
        .run(input.title??e.title,input.note??e.note,world,id)
    }
    bumpExperimentVersion(db,world,id)
    return experiment(db,world,id)
  })
}
export function deleteExperiment(db:DatabaseSync,world:string,id:string,expectedVersion:number) {
  return transaction(db,()=>{
    const e=writableExperiment(db,world,id,true)
    const acceptedRuns=Number(db.prepare(`SELECT count(*) AS n FROM simulation_runs
      WHERE world_id=? AND experiment_id=? AND state='accepted'`).get(world,id)!.n)
    if(acceptedRuns)throw new ProjectRequestError(409,'SIM_EXPERIMENT_HAS_ACCEPTED_RUNS',
      '实验有 '+acceptedRuns+' 条已采纳运行，请归档以保留采纳收据',{counts:{acceptedRuns}})
    checkExperimentVersion(e.version,expectedVersion)
    const runs=db.prepare('DELETE FROM simulation_runs WHERE world_id=? AND experiment_id=?').run(world,id)
    const bindings=db.prepare('DELETE FROM simulation_bindings WHERE world_id=? AND experiment_id=?').run(world,id)
    db.prepare('DELETE FROM simulation_experiments WHERE world_id=? AND id=?').run(world,id)
    return {id,deleted:true,counts:{runs:Number(runs.changes),bindings:Number(bindings.changes)}}
  })
}

function ruleSetRow(db:DatabaseSync,world:string,id:string) {
  const row=db.prepare('SELECT * FROM simulation_rule_sets WHERE world_id=? AND id=?').get(world,id)
  if(!row)fail(404,'SIM_RULE_SET_NOT_FOUND','找不到当前世界观的规则集')
  return row
}
function ruleVersionDto(row:Row) {
  const program=normalizeProgram(readJson(row.program_json))
  return {id:String(row.id),ruleSetId:String(row.rule_set_id),version:Number(row.version),
    program,variables:numericKeys(program),createdAt:String(row.created_at)}
}
function ruleSetDto(row:Row) {
  return {id:String(row.id),name:String(row.name),summary:String(row.summary),createdAt:String(row.created_at),
    version:Number(row.version??1)}
}
export function listRuleSets(db:DatabaseSync,world:string,query:Page) {
  scope(db,world)
  const rows=db.prepare(`SELECT s.*,(SELECT max(version) FROM simulation_rule_versions v WHERE v.world_id=s.world_id AND v.rule_set_id=s.id) AS latest
    FROM simulation_rule_sets s WHERE s.world_id=? ORDER BY name,id LIMIT ? OFFSET ?`).all(world,query.limit+1,query.offset)
  return page(rows.map(row=>({...ruleSetDto(row),latestVersion:Number(row.latest)})),query)
}
export function ruleSet(db:DatabaseSync,world:string,id:string,query:Page) {
  scope(db,world);const row=ruleSetRow(db,world,id)
  const versions=db.prepare(`SELECT id,version,created_at FROM simulation_rule_versions
    WHERE world_id=? AND rule_set_id=? ORDER BY version DESC LIMIT ? OFFSET ?`).all(world,id,query.limit+1,query.offset)
  return {...ruleSetDto(row),...page(versions.map(row=>({id:row.id,version:row.version,createdAt:row.created_at})),query)}
}
export function ruleVersion(db:DatabaseSync,world:string,id:string) {
  scope(db,world)
  const row=db.prepare('SELECT * FROM simulation_rule_versions WHERE world_id=? AND id=?').get(world,id)
  if(!row)fail(404,'SIM_RULE_VERSION_NOT_FOUND','找不到当前世界观的规则版本')
  return ruleVersionDto(row)
}
function insertVersion(db:DatabaseSync,world:string,setId:string,version:number,program:Program) {
  if(!program.rules.length)fail(422,'SIM_RULES_REQUIRED','至少要保存一条规则')
  const row=db.prepare('INSERT INTO simulation_rule_versions VALUES (?,?,?,?,?,?) RETURNING *')
    .get(randomUUID(),world,setId,version,JSON.stringify(program),new Date().toISOString())!
  return ruleVersionDto(row)
}
export function createRuleSet(db:DatabaseSync,world:string,input:{name:string;summary:string;program:unknown}) {
  return transaction(db,()=>{
    scope(db,world,true)
    const row=db.prepare(`INSERT INTO simulation_rule_sets (id,world_id,name,summary,created_at)
      VALUES (?,?,?,?,?) ON CONFLICT(world_id,name) DO NOTHING RETURNING *`)
      .get(randomUUID(),world,input.name,input.summary,new Date().toISOString())
    if(!row)fail(409,'SIM_RULE_SET_NAME_TAKEN','当前世界观已有同名规则集')
    return {...ruleSetDto(row),latest:insertVersion(db,world,String(row.id),1,normalizeProgram(input.program))}
  })
}
function nextSetVersion(current:number) {
  if(current>=Number.MAX_SAFE_INTEGER)fail(409,'SIM_VERSION_LIMIT','规则集已达到版本上限')
  return current+1
}
export function patchRuleSet(db:DatabaseSync,world:string,id:string,input:z.infer<typeof ruleSetPatch>) {
  return transaction(db,()=>{
    scope(db,world,true)
    const row=ruleSetDto(ruleSetRow(db,world,id))
    if(row.version!==input.expectedVersion)fail(409,'SIM_RULE_SET_CHANGED','规则集已变化，请重新读取')
    const updated=db.prepare(`UPDATE OR IGNORE simulation_rule_sets SET name=?,summary=?,version=?
      WHERE world_id=? AND id=? RETURNING *`)
      .get(input.name??row.name,input.summary??row.summary,nextSetVersion(row.version),world,id)
    if(!updated)fail(409,'SIM_RULE_SET_NAME_TAKEN','当前世界观已有同名规则集')
    return ruleSetDto(updated)
  })
}
export function deleteRuleSet(db:DatabaseSync,world:string,id:string,expectedVersion:number) {
  return transaction(db,()=>{
    scope(db,world,true)
    const row=ruleSetRow(db,world,id)
    const runs=Number(db.prepare(`SELECT count(*) AS n FROM simulation_runs r JOIN simulation_rule_versions v
      ON r.world_id=v.world_id AND r.rule_version_id=v.id WHERE v.world_id=? AND v.rule_set_id=?`).get(world,id)!.n)
    if(runs)throw new ProjectRequestError(409,'SIM_RULE_SET_IN_USE',
      '规则集仍被 '+runs+' 条运行记录引用，不能删除',{counts:{runs}})
    if(row.version!==expectedVersion)fail(409,'SIM_RULE_SET_CHANGED','规则集已变化，请重新读取')
    const versions=db.prepare('DELETE FROM simulation_rule_versions WHERE world_id=? AND rule_set_id=?').run(world,id)
    db.prepare('DELETE FROM simulation_rule_sets WHERE world_id=? AND id=?').run(world,id)
    return {id,deleted:true,counts:{versions:Number(versions.changes)}}
  })
}
export function newRuleVersion(db:DatabaseSync,world:string,setId:string,expected:number,program:unknown) {
  return transaction(db,()=>{
    scope(db,world,true)
    const row=ruleSetRow(db,world,setId)
    const latest=Number(db.prepare('SELECT max(version) AS n FROM simulation_rule_versions WHERE world_id=? AND rule_set_id=?').get(world,setId)?.n)
    if(latest!==expected)fail(409,'SIM_RULE_SET_CHANGED','规则集已有新版本，请重新读取')
    // The existing /versions input still refers to the latest immutable program, not the set metadata.
    const ruleSetVersion=nextSetVersion(Number(row.version))
    db.prepare('UPDATE simulation_rule_sets SET version=? WHERE world_id=? AND id=?').run(ruleSetVersion,world,setId)
    return {...insertVersion(db,world,setId,latest+1,normalizeProgram(program)),ruleSetVersion}
  })
}
export function runRow(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  const row=db.prepare('SELECT * FROM simulation_runs WHERE world_id=? AND experiment_id=? AND id=?')
    .get(world,experimentId,runId)
  if(!row)fail(404,'SIM_RUN_NOT_FOUND','找不到这个实验的运行记录')
  return row
}
function overviewRun(row:Row) {
  return {id:String(row.id),experimentId:String(row.experiment_id),state:row.state as RunState,
    engineVersion:Number(row.engine_version),fingerprint:String(row.fingerprint),createdAt:String(row.created_at),
    reviewedAt:row.reviewed_at as string|null,acceptedRevision:row.accepted_revision as number|null,
    ruleVersionId:row.rule_version_id as string|null,builtinKey:row.builtin_key as string|null}
}
export function outputReceipt(db:DatabaseSync,world:string,runId:string,revision:number) {
  const objects=db.prepare('SELECT kind,fact_id,event_id FROM simulation_outputs WHERE world_id=? AND run_id=? ORDER BY ordinal')
    .all(world,runId)
  return {revision,factIds:objects.filter(row=>row.kind==='fact').map(row=>String(row.fact_id)),
    preservedPrefixFactIds:objects.filter(row=>row.kind==='preservedPrefix').map(row=>String(row.fact_id)),
    eventIds:objects.filter(row=>row.kind==='event').map(row=>String(row.event_id))}
}
export function decodeRun(row:Row) {
  return {config:executionConfig.parse(readJson(row.config_json)),program:normalizeProgram(readJson(row.program_json)),
    trace:readJson(row.result_json) as Trace}
}
export function runDetail(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  scope(db,world)
  const row=runRow(db,world,experimentId,runId),dto=overviewRun(row)
  return {...dto,...decodeRun(row),receipt:dto.acceptedRevision===null?null:outputReceipt(db,world,runId,dto.acceptedRevision)}
}
export function listRuns(db:DatabaseSync,world:string,experimentId:string,query:Page) {
  experiment(db,world,experimentId)
  const rows=db.prepare(`SELECT id,experiment_id,engine_version,state,fingerprint,created_at,reviewed_at,accepted_revision,rule_version_id,builtin_key
    FROM simulation_runs WHERE world_id=? AND experiment_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`)
    .all(world,experimentId,query.limit+1,query.offset)
  return page(rows.map(overviewRun),query)
}
function variables(e:ReturnType<typeof experiment>):{key:string;value:SimulationScalar}[]{
  return e.bindings.map(({key,value})=>({key,value}))
}
export function createRun(db:DatabaseSync,world:string,experimentId:string,input:RunInput) {
  return transaction(db,()=>{
    const e=writableExperiment(db,world,experimentId)
    const {template,program:raw,...config}=input
    if(raw!==undefined&&template)fail(422,'SIM_AMBIGUOUS_PROGRAM','内联规则和模板只能选一种')
    let program:Program={rules:[]}, versionId:string|null=null, builtinKey:string|null=null
    if(raw!==undefined) program=normalizeProgram(raw)
    if(template?.kind==='saved') {
      const saved=ruleVersion(db,world,template.ruleVersionId); versionId=saved.id;program=saved.program
    }else if(template?.kind==='builtin'){
      const found=builtins.find(t=>t.key===template.key)
      if(!found)fail(404,'SIM_TEMPLATE_NOT_FOUND','找不到该离线推演模板')
      builtinKey=found.key;program=normalizeProgram(found.program)
    }
    const {trace,fingerprint}=execute(e.startTick,e.stepTicks,variables(e),config,program)
    const id=randomUUID()
    db.prepare(`INSERT INTO simulation_runs (id,world_id,experiment_id,rule_version_id,builtin_key,engine_version,config_json,
      program_json,result_json,fingerprint,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?)`)
      .run(id,world,experimentId,versionId,builtinKey,simulationEngineVersion,JSON.stringify(config),JSON.stringify(program),
        JSON.stringify(trace),fingerprint,new Date().toISOString())
    const experimentVersion=bumpExperimentVersion(db,world,experimentId)
    return {...runDetail(db,world,experimentId,id),experimentVersion}
  })
}
export function reproduceRun(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  const e=experiment(db,world,experimentId), saved=runDetail(db,world,experimentId,runId)
  const replay=execute(e.startTick,e.stepTicks,variables(e),saved.config,saved.program)
  return {runId,engineVersion:simulationEngineVersion,storedFingerprint:saved.fingerprint,
    fingerprint:replay.fingerprint,matches:replay.fingerprint===saved.fingerprint}
}
export function discardRun(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  return transaction(db,()=>{
    const e=writableExperiment(db,world,experimentId)
    const row=runRow(db,world,experimentId,runId)
    if(row.state==='accepted')fail(409,'SIM_RUN_ACCEPTED','已采纳的运行不能放弃，原审批记录会保留')
    let experimentVersion=e.version
    if(row.state==='pending'){
      db.prepare("UPDATE simulation_runs SET state='discarded',reviewed_at=? WHERE world_id=? AND id=?")
        .run(new Date().toISOString(),world,runId)
      experimentVersion=bumpExperimentVersion(db,world,experimentId)
    }
    return {...runDetail(db,world,experimentId,runId),experimentVersion}
  })
}
export function deleteRun(db:DatabaseSync,world:string,experimentId:string,runId:string) {
  return transaction(db,()=>{
    const e=writableExperiment(db,world,experimentId,true)
    const row=runRow(db,world,experimentId,runId)
    if(row.state==='accepted')fail(409,'SIM_RUN_ACCEPTED','已采纳的运行不能删除，请保留采纳收据')
    if(e.archivedAt!==null)fail(409,'SIM_EXPERIMENT_ARCHIVED','实验已归档，请先恢复')
    db.prepare(`DELETE FROM simulation_runs WHERE world_id=? AND experiment_id=? AND id=?
      AND state IN ('pending','discarded')`).run(world,experimentId,runId)
    return {id:runId,deleted:true,experimentVersion:bumpExperimentVersion(db,world,experimentId)}
  })
}
export const largeRunLimit=256*1024
