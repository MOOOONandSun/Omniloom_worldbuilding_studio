import { z } from 'zod'
import type { EventSummary } from './events.js'
import { definitionNameSchema, factValueSchema, projectIdSchema as id } from './projects.js'
import type { FactValue } from './projects.js'
import { precisionSchema, sequenceSchema, tickSchema } from './time.js'
import type { Boundary, CanonStatus, RelationType } from './time.js'

export const eventTimingSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('exact') }),
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({
    kind: z.literal('range'),
    earliestTick: tickSchema, earliestPrecision: precisionSchema,
    latestTick: tickSchema, latestPrecision: precisionSchema,
  }).refine(t => t.earliestTick <= t.latestTick, { path: ['latestTick'], message: '最晚时间不能早于最早时间' }),
])
export type EventTiming = z.infer<typeof eventTimingSchema>
export const eventTimingWriteSchema = z.strictObject({ timing: eventTimingSchema, expectedVersion: sequenceSchema })

export const causeLinkSchema = z.strictObject({
  causeId: id, effectId: id, note: z.string().trim().max(1000),
}).refine(item => item.causeId !== item.effectId, '请选择两个不同的事件')
export interface CauseLink extends z.infer<typeof causeLinkSchema> { id: string }

const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('addFact'), entityId: id, fieldId: id, value: factValueSchema }),
  z.strictObject({ action: z.literal('endFact'), entityId: id, factId: id }),
  z.strictObject({ action: z.literal('replaceFact'), entityId: id, factId: id, value: factValueSchema }),
  z.strictObject({ action: z.literal('addRelation'), sourceId: id, typeId: id, targetId: id }),
  z.strictObject({ action: z.literal('endRelation'), sourceId: id, relationId: id }),
  z.strictObject({ action: z.literal('replaceRelation'), sourceId: id, relationId: id, targetId: id }),
])
export type EffectAction = z.infer<typeof actionSchema>
const quickEffect = z.strictObject({ action: z.literal('quickAddFact'), entityId: id, fieldKey: definitionNameSchema.shape.name, value: factValueSchema })
export type EffectWriteAction = EffectAction | z.infer<typeof quickEffect>
export const effectsSchema = z.strictObject({
  batchId: id, expectedVersion: sequenceSchema, expectedRevision: sequenceSchema.nullable(),
  actions: z.array(z.union([actionSchema, quickEffect])).min(1).max(20),
})
export type EffectsInput = z.infer<typeof effectsSchema>
export const previewTokenSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const confirmEffectsSchema = effectsSchema.extend({ token: previewTokenSchema })

interface RecordBase { id: string; from: Boundary; to: Boundary; canonStatus: CanonStatus; source: string }
export interface SnapshotFact extends RecordBase {
  kind: 'fact'; entityId: string; fieldId: string; value: FactValue
}
export interface SnapshotRelation extends RecordBase {
  kind: 'relation'; sourceId: string; targetId: string; typeId: string
}
export type SnapshotStatement = SnapshotFact | SnapshotRelation
export type WithoutRecordId<T = SnapshotStatement> = T extends SnapshotStatement ? Omit<T, 'id'> : never
export interface EffectImpact {
  before: SnapshotStatement | null
  retained: WithoutRecordId | null
  after: WithoutRecordId | null
}
export interface EffectPreview {
  tick: number; precision: number; token: string; changes: EffectImpact[]
  createdFields?: { id: string; key: string; typeId: string; valueKind: 'text' | 'number' | 'boolean' | 'reference' }[]
}
export interface EffectBatch {
  id: string; eventId: string; revision: number; eventVersion: number; tick: number; precision: number
  reversedRevision?: number
  changes: { kind: 'fact' | 'relation'; operation: 'add' | 'end' | 'replace'
    beforeId: string | null; retainedId: string | null; afterId: string | null }[]
}
export type TimelineEvent = EventSummary & { timing: EventTiming; hasAppliedEffects: boolean }
export interface Timeline { events: TimelineEvent[]; links: CauseLink[] }
export interface EventHistory { timing: EventTiming; latestRevision: number | null; batches: EffectBatch[] }

export const revisionRefSchema = z.number().int().nonnegative()
export const revisionPairSchema = z.strictObject({
  from: revisionRefSchema, to: revisionRefSchema, tick: tickSchema.optional(),
})
export const revisionRestoreSchema = z.strictObject({
  target: revisionRefSchema, expectedRevision: sequenceSchema, token: previewTokenSchema,
})
export interface RevisionInfo { revision: number; recordedAt: string; reason: string }
export interface RevisionDiff {
  from: number; to: number; latest: number; tick?: number
  removed: SnapshotStatement[]; added: SnapshotStatement[]
  blockers: { entityId: string; fieldId: string }[]
  token: string
}

export interface GraphEdge extends SnapshotRelation { pending: boolean }
export interface KnowledgeGraph {
  tick: number; revision: number | null; types: RelationType[]; edges: GraphEdge[]; truncated: boolean
}

export const exceptionSchema = z.strictObject({ note: z.string().trim().min(1).max(1000).nullable() })
export interface ConsistencyIssue {
  id: string
  kind: 'factConflict' | 'causalOrder' | 'effectDateChanged' | 'deletedReference'
  message: string
  entityIds: string[]
  eventIds: string[]
  statements: SnapshotStatement[]
  exception: { note: string; recordedAt: string } | null
}
export interface Checks { issues: ConsistencyIssue[]; truncated: boolean }

export const referenceLookupSchema = z.strictObject({
  entityId: id, fieldId: id.optional(), tick: tickSchema,
})
export interface ReferenceLookup {
  entityId: string; label: string; archived: boolean; tick: number
  fieldKey: string | null
  facts: { value: FactValue; conflict: boolean; source: string }[]
  pending: number
}

// Document markup is stable-ID only. The source is always preserved as text.
export function parseDynamicReferences(body: string) {
  const pattern = /\[\[资料:([0-9a-f-]{36})(?:\/([0-9a-f-]{36}))?(?:@([+-]?\d+))?\]\]/gi
  return [...body.matchAll(pattern)].flatMap(match => {
    const parsed = referenceLookupSchema.safeParse({
      entityId: match[1]?.toLowerCase(),
      fieldId: match[2]?.toLowerCase(),
      tick: match[3] === undefined ? 0 : Number(match[3]),
    })
    return parsed.success ? [{ raw: match[0], at: match.index, fixedTick: match[3] !== undefined, ...parsed.data }] : []
  })
}
