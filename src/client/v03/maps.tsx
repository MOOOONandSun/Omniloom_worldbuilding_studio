import { useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { EventDetail } from '../../shared/events'
import type { Timeline } from '../../shared/history'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { request, RequestError } from '../api'
import { playCue } from '../feedback'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RemoteStatus, timeText, useRemote } from '../history/common'
import {
  buildEventParticipantArcs, buildMarkerPatchPayload, computeContentRect,
  DEFAULT_MAP_VIEWPORT, screenToNormalizedMapCoord, zoomAroundPoint,
} from './map-geometry'
import type { MapViewportState } from './map-geometry'
import { readImageAsBase64 } from './types'
import type { MapDetail, MapLayer, MapMarker, WorldMap } from './types'
import { SingleTrashPurgeDialog } from '../v11/purge-dialog'
import type { SinglePurgeTarget } from '../v11/purge-dialog'
import './v03.css'
import '../v11/v11.css'

export function MapsView({
  root, branchRoot, branchId, branchName, overview, calendar, pro, readOnly, restoredElsewhere = false, initialMapId, onOpenEntity, onOpenEvent, onOpenWorldTrash, onActiveMapChange, run,
}: {
  root: string
  branchRoot?: string
  branchId: string
  branchName: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  restoredElsewhere?: boolean
  initialMapId?: string
  onOpenEntity: (id: string) => void
  onOpenEvent?: (id: string, branchId?: string | null) => void
  onOpenWorldTrash?: () => void
  onActiveMapChange?: (id?: string) => void
  run: Run
}) {
  const effectiveBranchRoot = branchRoot ?? root
  const [refreshKey, setRefreshKey] = useState(0)
  const [showTrash, setShowTrash] = useState(false)
  const [selectedMapId, setSelectedMapId] = useState(initialMapId ?? '')
  const [filterByTime, setFilterByTime] = useState(false)
  const [viewDate, setViewDate] = useState<{ tick: number | null; precision: number; error?: string }>({
    tick: 0, precision: defaultPrecision(calendar),
  })
  const [activeLayerId, setActiveLayerId] = useState('')
  const [selectedMarkerId, setSelectedMarkerId] = useState('')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()
  const [purgeTarget, setPurgeTarget] = useState<SinglePurgeTarget>()

  // New map form
  const [creatingMap, setCreatingMap] = useState(false)
  const [newMap, setNewMap] = useState({ name: '', summary: '', width: '1200', height: '800' })
  const [editMap, setEditMap] = useState<{ name: string; summary: string; width: string; height: string }>()

  // New layer form
  const [layerOpen, setLayerOpen] = useState(false)
  const [layerForm, setLayerForm] = useState<{
    id?: string; version?: number; name: string; sortIndex: string
    hasFrom: boolean; fromTick: number | null; fromPrec: number; fromErr?: string
    hasTo: boolean; toTick: number | null; toPrec: number; toErr?: string
    image?: { mime: 'image/png' | 'image/jpeg' | 'image/webp'; base64: string } | null
    imageName?: string
  }>({
    name: '', sortIndex: '0',
    hasFrom: false, fromTick: 0, fromPrec: defaultPrecision(calendar),
    hasTo: false, toTick: 0, toPrec: defaultPrecision(calendar),
  })
  const layerFileRef = useRef<HTMLInputElement>(null)

  // Marker form
  const [markerForm, setMarkerForm] = useState<{
    id?: string; version?: number; layerId: string; label: string; note: string; entityId: string
    x: number; y: number
    hasFrom: boolean; fromTick: number | null; fromPrec: number; fromErr?: string
    hasTo: boolean; toTick: number | null; toPrec: number; toErr?: string
  }>({
    layerId: '', label: '', note: '', entityId: '', x: 0.5, y: 0.5,
    hasFrom: false, fromTick: 0, fromPrec: defaultPrecision(calendar),
    hasTo: false, toTick: 0, toPrec: defaultPrecision(calendar),
  })
  const [placingMarker, setPlacingMarker] = useState(false)

  // V1.2.3 (12.3a) Native pan/zoom viewport & drag-marker draft state
  const [viewport, setViewport] = useState<MapViewportState>(DEFAULT_MAP_VIEWPORT)
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport
  const [frameSize, setFrameSize] = useState({ width: 640, height: 420 })
  const viewportElRef = useRef<HTMLDivElement>(null)
  const [panning, setPanning] = useState(false)
  const [dragEditMode, setDragEditMode] = useState(false)
  const [dragDraft, setDragDraft] = useState<{
    marker: MapMarker
    origX: number
    origY: number
    x: number
    y: number
    outOfBounds: boolean
    saving?: boolean
    conflictLatest?: MapMarker
    restoredStale?: boolean
    error?: string
  } | null>(null)
  const [justPlacedId, setJustPlacedId] = useState<string | null>(null)
  const pointerGestureRef = useRef<{
    kind: 'pan' | 'marker'
    pointerId: number
    startX: number
    startY: number
    origTx: number
    origTy: number
    marker?: MapMarker
    moved: boolean
  } | null>(null)

  // V1.2 (12.3) Event participant arcs linkage (temporary, read-only)
  const [eventLinkOpen, setEventLinkOpen] = useState(false)
  const [linkedEventId, setLinkedEventId] = useState('')
  const [preferredArcMarker, setPreferredArcMarker] = useState<Record<string, string>>({})
  const [arcFocusEntityId, setArcFocusEntityId] = useState('')

  const listQuery = new URLSearchParams({ branchId, includeDeleted: showTrash ? '1' : '0' })
  const mapsRemote = useRemote<WorldMap[]>(`${root}/v03/maps?${listQuery}`, refreshKey)
  const maps = mapsRemote.value ?? []

  useEffect(() => {
    if (initialMapId) setSelectedMapId(initialMapId)
  }, [initialMapId])

  const effectiveMapId = maps.some(m => m.id === selectedMapId) ? selectedMapId : (maps[0]?.id ?? '')
  useEffect(() => {
    if (!mapsRemote.value) return
    onActiveMapChange?.(effectiveMapId || undefined)
  }, [mapsRemote.value, effectiveMapId])

  // Reset viewport & transient states ONLY when genuinely switching to a different map
  // (never when refreshing the same map while mapsRemote briefly reloads)
  const lastActiveMapIdRef = useRef(effectiveMapId)
  useEffect(() => {
    if (!effectiveMapId) return
    if (lastActiveMapIdRef.current && lastActiveMapIdRef.current !== effectiveMapId) {
      setViewport(DEFAULT_MAP_VIEWPORT)
      setDragDraft(null)
      setDragEditMode(false)
      setPreferredArcMarker({})
      setArcFocusEntityId('')
    }
    lastActiveMapIdRef.current = effectiveMapId
  }, [effectiveMapId])

  // Isolate unsaved drag draft when restored elsewhere
  useEffect(() => {
    if (!restoredElsewhere) return
    setDragDraft(prev => prev ? { ...prev, restoredStale: true, error: '服务已重启或整库已恢复，已隔离当前坐标草稿，禁止重放旧保存请求。请先记录坐标并刷新工作台。' } : null)
  }, [restoredElsewhere])

  const detailQuery = new URLSearchParams()
  if (filterByTime && viewDate.tick !== null && !viewDate.error) detailQuery.set('tick', String(viewDate.tick))
  if (showTrash) detailQuery.set('includeDeleted', '1')
  const detailUrl = effectiveMapId ? `${root}/v03/maps/${effectiveMapId}${detailQuery.toString() ? '?' + detailQuery : ''}` : ''
  const detailRemote = useRemote<MapDetail>(detailUrl, refreshKey)
  const mapDetail = detailRemote.value

  const timelineRemote = useRemote<Timeline>(eventLinkOpen ? `${effectiveBranchRoot}/timeline` : '', refreshKey)
  const linkedEventRemote = useRemote<EventDetail>(
    eventLinkOpen && linkedEventId ? `${effectiveBranchRoot}/events/${linkedEventId}` : '',
    refreshKey,
  )

  // Helper: padding-box frame rect matching .map-transform-layer's positioning box
  function readPaddingBoxRect(el: HTMLDivElement) {
    const r = el.getBoundingClientRect()
    return {
      left: r.left + el.clientLeft,
      top: r.top + el.clientTop,
      width: el.clientWidth || r.width,
      height: el.clientHeight || r.height,
    }
  }

  // Observe map viewport container dimensions for exact contain-rect math
  useEffect(() => {
    const el = viewportElRef.current
    if (!el) return
    const update = () => {
      const w = el.clientWidth || el.getBoundingClientRect().width
      const h = el.clientHeight || el.getBoundingClientRect().height
      if (w > 0 && h > 0) setFrameSize({ width: w, height: h })
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [mapDetail?.id])

  // Pointer-centered wheel zoom (passive: false)
  useEffect(() => {
    const el = viewportElRef.current
    if (!el || !mapDetail) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = readPaddingBoxRect(el)
      if (!rect.width || !rect.height) return
      const pointerX = e.clientX - rect.left
      const pointerY = e.clientY - rect.top
      const factor = e.deltaY < 0 ? 1.15 : 0.87
      setViewport(prev => zoomAroundPoint(prev, pointerX, pointerY, factor))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [mapDetail?.id])

  useEffect(() => {
    if (!justPlacedId) return
    const timer = window.setTimeout(() => setJustPlacedId(null), 260)
    return () => window.clearTimeout(timer)
  }, [justPlacedId])

  const activeLayers = (mapDetail?.layers ?? []).filter(l => !l.archivedAt)
  const currentLayer = (mapDetail?.layers ?? []).find(l => l.id === activeLayerId) ?? activeLayers[0] ?? mapDetail?.layers[0]
  const allVisibleMarkers = (mapDetail?.layers ?? []).flatMap(l => l.markers.map(m => ({ marker: m, layer: l })))
  const selectedPair = allVisibleMarkers.find(item => item.marker.id === selectedMarkerId)
  const activeEntities = overview.entities.filter(e => !e.archivedAt)
  const mapReadOnly = readOnly || restoredElsewhere || !!mapDetail?.archivedAt
  const canDragMarkers = dragEditMode && !mapReadOnly && !eventLinkOpen
  const contentRect = useMemo(
    () => computeContentRect(frameSize.width, frameSize.height, mapDetail?.width ?? 1200, mapDetail?.height ?? 800),
    [frameSize.width, frameSize.height, mapDetail?.width, mapDetail?.height],
  )

  const linkedTimelineEvent = useMemo(
    () => timelineRemote.value?.events.find(ev => ev.id === linkedEventId),
    [timelineRemote.value, linkedEventId],
  )

  // Strict time-basis validation for 12.3 Event Participant Arcs:
  // Only connect markers when both location AND time basis are valid at the event's time.
  const eventArcState = useMemo(() => {
    if (!eventLinkOpen || !linkedEventRemote.value || !linkedTimelineEvent) return null
    const timing = linkedTimelineEvent.timing
    if (timing.kind === 'unknown') {
      return {
        blockedReason: '该事件时间待定，缺少确定时刻依据，按规范不绘制地图牵连弧线。',
        mismatchTick: false,
        result: null,
      }
    }
    const validAt = (from: number | null, to: number | null, tick: number) =>
      (from === null || from <= tick) && (to === null || tick < to)
    const validAcrossRange = (from: number | null, to: number | null, earliest: number, latest: number) =>
      (from === null || from <= earliest) && (to === null || latest < to)

    if (timing.kind === 'exact' && filterByTime && viewDate.tick !== null && !viewDate.error && viewDate.tick !== linkedEventRemote.value.startTick) {
      return {
        blockedReason: `当前地图时间筛选（刻度 ${viewDate.tick}）与事件发生时刻（刻度 ${linkedEventRemote.value.startTick}）不一致，请先切至事件时刻或取消时间筛选后再查看连线。`,
        mismatchTick: true,
        result: null,
      }
    }

    const eligibleMarkers = allVisibleMarkers
      .filter(({ layer, marker }) => {
        if (layer.archivedAt || marker.archivedAt) return false
        if (timing.kind === 'exact') {
          const t = linkedEventRemote.value!.startTick
          return validAt(layer.fromTick, layer.toTick, t) && validAt(marker.fromTick, marker.toTick, t)
        }
        return validAcrossRange(layer.fromTick, layer.toTick, timing.earliestTick, timing.latestTick)
          && validAcrossRange(marker.fromTick, marker.toTick, timing.earliestTick, timing.latestTick)
      })
      .map(item => item.marker)

    const defaultFocus = arcFocusEntityId || selectedPair?.marker.entityId || null
    const result = buildEventParticipantArcs(
      linkedEventRemote.value.participantIds,
      eligibleMarkers,
      preferredArcMarker,
      defaultFocus,
    )
    return {
      blockedReason: null,
      mismatchTick: false,
      result,
    }
  }, [eventLinkOpen, linkedEventRemote.value, linkedTimelineEvent, filterByTime, viewDate.tick, viewDate.error, allVisibleMarkers, preferredArcMarker, arcFocusEntityId, selectedPair?.marker.entityId])
  const eventArcs = eventArcState?.result ?? null

  function createMap() {
    if (readOnly || !newMap.name.trim()) return
    const w = Math.max(1, Math.min(16384, Math.trunc(Number(newMap.width) || 1200)))
    const h = Math.max(1, Math.min(16384, Math.trunc(Number(newMap.height) || 800)))
    run(async () => {
      const created = await request<WorldMap>(`${root}/v03/maps`, 'POST', {
        name: newMap.name.trim(), summary: newMap.summary.trim(), width: w, height: h, branchId,
      })
      setNewMap({ name: '', summary: '', width: '1200', height: '800' })
      setCreatingMap(false)
      setSelectedMapId(created.id)
      setRefreshKey(k => k + 1)
    }, '历史地图已创建')
  }

  function saveMapMeta() {
    if (readOnly || !mapDetail || !editMap || !editMap.name.trim()) return
    const w = Math.max(1, Math.min(16384, Math.trunc(Number(editMap.width) || mapDetail.width)))
    const h = Math.max(1, Math.min(16384, Math.trunc(Number(editMap.height) || mapDetail.height)))
    run(async () => {
      await request<WorldMap>(`${root}/v03/maps/${mapDetail.id}`, 'PATCH', {
        name: editMap.name.trim(), summary: editMap.summary.trim(), width: w, height: h, expectedVersion: mapDetail.version,
      })
      setEditMap(undefined)
      setRefreshKey(k => k + 1)
    }, '地图信息已保存')
  }

  function toggleMapDeleted(map: WorldMap, deleted: boolean) {
    const doIt = () => run(async () => {
      await request<WorldMap>(`${root}/v03/maps/${map.id}/archive`, 'PATCH', { expectedVersion: map.version, archived: deleted })
      setRefreshKey(k => k + 1)
    }, deleted ? '地图已移入回收站' : '地图已恢复')
    if (deleted) {
      setConfirmReq({
        title: '删除历史地图',
        message: `删除「${map.name}」？删除后移入回收站，图层与标记都会保留并可随时恢复。`,
        confirmLabel: '确认删除',
        cancelLabel: '取消',
        onConfirm: doIt,
      })
    } else doIt()
  }

  async function onPickLayerFile(file: File | undefined) {
    if (!file) return
    run(async () => {
      const encoded = await readImageAsBase64(file)
      setLayerForm(prev => ({ ...prev, image: encoded, imageName: file.name }))
    })
  }

  function startEditLayer(layer?: MapLayer) {
    setLayerOpen(true)
    if (!layer) {
      setLayerForm({
        name: '', sortIndex: String((mapDetail?.layers.length ?? 0)),
        hasFrom: false, fromTick: 0, fromPrec: defaultPrecision(calendar),
        hasTo: false, toTick: 0, toPrec: defaultPrecision(calendar),
      })
      return
    }
    setLayerForm({
      id: layer.id, version: layer.version, name: layer.name, sortIndex: String(layer.sortIndex),
      hasFrom: layer.fromTick !== null, fromTick: layer.fromTick ?? 0, fromPrec: defaultPrecision(calendar),
      hasTo: layer.toTick !== null, toTick: layer.toTick ?? 0, toPrec: defaultPrecision(calendar),
      image: undefined, imageName: layer.imageMime ? '保留现有图像' : undefined,
    })
  }

  function saveLayer() {
    if (readOnly || !mapDetail || !layerForm.name.trim()) return
    if ((layerForm.hasFrom && (layerForm.fromTick === null || layerForm.fromErr)) ||
      (layerForm.hasTo && (layerForm.toTick === null || layerForm.toErr))) return
    run(async () => {
      const payload: Record<string, unknown> = {
        name: layerForm.name.trim(),
        sortIndex: Math.max(0, Math.min(1_000_000, Math.trunc(Number(layerForm.sortIndex) || 0))),
        fromTick: layerForm.hasFrom ? layerForm.fromTick : null,
        toTick: layerForm.hasTo ? layerForm.toTick : null,
      }
      if (layerForm.image !== undefined) payload.image = layerForm.image
      if (layerForm.id && layerForm.version !== undefined) {
        payload.expectedVersion = layerForm.version
        await request(`${root}/v03/maps/${mapDetail.id}/layers/${layerForm.id}`, 'PATCH', payload)
      } else {
        const created = await request<MapLayer>(`${root}/v03/maps/${mapDetail.id}/layers`, 'POST', payload)
        setActiveLayerId(created.id)
      }
      setLayerOpen(false)
      if (layerFileRef.current) layerFileRef.current.value = ''
      setRefreshKey(k => k + 1)
    }, layerForm.id ? '图层已保存' : '图层已添加')
  }

  function toggleLayerDeleted(layer: MapLayer, deleted: boolean) {
    if (!mapDetail) return
    run(async () => {
      await request(`${root}/v03/maps/${mapDetail.id}/layers/${layer.id}/archive`, 'PATCH', {
        expectedVersion: layer.version, archived: deleted,
      })
      setRefreshKey(k => k + 1)
    }, deleted ? '图层已移入回收站' : '图层已恢复')
  }

  function startMarkerForm(marker?: MapMarker, layerId?: string, coords?: { x: number; y: number }) {
    const targetLayerId = layerId ?? marker?.layerId ?? currentLayer?.id ?? ''
    setPlacingMarker(true)
    if (!marker) {
      setMarkerForm({
        layerId: targetLayerId, label: '', note: '', entityId: '',
        x: coords?.x ?? 0.5, y: coords?.y ?? 0.5,
        hasFrom: false, fromTick: 0, fromPrec: defaultPrecision(calendar),
        hasTo: false, toTick: 0, toPrec: defaultPrecision(calendar),
      })
      return
    }
    setMarkerForm({
      id: marker.id, version: marker.version, layerId: marker.layerId,
      label: marker.label, note: marker.note, entityId: marker.entityId ?? '',
      x: marker.x, y: marker.y,
      hasFrom: marker.fromTick !== null, fromTick: marker.fromTick ?? 0, fromPrec: defaultPrecision(calendar),
      hasTo: marker.toTick !== null, toTick: marker.toTick ?? 0, toPrec: defaultPrecision(calendar),
    })
  }

  function saveMarker() {
    if (readOnly || !mapDetail || !markerForm.layerId || !markerForm.label.trim()) return
    if ((markerForm.hasFrom && (markerForm.fromTick === null || markerForm.fromErr)) ||
      (markerForm.hasTo && (markerForm.toTick === null || markerForm.toErr))) return
    run(async () => {
      const payload: Record<string, unknown> = {
        label: markerForm.label.trim(),
        note: markerForm.note.trim(),
        entityId: markerForm.entityId || null,
        x: Math.max(0, Math.min(1, Number(markerForm.x))),
        y: Math.max(0, Math.min(1, Number(markerForm.y))),
        fromTick: markerForm.hasFrom ? markerForm.fromTick : null,
        toTick: markerForm.hasTo ? markerForm.toTick : null,
      }
      if (markerForm.id && markerForm.version !== undefined) {
        payload.expectedVersion = markerForm.version
        await request(`${root}/v03/maps/${mapDetail.id}/layers/${markerForm.layerId}/markers/${markerForm.id}`, 'PATCH', payload)
        setJustPlacedId(markerForm.id)
      } else {
        const created = await request<MapMarker>(`${root}/v03/maps/${mapDetail.id}/layers/${markerForm.layerId}/markers`, 'POST', payload)
        setSelectedMarkerId(created.id)
        setJustPlacedId(created.id)
      }
      playCue('place')
      setPlacingMarker(false)
      setRefreshKey(k => k + 1)
    }, markerForm.id ? '标记已保存' : '标记已添加')
  }

  async function saveDragDraft(overrideVersion?: number) {
    if (!mapDetail || !dragDraft || dragDraft.saving || dragDraft.restoredStale || mapReadOnly) return
    const targetMarker = dragDraft.marker
    // Preserve concurrent non-coordinate metadata (label/note/entityId/fromTick/toTick) on 409 override
    const baseMarker = dragDraft.conflictLatest ?? targetMarker
    const expectedVersion = overrideVersion ?? baseMarker.version
    setDragDraft(prev => prev ? { ...prev, saving: true, error: undefined } : null)
    try {
      const payload = buildMarkerPatchPayload(baseMarker, { x: dragDraft.x, y: dragDraft.y }, expectedVersion)
      const updated = await request<MapMarker>(
        `${root}/v03/maps/${mapDetail.id}/layers/${baseMarker.layerId}/markers/${baseMarker.id}`,
        'PATCH',
        payload,
      )
      playCue('place')
      setJustPlacedId(updated.id)
      setSelectedMarkerId(updated.id)
      setDragDraft(null)
      setRefreshKey(k => k + 1)
    } catch (err) {
      if (err instanceof RequestError && err.code === 'RESTORED') {
        setDragDraft(prev => prev ? {
          ...prev,
          saving: false,
          restoredStale: true,
          error: '服务已重启或整库已恢复（409 RESTORED），已隔离旧位置草稿。请先记录坐标，刷新后重新核对。',
        } : null)
        return
      }
      if (err instanceof RequestError && err.status === 409) {
        try {
          const freshDetail = await request<MapDetail>(detailUrl)
          const freshMarker = freshDetail.layers.flatMap(l => l.markers).find(m => m.id === targetMarker.id)
          setDragDraft(prev => prev ? {
            ...prev,
            saving: false,
            conflictLatest: freshMarker,
            error: freshMarker
              ? '该标记已在其他页面更新，请对比已保存位置与你的草稿位置后再决定保留或覆盖。'
              : '该标记已被删除或版本变化，请刷新地图后核对。',
          } : null)
        } catch {
          setDragDraft(prev => prev ? { ...prev, saving: false, error: '标记版本冲突，请刷新后核对最新版本。' } : null)
        }
        return
      }
      setDragDraft(prev => prev ? {
        ...prev,
        saving: false,
        error: err instanceof Error ? err.message : '保存标记位置失败',
      } : null)
    }
  }

  function zoomByCenter(factor: number) {
    setViewport(prev => zoomAroundPoint(prev, frameSize.width / 2, frameSize.height / 2, factor))
  }

  function onViewportPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !mapDetail) return
    if ((e.target as HTMLElement | null)?.closest('.map-pin')) return
    pointerGestureRef.current = {
      kind: 'pan',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origTx: viewportRef.current.tx,
      origTy: viewportRef.current.ty,
      moved: false,
    }
    setPanning(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  function onMarkerPointerDown(e: ReactPointerEvent<HTMLButtonElement>, marker: MapMarker) {
    if (e.button !== 0) return
    // Always stop propagation so clicking an existing marker in normal view mode never triggers blank-canvas placement
    e.stopPropagation()
    if (!canDragMarkers || marker.archivedAt) return
    pointerGestureRef.current = {
      kind: 'marker',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origTx: viewportRef.current.tx,
      origTy: viewportRef.current.ty,
      marker,
      moved: false,
    }
    viewportElRef.current?.setPointerCapture(e.pointerId)
  }

  function onViewportPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const g = pointerGestureRef.current
    if (!g || g.pointerId !== e.pointerId || !mapDetail) return
    const dx = e.clientX - g.startX
    const dy = e.clientY - g.startY
    if (Math.hypot(dx, dy) > 4) g.moved = true

    if (g.kind === 'pan') {
      if (!g.moved) return
      setViewport(prev => ({ ...prev, tx: g.origTx + dx, ty: g.origTy + dy }))
    } else if (g.kind === 'marker' && g.marker && g.moved) {
      const el = viewportElRef.current
      if (!el) return
      const rect = readPaddingBoxRect(el)
      const mapped = screenToNormalizedMapCoord(
        e.clientX,
        e.clientY,
        rect,
        mapDetail.width,
        mapDetail.height,
        viewportRef.current,
      )
      const target = g.marker
      setDragDraft(prev => ({
        marker: target,
        origX: prev?.marker.id === target.id ? prev.origX : target.x,
        origY: prev?.marker.id === target.id ? prev.origY : target.y,
        x: mapped.clampedX,
        y: mapped.clampedY,
        outOfBounds: mapped.outOfBounds,
      }))
    }
  }

  function finishViewportPointer(e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    const g = pointerGestureRef.current
    if (!g || g.pointerId !== e.pointerId) return
    pointerGestureRef.current = null
    setPanning(false)
    if (viewportElRef.current?.hasPointerCapture(e.pointerId)) {
      viewportElRef.current.releasePointerCapture(e.pointerId)
    }
    if (cancelled) return
    if (g.kind === 'marker' && g.marker) {
      setSelectedMarkerId(g.marker.id)
      return
    }
    // Single click on blank canvas (without panning) places marker if eligible & not in drag-edit mode
    if (g.kind === 'pan' && !g.moved && !dragEditMode && !eventLinkOpen && mapDetail && !mapReadOnly && currentLayer && !currentLayer.archivedAt) {
      const el = viewportElRef.current
      if (!el) return
      const rect = readPaddingBoxRect(el)
      const mapped = screenToNormalizedMapCoord(
        e.clientX,
        e.clientY,
        rect,
        mapDetail.width,
        mapDetail.height,
        viewportRef.current,
      )
      if (mapped.outOfBounds) return
      if (placingMarker) {
        setMarkerForm(prev => ({ ...prev, x: mapped.clampedX, y: mapped.clampedY, layerId: prev.layerId || currentLayer.id }))
      } else {
        startMarkerForm(undefined, currentLayer.id, { x: mapped.clampedX, y: mapped.clampedY })
      }
    }
  }

  function toggleMarkerDeleted(marker: MapMarker, deleted: boolean) {
    if (!mapDetail) return
    run(async () => {
      await request(`${root}/v03/maps/${mapDetail.id}/layers/${marker.layerId}/markers/${marker.id}/archive`, 'PATCH', {
        expectedVersion: marker.version, archived: deleted,
      })
      setRefreshKey(k => k + 1)
    }, deleted ? '标记已移入回收站' : '标记已恢复')
  }

  const formatRange = (from: number | null, to: number | null) => {
    const f = from === null ? '不限起点' : timeText(calendar, from, calendar.levels.length - 1)
    const t = to === null ? '不限终点' : timeText(calendar, to, calendar.levels.length - 1) + ' 前'
    return `${f} → ${t}`
  }

  return <section className="v03-shell" aria-label="历史地图">
    <div className="v03-card">
      <div className="wrap between">
        <div className="wrap">
          <span className="v03-pill accent">世界线：{branchName}</span>
          {maps.length > 0 && <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            当前地图
            <select aria-label="选择历史地图" value={effectiveMapId} onChange={e => { setSelectedMapId(e.target.value); setSelectedMarkerId(''); setPlacingMarker(false) }} style={{ margin: 0, width: 'auto' }}>
              {maps.map(m => <option key={m.id} value={m.id}>{m.name}{m.archivedAt ? '（已删除）' : ''}</option>)}
            </select>
          </label>}
        </div>
        <div className="wrap">
          <button type="button" aria-pressed={showTrash} onClick={() => setShowTrash(v => !v)}>
            {showTrash ? '隐藏回收站' : '查看回收站'}
          </button>
          {!readOnly && <button type="button" className="primary" onClick={() => setCreatingMap(v => !v)}>
            {creatingMap ? '收起新建' : '＋ 新建地图'}
          </button>}
        </div>
      </div>

      {creatingMap && !readOnly && <div className="v03-card-alt">
        <h3>新建历史地图</h3>
        <div className="pair">
          <label>地图名称<input maxLength={120} placeholder="例如：银港城区、大陆全图" value={newMap.name} onChange={e => setNewMap({ ...newMap, name: e.target.value })} /></label>
          <div className="pair">
            <label>画布宽度<input type="number" min={1} max={16384} value={newMap.width} onChange={e => setNewMap({ ...newMap, width: e.target.value })} /></label>
            <label>画布高度<input type="number" min={1} max={16384} value={newMap.height} onChange={e => setNewMap({ ...newMap, height: e.target.value })} /></label>
          </div>
        </div>
        <label>简介<textarea rows={2} maxLength={10000} value={newMap.summary} onChange={e => setNewMap({ ...newMap, summary: e.target.value })} /></label>
        <div className="wrap">
          <button type="button" className="primary" disabled={!newMap.name.trim()} onClick={createMap}>创建地图</button>
          <button type="button" onClick={() => setCreatingMap(false)}>取消</button>
        </div>
      </div>}

      <RemoteStatus error={mapsRemote.error} ready={!!mapsRemote.value} retry={mapsRemote.refresh} />
      {mapsRemote.value && !maps.length && !creatingMap && <p>当前世界线还没有历史地图，点击「新建地图」开始绘制。</p>}
    </div>

    {mapDetail && <>
      <div className="v03-card">
        <div className="wrap between">
          <div>
            <h2 style={{ margin: 0 }}>{mapDetail.name}{mapDetail.archivedAt && <span className="v03-pill crimson" style={{ marginLeft: 8 }}>已删除</span>}</h2>
            {mapDetail.summary && <small>{mapDetail.summary}</small>}
          </div>
          <div className="wrap">
            {!readOnly && !mapDetail.archivedAt && <button type="button" onClick={() => setEditMap({
              name: mapDetail.name, summary: mapDetail.summary, width: String(mapDetail.width), height: String(mapDetail.height),
            })}>编辑地图</button>}
            {!readOnly && <button type="button" className="quiet" onClick={() => toggleMapDeleted(mapDetail, !mapDetail.archivedAt)}>
              {mapDetail.archivedAt ? '恢复地图' : '删除地图'}
            </button>}
            {!readOnly && mapDetail.archivedAt && (
              <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'map', id: mapDetail.id, title: mapDetail.name })}>
                彻底删除地图
              </button>
            )}
          </div>
        </div>

        {editMap && !readOnly && <div className="v03-card-alt">
          <div className="pair">
            <label>名称<input maxLength={120} value={editMap.name} onChange={e => setEditMap({ ...editMap, name: e.target.value })} /></label>
            <div className="pair">
              <label>宽度<input type="number" min={1} max={16384} value={editMap.width} onChange={e => setEditMap({ ...editMap, width: e.target.value })} /></label>
              <label>高度<input type="number" min={1} max={16384} value={editMap.height} onChange={e => setEditMap({ ...editMap, height: e.target.value })} /></label>
            </div>
          </div>
          <label>简介<textarea rows={2} maxLength={10000} value={editMap.summary} onChange={e => setEditMap({ ...editMap, summary: e.target.value })} /></label>
          <div className="wrap">
            <button type="button" className="primary" disabled={!editMap.name.trim()} onClick={saveMapMeta}>保存修改</button>
            <button type="button" onClick={() => setEditMap(undefined)}>取消</button>
          </div>
        </div>}

        <div className="wrap between">
          <div className="v03-tabs" role="group" aria-label="地图时间视图模式">
            <button type="button" aria-pressed={!filterByTime} onClick={() => setFilterByTime(false)}>全部时段（编辑模式）</button>
            <button type="button" aria-pressed={filterByTime} onClick={() => setFilterByTime(true)}>按指定世界时间筛选</button>
          </div>
          {filterByTime && <CalendarDateInput calendar={calendar} pro={pro} compact label="查看时刻" tick={viewDate.tick} precision={viewDate.precision} onChange={setViewDate} />}
        </div>
      </div>

      <div className="map-stage-layout">
        <section className="v03-card" aria-label="交互地图画布">
          <div className="wrap between map-toolbar" role="toolbar" aria-label="地图画布控制">
            <div className="wrap">
              <button type="button" onClick={() => zoomByCenter(1.25)} aria-label="放大地图">＋ 放大</button>
              <button type="button" onClick={() => zoomByCenter(0.8)} aria-label="缩小地图">－ 缩小</button>
              <button type="button" onClick={() => setViewport(DEFAULT_MAP_VIEWPORT)}>适合窗口</button>
              <span className="v03-pill">{Math.round(viewport.scale * 100)}%</span>
            </div>
            <div className="wrap">
              {!mapReadOnly && (
                <button
                  type="button"
                  aria-pressed={dragEditMode}
                  disabled={eventLinkOpen}
                  onClick={() => {
                    setDragEditMode(v => {
                      const next = !v
                      if (!next) setDragDraft(null)
                      return next
                    })
                  }}
                >
                  {dragEditMode ? '退出拖拽改坐标' : '拖拽调整标记'}
                </button>
              )}
              <button
                type="button"
                aria-pressed={eventLinkOpen}
                onClick={() => {
                  setEventLinkOpen(v => {
                    const next = !v
                    if (next) { setDragEditMode(false); setDragDraft(null) }
                    else { setLinkedEventId(''); setPreferredArcMarker({}); setArcFocusEntityId('') }
                    return next
                  })
                }}
              >
                {eventLinkOpen ? '关闭事件牵连' : '事件牵连联动'}
              </button>
            </div>
          </div>

          {eventLinkOpen && (
            <div className="v03-card-alt map-event-link-box" aria-label="事件牵连联动面板">
              <div className="wrap between">
                <b>事件牵连弧线（临时只读预览）</b>
                <small>仅按资料稳定 ID 匹配当前地图活跃标记，绝不按重名猜测，关闭即清除。</small>
              </div>
              <RemoteStatus error={timelineRemote.error} ready={!!timelineRemote.value} retry={timelineRemote.refresh} />
              {timelineRemote.value && (
                <div className="wrap">
                  <label style={{ margin: 0, flex: '1 1 220px' }}>选择事件
                    <select
                      aria-label="选择联动事件"
                      value={linkedEventId}
                      onChange={e => { setLinkedEventId(e.target.value); setPreferredArcMarker({}); setArcFocusEntityId('') }}
                    >
                      <option value="">请选择一个事件…</option>
                      {timelineRemote.value.events.map(ev => (
                        <option key={ev.id} value={ev.id}>{ev.title}</option>
                      ))}
                    </select>
                  </label>
                  {(() => {
                    const timelineMatch = timelineRemote.value?.events.find(ev => ev.id === linkedEventId)
                    if (!linkedEventRemote.value || timelineMatch?.timing.kind !== 'exact') return null
                    return <button
                      type="button"
                      className="quiet"
                      onClick={() => {
                        setFilterByTime(true)
                        setViewDate({
                          tick: linkedEventRemote.value!.startTick,
                          precision: linkedEventRemote.value!.startPrecision,
                        })
                      }}
                    >
                      切至事件时刻筛选
                    </button>
                  })()}
                  {linkedEventRemote.value && onOpenEvent && (
                    <button type="button" className="quiet" onClick={() => onOpenEvent(linkedEventRemote.value!.id, branchId)}>
                      查看事件详情
                    </button>
                  )}
                </div>
              )}
              {linkedEventId && linkedEventRemote.error && (
                <RemoteStatus error={linkedEventRemote.error} ready={false} retry={linkedEventRemote.refresh} />
              )}
              {eventArcState?.blockedReason && (
                <p role="status" className="warning" style={{ margin: 0 }}>{eventArcState.blockedReason}</p>
              )}
              {linkedEventRemote.value && eventArcs && (
                <div className="map-arc-summary">
                  {eventArcs.located.length > 2 && (
                    <label style={{ margin: 0 }}>展开中心参与者
                      <select
                        aria-label="选择事件弧线中心参与者"
                        value={eventArcs.effectiveFocusId ?? ''}
                        onChange={e => setArcFocusEntityId(e.target.value)}
                      >
                        {eventArcs.located.map(item => (
                          <option key={item.entityId} value={item.entityId}>
                            {distinguish(overview.entities, item.entityId)}（{item.marker.label}）
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {eventArcs.ambiguous.length > 0 && (
                    <div className="map-arc-ambiguous">
                      {eventArcs.ambiguous.map(item => (
                        <label key={item.entityId} style={{ margin: 0 }}>
                          「{distinguish(overview.entities, item.entityId)}」在图上有多个标记，请手动指定：
                          <select
                            value={preferredArcMarker[item.entityId] ?? ''}
                            onChange={e => setPreferredArcMarker(prev => ({ ...prev, [item.entityId]: e.target.value }))}
                          >
                            <option value="">暂不连线（需明确指定）</option>
                            {item.markers.map(m => (
                              <option key={m.id} value={m.id}>{m.label} ({(m.x * 100).toFixed(1)}%, {(m.y * 100).toFixed(1)}%)</option>
                            ))}
                          </select>
                        </label>
                      ))}
                    </div>
                  )}
                  <small>
                    已定位参与者 {eventArcs.located.length} 位 · 绘制临时牵连弧线 {eventArcs.arcs.length} 条。
                    {eventArcs.located.length < 2 && ' 需至少 2 位参与者各自拥有明确落点才会连线。'}
                    弧线仅表示参加同一事件，不代表相遇地点、移动路径、因果或长期关系。
                  </small>
                  {eventArcs.unlocated.length > 0 && (
                    <small>
                      本图未定位的参与者（{eventArcs.unlocated.length}）：
                      {eventArcs.unlocated.map(id => distinguish(overview.entities, id)).join('、')}
                    </small>
                  )}
                </div>
              )}
            </div>
          )}

          <div
            ref={viewportElRef}
            className={'map-canvas-frame map-viewport' + (panning ? ' panning' : '')}
            data-readonly={mapReadOnly || !currentLayer}
            data-drag-edit={canDragMarkers ? 'true' : undefined}
            style={{ aspectRatio: `${mapDetail.width} / ${mapDetail.height}`, minHeight: 280 }}
            onPointerDown={onViewportPointerDown}
            onPointerMove={onViewportPointerMove}
            onPointerUp={e => finishViewportPointer(e, false)}
            onPointerCancel={e => finishViewportPointer(e, true)}
          >
            <div
              className="map-transform-layer"
              style={{ transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})` }}
            >
              <div
                className="map-content-box"
                style={{
                  left: contentRect.offsetX,
                  top: contentRect.offsetY,
                  width: contentRect.contentW,
                  height: contentRect.contentH,
                }}
              >
                {mapDetail.layers.filter(l => !l.archivedAt && l.imageMime).map(layer => (
                  <img
                    key={layer.id + ':' + layer.version}
                    className="map-layer-img"
                    src={`/api/projects${root}/v03/maps/${mapDetail.id}/layers/${layer.id}/image?v=${layer.version}`}
                    alt={layer.name}
                    draggable={false}
                  />
                ))}

                {eventArcs && eventArcs.arcs.length > 0 && (
                  <svg className="map-arc-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-label="临时事件牵连弧线">
                    {eventArcs.arcs.map(arc => {
                      const x1 = arc.fromMarker.x * 1000
                      const y1 = arc.fromMarker.y * 1000
                      const x2 = arc.toMarker.x * 1000
                      const y2 = arc.toMarker.y * 1000
                      const dx = x2 - x1
                      const dy = y2 - y1
                      const dist = Math.hypot(dx, dy) || 1
                      const lift = Math.min(140, Math.max(36, dist * 0.22))
                      const cx = (x1 + x2) / 2 - (dy / dist) * lift
                      const cy = (y1 + y2) / 2 + (dx / dist) * lift
                      return <path
                        key={arc.id}
                        className="map-event-arc"
                        d={`M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`}
                      />
                    })}
                  </svg>
                )}

                {allVisibleMarkers.filter(item => !item.marker.archivedAt).map(({ marker }) => {
                  const isDragged = dragDraft?.marker.id === marker.id
                  const displayX = isDragged ? dragDraft.x : marker.x
                  const displayY = isDragged ? dragDraft.y : marker.y
                  const isEventHit = !!eventArcs?.located.some(item => item.marker.id === marker.id)
                  return <button
                    key={marker.id}
                    type="button"
                    className={
                      'map-pin' +
                      (canDragMarkers ? ' draggable' : '') +
                      (isDragged ? ' dragging-draft' : '') +
                      (isEventHit ? ' event-hit' : '') +
                      (justPlacedId === marker.id ? ' just-placed decor-anim' : '')
                    }
                    aria-pressed={selectedMarkerId === marker.id}
                    style={{ left: `${displayX * 100}%`, top: `${displayY * 100}%` }}
                    onPointerDown={e => onMarkerPointerDown(e, marker)}
                    onClick={e => { e.stopPropagation(); setSelectedMarkerId(marker.id) }}
                  >
                    {marker.label}
                  </button>
                })}

                {dragDraft && (
                  <span
                    className="map-pin-ghost"
                    style={{ left: `${dragDraft.origX * 100}%`, top: `${dragDraft.origY * 100}%` }}
                    aria-hidden="true"
                  >
                    原位
                  </span>
                )}

                {placingMarker && (
                  <span className="map-pin draft-pin" style={{ left: `${markerForm.x * 100}%`, top: `${markerForm.y * 100}%` }}>
                    {markerForm.label || '新标记位置'}
                  </span>
                )}
              </div>
            </div>
            <span className="map-empty-grid-hint">
              {canDragMarkers
                ? '拖拽调整模式：拖动标记仅更新草稿，点「保存位置」才提交一次'
                : eventLinkOpen
                  ? '事件牵连只读预览 · 滚轮缩放，拖空白平移'
                  : currentLayer
                    ? `当前图层：${currentLayer.name} · 滚轮缩放、拖空白平移、点画布放标记`
                    : '请先在右侧添加一个图层'}
            </span>
          </div>

          {dragDraft && (
            <div className="v03-card-alt map-drag-bar" role="region" aria-label="调整标记位置草稿">
              <div className="wrap between">
                <b>调整位置草稿：{dragDraft.marker.label}</b>
                <small>
                  原位 ({(dragDraft.origX * 100).toFixed(1)}%, {(dragDraft.origY * 100).toFixed(1)}%) →
                  草稿 ({(dragDraft.x * 100).toFixed(1)}%, {(dragDraft.y * 100).toFixed(1)}%)
                  {dragDraft.outOfBounds && ' · 已自动限制在画布边界内'}
                </small>
              </div>
              <div className="pair">
                <label>草稿横坐标 X (0–1)
                  <input
                    type="number"
                    step="0.001"
                    min={0}
                    max={1}
                    value={dragDraft.x}
                    disabled={dragDraft.saving || dragDraft.restoredStale}
                    onChange={e => {
                      const n = Number(e.target.value)
                      if (Number.isFinite(n)) setDragDraft(prev => prev ? { ...prev, x: Math.max(0, Math.min(1, n)), outOfBounds: false } : null)
                    }}
                  />
                </label>
                <label>草稿纵坐标 Y (0–1)
                  <input
                    type="number"
                    step="0.001"
                    min={0}
                    max={1}
                    value={dragDraft.y}
                    disabled={dragDraft.saving || dragDraft.restoredStale}
                    onChange={e => {
                      const n = Number(e.target.value)
                      if (Number.isFinite(n)) setDragDraft(prev => prev ? { ...prev, y: Math.max(0, Math.min(1, n)), outOfBounds: false } : null)
                    }}
                  />
                </label>
              </div>
              {dragDraft.error && <p role="alert" className="warning">{dragDraft.error}</p>}
              {dragDraft.conflictLatest && (
                <div className="pair map-conflict-compare" role="region" aria-label="标记版本冲突对比">
                  <div className="v03-card">
                    <b>已保存的最新位置（v{dragDraft.conflictLatest.version}）</b>
                    <small>名称：{dragDraft.conflictLatest.label} · X = {dragDraft.conflictLatest.x}，Y = {dragDraft.conflictLatest.y}</small>
                    <button type="button" onClick={() => { setDragDraft(null); setRefreshKey(k => k + 1) }}>
                      采用已保存位置（放弃草稿）
                    </button>
                  </div>
                  <div className="v03-card">
                    <b>我的草稿位置（仅更新坐标，保留最新名称与说明）</b>
                    <small>X = {dragDraft.x}，Y = {dragDraft.y}</small>
                    <button type="button" className="primary" disabled={dragDraft.saving || dragDraft.restoredStale} onClick={() => void saveDragDraft(dragDraft.conflictLatest!.version)}>
                      以最新版本覆盖保存草稿
                    </button>
                  </div>
                </div>
              )}
              <div className="wrap">
                {!dragDraft.conflictLatest && (
                  <button
                    type="button"
                    className="primary"
                    disabled={dragDraft.saving || dragDraft.restoredStale}
                    onClick={() => void saveDragDraft()}
                  >
                    {dragDraft.saving ? '正在保存位置…' : '保存位置'}
                  </button>
                )}
                <button type="button" disabled={dragDraft.saving} onClick={() => setDragDraft(null)}>
                  取消并还原原位
                </button>
              </div>
            </div>
          )}
          <div className="map-coord-readout">
            <span>尺寸 {mapDetail.width} × {mapDetail.height} · 可见图层 {mapDetail.layers.length} · 可见标记 {allVisibleMarkers.length}</span>
            {selectedPair && <span>已选标记：{selectedPair.marker.label} ({(selectedPair.marker.x * 100).toFixed(1)}%, {(selectedPair.marker.y * 100).toFixed(1)}%)</span>}
          </div>

          {selectedPair && <div className="v03-card-alt" aria-label="选中标记详情">
            <div className="wrap between">
              <div>
                <b>{selectedPair.marker.label}</b>
                <span className="v03-pill" style={{ marginLeft: 8 }}>{selectedPair.layer.name}</span>
                {selectedPair.marker.archivedAt && <span className="v03-pill crimson" style={{ marginLeft: 6 }}>已删除</span>}
              </div>
              <div className="wrap">
                {selectedPair.marker.entityId && <button type="button" className="quiet" onClick={() => onOpenEntity(selectedPair.marker.entityId!)}>
                  打开关联资料：{distinguish(overview.entities, selectedPair.marker.entityId)}
                </button>}
                {!readOnly && !mapDetail.archivedAt && !selectedPair.marker.archivedAt && <button type="button" onClick={() => startMarkerForm(selectedPair.marker)}>编辑标记</button>}
                {!readOnly && !mapDetail.archivedAt && <button type="button" className="quiet" onClick={() => toggleMarkerDeleted(selectedPair.marker, !selectedPair.marker.archivedAt)}>
                  {selectedPair.marker.archivedAt ? '恢复' : '删除'}
                </button>}
                {!readOnly && !mapDetail.archivedAt && selectedPair.marker.archivedAt && (
                  <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'marker', id: selectedPair.marker.id, title: selectedPair.marker.label })}>
                    彻底删除
                  </button>
                )}
              </div>
            </div>
            {selectedPair.marker.note && <p style={{ margin: 0 }}>{selectedPair.marker.note}</p>}
            <small>有效时间：{formatRange(selectedPair.marker.fromTick, selectedPair.marker.toTick)}</small>
          </div>}
        </section>

        <section className="v03-shell" aria-label="图层与标记控制">
          <div className="v03-card">
            <div className="wrap between">
              <h3 style={{ margin: 0 }}>地图图层</h3>
              {!readOnly && !mapDetail.archivedAt && <button type="button" onClick={() => startEditLayer()}>＋ 新建图层</button>}
            </div>
            {mapDetail.layers.length ? <ul className="v03-list">
              {mapDetail.layers.map(layer => <li key={layer.id} className={'v03-item' + (currentLayer?.id === layer.id ? ' selected' : '') + (layer.archivedAt ? ' deleted' : '')}>
                <div className="wrap between">
                  <button type="button" className="quiet" onClick={() => setActiveLayerId(layer.id)}>
                    <b>{layer.name}</b> <small>#{layer.sortIndex}</small>
                  </button>
                  <div className="wrap">
                    {!readOnly && !mapDetail.archivedAt && !layer.archivedAt && <button type="button" className="quiet" onClick={() => startEditLayer(layer)}>编辑</button>}
                    {!readOnly && !mapDetail.archivedAt && <button type="button" className="quiet" onClick={() => toggleLayerDeleted(layer, !layer.archivedAt)}>
                      {layer.archivedAt ? '恢复' : '删除'}
                    </button>}
                    {!readOnly && !mapDetail.archivedAt && layer.archivedAt && (
                      <button type="button" className="v11-danger-btn" onClick={() => setPurgeTarget({ kind: 'layer', id: layer.id, title: layer.name })}>
                        彻底删除
                      </button>
                    )}
                  </div>
                </div>
                <small>{layer.imageMime ? '已附本地底图' : '无底图（网格）'} · {layer.markers.length} 个标记 · {formatRange(layer.fromTick, layer.toTick)}</small>
              </li>)}
            </ul> : <p>尚未添加图层。</p>}

            {layerOpen && !readOnly && <div className="v03-card-alt">
              <h4>{layerForm.id ? '编辑图层' : '新建图层'}</h4>
              <div className="pair">
                <label>图层名称<input maxLength={120} placeholder="例如：旧城规划、战后版图" value={layerForm.name} onChange={e => setLayerForm({ ...layerForm, name: e.target.value })} /></label>
                <label>叠放顺序<input type="number" min={0} max={1000000} value={layerForm.sortIndex} onChange={e => setLayerForm({ ...layerForm, sortIndex: e.target.value })} /></label>
              </div>
              <label>上传本地底图（PNG/JPEG/WebP，≤2 MiB，可选）
                <input ref={layerFileRef} type="file" accept="image/png,image/jpeg,image/webp" onChange={e => void onPickLayerFile(e.target.files?.[0])} />
              </label>
              {layerForm.imageName && <div className="wrap between">
                <small>{layerForm.imageName}</small>
                <button type="button" className="quiet" onClick={() => setLayerForm(prev => ({ ...prev, image: null, imageName: '将移除底图' }))}>移除底图</button>
              </div>}
              <label className="wrap"><input type="checkbox" checked={layerForm.hasFrom} onChange={e => setLayerForm({ ...layerForm, hasFrom: e.target.checked })} /> 限定起始时间</label>
              {layerForm.hasFrom && <CalendarDateInput calendar={calendar} pro={pro} compact label="图层起始时间" tick={layerForm.fromTick} precision={layerForm.fromPrec}
                onChange={v => setLayerForm(prev => ({ ...prev, fromTick: v.tick, fromPrec: v.precision, fromErr: v.error }))} />}
              <label className="wrap"><input type="checkbox" checked={layerForm.hasTo} onChange={e => setLayerForm({ ...layerForm, hasTo: e.target.checked })} /> 限定结束时间</label>
              {layerForm.hasTo && <CalendarDateInput calendar={calendar} pro={pro} compact label="图层结束时间（不含）" tick={layerForm.toTick} precision={layerForm.toPrec}
                onChange={v => setLayerForm(prev => ({ ...prev, toTick: v.tick, toPrec: v.precision, toErr: v.error }))} />}
              <div className="wrap">
                <button type="button" className="primary" disabled={!layerForm.name.trim()} onClick={saveLayer}>保存图层</button>
                <button type="button" onClick={() => setLayerOpen(false)}>取消</button>
              </div>
            </div>}
          </div>

          <div className="v03-card">
            <div className="wrap between">
              <h3 style={{ margin: 0 }}>地图标记</h3>
              {!readOnly && !mapDetail.archivedAt && currentLayer && !currentLayer.archivedAt && (
                <button type="button" onClick={() => startMarkerForm(undefined, currentLayer.id)}>＋ 新建标记</button>
              )}
            </div>

            {placingMarker && !readOnly && <div className="v03-card-alt">
              <h4>{markerForm.id ? '编辑标记' : '放置新标记（可在左侧地图点选位置）'}</h4>
              <label>所属图层
                <select value={markerForm.layerId} disabled={!!markerForm.id} onChange={e => setMarkerForm({ ...markerForm, layerId: e.target.value })}>
                  {activeLayers.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </label>
              <label>标记名称<input maxLength={120} placeholder="例如：白银城西门" value={markerForm.label} onChange={e => setMarkerForm({ ...markerForm, label: e.target.value })} /></label>
              <label>关联资料（可选）
                <select value={markerForm.entityId} onChange={e => setMarkerForm({ ...markerForm, entityId: e.target.value })}>
                  <option value="">不关联资料</option>
                  {activeEntities.map(e => <option key={e.id} value={e.id}>{distinguish(overview.entities, e.id)}</option>)}
                </select>
              </label>
              <div className="pair">
                <label>横坐标 X (0–1)<input type="number" step="0.01" min={0} max={1} value={markerForm.x} onChange={e => setMarkerForm({ ...markerForm, x: Number(e.target.value) })} /></label>
                <label>纵坐标 Y (0–1)<input type="number" step="0.01" min={0} max={1} value={markerForm.y} onChange={e => setMarkerForm({ ...markerForm, y: Number(e.target.value) })} /></label>
              </div>
              <label>说明<textarea rows={2} maxLength={10000} value={markerForm.note} onChange={e => setMarkerForm({ ...markerForm, note: e.target.value })} /></label>
              <label className="wrap"><input type="checkbox" checked={markerForm.hasFrom} onChange={e => setMarkerForm({ ...markerForm, hasFrom: e.target.checked })} /> 限定起始时间</label>
              {markerForm.hasFrom && <CalendarDateInput calendar={calendar} pro={pro} compact label="标记起始时间" tick={markerForm.fromTick} precision={markerForm.fromPrec}
                onChange={v => setMarkerForm(prev => ({ ...prev, fromTick: v.tick, fromPrec: v.precision, fromErr: v.error }))} />}
              <label className="wrap"><input type="checkbox" checked={markerForm.hasTo} onChange={e => setMarkerForm({ ...markerForm, hasTo: e.target.checked })} /> 限定结束时间</label>
              {markerForm.hasTo && <CalendarDateInput calendar={calendar} pro={pro} compact label="标记结束时间（不含）" tick={markerForm.toTick} precision={markerForm.toPrec}
                onChange={v => setMarkerForm(prev => ({ ...prev, toTick: v.tick, toPrec: v.precision, toErr: v.error }))} />}
              <div className="wrap">
                <button type="button" className="primary" disabled={!markerForm.label.trim() || !markerForm.layerId} onClick={saveMarker}>保存标记</button>
                <button type="button" onClick={() => setPlacingMarker(false)}>取消</button>
              </div>
            </div>}

            {allVisibleMarkers.length ? <ul className="v03-list">
              {allVisibleMarkers.map(({ marker, layer }) => <li key={marker.id} className={'v03-item' + (selectedMarkerId === marker.id ? ' selected' : '') + (marker.archivedAt ? ' deleted' : '')}>
                <div className="wrap between">
                  <button type="button" className="quiet" onClick={() => setSelectedMarkerId(marker.id)}><b>{marker.label}</b></button>
                  <small>{layer.name}</small>
                </div>
                <small>{formatRange(marker.fromTick, marker.toTick)}</small>
              </li>)}
            </ul> : <p>当前视图下暂无标记。</p>}
          </div>
        </section>
      </div>
    </>}
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
    <SingleTrashPurgeDialog
      root={root}
      target={purgeTarget}
      pro={pro}
      onClose={() => setPurgeTarget(undefined)}
      onOpenWorldTrash={onOpenWorldTrash}
      onPurged={(_res, purgedIds) => {
        if (purgedIds.has(selectedMapId)) setSelectedMapId('')
        if (purgedIds.has(activeLayerId)) setActiveLayerId('')
        if (purgedIds.has(selectedMarkerId)) setSelectedMarkerId('')
        setRefreshKey(k => k + 1)
      }}
    />
  </section>
}
