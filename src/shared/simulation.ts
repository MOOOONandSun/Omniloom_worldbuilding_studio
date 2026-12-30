import { z } from 'zod'
import { projectIdSchema as id } from './projects.js'
import { sequenceSchema, tickSchema as tick } from './time.js'

export const simulationLimits = {
  variables: 24, rules: 20, steps: 100, edits: 200, changes: 600, events: 120,
  astDepth: 12, astNodes: 72, absNumber: 1_000_000_000_000, stepTicks: 1_000_000_000,
} as const
export const simulationEngineVersion = 1 as const
export const variableKey = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,23}$/, '变量名以小写英文字母开头，仅含字母、数字或下划线')
export const scalar = z.union([
  z.number().min(-simulationLimits.absNumber).max(simulationLimits.absNumber).transform(value => value === 0 ? 0 : value),
  z.string().max(500), z.boolean(),
])
export type SimulationScalar = z.infer<typeof scalar>
export const experimentTitle = z.string().trim().min(1).max(120)
export const experimentNote = z.string().trim().max(4000)
const bindingMeta = { key: variableKey, unit: z.string().trim().max(24).default('') }
export const bindingInput = z.discriminatedUnion('kind', [
  z.strictObject({ ...bindingMeta, kind: z.literal('fact'), entityId: id, fieldId: id }),
  z.strictObject({ ...bindingMeta, kind: z.literal('parameter'), value: scalar }),
])
export const experimentCreate = z.strictObject({
  title: experimentTitle, note: experimentNote.default(''),
  branchId: id.optional(), basisRevision: z.number().int().nonnegative().optional(),
  startTick: tick, stepTicks: z.number().int().min(1).max(simulationLimits.stepTicks),
  bindings: z.array(bindingInput).max(simulationLimits.variables).default([]),
})
export const experimentPatch = z.strictObject({
  expectedVersion: sequenceSchema, title: experimentTitle.optional(), note: experimentNote.optional(),
}).refine(input => input.title !== undefined || input.note !== undefined, '请填写实验标题或备注')
export const ruleSetPatch = z.strictObject({
  expectedVersion: sequenceSchema, name: experimentTitle.optional(), summary: experimentNote.optional(),
}).refine(input => input.name !== undefined || input.summary !== undefined, '请填写规则集名称或说明')
export const engineMode = z.enum(['manual', 'rules', 'mixed'])
export const seed = z.number().int().min(0).max(0xffffffff)
const step = z.number().int().min(1).max(simulationLimits.steps)
export const manualEdit = z.strictObject({ step, key: variableKey, value: scalar })
export const manualEvent = z.strictObject({ step, title: experimentTitle, description: experimentNote.default('') })
export const executionConfig = z.strictObject({
  mode: engineMode, steps: step, seed: seed.default(0),
  manual: z.array(manualEdit).max(simulationLimits.edits).default([]),
  events: z.array(manualEvent).max(simulationLimits.events).default([]),
})
export const runCreate = executionConfig.extend({
  program: z.unknown().optional(),
  template: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('builtin'), key: z.string().regex(/^[a-z-]{1,60}$/) }),
    z.strictObject({ kind: z.literal('saved'), ruleVersionId: id }),
  ]).optional(),
})
export const formulaOperator = z.enum(['add','sub','mul','div','mod','min','max','rand'])
export const formulaUnary = z.enum(['neg','abs','floor','ceil','round'])
export const comparison = z.enum(['lt','lte','eq','ne','gte','gt'])
export type Formula =
  | number
  | { variable: string }
  | { clock: 'step' | 'tick' }
  | { op: z.infer<typeof formulaOperator>; left: Formula; right: Formula }
  | { op: z.infer<typeof formulaUnary>; value: Formula }
export type Condition = { op: z.infer<typeof comparison>; left: Formula; right: Formula }
export interface SimulationRule {
  name: string
  when?: Condition
  set?: { key: string; value: Formula }
  event?: { title: string; description: string }
}
export interface Program { rules: SimulationRule[]; stopWhen?: Condition }
export type ExecutionConfig = z.infer<typeof executionConfig>
export interface Change { key: string; before: SimulationScalar; after: SimulationScalar }
export interface ProjectedEvent { title: string; description: string; rule?: string }
export interface SimulationStep { step: number; tick: number; changes: Change[]; events: ProjectedEvent[] }
export interface Trace {
  executionSteps: number
  endTick: number
  endReason: 'completed' | 'condition'
  initial: { key: string; value: SimulationScalar }[]
  final: { key: string; value: SimulationScalar }[]
  timeline: SimulationStep[]
}
