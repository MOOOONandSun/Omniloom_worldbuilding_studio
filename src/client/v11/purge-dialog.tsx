import { useEffect, useRef, useState } from 'react'
import { formatErrorMessage, RequestError } from '../api'
import { formatBytes } from '../v05/types'
import { previewTrashItem, purgeTrashItem } from './api'
import {
  extractErrorCounts,
  formatCountsSummary,
  formatErrorWithCounts,
  trashKindLabels,
} from './types'
import type { TrashKind, TrashPreview, TrashPurgeResult } from './types'
import './v11.css'

export interface SinglePurgeTarget {
  kind: TrashKind
  id: string
  title: string
}

export function SingleTrashPurgeDialog({
  root,
  target,
  pro,
  onClose,
  onPurged,
  onOpenWorldTrash,
}: {
  root: string
  target?: SinglePurgeTarget
  pro: boolean
  onClose: () => void
  onPurged: (result: TrashPurgeResult, purgedIds: Set<string>) => void
  onOpenWorldTrash?: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const reqRef = useRef(0)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [preview, setPreview] = useState<TrashPreview>()
  const [error, setError] = useState('')
  const [blockedCounts, setBlockedCounts] = useState<Record<string, number>>()
  const [stale, setStale] = useState(false)

  async function loadPreview(current: SinglePurgeTarget) {
    const reqId = ++reqRef.current
    setLoading(true)
    setError('')
    setBlockedCounts(undefined)
    setPreview(undefined)
    setStale(false)
    try {
      const data = await previewTrashItem(root, current.kind, current.id)
      if (reqId !== reqRef.current) return
      setPreview(data)
    } catch (err) {
      if (reqId !== reqRef.current) return
      if (err instanceof RequestError && err.code === 'TRASH_IN_USE') {
        setBlockedCounts(extractErrorCounts(err))
        setError(formatErrorMessage(err.message, pro))
      } else {
        setError(formatErrorWithCounts(err, pro, '无法预览清理范围，请刷新后重试。'))
      }
    } finally {
      if (reqId === reqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (target) {
      if (!el.open) el.showModal()
      void loadPreview(target)
    } else {
      reqRef.current += 1
      if (el.open) el.close()
    }
  }, [root, target?.kind, target?.id])

  async function confirmPurge() {
    if (!target || !preview || submitting) return
    setSubmitting(true)
    setError('')
    setStale(false)
    try {
      const purgedIds = new Set(preview.items.filter(it => it.eligible).map(it => it.id))
      purgedIds.add(target.id)
      const result = await purgeTrashItem(root, target.kind, target.id, preview.token)
      onClose()
      onPurged(result, purgedIds)
    } catch (err) {
      if (err instanceof RequestError && (err.code === 'PURGE_STALE' || err.code === 'PREVIEW_CHANGED')) {
        setStale(true)
        setPreview(undefined)
        setError('清理范围或数据状态已发生变化，请点击「重新预览」核对后再确认。')
      } else if (err instanceof RequestError && err.code === 'TRASH_IN_USE') {
        setPreview(undefined)
        setBlockedCounts(extractErrorCounts(err))
        setError(formatErrorMessage(err.message, pro))
      } else {
        setError(formatErrorWithCounts(err, pro, '彻底删除未能完成，请刷新后核对状态。'))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const cascadeItems = (preview?.items ?? []).filter(item => item.cascade)
  const extraTrashChildren = (preview?.items ?? []).filter(
    item => !item.cascade && !(target && item.kind === target.kind && item.id === target.id),
  )
  const releaseBytes = (preview?.attachmentBytes ?? 0) + (preview?.mapImageBytes ?? 0)

  return <dialog
    ref={ref}
    className="v11-dialog"
    aria-label={target ? `彻底删除${trashKindLabels[target.kind]}` : '彻底删除确认'}
    onCancel={e => { e.preventDefault(); if (!submitting) onClose() }}
  >
    {target && <div style={{ display: 'grid', gap: 12 }}>
      <h2 style={{ margin: 0 }}>彻底删除{trashKindLabels[target.kind]}</h2>
      <p style={{ margin: 0 }}>
        目标：<strong>{target.title}</strong>
        {pro ? `（${target.id.slice(0, 8)}）` : ''}
      </p>

      {loading && <p role="status">正在核对依赖与影响范围…</p>}

      {error && <div role="alert" className="warning" style={{ display: 'grid', gap: 6 }}>
        <strong>{blockedCounts ? '此项受历史或引用保护，暂不能单独彻底删除' : '无法继续彻底删除'}</strong>
        <p style={{ margin: 0 }}>{error}</p>
        {blockedCounts && (
          <small>保护依据：{formatCountsSummary(blockedCounts)}</small>
        )}
        {blockedCounts && onOpenWorldTrash && (
          <div className="wrap">
            <button type="button" onClick={() => { onClose(); onOpenWorldTrash() }}>
              前往世界回收站统一检查
            </button>
          </div>
        )}
      </div>}

      {preview && <>
        <div className="v11-danger-box" style={{ marginTop: 0 }}>
          <p><strong>不可撤销：</strong>彻底删除后将永久移除该记录，无法从回收站恢复。建议在重要清理前先创建整库备份。</p>
          {releaseBytes > 0 && (
            <p>预计释放存储内容：<strong>{formatBytes(releaseBytes)}</strong>（将从下次导出容量中扣除）。</p>
          )}
        </div>

        {(cascadeItems.length > 0 || extraTrashChildren.length > 0) && (
          <div className="v11-cascade-callout" role="status">
            <strong>将一并彻底删除以下 {cascadeItems.length + extraTrashChildren.length} 项下级内容：</strong>
            <ul>
              {cascadeItems.map(child => (
                <li key={child.kind + ':' + child.id}>
                  <strong>【仍在用】</strong>{trashKindLabels[child.kind]}：{child.title}
                </li>
              ))}
              {extraTrashChildren.map(child => (
                <li key={child.kind + ':' + child.id}>
                  【回收站中】{trashKindLabels[child.kind]}：{child.title}
                </li>
              ))}
            </ul>
          </div>
        )}
      </>}

      <div className="wrap">
        {preview && (
          <button type="button" className="v11-danger-solid" disabled={submitting} onClick={() => void confirmPurge()}>
            {submitting ? '正在彻底删除…' : '确认彻底删除'}
          </button>
        )}
        {stale && (
          <button type="button" className="primary" disabled={loading} onClick={() => void loadPreview(target)}>
            重新预览
          </button>
        )}
        <button type="button" disabled={submitting} onClick={onClose}>取消</button>
      </div>
    </div>}
  </dialog>
}
