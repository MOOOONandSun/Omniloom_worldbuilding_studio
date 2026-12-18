import { useMemo, useState } from 'react'
import type { KnowledgeGraph, RevisionInfo } from '../../shared/history'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RecordLine, RemoteStatus, timeText, useRemote } from '../history/common'
import type {
  BranchCompareResult, HistoricalSnapshot, Realm, SnapshotDetail, Universe, WorldlineBranch,
} from './types'
import './v03.css'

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

  const universes = useRemote<Universe[]>(root + '/v03/universes', refreshKey)
  const realms = useRemote<Realm[]>(root + '/v03/realms', refreshKey)
  const snapshots = useRemote<HistoricalSnapshot[]>(root + '/v03/snapshots', refreshKey)
  const revisions = useRemote<RevisionInfo[]>(root + '/revisions', refreshKey)
  const graph = useRemote<KnowledgeGraph>(root + '/graph?tick=0', refreshKey)

  const typeNames = useMemo(() => new Map((graph.value?.types ?? []).map(t => [t.id, t.name])), [graph.value])
  const branchName = (id: string | null) => branches.find(b => b.id === id)?.name ?? '未知世界线'
  const universeName = (id: string | null) => universes.value?.find(u => u.id === id)?.name
  const realmName = (id: string | null) => realms.value?.find(r => r.id === id)?.name

  // Fork form
  const [forkName, setForkName] = useState('')
  const [forkParentId, setForkParentId] = useState(activeBranchId || overview.project.mainBranchId)
  const [forkDate, setForkDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [forkBasisRev, setForkBasisRev] = useState('')
  const [forkUniverseId, setForkUniverseId] = useState('')
  const [forkRealmId, setForkRealmId] = useState('')
  const [lastFork, setLastFork] = useState<WorldlineBranch>()

  // Universe & Realm forms
  const [newUniName, setNewUniName] = useState('')
  const [newUniSummary, setNewUniSummary] = useState('')
  const [editUni, setEditUni] = useState<{ id: string; version: number; name: string; summary: string }>()
  const [selectedUniId, setSelectedUniId] = useState('')
  const [newRealmName, setNewRealmName] = useState('')
  const [newRealmSummary, setNewRealmSummary] = useState('')

  // Snapshot form & detail
  const [snapName, setSnapName] = useState('')
  const [snapSummary, setSnapSummary] = useState('')
  const [snapBranchId, setSnapBranchId] = useState(activeBranchId || overview.project.mainBranchId)
  const [snapDate, setSnapDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [snapRev, setSnapRev] = useState('')
  const [openSnapId, setOpenSnapId] = useState('')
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

  function createBranch() {
    if (readOnly || !forkName.trim() || forkDate.tick === null || forkDate.error) return
    run(async () => {
      const payload: Record<string, unknown> = {
        name: forkName.trim(),
        parentId: forkParentId || overview.project.mainBranchId,
        forkTick: forkDate.tick,
      }
      if (forkBasisRev) payload.basisRevision = Number(forkBasisRev)
      if (forkUniverseId) payload.universeId = forkUniverseId
      if (forkRealmId) payload.realmId = forkRealmId
      const created = await request<WorldlineBranch>(root + '/v03/branches', 'POST', payload)
      setForkName('')
      setLastFork(created)
      await onBranchesChanged()
      onSelectBranch(created.id)
      setToBranch(created.id)
    }, '已分叉并切换到新世界线')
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

  function createSnapshot() {
    if (readOnly || !snapName.trim() || snapDate.tick === null || snapDate.error) return
    run(async () => {
      const payload: Record<string, unknown> = {
        name: snapName.trim(),
        summary: snapSummary.trim(),
        branchId: snapBranchId || activeBranchId,
        tick: snapDate.tick,
      }
      if (snapRev) payload.revision = Number(snapRev)
      const created = await request<HistoricalSnapshot>(root + '/v03/snapshots', 'POST', payload)
      setSnapName(''); setSnapSummary(''); setOpenSnapId(created.id)
      setRefreshKey(k => k + 1)
    }, '历史快照已创建')
  }

  function runCompare() {
    if (fromDate.tick === null || toDate.tick === null || fromDate.error || toDate.error) return
    run(async () => {
      const from: Record<string, unknown> = { branchId: fromBranch || overview.project.mainBranchId, tick: fromDate.tick }
      const to: Record<string, unknown> = { branchId: toBranch || overview.project.mainBranchId, tick: toDate.tick }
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
        <h2>全部世界线</h2>
        <ul className="v03-list">
          {branches.map(b => {
            const isActive = b.id === activeBranchId
            const uni = universeName(b.universeId)
            const rlm = realmName(b.realmId)
            return <li key={b.id} className={'branch-card' + (b.isMain ? ' main' : '') + (isActive ? ' active' : '')}>
              <div className="wrap between">
                <div className="wrap">
                  <b>{b.name}</b>
                  {b.isMain && <span className="v03-pill accent">主线</span>}
                  {isActive && <span className="v03-pill gold">当前查看</span>}
                </div>
                {!isActive && <button type="button" className="primary" onClick={() => onSelectBranch(b.id)}>切换到此线</button>}
              </div>
              <small>
                {b.parentId
                  ? `分叉自「${branchName(b.parentId)}」 · 分叉时刻 ${b.forkTick !== null ? timeText(calendar, b.forkTick, calendar.levels.length - 1) : '未知'} · 基线修订 ${b.basisRevision ?? 0}`
                  : '世界观初始主线'}
                {pro && ` · 创建于修订 ${b.createdRevision}`}
              </small>
              {(uni || rlm) && <small>空间归属：{uni ?? '未指定宇宙'}{rlm ? ' / ' + rlm : ''}</small>}
            </li>
          })}
        </ul>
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
            <select value={forkParentId} onChange={e => setForkParentId(e.target.value)}>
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
              {!readOnly && <button type="button" className="quiet" onClick={() => setEditUni({ id: u.id, version: u.version, name: u.name, summary: u.summary })}>编辑</button>}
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
              <b>{r.name}</b>
              {r.summary && <small>{r.summary}</small>}
            </li>)}
          </ul> : <p>当前宇宙下暂无内部世界。</p>}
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
              <button type="button" onClick={() => setOpenSnapId(openSnapId === s.id ? '' : s.id)}>
                {openSnapId === s.id ? '收起内容' : '查看快照'}
              </button>
            </div>
            <small>{branchName(s.branchId)} · {timeText(calendar, s.tick, calendar.levels.length - 1)} · 修订 {s.revision}</small>
            {s.summary && <small>{s.summary}</small>}
          </li>)}
        </ul> : <p>暂无历史快照。</p>)}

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
            <select value={snapBranchId} onChange={e => setSnapBranchId(e.target.value)}>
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
            <select value={fromBranch} onChange={e => setFromBranch(e.target.value)}>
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
            <select value={toBranch} onChange={e => setToBranch(e.target.value)}>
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
  </section>
}
