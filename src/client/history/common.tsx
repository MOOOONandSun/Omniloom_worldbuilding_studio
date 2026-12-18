import { useEffect, useState } from 'react'
import type { CauseLink, SnapshotStatement, TimelineEvent, WithoutRecordId } from '../../shared/history'
import { formatCalendarDate } from '../../shared/calendar'
import type { FactValue, ProjectOverview, WorldCalendar } from '../../shared/projects'
import type { Boundary, CanonStatus } from '../../shared/time'
import type { TimeSelection } from '../time/view'
import { request } from '../api'
import { distinguish } from '../guide'
import { CalendarDateInput, formatEventTime } from '../time/date-input'
import { fieldLabel } from '../v03/types'
import './history.css'

export const historySections = {
  timeline: '历史时间线', graph: '知识图谱', checks: '一致性检查', revisions: '创作修订',
} as const
export type HistorySection = keyof typeof historySections
export function isHistorySection(section: string | undefined): section is HistorySection {
  return section !== undefined && Object.hasOwn(historySections, section)
}

export const statusLabels: Record<CanonStatus, string> = { canon: '正史', draft: '草稿', noncanon: '非正史', abandoned: '废弃' }
export type HistoryProps = {
  root: string; revisionsRoot?: string; minRevision?: number; overview: ProjectOverview; calendar: WorldCalendar; selection: TimeSelection; pro: boolean
  onSelection: (selection: TimeSelection) => void; onOpenEntity: (id: string) => void; onOpenEvent: (id: string) => void
}

export function useRemote<T>(url: string, version = 0) {
  const [res, setRes] = useState<{ key: string; value?: T; error?: string }>()
  const [retry, setRetry] = useState(0)
  const key = url + ':' + version + ':' + retry
  useEffect(() => {
    if (!url) return
    let active = true
    request<T>(url).then(value => {
      if (active) setRes({ key, value })
    }, error => {
      if (active) setRes({ key, error: error instanceof Error ? error.message : '读取失败' })
    })
    return () => { active = false }
  }, [url, key])
  return { value: res?.key === key ? res.value : undefined, error: res?.key === key ? res.error : undefined,
    refresh: () => setRetry(n => n + 1) }
}

export function RemoteStatus({ error, ready, retry }: { error?: string; ready: boolean; retry: () => void }) {
  if (error) return <p role="alert" className="warning">{error} <button type="button" onClick={retry}>重试</button></p>
  return ready ? null : <p role="status">正在读取…</p>
}

export function timeText(calendar: WorldCalendar, tick: number, precision: number) {
  try { return formatCalendarDate(calendar, tick, Math.min(calendar.levels.length - 1, precision)) }
  catch { return '刻度 ' + tick }
}

export function valueText(value: FactValue, overview: ProjectOverview) {
  switch (value.kind) {
    case 'text': return value.value || '空文字'
    case 'number': return String(value.value)
    case 'boolean': return value.value ? '是' : '否'
    case 'reference': return distinguish(overview.entities, value.value)
    case 'null': return '明确为空'
    case 'unknown': return '值尚未知'
  }
}

export function boundaryText(boundary: Boundary, side: 'from' | 'to', calendar: WorldCalendar) {
  switch (boundary.kind) {
    case 'known': return timeText(calendar, boundary.tick, boundary.precision ?? 0)
    case 'unknown': return '待定'
    case 'unbounded': return side === 'from' ? '无起点限制' : '无终点限制'
  }
}

export function timelineDate(event: TimelineEvent, calendar: WorldCalendar) {
  return formatEventTime(calendar, event)
}

export function HistoryTime({ calendar, selection, onSelection, pro }: Pick<HistoryProps, 'calendar' | 'selection' | 'onSelection' | 'pro'>) {
  const [entry, setEntry] = useState({ tick: selection.tick as number | null, precision: selection.precision, error: undefined as string | undefined })
  useEffect(() => { setEntry({ tick: selection.tick, precision: selection.precision, error: undefined }) }, [selection.tick, selection.precision])
  return <div className="history-time">
    <CalendarDateInput calendar={calendar} tick={entry.tick} precision={entry.precision} pro={pro} compact label="查看的世界时间"
      onChange={change => setEntry({ ...change, error: change.error })} />
    <div className="wrap"><button type="button" disabled={entry.tick === null || !!entry.error ||
      (entry.tick === selection.tick && entry.precision === selection.precision)}
      onClick={() => { if (entry.tick !== null) onSelection({ ...selection, tick: entry.tick, precision: entry.precision }) }}>查看此时刻</button>
      <small>当前：{timeText(calendar, selection.tick, selection.precision)}</small></div>
  </div>
}

export function RecordLine({ row, overview, calendar, typeNames, open }: {
  row: SnapshotStatement | WithoutRecordId; overview: ProjectOverview; calendar: WorldCalendar
  typeNames?: ReadonlyMap<string, string>; open?: (id: string) => void
}) {
  const entity = (id: string) => open
    ? <button type="button" className="quiet link-item" onClick={() => open(id)}>{distinguish(overview.entities, id)}</button>
    : distinguish(overview.entities, id)
  return <span className="history-record">
    {row.kind === 'fact'
      ? <span>{entity(row.entityId)} · {(() => { const fd = overview.fields.find(item => item.id === row.fieldId); return fd ? fieldLabel(fd) : '属性' })()}：{valueText(row.value, overview)}</span>
      : <span>{entity(row.sourceId)}　{typeNames?.get(row.typeId) ?? '关系'} →　{entity(row.targetId)}</span>}
    <small>{boundaryText(row.from, 'from', calendar)} → {boundaryText(row.to, 'to', calendar)}
      {row.to.kind === 'known' ? ' 前（不含）' : ''} · {statusLabels[row.canonStatus]} · {row.source}</small>
  </span>
}

export function describeLink(link: CauseLink, events: ReadonlyMap<string, TimelineEvent>) {
  return (events.get(link.causeId)?.title ?? '原因') + ' → ' + (events.get(link.effectId)?.title ?? '结果')
}
