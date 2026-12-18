import { useEffect, useMemo, useRef, useState } from 'react'
import {
  formatCalendarDate, maxSafeYearSpan, slotBounds, validateCalendarLevels,
} from '../../shared/calendar'
import type { CalendarImpact, UpdateCalendar } from '../../shared/calendar'
import { buildCalendarLevels } from '../../shared/projects'
import type { CalendarEra, CalendarLevel, CalendarPreset, WorldCalendar } from '../../shared/projects'
import type { EventSummary } from '../../shared/events'
import { parseTick } from '../../shared/time'
import { formatErrorMessage, request, RequestError } from '../api'
import { ConfirmDialog, Help } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision, formatEventTime } from './date-input'

interface LevelDraft {
  name: string
  base: string
  useLengths: boolean
  lengths: string[]
}

interface CalendarFormState {
  name: string
  hasYearZero: boolean
  beforeEraPrefix: string
  baseTickScale: string
  levels: LevelDraft[]
  initialEraName: string
  initialEraTick: number | null
  initialEraPrecision: number
  initialEraError?: string
}

interface EraFormState {
  eraId?: string
  name: string
  anchorTick: number | null
  anchorPrecision: number
  anchorError?: string
  mode: 'reset' | 'midyear'
  anchorEventId: string
}

function levelsToDraft(levels: readonly CalendarLevel[]): LevelDraft[] {
  return levels.map(l => ({
    name: l.name,
    base: String(l.base),
    useLengths: l.lengths !== undefined,
    lengths: l.lengths ? l.lengths.map(String) : [],
  }))
}

function calendarToForm(cal: WorldCalendar): CalendarFormState {
  return {
    name: cal.name,
    hasYearZero: cal.hasYearZero,
    beforeEraPrefix: cal.beforeEraPrefix,
    baseTickScale: String(cal.baseTickScale),
    levels: levelsToDraft(cal.levels),
    initialEraName: cal.eras[0]?.name ?? '纪元',
    initialEraTick: cal.eras[0]?.anchorTick ?? 0,
    initialEraPrecision: defaultPrecision(cal),
  }
}

function presetToForm(preset: CalendarPreset, activeCal: WorldCalendar): CalendarFormState {
  const levels = buildCalendarLevels(preset, '年')
  const nameMap: Record<CalendarPreset, string> = {
    standard365: '新标准历',
    regular360: '新规则历',
    single: '新单级历法',
  }
  return {
    name: nameMap[preset],
    hasYearZero: preset === 'single',
    beforeEraPrefix: '前',
    baseTickScale: '1',
    levels: levelsToDraft(levels),
    initialEraName: '新历',
    initialEraTick: 0,
    initialEraPrecision: defaultPrecision(activeCal),
  }
}

function parseLevelsDraft(drafts: LevelDraft[]): CalendarLevel[] {
  if (drafts.length < 1 || drafts.length > 6) throw new Error('时间层级数量需在 1 到 6 级之间。')
  return drafts.map((item, idx) => {
    const trimmed = item.name.trim()
    if (!trimmed) throw new Error(`请填写第 ${idx + 1} 级时间单位名称。`)
    const isLast = idx === drafts.length - 1
    const base = isLast ? 1 : parseTick(item.base)
    if (base === undefined || base < 1) throw new Error(`「${trimmed}」的进制须为正整数。`)
    if (!isLast && idx > 0 && item.useLengths) {
      const parentBase = parseTick(drafts[idx - 1]!.base)
      if (parentBase === undefined || parentBase < 1) throw new Error('请先填写有效的上级进制。')
      if (item.lengths.length !== parentBase) {
        throw new Error(`「${trimmed}」的不定长列表长度（${item.lengths.length}）须等于上级进制（${parentBase}）。`)
      }
      const parsedLengths = item.lengths.map((raw, k) => {
        const num = parseTick(raw)
        if (num === undefined || num < 1) throw new Error(`「${trimmed}」第 ${k + 1} 项长度须为正整数。`)
        return num
      })
      return { name: trimmed, base, lengths: parsedLengths }
    }
    return { name: trimmed, base }
  })
}

function describeLevels(cal: WorldCalendar): string {
  return cal.levels.map((l, i) => {
    if (i === cal.levels.length - 1) return l.name
    if (l.lengths) {
      const sum = l.lengths.reduce((a, b) => a + b, 0)
      return `${l.name}(变长·共${sum})`
    }
    return `${l.name}(${l.base})`
  }).join(' / ')
}

function LevelsEditor({
  levels, onChange, disabled, pro, baseTickScale, onChangeScale,
}: {
  levels: LevelDraft[]
  onChange: (next: LevelDraft[]) => void
  disabled: boolean
  pro: boolean
  baseTickScale: string
  onChangeScale: (v: string) => void
}) {
  function updateRow(idx: number, patch: Partial<LevelDraft>) {
    const next = levels.map((row, i) => i === idx ? { ...row, ...patch } : row)
    // If parent base changed and child uses lengths, resize child's lengths cleanly
    if (patch.base !== undefined && idx + 1 < next.length && next[idx + 1]!.useLengths) {
      const targetLen = parseTick(patch.base)
      if (targetLen && targetLen >= 1 && targetLen <= 1000) {
        const child = next[idx + 1]!
        const fill = child.base || '30'
        const resized = Array.from({ length: targetLen }, (_, k) => child.lengths[k] ?? fill)
        next[idx + 1] = { ...child, lengths: resized }
      }
    }
    onChange(next)
  }

  function toggleLengths(idx: number, enabled: boolean) {
    const parentBase = parseTick(levels[idx - 1]?.base ?? '') ?? 12
    const safeLen = Math.max(1, Math.min(1000, parentBase))
    const current = levels[idx]!
    const fill = current.base || '30'
    const lengths = enabled
      ? Array.from({ length: safeLen }, (_, k) => current.lengths[k] ?? fill)
      : []
    updateRow(idx, { useLengths: enabled, lengths })
  }

  function addLevel() {
    if (levels.length >= 6) return
    const defaults = ['年', '月', '日', '时', '分', '秒']
    const nextName = defaults[levels.length] ?? ('级' + (levels.length + 1))
    const prevBase = levels.length === 1 ? '12' : levels.length === 2 ? '30' : levels.length === 3 ? '24' : '60'
    const updated = levels.map((row, i) => i === levels.length - 1 ? { ...row, base: prevBase } : row)
    updated.push({ name: nextName, base: '1', useLengths: false, lengths: [] })
    onChange(updated)
  }

  function removeLevel(idx: number) {
    if (levels.length <= 1) return
    const updated = levels.filter((_, i) => i !== idx)
    const last = updated.length - 1
    updated[last] = { ...updated[last]!, base: '1', useLengths: false, lengths: [] }
    if (updated[0]!.useLengths) updated[0] = { ...updated[0]!, useLengths: false, lengths: [] }
    onChange(updated)
  }

  const metricsPreview = useMemo(() => {
    try {
      const scale = parseTick(baseTickScale)
      if (scale === undefined || scale < 1) return { error: '基准刻度倍率须为正整数。' }
      const parsed = validateCalendarLevels(parseLevelsDraft(levels), scale)
      const span = maxSafeYearSpan({ levels: parsed, baseTickScale: scale })
      return { span, topUnit: parsed[0]!.name }
    } catch (err) {
      return { error: err instanceof Error ? err.message : '层级设置无效。' }
    }
  }, [levels, baseTickScale])

  return <div className="levels-editor">
    <div className="wrap between">
      <h4>时间层级与进制（共 {levels.length} 级，最多 6 级）</h4>
      {!disabled && levels.length < 6 && <button type="button" className="quiet" onClick={addLevel}>＋ 增加更细层级</button>}
    </div>
    <div className="levels-list">
      {levels.map((row, idx) => {
        const isLast = idx === levels.length - 1
        const canUseLengths = idx > 0 && !isLast && !levels[idx - 1]?.useLengths && !levels[idx + 1]?.useLengths
        const nextName = levels[idx + 1]?.name || '下一级'
        return <div className="level-row" key={idx}>
          <div className="level-main wrap">
            <span className="level-badge">第 {idx + 1} 级</span>
            <label className="level-name-field">单位名称
              <input required maxLength={120} disabled={disabled} value={row.name}
                onChange={e => updateRow(idx, { name: e.target.value })} />
            </label>
            <label className="level-base-field">{isLast ? '最细单位（固定为 1）' : `1 ${row.name || '本级'} = 多少${nextName}`}
              <input required disabled={disabled || isLast || row.useLengths} inputMode="numeric"
                value={isLast ? '1' : row.base}
                onChange={e => updateRow(idx, { base: e.target.value })} />
            </label>
            {!disabled && levels.length > 1 && <button type="button" className="quiet level-remove"
              aria-label={`移除第 ${idx + 1} 级`} onClick={() => removeLevel(idx)}>移除</button>}
          </div>
          {canUseLengths && <div className="level-lengths-box">
            <label className="chip">
              <input type="checkbox" disabled={disabled} checked={row.useLengths}
                onChange={e => toggleLengths(idx, e.target.checked)} />
              <span>每个「{row.name || '本级'}」的「{nextName}」数不同（不定长序列）</span>
            </label>
            {row.useLengths && <div className="lengths-grid">
              {row.lengths.map((val, k) => <label key={k} className="length-cell">
                <span>第 {k + 1} {row.name}</span>
                <input disabled={disabled} inputMode="numeric" value={val} onChange={e => {
                  const copy = [...row.lengths]
                  copy[k] = e.target.value
                  updateRow(idx, { lengths: copy })
                }} />
              </label>)}
            </div>}
          </div>}
        </div>
      })}
    </div>
    {pro && <label className="scale-field">基准刻度倍率（baseTickScale）
      <input disabled={disabled} inputMode="numeric" value={baseTickScale} onChange={e => onChangeScale(e.target.value)} />
    </label>}
    {metricsPreview.error ? <p className="warning" role="alert">{metricsPreview.error}</p>
      : <p className="span-preview" role="status">
        最大可表达跨度：<strong>约 ±{metricsPreview.span?.toLocaleString('zh-CN')} {metricsPreview.topUnit}</strong>
      </p>}
  </div>
}

export function CalendarPanel({
  root, pro, readOnly, calendars, activeCalendarId, onSelectCalendar, onRefreshOverview, onOpenEvent, onDirtyChange, run,
}: {
  root: string
  pro: boolean
  readOnly: boolean
  calendars: WorldCalendar[]
  activeCalendarId: string
  onSelectCalendar: (id: string) => void
  onRefreshOverview: () => Promise<void>
  onOpenEvent: (eventId: string) => void
  onDirtyChange?: (dirty: boolean) => void
  run: Run
}) {
  const [selectedId, setSelectedId] = useState(activeCalendarId)
  const selectedCal = calendars.find(c => c.id === selectedId) ?? calendars[0]!
  const activeCal = calendars.find(c => c.id === activeCalendarId) ?? calendars[0]!

  const [editForm, setEditForm] = useState<CalendarFormState>(() => calendarToForm(selectedCal))
  const [creating, setCreating] = useState(false)
  const [createForm, setCreateForm] = useState<CalendarFormState>(() => presetToForm('regular360', activeCal))
  const [eraForm, setEraForm] = useState<EraFormState | null>(null)
  const [events, setEvents] = useState<EventSummary[]>([])
  const [eventsError, setEventsError] = useState('')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [recalcPrompt, setRecalcPrompt] = useState<{
    calendarId: string
    payload: UpdateCalendar
    impact: CalendarImpact
    draftForm: CalendarFormState
  } | null>(null)
  const recalcDialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    if (!calendars.some(c => c.id === selectedId) && calendars[0]) {
      setSelectedId(calendars[0].id)
    }
  }, [calendars, selectedId])

  useEffect(() => {
    setEditForm(calendarToForm(selectedCal))
    setEraForm(null)
  }, [selectedCal])

  useEffect(() => {
    const el = recalcDialog.current
    if (!el) return
    if (recalcPrompt && !el.open) el.showModal()
    else if (!recalcPrompt && el.open) el.close()
  }, [recalcPrompt])

  const editDirty = useMemo(
    () => JSON.stringify(editForm) !== JSON.stringify(calendarToForm(selectedCal)),
    [editForm, selectedCal],
  )
  const panelDirty = !readOnly && (creating || !!eraForm || editDirty)
  useEffect(() => {
    onDirtyChange?.(panelDirty)
    return () => { onDirtyChange?.(false) }
  }, [panelDirty, onDirtyChange])

  useEffect(() => {
    let active = true
    setEventsError('')
    request<EventSummary[]>(root + '/events?includeDeleted=1').then(
      rows => { if (active) setEvents(rows) },
      err => { if (active) setEventsError(err instanceof Error ? err.message : '读取事件列表失败。') },
    )
    return () => { active = false }
  }, [root, calendars])

  function submitEdit(confirmRecalculate = false, overridePayload?: UpdateCalendar) {
    if (readOnly) return
    run(async () => {
      let body: UpdateCalendar
      if (overridePayload) {
        body = { ...overridePayload, confirmRecalculate }
      } else {
        const trimmedName = editForm.name.trim()
        if (!trimmedName) throw Error('请填写历法名称。')
        const scale = parseTick(editForm.baseTickScale)
        if (scale === undefined || scale < 1) throw Error('基准刻度倍率须为正整数。')
        const parsedLevels = validateCalendarLevels(parseLevelsDraft(editForm.levels), scale)
        body = {
          name: trimmedName,
          hasYearZero: editForm.hasYearZero,
          beforeEraPrefix: editForm.beforeEraPrefix.trim(),
          baseTickScale: scale,
          levels: parsedLevels,
          ...(confirmRecalculate ? { confirmRecalculate: true } : {}),
        }
      }
      try {
        await request<WorldCalendar>(`${root}/calendars/${selectedCal.id}`, 'PATCH', body)
        setRecalcPrompt(null)
        await onRefreshOverview()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'CALENDAR_RECALC_CONFIRM_REQUIRED') {
          const raw = err.data as { impact?: CalendarImpact } | undefined
          const impact = raw?.impact ?? await request<CalendarImpact>(`${root}/calendars/${selectedCal.id}/impact`)
          setRecalcPrompt({ calendarId: selectedCal.id, payload: body, impact, draftForm: editForm })
          throw new RequestError('REVIEW_ENTRY', '请确认历法进制调整方式。')
        }
        throw err
      }
    }, '历法配置已保存')
  }

  function submitCreate() {
    if (readOnly) return
    run(async () => {
      const trimmedName = createForm.name.trim()
      if (!trimmedName) throw Error('请填写新历法名称。')
      const scale = parseTick(createForm.baseTickScale)
      if (scale === undefined || scale < 1) throw Error('基准刻度倍率须为正整数。')
      const parsedLevels = validateCalendarLevels(parseLevelsDraft(createForm.levels), scale)
      const eraName = createForm.initialEraName.trim() || '纪元'
      if (createForm.initialEraTick === null || createForm.initialEraError) {
        throw Error(createForm.initialEraError || '请填写有效的初始纪元启用时间。')
      }
      const created = await request<WorldCalendar>(`${root}/calendars`, 'POST', {
        name: trimmedName,
        isDefault: false,
        baseTickScale: scale,
        hasYearZero: createForm.hasYearZero,
        beforeEraPrefix: createForm.beforeEraPrefix.trim() || '前',
        levels: parsedLevels,
        initialEra: {
          name: eraName,
          anchorTick: createForm.initialEraTick,
          epochTick: createForm.initialEraTick,
          anchorEventId: null,
        },
      })
      setCreating(false)
      await onRefreshOverview()
      setSelectedId(created.id)
      onSelectCalendar(created.id)
    }, '并行历法已创建')
  }

  function setDefaultCalendar(cal: WorldCalendar) {
    if (readOnly || cal.isDefault) return
    run(async () => {
      await request<WorldCalendar>(`${root}/calendars/${cal.id}`, 'PATCH', { isDefault: true })
      await onRefreshOverview()
      onSelectCalendar(cal.id)
    }, `已将「${cal.name}」设为默认历法`)
  }

  function deleteCalendar(cal: WorldCalendar) {
    if (readOnly || cal.isDefault) return
    setConfirmReq({
      title: '删除并行历法',
      message: `确定永久删除历法「${cal.name}」及其纪元配置？所有实体、事实、关系和事件数据都会完整保留，不受影响。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        await request(`${root}/calendars/${cal.id}`, 'DELETE')
        await onRefreshOverview()
      }, '并行历法已删除'),
    })
  }

  function openNewEra() {
    setEraForm({
      name: '',
      anchorTick: 0,
      anchorPrecision: defaultPrecision(selectedCal),
      mode: 'reset',
      anchorEventId: '',
    })
  }

  function openEditEra(era: CalendarEra) {
    setEraForm({
      eraId: era.id,
      name: era.name,
      anchorTick: era.anchorTick,
      anchorPrecision: defaultPrecision(selectedCal),
      mode: era.epochTick === era.anchorTick ? 'reset' : 'midyear',
      anchorEventId: era.anchorEventId ?? '',
    })
  }

  function computeEpochTick(cal: WorldCalendar, anchorTick: number, mode: 'reset' | 'midyear', excludeEraId?: string): number {
    if (mode === 'reset') return anchorTick
    const otherEras = excludeEraId ? cal.eras.filter(e => e.id !== excludeEraId) : cal.eras
    const targetCal = otherEras.length > 0 ? { ...cal, eras: otherEras } : cal
    return slotBounds(targetCal, anchorTick, 0).start
  }

  function submitEra() {
    if (readOnly || !eraForm) return
    run(async () => {
      const name = eraForm.name.trim()
      if (!name) throw Error('请填写纪元名称，例如「帝国历」「永乐」。')
      if (eraForm.anchorTick === null || eraForm.anchorError) {
        throw Error(eraForm.anchorError || '请填写有效的纪元启用时刻。')
      }
      const anchorTick = eraForm.anchorTick
      const epochTick = computeEpochTick(selectedCal, anchorTick, eraForm.mode, eraForm.eraId)
      const anchorEventId = eraForm.anchorEventId || null
      if (eraForm.eraId) {
        await request<CalendarEra>(`${root}/calendars/${selectedCal.id}/eras/${eraForm.eraId}`, 'PATCH', {
          name, anchorTick, epochTick, anchorEventId,
        })
      } else {
        await request<CalendarEra>(`${root}/calendars/${selectedCal.id}/eras`, 'POST', {
          name, anchorTick, epochTick, anchorEventId,
        })
      }
      setEraForm(null)
      await onRefreshOverview()
    }, eraForm.eraId ? '纪元已更新' : '新纪元已添加')
  }

  function syncEraToEvent(era: CalendarEra, ev: EventSummary) {
    if (readOnly) return
    const mode: 'reset' | 'midyear' = era.epochTick === era.anchorTick ? 'reset' : 'midyear'
    const nextEpochTick = computeEpochTick(selectedCal, ev.startTick, mode, era.id)
    run(async () => {
      await request<CalendarEra>(`${root}/calendars/${selectedCal.id}/eras/${era.id}`, 'PATCH', {
        anchorTick: ev.startTick,
        epochTick: nextEpochTick,
      })
      await onRefreshOverview()
    }, `已将「${era.name}」的启用时刻同步为事件「${ev.title}」的时刻`)
  }

  function deleteEra(era: CalendarEra) {
    if (readOnly || selectedCal.eras.length <= 1) return
    setConfirmReq({
      title: '删除纪元',
      message: `确定删除「${selectedCal.name}」下的纪元「${era.name}」？已有时间记录不会丢失，将自动按前一纪元显示。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        await request(`${root}/calendars/${selectedCal.id}/eras/${era.id}`, 'DELETE')
        await onRefreshOverview()
      }, '纪元已删除'),
    })
  }

  const activeEvents = useMemo(() => events.filter(e => !e.archivedAt), [events])

  return <section className="calendar-panel" aria-label="时间与历法">
    <div className="wrap between">
      <h2>世界历法列表 <Help title="多历法">所有事实、关系和事件都记录在统一的世界时间轴上。不同历法就像不同的“时间视图”，切换历法不会修改原始数据。</Help></h2>
      {!readOnly && <button type="button" className="primary" onClick={() => {
        setCreating(true)
        setCreateForm(presetToForm('regular360', activeCal))
      }}>＋ 新建并行历法</button>}
    </div>

    <ul className="dir-list calendar-list" aria-label="历法列表">
      {calendars.map(cal => {
        const span = maxSafeYearSpan(cal)
        const isEditing = !creating && cal.id === selectedCal.id
        const isViewing = cal.id === activeCalendarId
        return <li key={cal.id} className={'cal-card' + (isEditing ? ' selected' : '')}>
          <div className="cal-card-main">
            <div className="wrap">
              <b>{cal.name}</b>
              {cal.isDefault && <span className="dir-badge">默认历法</span>}
              {isViewing && <span className="cal-view-badge">当前查看</span>}
            </div>
            <small>{describeLevels(cal)} · 纪元 {cal.eras.length} 个 · 最大跨度约 ±{span.toLocaleString('zh-CN')} {cal.levels[0]!.name}</small>
          </div>
          <div className="cal-card-actions wrap">
            {!isViewing && <button type="button" onClick={() => onSelectCalendar(cal.id)}>切换查看</button>}
            <button type="button" aria-pressed={isEditing} onClick={() => { setCreating(false); setSelectedId(cal.id) }}>配置与纪元</button>
            {!cal.isDefault && !readOnly && <button type="button" className="quiet" onClick={() => setDefaultCalendar(cal)}>设为默认</button>}
            {!cal.isDefault && !readOnly && <button type="button" className="quiet" onClick={() => deleteCalendar(cal)}>删除历法</button>}
          </div>
        </li>
      })}
    </ul>

    {creating && !readOnly && <form className="field cal-form" onSubmit={e => { e.preventDefault(); submitCreate() }}>
      <div className="wrap between">
        <h3>新建并行历法</h3>
        <button type="button" className="quiet" onClick={() => setCreating(false)}>取消</button>
      </div>
      <div className="wrap preset-row">
        <small>快速套用预设：</small>
        <button type="button" onClick={() => setCreateForm(presetToForm('standard365', activeCal))}>标准历 365天</button>
        <button type="button" onClick={() => setCreateForm(presetToForm('regular360', activeCal))}>规则历 360天</button>
        <button type="button" onClick={() => setCreateForm(presetToForm('single', activeCal))}>单级自定义单位</button>
      </div>
      <div className="pair">
        <label>历法名称<input required maxLength={120} value={createForm.name}
          onChange={e => setCreateForm({ ...createForm, name: e.target.value })} /></label>
        <label>纪元前前缀<input maxLength={30} value={createForm.beforeEraPrefix}
          onChange={e => setCreateForm({ ...createForm, beforeEraPrefix: e.target.value })} /></label>
      </div>
      <label className="chip">
        <input type="checkbox" checked={createForm.hasYearZero}
          onChange={e => setCreateForm({ ...createForm, hasYearZero: e.target.checked })} />
        <span>包含 0 {createForm.levels[0]?.name || '年'}（关闭则采用前 1 年直接接 1 年）</span>
      </label>
      <LevelsEditor levels={createForm.levels} onChange={levels => setCreateForm({ ...createForm, levels })}
        disabled={false} pro={pro} baseTickScale={createForm.baseTickScale}
        onChangeScale={baseTickScale => setCreateForm({ ...createForm, baseTickScale })} />
      <hr />
      <h4>初始纪元</h4>
      <label>初始纪元名称<input required maxLength={120} value={createForm.initialEraName}
        onChange={e => setCreateForm({ ...createForm, initialEraName: e.target.value })} /></label>
      <CalendarDateInput calendar={activeCal} tick={createForm.initialEraTick} precision={createForm.initialEraPrecision}
        pro={pro} label={`元年锚定时刻（按当前「${activeCal.name}」选择）`}
        onChange={next => setCreateForm({ ...createForm, initialEraTick: next.tick, initialEraPrecision: next.precision, initialEraError: next.error })} />
      <div className="actions wrap">
        <button type="submit" className="primary">创建并行历法</button>
        <button type="button" onClick={() => setCreating(false)}>取消</button>
      </div>
    </form>}

    {!creating && <>
      <hr />
      <form className="cal-form" onSubmit={e => { e.preventDefault(); submitEdit(false) }}>
        <h3>编辑历法：{selectedCal.name}</h3>
        <fieldset disabled={readOnly}>
          <div className="pair">
            <label>历法名称<input required maxLength={120} value={editForm.name}
              onChange={e => setEditForm({ ...editForm, name: e.target.value })} /></label>
            <label>纪元前前缀<input maxLength={30} value={editForm.beforeEraPrefix}
              onChange={e => setEditForm({ ...editForm, beforeEraPrefix: e.target.value })} /></label>
          </div>
          <label className="chip">
            <input type="checkbox" checked={editForm.hasYearZero}
              onChange={e => setEditForm({ ...editForm, hasYearZero: e.target.checked })} />
            <span>包含 0 {editForm.levels[0]?.name || '年'}</span>
          </label>
          <LevelsEditor levels={editForm.levels} onChange={levels => setEditForm({ ...editForm, levels })}
            disabled={readOnly} pro={pro} baseTickScale={editForm.baseTickScale}
            onChangeScale={baseTickScale => setEditForm({ ...editForm, baseTickScale })} />
          {!readOnly && <div className="actions wrap">
            <button type="submit" className="primary">保存历法配置</button>
            <button type="button" onClick={() => setEditForm(calendarToForm(selectedCal))}>还原未保存改动</button>
          </div>}
        </fieldset>
      </form>

      <hr />
      <div className="wrap between">
        <h3>历法更迭与纪元（{selectedCal.eras.length}）<Help title="纪元与改元">例如从“帝国历”改为“新历”，或帝王改元。可选择改元当天重置为元年1月1日，或在年中改元沿用当年月日。</Help></h3>
        {!readOnly && <button type="button" onClick={openNewEra}>＋ 新增改元 / 纪元</button>}
      </div>
      {eventsError && <p role="alert" className="warning">{formatErrorMessage(eventsError, pro)}</p>}

      <ul className="dir-list era-list" aria-label="纪元列表">
        {selectedCal.eras.map(era => {
          const linked = era.anchorEventId ? events.find(e => e.id === era.anchorEventId) : undefined
          const drifted = !!linked && linked.startTick !== era.anchorTick
          const isMidyear = era.epochTick !== era.anchorTick
          return <li key={era.id} className="era-item">
            <div className="wrap between">
              <div>
                <b>{era.name}</b>
                <span className="era-mode-tag">{isMidyear ? '年中改元 · 沿用当年月日' : '重置为元年 1 月 1 日'}</span>
                <small>
                  启用时刻：{formatCalendarDate(selectedCal, era.anchorTick)}
                  {pro && ` · anchor ${era.anchorTick} / epoch ${era.epochTick}`}
                </small>
                {era.anchorEventId && <div className="era-event-row wrap">
                  <small>关联事件：</small>
                  {linked ? <>
                    <button type="button" className="quiet" onClick={() => onOpenEvent(linked.id)}>
                      {linked.title}{linked.archivedAt ? '（已删除）' : ''} →
                    </button>
                  </> : <small>找不到关联事件</small>}
                </div>}
                {drifted && linked && <div className="warning era-drift wrap between" role="status">
                  <span>关联事件时刻（{formatEventTime(selectedCal, linked)}）与当前纪元启用时刻不一致。</span>
                  {!readOnly && <button type="button" onClick={() => syncEraToEvent(era, linked)}>同步为事件时刻</button>}
                </div>}
              </div>
              {!readOnly && <div className="wrap">
                <button type="button" onClick={() => openEditEra(era)}>编辑纪元</button>
                <button type="button" disabled={selectedCal.eras.length <= 1} onClick={() => deleteEra(era)}>删除纪元</button>
              </div>}
            </div>
          </li>
        })}
      </ul>

      {eraForm && !readOnly && <form className="field era-form" onSubmit={e => { e.preventDefault(); submitEra() }}>
        <h4>{eraForm.eraId ? '编辑纪元' : '新增改元 / 纪元'}</h4>
        <label>纪元名称<input required maxLength={120} placeholder="例如：帝国历、新历、永乐" value={eraForm.name}
          onChange={e => setEraForm({ ...eraForm, name: e.target.value })} /></label>
        <div className="era-event-picker">
          <label>关联世界观事件（可选）
            <select value={eraForm.anchorEventId} onChange={e => setEraForm({ ...eraForm, anchorEventId: e.target.value })}>
              <option value="">不关联事件</option>
              {activeEvents.map(ev => <option key={ev.id} value={ev.id}>
                {ev.title}（{formatEventTime(selectedCal, ev)}）
              </option>)}
              {eraForm.anchorEventId && !activeEvents.some(ev => ev.id === eraForm.anchorEventId) && (() => {
                const deletedEv = events.find(ev => ev.id === eraForm.anchorEventId)
                return deletedEv ? <option value={deletedEv.id}>{deletedEv.title}（已删除）</option> : null
              })()}
            </select>
          </label>
          {eraForm.anchorEventId && (() => {
            const picked = events.find(ev => ev.id === eraForm.anchorEventId)
            return picked ? <button type="button" className="quiet" onClick={() => setEraForm({
              ...eraForm,
              anchorTick: picked.startTick,
              anchorPrecision: Math.min(picked.startPrecision, selectedCal.levels.length - 1),
              anchorError: undefined,
            })}>采用该事件时刻（{formatCalendarDate(selectedCal, picked.startTick, Math.min(picked.startPrecision, selectedCal.levels.length - 1))}）</button> : null
          })()}
        </div>
        <CalendarDateInput calendar={selectedCal} tick={eraForm.anchorTick} precision={eraForm.anchorPrecision}
          pro={pro} label="启用时刻"
          onChange={next => setEraForm({ ...eraForm, anchorTick: next.tick, anchorPrecision: next.precision, anchorError: next.error })} />
        <fieldset className="era-mode-group">
          <legend>改元方式</legend>
          <label className="chip">
            <input type="radio" name="era-mode" checked={eraForm.mode === 'reset'}
              onChange={() => setEraForm({ ...eraForm, mode: 'reset' })} />
            <span>改元并重置为元年 1 月 1 日（默认）</span>
          </label>
          <label className="chip">
            <input type="radio" name="era-mode" checked={eraForm.mode === 'midyear'}
              onChange={() => setEraForm({ ...eraForm, mode: 'midyear' })} />
            <span>年中改元，沿用当年月日</span>
          </label>
        </fieldset>
        <div className="actions wrap">
          <button type="submit" className="primary">{eraForm.eraId ? '保存纪元修改' : '添加纪元'}</button>
          <button type="button" onClick={() => setEraForm(null)}>取消</button>
        </div>
      </form>}
    </>}

    <dialog ref={recalcDialog} onCancel={e => { e.preventDefault(); setRecalcPrompt(null) }}>
      {recalcPrompt && <>
        <h2>确认修改历法进制</h2>
        <p>
          当前世界已有 <strong>{recalcPrompt.impact.totalCount}</strong> 条时间记录
          （动态事实 {recalcPrompt.impact.factCount} 条、关系 {recalcPrompt.impact.relationCount} 条、事件 {recalcPrompt.impact.eventCount} 条）。
          原始时间记录不会丢失，日期将按新进制重新换算显示。请选择处理方式：
        </p>
        <div className="wrap recalc-actions">
          <button type="button" className="primary" onClick={() => submitEdit(true, recalcPrompt.payload)}>
            保留原始时间长度，按新进制重算显示日期
          </button>
          <button type="button" onClick={() => {
            const base = recalcPrompt.draftForm
            setRecalcPrompt(null)
            setCreating(true)
            setCreateForm({
              ...base,
              name: base.name + '（新历）',
              initialEraName: '新历',
              initialEraTick: 0,
              initialEraPrecision: defaultPrecision(activeCal),
            })
          }}>改为新建一套并行历法</button>
          <button type="button" onClick={() => setRecalcPrompt(null)}>取消</button>
        </div>
      </>}
    </dialog>
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </section>
}
