import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { calendarToTick, formatCalendarDate, tickToCalendar } from '../../shared/calendar'
import type { WorldCalendar } from '../../shared/projects'
import type { EventSummary } from '../../shared/events'
import { parseTick } from '../../shared/time'
import type { Statement } from '../../shared/time'

export function defaultPrecision(calendar: WorldCalendar): number {
  return Math.min(2, Math.max(0, calendar.levels.length - 1))
}

export function fallbackCalendar(timeUnit: string): WorldCalendar {
  return {
    id: 'fallback',
    name: '默认历法',
    isDefault: true,
    baseTickScale: 1,
    hasYearZero: true,
    beforeEraPrefix: '前',
    leapRule: 'none',
    levels: [{ name: timeUnit || '年', base: 1 }],
    eras: [{ id: 'fallback-era', calendarId: 'fallback', name: '纪元', anchorTick: 0, epochTick: 0, anchorEventId: null }],
  }
}

export function formatEventTime(
  calendar: WorldCalendar,
  ev: Pick<EventSummary, 'startTick' | 'startPrecision' | 'endTick' | 'endPrecision' | 'timing'>,
): string {
  const maxP = Math.max(0, calendar.levels.length - 1)
  if (ev.timing?.kind === 'unknown') return '发生时间待定'
  if (ev.timing?.kind === 'range') return '约在 ' +
    formatCalendarDate(calendar, ev.timing.earliestTick, Math.min(maxP, ev.timing.earliestPrecision)) + ' 至 ' +
    formatCalendarDate(calendar, ev.timing.latestTick, Math.min(maxP, ev.timing.latestPrecision)) + ' 间发生'
  const sp = Math.min(ev.startPrecision ?? 0, maxP)
  const startText = formatCalendarDate(calendar, ev.startTick, sp)
  if (ev.endTick === null) return startText
  const ep = Math.min(ev.endPrecision ?? sp, maxP)
  const endText = formatCalendarDate(calendar, ev.endTick, ep)
  return `${startText} 至 ${endText} 前`
}

export function coarseBoundaryLabel(calendar: WorldCalendar, item: Statement): string {
  const precisions: number[] = []
  if (item.from.kind === 'known') precisions.push(item.from.precision ?? 0)
  if (item.to.kind === 'known') precisions.push(item.to.precision ?? 0)
  if (!precisions.length) return '边界精度较粗'
  const coarsest = Math.min(...precisions)
  const unitName = calendar.levels[Math.min(coarsest, calendar.levels.length - 1)]?.name
  return unitName ? `边界仅精确到${unitName}` : '边界精度较粗'
}

export interface CalendarDateChange {
  tick: number | null
  precision: number
  error?: string
}

interface Props {
  calendar: WorldCalendar
  tick: number | null
  precision: number
  onChange: (next: CalendarDateChange) => void
  pro?: boolean
  label?: string
  hint?: string
  disabled?: boolean
  compact?: boolean
  allowPrecisionChange?: boolean
}

function defaultLevelValue(index: number): string {
  return index <= 2 ? '1' : '0'
}

function precisionOptions(calendar: WorldCalendar, activePrecision: number): { value: number; label: string }[] {
  const { levels } = calendar
  if (levels.length <= 1) return []
  const candidates: { value: number; label: string }[] = []
  candidates.push({ value: 0, label: '仅' + levels[0]!.name })
  if (levels.length >= 2) candidates.push({ value: 1, label: levels[0]!.name + levels[1]!.name })
  if (levels.length >= 3) candidates.push({ value: 2, label: levels[0]!.name + levels[1]!.name + levels[2]!.name })
  if (levels.length === 4 || activePrecision === 3) {
    if (levels[3]) candidates.push({ value: 3, label: '精确到' + levels[3].name })
  }
  if (levels.length >= 5) candidates.push({ value: 4, label: levels[3]!.name + levels[4]!.name })
  if (levels.length >= 6) candidates.push({ value: 5, label: levels[3]!.name + levels[4]!.name + levels[5]!.name })
  return candidates
}

function buildStateFromTick(calendar: WorldCalendar, tick: number | null, precision: number) {
  const clamped = Math.max(0, Math.min(calendar.levels.length - 1, Math.trunc(precision)))
  if (tick !== null && Number.isSafeInteger(tick)) {
    const parts = tickToCalendar(calendar, tick, clamped)
    return {
      eraId: parts.era.id,
      beforeEra: parts.beforeEra,
      rawValues: calendar.levels.map((_, idx) => String(parts.values[idx] ?? defaultLevelValue(idx))),
      precision: clamped,
      error: '',
    }
  }
  const firstEra = calendar.eras[0]?.id ?? ''
  return {
    eraId: firstEra,
    beforeEra: false,
    rawValues: calendar.levels.map((_, idx) => (calendar.levels.length === 1 && idx === 0 ? '' : defaultLevelValue(idx))),
    precision: clamped,
    error: '',
  }
}

export function CalendarDateInput({
  calendar, tick, precision, onChange, pro = false, label, hint, disabled = false, compact = false, allowPrecisionChange = true,
}: Props) {
  const idPrefix = useId()
  const maxPrecision = Math.max(0, calendar.levels.length - 1)
  const clampedPropPrecision = Math.max(0, Math.min(maxPrecision, Math.trunc(precision)))

  const [local, setLocal] = useState(() => buildStateFromTick(calendar, tick, clampedPropPrecision))
  const lastEmitted = useRef<{ calendarId: string; tick: number | null; precision: number }>({
    calendarId: calendar.id,
    tick,
    precision: clampedPropPrecision,
  })

  // Re-sync local inputs when external calendar or tick/precision changes (not from our own edit)
  const calendarSig = useMemo(
    () => calendar.id + ':' + calendar.baseTickScale + ':' + calendar.hasYearZero + ':' +
      calendar.levels.map(l => l.name + '/' + l.base + '/' + (l.lengths?.join(',') ?? '')).join('|') + ':' +
      calendar.eras.map(e => e.id + '@' + e.anchorTick + '/' + e.epochTick).join('|'),
    [calendar],
  )
  const lastCalSig = useRef(calendarSig)

  useEffect(() => {
    const calChanged = lastCalSig.current !== calendarSig
    const propChanged = tick !== lastEmitted.current.tick || clampedPropPrecision !== lastEmitted.current.precision
    if (calChanged || propChanged) {
      lastCalSig.current = calendarSig
      lastEmitted.current = { calendarId: calendar.id, tick, precision: clampedPropPrecision }
      setLocal(buildStateFromTick(calendar, tick, clampedPropPrecision))
    }
  }, [calendar, calendarSig, tick, clampedPropPrecision])

  function evaluate(next: { eraId: string; beforeEra: boolean; rawValues: string[]; precision: number }) {
    const values: number[] = []
    for (let i = 0; i <= next.precision; i++) {
      const parsed = parseTick(next.rawValues[i] ?? '')
      if (parsed === undefined) {
        const msg = `请填写有效的整数${calendar.levels[i]?.name ?? '数值'}。`
        setLocal({ ...next, error: msg })
        lastEmitted.current = { calendarId: calendar.id, tick: null, precision: next.precision }
        onChange({ tick: null, precision: next.precision, error: msg })
        return
      }
      values.push(parsed)
    }
    try {
      const nextTick = calendarToTick(calendar, {
        eraId: next.eraId || calendar.eras[0]?.id,
        beforeEra: next.beforeEra,
        values,
        precision: next.precision,
      })
      setLocal({ ...next, error: '' })
      lastEmitted.current = { calendarId: calendar.id, tick: nextTick, precision: next.precision }
      onChange({ tick: nextTick, precision: next.precision })
    } catch (err) {
      const msg = err instanceof Error ? err.message : '日期格式无效，请检查各层级数值。'
      setLocal({ ...next, error: msg })
      lastEmitted.current = { calendarId: calendar.id, tick: null, precision: next.precision }
      onChange({ tick: null, precision: next.precision, error: msg })
    }
  }

  function updateLevel(index: number, raw: string) {
    const rawValues = [...local.rawValues]
    rawValues[index] = raw
    evaluate({ ...local, rawValues })
  }

  function changePrecision(nextPrecision: number) {
    const clamped = Math.max(0, Math.min(maxPrecision, nextPrecision))
    const rawValues = calendar.levels.map((_, idx) => {
      const existing = local.rawValues[idx]
      return existing !== undefined && existing !== '' ? existing : defaultLevelValue(idx)
    })
    evaluate({ ...local, rawValues, precision: clamped })
  }

  function toggleBeforeEra(checked: boolean) {
    const rawValues = [...local.rawValues]
    if (checked) {
      const top = parseTick(rawValues[0] ?? '')
      if (top === undefined || top < 1) rawValues[0] = String(Math.max(1, Math.abs(top ?? 1)))
    }
    evaluate({ ...local, beforeEra: checked, rawValues })
  }

  const pOptions = precisionOptions(calendar, local.precision)
  const previewText = !local.error && tick !== null && Number.isSafeInteger(tick)
    ? formatCalendarDate(calendar, tick, local.precision)
    : ''
  const showBeforeEraToggle = calendar.levels.length > 1 && !calendar.hasYearZero

  return <div className={'cal-input' + (compact ? ' compact' : '')}>
    {(label || hint) && <div className="cal-input-head wrap between">
      {label && <span className="field-label">{label}</span>}
      {hint && <small className="cal-hint">{hint}</small>}
    </div>}
    {allowPrecisionChange && pOptions.length > 0 && <div className="cal-precision wrap" role="group" aria-label={(label ?? '时间') + '精度'}>
      <small>精度：</small>
      {pOptions.map(opt => <button key={opt.value} type="button" disabled={disabled}
        aria-pressed={local.precision === opt.value}
        onClick={() => changePrecision(opt.value)}>
        {opt.label}
      </button>)}
    </div>}
    <div className="cal-fields wrap">
      {calendar.eras.length > 1 && <label className="cal-era-field" htmlFor={idPrefix + '-era'}>
        <span>纪元</span>
        <select id={idPrefix + '-era'} disabled={disabled} value={local.eraId}
          onChange={e => evaluate({ ...local, eraId: e.target.value })}>
          {calendar.eras.map(era => <option key={era.id} value={era.id}>{era.name}</option>)}
        </select>
      </label>}
      {showBeforeEraToggle && <label className="cal-before-era chip">
        <input type="checkbox" disabled={disabled} checked={local.beforeEra}
          onChange={e => toggleBeforeEra(e.target.checked)} />
        <span>{calendar.beforeEraPrefix || '前'}（纪元前）</span>
      </label>}
      {calendar.levels.slice(0, local.precision + 1).map((level, idx) => (
        <label key={idx} className={'cal-unit' + (idx === 0 ? ' cal-unit-top' : '')} htmlFor={idPrefix + '-l-' + idx}>
          <span>{level.name}</span>
          <input id={idPrefix + '-l-' + idx}
            disabled={disabled}
            inputMode="numeric"
            value={local.rawValues[idx] ?? ''}
            onChange={e => updateLevel(idx, e.target.value)}
            aria-invalid={!!local.error}
          />
        </label>
      ))}
    </div>
    {local.error ? <p role="alert" className="cal-error">{local.error}</p>
      : previewText && <small className="cal-preview">
        预览：<strong>{previewText}</strong>
        {pro && tick !== null && <span className="cal-tick-ref"> · tick {tick}</span>}
      </small>}
  </div>
}
