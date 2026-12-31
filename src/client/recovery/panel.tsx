import { useEffect, useMemo, useRef, useState } from 'react'
import type { BackupList, BackupProject, BackupRecord, RestorePreview, RestoreResult } from '../../shared/backups'
import type { Project } from '../../shared/projects'
import { formatErrorMessage, parseErrorResponse, RequestError, studioFetch } from '../api'
import { distinguish } from '../guide'
import type { Run } from '../main'
import type { ProjectImportResult } from '../v03/types'
import { downloadProjectExport, fetchExportPreview, importProjectBinary, previewProjectImportBinary } from '../v05/api'
import {
  formatBytes,
  formatCount,
  friendlyTransferError,
  MAX_PROJECT_TRANSFER_BYTES,
} from '../v05/types'
import type { ExportPreview, ProjectImportPreview } from '../v05/types'
import { confirmBackupDelete, previewBackupDelete } from '../v11/api'
import type { BackupDeletePreview } from '../v11/types'
import {
  classifyStorageUsageError,
  fetchStorageUsage,
  formatStorageFileCell,
} from './storage-usage'
import type { StorageUsage, StorageUsageErrorState } from './storage-usage'
import './panel.css'
import '../v11/v11.css'

async function backupRequest<T>(path: string, body?: object, timeoutMs = 180_000): Promise<T> {
  let response: Response
  try {
    response = await studioFetch('/api/backups' + path, body, body !== undefined ? 'POST' : 'GET', AbortSignal.timeout(timeoutMs))
  } catch (err) {
    if (err instanceof RequestError) throw err
    throw new RequestError('TRANSFER_UNCERTAIN', '备份操作超时或连接中断，请先刷新列表核对结果后再操作。')
  }
  if (!response.ok) {
    throw await parseErrorResponse(response, '操作失败，请检查备份和磁盘空间。', true)
  }
  const result = await response.json().catch(() => null)
  if (!result) throw new RequestError('INVALID_RESPONSE', '服务返回了无法解析的备份信息。')
  return result as T
}

function Scope({ title, projects, pro }: { title: string; projects: BackupProject[]; pro: boolean }) {
  const rows = useMemo(() => projects.map(p => ({ id: p.id, label: p.name })), [projects])
  return <section>
    <h3>{title} · {projects.length} 个世界观</h3>
    {!projects.length && <p>空库</p>}
    {projects.map(project => <p key={project.id}>
      <b>{distinguish(rows, project.id)}</b>{pro && <> · {project.id.slice(0, 8)}</>}<br />
      {project.entities} 个资料 · {project.documents} 篇文档 · {project.events} 个事件
    </p>)}
  </section>
}

interface TransferErrorState {
  code: string
  summary: string
  hint?: string
  suggestBackup?: boolean
}

function sumCounts(counts: Record<string, number>): number {
  let total = 0
  for (const value of Object.values(counts)) {
    if (Number.isFinite(value) && value > 0) total += value
  }
  return total
}

export function BackupPanel({
  projects,
  pro,
  publicMode = false,
  spaceScope = 'local',
  restoredElsewhere = false,
  run,
  refresh,
  onOpenProject,
  onRestored,
}: {
  projects: Project[]
  pro: boolean
  publicMode?: boolean
  spaceScope?: string
  restoredElsewhere?: boolean
  run: Run
  refresh: () => Promise<void>
  onOpenProject?: (projectId: string) => void
  onRestored?: () => void
}) {
  const [panelOpen, setPanelOpen] = useState(false)
  const [backups, setBackups] = useState<BackupList>()
  const [preview, setPreview] = useState<RestorePreview>()
  const [confirmation, setConfirmation] = useState('')
  const [deletePreview, setDeletePreview] = useState<BackupDeletePreview>()
  const [deleteConfirm, setDeleteConfirm] = useState('')
  const [deletingBackup, setDeletingBackup] = useState(false)
  const [selected, select] = useState('')
  const [result, setResult] = useState<RestoreResult>()
  const [backupNotice, setBackupNotice] = useState('')
  const [backupError, setBackupError] = useState<TransferErrorState>()

  // Export preview & streaming download state
  const [exportPreview, setExportPreview] = useState<ExportPreview>()
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewUnsupported, setPreviewUnsupported] = useState(false)
  const [previewNonce, setPreviewNonce] = useState(0)
  const [exportError, setExportError] = useState<TransferErrorState>()
  const [exportStatus, setExportStatus] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState<{ loaded: number; total: number | null }>()
  const exportAbortRef = useRef<AbortController | null>(null)

  // Raw binary check & import state
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [importMode, setImportMode] = useState<'idle' | 'checking' | 'importing'>('idle')
  const [importProgress, setImportProgress] = useState<{ phase: 'uploading' | 'processing'; loaded: number; total: number }>()
  const [importPreview, setImportPreview] = useState<{ file: File; summary: ProjectImportPreview }>()
  const [importError, setImportError] = useState<TransferErrorState & { mode: 'preview' | 'import' }>()
  const [imported, setImported] = useState<ProjectImportResult>()
  const [importRefreshError, setImportRefreshError] = useState('')
  const [refreshingList, setRefreshingList] = useState(false)
  const importAbortRef = useRef<AbortController | null>(null)
  const importOpIdRef = useRef(0)
  const importInput = useRef<HTMLInputElement>(null)
  const backupHeadingRef = useRef<HTMLHeadingElement>(null)
  const importBusy = importMode !== 'idle'

  // 12.5 Read-only storage usage state (loaded on demand when panel opens, never polled)
  const [storageUsage, setStorageUsage] = useState<StorageUsage>()
  const [storageLoading, setStorageLoading] = useState(false)
  const [storageError, setStorageError] = useState<StorageUsageErrorState>()
  const usageAbortRef = useRef<AbortController | null>(null)
  const usageReqIdRef = useRef(0)

  const projectRows = useMemo(() => projects.map(p => ({ id: p.id, label: p.name })), [projects])
  const projectId = projects.some(item => item.id === selected) ? selected : projects[0]?.id

  useEffect(() => () => {
    exportAbortRef.current?.abort()
    importAbortRef.current?.abort()
    usageAbortRef.current?.abort()
    importOpIdRef.current += 1
    usageReqIdRef.current += 1
  }, [])

  useEffect(() => {
    if (!restoredElsewhere) return
    importOpIdRef.current += 1
    importAbortRef.current?.abort()
    importAbortRef.current = null
    exportAbortRef.current?.abort()
    exportAbortRef.current = null
    usageReqIdRef.current += 1
    usageAbortRef.current?.abort()
    usageAbortRef.current = null
    setExporting(false)
    setExportProgress(undefined)
    setExportPreview(undefined)
    setExportError(undefined)
    setExportStatus('')
    setStorageLoading(false)
    setStorageUsage(undefined)
    setStorageError({
      kind: 'restored',
      message: '服务已重启或整库已恢复，已清除过期的空间统计；请先保留草稿再重新载入工作台。',
    })
    setImportMode('idle')
    setImportProgress(undefined)
    setImportPreview(undefined)
    setPreview(undefined)
    setConfirmation('')
    setDeletePreview(undefined)
    setDeleteConfirm('')
  }, [restoredElsewhere])

  function loadStorageUsage() {
    if (restoredElsewhere) return
    usageAbortRef.current?.abort()
    const controller = new AbortController()
    usageAbortRef.current = controller
    const reqId = ++usageReqIdRef.current
    setStorageLoading(true)
    setStorageError(undefined)
    fetchStorageUsage(controller.signal).then(
      data => {
        if (reqId !== usageReqIdRef.current) return
        setStorageUsage(data)
        setStorageError(undefined)
        setStorageLoading(false)
      },
      err => {
        if (reqId !== usageReqIdRef.current || controller.signal.aborted) return
        const classified = classifyStorageUsageError(err)
        setStorageUsage(undefined)
        setStorageError(classified)
        setStorageLoading(false)
      },
    )
  }

  useEffect(() => {
    if (!panelOpen || restoredElsewhere) {
      usageAbortRef.current?.abort()
      usageAbortRef.current = null
      usageReqIdRef.current += 1
      setStorageLoading(false)
      return
    }
    loadStorageUsage()
  }, [panelOpen, restoredElsewhere])

  // Auto-load export preview when panel is open and selected project changes
  useEffect(() => {
    if (!panelOpen || !projectId || restoredElsewhere) {
      setExportPreview(undefined)
      setPreviewUnsupported(false)
      setExportError(undefined)
      return
    }
    let active = true
    const controller = new AbortController()
    setPreviewLoading(true)
    setPreviewUnsupported(false)
    setExportError(undefined)
    setExportPreview(undefined)
    fetchExportPreview(projectId, controller.signal).then(
      data => {
        if (!active) return
        setExportPreview(data)
        setPreviewLoading(false)
      },
      err => {
        if (!active || controller.signal.aborted) return
        setPreviewLoading(false)
        if (err instanceof RequestError && (err.status === 404 || err.code === 'NOT_FOUND') && err.code !== 'PROJECT_NOT_FOUND') {
          setPreviewUnsupported(true)
          return
        }
        const code = err instanceof RequestError ? err.code : 'REQUEST_FAILED'
        const msg = err instanceof Error ? err.message : '无法获取导出容量预检信息。'
        setExportError({ code, ...friendlyTransferError(code, msg, pro, 'export') })
      },
    )
    return () => {
      active = false
      controller.abort()
    }
  }, [panelOpen, projectId, pro, previewNonce, restoredElsewhere])

  function refreshExportPreview() {
    if (!projectId || previewLoading) return
    setPreviewNonce(n => n + 1)
  }

  function jumpToWholeBackup() {
    backupHeadingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    backupHeadingRef.current?.focus()
  }

  async function handleExportDownload() {
    if (!projectId || exporting) return
    const controller = new AbortController()
    exportAbortRef.current = controller
    setExporting(true)
    setExportError(undefined)
    setExportStatus('')
    setExportProgress({ loaded: 0, total: exportPreview?.bytes ?? null })
    try {
      const outcome = await downloadProjectExport(projectId, {
        signal: controller.signal,
        onProgress: progress => setExportProgress(progress),
      })
      setExportStatus(`已保存 ${outcome.filename}（${formatBytes(outcome.bytes)}）。请妥善保存在仓库以外的私有位置。`)
    } catch (err) {
      if (err instanceof RequestError && err.code === 'AUTH_REQUIRED') return
      const code = err instanceof RequestError ? err.code : 'TRANSFER_UNCERTAIN'
      const msg = err instanceof Error ? err.message : '导出失败，请重试。'
      setExportError({ code, ...friendlyTransferError(code, msg, pro) })
    } finally {
      exportAbortRef.current = null
      setExporting(false)
      setExportProgress(undefined)
    }
  }

  function cancelExport() {
    exportAbortRef.current?.abort()
  }

  function clearSelectedImportFile() {
    importOpIdRef.current += 1
    setSelectedFile(null)
    setImportPreview(undefined)
    setImportError(undefined)
    if (importInput.current) importInput.current.value = ''
  }

  function handleSelectImportFile(file: File | undefined) {
    if (importBusy) return
    importOpIdRef.current += 1
    setImportPreview(undefined)
    setImportError(undefined)
    setImported(undefined)
    setImportRefreshError('')

    if (!file) {
      setSelectedFile(null)
      return
    }
    if (file.size < 1) {
      setSelectedFile(null)
      setImportError({
        mode: 'preview',
        code: 'INVALID_PROJECT_IMPORT',
        summary: '所选文件为空（0 字节），无法检查或导入。',
        hint: '请重新选择有效的织界单世界 JSON 文件。',
      })
      if (importInput.current) importInput.current.value = ''
      return
    }
    if (file.size > MAX_PROJECT_TRANSFER_BYTES) {
      setSelectedFile(null)
      setImportError({
        mode: 'preview',
        code: 'PROJECT_TRANSFER_LIMIT',
        ...friendlyTransferError(
          'PROJECT_TRANSFER_LIMIT',
          `所选文件大小为 ${formatBytes(file.size)}，超过单世界导入上限（${formatBytes(MAX_PROJECT_TRANSFER_BYTES)}）。`,
          pro,
          'import',
        ),
      })
      if (importInput.current) importInput.current.value = ''
      return
    }
    setSelectedFile(file)
  }

  async function runImportCheck() {
    if (!selectedFile || importBusy || exporting) return
    const targetFile = selectedFile
    const opId = ++importOpIdRef.current
    const controller = new AbortController()
    importAbortRef.current = controller
    setImportMode('checking')
    setImportError(undefined)
    setImportPreview(undefined)
    setImported(undefined)
    setImportRefreshError('')
    setImportProgress({ phase: 'uploading', loaded: 0, total: targetFile.size })
    try {
      const summary = await previewProjectImportBinary(targetFile, {
        signal: controller.signal,
        onProgress: progress => {
          if (opId === importOpIdRef.current) setImportProgress(progress)
        },
      })
      if (opId !== importOpIdRef.current) return
      setImportPreview({ file: targetFile, summary })
    } catch (err) {
      if (opId !== importOpIdRef.current) return
      setImportPreview(undefined)
      if (err instanceof RequestError && err.code === 'AUTH_REQUIRED') return
      const code = err instanceof RequestError ? err.code : 'TRANSFER_UNCERTAIN'
      const msg = err instanceof Error ? err.message : '未能完成文件检查，请核对文件后重试。'
      setImportError({
        mode: 'preview',
        code,
        ...friendlyTransferError(code, msg, pro, 'preview'),
      })
    } finally {
      if (importAbortRef.current === controller) importAbortRef.current = null
      if (opId === importOpIdRef.current) {
        setImportMode('idle')
        setImportProgress(undefined)
      }
    }
  }

  async function runFormalImport() {
    if (!selectedFile || importBusy || exporting) return
    const targetFile = selectedFile
    const opId = ++importOpIdRef.current
    const controller = new AbortController()
    importAbortRef.current = controller
    setImportMode('importing')
    setImportPreview(undefined)
    setImportError(undefined)
    setImported(undefined)
    setImportRefreshError('')
    setImportProgress({ phase: 'uploading', loaded: 0, total: targetFile.size })
    try {
      const outcome = await importProjectBinary(targetFile, {
        signal: controller.signal,
        onProgress: progress => {
          if (opId === importOpIdRef.current) setImportProgress(progress)
        },
      })
      if (opId !== importOpIdRef.current) return
      // Formal 201 already succeeded: preserve new projectId & receipt before refreshing list.
      setImported(outcome)
      setSelectedFile(null)
      setImportPreview(undefined)
      if (importInput.current) importInput.current.value = ''
      try {
        await refresh()
      } catch (refreshErr) {
        if (opId === importOpIdRef.current) {
          setImportRefreshError(
            refreshErr instanceof Error && refreshErr.message
              ? formatErrorMessage(refreshErr.message, pro)
              : '世界列表刷新失败，请点击下方按钮仅刷新列表（无需重新导入）。',
          )
        }
      }
    } catch (err) {
      if (opId !== importOpIdRef.current) return
      if (err instanceof RequestError && (err.code === 'AUTH_REQUIRED' || err.code === 'RESTORED')) {
        setImportPreview(undefined)
        if (err.code === 'AUTH_REQUIRED') return
      }
      const code = err instanceof RequestError ? err.code : 'TRANSFER_UNCERTAIN'
      const msg = err instanceof Error ? err.message : '导入失败，请核对文件后重试。'
      setImportError({
        mode: 'import',
        code,
        ...friendlyTransferError(code, msg, pro, 'import'),
      })
    } finally {
      if (importAbortRef.current === controller) importAbortRef.current = null
      if (opId === importOpIdRef.current) {
        setImportMode('idle')
        setImportProgress(undefined)
      }
    }
  }

  async function retryRefreshWorldList() {
    if (refreshingList || importBusy) return
    setRefreshingList(true)
    try {
      await refresh()
      setImportRefreshError('')
    } catch (err) {
      setImportRefreshError(
        err instanceof Error && err.message
          ? formatErrorMessage(err.message, pro)
          : '世界列表仍未刷新成功，请检查连接后重试（无需重新导入）。',
      )
    } finally {
      setRefreshingList(false)
    }
  }

  function cancelImportOp() {
    importAbortRef.current?.abort()
  }

  function reset() {
    setPreview(undefined)
    setConfirmation('')
    setDeletePreview(undefined)
    setDeleteConfirm('')
  }

  async function reload(preserveError = false) {
    reset()
    if (!preserveError) setBackupError(undefined)
    setBackups(await backupRequest<BackupList>('', undefined, 60_000))
  }

  async function openDeletePreview(id: string) {
    if (deletingBackup || importBusy || exporting) return
    reset()
    setResult(undefined)
    setBackupError(undefined)
    setBackupNotice('')
    setDeletingBackup(true)
    try {
      const data = await previewBackupDelete(id)
      setDeletePreview(data)
    } catch (err) {
      if (err instanceof RequestError) {
        setBackupError({ code: err.code, ...friendlyTransferError(err.code, err.message, pro, 'backup') })
      } else {
        setBackupError({ code: 'REQUEST_FAILED', summary: err instanceof Error ? err.message : '无法读取备份删除预览，请刷新列表核对。' })
      }
    } finally {
      setDeletingBackup(false)
    }
  }

  async function executeDeleteBackup() {
    if (!deletePreview || deleteConfirm !== '删除备份' || deletingBackup) return
    const targetId = deletePreview.id
    const targetToken = deletePreview.token
    setDeletingBackup(true)
    setBackupError(undefined)
    setBackupNotice('')
    try {
      const removed = await confirmBackupDelete(targetId, targetToken)
      reset()
      setBackupNotice(`已删除备份目录（${targetId.slice(0, 8)}，释放 ${formatBytes(removed.bytes)}）。`)
      try {
        await reload(true)
      } catch (refreshErr) {
        setBackupError({
          code: refreshErr instanceof RequestError ? refreshErr.code : 'REQUEST_FAILED',
          summary: '备份已从磁盘删除，但刷新备份列表失败。',
          hint: '请点击「刷新备份列表」重新获取最新列表，切勿重复删除。',
        })
      }
    } catch (err) {
      reset()
      if (err instanceof RequestError && err.code === 'PREVIEW_CHANGED') {
        setBackupError({
          code: err.code,
          summary: '备份目录内容已发生变化，原删除确认已失效。',
          hint: '请重新点击「删除备份」或「检查并清理」核对最新文件后再确认（不会自动重试）。',
        })
        void reload(true).catch(() => undefined)
      } else if (err instanceof RequestError && (err.code === 'BACKUP_DELETE_FAILED' || err.code === 'UNSAFE_BACKUP')) {
        setBackupError({ code: err.code, ...friendlyTransferError(err.code, err.message, pro, 'backup') })
        void reload(true).catch(() => undefined)
      } else if (err instanceof RequestError) {
        setBackupError({ code: err.code, ...friendlyTransferError(err.code, err.message, pro, 'backup') })
      } else {
        setBackupError({ code: 'BACKUP_DELETE_FAILED', summary: err instanceof Error ? err.message : '备份删除未完成，请刷新列表核对磁盘状态。' })
      }
    } finally {
      setDeletingBackup(false)
    }
  }

  function restore() {
    if (!preview || confirmation !== '恢复整库') return
    const targetBackupId = preview.backup.id
    const targetToken = preview.token
    run(async () => {
      setBackupError(undefined)
      setBackupNotice('')
      try {
        const restored = await backupRequest<RestoreResult>('/' + targetBackupId + '/restore', {
          token: targetToken,
          confirm: confirmation,
        }, 300_000)
        reset()
        setResult(restored)
        setImported(undefined)
        setImportRefreshError('')
        setImportPreview(undefined)
        setSelectedFile(null)
        if (importInput.current) importInput.current.value = ''
        importOpIdRef.current += 1
        setExportPreview(undefined)
        try {
          localStorage.setItem('omniloom.restored', JSON.stringify({ id: restored.safety.id, scope: spaceScope }))
        } catch { /* Storage may be blocked. */ }
        onRestored?.()
        await refresh()
        await reload()
        setPreviewNonce(n => n + 1)
        loadStorageUsage()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'PREVIEW_CHANGED') {
          setConfirmation('')
          try {
            const refreshedPreview = await backupRequest<RestorePreview>('/' + targetBackupId + '/preview', undefined, 60_000)
            setPreview(refreshedPreview)
            setBackupNotice('当前数据库或备份内容已变化，已自动重新生成恢复预览。请重新核对范围后再确认恢复。')
          } catch (previewErr) {
            reset()
            if (previewErr instanceof RequestError) {
              setBackupError({ code: previewErr.code, ...friendlyTransferError(previewErr.code, previewErr.message, pro, 'backup') })
            } else {
              setBackupError({
                code: 'PREVIEW_CHANGED',
                summary: '原恢复预览已失效，且重新生成恢复预览失败。',
                hint: '请先点击「刷新备份列表」核对最新状态，再重新预览并确认恢复。',
              })
            }
          }
          return
        }
        if (err instanceof RequestError) {
          setBackupError({ code: err.code, ...friendlyTransferError(err.code, err.message, pro) })
          return
        }
        throw err
      }
    })
  }

  const exportPct = exportProgress && exportProgress.total && exportProgress.total > 0
    ? Math.min(100, Math.round((exportProgress.loaded / exportProgress.total) * 100))
    : null
  const importPct = importProgress && importProgress.total > 0
    ? Math.min(100, Math.round((importProgress.loaded / importProgress.total) * 100))
    : 0
  const readableBackupBytes = useMemo(
    () => backups?.available ? backups.entries.reduce((sum, entry) => sum + (Number.isFinite(entry.bytes) ? entry.bytes : 0), 0) : null,
    [backups],
  )

  return <details className="backup-panel" onToggle={event => {
    const open = event.currentTarget.open
    setPanelOpen(open)
    if (open && !restoredElsewhere) run(reload)
    else reset()
  }}>
    <summary>备份、恢复与导入导出</summary>
    <>
      <h3 ref={backupHeadingRef} tabIndex={-1}>整库备份与恢复</h3>
      <p className="transfer-note">
        {publicMode
          ? '整库备份包含当前独立测试空间内的全部世界观及所有附件（含回收站），与其他空间完全隔离。恢复整库会整体替换当前空间内的全部世界与附件；单世界导入只新增独立副本。'
          : '整库备份包含本机全部世界观及所有附件（含回收站）。恢复整库会整体替换当前全部世界与附件；单世界导入只新增独立副本。'}
      </p>
      <div className="wrap">
        <button type="button" disabled={!backups?.available || importBusy || exporting || restoredElsewhere} onClick={() => run(async () => {
          setResult(undefined)
          setBackupError(undefined)
          setBackupNotice('')
          await backupRequest<BackupRecord>('', {}, 180_000)
          await reload()
        }, '整库备份已创建')}>创建整库备份</button>
        <button type="button" disabled={importBusy || exporting || restoredElsewhere} onClick={() => run(reload)}>刷新备份列表</button>
      </div>
      {backupNotice && <p role="status" className="transfer-status">{backupNotice}</p>}
      {backupError && <div role="alert" className="warning transfer-alert">
        <strong>备份或恢复未完成</strong>
        <p>{backupError.summary}</p>
        {backupError.hint && <p>{backupError.hint}</p>}
      </div>}
      {result && <p role="status" className="transfer-status">整库恢复成功，现有 {result.projects.length} 个世界观。{pro ? `安全副本编号为 ${result.safety.id.slice(0, 8)}。` : '已自动留存安全副本。'}</p>}
      {backups && !backups.available && <p>当前为内存库，整库备份需要本地数据库文件。</p>}
      {backups?.available && !backups.entries.length && !backups.unreadable && <p>暂无可用备份。</p>}
      {!!backups?.unreadable && (
        <div className="v11-unreadable-box" role="region" aria-label="损坏或无法读取的备份">
          <strong>发现 {backups.unreadable} 份无法读取或清单损坏的备份（已从恢复列表跳过）</strong>
          <small>可逐项核验目录中的文件后安全清理；若目录包含陌生文件或符号链接，系统会拒绝删除以防误删。</small>
          {backups.unreadableIds && backups.unreadableIds.length > 0 && (
            <div style={{ display: 'grid', gap: 8 }}>
              {backups.unreadableIds.map(badId => (
                <div key={badId} style={{ display: 'grid', gap: 6 }}>
                  <div className="v11-unreadable-row">
                    <span>损坏备份目录 <code>{badId.slice(0, 8)}</code>{pro ? <small style={{ marginLeft: 6, color: 'var(--muted)' }}>{badId}</small> : null}</span>
                    <button
                      type="button"
                      className="v11-danger-btn"
                      disabled={deletingBackup || importBusy || exporting || restoredElsewhere}
                      onClick={() => void openDeletePreview(badId)}
                    >
                      检查并清理
                    </button>
                  </div>
                  {deletePreview?.id === badId && (
                    <div className="v11-danger-box" style={{ marginTop: 0 }}>
                      <h4>确认删除损坏备份</h4>
                      <p>
                        状态：{deletePreview.unreadable ? '清单或快照校验未通过（不可用于恢复）' : '清单可读，但未通过恢复演练，请确认不再需要后再删除'} ·
                        目录文件：{deletePreview.files.length ? deletePreview.files.join('、') : '（空目录）'} ·
                        占用大小：<strong>{formatBytes(deletePreview.bytes)}</strong>
                      </p>
                      <label>
                        输入“删除备份”确认从磁盘移除
                        <input
                          autoComplete="off"
                          placeholder="删除备份"
                          value={deleteConfirm}
                          disabled={deletingBackup}
                          onChange={e => setDeleteConfirm(e.target.value)}
                        />
                      </label>
                      <div className="wrap">
                        <button
                          type="button"
                          className="v11-danger-solid"
                          disabled={deletingBackup || deleteConfirm !== '删除备份' || restoredElsewhere}
                          onClick={() => void executeDeleteBackup()}
                        >
                          {deletingBackup ? '正在删除…' : '确认删除备份'}
                        </button>
                        <button type="button" disabled={deletingBackup} onClick={reset}>取消</button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {backups?.entries.map(entry => <div className="backup-entry" key={entry.id}>
        <div className="wrap between">
          <div>{new Date(entry.createdAt).toLocaleString('zh-CN')} · {entry.kind === 'manual' ? '手动备份' : '安全副本'}
            <small>{entry.projectCount} 个世界观 · {formatBytes(entry.bytes)}{pro ? ' · ' + entry.id.slice(0, 8) : ''}</small>
          </div>
          <div className="wrap">
            <button type="button" disabled={deletingBackup || importBusy || exporting || restoredElsewhere} onClick={() => run(async () => {
              reset()
              setResult(undefined)
              setBackupError(undefined)
              setBackupNotice('')
              try {
                setPreview(await backupRequest<RestorePreview>('/' + entry.id + '/preview', undefined, 60_000))
              } catch (err) {
                if (err instanceof RequestError) {
                  setBackupError({ code: err.code, ...friendlyTransferError(err.code, err.message, pro, 'backup') })
                  return
                }
                throw err
              }
            })}>预览恢复范围</button>
            <button
              type="button"
              className="v11-danger-btn"
              disabled={deletingBackup || importBusy || exporting || restoredElsewhere}
              onClick={() => void openDeletePreview(entry.id)}
            >
              删除备份
            </button>
          </div>
        </div>
        {deletePreview?.id === entry.id && <div className="v11-danger-box">
          <h4>确认删除此整库备份</h4>
          <p>
            {deletePreview.unreadable ? '注意：此备份清单或快照文件最新校验已异常（不可用于恢复）。' : null}
            即将永久删除磁盘备份文件（{deletePreview.files.join('、') || '空目录'}，共 <strong>{formatBytes(deletePreview.bytes)}</strong>）。
            此操作不可撤销；删除最后一份备份后将无法通过本功能恢复历史整库。
          </p>
          <label>
            输入“删除备份”确认删除
            <input
              autoComplete="off"
              placeholder="删除备份"
              value={deleteConfirm}
              disabled={deletingBackup}
              onChange={e => setDeleteConfirm(e.target.value)}
            />
          </label>
          <div className="wrap">
            <button
              type="button"
              className="v11-danger-solid"
              disabled={deletingBackup || deleteConfirm !== '删除备份' || restoredElsewhere}
              onClick={() => void executeDeleteBackup()}
            >
              {deletingBackup ? '正在删除…' : '确认删除备份'}
            </button>
            <button type="button" disabled={deletingBackup} onClick={reset}>取消</button>
          </div>
        </div>}
        {preview?.backup.id === entry.id && <div className="backup-preview">
          <p>校验通过。<strong>恢复将替换当前全部世界观及所有附件</strong>（下方统计中的资料、文档、事件数不含附件数）。恢复前会自动创建当前库的安全副本。</p>
          <div className="backup-scope">
            <Scope title="将被替换" projects={preview.current} pro={pro} />
            <Scope title="恢复后" projects={preview.incoming} pro={pro} />
          </div>
          <label>输入“恢复整库”确认覆盖<input autoComplete="off" value={confirmation} disabled={restoredElsewhere} onChange={event => setConfirmation(event.target.value)} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={confirmation !== '恢复整库' || importBusy || exporting || restoredElsewhere} onClick={restore}>确认恢复整库</button>
            <button type="button" onClick={reset}>取消</button>
          </div>
        </div>}
      </div>)}
    </>

    <div className="transfer-section">
      <h3>导出单个世界观</h3>
      {projectId ? <>
        <div className="wrap between">
          <label className="transfer-select-label">选择世界观
            <select value={projectId} disabled={exporting} onChange={event => {
              select(event.target.value)
              setExportStatus('')
              setExportError(undefined)
            }}>
              {projects.map(project => <option key={project.id} value={project.id}>
                {distinguish(projectRows, project.id)}{project.archivedAt ? '（已删除）' : ''}{pro ? ' · ' + project.id.slice(0, 8) : ''}
              </option>)}
            </select>
          </label>
          <button type="button" className="quiet" disabled={previewLoading || exporting || restoredElsewhere} onClick={refreshExportPreview}>
            {previewLoading ? '正在预检…' : '重新检查容量'}
          </button>
        </div>

        {exportPreview && <div className="transfer-preview-card" data-can-reimport={String(exportPreview.canReimport)}>
          <div className="wrap between">
            <strong>导出预检结果</strong>
            <span className={'transfer-badge ' + (exportPreview.canReimport ? 'ok' : 'limit')}>
              {exportPreview.canReimport ? '可导回本机' : '超出单世界导入上限'}
            </span>
          </div>
          <dl className="transfer-metrics">
            <div>
              <dt>预计文件大小</dt>
              <dd>{formatBytes(exportPreview.bytes)} / {formatBytes(exportPreview.limits.maxBytes)}{pro ? ` (${formatCount(exportPreview.bytes)} B)` : ''}</dd>
            </div>
            <div>
              <dt>业务记录数</dt>
              <dd>{formatCount(exportPreview.rows)} / {formatCount(exportPreview.limits.maxRows)} 行</dd>
            </div>
            <div>
              <dt>诊断来源记录</dt>
              <dd>{formatCount(exportPreview.diagnosticRows)} / {formatCount(exportPreview.limits.maxDiagnosticRows)} 行</dd>
            </div>
            {pro && <div>
              <dt>导出格式</dt>
              <dd>v{exportPreview.version} · 数据架构 v{exportPreview.schemaVersion}</dd>
            </div>}
          </dl>
          <small>总大小包含全部正文、历史、附件及回收站内容。下载时服务端会按最新内容再次校验。</small>
          {!exportPreview.canReimport && <div role="alert" className="warning transfer-alert">
            <strong>超出单世界导出与导回容量范围</strong>
            <p>单世界文件上限为 {formatBytes(exportPreview.limits.maxBytes)}、{formatCount(exportPreview.limits.maxRows)} 行业务记录。此世界观请改用「整库备份」保存全部世界与附件；旧版超限 JSON 无法作为整库快照恢复，请妥善保留原文件。</p>
            <button type="button" onClick={jumpToWholeBackup}>前往上方创建整库备份</button>
          </div>}
        </div>}

        {previewUnsupported && <p className="transfer-note">当前服务版本不支持导出前容量预检，可直接尝试下载。</p>}

        <div className="wrap transfer-actions">
          <button
            type="button"
            className="primary"
            disabled={exporting || importBusy || restoredElsewhere || (!!exportPreview && !exportPreview.canReimport)}
            onClick={handleExportDownload}
          >
            {exporting ? '正在生成并下载…' : '下载世界观 JSON'}
          </button>
          {exporting && <button type="button" onClick={cancelExport}>取消下载</button>}
        </div>

        {exporting && exportProgress && <div className="transfer-progress" role="status" aria-live="polite">
          <div className="wrap between">
            <span>正在接收导出文件：{formatBytes(exportProgress.loaded)}{exportProgress.total ? ` / ${formatBytes(exportProgress.total)}` : ''}</span>
            {exportPct !== null && <strong>{exportPct}%</strong>}
          </div>
          <progress value={exportPct ?? undefined} max={100} />
        </div>}

        {exportStatus && <p role="status" className="transfer-status">{exportStatus}</p>}
        {exportError && <div role="alert" className="warning transfer-alert">
          <strong>导出未能完成</strong>
          <p>{exportError.summary}</p>
          {exportError.hint && <p>{exportError.hint}</p>}
          {exportError.suggestBackup && <button type="button" onClick={jumpToWholeBackup}>前往整库备份</button>}
        </div>}
      </> : <p>创建世界观后即可导出。</p>}
    </div>

    <div className="import-box transfer-section">
      <h3>导入单个世界观</h3>
      <p className="transfer-note">支持织界导出的单世界 JSON 文件（v1–v8，最大 128 MiB）。选定文件后可先「只检查文件」确认可读性，也可直接作为独立新世界导入，不会覆盖已有世界观。</p>
      <div className="wrap">
        <label className="transfer-file-label">选择世界观 JSON 文件
          <input
            ref={importInput}
            type="file"
            accept=".json,application/json"
            disabled={importBusy || exporting}
            onChange={e => {
              const picked = e.target.files?.[0]
              e.target.value = ''
              handleSelectImportFile(picked)
            }}
          />
        </label>
        {importMode === 'checking' && <button type="button" onClick={cancelImportOp}>取消检查</button>}
        {importMode === 'importing' && <button type="button" onClick={cancelImportOp}>停止等待</button>}
      </div>

      {selectedFile && !importBusy && <div className="transfer-staged" role="region" aria-label="已选导入文件">
        <div className="wrap between">
          <div className="transfer-staged-meta">
            <strong>{selectedFile.name}</strong>
            <small>
              {formatBytes(selectedFile.size)}
              {importPreview && importPreview.file === selectedFile ? ' · 已通过文件检查，尚未导入' : ' · 尚未执行检查或导入'}
            </small>
          </div>
          <button type="button" className="quiet" onClick={clearSelectedImportFile}>移除文件</button>
        </div>
        {!(importPreview && importPreview.file === selectedFile) && <div className="wrap transfer-actions">
          <button type="button" disabled={exporting || restoredElsewhere} onClick={() => void runImportCheck()}>只检查文件</button>
          <button type="button" className="primary" disabled={exporting || restoredElsewhere} onClick={() => void runFormalImport()}>直接导入为新世界</button>
        </div>}
      </div>}

      {importBusy && importProgress && <div className="transfer-progress" role="status" aria-live="polite">
        <div className="wrap between">
          <span>
            {importMode === 'checking'
              ? (importProgress.phase === 'uploading'
                ? `正在上传以检查文件：${formatBytes(importProgress.loaded)} / ${formatBytes(importProgress.total)}`
                : `文件已上传（${formatBytes(importProgress.total)}），服务正在临时环境演练校验（不写入数据库）…`)
              : (importProgress.phase === 'uploading'
                ? `正在上传原始文件：${formatBytes(importProgress.loaded)} / ${formatBytes(importProgress.total)}`
                : `文件已上传（${formatBytes(importProgress.total)}），服务正在校验并写入本地数据库…`)}
          </span>
          <strong>{importProgress.phase === 'uploading' ? `${importPct}%` : (importMode === 'checking' ? '演练中' : '校验中')}</strong>
        </div>
        <progress value={importProgress.phase === 'uploading' ? importPct : undefined} max={100} />
        <small>
          {importMode === 'checking'
            ? '只检查文件不会新增或修改任何世界观，随时可以取消。'
            : '大型世界观校验可能需要数十秒，请耐心等待。如停止等待，请先刷新世界列表核对结果。'}
        </small>
      </div>}

      {importPreview && selectedFile && importPreview.file === selectedFile && !importBusy && (
        <div className="transfer-preview-card transfer-import-preview" role="status">
          <div className="wrap between">
            <strong>{importPreview.summary.name}</strong>
            <span className="transfer-badge is-preview">检查通过，尚未导入</span>
          </div>
          <dl className="transfer-metrics">
            <div>
              <dt>资料</dt>
              <dd>{formatCount(importPreview.summary.counts.entities ?? 0)} 份</dd>
            </div>
            <div>
              <dt>文档</dt>
              <dd>{formatCount(importPreview.summary.counts.documents ?? 0)} 篇</dd>
            </div>
            <div>
              <dt>事件</dt>
              <dd>{formatCount(importPreview.summary.counts.events ?? 0)} 个</dd>
            </div>
            <div>
              <dt>附件</dt>
              <dd>{formatCount(importPreview.summary.counts.attachments ?? 0)} 个</dd>
            </div>
            {pro && <>
              <div>
                <dt>文件版本与迁移</dt>
                <dd>JSON v{importPreview.summary.version}（架构 v{importPreview.summary.sourceSchemaVersion} → v{importPreview.summary.schemaVersion}）</dd>
              </div>
              <div>
                <dt>迁移后业务记录</dt>
                <dd>{formatCount(sumCounts(importPreview.summary.counts))} 行</dd>
              </div>
            </>}
          </dl>
          <small>
            {importPreview.summary.sourceSchemaVersion < importPreview.summary.schemaVersion
              ? '此文件来自旧版本格式，检查确认可无损迁移至当前架构。'
              : '此文件符合当前版本结构。'}
            本次仅演练校验，尚未写入任何世界观。
          </small>
          <div className="wrap transfer-actions">
            <button type="button" className="primary" disabled={exporting || restoredElsewhere} onClick={() => void runFormalImport()}>确认导入为新世界</button>
            <button type="button" className="quiet" onClick={clearSelectedImportFile}>取消</button>
          </div>
        </div>
      )}

      {importError && <div role="alert" className="warning transfer-alert">
        <strong>{importError.mode === 'preview' ? '文件检查未通过' : '导入未完成'}</strong>
        <p>{importError.summary}</p>
        {importError.hint && <p>{importError.hint}</p>}
        <div className="wrap">
          {importError.mode === 'import' && (
            importError.code === 'ABORTED' ||
            importError.code === 'TRANSFER_UNCERTAIN' ||
            importError.code === 'INVALID_RESPONSE'
          ) && (
            <button type="button" onClick={() => run(refresh, '已刷新世界列表，请核对导入结果')}>刷新世界列表核对</button>
          )}
          {importError.suggestBackup && <button type="button" onClick={jumpToWholeBackup}>查看整库备份</button>}
        </div>
      </div>}

      {imported && <div className="transfer-receipt wrap between" role="status">
        <div>
          <strong>已导入「{imported.name}」为独立新世界</strong>
          <small>
            {formatCount(imported.counts.entities ?? 0)} 份资料 · {formatCount(imported.counts.documents ?? 0)} 篇文档 · {formatCount(imported.counts.events ?? 0)} 个事件 · {formatCount(imported.counts.attachments ?? 0)} 个附件
            {pro ? ` · 架构 v${imported.schemaVersion} · 编号 ${imported.projectId.slice(0, 8)}` : ''}
          </small>
        </div>
        {onOpenProject && <button type="button" className="primary" onClick={() => onOpenProject(imported.projectId)}>立即打开新世界</button>}
      </div>}

      {imported && importRefreshError && <div role="alert" className="warning transfer-alert">
        <strong>世界观已导入，但列表刷新失败</strong>
        <p>{importRefreshError}</p>
        <div className="wrap">
          <button type="button" disabled={refreshingList} onClick={() => void retryRefreshWorldList()}>
            {refreshingList ? '正在刷新列表…' : '仅刷新世界列表'}
          </button>
        </div>
      </div>}
    </div>

    <div className="transfer-section storage-overview-section" role="region" aria-label="空间占用与维护指引">
      <div className="wrap between storage-header">
        <div className="wrap">
          <h3 style={{ margin: 0 }}>空间占用与维护指引</h3>
          {storageUsage && (
            <span className="transfer-badge is-preview">
              {storageUsage.database === 'disk'
                ? (publicMode ? '独立空间磁盘库' : '本机磁盘库')
                : storageUsage.database === 'memory'
                  ? '仅内存'
                  : '尚未建立数据库'}
            </span>
          )}
          {storageError?.kind === 'unsupported' && (
            <span className="transfer-badge">旧版服务</span>
          )}
        </div>
        <button
          type="button"
          className="quiet"
          disabled={storageLoading || restoredElsewhere}
          onClick={loadStorageUsage}
        >
          {storageLoading ? '正在统计…' : '刷新容量分析'}
        </button>
      </div>

      <p className="transfer-note">
        以下各栏口径彼此重叠或独立存放，切勿直接相加，也不与回收站或库内空页互相折算。网页端仅提供只读容量统计，不提供在线整理或压缩按钮。
      </p>

      {storageError && storageError.kind === 'unsupported' && (
        <p className="transfer-note" role="status">{storageError.message}</p>
      )}

      {storageError && storageError.kind !== 'unsupported' && (
        <div role="alert" className="warning transfer-alert">
          <strong>{storageError.kind === 'unavailable' ? '暂时无法统计空间占用' : storageError.kind === 'restored' ? '空间统计已过期' : '空间占用读取未完成'}</strong>
          <p>{storageError.message}</p>
        </div>
      )}

      {storageUsage && storageUsage.database === 'missing' && (
        <div className="storage-ledger" role="status">
          <div className="storage-band">
            <h4>数据库状态</h4>
            <p className="storage-band-note">当前空间尚未建立数据库文件；只读空间分析不会自动建库或迁移。数据库文件、SQLite 页数与项目内容暂不可用（不计为 0）。</p>
          </div>
        </div>
      )}

      {storageUsage && storageUsage.database !== 'missing' && (
        <div className="storage-ledger">
          <div className="storage-band">
            <h4>数据库文件（点时刻观测）</h4>
            {storageUsage.database === 'disk' ? (
              <dl className="storage-kv-grid">
                <div>
                  <dt>主库文件</dt>
                  <dd>{formatStorageFileCell(storageUsage.files.main, pro)}</dd>
                </div>
                <div>
                  <dt>预写日志（WAL）</dt>
                  <dd>{formatStorageFileCell(storageUsage.files.wal, pro)}</dd>
                </div>
                <div>
                  <dt>共享内存（SHM）</dt>
                  <dd>{formatStorageFileCell(storageUsage.files.shm, pro)}</dd>
                </div>
                <div>
                  <dt>回滚日志（Journal）</dt>
                  <dd>{formatStorageFileCell(storageUsage.files.journal, pro)}</dd>
                </div>
              </dl>
            ) : (
              <p className="storage-band-note">仅内存运行，无本地磁盘文件。</p>
            )}
            <small className="storage-band-hint">按文件长度瞬时观测，不代表文件系统分配的物理块；仅存在时读取字节，未生成或无法测量不补零。</small>
          </div>

          <div className="storage-band">
            <h4>SQLite 库内页与可复用空页</h4>
            <dl className="storage-kv-grid">
              <div>
                <dt>库内总页数</dt>
                <dd>
                  {formatCount(storageUsage.sqlite.pageCount)} 页
                  <small>每页 {formatBytes(storageUsage.sqlite.pageSize)}</small>
                </dd>
              </div>
              <div>
                <dt>库内可复用空闲页</dt>
                <dd>
                  {formatCount(storageUsage.sqlite.freelistCount)} 页（约 {formatBytes(storageUsage.sqlite.reusableBytes)}）
                </dd>
              </div>
            </dl>
            <small className="storage-band-hint">永久删除内容后主库文件长度可能保持不变，可复用空页会留给后续创作复用，不等同于可立即释放的磁盘空间。</small>
          </div>

          <div className="storage-band">
            <h4>当前空间项目内容估算与附件汇总</h4>
            <dl className="storage-kv-grid">
              <div>
                <dt>项目表记录合计</dt>
                <dd>{formatCount(storageUsage.totals.records)} 条</dd>
              </div>
              <div>
                <dt>逻辑内容估算（48 张项目表）</dt>
                <dd>{formatBytes(storageUsage.totals.logicalBytes)}{pro ? `（${formatCount(storageUsage.totals.logicalBytes)} B）` : ''}</dd>
              </div>
              <div>
                <dt>附件原始大小合计（含附件回收站）</dt>
                <dd>{formatCount(storageUsage.totals.attachments.count)} 份 · {formatBytes(storageUsage.totals.attachments.bytes)}</dd>
              </div>
              <div>
                <dt>其中：附件回收站子集</dt>
                <dd>{formatCount(storageUsage.totals.attachments.archivedCount)} 份 · {formatBytes(storageUsage.totals.attachments.archivedBytes)}</dd>
              </div>
            </dl>
            <small className="storage-band-hint">
              “项目表记录”包含世界行、关联、历史、诊断来源与未彻底删除记录，不等同于单条资料数量；逻辑内容估算已含 Base64 附件与底图等其他表图片，不含索引与页开销。整个世界观移入回收站不会自动将其活动附件计入“附件回收站子集”。
            </small>

            {storageUsage.projects.length > 0 ? (
              <div className="storage-table-wrap">
                <table className="storage-project-table" aria-label="按世界观分列存储占用">
                  <thead>
                    <tr>
                      <th>世界观</th>
                      <th>项目表记录</th>
                      <th>逻辑内容估算</th>
                      <th>附件（总计 / 附件回收站）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {storageUsage.projects.map(item => {
                      const known = projects.some(p => p.id === item.projectId)
                      const label = known ? distinguish(projectRows, item.projectId) : `世界观 ${item.projectId.slice(0, 8)}`
                      return <tr key={item.projectId}>
                        <td>
                          <strong>{label}</strong>
                          {item.archived && <span className="storage-trash-pill">回收站</span>}
                          {pro && <small className="storage-project-id">{item.projectId.slice(0, 8)}</small>}
                        </td>
                        <td>{formatCount(item.records)} 条</td>
                        <td>{formatBytes(item.logicalBytes)}</td>
                        <td>
                          {formatCount(item.attachments.count)} 份（{formatBytes(item.attachments.bytes)}）
                          <small>
                            回收站 {formatCount(item.attachments.archivedCount)} 份（{formatBytes(item.attachments.archivedBytes)}）
                          </small>
                        </td>
                      </tr>
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="storage-band-note">当前空间暂无世界观记录。</p>
            )}
          </div>
        </div>
      )}

      <div className="storage-band storage-ref-band">
        <h4>独立参照（切勿与上方口径相加）</h4>
        <dl className="storage-kv-grid">
          <div>
            <dt>所选世界单文件 JSON 估算（不含其他世界）</dt>
            <dd>
              {!projectId
                ? '尚未选择世界观'
                : previewLoading
                  ? '正在预检…'
                  : exportPreview
                    ? `${formatBytes(exportPreview.bytes)} · ${formatCount(exportPreview.rows)} 行`
                    : previewUnsupported
                      ? '当前服务未提供预检'
                      : '暂未获取'}
            </dd>
          </div>
          <div>
            <dt>独立整库备份目录（与当前库分开存放）</dt>
            <dd>
              {!backups
                ? '展开后按需读取'
                : !backups.available
                  ? '仅内存库无磁盘备份'
                  : `${backups.entries.length} 份可读（${formatBytes(readableBackupBytes ?? 0)}）${backups.unreadable ? ` · 另 ${backups.unreadable} 份损坏未计入` : ''}`}
            </dd>
          </div>
        </dl>
      </div>

      {!publicMode ? (
        <details className="storage-maintenance-checklist">
          <summary>本机停服整理数据库指引（仅离线命令行，网页不执行整理）</summary>
          <p className="storage-band-note">
            空页会留给后续创作复用；若磁盘空间并不紧张通常无需整理。整理前创建的安全副本也会占用额外磁盘空间，不保证目录总量缩小。
          </p>
          <ol>
            <li>在全部页签保存草稿，在上方创建一份独立「整库备份」并点击「预览恢复范围」核验；重要创作资料另存独立介质。</li>
            <li>等待导入、导出、备份与恢复全部结束，彻底关闭织界服务、开发服务及其他数据库连接（旧版程序未参与维护锁，必须手动停止）。</li>
            <li>核对主库所在磁盘可用空间至少为主库大小的 3 倍再加 1 MiB（含安全副本与整理临时空间）；若平时指定了自定义 <code>OMNILOOM_DB_PATH</code>，先核对本终端指向同一个本机 <code>omniloom.sqlite</code>（不支持内存库、邀请空间、WAL 模式、残留日志或链接路径）。</li>
            <li>在要维护的本机织界安装根目录打开终端（源码环境若未编译服务端请先运行 <code>node node_modules/typescript/bin/tsc -p tsconfig.server.json</code>），先执行检查命令并核对返回的 <code>beforeBytes</code>、<code>records</code> 与 <code>reusableBytes</code>（此步不改写主库、不建备份，可随时取消）：
              <pre className="storage-cli-block"><code>node scripts/maintain-storage.mjs --check</code></pre>
            </li>
            <li>确认继续后，将上一步返回的 64 位确认码单独传入执行命令（切勿将两步串成自动脚本）：
              <pre className="storage-cli-block"><code>node scripts/maintain-storage.mjs --apply &quot;&lt;本次检查返回的确认码&gt;&quot;</code></pre>
            </li>
            <li>执行成功后保留自动生成的安全副本，重启织界并核对项目、历史与附件。若中途异常中断并出现 <code>omniloom.sqlite.maintenance-blocked</code> 拦截标记，请保持停服并完整留存原目录、日志与备份，切勿手动删日志、删锁文件或强行解锁，需由维护者在隔离目录用安全副本演练恢复。</li>
          </ol>
        </details>
      ) : (
        <p className="storage-band-note storage-public-note">
          离线停服整理仅适用于本机磁盘库；当前独立测试空间仅提供只读容量分析与整库备份恢复。
        </p>
      )}
    </div>
  </details>
}
