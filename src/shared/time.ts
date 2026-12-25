import { z } from 'zod'
import { definitionNameSchema, factValueSchema, projectIdSchema } from './projects.js'
import type { FactValue } from './projects.js'

export const canonStatuses = ['canon', 'draft', 'noncanon', 'abandoned'] as const
export const canonStatusSchema = z.enum(canonStatuses)
export type CanonStatus = z.infer<typeof canonStatusSchema>
export const tickSchema = z.number().int()
export const sequenceSchema = tickSchema.positive()
export const precisionSchema = z.number().int().min(0).max(5)

export const boundarySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('known'), tick: tickSchema, precision: precisionSchema.optional() }),
  z.strictObject({ kind: z.literal('unbounded') }),
  z.strictObject({ kind: z.literal('unknown') }),
])
export type Boundary = z.infer<typeof boundarySchema>

const source = definitionNameSchema.shape.name
const interval = { from: boundarySchema, to: boundarySchema }
const context = { expectedRevision: sequenceSchema.nullable(), source, canonStatus: canonStatusSchema }
export const factWriteSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('retire'), factId: projectIdSchema, expectedRevision: sequenceSchema.nullable() }),
  z.strictObject({ operation: z.literal('add'), fieldId: projectIdSchema, value: factValueSchema, ...context, ...interval }),
  z.strictObject({ operation: z.literal('quickAdd'), fieldKey: source, value: factValueSchema, ...context, ...interval }),
  z.strictObject({
    operation: z.literal('correct'), factId: projectIdSchema, value: factValueSchema,
    from: boundarySchema.optional(), to: boundarySchema.optional(), ...context,
  }),
  z.strictObject({
    operation: z.literal('change'), factId: projectIdSchema, tick: tickSchema,
    precision: precisionSchema.optional(), value: factValueSchema, ...context,
  }),
])
export const relationWriteSchema = z.strictObject({
  typeId: projectIdSchema, targetId: projectIdSchema, ...context, ...interval,
})
export const relationPatchSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('retire'), expectedRevision: sequenceSchema.nullable() }),
  z.strictObject({
    operation: z.literal('correct'), typeId: projectIdSchema, otherEntityId: projectIdSchema,
    ...context, ...interval,
  }),
])
export const relationTypeSchema = z.strictObject({
  name: source, inverseLabel: source.nullable(), symmetric: z.boolean(),
}).refine(value => !value.symmetric || value.inverseLabel === null, '对称关系使用同一个名称')

export type FactWrite = z.infer<typeof factWriteSchema>
export type RelationWrite = z.infer<typeof relationWriteSchema>
export type RelationPatch = z.infer<typeof relationPatchSchema>
export type RelationTypeWrite = z.infer<typeof relationTypeSchema>
export type RelationType = RelationTypeWrite & { id: string }

export interface Statement {
  id: string
  from: Boundary
  to: Boundary
  canonStatus: CanonStatus
  source: string
  createdRevision: number
}
export interface TimeFact extends Statement {
  fieldId: string
  fieldKey: string
  cardinality: 'single' | 'multi'
  value: FactValue
  conflict: boolean
  coarseBoundaryHint?: boolean
}
export interface TimeRelation extends Statement {
  typeId: string
  sourceId: string
  targetId: string
  otherEntityId: string
  direction: 'outgoing' | 'incoming' | 'symmetric' | 'self'
  name: string
  inverseLabel: string | null
  label: string | null
  coarseBoundaryHint?: boolean
}
export interface StateStatements {
  facts: TimeFact[]
  relations: TimeRelation[]
}
export interface EntityState extends StateStatements {
  worldId: string
  branchId: string
  entityId: string
  tick: number
  revision: number | null
  timePending: StateStatements
}
export interface TimeHistory {
  revisions: { revision: number; recordedAt: string; reason: string }[]
  facts: (TimeFact & { retiredRevision: number | null })[]
  relations: (TimeRelation & { retiredRevision: number | null })[]
  relationTypes: RelationType[]
}

export function canSplit(from: Boundary, to: Boundary, tick: number) {
  return from.kind !== 'unknown' && to.kind !== 'unknown' &&
    (from.kind === 'unbounded' || from.tick < tick) &&
    (to.kind === 'unbounded' || tick < to.tick)
}

export function parseTick(text: string): number | undefined {
  const value = Number(text)
  if (/^[+-]?\d+$/.test(text.trim()) && Number.isSafeInteger(value)) return value
}
