import { useMemo, useState } from 'react'
import type { EventSummary } from '../../shared/events'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import type { CanonStatus } from '../../shared/time'
import { canonStatuses } from '../../shared/time'
import { request } from '../api'
import { distinguish } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RemoteStatus, statusLabels, timeText, useRemote } from '../history/common'
import { attitudeLabels } from './types'
import type { KnowledgeAttitude, KnowledgeList, KnowledgeRecord } from './types'
import { SingleTrashPurgeDialog } from '../v11/purge-dialog'
import type { SinglePurgeTarget } from '../v11/purge-dialog'
import './v03.css'
import '../v11/v11.css'

const attitudes: KnowledgeAttitude[] = ['believes', 'doubts', 'rejects', 'unknown']

const attitudeClass: Record<KnowledgeAttitude, string> = {
  believes: 'accent',
  doubts: 'gold',
  rejects: 'crimson',
  unknown: '',
}

export function KnowledgeView({
  root, branchId, branchName, overview, calendar, pro, readOnly, onOpenEntity, onOpenEvent, onOpenWorldTrash, run,
}: {
  root: string
  branchId: string
  branchName: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  onOpenEntity: (id: string) => void
  onOpenEvent: (id: string) => void
  onOpenWorldTrash?: () => void
  run: Run
}) {
  const [refreshKey, setRefreshKey] = useState(0)
  const [holderFilter, setHolderFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<'' | CanonStatus>('')
  const [showTrash, setShowTrash] = useState(false)
  const [filterByTime, setFilterByTime] = useState(false)
  const [purgeTarget, setPurgeTarget] = useState<SinglePurgeTarget>()
  const [viewDate, setViewDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })

  // Create form
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({
    holderId: '',
    subjectId: '',
    sourceEventId: '',
    receivedFromId: '',
    claim: '',
    source: '',
    attitude: 'believes' as KnowledgeAttitude,
    canonStatus: 'canon' as CanonStatus,
    hasLearned: true,
    learnedTick: 0 as number | null,
    learnedPrec: defaultPrecision(calendar),
    learnedErr: undefined as string | undefined,
    hasEnded: false,
    endedTick: 0 as number | null,
    endedPrec: defaultPrecision(calendar),
    endedErr: undefined as string | undefined,
  })

  // Edit / Transition states
  const [editing, setEditing] = useState<{
    record: KnowledgeRecord
    subjectId: string
    sourceEventId: string
    claim: string
    source: string
    attitude: KnowledgeAttitude
    canonStatus: CanonStatus
    hasLearned: boolean
    learnedTick: number | null
    learnedPrec: number
    learnedErr?: string
    hasEnded: boolean
    endedTick: number | null
    endedPrec: number
    endedErr?: string
  }>()

  const [transitioning, setTransitioning] = useState<{
    record: KnowledgeRecord
    atTick: number | null
    atPrec: number
    atErr?: string
    claim: string
    source: string
    attitude: KnowledgeAttitude
    canonStatus: CanonStatus
    subjectId: string
    sourceEventId: string
  }>()

  const query = new URLSearchParams({ branchId })
  if (holderFilter) query.set('holderId', holderFilter)
  if (statusFilter) query.set('status', statusFilter)
  if (showTrash) query.set('includeDeleted', '1')
  if (filterByTime && viewDate.tick !== null && !viewDate.error) query.set('tick', String(viewDate.tick))

  const listRemote = useRemote<KnowledgeList>(`${root}/v03/knowledge?${query}`, refreshKey)
  const branchEventsUrl = branchId === overview.project.mainBranchId
    ? `${root}/events`
    : `${root}/v03/branches/${branchId}/events`
  const eventsRemote = useRemote<EventSummary[]>(branchEventsUrl, refreshKey)

  const activeEntities = overview.entities.filter(e => !e.archivedAt)
  const label = (id: string) => distinguish(overview.entities, id)
  const eventTitle = (id: string) => eventsRemote.value?.find(e => e.id === id)?.title ?? '关联事件'

  const allLoaded = useMemo(() => [
    ...(listRemote.value?.records ?? []),
    ...(listRemote.value?.timePending ?? []),
  ], [listRemote.value])

  const recordById = useMemo(() => new Map(allLoaded.map(r => [r.id, r])), [allLoaded])

  function submitCreate() {
    if (readOnly || !form.holderId || !form.claim.trim()) return
    if ((form.hasLearned && (form.learnedTick === null || form.learnedErr)) ||
      (form.hasEnded && (form.endedTick === null || form.endedErr))) return
    run(async () => {
      await request<KnowledgeRecord>(`${root}/v03/knowledge`, 'POST', {
        branchId,
        holderId: form.holderId,
        subjectId: form.subjectId || null,
        sourceEventId: form.sourceEventId || null,
        basisFactId: null,
        receivedFromId: form.receivedFromId || null,
        claim: form.claim.trim(),
        source: form.source.trim(),
        attitude: form.attitude,
        canonStatus: form.canonStatus,
        learnedTick: form.hasLearned ? form.learnedTick : null,
        endedTick: form.hasEnded ? form.endedTick : null,
      })
      setForm(prev => ({ ...prev, claim: '', source: '', receivedFromId: '' }))
      setCreating(false)
      setRefreshKey(k => k + 1)
    }, '角色认知已记录')
  }

  function startEdit(r: KnowledgeRecord) {
    setTransitioning(undefined)
    setEditing({
      record: r,
      subjectId: r.subjectId ?? '',
      sourceEventId: r.sourceEventId ?? '',
      claim: r.claim,
      source: r.source,
      attitude: r.attitude,
      canonStatus: r.canonStatus,
      hasLearned: r.learnedTick !== null,
      learnedTick: r.learnedTick ?? 0,
      learnedPrec: defaultPrecision(calendar),
      hasEnded: r.endedTick !== null,
      endedTick: r.endedTick ?? 0,
      endedPrec: defaultPrecision(calendar),
    })
  }

  function submitEdit() {
    if (readOnly || !editing || !editing.claim.trim()) return
    if ((editing.hasLearned && (editing.learnedTick === null || editing.learnedErr)) ||
      (editing.hasEnded && (editing.endedTick === null || editing.endedErr))) return
    run(async () => {
      await request<KnowledgeRecord>(`${root}/v03/knowledge/${editing.record.id}`, 'PATCH', {
        expectedVersion: editing.record.version,
        subjectId: editing.subjectId || null,
        sourceEventId: editing.sourceEventId || null,
        basisFactId: editing.record.basisFactId,
        claim: editing.claim.trim(),
        source: editing.source.trim(),
        attitude: editing.attitude,
        canonStatus: editing.canonStatus,
        learnedTick: editing.hasLearned ? editing.learnedTick : null,
        endedTick: editing.hasEnded ? editing.endedTick : null,
      })
      setEditing(undefined)
      setRefreshKey(k => k + 1)
    }, '认知记录已更新')
  }

  function startTransition(r: KnowledgeRecord) {
    setEditing(undefined)
    const suggested = r.learnedTick !== null ? r.learnedTick + 1 : 0
    setTransitioning({
      record: r,
      atTick: suggested,
      atPrec: defaultPrecision(calendar),
      claim: r.claim,
      source: r.source,
      attitude: r.attitude === 'doubts' ? 'believes' : r.attitude,
      canonStatus: r.canonStatus,
      subjectId: r.subjectId ?? '',
      sourceEventId: '',
    })
  }

  function submitTransition() {
    if (readOnly || !transitioning || !transitioning.claim.trim() || transitioning.atTick === null || transitioning.atErr) return
    run(async () => {
      await request(`${root}/v03/knowledge/${transitioning.record.id}/transition`, 'POST', {
        expectedVersion: transitioning.record.version,
        at: transitioning.atTick,
        subjectId: transitioning.subjectId || null,
        sourceEventId: transitioning.sourceEventId || null,
        basisFactId: transitioning.record.basisFactId,
        claim: transitioning.claim.trim(),
        source: transitioning.source.trim(),
        attitude: transitioning.attitude,
        canonStatus: transitioning.canonStatus,
      })
      setTransitioning(undefined)
      setRefreshKey(k => k + 1)
    }, '观点演变已记录')
  }

  function toggleDeleted(r: KnowledgeRecord, deleted: boolean) {
    run(async () => {
      await request(`${root}/v03/knowledge/${r.id}/archive`, 'PATCH', {
        expectedVersion: r.version,
        archived: deleted,
      })
      setRefreshKey(k => k + 1)
    }, deleted ? '认知记录已移入回收站' : '认知记录已恢复')
  }

  function renderCard(r: KnowledgeRecord) {
    const prior = r.receivedFromId ? recordById.get(r.receivedFromId) : undefined
    const isEditing = editing?.record.id === r.id
    const isTrans = transitioning?.record.id === r.id
    return <li key={r.id} className={'knowledge-card' + (r.archivedAt ? ' deleted' : '')} data-attitude={r.attitude}>
      <div className="wrap between">
        <div className="wrap">
          <button type="button" className="quiet link-item" onClick={() => onOpenEntity(r.holderId)}>
            <b>{label(r.holderId)}</b>
          </button>
          <span className={'v03-pill ' + attitudeClass[r.attitude]}>{attitudeLabels[r.attitude]}</span>
          <span className="v03-pill">{statusLabels[r.canonStatus]}</span>
          {r.archivedAt && <span className="v03-pill crimson">已删除</span>}
        </div>
        {!readOnly && <div className="wrap">
          {!r.archivedAt && r.learnedTick !== null && <button type="button" onClick={() => startTransition(r)}>记录演变</button>}
          {!r.archivedAt && <button type="button" className="quiet" onClick={() => startEdit(r)}>更正</button>}
          <button type="button" className="quiet" onClick={() => toggleDeleted(r, !r.archivedAt)}>
            {r.archivedAt ? '恢复' : '删除'}
          </button>
          {r.archivedAt && (
            <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'knowledge', id: r.id, title: r.claim.slice(0, 60) })}>
              彻底删除
            </button>
          )}
        </div>}
      </div>

      <p className="knowledge-claim">{r.claim}</p>

      <div className="wrap" style={{ fontSize: 12.5, color: 'var(--muted)' }}>
        <span>
          时间：{r.learnedTick !== null ? timeText(calendar, r.learnedTick, calendar.levels.length - 1) : '获得时间待定'}
          {r.endedTick !== null ? ' → ' + timeText(calendar, r.endedTick, calendar.levels.length - 1) + ' 前' : ''}
        </span>
        {r.subjectId && <button type="button" className="quiet link-item" onClick={() => onOpenEntity(r.subjectId!)}>
          涉及：{label(r.subjectId)}
        </button>}
        {r.sourceEventId && <button type="button" className="quiet link-item" onClick={() => onOpenEvent(r.sourceEventId!)}>
          来源事件：{eventTitle(r.sourceEventId)}
        </button>}
        {r.source && <span>信息来源：{r.source}</span>}
      </div>

      {r.receivedFromId && <div className="knowledge-chain">
        传播自：{prior ? `${label(prior.holderId)}「${prior.claim.slice(0, 60)}${prior.claim.length > 60 ? '…' : ''}」` : '前置认知记录'}
      </div>}

      {isEditing && editing && <div className="v03-card-alt">
        <h4>更正当前认知记录</h4>
        <label>认知内容<textarea rows={3} maxLength={20000} value={editing.claim} onChange={e => setEditing({ ...editing, claim: e.target.value })} /></label>
        <div className="pair">
          <label>态度
            <select value={editing.attitude} onChange={e => setEditing({ ...editing, attitude: e.target.value as KnowledgeAttitude })}>
              {attitudes.map(a => <option key={a} value={a}>{attitudeLabels[a]}</option>)}
            </select>
          </label>
          <label>记录状态
            <select value={editing.canonStatus} onChange={e => setEditing({ ...editing, canonStatus: e.target.value as CanonStatus })}>
              {canonStatuses.map(s => <option key={s} value={s}>{statusLabels[s]}</option>)}
            </select>
          </label>
        </div>
        <div className="pair">
          <label>涉及对象（可选）
            <select value={editing.subjectId} onChange={e => setEditing({ ...editing, subjectId: e.target.value })}>
              <option value="">不指定</option>
              {activeEntities.map(e => <option key={e.id} value={e.id}>{label(e.id)}</option>)}
            </select>
          </label>
          <label>信息来源说明<input maxLength={500} value={editing.source} onChange={e => setEditing({ ...editing, source: e.target.value })} /></label>
        </div>
        <label>来源事件（可选）
          <select value={editing.sourceEventId} onChange={e => setEditing({ ...editing, sourceEventId: e.target.value })}>
            <option value="">不关联事件</option>
            {(eventsRemote.value ?? []).map(ev => <option key={ev.id} value={ev.id}>{ev.title}</option>)}
          </select>
        </label>
        <label className="wrap"><input type="checkbox" checked={editing.hasLearned} onChange={e => setEditing({ ...editing, hasLearned: e.target.checked })} /> 明确获得时间</label>
        {editing.hasLearned && <CalendarDateInput calendar={calendar} pro={pro} compact label="获得时间" tick={editing.learnedTick} precision={editing.learnedPrec}
          onChange={v => setEditing(prev => prev ? ({ ...prev, learnedTick: v.tick, learnedPrec: v.precision, learnedErr: v.error }) : prev)} />}
        <label className="wrap"><input type="checkbox" checked={editing.hasEnded} onChange={e => setEditing({ ...editing, hasEnded: e.target.checked })} /> 明确结束时间</label>
        {editing.hasEnded && <CalendarDateInput calendar={calendar} pro={pro} compact label="结束时间（不含）" tick={editing.endedTick} precision={editing.endedPrec}
          onChange={v => setEditing(prev => prev ? ({ ...prev, endedTick: v.tick, endedPrec: v.precision, endedErr: v.error }) : prev)} />}
        <div className="wrap">
          <button type="button" className="primary" disabled={!editing.claim.trim()} onClick={submitEdit}>保存更正</button>
          <button type="button" onClick={() => setEditing(undefined)}>取消</button>
        </div>
      </div>}

      {isTrans && transitioning && <div className="v03-card-alt">
        <h4>记录观点演变（截止旧观点并开启新观点）</h4>
        <CalendarDateInput calendar={calendar} pro={pro} compact label="转变发生时间" tick={transitioning.atTick} precision={transitioning.atPrec}
          onChange={v => setTransitioning(prev => prev ? ({ ...prev, atTick: v.tick, atPrec: v.precision, atErr: v.error }) : prev)} />
        <label>转变后的新认知<textarea rows={3} maxLength={20000} value={transitioning.claim} onChange={e => setTransitioning({ ...transitioning, claim: e.target.value })} /></label>
        <div className="pair">
          <label>新态度
            <select value={transitioning.attitude} onChange={e => setTransitioning({ ...transitioning, attitude: e.target.value as KnowledgeAttitude })}>
              {attitudes.map(a => <option key={a} value={a}>{attitudeLabels[a]}</option>)}
            </select>
          </label>
          <label>新来源说明<input maxLength={500} value={transitioning.source} onChange={e => setTransitioning({ ...transitioning, source: e.target.value })} /></label>
        </div>
        <label>触发事件（可选）
          <select value={transitioning.sourceEventId} onChange={e => setTransitioning({ ...transitioning, sourceEventId: e.target.value })}>
            <option value="">不关联</option>
            {(eventsRemote.value ?? []).map(ev => <option key={ev.id} value={ev.id}>{ev.title}</option>)}
          </select>
        </label>
        <div className="wrap">
          <button type="button" className="primary" disabled={!transitioning.claim.trim() || transitioning.atTick === null || !!transitioning.atErr} onClick={submitTransition}>确认演变</button>
          <button type="button" onClick={() => setTransitioning(undefined)}>取消</button>
        </div>
      </div>}
    </li>
  }

  return <section className="v03-shell" aria-label="角色认知与信息传播">
    <div className="v03-card">
      <div className="wrap between">
        <div className="wrap">
          <span className="v03-pill accent">世界线：{branchName}</span>
          <select aria-label="按持有角色筛选" value={holderFilter} onChange={e => setHolderFilter(e.target.value)} style={{ margin: 0, width: 'auto' }}>
            <option value="">全部角色/资料</option>
            {overview.entities.map(e => <option key={e.id} value={e.id}>{label(e.id)}</option>)}
          </select>
          <select aria-label="按设定状态筛选" value={statusFilter} onChange={e => setStatusFilter(e.target.value as '' | CanonStatus)} style={{ margin: 0, width: 'auto' }}>
            <option value="">全部状态</option>
            {canonStatuses.map(s => <option key={s} value={s}>{statusLabels[s]}</option>)}
          </select>
        </div>
        <div className="wrap">
          <button type="button" aria-pressed={showTrash} onClick={() => setShowTrash(v => !v)}>
            {showTrash ? '隐藏回收站' : '查看回收站'}
          </button>
          {!readOnly && <button type="button" className="primary" onClick={() => setCreating(v => !v)}>
            {creating ? '收起新建' : '＋ 记录角色认知'}
          </button>}
        </div>
      </div>

      <div className="wrap between">
        <div className="v03-tabs" role="group" aria-label="认知时间筛选">
          <button type="button" aria-pressed={!filterByTime} onClick={() => setFilterByTime(false)}>全部历史记录</button>
          <button type="button" aria-pressed={filterByTime} onClick={() => setFilterByTime(true)}>查看指定时刻的认知</button>
        </div>
        {filterByTime && <CalendarDateInput calendar={calendar} pro={pro} compact label="查看时刻" tick={viewDate.tick} precision={viewDate.precision} onChange={setViewDate} />}
      </div>

      {creating && !readOnly && <div className="v03-card-alt">
        <h3>记录角色认知</h3>
        <div className="pair">
          <label>持有者（谁知道/相信）
            <select value={form.holderId} onChange={e => setForm({ ...form, holderId: e.target.value })}>
              <option value="">请选择角色或资料</option>
              {activeEntities.map(e => <option key={e.id} value={e.id}>{label(e.id)}</option>)}
            </select>
          </label>
          <label>涉及对象（关于谁，可选）
            <select value={form.subjectId} onChange={e => setForm({ ...form, subjectId: e.target.value })}>
              <option value="">不指定</option>
              {activeEntities.map(e => <option key={e.id} value={e.id}>{label(e.id)}</option>)}
            </select>
          </label>
        </div>
        <label>认知内容（所知或所信）
          <textarea rows={3} maxLength={20000} placeholder="例如：听说港口已经封锁，认为国王已经失踪" value={form.claim} onChange={e => setForm({ ...form, claim: e.target.value })} />
        </label>
        <div className="pair">
          <label>态度
            <select value={form.attitude} onChange={e => setForm({ ...form, attitude: e.target.value as KnowledgeAttitude })}>
              {attitudes.map(a => <option key={a} value={a}>{attitudeLabels[a]}</option>)}
            </select>
          </label>
          <label>记录状态
            <select value={form.canonStatus} onChange={e => setForm({ ...form, canonStatus: e.target.value as CanonStatus })}>
              {canonStatuses.map(s => <option key={s} value={s}>{statusLabels[s]}</option>)}
            </select>
          </label>
        </div>
        <div className="pair">
          <label>信息来源说明（可选）<input maxLength={500} placeholder="例如：商队传闻、亲眼所见" value={form.source} onChange={e => setForm({ ...form, source: e.target.value })} /></label>
          <label>来源事件（可选）
            <select value={form.sourceEventId} onChange={e => setForm({ ...form, sourceEventId: e.target.value })}>
              <option value="">不关联事件</option>
              {(eventsRemote.value ?? []).map(ev => <option key={ev.id} value={ev.id}>{ev.title}</option>)}
            </select>
          </label>
        </div>
        {!!allLoaded.length && <label>传播来源（从哪条已有认知获知，可选）
          <select value={form.receivedFromId} onChange={e => setForm({ ...form, receivedFromId: e.target.value })}>
            <option value="">无上游传播</option>
            {allLoaded.filter(r => !r.archivedAt).map(r => <option key={r.id} value={r.id}>{label(r.holderId)}：{r.claim.slice(0, 40)}</option>)}
          </select>
        </label>}
        <label className="wrap"><input type="checkbox" checked={form.hasLearned} onChange={e => setForm({ ...form, hasLearned: e.target.checked })} /> 明确获得时间</label>
        {form.hasLearned && <CalendarDateInput calendar={calendar} pro={pro} compact label="获得时间" tick={form.learnedTick} precision={form.learnedPrec}
          onChange={v => setForm(prev => ({ ...prev, learnedTick: v.tick, learnedPrec: v.precision, learnedErr: v.error }))} />}
        <label className="wrap"><input type="checkbox" checked={form.hasEnded} onChange={e => setForm({ ...form, hasEnded: e.target.checked })} /> 明确结束时间</label>
        {form.hasEnded && <CalendarDateInput calendar={calendar} pro={pro} compact label="结束时间（不含）" tick={form.endedTick} precision={form.endedPrec}
          onChange={v => setForm(prev => ({ ...prev, endedTick: v.tick, endedPrec: v.precision, endedErr: v.error }))} />}
        <div className="wrap">
          <button type="button" className="primary" disabled={!form.holderId || !form.claim.trim()} onClick={submitCreate}>保存认知</button>
          <button type="button" onClick={() => setCreating(false)}>取消</button>
        </div>
      </div>}
    </div>

    <RemoteStatus error={listRemote.error} ready={!!listRemote.value} retry={listRemote.refresh} />
    {listRemote.value && <>
      <section className="v03-card" aria-label="生效认知列表">
        <h3>{filterByTime ? '此时刻生效的认知' : '已确定时间的认知'}（{listRemote.value.records.length}）</h3>
        {listRemote.value.records.length
          ? <ul className="v03-list">{listRemote.value.records.map(renderCard)}</ul>
          : <p>当前条件下暂无认知记录。</p>}
      </section>
      {!!listRemote.value.timePending.length && <section className="v03-card" aria-label="获得时间待定的认知">
        <h3>获得时间待定（{listRemote.value.timePending.length}）</h3>
        <ul className="v03-list">{listRemote.value.timePending.map(renderCard)}</ul>
      </section>}
    </>}
    <SingleTrashPurgeDialog
      root={root}
      target={purgeTarget}
      pro={pro}
      onClose={() => setPurgeTarget(undefined)}
      onOpenWorldTrash={onOpenWorldTrash}
      onPurged={() => setRefreshKey(k => k + 1)}
    />
  </section>
}
