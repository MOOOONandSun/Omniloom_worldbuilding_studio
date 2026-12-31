import { useEffect, useMemo, useRef, useState } from 'react'
import type { RevisionInfo } from '../../shared/history'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { simulationLimits } from '../../shared/simulation'
import type { ExecutionConfig, Program, SimulationScalar } from '../../shared/simulation'
import { request, RequestError } from '../api'
import { playCue } from '../feedback'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RemoteStatus, timeText, useRemote } from '../history/common'
import { fieldLabel } from '../v03/types'
import type { WorldlineBranch } from '../v03/types'
import { ProgramBuilder, ProgramSummary, RuleSetsManager } from './formula-editor'
import { SimulationComparePanel } from './compare-panel'
import { validateAndBuildPlayback } from './playback'
import { PlaybackTrajectoryChart, SimulationPlaybackPanel } from './playback-panel'
import { SimulationQuickWizard } from './quick-wizard'
import { isWizardPresetAvailable, presetTemplateRequirement, wizardPresets } from './wizard'
import type { WizardPresetId } from './wizard'
import {
  blockerLabels, engineModeLabels, formatScalar, mergePagedItems, runStateLabels,
} from './types'
import type {
  AcceptResult, ApprovalReview, BuiltinTemplate, ExperimentDeleteResult, ExperimentDetail, ExperimentSummary,
  PageResult, ReproduceResult, RuleSetDetail, RuleSetSummary, RuleVersionSummary, RunDeleteResult, RunDetail, RunOverview, V04Capabilities,
} from './types'
import { extractErrorCounts, formatErrorWithCounts } from '../v11/types'
import '../v03/v03.css'
import './v04.css'
import '../v11/v11.css'

type TopTab = 'sandbox' | 'rules'

interface BindingDraft {
  kind: 'fact' | 'parameter'
  key: string
  unit: string
  entityId: string
  fieldId: string
  paramType: 'number' | 'text' | 'boolean'
  paramValue: string
}

interface ManualEditDraft {
  step: string
  key: string
  value: string
}

interface ManualEventDraft {
  step: string
  title: string
  description: string
}

const varKeyRegex = /^[a-z][a-zA-Z0-9_]{0,23}$/

function calendarUnitTicks(calendar: WorldCalendar): { label: string; ticks: number }[] {
  const levels = calendar.levels
  if (!levels.length) return [{ label: '1 刻', ticks: 1 }]
  const scale = Math.max(1, calendar.baseTickScale || 1)
  const sizes = new Array<number>(levels.length).fill(scale)
  for (let i = levels.length - 2; i >= 0; i--) {
    const level = levels[i]!
    const child = levels[i + 1]!
    sizes[i] = child.lengths?.length
      ? child.lengths.reduce((sum, n) => sum + Math.max(1, n), 0) * (sizes[i + 2] ?? scale)
      : Math.max(1, level.base) * sizes[i + 1]!
  }
  const units: { label: string; ticks: number }[] = []
  for (let i = levels.length - 1; i >= 0; i--) {
    const size = sizes[i]!
    if (Number.isSafeInteger(size) && size >= 1 && size <= simulationLimits.stepTicks) {
      units.push({ label: `1 ${levels[i]!.name}`, ticks: size })
    }
  }
  return units.slice(-3).reverse()
}

function RunOverviewChart({
  experiment, run, calendar,
}: {
  experiment: ExperimentDetail
  run: RunDetail
  calendar: WorldCalendar
}) {
  const buildResult = useMemo(() => validateAndBuildPlayback(experiment, run), [experiment, run])
  const model = buildResult.ok ? buildResult.model : undefined
  const [selectedKeys, setSelectedKeys] = useState<string[]>(() => model?.defaultChartKeys ?? [])

  useEffect(() => {
    setSelectedKeys(model?.defaultChartKeys ?? [])
  }, [experiment.id, run.id, model?.runId])

  if (!model) return null
  return <PlaybackTrajectoryChart
    model={model}
    calendar={calendar}
    selectedKeys={selectedKeys}
    onToggleKey={key => setSelectedKeys(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])}
    onSelectPreset={mode => setSelectedKeys(
      mode === 'all'
        ? model.numericKeys
        : (model.changingNumericKeys.length ? model.changingNumericKeys : model.defaultChartKeys),
    )}
  />
}

export function SimulationView({
  root, capabilities, capabilitiesReady = true, restoredElsewhere = false, branches, allBranches, activeBranchId, overview, calendar, pro, readOnly,
  initialExperimentId, onOpenEntity, onOpenEvent, onActiveExperimentChange, onDirtyChange, onWorldMutated, run,
}: {
  root: string
  capabilities?: V04Capabilities
  capabilitiesReady?: boolean
  publicMode?: boolean
  restoredElsewhere?: boolean
  branches: WorldlineBranch[]
  allBranches?: WorldlineBranch[]
  activeBranchId: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  initialExperimentId?: string
  onOpenEntity: (id: string) => void
  onOpenEvent: (id: string, branchId?: string | null) => void
  onActiveExperimentChange?: (id?: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onWorldMutated?: () => void
  run: Run
}) {
  if (!capabilitiesReady) {
    return <section className="v03-card" aria-label="离线推演沙盒">
      <h2>离线推演沙盒</h2>
      <p role="status">正在检查推演服务…</p>
    </section>
  }
  if (!capabilities) {
    return <section className="v03-card" aria-label="离线推演沙盒">
      <h2>离线推演沙盒</h2>
      <p>当前服务未启用 V0.4 离线推演接口。</p>
    </section>
  }

  return <SimulationWorkbench
    root={root}
    capabilities={capabilities}
    restoredElsewhere={restoredElsewhere}
    branches={branches}
    allBranches={allBranches}
    activeBranchId={activeBranchId}
    overview={overview}
    calendar={calendar}
    pro={pro}
    readOnly={readOnly}
    initialExperimentId={initialExperimentId}
    onOpenEntity={onOpenEntity}
    onOpenEvent={onOpenEvent}
    onActiveExperimentChange={onActiveExperimentChange}
    onDirtyChange={onDirtyChange}
    onWorldMutated={onWorldMutated}
    run={run}
  />
}

function SimulationWorkbench({
  root, capabilities, restoredElsewhere = false, branches, allBranches, activeBranchId, overview, calendar, pro, readOnly,
  initialExperimentId, onOpenEntity, onOpenEvent, onActiveExperimentChange, onDirtyChange, onWorldMutated, run,
}: {
  root: string
  capabilities: V04Capabilities
  restoredElsewhere?: boolean
  branches: WorldlineBranch[]
  allBranches?: WorldlineBranch[]
  activeBranchId: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  initialExperimentId?: string
  onOpenEntity: (id: string) => void
  onOpenEvent: (id: string, branchId?: string | null) => void
  onActiveExperimentChange?: (id?: string) => void
  onDirtyChange?: (dirty: boolean) => void
  onWorldMutated?: () => void
  run: Run
}) {
  const [tab, setTab] = useState<TopTab>('sandbox')
  const [refreshKey, setRefreshKey] = useState(0)
  const [branchFilter, setBranchFilter] = useState<'all' | 'active'>('all')
  const [showTrash, setShowTrash] = useState(false)
  const [expItems, setExpItems] = useState<ExperimentSummary[]>([])
  const [expNextOffset, setExpNextOffset] = useState<number | null>(null)
  const [expLoaded, setExpLoaded] = useState(false)
  const [expError, setExpError] = useState('')
  const [selectedExpId, setSelectedExpId] = useState(initialExperimentId ?? '')
  const [selectedRunId, setSelectedRunId] = useState('')
  const [editExp, setEditExp] = useState<{ id: string; version: number; title: string; note: string }>()
  const [expActionError, setExpActionError] = useState('')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  // Shared metadata
  const templatesRemote = useRemote<BuiltinTemplate[]>(`${root}/v04/templates`, refreshKey)
  const revisionsRemote = useRemote<RevisionInfo[]>(`${root}/revisions`, refreshKey)
  const templates = templatesRemote.value ?? []

  // Paginated rule sets for run form (V0.4 nextOffset protocol)
  const [ruleSets, setRuleSets] = useState<RuleSetSummary[]>([])
  const [ruleSetsNextOffset, setRuleSetsNextOffset] = useState<number | null>(null)
  const [ruleSetsLoadingMore, setRuleSetsLoadingMore] = useState(false)
  const [ruleSetsError, setRuleSetsError] = useState('')
  const ruleSetsReqRef = useRef(0)

  async function fetchRuleSetsPage(offset: number, append: boolean) {
    const reqId = ++ruleSetsReqRef.current
    if (append) setRuleSetsLoadingMore(true)
    else setRuleSetsError('')
    try {
      const page = await request<PageResult<RuleSetSummary>>(`${root}/v04/rule-sets?limit=100&offset=${offset}`)
      if (reqId !== ruleSetsReqRef.current) return
      setRuleSets(prev => mergePagedItems(prev, page.items, append))
      setRuleSetsNextOffset(page.nextOffset)
    } catch (err) {
      if (reqId !== ruleSetsReqRef.current) return
      setRuleSetsError(err instanceof Error ? err.message : '读取规则集失败')
    } finally {
      if (reqId === ruleSetsReqRef.current) setRuleSetsLoadingMore(false)
    }
  }

  useEffect(() => {
    ruleSetsReqRef.current += 1
    setRuleSetsNextOffset(null)
    void fetchRuleSetsPage(0, false)
  }, [root, refreshKey])

  // New experiment form
  const [creatingExp, setCreatingExp] = useState(false)
  const [expTitle, setExpTitle] = useState('')
  const [expNote, setExpNote] = useState('')
  const [expBranchId, setExpBranchId] = useState(activeBranchId)
  const [expBasisRev, setExpBasisRev] = useState('')
  const [expStartDate, setExpStartDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [expStepTicks, setExpStepTicks] = useState(() => String(calendarUnitTicks(calendar)[0]?.ticks ?? 1))
  const [expBindings, setExpBindings] = useState<BindingDraft[]>([])

  // Run configuration form
  const [runOpen, setRunOpen] = useState(false)
  const [runMode, setRunMode] = useState<ExecutionConfig['mode']>('rules')
  const [runSteps, setRunSteps] = useState('5')
  const [runSeed, setRunSeed] = useState('0')
  const [ruleSource, setRuleSource] = useState<'builtin' | 'saved' | 'inline'>('builtin')
  const [builtinKey, setBuiltinKey] = useState('fixed-growth')
  const [savedSetId, setSavedSetId] = useState('')
  const [savedVerId, setSavedVerId] = useState('')
  const [inlineProgram, setInlineProgram] = useState<Program>({ rules: [] })
  const [manualEdits, setManualEdits] = useState<ManualEditDraft[]>([])
  const [manualEvents, setManualEvents] = useState<ManualEventDraft[]>([])

  // Reproduce, playback, quick wizard & A/B compare states
  const [repro, setRepro] = useState<ReproduceResult>()
  const [reviewRefresh, setReviewRefresh] = useState(0)
  const [playbackOpen, setPlaybackOpen] = useState(false)
  const [compareOpen, setCompareOpen] = useState(false)
  const [wizardOpen, setWizardOpen] = useState(false)
  const [wizardDirty, setWizardDirty] = useState(false)
  const [wizardPreset, setWizardPreset] = useState<WizardPresetId>('granary')
  const autoOpenPlaybackRunRef = useRef<string | null>(null)
  const approvalRef = useRef<HTMLDivElement>(null)
  const receiptRef = useRef<HTMLDivElement>(null)

  const unitShortcuts = useMemo(() => calendarUnitTicks(calendar), [calendar])
  const defaultStepTicksStr = String(unitShortcuts[0]?.ticks ?? 1)
  const templatesReady = !templatesRemote.error && templatesRemote.value !== undefined

  const formDirty = (creatingExp && (
    !!expTitle.trim()
    || !!expNote.trim()
    || expBindings.length > 0
    || expStartDate.tick !== 0
    || expStepTicks !== defaultStepTicksStr
  ))
    || !!editExp
    || (wizardOpen && wizardDirty)
    || (runOpen && (
      manualEdits.length > 0
      || manualEvents.length > 0
      || (ruleSource === 'inline' && inlineProgram.rules.length > 0)
      || runMode !== 'rules'
      || runSteps !== '5'
      || runSeed !== '0'
      || ruleSource !== 'builtin'
      || builtinKey !== 'fixed-growth'
    ))

  useEffect(() => {
    onDirtyChange?.(formDirty)
    return () => onDirtyChange?.(false)
  }, [formDirty])

  const expItemsRef = useRef<ExperimentSummary[]>(expItems)
  expItemsRef.current = expItems

  useEffect(() => {
    if (!initialExperimentId) return
    setSelectedExpId(initialExperimentId)
    if (!expItemsRef.current.some(e => e.id === initialExperimentId)) {
      setRefreshKey(k => k + 1)
    }
  }, [initialExperimentId])

  useEffect(() => {
    if (!creatingExp) {
      setExpBranchId(activeBranchId)
      setExpBasisRev('')
    }
  }, [activeBranchId, creatingExp])

  useEffect(() => {
    if (!pro && ruleSource === 'inline' && inlineProgram.rules.length === 0) {
      setRuleSource('builtin')
    }
  }, [pro, ruleSource, inlineProgram.rules.length])

  // Load experiment list (paginated with stale-request guard)
  const expReqRef = useRef(0)
  useEffect(() => {
    const reqId = ++expReqRef.current
    setExpError('')
    const q = new URLSearchParams({ limit: '25', offset: '0' })
    if (branchFilter === 'active') q.set('branchId', activeBranchId)
    if (showTrash) q.set('includeDeleted', '1')
    request<PageResult<ExperimentSummary>>(`${root}/v04/experiments?${q}`).then(
      page => {
        if (reqId !== expReqRef.current) return
        setExpItems(page.items)
        setExpNextOffset(page.nextOffset)
        setExpLoaded(true)
      },
      err => {
        if (reqId !== expReqRef.current) return
        setExpError(err instanceof Error ? err.message : '读取实验列表失败')
        setExpLoaded(true)
      },
    )
  }, [root, branchFilter, activeBranchId, showTrash, refreshKey])

  function loadMoreExperiments() {
    if (expNextOffset === null) return
    const reqId = ++expReqRef.current
    const offset = expNextOffset
    run(async () => {
      const q = new URLSearchParams({ limit: '25', offset: String(offset) })
      if (branchFilter === 'active') q.set('branchId', activeBranchId)
      if (showTrash) q.set('includeDeleted', '1')
      const page = await request<PageResult<ExperimentSummary>>(`${root}/v04/experiments?${q}`)
      if (reqId !== expReqRef.current) return
      setExpItems(prev => mergePagedItems(prev, page.items, true))
      setExpNextOffset(page.nextOffset)
    })
  }

  const effectiveExpId = expItems.some(e => e.id === selectedExpId) ? selectedExpId : (expItems[0]?.id ?? '')
  useEffect(() => {
    if (!expLoaded) return
    onActiveExperimentChange?.(effectiveExpId || undefined)
  }, [expLoaded, effectiveExpId])

  const expDetailRemote = useRemote<ExperimentDetail>(
    effectiveExpId ? `${root}/v04/experiments/${effectiveExpId}` : '',
    refreshKey,
  )
  const expDetail = expDetailRemote.value

  useEffect(() => {
    if (!expDetail) return
    setEditExp(prev => prev && prev.id === expDetail.id && prev.version !== expDetail.version
      ? { ...prev, version: expDetail.version }
      : prev)
  }, [expDetail?.id, expDetail?.version])

  // Paginated runs for active experiment (scoped to expId to avoid transient cross-exp 404s)
  const [runsState, setRunsState] = useState<{
    expId: string
    items: RunOverview[]
    nextOffset: number | null
    loaded: boolean
  }>({ expId: '', items: [], nextOffset: null, loaded: false })
  const [runsLoadingMore, setRunsLoadingMore] = useState(false)
  const [runsError, setRunsError] = useState('')
  const runsReqRef = useRef(0)

  async function fetchRunsPage(expId: string, offset: number, append: boolean) {
    const reqId = ++runsReqRef.current
    if (append) setRunsLoadingMore(true)
    else setRunsError('')
    try {
      const page = await request<PageResult<RunOverview>>(`${root}/v04/experiments/${expId}/runs?limit=50&offset=${offset}`)
      if (reqId !== runsReqRef.current) return
      setRunsState(prev => ({
        expId,
        items: prev.expId === expId ? mergePagedItems(prev.items, page.items, append) : page.items,
        nextOffset: page.nextOffset,
        loaded: true,
      }))
    } catch (err) {
      if (reqId !== runsReqRef.current) return
      setRunsError(err instanceof Error ? err.message : '读取运行记录失败')
      setRunsState(prev => ({
        expId,
        items: prev.expId === expId ? prev.items : [],
        nextOffset: prev.expId === expId ? prev.nextOffset : null,
        loaded: true,
      }))
    } finally {
      if (reqId === runsReqRef.current) setRunsLoadingMore(false)
    }
  }

  useEffect(() => {
    runsReqRef.current += 1
    setRunsState({ expId: effectiveExpId, items: [], nextOffset: null, loaded: false })
    setRunsError('')
    if (!effectiveExpId) return
    void fetchRunsPage(effectiveExpId, 0, false)
  }, [root, effectiveExpId, refreshKey])

  const runs = runsState.expId === effectiveExpId ? runsState.items : []
  const runsNextOffset = runsState.expId === effectiveExpId ? runsState.nextOffset : null
  const runsLoaded = runsState.expId === effectiveExpId ? runsState.loaded : false
  const effectiveRunId = runs.some(r => r.id === selectedRunId) ? selectedRunId : (runs[0]?.id ?? '')

  const runDetailRemote = useRemote<RunDetail>(
    effectiveExpId && effectiveRunId ? `${root}/v04/experiments/${effectiveExpId}/runs/${effectiveRunId}` : '',
    refreshKey,
  )
  const activeRun = runDetailRemote.value

  const reviewRemote = useRemote<ApprovalReview>(
    effectiveExpId && effectiveRunId ? `${root}/v04/experiments/${effectiveExpId}/runs/${effectiveRunId}/review` : '',
    refreshKey + reviewRefresh,
  )
  const review = reviewRemote.value

  // Paginated versions of selected saved rule set for run form (V0.4 nextOffset protocol)
  const effectiveSavedSetId = ruleSets.some(s => s.id === savedSetId) ? savedSetId : (ruleSets[0]?.id ?? '')
  const [savedVerItems, setSavedVerItems] = useState<RuleVersionSummary[]>([])
  const [savedVerNextOffset, setSavedVerNextOffset] = useState<number | null>(null)
  const [savedVerLoadingMore, setSavedVerLoadingMore] = useState(false)
  const [savedVerError, setSavedVerError] = useState('')
  const savedVerReqRef = useRef(0)

  async function fetchSavedVersionsPage(setId: string, offset: number, append: boolean) {
    const reqId = ++savedVerReqRef.current
    if (append) setSavedVerLoadingMore(true)
    else setSavedVerError('')
    try {
      const page = await request<RuleSetDetail>(`${root}/v04/rule-sets/${setId}?limit=50&offset=${offset}`)
      if (reqId !== savedVerReqRef.current) return
      setSavedVerItems(prev => mergePagedItems(prev, page.items, append))
      setSavedVerNextOffset(page.nextOffset)
    } catch (err) {
      if (reqId !== savedVerReqRef.current) return
      setSavedVerError(err instanceof Error ? err.message : '读取规则版本失败')
    } finally {
      if (reqId === savedVerReqRef.current) setSavedVerLoadingMore(false)
    }
  }

  useEffect(() => {
    savedVerReqRef.current += 1
    setSavedVerItems([])
    setSavedVerNextOffset(null)
    setSavedVerError('')
    if (ruleSource !== 'saved' || !effectiveSavedSetId) return
    void fetchSavedVersionsPage(effectiveSavedSetId, 0, false)
  }, [root, ruleSource, effectiveSavedSetId, refreshKey])

  const effectiveSavedVerId = savedVerItems.some(v => v.id === savedVerId)
    ? savedVerId
    : (savedVerItems[0]?.id ?? '')

  useEffect(() => {
    setRepro(undefined)
    if (autoOpenPlaybackRunRef.current && autoOpenPlaybackRunRef.current === effectiveRunId) {
      autoOpenPlaybackRunRef.current = null
      setPlaybackOpen(true)
    } else {
      setPlaybackOpen(false)
    }
    setCompareOpen(false)
  }, [effectiveRunId, effectiveExpId])
  useEffect(() => { setEditExp(undefined); setExpActionError('') }, [effectiveExpId])
  useEffect(() => { if (restoredElsewhere) { setPlaybackOpen(false); setCompareOpen(false) } }, [restoredElsewhere])

  const activeEntities = useMemo(() => overview.entities.filter(e => !e.archivedAt), [overview.entities])
  const branchName = (id: string) => {
    const found = (allBranches ?? branches).find(b => b.id === id)
    if (!found) return '未知世界线'
    return found.archivedAt ? `${found.name}（已删除）` : found.name
  }

  function eligibleFieldsForEntity(entityId: string) {
    const ent = overview.entities.find(e => e.id === entityId)
    if (!ent) return []
    return overview.fields.filter(f =>
      f.temporalMode === 'dynamic' &&
      f.cardinality === 'single' &&
      (f.valueKind === 'number' || f.valueKind === 'text' || f.valueKind === 'boolean') &&
      ((f.owner.kind === 'type' && f.owner.id === ent.typeId) || (f.owner.kind === 'component' && ent.componentIds.includes(f.owner.id))),
    )
  }

  function applyTemplatePreset(tpl: BuiltinTemplate) {
    const firstEnt = activeEntities[0]?.id ?? ''
    const firstField = firstEnt ? (eligibleFieldsForEntity(firstEnt)[0]?.id ?? '') : ''
    const targetKeys = new Set(tpl.program.rules.map(r => r.set?.key).filter((k): k is string => !!k))
    const ordered = [
      ...tpl.variables.filter(v => targetKeys.has(v)),
      ...tpl.variables.filter(v => !targetKeys.has(v)),
    ]
    const nextBindings: BindingDraft[] = ordered.map((v, idx) => ({
      kind: idx === 0 && firstEnt && firstField ? 'fact' : 'parameter',
      key: v,
      unit: '',
      entityId: idx === 0 ? firstEnt : '',
      fieldId: idx === 0 ? firstField : '',
      paramType: 'number',
      paramValue: idx === 0 ? '10' : '2',
    }))
    setExpBindings(nextBindings)
    if (!expTitle.trim()) setExpTitle(tpl.title + '实验')
  }

  function addBindingRow(kind: 'fact' | 'parameter') {
    if (expBindings.length >= capabilities.limits.variables) return
    const firstEnt = kind === 'fact' ? (activeEntities[0]?.id ?? '') : ''
    const firstField = firstEnt ? (eligibleFieldsForEntity(firstEnt)[0]?.id ?? '') : ''
    setExpBindings(prev => [...prev, {
      kind,
      key: kind === 'fact' ? 'value' : 'delta',
      unit: '',
      entityId: firstEnt,
      fieldId: firstField,
      paramType: 'number',
      paramValue: '1',
    }])
  }

  function submitExperiment() {
    if (readOnly || !expTitle.trim() || expStartDate.tick === null || expStartDate.error) return
    run(async () => {
      const rawStepTicks = expStepTicks.trim()
      const stepTicks = Number(rawStepTicks)
      if (!rawStepTicks || !Number.isSafeInteger(stepTicks) || stepTicks < 1 || stepTicks > capabilities.limits.stepTicks) {
        throw Error(`每步跨越刻度数须为 1 至 ${capabilities.limits.stepTicks} 之间的整数，不能填写小数或超出范围。`)
      }
      const bindings = expBindings.map(row => {
        const key = row.key.trim()
        if (!varKeyRegex.test(key)) throw Error(`变量名「${key || '空'}」须以小写英文字母开头，仅含字母、数字或下划线。`)
        if (row.kind === 'fact') {
          if (!row.entityId || !row.fieldId) throw Error(`变量「${key}」请选择目标资料与单值动态属性。`)
          return { kind: 'fact' as const, key, unit: row.unit.trim(), entityId: row.entityId, fieldId: row.fieldId }
        }
        let value: SimulationScalar
        if (row.paramType === 'boolean') value = row.paramValue === 'true'
        else if (row.paramType === 'text') value = row.paramValue
        else {
          const n = Number(row.paramValue)
          if (!row.paramValue.trim() || !Number.isFinite(n)) throw Error(`参数「${key}」请填写有效数字。`)
          value = n
        }
        return { kind: 'parameter' as const, key, unit: row.unit.trim(), value }
      })
      const payload: Record<string, unknown> = {
        title: expTitle.trim(),
        note: expNote.trim(),
        branchId: expBranchId || activeBranchId,
        startTick: expStartDate.tick,
        stepTicks,
        bindings,
      }
      if (pro && expBasisRev) payload.basisRevision = Number(expBasisRev)
      const created = await request<ExperimentDetail>(`${root}/v04/experiments`, 'POST', payload)
      setCreatingExp(false)
      setExpTitle('')
      setExpNote('')
      setExpBindings([])
      setSelectedExpId(created.id)
      setSelectedRunId('')
      setRunOpen(true)
      setRefreshKey(k => k + 1)
    }, '推演实验已创建并冻结初始状态')
  }

  function parseManualScalar(key: string, raw: string): SimulationScalar {
    const binding = expDetail?.bindings.find(b => b.key === key)
    if (!binding) throw Error(`未知变量：${key}`)
    if (typeof binding.value === 'boolean') return raw === 'true'
    if (typeof binding.value === 'string') return raw
    const n = Number(raw)
    if (!raw.trim() || !Number.isFinite(n)) throw Error(`变量「${key}」需要有效数值。`)
    return n
  }

  function submitRun() {
    if (readOnly || !expDetail) return
    run(async () => {
      const rawSteps = runSteps.trim()
      const steps = Number(rawSteps)
      if (!rawSteps || !Number.isInteger(steps) || steps < 1 || steps > capabilities.limits.steps) {
        throw Error(`推演步数须为 1 至 ${capabilities.limits.steps} 之间的整数，不能填写小数或超出范围。`)
      }
      const rawSeed = runSeed.trim()
      const seedVal = Number(rawSeed)
      if (!rawSeed || !Number.isInteger(seedVal) || seedVal < 0 || seedVal > 0xffffffff) {
        throw Error('随机种子须为 0 至 4294967295 之间的整数。')
      }
      const manual = runMode === 'rules' ? [] : manualEdits.map((m, idx) => {
        const rawEditStep = m.step.trim()
        const editStep = Number(rawEditStep)
        if (!rawEditStep || !Number.isInteger(editStep) || editStep < 1 || editStep > steps) {
          throw Error(`第 ${idx + 1} 条手动变更的步数须为 1 至 ${steps} 之间的整数。`)
        }
        return {
          step: editStep,
          key: m.key,
          value: parseManualScalar(m.key, m.value),
        }
      })
      const events = runMode === 'rules' ? [] : manualEvents
        .filter(ev => ev.title.trim())
        .map((ev, idx) => {
          const rawEvStep = ev.step.trim()
          const evStep = Number(rawEvStep)
          if (!rawEvStep || !Number.isInteger(evStep) || evStep < 1 || evStep > steps) {
            throw Error(`第 ${idx + 1} 条预设事件的步数须为 1 至 ${steps} 之间的整数。`)
          }
          return {
            step: evStep,
            title: ev.title.trim(),
            description: ev.description.trim(),
          }
        })
      const payload: Record<string, unknown> = {
        mode: runMode,
        steps,
        seed: seedVal,
        manual,
        events,
      }
      if (runMode !== 'manual') {
        if (ruleSource === 'builtin') {
          payload.template = { kind: 'builtin', key: builtinKey }
        } else if (ruleSource === 'saved') {
          if (!effectiveSavedVerId) throw Error('请先在「规则与模板库」中保存一个规则集，或切换为内置模板。')
          payload.template = { kind: 'saved', ruleVersionId: effectiveSavedVerId }
        } else {
          if (!inlineProgram.rules.length) throw Error('内联规则至少需要添加一条规则。')
          payload.program = inlineProgram
        }
      }
      const created = await request<RunDetail>(`${root}/v04/experiments/${expDetail.id}/runs`, 'POST', payload)
      playCue('finish', created.id)
      setSelectedRunId(created.id)
      setRunOpen(false)
      setManualEdits([])
      setManualEvents([])
      setRefreshKey(k => k + 1)
    }, '离线推演已完成，结果仅保存在沙盒中等待审阅')
  }

  function runReproduce() {
    if (!expDetail || !activeRun) return
    run(async () => {
      const res = await request<ReproduceResult>(`${root}/v04/experiments/${expDetail.id}/runs/${activeRun.id}/reproduce`)
      setRepro(res)
    }, '已完成确定性复算校验')
  }

  function confirmAccept() {
    if (readOnly || !expDetail || !activeRun || !review || !review.token || review.blockers.length > 0) return
    const writableChanges = review.changes.filter(c => !c.sandboxOnly).length
    setConfirmReq({
      title: '确认采纳推演结果',
      message: `将把 ${writableChanges} 条事实变化与 ${review.events.length} 个事件写入世界线「${branchName(review.branchId)}」（追加新修订，不会覆盖旧历史）。确认采纳吗？`,
      confirmLabel: '确认采纳写入',
      cancelLabel: '继续审阅',
      onConfirm: () => run(async () => {
        try {
          await request<AcceptResult>(`${root}/v04/experiments/${expDetail.id}/runs/${activeRun.id}/accept`, 'POST', {
            expectedRevision: review.latestRevision,
            token: review.token!,
          })
          setRefreshKey(k => k + 1)
          setReviewRefresh(n => n + 1)
          onWorldMutated?.()
        } catch (err) {
          if (err instanceof RequestError && (err.code === 'SIM_APPROVAL_STALE' || err.code === 'SIM_APPROVAL_BLOCKED' || err.code === 'SIM_RUN_CLOSED')) {
            setRefreshKey(k => k + 1)
            setReviewRefresh(n => n + 1)
          }
          throw err
        }
      }, '已采纳推演结果并写入目标世界线'),
    })
  }

  function confirmDiscard() {
    if (readOnly || !expDetail || expDetail.archivedAt || !activeRun || activeRun.state !== 'pending') return
    setConfirmReq({
      title: '放弃本次推演运行',
      message: '放弃后不会向世界线写入任何事实或事件，运行记录仍会保留以供复算查阅。确认放弃吗？',
      confirmLabel: '确认放弃',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        await request<RunDetail>(`${root}/v04/experiments/${expDetail.id}/runs/${activeRun.id}/discard`, 'POST', {})
        setRefreshKey(k => k + 1)
        setReviewRefresh(n => n + 1)
      }, '已放弃本次运行，世界历史未作改动'),
    })
  }

  function saveExperimentEdit() {
    if (readOnly || !editExp || !editExp.title.trim()) return
    setExpActionError('')
    run(async () => {
      try {
        await request<ExperimentDetail>(`${root}/v04/experiments/${editExp.id}`, 'PATCH', {
          title: editExp.title.trim(),
          note: editExp.note.trim(),
          expectedVersion: editExp.version,
        })
        setEditExp(undefined)
        setRefreshKey(k => k + 1)
      } catch (err) {
        if (err instanceof RequestError && err.code === 'SIM_EXPERIMENT_CHANGED') {
          try {
            const latest = await request<ExperimentDetail>(`${root}/v04/experiments/${editExp.id}`)
            setEditExp(prev => prev && prev.id === latest.id ? { ...prev, version: latest.version } : prev)
            setExpActionError(`该实验已在其他页面更新（最新名称「${latest.title}」）。已保留你的草稿并同步最新版本号，核对后可再次点击「保存修改」覆盖保存。`)
          } catch {
            setExpActionError('该实验已在其他页面更新，请刷新后核对最新版本。')
          }
          setRefreshKey(k => k + 1)
          throw new RequestError('REVIEW_ENTRY', '实验版本已变更')
        }
        throw err
      }
    }, '实验名称与备注已更新')
  }

  function toggleExperimentArchived(target: ExperimentDetail, archived: boolean) {
    if (readOnly) return
    const execute = () => run(async () => {
      setExpActionError('')
      try {
        await request<ExperimentDetail>(`${root}/v04/experiments/${target.id}/archive`, 'PATCH', {
          archived,
          expectedVersion: target.version,
        })
        setEditExp(undefined)
        setRunOpen(false)
        setRefreshKey(k => k + 1)
        setReviewRefresh(n => n + 1)
      } catch (err) {
        if (err instanceof RequestError && err.code === 'SIM_EXPERIMENT_CHANGED') {
          setRefreshKey(k => k + 1)
          setExpActionError('实验内容已变化，已刷新最新版本，请重新核对后再操作。')
          throw new RequestError('REVIEW_ENTRY', '实验版本已变更')
        }
        throw err
      }
    }, archived ? '实验已移入回收站，仍可随时查看收据或恢复' : '实验已恢复')

    if (archived) {
      setConfirmReq({
        title: '将推演实验移入回收站',
        message: `将「${target.title}」移入回收站？实验记录、已采纳收据和复算校验都会完整保留，可随时恢复。`,
        confirmLabel: '确认移入回收站',
        cancelLabel: '取消',
        onConfirm: execute,
      })
    } else {
      execute()
    }
  }

  function confirmDeleteExperiment(target: ExperimentDetail) {
    if (readOnly) return
    setConfirmReq({
      title: '彻底删除推演实验',
      message: `永久删除推演实验「${target.title}」？将一并删除该实验的变量绑定与全部未采纳运行记录（并解除对绑定属性的实验锁定），不可撤销。含已采纳运行的实验会受到保护。`,
      confirmLabel: '确认彻底删除',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        setExpActionError('')
        try {
          const q = new URLSearchParams({ expectedVersion: String(target.version) })
          await request<ExperimentDeleteResult>(`${root}/v04/experiments/${target.id}?${q}`, 'DELETE')
          setEditExp(undefined)
          setRunOpen(false)
          setSelectedExpId('')
          setSelectedRunId('')
          setRefreshKey(k => k + 1)
          setExpActionError('')
        } catch (err) {
          if (err instanceof RequestError && err.code === 'AUTH_REQUIRED') throw err
          if (err instanceof RequestError && err.code === 'SIM_EXPERIMENT_HAS_ACCEPTED_RUNS') {
            const counts = extractErrorCounts(err)
            const acceptedCount = counts?.acceptedRuns
            setExpActionError(
              `此实验包含 ${acceptedCount ?? ''} 条已采纳运行，不能彻底删除，以保留正史采纳收据追溯。你可以改用「移入回收站」将其隐藏。`.replace('  ', ' '),
            )
            throw new RequestError('REVIEW_ENTRY', '实验受已采纳运行保护')
          }
          if (err instanceof RequestError && err.code === 'SIM_EXPERIMENT_CHANGED') {
            setRefreshKey(k => k + 1)
            setExpActionError('实验或运行记录已在其他页面更新，原删除确认已失效，请重新核对后再决定是否删除。')
            throw new RequestError('REVIEW_ENTRY', '实验版本已变更')
          }
          throw new Error(formatErrorWithCounts(err, pro, '删除实验失败，请刷新后核对。'))
        }
      }, '已彻底删除推演实验及其变量绑定'),
    })
  }

  function confirmDeleteRun(targetExp: ExperimentDetail, targetRun: RunDetail) {
    if (readOnly || targetExp.archivedAt || targetRun.state === 'accepted') return
    setConfirmReq({
      title: '彻底删除推演运行',
      message: `永久删除这条${runStateLabels[targetRun.state]}的推演运行记录？删除后不可恢复，不影响世界线历史。`,
      confirmLabel: '确认删除运行',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        setExpActionError('')
        await request<RunDeleteResult>(`${root}/v04/experiments/${targetExp.id}/runs/${targetRun.id}`, 'DELETE')
        setSelectedRunId('')
        setRefreshKey(k => k + 1)
        setReviewRefresh(n => n + 1)
      }, '已彻底删除该推演运行记录'),
    })
  }

  const bindingByKey = useMemo(() => new Map((expDetail?.bindings ?? []).map(b => [b.key, b])), [expDetail])
  const numericBindingKeys = useMemo(
    () => (expDetail?.bindings ?? []).filter(b => typeof b.value === 'number').map(b => b.key),
    [expDetail],
  )

  return <section className="sim-shell" aria-label="离线推演沙盒">
    <div className="sim-sandbox-banner">
      <span>
        当前工作台世界线：<strong>{branchName(activeBranchId)}</strong> · 推演在独立沙盒内运行，只有你明确点击「采纳」才会写入对应世界线。
      </span>
      <div className="v03-tabs" role="tablist" aria-label="推演分区">
        <button type="button" role="tab" aria-selected={tab === 'sandbox'} onClick={() => setTab('sandbox')}>
          沙盒实验（{expItems.length}）
        </button>
        <button type="button" role="tab" aria-selected={tab === 'rules'} onClick={() => setTab('rules')}>
          规则与模板库（{templates.length + ruleSets.length}）
        </button>
      </div>
    </div>

    {tab === 'rules' && (
      <RuleSetsManager
        root={root}
        pro={pro}
        readOnly={readOnly}
        templates={templates}
        onRuleSetsChanged={() => setRefreshKey(k => k + 1)}
        run={run}
      />
    )}

    {tab === 'sandbox' && <>
      <div className="v03-card">
        <div className="wrap between">
          <div className="v03-tabs" role="group" aria-label="实验列表筛选">
            <button type="button" aria-pressed={branchFilter === 'all'} onClick={() => setBranchFilter('all')}>全部世界线</button>
            <button type="button" aria-pressed={branchFilter === 'active'} onClick={() => setBranchFilter('active')}>仅当前线（{branchName(activeBranchId)}）</button>
          </div>
          <div className="wrap">
            <button type="button" aria-pressed={showTrash} onClick={() => setShowTrash(v => !v)}>
              {showTrash ? '隐藏回收站实验' : '查看回收站实验'}
            </button>
            {!readOnly && (
              <button
                type="button"
                aria-pressed={wizardOpen}
                onClick={() => setWizardOpen(v => !v)}
              >
                {wizardOpen ? '收起一句话试算' : '30 秒试一试'}
              </button>
            )}
            {!readOnly && (
              <button type="button" className="primary" onClick={() => setCreatingExp(v => !v)}>
                {creatingExp ? '收起新建' : '＋ 新建推演实验'}
              </button>
            )}
          </div>
        </div>

        {wizardOpen && !readOnly && (
          <SimulationQuickWizard
            key={wizardPreset}
            root={root}
            branchId={activeBranchId}
            branchName={branchName(activeBranchId)}
            calendar={calendar}
            templates={templates}
            templatesReady={templatesReady}
            templatesError={templatesRemote.error}
            defaultStartTick={0}
            defaultStepTicks={unitShortcuts[0]?.ticks ?? 1}
            readOnly={readOnly}
            restoredElsewhere={restoredElsewhere}
            initialPreset={wizardPreset}
            onDirtyChange={setWizardDirty}
            onClose={() => setWizardOpen(false)}
            onCompleted={(expId, runId) => {
              setWizardOpen(false)
              setWizardDirty(false)
              setShowTrash(false)
              autoOpenPlaybackRunRef.current = runId
              setSelectedExpId(expId)
              setSelectedRunId(runId)
              setRefreshKey(k => k + 1)
            }}
          />
        )}

        {creatingExp && !readOnly && <div className="v03-card-alt" aria-label="创建推演实验">
          <h3>创建新推演实验（冻结初始状态）</h3>
          <div className="pair">
            <label>实验名称
              <input maxLength={120} placeholder="例如：银港补给推演、粮草消耗测算" value={expTitle} onChange={e => setExpTitle(e.target.value)} />
            </label>
            <label>目标世界线
              <select value={expBranchId} onChange={e => { setExpBranchId(e.target.value); setExpBasisRev('') }}>
                {branches.map(b => <option key={b.id} value={b.id}>{b.name}{b.isMain ? '（主线）' : ''}</option>)}
              </select>
            </label>
          </div>
          <label>实验备注（可选）
            <textarea rows={2} maxLength={4000} value={expNote} onChange={e => setExpNote(e.target.value)} />
          </label>
          <div className="pair">
            <CalendarDateInput
              calendar={calendar}
              pro={pro}
              compact
              label="推演起点世界时间"
              tick={expStartDate.tick}
              precision={expStartDate.precision}
              onChange={setExpStartDate}
            />
            <div>
              <label>每步跨越刻度数（1–{capabilities.limits.stepTicks}）
                <input type="number" min={1} max={capabilities.limits.stepTicks} value={expStepTicks} onChange={e => setExpStepTicks(e.target.value)} />
              </label>
              <div className="wrap" style={{ marginTop: 4 }}>
                {unitShortcuts.map(u => (
                  <button key={u.label} type="button" className="quiet" onClick={() => setExpStepTicks(String(u.ticks))}>
                    设为 {u.label}（{u.ticks} 刻）
                  </button>
                ))}
              </div>
            </div>
          </div>
          {pro && (() => {
            const minRev = branches.find(b => b.id === expBranchId)?.createdRevision ?? 0
            return <label>基线创作修订（默认当前最新）
              <select value={expBasisRev} onChange={e => setExpBasisRev(e.target.value)}>
                <option value="">使用最新修订</option>
                {(revisionsRemote.value ?? []).filter(r => r.revision >= minRev).map(r => (
                  <option key={r.revision} value={r.revision}>修订 {r.revision} · {r.reason}</option>
                ))}
              </select>
            </label>
          })()}

          <div className="v03-card">
            <div className="wrap between">
              <b>冻结变量绑定（{expBindings.length} / {capabilities.limits.variables}）</b>
              <div className="wrap">
                {templates.map(tpl => (
                  <button key={tpl.key} type="button" className="quiet" onClick={() => applyTemplatePreset(tpl)}>
                    套用「{tpl.title}」变量
                  </button>
                ))}
              </div>
            </div>

            {expBindings.length ? <ul className="v03-list">
              {expBindings.map((row, idx) => {
                const fieldsForEnt = row.kind === 'fact' ? eligibleFieldsForEntity(row.entityId) : []
                const updateRow = (patch: Partial<BindingDraft>) =>
                  setExpBindings(prev => prev.map((item, i) => i === idx ? { ...item, ...patch } : item))
                return <li key={idx} className="sim-rule-card">
                  <div className="wrap between">
                    <span className={'v03-pill ' + (row.kind === 'fact' ? 'accent' : 'gold')}>
                      {row.kind === 'fact' ? '绑定资料事实（可回写世界线）' : '沙盒临时参数（不写入世界）'}
                    </span>
                    <button type="button" className="quiet" onClick={() => setExpBindings(prev => prev.filter((_, i) => i !== idx))}>移除</button>
                  </div>
                  <div className="sim-row-edit">
                    <label>变量名（英文开头）
                      <input maxLength={24} placeholder="value" value={row.key} onChange={e => updateRow({ key: e.target.value })} />
                    </label>
                    <label>单位标签（可选）
                      <input maxLength={24} placeholder="例如 箱、人" value={row.unit} onChange={e => updateRow({ unit: e.target.value })} />
                    </label>
                    {row.kind === 'fact' ? <>
                      <label>目标资料
                        <select value={row.entityId} onChange={e => {
                          const nextEnt = e.target.value
                          const nextFields = eligibleFieldsForEntity(nextEnt)
                          updateRow({ entityId: nextEnt, fieldId: nextFields[0]?.id ?? '' })
                        }}>
                          <option value="">选择资料</option>
                          {activeEntities.map(ent => (
                            <option key={ent.id} value={ent.id}>{distinguish(overview.entities, ent.id)}</option>
                          ))}
                        </select>
                      </label>
                      <label>单值动态属性
                        <select value={row.fieldId} disabled={!row.entityId} onChange={e => updateRow({ fieldId: e.target.value })}>
                          <option value="">{fieldsForEnt.length ? '选择属性' : '无可用单值动态属性'}</option>
                          {fieldsForEnt.map(fd => (
                            <option key={fd.id} value={fd.id}>{fieldLabel(fd)}</option>
                          ))}
                        </select>
                      </label>
                    </> : <>
                      <label>参数类型
                        <select value={row.paramType} onChange={e => {
                          const t = e.target.value as BindingDraft['paramType']
                          updateRow({ paramType: t, paramValue: t === 'boolean' ? 'true' : t === 'number' ? '1' : '' })
                        }}>
                          <option value="number">数值</option>
                          <option value="text">文字</option>
                          <option value="boolean">开关</option>
                        </select>
                      </label>
                      {row.paramType === 'boolean' ? (
                        <label>初始值
                          <select value={row.paramValue} onChange={e => updateRow({ paramValue: e.target.value })}>
                            <option value="true">是</option>
                            <option value="false">否</option>
                          </select>
                        </label>
                      ) : (
                        <label>初始值
                          <input
                            type={row.paramType === 'number' ? 'number' : 'text'}
                            step="any"
                            maxLength={500}
                            value={row.paramValue}
                            onChange={e => updateRow({ paramValue: e.target.value })}
                          />
                        </label>
                      )}
                    </>}
                  </div>
                </li>
              })}
            </ul> : <p>可点击上方快捷套用模板变量，或下方手动添加「资料事实」与「沙盒参数」。</p>}

            <div className="wrap">
              <button type="button" onClick={() => addBindingRow('fact')}>＋ 绑定资料事实</button>
              <button type="button" onClick={() => addBindingRow('parameter')}>＋ 添加沙盒参数</button>
            </div>
          </div>

          <div className="wrap">
            <button
              type="button"
              className="primary"
              disabled={!expTitle.trim() || expStartDate.tick === null || !!expStartDate.error}
              onClick={submitExperiment}
            >冻结基线并创建实验</button>
            <button type="button" onClick={() => setCreatingExp(false)}>取消</button>
          </div>
        </div>}
      </div>

      <div className="sim-split">
        <section className="v03-card" aria-label="实验列表">
          <h3>推演实验（{expItems.length}）</h3>
          {expError && <p role="alert" className="warning">{expError}</p>}
          {!expLoaded ? <p role="status">正在读取…</p> : expItems.length ? <>
            <ul className="v03-list">
              {expItems.map(item => (
                <li key={item.id} className={'v03-item' + (effectiveExpId === item.id ? ' selected' : '') + (item.archivedAt ? ' deleted' : '')}>
                  <button
                    type="button"
                    className="quiet"
                    style={{ textAlign: 'left', padding: 0 }}
                    onClick={() => { setSelectedExpId(item.id); setSelectedRunId('') }}
                  >
                    <b>{item.title}</b>
                  </button>
                  <div className="wrap">
                    <span className="v03-pill accent">{branchName(item.branchId)}</span>
                    <span className="v03-pill">步长 {item.stepTicks}</span>
                    {item.archivedAt && <span className="v03-pill crimson">已删除</span>}
                  </div>
                  <small>起点 {timeText(calendar, item.startTick, calendar.levels.length - 1)} · 基线修订 {item.basisRevision}</small>
                </li>
              ))}
            </ul>
            {expNextOffset !== null && (
              <button type="button" onClick={loadMoreExperiments}>加载更多实验</button>
            )}
          </> : <p>尚未创建推演实验。点击右上角「新建推演实验」冻结初始状态并开始推演。</p>}
        </section>

        <section className="v03-shell" aria-label="实验详情与推演结果">
          {!effectiveExpId ? (
            <div className="v03-card sim-empty-try">
              <p style={{ margin: 0 }}>在左侧选择一个推演实验，或新建一个实验开始试算。</p>
              {!readOnly && !showTrash && !wizardOpen && (
                <div className="sim-empty-scenarios" aria-label="30 秒试一试入口">
                  <b>30 秒试一试（不改动世界观，点选只填参数）</b>
                  <div className="sim-wiz-pills">
                    {wizardPresets.filter(p => p.group === 'scenario').map(p => {
                      const available = presetTemplateRequirement(p.id) === null
                        ? true
                        : (templatesReady && isWizardPresetAvailable(p.id, templates))
                      const fallbackHint = templatesRemote.error
                        ? '内置模板读取失败'
                        : !templatesReady
                          ? '正在核对模板…'
                          : '当前服务缺少匹配模板'
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="sim-wiz-preset"
                          disabled={!available}
                          onClick={() => { setWizardPreset(p.id); setWizardOpen(true) }}
                        >
                          <b>{p.title}</b>
                          <span>{available ? p.tagline : fallbackHint}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : <>
            <RemoteStatus error={expDetailRemote.error} ready={!!expDetail} retry={expDetailRemote.refresh} />
            {expDetail && <>
              <div className="v03-card">
                <div className="wrap between">
                  <div>
                    <h2 style={{ margin: 0 }}>
                      {expDetail.title}
                      {expDetail.archivedAt && <span className="v03-pill crimson" style={{ marginLeft: 8 }}>已删除</span>}
                    </h2>
                    <small>
                      世界线：{branchName(expDetail.branchId)} · 起点 {timeText(calendar, expDetail.startTick, calendar.levels.length - 1)} · 每步 {expDetail.stepTicks} 刻 · 基线修订 {expDetail.basisRevision}{pro ? ` · v${expDetail.version}` : ''}
                    </small>
                    {expDetail.note && <p style={{ margin: '6px 0 0' }}>{expDetail.note}</p>}
                  </div>
                  {!readOnly && (
                    <div className="wrap">
                      {!expDetail.archivedAt && (
                        <button type="button" className="primary" onClick={() => setRunOpen(v => !v)}>
                          {runOpen ? '收起运行配置' : '▶ 启动新推演'}
                        </button>
                      )}
                      {!expDetail.archivedAt && (
                        <button type="button" className="quiet" onClick={() => setEditExp({
                          id: expDetail.id,
                          version: expDetail.version,
                          title: expDetail.title,
                          note: expDetail.note,
                        })}>编辑标题/备注</button>
                      )}
                      <button type="button" className="quiet" onClick={() => toggleExperimentArchived(expDetail, !expDetail.archivedAt)}>
                        {expDetail.archivedAt ? '恢复实验' : '移入回收站'}
                      </button>
                      <button type="button" className="v11-danger-btn" onClick={() => confirmDeleteExperiment(expDetail)}>
                        彻底删除实验
                      </button>
                    </div>
                  )}
                </div>

                {expDetail.archivedAt && (
                  <div className="warning wrap between" role="status">
                    <span>此推演实验已移入回收站。你仍可查阅历史运行、采纳收据与复算校验；恢复后才可启动新推演或修改运行。</span>
                    {!readOnly && (
                      <button type="button" className="primary" onClick={() => toggleExperimentArchived(expDetail, false)}>恢复实验</button>
                    )}
                  </div>
                )}

                {expActionError && (
                  <div className="warning wrap between" role="alert">
                    <span>{expActionError}</span>
                    {!readOnly && !expDetail.archivedAt && expActionError.includes('已采纳运行') && (
                      <button type="button" onClick={() => toggleExperimentArchived(expDetail, true)}>改为移入回收站</button>
                    )}
                  </div>
                )}

                {editExp && editExp.id === expDetail.id && !readOnly && !expDetail.archivedAt && (
                  <div className="v03-card-alt" aria-label="编辑推演实验">
                    <h4>编辑实验标题与备注（冻结基线与绑定保持不变）</h4>
                    <label>实验标题
                      <input maxLength={120} value={editExp.title} onChange={e => setEditExp({ ...editExp, title: e.target.value })} />
                    </label>
                    <label>实验备注
                      <textarea rows={2} maxLength={4000} value={editExp.note} onChange={e => setEditExp({ ...editExp, note: e.target.value })} />
                    </label>
                    <div className="wrap">
                      <button type="button" className="primary" disabled={!editExp.title.trim()} onClick={saveExperimentEdit}>保存修改</button>
                      <button type="button" onClick={() => setEditExp(undefined)}>取消</button>
                    </div>
                  </div>
                )}

                {expDetail.bindings.length > 0 ? (
                  <div className="sim-bindings-grid" aria-label="冻结变量">
                    {expDetail.bindings.map(b => {
                      const fd = b.fieldId ? overview.fields.find(f => f.id === b.fieldId) : undefined
                      return <div key={b.id} className="sim-binding-tile" data-kind={b.kind}>
                        <div className="wrap between">
                          <span className="sim-binding-key">{b.key}</span>
                          <span className={'v03-pill ' + (b.kind === 'fact' ? 'accent' : 'gold')}>
                            {b.kind === 'fact' ? '正史事实' : '沙盒参数'}
                          </span>
                        </div>
                        <span className="sim-binding-val">{formatScalar(b.value, b.unit)}</span>
                        {b.kind === 'fact' && b.entityId && (
                          <button type="button" className="quiet link-item" style={{ padding: 0, justifyContent: 'flex-start' }} onClick={() => onOpenEntity(b.entityId!)}>
                            {distinguish(overview.entities, b.entityId)} · {fd ? fieldLabel(fd) : '属性'}
                          </button>
                        )}
                      </div>
                    })}
                  </div>
                ) : <small>该实验未绑定变量，仅可用于安排事件推演。</small>}

                {runOpen && !readOnly && !expDetail.archivedAt && <div className="v03-card-alt" aria-label="配置新推演运行">
                  <h3>配置并运行推演</h3>
                  <div className="sim-row-edit">
                    <label>推演模式
                      <select value={runMode} onChange={e => setRunMode(e.target.value as ExecutionConfig['mode'])}>
                        <option value="rules">规则推演（按模板或公式自动步进）</option>
                        <option value="manual">手动推演（逐步手工指定变更与事件）</option>
                        <option value="mixed">混合推演（先应用手动变更再跑规则）</option>
                      </select>
                    </label>
                    <label>推演步数（1–{capabilities.limits.steps}）
                      <input type="number" min={1} max={capabilities.limits.steps} value={runSteps} onChange={e => setRunSteps(e.target.value)} />
                    </label>
                    <label>固定随机种子（0–4294967295）
                      <div className="wrap">
                        <input type="number" min={0} max={0xffffffff} value={runSeed} onChange={e => setRunSeed(e.target.value)} style={{ flex: 1 }} />
                        <button type="button" className="quiet" onClick={() => setRunSeed(String(Math.floor(Math.random() * 100000)))}>随机</button>
                      </div>
                    </label>
                  </div>

                  {runMode !== 'manual' && <div className="v03-card">
                    <div className="wrap between">
                      <b>规则来源</b>
                      <div className="v03-tabs" role="group" aria-label="规则来源选择">
                        <button type="button" aria-pressed={ruleSource === 'builtin'} onClick={() => setRuleSource('builtin')}>内置模板</button>
                        <button type="button" aria-pressed={ruleSource === 'saved'} onClick={() => setRuleSource('saved')}>已保存规则集</button>
                        {pro && <button type="button" aria-pressed={ruleSource === 'inline'} onClick={() => setRuleSource('inline')}>自定义公式</button>}
                      </div>
                    </div>

                    {ruleSource === 'builtin' && <>
                      <label>选择内置数值模板
                        <select value={builtinKey} onChange={e => setBuiltinKey(e.target.value)}>
                          {templates.map(t => (
                            <option key={t.key} value={t.key}>{t.title}（变量：{t.variables.join(', ')}）</option>
                          ))}
                        </select>
                      </label>
                      {templates.find(t => t.key === builtinKey) && (
                        <small>{templates.find(t => t.key === builtinKey)!.summary}</small>
                      )}
                    </>}

                    {ruleSource === 'saved' && (ruleSets.length ? <div className="v03-shell" style={{ gap: 8 }}>
                      <div className="pair">
                        <label>选择规则集（已加载 {ruleSets.length}）
                          <select value={effectiveSavedSetId} onChange={e => { setSavedSetId(e.target.value); setSavedVerId('') }}>
                            {ruleSets.map(s => <option key={s.id} value={s.id}>{s.name}（最新 v{s.latestVersion}）</option>)}
                          </select>
                        </label>
                        <label>规则版本（已加载 {savedVerItems.length}）
                          <select value={effectiveSavedVerId} onChange={e => setSavedVerId(e.target.value)}>
                            {savedVerItems.map(v => <option key={v.id} value={v.id}>v{v.version}</option>)}
                          </select>
                        </label>
                      </div>
                      {(ruleSetsNextOffset !== null || savedVerNextOffset !== null) && <div className="wrap">
                        {ruleSetsNextOffset !== null && (
                          <button type="button" className="quiet" disabled={ruleSetsLoadingMore} onClick={() => void fetchRuleSetsPage(ruleSetsNextOffset, true)}>
                            {ruleSetsLoadingMore ? '加载规则集中…' : '加载更多规则集'}
                          </button>
                        )}
                        {savedVerNextOffset !== null && effectiveSavedSetId && (
                          <button type="button" className="quiet" disabled={savedVerLoadingMore} onClick={() => void fetchSavedVersionsPage(effectiveSavedSetId, savedVerNextOffset, true)}>
                            {savedVerLoadingMore ? '加载版本中…' : '加载更多版本'}
                          </button>
                        )}
                      </div>}
                      {ruleSetsError && <p role="alert" className="warning">{ruleSetsError}</p>}
                      {savedVerError && <p role="alert" className="warning">{savedVerError}</p>}
                    </div> : <p>尚未保存规则集，请先到「规则与模板库」创建，或改用内置模板。</p>)}

                    {ruleSource === 'inline' && (pro ? (
                      <ProgramBuilder
                        program={inlineProgram}
                        variables={numericBindingKeys}
                        onChange={setInlineProgram}
                      />
                    ) : (
                      <div className="v03-card-alt">
                        <small>当前保留了专业模式配置的自定义规则（可点击上方切换为内置模板，或切回专业模式编辑）：</small>
                        <ProgramSummary program={inlineProgram} />
                      </div>
                    ))}
                  </div>}

                  {runMode !== 'rules' && <div className="v03-shell">
                    <div className="v03-card">
                      <div className="wrap between">
                        <b>手动变量变更（{manualEdits.length}）</b>
                        <button
                          type="button"
                          disabled={!expDetail.bindings.length || manualEdits.length >= capabilities.limits.edits}
                          onClick={() => {
                            const first = expDetail.bindings[0]
                            if (!first) return
                            setManualEdits(prev => [...prev, {
                              step: '1',
                              key: first.key,
                              value: typeof first.value === 'boolean' ? String(first.value) : String(first.value),
                            }])
                          }}
                        >＋ 添加变更</button>
                      </div>
                      {manualEdits.map((row, idx) => {
                        const targetBinding = bindingByKey.get(row.key)
                        const update = (patch: Partial<ManualEditDraft>) =>
                          setManualEdits(prev => prev.map((it, i) => i === idx ? { ...it, ...patch } : it))
                        return <div key={idx} className="sim-rule-card">
                          <div className="sim-row-edit">
                            <label>步数<input type="number" min={1} max={Number(runSteps) || 100} value={row.step} onChange={e => update({ step: e.target.value })} /></label>
                            <label>变量
                              <select value={row.key} onChange={e => {
                                const k = e.target.value
                                const b = bindingByKey.get(k)
                                update({ key: k, value: b ? String(b.value) : '' })
                              }}>
                                {expDetail.bindings.map(b => <option key={b.key} value={b.key}>{b.key}</option>)}
                              </select>
                            </label>
                            {typeof targetBinding?.value === 'boolean' ? (
                              <label>新值
                                <select value={row.value} onChange={e => update({ value: e.target.value })}>
                                  <option value="true">是</option>
                                  <option value="false">否</option>
                                </select>
                              </label>
                            ) : (
                              <label>新值
                                <input
                                  type={typeof targetBinding?.value === 'number' ? 'number' : 'text'}
                                  step="any"
                                  maxLength={typeof targetBinding?.value === 'string' ? 500 : undefined}
                                  value={row.value}
                                  onChange={e => update({ value: e.target.value })}
                                />
                              </label>
                            )}
                            <button type="button" className="quiet" onClick={() => setManualEdits(prev => prev.filter((_, i) => i !== idx))}>移除</button>
                          </div>
                        </div>
                      })}
                    </div>

                    <div className="v03-card">
                      <div className="wrap between">
                        <b>预设实验事件（{manualEvents.length}）</b>
                        <button
                          type="button"
                          disabled={manualEvents.length >= capabilities.limits.events}
                          onClick={() => setManualEvents(prev => [...prev, { step: '1', title: '', description: '' }])}
                        >＋ 添加事件</button>
                      </div>
                      {manualEvents.map((ev, idx) => {
                        const update = (patch: Partial<ManualEventDraft>) =>
                          setManualEvents(prev => prev.map((it, i) => i === idx ? { ...it, ...patch } : it))
                        return <div key={idx} className="sim-rule-card">
                          <div className="sim-row-edit">
                            <label>步数<input type="number" min={1} max={Number(runSteps) || 100} value={ev.step} onChange={e => update({ step: e.target.value })} /></label>
                            <label>事件标题<input maxLength={120} placeholder="例如：商船抵港" value={ev.title} onChange={e => update({ title: e.target.value })} /></label>
                            <button type="button" className="quiet" onClick={() => setManualEvents(prev => prev.filter((_, i) => i !== idx))}>移除</button>
                          </div>
                          <label>说明<input maxLength={4000} value={ev.description} onChange={e => update({ description: e.target.value })} /></label>
                        </div>
                      })}
                    </div>
                  </div>}

                  <div className="wrap">
                    <button type="button" className="primary" onClick={submitRun}>开始离线推演</button>
                    <button type="button" onClick={() => setRunOpen(false)}>取消</button>
                  </div>
                </div>}
              </div>

              <div className="v03-card" aria-label="运行记录列表">
                <div className="wrap between">
                  <h3 style={{ margin: 0 }}>运行记录（{runs.length}{runsNextOffset !== null ? '+' : ''}）</h3>
                  {runsNextOffset !== null && effectiveExpId && (
                    <button type="button" className="quiet" disabled={runsLoadingMore} onClick={() => void fetchRunsPage(effectiveExpId, runsNextOffset, true)}>
                      {runsLoadingMore ? '正在加载…' : '加载更多运行记录'}
                    </button>
                  )}
                </div>
                <RemoteStatus error={runsError} ready={runsLoaded} retry={() => effectiveExpId && void fetchRunsPage(effectiveExpId, 0, false)} />
                {runs.length ? <>
                  <div className="wrap">
                    {runs.map(r => (
                      <button
                        key={r.id}
                        type="button"
                        className={'sim-run-card' + (effectiveRunId === r.id ? ' selected' : '')}
                        data-state={r.state}
                        aria-pressed={effectiveRunId === r.id}
                        onClick={() => setSelectedRunId(r.id)}
                      >
                        <div className="wrap">
                          <span className={'v03-pill ' + (r.state === 'accepted' ? 'accent' : r.state === 'pending' ? 'gold' : '')}>
                            {runStateLabels[r.state]}
                          </span>
                          <small>{new Date(r.createdAt).toLocaleString('zh-CN')}</small>
                        </div>
                        <small>
                          {r.builtinKey ? `模板 ${r.builtinKey}` : r.ruleVersionId ? '已存规则集' : '手动/内联'}
                          {r.acceptedRevision !== null ? ` · 写入修订 ${r.acceptedRevision}` : ''}
                        </small>
                      </button>
                    ))}
                  </div>
                  {runsNextOffset !== null && effectiveExpId && (
                    <button type="button" disabled={runsLoadingMore} onClick={() => void fetchRunsPage(effectiveExpId, runsNextOffset, true)}>
                      {runsLoadingMore ? '正在加载…' : '加载更多运行记录'}
                    </button>
                  )}
                </> : runsLoaded && <p>尚无运行记录，点击上方「启动新推演」开始第一次试算。</p>}
              </div>

              {effectiveRunId && !activeRun && (
                <div className="v03-card" aria-label="运行详情加载状态">
                  <RemoteStatus error={runDetailRemote.error} ready={!!activeRun} retry={runDetailRemote.refresh} />
                </div>
              )}

              {activeRun && activeRun.id === effectiveRunId && activeRun.experimentId === expDetail.id && (() => {
                const stateReceiptConflict =
                  (activeRun.state === 'accepted') !== (activeRun.receipt !== null) ||
                  (activeRun.state === 'accepted' && activeRun.acceptedRevision !== null && activeRun.receipt !== null && activeRun.acceptedRevision !== activeRun.receipt.revision) ||
                  (activeRun.state !== 'accepted' && activeRun.acceptedRevision !== null)
                return <div className="v03-card" aria-label="运行详情与差异审批">
                <div className="wrap between">
                  <div className="wrap">
                    <h3 style={{ margin: 0 }}>运行详情</h3>
                    <span className={'v03-pill ' + (activeRun.state === 'accepted' ? 'accent' : activeRun.state === 'pending' ? 'gold' : '')}>
                      {runStateLabels[activeRun.state]}
                    </span>
                    <span className="v03-pill">{engineModeLabels[activeRun.config.mode]}</span>
                    <span className="v03-pill">种子 {activeRun.config.seed}</span>
                    <span className="v03-pill">执行 {activeRun.trace.executionSteps} / {activeRun.config.steps} 步</span>
                  </div>
                  <div className="wrap">
                    <button
                      type="button"
                      className={playbackOpen ? '' : 'primary'}
                      aria-pressed={playbackOpen}
                      disabled={restoredElsewhere || !!runDetailRemote.error || stateReceiptConflict}
                      onClick={() => { setCompareOpen(false); setPlaybackOpen(v => !v) }}
                    >
                      {playbackOpen ? '退出回放' : '回放'}
                    </button>
                    <button
                      type="button"
                      aria-pressed={compareOpen}
                      disabled={restoredElsewhere || !!runDetailRemote.error || stateReceiptConflict}
                      onClick={() => { setPlaybackOpen(false); setCompareOpen(v => !v) }}
                    >
                      {compareOpen ? '退出对比' : 'A/B 对比'}
                    </button>
                    <button type="button" disabled={stateReceiptConflict} onClick={runReproduce}>复算校验</button>
                    <button type="button" className="quiet" onClick={() => { runDetailRemote.refresh(); setReviewRefresh(n => n + 1) }}>刷新差异预览</button>
                    {!stateReceiptConflict && !readOnly && !expDetail.archivedAt && (activeRun.state === 'pending' || activeRun.state === 'discarded') && (
                      <button type="button" className="v11-danger-btn" onClick={() => confirmDeleteRun(expDetail, activeRun)}>
                        删除运行
                      </button>
                    )}
                    {!stateReceiptConflict && activeRun.state === 'accepted' && <span className="v03-pill">采纳记录受保护</span>}
                  </div>
                </div>

                {stateReceiptConflict && (
                  <div role="alert" className="warning wrap between">
                    <span>运行状态与采纳收据存在矛盾，已停止回放、采纳与放弃操作，请重新读取运行记录核对。</span>
                    <button type="button" className="primary" onClick={() => { runDetailRemote.refresh(); expDetailRemote.refresh(); setReviewRefresh(n => n + 1) }}>
                      重新读取运行记录
                    </button>
                  </div>
                )}

                {!stateReceiptConflict && playbackOpen && (
                  <SimulationPlaybackPanel
                    experiment={expDetail}
                    run={activeRun}
                    calendar={calendar}
                    restoredElsewhere={restoredElsewhere}
                    onClose={() => setPlaybackOpen(false)}
                    onReloadRun={() => { runDetailRemote.refresh(); expDetailRemote.refresh() }}
                    onJumpToApproval={() => {
                      setPlaybackOpen(false)
                      requestAnimationFrame(() => approvalRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
                    }}
                    onJumpToReceipt={() => {
                      setPlaybackOpen(false)
                      requestAnimationFrame(() => receiptRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
                    }}
                    onOpenEntity={onOpenEntity}
                  />
                )}

                {!stateReceiptConflict && compareOpen && (
                  <SimulationComparePanel
                    root={root}
                    calendar={calendar}
                    expA={expDetail}
                    runA={activeRun}
                    runsOfExpA={runs}
                    runsOfExpANextOffset={runsNextOffset}
                    onLoadMoreRunsA={() => { if (runsNextOffset !== null && effectiveExpId) void fetchRunsPage(effectiveExpId, runsNextOffset, true) }}
                    experiments={expItems}
                    experimentsNextOffset={expNextOffset}
                    onLoadMoreExperiments={loadMoreExperiments}
                    branchName={branchName}
                    restoredElsewhere={restoredElsewhere}
                    onClose={() => setCompareOpen(false)}
                    onJumpToSide={(targetExpId, targetRunId) => {
                      setCompareOpen(false)
                      setPlaybackOpen(false)
                      setSelectedExpId(targetExpId)
                      setSelectedRunId(targetRunId)
                      requestAnimationFrame(() => approvalRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
                    }}
                  />
                )}

                {!playbackOpen && !compareOpen && <>
                  {pro && <div className="wrap" style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                    <span>引擎 v{activeRun.engineVersion}</span>
                    <span>终止原因：{activeRun.trace.endReason === 'condition' ? '命中停止条件' : '完成全部步数'}</span>
                    <span className="sim-fingerprint">指纹 {activeRun.fingerprint.slice(0, 16)}…</span>
                  </div>}

                  {repro && <div className="wrap" role="status">
                    <span className={'v03-pill ' + (repro.matches ? 'accent' : 'crimson')}>
                      {repro.matches ? '确定性复算完全一致' : '复算结果与存储指纹不一致'}
                    </span>
                    <span className="sim-fingerprint">{repro.fingerprint.slice(0, 20)}…</span>
                  </div>}

                  {activeRun.program.rules.length > 0 && (
                    <details>
                      <summary>查看本次运行使用的规则（{activeRun.program.rules.length} 条）</summary>
                      <div style={{ marginTop: 8 }}>
                        <ProgramSummary program={activeRun.program} />
                      </div>
                    </details>
                  )}

                  <RunOverviewChart experiment={expDetail} run={activeRun} calendar={calendar} />

                  <div>
                    <h4>逐步推演轨迹（{activeRun.trace.timeline.length} 个变化步）</h4>
                    {activeRun.trace.timeline.length ? (
                      <ol className="sim-step-list">
                        {activeRun.trace.timeline.map(step => (
                          <li key={step.step} className="sim-step-item" data-has-events={step.events.length > 0}>
                            <div className="wrap between">
                              <b>第 {step.step} 步 · {timeText(calendar, step.tick, calendar.levels.length - 1)}</b>
                              <small>刻度 {step.tick}</small>
                            </div>
                            {step.changes.map(ch => {
                              const unit = bindingByKey.get(ch.key)?.unit ?? ''
                              return <div key={ch.key}>
                                <span className="sim-binding-key">{ch.key}</span>：{formatScalar(ch.before, unit)} → <b>{formatScalar(ch.after, unit)}</b>
                              </div>
                            })}
                            {step.events.map((ev, i) => (
                              <div key={i} className="wrap">
                                <span className="v03-pill gold">事件</span>
                                <b>{ev.title}</b>
                                {ev.rule && <small>（来自规则「{ev.rule}」）</small>}
                                {ev.description && <small>{ev.description}</small>}
                              </div>
                            ))}
                          </li>
                        ))}
                      </ol>
                    ) : <p>本次推演未产生任何变量变化或事件。</p>}
                  </div>
                </>}

                {!stateReceiptConflict && activeRun.state === 'accepted' && activeRun.receipt && (
                  <div ref={receiptRef} className="sim-approval-box" aria-label="采纳收据">
                    <div className="wrap between">
                      <b>已采纳收据 · 写入修订 {activeRun.receipt.revision}</b>
                      <span className="v03-pill accent">世界线：{branchName(expDetail.branchId)}</span>
                    </div>
                    <small>
                      新写入事实 {activeRun.receipt.factIds.length} 条 · 保留原前缀 {activeRun.receipt.preservedPrefixFactIds.length} 条 · 新建事件 {activeRun.receipt.eventIds.length} 个
                    </small>
                    <div className="wrap">
                      {[...new Set(expDetail.bindings.filter(b => b.kind === 'fact' && b.entityId).map(b => b.entityId!))].map(entId => (
                        <button key={entId} type="button" className="quiet" onClick={() => onOpenEntity(entId)}>
                          查看资料：{distinguish(overview.entities, entId)} →
                        </button>
                      ))}
                      {activeRun.receipt.eventIds.map((evId, idx) => (
                        <button key={evId} type="button" className="quiet" onClick={() => onOpenEvent(evId, expDetail.branchId)}>
                          查看新事件 #{idx + 1} →
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {!stateReceiptConflict && activeRun.state !== 'accepted' && (
                  <div ref={approvalRef} className="sim-approval-box" data-blocked={!!review?.blockers.length} aria-label="差异预览与审批">
                    <RemoteStatus error={reviewRemote.error} ready={!!review} retry={reviewRemote.refresh} />
                    {review && <>
                      <div className="wrap between">
                        <b>差异预览与采纳审批</b>
                        <div className="wrap">
                          <span className="v03-pill accent">目标世界线：{branchName(review.branchId)}</span>
                          <span className="v03-pill">最新修订 {review.latestRevision}</span>
                        </div>
                      </div>

                      {review.token === null && review.blockers.some(b => b.code === 'NO_WRITABLE_OUTPUT') && (
                        <p role="status" className="v03-pill gold" style={{ alignSelf: 'flex-start' }}>
                          结果仅供沙盒查看（无绑定的正史事实变化或拟写事件，不提供采纳写入）
                        </p>
                      )}

                      {!!review.blockers.length && (
                        <ul className="v03-list" role="alert" aria-label="采纳阻挡原因">
                          {review.blockers.map((b, i) => (
                            <li key={i} className="v03-pill crimson" style={{ whiteSpace: 'normal', borderRadius: 8, padding: '6px 10px' }}>
                              {b.key ? `【${b.key}】` : ''}{blockerLabels[b.code]}
                            </li>
                          ))}
                        </ul>
                      )}

                      {review.changes.length > 0 && (
                        <div className="sim-table-wrap">
                          <table className="sim-diff-table">
                            <thead>
                              <tr>
                                <th>生效时间</th>
                                <th>变量 / 目标</th>
                                <th>变化前</th>
                                <th>变化后</th>
                                <th>写入范围</th>
                              </tr>
                            </thead>
                            <tbody>
                              {review.changes.map((c, idx) => {
                                const unit = bindingByKey.get(c.key)?.unit ?? ''
                                const fd = c.fieldId ? overview.fields.find(f => f.id === c.fieldId) : undefined
                                return <tr key={idx}>
                                  <td>{timeText(calendar, c.tick, calendar.levels.length - 1)}</td>
                                  <td>
                                    <span className="sim-binding-key">{c.key}</span>
                                    {c.entityId && <small style={{ display: 'block' }}>
                                      {distinguish(overview.entities, c.entityId)} · {fd ? fieldLabel(fd) : '属性'}
                                    </small>}
                                  </td>
                                  <td>{formatScalar(c.before, unit)}</td>
                                  <td><b>{formatScalar(c.after, unit)}</b></td>
                                  <td>
                                    <span className={'v03-pill ' + (c.sandboxOnly ? '' : 'accent')}>
                                      {c.sandboxOnly ? '仅沙盒（不写回）' : '写入世界线'}
                                    </span>
                                  </td>
                                </tr>
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {review.events.length > 0 && (
                        <div>
                          <b>拟新增事件（{review.events.length}）</b>
                          <ul className="v03-list" style={{ marginTop: 6 }}>
                            {review.events.map((ev, i) => (
                              <li key={i} className="v03-item">
                                <div className="wrap between">
                                  <b>{ev.title}</b>
                                  <small>{timeText(calendar, ev.tick, calendar.levels.length - 1)}</small>
                                </div>
                                {ev.description && <small>{ev.description}</small>}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {activeRun.state === 'pending' && !readOnly && !expDetail.archivedAt && (
                        <div className="wrap">
                          {!(review.token === null && review.blockers.some(b => b.code === 'NO_WRITABLE_OUTPUT')) && (
                            <button
                              type="button"
                              className="primary"
                              disabled={!review.token || review.blockers.length > 0}
                              onClick={confirmAccept}
                            >确认采纳并写入世界线</button>
                          )}
                          <button type="button" onClick={confirmDiscard}>放弃本次运行</button>
                        </div>
                      )}
                    </>}
                  </div>
                )}
              </div>
              })()}
            </>}
          </>}
        </section>
      </div>
    </>}

    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </section>
}
