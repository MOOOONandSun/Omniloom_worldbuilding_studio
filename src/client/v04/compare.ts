import type { SimulationScalar } from '../../shared/simulation'
import { validateAndBuildPlayback } from './playback'
import type { PlaybackModel } from './playback'
import type { ExperimentDetail, RunDetail } from './types'

export interface CompareMetaRow {
  label: string
  a: string
  b: string
  same: boolean
}

export interface CompareVariableSpec {
  key: string
  kind: 'number' | 'text' | 'boolean' | 'mixed'
  unitA: string
  unitB: string
  inA: boolean
  inB: boolean
  comparableNumeric: boolean
  unitMismatch: boolean
  unitUnverified: boolean
  typeMismatch: boolean
}

export interface CompareTickRow {
  tick: number
  stepA: number | null
  stepB: number | null
}

export interface FirstDivergence {
  tick: number
  stepA: number
  stepB: number
  keys: string[]
}

export interface ComparisonModel {
  axisMode: 'overlay' | 'side-by-side'
  axisMismatchReason: string | null
  modelA: PlaybackModel
  modelB: PlaybackModel
  expA: ExperimentDetail
  expB: ExperimentDetail
  runA: RunDetail
  runB: RunDetail
  ticks: CompareTickRow[]
  variables: CompareVariableSpec[]
  comparableNumericKeys: string[]
  firstDivergence: FirstDivergence | null
  endTickA: number
  endTickB: number
  metaRows: CompareMetaRow[]
}

export type ComparisonBuildResult =
  | { ok: true; model: ComparisonModel }
  | { ok: false; side: 'A' | 'B'; reason: string }

function ruleDescriptor(run: RunDetail): string {
  if (run.config.mode === 'manual') return '纯手动推演'
  if (run.builtinKey) return `内置模板 ${run.builtinKey}`
  if (run.ruleVersionId) return `已存规则版本 ${run.ruleVersionId.slice(0, 8)}`
  return `自定义规则（${run.program.rules.length} 条）`
}

function endReasonLabel(reason: 'completed' | 'condition'): string {
  return reason === 'condition' ? '命中停止条件' : '完成全部步数'
}

function bindingSummary(exp: ExperimentDetail): string {
  if (!exp.bindings.length) return '无变量'
  return exp.bindings
    .map(b => `${b.key}=${typeof b.value === 'boolean' ? (b.value ? '是' : '否') : b.value}${b.unit ? b.unit : ''}`)
    .join('，')
}

export function buildComparisonModel(
  expA: ExperimentDetail,
  runA: RunDetail,
  expB: ExperimentDetail,
  runB: RunDetail,
  branchName: (id: string) => string,
): ComparisonBuildResult {
  const resA = validateAndBuildPlayback(expA, runA)
  if (!resA.ok) return { ok: false, side: 'A', reason: `A 侧记录校验未通过：${resA.message}` }
  const resB = validateAndBuildPlayback(expB, runB)
  if (!resB.ok) return { ok: false, side: 'B', reason: `B 侧记录校验未通过：${resB.message}` }

  const modelA = resA.model
  const modelB = resB.model

  const mapA = new Map<number, number>()
  for (const frame of modelA.frames) mapA.set(frame.tick, frame.step)
  const mapB = new Map<number, number>()
  for (const frame of modelB.frames) mapB.set(frame.tick, frame.step)

  let overlapCount = 0
  for (const tick of mapA.keys()) {
    if (mapB.has(tick)) overlapCount++
  }

  const sameStepTicks = expA.stepTicks === expB.stepTicks
  const alignedPhase = sameStepTicks && (BigInt(expA.startTick) - BigInt(expB.startTick)) % BigInt(expA.stepTicks) === 0n
  const canOverlay = alignedPhase && overlapCount > 0

  let axisMismatchReason: string | null = null
  if (!sameStepTicks) {
    axisMismatchReason = `A 侧每步 ${expA.stepTicks} 刻、B 侧每步 ${expB.stepTicks} 刻，时间步长不同，已改为并排对照，不按步号对齐。`
  } else if (!alignedPhase) {
    axisMismatchReason = `两侧起点刻度（${expA.startTick} 与 ${expB.startTick}）无法按步长对齐，已改为并排对照。`
  } else if (overlapCount === 0) {
    axisMismatchReason = `两侧时间范围没有重叠刻度（A：${modelA.startTick}–${modelA.endTick}，B：${modelB.startTick}–${modelB.endTick}），已改为并排对照。`
  }

  const allTicks = [...new Set([...mapA.keys(), ...mapB.keys()])].sort((a, b) => a - b)
  const ticks: CompareTickRow[] = allTicks.map(tick => ({
    tick,
    stepA: mapA.has(tick) ? mapA.get(tick)! : null,
    stepB: mapB.has(tick) ? mapB.get(tick)! : null,
  }))

  const orderedKeys = [...new Set([
    ...expA.bindings.map(b => b.key),
    ...expB.bindings.map(b => b.key),
  ])]
  const bindMapA = new Map(expA.bindings.map(b => [b.key, b]))
  const bindMapB = new Map(expB.bindings.map(b => [b.key, b]))

  const variables: CompareVariableSpec[] = orderedKeys.map(key => {
    const ba = bindMapA.get(key)
    const bb = bindMapB.get(key)
    const inA = !!ba
    const inB = !!bb
    const typeA = ba ? (typeof ba.value === 'number' ? 'number' : typeof ba.value === 'boolean' ? 'boolean' : 'text') : null
    const typeB = bb ? (typeof bb.value === 'number' ? 'number' : typeof bb.value === 'boolean' ? 'boolean' : 'text') : null
    const typeMismatch = !!(typeA && typeB && typeA !== typeB)
    const kind: CompareVariableSpec['kind'] = typeMismatch ? 'mixed' : (typeA ?? typeB ?? 'text')
    const unitA = ba?.unit ?? ''
    const unitB = bb?.unit ?? ''
    const unitMismatch = inA && inB && !typeMismatch && unitA !== unitB
    const unitUnverified = inA && inB && !typeMismatch && expA.id !== expB.id && !unitA && !unitB
    const comparableNumeric = inA && inB && kind === 'number' && !unitMismatch && !unitUnverified
    return {
      key,
      kind,
      unitA,
      unitB,
      inA,
      inB,
      comparableNumeric,
      unitMismatch,
      unitUnverified,
      typeMismatch,
    }
  })

  const comparableNumericKeys = variables.filter(v => v.comparableNumeric).map(v => v.key)

  let firstDivergence: FirstDivergence | null = null
  if (canOverlay) {
    const comparableSet = variables.filter(v => v.inA && v.inB && !v.unitMismatch && !v.unitUnverified && !v.typeMismatch)
    for (const row of ticks) {
      if (row.stepA === null || row.stepB === null) continue
      const frameA = modelA.frames[row.stepA]!
      const frameB = modelB.frames[row.stepB]!
      const diffKeys: string[] = []
      for (const spec of comparableSet) {
        if (frameA.values[spec.key] !== frameB.values[spec.key]) {
          diffKeys.push(spec.key)
        }
      }
      if (diffKeys.length > 0) {
        firstDivergence = { tick: row.tick, stepA: row.stepA, stepB: row.stepB, keys: diffKeys }
        break
      }
    }
  }

  const sameRuleSpec =
    runA.config.mode === runB.config.mode
    && runA.builtinKey === runB.builtinKey
    && runA.ruleVersionId === runB.ruleVersionId
    && JSON.stringify(runA.program) === JSON.stringify(runB.program)
    && JSON.stringify(runA.config.manual) === JSON.stringify(runB.config.manual)
    && JSON.stringify(runA.config.events) === JSON.stringify(runB.config.events)

  const metaRows: CompareMetaRow[] = [
    { label: '所属实验', a: expA.title, b: expB.title, same: expA.id === expB.id },
    { label: '世界线', a: branchName(expA.branchId), b: branchName(expB.branchId), same: expA.branchId === expB.branchId },
    { label: '基线修订', a: `修订 ${expA.basisRevision}`, b: `修订 ${expB.basisRevision}`, same: expA.basisRevision === expB.basisRevision },
    { label: '规则与模式', a: `${runA.config.mode} · ${ruleDescriptor(runA)}`, b: `${runB.config.mode} · ${ruleDescriptor(runB)}`, same: sameRuleSpec },
    { label: '引擎与种子', a: `v${runA.engineVersion} · 种子 ${runA.config.seed}`, b: `v${runB.engineVersion} · 种子 ${runB.config.seed}`, same: runA.engineVersion === runB.engineVersion && runA.config.seed === runB.config.seed },
    { label: '起点与步长', a: `刻度 ${expA.startTick} · 步长 ${expA.stepTicks}`, b: `刻度 ${expB.startTick} · 步长 ${expB.stepTicks}`, same: expA.startTick === expB.startTick && expA.stepTicks === expB.stepTicks },
    { label: '实际执行', a: `${modelA.lastStep} / ${runA.config.steps} 步（${endReasonLabel(modelA.endReason)}）`, b: `${modelB.lastStep} / ${runB.config.steps} 步（${endReasonLabel(modelB.endReason)}）`, same: modelA.lastStep === modelB.lastStep && modelA.endReason === modelB.endReason },
    { label: '初始绑定', a: bindingSummary(expA), b: bindingSummary(expB), same: bindingSummary(expA) === bindingSummary(expB) },
  ]

  return {
    ok: true,
    model: {
      axisMode: canOverlay ? 'overlay' : 'side-by-side',
      axisMismatchReason,
      modelA,
      modelB,
      expA,
      expB,
      runA,
      runB,
      ticks,
      variables,
      comparableNumericKeys,
      firstDivergence,
      endTickA: modelA.endTick,
      endTickB: modelB.endTick,
      metaRows,
    },
  }
}

export function scalarAtTick(
  model: PlaybackModel,
  step: number | null,
  key: string,
): SimulationScalar | undefined {
  if (step === null) return undefined
  return model.frames[step]?.values[key]
}
