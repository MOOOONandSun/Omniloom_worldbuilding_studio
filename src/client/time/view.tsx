import { Help, distinguish } from '../guide'
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { Ref } from 'react'
import { createPortal } from 'react-dom'
import { formatCalendarDate, formatCalendarInterval, slotBounds } from '../../shared/calendar'
import type { EntityDetail, ProjectOverview, WorldCalendar } from '../../shared/projects'
import { canSplit } from '../../shared/time'
import type { EntityState, Statement, TimeFact, TimeHistory, TimeRelation } from '../../shared/time'
import { formatErrorMessage, request } from '../api'
import { playCue } from '../feedback'
import type { Run } from '../main'
import { CalendarDateInput, coarseBoundaryLabel } from './date-input'
import { fieldLabel } from '../v03/types'
import {
  editFact, editRelation, newQuickFact, newStatement, statusLabels, TimeEditor,
} from './editor'
import type { TimeDraft } from './editor'
import './time.css'

export interface TimeSelection { tick: number; precision: number; revision: string; statuses: string }
export interface TimeNavigation { openField: (id: string) => void }

function order(item: Statement) {
  return item.from.kind === 'known' ? item.from.tick : item.from.kind === 'unknown' ? Infinity : -Infinity
}

function RecordDetails({ pro, calendar, item, retired }: { pro: boolean; calendar: WorldCalendar; item: Statement; retired?: number | null }) {
  return <small className="time-record-details">{formatCalendarInterval(calendar, item.from, item.to, pro)} · {statusLabels[item.canonStatus]}
    {' · 来源 '}{item.source}{pro && ' · 修订 ' + item.createdRevision}{retired != null && ` · 在修订 ${retired} 结束可见性`}</small>
}

export function TimeView({
  pro, overview, branchId, calendar, calendars, onSelectCalendar, onOpenCalendarPanel,
  entity, selection, setSelection, draft, setDraft, openEntity, run, historySlot, navigation, onOverviewRefresh,
}: {
  pro: boolean
  branchId?: string
  historySlot: HTMLDivElement | null
  navigation: Ref<TimeNavigation>
  overview: ProjectOverview
  calendar: WorldCalendar
  calendars: WorldCalendar[]
  onSelectCalendar: (id: string) => void
  onOpenCalendarPanel: () => void
  entity: EntityDetail
  selection: TimeSelection
  setSelection: (value: TimeSelection) => void
  draft?: TimeDraft
  setDraft: (value?: TimeDraft) => void
  openEntity: (id: string) => void
  run: Run
  onOverviewRefresh: () => Promise<void>
}) {
  const { project, fields, entities } = overview
  const { tick, revision, statuses } = selection
  const maxPrecision = Math.max(0, calendar.levels.length - 1)
  const precision = Math.max(0, Math.min(maxPrecision, Math.trunc(selection.precision)))

  const [inputTick, setInputTick] = useState<number | null>(tick)
  const [inputPrecision, setInputPrecision] = useState<number>(precision)
  const [inputError, setInputError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [retiringId, setRetiringId] = useState<string | null>(null)
  const [retiringFactId, setRetiringFactId] = useState<string | null>(null)

  const [panelOpen, setPanelOpen] = useState(() => pro || !!draft)
  const [filtersOpen, setFiltersOpen] = useState(() => pro || !!revision || statuses !== 'canon')
  const [historyOpen, setHistoryOpen] = useState(() => pro)
  const hadDraft = useRef(!!draft)
  const prevPro = useRef(pro)

  useEffect(() => {
    setInputTick(tick)
    setInputPrecision(precision)
    setInputError('')
  }, [tick, precision])

  useEffect(() => {
    if (pro && !prevPro.current) {
      setPanelOpen(true)
      setFiltersOpen(true)
      setHistoryOpen(true)
    }
    prevPro.current = pro
  }, [pro])

  useEffect(() => {
    if (draft && !hadDraft.current) setPanelOpen(true)
    hadDraft.current = !!draft
  }, [draft])

  useEffect(() => {
    if (revision || statuses !== 'canon') setFiltersOpen(true)
  }, [revision, statuses])

  const root = '/' + project.id
  const isFork = !!branchId && branchId !== project.mainBranchId
  const base = isFork
    ? `${root}/v03/branches/${branchId}/entities/${entity.id}`
    : `${root}/entities/${entity.id}/time`
  const filters = new URLSearchParams({ tick: String(tick), precision: String(precision), statuses })
  if (revision) filters.set('revision', revision)
  const url = (isFork ? base + '/state' : base) + '?' + filters
  const [result, setResult] = useState<{
    url: string; entity: EntityDetail; refresh: number;
    data?: { state: EntityState; history: TimeHistory }; error?: string;
  }>()

  useEffect(() => {
    let active = true
    Promise.all([request<EntityState>(url), request<TimeHistory>(base + '/history')]).then(([state, history]) => {
      if (active) setResult({ url, entity, refresh, data: { state, history } })
    }, error => {
      if (active) setResult({ url, entity, refresh, error: error instanceof Error ? error.message : '无法读取时间记录。' })
    })
    return () => { active = false }
  }, [url, base, entity, refresh])

  const displayed = result?.url === url && result.entity === entity && result.refresh === refresh ? result : undefined
  const { state, history } = displayed?.data ?? {}
  const applicable = fields.filter(field => field.temporalMode === 'dynamic' && (field.owner.kind === 'type'
    ? field.owner.id === entity.typeId : entity.componentIds.includes(field.owner.id)))
  const writable = !revision && !entity.archivedAt && !project.archivedAt
  const label = (id: string) => distinguish(entities, id)

  const { recordedTicks, rulerNodes } = useMemo(() => {
    const recorded = new Map<number, number>()
    const record = (t: number, p?: number) => {
      const clamped = Math.min(p ?? 0, maxPrecision)
      const prev = recorded.get(t)
      if (prev === undefined || clamped > prev) recorded.set(t, clamped)
    }
    if (history) {
      for (const item of [...history.facts, ...history.relations]) {
        if (item.from.kind === 'known') record(item.from.tick, item.from.precision)
        if (item.to.kind === 'known') record(item.to.tick, item.to.precision)
      }
    }
    const all = new Map<number, number>(recorded)
    if (!all.has(tick)) all.set(tick, precision)
    const sorted = [...all.entries()].sort((a, b) => a[0] - b[0]).map(([t, p]) => ({ tick: t, precision: p }))
    return { recordedTicks: recorded, rulerNodes: sorted }
  }, [history, tick, precision, maxPrecision])

  function jump(id: string) {
    if (id === 'history-title') setHistoryOpen(true)
    else if (id !== 'entity-edit') setPanelOpen(true)
    requestAnimationFrame(() => {
      const target = document.getElementById(id)
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'start' })
    })
  }

  function openField(id: string) {
    setPanelOpen(true)
    if (!state || !writable) return jump('time-heading')
    const field = applicable.find(item => item.id === id)
    if (!draft && field) setDraft({
      ...newStatement(state, calendar, precision), type: 'fact', fieldId: field.id, valueKind: field.valueKind, value: '',
    })
    jump('time-actions')
  }
  useImperativeHandle(navigation, () => ({ openField }))

  function selectTick(nextTick: number, nextPrecision = precision) {
    const clampedP = Math.max(0, Math.min(maxPrecision, Math.trunc(nextPrecision)))
    setInputTick(nextTick)
    setInputPrecision(clampedP)
    setInputError('')
    setRetiringId(null)
    setRetiringFactId(null)
    setSelection({ ...selection, tick: nextTick, precision: clampedP })
  }

  function stepSlot(direction: -1 | 1) {
    try {
      const bounds = slotBounds(calendar, tick, precision)
      if (direction === 1) {
        if (bounds.end >= Number.MAX_SAFE_INTEGER) return
        selectTick(bounds.end, precision)
      } else {
        if (bounds.start <= Number.MIN_SAFE_INTEGER) return
        const prevBounds = slotBounds(calendar, bounds.start - 1, precision)
        selectTick(prevBounds.start, precision)
      }
    } catch {
      selectTick(tick + direction, precision)
    }
  }

  function save(route: string, body: unknown, method: 'POST' | 'PATCH' = 'POST') {
    if (!writable) return
    run(async () => {
      const res = await request<{ createdField?: boolean }>(
        route === 'relation-types' ? root + '/' + route : base + '/' + route,
        method,
        body,
      )
      if (route === 'relations' && method === 'POST') {
        playCue('link')
      }
      setDraft()
      setRetiringId(null)
      setRetiringFactId(null)
      if (res && typeof res === 'object' && res.createdField) {
        await onOverviewRefresh()
      }
      setRefresh(value => value + 1)
    }, '时间与关系记录已保存')
  }

  function retireFact(item: TimeFact) {
    if (!writable || !state) return
    run(async () => {
      await request(base + '/facts', 'POST', {
        operation: 'retire',
        factId: item.id,
        expectedRevision: state.revision,
      })
      setRetiringFactId(null)
      setRefresh(value => value + 1)
    }, '动态事实已移除，历史修订仍完整保留')
  }

  function retireRelation(item: TimeRelation) {
    if (!writable || !state) return
    run(async () => {
      await request(base + '/relations/' + item.id, 'PATCH', {
        operation: 'retire',
        expectedRevision: state.revision,
      })
      setRetiringId(null)
      setRefresh(value => value + 1)
    }, '关系已移除，历史修订仍完整保留')
  }

  function factRow(item: TimeFact, editable = false, retired?: number | null) {
    const value = item.value
    const text = value.kind === 'unknown' ? '值未知' : value.kind === 'null' ? '明确为空'
      : value.kind === 'boolean' ? (value.value ? '是' : '否')
        : value.kind === 'reference' ? label(value.value)
          : value.kind === 'text' && value.value === '' ? '空字符串' : String(value.value)
    const fieldDef = fields.find(f => f.id === item.fieldId)
    return <li key={item.id} tabIndex={item.conflict ? -1 : undefined} className={item.conflict ? 'time-conflict' : undefined}>
      <b>{fieldDef ? fieldLabel(fieldDef) : item.fieldKey}</b>{' · '}
      {value.kind === 'reference' ? <button className="quiet" type="button"
        onClick={() => openEntity(value.value)}>{text} →</button> : <span>{text}</span>}
      {item.conflict && <strong className="time-conflict-label">{pro ? '单值正史冲突' : '同一属性有不同的正史记录'}</strong>}
      {item.coarseBoundaryHint && <span className="coarse-badge">{coarseBoundaryLabel(calendar, item)}</span>}
      <RecordDetails pro={pro} calendar={calendar} item={item} retired={retired} />
      {editable && state && writable && <div className="wrap">
        {applicable.some(field => field.id === item.fieldId) && <>
          <button type="button" disabled={!!draft} onClick={() => { setRetiringFactId(null); setDraft(editFact(state, item, 'correct', calendar, precision)); jump('time-actions') }}>更正</button>
          {canSplit(item.from, item.to, tick) && <button type="button" disabled={!!draft}
            onClick={() => { setRetiringFactId(null); setDraft(editFact(state, item, 'change', calendar, precision)); jump('time-actions') }}>记录变化</button>}
        </>}
        {retiringFactId === item.id ? <span className="inline-confirm wrap" role="alert">
          <span>移除后从新修订起不再当前生效，历史修订仍完整保留（不同于设定世界时间结束）。</span>
          <button type="button" className="primary" onClick={() => retireFact(item)}>确认移除</button>
          <button type="button" onClick={() => setRetiringFactId(null)}>取消</button>
        </span> : <button type="button" disabled={!!draft} onClick={() => setRetiringFactId(item.id)}>移除事实</button>}
      </div>}
    </li>
  }

  function relationRow(item: TimeRelation, editable = false, retired?: number | null) {
    const direction = { outgoing: '正向', incoming: '反向', symmetric: '对称', self: '自关联' }[item.direction]
    return <li key={item.id}>
      {pro ? <><b>{item.label ?? item.name}</b> · {direction} · </> :
        item.direction !== 'incoming' && <><b>{label(entity.id)}</b> {item.direction === 'symmetric' ? '与 ' : item.name + ' '}</>}
      <button className="quiet" type="button" onClick={() => openEntity(item.otherEntityId)}>{label(item.otherEntityId)} →</button>
      {!pro && item.direction === 'incoming' && <> {item.name} {label(entity.id)}{item.label && '（' + item.label + '）'}</>}
      {!pro && item.direction === 'symmetric' && <> 互为{item.name}</>}
      {item.coarseBoundaryHint && <span className="coarse-badge">{coarseBoundaryLabel(calendar, item)}</span>}
      <RecordDetails pro={pro} calendar={calendar} item={item} retired={retired} />
      {editable && state && writable && <div className="wrap">
        <button type="button" disabled={!!draft} onClick={() => { setRetiringId(null); setDraft(editRelation(state, item, calendar, precision)); jump('time-actions') }}>更正关系</button>
        {retiringId === item.id ? <span className="inline-confirm wrap" role="alert">
          <span>移除后不再当前生效，历史修订仍完整保留。</span>
          <button type="button" className="primary" onClick={() => retireRelation(item)}>确认移除</button>
          <button type="button" onClick={() => setRetiringId(null)}>取消</button>
        </span> : <button type="button" disabled={!!draft} onClick={() => setRetiringId(item.id)}>移除关系</button>}
      </div>}
    </li>
  }

  const uncertain = state ? state.timePending.facts.length + state.timePending.relations.length : 0
  const conflicts = state?.facts.filter(x => x.conflict).length ?? 0
  const currentFormatted = formatCalendarDate(calendar, tick, precision)
  const stepUnit = calendar.levels[precision]?.name ?? '刻'
  const editorKey = draft
    ? draft.type + (draft.type === 'fact' && draft.edit ? ':' + draft.edit.operation + ':' + draft.edit.fact.id : '')
      + (draft.type === 'relation' && draft.edit ? ':' + draft.edit.id : '')
    : ''

  return <details className="time-panel" open={panelOpen} onToggle={e => setPanelOpen(e.currentTarget.open)} aria-label="时间与关系">
    <summary>时间与关系　<small>{currentFormatted}{revision ? ' · 旧修订只读' : ''}{draft ? ' · 编辑中' : ''}{displayed?.error ? ' · 读取失败' : ''}</small>
      {!!conflicts && <em> 冲突 {conflicts} 条</em>}{!!uncertain && <em> 时间待定 {uncertain} 条</em>}
      {state && state.facts.some(x => x.value.kind === 'unknown') && <em> 有未知值</em>}
    </summary>
    <div className="wrap between time-title">
      <h2 id="time-heading" tabIndex={-1}>查看世界时间 <Help title="时间">选择任意年月日（或展开时分秒）查看当时的资料，不会修改设定。创作修订记录作者修改过的版本。</Help></h2>
      <div className="wrap">
        <button type="button" className="quiet" onClick={onOpenCalendarPanel}>时间与历法 →</button>
        <button type="button" className="quiet" onClick={() => jump('entity-edit')}>{pro ? '编辑实体资料' : '编辑基本资料'} ↑</button>
        <button type="button" className="quiet" onClick={() => jump('history-title')}>查看历史</button>
      </div>
    </div>
    <div className="time-controls">
      {calendars.length >= 2 && <div className="cal-switcher-inline wrap">
        <label htmlFor="time-cal-select">当前查看历法</label>
        <select id="time-cal-select" value={calendar.id} onChange={e => onSelectCalendar(e.target.value)}>
          {calendars.map(c => <option key={c.id} value={c.id}>{c.name}{c.isDefault ? '（默认）' : ''}</option>)}
        </select>
      </div>}
      <form className="tick-form" onSubmit={event => {
        event.preventDefault()
        if (inputError || inputTick === null) {
          setInputError(inputError || '请填写完整的日期时间。')
          return
        }
        selectTick(inputTick, inputPrecision)
      }}>
        <CalendarDateInput
          compact
          calendar={calendar}
          tick={inputTick}
          precision={inputPrecision}
          pro={pro}
          label="查询时间"
          onChange={next => {
            setInputTick(next.tick)
            setInputPrecision(next.precision)
            setInputError(next.error ?? '')
          }}
        />
        <div className="wrap tick-actions">
          <button type="button" disabled={tick <= Number.MIN_SAFE_INTEGER} onClick={() => stepSlot(-1)}>上一{stepUnit}</button>
          <button type="submit" className="primary" disabled={!!inputError || inputTick === null}>查看此时</button>
          <button type="button" disabled={tick >= Number.MAX_SAFE_INTEGER} onClick={() => stepSlot(1)}>下一{stepUnit}</button>
          <button className="quiet" type="button" onClick={() => setRefresh(value => value + 1)}>刷新记录</button>
        </div>
      </form>
      <details className="filters" open={filtersOpen} onToggle={e => setFiltersOpen(e.currentTarget.open)}><summary>筛选与创作修订</summary><div className="pair">
        <label>查看设定状态<select value={statuses}
          onChange={event => setSelection({ ...selection, statuses: event.target.value })}>
          <option value="canon">正史</option><option value="draft">草稿</option><option value="canon,draft">正史与草稿</option>
          <option value="noncanon">非正史</option><option value="abandoned">废弃</option>
          <option value="canon,draft,noncanon,abandoned">全部状态</option>
        </select></label>
        <label>创作修订<select disabled={!history} value={revision}
          onChange={event => setSelection({ ...selection, revision: event.target.value })}>
          <option value="">最新修订</option>
          {!history && revision && <option value={revision}>修订 {revision}（只读）</option>}
          {history?.revisions.map(item => <option key={item.revision} value={item.revision}>
            修订 {item.revision} · {item.reason}（只读）
          </option>)}
        </select></label>
      </div></details>
    </div>
    {history && <div className="time-ruler" role="region" aria-label="关键时刻标尺">
      <div className="ruler-head wrap between">
        <b>关键时刻标尺</b>
        {recordedTicks.size > 0 && <small>共 {recordedTicks.size} 个节点</small>}
      </div>
      <div className="ruler-track">
        {rulerNodes.map(node => {
          const isCurrent = node.tick === tick
          const isRecorded = recordedTicks.has(node.tick)
          const formatted = formatCalendarDate(calendar, node.tick, node.precision)
          return <button key={node.tick} type="button"
            className={'ruler-node' + (isRecorded ? ' recorded' : '')}
            aria-current={isCurrent ? 'true' : undefined}
            aria-label={`跳转到 ${formatted}${isRecorded ? '（有记录变化节点）' : '（当前时间）'}`}
            onClick={() => selectTick(node.tick, node.precision)}>
            <span className="ruler-dot" aria-hidden="true" />
            <span className="ruler-label">{formatted}</span>
          </button>
        })}
      </div>
    </div>}
    {revision && <p>正在查看修订 {revision}，此视图只读。</p>}
    {displayed?.error && <p className="warning" role="alert">{formatErrorMessage(displayed.error, pro)}</p>}
    {!displayed && <p role="status">正在读取时间记录…</p>}
    {state && history && <>
      <div className="wrap time-status">
        <b role="status">当前时间 {formatCalendarDate(calendar, state.tick, precision)}</b>
        <small>{state.revision === null ? '尚无创作修订' : `创作修订 ${state.revision}`}</small>
        <button type="button" onClick={() => jump('active-facts')}>生效事实 · {state.facts.length}</button>
        <button type="button" onClick={() => jump('active-relations')}>生效关系 · {state.relations.length}</button>
        {draft && writable && <button type="button" onClick={() => jump('time-actions')}>继续编辑时间草稿</button>}
        {state.facts.some(item => item.conflict) && <button type="button" className="warning" onClick={() => {
          const row = document.querySelector<HTMLElement>('.time-current .time-conflict')
          row?.focus()
          row?.scrollIntoView({ block: 'center' })
        }}>冲突 · {state.facts.filter(item => item.conflict).length} 条</button>}
      </div>
      <div className="time-current">
        <section>
          <h3 id="active-facts" tabIndex={-1}>生效事实</h3>
          {!state.facts.length && <p>此刻无生效事实。</p>}
          <ul className="time-records">{state.facts.map(item => factRow(item, true))}</ul>
          {applicable.filter(field => !history.facts.some(item =>
            item.fieldId === field.id && item.createdRevision <= (state.revision ?? 0))).map(field =>
              <p key={field.id}>{fieldLabel(field)} · 未录入</p>)}
        </section>
        <section>
          <h3 id="active-relations" tabIndex={-1}>生效关系</h3>
          {!state.relations.length && <p>此刻无生效关系。</p>}
          <ul className="time-records">{state.relations.map(item => relationRow(item, true))}</ul>
        </section>
      </div>
      <details open className="time-pending">
        <summary>时间待定 · {state.timePending.facts.length + state.timePending.relations.length} 条</summary>
        <ul className="time-records">
          {state.timePending.facts.map(item => factRow(item, true))}
          {state.timePending.relations.map(item => relationRow(item, true))}
        </ul>
      </details>
      <div id="time-actions" tabIndex={-1}>
        {writable && (draft ? <TimeEditor pro={pro} calendar={calendar} key={editorKey} draft={draft} set={setDraft} fields={applicable}
          entities={entities} history={history} current={state} save={save} /> :
          <div className="wrap">
            <button type="button" onClick={() => { setDraft(newQuickFact(state, calendar, precision)); jump('time-actions') }}>
              {pro ? '＋ 快速添加动态属性' : '＋ 添加随时间变化的属性'}
            </button>
            {pro && !!applicable.length && <button type="button" onClick={() => openField(applicable[0]!.id)}>添加动态事实</button>}
            <button type="button" onClick={() => { setDraft({ type: 'relationType', name: '', inverseLabel: '', symmetric: false }); jump('time-actions') }}>新建关系类型</button>
            {!!history.relationTypes.length && <button type="button" onClick={() => {
              setDraft({
                ...newStatement(state, calendar, precision), type: 'relation', typeId: history.relationTypes[0]!.id, targetId: '',
              }); jump('time-actions')
            }}>添加关系</button>}
          </div>)}
      </div>
    </>}
    {historySlot && createPortal(
      <details className="time-history" open={historyOpen} onToggle={e => setHistoryOpen(e.currentTarget.open)}>
        <summary id="history-title">历史记录{history && ` · ${history.facts.length + history.relations.length} 条`}</summary>
        {!history ? <p>{displayed?.error ? '读取历史失败，请刷新记录。' : '正在读取历史…'}</p> : <>
          {!history.facts.length && !history.relations.length && <p>暂无历史记录。</p>}
          <ul className="time-records">
            {[...history.facts, ...history.relations].sort((a, b) => order(a) - order(b) || a.createdRevision - b.createdRevision)
              .map(item => 'fieldId' in item ? factRow(item, false, item.retiredRevision) : relationRow(item, false, item.retiredRevision))}
          </ul>
        </>}
        <button type="button" className="quiet" onClick={() => jump('time-heading')}>返回时间与关系 ↑</button>
      </details>, historySlot)}
  </details>
}
