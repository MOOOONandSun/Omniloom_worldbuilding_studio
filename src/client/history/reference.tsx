import { Fragment, useEffect, useMemo, useState } from 'react'
import { parseDynamicReferences } from '../../shared/history'
import type { ReferenceLookup } from '../../shared/history'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import type { TimeSelection } from '../time/view'
import { request } from '../api'
import { distinguish } from '../guide'
import { HistoryTime, RemoteStatus, timeText, useRemote, valueText } from './common'
import { fieldLabel } from '../v03/types'

type Marker = ReturnType<typeof parseDynamicReferences>[number]

export function DocumentBodyPreview({ body, root, overview, selection, open }: {
  body: string; root: string; overview: ProjectOverview; selection: TimeSelection; open: (id: string) => void
}) {
  const markers = useMemo(() => parseDynamicReferences(body), [body])
  const uniqueKeys = useMemo(() => {
    const map = new Map<string, string>()
    for (const marker of markers) {
      if (map.size >= 40) break
      if (map.has(marker.raw)) continue
      const tick = marker.fixedTick ? marker.tick : selection.tick
      const query = new URLSearchParams({ entityId: marker.entityId, tick: String(tick) })
      if (marker.fieldId) query.set('fieldId', marker.fieldId)
      if (selection.revision) query.set('revision', selection.revision)
      map.set(marker.raw, root + '/reference?' + query.toString())
    }
    return [...map.entries()]
  }, [markers, root, selection.tick, selection.revision])

  const requestSig = uniqueKeys.map(([raw, url]) => raw + '=' + url).join('|')
  const [resolved, setResolved] = useState<Record<string, ReferenceLookup>>({})

  useEffect(() => {
    if (!uniqueKeys.length) { setResolved({}); return }
    let active = true
    void Promise.all(uniqueKeys.map(async ([raw, url]) => {
      try { return [raw, await request<ReferenceLookup>(url)] as const }
      catch { return null }
    })).then(entries => {
      if (!active) return
      const next: Record<string, ReferenceLookup> = {}
      for (const entry of entries) if (entry) next[entry[0]] = entry[1]
      setResolved(next)
    })
    return () => { active = false }
  }, [requestSig])

  if (!body.trim()) {
    return <div className="doc-reader"><p>暂无正文内容。</p></div>
  }

  const segments: ({ kind: 'text'; text: string } | { kind: 'marker'; marker: Marker })[] = []
  let cursor = 0
  for (const marker of markers) {
    if (marker.at > cursor) segments.push({ kind: 'text', text: body.slice(cursor, marker.at) })
    segments.push({ kind: 'marker', marker })
    cursor = marker.at + marker.raw.length
  }
  if (cursor < body.length) segments.push({ kind: 'text', text: body.slice(cursor) })

  return <div className="doc-reader" aria-label="文档阅读预览">
    <p>{segments.map((seg, idx) => {
      if (seg.kind === 'text') return <Fragment key={idx}>{seg.text}</Fragment>
      const { marker } = seg
      const data = resolved[marker.raw]
      const exists = overview.entities.some(item => item.id === marker.entityId)
      if (!data) {
        return <button key={idx + ':' + marker.raw} type="button" className="doc-inline-ref" disabled={!exists}
          onClick={() => open(marker.entityId)}>
          {exists ? distinguish(overview.entities, marker.entityId) : '未找到引用'}
        </button>
      }
      const hasConflict = data.facts.some(fact => fact.conflict)
      const valueStr = data.fieldKey
        ? (data.facts.length
          ? data.facts.map(fact => valueText(fact.value, overview) + (fact.conflict ? '（冲突）' : '')).join(' / ')
          : '无生效值')
        : ''
      return <button
        key={idx + ':' + marker.raw}
        type="button"
        className={'doc-inline-ref' + (hasConflict ? ' conflict' : '') + (data.archived ? ' archived' : '')}
        title={data.fieldKey ? `${data.label} · ${data.fieldKey}：${valueStr}` : data.label}
        onClick={() => open(data.entityId)}
      >
        <span>{data.label}</span>
        {data.fieldKey && <span className="ref-val">· {data.fieldKey}：{valueStr}</span>}
      </button>
    })}</p>
  </div>
}

function Card({ marker, root, overview, calendar, selection, open }: {
  marker: Marker; root: string; overview: ProjectOverview; calendar: WorldCalendar; selection: TimeSelection
  open: (id: string) => void
}) {
  const tick = marker.fixedTick ? marker.tick : selection.tick
  const query = new URLSearchParams({ entityId: marker.entityId, tick: String(tick) })
  if (marker.fieldId) query.set('fieldId', marker.fieldId)
  if (selection.revision) query.set('revision', selection.revision)
  const remote = useRemote<ReferenceLookup>(root + '/reference?' + query.toString())
  const data = remote.value
  return <li>
    {!data && <><b>{overview.entities.some(item => item.id === marker.entityId) ? distinguish(overview.entities, marker.entityId) : '未解析的引用'}</b>
      <RemoteStatus error={remote.error} ready={false} retry={remote.refresh} /></>}
    {data && <>
      <button type="button" className="quiet link-item" onClick={() => open(data.entityId)}>{data.label}</button>
      {data.archived && <small>（资料已删除，历史引用仍保留）</small>}
      {data.fieldKey && <div><b>{data.fieldKey}：</b>
        {data.facts.length ? data.facts.map((fact, index) => <span className="history-reference-value" key={index}>
          {valueText(fact.value, overview)}{fact.conflict && '（冲突）'}
        </span>) : <span>此时点没有确定生效的正史值</span>}
        {!!data.pending && <small>另有 {data.pending} 条时间待定记录</small>}
      </div>}
      <small>{marker.fixedTick ? '固定世界时间' : '随所选世界时间'} · {timeText(calendar, tick,
        marker.fixedTick ? calendar.levels.length - 1 : selection.precision)}
        {selection.revision && ' · 创作修订 ' + selection.revision}</small>
    </>}
  </li>
}

export function DocumentReferences({ active, root, overview, calendar, time, changeTime, body, insert, open, pro }: {
  active: boolean; root: string; overview: ProjectOverview; calendar: WorldCalendar; time: TimeSelection
  changeTime: (value: TimeSelection) => void; body: string; insert?: (marker: string) => void; open: (id: string) => void; pro: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [target, setTarget] = useState('')
  const [field, setField] = useState('')
  const [fixed, setFixed] = useState(false)
  const entity = overview.entities.find(item => item.id === target && !item.archivedAt)
  const fields = overview.fields.filter(item => entity &&
    (item.owner.kind === 'type' ? item.owner.id === entity.typeId : entity.componentIds.includes(item.owner.id)))
  const markers = useMemo(() => {
    const unique = new Map<string, Marker>()
    for (const marker of parseDynamicReferences(body)) if (!unique.has(marker.raw)) unique.set(marker.raw, marker)
    return [...unique.values()]
  }, [body])
  return <details className="history-panel dynamic-reference" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>动态引用{markers.length ? ' · ' + markers.length + ' 项' : ''}</summary>
    {expanded && active && <>
      <HistoryTime calendar={calendar} selection={time} onSelection={changeTime} pro={pro} />
      {insert && <><div className="pair">
        <label>引用资料<select value={target} onChange={e => { setTarget(e.target.value); setField('') }}>
          <option value="">请选择资料</option>{overview.entities.filter(item => !item.archivedAt)
            .map(item => <option key={item.id} value={item.id}>{distinguish(overview.entities, item.id)}</option>)}
        </select></label>
        <label>引用属性（可选）<select value={field} disabled={!entity} onChange={e => setField(e.target.value)}>
          <option value="">只链接到资料</option>{fields.map(item => <option key={item.id} value={item.id}>{fieldLabel(item)}</option>)}
        </select></label>
      </div>
        <div className="wrap history-flags">
          <label><input type="checkbox" checked={fixed} onChange={e => setFixed(e.target.checked)} /> 固定世界时点</label>
          <button type="button" disabled={!entity || (!!field && !fields.some(item => item.id === field))}
            onClick={() => insert('[[资料:' + target + (field ? '/' + field : '') + (fixed ? '@' + time.tick : '') + ']]')}>
            插入动态引用
          </button>
        </div></>}
      {markers.length ? <ul className="history-list" aria-label="动态引用预览">{markers.slice(0, 20).map(marker =>
        <Card key={marker.raw} marker={marker} root={root} overview={overview} calendar={calendar} selection={time} open={open} />
      )}</ul> : <p>正文中还没有动态引用。</p>}
      {markers.length > 20 && <p>预览最多显示 20 项，正文中的引用全部保留。</p>}
    </>}
  </details>
}
