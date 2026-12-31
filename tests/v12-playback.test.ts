import { describe, expect, it } from 'vitest'
import { databaseGenerationHeader as sharedGenHeader } from '../src/shared/backups'
import { projectWriteHeader as sharedWriteHeader } from '../src/shared/projects'
import { databaseGenerationHeader, projectWriteHeader } from '../src/client/constants'
import { execute } from '../src/server/v04/engine'
import type { ExecutionConfig, Program, SimulationScalar } from '../src/shared/simulation'
import { classifyChunkLoadError, extractSameOriginChunkUrl } from '../src/client/lazy-view'
import {
  clusterStepPins,
  findAdjacentPinStep,
  formatSignedDelta,
  groupStepVariables,
  validateAndBuildPlayback,
} from '../src/client/v04/playback'
import type { ExperimentBinding, ExperimentDetail, RunDetail } from '../src/client/v04/types'

function makeBindings(entries: { key: string; value: SimulationScalar; unit?: string; kind?: 'fact' | 'parameter' }[]): ExperimentBinding[] {
  return entries.map((e, i) => ({
    id: `b-${i + 1}`,
    kind: e.kind ?? 'parameter',
    key: e.key,
    unit: e.unit ?? '',
    value: e.value,
    entityId: e.kind === 'fact' ? `ent-${i + 1}` : null,
    fieldId: e.kind === 'fact' ? `fld-${i + 1}` : null,
    baseFactId: e.kind === 'fact' ? `fact-${i + 1}` : null,
  }))
}

function runRealEngine(opts: {
  startTick?: number
  stepTicks?: number
  bindings: ExperimentBinding[]
  config: ExecutionConfig
  program: Program
  state?: RunDetail['state']
  receipt?: RunDetail['receipt']
  archivedAt?: string | null
}): { experiment: ExperimentDetail; run: RunDetail } {
  const startTick = opts.startTick ?? 0
  const stepTicks = opts.stepTicks ?? 1
  const { trace, fingerprint } = execute(
    startTick,
    stepTicks,
    opts.bindings.map(b => ({ key: b.key, value: b.value })),
    opts.config,
    opts.program,
  )
  const experiment: ExperimentDetail = {
    id: 'exp-1',
    title: '测试实验',
    note: '',
    branchId: 'br-main',
    basisRevision: 1,
    startTick,
    stepTicks,
    createdAt: '2026-12-31T00:00:00.000Z',
    version: 1,
    archivedAt: opts.archivedAt ?? null,
    bindings: opts.bindings,
  }
  const state = opts.state ?? 'pending'
  const receipt = opts.receipt !== undefined
    ? opts.receipt
    : (state === 'accepted' ? { revision: 4, factIds: [], preservedPrefixFactIds: [], eventIds: [] } : null)
  const run: RunDetail = {
    id: 'run-1',
    experimentId: experiment.id,
    state,
    engineVersion: 1,
    fingerprint,
    createdAt: '2026-12-31T00:00:01.000Z',
    reviewedAt: state === 'pending' ? null : '2026-12-31T00:00:02.000Z',
    acceptedRevision: receipt ? receipt.revision : null,
    ruleVersionId: null,
    builtinKey: null,
    config: opts.config,
    program: opts.program,
    trace,
    receipt,
  }
  return { experiment, run }
}

const boundedStockProgram: Program = {
  rules: [{
    name: '每步消耗',
    set: {
      key: 'stock',
      value: { op: 'max', left: 0, right: { op: 'sub', left: { variable: 'stock' }, right: { variable: 'use' } } },
    },
  }],
  stopWhen: { op: 'lte', left: { variable: 'stock' }, right: 0 },
}

describe('V1.2 (12.1) sandbox playback engine and integrity validation', () => {
  it('reconstructs bounded-stock (11 -> 0 in 4/10 steps), scrubs backwards consistently, and merges step 4 pins', () => {
    const bindings = makeBindings([
      { key: 'stock', value: 11, unit: '袋' },
      { key: 'use', value: 3, unit: '袋' },
    ])
    const { experiment, run } = runRealEngine({
      startTick: 100,
      stepTicks: 5,
      bindings,
      config: { mode: 'rules', steps: 10, seed: 0, manual: [], events: [] },
      program: boundedStockProgram,
    })

    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const { model } = res
    expect(model.lastStep).toBe(4)
    expect(model.requestedSteps).toBe(10)
    expect(model.frames.map(f => f.values.stock)).toEqual([11, 8, 5, 2, 0])
    expect(model.frames.map(f => f.tick)).toEqual([100, 105, 110, 115, 120])

    // Scrubbing backwards 10 times produces identical state
    for (let i = 0; i < 10; i++) {
      expect(groupStepVariables(model, 4).changed[0]?.after).toBe(0)
      expect(groupStepVariables(model, 2).changed[0]?.after).toBe(5)
      expect(groupStepVariables(model, 2).changed[0]?.deltaText).toBe('\u22123')
    }

    // Step 4 merges zero + min + early-stop into one pin, and use (constant) never creates extremum pins
    expect(model.pins).toHaveLength(1)
    expect(model.pins[0]?.step).toBe(4)
    expect(model.pins[0]?.primaryKind).toBe('early-stop')
    const kinds = model.pins[0]!.reasons.map(r => r.kind)
    expect(kinds).toContain('early-stop')
    expect(kinds).toContain('zero')
    expect(kinds).toContain('min')
  })

  it('reconstructs sparse empty steps (startTick 37, stepTicks 5, step 2 edit, step 3 event-only, step 4 empty)', () => {
    const bindings = makeBindings([{ key: 'value', value: 5 }])
    const { experiment, run } = runRealEngine({
      startTick: 37,
      stepTicks: 5,
      bindings,
      config: {
        mode: 'manual',
        steps: 4,
        seed: 0,
        manual: [{ step: 2, key: 'value', value: 11 }],
        events: [{ step: 3, title: '港口封锁', description: '海运暂停' }],
      },
      program: { rules: [] },
    })

    expect(run.trace.timeline.map(t => t.step)).toEqual([2, 3])
    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const { model } = res
    expect(model.frames.map(f => f.tick)).toEqual([37, 42, 47, 52, 57])
    expect(model.frames.map(f => f.values.value)).toEqual([5, 5, 11, 11, 11])
    expect(model.frames[1]!.hasRecordedRow).toBe(false)
    expect(model.frames[3]!.changes).toHaveLength(0)
    expect(model.frames[3]!.events[0]?.title).toBe('港口封锁')
    expect(model.frames[4]!.hasRecordedRow).toBe(false)
    expect(model.pins.map(p => p.step)).toEqual([2, 3])
  })

  it('handles 24 variables where only the 24th changes, auto-selecting v24 for chart and pinning it first', () => {
    const bindings = makeBindings(
      Array.from({ length: 24 }, (_, idx) => ({
        key: `v${String(idx + 1).padStart(2, '0')}`,
        value: idx + 1,
        unit: '点',
      })),
    )
    const { experiment, run } = runRealEngine({
      bindings,
      config: {
        mode: 'manual',
        steps: 3,
        seed: 0,
        manual: [{ step: 2, key: 'v24', value: 40 }],
        events: [],
      },
      program: { rules: [] },
    })

    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.model.numericKeys).toHaveLength(24)
    expect(res.model.defaultChartKeys[0]).toBe('v24')
    expect(res.model.defaultChartKeys).toHaveLength(5)

    const g0 = groupStepVariables(res.model, 0)
    expect(g0.isInitialStep).toBe(true)
    expect(g0.unchanged).toHaveLength(24)
    expect(g0.unchanged[23]?.key).toBe('v24')

    const g2 = groupStepVariables(res.model, 2)
    expect(g2.changed.map(r => r.key)).toEqual(['v24'])
    expect(g2.changed[0]?.deltaText).toBe('+16')
    expect(g2.unchanged).toHaveLength(23)
    expect(g2.unchanged[0]?.key).toBe('v01')
    expect(g2.unchanged[22]?.key).toBe('v23')
  })

  it('pins manual override even when cancelled out by a same-step rule, without fabricating intermediate values', () => {
    const bindings = makeBindings([{ key: 'stock', value: 10 }])
    const { experiment, run } = runRealEngine({
      bindings,
      config: {
        mode: 'mixed',
        steps: 3,
        seed: 0,
        manual: [{ step: 2, key: 'stock', value: 25 }],
        events: [],
      },
      program: {
        rules: [{ name: '重置回10', set: { key: 'stock', value: 10 } }],
      },
    })

    expect(run.trace.timeline).toHaveLength(0)
    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.model.frames[2]!.changes).toHaveLength(0)
    expect(res.model.frames[2]!.values.stock).toBe(10)
    const pin = res.model.pinByStep.get(2)
    expect(pin?.primaryKind).toBe('manual')
    expect(pin?.reasons[0]?.detail).toContain('净变化为 0')
  })

  it('merges event and zero-crossing on the same step, and ignores scheduled manual edits past early stop', () => {
    const bindings = makeBindings([
      { key: 'stock', value: 6, unit: '袋' },
      { key: 'use', value: 3, unit: '袋' },
    ])
    const { experiment, run } = runRealEngine({
      bindings,
      config: {
        mode: 'mixed',
        steps: 6,
        seed: 0,
        manual: [{ step: 5, key: 'stock', value: 99 }],
        events: [{ step: 2, title: '最后存粮耗尽', description: '' }],
      },
      program: boundedStockProgram,
    })

    expect(run.trace.executionSteps).toBe(2)
    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    // Step 5 manual edit never executed -> must not appear in pins
    expect(res.model.pins.map(p => p.step)).toEqual([2])
    const kinds = res.model.pins[0]!.reasons.map(r => r.kind)
    expect(kinds).toEqual(expect.arrayContaining(['early-stop', 'event', 'zero', 'min']))
  })

  it('marks condition-stop (not early-stop) when stopWhen triggers on the final requested step', () => {
    const bindings = makeBindings([
      { key: 'stock', value: 6 },
      { key: 'use', value: 3 },
    ])
    const { experiment, run } = runRealEngine({
      bindings,
      config: { mode: 'rules', steps: 2, seed: 0, manual: [], events: [] },
      program: boundedStockProgram,
    })

    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.model.pins[0]?.primaryKind).toBe('condition-stop')
    expect(res.model.pins[0]?.reasons.some(r => r.kind === 'early-stop')).toBe(false)
  })

  it('pins only first step of plateau peaks/troughs and skips extrema for constant variables', () => {
    const bindings = makeBindings([
      { key: 'pop', value: 2 },
      { key: 'flat', value: 7 },
    ])
    const { experiment, run } = runRealEngine({
      bindings,
      config: {
        mode: 'manual',
        steps: 8,
        seed: 0,
        manual: [
          { step: 1, key: 'pop', value: 6 },
          { step: 2, key: 'pop', value: 10 },
          // step 3 & 4 stay at 10 (plateau peak)
          { step: 5, key: 'pop', value: 1 },
          // step 6 stays at 1 (plateau trough)
          { step: 7, key: 'pop', value: 5 },
          { step: 8, key: 'pop', value: 4 },
        ],
        events: [],
      },
      program: { rules: [] },
    })

    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const extremumPins = res.model.pins.flatMap(p =>
      p.reasons.filter(r => ['peak', 'trough', 'max', 'min'].includes(r.kind)).map(r => ({ step: p.step, kind: r.kind, key: r.key })),
    )
    // Plateau peak (steps 2..4) -> only step 2; plateau trough (steps 5..6) -> only step 5; local peak at step 7; flat -> none
    expect(extremumPins).toEqual([
      { step: 2, kind: 'max', key: 'pop' },
      { step: 5, kind: 'min', key: 'pop' },
      { step: 7, kind: 'peak', key: 'pop' },
    ])
  })

  it('supports negative ticks, text/boolean-only runs, event-only runs, all 3 run states, and archived experiments', () => {
    const textBindings = makeBindings([
      { key: 'status', value: '平静' },
      { key: 'alert', value: false },
    ])
    const rText = runRealEngine({
      startTick: -500,
      stepTicks: 15,
      bindings: textBindings,
      config: {
        mode: 'manual',
        steps: 3,
        seed: 0,
        manual: [
          { step: 1, key: 'status', value: '戒备' },
          { step: 2, key: 'alert', value: true },
        ],
        events: [],
      },
      program: { rules: [] },
      state: 'discarded',
      archivedAt: '2026-12-31T00:05:00.000Z',
    })
    const builtText = validateAndBuildPlayback(rText.experiment, rText.run)
    expect(builtText.ok).toBe(true)
    if (builtText.ok) {
      expect(builtText.model.frames.map(f => f.tick)).toEqual([-500, -485, -470, -455])
      expect(builtText.model.numericKeys).toEqual([])
      expect(groupStepVariables(builtText.model, 1).changed[0]?.deltaText).toBeUndefined()
    }

    const rAccepted = runRealEngine({
      bindings: [],
      config: { mode: 'manual', steps: 2, seed: 0, manual: [], events: [{ step: 2, title: '庆典', description: '' }] },
      program: { rules: [] },
      state: 'accepted',
      archivedAt: '2026-12-31T00:05:00.000Z',
    })
    const builtAccepted = validateAndBuildPlayback(rAccepted.experiment, rAccepted.run)
    expect(builtAccepted.ok).toBe(true)
    if (builtAccepted.ok) {
      expect(builtAccepted.model.frames[2]?.events[0]?.title).toBe('庆典')
    }
  })

  it('rejects corrupted or inconsistent run data cleanly (fail-closed)', () => {
    const bindings = makeBindings([{ key: 'x', value: 10 }])
    const base = runRealEngine({
      startTick: 0,
      stepTicks: 2,
      bindings,
      config: { mode: 'manual', steps: 3, seed: 0, manual: [{ step: 2, key: 'x', value: 15 }], events: [] },
      program: { rules: [] },
    })

    // 1. State vs receipt contradictions
    const acceptedNoReceipt = validateAndBuildPlayback(base.experiment, { ...base.run, state: 'accepted', receipt: null })
    expect(acceptedNoReceipt.ok).toBe(false)
    if (!acceptedNoReceipt.ok) expect(acceptedNoReceipt.code).toBe('STATE_RECEIPT_MISMATCH')

    const pendingWithReceipt = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      state: 'pending',
      receipt: { revision: 2, factIds: [], preservedPrefixFactIds: [], eventIds: [] },
    })
    expect(pendingWithReceipt.ok).toBe(false)

    // 2. Wrong experimentId
    const wrongExp = validateAndBuildPlayback(base.experiment, { ...base.run, experimentId: 'exp-other' })
    expect(wrongExp.ok).toBe(false)
    if (!wrongExp.ok) expect(wrongExp.code).toBe('EXPERIMENT_MISMATCH')

    // 3. Completed with fewer steps than requested
    const badCompleted = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      trace: { ...base.run.trace, executionSteps: 2, endTick: 4, endReason: 'completed' },
    })
    expect(badCompleted.ok).toBe(false)
    if (!badCompleted.ok) expect(badCompleted.code).toBe('END_REASON_MISMATCH')

    // 4. Out-of-order / wrong tick / broken before continuity / wrong final
    const wrongTick = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      trace: {
        ...base.run.trace,
        timeline: [{ ...base.run.trace.timeline[0]!, tick: 999 }],
      },
    })
    expect(wrongTick.ok).toBe(false)
    if (!wrongTick.ok) expect(wrongTick.code).toBe('TIMELINE_TICK_MISMATCH')

    const brokenBefore = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      trace: {
        ...base.run.trace,
        timeline: [{ step: 2, tick: 4, changes: [{ key: 'x', before: 99, after: 15 }], events: [] }],
      },
    })
    expect(brokenBefore.ok).toBe(false)
    if (!brokenBefore.ok) expect(brokenBefore.code).toBe('VALUE_CONTINUITY_MISMATCH')

    const wrongFinal = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      trace: { ...base.run.trace, final: [{ key: 'x', value: 999 }] },
    })
    expect(wrongFinal.ok).toBe(false)
    if (!wrongFinal.ok) expect(wrongFinal.code).toBe('FINAL_STATE_MISMATCH')

    // 5. No-op change row (before === after) & acceptedRevision mismatch & malformed arrays
    const noopChange = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      trace: {
        ...base.run.trace,
        timeline: [{ step: 2, tick: 4, changes: [{ key: 'x', before: 10, after: 10 }], events: [] }],
        final: [{ key: 'x', value: 10 }],
      },
    })
    expect(noopChange.ok).toBe(false)
    if (!noopChange.ok) expect(noopChange.code).toBe('VALUE_CONTINUITY_MISMATCH')

    const revMismatch = validateAndBuildPlayback(base.experiment, {
      ...base.run,
      state: 'accepted',
      acceptedRevision: 9,
      receipt: { revision: 4, factIds: [], preservedPrefixFactIds: [], eventIds: [] },
    })
    expect(revMismatch.ok).toBe(false)
    if (!revMismatch.ok) expect(revMismatch.code).toBe('STATE_RECEIPT_MISMATCH')

    const malformed = validateAndBuildPlayback(
      { ...base.experiment, bindings: null as unknown as ExperimentBinding[] },
      base.run,
    )
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) expect(malformed.code).toBe('INCOMPLETE_DATA')
  })

  it('clusters dense pins on narrow tracks and supports adjacent pin stepping + delta formatting + chunk error classification', () => {
    const bindings = makeBindings([{ key: 'x', value: 1 }])
    const { experiment, run } = runRealEngine({
      bindings,
      config: {
        mode: 'manual',
        steps: 20,
        seed: 0,
        manual: [
          { step: 1, key: 'x', value: 5 },
          { step: 2, key: 'x', value: 2 },
          { step: 18, key: 'x', value: 9 },
        ],
        events: [],
      },
      program: { rules: [] },
    })
    const res = validateAndBuildPlayback(experiment, run)
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const narrowClusters = clusterStepPins(res.model.pins, 20, 180, 22)
    expect(narrowClusters.length).toBe(2)
    expect(narrowClusters[0]!.pins.map(p => p.step)).toEqual([1, 2])
    expect(narrowClusters[1]!.pins.map(p => p.step)).toEqual([18])

    expect(findAdjacentPinStep(res.model.pins, 0, 'next')).toBe(1)
    expect(findAdjacentPinStep(res.model.pins, 1, 'next')).toBe(2)
    expect(findAdjacentPinStep(res.model.pins, 2, 'next')).toBe(18)
    expect(findAdjacentPinStep(res.model.pins, 18, 'next')).toBeNull()
    expect(findAdjacentPinStep(res.model.pins, 18, 'prev')).toBe(2)
    expect(findAdjacentPinStep(res.model.pins, 1, 'prev')).toBeNull()

    expect(formatSignedDelta(0.3 - 0.1)).toBe('+0.2')
    expect(formatSignedDelta(-3)).toBe('\u22123')

    expect(classifyChunkLoadError(new Error('Failed to fetch dynamically imported module')).isChunkError).toBe(true)
    expect(classifyChunkLoadError(new Error('boom'), true).title).toContain('服务已更新')
    expect(
      extractSameOriginChunkUrl(
        new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:4310/assets/maps-abc123.js'),
        'http://127.0.0.1:4310',
      ),
    ).toBe('http://127.0.0.1:4310/assets/maps-abc123.js')
    expect(
      extractSameOriginChunkUrl(
        new TypeError('Failed to fetch: https://evil.example/assets/maps-abc123.js'),
        'http://127.0.0.1:4310',
      ),
    ).toBeNull()
    expect(projectWriteHeader).toBe(sharedWriteHeader)
    expect(databaseGenerationHeader).toBe(sharedGenHeader)
  })
})
