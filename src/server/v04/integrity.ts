import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { executionConfig, experimentNote, experimentTitle, scalar, simulationLimits as limits, variableKey } from '../../shared/simulation.js'
import { sequenceSchema, tickSchema } from '../../shared/time.js'
import { fact } from '../history/statements.js'
import { normalizeProgram, numericKeys, traceSignature } from './engine.js'
import { builtins, scalarOf } from './store.js'

const entry=z.strictObject({key:variableKey,value:scalar})
const change=z.strictObject({key:variableKey,before:scalar,after:scalar})
const event=z.strictObject({title:experimentTitle,description:experimentNote,rule:experimentTitle.optional()})
const step=z.number().int().min(1).max(limits.steps)
const traceShape=z.strictObject({
  executionSteps:step,endTick:tickSchema,endReason:z.enum(['completed','condition']),
  initial:z.array(entry).max(limits.variables),final:z.array(entry).max(limits.variables),
  timeline:z.array(z.strictObject({step,tick:tickSchema,changes:z.array(change).max(limits.variables),
    events:z.array(event).max(limits.events)})).max(limits.steps),
})
const json=(value:unknown):unknown=>JSON.parse(String(value)) as unknown

export function verifySimulationData(db:DatabaseSync,reject:(message:string)=>never) {
  if(db.prepare(`SELECT 1 FROM simulation_experiments x
      JOIN worldline_forks f ON f.world_id=x.world_id AND f.branch_id=x.branch_id
    WHERE f.created_revision>coalesce(x.basis_revision,0)
    UNION ALL
    SELECT 1 FROM simulation_bindings b JOIN simulation_experiments x ON x.world_id=b.world_id AND x.id=b.experiment_id
      JOIN facts p ON p.world_id=b.world_id AND p.id=b.base_fact_id
    WHERE p.branch_id<>x.branch_id OR p.field_id<>b.field_id OR p.entity_id<>b.entity_id OR p.canon_status<>'canon'
      OR p.created_rev>coalesce(x.basis_revision,0) OR p.retired_rev<=x.basis_revision
      OR p.from_kind='unknown' OR p.to_kind='unknown' OR p.from_tick>x.start_tick OR p.to_tick<=x.start_tick
    UNION ALL
    SELECT 1 FROM simulation_outputs o JOIN simulation_runs r ON r.world_id=o.world_id AND r.id=o.run_id
      JOIN simulation_experiments x ON x.world_id=r.world_id AND x.id=r.experiment_id
      LEFT JOIN facts p ON p.world_id=o.world_id AND p.id=o.fact_id LEFT JOIN events e ON e.world_id=o.world_id AND e.id=o.event_id
    WHERE r.state<>'accepted' OR r.accepted_revision<=coalesce(x.basis_revision,0)
      OR (p.id IS NOT NULL AND (p.branch_id<>x.branch_id OR p.created_rev<>r.accepted_revision OR p.canon_status<>'canon'))
      OR (e.id IS NOT NULL AND e.branch_id<>x.branch_id)
    UNION ALL
    SELECT 1 FROM simulation_rule_sets s LEFT JOIN simulation_rule_versions v ON v.world_id=s.world_id AND v.rule_set_id=s.id
    GROUP BY s.world_id,s.id HAVING coalesce(max(v.version),-1)<>count(v.id)
    LIMIT 1`).get()) reject('推演沙盒的世界线、基线、规则版本或采纳历史不一致')

  const bindings=db.prepare('SELECT * FROM simulation_bindings WHERE world_id=? AND experiment_id=? ORDER BY variable_key')
  const fieldFact=db.prepare('SELECT * FROM facts WHERE world_id=? AND id=?')
  const outputs=db.prepare(`SELECT kind,count(*) AS n FROM simulation_outputs WHERE world_id=? AND run_id=? GROUP BY kind`)
  const versions=db.prepare('SELECT program_json FROM simulation_rule_versions WHERE world_id=? AND id=?')
  const runs=db.prepare('SELECT * FROM simulation_runs WHERE world_id=? AND experiment_id=? ORDER BY id')
  try {
    // Backups from schema 8 and 9 are verified before migration and lack the lifecycle columns.
    for(const set of db.prepare('SELECT * FROM simulation_rule_sets').iterate()) {
      if('version' in set)sequenceSchema.parse(set.version)
    }
    for(const item of db.prepare('SELECT program_json FROM simulation_rule_versions').iterate()) {
      if(!normalizeProgram(json(item.program_json)).rules.length)reject('推演模板未包含规则')
    }
    for(const exp of db.prepare('SELECT * FROM simulation_experiments ORDER BY id').iterate()) {
      if('version' in exp) {
        sequenceSchema.parse(exp.version)
        if(exp.archived_at!==null)z.iso.datetime().parse(exp.archived_at)
      }
      const inputs=bindings.all(exp.world_id!,exp.id!)
      if(inputs.length>limits.variables)reject('推演输入数量超出限制')
      const vars=inputs.map(row=>({key:variableKey.parse(row.variable_key),value:scalar.parse(json(row.initial_json))}))
      for(const [i,entry] of inputs.entries()) {
        if(entry.base_fact_id===null)continue
        const data=fieldFact.get(exp.world_id!,entry.base_fact_id!)
        if(!data||scalarOf(fact(data as unknown as Parameters<typeof fact>[0]))!==vars[i]!.value) {
          reject('推演的冻结值与所引用的事实不符')
        }
      }
      const base=Number(exp.start_tick), size=Number(exp.step_ticks)
      const at=(n:number)=>base+size*n
      for(const row of runs.iterate(exp.world_id!,exp.id!)) {
        const config=executionConfig.parse(json(row.config_json)), prog=normalizeProgram(json(row.program_json))
        const trace=traceShape.parse(json(row.result_json))
        const knownRules=new Set(prog.rules.map(rule=>rule.name))
        const variables=new Map(vars.map(value=>[value.key,value.value]))
        const writes=new Map<string,number>()
        const edits=new Set<string>()
        const boundKeys=new Set(inputs.filter(item=>item.base_fact_id!==null).map(item=>String(item.variable_key)))
        let prior=0,projected=0,changed=0
        if(!Number.isSafeInteger(at(config.steps))||!Number.isSafeInteger(at(trace.executionSteps))||
          trace.endTick!==at(trace.executionSteps)||trace.executionSteps>config.steps||
          (trace.endReason==='completed'&&trace.executionSteps!==config.steps)||
          (trace.endReason==='condition'&&!prog.stopWhen)||
          JSON.stringify(trace.initial)!==JSON.stringify(vars)||
          ((config.mode==='manual')&&(prog.rules.length||prog.stopWhen))||
          (config.mode!=='manual'&&!prog.rules.length)||
          (config.mode==='rules'&&(config.manual.length||config.events.length))||
          numericKeys(prog).some(key=>typeof variables.get(key)!=='number')) reject('推演运行输入或终止条件不合法')
        if(row.rule_version_id!==null) {
          const origin=versions.get(row.world_id!,row.rule_version_id!)
          if(!origin||JSON.stringify(normalizeProgram(json(origin.program_json)))!==JSON.stringify(prog)) {
            reject('推演记录与所选规则版本不符')
          }
        }
        if(row.builtin_key!==null) {
          const template=builtins.find(template=>template.key===row.builtin_key)
          if(!template||JSON.stringify(normalizeProgram(template.program))!==JSON.stringify(prog)) {
            reject('推演记录与所选内置模板不符')
          }
        }
        for(const edit of config.manual){
          const key=edit.step+'/'+edit.key
          if(edit.step>config.steps||edits.has(key)||typeof variables.get(edit.key)!==typeof edit.value) {
            reject('推演记录中的手动输入无效')
          }
          edits.add(key)
        }
        if(config.events.some(item=>item.step>config.steps))reject('手动事件超出推演运行区间')
        for(const node of trace.timeline) {
          if(node.step<=prior||node.step>trace.executionSteps||node.tick!==at(node.step)||
            (!node.changes.length&&!node.events.length)||node.events.some(item=>item.rule!==undefined&&!knownRules.has(item.rule))) {
            reject('推演步骤或事件顺序无效')
          }
          prior=node.step; projected+=node.events.length; changed+=node.changes.length
          const seen=new Set<string>()
          for(const edit of node.changes) {
            if(seen.has(edit.key)||variables.get(edit.key)!==edit.before||edit.before===edit.after||
              typeof edit.before!==typeof edit.after)reject('推演步骤的值或类型不一致')
            seen.add(edit.key);variables.set(edit.key,edit.after)
            if(boundKeys.has(edit.key))writes.set(edit.key,(writes.get(edit.key)??0)+1)
          }
        }
        const final=[...variables].map(([key,value])=>({key,value}))
        if(changed>limits.changes||projected>limits.events||JSON.stringify(trace.final)!==JSON.stringify(final)||
          traceSignature(base,size,config,prog,trace)!==row.fingerprint) reject('推演结果摘要无效')
        if(row.state==='accepted') {
          const counts=new Map(outputs.all(row.world_id!,row.id!).map(item=>[String(item.kind),Number(item.n)]))
          const facts=[...writes.values()].reduce((n,m)=>n+m,0)
          if((!facts&&!projected)||(counts.get('fact')??0)!==facts||(counts.get('preservedPrefix')??0)!==writes.size||
            (counts.get('event')??0)!==projected) reject('推演采纳收据与结果数量不符')
        }
      }
    }
  } catch {
    reject('推演实验、规则版本、冻结值或结果校验失败')
  }
}
