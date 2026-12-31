import { useEffect, useMemo, useRef, useState } from 'react'
import type { EventSummary } from '../../shared/events'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import type { TimeSelection } from '../time/view'
import { RemoteStatus, timeText, useRemote } from '../history/common'
import { DocumentBodyPreview, DocumentReferences } from '../history/reference'
import type {
  NovelChapter, NovelOutline, NovelSceneDetail, NovelSummary, NovelVolume, WorldlineBranch,
} from './types'
import { OwnerAttachments, SlotImageControl } from '../v05/attachments'
import type { V05Capabilities } from '../v05/types'
import { SingleTrashPurgeDialog } from '../v11/purge-dialog'
import type { SinglePurgeTarget } from '../v11/purge-dialog'
import './v03.css'
import '../v11/v11.css'

interface SceneDraft {
  base: NovelSceneDetail
  parentId: string
  title: string
  outline: string
  position: number
  body: string
  branchId: string
  hasWorldTick: boolean
  worldTick: number | null
  worldPrec: number
  worldErr?: string
  eventId: string
  entityIds: string[]
}

function makeSceneDraft(detail: NovelSceneDetail, calendar: WorldCalendar): SceneDraft {
  return {
    base: detail,
    parentId: detail.parentId,
    title: detail.title,
    outline: detail.outline,
    position: detail.position,
    body: detail.body,
    branchId: detail.branchId ?? '',
    hasWorldTick: detail.worldTick !== null,
    worldTick: detail.worldTick ?? 0,
    worldPrec: defaultPrecision(calendar),
    eventId: detail.eventId ?? '',
    entityIds: [...detail.entityIds],
  }
}

function isSceneDirty(draft?: SceneDraft) {
  if (!draft) return false
  const b = draft.base
  const curTick = draft.hasWorldTick ? draft.worldTick : null
  return draft.title !== b.title ||
    draft.outline !== b.outline ||
    draft.position !== b.position ||
    draft.body !== b.body ||
    (draft.branchId || null) !== b.branchId ||
    curTick !== b.worldTick ||
    (draft.eventId || null) !== b.eventId ||
    draft.parentId !== b.parentId ||
    JSON.stringify(draft.entityIds) !== JSON.stringify(b.entityIds)
}

export function NovelsView({
  projectId, root, branches, activeBranchId, overview, calendar, timeSelection, onTimeSelection,
  v05Capabilities, attachmentsRefreshToken,
  pro, readOnly, initialNovelId, initialSceneId, onOpenEntity, onOpenEvent, onOpenWorldTrash, onActiveNovelChange, onDirtyChange, run,
}: {
  projectId: string
  root: string
  branches: WorldlineBranch[]
  activeBranchId: string
  overview: ProjectOverview
  calendar: WorldCalendar
  timeSelection: TimeSelection
  onTimeSelection: (next: TimeSelection) => void
  v05Capabilities?: V05Capabilities
  attachmentsRefreshToken?: number
  pro: boolean
  readOnly: boolean
  initialNovelId?: string
  initialSceneId?: string
  onOpenEntity: (id: string) => void
  onOpenEvent: (id: string, branchId?: string | null) => void
  onOpenWorldTrash?: () => void
  onActiveNovelChange?: (id?: string) => void
  onDirtyChange?: (dirty: boolean) => void
  run: Run
}) {
  const [refreshKey, setRefreshKey] = useState(0)
  const [showTrash, setShowTrash] = useState(false)
  const [selectedNovelId, setSelectedNovelId] = useState(initialNovelId ?? '')
  const [creatingNovel, setCreatingNovel] = useState(false)
  const [newNovel, setNewNovel] = useState({ title: '', summary: '' })
  const [editNovel, setEditNovel] = useState<{ title: string; summary: string }>()

  const [addingNode, setAddingNode] = useState<{
    kind: 'volumes' | 'chapters' | 'scenes'; parentId?: string; title: string; outline: string; position: string
  }>()
  const [editingNode, setEditingNode] = useState<{
    kind: 'volumes' | 'chapters'; id: string; parentId?: string; version: number; title: string; outline: string; position: string
  }>()

  const [sceneDraft, setSceneDraft] = useState<SceneDraft>()
  const [bodyMode, setBodyMode] = useState<'edit' | 'preview'>('edit')
  const [addEntityPick, setAddEntityPick] = useState('')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [purgeTarget, setPurgeTarget] = useState<SinglePurgeTarget>()
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const dirty = isSceneDirty(sceneDraft)
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty])

  useEffect(() => {
    if (initialNovelId) setSelectedNovelId(initialNovelId)
  }, [initialNovelId])

  const novelsRemote = useRemote<NovelSummary[]>(
    `${root}/v03/novels${showTrash ? '?includeDeleted=1' : ''}`,
    refreshKey,
  )
  const novels = novelsRemote.value ?? []
  const effectiveNovelId = novels.some(n => n.id === selectedNovelId) ? selectedNovelId : (novels[0]?.id ?? '')

  useEffect(() => {
    if (!novelsRemote.value) return
    onActiveNovelChange?.(effectiveNovelId || undefined)
  }, [novelsRemote.value, effectiveNovelId])

  const outlineRemote = useRemote<NovelOutline>(
    effectiveNovelId ? `${root}/v03/novels/${effectiveNovelId}${showTrash ? '?includeDeleted=1' : ''}` : '',
    refreshKey,
  )
  const outline = outlineRemote.value

  const sceneBranchId = sceneDraft?.branchId || activeBranchId || overview.project.mainBranchId
  const sceneEventsUrl = sceneBranchId === overview.project.mainBranchId
    ? `${root}/events`
    : `${root}/v03/branches/${sceneBranchId}/events`
  const sceneEvents = useRemote<EventSummary[]>(sceneDraft ? sceneEventsUrl : '', refreshKey)

  const refRoot = sceneBranchId === overview.project.mainBranchId
    ? root
    : `${root}/v03/branches/${sceneBranchId}`

  const activeEntities = overview.entities.filter(e => !e.archivedAt)
  const chaptersFlat = useMemo(() => (outline?.volumes ?? []).flatMap(v => v.chapters.map(c => ({ volume: v, chapter: c }))), [outline])

  function guardDirty(action: () => void) {
    if (!dirty) { action(); return }
    setConfirmReq({
      title: '场景正文尚未保存',
      message: '当前场景有未保存的修改。继续操作会放弃这些修改，确定吗？',
      confirmLabel: '放弃并继续',
      cancelLabel: '留在当前场景',
      onConfirm: () => { setSceneDraft(undefined); action() },
    })
  }

  function loadScene(novelId: string, sceneId: string) {
    run(async () => {
      const detail = await request<NovelSceneDetail>(`${root}/v03/novels/${novelId}/outline/scenes/${sceneId}`)
      setSceneDraft(makeSceneDraft(detail, calendar))
      setBodyMode('edit')
    })
  }

  const appliedSceneRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!initialSceneId || !effectiveNovelId || appliedSceneRef.current === initialSceneId) return
    appliedSceneRef.current = initialSceneId
    loadScene(effectiveNovelId, initialSceneId)
  }, [initialSceneId, effectiveNovelId])

  function createNovel() {
    if (readOnly || !newNovel.title.trim()) return
    guardDirty(() => run(async () => {
      const created = await request<NovelSummary>(`${root}/v03/novels`, 'POST', {
        title: newNovel.title.trim(), summary: newNovel.summary.trim(),
      })
      setNewNovel({ title: '', summary: '' })
      setCreatingNovel(false)
      setSelectedNovelId(created.id)
      setSceneDraft(undefined)
      setRefreshKey(k => k + 1)
    }, '小说已创建'))
  }

  function saveNovelMeta() {
    if (readOnly || !outline || !editNovel || !editNovel.title.trim()) return
    run(async () => {
      await request(`${root}/v03/novels/${outline.id}`, 'PATCH', {
        title: editNovel.title.trim(), summary: editNovel.summary.trim(), expectedVersion: outline.version,
      })
      setEditNovel(undefined)
      setRefreshKey(k => k + 1)
    }, '作品信息已保存')
  }

  function toggleNovelDeleted(novel: NovelSummary, deleted: boolean) {
    const doIt = () => run(async () => {
      await request(`${root}/v03/novels/${novel.id}/archive`, 'PATCH', { expectedVersion: novel.version, archived: deleted })
      if (deleted && sceneDraft?.base.novelId === novel.id) setSceneDraft(undefined)
      setRefreshKey(k => k + 1)
    }, deleted ? '作品已移入回收站' : '作品已恢复')
    if (deleted) {
      setConfirmReq({
        title: '删除小说作品',
        message: `删除「${novel.title}」？删除后移入回收站，卷章与场景正文都会保留并可随时恢复。`,
        confirmLabel: '确认删除',
        cancelLabel: '取消',
        onConfirm: doIt,
      })
    } else doIt()
  }

  function createOutlineNode() {
    if (readOnly || !outline || !addingNode || !addingNode.title.trim()) return
    run(async () => {
      const payload: Record<string, unknown> = {
        title: addingNode.title.trim(),
        outline: addingNode.outline.trim(),
        position: Math.max(0, Math.min(1_000_000, Math.trunc(Number(addingNode.position) || 0))),
      }
      if (addingNode.parentId) payload.parentId = addingNode.parentId
      if (addingNode.kind === 'scenes') {
        payload.body = ''
        payload.branchId = activeBranchId || overview.project.mainBranchId
        payload.worldTick = null
        payload.eventId = null
        payload.entityIds = []
      }
      const created = await request<NovelSceneDetail>(`${root}/v03/novels/${outline.id}/outline/${addingNode.kind}`, 'POST', payload)
      const kind = addingNode.kind
      setAddingNode(undefined)
      setRefreshKey(k => k + 1)
      if (kind === 'scenes') {
        setSceneDraft(makeSceneDraft(created, calendar))
        setBodyMode('edit')
      }
    }, addingNode.kind === 'volumes' ? '卷已添加' : addingNode.kind === 'chapters' ? '章已添加' : '场景已添加')
  }

  function saveOutlineNode() {
    if (readOnly || !outline || !editingNode || !editingNode.title.trim()) return
    run(async () => {
      const payload: Record<string, unknown> = {
        title: editingNode.title.trim(),
        outline: editingNode.outline.trim(),
        position: Math.max(0, Math.min(1_000_000, Math.trunc(Number(editingNode.position) || 0))),
        expectedVersion: editingNode.version,
      }
      if (editingNode.kind === 'chapters' && editingNode.parentId) payload.parentId = editingNode.parentId
      await request(`${root}/v03/novels/${outline.id}/outline/${editingNode.kind}/${editingNode.id}`, 'PATCH', payload)
      setEditingNode(undefined)
      setRefreshKey(k => k + 1)
    }, '大纲节点已保存')
  }

  function toggleNodeDeleted(kind: 'volumes' | 'chapters' | 'scenes', id: string, version: number, deleted: boolean) {
    if (!outline) return
    run(async () => {
      await request(`${root}/v03/novels/${outline.id}/outline/${kind}/${id}/archive`, 'PATCH', {
        expectedVersion: version, archived: deleted,
      })
      if (kind === 'scenes' && sceneDraft?.base.id === id) {
        const updated = await request<NovelSceneDetail>(`${root}/v03/novels/${outline.id}/outline/scenes/${id}`)
        setSceneDraft(makeSceneDraft(updated, calendar))
      }
      setRefreshKey(k => k + 1)
    }, deleted ? '已移入回收站' : '已恢复')
  }

  function saveScene() {
    if (readOnly || !outline || !sceneDraft || sceneDraft.base.archivedAt || !sceneDraft.title.trim()) return
    if (sceneDraft.hasWorldTick && (sceneDraft.worldTick === null || sceneDraft.worldErr)) return
    const needsBranch = sceneDraft.hasWorldTick || !!sceneDraft.eventId
    const effectiveBranch = sceneDraft.branchId || (needsBranch ? (activeBranchId || overview.project.mainBranchId) : null)
    run(async () => {
      const saved = await request<NovelSceneDetail>(
        `${root}/v03/novels/${outline.id}/outline/scenes/${sceneDraft.base.id}`,
        'PATCH',
        {
          parentId: sceneDraft.parentId,
          title: sceneDraft.title.trim(),
          outline: sceneDraft.outline.trim(),
          position: Math.max(0, Math.min(1_000_000, Math.trunc(Number(sceneDraft.position) || 0))),
          body: sceneDraft.body,
          branchId: effectiveBranch,
          worldTick: sceneDraft.hasWorldTick ? sceneDraft.worldTick : null,
          eventId: sceneDraft.eventId || null,
          entityIds: sceneDraft.entityIds,
          expectedVersion: sceneDraft.base.version,
        },
      )
      setSceneDraft(makeSceneDraft(saved, calendar))
      setRefreshKey(k => k + 1)
    }, '场景已保存')
  }

  function insertRefMarker(marker: string) {
    if (!sceneDraft) return
    const el = textareaRef.current
    const start = el ? el.selectionStart : sceneDraft.body.length
    const end = el ? el.selectionEnd : sceneDraft.body.length
    const nextBody = sceneDraft.body.slice(0, start) + marker + sceneDraft.body.slice(end)
    setSceneDraft({ ...sceneDraft, body: nextBody })
    setBodyMode('edit')
  }

  const sceneReadOnly = readOnly || !!outline?.archivedAt || !!sceneDraft?.base.archivedAt
  const saveSceneRef = useRef(saveScene)
  saveSceneRef.current = saveScene
  const canSaveShortcut = !sceneReadOnly && dirty && !!sceneDraft?.title.trim()

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (!canSaveShortcut) return
        e.preventDefault()
        saveSceneRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canSaveShortcut])

  return <section className="v03-shell" aria-label="小说工坊">
    <div className="v03-card">
      <div className="wrap between">
        <div className="wrap">
          {novels.length > 0 && <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            当前作品
            <select
              aria-label="选择小说作品"
              value={effectiveNovelId}
              onChange={e => {
                const nextId = e.target.value
                guardDirty(() => { setSelectedNovelId(nextId); setSceneDraft(undefined) })
              }}
              style={{ margin: 0, width: 'auto' }}
            >
              {novels.map(n => <option key={n.id} value={n.id}>{n.title}{n.archivedAt ? '（已删除）' : ''}</option>)}
            </select>
          </label>}
          {outline && !outline.archivedAt && <>
            <a className="button quiet" href={`/api/projects${root}/v03/novels/${outline.id}/export?format=markdown`} download>导出 Markdown</a>
            <a className="button quiet" href={`/api/projects${root}/v03/novels/${outline.id}/export?format=json`} download>导出 JSON</a>
          </>}
        </div>
        <div className="wrap">
          <button type="button" aria-pressed={showTrash} onClick={() => setShowTrash(v => !v)}>
            {showTrash ? '隐藏回收站' : '查看回收站'}
          </button>
          {!readOnly && <button type="button" className="primary" onClick={() => setCreatingNovel(v => !v)}>
            {creatingNovel ? '收起新建' : '＋ 新建小说'}
          </button>}
        </div>
      </div>

      {creatingNovel && !readOnly && <div className="v03-card-alt">
        <h3>新建小说作品</h3>
        <label>作品标题<input maxLength={120} placeholder="例如：银港编年·第一部" value={newNovel.title} onChange={e => setNewNovel({ ...newNovel, title: e.target.value })} /></label>
        <label>作品提要<textarea rows={2} maxLength={10000} value={newNovel.summary} onChange={e => setNewNovel({ ...newNovel, summary: e.target.value })} /></label>
        <div className="wrap">
          <button type="button" className="primary" disabled={!newNovel.title.trim()} onClick={createNovel}>创建小说</button>
          <button type="button" onClick={() => setCreatingNovel(false)}>取消</button>
        </div>
      </div>}

      <RemoteStatus error={novelsRemote.error} ready={!!novelsRemote.value} retry={novelsRemote.refresh} />
      {novelsRemote.value && !novels.length && !creatingNovel && <p>尚未创建小说作品，点击「新建小说」开始搭建卷、章与场景。</p>}
    </div>

    {outline && <div className="novel-desk">
      <section className="v03-card" aria-label="卷章场景大纲">
        <div className="wrap between">
          <div>
            <h2 style={{ margin: 0 }}>{outline.title}{outline.archivedAt && <span className="v03-pill crimson" style={{ marginLeft: 6 }}>已删除</span>}</h2>
            {outline.summary && <small>{outline.summary}</small>}
          </div>
          {!readOnly && <div className="wrap">
            {!outline.archivedAt && <button type="button" className="quiet" onClick={() => setEditNovel({ title: outline.title, summary: outline.summary })}>编辑</button>}
            <button type="button" className="quiet" onClick={() => toggleNovelDeleted(outline, !outline.archivedAt)}>
              {outline.archivedAt ? '恢复' : '删除'}
            </button>
            {outline.archivedAt && (
              <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'novel', id: outline.id, title: outline.title })}>
                彻底删除
              </button>
            )}
          </div>}
        </div>

        {v05Capabilities && <SlotImageControl
          projectId={projectId}
          root={root}
          ownerType="novel"
          ownerId={outline.id}
          role="cover"
          label="小说封面"
          monogram={outline.title}
          capabilities={v05Capabilities}
          readOnly={readOnly || !!outline.archivedAt}
          pro={pro}
          variant="novel-cover"
          refreshToken={attachmentsRefreshToken}
        />}

        {editNovel && !readOnly && <div className="v03-card-alt">
          <label>标题<input maxLength={120} value={editNovel.title} onChange={e => setEditNovel({ ...editNovel, title: e.target.value })} /></label>
          <label>提要<textarea rows={2} maxLength={10000} value={editNovel.summary} onChange={e => setEditNovel({ ...editNovel, summary: e.target.value })} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={!editNovel.title.trim()} onClick={saveNovelMeta}>保存</button>
            <button type="button" onClick={() => setEditNovel(undefined)}>取消</button>
          </div>
        </div>}

        {!readOnly && !outline.archivedAt && <button type="button" onClick={() => setAddingNode({
          kind: 'volumes', title: '', outline: '', position: String(outline.volumes.length),
        })}>＋ 新建卷</button>}

        {addingNode && !readOnly && <div className="v03-card-alt">
          <h4>新建{addingNode.kind === 'volumes' ? '卷' : addingNode.kind === 'chapters' ? '章' : '场景'}</h4>
          <div className="pair">
            <label>标题<input maxLength={120} value={addingNode.title} onChange={e => setAddingNode({ ...addingNode, title: e.target.value })} /></label>
            <label>排序号<input type="number" min={0} max={1000000} value={addingNode.position} onChange={e => setAddingNode({ ...addingNode, position: e.target.value })} /></label>
          </div>
          <label>大纲摘要<textarea rows={2} maxLength={10000} value={addingNode.outline} onChange={e => setAddingNode({ ...addingNode, outline: e.target.value })} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={!addingNode.title.trim()} onClick={createOutlineNode}>创建</button>
            <button type="button" onClick={() => setAddingNode(undefined)}>取消</button>
          </div>
        </div>}

        {editingNode && !readOnly && <div className="v03-card-alt">
          <h4>编辑{editingNode.kind === 'volumes' ? '卷' : '章'}</h4>
          <div className="pair">
            <label>标题<input maxLength={120} value={editingNode.title} onChange={e => setEditingNode({ ...editingNode, title: e.target.value })} /></label>
            <label>排序号<input type="number" min={0} max={1000000} value={editingNode.position} onChange={e => setEditingNode({ ...editingNode, position: e.target.value })} /></label>
          </div>
          <label>大纲摘要<textarea rows={2} maxLength={10000} value={editingNode.outline} onChange={e => setEditingNode({ ...editingNode, outline: e.target.value })} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={!editingNode.title.trim()} onClick={saveOutlineNode}>保存</button>
            <button type="button" onClick={() => setEditingNode(undefined)}>取消</button>
          </div>
        </div>}

        <div className="outline-tree">
          {outline.volumes.length ? outline.volumes.map((vol: NovelVolume) => <div key={vol.id} className={'outline-volume' + (vol.archivedAt ? ' deleted' : '')}>
            <div className="wrap between">
              <b>{vol.title}{vol.archivedAt ? '（已删除）' : ''}</b>
              {!readOnly && !outline.archivedAt && <div className="wrap">
                {!vol.archivedAt && <button type="button" className="quiet" onClick={() => setAddingNode({
                  kind: 'chapters', parentId: vol.id, title: '', outline: '', position: String(vol.chapters.length),
                })}>＋章</button>}
                {!vol.archivedAt && <button type="button" className="quiet" onClick={() => setEditingNode({
                  kind: 'volumes', id: vol.id, version: vol.version, title: vol.title, outline: vol.outline, position: String(vol.position),
                })}>改</button>}
                <button type="button" className="quiet" onClick={() => toggleNodeDeleted('volumes', vol.id, vol.version, !vol.archivedAt)}>
                  {vol.archivedAt ? '复' : '删'}
                </button>
                {vol.archivedAt && (
                  <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'volume', id: vol.id, title: vol.title })}>
                    彻底删
                  </button>
                )}
              </div>}
            </div>
            {vol.outline && <small>{vol.outline}</small>}
            {vol.chapters.map((ch: NovelChapter) => <div key={ch.id} className={'outline-chapter' + (ch.archivedAt ? ' deleted' : '')}>
              <div className="wrap between">
                <span><b>{ch.title}</b>{ch.archivedAt ? '（已删除）' : ''}</span>
                {!readOnly && !outline.archivedAt && !vol.archivedAt && <div className="wrap">
                  {!ch.archivedAt && <button type="button" className="quiet" onClick={() => setAddingNode({
                    kind: 'scenes', parentId: ch.id, title: '', outline: '', position: String(ch.scenes.length),
                  })}>＋场景</button>}
                  {!ch.archivedAt && <button type="button" className="quiet" onClick={() => setEditingNode({
                    kind: 'chapters', id: ch.id, parentId: vol.id, version: ch.version, title: ch.title, outline: ch.outline, position: String(ch.position),
                  })}>改</button>}
                  <button type="button" className="quiet" onClick={() => toggleNodeDeleted('chapters', ch.id, ch.version, !ch.archivedAt)}>
                    {ch.archivedAt ? '复' : '删'}
                  </button>
                  {ch.archivedAt && (
                    <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'chapter', id: ch.id, title: ch.title })}>
                      彻底删
                    </button>
                  )}
                </div>}
              </div>
              {ch.scenes.map(sc => <button
                key={sc.id}
                type="button"
                className="outline-scene-btn"
                aria-current={sceneDraft?.base.id === sc.id ? 'true' : undefined}
                onClick={() => guardDirty(() => loadScene(outline.id, sc.id))}
              >
                <span>{sc.title}{sc.archivedAt ? '（已删除）' : ''}</span>
                {sc.worldTick !== null && <small>{timeText(calendar, sc.worldTick, calendar.levels.length - 1)}</small>}
              </button>)}
            </div>)}
          </div>) : <p>尚未创建卷。按「卷 → 章 → 场景」组织你的作品结构。</p>}
        </div>
        {v05Capabilities && <OwnerAttachments
          projectId={projectId}
          root={root}
          ownerType="novel"
          ownerId={outline.id}
          title="小说附件"
          capabilities={v05Capabilities}
          readOnly={readOnly || !!outline.archivedAt}
          pro={pro}
          refreshToken={attachmentsRefreshToken}
        />}
      </section>

      <section className="v03-card manuscript-editor" aria-label="场景写作台">
        {!sceneDraft ? <p>在左侧大纲中选择一个场景开始写作，或先新建卷、章与场景。</p> : <>
          <div className="wrap between">
            <div>
              <h2 style={{ margin: 0 }}>
                {sceneDraft.title || '未命名场景'}
                {dirty && <span className="v03-pill gold" style={{ marginLeft: 8 }}>未保存</span>}
                {sceneDraft.base.archivedAt && <span className="v03-pill crimson" style={{ marginLeft: 8 }}>已删除</span>}
              </h2>
              <small>正文 {sceneDraft.body.length} / 150000 字</small>
            </div>
            <div className="wrap">
              {!sceneReadOnly && <button type="button" className="primary" disabled={!dirty || !sceneDraft.title.trim()} onClick={saveScene}>保存场景</button>}
              {dirty && <button type="button" onClick={() => setSceneDraft(makeSceneDraft(sceneDraft.base, calendar))}>放弃修改</button>}
              {!readOnly && !outline.archivedAt && <button type="button" className="quiet" onClick={() => toggleNodeDeleted('scenes', sceneDraft.base.id, sceneDraft.base.version, !sceneDraft.base.archivedAt)}>
                {sceneDraft.base.archivedAt ? '恢复场景' : '删除场景'}
              </button>}
              {!readOnly && !outline.archivedAt && sceneDraft.base.archivedAt && (
                <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'scene', id: sceneDraft.base.id, title: sceneDraft.base.title })}>
                  彻底删除场景
                </button>
              )}
            </div>
          </div>

          <fieldset disabled={sceneReadOnly}>
            <label>场景标题<input maxLength={120} value={sceneDraft.title} onChange={e => setSceneDraft({ ...sceneDraft, title: e.target.value })} /></label>
            <div className="pair">
              <label>所属章
                <select value={sceneDraft.parentId} onChange={e => setSceneDraft({ ...sceneDraft, parentId: e.target.value })}>
                  {chaptersFlat.map(item => <option key={item.chapter.id} value={item.chapter.id}>{item.volume.title} / {item.chapter.title}</option>)}
                </select>
              </label>
              <label>排序号<input type="number" min={0} max={1000000} value={sceneDraft.position} onChange={e => setSceneDraft({ ...sceneDraft, position: Number(e.target.value) })} /></label>
            </div>

            <label>场景大纲<textarea rows={2} maxLength={10000} value={sceneDraft.outline} onChange={e => setSceneDraft({ ...sceneDraft, outline: e.target.value })} /></label>

            <div className="pair">
              <label>所属世界线
                <select value={sceneDraft.branchId} onChange={e => setSceneDraft({ ...sceneDraft, branchId: e.target.value, eventId: '' })}>
                  <option value="">不限定世界线</option>
                  {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
                </select>
              </label>
              <label>关联事件（可选）
                <select
                  value={sceneDraft.eventId}
                  onChange={e => {
                    const evId = e.target.value
                    setSceneDraft(prev => prev ? ({
                      ...prev,
                      eventId: evId,
                      branchId: evId && !prev.branchId ? (activeBranchId || overview.project.mainBranchId) : prev.branchId,
                    }) : prev)
                  }}
                >
                  <option value="">不关联事件</option>
                  {(sceneEvents.value ?? []).map(ev => <option key={ev.id} value={ev.id}>{ev.title}</option>)}
                </select>
              </label>
            </div>

            <div className="wrap">
              <label className="wrap">
                <input
                  type="checkbox"
                  checked={sceneDraft.hasWorldTick}
                  onChange={e => {
                    const checked = e.target.checked
                    setSceneDraft(prev => prev ? ({
                      ...prev,
                      hasWorldTick: checked,
                      branchId: checked && !prev.branchId ? (activeBranchId || overview.project.mainBranchId) : prev.branchId,
                    }) : prev)
                  }}
                /> 指定场景发生的世界时间
              </label>
            </div>
            {sceneDraft.hasWorldTick && <CalendarDateInput
              calendar={calendar}
              pro={pro}
              compact
              label="场景世界时间"
              tick={sceneDraft.worldTick}
              precision={sceneDraft.worldPrec}
              onChange={v => setSceneDraft(prev => prev ? ({ ...prev, worldTick: v.tick, worldPrec: v.precision, worldErr: v.error }) : prev)}
            />}
          </fieldset>

          {sceneDraft.eventId && <div className="wrap">
            <button type="button" className="quiet" onClick={() => onOpenEvent(sceneDraft.eventId, sceneDraft.branchId || activeBranchId)}>查看关联事件 →</button>
          </div>}

          <div className="v03-card-alt">
            <div className="wrap between">
              <b>出场资料（{sceneDraft.entityIds.length}）</b>
              {!sceneReadOnly && <div className="wrap">
                <select aria-label="添加出场资料" value={addEntityPick} onChange={e => setAddEntityPick(e.target.value)} style={{ margin: 0, width: 'auto' }}>
                  <option value="">选择资料加入本场景…</option>
                  {activeEntities.filter(e => !sceneDraft.entityIds.includes(e.id)).map(e => (
                    <option key={e.id} value={e.id}>{distinguish(overview.entities, e.id)}</option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!addEntityPick}
                  onClick={() => {
                    if (!addEntityPick) return
                    setSceneDraft({ ...sceneDraft, entityIds: [...sceneDraft.entityIds, addEntityPick] })
                    setAddEntityPick('')
                  }}
                >添加</button>
              </div>}
            </div>
            {!!sceneDraft.entityIds.length && <div className="wrap">
              {sceneDraft.entityIds.map(id => <span key={id} className="v03-pill accent">
                <button type="button" className="quiet link-item" onClick={() => onOpenEntity(id)}>{distinguish(overview.entities, id)}</button>
                {!sceneReadOnly && <button type="button" className="quiet" aria-label="移除资料" onClick={() => setSceneDraft({
                  ...sceneDraft, entityIds: sceneDraft.entityIds.filter(x => x !== id),
                })}>×</button>}
              </span>)}
            </div>}
          </div>

          <div className="doc-mode-bar wrap between">
            <div className="v03-tabs" role="tablist" aria-label="场景正文模式">
              <button type="button" role="tab" aria-selected={bodyMode === 'edit'} onClick={() => setBodyMode('edit')}>编辑正文</button>
              <button type="button" role="tab" aria-selected={bodyMode === 'preview'} onClick={() => setBodyMode('preview')}>阅读预览</button>
            </div>
            <small>支持 Ctrl+S 保存 · 可插入动态资料引用</small>
          </div>

          {bodyMode === 'edit' ? (
            <textarea
              ref={textareaRef}
              aria-label="场景正文"
              className="manuscript-body"
              maxLength={150000}
              disabled={sceneReadOnly}
              value={sceneDraft.body}
              onChange={e => setSceneDraft({ ...sceneDraft, body: e.target.value })}
            />
          ) : (
            <DocumentBodyPreview
              body={sceneDraft.body}
              root={refRoot}
              overview={overview}
              selection={sceneDraft.hasWorldTick && sceneDraft.worldTick !== null
                ? { ...timeSelection, tick: sceneDraft.worldTick }
                : timeSelection}
              open={onOpenEntity}
            />
          )}

          <DocumentReferences
            active
            root={refRoot}
            overview={overview}
            calendar={calendar}
            pro={pro}
            time={sceneDraft.hasWorldTick && sceneDraft.worldTick !== null
              ? { ...timeSelection, tick: sceneDraft.worldTick }
              : timeSelection}
            changeTime={onTimeSelection}
            body={sceneDraft.body}
            insert={sceneReadOnly ? undefined : insertRefMarker}
            open={onOpenEntity}
          />
        </>}
      </section>
    </div>}
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
    <SingleTrashPurgeDialog
      root={root}
      target={purgeTarget}
      pro={pro}
      onClose={() => setPurgeTarget(undefined)}
      onOpenWorldTrash={onOpenWorldTrash}
      onPurged={(_res, purgedIds) => {
        if (purgedIds.has(selectedNovelId)) setSelectedNovelId('')
        if (sceneDraft && (purgedIds.has(sceneDraft.base.id) || purgedIds.has(sceneDraft.base.novelId))) {
          setSceneDraft(undefined)
        }
        setRefreshKey(k => k + 1)
      }}
    />
  </section>
}
