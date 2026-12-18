import { useState } from 'react'
import type { Checks, ConsistencyIssue, KnowledgeGraph, RevisionDiff, RevisionInfo } from '../../shared/history'
import { request } from '../api'
import { distinguish } from '../guide'
import { HistoryTime, RecordLine, RemoteStatus, timeText, useRemote } from './common'
import type { HistoryProps } from './common'

function ExceptionEditor({ issue, busy, save }: {
  issue: ConsistencyIssue; busy: boolean; save: (note: string | null) => void
}) {
  const [note, setNote] = useState(issue.exception?.note ?? '')
  return <details><summary>{issue.exception ? '修改例外说明' : '标记为有意例外'}</summary>
    <label>说明为什么保留<textarea rows={2} maxLength={1000} value={note} onChange={e => setNote(e.target.value)} /></label>
    <div className="wrap">
      <button type="button" disabled={busy || !note.trim() || note.trim() === issue.exception?.note}
        onClick={() => save(note.trim())}>保存例外说明</button>
      {issue.exception && <button type="button" disabled={busy} onClick={() => save(null)}>取消例外</button>}
    </div>
  </details>
}

export function ChecksView(props: HistoryProps) {
  const { root, overview, calendar, selection, onOpenEntity, onOpenEvent } = props
  const query = '?tick=' + selection.tick
  const url = root + '/checks'
  const { value, error, refresh } = useRemote<Checks>(url + query)
  const eventData = useRemote<{ events: { id: string; title: string }[] }>(root + '/timeline')
  const events = new Map((eventData.value?.events ?? []).map(e => [e.id, e.title]))
  const relTypes = useRemote<KnowledgeGraph>(root + '/graph' + query)
  const typeNames = new Map(relTypes.value?.types.map(t => [t.id, t.name]))
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [showExceptions, setShowExceptions] = useState(true)

  async function save(id: string, note: string | null) {
    setBusy(true); setMessage('')
    try { await request(url + '/' + id + query, 'PATCH', { note }); refresh(); setMessage(note === null ? '已取消例外' : '已保存例外说明') }
    catch (err) { setMessage(err instanceof Error ? err.message : '保存失败') }
    finally { setBusy(false) }
  }

  const labels = { factConflict: '同刻度事实冲突', causalOrder: '因果顺序提示',
    effectDateChanged: '事件改期后效果未移动', deletedReference: '指向已删除资料' }
  const issues = value?.issues.filter(row => showExceptions || !row.exception) ?? []
  return <section className="history-panel" aria-label="一致性检查">
    <HistoryTime {...props} />
    <div className="wrap history-flags"><label><input type="checkbox" checked={showExceptions}
      onChange={e => setShowExceptions(e.target.checked)} /> 显示已标记例外</label>
      <button type="button" onClick={refresh}>重新检查</button></div>
    <RemoteStatus error={error} ready={!!value} retry={refresh} />
    {message && <p role="status">{message}</p>}
    {value?.truncated && <p role="alert">提示较多，当前显示前 200 项。</p>}
    {value && !issues.length && <p role="status">当前条件下未发现需显示的提示。</p>}
    <ul className="history-list checks-list">{issues.map(issue => <li key={issue.id}>
      <strong>{labels[issue.kind]}</strong>
      <p>{issue.message}</p>
      <div className="wrap">
        {issue.entityIds.map(id => <button type="button" key={id} className="quiet" onClick={() => onOpenEntity(id)}>
          {distinguish(overview.entities, id)} →
        </button>)}
        {issue.eventIds.map(id => <button type="button" key={id} className="quiet" onClick={() => onOpenEvent(id)}>
          {events.get(id) ?? '打开事件'} →
        </button>)}
      </div>
      {issue.statements.map(row => <RecordLine key={row.id} row={row} overview={overview} calendar={calendar} typeNames={typeNames} />)}
      {issue.exception && <p className="recognized-note">有意例外：{issue.exception.note}</p>}
      {!overview.project.archivedAt && <ExceptionEditor key={issue.exception?.recordedAt ?? 'new'} issue={issue} busy={busy}
        save={note => void save(issue.id, note)} />}
    </li>)}</ul>
  </section>
}

export function RevisionsView(props: HistoryProps & { draftsPending: boolean; onMutation: () => void }) {
  const { root, overview, calendar, selection, onOpenEntity, draftsPending, onMutation } = props
  const base = root + '/revisions'
  const revisions = useRemote<RevisionInfo[]>(base)
  const relTypes = useRemote<KnowledgeGraph>(root + '/graph?tick=' + selection.tick)
  const typeNames = new Map(relTypes.value?.types.map(t => [t.id, t.name]))
  const latest = revisions.value?.[0]?.revision ?? 0
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [atTime, setAtTime] = useState(false)
  const [diff, setDiff] = useState<RevisionDiff>()
  const [plan, setPlan] = useState<RevisionDiff>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const old = from ? Number(from) : revisions.value?.[1]?.revision ?? 0
  const newer = to ? Number(to) : latest
  const locked = Boolean(overview.project.archivedAt) || draftsPending
  const names = [{ revision: 0, reason: '尚无事实和关系', recordedAt: '' }, ...(revisions.value ?? [])]
  const options = names.map(item => <option key={item.revision} value={item.revision}>
    修订 {item.revision} · {item.reason}
  </option>)

  function changed() { setDiff(undefined); setPlan(undefined); setMessage('') }
  async function run(write: () => Promise<void>) {
    setBusy(true); setMessage('')
    try { await write() }
    catch (err) { setMessage(err instanceof Error ? err.message : '操作失败'); revisions.refresh() }
    finally { setBusy(false) }
  }
  function compare(a: number, b: number, tick?: number) {
    const params = new URLSearchParams({ from: String(a), to: String(b) })
    if (tick !== undefined) params.set('tick', String(tick))
    return request<RevisionDiff>(base + '/diff?' + params.toString())
  }
  function results(data: RevisionDiff) {
    return <><p>修订 {data.from} → {data.to}{data.tick !== undefined && ' · 世界时间：' +
      timeText(calendar, data.tick, selection.precision)} · 移除 {data.removed.length} 条，加入 {data.added.length} 条</p>
      {(['removed', 'added'] as const).map(key => !!data[key].length && <details open={data[key].length <= 15} key={key}>
        <summary>{key === 'removed' ? '不再可见' : '新增可见'}（{data[key].length}）</summary>
        <ul className="history-list">{data[key].map(row => <li key={row.id}>
          <RecordLine row={row} overview={overview} calendar={calendar} open={onOpenEntity} typeNames={typeNames} />
        </li>)}</ul>
      </details>)}
    </>
  }

  return <section className="history-panel" aria-label="创作修订">
    <RemoteStatus error={revisions.error} ready={!!revisions.value} retry={revisions.refresh} />
    {revisions.value && <><div className="pair">
      <label>原修订<select value={old} disabled={busy} onChange={e => { changed(); setFrom(e.target.value) }}>{options}</select></label>
      <label>比较到<select value={newer} disabled={busy} onChange={e => { changed(); setTo(e.target.value) }}>{options}</select></label>
    </div>
      <div className="wrap history-flags"><label><input type="checkbox" disabled={busy} checked={atTime}
        onChange={e => { changed(); setAtTime(e.target.checked) }} /> 仅比较所选世界时间确定生效的记录</label></div>
      {atTime && <HistoryTime {...props} onSelection={next => { changed(); props.onSelection(next) }} />}
      <div className="wrap">
        <button type="button" disabled={busy || old === newer} onClick={() => void run(async () => {
          setPlan(undefined); setDiff(await compare(old, newer, atTime ? selection.tick : undefined))
        })}>比较修订</button>
        <button type="button" disabled={busy || locked || latest === old} onClick={() => void run(async () => {
          setDiff(undefined); setPlan(await compare(latest, old))
        })}>预览回滚到原修订</button>
      </div>
      {draftsPending && <p>请先保存或放弃现有草稿，再回滚事实与关系。</p>}
      {diff && results(diff)}
      {plan && <section className="history-preview" aria-label="回滚预览">
        <h2>回滚预览</h2>
        {results(plan)}
        {!!plan.blockers.length && <p role="alert">有 {plan.blockers.length} 条目标事实的属性已解绑。重新关联组件或类别后才能回滚。</p>}
        <div className="wrap">
          <button type="button" disabled={busy || locked || plan.latest !== latest || !!plan.blockers.length || !(plan.removed.length || plan.added.length)}
            className="primary" onClick={() => void run(async () => {
              const result = await request<{ revision: number }>(base + '/rollback', 'POST', {
                target: plan.to, expectedRevision: plan.from, token: plan.token,
              })
              setPlan(undefined); revisions.refresh(); setMessage('已创建修订 ' + result.revision + '，旧历史仍可查看。'); onMutation()
            })}>确认回滚并创建新修订</button>
          <button type="button" disabled={busy} onClick={() => setPlan(undefined)}>关闭预览</button>
        </div>
      </section>}
      {message && <p role="status">{message}</p>}
      <details><summary>查看创作记录</summary><ul className="history-list">
        {revisions.value.map(row => <li key={row.revision}><b>修订 {row.revision} · {row.reason}</b>
          <small>{new Date(row.recordedAt).toLocaleString('zh-CN')}</small></li>)}
      </ul></details>
    </>}
  </section>
}
