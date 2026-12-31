import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import { RemoteStatus, timeText } from '../history/common'
import { buildComparisonModel, scalarAtTick } from './compare'
import type { ComparisonModel } from './compare'
import { formatSignedDelta } from './playback'
import { PlaybackTrajectoryChart } from './playback-panel'
import { formatScalar, mergePagedItems, runStateLabels } from './types'
import type { ExperimentDetail, ExperimentSummary, PageResult, ReproduceResult, RunDetail, RunOverview } from './types'

const COMPARE_COLORS = [
  '#1F6E6A', '#D1823C', '#C45A73', '#496E9B', '#6A587B',
  '#4F8A64', '#A86E3B', '#7C5A8F',
]

function OverlayComparisonChart({
  model,
  calendar,
  selectedKeys,
  cursorTickIndex,
  onSelectTickIndex,
  onToggleKey,
}: {
  model: ComparisonModel
  calendar: WorldCalendar
  selectedKeys: string[]
  cursorTickIndex: number
  onSelectTickIndex: (idx: number) => void
  onToggleKey: (key: string) => void
}) {
  const { ticks, comparableNumericKeys, modelA, modelB, firstDivergence } = model
  if (!comparableNumericKeys.length || !ticks.length) {
    return <p className="sim-ab-empty">两侧没有同名称、同单位的数值变量可供叠图对照，可在下方逐项查看明细。</p>
  }

  const activeKeys = selectedKeys.filter(k => comparableNumericKeys.includes(k))
  const shownKeys = activeKeys.length ? activeKeys : [comparableNumericKeys[0]!]

  const width = 620
  const height = 228
  const padL = 52
  const padR = 20
  const padT = 20
  const padB = 34
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const allVals: number[] = []
  for (const key of shownKeys) {
    for (const row of ticks) {
      const va = scalarAtTick(modelA, row.stepA, key)
      const vb = scalarAtTick(modelB, row.stepB, key)
      if (typeof va === 'number') allVals.push(va)
      if (typeof vb === 'number') allVals.push(vb)
    }
  }
  const minVal = allVals.length ? Math.min(...allVals) : 0
  const maxVal = allVals.length ? Math.max(...allVals) : 1
  const span = maxVal - minVal || 1

  const xOf = (idx: number) => padL + (ticks.length <= 1 ? plotW / 2 : (idx / (ticks.length - 1)) * plotW)
  const yOf = (val: number) => padT + plotH - ((val - minVal) / span) * plotH

  const clampedIdx = Math.max(0, Math.min(ticks.length - 1, cursorTickIndex))
  const cursorX = xOf(clampedIdx)
  const divergeIdx = firstDivergence ? ticks.findIndex(t => t.tick === firstDivergence.tick) : -1
  const endIdxA = ticks.findIndex(t => t.tick === model.endTickA)
  const endIdxB = ticks.findIndex(t => t.tick === model.endTickB)

  function buildPolyline(side: 'A' | 'B', key: string): { points: string; endPt?: { x: number; y: number } } {
    const pts: { x: number; y: number }[] = []
    for (let i = 0; i < ticks.length; i++) {
      const row = ticks[i]!
      const val = side === 'A'
        ? scalarAtTick(modelA, row.stepA, key)
        : scalarAtTick(modelB, row.stepB, key)
      if (typeof val === 'number') {
        pts.push({ x: xOf(i), y: yOf(val) })
      }
    }
    return {
      points: pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
      endPt: pts[pts.length - 1],
    }
  }

  return <div className="sim-chart-box" aria-label="A/B 推演叠加走势图">
    <div className="wrap between" style={{ marginBottom: 8 }}>
      <b>A/B 同步叠加曲线（A 实线 · B 虚线）</b>
      <small>
        刻度 {ticks[0]!.tick} → {ticks[ticks.length - 1]!.tick}（共 {ticks.length} 个刻度点）
      </small>
    </div>

    <div className="sim-pb-series-bar" role="group" aria-label="选择对比变量曲线">
      {comparableNumericKeys.map((key, idx) => {
        const color = COMPARE_COLORS[idx % COMPARE_COLORS.length]!
        const active = shownKeys.includes(key)
        return <button
          key={key}
          type="button"
          className={'sim-pb-series-chip' + (active ? ' active' : '')}
          aria-pressed={active}
          onClick={() => onToggleKey(key)}
        >
          <span className="sim-pb-series-dot" style={{ background: color }} aria-hidden="true" />
          <span>{key}</span>
        </button>
      })}
    </div>

    <svg className="sim-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="A 与 B 推演对比曲线">
      {[0, 0.5, 1].map(ratio => {
        const y = padT + plotH * (1 - ratio)
        const val = minVal + span * ratio
        return <g key={ratio}>
          <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="var(--line)" strokeDasharray="3 3" />
          <text x={padL - 8} y={y + 4} textAnchor="end" fontSize="10.5" fill="var(--muted)">
            {Number(val.toFixed(2))}
          </text>
        </g>
      })}

      {divergeIdx >= 0 && (
        <g>
          <line
            x1={xOf(divergeIdx)}
            y1={padT}
            x2={xOf(divergeIdx)}
            y2={height - padB}
            stroke="var(--gold)"
            strokeWidth="1.8"
            strokeDasharray="2 3"
          />
          <text x={xOf(divergeIdx)} y={padT - 5} textAnchor="middle" fontSize="10" fill="var(--gold-ink)" fontWeight="700">
            首次分歧
          </text>
        </g>
      )}

      <line
        x1={cursorX}
        y1={padT}
        x2={cursorX}
        y2={height - padB}
        stroke="var(--accent)"
        strokeWidth="1.8"
      />

      {shownKeys.map(key => {
        const colorIdx = Math.max(0, comparableNumericKeys.indexOf(key))
        const color = COMPARE_COLORS[colorIdx % COMPARE_COLORS.length]!
        const polyA = buildPolyline('A', key)
        const polyB = buildPolyline('B', key)
        return <g key={key}>
          {polyA.points && (
            <polyline fill="none" stroke={color} strokeWidth="2.5" points={polyA.points} />
          )}
          {polyB.points && (
            <polyline fill="none" stroke={color} strokeWidth="2.2" strokeDasharray="6 4" opacity="0.88" points={polyB.points} />
          )}
          {polyA.endPt && (
            <circle cx={polyA.endPt.x} cy={polyA.endPt.y} r="4.5" fill={color} stroke="var(--surface)" strokeWidth="1.6" />
          )}
          {polyB.endPt && (
            <rect
              x={polyB.endPt.x - 4}
              y={polyB.endPt.y - 4}
              width="8"
              height="8"
              transform={`rotate(45 ${polyB.endPt.x} ${polyB.endPt.y})`}
              fill="var(--surface)"
              stroke={color}
              strokeWidth="2"
            />
          )}
        </g>
      })}

      {/* Clickable hit columns per tick */}
      {ticks.map((row, idx) => {
        const cx = xOf(idx)
        const colW = ticks.length <= 1 ? plotW : Math.max(10, plotW / (ticks.length - 1))
        return <rect
          key={row.tick}
          x={cx - colW / 2}
          y={padT}
          width={colW}
          height={plotH}
          fill="transparent"
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectTickIndex(idx)}
        />
      })}

      <text x={padL} y={height - 10} fontSize="10.5" fill="var(--muted)">
        起点（刻度 {ticks[0]!.tick}）
      </text>
      <text x={width - padR} y={height - 10} textAnchor="end" fontSize="10.5" fill="var(--muted)">
        终点（刻度 {ticks[ticks.length - 1]!.tick}）
      </text>
    </svg>

    <div className="wrap sim-ab-legend">
      <span><b>━━ ●</b> A 侧实线（终点 {endIdxA >= 0 ? timeText(calendar, model.endTickA, calendar.levels.length - 1) : '—'}）</span>
      <span><b>╌╌ ◇</b> B 侧虚线（终点 {endIdxB >= 0 ? timeText(calendar, model.endTickB, calendar.levels.length - 1) : '—'}）</span>
      {firstDivergence && (
        <span className="v03-pill gold">
          首次分歧：刻度 {firstDivergence.tick}（{firstDivergence.keys.join('、')}）
        </span>
      )}
    </div>
  </div>
}

export function SimulationComparePanel({
  root,
  calendar,
  expA,
  runA,
  runsOfExpA,
  runsOfExpANextOffset = null,
  onLoadMoreRunsA,
  experiments,
  experimentsNextOffset = null,
  onLoadMoreExperiments,
  branchName,
  restoredElsewhere = false,
  onClose,
  onJumpToSide,
}: {
  root: string
  calendar: WorldCalendar
  expA: ExperimentDetail
  runA: RunDetail
  runsOfExpA: RunOverview[]
  runsOfExpANextOffset?: number | null
  onLoadMoreRunsA?: () => void
  experiments: ExperimentSummary[]
  experimentsNextOffset?: number | null
  onLoadMoreExperiments?: () => void
  branchName: (id: string) => string
  restoredElsewhere?: boolean
  onClose: () => void
  onJumpToSide: (experimentId: string, runId: string) => void
}) {
  const defaultBRunId = runsOfExpA.find(r => r.id !== runA.id)?.id ?? ''
  const [bExpId, setBExpId] = useState(expA.id)
  const [bRunId, setBRunId] = useState(defaultBRunId)
  const [bExpDetail, setBExpDetail] = useState<ExperimentDetail | undefined>(() => (bExpId === expA.id ? expA : undefined))
  const [bRuns, setBRuns] = useState<RunOverview[]>(() => (bExpId === expA.id ? runsOfExpA : []))
  const [bRunsNextOffset, setBRunsNextOffset] = useState<number | null>(() => (bExpId === expA.id ? runsOfExpANextOffset : null))
  const [bRunsLoadingMore, setBRunsLoadingMore] = useState(false)
  const [bRunDetail, setBRunDetail] = useState<RunDetail | undefined>(undefined)
  const [bExpLoading, setBExpLoading] = useState(false)
  const [bRunLoading, setBRunLoading] = useState(false)
  const [bError, setBError] = useState('')
  const bLoading = bExpLoading || bRunLoading
  const [bRetryNonce, setBRetryNonce] = useState(0)
  const [cursorIdx, setCursorIdx] = useState(0)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [sideKeysA, setSideKeysA] = useState<string[]>([])
  const [sideKeysB, setSideKeysB] = useState<string[]>([])
  const [sideStepA, setSideStepA] = useState(0)
  const [sideStepB, setSideStepB] = useState(0)
  const [reproA, setReproA] = useState<ReproduceResult | null>(null)
  const [reproB, setReproB] = useState<ReproduceResult | null>(null)
  const [reproBusy, setReproBusy] = useState<'A' | 'B' | null>(null)
  const [reproError, setReproError] = useState('')
  const expReqRef = useRef(0)
  const runReqRef = useRef(0)
  const reproReqRef = useRef(0)

  useEffect(() => {
    reproReqRef.current += 1
    setReproA(null)
    setReproError('')
  }, [expA.id, runA.id])

  // Keep same-exp B list synced when expA changes; cancel in-flight stale requests cleanly
  useEffect(() => {
    const reqId = ++expReqRef.current
    setBRunsLoadingMore(false)
    if (bExpId === expA.id) {
      setBExpLoading(false)
      setBError('')
      setBExpDetail(expA)
      setBRuns(runsOfExpA)
      setBRunsNextOffset(runsOfExpANextOffset)
      setBRunId(prev => runsOfExpA.some(r => r.id === prev) ? prev : (runsOfExpA.find(r => r.id !== runA.id)?.id ?? ''))
      return () => { expReqRef.current += 1 }
    }
    const controller = new AbortController()
    setBExpLoading(true)
    setBError('')
    setBExpDetail(undefined)
    setBRuns([])
    setBRunsNextOffset(null)
    setBRunId('')
    setBRunDetail(undefined)
    Promise.all([
      request<ExperimentDetail>(`${root}/v04/experiments/${bExpId}`, 'GET', undefined, { signal: controller.signal }),
      request<PageResult<RunOverview>>(`${root}/v04/experiments/${bExpId}/runs?limit=50&offset=0`, 'GET', undefined, { signal: controller.signal }),
    ]).then(([detail, page]) => {
      if (reqId !== expReqRef.current) return
      setBExpDetail(detail)
      setBRuns(page.items)
      setBRunsNextOffset(page.nextOffset)
      setBRunId(page.items[0]?.id ?? '')
      setBExpLoading(false)
    }, err => {
      if (reqId !== expReqRef.current || controller.signal.aborted) return
      setBError(err instanceof Error ? err.message : '读取 B 侧实验失败')
      setBExpLoading(false)
    })
    return () => {
      expReqRef.current += 1
      controller.abort()
    }
  }, [root, bExpId, expA, runsOfExpA, runsOfExpANextOffset, runA.id, bRetryNonce])

  async function loadMoreBRuns() {
    if (bRunsNextOffset === null || bRunsLoadingMore) return
    if (bExpId === expA.id) {
      onLoadMoreRunsA?.()
      return
    }
    const reqId = expReqRef.current
    const offset = bRunsNextOffset
    setBRunsLoadingMore(true)
    try {
      const page = await request<PageResult<RunOverview>>(`${root}/v04/experiments/${bExpId}/runs?limit=50&offset=${offset}`)
      if (reqId !== expReqRef.current) return
      setBRuns(prev => mergePagedItems(prev, page.items, true))
      setBRunsNextOffset(page.nextOffset)
    } catch (err) {
      if (reqId !== expReqRef.current) return
      setBError(err instanceof Error ? err.message : '加载更多 B 侧运行失败')
    } finally {
      if (reqId === expReqRef.current) setBRunsLoadingMore(false)
    }
  }

  const bRunInList = bRuns.some(r => r.id === bRunId)

  // Fetch B run detail only when bRunId belongs to currently loaded bExpDetail
  useEffect(() => {
    const reqId = ++runReqRef.current
    reproReqRef.current += 1
    setReproB(null)
    setReproError('')
    if (!bExpId || !bRunId || bExpDetail?.id !== bExpId || !bRunInList) {
      setBRunDetail(undefined)
      setBRunLoading(false)
      return () => { runReqRef.current += 1 }
    }
    if (bExpId === expA.id && bRunId === runA.id) {
      setBRunDetail(runA)
      setBError('')
      setBRunLoading(false)
      return () => { runReqRef.current += 1 }
    }
    const controller = new AbortController()
    setBRunLoading(true)
    setBRunDetail(undefined)
    setBError('')
    request<RunDetail>(`${root}/v04/experiments/${bExpId}/runs/${bRunId}`, 'GET', undefined, { signal: controller.signal }).then(detail => {
      if (reqId !== runReqRef.current) return
      setBRunDetail(detail)
      setBRunLoading(false)
    }, err => {
      if (reqId !== runReqRef.current || controller.signal.aborted) return
      setBRunDetail(undefined)
      setBError(err instanceof Error ? err.message : '读取 B 侧运行详情失败')
      setBRunLoading(false)
    })
    return () => {
      runReqRef.current += 1
      controller.abort()
    }
  }, [root, bExpId, bRunId, bExpDetail?.id, bRunInList, expA.id, runA, bRetryNonce])

  const comparison = useMemo(() => {
    if (!bExpDetail || !bRunDetail || bExpDetail.id !== bExpId || bRunDetail.id !== bRunId || bError) return null
    return buildComparisonModel(expA, runA, bExpDetail, bRunDetail, branchName)
  }, [expA, runA, bExpDetail, bRunDetail, bExpId, bRunId, bError, branchName])

  const model = comparison?.ok ? comparison.model : null

  useEffect(() => {
    if (!model) return
    setSelectedKeys(model.comparableNumericKeys.slice(0, 4))
    setSideKeysA(model.modelA.defaultChartKeys)
    setSideKeysB(model.modelB.defaultChartKeys)
    const initIdx = model.firstDivergence
      ? Math.max(0, model.ticks.findIndex(t => t.tick === model.firstDivergence!.tick))
      : Math.max(0, model.ticks.length - 1)
    setCursorIdx(initIdx)
    setSideStepA(model.modelA.lastStep)
    setSideStepB(model.modelB.lastStep)
  }, [model?.expA.id, model?.runA.id, model?.expB.id, model?.runB.id])

  async function verifyReproduce(side: 'A' | 'B') {
    if (restoredElsewhere || reproBusy) return
    const targetExp = side === 'A' ? expA : bExpDetail
    const targetRun = side === 'A' ? runA : bRunDetail
    if (!targetExp || !targetRun) return
    const reqId = ++reproReqRef.current
    setReproBusy(side)
    setReproError('')
    try {
      const res = await request<ReproduceResult>(`${root}/v04/experiments/${targetExp.id}/runs/${targetRun.id}/reproduce`)
      if (reqId !== reproReqRef.current) return
      if (side === 'A') setReproA(res)
      else setReproB(res)
    } catch (err) {
      if (reqId !== reproReqRef.current) return
      setReproError(err instanceof Error ? err.message : `复算校验 ${side} 侧失败`)
    } finally {
      if (reqId === reproReqRef.current) setReproBusy(null)
    }
  }

  const currentTickRow = model && model.ticks[Math.max(0, Math.min(model.ticks.length - 1, cursorIdx))]

  return <section className="v03-card sim-ab-panel" aria-label="A/B 两次推演对照">
    <div className="wrap between">
      <div>
        <h3 style={{ margin: 0 }}>两次推演 A/B 对照</h3>
        <small>直接比较已保存运行结果，零复算、零合并采纳；关闭后完整保留原选中运行与草稿。</small>
      </div>
      <button type="button" onClick={onClose}>关闭 A/B 对比</button>
    </div>

    <div className="sim-ab-pickers">
      <div className="v03-card-alt">
        <span className="v03-pill accent">A 侧（当前选中）</span>
        <b>{expA.title}</b>
        <small>
          {runStateLabels[runA.state]} · {runA.builtinKey ? `模板 ${runA.builtinKey}` : '自定义/手动'} · 种子 {runA.config.seed} · {runA.trace.executionSteps}/{runA.config.steps} 步
        </small>
      </div>
      <div className="v03-card-alt">
        <span className="v03-pill gold">B 侧（可同实验或跨实验配对）</span>
        <div className="sim-ab-b-fields">
          <label>选择 B 侧实验
            <select aria-label="选择 B 侧实验" value={bExpId} onChange={e => {
              setBExpId(e.target.value)
              setBRunId('')
              setBRunDetail(undefined)
              setBError('')
            }}>
              {experiments.map(exp => (
                <option key={exp.id} value={exp.id}>{exp.title}{exp.id === expA.id ? '（当前实验）' : ''}</option>
              ))}
            </select>
          </label>
          {experimentsNextOffset !== null && onLoadMoreExperiments && (
            <button type="button" className="quiet" onClick={onLoadMoreExperiments}>
              加载更多 B 侧实验
            </button>
          )}
          <label>选择 B 侧运行
            <select aria-label="选择 B 侧运行" value={bRunId} onChange={e => {
              setBRunId(e.target.value)
              setBRunDetail(undefined)
              setBError('')
            }} disabled={!bRuns.length}>
              <option value="">{bRuns.length ? '请选择一次已保存运行' : '该实验暂无运行'}</option>
              {bRuns.map((r, idx) => (
                <option key={r.id} value={r.id}>
                  #{idx + 1} · {runStateLabels[r.state]} · {r.builtinKey ?? (r.ruleVersionId ? '规则集' : '手动/内联')}{r.id === runA.id && bExpId === expA.id ? '（与 A 相同）' : ''}
                </option>
              ))}
            </select>
          </label>
          {bRunsNextOffset !== null && (
            <button type="button" className="quiet" disabled={bRunsLoadingMore} onClick={() => void loadMoreBRuns()}>
              {bRunsLoadingMore ? '加载更多 B 侧运行中…' : '加载更多 B 侧运行'}
            </button>
          )}
        </div>
      </div>
    </div>

    {bError && <RemoteStatus error={bError} ready={false} retry={() => setBRetryNonce(n => n + 1)} />}
    {bLoading && <p role="status">正在读取 B 侧运行记录…</p>}
    {!bLoading && !bError && !bRunId && (
      <p>请在上方选择 B 侧的一次已保存推演运行（可在同一实验内再跑一次不同参数，或跨实验选择另一条运行）。</p>
    )}
    {comparison && !comparison.ok && (
      <div role="alert" className="warning">{comparison.reason}</div>
    )}

    {model && <>
      {model.axisMismatchReason && (
        <div role="status" className="warning">{model.axisMismatchReason}</div>
      )}

      <details open>
        <summary>基线与条件对照（共 {model.metaRows.filter(r => !r.same).length} 项不同）</summary>
        <div className="sim-table-wrap" style={{ marginTop: 8 }}>
          <table className="sim-diff-table sim-ab-meta-table">
            <thead>
              <tr>
                <th>对照维度</th>
                <th>A 侧</th>
                <th>B 侧</th>
              </tr>
            </thead>
            <tbody>
              {model.metaRows.map(row => (
                <tr key={row.label} data-diff={!row.same ? 'true' : undefined}>
                  <td><b>{row.label}</b></td>
                  <td>{row.a}</td>
                  <td>{row.b}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      {model.axisMode === 'overlay' ? <>
        <OverlayComparisonChart
          model={model}
          calendar={calendar}
          selectedKeys={selectedKeys}
          cursorTickIndex={cursorIdx}
          onSelectTickIndex={setCursorIdx}
          onToggleKey={key => setSelectedKeys(prev => {
            if (prev.includes(key)) {
              return prev.length > 1 ? prev.filter(k => k !== key) : prev
            }
            return [...prev, key]
          })}
        />

        {currentTickRow && (
          <div className="v03-card-alt sim-ab-cursor-box">
            <div className="wrap between">
              <div>
                <b>
                  当前对标时刻：{timeText(calendar, currentTickRow.tick, calendar.levels.length - 1)}（刻度 {currentTickRow.tick}）
                </b>
                <small>
                  A 侧：{currentTickRow.stepA !== null ? `第 ${currentTickRow.stepA} 步` : '无该步（已超出 A 侧实际区间）'} ·
                  B 侧：{currentTickRow.stepB !== null ? `第 ${currentTickRow.stepB} 步` : '无该步（已超出 B 侧实际区间）'}
                </small>
              </div>
              {model.firstDivergence && (
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    const idx = model.ticks.findIndex(t => t.tick === model.firstDivergence!.tick)
                    if (idx >= 0) setCursorIdx(idx)
                  }}
                >
                  跳至首次分歧（刻度 {model.firstDivergence.tick}）
                </button>
              )}
            </div>

            <input
              type="range"
              className="sim-pb-range"
              aria-label="同步对比时间游标"
              min={0}
              max={Math.max(0, model.ticks.length - 1)}
              step={1}
              value={Math.max(0, Math.min(model.ticks.length - 1, cursorIdx))}
              onChange={e => setCursorIdx(Number(e.target.value))}
            />

            <div className="sim-table-wrap">
              <table className="sim-diff-table" aria-label="A/B 当前刻度双值对照">
                <thead>
                  <tr>
                    <th>变量</th>
                    <th>A 侧值</th>
                    <th>B 侧值</th>
                    <th>B 相对 A 差异</th>
                  </tr>
                </thead>
                <tbody>
                  {model.variables.map(spec => {
                    const va = spec.inA ? scalarAtTick(model.modelA, currentTickRow.stepA, spec.key) : undefined
                    const vb = spec.inB ? scalarAtTick(model.modelB, currentTickRow.stepB, spec.key) : undefined
                    const aText = !spec.inA ? '未绑定' : va === undefined ? '无该步' : formatScalar(va, spec.unitA)
                    const bText = !spec.inB ? '未绑定' : vb === undefined ? '无该步' : formatScalar(vb, spec.unitB)
                    let diffCell = '—'
                    if (spec.unitMismatch) diffCell = `单位不同（${spec.unitA || '无'} vs ${spec.unitB || '无'}）`
                    else if (spec.unitUnverified) diffCell = '不可比（跨实验未标单位）'
                    else if (spec.typeMismatch) diffCell = '类型不同'
                    else if (va === undefined || vb === undefined) diffCell = '不可比（缺步）'
                    else if (typeof va === 'number' && typeof vb === 'number') {
                      const d = vb - va
                      diffCell = d === 0 ? '一致' : `${formatSignedDelta(d)}${spec.unitA ? ' ' + spec.unitA : ''}`
                    } else {
                      diffCell = va === vb ? '一致' : '值不同'
                    }
                    const isDifferent = va !== undefined && vb !== undefined && va !== vb && !spec.unitMismatch && !spec.unitUnverified && !spec.typeMismatch
                    return <tr key={spec.key} data-diff={isDifferent ? 'true' : undefined}>
                      <td><span className="sim-binding-key">{spec.key}</span></td>
                      <td>{aText}</td>
                      <td>{bText}</td>
                      <td>{diffCell}</td>
                    </tr>
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </> : (
        <div className="sim-ab-side-by-side" aria-label="A/B 并排对照">
          <div className="v03-card-alt">
            <b>A 侧独立轨迹：{expA.title}（第 {sideStepA} / {model.modelA.lastStep} 步）</b>
            <PlaybackTrajectoryChart
              model={model.modelA}
              calendar={calendar}
              currentStep={sideStepA}
              selectedKeys={sideKeysA}
              onToggleKey={key => setSideKeysA(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])}
              onSelectPreset={mode => setSideKeysA(
                mode === 'all'
                  ? model.modelA.numericKeys
                  : (model.modelA.changingNumericKeys.length ? model.modelA.changingNumericKeys : model.modelA.defaultChartKeys),
              )}
              onStepSelect={setSideStepA}
            />
            <input
              type="range"
              className="sim-pb-range"
              aria-label="A 侧独立步进"
              min={0}
              max={model.modelA.lastStep}
              value={sideStepA}
              onChange={e => setSideStepA(Number(e.target.value))}
            />
            <ul className="sim-pb-var-list compact" aria-label="A 侧当前步变量值">
              {expA.bindings.map(b => {
                const v = scalarAtTick(model.modelA, sideStepA, b.key)
                return <li key={b.key} className="sim-pb-var-row">
                  <span className="sim-binding-key">{b.key}</span>
                  <span className="sim-pb-var-val">{v === undefined ? '无该步' : formatScalar(v, b.unit)}</span>
                </li>
              })}
            </ul>
          </div>
          <div className="v03-card-alt">
            <b>B 侧独立轨迹：{model.expB.title}（第 {sideStepB} / {model.modelB.lastStep} 步）</b>
            <PlaybackTrajectoryChart
              model={model.modelB}
              calendar={calendar}
              currentStep={sideStepB}
              selectedKeys={sideKeysB}
              onToggleKey={key => setSideKeysB(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])}
              onSelectPreset={mode => setSideKeysB(
                mode === 'all'
                  ? model.modelB.numericKeys
                  : (model.modelB.changingNumericKeys.length ? model.modelB.changingNumericKeys : model.modelB.defaultChartKeys),
              )}
              onStepSelect={setSideStepB}
            />
            <input
              type="range"
              className="sim-pb-range"
              aria-label="B 侧独立步进"
              min={0}
              max={model.modelB.lastStep}
              value={sideStepB}
              onChange={e => setSideStepB(Number(e.target.value))}
            />
            <ul className="sim-pb-var-list compact" aria-label="B 侧当前步变量值">
              {model.expB.bindings.map(b => {
                const v = scalarAtTick(model.modelB, sideStepB, b.key)
                return <li key={b.key} className="sim-pb-var-row">
                  <span className="sim-binding-key">{b.key}</span>
                  <span className="sim-pb-var-val">{v === undefined ? '无该步' : formatScalar(v, b.unit)}</span>
                </li>
              })}
            </ul>
          </div>
        </div>
      )}

      {reproError && <p role="alert" className="warning">{reproError}</p>}
      {(reproA || reproB) && (
        <div className="wrap" role="status">
          {reproA && (
            <span className={'v03-pill ' + (reproA.matches ? 'accent' : 'crimson')}>
              A 侧复算：{reproA.matches ? '一致' : '不一致'}
            </span>
          )}
          {reproB && (
            <span className={'v03-pill ' + (reproB.matches ? 'accent' : 'crimson')}>
              B 侧复算：{reproB.matches ? '一致' : '不一致'}
            </span>
          )}
        </div>
      )}

      <div className="wrap between">
        <div className="wrap">
          <button type="button" className="quiet" disabled={restoredElsewhere || reproBusy !== null} onClick={() => void verifyReproduce('A')}>
            {reproBusy === 'A' ? '校验 A 中…' : '核验 A 复算'}
          </button>
          <button type="button" className="quiet" disabled={restoredElsewhere || reproBusy !== null} onClick={() => void verifyReproduce('B')}>
            {reproBusy === 'B' ? '校验 B 中…' : '核验 B 复算'}
          </button>
        </div>
        <div className="wrap">
          <button type="button" onClick={() => onJumpToSide(expA.id, runA.id)}>
            回到 A 侧原审批页
          </button>
          <button type="button" className="primary" onClick={() => onJumpToSide(model.expB.id, model.runB.id)}>
            切至 B 侧原审批页
          </button>
        </div>
      </div>
    </>}
  </section>
}
