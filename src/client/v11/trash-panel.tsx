import { useEffect, useMemo, useRef, useState } from 'react'
import { RequestError } from '../api'
import { formatBytes } from '../v05/types'
import { emptyWorldTrash, fetchWorldTrash } from './api'
import {
  formatCountsSummary,
  formatErrorWithCounts,
  formatPurgedSummary,
  sumTrashCounts,
  trashKindLabels,
  trashKinds,
} from './types'
import type { TrashEntry, TrashKind, TrashPreview, TrashPurgeResult } from './types'
import { SingleTrashPurgeDialog } from './purge-dialog'
import type { SinglePurgeTarget } from './purge-dialog'
import '../v03/v03.css'
import './v11.css'

export { SingleTrashPurgeDialog }
export type { SinglePurgeTarget }

export function WorldTrashView({
  root,
  pro,
  readOnly,
  restoredElsewhere = false,
  onMutated,
}: {
  root: string
  pro: boolean
  readOnly: boolean
  restoredElsewhere?: boolean
  onMutated?: (purgedIds?: Set<string>) => void
}) {
  const reqRef = useRef(0)
  const [preview, setPreview] = useState<TrashPreview>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | TrashKind>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'eligible' | 'protected'>('all')
  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false)
  const [confirmInput, setConfirmInput] = useState('')
  const [emptying, setEmptying] = useState(false)
  const [receipt, setReceipt] = useState<TrashPurgeResult>()
  const [singleTarget, setSingleTarget] = useState<SinglePurgeTarget>()

  async function loadTrash(options?: { preserveError?: boolean }) {
    const reqId = ++reqRef.current
    setLoading(true)
    if (!options?.preserveError) setError('')
    try {
      const data = await fetchWorldTrash(root)
      if (reqId !== reqRef.current) return
      setPreview(data)
    } catch (err) {
      if (reqId !== reqRef.current) return
      setError(formatErrorWithCounts(err, pro, '读取世界回收站失败，请重试。'))
    } finally {
      if (reqId === reqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    setPreview(undefined)
    setReceipt(undefined)
    setConfirmEmptyOpen(false)
    setConfirmInput('')
    setSingleTarget(undefined)
    if (!readOnly) void loadTrash()
    else setLoading(false)
    return () => { reqRef.current += 1 }
  }, [root, readOnly])

  useEffect(() => {
    if (!restoredElsewhere) return
    setPreview(undefined)
    setConfirmEmptyOpen(false)
    setConfirmInput('')
    setSingleTarget(undefined)
  }, [restoredElsewhere])

  const summary = useMemo(() => (preview ? sumTrashCounts(preview) : null), [preview])
  const cascadeItems = useMemo(() => (preview?.items ?? []).filter(it => it.cascade), [preview])

  const presentKinds = useMemo(() => {
    if (!preview) return []
    return trashKinds.filter(k => {
      const g = preview.counts[k]
      return g && (g.total > 0 || g.cascade > 0)
    })
  }, [preview])

  const effectiveKindFilter: 'all' | TrashKind = kindFilter === 'all' || presentKinds.includes(kindFilter)
    ? kindFilter
    : 'all'

  useEffect(() => {
    if (kindFilter !== 'all' && preview && !presentKinds.includes(kindFilter)) {
      setKindFilter('all')
    }
  }, [kindFilter, preview, presentKinds])

  const visibleItems = useMemo(() => {
    const rows = preview?.items ?? []
    return rows.filter(item => {
      if (effectiveKindFilter !== 'all' && item.kind !== effectiveKindFilter) return false
      if (statusFilter === 'eligible' && !item.eligible) return false
      if (statusFilter === 'protected' && item.eligible) return false
      return true
    })
  }, [preview, effectiveKindFilter, statusFilter])

  async function executeEmptyTrash() {
    if (!preview || readOnly || emptying || confirmInput !== '清空回收站') return
    setEmptying(true)
    setError('')
    try {
      const purgedIds = new Set(preview.items.filter(it => it.eligible).map(it => it.id))
      const result = await emptyWorldTrash(root, preview.token)
      setConfirmEmptyOpen(false)
      setConfirmInput('')
      setReceipt(result)
      onMutated?.(purgedIds)
      await loadTrash()
    } catch (err) {
      if (err instanceof RequestError && (err.code === 'PURGE_STALE' || err.code === 'PREVIEW_CHANGED')) {
        setConfirmEmptyOpen(false)
        setConfirmInput('')
        setError('回收站内容已发生变化，已自动重新读取最新影响范围。请核对后再确认清空。')
        await loadTrash({ preserveError: true })
      } else {
        setError(formatErrorWithCounts(err, pro, '清空回收站未能完成，请刷新后核对。'))
      }
    } finally {
      setEmptying(false)
    }
  }

  function handleSinglePurged(result: TrashPurgeResult, purgedIds: Set<string>) {
    setReceipt(result)
    onMutated?.(purgedIds)
    void loadTrash()
  }

  if (readOnly) {
    return <section className="v03-card" aria-label="世界回收站">
      <h2>世界回收站</h2>
      <p>当前世界观本身已在回收站中（只读）。请先恢复此世界观，或在首页「我的世界观」回收站中彻底删除整座世界观。</p>
    </section>
  }

  const canEmpty = !!summary && (summary.eligible > 0 || summary.cascade > 0)

  return <section className="v03-shell" aria-label="世界回收站">
    <div className="v03-card">
      <div className="wrap between">
        <div>
          <h2 style={{ margin: 0 }}>世界内回收站</h2>
          <small>统一查看本世界观各模块的已删除内容。彻底删除前会自动校验历史账本与引用，受保护项目不会被误删。</small>
        </div>
        <div className="wrap">
          <button type="button" className="quiet" disabled={loading || emptying} onClick={() => { setReceipt(undefined); void loadTrash() }}>
            {loading ? '正在刷新…' : '刷新回收站'}
          </button>
          <button
            type="button"
            className="v11-danger-btn"
            disabled={loading || emptying || !canEmpty}
            onClick={() => {
              setReceipt(undefined)
              setConfirmInput('')
              setConfirmEmptyOpen(v => !v)
            }}
          >
            {confirmEmptyOpen ? '收起清空确认' : '清空可删除项'}
          </button>
        </div>
      </div>

      {summary && (
        <div className="v11-kpi-grid" aria-label="回收站统计">
          <div className="v11-kpi-tile">
            <small>回收站总计</small>
            <strong>{summary.total} 项</strong>
          </div>
          <div className="v11-kpi-tile" data-tone="eligible">
            <small>可安全彻底删除</small>
            <strong>{summary.eligible} 项{summary.cascade > 0 ? ` (+${summary.cascade} 子项)` : ''}</strong>
          </div>
          <div className="v11-kpi-tile" data-tone="protected">
            <small>受历史/引用保护</small>
            <strong>{summary.blocked} 项</strong>
          </div>
          <div className="v11-kpi-tile">
            <small>预计释放文件与底图</small>
            <strong>{formatBytes(summary.totalBytes)}</strong>
          </div>
        </div>
      )}

      {error && <div role="alert" className="warning">{error}</div>}

      {confirmEmptyOpen && preview && summary && canEmpty && (
        <div className="v11-danger-box" role="region" aria-label="确认清空世界回收站">
          <h3>确认清空世界内回收站</h3>
          <p>
            即将永久删除 <strong>{summary.eligible}</strong> 项回收站内容
            {summary.cascade > 0 ? <>（连带清理 <strong>{summary.cascade}</strong> 项归属下级）</> : null}
            {summary.totalBytes > 0 ? <>，预计释放 <strong>{formatBytes(summary.totalBytes)}</strong> 文件内容</> : null}。
            {summary.blocked > 0 ? <>其余 <strong>{summary.blocked}</strong> 项受历史或引用保护，将自动跳过保留。</> : null}
          </p>
          <p>彻底删除不可撤销。释放的文件体积会从下次单世界导出容量中扣除，本机数据库文件将复用空闲空间。建议清理前在首页创建整库备份。</p>

          {cascadeItems.length > 0 && (
            <div className="v11-cascade-callout">
              <strong>注意：以下 {cascadeItems.length} 项未单独删除的下级内容将随已删除上级一并彻底清除：</strong>
              <ul>
                {cascadeItems.map(child => (
                  <li key={child.kind + ':' + child.id}>
                    {trashKindLabels[child.kind]}：{child.title}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <label>
            输入“清空回收站”确认永久清理
            <input
              autoComplete="off"
              placeholder="清空回收站"
              value={confirmInput}
              disabled={emptying}
              onChange={e => setConfirmInput(e.target.value)}
            />
          </label>
          <div className="wrap">
            <button
              type="button"
              className="v11-danger-solid"
              disabled={emptying || confirmInput !== '清空回收站'}
              onClick={() => void executeEmptyTrash()}
            >
              {emptying ? '正在清空…' : '确认清空回收站'}
            </button>
            <button type="button" disabled={emptying} onClick={() => { setConfirmEmptyOpen(false); setConfirmInput('') }}>
              取消
            </button>
          </div>
        </div>
      )}

      {receipt && (
        <div className="v11-receipt-box" role="status">
          <div className="wrap between">
            <strong>回收站清理完成</strong>
            <button type="button" className="quiet" onClick={() => setReceipt(undefined)}>关闭回执</button>
          </div>
          <p>
            已彻底清除：{formatPurgedSummary(receipt.purged) || '0 项'}
            {(receipt.attachmentBytes + receipt.mapImageBytes) > 0
              ? ` · 释放文件内容 ${formatBytes(receipt.attachmentBytes + receipt.mapImageBytes)}`
              : ''}
          </p>
          {receipt.skipped.length > 0 && (
            <div style={{ display: 'grid', gap: 6 }}>
              <strong>已跳过并保留 {receipt.skipped.length} 项受保护内容：</strong>
              <ul className="v11-list">
                {receipt.skipped.map(item => (
                  <li key={item.kind + ':' + item.id} className="v11-row is-protected">
                    <div className="v11-row-head">
                      <span><strong>{item.title}</strong> <span className="v11-pill">{trashKindLabels[item.kind]}</span></span>
                      <span className="v11-pill is-protected">已保护保留</span>
                    </div>
                    <small>保留原因：{formatCountsSummary(item.counts) || '仍被历史或关联数据引用'}</small>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>

    {loading && !preview ? (
      <div className="v03-card"><p role="status">正在扫描本世界回收站…</p></div>
    ) : preview && preview.items.length === 0 ? (
      <div className="v03-card"><p>当前世界观回收站为空。</p></div>
    ) : preview ? (
      <div className="v03-card">
        <div className="v11-filter-bar" role="group" aria-label="按状态筛选">
          <button type="button" aria-pressed={statusFilter === 'all'} onClick={() => setStatusFilter('all')}>
            全部（{preview.items.length}）
          </button>
          <button type="button" aria-pressed={statusFilter === 'eligible'} onClick={() => setStatusFilter('eligible')}>
            可彻底删除（{preview.items.filter(i => i.eligible).length}）
          </button>
          <button type="button" aria-pressed={statusFilter === 'protected'} onClick={() => setStatusFilter('protected')}>
            受保护保留（{preview.items.filter(i => !i.eligible).length}）
          </button>
        </div>

        {presentKinds.length > 1 && (
          <div className="v11-filter-bar" role="group" aria-label="按类别筛选">
            <button type="button" aria-pressed={effectiveKindFilter === 'all'} onClick={() => setKindFilter('all')}>
              全部类别
            </button>
            {presentKinds.map(kind => {
              const g = preview.counts[kind]
              const count = (g?.total ?? 0) + (g?.cascade ?? 0)
              return (
                <button key={kind} type="button" aria-pressed={effectiveKindFilter === kind} onClick={() => setKindFilter(kind)}>
                  {trashKindLabels[kind]}（{count}）
                </button>
              )
            })}
          </div>
        )}

        {visibleItems.length ? (
          <ul className="v11-list" aria-label="回收站条目列表">
            {visibleItems.map((item: TrashEntry) => {
              const reasonText = formatCountsSummary(item.counts)
              return (
                <li
                  key={item.kind + ':' + item.id}
                  className={'v11-row' + (!item.eligible ? ' is-protected' : item.cascade ? ' is-cascade' : '')}
                >
                  <div className="v11-row-head">
                    <div className="wrap">
                      <strong>{item.title}</strong>
                      <span className="v11-pill">{trashKindLabels[item.kind]}</span>
                      {item.cascade
                        ? <span className="v11-pill is-cascade">随上级一并清理</span>
                        : item.eligible
                          ? <span className="v11-pill is-eligible">可彻底删除</span>
                          : <span className="v11-pill is-protected">受保护保留</span>}
                    </div>
                    {item.eligible && !item.cascade && (
                      <button
                        type="button"
                        className="v11-danger-btn"
                        disabled={emptying}
                        onClick={() => setSingleTarget({ kind: item.kind, id: item.id, title: item.title })}
                      >
                        彻底删除
                      </button>
                    )}
                  </div>
                  <div className="v11-row-meta">
                    {item.archivedAt && <span>移入回收站：{new Date(item.archivedAt).toLocaleString('zh-CN')}</span>}
                    {pro && <span>编号 {item.id.slice(0, 8)}{item.version !== null ? ` · v${item.version}` : ''}</span>}
                    {!item.eligible && reasonText && <span>保留原因：{reasonText}</span>}
                    {item.cascade && <span>该下级目前仍在用，但所属上级已在回收站；清空或删除上级时会一并清除</span>}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : <p>当前筛选条件下没有回收站项目。</p>}
      </div>
    ) : null}

    <SingleTrashPurgeDialog
      root={root}
      target={singleTarget}
      pro={pro}
      onClose={() => setSingleTarget(undefined)}
      onPurged={(res, purgedIds) => handleSinglePurged(res, purgedIds)}
    />
  </section>
}
