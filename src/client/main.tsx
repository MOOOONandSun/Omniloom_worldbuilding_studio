import { lazy, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { CalendarPreset, Project, ProjectOverview, TemplatePreview, CreateProject } from '../shared/projects'
import {
  fetchSession, formatErrorMessage, loginSession, logoutSession, remember, request, RequestError, setAuthExpiredHandler, setPageGeneration, setRestoredHandler,
} from './api'
import type { SessionState } from './api'
import { ConfirmDialog, distinguish } from './guide'
import type { ConfirmRequest } from './guide'
import { defaultPaletteId, filmPalettes, isFilmPaletteId } from './palettes'
import type { FilmPaletteId } from './palettes'
import {
  auditionCue, getFeedbackPreferences, resetCueDeduplication, setFeedbackPreferences,
  stopAllAudio, subscribeFeedbackPreferences, unlockAudio,
} from './feedback'
import type { MotionPreference } from './feedback'
import type { WorkspaceNavigation } from './workspace'
import { LazyViewSlot } from './lazy-view'
import { BackupPanel } from './recovery/panel'
import { describe } from './field-meta'
import { buildHash, parseHash } from './router'
import type { AppRoute, WorkspaceRoute } from './router'
import { formatBytes } from './v05/types'
import { previewWorldTrash, purgeWorldTrash } from './v11/api'
import { formatErrorWithCounts } from './v11/types'
import type { WorldPurgePreview } from './v11/types'
import './studio.css'
import './v11/v11.css'

const loadWorkspace = async () => {
  await import('./zod-csp')
  const m = await import('./workspace')
  return { default: m.Workspace }
}
const LazyWorkspace = lazy(loadWorkspace)

const storedTheme = remember('theme')
const initialTheme: 'light' | 'dark' = storedTheme === 'dark' || storedTheme === 'light'
  ? storedTheme
  : (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
document.documentElement.dataset.theme = initialTheme

const storedPalette = remember('palette')
const initialPalette: FilmPaletteId = isFilmPaletteId(storedPalette) ? storedPalette : defaultPaletteId
document.documentElement.dataset.palette = initialPalette

export interface Run {
  (task: () => Promise<void>, notice?: string): void
  focus: () => void
}

const calendarPresets: { id: CalendarPreset; label: string }[] = [
  { id: 'standard365', label: '标准历（365天·年月日时分秒）' },
  { id: 'regular360', label: '规则历（360天·12月×30日）' },
  { id: 'single', label: '仅单级自定义单位' },
]

const blank: CreateProject = { name: '', summary: '', timeUnit: '年', templateId: 'blank', calendarPreset: 'standard365' }

function sortRecent(items: Project[]) {
  const last = remember('recent')
  return [...items.filter(x => x.id === last), ...items.filter(x => x.id !== last)]
}

function PalettePicker({ palette, onChange }: { palette: FilmPaletteId; onChange: (id: FilmPaletteId) => void }) {
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const current = filmPalettes.find(p => p.id === palette) ?? filmPalettes[0]!

  useEffect(() => {
    if (!open) return
    const onPointer = (e: Event) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        requestAnimationFrame(() => triggerRef.current?.focus())
      }
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return <div className="palette-picker" ref={boxRef}>
    <button
      ref={triggerRef}
      type="button"
      className="palette-trigger"
      aria-expanded={open}
      aria-haspopup="true"
      aria-label={'氛围色盘：' + current.name}
      onClick={() => setOpen(v => !v)}
    >
      <span className="palette-dots" aria-hidden="true">
        <span className="palette-dot" style={{ background: current.swatches[1] }} />
        <span className="palette-dot" style={{ background: current.swatches[2] }} />
      </span>
      <span className="palette-label">{current.name}</span>
    </button>
    {open && <div className="palette-menu" role="dialog" aria-label="选择胶片氛围色盘">
      {filmPalettes.map(item => <button
        key={item.id}
        type="button"
        className="palette-option"
        aria-pressed={item.id === palette}
        onClick={() => { onChange(item.id); setOpen(false) }}
      >
        <span className="palette-option-name">{item.name}</span>
        <span className="palette-swatches" aria-hidden="true">
          {item.swatches.map((hex, i) => <i key={i} style={{ background: hex }} />)}
        </span>
      </button>)}
    </div>}
  </div>
}

function FeedbackPicker() {
  const [open, setOpen] = useState(false)
  const [prefs, setPrefs] = useState(() => getFeedbackPreferences())
  const boxRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => subscribeFeedbackPreferences(() => setPrefs(getFeedbackPreferences())), [])

  useEffect(() => {
    if (!open) return
    const onPointer = (e: Event) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        requestAnimationFrame(() => triggerRef.current?.focus())
      }
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const motionLabels: Record<MotionPreference, string> = {
    system: '跟随系统',
    'no-decor': '关闭装饰动画',
    reduce: '减少动态效果',
  }

  return <div className="feedback-picker" ref={boxRef}>
    <button
      ref={triggerRef}
      type="button"
      className="feedback-trigger"
      aria-expanded={open}
      aria-haspopup="true"
      aria-label={prefs.soundEnabled ? '声音与动效偏好（微音效已开启）' : '声音与动效偏好（默认静音）'}
      onClick={() => setOpen(v => !v)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {prefs.soundEnabled
          ? <><path d="M11 5 6 9H3v6h3l5 4Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 5.5a9 9 0 0 1 0 13" /></>
          : <><path d="M11 5 6 9H3v6h3l5 4Z" /><path d="m22 9-6 6" /><path d="m16 9 6 6" /></>}
      </svg>
      <span className="feedback-label">{prefs.soundEnabled ? '音效开' : '静音'}</span>
    </button>
    {open && <div className="feedback-menu" role="dialog" aria-label="声音与动效偏好">
      <div className="feedback-section">
        <div className="wrap between">
          <b>程序化微音效</b>
          <button
            type="button"
            aria-pressed={prefs.soundEnabled}
            onClick={() => {
              const next = !prefs.soundEnabled
              if (next) unlockAudio()
              setFeedbackPreferences({ soundEnabled: next })
            }}
          >
            {prefs.soundEnabled ? '已开启' : '已静音'}
          </button>
        </div>
        <small>仅在落点、新建关系/分支与新推演完成时发声，默认静音，仅存本机。</small>
        <label className="feedback-vol-label">
          <span>音量 {Math.round(prefs.volume * 100)}%</span>
          <input
            type="range"
            className="feedback-range"
            min={0}
            max={100}
            step={5}
            aria-label="提示音音量"
            value={Math.round(prefs.volume * 100)}
            onChange={e => setFeedbackPreferences({ volume: Number(e.target.value) / 100 })}
          />
        </label>
        <div className="wrap" role="group" aria-label="试听提示音">
          <button type="button" className="quiet" onClick={() => auditionCue('place')}>试听落点</button>
          <button type="button" className="quiet" onClick={() => auditionCue('link')}>试听连线</button>
          <button type="button" className="quiet" onClick={() => auditionCue('finish')}>试听完成</button>
        </div>
      </div>
      <div className="feedback-section">
        <b>动态效果</b>
        <div className="feedback-motion-group" role="group" aria-label="动态效果偏好">
          {(['system', 'no-decor', 'reduce'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              aria-pressed={prefs.motion === mode}
              onClick={() => setFeedbackPreferences({ motion: mode })}
            >
              {motionLabels[mode]}
            </button>
          ))}
        </div>
      </div>
    </div>}
  </div>
}

function Studio() {
  const [pro, mode] = useState(() => remember('mode') === 'pro')
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme)
  const [palette, setPaletteState] = useState<FilmPaletteId>(initialPalette)
  const [session, setSession] = useState<SessionState | null>(null)
  const [inviteCode, setInviteCode] = useState('')
  const [authError, setAuthError] = useState('')
  const [projects, list] = useState<Project[]>()
  const [templates, preview] = useState<TemplatePreview[]>([])
  const [project, setProject] = useState<ProjectOverview>()
  const [initialInner, setInitialInner] = useState<WorkspaceRoute>()
  const [form, set] = useState(blank)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [busy, lock] = useState(false)
  const [error, fail] = useState('')
  const [status, message] = useState('')
  const [restoredElsewhere, setRestoredElsewhere] = useState(false)
  const [restoredMessage, setRestoredMessage] = useState('')
  const [restoreVersion, setRestoreVersion] = useState(0)
  const [spaceVersion, setSpaceVersion] = useState(0)
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [worldPurge, setWorldPurge] = useState<{ projectId?: string; preview: WorldPurgePreview }>()
  const [worldPurgeConfirm, setWorldPurgeConfirm] = useState('')
  const [worldPurgeError, setWorldPurgeError] = useState('')
  const [worldPurgeBusy, setWorldPurgeBusy] = useState(false)
  const [worldPurgeStaleTarget, setWorldPurgeStaleTarget] = useState<{ projectId?: string }>()
  const working = useRef(false)
  const workspaceNav = useRef<WorkspaceNavigation>(null)
  const projectRef = useRef<ProjectOverview | undefined>(undefined)
  projectRef.current = project
  const sessionRef = useRef<SessionState | null>(null)
  sessionRef.current = session
  const lastHash = useRef<string>(window.location.hash || '#/')

  const template = templates.find(t => t.id === form.templateId)
  const modified = !!(form.name || form.summary || form.timeUnit !== '年' || form.templateId !== 'blank' || (form.calendarPreset ?? 'standard365') !== 'standard365')
  const projectRows = useMemo(() => (projects ?? []).map(p => ({ id: p.id, label: p.name })), [projects])
  const activeProjects = useMemo(() => (projects ?? []).filter(x => !x.archivedAt), [projects])
  const deletedProjects = useMemo(() => (projects ?? []).filter(x => !!x.archivedAt), [projects])
  const publicMode = !!session?.publicMode
  const needsLogin = !!session?.publicMode && !session.authenticated
  const spaceScope = publicMode
    ? (session?.authenticated ? 'public:' + (session.spaceLabel ?? '') : 'public:unauth')
    : 'local'

  function syncHash(route: AppRoute, replace = false) {
    const target = buildHash(route)
    lastHash.current = target
    if (window.location.hash !== target) {
      if (replace) window.history.replaceState(null, '', target)
      else window.location.hash = target
    }
  }

  function toggleTheme() {
    const next: 'light' | 'dark' = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    document.documentElement.dataset.theme = next
    remember('theme', next)
  }

  function selectPalette(next: FilmPaletteId) {
    setPaletteState(next)
    document.documentElement.dataset.palette = next
    remember('palette', next)
  }

  function setMode(nextPro: boolean) {
    mode(nextPro)
    remember('mode', nextPro ? 'pro' : 'basic')
  }

  useEffect(() => {
    if (!status) return
    const timer = window.setTimeout(() => message(''), 5000)
    return () => window.clearTimeout(timer)
  }, [status])

  const focus = () => {
    fail('')
    requestAnimationFrame(() => { document.querySelector<HTMLElement>('#root main h1')?.focus(); window.scrollTo(0, 0) })
  }

  const run: Run = Object.assign(async (task: () => Promise<void>, notice = '') => {
    if (working.current) return
    working.current = true; lock(true); fail(''); message('')
    try { await task(); if (notice) message(notice) }
    catch (e) {
      if (e instanceof RequestError && (e.code === 'REVIEW_ENTRY' || e.code === 'AUTH_REQUIRED')) return
      fail(e instanceof Error ? e.message : '操作失败，请重试。')
      requestAnimationFrame(() => document.getElementById('error')?.focus())
    } finally { working.current = false; lock(false) }
  }, { focus })

  async function loadHomeData() {
    const [items, choices] = await Promise.all([request<Project[]>(''), request<TemplatePreview[]>('/project-templates')])
    list(sortRecent(items))
    preview(choices)
    return items
  }

  async function refreshHome(replaceHash = false) {
    clearWorldPurge()
    await loadHomeData()
    setProject(undefined)
    setInitialInner(undefined)
    syncHash({ kind: 'home' }, replaceHash)
    focus()
  }

  const home = () => run(() => refreshHome(false))

  async function enter(id: string, inner: WorkspaceRoute = { section: 'about' }, replaceHash = false) {
    clearWorldPurge()
    const overview = await request<ProjectOverview>('/' + id)
    setInitialInner(inner)
    setProject(overview)
    remember('recent', id)
    syncHash({ kind: 'world', worldId: id, inner }, replaceHash)
    focus()
  }

  async function initWorkspaceFromHash() {
    await loadHomeData()
    const initial = parseHash(window.location.hash)
    if (initial.kind === 'world') {
      try {
        await enter(initial.worldId, initial.inner, true)
        return
      } catch (err) {
        syncHash({ kind: 'home' }, true)
        throw err
      }
    }
    syncHash({ kind: 'home' }, true)
    focus()
  }

  function bootstrap() {
    run(async () => {
      const currentSession = await fetchSession()
      setSession(currentSession)
      if (currentSession.publicMode && !currentSession.authenticated) {
        focus()
        return
      }
      await initWorkspaceFromHash()
    })
  }

  function applyHashRoute(target: AppRoute) {
    if (target.kind === 'home') {
      run(() => refreshHome(true))
    } else {
      run(async () => {
        try {
          await enter(target.worldId, target.inner, true)
        } catch (err) {
          syncHash({ kind: 'home' }, true)
          setProject(undefined)
          throw err
        }
      })
    }
  }

  useEffect(() => {
    setAuthExpiredHandler(msg => {
      setPageGeneration(undefined)
      setSession({ publicMode: true, authenticated: false })
      setProject(undefined)
      setInitialInner(undefined)
      list(undefined)
      setRestoredElsewhere(false)
      setRestoredMessage('')
      setWorldPurge(undefined)
      setWorldPurgeConfirm('')
      setWorldPurgeError('')
      setWorldPurgeStaleTarget(undefined)
      setSpaceVersion(v => v + 1)
      fail('')
      setAuthError(msg || '会话已失效，请重新输入测试邀请码。')
    })
    setRestoredHandler(msg => {
      setRestoredElsewhere(true)
      setRestoredMessage(msg || '服务已重启或整库已恢复。下方未保存的输入仍保留，请先复制再重新载入工作台。')
      clearWorldPurge()
    })

    bootstrap()

    function onHashChange() {
      if (sessionRef.current?.publicMode && !sessionRef.current.authenticated) return
      if (window.location.hash === lastHash.current) return
      const target = parseHash(window.location.hash)
      const current = projectRef.current
      if (current && target.kind === 'world' && target.worldId === current.project.id) {
        syncHash(target, true)
        if (workspaceNav.current) workspaceNav.current.navigate(target.inner)
        else setInitialInner(target.inner)
        return
      }
      if (current && workspaceNav.current?.hasUnsaved()) {
        window.history.replaceState(null, '', lastHash.current)
        workspaceNav.current.confirmLeave(() => applyHashRoute(target))
        return
      }
      applyHashRoute(target)
    }

    function restored(event: StorageEvent) {
      if (event.key !== 'omniloom.restored' || !event.newValue) return
      let targetScope: string | undefined
      try {
        const parsed = JSON.parse(event.newValue) as { scope?: unknown }
        if (typeof parsed?.scope === 'string') targetScope = parsed.scope
      } catch { /* legacy plain backup id */ }
      const currentSession = sessionRef.current
      if (!currentSession) return
      const currentScope = currentSession.publicMode
        ? (currentSession.authenticated ? 'public:' + (currentSession.spaceLabel ?? '') : 'public:unauth')
        : 'local'
      if (targetScope && targetScope !== currentScope) return
      setRestoredElsewhere(true)
      setRestoredMessage('其他标签页已恢复整库。下方未保存的内容仍保留，请先复制后再重新载入工作台。')
      clearWorldPurge()
    }
    function warn(e: BeforeUnloadEvent) {
      if (working.current || document.querySelector('[data-dirty=true]')) {
        e.preventDefault(); e.returnValue = true
      }
    }
    window.addEventListener('hashchange', onHashChange)
    window.addEventListener('storage', restored)
    window.addEventListener('beforeunload', warn)
    return () => {
      setAuthExpiredHandler(undefined)
      setRestoredHandler(undefined)
      window.removeEventListener('hashchange', onHashChange)
      window.removeEventListener('beforeunload', warn)
      window.removeEventListener('storage', restored)
    }
  }, [])

  function handleLogin() {
    const trimmed = inviteCode.trim()
    if (!trimmed) {
      setAuthError('请输入测试邀请码。')
      return
    }
    setAuthError('')
    run(async () => {
      try {
        const nextSession = await loginSession(trimmed)
        setSession(nextSession)
        setInviteCode('')
        setAuthError('')
        setRestoredElsewhere(false)
        setRestoredMessage('')
        setWorldPurge(undefined)
        setWorldPurgeConfirm('')
        setWorldPurgeError('')
        setWorldPurgeStaleTarget(undefined)
        setSpaceVersion(v => v + 1)
        remember('recent', '')
        await initWorkspaceFromHash()
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : '邀请码验证失败，请重试。')
        throw new RequestError('REVIEW_ENTRY', '登录失败')
      }
    })
  }

  function doLogout() {
    run(async () => {
      const nextSession = await logoutSession()
      setPageGeneration(undefined)
      setSession(nextSession)
      setProject(undefined)
      setInitialInner(undefined)
      list(undefined)
      set(blank)
      setAuthError('')
      setRestoredElsewhere(false)
      setRestoredMessage('')
      setWorldPurge(undefined)
      setWorldPurgeConfirm('')
      setWorldPurgeError('')
      setWorldPurgeStaleTarget(undefined)
      setSpaceVersion(v => v + 1)
      remember('recent', '')
      syncHash({ kind: 'home' }, true)
      focus()
    }, '已退出测试空间')
  }

  function requestLogout() {
    const hasUnsaved = workspaceNav.current?.hasUnsaved() || (!project && modified)
    if (hasUnsaved) {
      setConfirmReq({
        title: '有未保存的修改',
        message: '退出当前测试空间会丢失尚未保存的修改。确定要退出吗？',
        confirmLabel: '放弃并退出',
        cancelLabel: '继续编辑',
        onConfirm: doLogout,
      })
      return
    }
    doLogout()
  }

  function add() {
    run(async () => {
      if (!form.name.trim() || !form.timeUnit.trim()) throw Error('请填写世界名称和顶级时间单位名，不能仅输入空格。')
      const item = await request<Project>('', 'POST', form)
      list(prev => [item, ...(prev ?? [])]); set(blank); setOptionsOpen(false)
      try { await enter(item.id) } catch { throw Error('世界观已创建，读取失败。请从总览重新打开。') }
    }, '世界观已创建')
  }

  function clearWorldPurge() {
    setWorldPurge(undefined)
    setWorldPurgeConfirm('')
    setWorldPurgeError('')
    setWorldPurgeStaleTarget(undefined)
  }

  function setWorldDeleted(world: Project, deleted: boolean) {
    run(async () => {
      const updated = await request<Project>('/' + world.id + '/archive', 'PATCH', { archived: deleted })
      clearWorldPurge()
      list(prev => (prev ?? []).map(item => item.id === updated.id ? updated : item))
    }, deleted ? '世界观已移入回收站，可随时恢复' : '世界观已恢复')
  }

  async function openWorldPurgePreview(projectId?: string) {
    if (worldPurgeBusy) return
    setWorldPurgeBusy(true)
    setWorldPurgeError('')
    setWorldPurgeStaleTarget(undefined)
    setWorldPurgeConfirm('')
    try {
      const data = await previewWorldTrash(projectId)
      if (!data.projects.length) {
        setWorldPurge(undefined)
        await loadHomeData()
        message('回收站中已没有可彻底删除的世界观。')
        return
      }
      setWorldPurge({ projectId, preview: data })
    } catch (err) {
      setWorldPurge(undefined)
      setWorldPurgeError(formatErrorWithCounts(err, pro, '无法获取彻底删除预览，请刷新列表后重试。'))
    } finally {
      setWorldPurgeBusy(false)
    }
  }

  async function submitWorldPurge() {
    if (!worldPurge || worldPurgeBusy || worldPurgeConfirm !== worldPurge.preview.confirm) return
    setWorldPurgeBusy(true)
    setWorldPurgeError('')
    setWorldPurgeStaleTarget(undefined)
    try {
      const result = await purgeWorldTrash({
        projectId: worldPurge.projectId,
        token: worldPurge.preview.token,
        confirm: worldPurge.preview.confirm,
      })
      clearWorldPurge()
      await loadHomeData()
      const count = result.purged.length
      message(count === 1
        ? `已彻底删除世界观「${result.purged[0]!.name}」`
        : `已清空世界观回收站，共彻底删除 ${count} 座世界观`)
    } catch (err) {
      if (err instanceof RequestError && (err.code === 'PURGE_STALE' || err.code === 'PURGE_CONFIRMATION')) {
        const prevTarget = { projectId: worldPurge.projectId }
        setWorldPurge(undefined)
        setWorldPurgeConfirm('')
        setWorldPurgeStaleTarget(prevTarget)
        setWorldPurgeError('回收站名单或世界内容已发生变化，已作废旧确认。请点击「重新预览」核对最新影响范围。')
        void loadHomeData().catch(() => undefined)
      } else {
        setWorldPurgeError(formatErrorWithCounts(err, pro, '彻底删除未能完成，请刷新列表核对。'))
      }
    } finally {
      setWorldPurgeBusy(false)
    }
  }

  useEffect(() => {
    stopAllAudio()
    resetCueDeduplication()
  }, [spaceScope, restoredElsewhere, restoreVersion, spaceVersion])

  return <>
    <a href="#body" className="skip">跳至工作区</a>
    <header>
      <span className="brand-mark">
        <img width="28" height="32" src="/compass.svg" alt="" />
        <b>织界 <span>OMNILOOM</span></b>
      </span>
      {project && !needsLogin && <button
        type="button"
        className="cmd-trigger"
        aria-label="快速跳转或指令"
        onClick={() => workspaceNav.current?.openCommand()}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.8-3.8" /></svg>
        <span>快速跳转</span>
        <kbd>Ctrl K</kbd>
      </button>}
      {publicMode && session?.authenticated ? (
        <div className="space-bar wrap">
          <span className="space-badge">测试空间 · {session.spaceLabel}</span>
          <button type="button" className="quiet space-logout" onClick={requestLogout}>退出</button>
        </div>
      ) : (
        <small className="header-status">{busy ? '正在处理…' : publicMode ? '公网测试' : '本机工作台'}</small>
      )}
      <div className="header-controls wrap">
        <FeedbackPicker />
        <PalettePicker palette={palette} onChange={selectPalette} />
        <button type="button" className="theme-toggle"
          aria-label={theme === 'dark' ? '切换为浅色外观' : '切换为深色外观'}
          aria-pressed={theme === 'dark'}
          onClick={toggleTheme}>
          {theme === 'dark' ? '☀ 浅色' : '☾ 深色'}
        </button>
        <div className="switch" role="group" aria-label="显示模式">
          {[false, true].map(v => <button type="button" key={String(v)} aria-pressed={pro === v}
            onClick={() => setMode(v)}>{v ? '专业' : '基础'}</button>)}
        </div>
      </div>
    </header>
    <div role="status" aria-live="polite" className="notice-region">
      {status && <div className="notice">
        <span className="notice-mark" aria-hidden="true">✓</span>
        <span>{status}</span>
        <button type="button" className="notice-close" aria-label="关闭提示" onClick={() => message('')}>×</button>
      </div>}
    </div>
    {error && <div tabIndex={-1} role="alert" id="error" className="warning">
      <span>{formatErrorMessage(error, pro)}</span>
      <button type="button" onClick={() => fail('')}>关闭提示</button>
    </div>}
    {restoredElsewhere && <div role="alert" className="warning wrap between">
      <span>{restoredMessage || '服务已重启或整库已恢复。当前页面未保存的输入仍保留，请先复制再重新载入工作台。'}</span>
      <button type="button" className="primary" onClick={() => location.reload()}>重新载入工作台</button>
    </div>}
    <div id="body" tabIndex={-1} inert={busy} data-dirty={!needsLogin && modified}>
      {needsLogin ? (
        <main className="home auth-gate">
          <div className="hero"><small>公网测试 / 织界</small>
            <h1 tabIndex={-1}>进入内测空间</h1>
          </div>
          <form className="content auth-form" noValidate onSubmit={e => { e.preventDefault(); handleLogin() }}>
            <label>测试邀请码
              <input required autoComplete="off" placeholder="输入测试邀请码" maxLength={200}
                value={inviteCode} onChange={e => setInviteCode(e.target.value)} />
            </label>
            {authError && <p role="alert" className="warning auth-error">{authError}</p>}
            <button type="submit" className="primary" disabled={busy}>进入测试空间</button>
          </form>
        </main>
      ) : project ? <LazyViewSlot
        key={project.project.id + ':' + restoreVersion}
        label="世界观工作台"
        initialComponent={LazyWorkspace}
        retryLoader={loadWorkspace}
        exportName="Workspace"
        resetKey={project.project.id + ':' + restoreVersion}
        restoredElsewhere={restoredElsewhere}
        backLabel="返回我的世界观"
        onBack={home}
        componentProps={{
          initial: project,
          initialRoute: initialInner,
          pro,
          publicMode,
          restoredElsewhere,
          theme,
          onToggleTheme: toggleTheme,
          onSetPro: setMode,
          run,
          leave: home,
          navigation: workspaceNav,
          onRouteChange: (inner, replace) => syncHash({ kind: 'world', worldId: project.project.id, inner }, replace),
          onProjectUpdated: updated => list(prev => prev?.map(item => item.id === updated.id ? updated : item)),
        }}
      /> :
        <main className="home">
          <div className="hero"><small>{publicMode ? `测试空间 · ${session?.spaceLabel}` : '织界工作台'}</small>
            <h1 tabIndex={-1}>我的世界观</h1>
          </div>
          {!projects ? !busy && <div className="content"><button type="button" onClick={session ? home : bootstrap}>重新连接</button></div> : <section className="content">
            <form className="start" noValidate onSubmit={e => { e.preventDefault(); add() }}>
              <div className="start-line">
                <label>世界名称<input required placeholder="输入世界名称" maxLength={120} value={form.name} onChange={e => set({ ...form, name: e.target.value })} /></label>
                <button type="submit" className="primary">创建世界观</button>
              </div>
              <details open={optionsOpen} onToggle={e => setOptionsOpen(e.currentTarget.open)}>
                <summary>历法预设、模板与简介（可选）</summary>
                <h2>初始历法预设</h2>
                <div className="wrap">{calendarPresets.map(preset => <button type="button" key={preset.id}
                  aria-pressed={(form.calendarPreset ?? 'standard365') === preset.id}
                  onClick={() => set({ ...form, calendarPreset: preset.id })}>{preset.label}</button>)}</div>
                <label>顶级时间单位名<input maxLength={120} placeholder="默认：年" value={form.timeUnit} onChange={e => set({ ...form, timeUnit: e.target.value })} /></label>
                <h2>选择模板</h2>
                <div className="wrap">{templates.map(t => <button type="button" key={t.id} aria-pressed={template === t} onClick={() => set({ ...form, templateId: t.id })}>{t.name}</button>)}</div>
                {template && <section className="preview">
                  <b>模板预览</b><p>{template.summary}</p>
                  {template.types.length > 0 && <p>包含类别　{template.types.join('、')}</p>}
                  {template.fields.map(f => <small key={f.ownerName + f.key}>{f.ownerName} / {f.key}{pro ? ' · ' + describe(f) : ''}</small>)}
                </section>}
                <label>世界简介<textarea maxLength={10000} rows={3} value={form.summary} onChange={e => set({ ...form, summary: e.target.value })} /></label>
                {modified && <button type="button" onClick={() => setConfirmReq({
                  title: '清空尚未创建的世界资料？',
                  message: '世界名称、历法预设、模板和简介都会恢复默认。',
                  confirmLabel: '确认清空',
                  cancelLabel: '继续填写',
                  onConfirm: () => set(blank),
                })}>清空输入</button>}
              </details>
            </form>
            {!!activeProjects.length && <section className="world-list" aria-label="已有世界观">
              <h2>打开已有世界观</h2>
              <div className="world-grid">
                {activeProjects.map(x => <article className="world-card" key={x.id}>
                  <button type="button" className="project" onClick={() => run(() => enter(x.id))}>
                    <div className="world-card-head">
                      <b>{distinguish(projectRows, x.id)}</b>
                      {x.id === remember('recent') && <span className="world-card-recent">最近打开</span>}
                    </div>
                    <p className="world-card-summary">{x.summary || '暂无简介'}</p>
                  </button>
                  <div className="world-card-foot">
                    <small className="project-meta">单位 {x.timeUnit}{pro ? ' · ' + x.id.slice(0, 8) : ''}</small>
                    <button type="button" className="quiet project-archive" aria-label={'删除世界观 ' + x.name}
                      onClick={() => setConfirmReq({
                        title: '删除世界观',
                        message: `删除「${x.name}」？删除后移入回收站，所有资料、文档、事件和历史修订都会完整保留，可随时恢复。`,
                        confirmLabel: '确认删除',
                        cancelLabel: '取消',
                        onConfirm: () => setWorldDeleted(x, true),
                      })}>删除</button>
                  </div>
                </article>)}
              </div>
            </section>}
            {!!deletedProjects.length && <details className="archived-worlds">
              <summary>回收站 · 已删除世界观（{deletedProjects.length}）</summary>
              <div className="v11-trash-head-bar">
                <small>已移入回收站的世界观不会影响正在创作的世界，可随时恢复或彻底删除。</small>
                <button
                  type="button"
                  className="v11-danger-btn"
                  disabled={worldPurgeBusy || busy}
                  onClick={() => void openWorldPurgePreview(undefined)}
                >
                  清空世界观回收站
                </button>
              </div>
              {worldPurgeError && <div role="alert" className="warning" style={{ display: 'grid', gap: 8, marginBottom: 10 }}>
                <span>{worldPurgeError}</span>
                <div className="wrap">
                  {worldPurgeStaleTarget && (
                    <button type="button" disabled={worldPurgeBusy} onClick={() => void openWorldPurgePreview(worldPurgeStaleTarget.projectId)}>
                      重新预览
                    </button>
                  )}
                  <button type="button" className="quiet" onClick={clearWorldPurge}>关闭</button>
                </div>
              </div>}
              {worldPurge && (
                <div className="v11-danger-box" role="region" aria-label="确认彻底删除世界观" style={{ marginBottom: 12 }}>
                  <h3>{worldPurge.projectId ? '确认彻底删除世界观' : '确认清空世界观回收站'}</h3>
                  <p>
                    <strong>不可撤销：</strong>彻底删除将永久清除下列 {worldPurge.preview.projects.length} 座世界观内的全部资料、文档、事件、世界线、历史修订、采纳收据和附件。
                    已创建的独立整库备份不受影响；建议在彻底删除前先在下方创建一次整库备份。
                  </p>
                  <ul className="v11-world-list">
                    {worldPurge.preview.projects.map(item => (
                      <li key={item.id}>
                        <strong>
                          {distinguish(projectRows, item.id)}
                          <small style={{ marginLeft: 8, fontWeight: 400 }}>ID {item.id.slice(0, 8)}</small>
                        </strong>
                        <small>
                          资料 {item.entities} 份 · 文档 {item.documents} 篇 · 事件 {item.events} 个 · 附件 {item.attachments} 件（{formatBytes(item.attachmentBytes)}）
                        </small>
                      </li>
                    ))}
                  </ul>
                  <label>
                    输入“{worldPurge.preview.confirm}”确认永久删除
                    <input
                      autoComplete="off"
                      placeholder={worldPurge.preview.confirm}
                      value={worldPurgeConfirm}
                      disabled={worldPurgeBusy}
                      onChange={e => setWorldPurgeConfirm(e.target.value)}
                    />
                  </label>
                  <div className="wrap">
                    <button
                      type="button"
                      className="v11-danger-solid"
                      disabled={worldPurgeBusy || worldPurgeConfirm !== worldPurge.preview.confirm}
                      onClick={() => void submitWorldPurge()}
                    >
                      {worldPurgeBusy ? '正在彻底删除…' : `确认${worldPurge.preview.confirm}`}
                    </button>
                    <button type="button" disabled={worldPurgeBusy} onClick={clearWorldPurge}>取消</button>
                  </div>
                </div>
              )}
              {deletedProjects.map(x => <div className="project-row archived" key={x.id}>
                <div className="archived-info">
                  <b>{distinguish(projectRows, x.id)}</b>
                  <span className="archived-tag">已删除</span>
                  <small>{x.summary || '暂无简介'} · 单位 {x.timeUnit}{pro ? ' / ' + x.id.slice(0, 8) : ''}</small>
                </div>
                <div className="wrap archived-actions">
                  <button type="button" onClick={() => run(() => enter(x.id))}>查看</button>
                  <button type="button" className="primary" disabled={worldPurgeBusy} onClick={() => setWorldDeleted(x, false)}>恢复</button>
                  <button
                    type="button"
                    className="v11-danger-btn"
                    disabled={worldPurgeBusy || busy}
                    onClick={() => void openWorldPurgePreview(x.id)}
                  >
                    彻底删除
                  </button>
                </div>
              </div>)}
            </details>}
            <BackupPanel
              key={spaceScope + ':' + spaceVersion}
              projects={projects}
              pro={pro}
              publicMode={publicMode}
              spaceScope={spaceScope}
              restoredElsewhere={restoredElsewhere}
              run={run}
              refresh={() => refreshHome(true)}
              onRestored={() => { clearWorldPurge(); setRestoreVersion(v => v + 1) }}
              onOpenProject={id => run(() => enter(id, { section: 'about' }, false))}
            />
          </section>}
        </main>}
    </div>
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </>
}
createRoot(document.getElementById('root')!).render(<Studio />)
