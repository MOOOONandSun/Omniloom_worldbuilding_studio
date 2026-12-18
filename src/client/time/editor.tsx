import { Help, distinguish } from '../guide'
import { useId, useState } from 'react'
import { formatCalendarInterval } from '../../shared/calendar'
import type { EntitySummary, FactValue, FieldDefinition, WorldCalendar } from '../../shared/projects'
import {
  boundarySchema, canSplit, factWriteSchema, relationPatchSchema, relationTypeSchema, relationWriteSchema,
} from '../../shared/time'
import type { Boundary, CanonStatus, EntityState, TimeFact, TimeHistory, TimeRelation } from '../../shared/time'
import { formatErrorMessage } from '../api'
import { CalendarDateInput, defaultPrecision } from './date-input'

export const statusLabels: Record<CanonStatus, string> = {
  canon: '正史', draft: '草稿', noncanon: '非正史', abandoned: '废弃',
}

interface BoundInput {
  kind: Boundary['kind']
  tick: number | null
  precision: number
  error?: string
}
interface StatementInput {
  from: BoundInput
  to: BoundInput
  canonStatus: CanonStatus
  source: string
  expectedRevision: number | null
}
export type TimeDraft =
  | ({ type: 'fact'; fieldId: string; valueKind: FactValue['kind']; value: string; edit?: { operation: 'correct' | 'change'; fact: TimeFact } } & StatementInput)
  | ({ type: 'quickFact'; fieldKey: string; valueKind: 'text' | 'unknown' | 'null'; value: string } & StatementInput)
  | ({ type: 'relation'; typeId: string; targetId: string; edit?: TimeRelation } & StatementInput)
  | { type: 'relationType'; name: string; inverseLabel: string; symmetric: boolean }

function clampPrecision(calendar: WorldCalendar, precision: number): number {
  return Math.max(0, Math.min(calendar.levels.length - 1, Math.trunc(precision)))
}

function toBoundInput(b: Boundary, calendar: WorldCalendar, fallbackPrec: number): BoundInput {
  const maxP = Math.max(0, calendar.levels.length - 1)
  if (b.kind === 'known') {
    return { kind: 'known', tick: b.tick, precision: Math.min(b.precision ?? 0, maxP) }
  }
  return { kind: b.kind, tick: null, precision: clampPrecision(calendar, fallbackPrec) }
}

export function newStatement(state: EntityState, calendar: WorldCalendar, queryPrecision?: number): StatementInput {
  const p = clampPrecision(calendar, queryPrecision ?? defaultPrecision(calendar))
  return {
    from: { kind: 'known', tick: state.tick, precision: p },
    to: { kind: 'unbounded', tick: null, precision: p },
    canonStatus: 'canon',
    source: '',
    expectedRevision: state.revision,
  }
}

export function newQuickFact(state: EntityState, calendar: WorldCalendar, queryPrecision?: number, fieldKey = ''): TimeDraft {
  return {
    ...newStatement(state, calendar, queryPrecision),
    type: 'quickFact',
    fieldKey,
    valueKind: 'text',
    value: '',
  }
}

export function editFact(
  state: EntityState,
  item: TimeFact,
  operation: 'correct' | 'change',
  calendar: WorldCalendar,
  queryPrecision?: number,
): TimeDraft {
  const p = clampPrecision(calendar, queryPrecision ?? defaultPrecision(calendar))
  return {
    ...newStatement(state, calendar, p),
    type: 'fact',
    fieldId: item.fieldId,
    edit: { fact: item, operation },
    from: operation === 'correct' ? toBoundInput(item.from, calendar, p) : { kind: 'known', tick: state.tick, precision: p },
    to: toBoundInput(item.to, calendar, p),
    canonStatus: item.canonStatus,
    source: item.source,
    valueKind: item.value.kind,
    value: 'value' in item.value ? String(item.value.value) : '',
  }
}

export function editRelation(state: EntityState, item: TimeRelation, calendar: WorldCalendar, queryPrecision?: number): TimeDraft {
  const p = clampPrecision(calendar, queryPrecision ?? defaultPrecision(calendar))
  return {
    ...newStatement(state, calendar, p),
    type: 'relation',
    typeId: item.typeId,
    targetId: item.otherEntityId,
    edit: item,
    from: toBoundInput(item.from, calendar, p),
    to: toBoundInput(item.to, calendar, p),
    canonStatus: item.canonStatus,
    source: item.source,
  }
}

function BoundEditor({
  label, value, set, pro, calendar, isEnd = false,
}: {
  pro: boolean
  calendar: WorldCalendar
  label: string
  value: BoundInput
  set: (next: BoundInput) => void
  isEnd?: boolean
}) {
  const id = useId()
  return <div className="bound-editor">
    <label className="inline-label" htmlFor={id}>{label}</label>
    <Help title={label}>从起点生效，至终点前结束（终点不含该时刻或该日）。“不限”表示无边界，“还不知道”表示时间待定。</Help>
    <select id={id} value={value.kind} onChange={e => {
      const kind = e.target.value as BoundInput['kind']
      set({
        ...value,
        kind,
        tick: kind === 'known' ? (value.tick ?? 0) : null,
        error: undefined,
      })
    }}>
      <option value="known">{pro ? '已知' : '指定时间'}</option>
      <option value="unbounded">{pro ? '无界' : '不限'}</option>
      <option value="unknown">{pro ? '未知' : '还不知道'}</option>
    </select>
    {value.kind === 'known' && <CalendarDateInput
      calendar={calendar}
      tick={value.tick}
      precision={value.precision}
      pro={pro}
      hint={isEnd ? '不含此时刻/该日' : undefined}
      onChange={next => set({ ...value, tick: next.tick, precision: next.precision, error: next.error })}
    />}
  </div>
}

function EntityPicker({ label, value, set, entities }: {
  label: string; value: string; set: (id: string) => void; entities: EntitySummary[];
}) {
  return <label>{label}<select required value={value} onChange={e => set(e.target.value)}>
    <option value="">选择资料</option>
    {entities.map(entity => <option key={entity.id} value={entity.id}>
      {distinguish(entities, entity.id)}{entity.archivedAt ? '（已删除）' : ''}
    </option>)}
  </select></label>
}

function boundary(input: BoundInput): Boundary {
  if (input.kind === 'known') {
    if (input.error) throw new Error(input.error)
    if (input.tick === null || !Number.isSafeInteger(input.tick)) {
      throw new Error('请填写完整且有效的日期时间。')
    }
    const parsed = boundarySchema.safeParse({ kind: 'known', tick: input.tick, precision: input.precision })
    if (!parsed.success) throw new Error('时间数值或精度超出有效范围。')
    return parsed.data
  }
  return { kind: input.kind }
}

function assertIntervalOrder(from: Boundary, to: Boundary) {
  if (from.kind === 'known' && to.kind === 'known' && from.tick >= to.tick) {
    throw new Error('已知起点必须早于终点（终点不计入有效期）。')
  }
}

function parsePayload(draft: TimeDraft): { route: string; method: 'POST' | 'PATCH'; body: unknown } {
  if (draft.type === 'relationType') {
    const { name, inverseLabel, symmetric } = draft
    const parsed = relationTypeSchema.safeParse({ name, inverseLabel: symmetric ? null : inverseLabel.trim() || null, symmetric })
    if (!parsed.success) throw new Error('请填写关系名称，每个名称最多 120 字。')
    return { route: 'relation-types', method: 'POST', body: parsed.data }
  }
  const { expectedRevision, source, canonStatus } = draft
  const context = { expectedRevision, source: source.trim() || '手工录入', canonStatus }
  if (draft.type === 'relation') {
    const { typeId, targetId, edit } = draft
    if (!typeId) throw new Error('请选择关系类型。')
    if (!targetId) throw new Error('请选择关联资料。')
    const from = boundary(draft.from)
    const to = boundary(draft.to)
    assertIntervalOrder(from, to)
    if (edit) {
      const body = relationPatchSchema.parse({
        operation: 'correct', typeId, otherEntityId: targetId, ...context, from, to,
      })
      return { route: 'relations/' + edit.id, method: 'PATCH', body }
    }
    const body = relationWriteSchema.parse({ ...context, typeId, targetId, from, to })
    return { route: 'relations', method: 'POST', body }
  }
  if (draft.type === 'quickFact') {
    const fieldKey = draft.fieldKey.trim()
    if (!fieldKey) throw new Error('请填写属性名称，例如“身份”或“所在地”。')
    const from = boundary(draft.from)
    const to = boundary(draft.to)
    assertIntervalOrder(from, to)
    const value: FactValue = draft.valueKind === 'text'
      ? { kind: 'text', value: draft.value }
      : { kind: draft.valueKind }
    const body = factWriteSchema.parse({
      operation: 'quickAdd', fieldKey, value, ...context, from, to,
    })
    return { route: 'facts', method: 'POST', body }
  }
  const { edit, valueKind, fieldId } = draft
  const text = draft.value
  if (valueKind === 'number' && (!text.trim() || !Number.isFinite(Number(text)))) throw new Error('请填写有限数值。')
  if (valueKind === 'reference' && !text) throw new Error('请选择被引用的资料。')
  const value = valueKind === 'unknown' || valueKind === 'null' ? { kind: valueKind } : {
    kind: valueKind, value: valueKind === 'number' ? Number(text) : valueKind === 'boolean' ? text === 'true' : text,
  }
  if (edit?.operation === 'correct') {
    const from = boundary(draft.from)
    const to = boundary(draft.to)
    assertIntervalOrder(from, to)
    const body = factWriteSchema.parse({
      ...context, value, operation: 'correct', factId: edit.fact.id, from, to,
    })
    return { route: 'facts', method: 'POST', body }
  }
  if (edit?.operation === 'change') {
    if (draft.from.error) throw new Error(draft.from.error)
    if (draft.from.tick === null) throw new Error('请填写有效的变化时间。')
    const body = factWriteSchema.parse({
      ...context, value, operation: 'change', factId: edit.fact.id,
      tick: draft.from.tick, precision: draft.from.precision,
    })
    return { route: 'facts', method: 'POST', body }
  }
  const from = boundary(draft.from)
  const to = boundary(draft.to)
  assertIntervalOrder(from, to)
  const body = factWriteSchema.parse({ ...context, value, operation: 'add', fieldId, from, to })
  return { route: 'facts', method: 'POST', body }
}

export function TimeEditor({ pro, calendar, draft, set, fields, entities, history, current, save }: {
  pro: boolean
  calendar: WorldCalendar
  draft: TimeDraft
  set: (next?: TimeDraft) => void
  fields: FieldDefinition[]
  entities: EntitySummary[]
  history: TimeHistory
  current: EntityState
  save: (route: string, body: unknown, method?: 'POST' | 'PATCH') => void
}) {
  const interval = (a: Boundary, b: Boundary) => formatCalendarInterval(calendar, a, b, pro)
  const [error, setError] = useState('')
  const [confirmCancel, setConfirmCancel] = useState(false)
  const edit = draft.type === 'fact' ? draft.edit : undefined
  const relEdit = draft.type === 'relation' ? draft.edit : undefined
  const field = draft.type === 'fact' ? fields.find(item => item.id === draft.fieldId) : undefined
  const stale = draft.type !== 'relationType' && draft.expectedRevision !== current.revision
  const canRefresh = edit
    ? history.facts.some(item => item.id === edit.fact.id && item.retiredRevision === null)
    : relEdit
      ? history.relations.some(item => item.id === relEdit.id && item.retiredRevision === null)
      : true
  const split = draft.type === 'fact' && edit?.operation === 'change' && !draft.from.error && draft.from.tick !== null
    ? draft.from.tick
    : undefined
  const splitValid = !!edit && split !== undefined && canSplit(edit.fact.from, edit.fact.to, split)
  const title = draft.type === 'relationType' ? '新建关系类型'
    : draft.type === 'relation' ? (relEdit ? '更正关系' : '添加关系')
      : draft.type === 'quickFact' ? (pro ? '快速添加动态属性' : '添加随时间变化的属性')
        : edit?.operation === 'change' ? '记录变化' : edit ? '更正事实' : '添加动态事实'

  const cannotSubmit = stale || (draft.type === 'fact' && !field) || (edit?.operation === 'change' && !splitValid)
  function submit() {
    if (cannotSubmit) return
    setError('')
    try {
      const payload = parsePayload(draft)
      save(payload.route, payload.body, payload.method)
    } catch (failure) {
      setError(failure instanceof Error && failure.name !== 'ZodError' ? failure.message : '请检查表单字段和值。')
    }
  }

  const showBounds = draft.type === 'quickFact' || draft.type === 'relation' || (draft.type === 'fact' && edit?.operation !== 'change')

  return <form className="field" noValidate onSubmit={event => { event.preventDefault(); submit() }}>
    <h3>{title}</h3>
    {draft.type === 'relationType' ? <>
      <label>关系名称<input required maxLength={120} placeholder="例如：师徒、盟友、统治" value={draft.name} onChange={e => set({ ...draft, name: e.target.value })} /></label>
      <div><label className="inline-label" htmlFor="relation-direction">{pro ? '关系方向' : '双方怎么称呼'}</label>
        <Help title="双方称呼">朋友互相都叫朋友。老师和学生的叫法不同，另一方的称呼可以单独填写。</Help>
        <select id="relation-direction" value={draft.symmetric ? 'symmetric' : 'directed'}
          onChange={e => set({ ...draft, symmetric: e.target.value === 'symmetric' })}>
          <option value="directed">{pro ? '有向' : '双方叫法不同（老师与学生）'}</option>
          <option value="symmetric">{pro ? '对称' : '双方叫法相同（朋友）'}</option>
        </select></div>
      {!draft.symmetric && <label>{pro ? '反向名称' : '从对方看这段关系叫什么'}（可选）<input maxLength={120} value={draft.inverseLabel}
        onChange={e => set({ ...draft, inverseLabel: e.target.value })} /></label>}
    </> : <>
      {draft.type === 'relation' ? <>
        {relEdit && <p>原关系：{relEdit.label ?? relEdit.name} · 来源 {relEdit.source}</p>}
        <label>关系类型<select required value={draft.typeId} onChange={e => set({ ...draft, typeId: e.target.value })}>
          <option value="">选择类型</option>
          {history.relationTypes.map(type => <option key={type.id} value={type.id}>{type.name}{type.symmetric ? (pro ? '（对称）' : '（双方叫法相同）') : ''}</option>)}
        </select></label>
        <EntityPicker label={pro ? (relEdit ? '关联实体' : '关系目标') : '与谁有关'} value={draft.targetId} set={targetId => set({ ...draft, targetId })} entities={entities} />
      </> : draft.type === 'quickFact' ? <>
        {!!fields.length && <div className="quick-chips wrap">
          <small>选用已有动态属性：</small>
          {fields.map(item => <button type="button" key={item.id} className="quiet"
            onClick={() => {
              if (item.valueKind === 'text') set({ ...draft, fieldKey: item.key })
              else set({
                type: 'fact', fieldId: item.id, valueKind: item.valueKind, value: '',
                from: draft.from, to: draft.to, canonStatus: draft.canonStatus, source: draft.source, expectedRevision: draft.expectedRevision,
              })
            }}>{item.key}</button>)}
        </div>}
        <div className="pair">
          <label>属性名称<input required maxLength={120} placeholder="例如：身份、所在地、头衔" value={draft.fieldKey}
            onChange={e => set({ ...draft, fieldKey: e.target.value })} /></label>
          <label>值状态<select value={draft.valueKind} onChange={e => set({
            ...draft, valueKind: e.target.value as 'text' | 'unknown' | 'null', value: e.target.value === 'text' ? draft.value : '',
          })}>
            <option value="text">{pro ? '已知（文本）' : '填写具体内容'}</option>
            <option value="unknown">值未知</option>
            <option value="null">明确为空</option>
          </select></label>
        </div>
        {draft.valueKind === 'text' && <label>属性值<input maxLength={10000} placeholder="例如：国王、流亡者" value={draft.value}
          onChange={e => set({ ...draft, value: e.target.value })} /></label>}
      </> : <>
        {edit ? <p>{pro ? '字段' : '属性'} {edit.fact.fieldKey} · 原记录来源 {edit.fact.source}</p> :
          <label>{pro ? '动态字段' : '会变化的属性'}<select required value={draft.fieldId} onChange={e => {
            const next = fields.find(item => item.id === e.target.value)
            set({ ...draft, fieldId: e.target.value, valueKind: next?.valueKind ?? 'text', value: '' })
          }}>
            <option value="">选择{pro ? '字段' : '属性'}</option>
            {fields.map(item => <option key={item.id} value={item.id}>{item.key}{pro ? (item.cardinality === 'single' ? ' · 单值' : ' · 多值') : ''}</option>)}
          </select></label>}
        {field && <>
          <label>值状态<select value={draft.valueKind} onChange={e => set({
            ...draft, valueKind: e.target.value as FactValue['kind'], value: '',
          })}>
            <option value={field.valueKind}>已知</option><option value="unknown">值未知</option><option value="null">明确为空</option>
          </select></label>
          {draft.valueKind === 'reference' && <EntityPicker label="引用资料" value={draft.value}
            set={value => set({ ...draft, value })} entities={entities} />}
          {draft.valueKind === 'boolean' && <label>布尔值<select value={draft.value === 'true' ? 'true' : 'false'}
            onChange={e => set({ ...draft, value: e.target.value })}><option value="false">否</option><option value="true">是</option>
          </select></label>}
          {(draft.valueKind === 'text' || draft.valueKind === 'number') && <label>{draft.valueKind === 'text' ? '文本值' : '数值'}
            <input value={draft.value} onChange={e => set({ ...draft, value: e.target.value })} maxLength={10000} />
          </label>}
        </>}
      </>}
      {showBounds && <div className="bounds-grid">
        <BoundEditor pro={pro} calendar={calendar} label={pro ? '有效起点（含）' : '从何时开始'} value={draft.from} set={from => set({ ...draft, from })} />
        <BoundEditor pro={pro} calendar={calendar} isEnd label={pro ? '有效终点（不含）' : '到何时前结束'} value={draft.to} set={to => set({ ...draft, to })} />
      </div>}
      {edit?.operation === 'change' && <>
        <CalendarDateInput
          calendar={calendar}
          tick={draft.from.tick}
          precision={draft.from.precision}
          pro={pro}
          label={pro ? '变化起点' : '从何时开始变化'}
          onChange={next => set({ ...draft, from: { kind: 'known', tick: next.tick, precision: next.precision, error: next.error } })}
        />
        <p aria-live="polite">{splitValid && split !== undefined
          ? `旧值保留于 ${interval(edit.fact.from, { kind: 'known', tick: split, precision: draft.from.precision })}，新值生效于 ${interval({ kind: 'known', tick: split, precision: draft.from.precision }, edit.fact.to)}。`
          : `请填写原有效期 ${interval(edit.fact.from, edit.fact.to)} 内部的变化时间。`}</p>
      </>}
      <div className="pair">
        <label>设定状态<select value={draft.canonStatus} disabled={edit?.operation === 'change'}
          onChange={e => set({ ...draft, canonStatus: e.target.value as CanonStatus })}>
          {Object.entries(statusLabels).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select></label>
        <label>来源（可选）<input placeholder="手工录入" maxLength={120} value={draft.source} onChange={e => set({ ...draft, source: e.target.value })} /></label>
      </div>
      {stale && <p className="warning">其他内容已更新。{canRefresh
        ? <button type="button" onClick={() => set({ ...draft, expectedRevision: current.revision })}>按最新修订重新核对</button>
        : '原记录已被替换，请取消并选择最新记录。'}</p>}
    </>}
    {error && <p className="warning" role="alert">{formatErrorMessage(error, pro)}</p>}
    <div className="wrap">
      <button type="submit" className="primary" disabled={cannotSubmit}>保存{title}</button>
      {confirmCancel ? <span className="inline-confirm wrap" role="alert">
        <span>确认放弃此草稿？</span>
        <button type="button" className="primary" onClick={() => set()}>确认放弃</button>
        <button type="button" onClick={() => setConfirmCancel(false)}>继续编辑</button>
      </span> : <button type="button" onClick={() => setConfirmCancel(true)}>取消</button>}
    </div>
  </form>
}
