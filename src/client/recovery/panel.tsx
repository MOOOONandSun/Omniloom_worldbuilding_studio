import { useEffect, useMemo, useRef, useState } from 'react'
import type { BackupList, BackupProject, BackupRecord, RestorePreview, RestoreResult } from '../../shared/backups'
import type { Project } from '../../shared/projects'
import { parseErrorResponse, RequestError, studioFetch } from '../api'
import { distinguish } from '../guide'
import type { Run } from '../main'
import type { ProjectImportResult } from '../v03/types'
import { downloadProjectExport, fetchExportPreview, importProjectBinary } from '../v05/api'
import {
  formatBytes,
  formatCount,
  friendlyTransferError,
  MAX_PROJECT_TRANSFER_BYTES,
} from '../v05/types'
import type { ExportPreview } from '../v05/types'
import './panel.css'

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

export function BackupPanel({ projects, pro, publicMode = false, run, refresh, onOpenProject, onRestored }: {
  projects: Project[]
  pro: boolean
  publicMode?: boolean
  run: Run
  refresh: () => Promise<void>
  onOpenProject?: (projectId: string) => void
  onRestored?: () => void
}) {
  const [panelOpen, setPanelOpen] = useState(false)
  const [backups, setBackups] = useState<BackupList>()
  const [preview, setPreview] = useState<RestorePreview>()
  const [confirmation, setConfirmation] = useState('')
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

  // Raw binary import state
  const [importing, setImporting] = useState(false)
  const [importProgress, setImportProgress] = useState<{ phase: 'uploading' | 'processing'; loaded: number; total: number }>()
  const [importError, setImportError] = useState<TransferErrorState>()
  const [imported, setImported] = useState<ProjectImportResult>()
  const importAbortRef = useRef<AbortController | null>(null)
  const importInput = useRef<HTMLInputElement>(null)
  const backupHeadingRef = useRef<HTMLHeadingElement>(null)

  const projectRows = useMemo(() => projects.map(p => ({ id: p.id, label: p.name })), [projects])
  const projectId = projects.some(item => item.id === selected) ? selected : projects[0]?.id

  useEffect(() => () => {
    exportAbortRef.current?.abort()
    importAbortRef.current?.abort()
  }, [])

  // Auto-load export preview when panel is open and selected project changes
  useEffect(() => {
    if (!panelOpen || !projectId) {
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
        setExportError({ code, ...friendlyTransferError(code, msg, pro) })
      },
    )
    return () => {
      active = false
      controller.abort()
    }
  }, [panelOpen, projectId, pro, previewNonce])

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

  async function handleImportFile(file: File | undefined) {
    if (!file || importing) return
    setImportError(undefined)
    setImported(undefined)

    if (file.size < 1) {
      setImportError({
        code: 'INVALID_PROJECT_IMPORT',
        summary: '所选文件为空（0 字节），无法导入。',
        hint: '请重新选择有效的织界单世界 JSON 文件。',
      })
      if (importInput.current) importInput.current.value = ''
      return
    }
    if (file.size > MAX_PROJECT_TRANSFER_BYTES) {
      setImportError({
        code: 'PROJECT_TRANSFER_LIMIT',
        ...friendlyTransferError(
          'PROJECT_TRANSFER_LIMIT',
          `所选文件大小为 ${formatBytes(file.size)}，超过单世界导入上限（${formatBytes(MAX_PROJECT_TRANSFER_BYTES)}）。`,
          pro,
        ),
      })
      if (importInput.current) importInput.current.value = ''
      return
    }

    const controller = new AbortController()
    importAbortRef.current = controller
    setImporting(true)
    setImportProgress({ phase: 'uploading', loaded: 0, total: file.size })
    try {
      const outcome = await importProjectBinary(file, {
        signal: controller.signal,
        onProgress: progress => setImportProgress(progress),
      })
      await refresh()
      setImported(outcome)
    } catch (err) {
      if (err instanceof RequestError && err.code === 'AUTH_REQUIRED') return
      const code = err instanceof RequestError ? err.code : 'TRANSFER_UNCERTAIN'
      const msg = err instanceof Error ? err.message : '导入失败，请核对文件后重试。'
      setImportError({ code, ...friendlyTransferError(code, msg, pro) })
    } finally {
      importAbortRef.current = null
      setImporting(false)
      setImportProgress(undefined)
      if (importInput.current) importInput.current.value = ''
    }
  }

  function cancelImport() {
    importAbortRef.current?.abort()
  }

  function reset() {
    setPreview(undefined)
    setConfirmation('')
  }

  async function reload() {
    reset()
    setBackupError(undefined)
    setBackups(await backupRequest<BackupList>('', undefined, 60_000))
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
        setExportPreview(undefined)
        try { localStorage.setItem('omniloom.restored', restored.safety.id) } catch { /* Storage may be blocked. */ }
        onRestored?.()
        await refresh()
        await reload()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'PREVIEW_CHANGED') {
          setConfirmation('')
          try {
            const refreshedPreview = await backupRequest<RestorePreview>('/' + targetBackupId + '/preview', undefined, 60_000)
            setPreview(refreshedPreview)
            setBackupNotice('当前数据库或备份内容已变化，已自动重新生成恢复预览。请重新核对范围后再确认恢复。')
          } catch {
            reset()
            setBackupError({ code: 'PREVIEW_CHANGED', ...friendlyTransferError('PREVIEW_CHANGED', err.message, pro) })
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

  return <details className="backup-panel" onToggle={event => {
    const open = event.currentTarget.open
    setPanelOpen(open)
    if (open) run(reload)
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
        <button type="button" disabled={!backups?.available || importing || exporting} onClick={() => run(async () => {
          setResult(undefined)
          setBackupError(undefined)
          setBackupNotice('')
          await backupRequest<BackupRecord>('', {}, 180_000)
          await reload()
        }, '整库备份已创建')}>创建整库备份</button>
        <button type="button" disabled={importing || exporting} onClick={() => run(reload)}>刷新备份列表</button>
      </div>
      {backupNotice && <p role="status" className="transfer-status">{backupNotice}</p>}
      {backupError && <div role="alert" className="warning transfer-alert">
        <strong>备份或恢复未完成</strong>
        <p>{backupError.summary}</p>
        {backupError.hint && <p>{backupError.hint}</p>}
      </div>}
      {result && <p role="status" className="transfer-status">整库恢复成功，现有 {result.projects.length} 个世界观。{pro ? `恢复前副本编号为 ${result.safety.id.slice(0, 8)}。` : '已自动留存恢复前副本。'}</p>}
      {backups && !backups.available && <p>当前为内存库，整库备份需要本地数据库文件。</p>}
      {backups?.available && !backups.entries.length && <p>暂无可用备份。</p>}
      {!!backups?.unreadable && <p role="alert">{backups.unreadable} 份备份清单无效，已跳过。</p>}
      {backups?.entries.map(entry => <div className="backup-entry" key={entry.id}>
        <div className="wrap between">
          <div>{new Date(entry.createdAt).toLocaleString('zh-CN')} · {entry.kind === 'manual' ? '手动备份' : '恢复前副本'}
            <small>{entry.projectCount} 个世界观 · {formatBytes(entry.bytes)}{pro ? ' · ' + entry.id.slice(0, 8) : ''}</small>
          </div>
          <button type="button" disabled={importing || exporting} onClick={() => run(async () => {
            reset()
            setResult(undefined)
            setBackupError(undefined)
            setBackupNotice('')
            try {
              setPreview(await backupRequest<RestorePreview>('/' + entry.id + '/preview', undefined, 60_000))
            } catch (err) {
              if (err instanceof RequestError) {
                setBackupError({ code: err.code, ...friendlyTransferError(err.code, err.message, pro) })
                return
              }
              throw err
            }
          })}>预览恢复范围</button>
        </div>
        {preview?.backup.id === entry.id && <div className="backup-preview">
          <p>校验通过。<strong>恢复将替换当前全部世界观及所有附件</strong>（下方统计中的资料、文档、事件数不含附件数）。恢复前会自动创建当前库的安全副本。</p>
          <div className="backup-scope">
            <Scope title="将被替换" projects={preview.current} pro={pro} />
            <Scope title="恢复后" projects={preview.incoming} pro={pro} />
          </div>
          <label>输入“恢复整库”确认覆盖<input autoComplete="off" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={confirmation !== '恢复整库' || importing || exporting} onClick={restore}>确认恢复整库</button>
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
          <button type="button" className="quiet" disabled={previewLoading || exporting} onClick={refreshExportPreview}>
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
            disabled={exporting || importing || (!!exportPreview && !exportPreview.canReimport)}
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
      <p className="transfer-note">支持导入织界导出的单世界 JSON 文件（v1–v7，最大 128 MiB）。导入会作为独立新世界保存，不会覆盖你已有的任何世界观。</p>
      <div className="wrap">
        <label className="transfer-file-label">选择世界观 JSON 文件
          <input
            ref={importInput}
            type="file"
            accept=".json,application/json"
            disabled={importing || exporting}
            onChange={e => void handleImportFile(e.target.files?.[0])}
          />
        </label>
        {importing && <button type="button" onClick={cancelImport}>停止等待</button>}
      </div>

      {importing && importProgress && <div className="transfer-progress" role="status" aria-live="polite">
        <div className="wrap between">
          <span>
            {importProgress.phase === 'uploading'
              ? `正在上传原始文件：${formatBytes(importProgress.loaded)} / ${formatBytes(importProgress.total)}`
              : `文件已上传（${formatBytes(importProgress.total)}），服务正在校验并写入本地数据库…`}
          </span>
          <strong>{importProgress.phase === 'uploading' ? `${importPct}%` : '校验中'}</strong>
        </div>
        <progress value={importProgress.phase === 'uploading' ? importPct : undefined} max={100} />
        <small>大型世界观校验可能需要数十秒，请耐心等待。如停止等待，请先刷新世界列表核对结果。</small>
      </div>}

      {importError && <div role="alert" className="warning transfer-alert">
        <strong>导入未完成</strong>
        <p>{importError.summary}</p>
        {importError.hint && <p>{importError.hint}</p>}
        <div className="wrap">
          {(importError.code === 'ABORTED' || importError.code === 'TRANSFER_UNCERTAIN') && (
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
            {pro ? ` · 架构 v${imported.schemaVersion}` : ''}
          </small>
        </div>
        {onOpenProject && <button type="button" className="primary" onClick={() => onOpenProject(imported.projectId)}>立即打开新世界</button>}
      </div>}
    </div>
  </details>
}
