import { useEffect, useId, useRef, useState } from 'react'
import type { ProjectOverview } from '../../shared/projects'
import { RequestError } from '../api'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import {
  attachmentContentUrl,
  downloadAttachmentContent,
  getAttachment,
  listAttachments,
  readFileAsRawBase64,
  setAttachmentArchived,
  updateAttachment,
  uploadAttachment,
} from './api'
import {
  formatBytes,
  friendlyAttachmentError,
  isImageMime,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_DESC_LEN,
  MAX_ATTACHMENT_NAME_LEN,
  mimeShortLabels,
  ownerTypeLabels,
  roleLabels,
  validateAttachmentFile,
  validateAttachmentFilename,
} from './types'
import type {
  AttachmentOwnerType,
  AttachmentRecord,
  AttachmentRole,
  V05Capabilities,
} from './types'
import { emptyAttachmentTrash, previewAttachmentTrash, purgeAttachment } from '../v11/api'
import type { AttachmentTrashFilter, AttachmentTrashPreview } from '../v11/types'
import './v05.css'
import '../v11/v11.css'

const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp'
const ALL_ACCEPT = '.png,.jpg,.jpeg,.webp,.pdf,.txt,image/png,image/jpeg,image/webp,application/pdf,text/plain'

function mimeTag(mime: string): { text: string; kind: 'img' | 'pdf' | 'txt' } {
  if (mime === 'application/pdf') return { text: 'PDF', kind: 'pdf' }
  if (mime === 'text/plain') return { text: 'TXT', kind: 'txt' }
  if (mime === 'image/png') return { text: 'PNG', kind: 'img' }
  if (mime === 'image/webp') return { text: 'WEBP', kind: 'img' }
  return { text: 'JPG', kind: 'img' }
}

function ImageLightbox({
  projectId,
  item,
  onClose,
  onDownload,
}: {
  projectId: string
  item?: AttachmentRecord
  onClose: () => void
  onDownload: (item: AttachmentRecord) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (item) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
  }, [item])

  if (!item) return null
  return <dialog
    ref={ref}
    className="v05-lightbox"
    aria-label={'查看图片：' + item.filename}
    onCancel={e => { e.preventDefault(); onClose() }}
    onClick={e => { if (e.target === ref.current) onClose() }}
  >
    <div className="v05-lightbox-body">
      <div className="wrap between">
        <div>
          <strong>{item.filename}</strong>
          <small style={{ display: 'block', color: 'var(--muted)' }}>
            {mimeShortLabels[item.mime] ?? item.mime} · {formatBytes(item.bytes)}
          </small>
        </div>
        <div className="wrap">
          <button type="button" onClick={() => onDownload(item)}>下载原图</button>
          <button type="button" className="primary" onClick={onClose}>关闭</button>
        </div>
      </div>
      <img src={attachmentContentUrl(projectId, item.id, true)} alt={item.filename} />
      {item.description && <p className="v05-file-desc">{item.description}</p>}
    </div>
  </dialog>
}

interface PendingUpload {
  file: File
  mime: string
}

export function SlotImageControl({
  projectId,
  root,
  ownerType,
  ownerId,
  role,
  label,
  monogram,
  capabilities,
  readOnly = false,
  pro,
  variant,
  refreshToken = 0,
  onChanged,
}: {
  projectId: string
  root: string
  ownerType: 'world' | 'entity' | 'novel'
  ownerId?: string
  role: 'avatar' | 'cover'
  label: string
  monogram?: string
  capabilities?: V05Capabilities
  readOnly?: boolean
  pro: boolean
  variant: 'world-cover' | 'entity-avatar' | 'novel-cover'
  refreshToken?: number
  onChanged?: () => void
}) {
  const inputId = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const reqIdRef = useRef(0)
  const trashReqIdRef = useRef(0)
  const mountedRefreshRef = useRef(refreshToken)

  const [current, setCurrent] = useState<AttachmentRecord | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pendingReplace, setPendingReplace] = useState<PendingUpload>()
  const [archivedOld, setArchivedOld] = useState<AttachmentRecord>()
  const [recentDeleted, setRecentDeleted] = useState<AttachmentRecord>()
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashItems, setTrashItems] = useState<AttachmentRecord[]>([])
  const [trashLoading, setTrashLoading] = useState(false)
  const [emptyPreview, setEmptyPreview] = useState<AttachmentTrashPreview>()
  const [lightboxItem, setLightboxItem] = useState<AttachmentRecord>()
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  const maxBytes = capabilities?.maxBytes ?? MAX_ATTACHMENT_BYTES
  const scopedOwnerId = ownerType === 'world' ? undefined : ownerId
  const canQuery = !!capabilities && (ownerType === 'world' || !!scopedOwnerId)

  async function loadCurrentSlot() {
    if (!canQuery) return
    const reqId = ++reqIdRef.current
    try {
      const res = await listAttachments(root, {
        ownerType,
        ownerId: scopedOwnerId,
        role,
        archived: 'false',
        limit: 1,
        offset: 0,
      })
      if (reqId !== reqIdRef.current) return
      setCurrent(res.items[0] ?? null)
      setLoaded(true)
    } catch (err) {
      if (reqId !== reqIdRef.current) return
      setLoaded(true)
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '无法读取图片信息。'))
    }
  }

  async function loadTrashSlots() {
    if (!canQuery) return
    const reqId = ++trashReqIdRef.current
    setTrashLoading(true)
    try {
      const res = await listAttachments(root, {
        ownerType,
        ownerId: scopedOwnerId,
        role,
        archived: 'true',
        limit: 25,
        offset: 0,
      })
      if (reqId !== trashReqIdRef.current) return
      setTrashItems(res.items)
    } catch (err) {
      if (reqId !== trashReqIdRef.current) return
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '无法读取回收站旧图。'))
    } finally {
      if (reqId === trashReqIdRef.current) setTrashLoading(false)
    }
  }

  useEffect(() => {
    setCurrent(null)
    setLoaded(false)
    setError('')
    setNotice('')
    setPendingReplace(undefined)
    setArchivedOld(undefined)
    setRecentDeleted(undefined)
    setTrashOpen(false)
    setTrashItems([])
    setEmptyPreview(undefined)
    if (canQuery) void loadCurrentSlot()
    return () => {
      reqIdRef.current += 1
      trashReqIdRef.current += 1
    }
  }, [root, ownerType, scopedOwnerId, role, capabilities?.api])

  useEffect(() => {
    if (mountedRefreshRef.current === refreshToken) return
    mountedRefreshRef.current = refreshToken
    if (!canQuery) return
    void loadCurrentSlot()
    if (trashOpen) void loadTrashSlots()
  }, [refreshToken])

  if (!capabilities) return null
  if (ownerType !== 'world' && !scopedOwnerId) return null

  function clearInput() {
    if (fileRef.current) fileRef.current.value = ''
  }

  async function executeUploadFresh(upload: PendingUpload) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const contentBase64 = await readFileAsRawBase64(upload.file)
      const created = await uploadAttachment(root, {
        ownerType,
        ownerId: scopedOwnerId,
        role,
        filename: upload.file.name,
        mime: upload.mime,
        contentBase64,
      })
      setCurrent(created)
      setPendingReplace(undefined)
      setArchivedOld(undefined)
      setRecentDeleted(undefined)
      setNotice(`${label}已更新为「${created.filename}」。`)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      if (code === 'ATTACHMENT_SLOT_TAKEN') {
        await loadCurrentSlot()
        setPendingReplace(upload)
        setError('当前位置已有另一张活动图片（可能在其他标签页上传）。已刷新最新图片，请核对后决定是否继续替换。')
      } else {
        setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '上传图片失败。'))
      }
    } finally {
      setBusy(false)
      clearInput()
    }
  }

  async function executeTwoStepReplace(upload: PendingUpload, oldItem: AttachmentRecord) {
    setBusy(true)
    setError('')
    setNotice('')
    setArchivedOld(undefined)
    let archivedStep1: AttachmentRecord
    try {
      archivedStep1 = await setAttachmentArchived(root, oldItem.id, oldItem.version, true)
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      await loadCurrentSlot()
      setPendingReplace(upload)
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '移除旧图失败，未上传新图。'))
      setBusy(false)
      clearInput()
      return
    }

    // Step 1 succeeded; old image is safely in trash
    setCurrent(null)
    try {
      const contentBase64 = await readFileAsRawBase64(upload.file)
      const created = await uploadAttachment(root, {
        ownerType,
        ownerId: scopedOwnerId,
        role,
        filename: upload.file.name,
        mime: upload.mime,
        contentBase64,
      })
      setCurrent(created)
      setPendingReplace(undefined)
      setArchivedOld(undefined)
      setRecentDeleted(undefined)
      setNotice(`已更换${label}为「${created.filename}」，旧图「${archivedStep1.filename}」保留在回收站中。`)
      if (trashOpen) void loadTrashSlots()
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      if (code === 'ATTACHMENT_SLOT_TAKEN') {
        await loadCurrentSlot()
      }
      setArchivedOld(archivedStep1)
      setPendingReplace(upload)
      setError(`新图片上传失败：${friendlyAttachmentError(code, err instanceof Error ? err.message : '上传失败')} 旧图「${archivedStep1.filename}」已安全留在回收站，你可以一键恢复旧图或重选图片。`)
      if (trashOpen) void loadTrashSlots()
      onChanged?.()
    } finally {
      setBusy(false)
      clearInput()
    }
  }

  async function restoreImage(target: AttachmentRecord) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const restored = await setAttachmentArchived(root, target.id, target.version, false)
      setCurrent(restored)
      setArchivedOld(undefined)
      setRecentDeleted(undefined)
      setPendingReplace(undefined)
      setEmptyPreview(undefined)
      setNotice(`已恢复${label}「${restored.filename}」。`)
      if (trashOpen) void loadTrashSlots()
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      await loadCurrentSlot()
      if (trashOpen) await loadTrashSlots()
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '恢复旧图失败。'))
    } finally {
      setBusy(false)
    }
  }

  function handleFilePicked(file: File | undefined) {
    if (!file) return
    setError('')
    setNotice('')
    const check = validateAttachmentFile(file, role, maxBytes)
    if (!check.ok) {
      setError(check.message)
      clearInput()
      return
    }
    const upload: PendingUpload = { file, mime: check.mime }
    if (!current) {
      void executeUploadFresh(upload)
      return
    }
    setPendingReplace(upload)
    setConfirmReq({
      title: `更换${label}`,
      message: `即将先将当前${label}「${current.filename}」移入回收站，再上传新图片「${file.name}」（${formatBytes(file.size)}）。两步独立执行；若上传失败，旧图仍保留在回收站中可一键恢复。`,
      confirmLabel: '确认更换',
      cancelLabel: '取消',
      onConfirm: () => { void executeTwoStepReplace(upload, current) },
    })
    clearInput()
  }

  function handleDeleteCurrent() {
    if (!current || readOnly) return
    const target = current
    setConfirmReq({
      title: `删除${label}`,
      message: `将当前${label}「${target.filename}」移入回收站？原文件会保留，可随时恢复。`,
      confirmLabel: '确认删除',
      cancelLabel: '取消',
      onConfirm: () => {
        void (async () => {
          setBusy(true)
          setError('')
          setNotice('')
          try {
            const archived = await setAttachmentArchived(root, target.id, target.version, true)
            setCurrent(null)
            setRecentDeleted(archived)
            setEmptyPreview(undefined)
            setNotice(`已将${label}「${archived.filename}」移入回收站。`)
            if (trashOpen) void loadTrashSlots()
            onChanged?.()
          } catch (err) {
            const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
            await loadCurrentSlot()
            setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '删除图片失败。'))
          } finally {
            setBusy(false)
          }
        })()
      },
    })
  }

  async function handleDownload(item: AttachmentRecord) {
    try {
      await downloadAttachmentContent(projectId, item)
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '下载图片失败。'))
    }
  }

  function requestPurgeSlotItem(item: AttachmentRecord) {
    if (busy || readOnly) return
    setConfirmReq({
      title: `彻底删除旧${label}`,
      message: `永久删除回收站中的「${item.filename}」（${formatBytes(item.bytes)}）？此操作不可撤销，删除后不再计入下次单世界导出容量。`,
      confirmLabel: '确认彻底删除',
      cancelLabel: '取消',
      onConfirm: () => {
        void (async () => {
          setBusy(true)
          setError('')
          setNotice('')
          setEmptyPreview(undefined)
          try {
            const res = await purgeAttachment(root, item.id, item.version)
            if (archivedOld?.id === item.id) setArchivedOld(undefined)
            if (recentDeleted?.id === item.id) setRecentDeleted(undefined)
            setNotice(`已彻底删除「${item.filename}」，释放 ${formatBytes(res.releasedBytes)}。`)
            await loadTrashSlots()
            onChanged?.()
          } catch (err) {
            const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
            await loadTrashSlots()
            setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '彻底删除失败。'))
          } finally {
            setBusy(false)
          }
        })()
      },
    })
  }

  async function openSlotEmptyPreview() {
    if (busy || readOnly) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const filter: AttachmentTrashFilter = { ownerType, ownerId: scopedOwnerId, role }
      const data = await previewAttachmentTrash(root, filter)
      if (data.count === 0) {
        setEmptyPreview(undefined)
        await loadTrashSlots()
        setNotice(`此位置的${label}回收站已为空。`)
      } else {
        setEmptyPreview(data)
      }
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '无法预览清空范围。'))
    } finally {
      setBusy(false)
    }
  }

  async function confirmSlotEmpty() {
    if (!emptyPreview || busy || readOnly) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const filter: AttachmentTrashFilter = { ownerType, ownerId: scopedOwnerId, role }
      const res = await emptyAttachmentTrash(root, filter, emptyPreview.token)
      setEmptyPreview(undefined)
      setArchivedOld(undefined)
      setRecentDeleted(undefined)
      setNotice(`已清空 ${res.purged} 张旧${label}，释放 ${formatBytes(res.releasedBytes)}（下次单世界导出不再计入）。`)
      await loadTrashSlots()
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setEmptyPreview(undefined)
      await loadTrashSlots()
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '清空旧图失败，请重新预览后再试。'))
    } finally {
      setBusy(false)
    }
  }

  const imageSrc = current ? attachmentContentUrl(projectId, current.id, true) : ''
  const shortMono = (monogram || label).trim().slice(0, 2)

  const sharedFeedback = <>
    {notice && <div className="v05-slot-notice" role="status">
      <span>{notice}</span>
      {recentDeleted && !current && !readOnly && (
        <button type="button" disabled={busy} onClick={() => void restoreImage(recentDeleted)}>撤销删除（恢复旧图）</button>
      )}
    </div>}

    {error && <div className="v05-slot-alert" role="alert">
      <strong>{label}操作提示</strong>
      <p>{error}</p>
      <div className="wrap">
        {archivedOld && !current && !readOnly && (
          <button type="button" className="primary" disabled={busy} onClick={() => void restoreImage(archivedOld)}>
            一键恢复旧图（{archivedOld.filename}）
          </button>
        )}
        {pendingReplace && current && !readOnly && (
          <button type="button" disabled={busy} onClick={() => setConfirmReq({
            title: `更换${label}`,
            message: `当前最新${label}为「${current.filename}」。确定先将其移入回收站，再上传「${pendingReplace.file.name}」吗？`,
            confirmLabel: '确认替换为新图',
            cancelLabel: '取消',
            onConfirm: () => { void executeTwoStepReplace(pendingReplace, current) },
          })}>使用「{pendingReplace.file.name}」替换当前图片</button>
        )}
        {pendingReplace && !current && !readOnly && (
          <button type="button" disabled={busy} onClick={() => void executeUploadFresh(pendingReplace)}>
            重试上传「{pendingReplace.file.name}」
          </button>
        )}
        <button type="button" className="quiet" onClick={() => { setError(''); setPendingReplace(undefined) }}>关闭提示</button>
      </div>
    </div>}

    {trashOpen && <div className="v05-trash-strip" aria-label={label + '回收站'}>
      <div className="wrap between">
        <small>已删除的{label}（{trashItems.length}）</small>
        <div className="wrap">
          {!readOnly && trashItems.length > 0 && (
            <button type="button" className="v11-danger-btn" disabled={busy} onClick={() => void openSlotEmptyPreview()}>
              清空此位置旧图
            </button>
          )}
          <button type="button" className="quiet" onClick={() => { setTrashOpen(false); setEmptyPreview(undefined) }}>收起</button>
        </div>
      </div>
      {emptyPreview && !readOnly && <div className="v11-inline-confirm" role="region" aria-label={`确认清空${label}回收站`}>
        <small>
          即将彻底删除此位置全部 <strong>{emptyPreview.count}</strong> 张回收站旧图，释放 <strong>{formatBytes(emptyPreview.releasedBytes)}</strong>（不可撤销）。
        </small>
        <div className="wrap">
          <button type="button" className="v11-danger-solid" disabled={busy} onClick={() => void confirmSlotEmpty()}>
            {busy ? '正在清空…' : '确认清空附件回收站'}
          </button>
          <button type="button" disabled={busy} onClick={() => setEmptyPreview(undefined)}>取消</button>
        </div>
      </div>}
      {trashLoading ? <small role="status">正在读取历史旧图…</small> : trashItems.length ? (
        <ul className="v05-file-list">
          {trashItems.map(item => <li key={item.id} className="v05-file-row deleted">
            <div className="wrap between">
              <div>
                <span className="v05-file-name">{item.filename}</span>
                <div className="v05-file-meta">
                  <span>{formatBytes(item.bytes)}</span>
                  <span>删除于 {item.archivedAt ? new Date(item.archivedAt).toLocaleString('zh-CN') : '—'}</span>
                </div>
              </div>
              {!readOnly && <div className="wrap">
                <button type="button" disabled={busy} onClick={() => void restoreImage(item)}>恢复为当前{label}</button>
                <button type="button" className="v11-danger-btn" disabled={busy} onClick={() => requestPurgeSlotItem(item)}>彻底删除</button>
              </div>}
            </div>
          </li>)}
        </ul>
      ) : <small>回收站中没有已删除的{label}。</small>}
    </div>}
  </>

  const fileInput = <input
    id={inputId}
    ref={fileRef}
    type="file"
    accept={IMAGE_ACCEPT}
    className="v05-hidden-input"
    disabled={busy || readOnly}
    onChange={e => handleFilePicked(e.target.files?.[0])}
  />

  if (variant === 'world-cover') {
    return <section className="v05-slot v05-slot-world-cover" aria-label={label}>
      {fileInput}
      <div className={'v05-world-cover-stage' + (current ? ' has-image' : '')}>
        {current ? (
          <img
            src={imageSrc}
            alt={label + '：' + current.filename}
            loading="lazy"
            onClick={() => setLightboxItem(current)}
          />
        ) : (
          <div className="v05-world-cover-empty">
            <div>
              <strong>{label}</strong>
              <small style={{ display: 'block', color: 'var(--muted)' }}>
                {loaded ? '尚未设置封面图（支持 PNG、JPEG、WebP，最大 10 MiB）' : '正在读取封面…'}
              </small>
            </div>
            {!readOnly && <div className="wrap">
              <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}>设置世界观封面</button>
              <button type="button" className="quiet" onClick={() => {
                const next = !trashOpen
                setTrashOpen(next)
                if (next) void loadTrashSlots()
              }}>旧封面回收站</button>
            </div>}
          </div>
        )}
      </div>
      {current && <div className="v05-world-cover-bar">
        <small>
          <strong>{label}</strong> · {current.filename} · {formatBytes(current.bytes)}
          {pro ? ` · v${current.version}` : ''}
        </small>
        <div className="wrap">
          <button type="button" className="quiet" onClick={() => setLightboxItem(current)}>查看大图</button>
          <button type="button" className="quiet" onClick={() => void handleDownload(current)}>下载原图</button>
          {!readOnly && <>
            <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}>更换封面</button>
            <button type="button" className="quiet" disabled={busy} onClick={handleDeleteCurrent}>删除封面</button>
            <button type="button" className="quiet" onClick={() => {
              const next = !trashOpen
              setTrashOpen(next)
              if (next) void loadTrashSlots()
            }}>旧图</button>
          </>}
        </div>
      </div>}
      {(notice || error || trashOpen) && <div style={{ padding: '0 14px 14px', display: 'grid', gap: 10 }}>
        {sharedFeedback}
      </div>}
      <ImageLightbox projectId={projectId} item={lightboxItem} onClose={() => setLightboxItem(undefined)} onDownload={item => void handleDownload(item)} />
      <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
    </section>
  }

  const frameClass = variant === 'entity-avatar' ? 'v05-avatar-frame' : 'v05-novel-cover-frame'
  return <section className="v05-slot" aria-label={label}>
    {fileInput}
    <div className="v05-slot-body">
      <button
        type="button"
        className={frameClass}
        aria-label={current ? `查看${label}：${current.filename}` : `${label}（暂无图片）`}
        disabled={!current}
        onClick={() => { if (current) setLightboxItem(current) }}
      >
        {current
          ? <img src={imageSrc} alt={current.filename} loading="lazy" />
          : <span className="v05-monogram" aria-hidden="true">{shortMono}</span>}
      </button>
      <div className="v05-slot-meta">
        <strong>{label}</strong>
        <small>
          {current
            ? `${current.filename} · ${formatBytes(current.bytes)}${pro ? ` · v${current.version}` : ''}`
            : (loaded ? `暂未设置${label}（支持 PNG / JPEG / WebP，最大 10 MiB）` : '正在读取…')}
        </small>
        <div className="wrap">
          {!readOnly && (
            <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}>
              {busy ? '处理中…' : current ? `更换${role === 'avatar' ? '头像' : '封面'}` : `设置${role === 'avatar' ? '头像' : '封面'}`}
            </button>
          )}
          {current && <button type="button" className="quiet" onClick={() => setLightboxItem(current)}>查看大图</button>}
          {current && <button type="button" className="quiet" onClick={() => void handleDownload(current)}>下载</button>}
          {current && !readOnly && <button type="button" className="quiet" disabled={busy} onClick={handleDeleteCurrent}>删除</button>}
          {!readOnly && <button type="button" className="quiet" onClick={() => {
            const next = !trashOpen
            setTrashOpen(next)
            if (next) void loadTrashSlots()
          }}>{trashOpen ? '收起回收站' : '恢复旧图'}</button>}
        </div>
      </div>
    </div>
    {sharedFeedback}
    <ImageLightbox projectId={projectId} item={lightboxItem} onClose={() => setLightboxItem(undefined)} onDownload={item => void handleDownload(item)} />
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </section>
}

interface EditState {
  id: string
  version: number
  filename: string
  description: string
  conflictLatest?: AttachmentRecord
}

export function OwnerAttachments({
  projectId,
  root,
  ownerType,
  ownerId,
  title = '附件资料',
  capabilities,
  readOnly = false,
  pro,
  refreshToken = 0,
  onChanged,
}: {
  projectId: string
  root: string
  ownerType: AttachmentOwnerType
  ownerId?: string
  title?: string
  capabilities?: V05Capabilities
  readOnly?: boolean
  pro: boolean
  refreshToken?: number
  onChanged?: () => void
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const reqIdRef = useRef(0)
  const mountedRefreshRef = useRef(refreshToken)

  const [tab, setTab] = useState<'active' | 'trash'>('active')
  const [items, setItems] = useState<AttachmentRecord[]>([])
  const [total, setTotal] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [pickedFile, setPickedFile] = useState<File>()
  const [descInput, setDescInput] = useState('')
  const [editing, setEditing] = useState<EditState>()
  const [savingEdit, setSavingEdit] = useState(false)
  const [purging, setPurging] = useState(false)
  const [emptyPreview, setEmptyPreview] = useState<AttachmentTrashPreview>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [lightboxItem, setLightboxItem] = useState<AttachmentRecord>()
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  const maxBytes = capabilities?.maxBytes ?? MAX_ATTACHMENT_BYTES
  const scopedOwnerId = ownerType === 'world' ? undefined : ownerId
  const canQuery = !!capabilities && (ownerType === 'world' || !!scopedOwnerId)

  async function loadPage(offset: number, append: boolean) {
    if (!canQuery) return
    const reqId = ++reqIdRef.current
    if (append) setLoadingMore(true)
    try {
      const res = await listAttachments(root, {
        ownerType,
        ownerId: scopedOwnerId,
        role: 'attachment',
        archived: tab === 'active' ? 'false' : 'true',
        limit: 25,
        offset,
      })
      if (reqId !== reqIdRef.current) return
      setItems(prev => {
        if (!append) return res.items
        const seen = new Set(prev.map(i => i.id))
        return [...prev, ...res.items.filter(i => !seen.has(i.id))]
      })
      setTotal(res.total)
      setLoaded(true)
    } catch (err) {
      if (reqId !== reqIdRef.current) return
      setLoaded(true)
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '读取附件列表失败。'))
    } finally {
      if (reqId === reqIdRef.current) setLoadingMore(false)
    }
  }

  useEffect(() => {
    setItems([])
    setTotal(0)
    setLoaded(false)
    setError('')
    setNotice('')
    setEditing(undefined)
    setEmptyPreview(undefined)
    if (canQuery) void loadPage(0, false)
    return () => { reqIdRef.current += 1 }
  }, [root, ownerType, scopedOwnerId, tab, capabilities?.api])

  useEffect(() => {
    if (mountedRefreshRef.current === refreshToken) return
    mountedRefreshRef.current = refreshToken
    if (!canQuery) return
    void loadPage(0, false)
  }, [refreshToken])

  if (!capabilities) return null
  if (ownerType !== 'world' && !scopedOwnerId) return null

  async function handleUpload() {
    if (!pickedFile || uploading || readOnly) return
    setError('')
    setNotice('')
    const check = validateAttachmentFile(pickedFile, 'attachment', maxBytes)
    if (!check.ok) {
      setError(check.message)
      return
    }
    setUploading(true)
    try {
      const contentBase64 = await readFileAsRawBase64(pickedFile)
      const created = await uploadAttachment(root, {
        ownerType,
        ownerId: scopedOwnerId,
        role: 'attachment',
        filename: pickedFile.name,
        mime: check.mime,
        contentBase64,
        description: descInput.trim(),
      })
      setPickedFile(undefined)
      setDescInput('')
      if (fileRef.current) fileRef.current.value = ''
      setNotice(`已上传附件「${created.filename}」（${formatBytes(created.bytes)}）。`)
      if (tab === 'active') {
        await loadPage(0, false)
      } else {
        setTab('active')
      }
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '上传附件失败。'))
    } finally {
      setUploading(false)
    }
  }

  async function saveEdit() {
    if (!editing || savingEdit || readOnly) return
    const nameErr = validateAttachmentFilename(editing.filename)
    if (nameErr) {
      setError(nameErr)
      return
    }
    setSavingEdit(true)
    setError('')
    setNotice('')
    try {
      const updated = await updateAttachment(root, editing.id, {
        expectedVersion: editing.version,
        filename: editing.filename.trim(),
        description: editing.description,
      })
      setItems(prev => prev.map(it => it.id === updated.id ? updated : it))
      setEditing(undefined)
      setNotice(`已更新附件「${updated.filename}」。`)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      if (code === 'ATTACHMENT_CHANGED') {
        try {
          const latest = await getAttachment(root, editing.id)
          setItems(prev => prev.map(it => it.id === latest.id ? latest : it))
          setEditing({ ...editing, version: latest.version, conflictLatest: latest })
          setError('该附件已在其他页面更新。下方保留了你的输入，并展示了最新保存的版本，请核对后再决定是否覆盖保存。')
        } catch {
          setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '保存失败。'))
        }
      } else {
        setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '更新附件信息失败。'))
      }
    } finally {
      setSavingEdit(false)
    }
  }

  async function toggleArchive(item: AttachmentRecord, archived: boolean) {
    setError('')
    setNotice('')
    try {
      const updated = await setAttachmentArchived(root, item.id, item.version, archived)
      if (editing?.id === item.id) setEditing(undefined)
      setEmptyPreview(undefined)
      setNotice(archived ? `已将「${updated.filename}」移入回收站，可随时恢复。` : `已恢复附件「${updated.filename}」。`)
      await loadPage(0, false)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      await loadPage(0, false)
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '操作失败。'))
    }
  }

  async function handleDownload(item: AttachmentRecord) {
    setError('')
    try {
      await downloadAttachmentContent(projectId, item)
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '下载附件失败。'))
    }
  }

  function requestPurgeItem(item: AttachmentRecord) {
    if (purging || readOnly) return
    setConfirmReq({
      title: '彻底删除附件',
      message: `永久删除「${item.filename}」（${formatBytes(item.bytes)}）？此操作不可撤销，删除后不再计入下次单世界导出容量。`,
      confirmLabel: '确认彻底删除',
      cancelLabel: '取消',
      onConfirm: () => {
        void (async () => {
          setPurging(true)
          setError('')
          setNotice('')
          setEmptyPreview(undefined)
          try {
            const res = await purgeAttachment(root, item.id, item.version)
            setNotice(`已彻底删除「${item.filename}」，释放 ${formatBytes(res.releasedBytes)}。`)
            await loadPage(0, false)
            onChanged?.()
          } catch (err) {
            const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
            await loadPage(0, false)
            setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '彻底删除附件失败。'))
          } finally {
            setPurging(false)
          }
        })()
      },
    })
  }

  async function openOwnerEmptyPreview() {
    if (purging || readOnly) return
    setPurging(true)
    setError('')
    setNotice('')
    try {
      const filter: AttachmentTrashFilter = { ownerType, ownerId: scopedOwnerId, role: 'attachment' }
      const data = await previewAttachmentTrash(root, filter)
      if (data.count === 0) {
        setEmptyPreview(undefined)
        await loadPage(0, false)
        setNotice('此处附件回收站已为空。')
      } else {
        setEmptyPreview(data)
      }
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '无法预览清空范围。'))
    } finally {
      setPurging(false)
    }
  }

  async function confirmOwnerEmpty() {
    if (!emptyPreview || purging || readOnly) return
    setPurging(true)
    setError('')
    setNotice('')
    try {
      const filter: AttachmentTrashFilter = { ownerType, ownerId: scopedOwnerId, role: 'attachment' }
      const res = await emptyAttachmentTrash(root, filter, emptyPreview.token)
      setEmptyPreview(undefined)
      setNotice(`已清空 ${res.purged} 件附件，释放 ${formatBytes(res.releasedBytes)}（下次导出不再计入）。`)
      await loadPage(0, false)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setEmptyPreview(undefined)
      await loadPage(0, false)
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '清空失败，请重新预览后再试。'))
    } finally {
      setPurging(false)
    }
  }

  return <section className="v05-attachments" aria-label={title}>
    <div className="v05-attachments-head">
      <h3>{title}{loaded ? ` · ${total}` : ''}</h3>
      <div className="wrap">
        {tab === 'trash' && total > 0 && !readOnly && (
          <button type="button" className="v11-danger-btn" disabled={purging} onClick={() => void openOwnerEmptyPreview()}>
            清空此处回收站
          </button>
        )}
        <div className="switch" role="group" aria-label="附件状态筛选">
          <button type="button" aria-pressed={tab === 'active'} onClick={() => setTab('active')}>当前附件</button>
          <button type="button" aria-pressed={tab === 'trash'} onClick={() => setTab('trash')}>回收站</button>
        </div>
      </div>
    </div>

    {tab === 'trash' && emptyPreview && !readOnly && <div className="v11-danger-box" style={{ marginTop: 0 }} role="region" aria-label="确认清空此处附件回收站">
      <h4>确认清空此处附件回收站</h4>
      <p>
        即将永久删除此位置回收站中的全部 <strong>{emptyPreview.count}</strong> 件附件，释放 <strong>{formatBytes(emptyPreview.releasedBytes)}</strong>（不可撤销；释放容量将在下次单世界导出预检中体现）。
      </p>
      <div className="wrap">
        <button type="button" className="v11-danger-solid" disabled={purging} onClick={() => void confirmOwnerEmpty()}>
          {purging ? '正在清空…' : '确认清空附件回收站'}
        </button>
        <button type="button" disabled={purging} onClick={() => setEmptyPreview(undefined)}>取消</button>
      </div>
    </div>}

    {!readOnly && tab === 'active' && <div className="v05-upload-bar">
      <div className="v05-upload-grid">
        <label>添加本地附件（PNG / JPG / WebP / PDF / TXT，单件最大 {formatBytes(maxBytes)}）
          <input
            ref={fileRef}
            type="file"
            accept={ALL_ACCEPT}
            disabled={uploading}
            onChange={e => {
              setError('')
              const f = e.target.files?.[0]
              if (!f) { setPickedFile(undefined); return }
              const check = validateAttachmentFile(f, 'attachment', maxBytes)
              if (!check.ok) {
                setError(check.message)
                setPickedFile(undefined)
                if (fileRef.current) fileRef.current.value = ''
                return
              }
              setPickedFile(f)
            }}
          />
        </label>
        <label>附件说明（可选）
          <input
            type="text"
            maxLength={MAX_ATTACHMENT_DESC_LEN}
            placeholder="例如：立绘草稿、地图扫描件、设定备忘"
            disabled={uploading}
            value={descInput}
            onChange={e => setDescInput(e.target.value)}
          />
        </label>
      </div>
      <div className="wrap between">
        <small style={{ color: 'var(--muted)' }}>
          {pickedFile ? `待上传：${pickedFile.name}（${formatBytes(pickedFile.size)}）` : '选择文件后点击上传，文件保存在本机数据库中，支持离线备份与导出。'}
        </small>
        <button type="button" className="primary" disabled={!pickedFile || uploading} onClick={() => void handleUpload()}>
          {uploading ? '正在上传…' : '上传附件'}
        </button>
      </div>
    </div>}

    {notice && <div className="v05-slot-notice" role="status">
      <span>{notice}</span>
      <button type="button" className="quiet" onClick={() => setNotice('')}>关闭</button>
    </div>}
    {error && <div className="v05-slot-alert" role="alert">
      <strong>附件提示</strong>
      <p>{error}</p>
    </div>}

    {!loaded ? <p role="status">正在读取附件…</p> : items.length ? <>
      <ul className="v05-file-list">
        {items.map(item => {
          const tag = mimeTag(item.mime)
          const isEditingThis = editing?.id === item.id
          const isDeleted = !!item.archivedAt
          return <li key={item.id} className={'v05-file-row' + (isDeleted ? ' deleted' : '')}>
            <div className="v05-file-main">
              {!isDeleted && isImageMime(item.mime) ? (
                <button
                  type="button"
                  className="v05-thumb-btn"
                  aria-label={'预览图片 ' + item.filename}
                  onClick={() => setLightboxItem(item)}
                >
                  <img src={attachmentContentUrl(projectId, item.id, true)} alt={item.filename} loading="lazy" />
                </button>
              ) : (
                <span className="v05-mime-badge" data-kind={tag.kind} aria-hidden="true">{tag.text}</span>
              )}
              <div className="v05-file-info">
                <span className="v05-file-name">{item.filename}</span>
                <div className="v05-file-meta">
                  <span className="v05-pill">{mimeShortLabels[item.mime] ?? item.mime}</span>
                  <span>{formatBytes(item.bytes)}</span>
                  {pro && <span>v{item.version} · {item.sha256.slice(0, 8)}</span>}
                  {isDeleted && <span className="v05-pill danger">已删除</span>}
                </div>
                {item.description && <p className="v05-file-desc">{item.description}</p>}
              </div>
              <div className="wrap">
                {!isDeleted && isImageMime(item.mime) && (
                  <button type="button" className="quiet" onClick={() => setLightboxItem(item)}>预览</button>
                )}
                {!isDeleted && (
                  <button type="button" className="quiet" onClick={() => void handleDownload(item)}>下载</button>
                )}
                {!isDeleted && !readOnly && (
                  <button type="button" className="quiet" onClick={() => {
                    setError('')
                    setEditing(isEditingThis ? undefined : {
                      id: item.id,
                      version: item.version,
                      filename: item.filename,
                      description: item.description,
                    })
                  }}>{isEditingThis ? '收起编辑' : '改名/说明'}</button>
                )}
                {!isDeleted && !readOnly && (
                  <button type="button" className="quiet" onClick={() => setConfirmReq({
                    title: '删除附件',
                    message: `删除附件「${item.filename}」？删除后将移入回收站，可随时恢复。`,
                    confirmLabel: '确认删除',
                    cancelLabel: '取消',
                    onConfirm: () => { void toggleArchive(item, true) },
                  })}>删除</button>
                )}
                {isDeleted && !readOnly && <>
                  <button type="button" className="primary" disabled={purging} onClick={() => void toggleArchive(item, false)}>恢复附件</button>
                  <button type="button" className="v11-danger-btn" disabled={purging} onClick={() => requestPurgeItem(item)}>彻底删除</button>
                </>}
              </div>
            </div>

            {isEditingThis && editing && <div className="v05-file-edit">
              {editing.conflictLatest && <div className="v05-slot-alert" role="alert">
                <strong>检测到其他页面的较新保存（v{editing.conflictLatest.version}）</strong>
                <p>最新文件名：{editing.conflictLatest.filename}</p>
                <p>最新说明：{editing.conflictLatest.description || '（无说明）'}</p>
                <div className="wrap">
                  <button type="button" onClick={() => setEditing({
                    id: editing.id,
                    version: editing.conflictLatest!.version,
                    filename: editing.conflictLatest!.filename,
                    description: editing.conflictLatest!.description,
                  })}>采用最新信息</button>
                </div>
              </div>}
              <label>文件名
                <input
                  maxLength={MAX_ATTACHMENT_NAME_LEN}
                  value={editing.filename}
                  onChange={e => setEditing({ ...editing, filename: e.target.value })}
                />
              </label>
              <label>说明
                <textarea
                  rows={2}
                  maxLength={MAX_ATTACHMENT_DESC_LEN}
                  value={editing.description}
                  onChange={e => setEditing({ ...editing, description: e.target.value })}
                />
              </label>
              <div className="wrap">
                <button type="button" className="primary" disabled={savingEdit} onClick={() => void saveEdit()}>
                  {savingEdit ? '保存中…' : editing.conflictLatest ? '以我的修改覆盖保存' : '保存修改'}
                </button>
                <button type="button" onClick={() => setEditing(undefined)}>取消</button>
              </div>
            </div>}
          </li>
        })}
      </ul>
      {items.length < total && (
        <div className="wrap">
          <button type="button" disabled={loadingMore} onClick={() => void loadPage(items.length, true)}>
            {loadingMore ? '正在加载…' : `加载更多（已显示 ${items.length} / 共 ${total}）`}
          </button>
        </div>
      )}
    </> : <p style={{ margin: 0, color: 'var(--muted)' }}>{tab === 'active' ? '暂无附件。' : '回收站中暂无已删除附件。'}</p>}

    <ImageLightbox projectId={projectId} item={lightboxItem} onClose={() => setLightboxItem(undefined)} onDownload={item => void handleDownload(item)} />
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </section>
}

export function AttachmentsLibraryView({
  projectId,
  root,
  overview,
  capabilities,
  capabilitiesReady,
  readOnly,
  pro,
  onOpenWorld,
  onOpenEntity,
  onOpenDocument,
  onOpenEvent,
  onOpenNovel,
  onChanged,
}: {
  projectId: string
  root: string
  overview: ProjectOverview
  capabilities?: V05Capabilities
  capabilitiesReady: boolean
  publicMode?: boolean
  readOnly: boolean
  pro: boolean
  onOpenWorld: () => void
  onOpenEntity: (id: string) => void
  onOpenDocument: (id: string) => void
  onOpenEvent: (id: string) => void
  onOpenNovel: (id: string) => void
  onChanged?: () => void
}) {
  const reqIdRef = useRef(0)
  const [ownerFilter, setOwnerFilter] = useState<'all' | AttachmentOwnerType>('all')
  const [roleFilter, setRoleFilter] = useState<'all' | AttachmentRole>('all')
  const [archivedFilter, setArchivedFilter] = useState<'false' | 'true' | 'all'>('false')
  const [items, setItems] = useState<AttachmentRecord[]>([])
  const [total, setTotal] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [editing, setEditing] = useState<EditState>()
  const [savingEdit, setSavingEdit] = useState(false)
  const [purging, setPurging] = useState(false)
  const [emptyPreview, setEmptyPreview] = useState<{ filter: AttachmentTrashFilter; data: AttachmentTrashPreview }>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [lightboxItem, setLightboxItem] = useState<AttachmentRecord>()
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  async function loadPage(offset: number, append: boolean) {
    if (!capabilities) return
    const reqId = ++reqIdRef.current
    if (append) setLoadingMore(true)
    try {
      const res = await listAttachments(root, {
        ownerType: ownerFilter === 'all' ? undefined : ownerFilter,
        role: roleFilter === 'all' ? undefined : roleFilter,
        archived: archivedFilter,
        limit: 25,
        offset,
      })
      if (reqId !== reqIdRef.current) return
      setItems(prev => {
        if (!append) return res.items
        const seen = new Set(prev.map(i => i.id))
        return [...prev, ...res.items.filter(i => !seen.has(i.id))]
      })
      setTotal(res.total)
      setLoaded(true)
    } catch (err) {
      if (reqId !== reqIdRef.current) return
      setLoaded(true)
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '读取附件库失败。'))
    } finally {
      if (reqId === reqIdRef.current) setLoadingMore(false)
    }
  }

  useEffect(() => {
    setItems([])
    setTotal(0)
    setLoaded(false)
    setError('')
    setEditing(undefined)
    setEmptyPreview(undefined)
    if (capabilities) void loadPage(0, false)
    return () => { reqIdRef.current += 1 }
  }, [root, ownerFilter, roleFilter, archivedFilter, capabilities?.api])

  if (!capabilitiesReady) {
    return <section className="v05-attachments" aria-label="附件与媒体库">
      <p role="status">正在检查本机附件能力…</p>
    </section>
  }
  if (!capabilities) {
    return <section className="v05-attachments" aria-label="附件与媒体库">
      <p>当前本地服务版本尚未启用附件与封面功能，其余世界观创作功能均可正常使用。</p>
    </section>
  }

  function ownerDisplay(item: AttachmentRecord) {
    if (item.ownerType === 'world') return overview.project.name
    if (item.ownerType === 'entity' && item.ownerId) {
      return overview.entities.some(e => e.id === item.ownerId)
        ? distinguish(overview.entities, item.ownerId)
        : '资料 ' + item.ownerId.slice(0, 8)
    }
    return ownerTypeLabels[item.ownerType] + (item.ownerId ? ' · ' + item.ownerId.slice(0, 8) : '')
  }

  function openOwner(item: AttachmentRecord) {
    if (item.ownerType === 'world') { onOpenWorld(); return }
    if (!item.ownerId) return
    if (item.ownerType === 'entity') onOpenEntity(item.ownerId)
    else if (item.ownerType === 'document') onOpenDocument(item.ownerId)
    else if (item.ownerType === 'event') onOpenEvent(item.ownerId)
    else if (item.ownerType === 'novel') onOpenNovel(item.ownerId)
  }

  async function saveEdit() {
    if (!editing || savingEdit || readOnly) return
    const nameErr = validateAttachmentFilename(editing.filename)
    if (nameErr) { setError(nameErr); return }
    setSavingEdit(true)
    setError('')
    try {
      const updated = await updateAttachment(root, editing.id, {
        expectedVersion: editing.version,
        filename: editing.filename.trim(),
        description: editing.description,
      })
      setItems(prev => prev.map(it => it.id === updated.id ? updated : it))
      setEditing(undefined)
      setNotice(`已保存「${updated.filename}」。`)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      if (code === 'ATTACHMENT_CHANGED') {
        try {
          const latest = await getAttachment(root, editing.id)
          setItems(prev => prev.map(it => it.id === latest.id ? latest : it))
          setEditing({ ...editing, version: latest.version, conflictLatest: latest })
          setError('该附件已在其他页面更新，已载入最新内容供核对。')
        } catch {
          setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '保存失败。'))
        }
      } else {
        setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '保存失败。'))
      }
    } finally {
      setSavingEdit(false)
    }
  }

  async function toggleArchive(item: AttachmentRecord, archived: boolean) {
    setError('')
    setNotice('')
    try {
      const updated = await setAttachmentArchived(root, item.id, item.version, archived)
      if (editing?.id === item.id) setEditing(undefined)
      setEmptyPreview(undefined)
      setNotice(archived ? `已将「${updated.filename}」移入回收站。` : `已恢复「${updated.filename}」。`)
      await loadPage(0, false)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      await loadPage(0, false)
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '操作失败。'))
    }
  }

  async function handleDownload(item: AttachmentRecord) {
    setError('')
    try {
      await downloadAttachmentContent(projectId, item)
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '下载失败。'))
    }
  }

  function currentTrashFilter(): AttachmentTrashFilter {
    return {
      ownerType: ownerFilter === 'all' ? undefined : ownerFilter,
      role: roleFilter === 'all' ? undefined : roleFilter,
    }
  }

  function describeTrashScope(filter: AttachmentTrashFilter): string {
    const parts: string[] = []
    if (filter.ownerType) parts.push(`归属：${ownerTypeLabels[filter.ownerType]}`)
    if (filter.role) parts.push(`用途：${roleLabels[filter.role]}`)
    return parts.length ? `当前筛选条件（${parts.join('、')}）下的全部已删除文件` : '当前世界观回收站中的全部已删除附件、头像与封面'
  }

  function requestPurgeLibraryItem(item: AttachmentRecord) {
    if (purging || readOnly) return
    setConfirmReq({
      title: '彻底删除附件',
      message: `永久删除「${item.filename}」（${formatBytes(item.bytes)}）？此操作不可撤销，删除后不再计入下次单世界导出容量。`,
      confirmLabel: '确认彻底删除',
      cancelLabel: '取消',
      onConfirm: () => {
        void (async () => {
          setPurging(true)
          setError('')
          setNotice('')
          setEmptyPreview(undefined)
          try {
            const res = await purgeAttachment(root, item.id, item.version)
            setNotice(`已彻底删除「${item.filename}」，释放 ${formatBytes(res.releasedBytes)}。`)
            await loadPage(0, false)
            onChanged?.()
          } catch (err) {
            const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
            await loadPage(0, false)
            setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '彻底删除失败。'))
          } finally {
            setPurging(false)
          }
        })()
      },
    })
  }

  async function openLibraryEmptyPreview() {
    if (purging || readOnly) return
    const filter = currentTrashFilter()
    setPurging(true)
    setError('')
    setNotice('')
    try {
      const data = await previewAttachmentTrash(root, filter)
      if (data.count === 0) {
        setEmptyPreview(undefined)
        setNotice(`${describeTrashScope(filter)}已为空，无需清理。`)
      } else {
        setEmptyPreview({ filter, data })
      }
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '无法获取清空预览。'))
    } finally {
      setPurging(false)
    }
  }

  async function confirmLibraryEmpty() {
    if (!emptyPreview || purging || readOnly) return
    setPurging(true)
    setError('')
    setNotice('')
    try {
      const res = await emptyAttachmentTrash(root, emptyPreview.filter, emptyPreview.data.token)
      setEmptyPreview(undefined)
      setNotice(`已彻底清理 ${res.purged} 件文件，释放 ${formatBytes(res.releasedBytes)}（下次导出预检将扣除该部分体积）。`)
      await loadPage(0, false)
      onChanged?.()
    } catch (err) {
      const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
      setEmptyPreview(undefined)
      await loadPage(0, false)
      setError(friendlyAttachmentError(code, err instanceof Error ? err.message : '清空附件回收站失败，请重新预览后再试。'))
    } finally {
      setPurging(false)
    }
  }

  return <div className="v03-shell">
    <section className="v05-attachments" style={{ marginTop: 0 }} aria-label="附件筛选与管理">
      <div className="v05-attachments-head">
        <h2>全部附件与媒体{loaded ? ` · ${total}` : ''}</h2>
        <div className="wrap">
          {!readOnly && (archivedFilter === 'true' || archivedFilter === 'all') && (
            <button type="button" className="v11-danger-btn" disabled={purging} onClick={() => void openLibraryEmptyPreview()}>
              {ownerFilter === 'all' && roleFilter === 'all' ? '清空附件回收站' : '清空当前筛选回收站'}
            </button>
          )}
          <button type="button" className="quiet" onClick={() => void loadPage(0, false)}>刷新列表</button>
        </div>
      </div>
      <div className="v05-filter-grid">
        <label>归属类型
          <select value={ownerFilter} onChange={e => setOwnerFilter(e.target.value as typeof ownerFilter)}>
            <option value="all">全部归属</option>
            {(Object.entries(ownerTypeLabels) as [AttachmentOwnerType, string][]).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </label>
        <label>文件用途
          <select value={roleFilter} onChange={e => setRoleFilter(e.target.value as typeof roleFilter)}>
            <option value="all">全部用途</option>
            {(Object.entries(roleLabels) as [AttachmentRole, string][]).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </label>
        <label>显示状态
          <select value={archivedFilter} onChange={e => setArchivedFilter(e.target.value as typeof archivedFilter)}>
            <option value="false">使用中</option>
            <option value="true">回收站</option>
            <option value="all">全部（含回收站）</option>
          </select>
        </label>
      </div>

      {emptyPreview && !readOnly && <div className="v11-danger-box" style={{ marginTop: 0 }} role="region" aria-label="确认清空附件回收站">
        <h4>确认清空附件回收站</h4>
        <p>
          清理范围：{describeTrashScope(emptyPreview.filter)}。
          共将永久删除 <strong>{emptyPreview.data.count}</strong> 件文件（包含所有分页中的匹配项），预计释放 <strong>{formatBytes(emptyPreview.data.releasedBytes)}</strong>。
          此操作不可撤销；清理后不再计入下次单世界导出容量（SQLite 将复用空闲页，可通过首页导出预检核对最新容量）。
        </p>
        <div className="wrap">
          <button type="button" className="v11-danger-solid" disabled={purging} onClick={() => void confirmLibraryEmpty()}>
            {purging ? '正在清空…' : '确认清空附件回收站'}
          </button>
          <button type="button" disabled={purging} onClick={() => setEmptyPreview(undefined)}>取消</button>
        </div>
      </div>}

      {notice && <div className="v05-slot-notice" role="status">
        <span>{notice}</span>
        <button type="button" className="quiet" onClick={() => setNotice('')}>关闭</button>
      </div>}
      {error && <div className="v05-slot-alert" role="alert">
        <strong>附件库提示</strong>
        <p>{error}</p>
      </div>}

      {!loaded ? <p role="status">正在读取附件库…</p> : items.length ? <>
        <ul className="v05-file-list">
          {items.map(item => {
            const tag = mimeTag(item.mime)
            const isDeleted = !!item.archivedAt
            const isEditingThis = editing?.id === item.id
            return <li key={item.id} className={'v05-file-row' + (isDeleted ? ' deleted' : '')}>
              <div className="v05-file-main">
                {!isDeleted && isImageMime(item.mime) ? (
                  <button
                    type="button"
                    className="v05-thumb-btn"
                    aria-label={'预览图片 ' + item.filename}
                    onClick={() => setLightboxItem(item)}
                  >
                    <img src={attachmentContentUrl(projectId, item.id, true)} alt={item.filename} loading="lazy" />
                  </button>
                ) : (
                  <span className="v05-mime-badge" data-kind={tag.kind} aria-hidden="true">{tag.text}</span>
                )}
                <div className="v05-file-info">
                  <span className="v05-file-name">{item.filename}</span>
                  <div className="v05-file-meta">
                    <span className="v05-pill accent">{roleLabels[item.role]}</span>
                    <span className="v05-pill">{ownerTypeLabels[item.ownerType]}</span>
                    <span>{formatBytes(item.bytes)}</span>
                    {pro && <span>v{item.version} · {item.sha256.slice(0, 8)}</span>}
                    {isDeleted && <span className="v05-pill danger">已删除</span>}
                  </div>
                  {item.description && <p className="v05-file-desc">{item.description}</p>}
                  <div>
                    <button type="button" className="quiet" style={{ padding: '2px 0', fontSize: 13 }} onClick={() => openOwner(item)}>
                      归属：{ownerDisplay(item)} →
                    </button>
                  </div>
                </div>
                <div className="wrap">
                  {!isDeleted && isImageMime(item.mime) && (
                    <button type="button" className="quiet" onClick={() => setLightboxItem(item)}>预览</button>
                  )}
                  {!isDeleted && (
                    <button type="button" className="quiet" onClick={() => void handleDownload(item)}>下载</button>
                  )}
                  {!isDeleted && !readOnly && (
                    <button type="button" className="quiet" onClick={() => {
                      setError('')
                      setEditing(isEditingThis ? undefined : {
                        id: item.id,
                        version: item.version,
                        filename: item.filename,
                        description: item.description,
                      })
                    }}>{isEditingThis ? '收起' : '改名/说明'}</button>
                  )}
                  {!isDeleted && !readOnly && (
                    <button type="button" className="quiet" onClick={() => setConfirmReq({
                      title: '删除附件',
                      message: `将「${item.filename}」移入回收站？文件正文会保留，可随时恢复。`,
                      confirmLabel: '确认删除',
                      cancelLabel: '取消',
                      onConfirm: () => { void toggleArchive(item, true) },
                    })}>删除</button>
                  )}
                  {isDeleted && !readOnly && <>
                    <button type="button" className="primary" disabled={purging} onClick={() => void toggleArchive(item, false)}>恢复</button>
                    <button type="button" className="v11-danger-btn" disabled={purging} onClick={() => requestPurgeLibraryItem(item)}>彻底删除</button>
                  </>}
                </div>
              </div>

              {isEditingThis && editing && <div className="v05-file-edit">
                {editing.conflictLatest && <div className="v05-slot-alert" role="alert">
                  <strong>检测到其他页面的较新保存（v{editing.conflictLatest.version}）</strong>
                  <p>最新文件名：{editing.conflictLatest.filename}</p>
                  <p>最新说明：{editing.conflictLatest.description || '（无说明）'}</p>
                  <button type="button" onClick={() => setEditing({
                    id: editing.id,
                    version: editing.conflictLatest!.version,
                    filename: editing.conflictLatest!.filename,
                    description: editing.conflictLatest!.description,
                  })}>采用最新信息</button>
                </div>}
                <label>文件名
                  <input maxLength={MAX_ATTACHMENT_NAME_LEN} value={editing.filename} onChange={e => setEditing({ ...editing, filename: e.target.value })} />
                </label>
                <label>说明
                  <textarea rows={2} maxLength={MAX_ATTACHMENT_DESC_LEN} value={editing.description} onChange={e => setEditing({ ...editing, description: e.target.value })} />
                </label>
                <div className="wrap">
                  <button type="button" className="primary" disabled={savingEdit} onClick={() => void saveEdit()}>
                    {savingEdit ? '保存中…' : editing.conflictLatest ? '以我的修改覆盖保存' : '保存修改'}
                  </button>
                  <button type="button" onClick={() => setEditing(undefined)}>取消</button>
                </div>
              </div>}
            </li>
          })}
        </ul>
        {items.length < total && (
          <div className="wrap">
            <button type="button" disabled={loadingMore} onClick={() => void loadPage(items.length, true)}>
              {loadingMore ? '正在加载…' : `加载更多（已显示 ${items.length} / 共 ${total}）`}
            </button>
          </div>
        )}
      </> : <p style={{ margin: 0, color: 'var(--muted)' }}>当前筛选条件下没有附件。</p>}
    </section>

    <OwnerAttachments
      projectId={projectId}
      root={root}
      ownerType="world"
      title="快速上传世界级附件"
      capabilities={capabilities}
      readOnly={readOnly}
      pro={pro}
      onChanged={() => {
        setEmptyPreview(undefined)
        void loadPage(0, false)
        onChanged?.()
      }}
    />

    <ImageLightbox projectId={projectId} item={lightboxItem} onClose={() => setLightboxItem(undefined)} onDownload={item => void handleDownload(item)} />
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </div>
}
