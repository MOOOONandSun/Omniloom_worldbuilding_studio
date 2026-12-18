import { describe, expect, it } from 'vitest'
import {
  calendarToTick, createCalendarSchema, createEraSchema, formatCalendarDate, formatCalendarInterval,
  maxSafeYearSpan, slotBounds, tickToCalendar, validateCalendarLevels, yearTickSize,
} from '../src/shared/calendar.js'
import { buildCalendarLevels } from '../src/shared/projects.js'
import type { CalendarLevel, WorldCalendar } from '../src/shared/projects.js'

function makeCalendar(overrides: Partial<WorldCalendar> = {}): WorldCalendar {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: '标准历',
    isDefault: true,
    baseTickScale: 1,
    hasYearZero: false,
    beforeEraPrefix: '前',
    leapRule: 'none',
    levels: buildCalendarLevels('standard365', '年'),
    eras: [{
      id: '00000000-0000-4000-8000-000000000011',
      calendarId: '00000000-0000-4000-8000-000000000001',
      name: '纪元',
      anchorTick: 0,
      epochTick: 0,
      anchorEventId: null,
    }],
    ...overrides,
  }
}

describe('历法结构校验与刻度容量', () => {
  it('计算标准365、规则360、单级与奇幻自定义历法的年刻度及最大安全跨度', () => {
    const std = makeCalendar()
    expect(yearTickSize(std.levels)).toBe(365 * 86_400)
    expect(maxSafeYearSpan(std)).toBe(Math.floor(Number.MAX_SAFE_INTEGER / (365 * 86_400)))
    expect(maxSafeYearSpan(std)).toBeGreaterThan(285_000_000)

    const reg = makeCalendar({ levels: buildCalendarLevels('regular360', '年') })
    expect(yearTickSize(reg.levels)).toBe(360 * 86_400)

    const single = makeCalendar({ levels: buildCalendarLevels('single', '年') })
    expect(yearTickSize(single.levels)).toBe(1)
    expect(maxSafeYearSpan(single)).toBe(Number.MAX_SAFE_INTEGER)

    const fantasy: CalendarLevel[] = [
      { name: '纪', base: 4 },
      { name: '季', base: 9 },
      { name: '旬', base: 10 },
      { name: '日', base: 12 },
      { name: '刻', base: 60 },
      { name: '息', base: 1 },
    ]
    expect(yearTickSize(fantasy, 2)).toBe(4 * 9 * 10 * 12 * 60 * 2)
  })

  it('拦截重名层级、相邻不定长序列及单年总刻度安全整数溢出', () => {
    expect(() => validateCalendarLevels([
      { name: '年', base: 12 },
      { name: '年', base: 1 },
    ])).toThrow(/不能重复/)

    expect(() => validateCalendarLevels([
      { name: '年', base: 2 },
      { name: '季', base: 2, lengths: [2, 2] },
      { name: '月', base: 30, lengths: [30, 30] },
      { name: '日', base: 1 },
    ])).toThrow(/相邻时间层级不能同时配置不定长序列/)

    expect(() => validateCalendarLevels([
      { name: '年', base: 1_000_000 },
      { name: '月', base: 1_000_000 },
      { name: '日', base: 1_000_000 },
      { name: '秒', base: 1 },
    ])).toThrow(/超出安全整数范围/)

    const badSchema = createCalendarSchema.safeParse({
      name: '溢出历',
      levels: [
        { name: '年', base: 100_000_000 },
        { name: '日', base: 100_000_000 },
        { name: '秒', base: 1 },
      ],
    })
    expect(badSchema.success).toBe(false)
    expect(createEraSchema.safeParse({ name: '倒挂纪元', anchorTick: 10, epochTick: 20 }).success).toBe(false)
  })
})

describe('不等长月、精度槽与双向换算', () => {
  it('严格校验不等长月边界并精确计算各月时间槽', () => {
    const std = makeCalendar()
    const feb28 = calendarToTick(std, { values: [1, 2, 28], precision: 2 })
    const mar01 = calendarToTick(std, { values: [1, 3, 1], precision: 2 })
    expect(mar01 - feb28).toBe(86_400)

    expect(() => calendarToTick(std, { values: [1, 2, 29], precision: 2 })).toThrow(/1 到 28/)
    expect(() => calendarToTick(std, { values: [1, 2, 30], precision: 2 })).toThrow(/1 到 28/)
    expect(() => calendarToTick(std, { values: [1, 4, 31], precision: 2 })).toThrow(/1 到 30/)
    expect(() => calendarToTick(std, { values: [1, 3, 31], precision: 2 })).not.toThrow()

    const febSlot = slotBounds(std, feb28, 1)
    expect(febSlot.end - febSlot.start).toBe(28 * 86_400)
    const marSlot = slotBounds(std, mar01, 1)
    expect(marSlot.end - marSlot.start).toBe(31 * 86_400)
    const yearSlot = slotBounds(std, mar01, 0)
    expect(yearSlot.start).toBe(0)
    expect(yearSlot.end).toBe(365 * 86_400)
  })

  it('样例 6：纪元前负刻度跨越零点无断层且年内月日时分秒正序推进', () => {
    const std = makeCalendar({ hasYearZero: false })
    const minusOne = tickToCalendar(std, -1, 5)
    expect(minusOne.beforeEra).toBe(true)
    expect(minusOne.values).toEqual([1, 12, 31, 23, 59, 59])
    expect(formatCalendarDate(std, -1, 5)).toBe('前1年12月31日 23:59:59')
    expect(calendarToTick(std, { values: [1, 12, 31, 23, 59, 59], precision: 5, beforeEra: true })).toBe(-1)

    const zero = tickToCalendar(std, 0, 5)
    expect(zero.beforeEra).toBe(false)
    expect(zero.values).toEqual([1, 1, 1, 0, 0, 0])
    expect(formatCalendarDate(std, 0, 5)).toBe('1年1月1日 00:00:00')
    expect(calendarToTick(std, { values: [1, 1, 1, 0, 0, 0], precision: 5 })).toBe(0)

    const bce1Start = calendarToTick(std, { values: [1, 1, 1], precision: 2, beforeEra: true })
    expect(bce1Start).toBe(-365 * 86_400)
    expect(tickToCalendar(std, bce1Start, 5).values).toEqual([1, 1, 1, 0, 0, 0])
    expect(() => calendarToTick(std, { values: [0, 1, 1], precision: 2 })).toThrow(/无 0 年/)

    // 含 0 年天文编号模式：-1 秒为 0年12月31日 23:59:59，正年份保持不变
    const astro = makeCalendar({ hasYearZero: true })
    const astroMinusOne = tickToCalendar(astro, -1, 5)
    expect(astroMinusOne.beforeEra).toBe(false)
    expect(astroMinusOne.values).toEqual([0, 12, 31, 23, 59, 59])
    expect(calendarToTick(astro, { values: [0, 12, 31, 23, 59, 59], precision: 5 })).toBe(-1)
    expect(calendarToTick(astro, { values: [1, 1, 1], precision: 2 })).toBe(0)
  })

  it('支持改元重置元旦、年中改元沿用月日、延伸视图与格式化规则', () => {
    const reg = makeCalendar({
      levels: buildCalendarLevels('regular360', '年'),
      eras: [
        {
          id: '00000000-0000-4000-8000-000000000011',
          calendarId: '00000000-0000-4000-8000-000000000001',
          name: '旧历',
          anchorTick: 0,
          epochTick: 0,
          anchorEventId: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000012',
          calendarId: '00000000-0000-4000-8000-000000000001',
          name: '帝国历',
          anchorTick: 129 * 360 * 86_400 + 4 * 30 * 86_400 + 11 * 86_400,
          epochTick: 129 * 360 * 86_400 + 4 * 30 * 86_400 + 11 * 86_400,
          anchorEventId: null,
        },
      ],
    })
    const transitionTick = reg.eras[1]!.anchorTick
    expect(formatCalendarDate(reg, transitionTick - 1, 5)).toBe('旧历 130年5月11日 23:59:59')
    expect(formatCalendarDate(reg, transitionTick, 2)).toBe('帝国历 1年1月1日')
    expect(formatCalendarDate(reg, transitionTick, 2, { proleptic: true })).toBe('旧历 130年5月12日')
    expect(formatCalendarDate(reg, transitionTick + 14 * 3600 + 30 * 60 + 5, 5)).toBe('帝国历 1年1月1日 14:30:05')

    // 年中改元：epochTick 留在当年 1 月 1 日，anchorTick 为 5 月 1 日
    const midYearStart = 30 * 360 * 86_400
    const midYearAnchor = midYearStart + 4 * 30 * 86_400
    const midYearCal = makeCalendar({
      levels: buildCalendarLevels('regular360', '年'),
      eras: [
        { ...reg.eras[0]!, name: '平成' },
        { ...reg.eras[1]!, name: '令和', anchorTick: midYearAnchor, epochTick: midYearStart },
      ],
    })
    expect(formatCalendarDate(midYearCal, midYearAnchor - 86_400, 2)).toBe('平成 31年4月30日')
    expect(formatCalendarDate(midYearCal, midYearAnchor, 2)).toBe('令和 1年5月1日')

    // 默认单纪元（名为“纪元”）省略前缀；单级历法保留空格
    const defaultStd = makeCalendar()
    expect(formatCalendarDate(defaultStd, calendarToTick(defaultStd, { values: [130], precision: 0 }), 0)).toBe('130年')
    const singleCal = makeCalendar({ levels: buildCalendarLevels('single', '年') })
    expect(formatCalendarDate(singleCal, 130, 0)).toBe('130 年')
    expect(calendarToTick(singleCal, { values: [130], precision: 0 })).toBe(130)

    // 奇幻单位名渲染
    const fantasy = makeCalendar({
      levels: [
        { name: '纪', base: 12 },
        { name: '季', base: 30 },
        { name: '旬', base: 24 },
        { name: '日', base: 60 },
        { name: '刻', base: 60 },
        { name: '息', base: 1 },
      ],
      eras: [{ ...reg.eras[1]!, name: '第一圣朝历' }],
    })
    expect(formatCalendarDate(fantasy, transitionTick, 2)).toBe('第一圣朝历 1纪1季1旬')
    expect(formatCalendarDate(fantasy, transitionTick + 3 * 3600 + 12 * 60 + 5, 5)).toBe('第一圣朝历 1纪1季1旬 3日12刻5息')

    // 区间格式化
    const from = { kind: 'known', tick: transitionTick, precision: 2 } as const
    const to = { kind: 'known', tick: transitionTick + 86_400, precision: 2 } as const
    expect(formatCalendarInterval(reg, from, to, false)).toBe('帝国历 1年1月1日 至 帝国历 1年1月2日 前')
    expect(formatCalendarInterval(reg, from, to, true)).toBe('[帝国历 1年1月1日, 帝国历 1年1月2日)')
    expect(formatCalendarInterval(reg, { kind: 'unbounded' }, { kind: 'unbounded' }, false)).toBe('全程有效')
    expect(formatCalendarInterval(reg, { kind: 'unbounded' }, { kind: 'unbounded' }, true)).toBe('[-∞, +∞)')
  })
})
