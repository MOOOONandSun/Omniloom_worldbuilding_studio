import { describe, expect, it } from 'vitest'
import { execute } from '../src/server/v04/engine'
import { templates } from '../src/server/v04/store'
import type { GraphEdge, TimelineEvent } from '../src/shared/history'
import type { WorldCalendar } from '../src/shared/projects'
import type { RelationType } from '../src/shared/time'
import {
  buildWizardPayloads, createWizardDraft, dualCityMigrationProgram, isWizardPresetAvailable,
} from '../src/client/v04/wizard'
import { buildComparisonModel, scalarAtTick } from '../src/client/v04/compare'
import type { ExperimentDetail, RunDetail } from '../src/client/v04/types'
import {
  classifyStorageUsageError, formatStorageFileCell, validateStorageUsagePayload,
} from '../src/client/recovery/storage-usage'
import { RequestError } from '../src/client/api'
import {
  buildDensityBuckets, classifyChronicleEvents, findNearestGroupIndex, formatChronicleGap,
} from '../src/client/history/chronicle'
import { diffGraphSlices } from '../src/client/history/era-slice'
import {
  buildEventParticipantArcs, buildMarkerPatchPayload, computeContentRect,
  DEFAULT_MAP_VIEWPORT, normalizedMapCoordToScreen, screenToNormalizedMapCoord, zoomAroundPoint,
} from '../src/client/v03/map-geometry'
import type { MapMarker } from '../src/client/v03/types'
import {
  getFeedbackPreferences, playCue, resetCueDeduplication, setFeedbackPreferences,
} from '../src/client/feedback'

function makeExpAndRun(
  id: string,
  title: string,
  startTick: number,
  stepTicks: number,
  bindings: { key: string; unit: string; value: number | string | boolean }[],
  steps: number,
  builtinKey: 'fixed-growth' | 'bounded-stock' | 'variable-yield',
  seed = 0,
): { exp: ExperimentDetail; run: RunDetail } {
  const tpl = templates().find(b => b.key === builtinKey)!
  const initial = bindings.map(b => ({ key: b.key, value: b.value }))
  const config = { mode: 'rules' as const, steps, seed, manual: [], events: [] }
  const out = execute(startTick, stepTicks, initial, config, tpl.program)
  const exp: ExperimentDetail = {
    id,
    title,
    note: '',
    branchId: 'br-main',
    basisRevision: 1,
    startTick,
    stepTicks,
    createdAt: '2026-01-01T00:00:00Z',
    version: 1,
    archivedAt: null,
    bindings: bindings.map((b, i) => ({
      id: `${id}-b${i}`,
      kind: 'parameter',
      key: b.key,
      unit: b.unit,
      value: b.value,
      entityId: null,
      fieldId: null,
      baseFactId: null,
    })),
  }
  const run: RunDetail = {
    id: `${id}-run-${steps}-${seed}`,
    experimentId: id,
    state: 'pending',
    ruleVersionId: null,
    builtinKey,
    engineVersion: 1,
    fingerprint: out.fingerprint,
    acceptedRevision: null,
    createdAt: '2026-01-01T00:00:01Z',
    reviewedAt: null,
    config,
    program: tpl.program,
    trace: out.trace,
    receipt: null,
  }
  return { exp, run }
}

const singleYearCalendar: WorldCalendar = {
  id: 'cal-single',
  name: '纪年单级历',
  isDefault: true,
  baseTickScale: 1,
  hasYearZero: false,
  leapRule: 'none',
  beforeEraPrefix: '前',
  levels: [{ name: '年', base: 1 }],
  eras: [{ id: 'e1', calendarId: 'cal-single', name: '创世', anchorTick: 0, epochTick: 0, anchorEventId: null }],
}

const regular360Calendar: WorldCalendar = {
  id: 'cal-360',
  name: '规则历',
  isDefault: false,
  baseTickScale: 1,
  hasYearZero: false,
  leapRule: 'none',
  beforeEraPrefix: '前',
  levels: [
    { name: '年', base: 12 },
    { name: '月', base: 30 },
    { name: '日', base: 1 },
  ],
  eras: [{ id: 'e1', calendarId: 'cal-360', name: '纪元', anchorTick: 0, epochTick: 0, anchorEventId: null }],
}

const standard365Calendar: WorldCalendar = {
  id: 'cal-365',
  name: '标准历',
  isDefault: false,
  baseTickScale: 1,
  hasYearZero: false,
  leapRule: 'none',
  beforeEraPrefix: '前',
  levels: [
    { name: '年', base: 12 },
    { name: '月', base: 30, lengths: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] },
    { name: '日', base: 24 },
    { name: '时', base: 60 },
    { name: '分', base: 60 },
    { name: '秒', base: 1 },
  ],
  eras: [{ id: 'e1', calendarId: 'cal-365', name: '纪元', anchorTick: 0, epochTick: 0, anchorEventId: null }],
}

describe('17.1 One-sentence wizard & 30s presets against real simulation engine', () => {
  it('runs granary preset via bounded-stock and exhausts on step 4 with parameter-only isolation', () => {
    const draft = createWizardDraft('granary')
    const built = buildWizardPayloads(draft, { branchId: 'br-1', startTick: 0, stepTicks: 1 })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const { experimentPayload, runPayload } = built.payloads
    expect(experimentPayload.bindings.every(b => b.kind === 'parameter')).toBe(true)
    expect(runPayload.manual).toEqual([])
    expect(runPayload.events).toEqual([])
    expect(runPayload.template).toEqual({ kind: 'builtin', key: 'bounded-stock' })

    const tpl = templates().find(b => b.key === 'bounded-stock')!
    const res = execute(
      experimentPayload.startTick,
      experimentPayload.stepTicks,
      experimentPayload.bindings.map(b => ({ key: b.key, value: b.value })),
      { mode: 'rules', steps: runPayload.steps, seed: runPayload.seed, manual: [], events: [] },
      tpl.program,
    )
    expect(res.trace.executionSteps).toBe(4)
    expect(res.trace.endReason).toBe('condition')
    expect(res.trace.final.find(v => v.key === 'stock')?.value).toBe(0)
  })

  it('guards caravan preset against negative inventory and runs safe steps accurately', () => {
    const safeDraft = createWizardDraft('caravan')
    const safeBuilt = buildWizardPayloads(safeDraft, { branchId: 'br-1', startTick: 0, stepTicks: 1 })
    expect(safeBuilt.ok).toBe(true)
    if (safeBuilt.ok) {
      const tpl = templates().find(b => b.key === 'fixed-growth')!
      const res = execute(
        0, 1,
        safeBuilt.payloads.experimentPayload.bindings.map(b => ({ key: b.key, value: b.value })),
        { mode: 'rules', steps: safeBuilt.payloads.runPayload.steps, seed: 0, manual: [], events: [] },
        tpl.program,
      )
      expect(res.trace.final.find(v => v.key === 'value')?.value).toBe(30)
    }

    const unsafeDraft = { ...safeDraft, values: { ...safeDraft.values, steps: '25' } }
    const unsafeBuilt = buildWizardPayloads(unsafeDraft, { branchId: 'br-1', startTick: 0, stepTicks: 1 })
    expect(unsafeBuilt.ok).toBe(false)
    if (!unsafeBuilt.ok) expect(unsafeBuilt.error).toContain('最多行进 20 站')
  })

  it('runs dual-city migration with restricted inline program and conserves total population', () => {
    const draft = createWizardDraft('migration')
    const built = buildWizardPayloads(draft, { branchId: 'br-1', startTick: 0, stepTicks: 1 })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.payloads.runPayload.template).toBeUndefined()
    expect(built.payloads.runPayload.program).toEqual(dualCityMigrationProgram)

    const res = execute(
      0, 1,
      built.payloads.experimentPayload.bindings.map(b => ({ key: b.key, value: b.value })),
      { mode: 'rules', steps: 3, seed: 0, manual: [], events: [] },
      built.payloads.runPayload.program!,
    )
    expect(res.trace.final.find(v => v.key === 'a')?.value).toBe(65)
    expect(res.trace.final.find(v => v.key === 'b')?.value).toBe(35)

    // Clamps cleanly when city A runs low
    const lowDraft = { ...draft, values: { a: '3', b: '20', rate: '5', steps: '2' } }
    const lowBuilt = buildWizardPayloads(lowDraft, { branchId: 'br-1', startTick: 0, stepTicks: 1 })
    expect(lowBuilt.ok).toBe(true)
    if (lowBuilt.ok) {
      const lowRes = execute(
        0, 1,
        lowBuilt.payloads.experimentPayload.bindings.map(b => ({ key: b.key, value: b.value })),
        { mode: 'rules', steps: 2, seed: 0, manual: [], events: [] },
        lowBuilt.payloads.runPayload.program!,
      )
      expect(lowRes.trace.final.find(v => v.key === 'a')?.value).toBe(0)
      expect(lowRes.trace.final.find(v => v.key === 'b')?.value).toBe(23)
    }

    // Must reject fractional populations or transfer rates
    expect(buildWizardPayloads({ ...draft, values: { ...draft.values, a: '80.5' } }, { branchId: 'br-1', startTick: 0, stepTicks: 1 }).ok).toBe(false)
    expect(buildWizardPayloads({ ...draft, values: { ...draft.values, rate: '5.2' } }, { branchId: 'br-1', startTick: 0, stepTicks: 1 }).ok).toBe(false)
  })

  it('rejects inverted or over-wide variable-yield bounds and checks builtin template availability', () => {
    const draft = createWizardDraft('tpl-variable-yield')
    const bad = buildWizardPayloads(
      { ...draft, values: { ...draft.values, low: '20', high: '10' } },
      { branchId: 'br-1', startTick: 0, stepTicks: 1 },
    )
    expect(bad.ok).toBe(false)

    const tooWide = buildWizardPayloads(
      { ...draft, values: { ...draft.values, low: '0', high: String(0x100000000) } },
      { branchId: 'br-1', startTick: 0, stepTicks: 1 },
    )
    expect(tooWide.ok).toBe(false)

    const allBuiltins = templates()
    expect(isWizardPresetAvailable('granary', allBuiltins)).toBe(true)
    expect(isWizardPresetAvailable('caravan', allBuiltins)).toBe(true)
    expect(isWizardPresetAvailable('migration', [])).toBe(true)
    expect(isWizardPresetAvailable('granary', [{ key: 'bounded-stock', variables: ['stock'] }])).toBe(false)
    expect(isWizardPresetAvailable('tpl-variable-yield', [{ key: 'fixed-growth', variables: ['value', 'delta'] }])).toBe(false)
  })
})

describe('17.3 A/B comparison alignment, divergence & early-stop non-padding', () => {
  it('overlays aligned runs, finds first divergence, and never zero-pads early-stopped side', () => {
    const a = makeExpAndRun('exp-a', '快耗方案', 0, 1, [{ key: 'stock', unit: '袋', value: 11 }, { key: 'use', unit: '袋', value: 3 }], 10, 'bounded-stock')
    const b = makeExpAndRun('exp-b', '慢耗方案', 0, 1, [{ key: 'stock', unit: '袋', value: 11 }, { key: 'use', unit: '袋', value: 2 }], 10, 'bounded-stock')
    // A ends at step 4 (tick 4), B ends at step 6 (tick 6)
    const res = buildComparisonModel(a.exp, a.run, b.exp, b.run, () => '主线')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.model.axisMode).toBe('overlay')
    expect(res.model.firstDivergence?.tick).toBe(0) // use differs at tick 0 (3 vs 2)
    const tick5 = res.model.ticks.find(t => t.tick === 5)!
    expect(tick5.stepA).toBeNull()
    expect(tick5.stepB).toBe(5)
    expect(scalarAtTick(res.model.modelA, tick5.stepA, 'stock')).toBeUndefined()
    expect(scalarAtTick(res.model.modelB, tick5.stepB, 'stock')).toBe(1)
  })

  it('switches to side-by-side when stepTicks differ and blocks numeric diff on unit mismatch', () => {
    const a = makeExpAndRun('exp-a', 'A', 0, 1, [{ key: 'value', unit: '袋', value: 10 }, { key: 'delta', unit: '袋', value: 2 }], 4, 'fixed-growth')
    const bDiffStep = makeExpAndRun('exp-b', 'B', 0, 5, [{ key: 'value', unit: '袋', value: 10 }, { key: 'delta', unit: '袋', value: 2 }], 4, 'fixed-growth')
    const resStep = buildComparisonModel(a.exp, a.run, bDiffStep.exp, bDiffStep.run, () => '主线')
    expect(resStep.ok).toBe(true)
    if (resStep.ok) {
      expect(resStep.model.axisMode).toBe('side-by-side')
      expect(resStep.model.axisMismatchReason).toContain('时间步长不同')
    }

    const bDiffUnit = makeExpAndRun('exp-c', 'C', 0, 1, [{ key: 'value', unit: '箱', value: 10 }, { key: 'delta', unit: '箱', value: 2 }], 4, 'fixed-growth')
    const resUnit = buildComparisonModel(a.exp, a.run, bDiffUnit.exp, bDiffUnit.run, () => '主线')
    expect(resUnit.ok).toBe(true)
    if (resUnit.ok) {
      expect(resUnit.model.comparableNumericKeys).toEqual([])
      expect(resUnit.model.variables.find(v => v.key === 'value')?.unitMismatch).toBe(true)
    }

    // Cross-experiment variables with both units empty must not be treated as comparable
    const xEmpty = makeExpAndRun('exp-x', 'X', 0, 1, [{ key: 'value', unit: '', value: 10 }, { key: 'delta', unit: '', value: 2 }], 3, 'fixed-growth')
    const yEmpty = makeExpAndRun('exp-y', 'Y', 0, 1, [{ key: 'value', unit: '', value: 12 }, { key: 'delta', unit: '', value: 2 }], 3, 'fixed-growth')
    const resEmpty = buildComparisonModel(xEmpty.exp, xEmpty.run, yEmpty.exp, yEmpty.run, () => '主线')
    expect(resEmpty.ok).toBe(true)
    if (resEmpty.ok) {
      expect(resEmpty.model.comparableNumericKeys).toEqual([])
      expect(resEmpty.model.variables.find(v => v.key === 'value')?.unitUnverified).toBe(true)
    }
  })

  it('matches V1.2 handoff granary rules vs sparse manual run (tick 37, step 5 -> diverge at 42, end A at 57, missing at 62/67)', () => {
    const a = makeExpAndRun('exp-g', '粮仓消耗', 37, 5, [{ key: 'stock', unit: '袋', value: 11 }, { key: 'use', unit: '袋', value: 3 }], 10, 'bounded-stock')
    const manualConfig = { mode: 'manual' as const, steps: 6, seed: 0, manual: [{ step: 2, key: 'stock', value: 6 }], events: [] }
    const manualOut = execute(37, 5, [{ key: 'stock', value: 11 }, { key: 'use', value: 3 }], manualConfig, { rules: [] })
    const runB: RunDetail = {
      id: 'exp-g-run-manual',
      experimentId: 'exp-g',
      state: 'pending',
      ruleVersionId: null,
      builtinKey: null,
      engineVersion: 1,
      fingerprint: manualOut.fingerprint,
      acceptedRevision: null,
      createdAt: '2026-01-01T00:00:02Z',
      reviewedAt: null,
      config: manualConfig,
      program: { rules: [] },
      trace: manualOut.trace,
      receipt: null,
    }
    const res = buildComparisonModel(a.exp, a.run, a.exp, runB, () => '主线')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.model.firstDivergence?.tick).toBe(42)
    expect(res.model.endTickA).toBe(57)
    expect(res.model.endTickB).toBe(67)
    const t62 = res.model.ticks.find(t => t.tick === 62)!
    const t67 = res.model.ticks.find(t => t.tick === 67)!
    expect(t62.stepA).toBeNull()
    expect(t67.stepA).toBeNull()
    expect(scalarAtTick(res.model.modelB, t62.stepB, 'stock')).toBe(6)
    expect(scalarAtTick(res.model.modelB, t67.stepB, 'stock')).toBe(6)
  })
})

describe('12.2 Chronicle classification, custom calendar gaps & density zoom', () => {
  it('dedupes events, separates range and unknown, and groups same-tick events', () => {
    const makeEv = (id: string, startTick: number, timing: TimelineEvent['timing']): TimelineEvent => ({
      id,
      title: `事件-${id}`,
      startTick,
      endTick: null,
      startPrecision: 0,
      endPrecision: null,
      canonStatus: 'canon',
      archivedAt: null,
      timing,
      hasAppliedEffects: false,
    })
    const events: TimelineEvent[] = [
      makeEv('e2', 10_000, { kind: 'exact' }),
      makeEv('e1', 0, { kind: 'exact' }),
      makeEv('e1', 0, { kind: 'exact' }), // duplicate ID
      makeEv('e1b', 0, { kind: 'exact' }), // same tick as e1
      makeEv('er', 50, { kind: 'range', earliestTick: 40, earliestPrecision: 0, latestTick: 80, latestPrecision: 0 }),
      makeEv('eu', 0, { kind: 'unknown' }),
    ]
    const cls = classifyChronicleEvents(events)
    expect(cls.exact.length).toBe(3)
    expect(cls.groups.map(g => [g.tick, g.events.length])).toEqual([[0, 2], [10_000, 1]])
    expect(cls.range.map(e => e.id)).toEqual(['er'])
    expect(cls.unknown.map(e => e.id)).toEqual(['eu'])

    const buckets = buildDensityBuckets(cls.groups, 0, 10_000, 20)
    // Unknown event MUST NOT enter first bucket: tick 0 has only 2 exact events, tick 10_000 is in last bucket
    expect(buckets[0]!.count).toBe(2)
    expect(buckets[19]!.count).toBe(1)
    expect(buckets.reduce((s, b) => s + b.count, 0)).toBe(3)
    expect(findNearestGroupIndex(cls.groups, 9200)).toBe(1)

    // Verify bucket [startTick, endTick] strictly contains every event counted inside that bucket (e.g. tick 96 in 0..100 / 24 buckets)
    const dense96 = classifyChronicleEvents([makeEv('a', 0, { kind: 'exact' }), makeEv('b', 96, { kind: 'exact' }), makeEv('c', 100, { kind: 'exact' })])
    const b24 = buildDensityBuckets(dense96.groups, 0, 100, 24)
    const b96 = b24.find(b => b.eventIds.includes('b'))!
    expect(b96).toBeTruthy()
    expect(96).toBeGreaterThanOrEqual(b96.startTick)
    expect(96).toBeLessThanOrEqual(b96.endTick)
  })

  it('formats gaps strictly from author calendar without hardcoding Gregorian 365 days', () => {
    expect(formatChronicleGap(singleYearCalendar, 5, 5).text).toBe('同时')
    expect(formatChronicleGap(singleYearCalendar, 10, 422).text).toBe('间隔 412 年')
    expect(formatChronicleGap(regular360Calendar, 0, 360 + 60).text).toBe('间隔 1 年 2 月')
    // Standard 365-day calendar has variable months; 30 days MUST be reported as 30 日, never 1 月
    const dayTicks = 24 * 60 * 60
    expect(formatChronicleGap(standard365Calendar, 0, 30 * dayTicks).text).toBe('间隔 30 日')
    expect(formatChronicleGap(standard365Calendar, 0, 365 * dayTicks * 412).text).toBe('间隔 412 年')
  })
})

describe('12.3 Era-slice graph diff', () => {
  it('detects added/ended relations, marks inactive nodes without guessing death, and stabilizes node order', () => {
    const types = new Map<string, RelationType>([
      ['t-ally', { id: 't-ally', name: '同盟', inverseLabel: null, symmetric: true }],
      ['t-mentor', { id: 't-mentor', name: '师徒', inverseLabel: '弟子', symmetric: false }],
    ])
    const mk = (id: string, sourceId: string, targetId: string, typeId: string, pending = false): GraphEdge => ({
      id, kind: 'relation', sourceId, targetId, typeId, pending,
      from: { kind: 'known', tick: 0, precision: 0 }, to: { kind: 'unbounded' },
      canonStatus: 'canon', source: '测试',
    })
    const prev = [
      mk('r1', 'a', 'b', 't-ally'),
      mk('r2', 'a', 'c', 't-mentor'),
    ]
    const curr = [
      mk('r1-rev', 'b', 'a', 't-ally'), // same symmetric relation reversed -> unchanged!
      mk('r3', 'a', 'd', 't-mentor'), // newly added
      mk('rp', 'a', 'e', 't-mentor', true), // pending edge -> not misclassified
    ]
    const diff = diffGraphSlices(prev, curr, types)
    expect(diff.unchangedCount).toBe(1)
    expect(diff.addedCount).toBe(1)
    expect(diff.endedCount).toBe(1)
    expect([...diff.inactiveNodes]).toEqual(['c'])
    expect(diff.stableIds).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})

describe('12.3 & 12.3a Old map inverse coordinates, zoom invariant & event arcs', () => {
  it('round-trips screen <-> normalized coordinates under letterboxing, zoom, and pan', () => {
    const frame = { left: 100, top: 50, width: 600, height: 600 }
    // Portrait map inside square viewport -> horizontal letterboxing!
    const content = computeContentRect(frame.width, frame.height, 400, 800)
    expect(content.contentW).toBe(300)
    expect(content.contentH).toBe(600)
    expect(content.offsetX).toBe(150)

    const vp = zoomAroundPoint(DEFAULT_MAP_VIEWPORT, 240, 180, 2.5)
    const panned = { ...vp, tx: vp.tx - 42, ty: vp.ty + 31 }
    const screen = normalizedMapCoordToScreen(0.375, 0.625, frame, 400, 800, panned)
    const back = screenToNormalizedMapCoord(screen.clientX, screen.clientY, frame, 400, 800, panned)
    expect(back.outOfBounds).toBe(false)
    expect(back.clampedX).toBeCloseTo(0.375, 3)
    expect(back.clampedY).toBeCloseTo(0.625, 3)

    // Pointer-centered zoom keeps pointer normalized coord invariant
    const before = screenToNormalizedMapCoord(frame.left + 280, frame.top + 220, frame, 400, 800, DEFAULT_MAP_VIEWPORT)
    const zoomed = zoomAroundPoint(DEFAULT_MAP_VIEWPORT, 280, 220, 2)
    const after = screenToNormalizedMapCoord(frame.left + 280, frame.top + 220, frame, 400, 800, zoomed)
    expect(after.clampedX).toBeCloseTo(before.clampedX, 3)
    expect(after.clampedY).toBeCloseTo(before.clampedY, 3)
  })

  it('builds full marker PATCH payload and matches event arcs strictly by entityId with disambiguation', () => {
    const mk = (id: string, label: string, entityId: string | null, x: number, y: number, version = 3): MapMarker => ({
      id, mapId: 'm1', layerId: 'l1', label, note: '旧注', entityId, x, y, fromTick: 0, toTick: 100, version, archivedAt: null,
    })
    const m1 = mk('mk1', '白银城', 'ent-a', 0.2, 0.3, 4)
    const m1Dup = mk('mk1b', '白银分馆', 'ent-a', 0.4, 0.4)
    const m2 = mk('mk2', '北港', 'ent-b', 0.7, 0.8)
    const mSameName = mk('mk3', '白银城', null, 0.9, 0.1) // unlinked marker sharing same label

    const patch = buildMarkerPatchPayload(m1, { x: 0.55, y: 0.66 })
    expect(patch).toEqual({
      label: '白银城', note: '旧注', entityId: 'ent-a', x: 0.55, y: 0.66, fromTick: 0, toTick: 100, expectedVersion: 4,
    })

    // Without disambiguation for ent-a, only 1 unambiguous participant -> 0 arcs
    const r1 = buildEventParticipantArcs(['ent-a', 'ent-b', 'ent-c'], [m1, m1Dup, m2, mSameName])
    expect(r1.arcs.length).toBe(0)
    expect(r1.ambiguous.map(a => a.entityId)).toEqual(['ent-a'])
    expect(r1.unlocated).toEqual(['ent-c'])

    // After author explicitly selects mk1 for ent-a -> 1 arc between mk1 and mk2
    const r2 = buildEventParticipantArcs(['ent-a', 'ent-b', 'ent-c'], [m1, m1Dup, m2, mSameName], { 'ent-a': 'mk1' })
    expect(r2.arcs.length).toBe(1)
    expect(r2.arcs[0]!.fromMarker.id).toBe('mk1')
    expect(r2.arcs[0]!.toMarker.id).toBe('mk2')
  })
})

describe('12.4 Web Audio feedback defaults & safe silent fallback', () => {
  it('defaults to muted at 15% volume and never throws in headless Node without AudioContext', () => {
    resetCueDeduplication()
    const prefs = getFeedbackPreferences()
    expect(prefs.soundEnabled).toBe(false)
    expect(prefs.volume).toBe(0.15)
    expect(playCue('place')).toBe(false)
    expect(playCue('finish', 'run-1')).toBe(false)

    setFeedbackPreferences({ soundEnabled: true, volume: 0.25, motion: 'reduce' })
    const updated = getFeedbackPreferences()
    expect(updated.soundEnabled).toBe(true)
    expect(updated.volume).toBe(0.25)
    expect(updated.motion).toBe('reduce')
    // Headless Node has no AudioContext -> gracefully returns false without throwing
    expect(playCue('finish', 'run-1')).toBe(false)

    setFeedbackPreferences({ soundEnabled: false, volume: 0.15, motion: 'system' })
  })
})

describe('12.5 Read-only storage usage payload validation, formatting & error classification', () => {
  it('validates disk, memory, and missing payloads while rejecting malformed structures', () => {
    const validDisk = {
      database: 'disk',
      sqlite: { pageSize: 4096, pageCount: 100, freelistCount: 5, reusableBytes: 20480 },
      files: {
        main: { status: 'present', bytes: 409600 },
        wal: { status: 'missing', bytes: null },
        shm: { status: 'missing', bytes: null },
        journal: { status: 'unknown', bytes: null },
      },
      projects: [{
        projectId: 'p1', archived: false, records: 5, logicalBytes: 2048,
        attachments: { count: 1, bytes: 1024, archivedCount: 0, archivedBytes: 0 },
      }],
      totals: {
        records: 5, logicalBytes: 2048,
        attachments: { count: 1, bytes: 1024, archivedCount: 0, archivedBytes: 0 },
      },
    }
    expect(validateStorageUsagePayload(validDisk)).toEqual(validDisk)

    const validMissing = {
      database: 'missing', sqlite: null, files: null, projects: [],
      totals: { records: 0, logicalBytes: 0, attachments: { count: 0, bytes: 0, archivedCount: 0, archivedBytes: 0 } },
    }
    expect(validateStorageUsagePayload(validMissing)).toEqual(validMissing)

    const validMemory = {
      database: 'memory',
      sqlite: { pageSize: 4096, pageCount: 10, freelistCount: 0, reusableBytes: 0 },
      files: null, projects: [],
      totals: { records: 0, logicalBytes: 0, attachments: { count: 0, bytes: 0, archivedCount: 0, archivedBytes: 0 } },
    }
    expect(validateStorageUsagePayload(validMemory)).toEqual(validMemory)

    // Missing file with numeric 0 bytes is invalid (must be null)
    expect(validateStorageUsagePayload({
      ...validDisk,
      files: { ...validDisk.files, wal: { status: 'missing', bytes: 0 } },
    })).toBeNull()
    expect(validateStorageUsagePayload({ ...validMissing, sqlite: validDisk.sqlite })).toBeNull()
    expect(validateStorageUsagePayload(null)).toBeNull()
  })

  it('formats file states honestly without zero-padding missing or unknown files', () => {
    expect(formatStorageFileCell({ status: 'missing', bytes: null })).toBe('未生成')
    expect(formatStorageFileCell({ status: 'unknown', bytes: null })).toBe('无法测量')
    expect(formatStorageFileCell({ status: 'present', bytes: 2048 }, false)).toBe('2.0 KB')
    expect(formatStorageFileCell({ status: 'present', bytes: 2048 }, true)).toContain('2,048 B')
  })

  it('classifies legacy 404/405, unavailable 409, restored 409, and auth 401/403 cleanly', () => {
    expect(classifyStorageUsageError(new RequestError('HTTP_404', 'Not found', null, 404)).kind).toBe('unsupported')
    expect(classifyStorageUsageError(new RequestError('HTTP_405', 'Method not allowed', null, 405)).kind).toBe('unsupported')
    const storageUnavail = classifyStorageUsageError(new RequestError('STORAGE_USAGE_UNAVAILABLE', 'busy', null, 409))
    const spaceUnavail = classifyStorageUsageError(new RequestError('SPACE_FILE_UNAVAILABLE', 'unsafe', null, 409))
    expect(storageUnavail.kind).toBe('unavailable')
    expect(spaceUnavail.kind).toBe('unavailable')
    expect(spaceUnavail.message).toContain('停止打开该空间')
    expect(spaceUnavail.message).not.toBe(storageUnavail.message)
    expect(classifyStorageUsageError(new RequestError('RESTORED', 'restored', null, 409)).kind).toBe('restored')
    expect(classifyStorageUsageError(new RequestError('AUTH_REQUIRED', 'auth', null, 401)).kind).toBe('auth')
    expect(classifyStorageUsageError(new RequestError('FORBIDDEN', 'denied', null, 403)).kind).toBe('auth')
  })
})
