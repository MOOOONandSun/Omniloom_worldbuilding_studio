import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KnowledgeGraph, TimelineEvent } from '../../shared/history'
import type { WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { statusLabels, timeText } from './common'
import {
  buildDensityBuckets, classifyChronicleEvents, findNearestGroupIndex, formatChronicleGap,
} from './chronicle'

const SPEEDS = [0.5, 1, 2, 4] as const
const BASE_DWELL_MS = 1600

export function ChroniclePlayer({
  root,
  events,
  calendar,
  pro,
  onOpenEvent,
  onSyncWorkspaceTime,
}: {
  root: string
  events: TimelineEvent[]
  calendar: WorldCalendar
  pro: boolean
  onOpenEvent: (id: string) => void
  onSyncWorkspaceTime: (tick: number, precision: number) => void
}) {
  const classified = useMemo(() => classifyChronicleEvents(events), [events])
  const { groups, range, unknown } = classified

  const [groupIdx, setGroupIdx] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1)
  const [zoomStack, setZoomStack] = useState<{ start: number; end: number }[]>([])
  const [jumpDate, setJumpDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: groups[0]?.tick ?? 0,
    precision: defaultPrecision(calendar),
  })
  const [scrubbing, setScrubbing] = useState(false)
  const [inspectGraph, setInspectGraph] = useState(false)
  const [sliceSummary, setSliceSummary] = useState<{ tick: number; edgeCount: number; truncated: boolean } | null>(null)
  const [sliceError, setSliceError] = useState('')
  const sliceReqRef = useRef(0)

  const clampedIdx = groups.length ? Math.max(0, Math.min(groups.length - 1, groupIdx)) : 0
  const currentGroup = groups[clampedIdx]
  const prevGroup = clampedIdx > 0 ? groups[clampedIdx - 1] : undefined

  // Reset zoom & index safely if dataset shrinks or changes drastically
  useEffect(() => {
    setGroupIdx(prev => (groups.length ? Math.min(prev, groups.length - 1) : 0))
    setZoomStack([])
    setPlaying(false)
  }, [groups.length, groups[0]?.tick, groups[groups.length - 1]?.tick])

  // Visibility change auto-pause (zero catch-up)
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') setPlaying(false)
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  // Equal dwell playback timer per event group (no catch-up)
  const idxRef = useRef(clampedIdx)
  idxRef.current = clampedIdx
  useEffect(() => {
    if (!playing || groups.length <= 1) return
    const dwell = Math.max(250, Math.round(BASE_DWELL_MS / speed))
    const timer = window.setTimeout(() => {
      const next = idxRef.current + 1
      if (next >= groups.length) {
        setPlaying(false)
      } else {
        setGroupIdx(next)
      }
    }, dwell)
    return () => window.clearTimeout(timer)
  }, [playing, clampedIdx, speed, groups.length])

  // On-demand graph count fetch ONLY when stopped/not dragging & enabled; stale requests discarded
  useEffect(() => {
    const reqId = ++sliceReqRef.current
    if (!inspectGraph || scrubbing || !currentGroup) {
      if (!inspectGraph) { setSliceSummary(null); setSliceError('') }
      return () => { sliceReqRef.current += 1 }
    }
    const controller = new AbortController()
    const targetTick = currentGroup.tick
    setSliceError('')
    request<KnowledgeGraph>(`${root}/graph?tick=${targetTick}&pending=0`, 'GET', undefined, { signal: controller.signal }).then(data => {
      if (reqId !== sliceReqRef.current) return
      setSliceSummary({ tick: targetTick, edgeCount: data.edges.length, truncated: data.truncated })
    }, err => {
      if (reqId !== sliceReqRef.current || controller.signal.aborted) return
      setSliceError(err instanceof Error ? err.message : '读取该时刻关系摘要失败')
    })
    return () => {
      sliceReqRef.current += 1
      controller.abort()
    }
  }, [root, inspectGraph, scrubbing, currentGroup?.tick])

  const fullMin = groups[0]?.tick ?? 0
  const fullMax = groups[groups.length - 1]?.tick ?? 0
  const activeZoom = zoomStack[zoomStack.length - 1]
  const visibleMin = activeZoom ? activeZoom.start : fullMin
  const visibleMax = activeZoom ? activeZoom.end : fullMax

  const visibleGroups = useMemo(
    () => groups.filter(g => g.tick >= visibleMin && g.tick <= visibleMax),
    [groups, visibleMin, visibleMax],
  )
  const buckets = useMemo(
    () => buildDensityBuckets(groups, visibleMin, visibleMax, 24),
    [groups, visibleMin, visibleMax],
  )

  const gapInfo = useMemo(() => {
    if (!currentGroup || !prevGroup) return null
    return formatChronicleGap(calendar, prevGroup.tick, currentGroup.tick)
  }, [calendar, currentGroup, prevGroup])

  const togglePlay = useCallback(() => {
    if (groups.length <= 1) return
    setPlaying(p => {
      if (p) return false
      if (idxRef.current >= groups.length - 1) setGroupIdx(0)
      return true
    })
  }, [groups.length])

  function handleZoomBucket(startTick: number, endTick: number, firstGroupIndex: number | null) {
    setPlaying(false)
    if (firstGroupIndex !== null) setGroupIdx(firstGroupIndex)
    if (endTick > startTick && (startTick > visibleMin || endTick < visibleMax)) {
      setZoomStack(prev => [...prev, { start: startTick, end: endTick }])
    }
  }

  function handleJumpToDate() {
    if (jumpDate.tick === null || jumpDate.error || !groups.length) return
    setPlaying(false)
    const nearest = findNearestGroupIndex(groups, jumpDate.tick)
    if (nearest >= 0) setGroupIdx(nearest)
  }

  if (!groups.length && !range.length && !unknown.length) return null

  return <section className="chronicle-player" aria-label="编年史播放台">
    <div className="wrap between">
      <div>
        <h2 style={{ margin: 0 }}>编年史播放</h2>
        <small>
          精确时刻 {groups.length} 处（{classified.exact.length} 件）
          {range.length > 0 ? ` · 窗口范围 ${range.length} 件` : ''}
          {unknown.length > 0 ? ` · 时间待定 ${unknown.length} 件（独立列出，不塞入热力桶）` : ''}
        </small>
      </div>
      {currentGroup && (
        <div className="wrap">
          <label className="chronicle-inline-flag">
            <input
              type="checkbox"
              checked={inspectGraph}
              onChange={e => setInspectGraph(e.target.checked)}
            />
            停手后查看此时刻关系数
          </label>
          <button
            type="button"
            className="primary"
            onClick={() => onSyncWorkspaceTime(currentGroup.tick, currentGroup.events[0]?.startPrecision ?? 0)}
          >
            在这个时间查看
          </button>
        </div>
      )}
    </div>

    {currentGroup ? <>
      <div className="chronicle-spotlight" aria-live="polite">
        <div className="wrap between">
          <div className="wrap">
            <span className="v03-pill gold">第 {clampedIdx + 1} / {groups.length} 刻</span>
            <strong>{timeText(calendar, currentGroup.tick, currentGroup.events[0]?.startPrecision ?? calendar.levels.length - 1)}</strong>
            <small>（刻度 {currentGroup.tick}）</small>
          </div>
          {gapInfo ? (
            <span className="v03-pill accent" title="相邻精确事件之间的历法时间间隔，不代表因果关系">
              距上一刻：{gapInfo.text}
            </span>
          ) : (
            <span className="v03-pill">编年史首刻</span>
          )}
        </div>

        {currentGroup.events.length > 1 && (
          <div className="chronicle-same-tick-note">
            同一时刻共记录 <b>{currentGroup.events.length}</b> 件事件（同时发生，全部展开，时间先后不代表因果）：
          </div>
        )}

        <ul className="chronicle-current-events">
          {currentGroup.events.map(ev => (
            <li key={ev.id}>
              <button type="button" className="quiet link-item" onClick={() => onOpenEvent(ev.id)}>
                {ev.title}
              </button>
              <span className="v03-pill">{statusLabels[ev.canonStatus]}</span>
              {ev.hasAppliedEffects && <span className="v03-pill gold">已应用效果</span>}
            </li>
          ))}
        </ul>

        {inspectGraph && (
          <div className="chronicle-slice-meta">
            {sliceError
              ? <small role="alert">{sliceError}</small>
              : sliceSummary && sliceSummary.tick === currentGroup.tick
                ? <small>此时刻生效关系：{sliceSummary.edgeCount} 条{sliceSummary.truncated ? '（已达单次查询上限）' : ''}</small>
                : <small>正在按需读取此时刻关系数…</small>}
          </div>
        )}
      </div>

      <div className="chronicle-controls">
        <div className="chronicle-slider-row">
          <span className="chronicle-cap">{timeText(calendar, groups[0]!.tick, 0)}</span>
          <input
            type="range"
            className="chronicle-range"
            aria-label="编年史事件进度"
            min={0}
            max={Math.max(0, groups.length - 1)}
            step={1}
            value={clampedIdx}
            onPointerDown={() => { setPlaying(false); setScrubbing(true) }}
            onPointerUp={() => setScrubbing(false)}
            onPointerCancel={() => setScrubbing(false)}
            onBlur={() => setScrubbing(false)}
            onChange={e => { setPlaying(false); setGroupIdx(Number(e.target.value)) }}
          />
          <span className="chronicle-cap">{timeText(calendar, groups[groups.length - 1]!.tick, 0)}</span>
        </div>

        <div className="wrap between">
          <div className="wrap chronicle-transport" role="group" aria-label="编年史播放控制">
            <button type="button" disabled={clampedIdx <= 0} onClick={() => { setPlaying(false); setGroupIdx(i => Math.max(0, i - 1)) }}>
              上一个
            </button>
            <button type="button" className="primary" disabled={groups.length <= 1} onClick={togglePlay}>
              {playing ? '暂停' : clampedIdx >= groups.length - 1 ? '重播' : '播放'}
            </button>
            <button type="button" disabled={clampedIdx >= groups.length - 1} onClick={() => { setPlaying(false); setGroupIdx(i => Math.min(groups.length - 1, i + 1)) }}>
              下一个
            </button>
          </div>
          <div className="wrap" role="group" aria-label="编年史播放倍速">
            {SPEEDS.map(sp => (
              <button
                key={sp}
                type="button"
                className="chronicle-speed-btn"
                aria-pressed={speed === sp}
                onClick={() => setSpeed(sp)}
              >
                {sp}×
              </button>
            ))}
          </div>
        </div>

        <details className="chronicle-jump-box">
          <summary>按世界刻度快速跳转</summary>
          <div className="wrap" style={{ marginTop: 8 }}>
            <CalendarDateInput
              calendar={calendar}
              pro={pro}
              compact
              label="目标时刻"
              tick={jumpDate.tick}
              precision={jumpDate.precision}
              onChange={setJumpDate}
            />
            <button type="button" disabled={jumpDate.tick === null || !!jumpDate.error} onClick={handleJumpToDate}>
              跳至最近事件
            </button>
          </div>
        </details>
      </div>

      {/* Bottom Event-Density Heatmap Strip */}
      <div className="chronicle-heatmap-wrap" aria-label="事件密度热力条">
        <div className="wrap between">
          <small>
            事件密度分布（可见区间：{timeText(calendar, visibleMin, 0)} → {timeText(calendar, visibleMax, 0)} · {visibleGroups.length} 个时刻；点击有事件的时间桶可局部放大）
          </small>
          {zoomStack.length > 0 && (
            <div className="wrap">
              <button type="button" className="quiet" onClick={() => setZoomStack(prev => prev.slice(0, -1))}>上一级缩放</button>
              <button type="button" className="quiet" onClick={() => setZoomStack([])}>返回全览</button>
            </div>
          )}
        </div>
        <div className="chronicle-heatmap-bars" role="group" aria-label="按时间分桶的事件密度">
          {buckets.map(b => {
            const isCurrent = b.count > 0 && currentGroup.events.some(ev => b.eventIds.includes(ev.id))
            const barHeight = b.count === 0 ? 12 : Math.max(24, Math.round(b.maxNormalized * 100))
            return <button
              key={b.index}
              type="button"
              className={'chronicle-heat-bucket' + (isCurrent ? ' active' : '') + (b.count > 0 ? ' populated' : '')}
              disabled={b.count === 0}
              aria-label={`时间桶 ${b.index + 1}：刻度 ${b.startTick} 至 ${b.endTick}，共 ${b.count} 件精确事件`}
              title={`刻度 ${b.startTick} → ${b.endTick}：${b.count} 件事件（点击定位并局部放大）`}
              onClick={() => handleZoomBucket(b.startTick, b.endTick, b.firstGroupIndex)}
            >
              <span className="chronicle-heat-fill" style={{ height: `${barHeight}%` }} aria-hidden="true" />
              {b.count > 0 && <span className="chronicle-heat-count" aria-hidden="true">{b.count}</span>}
            </button>
          })}
        </div>
      </div>
    </> : (
      <p>当前筛选中没有精确时刻事件可供逐刻播放。</p>
    )}

    {range.length > 0 && (
      <div className="chronicle-range-band" aria-label="区间窗口事件带">
        <b>模糊 / 区间窗口事件（{range.length} 件，不强行折算为单点日期）</b>
        <ul>
          {range.map(ev => {
            const r = ev.timing.kind === 'range' ? ev.timing : null
            return <li key={ev.id}>
              <button type="button" className="quiet link-item" onClick={() => onOpenEvent(ev.id)}>{ev.title}</button>
              <small>
                {r
                  ? `${timeText(calendar, r.earliestTick, r.earliestPrecision)} ～ ${timeText(calendar, r.latestTick, r.latestPrecision)}`
                  : ''}
              </small>
            </li>
          })}
        </ul>
      </div>
    )}
  </section>
}
