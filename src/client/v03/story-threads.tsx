import { useEffect, useMemo, useState } from 'react'
import type { EventSummary } from '../../shared/events'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RemoteStatus, timeText, useRemote } from '../history/common'
import { nodePhaseLabels, threadKindLabels } from './types'
import type {
  NovelOutline, NovelSummary, StoryNodePhase, StoryThread, StoryThreadDetail, StoryThreadKind, StoryThreadNode, WorldlineBranch,
} from './types'
import { SingleTrashPurgeDialog } from '../v11/purge-dialog'
import type { SinglePurgeTarget } from '../v11/purge-dialog'
import './v03.css'
import '../v11/v11.css'

const kinds: StoryThreadKind[] = ['storyline', 'foreshadowing', 'characterArc']
const phases: StoryNodePhase[] = ['beat', 'plant', 'payoff', 'turningPoint']

const phasePillClass: Record<StoryNodePhase, string> = {
  beat: '',
  plant: 'accent',
  payoff: 'crimson',
  turningPoint: 'gold',
}

export function StoryThreadsView({
  root, branches, allBranches, activeBranchId, overview, calendar, pro, readOnly, initialThreadId,
  onOpenEntity, onOpenEvent, onOpenNovelScene, onOpenWorldTrash, onActiveThreadChange, run,
}: {
  root: string
  branches: WorldlineBranch[]
  allBranches?: WorldlineBranch[]
  activeBranchId: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  initialThreadId?: string
  onOpenEntity: (id: string) => void
  onOpenEvent: (id: string, branchId?: string | null) => void
  onOpenNovelScene: (novelId: string, sceneId: string) => void
  onOpenWorldTrash?: () => void
  onActiveThreadChange?: (id?: string) => void
  run: Run
}) {
  const [refreshKey, setRefreshKey] = useState(0)
  const [kindFilter, setKindFilter] = useState<'' | StoryThreadKind>('')
  const [showTrash, setShowTrash] = useState(false)
  const [order, setOrder] = useState<'narrative' | 'world'>('narrative')
  const [branchFilter, setBranchFilter] = useState('')
  const [selectedThreadId, setSelectedThreadId] = useState(initialThreadId ?? '')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [purgeTarget, setPurgeTarget] = useState<SinglePurgeTarget>()

  // Create/Edit Thread
  const [creatingThread, setCreatingThread] = useState(false)
  const [newThread, setNewThread] = useState({
    title: '', summary: '', kind: 'storyline' as StoryThreadKind, novelId: '', characterId: '',
  })
  const [editThread, setEditThread] = useState<{ title: string; summary: string }>()

  // Create/Edit Node
  const [nodeOpen, setNodeOpen] = useState(false)
  const [nodeForm, setNodeForm] = useState({
    id: '' as string,
    version: 0,
    title: '',
    note: '',
    phase: 'beat' as StoryNodePhase,
    narrativeOrder: '10',
    branchId: activeBranchId || overview.project.mainBranchId,
    sceneId: '',
    eventId: '',
    hasWorldTick: false,
    worldTick: 0 as number | null,
    worldPrec: defaultPrecision(calendar),
    worldErr: undefined as string | undefined,
  })

  useEffect(() => {
    if (initialThreadId) setSelectedThreadId(initialThreadId)
  }, [initialThreadId])

  const listQuery = new URLSearchParams()
  if (kindFilter) listQuery.set('kind', kindFilter)
  if (showTrash) listQuery.set('includeDeleted', '1')
  const threadsRemote = useRemote<StoryThread[]>(
    `${root}/v03/story-threads${listQuery.toString() ? '?' + listQuery : ''}`,
    refreshKey,
  )
  const novelsRemote = useRemote<NovelSummary[]>(`${root}/v03/novels`, refreshKey)
  const threads = threadsRemote.value ?? []
  const effectiveThreadId = threads.some(t => t.id === selectedThreadId) ? selectedThreadId : (threads[0]?.id ?? '')

  useEffect(() => {
    if (!threadsRemote.value) return
    onActiveThreadChange?.(effectiveThreadId || undefined)
  }, [threadsRemote.value, effectiveThreadId])

  const detailQuery = new URLSearchParams({ order })
  if (branchFilter) detailQuery.set('branchId', branchFilter)
  if (showTrash) detailQuery.set('includeDeleted', '1')
  const detailRemote = useRemote<StoryThreadDetail>(
    effectiveThreadId ? `${root}/v03/story-threads/${effectiveThreadId}?${detailQuery}` : '',
    refreshKey,
  )
  const thread = detailRemote.value

  const novelOutline = useRemote<NovelOutline>(
    thread?.novelId ? `${root}/v03/novels/${thread.novelId}` : '',
    refreshKey,
  )
  const scenesFlat = useMemo(() => (novelOutline.value?.volumes ?? []).flatMap(v =>
    v.chapters.flatMap(c => c.scenes.map(s => ({ volume: v, chapter: c, scene: s }))),
  ), [novelOutline.value])

  const nodeBranchId = nodeForm.branchId || activeBranchId || overview.project.mainBranchId
  const nodeEventsUrl = nodeBranchId === overview.project.mainBranchId
    ? `${root}/events`
    : `${root}/v03/branches/${nodeBranchId}/events`
  const nodeEvents = useRemote<EventSummary[]>(nodeOpen ? nodeEventsUrl : '', refreshKey)

  const activeEntities = overview.entities.filter(e => !e.archivedAt)
  const branchName = (id: string | null) => {
    if (!id) return '未限定世界线'
    const found = (allBranches ?? branches).find(b => b.id === id)
    if (!found) return '未知世界线'
    return found.archivedAt ? `${found.name}（已删除）` : found.name
  }
  const novelTitle = (id: string | null) => novelsRemote.value?.find(n => n.id === id)?.title
  const sceneMeta = (id: string | null) => scenesFlat.find(s => s.scene.id === id)

  function createThread() {
    if (readOnly || !newThread.title.trim()) return
    if (newThread.kind === 'characterArc' && !newThread.characterId) return
    run(async () => {
      const created = await request<StoryThread>(`${root}/v03/story-threads`, 'POST', {
        title: newThread.title.trim(),
        summary: newThread.summary.trim(),
        kind: newThread.kind,
        novelId: newThread.novelId || null,
        characterId: newThread.kind === 'characterArc' ? newThread.characterId : null,
      })
      setNewThread({ title: '', summary: '', kind: 'storyline', novelId: '', characterId: '' })
      setCreatingThread(false)
      setSelectedThreadId(created.id)
      setRefreshKey(k => k + 1)
    }, '创作线已创建')
  }

  function saveThreadMeta() {
    if (readOnly || !thread || !editThread || !editThread.title.trim()) return
    run(async () => {
      await request(`${root}/v03/story-threads/${thread.id}`, 'PATCH', {
        title: editThread.title.trim(), summary: editThread.summary.trim(), expectedVersion: thread.version,
      })
      setEditThread(undefined)
      setRefreshKey(k => k + 1)
    }, '创作线信息已保存')
  }

  function toggleThreadDeleted(target: StoryThread, deleted: boolean) {
    const doIt = () => run(async () => {
      await request(`${root}/v03/story-threads/${target.id}/archive`, 'PATCH', {
        expectedVersion: target.version, archived: deleted,
      })
      setRefreshKey(k => k + 1)
    }, deleted ? '创作线已移入回收站' : '创作线已恢复')
    if (deleted) {
      setConfirmReq({
        title: '删除创作线',
        message: `删除「${target.title}」？删除后移入回收站，其节点记录会保留并可随时恢复。`,
        confirmLabel: '确认删除',
        cancelLabel: '取消',
        onConfirm: doIt,
      })
    } else doIt()
  }

  function openNodeForm(node?: StoryThreadNode) {
    setNodeOpen(true)
    if (!node) {
      const nextOrder = (thread?.nodes.reduce((max, n) => Math.max(max, n.narrativeOrder), 0) ?? 0) + 10
      setNodeForm({
        id: '', version: 0, title: '', note: '', phase: thread?.kind === 'foreshadowing' ? 'plant' : 'beat',
        narrativeOrder: String(nextOrder),
        branchId: activeBranchId || overview.project.mainBranchId,
        sceneId: '', eventId: '',
        hasWorldTick: false, worldTick: 0, worldPrec: defaultPrecision(calendar), worldErr: undefined,
      })
      return
    }
    setNodeForm({
      id: node.id, version: node.version, title: node.title, note: node.note, phase: node.phase,
      narrativeOrder: String(node.narrativeOrder),
      branchId: node.branchId ?? '',
      sceneId: node.sceneId ?? '',
      eventId: node.eventId ?? '',
      hasWorldTick: node.worldTick !== null,
      worldTick: node.worldTick ?? 0,
      worldPrec: defaultPrecision(calendar),
      worldErr: undefined,
    })
  }

  function saveNode() {
    if (readOnly || !thread || !nodeForm.title.trim()) return
    if (nodeForm.hasWorldTick && (nodeForm.worldTick === null || nodeForm.worldErr)) return
    const needsBranch = nodeForm.hasWorldTick || !!nodeForm.eventId
    const chosenScene = scenesFlat.find(item => item.scene.id === nodeForm.sceneId)?.scene
    const resolvedBranch = chosenScene?.branchId
      ? chosenScene.branchId
      : (nodeForm.branchId || (needsBranch ? (activeBranchId || overview.project.mainBranchId) : null))
    run(async () => {
      const payload: Record<string, unknown> = {
        title: nodeForm.title.trim(),
        note: nodeForm.note.trim(),
        phase: nodeForm.phase,
        narrativeOrder: Math.max(0, Math.min(1_000_000, Math.trunc(Number(nodeForm.narrativeOrder) || 0))),
        worldTick: nodeForm.hasWorldTick ? nodeForm.worldTick : null,
        branchId: resolvedBranch,
        sceneId: nodeForm.sceneId || null,
        eventId: nodeForm.eventId || null,
      }
      if (nodeForm.id) {
        payload.expectedVersion = nodeForm.version
        await request(`${root}/v03/story-threads/${thread.id}/nodes/${nodeForm.id}`, 'PATCH', payload)
      } else {
        await request(`${root}/v03/story-threads/${thread.id}/nodes`, 'POST', payload)
      }
      setNodeOpen(false)
      setRefreshKey(k => k + 1)
    }, nodeForm.id ? '节点已更新' : '节点已添加')
  }

  function toggleNodeDeleted(node: StoryThreadNode, deleted: boolean) {
    if (!thread) return
    run(async () => {
      await request(`${root}/v03/story-threads/${thread.id}/nodes/${node.id}/archive`, 'PATCH', {
        expectedVersion: node.version, archived: deleted,
      })
      setRefreshKey(k => k + 1)
    }, deleted ? '节点已移入回收站' : '节点已恢复')
  }

  return <section className="v03-shell" aria-label="故事线、伏笔与人物成长弧">
    <div className="v03-card">
      <div className="wrap between">
        <div className="v03-tabs" role="tablist" aria-label="按创作线类型筛选">
          <button type="button" role="tab" aria-selected={kindFilter === ''} onClick={() => setKindFilter('')}>全部</button>
          {kinds.map(k => (
            <button key={k} type="button" role="tab" aria-selected={kindFilter === k} onClick={() => setKindFilter(k)}>
              {threadKindLabels[k]}
            </button>
          ))}
        </div>
        <div className="wrap">
          <button type="button" aria-pressed={showTrash} onClick={() => setShowTrash(v => !v)}>
            {showTrash ? '隐藏回收站' : '查看回收站'}
          </button>
          {!readOnly && <button type="button" className="primary" onClick={() => setCreatingThread(v => !v)}>
            {creatingThread ? '收起新建' : '＋ 新建创作线'}
          </button>}
        </div>
      </div>

      {creatingThread && !readOnly && <div className="v03-card-alt">
        <h3>新建创作线</h3>
        <div className="pair">
          <label>名称<input maxLength={120} placeholder="例如：银港失窃谜案、从逃避到担当" value={newThread.title} onChange={e => setNewThread({ ...newThread, title: e.target.value })} /></label>
          <label>类型
            <select value={newThread.kind} onChange={e => setNewThread({ ...newThread, kind: e.target.value as StoryThreadKind, characterId: '' })}>
              {kinds.map(k => <option key={k} value={k}>{threadKindLabels[k]}</option>)}
            </select>
          </label>
        </div>
        <div className="pair">
          <label>所属小说（可选）
            <select value={newThread.novelId} onChange={e => setNewThread({ ...newThread, novelId: e.target.value })}>
              <option value="">独立于单部小说</option>
              {(novelsRemote.value ?? []).map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
            </select>
          </label>
          {newThread.kind === 'characterArc' && <label>对应角色（必填）
            <select value={newThread.characterId} onChange={e => setNewThread({ ...newThread, characterId: e.target.value })}>
              <option value="">请选择角色资料</option>
              {activeEntities.map(e => <option key={e.id} value={e.id}>{distinguish(overview.entities, e.id)}</option>)}
            </select>
          </label>}
        </div>
        <label>简介<textarea rows={2} maxLength={10000} value={newThread.summary} onChange={e => setNewThread({ ...newThread, summary: e.target.value })} /></label>
        <div className="wrap">
          <button
            type="button"
            className="primary"
            disabled={!newThread.title.trim() || (newThread.kind === 'characterArc' && !newThread.characterId)}
            onClick={createThread}
          >创建创作线</button>
          <button type="button" onClick={() => setCreatingThread(false)}>取消</button>
        </div>
      </div>}
    </div>

    <div className="v03-split">
      <section className="v03-card" aria-label="创作线列表">
        <h3>创作线（{threads.length}）</h3>
        <RemoteStatus error={threadsRemote.error} ready={!!threadsRemote.value} retry={threadsRemote.refresh} />
        {threads.length ? <ul className="v03-list">
          {threads.map(t => <li key={t.id} className={'v03-item' + (effectiveThreadId === t.id ? ' selected' : '') + (t.archivedAt ? ' deleted' : '')}>
            <button type="button" className="quiet" style={{ textAlign: 'left', padding: 0 }} onClick={() => setSelectedThreadId(t.id)}>
              <b>{t.title}</b>
            </button>
            <div className="wrap">
              <span className="v03-pill accent">{threadKindLabels[t.kind]}</span>
              {t.characterId && <span className="v03-pill gold">{distinguish(overview.entities, t.characterId)}</span>}
              {t.archivedAt && <span className="v03-pill crimson">已删除</span>}
            </div>
            {t.novelId && <small>小说：{novelTitle(t.novelId) ?? '已关联'}</small>}
          </li>)}
        </ul> : threadsRemote.value && <p>暂无创作线，点击右上角创建。</p>}
      </section>

      <section className="v03-card" aria-label="创作线节点双轨视图">
        {!thread ? <p>选择一条创作线查看其叙事与世界时间双轨节点。</p> : <>
          <div className="wrap between">
            <div>
              <h2 style={{ margin: 0 }}>
                {thread.title}
                <span className="v03-pill accent" style={{ marginLeft: 8 }}>{threadKindLabels[thread.kind]}</span>
                {thread.archivedAt && <span className="v03-pill crimson" style={{ marginLeft: 6 }}>已删除</span>}
              </h2>
              {thread.summary && <small>{thread.summary}</small>}
              <div className="wrap" style={{ marginTop: 4 }}>
                {thread.characterId && <button type="button" className="quiet link-item" onClick={() => onOpenEntity(thread.characterId!)}>
                  角色：{distinguish(overview.entities, thread.characterId)}
                </button>}
                {thread.novelId && <small>所属小说：{novelTitle(thread.novelId) ?? '已关联'}</small>}
              </div>
            </div>
            {!readOnly && <div className="wrap">
              {!thread.archivedAt && <button type="button" onClick={() => setEditThread({ title: thread.title, summary: thread.summary })}>编辑</button>}
              <button type="button" className="quiet" onClick={() => toggleThreadDeleted(thread, !thread.archivedAt)}>
                {thread.archivedAt ? '恢复' : '删除'}
              </button>
              {thread.archivedAt && (
                <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'thread', id: thread.id, title: thread.title })}>
                  彻底删除
                </button>
              )}
            </div>}
          </div>

          {editThread && !readOnly && <div className="v03-card-alt">
            <label>名称<input maxLength={120} value={editThread.title} onChange={e => setEditThread({ ...editThread, title: e.target.value })} /></label>
            <label>简介<textarea rows={2} maxLength={10000} value={editThread.summary} onChange={e => setEditThread({ ...editThread, summary: e.target.value })} /></label>
            <div className="wrap">
              <button type="button" className="primary" disabled={!editThread.title.trim()} onClick={saveThreadMeta}>保存</button>
              <button type="button" onClick={() => setEditThread(undefined)}>取消</button>
            </div>
          </div>}

          <div className="wrap between">
            <div className="v03-tabs" role="group" aria-label="排序轨道">
              <button type="button" aria-pressed={order === 'narrative'} onClick={() => setOrder('narrative')}>按叙事顺序</button>
              <button type="button" aria-pressed={order === 'world'} onClick={() => setOrder('world')}>按世界时间</button>
            </div>
            <div className="wrap">
              <select aria-label="按世界线筛选节点" value={branchFilter} onChange={e => setBranchFilter(e.target.value)} style={{ margin: 0, width: 'auto' }}>
                <option value="">全部世界线</option>
                {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
              </select>
              {!readOnly && !thread.archivedAt && <button type="button" className="primary" onClick={() => openNodeForm()}>＋ 添加节点</button>}
            </div>
          </div>

          {nodeOpen && !readOnly && <div className="v03-card-alt">
            <h4>{nodeForm.id ? '编辑创作节点' : '添加创作节点'}</h4>
            <div className="pair">
              <label>节点标题<input maxLength={120} placeholder="例如：发现旧信、真相揭晓" value={nodeForm.title} onChange={e => setNodeForm({ ...nodeForm, title: e.target.value })} /></label>
              <div className="pair">
                <label>阶段
                  <select value={nodeForm.phase} onChange={e => setNodeForm({ ...nodeForm, phase: e.target.value as StoryNodePhase })}>
                    {phases.map(p => <option key={p} value={p}>{nodePhaseLabels[p]}</option>)}
                  </select>
                </label>
                <label>叙事序号<input type="number" min={0} max={1000000} value={nodeForm.narrativeOrder} onChange={e => setNodeForm({ ...nodeForm, narrativeOrder: e.target.value })} /></label>
              </div>
            </div>
            <label>节点说明<textarea rows={2} maxLength={10000} value={nodeForm.note} onChange={e => setNodeForm({ ...nodeForm, note: e.target.value })} /></label>
            {(() => {
              const lockedBranch = scenesFlat.find(s => s.scene.id === nodeForm.sceneId)?.scene.branchId ?? null
              return <div className="pair">
                <label>所属世界线{lockedBranch ? '（随所选场景）' : ''}
                  <select value={lockedBranch ?? nodeForm.branchId} disabled={!!lockedBranch} onChange={e => setNodeForm({ ...nodeForm, branchId: e.target.value, eventId: '' })}>
                    <option value="">不限定世界线</option>
                    {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
                  </select>
                </label>
                <label>关联事件（可选）
                  <select value={nodeForm.eventId} onChange={e => {
                    const evId = e.target.value
                    setNodeForm(prev => ({ ...prev, eventId: evId, branchId: evId && !prev.branchId ? (activeBranchId || overview.project.mainBranchId) : prev.branchId }))
                  }}>
                    <option value="">不关联事件</option>
                    {(nodeEvents.value ?? []).map(ev => <option key={ev.id} value={ev.id}>{ev.title}</option>)}
                  </select>
                </label>
              </div>
            })()}
            {!!scenesFlat.length && <label>关联小说场景（可选）
              <select value={nodeForm.sceneId} onChange={e => {
                const scId = e.target.value
                const found = scenesFlat.find(s => s.scene.id === scId)?.scene
                setNodeForm(prev => {
                  const nextBranch = found?.branchId ?? prev.branchId
                  return {
                    ...prev,
                    sceneId: scId,
                    branchId: nextBranch,
                    eventId: nextBranch !== prev.branchId ? '' : prev.eventId,
                  }
                })
              }}>
                <option value="">不关联场景</option>
                {scenesFlat.map(s => <option key={s.scene.id} value={s.scene.id}>{s.volume.title} / {s.chapter.title} / {s.scene.title}</option>)}
              </select>
            </label>}
            <label className="wrap">
              <input type="checkbox" checked={nodeForm.hasWorldTick} onChange={e => {
                const checked = e.target.checked
                setNodeForm(prev => ({ ...prev, hasWorldTick: checked, branchId: checked && !prev.branchId ? (activeBranchId || overview.project.mainBranchId) : prev.branchId }))
              }} /> 指定发生的世界时间
            </label>
            {nodeForm.hasWorldTick && <CalendarDateInput
              calendar={calendar} pro={pro} compact label="节点世界时间"
              tick={nodeForm.worldTick} precision={nodeForm.worldPrec}
              onChange={v => setNodeForm(prev => ({ ...prev, worldTick: v.tick, worldPrec: v.precision, worldErr: v.error }))}
            />}
            <div className="wrap">
              <button type="button" className="primary" disabled={!nodeForm.title.trim()} onClick={saveNode}>保存节点</button>
              <button type="button" onClick={() => setNodeOpen(false)}>取消</button>
            </div>
          </div>}

          <RemoteStatus error={detailRemote.error} ready={!!detailRemote.value} retry={detailRemote.refresh} />
          {thread.nodes.length ? <ol className="thread-track" aria-label={order === 'narrative' ? '按叙事顺序排列的节点' : '按世界时间排列的节点'}>
            {thread.nodes.map(node => {
              const sc = sceneMeta(node.sceneId)
              return <li key={node.id} className={'thread-node-card' + (node.archivedAt ? ' deleted' : '')} data-phase={node.phase}>
                <div className="wrap between">
                  <div className="wrap">
                    <span className="thread-order-badge">叙事 #{node.narrativeOrder}</span>
                    <b>{node.title}</b>
                    <span className={'v03-pill ' + phasePillClass[node.phase]}>{nodePhaseLabels[node.phase]}</span>
                    {node.archivedAt && <span className="v03-pill crimson">已删除</span>}
                  </div>
                  {!readOnly && !thread.archivedAt && <div className="wrap">
                    {!node.archivedAt && <button type="button" className="quiet" onClick={() => openNodeForm(node)}>编辑</button>}
                    <button type="button" className="quiet" onClick={() => toggleNodeDeleted(node, !node.archivedAt)}>
                      {node.archivedAt ? '恢复' : '删除'}
                    </button>
                    {node.archivedAt && (
                      <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'node', id: node.id, title: node.title })}>
                        彻底删除
                      </button>
                    )}
                  </div>}
                </div>
                {node.note && <p style={{ margin: 0 }}>{node.note}</p>}
                <div className="wrap" style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                  <span>世界时间：{node.worldTick !== null ? timeText(calendar, node.worldTick, calendar.levels.length - 1) : '未指定'}</span>
                  {node.branchId && <span>世界线：{branchName(node.branchId)}</span>}
                  {sc && thread.novelId && <button type="button" className="quiet link-item" onClick={() => onOpenNovelScene(thread.novelId!, sc.scene.id)}>
                    场景：{sc.chapter.title} · {sc.scene.title}
                  </button>}
                  {node.eventId && <button type="button" className="quiet link-item" onClick={() => onOpenEvent(node.eventId!, node.branchId)}>
                    打开关联事件
                  </button>}
                </div>
              </li>
            })}
          </ol> : <p>这条创作线还没有节点。</p>}
        </>}
      </section>
    </div>
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
    <SingleTrashPurgeDialog
      root={root}
      target={purgeTarget}
      pro={pro}
      onClose={() => setPurgeTarget(undefined)}
      onOpenWorldTrash={onOpenWorldTrash}
      onPurged={(_res, purgedIds) => {
        if (purgedIds.has(selectedThreadId)) setSelectedThreadId('')
        setRefreshKey(k => k + 1)
      }}
    />
  </section>
}
