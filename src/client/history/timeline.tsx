import { useState } from 'react'
import type { CauseLink, Timeline as TimelineData } from '../../shared/history'
import { canonStatuses } from '../../shared/time'
import type { CanonStatus } from '../../shared/time'
import { request } from '../api'
import { distinguish } from '../guide'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RemoteStatus, statusLabels, timelineDate, useRemote } from './common'
import type { HistoryProps } from './common'
import { ChroniclePlayer } from './chronicle-player'
import { Network } from './network'

export function TimelineView({ root, overview, calendar, selection, pro, onSelection, onOpenEvent, onCreateEvent, version }: HistoryProps & { version: number; onCreateEvent?: () => void }) {
  const url = root + '/timeline'
  const [timeFilter, setTimeFilter] = useState(false)
  const [from, setFrom] = useState({ tick: selection.tick as number | null, precision: defaultPrecision(calendar), error: undefined as string | undefined })
  const [to, setTo] = useState({ tick: null as number | null, precision: defaultPrecision(calendar), error: undefined as string | undefined })
  const [chosen, setChosen] = useState({ from: undefined as number | undefined, to: undefined as number | undefined })
  const [person, setPerson] = useState('')
  const [status, setStatus] = useState<CanonStatus | ''>('')
  const [cause, setCause] = useState('')
  const [effect, setEffect] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const readOnly = Boolean(overview.project.archivedAt)
  const params = new URLSearchParams()
  if (status) params.set('statuses', status)
  if (person) params.set('entityId', person)
  if (chosen.from !== undefined) params.set('from', String(chosen.from))
  if (chosen.to !== undefined) params.set('to', String(chosen.to))
  const { value, error, refresh } = useRemote<TimelineData>(url + (params.size ? '?' + params.toString() : ''), version)
  const events = value?.events ?? []
  const byId = new Map(events.map(item => [item.id, item]))
  const active = events.filter(item => item.timing.kind !== 'unknown')
  const pending = events.filter(item => item.timing.kind === 'unknown')
  const hasFilters = Boolean(status || person || chosen.from !== undefined || chosen.to !== undefined)
  const invalidWindow = from.tick !== null && to.tick !== null && from.tick >= to.tick
  const label = (id: string) => byId.get(id)?.title ?? '事件'

  async function change(write: () => Promise<unknown>, success: string, reset = false) {
    setBusy(true); setMessage('')
    try {
      await write()
      if (reset) { setCause(''); setEffect(''); setNote('') }
      refresh(); setMessage(success)
    } catch (err) { setMessage(err instanceof Error ? err.message : '未能保存因果连接') }
    finally { setBusy(false) }
  }

  function list(items: typeof events) {
    return <ol className="timeline-list">{items.map(item => <li key={item.id} data-effects={item.hasAppliedEffects ? 'true' : undefined}>
      <time>{timelineDate(item, calendar)}</time>
      <div>
        <button type="button" className="quiet link-item" onClick={() => onOpenEvent(item.id)}>{item.title}</button>
        <small>{statusLabels[item.canonStatus]}{item.hasAppliedEffects && ' · 有已应用效果'}</small>
      </div>
    </li>)}</ol>
  }

  return <section className="history-panel" aria-label="历史时间线">
    <div className="pair">
      <label>参与者或地点<select value={person} onChange={e => setPerson(e.target.value)}>
        <option value="">全部资料</option>
        {overview.entities.map(item => <option key={item.id} value={item.id}>{distinguish(overview.entities, item.id)}</option>)}
      </select></label>
      <label>事件状态<select value={status} onChange={e => setStatus(e.target.value as CanonStatus | '')}>
        <option value="">全部状态</option>{canonStatuses.map(v => <option key={v} value={v}>{statusLabels[v]}</option>)}
      </select></label>
    </div>
    <details open={timeFilter} onToggle={e => setTimeFilter(e.currentTarget.open)}>
      <summary>按时间范围筛选{(chosen.from !== undefined || chosen.to !== undefined) && ' · 已启用'}</summary>
      <div className="pair">
        <CalendarDateInput calendar={calendar} label="从（含）" tick={from.tick} precision={from.precision} pro={pro}
          onChange={v => setFrom({ ...v, error: v.error })} />
        <CalendarDateInput calendar={calendar} label="到（不含）" tick={to.tick} precision={to.precision} pro={pro}
          onChange={v => setTo({ ...v, error: v.error })} />
      </div>
      {invalidWindow && <p role="alert">结束时间须晚于起始时间。</p>}
      <div className="wrap">
        <button type="button" disabled={!!from.error || !!to.error || invalidWindow} onClick={() => setChosen({
          from: from.tick ?? undefined, to: to.tick ?? undefined,
        })}>应用时间筛选</button>
        <button type="button" onClick={() => setChosen({ from: undefined, to: undefined })}>清除时间筛选</button>
      </div>
    </details>
    <RemoteStatus error={error} ready={!!value} retry={refresh} />
    {value && !events.length && !hasFilters && (
      <div className="chronicle-empty" aria-label="编年史空态">
        <p>还没有记录任何事件。</p>
        {!readOnly && onCreateEvent && (
          <button type="button" className="primary" onClick={onCreateEvent}>记录第一件事</button>
        )}
      </div>
    )}
    {value && (events.length > 0 || hasFilters) && <>
      {events.length > 0 && (
        <ChroniclePlayer
          root={root}
          events={events}
          calendar={calendar}
          pro={pro}
          onOpenEvent={onOpenEvent}
          onSyncWorkspaceTime={(tick, precision) => onSelection({ ...selection, tick, precision })}
        />
      )}
      <h2>按发生时间 · {active.length} 条</h2>
      {active.length ? list(active) : <p>没有符合筛选条件的已定时事件。</p>}
      {!!pending.length && <><h2>时间待定 · {pending.length} 条</h2>{list(pending)}</>}
      <hr /><h2>事件因果图</h2>
      <Network title="作者记录的因果连接" label={label} open={onOpenEvent}
        links={value.links.map(link => ({ id: link.id, source: link.causeId, target: link.effectId, caption: link.note || '导致', directed: true }))} />
      {value.links.length ? <ul className="history-list">
        {value.links.map(link => <li key={link.id}>
          <div className="wrap">
            <button type="button" className="quiet" onClick={() => onOpenEvent(link.causeId)}>{label(link.causeId)}</button>
            <span>导致 →</span>
            <button type="button" className="quiet" onClick={() => onOpenEvent(link.effectId)}>{label(link.effectId)}</button>
            {!readOnly && <button type="button" className="actions-end" disabled={busy}
              aria-label={'移除因果：' + label(link.causeId) + ' → ' + label(link.effectId)}
              onClick={() => void change(() => request(url + '/causes/' + link.id, 'DELETE'), '已移除因果连接')}>移除</button>}
          </div>
          {link.note && <small>{link.note}</small>}
        </li>)}
      </ul> : <p>当前筛选中没有因果连接。</p>}
      {!readOnly && <details>
        <summary>新增因果连接</summary>
        <div className="pair">
          <label>原因事件<select value={cause} onChange={e => setCause(e.target.value)}>
            <option value="">请选择</option>{events.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select></label>
          <label>结果事件<select value={effect} onChange={e => setEffect(e.target.value)}>
            <option value="">请选择</option>{events.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select></label>
        </div>
        <label>因果说明（可选）<textarea rows={2} maxLength={1000} value={note} onChange={e => setNote(e.target.value)} /></label>
        <button type="button" className="primary" disabled={busy || !byId.has(cause) || !byId.has(effect) || cause === effect}
          onClick={() => void change(() => request<CauseLink>(url + '/causes', 'POST', { causeId: cause, effectId: effect, note }), '已保存因果连接', true)}>
          保存因果连接
        </button>
      </details>}
      {message && <p role="status">{message}</p>}
    </>}
  </section>
}
