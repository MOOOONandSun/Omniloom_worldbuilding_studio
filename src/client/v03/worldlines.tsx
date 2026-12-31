import { useMemo, useState } from 'react'
import type { KnowledgeGraph, RevisionInfo } from '../../shared/history'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { request, RequestError } from '../api'
import { playCue } from '../feedback'
import { ConfirmDialog } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RecordLine, RemoteStatus, timeText, useRemote } from '../history/common'
import type {
  BranchCompareResult, HistoricalSnapshot, Realm, SnapshotDetail, Universe, WorldlineBranch,
} from './types'
import { formatErrorWithCounts } from '../v11/types'
import './v03.css'
import '../v11/v11.css'

type Tab = 'branches' | 'spaces' | 'snapshots' | 'compare'

export function WorldlinesView({
  root, overview, calendar, pro, readOnly, branches, activeBranchId, onSelectBranch, onBranchesChanged, onOpenEntity, run,
}: {
  root: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  branches: WorldlineBranch[]
  activeBranchId: string
  onSelectBranch: (id: string) => void
  onBranchesChanged: () => Promise<void>
  onOpenEntity: (id: string) => void
  run: Run
}) {
  const [tab, setTab] = useState<Tab>('branches')
  const [refreshKey, setRefreshKey] = useState(0)
  const [showTrashBranches, setShowTrashBranches] = useState(false)
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  const allBranchesRemote = useRemote<WorldlineBranch[]>(root + '/v03/branches?includeDeleted=1', refreshKey)
  const universes = useRemote<Universe[]>(root + '/v03/universes', refreshKey)
  const realms = useRemote<Realm[]>(root + '/v03/realms', refreshKey)
  const snapshots = useRemote<HistoricalSnapshot[]>(root + '/v03/snapshots', refreshKey)
  const revisions = useRemote<RevisionInfo[]>(root + '/revisions', refreshKey)
  const graph = useRemote<KnowledgeGraph>(root + '/graph?tick=0', refreshKey)

  const allBranches = allBranchesRemote.value ?? branches
  const activeBranches = useMemo(() => allBranches.filter(b => !b.archivedAt), [allBranches])
  const visibleBranches = showTrashBranches ? allBranches : activeBranches

  const typeNames = useMemo(() => new Map((graph.value?.types ?? []).map(t => [t.id, t.name])), [graph.value])
  const branchName = (id: string | null) => {
    const found = allBranches.find(b => b.id === id)
    if (!found) return '未知世界线'
    return found.archivedAt ? `${found.name}（已删除）` : found.name
  }
  const universeName = (id: string | null) => universes.value?.find(u => u.id === id)?.name
  const realmName = (id: string | null) => realms.value?.find(r => r.id === id)?.name

  // Fork & Branch edit forms
  const [forkName, setForkName] = useState('')
  const [forkParentId, setForkParentId] = useState(activeBranchId || overview.project.mainBranchId)
  const [forkDate, setForkDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [forkBasisRev, setForkBasisRev] = useState('')
  const [forkUniverseId, setForkUniverseId] = useState('')
  const [forkRealmId, setForkRealmId] = useState('')
  const [lastFork, setLastFork] = useState<WorldlineBranch>()
  const [editBranch, setEditBranch] = useState<{
    id: string; isMain: boolean; version: number; name: string; universeId: string; realmId: string
  }>()

  // Universe & Realm forms
  const [newUniName, setNewUniName] = useState('')
  const [newUniSummary, setNewUniSummary] = useState('')
  const [editUni, setEditUni] = useState<{ id: string; version: number; name: string; summary: string }>()
  const [selectedUniId, setSelectedUniId] = useState('')
  const [newRealmName, setNewRealmName] = useState('')
  const [newRealmSummary, setNewRealmSummary] = useState('')
  const [editRealm, setEditRealm] = useState<{ id: string; version: number; name: string; summary: string }>()

  // Snapshot form & detail
  const [snapName, setSnapName] = useState('')
  const [snapSummary, setSnapSummary] = useState('')
  const [snapBranchId, setSnapBranchId] = useState(activeBranchId || overview.project.mainBranchId)
  const [snapDate, setSnapDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [snapRev, setSnapRev] = useState('')
  const [openSnapId, setOpenSnapId] = useState('')
  const [editSnap, setEditSnap] = useState<{ id: string; version: number; name: string; summary: string }>()
  const snapDetail = useRemote<SnapshotDetail>(openSnapId ? root + '/v03/snapshots/' + openSnapId : '', refreshKey)

  // Compare form
  const [fromBranch, setFromBranch] = useState(overview.project.mainBranchId)
  const [toBranch, setToBranch] = useState(() => branches.find(b => !b.isMain)?.id ?? overview.project.mainBranchId)
  const [fromDate, setFromDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [toDate, setToDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [fromRev, setFromRev] = useState('')
  const [toRev, setToRev] = useState('')
  const [comparison, setComparison] = useState<BranchCompareResult>()

  const effectiveUniId = selectedUniId || universes.value?.[0]?.id || ''
  const filteredRealms = (realms.value ?? []).filter(r => !effectiveUniId || r.universeId === effectiveUniId)
  const forkRealms = (realms.value ?? []).filter(r => r.universeId === forkUniverseId)
  const activeBranchIds = useMemo(() => new Set(branches.map(b => b.id)), [branches])
  const effectiveForkParentId = activeBranchIds.has(forkParentId) ? forkParentId : overview.project.mainBranchId
  const effectiveSnapBranchId = activeBranchIds.has(snapBranchId) ? snapBranchId : (activeBranchIds.has(activeBranchId) ? activeBranchId : overview.project.mainBranchId)
  const effectiveFromBranch = activeBranchIds.has(fromBranch) ? fromBranch : overview.project.mainBranchId
  const effectiveToBranch = activeBranchIds.has(toBranch) ? toBranch : (branches.find(b => !b.isMain)?.id ?? overview.project.mainBranchId)

  function createBranch() {
    if (readOnly || !forkName.trim() || forkDate.tick === null || forkDate.error) return
    run(async () => {
      const payload: Record<string, unknown> = {
        name: forkName.trim(),
        parentId: effectiveForkParentId,
        forkTick: forkDate.tick,
      }
      if (forkBasisRev) payload.basisRevision = Number(forkBasisRev)
      if (forkUniverseId) payload.universeId = forkUniverseId
      if (forkRealmId) payload.realmId = forkRealmId
      const created = await request<WorldlineBranch>(root + '/v03/branches', 'POST', payload)
      playCue('link')
      setForkName('')
      setLastFork(created)
      await onBranchesChanged()
      setRefreshKey(k => k + 1)
      onSelectBranch(created.id)
      setToBranch(created.id)
    }, '已分叉并切换到新世界线')
  }

  function saveBranchEdit() {
    if (readOnly || !editBranch || !editBranch.name.trim()) return
    run(async () => {
      const payload: Record<string, unknown> = {
        name: editBranch.name.trim(),
        expectedVersion: editBranch.version,
      }
      if (!editBranch.isMain) {
        payload.universeId = editBranch.universeId || null
        payload.realmId = editBranch.universeId ? (editBranch.realmId || null) : null
      }
      await request<WorldlineBranch>(root + '/v03/branches/' + editBranch.id, 'PATCH', payload)
      setEditBranch(undefined)
      await onBranchesChanged()
      setRefreshKey(k => k + 1)
    }, '世界线设置已保存')
  }

  function toggleBranchArchived(target: WorldlineBranch, archived: boolean) {
    if (readOnly || target.isMain) return
    const execute = () => run(async () => {
      await request<WorldlineBranch>(root + '/v03/branches/' + target.id + '/archive', 'PATCH', {
        archived,
        expectedVersion: target.version,
      })
      if (editBranch?.id === target.id) setEditBranch(undefined)
      await onBranchesChanged()
      setRefreshKey(k => k + 1)
      if (archived && target.id === activeBranchId) {
        onSelectBranch(overview.project.mainBranchId)
      }
    }, archived ? '世界线已移入回收站，历史记录仍完整保留' : '世界线已恢复')

    if (archived) {
      setConfirmReq({
        title: '将世界线移入回收站',
        message: `将分支世界线「${target.name}」移入回收站？已有历史修订、事实和快照仍完整保留，随时可以恢复。若有在用子分支须先删除子分支。`,
        confirmLabel: '确认移入回收站',
        cancelLabel: '取消',
        onConfirm: execute,
      })
    } else {
      execute()
    }
  }

  function createUniverse() {
    if (readOnly || !newUniName.trim()) return
    run(async () => {
      const created = await request<Universe>(root + '/v03/universes', 'POST', {
        name: newUniName.trim(),
        summary: newUniSummary.trim(),
      })
      setNewUniName(''); setNewUniSummary(''); setSelectedUniId(created.id)
      setRefreshKey(k => k + 1)
    }, '宇宙已创建')
  }

  function saveUniverse() {
    if (readOnly || !editUni || !editUni.name.trim()) return
    run(async () => {
      await request<Universe>(root + '/v03/universes/' + editUni.id, 'PATCH', {
        name: editUni.name.trim(),
        summary: editUni.summary.trim(),
        expectedVersion: editUni.version,
      })
      setEditUni(undefined)
      setRefreshKey(k => k + 1)
    }, '宇宙信息已保存')
  }

  function confirmDeleteUniverse(u: Universe) {
    if (readOnly) return
    setConfirmReq({
      title: '删除宇宙',
      message: `确定永久删除宇宙「${u.name}」？仅当该宇宙下无内部世界且无关联世界线（含回收站分支）时才会成功。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        try {
          const q = new URLSearchParams({ expectedVersion: String(u.version) })
          await request(root + '/v03/universes/' + u.id + '?' + q, 'DELETE')
          if (editUni?.id === u.id) setEditUni(undefined)
          if (selectedUniId === u.id) setSelectedUniId('')
          setRefreshKey(k => k + 1)
        } catch (err) {
          if (err instanceof RequestError && err.code === 'AUTH_REQUIRED') throw err
          throw new Error(formatErrorWithCounts(err, pro, '删除宇宙失败，请核对关联项。'))
        }
      }, '宇宙已删除'),
    })
  }

  function createRealm() {
    if (readOnly || !effectiveUniId || !newRealmName.trim()) return
    run(async () => {
      await request<Realm>(root + '/v03/realms', 'POST', {
        universeId: effectiveUniId,
        name: newRealmName.trim(),
        summary: newRealmSummary.trim(),
      })
      setNewRealmName(''); setNewRealmSummary('')
      setRefreshKey(k => k + 1)
    }, '内部世界已创建')
  }

  function saveRealm() {
    if (readOnly || !editRealm || !editRealm.name.trim()) return
    run(async () => {
      await request<Realm>(root + '/v03/realms/' + editRealm.id, 'PATCH', {
        name: editRealm.name.trim(),
        summary: editRealm.summary.trim(),
        expectedVersion: editRealm.version,
      })
      setEditRealm(undefined)
      setRefreshKey(k => k + 1)
    }, '内部世界已保存')
  }

  function confirmDeleteRealm(r: Realm) {
    if (readOnly) return
    setConfirmReq({
      title: '删除内部世界',
      message: `确定永久删除内部世界「${r.name}」？仅当无关联世界线（含回收站分支）时才会成功。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        try {
          const q = new URLSearchParams({ expectedVersion: String(r.version) })
          await request(root + '/v03/realms/' + r.id + '?' + q, 'DELETE')
          if (editRealm?.id === r.id) setEditRealm(undefined)
          setRefreshKey(k => k + 1)
        } catch (err) {
          if (err instanceof RequestError && err.code === 'AUTH_REQUIRED') throw err
          throw new Error(formatErrorWithCounts(err, pro, '删除内部世界失败，请核对关联项。'))
        }
      }, '内部世界已删除'),
    })
  }

  function createSnapshot() {
    if (readOnly || !snapName.trim() || snapDate.tick === null || snapDate.error) return
    run(async () => {
      const payload: Record<string, unknown> = {
        name: snapName.trim(),
        summary: snapSummary.trim(),
        branchId: effectiveSnapBranchId,
        tick: snapDate.tick,
      }
      if (snapRev) payload.revision = Number(snapRev)
      const created = await request<HistoricalSnapshot>(root + '/v03/snapshots', 'POST', payload)
      setSnapName(''); setSnapSummary(''); setOpenSnapId(created.id)
      setRefreshKey(k => k + 1)
    }, '历史快照已创建')
  }

  function saveSnapshotEdit() {
    if (readOnly || !editSnap || !editSnap.name.trim()) return
    run(async () => {
      await request<HistoricalSnapshot>(root + '/v03/snapshots/' + editSnap.id, 'PATCH', {
        name: editSnap.name.trim(),
        summary: editSnap.summary.trim(),
        expectedVersion: editSnap.version,
      })
      setEditSnap(undefined)
      setRefreshKey(k => k + 1)
    }, '历史快照说明已更新')
  }

  function confirmDeleteSnapshot(s: HistoricalSnapshot) {
    if (readOnly) return
    setConfirmReq({
      title: '删除历史快照',
      message: `确定永久删除历史快照「${s.name}」？只移除快照书签本身，不会修改任何世界线与历史修订。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        const q = new URLSearchParams({ expectedVersion: String(s.version) })
        await request(root + '/v03/snapshots/' + s.id + '?' + q, 'DELETE')
        if (openSnapId === s.id) setOpenSnapId('')
        if (editSnap?.id === s.id) setEditSnap(undefined)
        setRefreshKey(k => k + 1)
      }, '历史快照已删除'),
    })
  }

  function runCompare() {
    if (fromDate.tick === null || toDate.tick === null || fromDate.error || toDate.error) return
    run(async () => {
      const from: Record<string, unknown> = { branchId: effectiveFromBranch, tick: fromDate.tick }
      const to: Record<string, unknown> = { branchId: effectiveToBranch, tick: toDate.tick }
      if (fromRev) from.revision = Number(fromRev)
      if (toRev) to.revision = Number(toRev)
      const res = await request<BranchCompareResult>(root + '/v03/branches/compare', 'POST', { from, to })
      setComparison(res)
    })
  }

  return <section className="v03-shell" aria-label="世界线、宇宙与快照">
    <div className="v03-tabs" role="tablist" aria-label="世界线功能分区">
      <button type="button" role="tab" aria-selected={tab === 'branches'} onClick={() => setTab('branches')}>
        世界线（{branches.length}）
      </button>
      <button type="button" role="tab" aria-selected={tab === 'spaces'} onClick={() => setTab('spaces')}>
        宇宙与内部世界
      </button>
      <button type="button" role="tab" aria-selected={tab === 'snapshots'} onClick={() => setTab('snapshots')}>
        历史快照（{snapshots.value?.length ?? 0}）
      </button>
      <button type="button" role="tab" aria-selected={tab === 'compare'} onClick={() => setTab('compare')}>
        两线对比
      </button>
    </div>

    {tab === 'branches' && <div className="v03-two-col">
      <section className="v03-card" aria-label="世界线列表">
        <div className="wrap between">
          <h2 style={{ margin: 0 }}>全部世界线</h2>
          <button type="button" aria-pressed={showTrashBranches} onClick={() => setShowTrashBranches(v => !v)}>
            {showTrashBranches ? '隐藏回收站世界线' : '查看回收站世界线'}
          </button>
        </div>
        <ul className="v03-list">
          {visibleBranches.map(b => {
            const isActive = b.id === activeBranchId
            const uni = universeName(b.universeId)
            const rlm = realmName(b.realmId)
            const isArchived = !!b.archivedAt
            return <li key={b.id} className={'branch-card' + (b.isMain ? ' main' : '') + (isActive ? ' active' : '') + (isArchived ? ' deleted' : '')}>
              <div className="wrap between">
                <div className="wrap">
                  <b>{b.name}</b>
                  {b.isMain && <span className="v03-pill accent">主线</span>}
                  {isActive && <span className="v03-pill gold">当前查看</span>}
                  {isArchived && <span className="v03-pill crimson">已删除</span>}
                </div>
                <div className="wrap">
                  {!isActive && !isArchived && <button type="button" className="primary" onClick={() => onSelectBranch(b.id)}>切换到此线</button>}
                  {!readOnly && !isArchived && (
                    <button type="button" className="quiet" onClick={() => setEditBranch({
                      id: b.id,
                      isMain: b.isMain,
                      version: b.version,
                      name: b.name,
                      universeId: b.universeId ?? '',
                      realmId: b.realmId ?? '',
                    })}>编辑</button>
                  )}
                  {!readOnly && !b.isMain && (
                    <button type="button" className={isArchived ? 'primary' : 'quiet'} onClick={() => toggleBranchArchived(b, !isArchived)}>
                      {isArchived ? '恢复世界线' : '移入回收站'}
                    </button>
                  )}
                </div>
              </div>
              <small>
                {b.parentId
                  ? `分叉自「${branchName(b.parentId)}」 · 分叉时刻 ${b.forkTick !== null ? timeText(calendar, b.forkTick, calendar.levels.length - 1) : '未知'} · 基线修订 ${b.basisRevision ?? 0}`
                  : '世界观初始主线'}
                {pro && ` · 创建于修订 ${b.createdRevision} · v${b.version}`}
              </small>
              {(uni || rlm) && <small>空间归属：{uni ?? '未指定宇宙'}{rlm ? ' / ' + rlm : ''}</small>}
            </li>
          })}
        </ul>
        {editBranch && !readOnly && (() => {
          const editRealms = (realms.value ?? []).filter(r => r.universeId === editBranch.universeId)
          return <div className="v03-card-alt" aria-label="编辑世界线">
            <h3>{editBranch.isMain ? '重命名主线' : '编辑世界线名称与空间归属'}</h3>
            <label>世界线名称
              <input maxLength={120} value={editBranch.name} onChange={e => setEditBranch({ ...editBranch, name: e.target.value })} />
            </label>
            {!editBranch.isMain && !!universes.value?.length && <div className="pair">
              <label>所属宇宙
                <select value={editBranch.universeId} onChange={e => setEditBranch({ ...editBranch, universeId: e.target.value, realmId: '' })}>
                  <option value="">不指定宇宙（解除归属）</option>
                  {universes.value.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </label>
              <label>所属内部世界
                <select value={editBranch.realmId} disabled={!editBranch.universeId} onChange={e => setEditBranch({ ...editBranch, realmId: e.target.value })}>
                  <option value="">不指定内部世界</option>
                  {editRealms.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
              </label>
            </div>}
            <div className="wrap">
              <button type="button" className="primary" disabled={!editBranch.name.trim()} onClick={saveBranchEdit}>保存</button>
              <button type="button" onClick={() => setEditBranch(undefined)}>取消</button>
            </div>
          </div>
        })()}
        {lastFork?.inherited && <p role="status" className="v03-pill accent">
          已分叉「{lastFork.name}」，继承 {lastFork.inherited.facts} 条事实与 {lastFork.inherited.relations} 条关系
        </p>}
      </section>

      <section className="v03-card" aria-label="分叉新世界线">
        <h2>分叉新世界线</h2>
        <fieldset disabled={readOnly}>
          <label>新世界线名称
            <input maxLength={120} placeholder="例如：未继位线、和平路线" value={forkName} onChange={e => setForkName(e.target.value)} />
          </label>
          <label>父世界线
            <select value={effectiveForkParentId} onChange={e => setForkParentId(e.target.value)}>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
            </select>
          </label>
          <CalendarDateInput
            calendar={calendar}
            pro={pro}
            label="分叉世界时间"
            tick={forkDate.tick}
            precision={forkDate.precision}
            onChange={setForkDate}
          />
          {pro && <label>基线创作修订（默认最新）
            <select value={forkBasisRev} onChange={e => setForkBasisRev(e.target.value)}>
              <option value="">使用最新修订</option>
              {(revisions.value ?? []).map(r => <option key={r.revision} value={r.revision}>修订 {r.revision} · {r.reason}</option>)}
            </select>
          </label>}
          {!!universes.value?.length && <div className="pair">
            <label>所属宇宙（可选）
              <select value={forkUniverseId} onChange={e => { setForkUniverseId(e.target.value); setForkRealmId('') }}>
                <option value="">沿用父线或不指定</option>
                {universes.value.map(u => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </label>
            <label>所属内部世界（可选）
              <select value={forkRealmId} disabled={!forkUniverseId} onChange={e => setForkRealmId(e.target.value)}>
                <option value="">不指定</option>
                {forkRealms.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
          </div>}
          <button
            type="button"
            className="primary"
            disabled={!forkName.trim() || forkDate.tick === null || !!forkDate.error}
            onClick={createBranch}
          >创建世界线分支</button>
        </fieldset>
      </section>
    </div>}

    {tab === 'spaces' && <div className="v03-two-col">
      <section className="v03-card" aria-label="宇宙管理">
        <h2>宇宙</h2>
        <RemoteStatus error={universes.error} ready={!!universes.value} retry={universes.refresh} />
        {universes.value && (universes.value.length ? <ul className="v03-list">
          {universes.value.map(u => <li key={u.id} className={'v03-item' + (effectiveUniId === u.id ? ' selected' : '')}>
            <div className="wrap between">
              <button type="button" className="quiet" onClick={() => setSelectedUniId(u.id)}><b>{u.name}</b></button>
              {!readOnly && <div className="wrap">
                <button type="button" className="quiet" onClick={() => setEditUni({ id: u.id, version: u.version, name: u.name, summary: u.summary })}>编辑</button>
                <button type="button" className="v11-danger-btn" onClick={() => confirmDeleteUniverse(u)}>删除</button>
              </div>}
            </div>
            {u.summary && <small>{u.summary}</small>}
          </li>)}
        </ul> : <p>尚未创建宇宙。</p>)}
        {editUni && !readOnly && <div className="v03-card-alt">
          <h3>编辑宇宙</h3>
          <label>名称<input maxLength={120} value={editUni.name} onChange={e => setEditUni({ ...editUni, name: e.target.value })} /></label>
          <label>简介<textarea rows={2} maxLength={10000} value={editUni.summary} onChange={e => setEditUni({ ...editUni, summary: e.target.value })} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={!editUni.name.trim()} onClick={saveUniverse}>保存</button>
            <button type="button" onClick={() => setEditUni(undefined)}>取消</button>
          </div>
        </div>}
        {!readOnly && <div className="v03-card-alt">
          <h3>新建宇宙</h3>
          <label>宇宙名称<input maxLength={120} placeholder="例如：主宇宙、镜面宇宙" value={newUniName} onChange={e => setNewUniName(e.target.value)} /></label>
          <label>简介<textarea rows={2} maxLength={10000} value={newUniSummary} onChange={e => setNewUniSummary(e.target.value)} /></label>
          <button type="button" className="primary" disabled={!newUniName.trim()} onClick={createUniverse}>创建宇宙</button>
        </div>}
      </section>

      <section className="v03-card" aria-label="内部世界管理">
        <h2>内部世界{effectiveUniId ? ' · ' + (universeName(effectiveUniId) ?? '') : ''}</h2>
        <RemoteStatus error={realms.error} ready={!!realms.value} retry={realms.refresh} />
        {!effectiveUniId ? <p>先在左侧创建一个宇宙，再为其添加内部世界。</p> : <>
          {filteredRealms.length ? <ul className="v03-list">
            {filteredRealms.map(r => <li key={r.id} className="v03-item">
              <div className="wrap between">
                <b>{r.name}</b>
                {!readOnly && <div className="wrap">
                  <button type="button" className="quiet" onClick={() => setEditRealm({ id: r.id, version: r.version, name: r.name, summary: r.summary })}>编辑</button>
                  <button type="button" className="v11-danger-btn" onClick={() => confirmDeleteRealm(r)}>删除</button>
                </div>}
              </div>
              {r.summary && <small>{r.summary}</small>}
            </li>)}
          </ul> : <p>当前宇宙下暂无内部世界。</p>}
          {editRealm && !readOnly && <div className="v03-card-alt">
            <h3>编辑内部世界</h3>
            <label>名称<input maxLength={120} value={editRealm.name} onChange={e => setEditRealm({ ...editRealm, name: e.target.value })} /></label>
            <label>简介<textarea rows={2} maxLength={10000} value={editRealm.summary} onChange={e => setEditRealm({ ...editRealm, summary: e.target.value })} /></label>
            <div className="wrap">
              <button type="button" className="primary" disabled={!editRealm.name.trim()} onClick={saveRealm}>保存</button>
              <button type="button" onClick={() => setEditRealm(undefined)}>取消</button>
            </div>
          </div>}
          {!readOnly && <div className="v03-card-alt">
            <h3>在此宇宙新建内部世界</h3>
            <label>内部世界名称<input maxLength={120} placeholder="例如：现世、表世界、星界" value={newRealmName} onChange={e => setNewRealmName(e.target.value)} /></label>
            <label>简介<textarea rows={2} maxLength={10000} value={newRealmSummary} onChange={e => setNewRealmSummary(e.target.value)} /></label>
            <button type="button" className="primary" disabled={!newRealmName.trim()} onClick={createRealm}>创建内部世界</button>
          </div>}
        </>}
      </section>
    </div>}

    {tab === 'snapshots' && <div className="v03-two-col">
      <section className="v03-card" aria-label="历史快照列表">
        <h2>已保存的历史快照</h2>
        <RemoteStatus error={snapshots.error} ready={!!snapshots.value} retry={snapshots.refresh} />
        {snapshots.value && (snapshots.value.length ? <ul className="v03-list">
          {snapshots.value.map(s => <li key={s.id} className={'v03-item' + (openSnapId === s.id ? ' selected' : '')}>
            <div className="wrap between">
              <b>{s.name}</b>
              <div className="wrap">
                <button type="button" onClick={() => setOpenSnapId(openSnapId === s.id ? '' : s.id)}>
                  {openSnapId === s.id ? '收起内容' : '查看快照'}
                </button>
                {!readOnly && <button type="button" className="quiet" onClick={() => setEditSnap({ id: s.id, version: s.version, name: s.name, summary: s.summary })}>编辑</button>}
                {!readOnly && <button type="button" className="v11-danger-btn" onClick={() => confirmDeleteSnapshot(s)}>删除</button>}
              </div>
            </div>
            <small>{branchName(s.branchId)} · {timeText(calendar, s.tick, calendar.levels.length - 1)} · 修订 {s.revision}</small>
            {s.summary && <small>{s.summary}</small>}
          </li>)}
        </ul> : <p>暂无历史快照。</p>)}

        {editSnap && !readOnly && <div className="v03-card-alt" aria-label="编辑历史快照">
          <h3>编辑快照名称与备注（冻结时间坐标与修订保持不变）</h3>
          <label>快照名称<input maxLength={120} value={editSnap.name} onChange={e => setEditSnap({ ...editSnap, name: e.target.value })} /></label>
          <label>备注<textarea rows={2} maxLength={10000} value={editSnap.summary} onChange={e => setEditSnap({ ...editSnap, summary: e.target.value })} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={!editSnap.name.trim()} onClick={saveSnapshotEdit}>保存</button>
            <button type="button" onClick={() => setEditSnap(undefined)}>取消</button>
          </div>
        </div>}

        {openSnapId && <div className="v03-card-alt" aria-label="快照详情">
          <RemoteStatus error={snapDetail.error} ready={!!snapDetail.value} retry={snapDetail.refresh} />
          {snapDetail.value && <>
            <h3>{snapDetail.value.name} · 共 {snapDetail.value.statements.length} 条生效记录</h3>
            {snapDetail.value.statements.length ? <ul className="history-list">
              {snapDetail.value.statements.map(row => <li key={row.id}>
                <RecordLine row={row} overview={overview} calendar={calendar} typeNames={typeNames} open={onOpenEntity} />
              </li>)}
            </ul> : <p>该坐标下暂无生效的事实或关系。</p>}
          </>}
        </div>}
      </section>

      <section className="v03-card" aria-label="创建历史快照">
        <h2>凝固新历史快照</h2>
        <fieldset disabled={readOnly}>
          <label>快照名称<input maxLength={120} placeholder="例如：加冕前夜、战前状态" value={snapName} onChange={e => setSnapName(e.target.value)} /></label>
          <label>世界线
            <select value={effectiveSnapBranchId} onChange={e => setSnapBranchId(e.target.value)}>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
            </select>
          </label>
          <CalendarDateInput calendar={calendar} pro={pro} label="快照世界时间" tick={snapDate.tick} precision={snapDate.precision} onChange={setSnapDate} />
          {pro && <label>创作修订（默认最新）
            <select value={snapRev} onChange={e => setSnapRev(e.target.value)}>
              <option value="">使用最新修订</option>
              {(revisions.value ?? []).map(r => <option key={r.revision} value={r.revision}>修订 {r.revision} · {r.reason}</option>)}
            </select>
          </label>}
          <label>备注<textarea rows={2} maxLength={10000} value={snapSummary} onChange={e => setSnapSummary(e.target.value)} /></label>
          <button type="button" className="primary" disabled={!snapName.trim() || snapDate.tick === null || !!snapDate.error} onClick={createSnapshot}>保存历史快照</button>
        </fieldset>
      </section>
    </div>}

    {tab === 'compare' && <section className="v03-card" aria-label="世界线状态对比">
      <h2>两线状态对比</h2>
      <div className="v03-two-col">
        <div className="v03-card-alt">
          <h3>基准坐标 A</h3>
          <label>世界线
            <select value={effectiveFromBranch} onChange={e => setFromBranch(e.target.value)}>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
            </select>
          </label>
          <CalendarDateInput calendar={calendar} pro={pro} compact label="世界时间 A" tick={fromDate.tick} precision={fromDate.precision} onChange={setFromDate} />
          {pro && <label>修订 A（可选）
            <select value={fromRev} onChange={e => setFromRev(e.target.value)}>
              <option value="">最新修订</option>
              {(revisions.value ?? []).map(r => <option key={r.revision} value={r.revision}>修订 {r.revision}</option>)}
            </select>
          </label>}
        </div>
        <div className="v03-card-alt">
          <h3>对比坐标 B</h3>
          <label>世界线
            <select value={effectiveToBranch} onChange={e => setToBranch(e.target.value)}>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
            </select>
          </label>
          <CalendarDateInput calendar={calendar} pro={pro} compact label="世界时间 B" tick={toDate.tick} precision={toDate.precision} onChange={setToDate} />
          {pro && <label>修订 B（可选）
            <select value={toRev} onChange={e => setToRev(e.target.value)}>
              <option value="">最新修订</option>
              {(revisions.value ?? []).map(r => <option key={r.revision} value={r.revision}>修订 {r.revision}</option>)}
            </select>
          </label>}
        </div>
      </div>
      <div>
        <button
          type="button"
          className="primary"
          disabled={fromDate.tick === null || toDate.tick === null || !!fromDate.error || !!toDate.error}
          onClick={runCompare}
        >开始对比</button>
      </div>
      {comparison && <div className="diff-columns" aria-label="对比结果">
        <div className="diff-col removed">
          <h3>仅在 A 存在（相对移除 · {comparison.removed.length}）</h3>
          <small>{branchName(comparison.from.branchId)} · {timeText(calendar, comparison.from.tick, calendar.levels.length - 1)} · 修订 {comparison.from.revision}</small>
          {comparison.removed.length ? <ul className="history-list">
            {comparison.removed.map(row => <li key={row.id}><RecordLine row={row} overview={overview} calendar={calendar} typeNames={typeNames} open={onOpenEntity} /></li>)}
          </ul> : <p>无差异。</p>}
        </div>
        <div className="diff-col added">
          <h3>仅在 B 存在（相对新增 · {comparison.added.length}）</h3>
          <small>{branchName(comparison.to.branchId)} · {timeText(calendar, comparison.to.tick, calendar.levels.length - 1)} · 修订 {comparison.to.revision}</small>
          {comparison.added.length ? <ul className="history-list">
            {comparison.added.map(row => <li key={row.id}><RecordLine row={row} overview={overview} calendar={calendar} typeNames={typeNames} open={onOpenEntity} /></li>)}
          </ul> : <p>无差异。</p>}
        </div>
      </div>}
    </section>}
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </section>
}
