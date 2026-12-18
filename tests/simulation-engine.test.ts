import { expect, it } from 'vitest'
import { executionConfig } from '../src/shared/simulation.js'
import { execute, normalizeProgram, numericKeys } from '../src/server/v04/engine.js'
import { templates } from '../src/server/v04/store.js'

it('规范化数值变量、按手动后规则的顺序执行，并在满足终止条件时停止',()=>{
  const p=normalizeProgram({rules:[
    {name:'入库',set:{key:'stock',value:{op:'add',left:{variable:'stock'},right:{variable:'delta'}}}},
    {name:'到货',when:{op:'gte',left:{variable:'stock'},right:10},event:{title:'货物抵港'}},
  ],stopWhen:{op:'gte',left:{variable:'stock'},right:10}})
  expect(numericKeys(p)).toEqual(['delta','stock'])
  const config=executionConfig.parse({mode:'mixed',steps:4,manual:[{step:2,key:'stock',value:8}],
    events:[{step:1,title:'仓库启用'}]})
  const input=[{key:'stock',value:1},{key:'delta',value:2}]
  const {trace,fingerprint}=execute(0,5,input,config,p)
  expect(trace).toMatchObject({executionSteps:2,endTick:10,endReason:'condition',final:[{key:'delta',value:2},{key:'stock',value:10}],
    timeline:[
      {step:1,tick:5,changes:[{key:'stock',before:1,after:3}],events:[{title:'仓库启用'}]},
      {step:2,tick:10,changes:[{key:'stock',before:3,after:10}],events:[{title:'货物抵港',rule:'到货'}]},
    ]})
  expect(execute(0,5,input.slice().reverse(),config,p).fingerprint).toBe(fingerprint)
})
it('同种子的内置产出模板给出相同步骤和摘要，不同种子改变结果',()=>{
  const p=templates().find(value=>value.key==='variable-yield')!.program
  const values=[{key:'low',value:0},{key:'high',value:2000},{key:'total',value:0}]
  const input=executionConfig.parse({mode:'rules',steps:6,seed:751})
  const original=execute(50,3,values,input,p)
  expect(execute(50,3,values,input,p)).toEqual(original)
  expect(execute(50,3,values,{...input,seed:5555},p).trace.final).not.toEqual(original.trace.final)
})
it('限制语法、深度、数值和时钟；拒绝零除、未声明变量、单步重复输入',()=>{
  const add=(value:unknown)=>({rules:[{name:'保存',set:{key:'x',value}}]})
  const values=[{key:'x',value:1}]
  const opts=executionConfig.parse({mode:'rules',steps:2})
  expect(()=>normalizeProgram(add('1+1'))).toThrow(/公式/)
  expect(()=>normalizeProgram(add({op:'outside',left:1,right:2}))).toThrow(/公式/)
  let deep:unknown=1
  for(let i=0;i<16;i++)deep={op:'abs',value:deep}
  expect(()=>normalizeProgram(add(deep))).toThrow(/深度/)
  expect(()=>execute(0,1,values,opts,normalizeProgram(add({op:'div',left:3,right:0})))).toThrow(/除以零/)
  expect(()=>execute(0,1,values,opts,normalizeProgram(add({variable:'missing'})))).toThrow(/已有数值变量/)
  expect(()=>execute(0,1,values,opts,normalizeProgram(add({op:'mul',left:999999,right:999999999})))).toThrow(/数值太大/)
  expect(()=>execute(Number.MAX_SAFE_INTEGER-1,1,values,opts,normalizeProgram(add(1)))).toThrow(/安全整数/)
  const manual=executionConfig.parse({mode:'manual',steps:2,manual:[{step:1,key:'x',value:2},{step:1,key:'x',value:3}]})
  expect(()=>execute(0,1,values,manual,{rules:[]})).toThrow(/不能.*两次/)
  expect(()=>execute(0,1,values,{...manual,manual:[{step:1,key:'x',value:false}]},{rules:[]})).toThrow(/类型/)
})
it('在限制内记录事件，超过累计上限不返回部分结果',()=>{
  const p=normalizeProgram({rules:[{name:'事件一',event:{title:'事件一'}},{name:'事件二',event:{title:'事件二'}}]})
  const opts=executionConfig.parse({mode:'rules',steps:60})
  expect(execute(0,1,[],opts,p).trace.timeline).toHaveLength(60)
  expect(()=>execute(0,1,[],{...opts,steps:61},p)).toThrow(/结果过多/)
})
