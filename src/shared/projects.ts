import { z } from 'zod'

export const projectWriteHeader = 'x-omniloom-write'
export const projectIdSchema = z.uuid()
const name = z.string().trim().min(1).max(120).refine(value => !value.includes('\u0000'), '名称不能包含空字符')
const summary = z.string().max(10000)
export const valueKindSchema = z.enum(['text', 'number', 'boolean', 'reference'])
export const cardinalitySchema = z.enum(['single', 'multi'])
export const temporalModeSchema = z.enum(['static', 'dynamic'])
export const factValueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), value: summary }),
  z.strictObject({ kind: z.literal('number'), value: z.number().finite() }),
  z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
  z.strictObject({ kind: z.literal('reference'), value: projectIdSchema }),
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({ kind: z.literal('null') }),
])
export type FactValue = z.infer<typeof factValueSchema>

export const templateIdSchema = z.enum(['blank'])
export const calendarPresetSchema = z.enum(['standard365', 'regular360', 'single'])
export type CalendarPreset = z.infer<typeof calendarPresetSchema>

export const calendarLevelSchema = z.strictObject({
  name,
  base: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  lengths: z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1).max(1000).optional(),
})
export const calendarLevelsSchema = z.array(calendarLevelSchema).min(1).max(6).superRefine((levels, ctx) => {
  const last = levels.length - 1
  if (levels[last]!.base !== 1) {
    ctx.addIssue({ code: 'custom', path: [last, 'base'], message: '最细时间层级基准倍率必须为 1' })
  }
  if (levels[last]!.lengths !== undefined) {
    ctx.addIssue({ code: 'custom', path: [last, 'lengths'], message: '最细时间层级不能配置不定长序列' })
  }
  for (let i = 0; i < last; i++) {
    const lengths = levels[i]!.lengths
    if (lengths === undefined) continue
    if (i === 0) {
      ctx.addIssue({ code: 'custom', path: [i, 'lengths'], message: '顶层时间层级不能配置不定长序列' })
    } else if (lengths.length !== levels[i - 1]!.base) {
      ctx.addIssue({ code: 'custom', path: [i, 'lengths'], message: '不定长序列长度必须等于上级进制' })
    }
  }
})
export type CalendarLevel = z.infer<typeof calendarLevelSchema>

export function buildCalendarLevels(preset: CalendarPreset, timeUnit = '年'): CalendarLevel[] {
  if (preset === 'single') return [{ name: timeUnit, base: 1 }]
  if (preset === 'regular360') {
    return [
      { name: timeUnit, base: 12 },
      { name: '月', base: 30 },
      { name: '日', base: 24 },
      { name: '时', base: 60 },
      { name: '分', base: 60 },
      { name: '秒', base: 1 },
    ]
  }
  return [
    { name: timeUnit, base: 12 },
    { name: '月', base: 30, lengths: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] },
    { name: '日', base: 24 },
    { name: '时', base: 60 },
    { name: '分', base: 60 },
    { name: '秒', base: 1 },
  ]
}

export const createProjectSchema = z.strictObject({
  name,
  summary: summary.optional(),
  timeUnit: name.default('年'),
  templateId: templateIdSchema.default('blank'),
  calendarPreset: calendarPresetSchema.default('standard365'),
})
export const updateProjectSchema = z.strictObject({ name: name.optional(), summary: summary.optional() })
  .refine(data => Object.keys(data).length > 0, '请提交至少一项修改')
export const definitionNameSchema = z.strictObject({ name })
export const fieldOwnerSchema = z.strictObject({ kind: z.enum(['type', 'component']), id: projectIdSchema })
export const defineFieldSchema = z.strictObject({
  owner: fieldOwnerSchema, key: name, valueKind: valueKindSchema,
  cardinality: cardinalitySchema, temporalMode: temporalModeSchema,
})

const ids = z.array(projectIdSchema).max(100)
const fieldEdit = z.strictObject({
  fieldId: projectIdSchema, values: z.array(factValueSchema).max(100),
  source: name.optional(),
})
export const createEntitySchema = z.strictObject({
  label: name, typeId: projectIdSchema, componentIds: ids.optional(), staticFields: z.array(fieldEdit).max(100).optional(),
})
const entityUpdate = z.strictObject({
  label: name.optional(), typeId: projectIdSchema.optional(),
  attachComponentIds: ids.optional(), detachComponentIds: ids.optional(),
  staticFields: z.array(fieldEdit.extend({ expectedFactIds: z.array(projectIdSchema) })).max(100).optional(),
})
const hasChanges = (data: object) =>
  Object.values(data).some(value => Array.isArray(value) ? value.length > 0 : value !== undefined)
export const updateEntitySchema = entityUpdate.refine(hasChanges, '请提交至少一项修改')
const attributes = z.array(z.strictObject({
  key: name,
  value: summary.refine(value => value.trim().length > 0 && !value.includes('\u0000'), '请填写有效的属性值'),
})).max(100).optional()
export const createEntrySchema = createEntitySchema.omit({ typeId: true }).extend({ typeName: name, attributes })
export const updateEntrySchema = entityUpdate.extend({ attributes }).refine(hasChanges, '请提交至少一项修改')
export const archiveEntitySchema = z.strictObject({ archived: z.boolean() })
export const archiveProjectSchema = archiveEntitySchema

export type CreateProject = Omit<z.input<typeof createProjectSchema>, 'timeUnit'> & { timeUnit: string }
export type UpdateProject = z.infer<typeof updateProjectSchema>
export type DefineField = z.infer<typeof defineFieldSchema>
export type CreateEntity = z.infer<typeof createEntitySchema>
export type UpdateEntity = z.infer<typeof updateEntitySchema>
export type CreateEntry = z.infer<typeof createEntrySchema>
export type UpdateEntry = z.infer<typeof updateEntrySchema>
export type ArchiveEntity = z.infer<typeof archiveEntitySchema>
export type ArchiveProject = z.infer<typeof archiveProjectSchema>
export interface Project {
  id: string
  name: string
  summary: string
  timeUnit: string
  mainBranchId: string
  archivedAt: string | null
}
export interface NamedDefinition { id: string; name: string }
export interface FieldDefinition extends DefineField { id: string; displayName?: string }
export interface EntitySummary {
  id: string
  label: string
  typeId: string
  archivedAt: string | null
  componentIds: string[]
}
export interface StaticFact { id: string; fieldId: string; value: FactValue; source: string; createdRevision: number }
export interface EntityDetail extends EntitySummary { staticFacts: StaticFact[] }
export interface CalendarEra {
  id: string
  calendarId: string
  name: string
  anchorTick: number
  epochTick: number
  anchorEventId: string | null
}
export interface WorldCalendar {
  id: string
  name: string
  isDefault: boolean
  baseTickScale: number
  hasYearZero: boolean
  beforeEraPrefix: string
  leapRule: 'none'
  levels: CalendarLevel[]
  eras: CalendarEra[]
}
export interface ProjectOverview {
  project: Project
  types: NamedDefinition[]
  components: NamedDefinition[]
  fields: FieldDefinition[]
  entities: EntitySummary[]
  calendars: WorldCalendar[]
}
export interface EntryResult { detail: EntityDetail; overview: ProjectOverview }
export interface TemplatePreview {
  id: z.infer<typeof templateIdSchema>
  name: string
  summary: string
  types: string[]
  components: string[]
  fields: (Omit<DefineField, 'owner'> & { ownerName: string; ownerKind: 'type' | 'component' })[]
}
export interface ProjectError { code: string; message: string; issues?: { path: string; message: string }[] }
