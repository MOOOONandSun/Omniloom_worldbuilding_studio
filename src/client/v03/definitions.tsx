import { useState } from 'react'
import type { FieldDefinition, NamedDefinition, ProjectOverview } from '../../shared/projects'
import type { KnowledgeGraph } from '../../shared/history'
import type { RelationType } from '../../shared/time'
import { request, RequestError } from '../api'
import { ConfirmDialog } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { describe } from '../entity'
import { useRemote } from '../history/common'
import { dependencyCountLabels, fieldLabel } from './types'
import type { DefinitionDependencies } from './types'
import { extractErrorCounts } from '../v11/types'
import './v03.css'
import '../v11/v11.css'

type Kind = 'type' | 'component' | 'field' | 'relationType'

function formatCounts(counts: Record<string, number>) {
  const entries = Object.entries(counts).filter(([, n]) => n > 0)
  if (!entries.length) return '无任何引用，可安全删除'
  return entries.map(([k, n]) => `${dependencyCountLabels[k] ?? k} ${n}`).join(' · ')
}

export function DefinitionsManager({
  root, overview, readOnly, run, onRefreshOverview,
}: {
  root: string
  overview: ProjectOverview
  readOnly: boolean
  run: Run
  onRefreshOverview: () => Promise<void>
}) {
  const graph = useRemote<KnowledgeGraph>(root + '/graph?tick=0')
  const relationTypes: RelationType[] = graph.value?.types ?? []
  const [tab, setTab] = useState<Kind>('type')
  const [editing, setEditing] = useState<{ kind: Kind; id: string; expectedName: string; name: string; inverseLabel: string; symmetric?: boolean }>()
  const [deps, setDeps] = useState<Record<string, DefinitionDependencies>>({})
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  function checkDeps(kind: Kind, id: string) {
    run(async () => {
      const info = await request<DefinitionDependencies>(`${root}/definitions/${kind}/${id}/dependencies`)
      setDeps(prev => ({ ...prev, [kind + ':' + id]: info }))
    })
  }

  function submitRename() {
    if (!editing || readOnly) return
    const trimmed = editing.name.trim()
    if (!trimmed) return
    run(async () => {
      const payload: { name: string; expectedName: string; inverseLabel?: string | null } = {
        name: trimmed,
        expectedName: editing.expectedName,
      }
      if (editing.kind === 'relationType' && !editing.symmetric) {
        payload.inverseLabel = editing.inverseLabel.trim() || null
      }
      try {
        await request(`${root}/definitions/${editing.kind}/${editing.id}`, 'PATCH', payload)
        setEditing(undefined)
        await onRefreshOverview()
        if (editing.kind === 'relationType') graph.refresh()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'DEFINITION_CHANGED') {
          await onRefreshOverview()
          if (editing.kind === 'relationType') graph.refresh()
        }
        throw err
      }
    }, '名称已更新')
  }

  function removeDefinition(kind: Kind, id: string, displayName: string) {
    if (readOnly) return
    setConfirmReq({
      title: '删除定义',
      message: `确认删除「${displayName}」？仅在无任何引用时才会成功，历史记录不受影响。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        try {
          await request(`${root}/definitions/${kind}/${id}`, 'DELETE')
          setDeps(prev => {
            const next = { ...prev }
            delete next[kind + ':' + id]
            return next
          })
          await onRefreshOverview()
          if (kind === 'relationType') graph.refresh()
        } catch (err) {
          if (err instanceof RequestError && err.code === 'DEFINITION_IN_USE') {
            const counts = extractErrorCounts(err)
            if (counts) {
              setDeps(prev => ({ ...prev, [kind + ':' + id]: { id, counts, canDelete: false } }))
            }
          }
          throw err
        }
      }, '定义已删除'),
    })
  }

  function ownerName(f: FieldDefinition) {
    const list = f.owner.kind === 'type' ? overview.types : overview.components
    const found = list.find(item => item.id === f.owner.id)
    return (f.owner.kind === 'type' ? '主类型' : '组件') + ' · ' + (found?.name ?? '未知')
  }

  function renderRow(
    kind: Kind,
    id: string,
    displayName: string,
    meta: string,
    opts?: { inverseLabel?: string | null; symmetric?: boolean },
  ) {
    const key = kind + ':' + id
    const dep = deps[key]
    const isEditing = editing?.kind === kind && editing.id === id
    return <li className="def-row" key={id}>
      <div style={{ display: 'grid', gap: 4, flex: '1 1 220px' }}>
        <b>{displayName}</b>
        <small>{meta}</small>
        {dep && <small className={dep.canDelete ? '' : 'v03-pill gold'} style={{ width: 'fit-content' }}>
          {formatCounts(dep.counts)}
        </small>}
        {isEditing && <div className="wrap" style={{ marginTop: 6 }}>
          <input
            aria-label="新名称"
            maxLength={120}
            value={editing.name}
            onChange={e => setEditing({ ...editing, name: e.target.value })}
            style={{ width: 180 }}
          />
          {kind === 'relationType' && !editing.symmetric && <input
            aria-label="反向关系名称"
            placeholder="反向名称（可选）"
            maxLength={120}
            value={editing.inverseLabel}
            onChange={e => setEditing({ ...editing, inverseLabel: e.target.value })}
            style={{ width: 160 }}
          />}
          <button type="button" className="primary" disabled={!editing.name.trim()} onClick={submitRename}>保存名称</button>
          <button type="button" onClick={() => setEditing(undefined)}>取消</button>
        </div>}
      </div>
      {!readOnly && !isEditing && <div className="wrap">
        <button type="button" onClick={() => setEditing({
          kind,
          id,
          expectedName: displayName,
          name: displayName,
          inverseLabel: opts?.inverseLabel ?? '',
          symmetric: opts?.symmetric,
        })}>改名</button>
        <button type="button" className="quiet" onClick={() => checkDeps(kind, id)}>检查引用</button>
        <button
          type="button"
          className="v11-danger-btn"
          disabled={dep ? !dep.canDelete : false}
          title={dep && !dep.canDelete ? '仍被使用，不能删除' : '删除此定义'}
          onClick={() => removeDefinition(kind, id, displayName)}
        >删除</button>
      </div>}
    </li>
  }

  return <section className="v03-card" aria-label="改名与删除已有定义">
    <div className="wrap between">
      <h2>改名与删除已有定义</h2>
      <div className="v03-tabs" role="tablist" aria-label="定义类别">
        <button type="button" role="tab" aria-selected={tab === 'type'} onClick={() => setTab('type')}>
          主类型（{overview.types.length}）
        </button>
        <button type="button" role="tab" aria-selected={tab === 'component'} onClick={() => setTab('component')}>
          扩展组件（{overview.components.length}）
        </button>
        <button type="button" role="tab" aria-selected={tab === 'field'} onClick={() => setTab('field')}>
          字段（{overview.fields.length}）
        </button>
        <button type="button" role="tab" aria-selected={tab === 'relationType'} onClick={() => setTab('relationType')}>
          关系类型（{relationTypes.length}）
        </button>
      </div>
    </div>

    {tab === 'type' && (overview.types.length ? <ul className="v03-list">
      {overview.types.map((t: NamedDefinition) => renderRow(
        'type',
        t.id,
        t.name,
        `${overview.entities.filter(e => e.typeId === t.id).length} 份资料 · ${overview.fields.filter(f => f.owner.kind === 'type' && f.owner.id === t.id).length} 个字段`,
      ))}
    </ul> : <p>暂无主类型。</p>)}

    {tab === 'component' && (overview.components.length ? <ul className="v03-list">
      {overview.components.map((c: NamedDefinition) => renderRow(
        'component',
        c.id,
        c.name,
        `${overview.entities.filter(e => e.componentIds.includes(c.id)).length} 份已绑定资料 · ${overview.fields.filter(f => f.owner.kind === 'component' && f.owner.id === c.id).length} 个字段`,
      ))}
    </ul> : <p>暂无扩展组件。</p>)}

    {tab === 'field' && (overview.fields.length ? <ul className="v03-list">
      {overview.fields.map(f => renderRow(
        'field',
        f.id,
        fieldLabel(f),
        `${ownerName(f)} · ${describe(f)}${f.displayName && f.displayName !== f.key ? ` · 原键名 ${f.key}` : ''}`,
      ))}
    </ul> : <p>暂无字段定义。</p>)}

    {tab === 'relationType' && (relationTypes.length ? <ul className="v03-list">
      {relationTypes.map(rt => renderRow(
        'relationType',
        rt.id,
        rt.name,
        rt.symmetric ? '对称关系' : `有向关系${rt.inverseLabel ? ' · 反向：' + rt.inverseLabel : ''}`,
        { inverseLabel: rt.inverseLabel, symmetric: rt.symmetric },
      ))}
    </ul> : <p>{graph.value ? '暂无关系类型。' : '正在读取关系类型…'}</p>)}

    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </section>
}
