import { useState } from 'react'
import type { EventDetail } from '../../shared/events'
import type { EffectBatch, EffectPreview, EffectsInput, EffectWriteAction, EventHistory, EventTiming, KnowledgeGraph } from '../../shared/history'
import type { FactValue, ProjectOverview, WorldCalendar } from '../../shared/projects'
import type { TimeHistory } from '../../shared/time'
import { request } from '../api'
import { distinguish } from '../guide'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { fieldLabel, reversalBlockerLabels } from '../v03/types'
import type { ReversalPreview } from '../v03/types'
import { RecordLine, RemoteStatus, timeText, timelineDate, useRemote } from './common'

const actions: Record<EffectWriteAction['action'], string> = {
  addFact: '新增事实',
  quickAddFact: '新建动态属性并写入',
  endFact: '结束事实',
  replaceFact: '替换事实',
  addRelation: '新增关系',
  endRelation: '结束关系',
  replaceRelation: '替换关系',
}
const actionNames = { add: '新增', end: '结束', replace: '替换' }

interface Props {
  url: string
  root: string
  branchRoot?: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  event: EventDetail
  readOnly: boolean
  dirty: boolean
  onTimingSaved: (event: EventDetail) => void
  onApplied: () => void
  onOverviewRefresh?: () => Promise<void>
}

export function EventHistoryPanel(props: Props) {
  const { url, root, branchRoot, overview, calendar, pro, event, readOnly, dirty, onTimingSaved, onApplied } = props
  const scopedRoot = branchRoot ?? root
  const { value, error, refresh } = useRemote<EventHistory>(url + '/history', event.version)
  const graph = useRemote<KnowledgeGraph>(scopedRoot + '/graph?tick=' + event.startTick, value?.latestRevision ?? 0)
  const typeNames = new Map((graph.value?.types ?? []).map(t => [t.id, t.name]))

  const [mode, setMode] = useState<EventTiming['kind']>()
  const [start, setStart] = useState<{ tick: number | null; precision: number; error?: string }>()
  const [end, setEnd] = useState<{ tick: number | null; precision: number; error?: string }>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [reversal, setReversal] = useState<{ batchId: string; preview: ReversalPreview }>()

  const effective = mode ?? value?.timing.kind ?? 'exact'
  const earliest = start ?? {
    tick: value?.timing.kind === 'range' ? value.timing.earliestTick : event.startTick,
    precision: value?.timing.kind === 'range' ? value.timing.earliestPrecision : defaultPrecision(calendar),
  }
  const latest = end ?? {
    tick: value?.timing.kind === 'range' ? value.timing.latestTick : event.endTick ?? event.startTick,
    precision: value?.timing.kind === 'range' ? value.timing.latestPrecision : earliest.precision,
  }
  const invalid = earliest.tick === null || latest.tick === null || earliest.tick > latest.tick || !!earliest.error || !!latest.error

  async function changeTiming() {
    if (effective === 'range' && invalid) return
    const timing: EventTiming = effective === 'range'
      ? { kind: 'range', earliestTick: earliest.tick!, earliestPrecision: earliest.precision, latestTick: latest.tick!, latestPrecision: latest.precision }
      : { kind: effective }
    setBusy(true); setMessage('')
    try {
      const updated = await request<{ event: EventDetail }>(url + '/timing', 'PATCH', { timing, expectedVersion: event.version })
      setMode(undefined); setStart(undefined); setEnd(undefined); onTimingSaved(updated.event); refresh()
      setMessage('已保存时间确定程度')
    } catch (err) { setMessage(err instanceof Error ? err.message : '未能保存时间') }
    finally { setBusy(false) }
  }

  async function loadReversalPreview(batchId: string) {
    setBusy(true); setMessage('')
    try {
      const preview = await request<ReversalPreview>(`${url}/effects/${batchId}/reversal`)
      setReversal({ batchId, preview })
    } catch (err) {
      setMessage(err instanceof Error ? err.message : '无法读取撤回预览')
    } finally {
      setBusy(false)
    }
  }

  async function confirmReversal(batchId: string, preview: ReversalPreview) {
    setBusy(true); setMessage('')
    try {
      const result = await request<{ batchId: string; revision: number }>(`${url}/effects/${batchId}/reversal`, 'POST', {
        expectedRevision: preview.latestRevision,
        token: preview.token,
      })
      setReversal(undefined)
      setMessage(`已撤回该批效果，新写入修订 ${result.revision}。`)
      refresh()
      onApplied()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : '未能完成撤回')
    } finally {
      setBusy(false)
    }
  }

  return <section className="history-panel event-history" aria-label="事件历史与效果">
    <hr /><h2>事件时间与效果</h2>
    <RemoteStatus error={error} ready={!!value} retry={refresh} />
    {value && <>
      <p><b>时间线：</b>{timelineDate({ ...event, timing: value.timing, hasAppliedEffects: !!value.batches.length }, calendar)}</p>
      <details>
        <summary>编辑时间的确定程度</summary>
        <fieldset disabled={readOnly || dirty || busy}>
          <label>发生时间确定度<select value={effective} onChange={e => setMode(e.target.value as EventTiming['kind'])}>
            <option value="exact">使用上方确切时间</option><option value="range">大约在某段时间发生</option><option value="unknown">时间待定</option>
          </select></label>
          {effective === 'range' && <div className="pair">
            <CalendarDateInput calendar={calendar} pro={pro} label="最早可能时间" tick={earliest.tick} precision={earliest.precision} onChange={setStart} />
            <CalendarDateInput calendar={calendar} pro={pro} label="最晚可能时间（含）" tick={latest.tick} precision={latest.precision} onChange={setEnd} />
          </div>}
          {effective === 'range' && invalid && <p role="alert">最晚时间须不早于最早时间。</p>}
          <button type="button" disabled={(mode === undefined && start === undefined && end === undefined) || (effective === 'range' && invalid)}
            onClick={() => void changeTiming()}>保存时间确定度</button>
        </fieldset>
      </details>
      {message && <p role="status">{message}</p>}
      {value.batches.length > 0 && <ul className="history-list" aria-label="已应用效果">{value.batches.map(item => {
        const rev = reversal?.batchId === item.id ? reversal.preview : undefined
        return <li key={item.id}>
          <div className="wrap between">
            <div>
              <b>修订 {item.revision} · {timeText(calendar, item.tick, item.precision)}</b>
              {item.reversedRevision !== undefined && <span className="v03-pill gold" style={{ marginLeft: 8 }}>已于修订 {item.reversedRevision} 撤回</span>}
            </div>
            {!readOnly && item.reversedRevision === undefined && <button
              type="button"
              className="quiet"
              disabled={busy || dirty}
              onClick={() => void loadReversalPreview(item.id)}
            >预览撤回</button>}
          </div>
          {item.tick !== event.startTick || item.precision !== event.startPrecision ? <small>事件已改期，效果未移动。</small> : null}
          <small>{item.changes.map(row => actionNames[row.operation] + (row.kind === 'fact' ? '事实' : '关系')).join('、')}</small>
          {rev && <div className="reversal-box" aria-label="撤回效果预览">
            <div className="wrap between">
              <b>单批撤回预览（基于修订 {rev.latestRevision}）</b>
              <button type="button" className="quiet" onClick={() => setReversal(undefined)}>关闭</button>
            </div>
            {!!rev.blockers.length && <ul className="v03-list" role="alert">
              {rev.blockers.map((b, i) => <li key={i} className="v03-pill crimson">
                {reversalBlockerLabels[b.code]}
              </li>)}
            </ul>}
            {!!rev.remove.length && <div>
              <small>将移除 {rev.remove.length} 条记录：</small>
              <ul className="history-list">
                {rev.remove.map(row => <li key={row.id}><RecordLine row={row} overview={overview} calendar={calendar} typeNames={typeNames} /></li>)}
              </ul>
            </div>}
            {!!rev.restore.length && <div>
              <small>将恢复 {rev.restore.length} 条原记录：</small>
              <ul className="history-list">
                {rev.restore.map(row => <li key={row.id}><RecordLine row={row} overview={overview} calendar={calendar} typeNames={typeNames} /></li>)}
              </ul>
            </div>}
            {!rev.blockers.length && <div className="wrap">
              <button type="button" className="primary" disabled={busy || dirty} onClick={() => void confirmReversal(item.id, rev)}>确认撤回该批效果</button>
              <button type="button" onClick={() => setReversal(undefined)}>取消</button>
            </div>}
          </div>}
        </li>
      })}</ul>}
      {!readOnly && (value.timing.kind === 'exact'
        ? <EffectBuilder {...props} history={value} refresh={() => { refresh(); onApplied() }} />
        : <p>先确定事件发生时间，再应用效果。</p>)}
    </>}
  </section>
}

function EffectBuilder({
  root, branchRoot, url, event, overview, calendar, pro, history, refresh, dirty, onOverviewRefresh,
}: Props & { history: EventHistory; refresh: () => void }) {
  const scopedRoot = branchRoot ?? root
  const isFork = scopedRoot !== root
  const [kind, setKind] = useState<EffectWriteAction['action']>('addFact')
  const [entity, setEntity] = useState('')
  const [property, setProperty] = useState('')
  const [quickFieldKey, setQuickFieldKey] = useState('')
  const [target, setTarget] = useState('')
  const [valueMode, setValueMode] = useState<'content' | 'null' | 'unknown'>('content')
  const [content, setContent] = useState('')
  const [batch, setBatch] = useState<EffectWriteAction[]>([])
  const [preview, setPreview] = useState<{ input: EffectsInput; result: EffectPreview }>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const entityHistoryUrl = entity
    ? (isFork ? `${scopedRoot}/entities/${entity}/history` : `${root}/entities/${entity}/time/history`)
    : ''
  const info = useRemote<TimeHistory>(entityHistoryUrl, history.latestRevision ?? 0)
  const graph = useRemote<KnowledgeGraph>(scopedRoot + '/graph?tick=' + event.startTick, history.latestRevision ?? 0)
  const relationTypes = graph.value?.types ?? []
  const typeNames = new Map(relationTypes.map(t => [t.id, t.name]))
  const entities = overview.entities.filter(item => !item.archivedAt)
  const actor = entities.find(item => item.id === entity)
  const label = (id: string) => distinguish(overview.entities, id)
  const activeFields = overview.fields.filter(f => f.temporalMode === 'dynamic' && actor &&
    ((f.owner.kind === 'type' && f.owner.id === actor.typeId) || (f.owner.kind === 'component' && actor.componentIds.includes(f.owner.id))))
  const isQuickAdd = kind === 'quickAddFact'
  const factAction = kind.endsWith('Fact')
  const add = kind === 'addFact' || kind === 'addRelation'
  const needsValue = factAction && !kind.startsWith('end')
  const needsTarget = !factAction && !kind.startsWith('end')
  const exact = (item: TimeHistory['facts'][number] | TimeHistory['relations'][number]) =>
    item.retiredRevision === null && item.canonStatus === event.canonStatus &&
    (item.from.kind === 'unbounded' || (item.from.kind === 'known' && item.from.tick <= event.startTick)) &&
    (item.to.kind === 'unbounded' || (item.to.kind === 'known' && event.startTick < item.to.tick))
  const facts = info.value?.facts.filter(item => exact(item) && activeFields.some(field => field.id === item.fieldId)) ?? []
  const relations = info.value?.relations.filter(item => exact(item) && item.sourceId === entity) ?? []
  const field = activeFields.find(item => item.id === (kind === 'addFact' ? property : facts.find(f => f.id === property)?.fieldId))
  const slot = (text: string) => text === '' && field?.valueKind !== 'text' ? undefined : text

  function parseValue(): FactValue | undefined {
    if (isQuickAdd) {
      if (valueMode !== 'content') return { kind: valueMode }
      return { kind: 'text', value: content }
    }
    if (!field) return
    if (valueMode !== 'content') return { kind: valueMode }
    switch (field.valueKind) {
      case 'text': return { kind: 'text', value: content }
      case 'boolean': return content === 'yes' || content === 'no' ? { kind: 'boolean', value: content === 'yes' } : undefined
      case 'number': return content.trim() && Number.isFinite(Number(content)) ? { kind: 'number', value: Number(content) } : undefined
      case 'reference': return entities.some(item => item.id === content) ? { kind: 'reference', value: content } : undefined
    }
  }

  function makeAction(): EffectWriteAction | undefined {
    if (!actor) return
    if (isQuickAdd) {
      const key = quickFieldKey.trim()
      const value = parseValue()
      return key && value ? { action: 'quickAddFact', entityId: entity, fieldKey: key, value } : undefined
    }
    if (!property) return
    const value = parseValue()
    switch (kind) {
      case 'addFact': return value && { action: kind, entityId: entity, fieldId: property, value }
      case 'endFact': return facts.some(x => x.id === property) ? { action: kind, entityId: entity, factId: property } : undefined
      case 'replaceFact': return value && { action: kind, entityId: entity, factId: property, value }
      case 'addRelation': return relationTypes.some(t => t.id === property) && entities.some(x => x.id === target)
        ? { action: kind, sourceId: entity, typeId: property, targetId: target } : undefined
      case 'endRelation': return relations.some(x => x.id === property) ? { action: kind, sourceId: entity, relationId: property } : undefined
      case 'replaceRelation': return relations.some(x => x.id === property) && entities.some(x => x.id === target)
        ? { action: kind, sourceId: entity, relationId: property, targetId: target } : undefined
    }
  }
  const candidate = makeAction()
  function resetChoice() { setProperty(''); setQuickFieldKey(''); setTarget(''); setContent(''); setValueMode('content') }
  async function run(write: () => Promise<void>) {
    setBusy(true); setMessage('')
    try { await write() }
    catch (err) { setMessage(err instanceof Error ? err.message : '操作未完成') }
    finally { setBusy(false) }
  }

  function entityOptions() {
    return <><option value="">请选择资料</option>{entities.map(item => <option key={item.id} value={item.id}>{label(item.id)}</option>)}</>
  }

  return <details className="effect-builder">
    <summary>编辑并应用事件效果{batch.length ? ' · 待应用 ' + batch.length + ' 项' : ''}</summary>
    {dirty && <p>请先保存或放弃事件表单中的修改。</p>}
    <fieldset disabled={busy || dirty || event.canonStatus === 'abandoned'}>
      <div className="pair">
        <label>效果操作<select value={kind} onChange={e => { setKind(e.target.value as EffectWriteAction['action']); resetChoice() }}>
          {Object.entries(actions).map(([k, text]) => <option key={k} value={k}>{text}</option>)}
        </select></label>
        <label>{factAction ? '目标资料' : '关系起点资料'}<select value={entity} onChange={e => { setEntity(e.target.value); resetChoice() }}>
          {entityOptions()}
        </select></label>
      </div>
      {isQuickAdd ? (
        <label>新动态属性名
          <input
            disabled={!entity}
            maxLength={120}
            placeholder="例如：当前职务、所在地"
            value={quickFieldKey}
            onChange={e => setQuickFieldKey(e.target.value)}
          />
        </label>
      ) : (
        <label>{factAction ? add ? '动态属性' : '原事实记录' : add ? '关系类型' : '原关系记录'}
          <select value={property} onChange={e => { setProperty(e.target.value); setContent(''); setValueMode('content') }} disabled={!entity}>
            <option value="">请选择</option>
            {factAction ? add ? activeFields.map(item => <option key={item.id} value={item.id}>{fieldLabel(item)}</option>)
              : facts.map(item => <option key={item.id} value={item.id}>{item.fieldKey} · {item.source} · 修订 {item.createdRevision}{pro ? ' · ' + item.id.slice(0, 7) : ''}</option>)
              : add ? relationTypes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)
                : relations.map(item => <option key={item.id} value={item.id}>{item.name} → {label(item.targetId)} · 修订 {item.createdRevision}</option>)}
          </select>
        </label>
      )}
      {factAction && add && actor && !activeFields.length && <small>目标资料尚未定义动态属性，可切换操作为「新建动态属性并写入」直接创建。</small>}
      {entity && !add && !isQuickAdd && <RemoteStatus error={info.error} ready={!!info.value} retry={info.refresh} />}
      {!factAction && add && <RemoteStatus error={graph.error} ready={!!graph.value} retry={graph.refresh} />}
      {needsTarget && <label>关系指向资料<select value={target} onChange={e => setTarget(e.target.value)}>{entityOptions()}</select></label>}
      {needsValue && (field || isQuickAdd) && <>
        <label>值的状态<select value={valueMode} onChange={e => setValueMode(e.target.value as typeof valueMode)}>
          <option value="content">填写具体值</option><option value="unknown">未知</option><option value="null">明确为空</option>
        </select></label>
        {valueMode === 'content' && (!isQuickAdd && field?.valueKind === 'boolean'
          ? <label>事实值<select value={content} onChange={e => setContent(e.target.value)}>
            <option value="">请选择</option><option value="yes">是</option><option value="no">否</option>
          </select></label>
          : !isQuickAdd && field?.valueKind === 'reference' ? <label>引用的资料<select value={content} onChange={e => setContent(e.target.value)}>{entityOptions()}</select></label>
          : <label>事实值<input type={!isQuickAdd && field?.valueKind === 'number' ? 'number' : 'text'} step="any" value={slot(content) ?? ''}
            onChange={e => setContent(e.target.value)} maxLength={5000} /></label>)}
      </>}
      <button type="button" disabled={!candidate || batch.length >= 20} onClick={() => {
        if (candidate) { setBatch([...batch, candidate]); setPreview(undefined) }
      }}>加入待应用效果</button>
    </fieldset>
    {!!batch.length && <ol className="history-list">{batch.map((item, index) => <li key={index}>
      <div className="wrap between">
        <b>{actions[item.action]} · {label('entityId' in item ? item.entityId : item.sourceId)}{item.action === 'quickAddFact' ? ` · ${item.fieldKey}` : ''}</b>
        <button type="button" disabled={busy} aria-label={'移除第 ' + (index + 1) + ' 项待应用效果'} onClick={() => {
          setBatch(batch.filter((_, i) => i !== index)); setPreview(undefined)
        }}>移除</button></div>
    </li>)}</ol>}
    <button type="button" disabled={busy || dirty || !batch.length} onClick={() => void run(async () => {
      setPreview(undefined)
      const input = { batchId: crypto.randomUUID(), expectedVersion: event.version, expectedRevision: history.latestRevision, actions: batch }
      setPreview({ input, result: await request<EffectPreview>(url + '/effects/preview', 'POST', input) })
    })}>预览整批效果</button>
    {preview && <section className="history-preview" aria-label="事件效果预览">
      <h3>效果预览 · {timeText(calendar, preview.result.tick, preview.result.precision)}</h3>
      {!!preview.result.createdFields?.length && <p className="v03-pill accent">
        提交时将同批创建动态属性：{preview.result.createdFields.map(item => item.key).join('、')}
      </p>}
      <ol className="history-list">{preview.result.changes.map((item, index) => <li key={index}>
        {([[item.before, '原记录'], [item.retained, '生效前保留'], [item.after, '从此刻开始']] as const).map(([row, title]) =>
          row && <div key={title}><b>{title}</b><RecordLine row={row} overview={overview} calendar={calendar} typeNames={typeNames} /></div>)}
      </li>)}</ol>
      <button type="button" className="primary" disabled={busy || dirty} onClick={() => void run(async () => {
        const applied = await request<EffectBatch>(url + '/effects', 'POST', { ...preview.input, token: preview.result.token })
        const hadNewFields = !!preview.result.createdFields?.length
        setPreview(undefined); setBatch([]); setMessage('已应用全部效果，写入修订 ' + applied.revision + '。')
        if (hadNewFields && onOverviewRefresh) await onOverviewRefresh()
        refresh()
      })}>确认应用整批效果</button>
    </section>}
    {message && <p role="status">{message} <button type="button" disabled={busy} onClick={() => { setPreview(undefined); refresh() }}>重读已保存的效果</button></p>}
  </details>
}
