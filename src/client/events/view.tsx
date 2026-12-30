import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { Ref } from 'react'
import { slotBounds } from '../../shared/calendar'
import { eventLimits } from '../../shared/events'
import type { EventDetail, EventInput, EventSummary } from '../../shared/events'
import { EventHistoryPanel } from '../history/event'
import type { EntitySummary, ProjectOverview, WorldCalendar } from '../../shared/projects'
import { canonStatuses } from '../../shared/time'
import { formatErrorMessage, request, RequestError } from '../api'
import type { Run } from '../main'
import { OwnerAttachments } from '../v05/attachments'
import type { V05Capabilities } from '../v05/types'
import { CalendarDateInput, defaultPrecision, formatEventTime } from '../time/date-input'
import { statusLabels } from '../time/editor'
import { SingleTrashPurgeDialog } from '../v11/trash-panel'
import type { SinglePurgeTarget } from '../v11/trash-panel'
import '../v11/v11.css'

type BaseFields = Omit<EventInput, 'startTick' | 'endTick' | 'startPrecision' | 'endPrecision'>
type Form = BaseFields & {
  startTick: number | null
  startPrecision: number
  startError?: string
  endTick: number | null
  endPrecision: number
  endError?: string
  interval: boolean
}

export interface EventDraft {
  id: string
  base?: EventDetail
  form: Form
  stale?: boolean
}

export interface EventsNavigation {
  open: (id: string, force?: boolean) => void
}

function makeBlankForm(calendar: WorldCalendar): Form {
  const p = defaultPrecision(calendar)
  return {
    title: '', description: '', locationId: null, source: '', canonStatus: 'draft',
    participantIds: [], startTick: 0, startPrecision: p, endTick: null, endPrecision: p, interval: false,
  }
}

function savedDraft(base: EventDetail): EventDraft {
  const {
    id, version: _version, archivedAt: _archivedAt,
    startTick, endTick, startPrecision, endPrecision, ...fields
  } = base
  const sp = startPrecision ?? 0
  const ep = endTick === null ? sp : (endPrecision ?? sp)
  return {
    id, base,
    form: {
      ...fields,
      startTick,
      startPrecision: sp,
      endTick,
      endPrecision: ep,
      interval: endTick !== null,
    },
  }
}

export function eventDirty(draft?: EventDraft, calendar?: WorldCalendar) {
  if (!draft) return false
  const compareKeys: (keyof Form)[] = [
    'title', 'description', 'locationId', 'source', 'canonStatus', 'participantIds',
    'startTick', 'startPrecision', 'endTick', 'endPrecision', 'interval',
  ]
  if (draft.base) {
    const base = savedDraft(draft.base).form
    return compareKeys.some(field => JSON.stringify(draft.form[field]) !== JSON.stringify(base[field]))
  }
  const maxP = calendar ? Math.max(0, calendar.levels.length - 1) : 5
  const defP = calendar ? defaultPrecision(calendar) : draft.form.startPrecision
  const blank: Form = {
    title: '', description: '', locationId: null, source: '', canonStatus: 'draft',
    participantIds: [], startTick: 0, startPrecision: defP,
    endTick: null, endPrecision: defP, interval: false,
  }
  return compareKeys.some(field => {
    if (field === 'startPrecision' || field === 'endPrecision') {
      return Math.min(draft.form[field], maxP) !== Math.min(blank[field], maxP)
    }
    return JSON.stringify(draft.form[field]) !== JSON.stringify(blank[field])
  })
}

interface Props {
  active: boolean
  pro: boolean
  readOnly?: boolean
  projectId: string
  root: string
  branchRoot?: string
  v05Capabilities?: V05Capabilities
  attachmentsRefreshToken?: number
  calendar: WorldCalendar
  calendars: WorldCalendar[]
  onSelectCalendar: (id: string) => void
  onOpenCalendarPanel: () => void
  onOpenTimeline: () => void
  overview: ProjectOverview
  entities: EntitySummary[]
  draft?: EventDraft
  setDraft: (draft?: EventDraft) => void
  openEntity: (id: string) => void
  onOpenWorldTrash?: () => void
  run: Run
  navigation?: Ref<EventsNavigation>
  onActiveEventChange?: (id?: string) => void
  onSaved?: () => void
  onOverviewRefresh?: () => Promise<void>
}

export function EventsView({
  active, pro, readOnly, projectId, root, branchRoot, v05Capabilities, attachmentsRefreshToken, calendar, calendars, onSelectCalendar, onOpenCalendarPanel, onOpenTimeline, overview,
  entities, draft, setDraft, openEntity, onOpenWorldTrash, run, navigation, onActiveEventChange, onSaved, onOverviewRefresh,
}: Props) {
  const scopedRoot = branchRoot ?? root
  const url = scopedRoot + '/events'
  const [rows, setRows] = useState<EventSummary[]>()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [participant, setParticipant] = useState('')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [purgeTarget, setPurgeTarget] = useState<SinglePurgeTarget>()
  const title = useRef<HTMLInputElement>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const calendarRef = useRef(calendar)
  calendarRef.current = calendar

  const eventReadOnly = !!readOnly || !!draft?.base?.archivedAt
  const dirty = eventDirty(draft, calendar)

  useEffect(() => {
    if (!active) return
    let cancelled = false
    setRows(undefined)
    setError('')
    request<EventSummary[]>(url + '?includeDeleted=1').then(
      events => { if (!cancelled) setRows(events) },
      err => { if (!cancelled) setError(err.message) },
    )
    return () => { cancelled = true }
  }, [active, refresh, url])

  function performOpen(id?: string) {
    function show(next: EventDraft) {
      setDraft(next)
      setParticipant('')
      onActiveEventChange?.(next.base?.id)
      requestAnimationFrame(() => title.current?.focus())
    }
    if (id) run(async () => show(savedDraft(await request<EventDetail>(url + '/' + id))))
    else if (!readOnly) show({ id: crypto.randomUUID(), form: makeBlankForm(calendarRef.current) })
  }

  function open(id?: string, force = false) {
    const current = draftRef.current
    if (id && current?.base?.id === id && !current.stale) {
      onActiveEventChange?.(id)
      requestAnimationFrame(() => title.current?.focus())
      return
    }
    if (!force && eventDirty(current, calendarRef.current)) {
      setConfirmReq({
        title: '有未保存的事件草稿',
        message: '打开其他事件会放弃当前未保存的草稿。继续吗？',
        confirmLabel: '放弃并打开',
        cancelLabel: '继续编辑',
        onConfirm: () => performOpen(id),
      })
      return
    }
    performOpen(id)
  }

  useImperativeHandle(navigation, () => ({
    open: (id: string, force = false) => open(id, force),
  }))

  function update(patch: Partial<Form>) {
    if (draft && !eventReadOnly) setDraft({ ...draft, form: { ...draft.form, ...patch } })
  }

  function save(current: EventDraft) {
    if (readOnly || current.base?.archivedAt) return
    run(async () => {
      const {
        title: evTitle, description, locationId, source, canonStatus, participantIds,
        startTick, startPrecision, startError, endTick, endPrecision, endError, interval,
      } = current.form
      if (!evTitle.trim()) throw Error('请填写事件标题。')
      if (startError || startTick === null) throw Error(startError || '请填写有效的开始时间。')
      if (interval) {
        if (endError || endTick === null) throw Error(endError || '请填写有效的结束时间。')
        if (endTick <= startTick) throw Error('结束时间必须晚于开始时间（终点不计入事件本身）。')
      }
      const input = {
        title: evTitle,
        description,
        locationId,
        source: source.trim() || '手工录入',
        canonStatus,
        participantIds,
        startTick,
        startPrecision,
        endTick: interval ? endTick : null,
        endPrecision: interval ? endPrecision : null,
      }
      try {
        const result = current.base
          ? await request<EventDetail>(url + '/' + current.id, 'PATCH', { ...input, expectedVersion: current.base.version })
          : await request<EventDetail>(url, 'POST', { ...input, id: current.id })
        setDraft(savedDraft(result))
        onActiveEventChange?.(result.id)
        setRefresh(value => value + 1)
        onSaved?.()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'EVENT_CHANGED') setDraft({ ...current, stale: true })
        throw err
      }
    }, '事件已保存到本机')
  }

  function setEventDeleted(id: string, deleted: boolean) {
    if (readOnly) return
    run(async () => {
      const updated = await request<EventDetail>(url + '/' + id + '/archive', 'PATCH', { archived: deleted })
      if (draftRef.current?.base?.id === id) setDraft(savedDraft(updated))
      setRefresh(value => value + 1)
      onSaved?.()
    }, deleted ? '事件已移入回收站，可随时恢复' : '事件已恢复')
  }

  const activeEvents = useMemo(() => (rows ?? []).filter(r => !r.archivedAt), [rows])
  const deletedEvents = useMemo(() => (rows ?? []).filter(r => !!r.archivedAt), [rows])
  const available = entities.filter(entity => !draft?.form.participantIds.includes(entity.id))
  const option = (entity: EntitySummary) => <option key={entity.id} value={entity.id}>
    {distinguish(entities, entity.id)}{entity.archivedAt && ' · 已删除'}
  </option>
  const timing = rows?.find(row => row.id === draft?.base?.id)?.timing
  const uncertainTime = timing?.kind === 'range' || timing?.kind === 'unknown'
  const locationEntity = draft?.form.locationId ? entities.find(item => item.id === draft.form.locationId) : undefined

  return <section hidden={!active} aria-label="事件">
    <div className="wrap between">
      <h2>事件目录</h2>
      <div className="wrap">
        <button type="button" className="quiet" onClick={onOpenTimeline}>历史时间线 →</button>
        <button type="button" className="quiet" onClick={onOpenCalendarPanel}>时间与历法 →</button>
        <button type="button" className="primary" disabled={readOnly || (!!draft && !draft.base)} onClick={() => open()}>＋ 新建事件</button>
      </div>
    </div>
    {calendars.length >= 2 && <div className="cal-switcher-inline wrap">
      <label htmlFor="events-cal-select">当前查看历法</label>
      <select id="events-cal-select" value={calendar.id} onChange={e => onSelectCalendar(e.target.value)}>
        {calendars.map(c => <option key={c.id} value={c.id}>{c.name}{c.isDefault ? '（默认）' : ''}</option>)}
      </select>
    </div>}
    {error
      ? <p role="alert" className="warning">{formatErrorMessage(error, pro)} <button type="button" onClick={() => setRefresh(value => value + 1)}>重试</button></p>
      : (!draft || activeEvents.length > 0) && <p role="status">{rows ? activeEvents.length ? `${activeEvents.length} 条事件` : '还没有事件。' : '正在读取事件…'}</p>}
    {!!activeEvents.length && <ul className="dir-list" aria-label="事件列表">
      {activeEvents.map(row => {
        const selected = draft?.base?.id === row.id
        return <li key={row.id}>
          <button type="button" className="dir-item" aria-current={selected ? 'true' : undefined}
            onClick={() => open(row.id)}>
            <span className="dir-title">
              <b>{row.title}</b>
              {selected && <span className="dir-badge">当前打开</span>}
            </span>
            <small>{formatEventTime(calendar, row)} · {statusLabels[row.canonStatus]}</small>
          </button>
        </li>
      })}
    </ul>}
    {!!deletedEvents.length && <details className="archived-worlds trash-section">
      <summary>回收站 · 已删除事件（{deletedEvents.length}）</summary>
      {!readOnly && onOpenWorldTrash && <div className="v11-trash-head-bar">
        <small>未被历法锚点、事件效果或采纳收据引用的事件可彻底删除，或前往世界回收站统一清空。</small>
        <button type="button" className="quiet" onClick={onOpenWorldTrash}>前往世界回收站清空 →</button>
      </div>}
      {deletedEvents.map(row => <div className="project-row archived" key={row.id}>
        <div className="archived-info">
          <b>{row.title}</b>
          <span className="archived-tag">已删除</span>
          <small>{formatEventTime(calendar, row)} · {statusLabels[row.canonStatus]}</small>
        </div>
        <div className="wrap archived-actions">
          <button type="button" onClick={() => open(row.id)}>查看</button>
          {!readOnly && <button type="button" className="primary" onClick={() => setEventDeleted(row.id, false)}>恢复</button>}
          {!readOnly && <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'event', id: row.id, title: row.title })}>彻底删除</button>}
        </div>
      </div>)}
    </details>}
    {draft && <>
      <hr />
      <h2>{draft.base ? (eventReadOnly ? '查看事件' : '事件详情') : '新建事件'}</h2>
      {draft.base?.archivedAt && <div className="warning wrap between" role="status">
        <span>此事件已移入回收站，当前处于只读模式。恢复后可继续编辑。</span>
        {!readOnly && <div className="wrap">
          <button type="button" className="primary" onClick={() => setEventDeleted(draft.base!.id, false)}>恢复事件</button>
          <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'event', id: draft.base!.id, title: draft.base!.title })}>彻底删除</button>
        </div>}
      </div>}
      {draft.stale && <div className="warning" role="alert">
        <p>已有更新的保存版本。可先复制草稿内容，再重新载入。</p>
        <button type="button" onClick={() => open(draft.id, true)}>重新载入已保存版本</button>
      </div>}
      <form noValidate onSubmit={event => { event.preventDefault(); save(draft) }}>
        <fieldset disabled={eventReadOnly}>
          <label>标题<input ref={title} required maxLength={eventLimits.title} value={draft.form.title}
            onChange={event => update({ title: event.target.value })} /></label>
          <label>描述<textarea rows={6} maxLength={eventLimits.description} value={draft.form.description}
            onChange={event => update({ description: event.target.value })} /></label>
          <div className="pair">
            <label>时间形式<select value={draft.form.interval ? 'interval' : 'point'}
              onChange={event => {
                const interval = event.target.value === 'interval'
                let nextEndTick = draft.form.endTick
                if (interval && nextEndTick === null) {
                  if (draft.form.startTick !== null) {
                    try {
                      const end = slotBounds(calendar, draft.form.startTick, draft.form.startPrecision).end
                      nextEndTick = end <= Number.MAX_SAFE_INTEGER ? end : Number.MAX_SAFE_INTEGER
                    } catch {
                      nextEndTick = draft.form.startTick < Number.MAX_SAFE_INTEGER ? draft.form.startTick + 1 : Number.MAX_SAFE_INTEGER
                    }
                  } else {
                    nextEndTick = 0
                  }
                }
                update({
                  interval,
                  endTick: interval ? nextEndTick : null,
                  endPrecision: draft.form.startPrecision,
                  endError: undefined,
                })
              }}>
              <option value="point">某一刻</option>
              <option value="interval">持续一段时间</option>
            </select></label>
            <div className="status-field">
              <span className="field-label">设定状态</span>
              <div className="status-pills wrap" role="group" aria-label="设定状态">
                {canonStatuses.map(status => <button key={status} type="button"
                  aria-pressed={draft.form.canonStatus === status}
                  onClick={() => update({ canonStatus: status })}>
                  {statusLabels[status]}
                </button>)}
              </div>
            </div>
          </div>
          {uncertainTime && <p className="warning">当前为模糊或待定时间，可在下方「事件时间与效果」改回确切时间。</p>}
          <div className={draft.form.interval ? 'bounds-grid' : ''}>
            <CalendarDateInput
              calendar={calendar}
              tick={draft.form.startTick}
              precision={draft.form.startPrecision}
              pro={pro}
              disabled={eventReadOnly}
              label={draft.form.interval ? '开始时间' : '发生时间'}
              onChange={next => update({ startTick: next.tick, startPrecision: next.precision, startError: next.error })}
            />
            {draft.form.interval && <CalendarDateInput
              calendar={calendar}
              tick={draft.form.endTick}
              precision={draft.form.endPrecision}
              pro={pro}
              disabled={eventReadOnly}
              label="结束时间"
              hint="不含此时刻/该日"
              onChange={next => update({ endTick: next.tick, endPrecision: next.precision, endError: next.error })}
            />}
          </div>
          <div className="pair">
            <label>来源<input placeholder="手工录入" maxLength={eventLimits.source} value={draft.form.source}
              onChange={event => update({ source: event.target.value })} /></label>
            <label>地点<select value={draft.form.locationId ?? ''}
              onChange={event => update({ locationId: event.target.value || null })}>
              <option value="">未指定地点</option>
              {entities.map(option)}
            </select></label>
          </div>
        </fieldset>
        {draft.form.locationId && <div className="event-location-link wrap">
          <span>关联地点：</span>
          <button type="button" className="quiet" disabled={!locationEntity} onClick={() => openEntity(draft.form.locationId!)}>
            {locationEntity ? distinguish(entities, draft.form.locationId) : '资料目录中找不到该地点'}{locationEntity?.archivedAt && '（已删除）'} →
          </button>
        </div>}
        <h3>参与者</h3>
        {!eventReadOnly && <>
          <label>选择这个世界里的资料<select value={participant} onChange={event => setParticipant(event.target.value)}>
            <option value="">{available.length ? '请选择参与者' : '没有可添加的资料'}</option>
            {available.map(option)}
          </select></label>
          <div className="wrap">
            <button type="button" disabled={!available.some(entity => entity.id === participant) ||
              draft.form.participantIds.length >= eventLimits.participants}
              onClick={() => {
                update({ participantIds: [...draft.form.participantIds, participant] })
                setParticipant('')
              }}>添加参与者</button>
          </div>
        </>}
        {!!draft.form.participantIds.length ? <div className="wrap participant-list">
          {draft.form.participantIds.map(id => {
            const entity = entities.find(item => item.id === id)
            return <span key={id} className="entity-chip">
              <button type="button" className="chip-link" disabled={!entity} onClick={() => openEntity(id)}>
                {entity ? distinguish(entities, id) : '不可用'}{entity?.archivedAt ? '（已删除）' : ''} →
              </button>
              {!eventReadOnly && <button type="button" className="chip-remove" aria-label={'移除参与者 ' + (entity?.label ?? id)}
                onClick={() => update({ participantIds: draft.form.participantIds.filter(value => value !== id) })}>×</button>}
            </span>
          })}
        </div> : <p>暂未添加参与者。</p>}
        <div className="actions wrap">
          {!eventReadOnly && <button type="submit" className="primary" disabled={draft.stale || !dirty}>保存事件</button>}
          <button type="button" onClick={() => {
            if (eventReadOnly || !dirty) {
              setDraft(undefined)
              onActiveEventChange?.(undefined)
              run.focus()
              return
            }
            setConfirmReq({
              title: '放弃未保存的事件内容？',
              message: '关闭详情会放弃当前未保存的事件草稿。',
              confirmLabel: '放弃并关闭',
              cancelLabel: '继续编辑',
              onConfirm: () => {
                setDraft(undefined)
                onActiveEventChange?.(undefined)
                run.focus()
              },
            })
          }}>{!eventReadOnly && dirty ? '放弃草稿' : '关闭详情'}</button>
          {draft.base && !draft.base.archivedAt && !readOnly && <button type="button" className="actions-end"
            disabled={dirty}
            onClick={() => setConfirmReq({
              title: '删除事件',
              message: `删除事件「${draft.base!.title}」？删除后移入回收站，可随时恢复，历史记录不丢失。`,
              confirmLabel: '确认删除',
              cancelLabel: '取消',
              onConfirm: () => setEventDeleted(draft.base!.id, true),
            })}>删除事件</button>}
        </div>
      </form>
      {draft.base && active && <EventHistoryPanel key={scopedRoot + ':' + draft.base.id} url={url + '/' + draft.base.id} root={root} branchRoot={scopedRoot} event={draft.base}
        overview={overview} calendar={calendars.find(item => item.isDefault) ?? calendar} pro={pro}
        readOnly={eventReadOnly} dirty={dirty || !!draft.stale} onTimingSaved={event => {
          setDraft(savedDraft(event)); setRefresh(n => n + 1); onSaved?.()
        }} onApplied={() => onSaved?.()} onOverviewRefresh={onOverviewRefresh} />}
      {draft.base && active && v05Capabilities && <OwnerAttachments
        projectId={projectId}
        root={root}
        ownerType="event"
        ownerId={draft.base.id}
        title="事件附件"
        capabilities={v05Capabilities}
        readOnly={eventReadOnly}
        pro={pro}
        refreshToken={attachmentsRefreshToken}
      />}
    </>}
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
    <SingleTrashPurgeDialog
      root={root}
      target={purgeTarget}
      pro={pro}
      onClose={() => setPurgeTarget(undefined)}
      onOpenWorldTrash={onOpenWorldTrash}
      onPurged={(_res, purgedIds) => {
        if (draftRef.current?.base?.id && purgedIds.has(draftRef.current.base.id)) {
          setDraft(undefined)
          onActiveEventChange?.(undefined)
        }
        setRefresh(value => value + 1)
        onSaved?.()
      }}
    />
  </section>
}
