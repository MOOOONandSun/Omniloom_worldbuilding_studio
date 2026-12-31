import { useEffect, useRef, useState } from 'react'
import type { ProjectOverview } from '../../shared/projects'
import { RequestError } from '../api'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import {
  attachmentContentUrl,
  downloadAttachmentContent,
  getAttachment,
  listAttachments,
  setAttachmentArchived,
  updateAttachment,
} from './api'
import {
  formatBytes,
  friendlyAttachmentError,
  isImageMime,
  MAX_ATTACHMENT_DESC_LEN,
  MAX_ATTACHMENT_NAME_LEN,
  ownerTypeLabels,
  roleLabels,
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
import { ImageLightbox, mimeTag, OwnerAttachments } from './attachments'
import type { AttachmentEditState } from './attachments'
import '../v03/v03.css'
import './v05.css'
import '../v11/v11.css'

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
  const [editing, setEditing] = useState<AttachmentEditState>()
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
