import { useMemo, useRef, useState } from 'react'
import type { BackupList, BackupProject, BackupRecord, RestorePreview, RestoreResult } from '../../shared/backups'
import type { Project } from '../../shared/projects'
import { studioFetch } from '../api'
import { distinguish } from '../guide'
import type { Run } from '../main'
import type { ProjectImportResult } from '../v03/types'
import './panel.css'

async function backupRequest<T>(path: string, body?: object): Promise<T> {
  const response = await studioFetch('/api/backups' + path, body)
  const result = await response.json()
  if (!response.ok) throw Error(result.message || '操作失败，请检查备份和磁盘空间。')
  return result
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

export function BackupPanel({ projects, pro, publicMode = false, run, refresh, onOpenProject }: {
  projects: Project[]
  pro: boolean
  publicMode?: boolean
  run: Run
  refresh: () => Promise<void>
  onOpenProject?: (projectId: string) => void
}) {
  const [backups, setBackups] = useState<BackupList>()
  const [preview, setPreview] = useState<RestorePreview>()
  const [confirmation, setConfirmation] = useState('')
  const [selected, select] = useState('')
  const [result, setResult] = useState<RestoreResult>()
  const [imported, setImported] = useState<ProjectImportResult>()
  const importInput = useRef<HTMLInputElement>(null)
  const projectRows = useMemo(() => projects.map(p => ({ id: p.id, label: p.name })), [projects])
  const projectId = projects.some(item => item.id === selected) ? selected : projects[0]?.id

  function handleImportFile(file: File | undefined) {
    if (!file) return
    run(async () => {
      try {
        if (file.size > 32 * 1024 * 1024) throw Error('导入文件不能超过 32 MiB。')
        const text = await file.text()
        let payload: unknown
        try { payload = JSON.parse(text) } catch { throw Error('所选文件不是有效的 JSON。') }
        const response = await studioFetch('/api/projects/import', payload, 'POST', AbortSignal.timeout(60000))
        const data = await response.json().catch(() => null)
        if (!response.ok) throw Error((data && data.message) || '导入失败，请核对导出文件是否完整。')
        const outcome = data as ProjectImportResult
        setImported(outcome)
        await refresh()
      } finally {
        if (importInput.current) importInput.current.value = ''
      }
    }, '世界观已作为独立新世界导入本机')
  }

  function reset() {
    setPreview(undefined)
    setConfirmation('')
  }

  async function reload() {
    reset()
    setBackups(await backupRequest<BackupList>(''))
  }

  function restore() {
    if (!preview || confirmation !== '恢复整库') return
    run(async () => {
      reset()
      const restored = await backupRequest<RestoreResult>('/' + preview.backup.id + '/restore', {
        token: preview.token, confirm: confirmation,
      })
      setResult(restored)
      try { localStorage.setItem('omniloom.restored', restored.safety.id) } catch { /* Storage may be blocked. */ }
      await refresh()
      await reload()
    })
  }

  return <details className="backup-panel" onToggle={event => {
    if (publicMode) return
    if (event.currentTarget.open) run(reload)
    else reset()
  }}>
    <summary>{publicMode ? '导出世界观' : '备份、恢复与导入导出'}</summary>
    {!publicMode && <>
      <h3>整库备份</h3>
      <div className="wrap">
        <button type="button" disabled={!backups?.available} onClick={() => run(async () => {
          setResult(undefined)
          await backupRequest<BackupRecord>('', {})
          await reload()
        }, '整库备份已创建')}>创建整库备份</button>
        <button type="button" onClick={() => run(reload)}>刷新列表</button>
      </div>
      {result && <p role="status">整库恢复成功，现有 {result.projects.length} 个世界观。{pro ? `恢复前副本编号为 ${result.safety.id.slice(0, 8)}。` : '已自动留存恢复前副本。'}</p>}
      {backups && !backups.available && <p>当前为内存库，整库备份需要本地数据库文件。</p>}
      {backups?.available && !backups.entries.length && <p>暂无可用备份。</p>}
      {!!backups?.unreadable && <p role="alert">{backups.unreadable} 份备份清单无效，已跳过。</p>}
      {backups?.entries.map(entry => <div className="backup-entry" key={entry.id}>
        <div className="wrap between">
          <div>{new Date(entry.createdAt).toLocaleString('zh-CN')} · {entry.kind === 'manual' ? '手动备份' : '恢复前副本'}
            <small>{entry.projectCount} 个世界观 · {Math.ceil(entry.bytes / 1024)} KB{pro ? ' · ' + entry.id.slice(0, 8) : ''}</small>
          </div>
          <button type="button" onClick={() => run(async () => {
            reset()
            setResult(undefined)
            setPreview(await backupRequest<RestorePreview>('/' + entry.id + '/preview'))
          })}>预览恢复范围</button>
        </div>
        {preview?.backup.id === entry.id && <div className="backup-preview">
          <p>校验通过。恢复将替换当前全部世界观，包括同名世界观。仅当前库中存在的世界观会从工作台移除。恢复前会自动创建整库副本。</p>
          <div className="backup-scope">
            <Scope title="将被替换" projects={preview.current} pro={pro} />
            <Scope title="恢复后" projects={preview.incoming} pro={pro} />
          </div>
          <label>输入“恢复整库”确认覆盖<input autoComplete="off" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>
          <div className="wrap">
            <button type="button" disabled={confirmation !== '恢复整库'} onClick={restore}>确认恢复整库</button>
            <button type="button" onClick={reset}>取消</button>
          </div>
        </div>}
      </div>)}
    </>}
    <h3>导出单个世界观</h3>
    {projectId ? <>
      <label>选择世界观<select value={projectId} onChange={event => select(event.target.value)}>
        {projects.map(project => <option key={project.id} value={project.id}>
          {distinguish(projectRows, project.id)}{project.archivedAt ? '（已删除）' : ''}{pro ? ' · ' + project.id.slice(0, 8) : ''}
        </option>)}
      </select></label>
      <a href={'/api/projects/' + projectId + '/export'} download>下载世界观 JSON</a>
    </> : <p>创建世界观后即可导出。</p>}
    {!publicMode && <div className="import-box">
      <h3>导入单个世界观</h3>
      <label>选择织界导出的世界观 JSON 文件
        <input
          ref={importInput}
          type="file"
          accept=".json,application/json"
          onChange={e => handleImportFile(e.target.files?.[0])}
        />
      </label>
      {imported && <div className="wrap between" role="status">
        <span>已导入「{imported.name}」为独立新世界（{imported.counts.entities ?? 0} 份资料 · {imported.counts.documents ?? 0} 篇文档 · {imported.counts.events ?? 0} 个事件）</span>
        {onOpenProject && <button type="button" className="primary" onClick={() => onOpenProject(imported.projectId)}>立即打开</button>}
      </div>}
    </div>}
  </details>
}
