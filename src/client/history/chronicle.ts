import type { TimelineEvent } from '../../shared/history'
import type { WorldCalendar } from '../../shared/projects'

export interface ChronicleGroup {
  tick: number
  events: TimelineEvent[]
}

export interface ChronicleClassification {
  exact: TimelineEvent[]
  groups: ChronicleGroup[]
  range: TimelineEvent[]
  unknown: TimelineEvent[]
}

export interface DensityBucket {
  index: number
  startTick: number
  endTick: number
  count: number
  maxNormalized: number
  firstGroupIndex: number | null
  eventIds: string[]
}

export function dedupeTimelineEvents(events: readonly TimelineEvent[]): TimelineEvent[] {
  const seen = new Set<string>()
  const out: TimelineEvent[] = []
  for (const ev of events) {
    if (seen.has(ev.id)) continue
    seen.add(ev.id)
    out.push(ev)
  }
  return out
}

export function classifyChronicleEvents(events: readonly TimelineEvent[]): ChronicleClassification {
  const unique = dedupeTimelineEvents(events)
  const exact: TimelineEvent[] = []
  const range: TimelineEvent[] = []
  const unknown: TimelineEvent[] = []

  for (const ev of unique) {
    if (ev.timing.kind === 'unknown') {
      unknown.push(ev)
    } else if (ev.timing.kind === 'range') {
      range.push(ev)
    } else {
      exact.push(ev)
    }
  }

  exact.sort((a, b) => (a.startTick - b.startTick) || a.id.localeCompare(b.id))
  range.sort((a, b) => {
    const aEarly = a.timing.kind === 'range' ? a.timing.earliestTick : a.startTick
    const bEarly = b.timing.kind === 'range' ? b.timing.earliestTick : b.startTick
    return (aEarly - bEarly) || a.id.localeCompare(b.id)
  })

  const groups: ChronicleGroup[] = []
  for (const ev of exact) {
    const last = groups[groups.length - 1]
    if (last && last.tick === ev.startTick) {
      last.events.push(ev)
    } else {
      groups.push({ tick: ev.startTick, events: [ev] })
    }
  }

  return { exact, groups, range, unknown }
}

interface UniformCalendarUnit {
  levelIndex: number
  name: string
  ticks: bigint
}

/**
 * Computes exact uniform tick sizes from the author's calendar definition.
 * Variable-length levels (e.g., months with 31/28/31 days) are intentionally excluded
 * so we never fabricate an approximate "30 days = 1 month" or hardcode 365 days.
 */
export function computeUniformCalendarUnits(calendar: WorldCalendar): UniformCalendarUnit[] {
  const levels = calendar.levels
  if (!levels.length) return []
  const scale = BigInt(Math.max(1, Math.trunc(calendar.baseTickScale || 1)))
  const count = levels.length
  const sizes = new Array<bigint>(count).fill(1n)
  const isVariable = new Array<boolean>(count).fill(false)

  for (let i = count - 1; i >= 0; i--) {
    const cur = levels[i]!
    if (i === count - 1) {
      sizes[i] = 1n
      isVariable[i] = false
    } else {
      const child = levels[i + 1]!
      if (child.lengths && child.lengths.length > 0) {
        const sum = child.lengths.reduce((acc, n) => acc + BigInt(Math.max(1, Math.trunc(n))), 0n)
        const grandChildSize = sizes[i + 2] ?? 1n
        sizes[i] = sum * grandChildSize
        isVariable[i + 1] = true
      } else {
        sizes[i] = BigInt(Math.max(1, Math.trunc(cur.base))) * sizes[i + 1]!
      }
    }
  }

  const units: UniformCalendarUnit[] = []
  for (let i = 0; i < count; i++) {
    if (isVariable[i]) continue
    const ticks = sizes[i]! * scale
    if (ticks > 0n) {
      units.push({ levelIndex: i, name: levels[i]!.name, ticks })
    }
  }
  return units
}

export function formatChronicleGap(
  calendar: WorldCalendar,
  prevTick: number,
  currTick: number,
): { text: string; exact: boolean; tickDelta: bigint } {
  const diff = BigInt(currTick) - BigInt(prevTick)
  if (diff === 0n) return { text: '同时', exact: true, tickDelta: 0n }
  const abs = diff < 0n ? -diff : diff
  const prefix = diff < 0n ? '回溯 ' : '间隔 '
  const units = computeUniformCalendarUnits(calendar)

  for (let i = 0; i < units.length; i++) {
    const u = units[i]!
    if (abs >= u.ticks) {
      const whole = abs / u.ticks
      const rem = abs % u.ticks
      if (rem === 0n) {
        return { text: `${prefix}${whole.toString()} ${u.name}`, exact: true, tickDelta: diff }
      }
      // Check if remainder divides cleanly into a finer uniform unit
      const finer = units.slice(i + 1).find(sub => rem >= sub.ticks && rem % sub.ticks === 0n)
      if (finer) {
        const subCount = rem / finer.ticks
        return {
          text: `${prefix}${whole.toString()} ${u.name} ${subCount.toString()} ${finer.name}`,
          exact: true,
          tickDelta: diff,
        }
      }
      // Otherwise show primary unit + next finer floor or explicit tick delta without fabricating calendar math
      const nextFiner = units.slice(i + 1).find(sub => rem >= sub.ticks)
      if (nextFiner) {
        const subWhole = rem / nextFiner.ticks
        return {
          text: `${prefix}${whole.toString()} ${u.name} ${subWhole.toString()} ${nextFiner.name}+（共 ${abs.toString()} 刻）`,
          exact: false,
          tickDelta: diff,
        }
      }
      return {
        text: `${prefix}${whole.toString()} ${u.name} + ${rem.toString()} 刻`,
        exact: false,
        tickDelta: diff,
      }
    }
  }

  return { text: `${prefix}${abs.toString()} 刻`, exact: true, tickDelta: diff }
}

export function buildDensityBuckets(
  groups: readonly ChronicleGroup[],
  rangeStart: number,
  rangeEnd: number,
  bucketCount = 24,
): DensityBucket[] {
  const safeCount = Math.max(1, Math.min(48, Math.trunc(bucketCount)))
  if (!groups.length) return []

  const minTick = Math.min(rangeStart, rangeEnd)
  const maxTick = Math.max(rangeStart, rangeEnd)
  const spanBig = BigInt(maxTick) - BigInt(minTick)

  if (spanBig === 0n) {
    const allIds = groups.flatMap(g => g.events.map(e => e.id))
    return [{
      index: 0,
      startTick: minTick,
      endTick: maxTick,
      count: allIds.length,
      maxNormalized: allIds.length > 0 ? 1 : 0,
      firstGroupIndex: groups.length ? 0 : null,
      eventIds: allIds,
    }]
  }

  const countBig = BigInt(safeCount)
  const totalTicks = spanBig + 1n
  const buckets: DensityBucket[] = Array.from({ length: safeCount }, (_, index) => {
    const startOffset = (totalTicks * BigInt(index)) / countBig
    const nextOffset = (totalTicks * BigInt(index + 1)) / countBig
    const s = BigInt(minTick) + startOffset
    const e = index === safeCount - 1
      ? BigInt(maxTick)
      : BigInt(minTick) + (nextOffset > startOffset ? nextOffset - 1n : startOffset)
    return {
      index,
      startTick: Number(s),
      endTick: Number(e),
      count: 0,
      maxNormalized: 0,
      firstGroupIndex: null,
      eventIds: [],
    }
  })

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]!
    if (group.tick < minTick || group.tick > maxTick) continue
    const offset = BigInt(group.tick) - BigInt(minTick)
    let bIdx = Number((offset * countBig) / totalTicks)
    if (bIdx < 0) bIdx = 0
    if (bIdx >= safeCount) bIdx = safeCount - 1
    // Guarantee assigned event tick lies inside bucket [startTick, endTick]
    while (bIdx > 0 && group.tick < buckets[bIdx]!.startTick) bIdx--
    while (bIdx < safeCount - 1 && group.tick > buckets[bIdx]!.endTick) bIdx++
    const bucket = buckets[bIdx]!
    bucket.count += group.events.length
    if (bucket.firstGroupIndex === null) bucket.firstGroupIndex = gIdx
    for (const ev of group.events) bucket.eventIds.push(ev.id)
  }

  const maxCount = Math.max(1, ...buckets.map(b => b.count))
  for (const b of buckets) {
    b.maxNormalized = b.count / maxCount
  }
  return buckets
}

export function findNearestGroupIndex(groups: readonly ChronicleGroup[], targetTick: number): number {
  if (!groups.length) return -1
  let bestIdx = 0
  let bestDist = BigInt(groups[0]!.tick) - BigInt(targetTick)
  if (bestDist < 0n) bestDist = -bestDist
  for (let i = 1; i < groups.length; i++) {
    let dist = BigInt(groups[i]!.tick) - BigInt(targetTick)
    if (dist < 0n) dist = -dist
    if (dist < bestDist) {
      bestDist = dist
      bestIdx = i
    }
  }
  return bestIdx
}
