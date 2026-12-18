import { Help, distinguish } from './guide'
import { useEffect, useState } from 'react'
import type { EntityDetail, FactValue, FieldDefinition, ProjectOverview, UpdateEntry, CreateEntry, UpdateEntity, WorldCalendar } from '../shared/projects'
import type { EventSummary } from '../shared/events'
import { formatErrorMessage, request } from './api'
import { formatEventTime } from './time/date-input'
import { statusLabels } from './time/editor'
import { fieldLabel } from './v03/types'

export const kinds = { text: '文本', number: '数值', boolean: '布尔值', reference: '实体引用' }
export const cards = { single: '单值', multi: '多值' }
export const times = { static: '静态', dynamic: '动态' }
export function describe(f: Pick<FieldDefinition, 'valueKind' | 'cardinality' | 'temporalMode'>) {
  return [kinds[f.valueKind], cards[f.cardinality], times[f.temporalMode]].join(' · ')
}
type Input = { kind: FactValue['kind']; raw: string }
type Entry = { values: Input[]; source: string }
export type Draft = {
  base: EntityDetail
  label: string
  typeId: string
  ids: string[]
  edits: Record<string, Entry>
  category?: string
  custom?: string
  attributes: { key: string; value: string }[]
  latest?: EntityDetail
}
export function draft(base: EntityDetail): Draft {
  return { base, label: base.label, typeId: base.typeId, ids: base.componentIds, edits: {}, attributes: [] }
}
function original(d: Draft, id: string): Entry {
  const facts = d.base.staticFacts.filter(f => f.fieldId === id)
  return { source: facts[0]?.source ?? '', values: facts.map(({ value: v }) => ({ kind: v.kind, raw: 'value' in v ? String(v.value) : '' })) }
}
function applicable(d: Draft, f: FieldDefinition) {
  return f.owner.kind === 'type' ? d.typeId === f.owner.id : d.ids.includes(f.owner.id)
}
const difference = (a: string[], b: string[]) => a.filter(id => !b.includes(id))
export function changes(d: Draft) {
  const patch: UpdateEntity = {}
  if (d.label !== d.base.label) patch.label = d.label.trim()
  if (d.typeId !== d.base.typeId) patch.typeId = d.typeId
  const add = difference(d.ids, d.base.componentIds), remove = difference(d.base.componentIds, d.ids)
  if (add.length) patch.attachComponentIds = add
  if (remove.length) patch.detachComponentIds = remove
  return patch
}
export const dirty = (d: Draft) => !!(d.custom || d.attributes.length || Object.keys(changes(d)).length || Object.keys(d.edits).length || d.latest)
function convert(v: Input, key: string): FactValue {
  switch (v.kind) {
    case 'number':
      if (!v.raw.trim() || !Number.isFinite(Number(v.raw))) throw Error('「' + key + '」请填写有效数值。')
      return { kind: v.kind, value: Number(v.raw) }
    case 'boolean': return { kind: v.kind, value: v.raw === 'true' }
    case 'reference':
      if (!v.raw) throw Error('「' + key + '」请选择引用的资料。')
      return { kind: v.kind, value: v.raw }
    case 'text': return { kind: v.kind, value: v.raw }
    default: return { kind: v.kind }
  }
}
export function payload(d: Draft, p: ProjectOverview): CreateEntry | UpdateEntry {
  if (!d.label.trim()) throw Error('请填写名称。')
  const typeName = d.custom ?? d.category ?? p.types.find(t => t.id === d.typeId)?.name
  if (!typeName?.trim()) throw Error('请填写类别名称。')
  const attributes = d.attributes.filter(a => a.key.trim() || a.value.trim())
  const keys = new Set<string>()
  for (const a of attributes) {
    const key = a.key.trim()
    if (!key || !a.value.trim()) throw Error('请同时填写属性名和值，或移除这一行。')
    if (keys.has(key)) throw Error('属性「' + key + '」重复，请合并或改名。')
    const prior = p.fields.find(f => f.owner.kind === 'type' && f.owner.id === d.typeId && f.key === key)
    if (prior && (d.edits[prior.id] || d.base.staticFacts.some(v => v.fieldId === prior.id))) throw Error('「' + key + '」已有内容，请直接修改原属性。')
    keys.add(key)
  }
  const fields = Object.entries(d.edits).map(([fieldId, e]) => {
    const f = p.fields.find(x => x.id === fieldId)!
    if (!applicable(d, f)) throw Error('「' + f.key + '」还有修改，请切换到专业模式，恢复原来的类别或属性组。')
    return { fieldId, values: e.values.map(v => convert(v, f.key)), source: e.source.trim() || undefined }
  })
  if (!d.base.id) return { label: d.label.trim(), typeName, attributes, componentIds: d.ids, staticFields: fields }
  const patch = changes(d)
  if (fields.length) patch.staticFields = fields.map(f => ({ ...f, expectedFactIds: d.base.staticFacts.filter(v => v.fieldId === f.fieldId).map(v => v.id) }))
  if (!attributes.length && !Object.keys(patch).length) throw Error('请填写属性，或移除空行。')
  return attributes.length ? { ...patch, attributes } : patch
}

// Compare fact IDs, not display strings: a concurrent correction may only change the source.
export function conflicts(d: Draft, p: ProjectOverview) {
  const latest = d.latest
  if (!latest) return []
  const ids = (base: EntityDetail, id: string) => base.staticFacts.filter(x => x.fieldId === id).map(x => x.id).sort().join(',')
  return p.fields.flatMap(field => {
    const id = field.id
    const saved = latest.staticFacts.filter(x => x.fieldId === id)
    const added = field.owner.kind === 'type' && field.owner.id === d.typeId && saved.length
      ? d.attributes.find(a => a.key.trim() === field.key) : undefined
    const mine = added ? { values: [{ kind: 'text' as const, raw: added.value }], source: '手工录入' } : d.edits[id]
    if (!mine || (!added && ids(d.base, id) === ids(latest, id))) return []
    return [{ field, added, mine, saved }]
  })
}

export function resolveConflict(d: Draft, p: ProjectOverview, keep: boolean): Draft {
  const latest = d.latest
  if (!latest) return d
  const [first, ...rest] = conflicts(d, p)
  const edits = { ...d.edits }
  if (first) {
    if (keep) edits[first.field.id] = first.mine
    else delete edits[first.field.id]
  }
  const attributes = d.attributes.filter(a => a !== first?.added)
  if (first && rest.length) {
    const staticFacts = d.base.staticFacts.filter(x => x.fieldId !== first.field.id).concat(first.saved)
    return { ...d, base: { ...d.base, staticFacts }, edits, attributes }
  }
  const patch = changes(d)
  return {
    ...draft(latest), edits, attributes, label: patch.label === undefined ? latest.label : d.label,
    typeId: patch.typeId ?? latest.typeId,
    ids: [...new Set([...difference(latest.componentIds, patch.detachComponentIds ?? []), ...patch.attachComponentIds ?? []])],
  }
}

export function RelatedEvents({
  root, entityId, calendar, pro, refreshKey, onOpenEvent, onGoEvents,
}: {
  root: string
  entityId: string
  calendar: WorldCalendar
  pro: boolean
  refreshKey: number
  onOpenEvent: (eventId: string) => void
  onGoEvents: () => void
}) {
  const [rows, setRows] = useState<EventSummary[]>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let active = true
    setRows(undefined)
    setError('')
    request<EventSummary[]>(`${root}/events?entityId=${encodeURIComponent(entityId)}`).then(
      events => { if (active) setRows(events) },
      err => { if (active) setError(err instanceof Error ? err.message : '无法读取相关事件。') },
    )
    return () => { active = false }
  }, [root, entityId, refreshKey, retry])

  return <section className="related-events" aria-label="相关事件">
    <div className="wrap between">
      <h2>相关事件{rows ? ` · ${rows.length}` : ''}</h2>
      <button type="button" className="quiet" onClick={onGoEvents}>前往事件目录 →</button>
    </div>
    {error ? <p role="alert" className="warning">{formatErrorMessage(error, pro)}　<button type="button" onClick={() => setRetry(v => v + 1)}>重试</button></p>
      : !rows ? <p role="status">正在读取相关事件…</p>
        : !rows.length ? <p>暂未关联事件。</p>
          : <ul className="dir-list">
            {rows.map(ev => <li key={ev.id}>
              <button type="button" className="dir-item" onClick={() => onOpenEvent(ev.id)}>
                <span className="dir-title">
                  <b>{ev.title}</b>
                  <span className="dir-arrow" aria-hidden="true">→</span>
                </span>
                <small>{formatEventTime(calendar, ev)} · {statusLabels[ev.canonStatus]}</small>
              </button>
            </li>)}
          </ul>}
  </section>
}

export function EntityForm({ p, d, set, pro, openTime }: { p: ProjectOverview; d: Draft; set: (v: Draft) => void; pro: boolean; openTime: (id: string) => void }) {
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null)
  const fields = p.fields.filter(f => applicable(d, f) || d.edits[f.id])
  const owners = [...p.types, ...p.components]
  const name = (id: string) => owners.find(x => x.id === id)?.name
  const edit = (id: string, e: Entry) => {
    const edits = { ...d.edits }
    if (JSON.stringify(e) === JSON.stringify(original(d, id))) delete edits[id]
    else edits[id] = e
    set({ ...d, edits })
  }
  const category = d.custom ?? d.category ?? name(d.typeId) ?? ''
  function append(key = '') {
    setPendingConfirm(null)
    set({ ...d, attributes: [...d.attributes, { key, value: '' }] })
    requestAnimationFrame(() => document.getElementById('attribute-' + d.attributes.length)?.focus())
  }
  if (d.latest) {
    const [issue] = conflicts(d, p)
    const display = (v: Input) => v.kind === 'unknown' ? '未知' : v.kind === 'null' ? '明确为空' :
      v.kind === 'reference' ? distinguish(p.entities, v.raw) : v.kind === 'boolean' ? (v.raw === 'true' ? '是' : '否') : v.raw || '空字符串'
    return <section className="warning compare" role="alert">
      <h2>已保存的内容有变化</h2>
      {issue ? <>
        <b>{fieldLabel(issue.field)}</b>
        <p>当前已保存：{issue.saved.map(f => {
          const raw = 'value' in f.value ? String(f.value.value) : ''
          return display({ kind: f.value.kind, raw }) + '（' + f.source + '）'
        }).join('、') || '已移除'}</p>
        <p>我的输入：{issue.mine.values.map(display).join('、') || '移除该属性'}</p>
        <p>只处理这一项，其他输入会保留。选择后请核对资料，再点保存。</p>
        <button type="button" onClick={() => set(resolveConflict(d, p, false))}>采用已保存的值</button>
        <button type="button" onClick={() => set(resolveConflict(d, p, true))}>保留我的改动</button>
      </> : <>
        <p>已重新读取资料，请核对属性名与已有记录。</p>
        <button type="button" onClick={() => set(resolveConflict(d, p, true))}>返回草稿</button>
      </>}
    </section>
  }
  return <>
    {d.custom !== undefined && <label>类别名称<input required maxLength={120} placeholder="例如 途径" value={d.custom} onChange={e => set({ ...d, custom: e.target.value })} /></label>}
    <div className={pro && d.base.id ? 'pair' : ''}>
      <label>{d.custom !== undefined ? '资料' : category || '条目'}名称<input required maxLength={120} placeholder="只填名字也可以保存" value={d.label} onChange={e => set({ ...d, label: e.target.value })} /></label>
      {pro && d.base.id && <label>主类型<select required value={d.typeId} onChange={e => set({ ...d, typeId: e.target.value })}>
        {p.types.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select></label>}
    </div>
    <div className="wrap"><h2>属性</h2><Help title="属性">用一项特征描述角色或城市。比如写“职业”，再填“医生”。</Help></div>
    {d.attributes.map((row, i) => {
      const change = (next: typeof row) => set({ ...d, attributes: d.attributes.map((a, j) => i === j ? next : a) })
      const confirmKey = 'attr:' + i
      return <div key={i} className="attr">
        <input id={'attribute-' + i} aria-label={'属性名 ' + (i + 1)} maxLength={120} placeholder="属性名" value={row.key} onChange={e => change({ ...row, key: e.target.value })} />
        <textarea rows={2} maxLength={10000} aria-label={'属性值 ' + (i + 1)} placeholder="填写内容" value={row.value} onChange={e => change({ ...row, value: e.target.value })} />
        {pendingConfirm === confirmKey ? <span className="inline-confirm wrap">
          <button type="button" className="primary" onClick={() => { setPendingConfirm(null); set({ ...d, attributes: d.attributes.filter((_, j) => i !== j) }) }}>确认移除</button>
          <button type="button" onClick={() => setPendingConfirm(null)}>取消</button>
        </span> : <button type="button" onClick={() => {
          if (!(row.key || row.value)) set({ ...d, attributes: d.attributes.filter((_, j) => i !== j) })
          else setPendingConfirm(confirmKey)
        }}>移除</button>}
      </div>
    })}
    {d.attributes.length < 100 && <div className="wrap add-row">
      <button type="button" onClick={() => append()}>＋ 添加属性</button>
      {!fields.some(x => x.key === '简介') && !d.attributes.some(x => x.key === '简介') && <button type="button" className="quiet" onClick={() => append('简介')}>写简介</button>}
    </div>}
    {pro && <>
      <h2>扩展组件 <Help title="组件">一组可共用的属性。比如角色和国家都可以勾选“别名信息”。</Help></h2>
      <div className="wrap">{p.components.map(c => <label key={c.id} className="chip">
        <input type="checkbox" checked={d.ids.includes(c.id)} onChange={e => set({ ...d, ids: e.target.checked ? [...d.ids, c.id] : d.ids.filter(i => i !== c.id) })} />{c.name}
      </label>)}{!p.components.length && <p>在「类型与字段」中定义可复用的组件。</p>}</div>
      <h2>属性字段 <Help title="字段">字段规定每项属性能填什么。例如“年龄”可以填数字。</Help></h2>
      {!fields.length && <p>暂无字段。可在「类型与字段」中添加。</p>}
    </>}
    {fields.map(f => {
      const id = f.id, entry = d.edits[id] ?? original(d, id), values = entry.values
      const blank = (kind: Input['kind']): Input => ({ kind, raw: kind === 'boolean' ? 'true' : '' })
      const update = (arr: Input[]) => edit(id, { ...entry, values: arr })
      const facts = d.base.staticFacts.filter(x => x.fieldId === id)
      const revertKey = 'revert:' + id
      if (!pro && f.temporalMode === 'dynamic') return null
      return <section className="field" key={id}>
        <div className="wrap"><b>{fieldLabel(f)}</b>{pro && <small>{name(f.owner.id)} · {describe(f)}</small>}
          {d.edits[id] && (pendingConfirm === revertKey ? <span className="inline-confirm wrap">
            <button type="button" className="primary" onClick={() => { setPendingConfirm(null); edit(id, original(d, id)) }}>确认撤销</button>
            <button type="button" onClick={() => setPendingConfirm(null)}>取消</button>
          </span> : <button className="quiet" type="button" onClick={() => setPendingConfirm(revertKey)}>撤销此项</button>)}</div>
        {!applicable(d, f) ? <p className="warning">此项已不属于当前选择。请恢复绑定或撤销此项。</p> :
          f.temporalMode === 'dynamic' ? (
            d.base.archivedAt ? <p>恢复后可录入动态事实。</p> :
              !d.base.id || !applicable(draft(d.base), f) ? <p>请先保存实体，再到「时间与关系」录入。</p> :
                <button type="button" className="quiet" onClick={() => openTime(id)}>前往时间与关系 · {fieldLabel(f)} →</button>
          ) : <>
            {f.cardinality === 'single' && facts.length > 1 && <p className="warning">同一属性已有多条互相冲突的记录。更正将替换整组，请先核对。</p>}
            {values.map((v, i) => {
              const change = (next: Input) => update(values.map((old, j) => i === j ? next : old))
              const raw = (raw: string) => change({ ...v, raw })
              const title = fieldLabel(f) + ' 第' + (i + 1) + '项'
              const removeKey = 'val:' + id + ':' + i
              return <div key={i} className="value">
                <select hidden={!pro && v.kind === f.valueKind && v.kind === 'text'} aria-label={title + '状态'} value={v.kind} onChange={e => change(blank(e.target.value as Input['kind']))}>
                  <option value={f.valueKind}>{!pro && f.valueKind === 'reference' ? '关联资料' : kinds[f.valueKind]}</option><option value="unknown">未知</option><option value="null">明确为空</option>
                </select>
                {v.kind === 'text' ? <textarea rows={2} aria-label={title} maxLength={10000} value={v.raw} onChange={e => raw(e.target.value)} /> :
                  v.kind === 'number' ? <input aria-label={title} inputMode="decimal" value={v.raw} onChange={e => raw(e.target.value)} /> :
                    v.kind === 'boolean' ? <select aria-label={title} value={v.raw} onChange={e => raw(e.target.value)}><option value="true">是</option><option value="false">否</option></select> :
                      v.kind === 'reference' ? <select aria-label={title} required value={v.raw} onChange={e => raw(e.target.value)}><option value="">选择世界中的资料</option>
                        {p.entities.map(x => <option key={x.id} value={x.id}>{distinguish(p.entities, x.id)} · {name(x.typeId)}{x.archivedAt ? '（已删除）' : ''}</option>)}</select> : null}
                {pendingConfirm === removeKey ? <span className="inline-confirm wrap">
                  <button type="button" className="primary" onClick={() => { setPendingConfirm(null); update(values.filter((_, j) => j !== i)) }}>确认移除</button>
                  <button type="button" onClick={() => setPendingConfirm(null)}>取消</button>
                </span> : <button type="button" aria-label={'移除' + title} onClick={() => {
                  if (!v.raw) update(values.filter((_, j) => j !== i))
                  else setPendingConfirm(removeKey)
                }}>移除</button>}
              </div>
            })}
            {(!values.length || f.cardinality === 'multi') && values.length < 100 && <button className="quiet" type="button" onClick={() => update([...values, blank(f.valueKind)])}>＋ {values.length ? '追加' : '录入'}{fieldLabel(f)}</button>}
            {pro && !!values.length && <label className="source">来源<input aria-label={fieldLabel(f) + '来源'} maxLength={120} placeholder="手工录入" value={entry.source} onChange={e => edit(id, { ...entry, source: e.target.value })} /></label>}
            {pro && facts.map((fact, i) => <small key={fact.id}>{i + 1} · 已保存来源　{fact.source}{pro && ' · 修订 ' + fact.createdRevision + ' · 正史 · 两端无界'}</small>)}
          </>}
      </section>
    })}
  </>
}
