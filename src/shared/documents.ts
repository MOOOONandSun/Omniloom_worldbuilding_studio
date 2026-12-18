import { z } from 'zod'
import { archiveEntitySchema, projectIdSchema } from './projects.js'

export const documentLimits = { title: 120, body: 100_000, tag: 40, tags: 30, links: 100, query: 120 }
const tag = z.string().trim().min(1).max(documentLimits.tag)

export const documentInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(documentLimits.title),
  body: z.string().max(documentLimits.body),
  tags: z.array(tag).max(documentLimits.tags).transform(values => [...new Set(values)]),
  entityIds: z.array(projectIdSchema).max(documentLimits.links).transform(values => [...new Set(values)]),
})
export const documentCreateSchema = documentInputSchema.extend({ id: projectIdSchema.optional() })
export const documentUpdateSchema = documentInputSchema.extend({
  expectedVersion: z.number().int().positive(),
})
export const documentSearchSchema = z.strictObject({
  q: z.string().trim().max(documentLimits.query).default(''),
  tag: tag.optional(),
  includeDeleted: z.enum(['0', '1']).optional(),
})
export const archiveDocumentSchema = archiveEntitySchema

export type DocumentInput = z.infer<typeof documentInputSchema>
export type DocumentUpdate = z.infer<typeof documentUpdateSchema>
export type DocumentSearch = z.infer<typeof documentSearchSchema>
export type ArchiveDocument = z.infer<typeof archiveDocumentSchema>

export interface DocumentSummary {
  id: string
  title: string
  tags: string[]
  updatedAt: string
  archivedAt: string | null
}

export interface DocumentDetail extends DocumentSummary, DocumentInput {
  version: number
}
