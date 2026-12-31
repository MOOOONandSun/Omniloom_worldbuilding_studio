import type { Change, ProjectedEvent, SimulationScalar } from '../../shared/simulation'
import { formatScalar } from './types'
import type { ExperimentBinding, ExperimentDetail, RunDetail } from './types'

export type PlaybackErrorCode =
  | 'INCOMPLETE_DATA'
  | 'EXPERIMENT_MISMATCH'
  | 'STATE_RECEIPT_MISMATCH'
  | 'INVALID_STEP_RANGE'
  | 'TICK_OVERFLOW'
  | 'END_TICK_MISMATCH'
  | 'END_REASON_MISMATCH'
  | 'BINDING_INITIAL_MISMATCH'
  | 'INVALID_TIMELINE_STEP'
  | 'TIMELINE_TICK_MISMATCH'
  | 'UNKNOWN_VARIABLE'
  | 'VALUE_CONTINUITY_MISMATCH'
  | 'FINAL_STATE_MISMATCH'

export interface PlaybackStepFrame {
  step: number
  tick: number
  values: Record<string, SimulationScalar>
  changes: Change[]
  events: ProjectedEvent[]
  hasRecordedRow: boolean
  manualKeys: string[]
}

export type PinReasonKind =
  | 'manual'
  | 'event'
  | 'zero'
  | 'peak'
  | 'trough'
  | 'max'
  | 'min'
  | 'early-stop'
  | 'condition-stop'

export interface PinReason {
  kind: PinReasonKind
  label: string
  detail?: string
  key?: string
}

export interface StepPin {
  step: number
  tick: number
  primaryKind: PinReasonKind
  shortLabel: string
  reasons: PinReason[]
}

export interface PinCluster {
  id: string
  anchorStep: number
  xRatio: number
  pins: StepPin[]
}

export interface StepVariableRow {
  key: string
  unit: string
  kind: ExperimentBinding['kind']
  entityId: string | null
  fieldId: string | null
  before: SimulationScalar
  after: SimulationScalar
  changed: boolean
  delta?: number
  deltaText?: string
}

export interface StepVariableGroups {
  isInitialStep: boolean
  changed: StepVariableRow[]
  unchanged: StepVariableRow[]
}

export interface PlaybackModel {
  experimentId: string
  runId: string
  startTick: number
  stepTicks: number
  requestedSteps: number
  lastStep: number
  endTick: number
  endReason: 'completed' | 'condition'
  orderedBindings: ExperimentBinding[]
  numericKeys: string[]
  changingNumericKeys: string[]
  defaultChartKeys: string[]
  frames: PlaybackStepFrame[]
  pins: StepPin[]
  pinByStep: Map<number, StepPin>
}

export type PlaybackBuildResult =
  | { ok: true; model: PlaybackModel }
  | { ok: false; code: PlaybackErrorCode; message: string }

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

function normalizeScalar(v: SimulationScalar): SimulationScalar {
  if (typeof v === 'number') return v === 0 ? 0 : v
  return v
}

function isValidScalar(v: unknown): v is SimulationScalar {
  if (typeof v === 'number') return Number.isFinite(v)
  return typeof v === 'string' || typeof v === 'boolean'
}

function scalarsEqual(a: SimulationScalar, b: SimulationScalar): boolean {
  if (typeof a !== typeof b) return false
  return normalizeScalar(a) === normalizeScalar(b)
}

function computeSafeTick(startTick: number, stepTicks: number, step: number): number | null {
  const value = BigInt(startTick) + BigInt(step) * BigInt(stepTicks)
  if (value > MAX_SAFE_BIGINT || value < -MAX_SAFE_BIGINT) return null
  return Number(value)
}

export function formatSignedDelta(delta: number): string {
  const cleaned = Number(delta.toPrecision(12))
  const normalized = cleaned === 0 ? 0 : cleaned
  if (normalized > 0) return `+${normalized}`
  if (normalized < 0) return `\u2212${Math.abs(normalized)}`
  return '0'
}

const PIN_PRIORITY: Record<PinReasonKind, number> = {
  'early-stop': 1,
  'condition-stop': 2,
  event: 3,
  manual: 4,
  zero: 5,
  max: 6,
  min: 7,
  peak: 8,
  trough: 9,
}

export const pinKindLabels: Record<PinReasonKind, string> = {
  'early-stop': '提前停止',
  'condition-stop': '条件停止',
  event: '触发事件',
  manual: '手动介入',
  zero: '数值归零',
  max: '全程最高',
  min: '全程最低',
  peak: '局部峰值',
  trough: '局部谷值',
}

function buildInflectionPins(
  orderedBindings: ExperimentBinding[],
  frames: PlaybackStepFrame[],
  run: RunDetail,
  lastStep: number,
): StepPin[] {
  const reasonsByStep = new Map<number, PinReason[]>()
  const pushReason = (step: number, reason: PinReason) => {
    if (step < 1 || step > lastStep) return
    const list = reasonsByStep.get(step)
    if (list) list.push(reason)
    else reasonsByStep.set(step, [reason])
  }

  const unitByKey = new Map(orderedBindings.map(b => [b.key, b.unit]))
  const bindingOrder = new Map(orderedBindings.map((b, i) => [b.key, i]))

  // 1. Executed manual edits (strictly step <= lastStep; even if cancelled by rule!)
  const manualByStep = new Map<number, string[]>()
  for (const edit of run.config.manual) {
    if (!Number.isInteger(edit.step) || edit.step < 1 || edit.step > lastStep) continue
    const list = manualByStep.get(edit.step) ?? []
    if (!list.includes(edit.key)) list.push(edit.key)
    manualByStep.set(edit.step, list)
  }
  for (const [step, keys] of manualByStep) {
    keys.sort((a, b) => (bindingOrder.get(a) ?? 999) - (bindingOrder.get(b) ?? 999))
    const frame = frames[step]!
    const netChanged = new Set(frame.changes.map(c => c.key))
    const cancelled = keys.filter(k => !netChanged.has(k))
    pushReason(step, {
      kind: 'manual',
      label: `手动介入（${keys.join('、')}）`,
      detail: cancelled.length
        ? run.config.mode === 'manual'
          ? `其中 ${cancelled.join('、')} 手动设置为原值，步末净变化为 0。`
          : `其中 ${cancelled.join('、')} 与同一步规则合并后净变化为 0（引擎仅记录步末净差，不展示未记录的中间值）。`
        : undefined,
    })
  }

  // 2. Triggered events (only timeline[].events)
  for (let step = 1; step <= lastStep; step++) {
    const events = frames[step]!.events
    if (!events.length) continue
    const titles = events.map(e => e.title)
    pushReason(step, {
      kind: 'event',
      label: events.length === 1 ? `触发事件：${titles[0]}` : `触发 ${events.length} 个事件：${titles.join('、')}`,
    })
  }

  // 3. Numeric zero crossings & local peaks/troughs & global max/min
  for (const binding of orderedBindings) {
    if (typeof binding.value !== 'number') continue
    const key = binding.key
    const unit = unitByKey.get(key) ?? ''
    const seq = frames.map(f => f.values[key] as number)

    // Non-zero -> zero transitions
    for (let step = 1; step <= lastStep; step++) {
      if (seq[step - 1] !== 0 && seq[step] === 0) {
        pushReason(step, {
          kind: 'zero',
          key,
          label: `${key} 归零（${formatScalar(0, unit)}）`,
        })
      }
    }

    let globalMin = seq[0]!
    let globalMax = seq[0]!
    for (let i = 1; i < seq.length; i++) {
      if (seq[i]! < globalMin) globalMin = seq[i]!
      if (seq[i]! > globalMax) globalMax = seq[i]!
    }
    // Constant series: never pin extrema
    if (globalMin === globalMax) continue

    // Compress consecutive equal values (plateaus pin first step only)
    const segs: { value: number; startStep: number; endStep: number }[] = []
    for (let i = 0; i < seq.length; i++) {
      const val = seq[i]!
      const prev = segs[segs.length - 1]
      if (prev && prev.value === val) prev.endStep = i
      else segs.push({ value: val, startStep: i, endStep: i })
    }

    const globalMaxStep = segs.find(s => s.value === globalMax)!.startStep
    const globalMinStep = segs.find(s => s.value === globalMin)!.startStep

    if (globalMaxStep >= 1) {
      pushReason(globalMaxStep, {
        kind: 'max',
        key,
        label: `${key} 达全程最高（${formatScalar(globalMax, unit)}）`,
      })
    }
    if (globalMinStep >= 1) {
      pushReason(globalMinStep, {
        kind: 'min',
        key,
        label: `${key} 达全程最低（${formatScalar(globalMin, unit)}）`,
      })
    }

    for (let i = 1; i < segs.length - 1; i++) {
      const prev = segs[i - 1]!
      const curr = segs[i]!
      const next = segs[i + 1]!
      if (curr.value > prev.value && curr.value > next.value) {
        if (curr.startStep !== globalMaxStep) {
          pushReason(curr.startStep, {
            kind: 'peak',
            key,
            label: `${key} 局部峰值（${formatScalar(curr.value, unit)}）`,
          })
        }
      } else if (curr.value < prev.value && curr.value < next.value) {
        if (curr.startStep !== globalMinStep) {
          pushReason(curr.startStep, {
            kind: 'trough',
            key,
            label: `${key} 局部谷值（${formatScalar(curr.value, unit)}）`,
          })
        }
      }
    }
  }

  // 4. Condition termination / early stop
  if (run.trace.endReason === 'condition') {
    const isEarly = lastStep < run.config.steps
    pushReason(lastStep, {
      kind: isEarly ? 'early-stop' : 'condition-stop',
      label: isEarly
        ? `提前停止（第 ${lastStep} / ${run.config.steps} 步命中停止条件）`
        : `条件停止（末步命中停止条件）`,
    })
  }

  const pins: StepPin[] = []
  const sortedSteps = [...reasonsByStep.keys()].sort((a, b) => a - b)
  for (const step of sortedSteps) {
    const reasons = reasonsByStep.get(step)!
    reasons.sort((a, b) => PIN_PRIORITY[a.kind] - PIN_PRIORITY[b.kind])
    const primaryKind = reasons[0]!.kind
    const shortLabel = reasons.length === 1
      ? reasons[0]!.label
      : `${reasons[0]!.label} 等 ${reasons.length} 项`
    pins.push({
      step,
      tick: frames[step]!.tick,
      primaryKind,
      shortLabel,
      reasons,
    })
  }
  return pins
}

export function validateAndBuildPlayback(
  experiment: ExperimentDetail | undefined,
  run: RunDetail | undefined,
): PlaybackBuildResult {
  if (
    !experiment ||
    !run ||
    !run.trace ||
    !run.config ||
    !Array.isArray(experiment.bindings) ||
    !Array.isArray(run.trace.initial) ||
    !Array.isArray(run.trace.final) ||
    !Array.isArray(run.trace.timeline) ||
    !Array.isArray(run.config.manual)
  ) {
    return { ok: false, code: 'INCOMPLETE_DATA', message: '运行详情或实验基线尚未完整加载，暂不可回放。' }
  }
  if (run.experimentId !== experiment.id) {
    return { ok: false, code: 'EXPERIMENT_MISMATCH', message: '运行记录与当前实验不匹配，已停止回放，请刷新重新读取。' }
  }

  // Strict run state vs receipt & acceptedRevision check
  if (run.state !== 'pending' && run.state !== 'accepted' && run.state !== 'discarded') {
    return { ok: false, code: 'STATE_RECEIPT_MISMATCH', message: '运行状态异常，已停止回放，请刷新重新读取。' }
  }
  if (run.state === 'accepted') {
    if (!run.receipt || !Number.isSafeInteger(run.receipt.revision)) {
      return { ok: false, code: 'STATE_RECEIPT_MISMATCH', message: '运行状态为「已采纳」，但缺少有效采纳收据，请刷新核对。' }
    }
    if (run.acceptedRevision !== null && run.acceptedRevision !== run.receipt.revision) {
      return { ok: false, code: 'STATE_RECEIPT_MISMATCH', message: '已采纳版本号与采纳收据不一致，已停止操作，请刷新重新读取。' }
    }
  } else if (run.receipt !== null || run.acceptedRevision !== null) {
    return { ok: false, code: 'STATE_RECEIPT_MISMATCH', message: '运行状态与采纳收据存在矛盾，已停止操作，请刷新重新读取。' }
  }

  // Step bounds & endReason
  const requestedSteps = run.config.steps
  const lastStep = run.trace.executionSteps
  if (!Number.isSafeInteger(requestedSteps) || requestedSteps < 1 || !Number.isSafeInteger(lastStep) || lastStep < 1 || lastStep > requestedSteps) {
    return { ok: false, code: 'INVALID_STEP_RANGE', message: '执行步数超出有效范围，已停止回放，请重新读取记录。' }
  }
  if (run.trace.endReason !== 'completed' && run.trace.endReason !== 'condition') {
    return { ok: false, code: 'END_REASON_MISMATCH', message: '终止原因无效，已停止回放，请重新读取记录。' }
  }
  if (run.trace.endReason === 'completed' && lastStep !== requestedSteps) {
    return { ok: false, code: 'END_REASON_MISMATCH', message: '运行标记为「完成全部步数」，但实际执行步数与配置步数不一致，请重新读取。' }
  }

  // Safe integer ticks
  if (!Number.isSafeInteger(experiment.startTick) || !Number.isSafeInteger(experiment.stepTicks) || experiment.stepTicks < 1) {
    return { ok: false, code: 'TICK_OVERFLOW', message: '实验起点或步长刻度超出安全整数范围，无法回放。' }
  }
  const expectedEndTick = computeSafeTick(experiment.startTick, experiment.stepTicks, lastStep)
  if (expectedEndTick === null) {
    return { ok: false, code: 'TICK_OVERFLOW', message: '推演终点刻度超出安全整数范围，无法回放。' }
  }
  if (run.trace.endTick !== expectedEndTick) {
    return { ok: false, code: 'END_TICK_MISMATCH', message: '推演终点刻度与步数计算不一致，已停止回放，请重新读取。' }
  }

  // Bindings vs trace.initial exact match (preserving experiment.bindings order)
  const bindingMap = new Map<string, ExperimentBinding>()
  for (const b of experiment.bindings) {
    if (bindingMap.has(b.key) || !isValidScalar(b.value)) {
      return { ok: false, code: 'BINDING_INITIAL_MISMATCH', message: '实验绑定变量存在重复或非法初值，无法回放。' }
    }
    bindingMap.set(b.key, b)
  }

  const initialMap = new Map<string, SimulationScalar>()
  for (const item of run.trace.initial) {
    if (initialMap.has(item.key) || !isValidScalar(item.value)) {
      return { ok: false, code: 'BINDING_INITIAL_MISMATCH', message: '运行初始状态包含重复键或非法值，无法回放。' }
    }
    initialMap.set(item.key, normalizeScalar(item.value))
  }

  if (bindingMap.size !== initialMap.size) {
    return { ok: false, code: 'BINDING_INITIAL_MISMATCH', message: '实验绑定变量与运行初始变量数量不一致，请刷新重新读取。' }
  }
  for (const [key, binding] of bindingMap) {
    if (!initialMap.has(key) || !scalarsEqual(binding.value, initialMap.get(key)!)) {
      return { ok: false, code: 'BINDING_INITIAL_MISMATCH', message: `变量「${key}」的冻结初值与运行记录不一致，已停止回放。` }
    }
  }

  // Validate sparse timeline step monotonicity & tick accuracy
  const timelineByStep = new Map<number, (typeof run.trace.timeline)[number]>()
  let prevRecordedStep = 0
  for (const row of run.trace.timeline) {
    if (!row || !Array.isArray(row.changes) || !Array.isArray(row.events)) {
      return { ok: false, code: 'INCOMPLETE_DATA', message: '推演轨迹数据不完整，已停止回放，请重新读取。' }
    }
    if (!Number.isSafeInteger(row.step) || row.step < 1 || row.step > lastStep || row.step <= prevRecordedStep) {
      return { ok: false, code: 'INVALID_TIMELINE_STEP', message: '推演轨迹步号不递增或越界，已停止回放，请重新读取。' }
    }
    prevRecordedStep = row.step
    const expectedTick = computeSafeTick(experiment.startTick, experiment.stepTicks, row.step)
    if (expectedTick === null || row.tick !== expectedTick) {
      return { ok: false, code: 'TIMELINE_TICK_MISMATCH', message: `第 ${row.step} 步刻度校验失败，已停止回放，请重新读取。` }
    }
    timelineByStep.set(row.step, row)
  }

  // Index executed manual edits per step
  const manualKeysByStep = new Map<number, string[]>()
  for (const edit of run.config.manual) {
    if (!Number.isInteger(edit.step) || edit.step < 1 || edit.step > lastStep) continue
    const list = manualKeysByStep.get(edit.step) ?? []
    if (!list.includes(edit.key)) list.push(edit.key)
    manualKeysByStep.set(edit.step, list)
  }

  const orderedBindings = [...experiment.bindings]
  const bindingOrder = new Map(orderedBindings.map((b, i) => [b.key, i]))
  const current = new Map<string, SimulationScalar>()
  for (const b of orderedBindings) current.set(b.key, initialMap.get(b.key)!)

  const snapshotValues = () => {
    const out: Record<string, SimulationScalar> = {}
    for (const b of orderedBindings) out[b.key] = current.get(b.key)!
    return out
  }

  const frames: PlaybackStepFrame[] = [{
    step: 0,
    tick: experiment.startTick,
    values: snapshotValues(),
    changes: [],
    events: [],
    hasRecordedRow: false,
    manualKeys: [],
  }]

  const changingNumericSet = new Set<string>()

  for (let step = 1; step <= lastStep; step++) {
    const tick = computeSafeTick(experiment.startTick, experiment.stepTicks, step)!
    const row = timelineByStep.get(step)
    const orderedChanges: Change[] = []

    if (row) {
      const seenKeys = new Set<string>()
      for (const ch of row.changes) {
        if (seenKeys.has(ch.key) || !current.has(ch.key)) {
          return { ok: false, code: 'UNKNOWN_VARIABLE', message: `第 ${step} 步包含未知或重复变量「${ch.key}」，已停止回放。` }
        }
        seenKeys.add(ch.key)
        const expectedBefore = current.get(ch.key)!
        if (!isValidScalar(ch.before) || !isValidScalar(ch.after) || typeof ch.before !== typeof expectedBefore || typeof ch.after !== typeof expectedBefore) {
          return { ok: false, code: 'VALUE_CONTINUITY_MISMATCH', message: `第 ${step} 步变量「${ch.key}」值类型不一致，已停止回放。` }
        }
        if (!scalarsEqual(ch.before, expectedBefore)) {
          return { ok: false, code: 'VALUE_CONTINUITY_MISMATCH', message: `第 ${step} 步变量「${ch.key}」变动前数值与上一步不连续，已停止回放。` }
        }
        const nextVal = normalizeScalar(ch.after)
        if (scalarsEqual(expectedBefore, nextVal)) {
          return { ok: false, code: 'VALUE_CONTINUITY_MISMATCH', message: `第 ${step} 步变量「${ch.key}」记录了无效零变动，已停止回放。` }
        }
        current.set(ch.key, nextVal)
        orderedChanges.push({ key: ch.key, before: expectedBefore, after: nextVal })
        if (typeof nextVal === 'number') changingNumericSet.add(ch.key)
      }
      orderedChanges.sort((a, b) => (bindingOrder.get(a.key) ?? 999) - (bindingOrder.get(b.key) ?? 999))
    }

    const manualKeys = [...(manualKeysByStep.get(step) ?? [])].sort(
      (a, b) => (bindingOrder.get(a) ?? 999) - (bindingOrder.get(b) ?? 999),
    )

    frames.push({
      step,
      tick,
      values: snapshotValues(),
      changes: orderedChanges,
      events: row ? row.events : [],
      hasRecordedRow: !!row,
      manualKeys,
    })
  }

  // Final state exact verification
  const finalMap = new Map<string, SimulationScalar>()
  for (const item of run.trace.final) {
    if (finalMap.has(item.key) || !isValidScalar(item.value)) {
      return { ok: false, code: 'FINAL_STATE_MISMATCH', message: '运行终态包含重复键或非法值，已停止回放。' }
    }
    finalMap.set(item.key, normalizeScalar(item.value))
  }
  if (finalMap.size !== current.size) {
    return { ok: false, code: 'FINAL_STATE_MISMATCH', message: '还原终态变量数量与运行记录不一致，已停止回放。' }
  }
  for (const [key, val] of current) {
    if (!finalMap.has(key) || !scalarsEqual(val, finalMap.get(key)!)) {
      return { ok: false, code: 'FINAL_STATE_MISMATCH', message: `变量「${key}」的还原终态与运行记录不一致，已停止回放。` }
    }
  }

  const numericKeys = orderedBindings.filter(b => typeof b.value === 'number').map(b => b.key)
  const changingNumericKeys = numericKeys.filter(k => changingNumericSet.has(k))
  const defaultChartKeys = [
    ...changingNumericKeys,
    ...numericKeys.filter(k => !changingNumericSet.has(k)),
  ].slice(0, 5)

  const pins = buildInflectionPins(orderedBindings, frames, run, lastStep)
  const pinByStep = new Map(pins.map(p => [p.step, p]))

  return {
    ok: true,
    model: {
      experimentId: experiment.id,
      runId: run.id,
      startTick: experiment.startTick,
      stepTicks: experiment.stepTicks,
      requestedSteps,
      lastStep,
      endTick: expectedEndTick,
      endReason: run.trace.endReason,
      orderedBindings,
      numericKeys,
      changingNumericKeys,
      defaultChartKeys,
      frames,
      pins,
      pinByStep,
    },
  }
}

export function groupStepVariables(model: PlaybackModel, step: number): StepVariableGroups {
  const clamped = Math.max(0, Math.min(model.lastStep, Math.trunc(step)))
  const frame = model.frames[clamped]!
  const prevFrame = clamped > 0 ? model.frames[clamped - 1]! : frame
  const changeByKey = new Map(frame.changes.map(c => [c.key, c]))

  if (clamped === 0) {
    const initialRows: StepVariableRow[] = model.orderedBindings.map(b => {
      const value = frame.values[b.key]!
      return {
        key: b.key,
        unit: b.unit,
        kind: b.kind,
        entityId: b.entityId,
        fieldId: b.fieldId,
        before: value,
        after: value,
        changed: false,
      }
    })
    return { isInitialStep: true, changed: [], unchanged: initialRows }
  }

  const changed: StepVariableRow[] = []
  const unchanged: StepVariableRow[] = []

  for (const b of model.orderedBindings) {
    const ch = changeByKey.get(b.key)
    const after = frame.values[b.key]!
    const before = ch ? ch.before : prevFrame.values[b.key]!
    const isChanged = !!ch
    const delta = isChanged && typeof before === 'number' && typeof after === 'number'
      ? after - before
      : undefined
    const row: StepVariableRow = {
      key: b.key,
      unit: b.unit,
      kind: b.kind,
      entityId: b.entityId,
      fieldId: b.fieldId,
      before,
      after,
      changed: isChanged,
      ...(delta !== undefined ? { delta, deltaText: formatSignedDelta(delta) } : {}),
    }
    if (isChanged) changed.push(row)
    else unchanged.push(row)
  }

  return { isInitialStep: false, changed, unchanged }
}

export function clusterStepPins(
  pins: StepPin[],
  lastStep: number,
  trackWidthPx: number,
  minGapPx = 22,
): PinCluster[] {
  if (!pins.length || lastStep <= 0) return []
  const width = Math.max(120, trackWidthPx)
  const clusters: PinCluster[] = []

  for (const pin of pins) {
    const ratio = pin.step / lastStep
    const x = ratio * width
    const prev = clusters[clusters.length - 1]
    if (prev && x - prev.xRatio * width < minGapPx) {
      prev.pins.push(pin)
    } else {
      clusters.push({
        id: `c-${pin.step}`,
        anchorStep: pin.step,
        xRatio: ratio,
        pins: [pin],
      })
    }
  }
  return clusters
}

export function findAdjacentPinStep(pins: StepPin[], currentStep: number, direction: 'prev' | 'next'): number | null {
  if (!pins.length) return null
  if (direction === 'next') {
    const found = pins.find(p => p.step > currentStep)
    return found ? found.step : null
  }
  for (let i = pins.length - 1; i >= 0; i--) {
    if (pins[i]!.step < currentStep) return pins[i]!.step
  }
  return null
}
