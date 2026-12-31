import type { MapMarker } from './types'

export interface MapViewportState {
  tx: number
  ty: number
  scale: number
}

export interface ContentRect {
  offsetX: number
  offsetY: number
  contentW: number
  contentH: number
}

export const DEFAULT_MAP_VIEWPORT: MapViewportState = { tx: 0, ty: 0, scale: 1 }
export const MIN_MAP_SCALE = 0.5
export const MAX_MAP_SCALE = 6

export function computeContentRect(
  frameW: number,
  frameH: number,
  mapW: number,
  mapH: number,
): ContentRect {
  const safeFrameW = Math.max(1, frameW)
  const safeFrameH = Math.max(1, frameH)
  const safeMapW = Math.max(1, mapW)
  const safeMapH = Math.max(1, mapH)
  const ratio = Math.min(safeFrameW / safeMapW, safeFrameH / safeMapH)
  const contentW = safeMapW * ratio
  const contentH = safeMapH * ratio
  return {
    offsetX: (safeFrameW - contentW) / 2,
    offsetY: (safeFrameH - contentH) / 2,
    contentW,
    contentH,
  }
}

export function screenToNormalizedMapCoord(
  clientX: number,
  clientY: number,
  frameRect: { left: number; top: number; width: number; height: number },
  mapW: number,
  mapH: number,
  viewport: MapViewportState,
): { x: number; y: number; clampedX: number; clampedY: number; outOfBounds: boolean } {
  const content = computeContentRect(frameRect.width, frameRect.height, mapW, mapH)
  const localX = clientX - frameRect.left
  const localY = clientY - frameRect.top
  const scale = Math.max(0.01, viewport.scale)
  const stageX = (localX - viewport.tx) / scale
  const stageY = (localY - viewport.ty) / scale
  const rawX = (stageX - content.offsetX) / content.contentW
  const rawY = (stageY - content.offsetY) / content.contentH
  const outOfBounds = rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1
  const clampedX = Number(Math.max(0, Math.min(1, rawX)).toFixed(4))
  const clampedY = Number(Math.max(0, Math.min(1, rawY)).toFixed(4))
  return { x: rawX, y: rawY, clampedX, clampedY, outOfBounds }
}

export function normalizedMapCoordToScreen(
  x: number,
  y: number,
  frameRect: { left: number; top: number; width: number; height: number },
  mapW: number,
  mapH: number,
  viewport: MapViewportState,
): { clientX: number; clientY: number } {
  const content = computeContentRect(frameRect.width, frameRect.height, mapW, mapH)
  const stageX = content.offsetX + x * content.contentW
  const stageY = content.offsetY + y * content.contentH
  return {
    clientX: frameRect.left + viewport.tx + stageX * viewport.scale,
    clientY: frameRect.top + viewport.ty + stageY * viewport.scale,
  }
}

export function zoomAroundPoint(
  viewport: MapViewportState,
  pointerX: number,
  pointerY: number,
  factor: number,
  minScale = MIN_MAP_SCALE,
  maxScale = MAX_MAP_SCALE,
): MapViewportState {
  const nextScale = Math.max(minScale, Math.min(maxScale, Number((viewport.scale * factor).toFixed(4))))
  if (nextScale === viewport.scale) return viewport
  const ratio = nextScale / viewport.scale
  return {
    scale: nextScale,
    tx: pointerX - (pointerX - viewport.tx) * ratio,
    ty: pointerY - (pointerY - viewport.ty) * ratio,
  }
}

export interface EventArc {
  id: string
  fromEntityId: string
  toEntityId: string
  fromMarker: MapMarker
  toMarker: MapMarker
}

export interface EventArcBuildResult {
  arcs: EventArc[]
  located: { entityId: string; marker: MapMarker }[]
  ambiguous: { entityId: string; markers: MapMarker[] }[]
  unlocated: string[]
  effectiveFocusId: string | null
}

/**
 * Matches event participants strictly by stable entityId on active non-archived markers.
 * Never guesses by name; if a participant has multiple active markers on the same map,
 * waits for author disambiguation via preferredMarkerByEntity rather than guessing.
 */
export function buildEventParticipantArcs(
  participantIds: readonly string[],
  activeMarkers: readonly MapMarker[],
  preferredMarkerByEntity: Readonly<Record<string, string>> = {},
  focusEntityId?: string | null,
): EventArcBuildResult {
  const uniqueParticipants = [...new Set(participantIds)]
  const markersByEntity = new Map<string, MapMarker[]>()
  for (const m of activeMarkers) {
    if (m.archivedAt || !m.entityId) continue
    const list = markersByEntity.get(m.entityId) ?? []
    list.push(m)
    markersByEntity.set(m.entityId, list)
  }

  const located: { entityId: string; marker: MapMarker }[] = []
  const ambiguous: { entityId: string; markers: MapMarker[] }[] = []
  const unlocated: string[] = []

  for (const entityId of uniqueParticipants) {
    const matches = markersByEntity.get(entityId) ?? []
    if (matches.length === 0) {
      unlocated.push(entityId)
    } else if (matches.length === 1) {
      located.push({ entityId, marker: matches[0]! })
    } else {
      const preferredId = preferredMarkerByEntity[entityId]
      const chosen = preferredId ? matches.find(m => m.id === preferredId) : undefined
      if (chosen) {
        located.push({ entityId, marker: chosen })
        ambiguous.push({ entityId, markers: matches })
      } else {
        ambiguous.push({ entityId, markers: matches })
      }
    }
  }

  if (located.length < 2) {
    return { arcs: [], located, ambiguous, unlocated, effectiveFocusId: located[0]?.entityId ?? null }
  }

  const effectiveFocusId = focusEntityId && located.some(item => item.entityId === focusEntityId)
    ? focusEntityId
    : located[0]!.entityId
  const hub = located.find(item => item.entityId === effectiveFocusId)!

  const arcs: EventArc[] = located
    .filter(item => item.entityId !== hub.entityId)
    .map(item => ({
      id: `${hub.marker.id}--${item.marker.id}`,
      fromEntityId: hub.entityId,
      toEntityId: item.entityId,
      fromMarker: hub.marker,
      toMarker: item.marker,
    }))

  return { arcs, located, ambiguous, unlocated, effectiveFocusId }
}

export function buildMarkerPatchPayload(
  marker: MapMarker,
  coords: { x: number; y: number },
  expectedVersion = marker.version,
) {
  return {
    label: marker.label,
    note: marker.note,
    entityId: marker.entityId,
    x: Number(Math.max(0, Math.min(1, coords.x)).toFixed(4)),
    y: Number(Math.max(0, Math.min(1, coords.y)).toFixed(4)),
    fromTick: marker.fromTick,
    toTick: marker.toTick,
    expectedVersion,
  }
}
