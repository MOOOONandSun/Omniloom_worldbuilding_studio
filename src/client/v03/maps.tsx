import { useEffect, useRef, useState } from 'react'
import type { ProjectOverview, WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import { ConfirmDialog, distinguish } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { CalendarDateInput, defaultPrecision } from '../time/date-input'
import { RemoteStatus, timeText, useRemote } from '../history/common'
import { readImageAsBase64 } from './types'
import type { MapDetail, MapLayer, MapMarker, WorldMap } from './types'
import { SingleTrashPurgeDialog } from '../v11/purge-dialog'
import type { SinglePurgeTarget } from '../v11/purge-dialog'
import './v03.css'
import '../v11/v11.css'

export function MapsView({
  root, branchId, branchName, overview, calendar, pro, readOnly, initialMapId, onOpenEntity, onOpenWorldTrash, onActiveMapChange, run,
}: {
  root: string
  branchId: string
  branchName: string
  overview: ProjectOverview
  calendar: WorldCalendar
  pro: boolean
  readOnly: boolean
  initialMapId?: string
  onOpenEntity: (id: string) => void
  onOpenWorldTrash?: () => void
  onActiveMapChange?: (id?: string) => void
  run: Run
}) {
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

  const detailQuery = new URLSearchParams()
  if (filterByTime && viewDate.tick !== null && !viewDate.error) detailQuery.set('tick', String(viewDate.tick))
  if (showTrash) detailQuery.set('includeDeleted', '1')
  const detailUrl = effectiveMapId ? `${root}/v03/maps/${effectiveMapId}${detailQuery.toString() ? '?' + detailQuery : ''}` : ''
  const detailRemote = useRemote<MapDetail>(detailUrl, refreshKey)
  const mapDetail = detailRemote.value

  const activeLayers = (mapDetail?.layers ?? []).filter(l => !l.archivedAt)
  const currentLayer = (mapDetail?.layers ?? []).find(l => l.id === activeLayerId) ?? activeLayers[0] ?? mapDetail?.layers[0]
  const allVisibleMarkers = (mapDetail?.layers ?? []).flatMap(l => l.markers.map(m => ({ marker: m, layer: l })))
  const selectedPair = allVisibleMarkers.find(item => item.marker.id === selectedMarkerId)
  const activeEntities = overview.entities.filter(e => !e.archivedAt)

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
      } else {
        const created = await request<MapMarker>(`${root}/v03/maps/${mapDetail.id}/layers/${markerForm.layerId}/markers`, 'POST', payload)
        setSelectedMarkerId(created.id)
      }
      setPlacingMarker(false)
      setRefreshKey(k => k + 1)
    }, markerForm.id ? '标记已保存' : '标记已添加')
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

  function onCanvasClick(e: React.MouseEvent<HTMLDivElement>) {
    if (readOnly || !mapDetail || mapDetail.archivedAt) return
    if (!currentLayer || currentLayer.archivedAt) return
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const x = Number(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)).toFixed(4))
    const y = Number(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)).toFixed(4))
    if (placingMarker) {
      setMarkerForm(prev => ({ ...prev, x, y, layerId: prev.layerId || currentLayer.id }))
    } else {
      startMarkerForm(undefined, currentLayer.id, { x, y })
    }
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
          <div
            className="map-canvas-frame"
            data-readonly={readOnly || !!mapDetail.archivedAt || !currentLayer}
            style={{ aspectRatio: `${mapDetail.width} / ${mapDetail.height}`, minHeight: 280 }}
            onClick={onCanvasClick}
          >
            {mapDetail.layers.filter(l => !l.archivedAt && l.imageMime).map(layer => (
              <img
                key={layer.id + ':' + layer.version}
                className="map-layer-img"
                src={`/api/projects${root}/v03/maps/${mapDetail.id}/layers/${layer.id}/image?v=${layer.version}`}
                alt={layer.name}
              />
            ))}
            {allVisibleMarkers.filter(item => !item.marker.archivedAt).map(({ marker }) => (
              <button
                key={marker.id}
                type="button"
                className="map-pin"
                aria-pressed={selectedMarkerId === marker.id}
                style={{ left: `${marker.x * 100}%`, top: `${marker.y * 100}%` }}
                onClick={e => { e.stopPropagation(); setSelectedMarkerId(marker.id) }}
              >
                {marker.label}
              </button>
            ))}
            {placingMarker && (
              <span className="map-pin draft-pin" style={{ left: `${markerForm.x * 100}%`, top: `${markerForm.y * 100}%` }}>
                {markerForm.label || '新标记位置'}
              </span>
            )}
            <span className="map-empty-grid-hint">
              {currentLayer ? `当前图层：${currentLayer.name} · 点击画布放置标记` : '请先在右侧添加一个图层'}
            </span>
          </div>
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
