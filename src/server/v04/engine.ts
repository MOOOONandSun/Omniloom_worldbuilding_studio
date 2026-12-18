import { z } from 'zod'
import { comparison, experimentNote, experimentTitle, formulaOperator, formulaUnary,
  simulationEngineVersion, simulationLimits as limits, variableKey } from '../../shared/simulation.js'
import type { Condition, ExecutionConfig, Formula, Program, ProjectedEvent, SimulationRule,
  Trace } from '../../shared/simulation.js'
import { fail, signature } from '../history/statements.js'

const ruleShape = z.strictObject({
  name: experimentTitle,
  when: z.unknown().optional(),
  set: z.strictObject({ key: variableKey, value: z.unknown() }).optional(),
  event: z.strictObject({title:experimentTitle,description:experimentNote.default('')}).optional(),
})
const programShape = z.strictObject({ rules: z.array(ruleShape).max(limits.rules), stopWhen: z.unknown().optional() })
const maxTick=BigInt(Number.MAX_SAFE_INTEGER)
const bad = (): never => fail(422,'SIM_INVALID_FORMULA','公式只允许指定的数字、变量、时钟和运算符，并受深度及大小限制')

function object(raw: unknown) {
  if(!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad()
  return raw as Record<string,unknown>
}
function exact(obj:Record<string,unknown>, keys:string[]) {
  if(Object.keys(obj).length !== keys.length || !keys.every(key=>Object.hasOwn(obj,key))) bad()
}
function number(value:number) {
  if(!Number.isFinite(value)||Math.abs(value)>limits.absNumber) {
    fail(422,'SIM_NUMBER_LIMIT','数值太大或不是有限数，请调整公式和变量')
  }
  return value===0?0:value
}
function formula(raw:unknown, budget={ count:0 }, depth=0):Formula {
  if(++budget.count>limits.astNodes || depth>limits.astDepth) return bad()
  if(typeof raw==='number') return number(raw)
  const obj=object(raw)
  if(Object.hasOwn(obj,'variable')) {
    exact(obj,['variable'])
    const name=variableKey.safeParse(obj.variable)
    if(!name.success)return bad()
    return {variable:name.data}
  }
  if(Object.hasOwn(obj,'clock')) {
    exact(obj,['clock'])
    if(obj.clock!=='tick'&&obj.clock!=='step')return bad()
    return {clock:obj.clock}
  }
  const unary=formulaUnary.safeParse(obj.op)
  if(unary.success) {
    exact(obj,['op','value'])
    return {op:unary.data,value:formula(obj.value,budget,depth+1)}
  }
  const binary=formulaOperator.safeParse(obj.op)
  if(!binary.success)return bad()
  exact(obj,['op','left','right'])
  return {op:binary.data,left:formula(obj.left,budget,depth+1),right:formula(obj.right,budget,depth+1)}
}
function condition(raw:unknown):Condition {
  const obj=object(raw), op=comparison.safeParse(obj.op)
  exact(obj,['op','left','right'])
  if(!op.success)return bad()
  const budget={count:0}
  return {op:op.data,left:formula(obj.left,budget),right:formula(obj.right,budget)}
}
export function normalizeProgram(raw:unknown):Program {
  const input=programShape.safeParse(raw)
  if(!input.success)fail(422,'SIM_INVALID_PROGRAM','规则应使用名称、条件、写入或事件，最多 20 条')
  const names=new Set<string>()
  const rules:SimulationRule[]=input.data.rules.map(rule=>{
    if(names.has(rule.name)||(!rule.set&&!rule.event))fail(422,'SIM_INVALID_PROGRAM','规则名称不能重复，且每条至少写入一个值或生成一个事件')
    names.add(rule.name)
    return {name:rule.name,
      ...(rule.when===undefined?{}:{when:condition(rule.when)}),
      ...(rule.set?{set:{key:rule.set.key,value:formula(rule.set.value)}}:{}),
      ...(rule.event?{event:rule.event}:{})}
  })
  return {rules,...(input.data.stopWhen===undefined?{}:{stopWhen:condition(input.data.stopWhen)})}
}
export function numericKeys(program:Program) {
  const found=new Set<string>()
  function read(form:Formula) {
    if(typeof form==='number'||'clock' in form)return
    if('variable' in form){found.add(form.variable);return}
    if('value' in form){read(form.value);return}
    read(form.left); read(form.right)
  }
  function check(cond:Condition|undefined) {
    if(cond){read(cond.left);read(cond.right)}
  }
  for(const rule of program.rules) {
    check(rule.when)
    if(rule.set){found.add(rule.set.key);read(rule.set.value)}
  }
  check(program.stopWhen)
  return [...found].sort()
}

type Variables=Trace['initial']
export function execute(startTick:number,stepTicks:number,variables:Variables, config:ExecutionConfig, program:Program) {
  const initial=[...variables].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)
  const state=new Map(initial.map(binding=>[binding.key,binding.value]))
  const last=BigInt(startTick)+BigInt(stepTicks)*BigInt(config.steps)
  if(last>maxTick||last< -maxTick) fail(422,'SIM_TICK_LIMIT','推演终点超出世界时间的安全整数范围')
  const anyRules=program.rules.length>0||!!program.stopWhen
  if(config.mode==='manual'&&anyRules)fail(422,'SIM_MODE_MISMATCH','手动模式不能附带自动规则')
  if(config.mode==='rules'&&(config.manual.length||config.events.length))fail(422,'SIM_MODE_MISMATCH','规则模式不接收手动修改或手动事件，请改为混合模式')
  if(config.mode!=='manual'&&!program.rules.length)fail(422,'SIM_RULES_REQUIRED','规则或混合模式至少要有一条规则')
  for(const key of numericKeys(program)) {
    if(typeof state.get(key)!=='number')fail(422,'SIM_NUMERIC_VARIABLE','规则需要已有数值变量：'+key)
  }
  const edited=new Set<string>()
  for(const edit of config.manual) {
    if(edit.step>config.steps)fail(422,'SIM_STEP_MISMATCH','手动操作的步数超出推演范围')
    if(!state.has(edit.key)||typeof state.get(edit.key)!==typeof edit.value) {
      fail(422,'SIM_VARIABLE_MISMATCH','手动写入的变量不存在或类型不符：'+edit.key)
    }
    const key=edit.step+'/'+edit.key
    if(edited.has(key))fail(422,'SIM_DUPLICATE_EDIT','同一步不能对同一个变量安排两次手动修改')
    edited.add(key)
  }
  for(const event of config.events) if(event.step>config.steps)fail(422,'SIM_STEP_MISMATCH','手动事件的步数超出推演范围')

  let randomState=config.seed, step=0, tick=startTick
  let totalChanges=0,totalEvents=0
  const timeline:Trace['timeline']=[]
  let endReason:Trace['endReason']='completed'
  function evalFormula(form:Formula):number {
    if(typeof form==='number')return form
    if('variable' in form)return state.get(form.variable) as number
    if('clock' in form)return form.clock==='step'?step:tick
    if('value' in form) {
      const value=evalFormula(form.value)
      switch(form.op){
        case 'neg':return number(-value)
        case 'abs':return number(Math.abs(value))
        case 'floor':return number(Math.floor(value))
        case 'ceil':return number(Math.ceil(value))
        case 'round':return number(Math.round(value))
      }
    }
    const left=evalFormula(form.left),right=evalFormula(form.right)
    switch(form.op) {
      case 'add':return number(left+right)
      case 'sub':return number(left-right)
      case 'mul':return number(left*right)
      case 'div':case 'mod':
        if(right===0)fail(422,'SIM_ZERO_DIVISION','公式不能除以零或对零取余')
        return number(form.op==='div'?left/right:left%right)
      case 'min':return number(Math.min(left,right))
      case 'max':return number(Math.max(left,right))
      case 'rand': {
        const range=right-left+1
        if(!Number.isSafeInteger(left)||!Number.isSafeInteger(right)||range<1||range>0x100000000) {
          fail(422,'SIM_RANDOM_RANGE','rand 上下界必须是递增的整数，范围不能超过 2³²')
        }
        // LCG one explicitly unsigned 32-bit step. This is for repeatable fiction, not security.
        randomState=(Math.imul(randomState,1664525)+1013904223)>>>0
        return number(left+Math.floor(randomState/0x100000000*range))
      }
    }
  }
  function passes(test:Condition) {
    const left=evalFormula(test.left),right=evalFormula(test.right)
    switch(test.op) {
      case 'lt':return left<right
      case 'lte':return left<=right
      case 'eq':return left===right
      case 'ne':return left!==right
      case 'gte':return left>=right
      case 'gt':return left>right
    }
  }
  for(step=1;step<=config.steps;step++) {
    tick=Number(BigInt(startTick)+BigInt(step)*BigInt(stepTicks))
    const before=new Map(state)
    const events:ProjectedEvent[]=config.events.filter(event=>event.step===step).map(({title,description})=>({title,description}))
    for(const edit of config.manual)if(edit.step===step)state.set(edit.key,edit.value)
    for(const rule of program.rules) {
      if(rule.when&&!passes(rule.when))continue
      if(rule.set)state.set(rule.set.key,number(evalFormula(rule.set.value)))
      if(rule.event)events.push({...rule.event,rule:rule.name})
    }
    const changes=initial.flatMap(({key})=>before.get(key) === state.get(key) ? [] :
      [{key,before:before.get(key)!,after:state.get(key)!}])
    totalChanges+=changes.length;totalEvents+=events.length
    if(totalChanges>limits.changes||totalEvents>limits.events)fail(422,'SIM_RESULT_LIMIT','推演结果过多，请缩小步数或减少每步操作')
    if(changes.length||events.length)timeline.push({step,tick,changes,events})
    if(program.stopWhen&&passes(program.stopWhen)){endReason='condition';break}
  }
  const trace:Trace={executionSteps:Math.min(step,config.steps),endTick:tick,endReason,initial,
    final:initial.map(({key})=>({key,value:state.get(key)!})),timeline}
  const fingerprint=traceSignature(startTick,stepTicks,config,program,trace)
  return { trace, fingerprint }
}
export function traceSignature(startTick:number,stepTicks:number,config:ExecutionConfig,program:Program,trace:Trace) {
  return signature([simulationEngineVersion,startTick,stepTicks,config,program,trace])
}
