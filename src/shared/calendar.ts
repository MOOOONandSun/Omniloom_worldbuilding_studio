import { z } from 'zod'
import {
  calendarLevelsSchema, definitionNameSchema, projectIdSchema,
} from './projects.js'
import type { CalendarEra, CalendarLevel, WorldCalendar } from './projects.js'
import type { Boundary } from './time.js'

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER)

const calendarNameSchema = definitionNameSchema.shape.name
const beforeEraPrefixSchema = z.string().trim().max(30).refine(
  value => !value.includes('\u0000'),
  '纪元前前缀不能包含空字符',
)
const baseTickScaleSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
const safeTickSchema = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)

export interface CalendarDateInput {
  eraId?: string
  values: number[]
  precision: number
  beforeEra?: boolean
}

export interface CalendarDateParts {
  calendarId: string
  era: CalendarEra
  beforeEra: boolean
  values: number[]
  precision: number
  subTickRemainder: number
}

export interface CalendarViewOptions {
  eraId?: string
  proleptic?: boolean
}

export interface CalendarImpact {
  calendarId: string
  factCount: number
  relationCount: number
  eventCount: number
  totalCount: number
}

interface LevelMetrics {
  unitSizes: number[]
  yearUnits: number
  yearTicks: number
}

function floorDivBig(numerator: bigint, denominator: bigint): bigint {
  let quotient = numerator / denominator
  const remainder = numerator % denominator
  if (remainder !== 0n && ((remainder < 0n) !== (denominator < 0n))) {
    quotient -= 1n
  }
  return quotient
}

function assertSafeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label}必须是安全整数`)
  }
}

function levelStartValue(index: number): number {
  return index <= 2 ? 1 : 0
}

function computeLevelMetrics(levels: readonly CalendarLevel[], baseTickScale = 1): LevelMetrics {
  if (!Number.isSafeInteger(baseTickScale) || baseTickScale < 1) {
    throw new RangeError('基准刻度倍率必须是正安全整数')
  }
  const parsed = calendarLevelsSchema.safeParse(levels)
  if (!parsed.success) {
    throw new RangeError(parsed.error.issues[0]?.message ?? '时间层级定义无效')
  }
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i]!
    if (level.lengths !== undefined && levels[i + 1]?.lengths !== undefined) {
      throw new RangeError('相邻时间层级不能同时配置不定长序列')
    }
  }

  const count = levels.length
  const unitSizesBig = new Array<bigint>(count).fill(1n)
  unitSizesBig[count - 1] = 1n

  for (let i = count - 2; i >= 0; i--) {
    const current = levels[i]!
    const child = levels[i + 1]!
    if (child.lengths !== undefined) {
      let sum = 0n
      for (const length of child.lengths) {
        sum += BigInt(length)
      }
      const grandChildSize = unitSizesBig[i + 2] ?? 1n
      unitSizesBig[i] = sum * grandChildSize
    } else {
      unitSizesBig[i] = BigInt(current.base) * unitSizesBig[i + 1]!
    }
    if (unitSizesBig[i]! > MAX_SAFE_BIG) {
      throw new RangeError('单年总刻度超出安全整数范围，请调小时间进制或基准倍率')
    }
  }

  const yearUnitsBig = unitSizesBig[0]!
  const yearTicksBig = yearUnitsBig * BigInt(baseTickScale)
  if (yearTicksBig > MAX_SAFE_BIG) {
    throw new RangeError('单年总刻度超出安全整数范围，请调小时间进制或基准倍率')
  }

  return {
    unitSizes: unitSizesBig.map(value => Number(value)),
    yearUnits: Number(yearUnitsBig),
    yearTicks: Number(yearTicksBig),
  }
}

export function validateCalendarLevels(levels: readonly CalendarLevel[], baseTickScale = 1): CalendarLevel[] {
  computeLevelMetrics(levels, baseTickScale)
  const seen = new Set<string>()
  for (const level of levels) {
    const trimmed = level.name.trim()
    if (seen.has(trimmed)) throw new RangeError(`时间层级名称「${trimmed}」不能重复`)
    seen.add(trimmed)
  }
  return levels.map(level => ({
    name: level.name.trim(),
    base: level.base,
    ...(level.lengths === undefined ? {} : { lengths: [...level.lengths] }),
  }))
}

export function yearTickSize(levels: readonly CalendarLevel[], baseTickScale = 1): number {
  return computeLevelMetrics(levels, baseTickScale).yearTicks
}

export function maxSafeYearSpan(calendar: Pick<WorldCalendar, 'levels' | 'baseTickScale'>): number {
  const yearTicks = yearTickSize(calendar.levels, calendar.baseTickScale)
  return Math.floor(Number.MAX_SAFE_INTEGER / yearTicks)
}

function sortedEras(calendar: WorldCalendar): CalendarEra[] {
  if (calendar.eras.length === 0) {
    throw new RangeError('历法至少需要一个纪元')
  }
  return [...calendar.eras].sort((a, b) => (a.anchorTick - b.anchorTick) || a.id.localeCompare(b.id))
}

function resolveEraForInput(calendar: WorldCalendar, eraId?: string): CalendarEra {
  const eras = sortedEras(calendar)
  if (eraId === undefined) return eras[0]!
  const found = eras.find(era => era.id === eraId)
  if (!found) throw new RangeError('指定的纪元不属于当前历法')
  return found
}

function resolveEraForTick(calendar: WorldCalendar, tick: number, options?: CalendarViewOptions): CalendarEra {
  const eras = sortedEras(calendar)
  if (options?.eraId !== undefined) {
    const found = eras.find(era => era.id === options.eraId)
    if (!found) throw new RangeError('指定的纪元不属于当前历法')
    return found
  }
  if (options?.proleptic) return eras[0]!
  let chosen = eras[0]!
  for (const era of eras) {
    if (era.anchorTick <= tick) chosen = era
    else break
  }
  return chosen
}

export function calendarToTick(calendar: WorldCalendar, input: CalendarDateInput): number {
  const metrics = computeLevelMetrics(calendar.levels, calendar.baseTickScale)
  const { levels } = calendar
  if (!Number.isInteger(input.precision) || input.precision < 0 || input.precision >= levels.length) {
    throw new RangeError(`时间精度必须在 0 到 ${levels.length - 1} 之间`)
  }
  if (input.values.length < input.precision + 1) {
    throw new RangeError('时间数值层级不足，无法换算为刻度')
  }
  const era = resolveEraForInput(calendar, input.eraId)
  const rawTop = input.values[0]!
  assertSafeInteger(rawTop, levels[0]!.name)

  if (levels.length === 1) {
    let offset: number
    if (input.beforeEra) {
      if (rawTop < 1) throw new RangeError(`纪元前的${levels[0]!.name}必须大于等于 1`)
      offset = -rawTop
    } else {
      offset = rawTop
    }
    const tickBig = BigInt(era.epochTick) + BigInt(offset) * BigInt(calendar.baseTickScale)
    if (tickBig < MIN_SAFE_BIG || tickBig > MAX_SAFE_BIG) {
      throw new RangeError('换算后的时间刻度超出安全整数范围')
    }
    return Number(tickBig)
  }

  let yearIndex: bigint
  if (input.beforeEra) {
    if (rawTop < 1) throw new RangeError(`纪元前的${levels[0]!.name}必须大于等于 1`)
    yearIndex = -BigInt(rawTop)
  } else if (!calendar.hasYearZero) {
    if (rawTop < 1) throw new RangeError(`无 0 ${levels[0]!.name}历法的${levels[0]!.name}份必须大于等于 1，纪元前请开启纪元前标记`)
    yearIndex = BigInt(rawTop) - 1n
  } else {
    yearIndex = BigInt(rawTop) - 1n
  }

  let inYearAtomic = 0n
  const indices: number[] = [0]
  for (let i = 1; i <= input.precision; i++) {
    const val = input.values[i]!
    const level = levels[i]!
    const parent = levels[i - 1]!
    assertSafeInteger(val, level.name)
    const startVal = levelStartValue(i)
    const parentIdx = indices[i - 1]!
    const count = parent.lengths !== undefined ? parent.lengths[parentIdx]! : parent.base
    const maxVal = startVal + count - 1
    if (val < startVal || val > maxVal) {
      throw new RangeError(`${level.name}必须在 ${startVal} 到 ${maxVal} 之间`)
    }
    const idx = val - startVal
    indices.push(idx)

    if (level.lengths !== undefined) {
      let prefix = 0n
      for (let k = 0; k < idx; k++) {
        prefix += BigInt(level.lengths[k]!)
      }
      const childSize = BigInt(metrics.unitSizes[i + 1]!)
      inYearAtomic += prefix * childSize
    } else {
      inYearAtomic += BigInt(idx) * BigInt(metrics.unitSizes[i]!)
    }
  }

  const totalAtomic = yearIndex * BigInt(metrics.yearUnits) + inYearAtomic
  const tickBig = BigInt(era.epochTick) + totalAtomic * BigInt(calendar.baseTickScale)
  if (tickBig < MIN_SAFE_BIG || tickBig > MAX_SAFE_BIG) {
    throw new RangeError('换算后的时间刻度超出安全整数范围')
  }
  return Number(tickBig)
}

export function tickToCalendar(
  calendar: WorldCalendar,
  tick: number,
  precision = Math.min(2, calendar.levels.length - 1),
  options?: CalendarViewOptions,
): CalendarDateParts {
  assertSafeInteger(tick, '时间刻度')
  const metrics = computeLevelMetrics(calendar.levels, calendar.baseTickScale)
  const { levels } = calendar
  const clampedPrecision = Math.max(0, Math.min(levels.length - 1, Math.trunc(precision)))
  const era = resolveEraForTick(calendar, tick, options)
  const scaleBig = BigInt(calendar.baseTickScale)
  const deltaTicks = BigInt(tick) - BigInt(era.epochTick)
  const atomicDelta = floorDivBig(deltaTicks, scaleBig)
  const subTickRemainder = Number(deltaTicks - atomicDelta * scaleBig)

  if (levels.length === 1) {
    return {
      calendarId: calendar.id,
      era,
      beforeEra: false,
      values: [Number(atomicDelta)],
      precision: 0,
      subTickRemainder,
    }
  }

  const yearUnitsBig = BigInt(metrics.yearUnits)
  const yearIndex = floorDivBig(atomicDelta, yearUnitsBig)
  let rem = Number(atomicDelta - yearIndex * yearUnitsBig)

  let beforeEra = false
  let displayYear: number
  if (yearIndex >= 0n) {
    displayYear = Number(yearIndex + 1n)
  } else if (!calendar.hasYearZero) {
    beforeEra = true
    displayYear = Number(-yearIndex)
  } else {
    displayYear = Number(yearIndex + 1n)
  }

  const values: number[] = [displayYear]
  for (let i = 1; i < levels.length; i++) {
    const level = levels[i]!
    const startVal = levelStartValue(i)
    if (level.lengths !== undefined) {
      const childSize = metrics.unitSizes[i + 1]!
      let matched = level.lengths.length - 1
      for (let k = 0; k < level.lengths.length; k++) {
        const span = level.lengths[k]! * childSize
        if (rem < span) {
          matched = k
          break
        }
        rem -= span
      }
      values.push(matched + startVal)
    } else {
      const unitSize = metrics.unitSizes[i]!
      const idx = Math.floor(rem / unitSize)
      rem -= idx * unitSize
      values.push(idx + startVal)
    }
  }

  return {
    calendarId: calendar.id,
    era,
    beforeEra,
    values,
    precision: clampedPrecision,
    subTickRemainder,
  }
}

export function slotBounds(calendar: WorldCalendar, tick: number, precision: number): { start: number; end: number } {
  assertSafeInteger(tick, '时间刻度')
  const metrics = computeLevelMetrics(calendar.levels, calendar.baseTickScale)
  const { levels } = calendar
  const clampedPrecision = Math.max(0, Math.min(levels.length - 1, Math.trunc(precision)))
  const parts = tickToCalendar(calendar, tick, clampedPrecision)
  const start = calendarToTick(calendar, {
    eraId: parts.era.id,
    values: parts.values,
    precision: clampedPrecision,
    beforeEra: parts.beforeEra,
  })

  let slotAtomic: bigint
  const level = levels[clampedPrecision]!
  if (clampedPrecision === levels.length - 1) {
    slotAtomic = 1n
  } else if (level.lengths !== undefined) {
    const idx = parts.values[clampedPrecision]! - levelStartValue(clampedPrecision)
    slotAtomic = BigInt(level.lengths[idx]!) * BigInt(metrics.unitSizes[clampedPrecision + 1]!)
  } else {
    slotAtomic = BigInt(metrics.unitSizes[clampedPrecision]!)
  }

  const endBig = BigInt(start) + slotAtomic * BigInt(calendar.baseTickScale)
  const end = endBig > MAX_SAFE_BIG ? Number.MAX_SAFE_INTEGER : Number(endBig)
  return { start, end }
}

function isStandardClockTail(levels: readonly CalendarLevel[]): boolean {
  if (levels.length < 4) return false
  if (levels[3]?.name !== '时') return false
  if (levels[4] && levels[4].name !== '分') return false
  if (levels[5] && levels[5].name !== '秒') return false
  return true
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0')
}

function inferDisplayPrecision(parts: CalendarDateParts, levels: readonly CalendarLevel[]): number {
  if (levels.length === 1) return 0
  const baseDefault = Math.min(2, levels.length - 1)
  for (let i = levels.length - 1; i > baseDefault; i--) {
    if ((parts.values[i] ?? 0) !== 0) return i
  }
  return baseDefault
}

export function formatCalendarDate(
  calendar: WorldCalendar,
  tick: number,
  precision?: number,
  options?: CalendarViewOptions,
): string {
  const { levels } = calendar
  const requestedPrecision = precision === undefined ? levels.length - 1 : precision
  const parts = tickToCalendar(calendar, tick, requestedPrecision, options)
  const displayPrecision = precision === undefined ? inferDisplayPrecision(parts, levels) : parts.precision

  const isDefaultSingleEra = calendar.eras.length === 1 && calendar.eras[0]?.name === '纪元'
  let eraPrefix = ''
  if (parts.beforeEra) {
    eraPrefix = isDefaultSingleEra
      ? calendar.beforeEraPrefix
      : `${parts.era.name}${calendar.beforeEraPrefix}`
  } else if (!isDefaultSingleEra) {
    eraPrefix = `${parts.era.name} `
  }

  if (levels.length === 1) {
    return `${eraPrefix}${parts.values[0]} ${levels[0]!.name}`
  }

  const highEnd = Math.min(displayPrecision, 2)
  let highPart = ''
  for (let i = 0; i <= highEnd; i++) {
    highPart += `${parts.values[i]}${levels[i]!.name}`
  }

  if (displayPrecision <= 2) {
    return `${eraPrefix}${highPart}`
  }

  let lowPart = ''
  if (isStandardClockTail(levels)) {
    const segments: string[] = []
    for (let i = 3; i <= displayPrecision; i++) {
      segments.push(padTwo(parts.values[i]!))
    }
    lowPart = displayPrecision === 3 ? `${segments[0]}:00` : segments.join(':')
  } else {
    for (let i = 3; i <= displayPrecision; i++) {
      lowPart += `${parts.values[i]}${levels[i]!.name}`
    }
  }

  return `${eraPrefix}${highPart} ${lowPart}`
}

export function formatCalendarInterval(
  calendar: WorldCalendar,
  from: Boundary,
  to: Boundary,
  pro = false,
): string {
  const formatBound = (bound: Boundary, edge: 'from' | 'to'): string => {
    if (bound.kind === 'known') {
      return formatCalendarDate(calendar, bound.tick, bound.precision ?? 0)
    }
    if (bound.kind === 'unknown') return '未知'
    if (pro) return edge === 'from' ? '-∞' : '+∞'
    return edge === 'from' ? '最初' : '无尽'
  }

  if (pro) {
    return `[${formatBound(from, 'from')}, ${formatBound(to, 'to')})`
  }
  if (from.kind === 'unbounded' && to.kind === 'unbounded') return '全程有效'
  if (from.kind === 'unknown' && to.kind === 'unknown') return '时间待定'
  if (from.kind === 'known' && to.kind === 'unbounded') return `${formatBound(from, 'from')} 起`
  if (from.kind === 'unbounded' && to.kind === 'known') return `${formatBound(to, 'to')} 前`
  if (from.kind === 'known' && to.kind === 'known') {
    return `${formatBound(from, 'from')} 至 ${formatBound(to, 'to')} 前`
  }
  return `${formatBound(from, 'from')} 至 ${formatBound(to, 'to')}`
}

export const createCalendarSchema = z.strictObject({
  name: calendarNameSchema,
  isDefault: z.boolean().optional().default(false),
  baseTickScale: baseTickScaleSchema.optional().default(1),
  hasYearZero: z.boolean().optional().default(false),
  beforeEraPrefix: beforeEraPrefixSchema.optional().default('前'),
  levels: calendarLevelsSchema,
  initialEra: z.strictObject({
    name: calendarNameSchema.optional().default('纪元'),
    anchorTick: safeTickSchema.optional().default(0),
    epochTick: safeTickSchema.optional(),
    anchorEventId: projectIdSchema.nullable().optional().default(null),
  }).optional(),
}).superRefine((data, ctx) => {
  if (data.initialEra?.epochTick !== undefined && data.initialEra.epochTick > data.initialEra.anchorTick) {
    ctx.addIssue({
      code: 'custom',
      path: ['initialEra', 'epochTick'],
      message: '纪元零点刻度不能大于启用锚点刻度',
    })
  }
  try {
    validateCalendarLevels(data.levels, data.baseTickScale)
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: ['levels'],
      message: error instanceof Error ? error.message : '时间层级定义无效',
    })
  }
})

export const updateCalendarSchema = z.strictObject({
  name: calendarNameSchema.optional(),
  isDefault: z.boolean().optional(),
  baseTickScale: baseTickScaleSchema.optional(),
  hasYearZero: z.boolean().optional(),
  beforeEraPrefix: beforeEraPrefixSchema.optional(),
  levels: calendarLevelsSchema.optional(),
  confirmRecalculate: z.boolean().optional(),
}).refine(
  data => data.name !== undefined || data.isDefault !== undefined || data.baseTickScale !== undefined ||
    data.hasYearZero !== undefined || data.beforeEraPrefix !== undefined || data.levels !== undefined,
  '请提交至少一项修改',
)

export const createEraSchema = z.strictObject({
  name: calendarNameSchema,
  anchorTick: safeTickSchema,
  epochTick: safeTickSchema.optional(),
  anchorEventId: projectIdSchema.nullable().optional().default(null),
}).refine(
  data => data.epochTick === undefined || data.epochTick <= data.anchorTick,
  { path: ['epochTick'], message: '纪元零点刻度不能大于启用锚点刻度' },
)

export const updateEraSchema = z.strictObject({
  name: calendarNameSchema.optional(),
  anchorTick: safeTickSchema.optional(),
  epochTick: safeTickSchema.optional(),
  anchorEventId: projectIdSchema.nullable().optional(),
}).refine(
  data => data.name !== undefined || data.anchorTick !== undefined ||
    data.epochTick !== undefined || data.anchorEventId !== undefined,
  '请提交至少一项修改',
)

export type CreateCalendar = z.infer<typeof createCalendarSchema>
export type UpdateCalendar = z.infer<typeof updateCalendarSchema>
export type CreateEra = z.infer<typeof createEraSchema>
export type UpdateEra = z.infer<typeof updateEraSchema>
