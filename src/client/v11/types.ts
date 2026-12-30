import type { BackupRecord } from '../../shared/backups'
import { formatErrorMessage, RequestError } from '../api'
import type { AttachmentOwnerType, AttachmentRole } from '../v05/types'

export interface WorldPurgeItem {
  id: string
  name: string
  archivedAt: string
  entities: number
  documents: number
  events: number
  attachments: number
  attachmentBytes: number
}

export interface WorldPurgePreview {
  projects: WorldPurgeItem[]
  token: string
  confirm: '彻底删除世界观' | '清空世界观回收站'
}

export interface WorldPurgeResult {
  purged: WorldPurgeItem[]
}

export const trashKinds = [
  'document', 'map', 'layer', 'marker', 'novel', 'volume', 'chapter', 'scene',
  'thread', 'node', 'knowledge', 'entity', 'event', 'attachment', 'branch', 'experiment',
] as const

export type TrashKind = typeof trashKinds[number]

export interface TrashCountGroup {
  total: number
  eligible: number
  blocked: number
  cascade: number
}

export interface TrashEntry {
  kind: TrashKind
  id: string
  title: string
  archivedAt: string | null
  version: number | null
  cascade: boolean
  eligible: boolean
  counts: Record<string, number>
}

export interface TrashPreview {
  token: string
  counts: Partial<Record<TrashKind, TrashCountGroup>>
  items: TrashEntry[]
  attachmentBytes: number
  mapImageBytes: number
}

export interface TrashPurgeResult {
  purged: Partial<Record<TrashKind, number>>
  skipped: TrashEntry[]
  attachmentBytes: number
  mapImageBytes: number
}

export interface AttachmentTrashFilter {
  ownerType?: AttachmentOwnerType
  ownerId?: string
  role?: AttachmentRole
}

export interface AttachmentPurgeResult {
  id: string
  purged: number
  releasedBytes: number
}

export interface AttachmentTrashPreview {
  count: number
  releasedBytes: number
  token: string
}

export interface AttachmentTrashEmptyResult {
  purged: number
  releasedBytes: number
}

export interface BackupDeletePreview {
  id: string
  backup: BackupRecord | null
  unreadable: boolean
  files: string[]
  bytes: number
  token: string
}

export interface BackupDeleteResult {
  id: string
  deleted: boolean
  bytes: number
}

export const trashKindLabels: Record<TrashKind, string> = {
  attachment: '附件与图片',
  document: '自由文档',
  map: '历史地图',
  layer: '地图图层',
  marker: '地图标记',
  novel: '小说作品',
  volume: '小说卷',
  chapter: '小说章',
  scene: '小说场景',
  thread: '创作线',
  node: '创作节点',
  knowledge: '角色认知',
  entity: '资料',
  event: '事件',
  experiment: '推演实验',
  branch: '世界线分支',
}

export const trashReasonLabels: Record<string, string> = {
  facts: '历史事实',
  referenceFacts: '被其他事实引用',
  relations: '发出关系历史',
  incomingRelations: '指向关系历史',
  simulation_bindings: '推演实验绑定',
  document_links: '自由文档关联',
  documentReferences: '文档正文动态引用',
  sceneReferences: '小说场景动态引用',
  event_participants: '事件参与记录',
  events: '事件地点引用',
  map_markers: '地图标记关联',
  knowledge_records: '角色认知或下游传播',
  subjects: '认知涉及对象',
  novel_scene_entities: '小说场景出场资料',
  story_threads: '创作线关联',
  story_thread_nodes: '创作节点关联',
  calendar_eras: '历法纪元锚点',
  event_effect_batches: '事件已应用效果',
  simulation_outputs: '推演采纳收据',
  novel_scenes: '小说场景关联',
  attachments: '关联附件',
  acceptedRuns: '已采纳推演运行',
  branchHistory: '世界线历史记录',
  archivedBranch: '所属世界线在回收站中（请先恢复世界线）',
  parent: '随上级一并清理',
  layer: '下属地图图层',
  marker: '下属地图标记',
  volume: '下属小说卷',
  chapter: '下属小说章',
  scene: '下属小说场景',
  node: '下属创作节点',
  realms: '下属内部世界',
  branches: '关联世界线',
  runs: '推演运行记录',
  entities: '绑定资料',
  fields: '所属属性',
  history: '历史记录',
  documents: '自由文档引用',
  scenes: '小说场景引用',
  experiments: '推演实验',
}

export function formatCountsSummary(counts: Record<string, number> | undefined): string {
  if (!counts) return ''
  const parts = Object.entries(counts)
    .filter(([, n]) => typeof n === 'number' && n > 0)
    .map(([key, n]) => `${trashReasonLabels[key] ?? key} ${n}`)
  return parts.join(' · ')
}

export function formatPurgedSummary(purged: Partial<Record<TrashKind, number>>): string {
  const parts = Object.entries(purged)
    .filter(([, n]) => typeof n === 'number' && n > 0)
    .map(([kind, n]) => `${trashKindLabels[kind as TrashKind] ?? kind} ${n}`)
  return parts.join(' · ')
}

export function extractErrorCounts(err: unknown): Record<string, number> | undefined {
  if (!(err instanceof RequestError) || !err.data || typeof err.data !== 'object') return undefined
  const raw = (err.data as { counts?: unknown }).counts
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

export function formatErrorWithCounts(err: unknown, pro: boolean, fallback = '操作失败，请刷新后重试。'): string {
  const rawMsg = err instanceof Error ? err.message : fallback
  const base = formatErrorMessage(rawMsg || fallback, pro)
  const counts = extractErrorCounts(err)
  const detail = formatCountsSummary(counts)
  return detail ? `${base}（${detail}）` : base
}

export function sumTrashCounts(preview: TrashPreview): {
  total: number
  eligible: number
  blocked: number
  cascade: number
  totalBytes: number
} {
  let total = 0
  let eligible = 0
  let blocked = 0
  let cascade = 0
  for (const group of Object.values(preview.counts)) {
    if (!group) continue
    total += group.total
    eligible += group.eligible
    blocked += group.blocked
    cascade += group.cascade
  }
  return {
    total,
    eligible,
    blocked,
    cascade,
    totalBytes: (preview.attachmentBytes ?? 0) + (preview.mapImageBytes ?? 0),
  }
}
