import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { Ref } from 'react'
import { documentLimits } from '../../shared/documents'
import type { DocumentDetail, DocumentInput, DocumentSummary } from '../../shared/documents'
import { DocumentBodyPreview, DocumentReferences } from '../history/reference'
import { timeText } from '../history/common'
import type { TimeSelection } from '../time/view'
import type { EntitySummary, ProjectOverview, WorldCalendar } from '../../shared/projects'
import { formatErrorMessage, request, RequestError } from '../api'
import type { Run } from '../main'
import { OwnerAttachments } from '../v05/attachments'
import type { V05Capabilities } from '../v05/types'
import { SingleTrashPurgeDialog } from '../v11/trash-panel'
import type { SinglePurgeTarget } from '../v11/trash-panel'
import '../v11/v11.css'

export interface DocumentDraft {
  base?: DocumentDetail
  newId?: string
  input: DocumentInput
  tag: string
  changed?: boolean
}

export interface DocumentsNavigation {
  open: (id: string, force?: boolean) => void
}

const blank: DocumentInput = { title: '', body: '', tags: [], entityIds: [] }

function fromSaved(base: DocumentDetail): DocumentDraft {
  const { title, body, tags, entityIds } = base
  return { base, input: { title, body, tags, entityIds }, tag: '' }
}

export function documentDirty(draft?: DocumentDraft) {
  return !!draft && (draft.changed || !!draft.tag ||
    JSON.stringify(draft.input) !== JSON.stringify(draft.base ? fromSaved(draft.base).input : blank))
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
  entities: EntitySummary[]
  overview: ProjectOverview
  calendar: WorldCalendar
  timeSelection: TimeSelection
  onTimeSelection: (value: TimeSelection) => void
  draft?: DocumentDraft
  setDraft: (draft?: DocumentDraft) => void
  openEntity: (id: string) => void
  onOpenWorldTrash?: () => void
  run: Run
  navigation?: Ref<DocumentsNavigation>
  onActiveDocChange?: (id?: string) => void
}

export function DocumentsView({
  active, pro, readOnly, projectId, root, branchRoot, v05Capabilities, attachmentsRefreshToken, entities, overview, calendar, timeSelection, onTimeSelection, draft, setDraft, openEntity, onOpenWorldTrash, run, navigation, onActiveDocChange,
}: Props) {
  const url = root + '/documents'
  const refRoot = branchRoot ?? root
  const [query, setQuery] = useState('')
  const [tagFilter, setTagFilter] = useState('')
  const [search, setSearch] = useState({ q: '', tag: '' })
  const [results, setResults] = useState<DocumentSummary[]>()
  const [loadError, setLoadError] = useState('')
  const [entityChoice, chooseEntity] = useState('')
  const [previewMode, setPreviewMode] = useState(false)
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [purgeTarget, setPurgeTarget] = useState<SinglePurgeTarget>()
  const titleField = useRef<HTMLInputElement>(null)
  const bodyField = useRef<HTMLTextAreaElement>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft

  const docReadOnly = !!readOnly || !!draft?.base?.archivedAt

  useEffect(() => {
    if (!active) return
    let cancelled = false
    const params = new URLSearchParams({ includeDeleted: '1' })
    if (search.q) params.set('q', search.q)
    if (search.tag) params.set('tag', search.tag)
    setResults(undefined)
    setLoadError('')
    request<DocumentSummary[]>(url + '?' + params).then(
      rows => { if (!cancelled) setResults(rows) },
      err => { if (!cancelled) setLoadError(err.message) },
    )
    return () => { cancelled = true }
  }, [active, search, url])

  function performOpen(id?: string) {
    function show(next: DocumentDraft) {
      setDraft(next)
      chooseEntity('')
      setPreviewMode(false)
      onActiveDocChange?.(next.base?.id)
      requestAnimationFrame(() => titleField.current?.focus())
    }
    if (id) run(async () => show(fromSaved(await request<DocumentDetail>(url + '/' + id))))
    else if (!readOnly) show({ newId: crypto.randomUUID(), input: blank, tag: '' })
  }

  function edit(id?: string, force = false) {
    const current = draftRef.current
    if (id && current?.base?.id === id && !current.changed) {
      onActiveDocChange?.(id)
      requestAnimationFrame(() => titleField.current?.focus())
      return
    }
    if (!force && documentDirty(current)) {
      setConfirmReq({
        title: '有未保存的文档草稿',
        message: '打开其他文档会放弃当前未保存的修改。继续吗？',
        confirmLabel: '放弃并打开',
        cancelLabel: '继续编辑',
        onConfirm: () => performOpen(id),
      })
      return
    }
    performOpen(id)
  }

  useImperativeHandle(navigation, () => ({
    open: (id: string, force = false) => edit(id, force),
  }))

  function withTag(current: DocumentDraft): DocumentInput {
    const tag = current.tag.trim()
    if (!tag || current.input.tags.includes(tag)) return current.input
    if (current.input.tags.length >= documentLimits.tags) throw Error('每份文档最多可添加 30 个标签。')
    return { ...current.input, tags: [...current.input.tags, tag] }
  }

  function save(current: DocumentDraft) {
    if (readOnly || current.base?.archivedAt) return
    run(async () => {
      if (!current.input.title.trim()) throw Error('请填写文档标题。')
      const input = withTag(current)
      const { base } = current
      try {
        const result = base
          ? await request<DocumentDetail>(url + '/' + base.id, 'PATCH', { ...input, expectedVersion: base.version })
          : await request<DocumentDetail>(url, 'POST', { ...input, id: current.newId })
        setDraft(fromSaved(result))
        onActiveDocChange?.(result.id)
        setSearch(previous => ({ ...previous }))
      } catch (err) {
        if (err instanceof RequestError && err.code === 'DOCUMENT_CHANGED') setDraft({ ...current, changed: true })
        throw err
      }
    }, '文档已保存到本机')
  }

  function setDocDeleted(id: string, deleted: boolean) {
    if (readOnly) return
    run(async () => {
      const updated = await request<DocumentDetail>(url + '/' + id + '/archive', 'PATCH', { archived: deleted })
      if (draftRef.current?.base?.id === id) setDraft(fromSaved(updated))
      setSearch(previous => ({ ...previous }))
    }, deleted ? '文档已移入回收站，可随时恢复' : '文档已恢复')
  }

  const saveRef = useRef(save)
  saveRef.current = save

  useEffect(() => {
    if (!active || !draft || docReadOnly) return
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        const current = draftRef.current
        if (current && !current.changed && !current.base?.archivedAt && (!current.base || documentDirty(current))) {
          saveRef.current(current)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, !!draft, docReadOnly])

  function addTag(current: DocumentDraft) {
    if (current.input.tags.length < documentLimits.tags) setDraft({ ...current, input: withTag(current), tag: '' })
  }

  function update(patch: Partial<DocumentInput>) {
    if (draft && !docReadOnly) setDraft({ ...draft, input: { ...draft.input, ...patch } })
  }

  const activeDocs = useMemo(() => (results ?? []).filter(d => !d.archivedAt), [results])
  const deletedDocs = useMemo(() => (results ?? []).filter(d => !!d.archivedAt), [results])
  const selectable = entities.filter(entity => !draft?.input.entityIds.includes(entity.id))
  const filtered = !!(search.q || search.tag)
  const body = draft?.input.body ?? ''
  const nonSpaceChars = body.replace(/\s/g, '').length
  const paragraphs = body.trim() ? body.trim().split(/\n\s*\n/).length : 0

  return <section hidden={!active} aria-label="自由文档">
    <div className="wrap between">
      <h2>文档目录</h2>
      <button type="button" className="primary" onClick={() => edit()} disabled={readOnly || (!!draft && !draft.base)}>＋ 新建文档</button>
    </div>
    <form onSubmit={event => { event.preventDefault(); setSearch({ q: query.trim(), tag: tagFilter.trim() }) }}>
      <div className="pair">
        <label>搜索标题或正文<input type="search" maxLength={documentLimits.query}
          value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label>标签筛选<input type="search" maxLength={documentLimits.tag} placeholder="完整标签"
          value={tagFilter} onChange={event => setTagFilter(event.target.value)} /></label>
      </div>
      <div className="wrap">
        <button type="submit">搜索</button>
        <button type="button" disabled={!filtered && !query && !tagFilter} onClick={() => {
          setQuery(''); setTagFilter(''); setSearch({ q: '', tag: '' })
        }}>清除筛选</button>
      </div>
    </form>
    {loadError ? <p role="alert" className="warning">{formatErrorMessage(loadError, pro)}　<button type="button" onClick={() => setSearch({ ...search })}>重试</button></p>
      : <p role="status">{results ? (activeDocs.length ? `${activeDocs.length} 份文档` :
        filtered ? '没有匹配的文档。' : '还没有文档。') : '正在读取文档…'}</p>}
    {!!activeDocs.length && <ul className="dir-list" aria-label="文档列表">
      {activeDocs.map(row => {
        const selected = draft?.base?.id === row.id
        return <li key={row.id}>
          <button type="button" className="dir-item" aria-current={selected ? 'true' : undefined}
            onClick={() => edit(row.id)}>
            <span className="dir-title">
              <b>{row.title}</b>
              {selected && <span className="dir-badge">当前打开</span>}
            </span>
            {!!row.tags.length && <small>{row.tags.join(' · ')}</small>}
          </button>
        </li>
      })}
    </ul>}
    {!!deletedDocs.length && <details className="archived-worlds trash-section">
      <summary>回收站 · 已删除文档（{deletedDocs.length}）</summary>
      {!readOnly && onOpenWorldTrash && <div className="v11-trash-head-bar">
        <small>可逐篇彻底删除，或前往世界回收站统一清空。</small>
        <button type="button" className="quiet" onClick={onOpenWorldTrash}>前往世界回收站清空 →</button>
      </div>}
      {deletedDocs.map(row => <div className="project-row archived" key={row.id}>
        <div className="archived-info">
          <b>{row.title}</b>
          <span className="archived-tag">已删除</span>
          {!!row.tags.length && <small>{row.tags.join(' · ')}</small>}
        </div>
        <div className="wrap archived-actions">
          <button type="button" onClick={() => edit(row.id)}>查看</button>
          {!readOnly && <button type="button" className="primary" onClick={() => setDocDeleted(row.id, false)}>恢复</button>}
          {!readOnly && <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'document', id: row.id, title: row.title })}>彻底删除</button>}
        </div>
      </div>)}
    </details>}
    {draft && <>
      <hr />
      <div className="wrap between">
        <h2>{draft.base ? (docReadOnly ? '查看文档' : '编辑文档') : '新建文档'}</h2>
        {documentDirty(draft) && !docReadOnly && <em className="unsaved-badge">编辑中 · 尚未保存</em>}
      </div>
      {draft.base?.archivedAt && <div className="warning wrap between" role="status">
        <span>此文档已移入回收站，当前处于只读模式。恢复后可继续编辑。</span>
        {!readOnly && <div className="wrap">
          <button type="button" className="primary" onClick={() => setDocDeleted(draft.base!.id, false)}>恢复文档</button>
          <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'document', id: draft.base!.id, title: draft.base!.title })}>彻底删除</button>
        </div>}
      </div>}
      {draft.changed && <div className="warning" role="alert">
        <p>已有更新的保存版本。可先复制草稿内容，再重新载入。</p>
        <button type="button" onClick={() => edit(draft.base!.id, true)}>重新载入已保存版本</button>
      </div>}
      <form onSubmit={event => { event.preventDefault(); save(draft) }}>
        <fieldset disabled={docReadOnly}>
          <label>标题<input ref={titleField} required maxLength={documentLimits.title}
            value={draft.input.title} onChange={event => update({ title: event.target.value })} /></label>
        </fieldset>
        <div className="doc-mode-bar">
          <span className="field-label">正文</span>
          <div className="wrap">
            {previewMode && <small>当前时点：{timeText(calendar, timeSelection.tick, timeSelection.precision)}</small>}
            <div className="doc-mode-tabs" role="group" aria-label="正文显示模式">
              <button type="button" aria-pressed={!previewMode} onClick={() => setPreviewMode(false)}>编辑正文</button>
              <button type="button" aria-pressed={previewMode} onClick={() => setPreviewMode(true)}>阅读预览</button>
            </div>
          </div>
        </div>
        {previewMode
          ? <DocumentBodyPreview body={body} root={refRoot} overview={overview} selection={timeSelection} open={openEntity} />
          : <textarea ref={bodyField} aria-label="正文" disabled={docReadOnly} rows={14} maxLength={documentLimits.body}
            value={draft.input.body} onChange={event => update({ body: event.target.value })} />}
        <div className="doc-stats wrap between" aria-live="polite">
          <small>正文字数：<strong>{nonSpaceChars}</strong> 字 · 共 {body.length} / {documentLimits.body} 字符 · {paragraphs} 段</small>
          {!docReadOnly && <small>快捷键：Ctrl+S / ⌘S 保存</small>}
        </div>
        <fieldset disabled={docReadOnly}>
          <label>添加标签<input value={draft.tag} maxLength={documentLimits.tag}
            onChange={event => setDraft({ ...draft, tag: event.target.value })}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addTag(draft) }
            }} /></label>
          <div className="wrap">
            <button type="button" disabled={!draft.tag.trim() || draft.input.tags.length >= documentLimits.tags}
              onClick={() => addTag(draft)}>添加标签</button>
            {draft.input.tags.map(tag => <button type="button" key={tag} aria-label={'移除标签 ' + tag}
              onClick={() => update({ tags: draft.input.tags.filter(value => value !== tag) })}>{tag} ×</button>)}
          </div>
        </fieldset>
        <DocumentReferences key={(draft.base?.id ?? draft.newId ?? 'new') + ':' + refRoot} active={active} root={refRoot} overview={overview}
          calendar={calendar} time={timeSelection} changeTime={onTimeSelection} body={body} open={openEntity} pro={pro}
          insert={docReadOnly ? undefined : marker => {
            const box = bodyField.current
            const start = box?.selectionStart ?? body.length
            const end = box?.selectionEnd ?? start
            const next = body.slice(0, start) + marker + body.slice(end)
            if (next.length > documentLimits.body) { box?.focus(); return }
            update({ body: next })
            requestAnimationFrame(() => { box?.focus(); box?.setSelectionRange(start + marker.length, start + marker.length) })
          }} />
        <h3>关联资料</h3>
        {!docReadOnly && <>
          <label>选择这个世界里的资料<select value={entityChoice} onChange={event => chooseEntity(event.target.value)}>
            <option value="">{selectable.length ? '请选择资料' : '没有可添加的资料'}</option>
            {selectable.map(entity => <option key={entity.id} value={entity.id}>
              {distinguish(entities, entity.id)}{entity.archivedAt && ' · 已删除'}
            </option>)}
          </select></label>
          <button type="button" disabled={!selectable.some(entity => entity.id === entityChoice) ||
            draft.input.entityIds.length >= documentLimits.links}
            onClick={() => { update({ entityIds: [...draft.input.entityIds, entityChoice] }); chooseEntity('') }}>
            添加关联
          </button>
        </>}
        {draft.input.entityIds.map(id => {
          const entity = entities.find(entry => entry.id === id)
          return <div key={id} className="wrap field">
            <button type="button" disabled={!entity} onClick={() => openEntity(id)}>
              {entity ? distinguish(entities, id) : '资料目录中找不到该资料'}{entity?.archivedAt && ' · 已删除'} →
            </button>
            {!docReadOnly && <button type="button" aria-label={'移除关联 ' + (entity?.label ?? id)}
              onClick={() => update({ entityIds: draft.input.entityIds.filter(value => value !== id) })}>移除关联</button>}
          </div>
        })}
        <div className="actions wrap">
          {!docReadOnly && <button type="submit" className="primary" disabled={!!draft.changed || (!!draft.base && !documentDirty(draft))}>保存文档（Ctrl+S）</button>}
          <button type="button" onClick={() => {
            if (docReadOnly || !documentDirty(draft)) {
              setDraft(undefined)
              onActiveDocChange?.(undefined)
              return
            }
            setConfirmReq({
              title: '放弃未保存的文档内容？',
              message: '关闭编辑器会放弃当前未保存的修改。',
              confirmLabel: '放弃并关闭',
              cancelLabel: '继续编辑',
              onConfirm: () => {
                setDraft(undefined)
                onActiveDocChange?.(undefined)
              },
            })
          }}>{!docReadOnly && documentDirty(draft) ? '放弃草稿' : '关闭编辑器'}</button>
          {draft.base && !draft.base.archivedAt && !readOnly && <button type="button" className="actions-end"
            disabled={documentDirty(draft)}
            onClick={() => setConfirmReq({
              title: '删除文档',
              message: `删除文档「${draft.base!.title}」？删除后移入回收站，可随时恢复，历史记录不丢失。`,
              confirmLabel: '确认删除',
              cancelLabel: '取消',
              onConfirm: () => setDocDeleted(draft.base!.id, true),
            })}>删除文档</button>}
        </div>
      </form>
      {draft.base && active && v05Capabilities && <OwnerAttachments
        projectId={projectId}
        root={root}
        ownerType="document"
        ownerId={draft.base.id}
        title="文档附件"
        capabilities={v05Capabilities}
        readOnly={docReadOnly}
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
          onActiveDocChange?.(undefined)
        }
        setSearch(previous => ({ ...previous }))
      }}
    />
  </section>
}
