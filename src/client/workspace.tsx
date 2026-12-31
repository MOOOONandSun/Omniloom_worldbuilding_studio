import { Categories, ConfirmDialog, Help, distinguish } from './guide'
import type { ConfirmRequest } from './guide'
import type { EntryResult } from '../shared/projects'
import { lazy, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { Ref } from 'react'
import type { Project, ProjectOverview, EntityDetail, NamedDefinition, FieldDefinition, DefineField } from '../shared/projects'
import { request, remember, RequestError } from './api'
import type { CommandItem } from './command-palette'
import { EntityForm, RelatedEvents, cards, times, kinds, describe, draft, dirty, payload } from './entity'
import type { Draft } from './entity'
import { LazyViewSlot } from './lazy-view'
import type { Run } from './main'
import { documentDirty } from './documents/draft'
import type { DocumentDraft, DocumentsNavigation } from './documents/draft'
import type { TimeSelection, TimeNavigation } from './time/view'
import type { TimeDraft } from './time/editor'
import { defaultPrecision, fallbackCalendar } from './time/date-input'
import { parseTick } from '../shared/time'
import { eventDirty } from './events/draft'
import type { EventDraft, EventsNavigation } from './events/draft'
import type { WorkspaceRoute } from './router'
import { historySections, isHistorySection } from './history/common'
import type { HistorySection } from './history/common'
import { fieldLabel, isV03Section, v03Sections } from './v03/types'
import type { V03Capabilities, V03Section, WorldlineBranch } from './v03/types'
import type { V04Capabilities } from './v04/types'
import { probeV05Capabilities } from './v05/api'
import type { V05Capabilities } from './v05/types'
import type { SinglePurgeTarget } from './v11/purge-dialog'
import './v03/v03.css'
import './v11/v11.css'

const loadCommandPalette = () => import('./command-palette').then(m => ({ default: m.CommandPalette }))
const loadDocumentsView = () => import('./documents/view').then(m => ({ default: m.DocumentsView }))
const loadEventsView = () => import('./events/view').then(m => ({ default: m.EventsView }))
const loadTimeView = () => import('./time/view').then(m => ({ default: m.TimeView }))
const loadCalendarPanel = () => import('./time/calendar-panel').then(m => ({ default: m.CalendarPanel }))
const loadTimelineView = () => import('./history/timeline').then(m => ({ default: m.TimelineView }))
const loadGraphView = () => import('./history/graph').then(m => ({ default: m.GraphView }))
const loadChecksView = () => import('./history/checks-revisions').then(m => ({ default: m.ChecksView }))
const loadRevisionsView = () => import('./history/checks-revisions').then(m => ({ default: m.RevisionsView }))
const loadDefinitionsManager = () => import('./v03/definitions').then(m => ({ default: m.DefinitionsManager }))
const loadMapsView = () => import('./v03/maps').then(m => ({ default: m.MapsView }))
const loadWorldlinesView = () => import('./v03/worldlines').then(m => ({ default: m.WorldlinesView }))
const loadKnowledgeView = () => import('./v03/knowledge').then(m => ({ default: m.KnowledgeView }))
const loadNovelsView = () => import('./v03/novels').then(m => ({ default: m.NovelsView }))
const loadStoryThreadsView = () => import('./v03/story-threads').then(m => ({ default: m.StoryThreadsView }))
const loadSimulationView = () => import('./v04/simulation').then(m => ({ default: m.SimulationView }))
const loadSlotImageControl = () => import('./v05/attachments').then(m => ({ default: m.SlotImageControl }))
const loadOwnerAttachments = () => import('./v05/attachments').then(m => ({ default: m.OwnerAttachments }))
const loadAttachmentsLibraryView = () => import('./v05/attachments-library').then(m => ({ default: m.AttachmentsLibraryView }))
const loadWorldTrashView = () => import('./v11/trash-panel').then(m => ({ default: m.WorldTrashView }))
const loadSingleTrashPurgeDialog = () => import('./v11/purge-dialog').then(m => ({ default: m.SingleTrashPurgeDialog }))

const LazyCommandPalette = lazy(loadCommandPalette)
const LazyDocumentsView = lazy(loadDocumentsView)
const LazyEventsView = lazy(loadEventsView)
const LazyTimeView = lazy(loadTimeView)
const LazyCalendarPanel = lazy(loadCalendarPanel)
const LazyTimelineView = lazy(loadTimelineView)
const LazyGraphView = lazy(loadGraphView)
const LazyChecksView = lazy(loadChecksView)
const LazyRevisionsView = lazy(loadRevisionsView)
const LazyDefinitionsManager = lazy(loadDefinitionsManager)
const LazyMapsView = lazy(loadMapsView)
const LazyWorldlinesView = lazy(loadWorldlinesView)
const LazyKnowledgeView = lazy(loadKnowledgeView)
const LazyNovelsView = lazy(loadNovelsView)
const LazyStoryThreadsView = lazy(loadStoryThreadsView)
const LazySimulationView = lazy(loadSimulationView)
const LazySlotImageControl = lazy(loadSlotImageControl)
const LazyOwnerAttachments = lazy(loadOwnerAttachments)
const LazyAttachmentsLibraryView = lazy(loadAttachmentsLibraryView)
const LazyWorldTrashView = lazy(loadWorldTrashView)
const LazySingleTrashPurgeDialog = lazy(loadSingleTrashPurgeDialog)

export interface WorkspaceNavigation {
  hasUnsaved: () => boolean
  navigate: (route: WorkspaceRoute) => void
  confirmLeave: (action: () => void) => void
  openCommand: () => void
}

const empty = { kind: 'type' as 'type' | 'component', name: '' }
const field: Omit<DefineField, 'owner'> = { key: '', valueKind: 'text', cardinality: 'single', temporalMode: 'static' }

function NavIcon({ name }: { name: 'schema' | 'documents' | 'events' | 'calendar' | 'attachments' | 'trash' | HistorySection | V03Section | 'simulation' }) {
  const paths: Record<typeof name, string> = {
    schema: 'M4 6h16M4 12h10M4 18h14M18 11v6M15 14h6',
    documents: 'M6 3h9l4 4v14H6ZM15 3v4h4M9 11h6M9 15h6',
    events: 'M12 3l2.6 5.4L20 9.2l-4 3.9.9 5.5L12 16l-4.9 2.6.9-5.5-4-3.9 5.4-.8Z',
    calendar: 'M4 7h16v13H4ZM8 3v4M16 3v4M4 11h16M9 15h2M13 15h2',
    attachments: 'M21 11.5l-8.4 8.4a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-9.2 9.2a1.7 1.7 0 0 1-2.4-2.4l8.4-8.4',
    trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
    timeline: 'M6 4v16M6 8h12M6 14h9M6 20h14',
    graph: 'M6 12a2.5 2.5 0 1 0 0 .1ZM18 6a2.5 2.5 0 1 0 0 .1ZM18 18a2.5 2.5 0 1 0 0 .1ZM8.3 10.9l7.4-3.8M8.3 13.1l7.4 3.8',
    checks: 'M12 3l8 4v5c0 4.8-3.4 8-8 9-4.6-1-8-4.2-8-9V7ZM9 12l2 2 4-4',
    revisions: 'M4 12a8 8 0 1 0 2.3-5.6L4 8.7M4 4v4.7h4.7M12 8v4l3 2',
    maps: 'M3 6.5l6-2.5 6 2.5 6-2.5v13.5l-6 2.5-6-2.5-6 2.5ZM9 4v13.5M15 6.5V20',
    worldlines: 'M6 4v16M6 10h6a4 4 0 0 1 4 4v6M6 4a2 2 0 1 0 0 .1ZM16 20a2 2 0 1 0 0 .1Z',
    knowledge: 'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
    novels: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H12v18H6.5A2.5 2.5 0 0 1 4 18.5ZM20 5.5A2.5 2.5 0 0 0 17.5 3H12v18h5.5a2.5 2.5 0 0 0 2.5-2.5Z',
    'story-threads': 'M5 6h14M5 12h10M5 18h14M15 12l4-4M15 12l4 4',
    simulation: 'M6 3h12M6 21h12M8 3v4l4 5-4 5v4M16 3v4l-4 5 4 5v4',
  }
  return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>
}

export function Workspace({
  initial, initialRoute, pro, publicMode = false, restoredElsewhere = false, theme, onToggleTheme, onSetPro, run, leave, onRouteChange, onProjectUpdated, navigation,
}: {
  initial: ProjectOverview
  initialRoute?: WorkspaceRoute
  pro: boolean
  publicMode?: boolean
  restoredElsewhere?: boolean
  theme: 'light' | 'dark'
  onToggleTheme: () => void
  onSetPro: (pro: boolean) => void
  run: Run
  leave: () => void
  onRouteChange: (route: WorkspaceRoute, replace?: boolean) => void
  onProjectUpdated: (project: Project) => void
  navigation?: Ref<WorkspaceNavigation>
}) {
  const [p, setP] = useState(initial)
  const { project, entities, types, components } = p
  const worldDeleted = !!project.archivedAt
  const root = '/' + project.id
  const position = 'entity.' + project.id
  const recent = entities.find(x => x.id === remember(position))

  const calendars = useMemo(
    () => (p.calendars && p.calendars.length ? p.calendars : [fallbackCalendar(project.timeUnit)]),
    [p.calendars, project.timeUnit],
  )
  const calKey = 'cal.' + project.id
  const [selectedCalendarId, setSelectedCalendarId] = useState<string>(() => remember(calKey) ?? '')
  const activeCalendar = calendars.find(c => c.id === selectedCalendarId) ?? calendars.find(c => c.isDefault) ?? calendars[0]!

  function selectCalendar(id: string) {
    setSelectedCalendarId(id)
    remember(calKey, id)
  }

  // V0.3 Capabilities & Worldline Branches
  const fallbackMainBranch: WorldlineBranch = useMemo(() => ({
    id: project.mainBranchId,
    name: '主线',
    isMain: true,
    version: 1,
    archivedAt: null,
    parentId: null,
    forkTick: null,
    basisRevision: null,
    createdRevision: 0,
    universeId: null,
    realmId: null,
  }), [project.mainBranchId])

  const [capabilities, setCapabilities] = useState<V03Capabilities>()
  const [v04Capabilities, setV04Capabilities] = useState<V04Capabilities>()
  const [v04Ready, setV04Ready] = useState(false)
  const [v05Capabilities, setV05Capabilities] = useState<V05Capabilities>()
  const [v05Ready, setV05Ready] = useState(false)
  const [attachmentsVersion, setAttachmentsVersion] = useState(0)
  const [allBranches, setAllBranches] = useState<WorldlineBranch[]>([fallbackMainBranch])
  const branches = useMemo(() => {
    const active = allBranches.filter(b => !b.archivedAt)
    return active.length ? active : [fallbackMainBranch]
  }, [allBranches])
  const branchKey = 'branch.' + project.id
  const [selectedBranchId, setSelectedBranchId] = useState<string>(() => remember(branchKey) ?? project.mainBranchId)
  const activeBranch = branches.find(b => b.id === selectedBranchId) ?? branches.find(b => b.isMain) ?? fallbackMainBranch
  const isForkBranch = activeBranch.id !== project.mainBranchId
  const activeBranchRoot = isForkBranch ? `${root}/v03/branches/${activeBranch.id}` : root

  async function refreshBranches() {
    const list = await request<WorldlineBranch[]>(root + '/v03/branches?includeDeleted=1')
    if (list.length) setAllBranches(list)
  }

  useEffect(() => {
    let active = true
    setV04Ready(false)
    setV05Ready(false)
    setV05Capabilities(undefined)
    void Promise.all([
      request<V03Capabilities>(root + '/v03/capabilities').catch(() => undefined),
      request<WorldlineBranch[]>(root + '/v03/branches?includeDeleted=1').catch(() => undefined),
      request<V04Capabilities>(root + '/v04/capabilities').catch(() => undefined),
      probeV05Capabilities(root),
    ]).then(([caps, list, caps04, caps05]) => {
      if (!active) return
      if (caps) setCapabilities(caps)
      if (list && list.length) setAllBranches(list)
      if (caps04 && caps04.api === 'omniloom-v0.4-backend') setV04Capabilities(caps04)
      if (caps05) setV05Capabilities(caps05)
      setV04Ready(true)
      setV05Ready(true)
    })
    return () => { active = false }
  }, [root])

  const [page, setPage] = useState('about')
  const [menu, setMenu] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const [query, search] = useState('')
  const [showTrash, setShowTrash] = useState(false)
  const [infoEdits, setInfo] = useState<Partial<Pick<Project, 'name' | 'summary'>>>({})
  const [infoOpen, setInfoOpen] = useState(false)
  const [calendarDirty, setCalendarDirty] = useState(false)
  const [novelDirty, setNovelDirty] = useState(false)
  const [simDirty, setSimDirty] = useState(false)
  const [v03Focus, setV03Focus] = useState<{ mapId?: string; novelId?: string; sceneId?: string; threadId?: string; experimentId?: string }>({})
  const info = { ...project, ...infoEdits }

  function changeInfo(key: 'name' | 'summary', value: string) {
    const edits = { ...infoEdits }
    if (value === project[key]) delete edits[key]
    else edits[key] = value
    setInfo(edits)
  }

  function syncOverview(next: ProjectOverview) {
    setInfo(previous => {
      const edits = { ...previous }
      if (edits.name === next.project.name) delete edits.name
      if (edits.summary === next.project.summary) delete edits.summary
      return edits
    })
    setP(next)
    onProjectUpdated(next.project)
  }

  const [definition, define] = useState(empty)
  const [owner, select] = useState(types[0]?.id ?? components[0]?.id ?? '')
  const [f, setField] = useState(field)
  const [records, setRecords] = useState<Record<string, Draft>>({})
  const [documentDraft, setDocumentDraft] = useState<DocumentDraft>()
  const [eventDraft, setEventDraft] = useState<EventDraft>()
  const [docsMounted, setDocsMounted] = useState(false)
  const [eventsMounted, setEventsMounted] = useState(false)
  const [pendingDocOpen, setPendingDocOpen] = useState<{ id: string; force?: boolean; nonce: number }>()
  const [pendingEventOpenState, setPendingEventOpenState] = useState<{ id: string; force?: boolean; nonce: number }>()
  const openNonceRef = useRef(0)
  const [eventsVersion, setEventsVersion] = useState(0)
  const timeKey = 'tick.' + project.id
  const precKey = 'prec.' + project.id
  const [timeSelection, setTimeSelection] = useState<TimeSelection>(() => ({
    tick: parseTick(remember(timeKey) ?? '') ?? 0,
    precision: parseTick(remember(precKey) ?? '') ?? defaultPrecision(activeCalendar),
    revision: '',
    statuses: 'canon',
  }))
  const [timeDrafts, setTimeDrafts] = useState<Record<string, TimeDraft>>({})
  const [historySlot, setHistorySlot] = useState<HTMLDivElement | null>(null)
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [entityPurgeTarget, setEntityPurgeTarget] = useState<SinglePurgeTarget>()
  const timeNav = useRef<TimeNavigation>(null)
  const docsNav = useRef<DocumentsNavigation>(null)
  const eventsNav = useRef<EventsNavigation>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const leaveAction = useRef<() => void>(leave)

  const d = records[page]
  const owners = [...types, ...components]
  const effectiveOwner = owners.some(x => x.id === owner) ? owner : (owners[0]?.id ?? '')
  const infoDirty = info.name !== project.name || info.summary !== project.summary
  const schemaDirty = !!definition.name || JSON.stringify(field) !== JSON.stringify(f)
  const pending = Object.keys(records).filter(id => dirty(records[id]!))
  const docsDirty = documentDirty(documentDraft)
  const eventsDirty = eventDirty(eventDraft, activeCalendar)
  const timePending = Object.keys(timeDrafts)
  const unsaved = pending.length + timePending.length + Number(infoDirty) + Number(schemaDirty) + Number(docsDirty) + Number(eventsDirty) + Number(calendarDirty) + Number(novelDirty) + Number(simDirty)
  const current = d ? dirty(d) : page === 'about' ? infoDirty : page === 'schema' ? schemaDirty : page === 'events' ? eventsDirty : page === 'documents' ? docsDirty : page === 'calendar' ? calendarDirty : page === 'novels' ? novelDirty : page === 'simulation' ? simDirty : false
  const typeName = (id: string) => types.find(t => t.id === id)?.name
  const activeEntityCount = entities.filter(x => !x.archivedAt).length
  const visible = entities.filter(x => !!x.archivedAt === showTrash && x.label.toLowerCase().includes(query.trim().toLowerCase()))

  const pageRef = useRef(page)
  pageRef.current = page
  const hadInfoDirty = useRef(infoDirty)
  useEffect(() => {
    if (infoDirty && !hadInfoDirty.current) setInfoOpen(true)
    hadInfoDirty.current = infoDirty
  }, [infoDirty])
  const stateRef = useRef({ unsaved, docsDirty, eventsDirty, calendarDirty, novelDirty, simDirty, documentDraft, eventDraft, entities, records, timeDrafts })
  stateRef.current = { unsaved, docsDirty, eventsDirty, calendarDirty, novelDirty, simDirty, documentDraft, eventDraft, entities, records, timeDrafts }

  const pendingEventOpen = useRef<string | undefined>(undefined)

  function queueDocOpen(id: string, force = false) {
    if (docsNav.current) docsNav.current.open(id, force)
    else setPendingDocOpen({ id, force, nonce: ++openNonceRef.current })
  }

  function queueEventOpen(id: string, force = false) {
    if (eventsNav.current) eventsNav.current.open(id, force)
    else setPendingEventOpenState({ id, force, nonce: ++openNonceRef.current })
  }

  const shouldMountDocs = docsMounted || page === 'documents' || !!documentDraft || !!pendingDocOpen
  const shouldMountEvents = eventsMounted || page === 'events' || !!eventDraft || !!pendingEventOpenState

  useEffect(() => {
    if (shouldMountDocs && !docsMounted) setDocsMounted(true)
  }, [shouldMountDocs, docsMounted])

  useEffect(() => {
    if (shouldMountEvents && !eventsMounted) setEventsMounted(true)
  }, [shouldMountEvents, eventsMounted])

  useEffect(() => {
    const eventId = pendingEventOpen.current
    if (!eventId) return
    pendingEventOpen.current = undefined
    setPendingEventOpenState({ id: eventId, force: true, nonce: ++openNonceRef.current })
  }, [activeBranch.id])

  function selectBranch(nextId: string, onSwitched?: () => void) {
    if (nextId === activeBranch.id) { onSwitched?.(); return }
    const applySwitch = () => {
      setEventDraft(undefined)
      setPendingEventOpenState(undefined)
      setTimeDrafts({})
      setTimeSelection(prev => ({ ...prev, revision: '' }))
      setSelectedBranchId(nextId)
      remember(branchKey, nextId)
      setEventsVersion(v => v + 1)
      onSwitched?.()
    }
    if (stateRef.current.eventsDirty || Object.keys(stateRef.current.timeDrafts).length > 0) {
      setConfirmReq({
        title: '切换世界线？',
        message: '当前世界线存在未保存的事件或时间记录草稿。切换世界线会清空这些草稿，确定继续吗？',
        confirmLabel: '放弃草稿并切换',
        cancelLabel: '留在当前线',
        onConfirm: applySwitch,
      })
      return
    }
    applySwitch()
  }

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (document.getElementById('body')?.hasAttribute('inert')) return
        e.preventDefault()
        setCmdOpen(v => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function emitRouteForPage(nextPage: string, replace = false) {
    if (nextPage === 'about') onRouteChange({ section: 'about' }, replace)
    else if (nextPage === 'schema') onRouteChange({ section: 'schema' }, replace)
    else if (nextPage === 'calendar') onRouteChange({ section: 'calendar' }, replace)
    else if (nextPage === 'attachments') onRouteChange({ section: 'attachments' }, replace)
    else if (nextPage === 'trash') onRouteChange({ section: 'trash' }, replace)
    else if (isHistorySection(nextPage)) onRouteChange({ section: nextPage }, replace)
    else if (isV03Section(nextPage)) {
      const id = nextPage === 'maps' ? v03Focus.mapId : nextPage === 'novels' ? v03Focus.novelId : nextPage === 'story-threads' ? v03Focus.threadId : undefined
      onRouteChange({ section: nextPage, id }, replace)
    }
    else if (nextPage === 'simulation') onRouteChange({ section: 'simulation', id: v03Focus.experimentId }, replace)
    else if (nextPage === 'documents') onRouteChange({ section: 'docs', id: stateRef.current.documentDraft?.base?.id }, replace)
    else if (nextPage === 'events') onRouteChange({ section: 'events', id: stateRef.current.eventDraft?.base?.id }, replace)
    else if (!nextPage.startsWith('create:')) onRouteChange({ section: 'entry', id: nextPage }, replace)
    else onRouteChange({ section: 'about' }, replace)
  }

  const routeSafeRun: Run = Object.assign((task: () => Promise<void>, notice?: string) => {
    run(async () => {
      try {
        await task()
      } catch (err) {
        emitRouteForPage(pageRef.current, true)
        throw err
      }
    }, notice)
  }, { focus: run.focus })

  function performGo(id: string, syncHash = true, replaceHash = false) {
    pageRef.current = id
    setPage(id)
    setMenu(false)
    const target = stateRef.current.entities.find(x => x.id === id)
    if (target) {
      remember(position, id)
      setShowTrash(!!target.archivedAt)
    }
    if (syncHash) emitRouteForPage(id, replaceHash)
    run.focus()
  }

  const go = (id: string, syncHash = true, replaceHash = false, onDone?: () => void) => {
    if (pageRef.current === 'calendar' && id !== 'calendar' && stateRef.current.calendarDirty) {
      setConfirmReq({
        title: '历法配置尚未保存',
        message: '离开「时间与历法」会放弃当前未保存的历法或纪元输入。继续吗？',
        confirmLabel: '放弃并离开',
        cancelLabel: '继续编辑',
        onConfirm: () => {
          setCalendarDirty(false)
          performGo(id, syncHash, replaceHash)
          onDone?.()
        },
      })
      return
    }
    if (pageRef.current === 'novels' && id !== 'novels' && stateRef.current.novelDirty) {
      setConfirmReq({
        title: '场景正文尚未保存',
        message: '离开「小说工坊」会放弃当前未保存的场景修改。继续吗？',
        confirmLabel: '放弃并离开',
        cancelLabel: '继续写作',
        onConfirm: () => {
          setNovelDirty(false)
          performGo(id, syncHash, replaceHash)
          onDone?.()
        },
      })
      return
    }
    if (pageRef.current === 'simulation' && id !== 'simulation' && stateRef.current.simDirty) {
      setConfirmReq({
        title: '推演表单尚未提交',
        message: '离开「推演沙盒」会清空当前未提交的实验或运行配置。继续吗？',
        confirmLabel: '放弃并离开',
        cancelLabel: '继续配置',
        onConfirm: () => {
          setSimDirty(false)
          performGo(id, syncHash, replaceHash)
          onDone?.()
        },
      })
      return
    }
    performGo(id, syncHash, replaceHash)
    onDone?.()
  }

  function open(id: string, syncHash = true, replaceHash = false) {
    const existing = stateRef.current.records[id]
    if (existing && dirty(existing)) { go(id, syncHash, replaceHash); return }
    routeSafeRun(async () => {
      const detail = await request<EntityDetail>(root + '/entities/' + id)
      setRecords(prev => ({ ...prev, [id]: draft(detail) }))
      go(id, syncHash, replaceHash)
    })
  }

  function openEventById(eventId: string, targetBranchId?: string | null) {
    const needSwitch = !!targetBranchId && targetBranchId !== activeBranch.id && branches.some(b => b.id === targetBranchId)
    go('events', false, false, () => {
      if (needSwitch) {
        selectBranch(targetBranchId!, () => {
          pendingEventOpen.current = eventId
        })
        return
      }
      if (stateRef.current.eventsDirty) emitRouteForPage('events')
      queueEventOpen(eventId)
    })
  }

  function openNovelScene(novelId: string, sceneId: string) {
    setV03Focus(prev => ({ ...prev, novelId, sceneId }))
    go('novels')
  }

  function applyWorkspaceRoute(route: WorkspaceRoute, replace = false) {
    if (pageRef.current === 'calendar' && route.section !== 'calendar' && stateRef.current.calendarDirty) {
      emitRouteForPage('calendar', true)
      setConfirmReq({
        title: '历法配置尚未保存',
        message: '离开「时间与历法」会放弃当前未保存的历法或纪元输入。继续吗？',
        confirmLabel: '放弃并离开',
        cancelLabel: '留在当前页',
        onConfirm: () => {
          stateRef.current.calendarDirty = false
          setCalendarDirty(false)
          onRouteChange(route, true)
          applyWorkspaceRoute(route, false)
        },
      })
      return
    }
    if (pageRef.current === 'novels' && route.section !== 'novels' && stateRef.current.novelDirty) {
      emitRouteForPage('novels', true)
      setConfirmReq({
        title: '场景正文尚未保存',
        message: '离开「小说工坊」会放弃当前未保存的场景修改。继续吗？',
        confirmLabel: '放弃并离开',
        cancelLabel: '留在当前页',
        onConfirm: () => {
          stateRef.current.novelDirty = false
          setNovelDirty(false)
          onRouteChange(route, true)
          applyWorkspaceRoute(route, false)
        },
      })
      return
    }
    if (pageRef.current === 'simulation' && route.section !== 'simulation' && stateRef.current.simDirty) {
      emitRouteForPage('simulation', true)
      setConfirmReq({
        title: '推演表单尚未提交',
        message: '离开「推演沙盒」会清空当前未提交的实验或运行配置。继续吗？',
        confirmLabel: '放弃并离开',
        cancelLabel: '留在当前页',
        onConfirm: () => {
          stateRef.current.simDirty = false
          setSimDirty(false)
          onRouteChange(route, true)
          applyWorkspaceRoute(route, false)
        },
      })
      return
    }
    if (route.section === 'about') { performGo('about', replace, replace); return }
    if (route.section === 'schema') { performGo('schema', replace, replace); return }
    if (route.section === 'calendar') { performGo('calendar', replace, replace); return }
    if (route.section === 'attachments') { performGo('attachments', replace, replace); return }
    if (route.section === 'trash') { performGo('trash', replace, replace); return }
    if (isHistorySection(route.section)) { performGo(route.section, replace, replace); return }
    if (isV03Section(route.section)) {
      if (route.section === 'maps' && route.id) setV03Focus(prev => ({ ...prev, mapId: route.id }))
      if (route.section === 'novels' && route.id) setV03Focus(prev => ({ ...prev, novelId: route.id, sceneId: undefined }))
      if (route.section === 'story-threads' && route.id) setV03Focus(prev => ({ ...prev, threadId: route.id }))
      performGo(route.section, replace, replace)
      return
    }
    if (route.section === 'simulation') {
      if (route.id) setV03Focus(prev => ({ ...prev, experimentId: route.id }))
      performGo('simulation', replace, replace)
      return
    }
    if (route.section === 'entry') { open(route.id, replace, replace); return }
    if (route.section === 'docs') {
      if (route.id) {
        const cur = stateRef.current
        if (cur.docsDirty && cur.documentDraft?.base?.id !== route.id) {
          emitRouteForPage(pageRef.current, true)
          setConfirmReq({
            title: '有未保存的文档草稿',
            message: '前往历史记录中的其他文档会放弃当前未保存的修改。继续吗？',
            confirmLabel: '放弃并前往',
            cancelLabel: '留在当前页',
            onConfirm: () => {
              pageRef.current = 'documents'; setPage('documents'); setMenu(false)
              queueDocOpen(route.id!, true)
            },
          })
          return
        }
        pageRef.current = 'documents'; setPage('documents'); setMenu(false)
        queueDocOpen(route.id, true)
      } else {
        pageRef.current = 'documents'; setPage('documents'); setMenu(false); run.focus()
      }
      return
    }
    if (route.section === 'events') {
      if (route.id) {
        const cur = stateRef.current
        if (cur.eventsDirty && cur.eventDraft?.base?.id !== route.id) {
          emitRouteForPage(pageRef.current, true)
          setConfirmReq({
            title: '有未保存的事件草稿',
            message: '前往历史记录中的其他事件会放弃当前未保存的修改。继续吗？',
            confirmLabel: '放弃并前往',
            cancelLabel: '留在当前页',
            onConfirm: () => {
              pageRef.current = 'events'; setPage('events'); setMenu(false)
              queueEventOpen(route.id!, true)
            },
          })
          return
        }
        pageRef.current = 'events'; setPage('events'); setMenu(false)
        queueEventOpen(route.id, true)
      } else {
        pageRef.current = 'events'; setPage('events'); setMenu(false); run.focus()
      }
    }
  }

  useImperativeHandle(navigation, () => ({
    hasUnsaved: () => stateRef.current.unsaved > 0,
    navigate: (route: WorkspaceRoute) => applyWorkspaceRoute(route, false),
    confirmLeave: (action: () => void) => {
      leaveAction.current = action
      dialog.current?.showModal()
    },
    openCommand: () => setCmdOpen(true),
  }))

  const appliedInitial = useRef(false)
  useEffect(() => {
    if (appliedInitial.current) return
    appliedInitial.current = true
    if (initialRoute && initialRoute.section !== 'about') {
      applyWorkspaceRoute(initialRoute, true)
    } else {
      onRouteChange({ section: 'about' }, true)
    }
  }, [])

  function start(category: string) {
    if (worldDeleted) return
    const id = 'create:' + category
    const typeId = types.find(t => t.name === category)?.id ?? ''
    setRecords(prev => (!prev[id] || !dirty(prev[id])) ? {
      ...prev, [id]: {
        ...draft({ id: '', label: '', typeId, componentIds: [], archivedAt: null, staticFacts: [] }),
        ...(category ? { category } : { custom: '' }),
      },
    } : prev)
    go(id)
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.entity-edit fieldset input')?.focus())
  }

  function commit(detail: EntityDetail, overview?: ProjectOverview) {
    const next = { ...records }
    delete next[page]
    next[detail.id] = draft(detail)
    setRecords(next)
    if (overview && !owner) select(overview.types[0]?.id ?? '')
    syncOverview(overview ?? { ...p, entities: [detail, ...entities.filter(x => x.id !== detail.id)] })
    setPage(detail.id); setShowTrash(!!detail.archivedAt); search('')
    remember(position, detail.id)
    onRouteChange({ section: 'entry', id: detail.id })
  }

  function save() {
    if (!d || d.latest || worldDeleted) return
    run(async () => {
      const url = root + '/entries' + (d.base.id ? '/' + page : '')
      try {
        const { detail, overview } = await request<EntryResult>(url, d.base.id ? 'PATCH' : 'POST', payload(d, p))
        commit(detail, overview)
        run.focus()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'STATIC_FACTS_CHANGED') {
          const [latest, overview] = await Promise.all([
            request<EntityDetail>(root + '/entities/' + page), request<ProjectOverview>(root),
          ])
          syncOverview(overview)
          setRecords({ ...records, [page]: { ...d, latest } })
          requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.compare button')?.focus())
          throw new RequestError('REVIEW_ENTRY', '请核对双方的内容。')
        }
        throw err
      }
    }, '资料已保存到本机')
  }

  function toggleEntityDeleted() {
    if (!d || worldDeleted || timeDrafts[page]) return
    const nextDeleted = !d.base.archivedAt
    const doAction = () => run(
      async () => commit(await request<EntityDetail>(root + '/entities/' + page + '/archive', 'PATCH', { archived: nextDeleted })),
      nextDeleted ? '资料已移入回收站，可随时恢复' : '资料已恢复',
    )
    if (nextDeleted) {
      setConfirmReq({
        title: '删除资料',
        message: '删除资料「' + d.base.label + '」？删除后移入回收站，已有内容、关联与历史记录都会保留，可随时恢复。',
        confirmLabel: '确认删除',
        cancelLabel: '取消',
        onConfirm: doAction,
      })
      return
    }
    doAction()
  }

  function restoreWorld() {
    run(async () => {
      const updated = await request<Project>(root + '/archive', 'PATCH', { archived: false })
      setP(prev => ({ ...prev, project: updated }))
      onProjectUpdated(updated)
    }, '世界观已恢复，现在可以继续编辑')
  }

  async function refreshOverview() {
    const next = await request<ProjectOverview>(root)
    syncOverview(next)
  }

  function handleWorldTrashMutated(purgedIds?: Set<string>) {
    if (purgedIds && purgedIds.size > 0) {
      setRecords(prev => {
        let changed = false
        const next = { ...prev }
        for (const id of purgedIds) {
          if (id in next) { delete next[id]; changed = true }
        }
        return changed ? next : prev
      })
      setTimeDrafts(prev => {
        let changed = false
        const next = { ...prev }
        for (const id of purgedIds) {
          if (id in next) { delete next[id]; changed = true }
        }
        return changed ? next : prev
      })
      if (documentDraft?.base?.id && purgedIds.has(documentDraft.base.id)) setDocumentDraft(undefined)
      if (eventDraft?.base?.id && purgedIds.has(eventDraft.base.id)) setEventDraft(undefined)
      setV03Focus(prev => {
        const next = { ...prev }
        let changed = false
        if (next.mapId && purgedIds.has(next.mapId)) { delete next.mapId; changed = true }
        if (next.novelId && purgedIds.has(next.novelId)) { delete next.novelId; delete next.sceneId; changed = true }
        if (next.sceneId && purgedIds.has(next.sceneId)) { delete next.sceneId; changed = true }
        if (next.threadId && purgedIds.has(next.threadId)) { delete next.threadId; changed = true }
        if (next.experimentId && purgedIds.has(next.experimentId)) { delete next.experimentId; changed = true }
        return changed ? next : prev
      })
      if (purgedIds.has(pageRef.current)) performGo('about')
    }
    setEventsVersion(v => v + 1)
    setAttachmentsVersion(v => v + 1)
    void refreshOverview().catch(() => undefined)
    void refreshBranches().catch(() => undefined)
  }

  const named = (id: string) => owners.find(x => x.id === id)?.name
  const isType = types.some(t => t.id === effectiveOwner)

  function saveInfo() {
    if (worldDeleted) return
    run(async () => {
      if (!info.name.trim()) throw Error('请填写世界名称。')
      const result = await request<Project>(root, 'PATCH', {
        name: info.name !== project.name ? info.name : undefined, summary: info.summary !== project.summary ? info.summary : undefined,
      })
      setP({ ...p, project: result }); setInfo({})
      onProjectUpdated(result)
    }, '世界资料已保存')
  }

  function openTimeDraft(id: string) {
    setTimeSelection(previous => ({ ...previous, revision: '' }))
    open(id)
  }

  function goToUnsaved() {
    dialog.current?.close()
    if (docsDirty) go('documents')
    else if (eventsDirty) go('events')
    else if (calendarDirty) performGo('calendar')
    else if (novelDirty) performGo('novels')
    else if (simDirty) performGo('simulation')
    else if (pending[0]) go(pending[0])
    else if (timePending[0]) openTimeDraft(timePending[0])
    else go(infoDirty ? 'about' : 'schema')
  }

  function addOwner() {
    if (worldDeleted) return
    run(async () => {
      if (!definition.name.trim()) throw Error('请填写类型或组件名称。')
      const key = definition.kind === 'type' ? 'types' : 'components'
      const result = await request<NamedDefinition>(root + '/' + key, 'POST', { name: definition.name })
      setP({ ...p, [key]: [...p[key], result] })
      if (!f.key || !owner) select(result.id)
      define({ ...definition, name: '' })
    }, '定义已添加')
  }

  function addField() {
    if (worldDeleted || !effectiveOwner) return
    run(async () => {
      if (!f.key.trim()) throw Error('请填写字段名。')
      const result = await request<FieldDefinition>(root + '/fields', 'POST', { ...f, owner: { id: effectiveOwner, kind: isType ? 'type' : 'component' } })
      setP({ ...p, fields: [...p.fields, result] }); setField(field)
    }, '字段已添加')
  }

  function chooseHistoryTime(next: TimeSelection) {
    setTimeSelection(next)
    remember(timeKey, String(next.tick))
    remember(precKey, String(next.precision))
  }
  const historyProps = {
    root: activeBranchRoot, revisionsRoot: root, minRevision: activeBranch.createdRevision,
    pro, overview: p, calendar: activeCalendar, selection: timeSelection, onSelection: chooseHistoryTime,
    onOpenEntity: open, onOpenEvent: openEventById,
  }

  const commandItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      { id: 'view:about', group: '工作台视图', label: '世界概览与新建资料', action: () => go('about') },
      { id: 'view:documents', group: '工作台视图', label: '自由文档', keywords: 'docs writing', action: () => go('documents') },
      { id: 'view:events', group: '工作台视图', label: '事件', keywords: 'events', action: () => go('events') },
      { id: 'view:calendar', group: '工作台视图', label: '时间与历法', keywords: 'calendar era', action: () => go('calendar') },
      { id: 'view:timeline', group: '工作台视图', label: '历史时间线', keywords: 'timeline cause', action: () => go('timeline') },
      { id: 'view:graph', group: '工作台视图', label: '知识图谱与家族树', keywords: 'graph family', action: () => go('graph') },
      { id: 'view:checks', group: '工作台视图', label: '一致性检查', keywords: 'check conflict', action: () => go('checks') },
      { id: 'view:revisions', group: '工作台视图', label: '创作修订', keywords: 'revision rollback', action: () => go('revisions') },
      { id: 'view:maps', group: '多维世界', label: '历史地图', keywords: 'map layer marker', action: () => go('maps') },
      { id: 'view:worldlines', group: '多维世界', label: '世界线与快照', keywords: 'branch fork universe snapshot compare', action: () => go('worldlines') },
      { id: 'view:knowledge', group: '多维世界', label: '角色认知与传播', keywords: 'knowledge belief rumor', action: () => go('knowledge') },
      { id: 'view:novels', group: '多维世界', label: '小说工坊', keywords: 'novel chapter scene', action: () => go('novels') },
      { id: 'view:story-threads', group: '多维世界', label: '创作线（故事线/伏笔/成长弧）', keywords: 'storyline foreshadowing arc', action: () => go('story-threads') },
    ]
    if (v05Capabilities) {
      items.push({ id: 'view:attachments', group: '工作台视图', label: '附件与媒体库（头像/封面/文件/回收站）', keywords: 'attachment image avatar cover pdf txt', action: () => go('attachments') })
    }
    items.push({ id: 'view:trash', group: '工作台视图', label: '世界回收站（查看与彻底清空）', keywords: 'trash purge empty delete recycle', action: () => go('trash') })
    if (v04Capabilities) {
      items.push({ id: 'view:simulation', group: '多维世界', label: '推演沙盒（规则与数值实验）', keywords: 'simulation sandbox formula rules', action: () => go('simulation') })
    }
    if (pro) items.push({ id: 'view:schema', group: '工作台视图', label: '类型与字段', action: () => go('schema') })
    if (!worldDeleted) {
      items.push(
        { id: 'new:角色', group: '快速创建', label: '创建角色', action: () => start('角色') },
        { id: 'new:国家', group: '快速创建', label: '创建国家', action: () => start('国家') },
        { id: 'new:城市', group: '快速创建', label: '创建城市', action: () => start('城市') },
      )
    }
    for (const entity of entities) {
      items.push({
        id: 'entity:' + entity.id,
        group: entity.archivedAt ? '回收站资料' : '资料目录',
        label: distinguish(entities, entity.id),
        meta: typeName(entity.typeId) + (entity.archivedAt ? ' · 已删除' : ''),
        action: () => open(entity.id),
      })
    }
    items.push(
      { id: 'pref:theme', group: '偏好设置', label: theme === 'dark' ? '切换为浅色外观' : '切换为深色外观', action: onToggleTheme },
      { id: 'pref:mode', group: '偏好设置', label: pro ? '切换为基础模式' : '切换为专业模式', action: () => onSetPro(!pro) },
      { id: 'pref:home', group: '偏好设置', label: '返回我的世界观', action: () => {
        if (stateRef.current.unsaved) { leaveAction.current = leave; dialog.current?.showModal() }
        else leave()
      } },
    )
    return items
  }, [entities, types, pro, theme, worldDeleted, v04Capabilities, v05Capabilities])

  const title = d && !d.base.id ? '创建' + (d.category || '自定义类别') : d && distinguish(entities, d.base.id)

  return <div data-mode={pro ? 'pro' : 'basic'} className={d?.base.id ? 'studio entity-workspace' : 'studio'} data-dirty={!!unsaved}>
    <div className="mobile"><button type="button" aria-expanded={menu} aria-controls="directory" onClick={() => setMenu(!menu)}>☰ 资料目录</button><b>{project.name}</b></div>
    <nav id="directory" className={menu ? 'shown' : ''} aria-label="资料目录">
      <button type="button" className="quiet" onClick={() => {
        if (unsaved) { leaveAction.current = leave; dialog.current?.showModal() }
        else leave()
      }}>← 我的世界观</button>
      <h2>{project.name}{worldDeleted && <small>已删除 · 只读</small>}</h2>
      <button type="button" className="primary" disabled={worldDeleted} onClick={() => go('about')}>＋ 新建资料</button>
      {branches.length >= 2 && <div className="nav-branch-switch" data-branch-fork={isForkBranch}>
        <label htmlFor="nav-branch-select">当前世界线</label>
        <select id="nav-branch-select" value={activeBranch.id} onChange={e => selectBranch(e.target.value)}>
          {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
        </select>
      </div>}
      <div className="nav-group-label">创作</div>
      {pro && <button type="button" aria-current={page === 'schema' ? 'true' : undefined} onClick={() => go('schema')}>
        <NavIcon name="schema" />类型与字段{schemaDirty ? ' · 编辑中' : ''}
      </button>}
      <button type="button" aria-current={page === 'documents' ? 'true' : undefined} onClick={() => go('documents')}>
        <NavIcon name="documents" />自由文档{docsDirty ? ' · 编辑中' : ''}
      </button>
      <button type="button" aria-current={page === 'events' ? 'true' : undefined} onClick={() => go('events')}>
        <NavIcon name="events" />事件{eventsDirty ? ' · 编辑中' : ''}
      </button>
      <button type="button" aria-current={page === 'calendar' ? 'true' : undefined} onClick={() => go('calendar')}>
        <NavIcon name="calendar" />时间与历法{calendarDirty ? ' · 编辑中' : ''}
      </button>
      {v05Capabilities && <button type="button" aria-current={page === 'attachments' ? 'true' : undefined} onClick={() => go('attachments')}>
        <NavIcon name="attachments" />附件与媒体
      </button>}
      <button type="button" aria-current={page === 'trash' ? 'true' : undefined} onClick={() => go('trash')}>
        <NavIcon name="trash" />世界回收站
      </button>
      <div className="nav-group-label">动态历史</div>
      {(Object.entries(historySections) as [HistorySection, string][]).map(([section, label]) =>
        <button type="button" key={section} aria-current={page === section ? 'true' : undefined} onClick={() => go(section)}>
          <NavIcon name={section} />{label}
        </button>)}
      <div className="nav-group-label">多维世界</div>
      {(Object.entries(v03Sections) as [V03Section, string][]).map(([section, label]) =>
        <button type="button" key={section} aria-current={page === section ? 'true' : undefined} onClick={() => go(section)}>
          <NavIcon name={section} />{label}{section === 'novels' && novelDirty ? ' · 编辑中' : ''}
        </button>)}
      {v04Capabilities && <button type="button" aria-current={page === 'simulation' ? 'true' : undefined} onClick={() => go('simulation')}>
        <NavIcon name="simulation" />推演沙盒{simDirty ? ' · 配置中' : ''}
      </button>}
      {calendars.length >= 2 && <div className="nav-cal-switch">
        <label htmlFor="nav-cal-select">当前查看历法</label>
        <select id="nav-cal-select" value={activeCalendar.id} onChange={e => selectCalendar(e.target.value)}>
          {calendars.map(c => <option key={c.id} value={c.id}>{c.name}{c.isDefault ? '（默认）' : ''}</option>)}
        </select>
      </div>}
      <hr />
      <input aria-label="筛选资料" type="search" placeholder="按名称筛选资料" value={query} onChange={e => search(e.target.value)} />
      <div className="switch"><button type="button" aria-pressed={!showTrash} onClick={() => setShowTrash(false)}>资料目录</button><button type="button" aria-pressed={showTrash} onClick={() => setShowTrash(true)}>回收站</button></div>
      {types.map(t => {
        const group = visible.filter(x => x.typeId === t.id)
        return !!group.length && <section key={t.id} className="category">
          <div className="wrap between"><b>{t.name} · {group.length}</b><button type="button" disabled={worldDeleted} aria-label={'继续创建' + t.name} onClick={() => start(t.name)}>＋</button></div>
          {group.map(x => <button type="button" className="item" key={x.id} aria-current={x.id === page ? 'true' : undefined} onClick={() => open(x.id)}>
            {distinguish(entities, x.id)} {pending.includes(x.id) && <em>编辑中</em>}{pro && <small>{x.id.slice(0, 8)}</small>}
          </button>)}
        </section>
      })}
      {!visible.length && (query || showTrash) && <p>{query ? '无匹配资料，请清空筛选。' : '回收站中暂无已删除资料。'}</p>}
      {showTrash && !worldDeleted && (
        <button type="button" className="quiet" style={{ marginTop: 6 }} onClick={() => go('trash')}>
          打开世界回收站管理 / 清空 →
        </button>
      )}
    </nav>
    <main>
      <div className="hero"><small>{pro ? `${project.name} / ${activeBranch.name} · ${activeCalendar.name}` : page === 'about' ? '创作空间' : project.name}</small>
        <h1 tabIndex={-1}>{page === 'about' ? project.name : page === 'schema' ? (pro ? '类型与字段' : '专业设置') : page === 'calendar' ? '时间与历法' : page === 'attachments' ? '附件与媒体' : page === 'trash' ? '世界回收站' : page === 'documents' ? '自由文档' : page === 'events' ? '事件' : page === 'simulation' ? '推演沙盒' : isHistorySection(page) ? historySections[page] : isV03Section(page) ? v03Sections[page] : title}</h1>
        {(d || (current && page !== 'documents')) && <div className="hero-meta wrap">
          {d && !worldDeleted && <button type="button" className="quiet" onClick={() => go('about')}>＋ 创建其他类别</button>}
          {current && page !== 'documents' && <em className="unsaved-badge">编辑中 · 尚未保存</em>}
        </div>}
      </div>
      {isForkBranch && <div className="branch-banner" role="status">
        <span>当前处于分支世界线 <strong>{activeBranch.name}</strong>，事实、关系、事件、时间线与图谱均按此线隔离。</span>
        <div className="wrap">
          <button type="button" className="quiet" onClick={() => go('worldlines')}>管理世界线</button>
          <button type="button" onClick={() => selectBranch(project.mainBranchId)}>切回主线</button>
        </div>
      </div>}
      {worldDeleted && <div className="warning archived-banner wrap between" role="status">
        <span>此世界观已移入回收站，当前处于只读模式。恢复后可继续编辑资料、文档、事件与时间记录。</span>
        <button type="button" className="primary" onClick={restoreWorld}>恢复世界观</button>
      </div>}
      <div className="content">
        {shouldMountDocs && <LazyViewSlot
          label="自由文档"
          initialComponent={LazyDocumentsView}
          retryLoader={loadDocumentsView}
          exportName="DocumentsView"
          resetKey={'docs:' + project.id}
          hidden={page !== 'documents'}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          silentFallback={page !== 'documents'}
          componentProps={{
            active: page === 'documents',
            pro,
            readOnly: worldDeleted,
            projectId: project.id,
            root,
            branchRoot: activeBranchRoot,
            entities,
            overview: p,
            calendar: activeCalendar,
            timeSelection,
            onTimeSelection: chooseHistoryTime,
            v05Capabilities,
            attachmentsRefreshToken: attachmentsVersion,
            draft: documentDraft,
            setDraft: setDocumentDraft,
            openEntity: id => open(id),
            onOpenWorldTrash: () => go('trash'),
            run: routeSafeRun,
            navigation: docsNav,
            pendingOpen: pendingDocOpen,
            onPendingOpenHandled: () => setPendingDocOpen(undefined),
            onActiveDocChange: id => { if (pageRef.current === 'documents') onRouteChange({ section: 'docs', id }) },
          }}
        />}
        {shouldMountEvents && <LazyViewSlot
          key={activeBranch.id}
          label="事件"
          initialComponent={LazyEventsView}
          retryLoader={loadEventsView}
          exportName="EventsView"
          resetKey={'events:' + activeBranch.id}
          hidden={page !== 'events'}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          silentFallback={page !== 'events'}
          componentProps={{
            active: page === 'events',
            pro,
            readOnly: worldDeleted,
            projectId: project.id,
            root,
            branchRoot: activeBranchRoot,
            calendar: activeCalendar,
            calendars,
            onSelectCalendar: selectCalendar,
            onOpenCalendarPanel: () => go('calendar'),
            entities,
            overview: p,
            onOpenTimeline: () => go('timeline'),
            v05Capabilities,
            attachmentsRefreshToken: attachmentsVersion,
            draft: eventDraft,
            setDraft: setEventDraft,
            openEntity: id => open(id),
            onOpenWorldTrash: () => go('trash'),
            run: routeSafeRun,
            navigation: eventsNav,
            pendingOpen: pendingEventOpenState,
            onPendingOpenHandled: () => setPendingEventOpenState(undefined),
            onActiveEventChange: id => { if (pageRef.current === 'events') onRouteChange({ section: 'events', id }) },
            onSaved: () => setEventsVersion(v => v + 1),
            onOverviewRefresh: refreshOverview,
          }}
        />}
        {page === 'timeline' && <LazyViewSlot
          key={'tl:' + activeBranch.id}
          label="历史时间线"
          initialComponent={LazyTimelineView}
          retryLoader={loadTimelineView}
          exportName="TimelineView"
          resetKey={'tl:' + activeBranch.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{ ...historyProps, version: eventsVersion, onCreateEvent: () => go('events') }}
        />}
        {page === 'graph' && <LazyViewSlot
          key={'gr:' + activeBranch.id}
          label="知识图谱"
          initialComponent={LazyGraphView}
          retryLoader={loadGraphView}
          exportName="GraphView"
          resetKey={'gr:' + activeBranch.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={historyProps}
        />}
        {page === 'checks' && <LazyViewSlot
          key={'ck:' + activeBranch.id}
          label="一致性检查"
          initialComponent={LazyChecksView}
          retryLoader={loadChecksView}
          exportName="ChecksView"
          resetKey={'ck:' + activeBranch.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={historyProps}
        />}
        {page === 'revisions' && <>
          {isForkBranch && <p className="v03-pill gold" role="status">创作修订对比与回滚仅作用于主线，不影响当前分支世界线。</p>}
          <LazyViewSlot
            label="创作修订"
            initialComponent={LazyRevisionsView}
            retryLoader={loadRevisionsView}
            exportName="RevisionsView"
            resetKey={'rev:' + project.id}
            hasUnsaved={unsaved > 0}
            restoredElsewhere={restoredElsewhere}
            onBack={() => go('about')}
            componentProps={{
              ...historyProps,
              root,
              draftsPending: !!unsaved,
              onMutation: () => {
                setTimeSelection(previous => ({ ...previous, revision: '' }))
                void refreshOverview().catch(() => undefined)
              },
            }}
          />
        </>}
        {page === 'calendar' && <LazyViewSlot
          label="时间与历法"
          initialComponent={LazyCalendarPanel}
          retryLoader={loadCalendarPanel}
          exportName="CalendarPanel"
          resetKey={'cal:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            pro,
            readOnly: worldDeleted,
            calendars,
            activeCalendarId: activeCalendar.id,
            onSelectCalendar: selectCalendar,
            onRefreshOverview: refreshOverview,
            onOpenEvent: openEventById,
            onDirtyChange: setCalendarDirty,
            run,
          }}
        />}
        {page === 'maps' && <LazyViewSlot
          key={'map:' + activeBranch.id}
          label="历史地图"
          initialComponent={LazyMapsView}
          retryLoader={loadMapsView}
          exportName="MapsView"
          resetKey={'map:' + activeBranch.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            branchRoot: activeBranchRoot,
            branchId: activeBranch.id,
            branchName: activeBranch.name,
            overview: p,
            calendar: activeCalendar,
            pro,
            readOnly: worldDeleted,
            restoredElsewhere,
            initialMapId: v03Focus.mapId,
            onOpenEntity: open,
            onOpenEvent: openEventById,
            onOpenWorldTrash: () => go('trash'),
            onActiveMapChange: id => {
              setV03Focus(prev => ({ ...prev, mapId: id }))
              if (pageRef.current === 'maps') onRouteChange({ section: 'maps', id }, true)
            },
            run,
          }}
        />}
        {page === 'worldlines' && <LazyViewSlot
          label="世界线与快照"
          initialComponent={LazyWorldlinesView}
          retryLoader={loadWorldlinesView}
          exportName="WorldlinesView"
          resetKey={'wl:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            overview: p,
            calendar: activeCalendar,
            pro,
            readOnly: worldDeleted,
            branches,
            activeBranchId: activeBranch.id,
            onSelectBranch: selectBranch,
            onBranchesChanged: refreshBranches,
            onOpenEntity: open,
            run,
          }}
        />}
        {page === 'knowledge' && <LazyViewSlot
          key={'kn:' + activeBranch.id}
          label="角色认知"
          initialComponent={LazyKnowledgeView}
          retryLoader={loadKnowledgeView}
          exportName="KnowledgeView"
          resetKey={'kn:' + activeBranch.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            branchId: activeBranch.id,
            branchName: activeBranch.name,
            overview: p,
            calendar: activeCalendar,
            pro,
            readOnly: worldDeleted,
            onOpenEntity: open,
            onOpenEvent: openEventById,
            onOpenWorldTrash: () => go('trash'),
            run,
          }}
        />}
        {page === 'novels' && <LazyViewSlot
          label="小说工坊"
          initialComponent={LazyNovelsView}
          retryLoader={loadNovelsView}
          exportName="NovelsView"
          resetKey={'novels:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            projectId: project.id,
            root,
            branches,
            activeBranchId: activeBranch.id,
            overview: p,
            calendar: activeCalendar,
            timeSelection,
            onTimeSelection: chooseHistoryTime,
            v05Capabilities,
            attachmentsRefreshToken: attachmentsVersion,
            pro,
            readOnly: worldDeleted,
            initialNovelId: v03Focus.novelId,
            initialSceneId: v03Focus.sceneId,
            onOpenEntity: open,
            onOpenEvent: openEventById,
            onOpenWorldTrash: () => go('trash'),
            onActiveNovelChange: id => {
              setV03Focus(prev => ({ ...prev, novelId: id }))
              if (pageRef.current === 'novels') onRouteChange({ section: 'novels', id }, true)
            },
            onDirtyChange: setNovelDirty,
            run,
          }}
        />}
        {page === 'story-threads' && <LazyViewSlot
          label="创作线"
          initialComponent={LazyStoryThreadsView}
          retryLoader={loadStoryThreadsView}
          exportName="StoryThreadsView"
          resetKey={'threads:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            branches,
            allBranches,
            activeBranchId: activeBranch.id,
            overview: p,
            calendar: activeCalendar,
            pro,
            readOnly: worldDeleted,
            initialThreadId: v03Focus.threadId,
            onOpenEntity: open,
            onOpenEvent: openEventById,
            onOpenNovelScene: openNovelScene,
            onOpenWorldTrash: () => go('trash'),
            onActiveThreadChange: id => {
              setV03Focus(prev => ({ ...prev, threadId: id }))
              if (pageRef.current === 'story-threads') onRouteChange({ section: 'story-threads', id }, true)
            },
            run,
          }}
        />}
        {page === 'simulation' && <LazyViewSlot
          label="推演沙盒"
          initialComponent={LazySimulationView}
          retryLoader={loadSimulationView}
          exportName="SimulationView"
          resetKey={'sim:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            capabilities: v04Capabilities,
            capabilitiesReady: v04Ready,
            publicMode,
            restoredElsewhere,
            branches,
            allBranches,
            activeBranchId: activeBranch.id,
            overview: p,
            calendar: activeCalendar,
            pro,
            readOnly: worldDeleted,
            initialExperimentId: v03Focus.experimentId,
            onOpenEntity: open,
            onOpenEvent: openEventById,
            onActiveExperimentChange: id => {
              setV03Focus(prev => ({ ...prev, experimentId: id }))
              if (pageRef.current === 'simulation') onRouteChange({ section: 'simulation', id }, true)
            },
            onDirtyChange: setSimDirty,
            onWorldMutated: () => setEventsVersion(v => v + 1),
            run,
          }}
        />}
        {page === 'attachments' && <LazyViewSlot
          label="附件与媒体库"
          initialComponent={LazyAttachmentsLibraryView}
          retryLoader={loadAttachmentsLibraryView}
          exportName="AttachmentsLibraryView"
          resetKey={'att:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            projectId: project.id,
            root,
            overview: p,
            capabilities: v05Capabilities,
            capabilitiesReady: v05Ready,
            publicMode,
            readOnly: worldDeleted,
            pro,
            onOpenWorld: () => go('about'),
            onOpenEntity: open,
            onOpenDocument: docId => {
              go('documents', false, false, () => { queueDocOpen(docId) })
            },
            onOpenEvent: evId => openEventById(evId),
            onOpenNovel: novelId => {
              setV03Focus(prev => ({ ...prev, novelId, sceneId: undefined }))
              go('novels')
            },
            onChanged: () => setAttachmentsVersion(v => v + 1),
          }}
        />}
        {page === 'trash' && <LazyViewSlot
          label="世界回收站"
          initialComponent={LazyWorldTrashView}
          retryLoader={loadWorldTrashView}
          exportName="WorldTrashView"
          resetKey={'trash:' + project.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          onBack={() => go('about')}
          componentProps={{
            root,
            pro,
            readOnly: worldDeleted,
            restoredElsewhere,
            onMutated: handleWorldTrashMutated,
          }}
        />}
        {page === 'about' && <>
          {v05Capabilities && <LazyViewSlot
            label="世界观封面"
            initialComponent={LazySlotImageControl}
            retryLoader={loadSlotImageControl}
            exportName="SlotImageControl"
            resetKey={'cover:' + project.id}
            hasUnsaved={unsaved > 0}
            restoredElsewhere={restoredElsewhere}
            silentFallback
            componentProps={{
              projectId: project.id,
              root,
              ownerType: 'world',
              role: 'cover',
              label: '世界观封面',
              monogram: project.name,
              capabilities: v05Capabilities,
              readOnly: worldDeleted,
              pro,
              variant: 'world-cover',
              refreshToken: attachmentsVersion,
              onChanged: () => setAttachmentsVersion(v => v + 1),
            }}
          />}
          <div className="world-pulse" aria-label="世界统计">
            <span className="pulse-pill">资料 <strong>{activeEntityCount}</strong></span>
            <span className="pulse-pill">类别 <strong>{types.length}</strong></span>
            <span className="pulse-pill">历法 <strong>{activeCalendar.name}</strong></span>
            <span className="pulse-pill">世界线 <strong>{activeBranch.name}</strong></span>
          </div>
          <Categories names={types.map(t => t.name)} start={start} disabled={worldDeleted} />
          {recent && <button type="button" className="quiet" onClick={() => open(recent.id)}>继续查看 · {distinguish(entities, recent.id)}</button>}
          <div className="writing">
            <button type="button" onClick={() => go('documents')}><NavIcon name="documents" /><b>自由文档</b></button>
            <button type="button" onClick={() => go('events')}><NavIcon name="events" /><b>事件</b></button>
            <button type="button" onClick={() => go('maps')}><NavIcon name="maps" /><b>历史地图</b></button>
            <button type="button" onClick={() => go('worldlines')}><NavIcon name="worldlines" /><b>世界线与快照</b></button>
            <button type="button" onClick={() => go('knowledge')}><NavIcon name="knowledge" /><b>角色认知</b></button>
            <button type="button" onClick={() => go('novels')}><NavIcon name="novels" /><b>小说工坊</b></button>
            <button type="button" onClick={() => go('story-threads')}><NavIcon name="story-threads" /><b>创作线</b></button>
            {v05Capabilities && <button type="button" onClick={() => go('attachments')}><NavIcon name="attachments" /><b>附件与媒体</b></button>}
            {v04Capabilities && <button type="button" onClick={() => go('simulation')}><NavIcon name="simulation" /><b>推演沙盒</b></button>}
            <button type="button" onClick={() => go('timeline')}><NavIcon name="timeline" /><b>历史时间线</b></button>
            <button type="button" onClick={() => go('graph')}><NavIcon name="graph" /><b>知识图谱</b></button>
            <button type="button" onClick={() => go('calendar')}><NavIcon name="calendar" /><b>时间与历法</b></button>
            <button type="button" onClick={() => go('trash')}><NavIcon name="trash" /><b>世界回收站</b></button>
          </div>
          <details className="world-info" open={infoOpen} onToggle={e => setInfoOpen(e.currentTarget.open)}><summary>编辑世界名称与简介</summary>
            <fieldset disabled={worldDeleted}>
              <label>世界名称<input maxLength={120} value={info.name} onChange={e => changeInfo('name', e.target.value)} /></label>
              <label>世界简介<textarea rows={6} maxLength={10000} value={info.summary} onChange={e => changeInfo('summary', e.target.value)} /></label>
            </fieldset>
            {!worldDeleted && <div className="wrap">
              <button type="button" className="primary" disabled={!infoDirty} onClick={saveInfo}>保存世界资料</button>
              {infoDirty && <button type="button" onClick={() => setConfirmReq({
                title: '放弃世界资料修改？',
                message: '世界名称与简介将恢复为上次保存的内容。',
                confirmLabel: '放弃修改',
                cancelLabel: '继续编辑',
                onConfirm: () => setInfo({}),
              })}>放弃修改</button>}
            </div>}
          </details>
          {v05Capabilities && <LazyViewSlot
            label="世界观附件"
            initialComponent={LazyOwnerAttachments}
            retryLoader={loadOwnerAttachments}
            exportName="OwnerAttachments"
            resetKey={'world-att:' + project.id}
            hasUnsaved={unsaved > 0}
            restoredElsewhere={restoredElsewhere}
            silentFallback
            componentProps={{
              projectId: project.id,
              root,
              ownerType: 'world',
              title: '世界观附件',
              capabilities: v05Capabilities,
              readOnly: worldDeleted,
              pro,
              refreshToken: attachmentsVersion,
              onChanged: () => setAttachmentsVersion(v => v + 1),
            }}
          />}
        </>}
        {page === 'schema' && !pro && <p>类别设置已保留。切换到专业模式继续编辑，或选择「新建资料」。</p>}
        {page === 'schema' && pro && <>
          <div className="wrap"><h2>新增定义</h2><Help title="类型与组件">每个实体选择一个主类型，可绑定多个扩展组件（一组可共用的属性）。</Help></div>
          <form onSubmit={e => { e.preventDefault(); addOwner() }}>
            <fieldset disabled={worldDeleted}>
              <div className="pair">
                <label>定义类别<select value={definition.kind} onChange={e => define({ ...definition, kind: e.target.value as typeof definition.kind })}>
                  <option value="type">主类型</option><option value="component">扩展组件</option>
                </select></label>
                <label>{definition.kind === 'type' ? '类型名称' : '组件名称'}<input required maxLength={120} value={definition.name} onChange={e => define({ ...definition, name: e.target.value })} /></label>
              </div>
              <button type="submit" className="primary">添加{definition.kind === 'type' ? '类型' : '组件'}</button>
            </fieldset>
          </form>
          {!!owners.length && <>
            <hr /><h2>管理字段</h2>
            <label>所属类型或组件<select value={effectiveOwner} onChange={e => select(e.target.value)}>
              {owners.map(x => <option key={x.id} value={x.id}>{typeName(x.id) ? '主类型' : '组件'} · {x.name}</option>)}
            </select></label>
            {p.fields.filter(x => x.owner.id === effectiveOwner).map(x => <div className="field" key={x.id}><b>{fieldLabel(x)}</b>　<small>{describe(x)}</small></div>)}
            {!p.fields.some(x => x.owner.id === effectiveOwner) && <p>尚未定义字段。</p>}
            <form onSubmit={e => { e.preventDefault(); addField() }}>
              <fieldset disabled={worldDeleted}>
                <div className="pair">
                  <label>字段名<input required maxLength={120} value={f.key} onChange={e => setField({ ...f, key: e.target.value })} /></label>
                  {([['valueKind', '值类型', kinds], ['cardinality', '值数量', cards], ['temporalMode', '时间模式', times]] as const).map(([key, label, options]) =>
                    <div key={key}><label htmlFor={'define-' + key} className="inline-label">{label}</label>
                      {key === 'cardinality' && <Help title="单值与多值">单值只填一项，例如出生地。多值可填好几项，例如多个别名。</Help>}
                      <select id={'define-' + key} value={f[key]} onChange={e => setField({ ...f, [key]: e.target.value })}>{Object.entries(options).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>)}
                </div>
                <button type="submit" className="primary">添加字段</button>
              </fieldset>
            </form>
          </>}
          <hr />
          <LazyViewSlot
            label="定义管理"
            initialComponent={LazyDefinitionsManager}
            retryLoader={loadDefinitionsManager}
            exportName="DefinitionsManager"
            resetKey={'defs:' + project.id}
            hasUnsaved={unsaved > 0}
            restoredElsewhere={restoredElsewhere}
            onBack={() => go('about')}
            componentProps={{
              root,
              overview: p,
              readOnly: worldDeleted,
              run,
              onRefreshOverview: refreshOverview,
            }}
          />
          {schemaDirty && !worldDeleted && <button type="button" onClick={() => setConfirmReq({
            title: '清空未提交的定义？',
            message: '尚未提交的类型、组件或字段输入将会清空。',
            confirmLabel: '确认清空',
            cancelLabel: '继续编辑',
            onConfirm: () => { define(empty); setField(field) },
          })}>清空未提交定义</button>}
          {!!types.length && !worldDeleted && <button type="button" onClick={() => go('about')}>选择类别创建</button>}
        </>}
        {d && <form className="entity-edit" onSubmit={e => { e.preventDefault(); save() }}>
          {d.base.id && <h2 id="entity-edit" tabIndex={-1}>{pro ? <>实体资料 <Help title="实体">每个角色、国家或城市都可以单独保存为一份资料，这就是一个实体。</Help></> : '基本资料'}</h2>}
          {d.base.archivedAt && <p className="warning">资料已移入回收站。恢复后可以继续编辑。</p>}
          {d.base.id && v05Capabilities && <LazyViewSlot
            label="资料头像"
            initialComponent={LazySlotImageControl}
            retryLoader={loadSlotImageControl}
            exportName="SlotImageControl"
            resetKey={'avatar:' + d.base.id}
            hasUnsaved={unsaved > 0}
            restoredElsewhere={restoredElsewhere}
            silentFallback
            componentProps={{
              projectId: project.id,
              root,
              ownerType: 'entity',
              ownerId: d.base.id,
              role: 'avatar',
              label: '资料头像',
              monogram: d.label || d.base.label,
              capabilities: v05Capabilities,
              readOnly: worldDeleted || !!d.base.archivedAt,
              pro,
              variant: 'entity-avatar',
              refreshToken: attachmentsVersion,
              onChanged: () => setAttachmentsVersion(v => v + 1),
            }}
          />}
          <fieldset disabled={!!d.base.archivedAt || worldDeleted}>
            <EntityForm p={p} d={d} pro={pro} openTime={id => timeNav.current?.openField(id)}
              set={next => setRecords({ ...records, [page]: next })} />
          </fieldset>
          <div className="actions wrap">
            {!d.base.archivedAt && !worldDeleted && <button type="submit" className="primary" disabled={!current || !!d.latest}>{pro ? '保存实体' : '保存'}</button>}
            {current && !worldDeleted && <button type="button" onClick={() => setConfirmReq({
              title: '放弃未保存的修改？',
              message: '将放弃这份资料的未保存修改，恢复为上次保存的内容。',
              confirmLabel: '放弃修改',
              cancelLabel: '继续编辑',
              onConfirm: () => setRecords({ ...records, [page]: { ...draft(d.latest ?? d.base), category: d.category, custom: d.custom === undefined ? undefined : '' } }),
            })}>放弃修改</button>}
            {d.base.id && !worldDeleted && <button type="button" className="actions-end" disabled={current || !!timeDrafts[page]} onClick={toggleEntityDeleted}>{d.base.archivedAt ? '恢复资料' : '删除资料'}</button>}
            {d.base.id && d.base.archivedAt && !worldDeleted && (
              <button
                type="button"
                className="v11-danger-btn"
                disabled={current || !!timeDrafts[page]}
                onClick={() => setEntityPurgeTarget({ kind: 'entity', id: d.base.id, title: d.base.label })}
              >
                彻底删除资料
              </button>
            )}
            {!d.base.id && <button type="button" className="actions-end" onClick={() => go('about')}>返回类别选择</button>}
          </div>
        </form>}
        {d?.base.id && <LazyViewSlot
          key={d.base.id + ':' + activeBranch.id}
          label="时间与动态事实"
          initialComponent={LazyTimeView}
          retryLoader={loadTimeView}
          exportName="TimeView"
          resetKey={d.base.id + ':' + activeBranch.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          componentProps={{
            pro,
            overview: p,
            branchId: activeBranch.id,
            calendar: activeCalendar,
            calendars,
            onSelectCalendar: selectCalendar,
            onOpenCalendarPanel: () => go('calendar'),
            entity: d.base,
            selection: timeSelection,
            historySlot,
            navigation: timeNav,
            onOverviewRefresh: refreshOverview,
            setSelection: next => {
              setTimeSelection(next)
              remember(timeKey, String(next.tick))
              remember(precKey, String(next.precision))
            },
            ...(timeDrafts[page] ? { draft: timeDrafts[page] } : {}),
            setDraft: next => setTimeDrafts(previous => {
              const updated = { ...previous }
              if (next) updated[page] = next
              else delete updated[page]
              return updated
            }),
            openEntity: id => open(id),
            run,
          }}
        />}
        {d?.base.id && v05Capabilities && <LazyViewSlot
          label="资料附件"
          initialComponent={LazyOwnerAttachments}
          retryLoader={loadOwnerAttachments}
          resetKey={'ent-att:' + d.base.id}
          hasUnsaved={unsaved > 0}
          restoredElsewhere={restoredElsewhere}
          silentFallback
          componentProps={{
            projectId: project.id,
            root,
            ownerType: 'entity',
            ownerId: d.base.id,
            title: '资料附件',
            capabilities: v05Capabilities,
            readOnly: worldDeleted || !!d.base.archivedAt,
            pro,
            refreshToken: attachmentsVersion,
            onChanged: () => setAttachmentsVersion(v => v + 1),
          }}
        />}
        {d?.base.id && <RelatedEvents root={activeBranchRoot} entityId={d.base.id} calendar={activeCalendar} pro={pro}
          refreshKey={eventsVersion} onOpenEvent={openEventById} onGoEvents={() => go('events')} />}
      </div>
    </main>
    <aside>
      <div ref={setHistorySlot} />
      {pro && <details open><summary>项目上下文</summary>
        <details><summary>查看完整编号</summary>
          <small>世界 ID　{project.id}</small>
          {d?.base.id && <small>实体 ID　{d.base.id}</small>}
          <small>世界线　{activeBranch.name}（{activeBranch.id.slice(0, 8)}）</small>
          {(v05Capabilities || v04Capabilities || capabilities) && <small>数据架构　v{v05Capabilities?.schemaVersion ?? v04Capabilities?.schemaVersion ?? capabilities?.schemaVersion}</small>}
        </details>
        {pro && d && <p>已保存静态事实 {d.base.staticFacts.length} 条</p>}
        <h3>主类型</h3>{types.map(t => <p key={t.id}>{t.name}　{p.fields.filter(x => x.owner.id === t.id).length} 个字段</p>)}
        {!types.length && <p>暂未定义</p>}
        <h3>扩展组件</h3>{components.map(c => <p key={c.id}>{named(c.id)}</p>)}{!components.length && <p>暂未定义</p>}
        <button type="button" className="quiet" onClick={() => go('schema')}>管理定义</button>
      </details>}
      {!!unsaved && <section className="pending-box">
        <h3>待保存 · {unsaved}</h3>
        <div className="wrap">
          {infoDirty && <button type="button" onClick={() => go('about')}>世界资料</button>}
          {schemaDirty && <button type="button" onClick={() => go('schema')}>{pro ? '类型与字段' : '专业设置'}</button>}
          {docsDirty && <button type="button" onClick={() => go('documents')}>文档 · {documentDraft?.input.title || '未命名'}</button>}
          {eventsDirty && <button type="button" onClick={() => go('events')}>事件 · {eventDraft?.form.title || '未命名'}</button>}
          {calendarDirty && <button type="button" onClick={() => performGo('calendar')}>时间与历法</button>}
          {novelDirty && <button type="button" onClick={() => performGo('novels')}>小说场景</button>}
          {simDirty && <button type="button" onClick={() => performGo('simulation')}>推演沙盒</button>}
          {timePending.map(id => <button type="button" key={'time-' + id} onClick={() => openTimeDraft(id)}>时间与关系 · {entities.find(x => x.id === id)?.label}</button>)}
          {pending.map(id => <button type="button" key={id} onClick={() => open(id)}>{records[id]?.label || records[id]?.category || '新资料'}</button>)}
        </div>
      </section>}
    </aside>
    <dialog ref={dialog}><h2>还有 {unsaved} 处未保存</h2><p>离开会丢失这个世界观中尚未保存的修改。可返回逐项核对并保存。</p>
      <div className="wrap">
        <button type="button" className="primary" onClick={goToUnsaved}>前往保存</button>
        <button type="button" onClick={() => dialog.current?.close()}>继续编辑</button>
        <button type="button" onClick={() => { dialog.current?.close(); setCalendarDirty(false); setNovelDirty(false); setSimDirty(false); leaveAction.current() }}>放弃并离开</button>
      </div>
    </dialog>
    {cmdOpen && <LazyViewSlot
      label="快速指令台"
      initialComponent={LazyCommandPalette}
      retryLoader={loadCommandPalette}
      exportName="CommandPalette"
      resetKey="cmd"
      backLabel="关闭指令台"
      onBack={() => setCmdOpen(false)}
      silentFallback
      componentProps={{ open: cmdOpen, onClose: () => setCmdOpen(false), items: commandItems }}
    />}
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
    {entityPurgeTarget && <LazyViewSlot
      label="彻底删除确认"
      initialComponent={LazySingleTrashPurgeDialog}
      retryLoader={loadSingleTrashPurgeDialog}
      exportName="SingleTrashPurgeDialog"
      resetKey={entityPurgeTarget.id}
      backLabel="取消删除"
      onBack={() => setEntityPurgeTarget(undefined)}
      silentFallback
      componentProps={{
        root,
        target: entityPurgeTarget,
        pro,
        onClose: () => setEntityPurgeTarget(undefined),
        onOpenWorldTrash: () => go('trash'),
        onPurged: (_res, purgedIds) => handleWorldTrashMutated(purgedIds),
      }}
    />}
  </div>
}
