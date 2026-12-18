import { useState } from 'react'
import type { GraphEdge, KnowledgeGraph, RevisionInfo } from '../../shared/history'
import { distinguish } from '../guide'
import { HistoryTime, RemoteStatus, statusLabels, useRemote } from './common'
import type { HistoryProps } from './common'
import { Network } from './network'

type FamilyNode = { id: string; note?: string; children: FamilyNode[] }
function family(edges: GraphEdge[], root: string, reverse: boolean, depth: number) {
  const next = new Map<string, Set<string>>()
  for (const edge of edges) {
    if (edge.pending) continue
    const [a, b] = reverse ? [edge.targetId, edge.sourceId] : [edge.sourceId, edge.targetId]
    const links = next.get(a) ?? new Set<string>()
    links.add(b); next.set(a, links)
  }
  let budget = 100
  let limited = false
  function walk(id: string, remaining: number, path: ReadonlySet<string>): FamilyNode[] {
    const children: FamilyNode[] = []
    if (remaining === 0) { limited ||= next.has(id); return children }
    for (const child of next.get(id) ?? []) {
      if (budget-- <= 0) { limited = true; break }
      if (path.has(child)) children.push({ id: child, note: '此处回到上层，停止展开', children: [] })
      else children.push({ id: child, children: walk(child, remaining - 1, new Set([...path, child])) })
    }
    return children
  }
  const nodes = walk(root, depth, new Set([root]))
  return { nodes, limited }
}

export function GraphView(props: HistoryProps) {
  const { root, revisionsRoot, minRevision = 0, overview, calendar, selection, pro, onOpenEntity, onSelection } = props
  const [relationType, setRelationType] = useState('')
  const [pending, setPending] = useState(false)
  const [allStates, setAllStates] = useState(false)
  const [view, setView] = useState<'graph' | 'family'>('graph')
  const [focus, setFocus] = useState('')
  const [childFocus, selectChildFocus] = useState('')
  const [orientation, setOrientation] = useState('parent')
  const [depth, setDepth] = useState(3)
  const labels = (id: string) => distinguish(overview.entities, id)
  const types = useRemote<KnowledgeGraph>(root + '/graph?tick=' + selection.tick)
  const revisionsRaw = useRemote<RevisionInfo[]>((revisionsRoot ?? root) + '/revisions')
  const revisions = {
    ...revisionsRaw,
    value: revisionsRaw.value?.filter(item => item.revision >= minRevision),
  }
  const params = new URLSearchParams({ tick: String(selection.tick), pending: pending && view === 'graph' ? '1' : '0' })
  if (allStates && view === 'graph') params.set('statuses', 'canon,draft,noncanon,abandoned')
  if (selection.revision) params.set('revision', selection.revision)
  if (relationType) params.set('typeId', relationType)
  const graph = useRemote<KnowledgeGraph>(root + '/graph?' + params.toString())
  const byId = new Map((types.value?.types ?? graph.value?.types ?? []).map(type => [type.id, type]))
  const shown = (graph.value?.edges ?? []).filter(edge => view !== 'graph' || !focus || edge.sourceId === focus || edge.targetId === focus)
  const entities = overview.entities.filter(item => !item.archivedAt)
  const selected = (id: string) => <button type="button" className="quiet link-item" onClick={() => onOpenEntity(id)}>{labels(id)}</button>
  const label = (edge: GraphEdge) => byId.get(edge.typeId)?.name ?? '关系'
  const currentType = byId.get(relationType)
  const canBuild = Boolean(currentType && !currentType.symmetric && childFocus)
  const ancestors = canBuild ? family(shown, childFocus, orientation === 'parent', depth) : undefined
  const descendants = canBuild ? family(shown, childFocus, orientation !== 'parent', depth) : undefined

  function tree(level: FamilyNode[]) {
    return level.length ? <ul className="family-tree">{level.map(node => <li key={node.id}>
      <div className="family-card">
        {selected(node.id)}
        {node.note && <small>（{node.note}）</small>}
      </div>
      {tree(node.children)}
    </li>)}</ul> : null
  }

  return <section className="history-panel" aria-label="知识图谱">
    <div className="wrap" role="group" aria-label="图谱视图">
      <button type="button" aria-pressed={view === 'graph'} onClick={() => setView('graph')}>关系图</button>
      <button type="button" aria-pressed={view === 'family'} onClick={() => {
        setView('family'); if (currentType?.symmetric) setRelationType('')
      }}>家族树</button>
    </div>
    <HistoryTime calendar={calendar} selection={selection} onSelection={onSelection} pro={pro} />
    <div className="pair">
      <label>关系类型<select value={relationType} onChange={e => setRelationType(e.target.value)}>
        <option value="">{view === 'family' ? '请选择一类亲子关系' : '全部类型'}</option>
        {[...byId.values()].filter(item => view === 'graph' || !item.symmetric)
          .map(item => <option key={item.id} value={item.id}>{item.name}{item.inverseLabel ? ' / ' + item.inverseLabel : ''}</option>)}
      </select></label>
      <label>查看创作修订<select value={selection.revision} onChange={e => onSelection({ ...selection, revision: e.target.value })}>
        <option value="">最新修订</option>{revisions.value?.map(item => <option key={item.revision} value={item.revision}>修订 {item.revision} · {item.reason}</option>)}
      </select></label>
    </div>
    <RemoteStatus error={graph.error} ready={!!graph.value} retry={graph.refresh} />
    {graph.value?.truncated && <p role="alert">单次查询最多显示 400 条关系。请选定关系类型缩小范围；当前结果不保证完整。</p>}
    {view === 'graph' && <>
      <div className="pair">
        <label>聚焦资料<select value={focus} onChange={e => setFocus(e.target.value)}>
          <option value="">所有相连资料</option>{entities.map(item => <option key={item.id} value={item.id}>{labels(item.id)}</option>)}
        </select></label>
        <div className="wrap history-flags">
          <label><input type="checkbox" checked={pending} onChange={e => setPending(e.target.checked)} /> 显示时间待定</label>
          <label><input type="checkbox" checked={allStates} onChange={e => setAllStates(e.target.checked)} /> 显示非正史状态</label>
        </div>
      </div>
      <Network links={shown.map(edge => ({
        id: edge.id, source: edge.sourceId, target: edge.targetId, caption: label(edge),
        pending: edge.pending, directed: !byId.get(edge.typeId)?.symmetric,
      }))} label={labels} open={onOpenEntity} title="所选时点的关系网络" />
      {!!graph.value && !shown.length && <p>所选时间与筛选条件下没有可显示的关系。</p>}
      {!!shown.length && <ul className="history-list" aria-label="关系明细">{shown.map(edge => <li key={edge.id}>
        <div className="wrap">{selected(edge.sourceId)} <b>{label(edge)} {byId.get(edge.typeId)?.symmetric ? '↔' : '→'}</b> {selected(edge.targetId)}</div>
        <small>{statusLabels[edge.canonStatus]}{edge.pending ? ' · 时间待定，不代表当前生效' : ' · 确定生效'}
          {byId.get(edge.typeId)?.inverseLabel ? ' · 反向：' + byId.get(edge.typeId)?.inverseLabel : ''}</small>
      </li>)}</ul>}
    </>}
    {view === 'family' && <>
      <div className="pair">
        <label>中心人物<select value={childFocus} onChange={e => selectChildFocus(e.target.value)}>
          <option value="">请选择人物</option>{entities.map(item => <option key={item.id} value={item.id}>{labels(item.id)}</option>)}
        </select></label>
        <label>关系方向<select value={orientation} onChange={e => setOrientation(e.target.value)}>
          <option value="parent">关系箭头：长辈 → 后代</option><option value="child">关系箭头：后代 → 长辈</option>
        </select></label>
        <label>展开代数<select value={depth} onChange={e => setDepth(Number(e.target.value))}>
          {[1, 2, 3, 4, 5].map(item => <option key={item} value={item}>{item} 代</option>)}
        </select></label>
      </div>
      {canBuild && graph.value && <>
        <div className="family-hub">
          <b>中心人物</b>
          {selected(childFocus)}
        </div>
        <div className="pair family-columns">
          <section><h3>长辈</h3>{tree(ancestors?.nodes ?? []) ?? <p>没有匹配记录。</p>}</section>
          <section><h3>后代</h3>{tree(descendants?.nodes ?? []) ?? <p>没有匹配记录。</p>}</section>
        </div>
        {(ancestors?.limited || descendants?.limited) && <p>更远的关系或超过显示上限的节点未展开。</p>}
      </>}
    </>}
  </section>
}
