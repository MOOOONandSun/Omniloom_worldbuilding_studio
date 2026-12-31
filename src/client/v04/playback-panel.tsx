import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorldCalendar } from '../../shared/projects'
import { timeText } from '../history/common'
import {
  clusterStepPins,
  findAdjacentPinStep,
  groupStepVariables,
  pinKindLabels,
  validateAndBuildPlayback,
} from './playback'
import type { PinReasonKind, PlaybackModel, StepPin } from './playback'
import { formatScalar, runStateLabels } from './types'
import type { ExperimentDetail, RunDetail } from './types'

const SERIES_COLORS = [
  'var(--accent)',
  'var(--gold)',
  'var(--danger-ink)',
  'var(--accent-ink)',
  '#4e8a6b',
  '#8c62a8',
  '#b87344',
  '#4a77a8',
] as const

const SPEED_OPTIONS = [
  { label: '0.5×', value: 0.5, ms: 1500 },
  { label: '1×', value: 1, ms: 850 },
  { label: '2×', value: 2, ms: 420 },
  { label: '4×', value: 4, ms: 200 },
] as const

function PinGlyph({ kind, size = 12 }: { kind: PinReasonKind; size?: number }) {
  switch (kind) {
    case 'manual':
      return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
        <polygon points="6,1 11,6 6,11 1,6" fill="currentColor" />
      </svg>
    case 'event':
      return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
        <polygon points="6,0.8 7.5,4.5 11.2,6 7.5,7.5 6,11.2 4.5,7.5 0.8,6 4.5,4.5" fill="currentColor" />
      </svg>
    case 'zero':
      return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
        <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
    case 'early-stop':
    case 'condition-stop':
      return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
        <polygon points="3.5,1 8.5,1 11,3.5 11,8.5 8.5,11 3.5,11 1,8.5 1,3.5" fill="currentColor" />
      </svg>
    case 'max':
    case 'peak':
      return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
        <polygon points="6,1.5 10.8,10 1.2,10" fill="currentColor" />
      </svg>
    case 'min':
    case 'trough':
      return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true">
        <polygon points="1.2,2 10.8,2 6,10.5" fill="currentColor" />
      </svg>
  }
}

export function PlaybackTrajectoryChart({
  model,
  calendar,
  currentStep,
  selectedKeys,
  onToggleKey,
  onSelectPreset,
  onStepSelect,
  interactive = false,
}: {
  model: PlaybackModel
  calendar: WorldCalendar
  currentStep?: number
  selectedKeys: string[]
  onToggleKey: (key: string) => void
  onSelectPreset: (mode: 'changing' | 'all') => void
  onStepSelect?: (step: number) => void
  interactive?: boolean
}) {
  if (!model.numericKeys.length) return null

  const activeSet = new Set(selectedKeys)
  const visibleKeys = model.numericKeys.filter(k => activeSet.has(k))
  const unitByKey = new Map(model.orderedBindings.map(b => [b.key, b.unit]))
  const colorByKey = new Map(model.numericKeys.map((k, idx) => [k, SERIES_COLORS[idx % SERIES_COLORS.length]!]))

  const series = visibleKeys.map(key => {
    const unit = unitByKey.get(key) ?? ''
    const points = model.frames.map(f => ({
      step: f.step,
      tick: f.tick,
      value: f.values[key] as number,
    }))
    return { key, unit, color: colorByKey.get(key)!, points }
  })

  const allValues = series.flatMap(s => s.points.map(p => p.value))
  let minVal = allValues.length ? Math.min(...allValues) : 0
  let maxVal = allValues.length ? Math.max(...allValues) : 1
  if (minVal === maxVal) { minVal -= 1; maxVal += 1 }
  const maxStep = Math.max(1, model.lastStep)

  const W = 600
  const H = 186
  const padL = 52
  const padR = 18
  const padT = 16
  const padB = 28
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const xOf = (step: number) => padL + (step / maxStep) * plotW
  const yOf = (val: number) => padT + plotH - ((val - minVal) / (maxVal - minVal)) * plotH
  const precision = Math.max(0, calendar.levels.length - 1)
  const clampedStep = currentStep === undefined ? undefined : Math.max(0, Math.min(model.lastStep, currentStep))

  return <div className="sim-chart-box" aria-label="数值推演走势图">
    <div className="wrap between">
      <b>数值演化走势</b>
      <small>
        第 0 → {model.lastStep} 步（{timeText(calendar, model.startTick, precision)} → {timeText(calendar, model.endTick, precision)}）
      </small>
    </div>

    {model.numericKeys.length > 1 && (
      <div className="sim-pb-series-bar" role="group" aria-label="选择显示的数值曲线">
        {model.numericKeys.map(key => {
          const checked = activeSet.has(key)
          const color = colorByKey.get(key)!
          return <button
            key={key}
            type="button"
            className={'sim-pb-series-chip' + (checked ? ' active' : '')}
            aria-pressed={checked}
            onClick={() => onToggleKey(key)}
          >
            <i className="sim-legend-dot" style={{ background: color }} aria-hidden="true" />
            <span>{key}</span>
          </button>
        })}
        {model.numericKeys.length > 5 && <>
          <button type="button" className="quiet sim-pb-mini-btn" onClick={() => onSelectPreset('changing')}>仅看变化项</button>
          <button type="button" className="quiet sim-pb-mini-btn" onClick={() => onSelectPreset('all')}>全选</button>
        </>}
      </div>
    )}

    {series.length ? (
      <svg
        className={'sim-chart-svg' + (interactive ? ' interactive' : '')}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="推演数值折线图"
      >
        {[0, 0.5, 1].map(ratio => {
          const y = padT + plotH * ratio
          const labelVal = maxVal - (maxVal - minVal) * ratio
          return <g key={ratio}>
            <line className="sim-chart-grid" x1={padL} y1={y} x2={W - padR} y2={y} />
            <text className="sim-chart-axis" x={padL - 6} y={y + 4} textAnchor="end">
              {Number.isInteger(labelVal) ? labelVal : Number(labelVal.toPrecision(4))}
            </text>
          </g>
        })}

        <text className="sim-chart-axis" x={padL} y={H - 8} textAnchor="start">
          起点（刻度 {model.startTick}）
        </text>
        <text className="sim-chart-axis" x={W - padR} y={H - 8} textAnchor="end">
          第 {model.lastStep} 步（刻度 {model.endTick}）
        </text>

        {/* Inflection ticks along baseline */}
        {model.pins.map(pin => {
          const px = xOf(pin.step)
          const selected = clampedStep === pin.step
          return <line
            key={'pin-guide-' + pin.step}
            x1={px}
            y1={padT + plotH - 5}
            x2={px}
            y2={padT + plotH + 4}
            stroke={selected ? 'var(--gold)' : 'var(--line-strong)'}
            strokeWidth={selected ? 2.2 : 1.3}
          />
        })}

        {/* Curves across 0..lastStep with flat segments preserved */}
        {series.map(s => {
          const d = s.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ')
          return <g key={s.key}>
            <path d={d} fill="none" stroke={s.color} strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />
            {s.points.length <= 25 && s.points.map(p => (
              <circle
                key={p.step}
                cx={xOf(p.step)}
                cy={yOf(p.value)}
                r={clampedStep === p.step ? 4.4 : 2.6}
                fill={s.color}
                opacity={clampedStep === undefined || clampedStep === p.step ? 1 : 0.72}
              >
                <title>{`${s.key} 第 ${p.step} 步（刻度 ${p.tick}）：${formatScalar(p.value, s.unit)}`}</title>
              </circle>
            ))}
          </g>
        })}

        {/* Active vertical playhead cursor & highlighted dots */}
        {clampedStep !== undefined && (
          <g className="sim-pb-playhead">
            <line
              x1={xOf(clampedStep)}
              y1={padT - 4}
              x2={xOf(clampedStep)}
              y2={padT + plotH + 4}
              stroke="var(--gold)"
              strokeWidth={2}
              strokeDasharray="4 3"
            />
            {series.map(s => {
              const pt = s.points[clampedStep]!
              return <g key={'cur-' + s.key}>
                <circle cx={xOf(pt.step)} cy={yOf(pt.value)} r={7} fill="var(--gold)" opacity={0.22} />
                <circle cx={xOf(pt.step)} cy={yOf(pt.value)} r={4.2} fill={s.color} stroke="var(--surface)" strokeWidth={1.8} />
              </g>
            })}
          </g>
        )}

        {/* Clickable step strips when interactive */}
        {interactive && onStepSelect && (() => {
          const stepWidth = plotW / maxStep
          return model.frames.map(f => {
            const cx = xOf(f.step)
            const x = Math.max(padL - 8, cx - stepWidth / 2)
            const right = Math.min(W - padR + 8, cx + stepWidth / 2)
            return <rect
              key={'hit-' + f.step}
              x={x}
              y={padT}
              width={Math.max(4, right - x)}
              height={plotH}
              fill="transparent"
              style={{ cursor: 'pointer' }}
              onClick={() => onStepSelect(f.step)}
            >
              <title>{`跳至第 ${f.step} 步（刻度 ${f.tick}）`}</title>
            </rect>
          })
        })()}
      </svg>
    ) : (
      <p className="sim-pb-empty-chart">已隐藏全部数值曲线，变量列表与关键拐点仍照常同步显示。</p>
    )}

    {series.length > 0 && (
      <div className="sim-chart-legend">
        {series.map(s => {
          const first = s.points[0]!.value
          const shown = clampedStep !== undefined ? s.points[clampedStep]!.value : s.points[s.points.length - 1]!.value
          return <span key={s.key}>
            <i className="sim-legend-dot" style={{ background: s.color }} />
            {s.key}: {formatScalar(first, s.unit)} → <b>{formatScalar(shown, s.unit)}</b>
          </span>
        })}
      </div>
    )}
  </div>
}

export function SimulationPlaybackPanel({
  experiment,
  run,
  calendar,
  restoredElsewhere = false,
  onClose,
  onReloadRun,
  onJumpToApproval,
  onJumpToReceipt,
  onOpenEntity,
}: {
  experiment: ExperimentDetail
  run: RunDetail
  calendar: WorldCalendar
  restoredElsewhere?: boolean
  onClose: () => void
  onReloadRun: () => void
  onJumpToApproval?: () => void
  onJumpToReceipt?: () => void
  onOpenEntity?: (id: string) => void
}) {
  const buildResult = useMemo(() => validateAndBuildPlayback(experiment, run), [experiment, run])
  const model = buildResult.ok ? buildResult.model : undefined

  const [step, setStep] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<number>(1)
  const [showUnchanged, setShowUnchanged] = useState(false)
  const [openClusterId, setOpenClusterId] = useState<string>()
  const [selectedKeys, setSelectedKeys] = useState<string[]>(() => model?.defaultChartKeys ?? [])

  const trackRef = useRef<HTMLDivElement>(null)
  const [trackWidth, setTrackWidth] = useState(520)

  // Reset playback cleanly whenever experiment/run identity changes
  useEffect(() => {
    setPlaying(false)
    setStep(0)
    setOpenClusterId(undefined)
    setShowUnchanged(false)
    setSelectedKeys(model?.defaultChartKeys ?? [])
  }, [experiment.id, run.id, model?.runId])

  // Stop immediately on database restore / generation drift
  useEffect(() => {
    if (restoredElsewhere) setPlaying(false)
  }, [restoredElsewhere])

  // Pause when tab goes hidden; never catch up missed frames on return
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) setPlaying(false)
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  // Track width observer for responsive pin clustering
  useEffect(() => {
    const el = trackRef.current
    if (!el) return
    const update = () => {
      const w = el.clientWidth
      if (w > 0) setTrackWidth(w)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [model?.runId])

  // Single requestAnimationFrame playback loop (pure state updates; never fires network calls)
  const rafRef = useRef<number | null>(null)
  const stepRef = useRef(step)
  stepRef.current = step
  const lastStepRef = useRef(model?.lastStep ?? 0)
  lastStepRef.current = model?.lastStep ?? 0
  const speedMs = SPEED_OPTIONS.find(o => o.value === speed)?.ms ?? 850

  useEffect(() => {
    if (!playing || !model || restoredElsewhere) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      return
    }
    let lastAdvanceTs: number | null = null
    const tickFrame = (now: number) => {
      if (document.hidden) {
        setPlaying(false)
        rafRef.current = null
        return
      }
      if (lastAdvanceTs === null) {
        lastAdvanceTs = now
      } else if (now - lastAdvanceTs >= speedMs) {
        // Advance strictly 1 step per interval (never catch-up burst after lag/background)
        lastAdvanceTs = now
        const next = stepRef.current + 1
        if (next >= lastStepRef.current) {
          stepRef.current = lastStepRef.current
          setStep(lastStepRef.current)
          setPlaying(false)
          rafRef.current = null
          return
        }
        stepRef.current = next
        setStep(next)
      }
      rafRef.current = requestAnimationFrame(tickFrame)
    }
    rafRef.current = requestAnimationFrame(tickFrame)
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [playing, speedMs, model, restoredElsewhere])

  function jumpToStep(nextStep: number) {
    if (!model) return
    setPlaying(false)
    setOpenClusterId(undefined)
    setStep(Math.max(0, Math.min(model.lastStep, Math.trunc(nextStep))))
  }

  function togglePlay() {
    if (!model || restoredElsewhere) return
    if (playing) {
      setPlaying(false)
      return
    }
    if (step >= model.lastStep) setStep(0)
    setOpenClusterId(undefined)
    setPlaying(true)
  }

  function replay() {
    if (!model || restoredElsewhere) return
    setOpenClusterId(undefined)
    setStep(0)
    setPlaying(true)
  }

  if (restoredElsewhere) {
    return <section className="sim-pb-shell" aria-label="沙盒逐步回放">
      <div className="wrap between">
        <b>{experiment.title} · 沙盒回放</b>
        <button type="button" className="quiet" onClick={onClose}>返回原记录</button>
      </div>
      <div role="alert" className="warning">
        当前工作台已检测到服务重启或数据库恢复，已停止回放。请先保留未保存输入，再重新载入工作台。
      </div>
    </section>
  }

  if (!buildResult.ok || !model) {
    return <section className="sim-pb-shell" aria-label="沙盒逐步回放">
      <div className="wrap between">
        <b>{experiment.title} · 沙盒回放</b>
        <button type="button" className="quiet" onClick={onClose}>返回原记录</button>
      </div>
      <div role="alert" className="warning" style={{ display: 'grid', gap: 8 }}>
        <strong>无法启动回放：数据校验未通过</strong>
        <p style={{ margin: 0 }}>{buildResult.ok ? '运行数据不完整。' : buildResult.message}</p>
        <div className="wrap">
          <button type="button" className="primary" onClick={onReloadRun}>重新读取运行记录</button>
          <button type="button" onClick={onClose}>返回原记录</button>
        </div>
      </div>
    </section>
  }

  const safeStep = Math.max(0, Math.min(model.lastStep, step))
  const frame = model.frames[safeStep]!
  const groups = groupStepVariables(model, safeStep)
  const activePin = model.pinByStep.get(safeStep)
  const clusters = clusterStepPins(model.pins, model.lastStep, trackWidth, 24)
  const prevPinStep = findAdjacentPinStep(model.pins, safeStep, 'prev')
  const nextPinStep = findAdjacentPinStep(model.pins, safeStep, 'next')
  const precision = Math.max(0, calendar.levels.length - 1)
  const endTag = model.endReason === 'condition'
    ? (model.lastStep < model.requestedSteps ? '提前停止' : '条件停止')
    : '完成全部步数'

  const sandboxStatusText = run.state === 'accepted'
    ? `沙盒 · 已采纳（修订 ${run.receipt!.revision}）`
    : run.state === 'discarded'
      ? '沙盒 · 已放弃（仅回看）'
      : '沙盒 · 尚未采纳'

  const headlineRow = groups.changed[0]

  function onStageKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
      return
    }
    if (e.key === ' ' && target?.tagName !== 'BUTTON') {
      e.preventDefault()
      togglePlay()
    } else if (e.key === '[') {
      if (prevPinStep !== null) { e.preventDefault(); jumpToStep(prevPinStep) }
    } else if (e.key === ']') {
      if (nextPinStep !== null) { e.preventDefault(); jumpToStep(nextPinStep) }
    }
  }

  return <section
    className="sim-pb-shell"
    aria-label="沙盒逐步回放"
    onKeyDown={onStageKeyDown}
  >
    {/* Top Chronometer Header */}
    <div className="sim-pb-head">
      <div className="sim-pb-title-row">
        <strong className="sim-pb-exp-title">{experiment.title}</strong>
        <span className={'v03-pill ' + (run.state === 'accepted' ? 'accent' : run.state === 'pending' ? 'gold' : '')}>
          {sandboxStatusText}
        </span>
        {experiment.archivedAt && (
          <span className="v03-pill crimson">实验已移入回收站 · 只读回看</span>
        )}
      </div>
      <div className="wrap">
        <button type="button" className="quiet" onClick={onClose}>返回原记录</button>
      </div>
    </div>

    {experiment.archivedAt && (
      <p className="sim-pb-archive-note" role="status">
        当前实验位于回收站，可正常回放与复算；如需再次写入目标世界线，请先按需恢复世界线与该实验。
      </p>
    )}

    {/* Step & Headline Readout */}
    <div className="sim-pb-readout" aria-live="polite">
      <div className="sim-pb-step-counter">
        <span className="sim-pb-step-num">第 {safeStep} 步 / 共 {model.lastStep} 步</span>
        <span className="sim-pb-time-label">
          {timeText(calendar, frame.tick, precision)}
          <small>（刻度 {frame.tick}）</small>
        </span>
      </div>
      <div className="sim-pb-headline">
        {safeStep === 0 ? (
          <span>起点冻结状态 · 共 {model.orderedBindings.length} 项变量</span>
        ) : headlineRow ? (
          <span>
            <strong className="sim-binding-key">{headlineRow.key}</strong>{' '}
            {formatScalar(headlineRow.before, headlineRow.unit)} → <b>{formatScalar(headlineRow.after, headlineRow.unit)}</b>
            {headlineRow.deltaText && (
              <span className={'sim-pb-delta ' + (headlineRow.delta! > 0 ? 'pos' : 'neg')}>{headlineRow.deltaText}</span>
            )}
            {groups.changed.length > 1 && <small> 等 {groups.changed.length} 项变动</small>}
          </span>
        ) : frame.events.length > 0 ? (
          <span>本步无变量变化 · 触发 {frame.events.length} 个事件（{frame.events[0]!.title}）</span>
        ) : (
          <span>本步无变化 · 延续上一步状态</span>
        )}
      </div>
    </div>

    {/* Trajectory SVG */}
    <PlaybackTrajectoryChart
      model={model}
      calendar={calendar}
      currentStep={safeStep}
      selectedKeys={selectedKeys}
      onToggleKey={key => setSelectedKeys(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])}
      onSelectPreset={mode => setSelectedKeys(
        mode === 'all'
          ? model.numericKeys
          : (model.changingNumericKeys.length ? model.changingNumericKeys : model.defaultChartKeys),
      )}
      onStepSelect={jumpToStep}
      interactive
    />

    {/* Scrub Bar + Pixel-Aligned Clustered Inflection Pins */}
    <div className="sim-pb-track-card">
      <div className="sim-pb-slider-wrap">
        <span className="sim-pb-end-cap">起点 0</span>
        <div className="sim-pb-track-middle">
          <div className="sim-pb-pin-rail" ref={trackRef} aria-label="关键拐点钉标轨">
            {clusters.map(cluster => {
              const isSingle = cluster.pins.length === 1
              const singlePin = cluster.pins[0]!
              const isSelected = cluster.pins.some(p => p.step === safeStep)
              const leftPct = `${(cluster.xRatio * 100).toFixed(2)}%`
              if (isSingle) {
                return <button
                  key={cluster.id}
                  type="button"
                  className={'sim-pb-pin' + (isSelected ? ' selected' : '')}
                  data-kind={singlePin.primaryKind}
                  style={{ left: leftPct }}
                  aria-label={`第 ${singlePin.step} 步拐点：${singlePin.shortLabel}`}
                  aria-pressed={isSelected}
                  title={`第 ${singlePin.step} 步：${singlePin.shortLabel}`}
                  onClick={() => jumpToStep(singlePin.step)}
                >
                  <PinGlyph kind={singlePin.primaryKind} size={11} />
                </button>
              }
              const isOpen = openClusterId === cluster.id
              return <button
                key={cluster.id}
                type="button"
                className={'sim-pb-pin cluster' + (isSelected ? ' selected' : '')}
                style={{ left: leftPct }}
                aria-expanded={isOpen}
                aria-label={`聚合 ${cluster.pins.length} 个拐点（第 ${cluster.pins[0]!.step}–${cluster.pins[cluster.pins.length - 1]!.step} 步）`}
                onClick={() => setOpenClusterId(prev => prev === cluster.id ? undefined : cluster.id)}
              >
                ×{cluster.pins.length}
              </button>
            })}
          </div>

          <input
            className="sim-pb-range"
            type="range"
            min={0}
            max={model.lastStep}
            step={1}
            value={safeStep}
            aria-label="回放步数进度条"
            aria-valuetext={`第 ${safeStep} 步，共 ${model.lastStep} 步，${timeText(calendar, frame.tick, precision)}`}
            onChange={e => jumpToStep(Number(e.target.value))}
          />
        </div>
        <span className="sim-pb-end-cap">{endTag}（{model.lastStep}）</span>
      </div>

      {openClusterId && (() => {
        const activeCluster = clusters.find(c => c.id === openClusterId)
        if (!activeCluster) return null
        return <div className="sim-pb-cluster-popover" role="region" aria-label="聚合拐点详情">
          <div className="wrap between">
            <b>此区间包含 {activeCluster.pins.length} 个拐点</b>
            <button type="button" className="quiet sim-pb-mini-btn" onClick={() => setOpenClusterId(undefined)}>关闭</button>
          </div>
          <div className="wrap">
            {activeCluster.pins.map(pin => (
              <button
                key={pin.step}
                type="button"
                className={pin.step === safeStep ? 'primary' : ''}
                onClick={() => jumpToStep(pin.step)}
              >
                <PinGlyph kind={pin.primaryKind} size={11} /> 第 {pin.step} 步 · {pin.shortLabel}
              </button>
            ))}
          </div>
        </div>
      })()}

      {/* Transport Controls */}
      <div className="sim-pb-transport" role="toolbar" aria-label="回放控制栏">
        <div className="sim-pb-transport-group">
          <button type="button" disabled={safeStep <= 0} onClick={() => jumpToStep(safeStep - 1)}>上一步</button>
          <button type="button" className="primary" onClick={togglePlay}>
            {playing ? '暂停' : safeStep >= model.lastStep ? '重新播放' : '播放'}
          </button>
          <button type="button" disabled={safeStep >= model.lastStep} onClick={() => jumpToStep(safeStep + 1)}>下一步</button>
          <button type="button" className="quiet" disabled={safeStep === 0 && !playing} onClick={replay}>重播</button>
        </div>

        <div className="sim-pb-transport-group">
          <div className="sim-pb-speed" role="group" aria-label="播放倍速">
            {SPEED_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                className="sim-pb-speed-btn"
                aria-pressed={speed === opt.value}
                onClick={() => setSpeed(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button type="button" disabled={prevPinStep === null} onClick={() => prevPinStep !== null && jumpToStep(prevPinStep)}>
            上一拐点
          </button>
          <button type="button" disabled={nextPinStep === null} onClick={() => nextPinStep !== null && jumpToStep(nextPinStep)}>
            下一拐点
          </button>
        </div>
      </div>
    </div>

    {/* Active Pin Callout */}
    {activePin && (
      <div className="sim-pb-pin-callout" role="region" aria-label={`第 ${activePin.step} 步拐点说明`}>
        <div className="wrap">
          <span className="v03-pill gold">
            <PinGlyph kind={activePin.primaryKind} size={11} /> 第 {activePin.step} 步关键拐点
          </span>
        </div>
        <ul className="sim-pb-reason-list">
          {activePin.reasons.map((reason, idx) => (
            <li key={idx}>
              <span className="sim-pb-reason-tag">{pinKindLabels[reason.kind]}</span>
              <span>{reason.label}</span>
              {reason.detail && <small className="sim-pb-reason-detail">{reason.detail}</small>}
            </li>
          ))}
        </ul>
      </div>
    )}

    {/* Two-Column Step Inspector: Variables + Events & Pin Directory */}
    <div className="sim-pb-grid">
      <div className="sim-pb-panel" aria-label="本步变量状态">
        {groups.isInitialStep ? <>
          <div className="wrap between">
            <h4>起点冻结初值（{groups.unchanged.length}）</h4>
            <small>按绑定顺序</small>
          </div>
          {groups.unchanged.length ? (
            <ul className="sim-pb-var-list">
              {groups.unchanged.map(row => (
                <li key={row.key} className="sim-pb-var-row">
                  <div className="sim-pb-var-main">
                    <span className="sim-binding-key">{row.key}</span>
                    <span className={'v03-pill ' + (row.kind === 'fact' ? 'accent' : 'gold')}>
                      {row.kind === 'fact' ? '正史' : '沙盒'}
                    </span>
                  </div>
                  <div className="sim-pb-var-val">
                    <b>{formatScalar(row.after, row.unit)}</b>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="sim-pb-muted">该实验未绑定变量，仅包含事件轨迹。</p>}
        </> : <>
          <div className="wrap between">
            <h4>本步变动（{groups.changed.length}）</h4>
            {groups.unchanged.length > 0 && (
              <button
                type="button"
                className="quiet sim-pb-mini-btn"
                aria-expanded={showUnchanged}
                onClick={() => setShowUnchanged(v => !v)}
              >
                {showUnchanged ? `收起未变动（${groups.unchanged.length}）` : `展开未变动（${groups.unchanged.length}）`}
              </button>
            )}
          </div>

          {groups.changed.length > 0 ? (
            <ul className="sim-pb-var-list">
              {groups.changed.map(row => (
                <li key={row.key} className="sim-pb-var-row changed">
                  <div className="sim-pb-var-main">
                    <span className="sim-binding-key">{row.key}</span>
                    <span className={'v03-pill ' + (row.kind === 'fact' ? 'accent' : 'gold')}>
                      {row.kind === 'fact' ? '正史' : '沙盒'}
                    </span>
                    {row.entityId && onOpenEntity && (
                      <button type="button" className="quiet sim-pb-mini-btn" onClick={() => onOpenEntity(row.entityId!)}>
                        查看资料
                      </button>
                    )}
                  </div>
                  <div className="sim-pb-var-val">
                    <span className="sim-pb-before">{formatScalar(row.before, row.unit)}</span>
                    <span aria-hidden="true"> → </span>
                    <b>{formatScalar(row.after, row.unit)}</b>
                    {row.deltaText && (
                      <span className={'sim-pb-delta ' + (row.delta! > 0 ? 'pos' : 'neg')}>{row.deltaText}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sim-pb-muted">
              {model.orderedBindings.length ? '本步无变量净变化，全部变量保持上一步的值。' : '该实验未绑定变量。'}
            </p>
          )}

          {showUnchanged && groups.unchanged.length > 0 && (
            <div className="sim-pb-unchanged-box" aria-label="本步未变动变量">
              <h5>未变动变量（{groups.unchanged.length}）</h5>
              <ul className="sim-pb-var-list compact">
                {groups.unchanged.map(row => (
                  <li key={row.key} className="sim-pb-var-row">
                    <span className="sim-binding-key">{row.key}</span>
                    <span className="sim-pb-var-val">{formatScalar(row.after, row.unit)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>}
      </div>

      <div className="sim-pb-side-stack">
        <div className="sim-pb-panel" aria-label="本步事件">
          <h4>本步事件（{frame.events.length}）</h4>
          {frame.events.length ? (
            <ul className="sim-pb-event-list">
              {frame.events.map((ev, i) => (
                <li key={i} className="sim-pb-event-item">
                  <div className="wrap">
                    <span className="v03-pill gold">事件</span>
                    <b>{ev.title}</b>
                  </div>
                  {ev.rule && <small>来源规则：{ev.rule}</small>}
                  {ev.description && <p>{ev.description}</p>}
                </li>
              ))}
            </ul>
          ) : <p className="sim-pb-muted">本步暂无事件。</p>}
        </div>

        <div className="sim-pb-panel" aria-label="关键拐点目录">
          <div className="wrap between">
            <h4>关键拐点目录（{model.pins.length}）</h4>
            <small>键盘 [ / ] 快速切换</small>
          </div>
          {model.pins.length ? (
            <ul className="sim-pb-pin-dir">
              {model.pins.map((pin: StepPin) => {
                const active = pin.step === safeStep
                return <li key={pin.step}>
                  <button
                    type="button"
                    className={'sim-pb-dir-btn' + (active ? ' active' : '')}
                    aria-current={active ? 'step' : undefined}
                    onClick={() => jumpToStep(pin.step)}
                  >
                    <span className="sim-pb-dir-step">
                      <PinGlyph kind={pin.primaryKind} size={11} /> 第 {pin.step} 步
                    </span>
                    <span className="sim-pb-dir-label">{pin.shortLabel}</span>
                  </button>
                </li>
              })}
            </ul>
          ) : <p className="sim-pb-muted">全程无额外拐点。</p>}
        </div>
      </div>
    </div>

    {/* Footer bar */}
    <div className="sim-pb-foot">
      <small>
        当前状态：{runStateLabels[run.state]} · 回放仅读取当前记录，不创建新运行、不修改世界历史。
      </small>
      <div className="wrap">
        {run.state === 'accepted' && onJumpToReceipt && (
          <button type="button" onClick={onJumpToReceipt}>查看已采纳收据</button>
        )}
        {run.state === 'pending' && onJumpToApproval && (
          <button type="button" className="primary" onClick={onJumpToApproval}>查看差异与采纳</button>
        )}
        <button type="button" className="quiet" onClick={onClose}>返回原记录</button>
      </div>
    </div>
  </section>
}
