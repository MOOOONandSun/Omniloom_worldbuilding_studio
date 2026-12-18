import { z } from 'zod'
import type { EventTiming } from './history.js'
import { archiveEntitySchema, projectIdSchema } from './projects.js'
import { canonStatusSchema, precisionSchema, sequenceSchema, tickSchema } from './time.js'

export const eventLimits = { title: 120, description: 100_000, source: 120, participants: 100 }

const fields = {
  title: z.string().trim().min(1, '请填写事件标题。').max(eventLimits.title),
  description: z.string().max(eventLimits.description),
  startTick: tickSchema,
  startPrecision: precisionSchema.default(0),
  endTick: tickSchema.nullable(),
  endPrecision: precisionSchema.nullable().optional(),
  locationId: projectIdSchema.nullable(),
  source: z.string().trim().max(eventLimits.source),
  canonStatus: canonStatusSchema,
  participantIds: z.array(projectIdSchema).max(eventLimits.participants).transform(ids => [...new Set(ids)]),
}
const increasing = (event: { startTick: number; endTick: number | null }) =>
  event.endTick === null || event.startTick < event.endTick
const intervalMessage = { path: ['endTick'], message: '结束刻度必须大于起点。' }
const validEndPrecision = (event: { endTick: number | null; endPrecision?: number | null }) =>
  event.endTick !== null || event.endPrecision === undefined || event.endPrecision === null
const endPrecisionMessage = { path: ['endPrecision'], message: '未设置结束时间时不能指定结束精度。' }

function normalizePrecision<T extends { startPrecision: number; endTick: number | null; endPrecision?: number | null }>(event: T) {
  return {
    ...event,
    endPrecision: event.endTick === null ? null : (event.endPrecision ?? event.startPrecision),
  }
}

export const eventInputSchema = z.strictObject(fields)
  .refine(increasing, intervalMessage)
  .refine(validEndPrecision, endPrecisionMessage)
  .transform(normalizePrecision)
export const eventCreateSchema = z.strictObject({ ...fields, id: projectIdSchema.optional() })
  .refine(increasing, intervalMessage)
  .refine(validEndPrecision, endPrecisionMessage)
  .transform(normalizePrecision)
export const eventUpdateSchema = z.strictObject({ ...fields, expectedVersion: sequenceSchema })
  .refine(increasing, intervalMessage)
  .refine(validEndPrecision, endPrecisionMessage)
  .transform(normalizePrecision)
export const archiveEventSchema = archiveEntitySchema

export type EventInput = z.input<typeof eventInputSchema>
export type ArchiveEvent = z.infer<typeof archiveEventSchema>
export type EventSummary = Pick<EventInput, 'title' | 'startTick' | 'endTick' | 'canonStatus'> & {
  id: string
  timing?: EventTiming
  startPrecision: number
  endPrecision: number | null
  archivedAt: string | null
}
export type EventDetail = Omit<EventInput, 'startPrecision' | 'endPrecision'> & {
  id: string
  version: number
  startPrecision: number
  endPrecision: number | null
  archivedAt: string | null
}
