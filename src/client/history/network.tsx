import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'

export interface NetworkLink {
  id: string
  source: string
  target: string
  caption: string
  directed: boolean
  pending?: boolean
  sliceStatus?: 'added' | 'ended' | 'unchanged'
}

interface Point { x: number; y: number }

const WIDTH = 720
const HEIGHT = 420
const CX = WIDTH / 2
const CY = HEIGHT / 2
const LIMIT = 32

function initialPositions(ids: string[]): Record<string, Point> {
  const pos: Record<string, Point> = {}
  const n = ids.length
  if (n === 1) {
    pos[ids[0]!] = { x: CX, y: CY }
    return pos
  }
  if (n === 2) {
    pos[ids[0]!] = { x: CX - 155, y: CY }
    pos[ids[1]!] = { x: CX + 155, y: CY }
    return pos
  }
  if (n <= 10) {
    const rx = Math.min(250, 120 + n * 16)
    const ry = Math.min(148, 86 + n * 8)
    ids.forEach((id, idx) => {
      const angle = -Math.PI / 2 + (Math.PI * 2 * idx) / n
      pos[id] = { x: CX + rx * Math.cos(angle), y: CY + ry * Math.sin(angle) }
    })
    return pos
  }
  const innerCount = Math.min(8, Math.ceil(n * 0.35))
  const outerCount = n - innerCount
  ids.forEach((id, idx) => {
    if (idx < innerCount) {
      const angle = -Math.PI / 2 + (Math.PI * 2 * idx) / innerCount
      pos[id] = { x: CX + 125 * Math.cos(angle), y: CY + 76 * Math.sin(angle) }
    } else {
      const o = idx - innerCount
      const angle = -Math.PI / 2 + (Math.PI * 2 * o) / outerCount + Math.PI / outerCount
      pos[id] = { x: CX + 275 * Math.cos(angle), y: CY + 158 * Math.sin(angle) }
    }
  })
  return pos
}

function clampText(text: string, max: number) {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text
}

function estimateWidth(text: string, unit = 12) {
  let w = 0
  for (const ch of text) w += ch.charCodeAt(0) > 255 ? unit : unit * 0.62
  return Math.max(28, Math.ceil(w + 14))
}

export function Network({ links, label, title, open, inactiveNodes, stableIds }: {
  links: NetworkLink[]
  label: (id: string) => string
  title: string
  open: (id: string) => void
  inactiveNodes?: ReadonlySet<string>
  stableIds?: readonly string[]
}) {
  const arrowId = useId()
  const arrowHiId = useId()
  const svgRef = useRef<SVGSVGElement>(null)

  const ids = useMemo(() => {
    const raw = [...new Set(links.flatMap(item => [item.source, item.target]))]
    if (stableIds && stableIds.length) {
      const order = new Map(stableIds.map((id, idx) => [id, idx]))
      raw.sort((a, b) => (order.get(a) ?? 999999) - (order.get(b) ?? 999999) || a.localeCompare(b))
    }
    return raw.slice(0, LIMIT)
  }, [links, stableIds])
  const idSig = ids.join('|')

  const [positions, setPositions] = useState<Record<string, Point>>(() => initialPositions(ids))
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 })
  const viewRef = useRef(view)
  viewRef.current = view
  const [hovered, setHovered] = useState<string | null>(null)
  const [draggingNode, setDraggingNode] = useState<string | null>(null)
  const [panning, setPanning] = useState(false)

  const dragState = useRef<{
    kind: 'node' | 'pan'
    id?: string
    startX: number
    startY: number
    origX: number
    origY: number
    moved: boolean
  } | null>(null)

  useEffect(() => {
    setPositions(prev => {
      const base = initialPositions(ids)
      const next: Record<string, Point> = {}
      for (const id of ids) next[id] = prev[id] ?? base[id]!
      return next
    })
  }, [idSig])

  const idSet = useMemo(() => new Set(ids), [ids])
  const cropped = useMemo(
    () => links.filter(item => idSet.has(item.source) && idSet.has(item.target)),
    [links, idSet],
  )

  const neighborSet = useMemo(() => {
    if (!hovered) return null
    const set = new Set<string>([hovered])
    for (const link of cropped) {
      if (link.source === hovered) set.add(link.target)
      if (link.target === hovered) set.add(link.source)
    }
    return set
  }, [hovered, cropped])

  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    function handleWheel(e: WheelEvent) {
      e.preventDefault()
      const rect = svg?.getBoundingClientRect()
      if (!rect || !rect.width || !rect.height) return
      const sx = ((e.clientX - rect.left) / rect.width) * WIDTH
      const sy = ((e.clientY - rect.top) / rect.height) * HEIGHT
      const factor = e.deltaY < 0 ? 1.12 : 0.89
      setView(v => {
        const nextScale = Math.max(0.55, Math.min(2.4, Number((v.scale * factor).toFixed(3))))
        const ratio = nextScale / v.scale
        return {
          scale: nextScale,
          x: sx - (sx - v.x) * ratio,
          y: sy - (sy - v.y) * ratio,
        }
      })
    }
    svg.addEventListener('wheel', handleWheel, { passive: false })
    return () => svg.removeEventListener('wheel', handleWheel)
  }, [idSig])

  if (!ids.length) return null

  function onSvgPointerDown(e: ReactPointerEvent<SVGSVGElement>) {
    if (e.button !== 0) return
    dragState.current = {
      kind: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      origX: view.x,
      origY: view.y,
      moved: false,
    }
    setPanning(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function onNodePointerDown(e: ReactPointerEvent<SVGGElement>, id: string) {
    if (e.button !== 0) return
    e.stopPropagation()
    const pt = positions[id] ?? { x: CX, y: CY }
    dragState.current = {
      kind: 'node',
      id,
      startX: e.clientX,
      startY: e.clientY,
      origX: pt.x,
      origY: pt.y,
      moved: false,
    }
    setDraggingNode(id)
    svgRef.current?.setPointerCapture(e.pointerId)
  }

  function onSvgPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    const state = dragState.current
    if (!state) return
    const rect = svgRef.current?.getBoundingClientRect()
    if (!rect || !rect.width || !rect.height) return
    const dxScreen = e.clientX - state.startX
    const dyScreen = e.clientY - state.startY
    if (Math.hypot(dxScreen, dyScreen) > 4) state.moved = true
    const dxSvg = (dxScreen / rect.width) * WIDTH
    const dySvg = (dyScreen / rect.height) * HEIGHT
    if (state.kind === 'pan') {
      setView(v => ({ ...v, x: state.origX + dxSvg, y: state.origY + dySvg }))
    } else if (state.kind === 'node' && state.id) {
      const nodeId = state.id
      const scale = viewRef.current.scale
      setPositions(prev => ({
        ...prev,
        [nodeId]: { x: state.origX + dxSvg / scale, y: state.origY + dySvg / scale },
      }))
    }
  }

  function onSvgPointerCancel(e: ReactPointerEvent<SVGSVGElement>) {
    dragState.current = null
    setPanning(false)
    setDraggingNode(null)
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId)
    }
  }

  function onSvgPointerUp(e: ReactPointerEvent<SVGSVGElement>) {
    const state = dragState.current
    if (!state) return
    dragState.current = null
    setPanning(false)
    setDraggingNode(null)
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId)
    }
    if (state.kind === 'node' && state.id && !state.moved) {
      open(state.id)
    }
  }

  function zoom(factor: number, centerX = CX, centerY = CY) {
    setView(v => {
      const nextScale = Math.max(0.55, Math.min(2.4, Number((v.scale * factor).toFixed(3))))
      const ratio = nextScale / v.scale
      return {
        scale: nextScale,
        x: centerX - (centerX - v.x) * ratio,
        y: centerY - (centerY - v.y) * ratio,
      }
    })
  }

  function resetView() {
    setPositions(initialPositions(ids))
    setView({ x: 0, y: 0, scale: 1 })
  }

  // Pairwise edge index so parallel/reciprocal links separate smoothly without colliding
  const pairCounts = new Map<string, number>()
  const pairSeen = new Map<string, number>()
  for (const link of cropped) {
    const pairKey = [link.source, link.target].sort().join('::')
    pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1)
  }

  return <figure className="history-network">
    <div className="network-toolbar">
      <span className="network-toolbar-title">{title}</span>
      <div className="network-controls" role="group" aria-label="图谱画布控制">
        <button type="button" onClick={() => zoom(1.18)} aria-label="放大图谱">＋</button>
        <button type="button" onClick={() => zoom(0.84)} aria-label="缩小图谱">－</button>
        <button type="button" onClick={resetView}>重置布局</button>
      </div>
    </div>
    <svg
      ref={svgRef}
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      role="img"
      aria-label={title}
      className={panning ? 'panning' : undefined}
      onPointerDown={onSvgPointerDown}
      onPointerMove={onSvgPointerMove}
      onPointerUp={onSvgPointerUp}
      onPointerCancel={onSvgPointerCancel}
    >
      <defs>
        <marker id={arrowId} viewBox="0 0 10 10" markerWidth="7" markerHeight="7" refX="8.5" refY="5" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" className="network-arrow" />
        </marker>
        <marker id={arrowHiId} viewBox="0 0 10 10" markerWidth="7.5" markerHeight="7.5" refX="8.5" refY="5" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" className="network-arrow-hi" />
        </marker>
      </defs>
      <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
        {cropped.map(link => {
          const a = positions[link.source]
          const b = positions[link.target]
          if (!a || !b) return null
          const isHi = hovered !== null && (link.source === hovered || link.target === hovered)
          const isDim = hovered !== null && !isHi
          const isSliceAdded = link.sliceStatus === 'added'
          const isSliceEnded = link.sliceStatus === 'ended'
          const marker = link.directed ? `url(#${isHi || isSliceAdded ? arrowHiId : arrowId})` : undefined

          const pairKey = [link.source, link.target].sort().join('::')
          const total = pairCounts.get(pairKey) ?? 1
          const seen = pairSeen.get(pairKey) ?? 0
          pairSeen.set(pairKey, seen + 1)

          const dxRaw = b.x - a.x
          const dyRaw = b.y - a.y
          const dist = Math.hypot(dxRaw, dyRaw) || 1
          const ux = dxRaw / dist
          const uy = dyRaw / dist
          const nx = -uy
          const ny = ux

          // Always give a gentle lateral curve (stronger for vertical/parallel edges) to keep labels clear of node text
          const curveBase = total > 1 ? (seen - (total - 1) / 2) * 44 : (Math.abs(ux) < 0.35 ? 36 : 22)
          const mx = (a.x + b.x) / 2 + nx * curveBase
          const my = (a.y + b.y) / 2 + ny * curveBase

          const isSelf = link.source === link.target
          const d = isSelf
            ? `M ${a.x - 8} ${a.y - 12} c -40 -48 56 -48 16 0`
            : `M ${a.x + ux * 15} ${a.y + uy * 15} Q ${mx} ${my} ${b.x - ux * 17} ${b.y - uy * 17}`

          // Quadratic midpoint at t=0.5
          const lx = isSelf ? a.x : 0.25 * a.x + 0.5 * mx + 0.25 * b.x
          const ly = isSelf ? a.y - 46 : 0.25 * a.y + 0.5 * my + 0.25 * b.y
          const capPrefix = isSliceAdded ? '＋' : isSliceEnded ? '×' : ''
          const cap = clampText(capPrefix + link.caption, 9)
          const pillW = estimateWidth(cap, 10.5)
          const sliceNote = isSliceAdded ? '（关系新增）' : isSliceEnded ? '（关系结束）' : ''

          return <g key={link.id}>
            <path
              d={d}
              className={
                'network-edge' +
                (link.pending ? ' pending' : '') +
                (isSliceAdded ? ' slice-added' : '') +
                (isSliceEnded ? ' slice-ended' : '') +
                (isHi ? ' highlighted' : '') +
                (isDim ? ' dimmed' : '')
              }
              markerEnd={marker}
            >
              <title>{label(link.source)} · {link.caption}{sliceNote} · {label(link.target)}</title>
            </path>
            {cropped.length <= 28 && <g className={'edge-label' + (isHi || isSliceAdded ? ' highlighted' : '') + (isDim ? ' dimmed' : '')}>
              <rect className="edge-pill-bg" x={lx - pillW / 2} y={ly - 9} width={pillW} height={18} rx={9} />
              <text className="edge-pill-text" x={lx} y={ly + 3.5} textAnchor="middle">{cap}</text>
            </g>}
          </g>
        })}
        {ids.map(id => {
          const pt = positions[id]
          if (!pt) return null
          const fullName = label(id)
          const short = clampText(fullName, 11)
          const badgeW = estimateWidth(short, 12)
          const isActive = hovered === id || draggingNode === id
          const isDim = neighborSet !== null && !neighborSet.has(id)
          const isInactive = !!inactiveNodes?.has(id)
          return <g
            key={id}
            transform={`translate(${pt.x} ${pt.y})`}
            className={
              'network-node' +
              (isActive ? ' active' : '') +
              (draggingNode === id ? ' dragging' : '') +
              (isDim ? ' dimmed' : '') +
              (isInactive ? ' slice-inactive' : '')
            }
            tabIndex={0}
            role="button"
            aria-label={isInactive ? `${fullName}（此时无生效关系，未记录生死）` : fullName}
            onPointerEnter={() => setHovered(id)}
            onPointerLeave={() => setHovered(cur => cur === id ? null : cur)}
            onFocus={() => setHovered(id)}
            onBlur={() => setHovered(cur => cur === id ? null : cur)}
            onPointerDown={e => onNodePointerDown(e, id)}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(id) }
            }}
          >
            <title>{isInactive ? `${fullName}（此前有关系，当前时刻无生效关系；未记录生死）` : fullName}</title>
            <circle r="12" className="node-ring" />
            <circle r="4.5" className="node-core" />
            <rect className="node-label-bg" x={-badgeW / 2} y={16} width={badgeW} height={20} rx={6} />
            <text className="node-label-text" x={0} y={30} textAnchor="middle">{short}</text>
          </g>
        })}
      </g>
    </svg>
    {cropped.length !== links.length && <figcaption>预览仅显示前 {LIMIT} 个节点，请使用筛选缩小范围。</figcaption>}
  </figure>
}
