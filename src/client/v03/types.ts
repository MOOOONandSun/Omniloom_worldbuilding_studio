import type { SnapshotStatement } from '../../shared/history'
import type { FieldDefinition } from '../../shared/projects'
import type { CanonStatus } from '../../shared/time'

export interface V03Capabilities {
  api: string
  schemaVersion: number
  importProject: boolean
  mainBranchFallback: boolean
  features: string[]
}

export interface ProjectImportResult {
  projectId: string
  name: string
  mainBranchId: string
  schemaVersion: number
  counts: Record<string, number>
}

export interface DefinitionDependencies {
  id: string
  counts: Record<string, number>
  canDelete: boolean
}

export interface ReversalBlocker {
  recordId: string
  code: 'LATER_EDIT' | 'FIELD_UNAVAILABLE' | 'RELATION_DUPLICATE' | 'ALREADY_REVERSED'
}

export interface ReversalPreview {
  eventId: string
  batchId: string
  originalRevision: number
  latestRevision: number
  reversedRevision?: number
  remove: SnapshotStatement[]
  restore: SnapshotStatement[]
  blockers: ReversalBlocker[]
  token: string
}

export interface Universe {
  id: string
  name: string
  summary: string
  version: number
}

export interface Realm {
  id: string
  universeId: string
  name: string
  summary: string
  version: number
}

export interface WorldlineBranch {
  id: string
  name: string
  isMain: boolean
  version: number
  archivedAt: string | null
  parentId: string | null
  forkTick: number | null
  basisRevision: number | null
  createdRevision: number
  universeId: string | null
  realmId: string | null
  inherited?: { facts: number; relations: number }
}

export interface HistoricalSnapshot {
  id: string
  name: string
  summary: string
  branchId: string
  tick: number
  revision: number
  capturedAt: string
  version: number
}

export interface SnapshotDetail extends HistoricalSnapshot {
  statements: SnapshotStatement[]
}

export interface BranchCoordinate {
  branchId: string
  tick: number
  revision: number
}

export interface BranchCompareResult {
  from: BranchCoordinate
  to: BranchCoordinate
  removed: SnapshotStatement[]
  added: SnapshotStatement[]
}

export interface WorldMap {
  id: string
  branchId: string
  name: string
  summary: string
  width: number
  height: number
  version: number
  archivedAt: string | null
}

export interface MapMarker {
  id: string
  mapId: string
  layerId: string
  entityId: string | null
  label: string
  note: string
  x: number
  y: number
  fromTick: number | null
  toTick: number | null
  version: number
  archivedAt: string | null
}

export interface MapLayer {
  id: string
  mapId: string
  name: string
  sortIndex: number
  fromTick: number | null
  toTick: number | null
  imageMime: 'image/png' | 'image/jpeg' | 'image/webp' | null
  version: number
  archivedAt: string | null
  markers: MapMarker[]
}

export interface MapDetail extends WorldMap {
  layers: MapLayer[]
}

export type KnowledgeAttitude = 'believes' | 'doubts' | 'rejects' | 'unknown'

export interface KnowledgeRecord {
  id: string
  branchId: string
  holderId: string
  subjectId: string | null
  sourceEventId: string | null
  basisFactId: string | null
  receivedFromId: string | null
  claim: string
  source: string
  attitude: KnowledgeAttitude
  canonStatus: CanonStatus
  learnedTick: number | null
  endedTick: number | null
  version: number
  archivedAt: string | null
}

export interface KnowledgeList {
  branchId: string
  tick: number | null
  records: KnowledgeRecord[]
  timePending: KnowledgeRecord[]
}

export interface NovelSummary {
  id: string
  title: string
  summary: string
  version: number
  archivedAt: string | null
}

export interface NovelSceneSummary {
  id: string
  novelId: string
  parentId: string
  title: string
  outline: string
  position: number
  branchId: string | null
  worldTick: number | null
  eventId: string | null
  version: number
  archivedAt: string | null
}

export interface NovelSceneDetail extends NovelSceneSummary {
  body: string
  entityIds: string[]
}

export interface NovelChapter {
  id: string
  novelId: string
  parentId: string
  title: string
  outline: string
  position: number
  version: number
  archivedAt: string | null
  scenes: NovelSceneSummary[]
}

export interface NovelVolume {
  id: string
  novelId: string
  title: string
  outline: string
  position: number
  version: number
  archivedAt: string | null
  chapters: NovelChapter[]
}

export interface NovelOutline extends NovelSummary {
  volumes: NovelVolume[]
}

export type StoryThreadKind = 'storyline' | 'foreshadowing' | 'characterArc'
export type StoryNodePhase = 'beat' | 'plant' | 'payoff' | 'turningPoint'

export interface StoryThread {
  id: string
  kind: StoryThreadKind
  novelId: string | null
  characterId: string | null
  title: string
  summary: string
  version: number
  archivedAt: string | null
}

export interface StoryThreadNode {
  id: string
  threadId: string
  branchId: string | null
  sceneId: string | null
  eventId: string | null
  title: string
  note: string
  phase: StoryNodePhase
  narrativeOrder: number
  worldTick: number | null
  version: number
  archivedAt: string | null
}

export interface StoryThreadDetail extends StoryThread {
  order: 'narrative' | 'world'
  nodes: StoryThreadNode[]
}

export const v03Sections = {
  maps: '历史地图',
  worldlines: '世界线与快照',
  knowledge: '角色认知',
  novels: '小说工坊',
  'story-threads': '创作线',
} as const

export type V03Section = keyof typeof v03Sections

export function isV03Section(section: string | undefined): section is V03Section {
  return section !== undefined && Object.hasOwn(v03Sections, section)
}

export const attitudeLabels: Record<KnowledgeAttitude, string> = {
  believes: '相信',
  doubts: '存疑',
  rejects: '否认',
  unknown: '未知',
}

export const threadKindLabels: Record<StoryThreadKind, string> = {
  storyline: '故事线',
  foreshadowing: '伏笔',
  characterArc: '人物成长弧',
}

export const nodePhaseLabels: Record<StoryNodePhase, string> = {
  beat: '节拍',
  plant: '埋设',
  payoff: '回收',
  turningPoint: '转折点',
}

export const reversalBlockerLabels: Record<ReversalBlocker['code'], string> = {
  LATER_EDIT: '存在后续修改，无法直接撤回原记录',
  FIELD_UNAVAILABLE: '目标属性已不可用或组件已解绑',
  RELATION_DUPLICATE: '恢复将与当前已生效的关系重复',
  ALREADY_REVERSED: '该批次此前已完成撤回',
}

export const dependencyCountLabels: Record<string, string> = {
  entities: '资料',
  fields: '属性',
  history: '历史记录',
  documents: '自由文档引用',
  scenes: '小说场景引用',
  experiments: '推演实验',
  realms: '内部世界',
  branches: '世界线',
  runs: '推演运行',
}

export function fieldLabel(field: Pick<FieldDefinition, 'key' | 'displayName'>): string {
  return field.displayName?.trim() || field.key
}

const allowedMapMimes = new Set(['image/png', 'image/jpeg', 'image/webp'])
export const maxMapImageBytes = 2 * 1024 * 1024

export function readImageAsBase64(file: File): Promise<{ mime: 'image/png' | 'image/jpeg' | 'image/webp'; base64: string }> {
  return new Promise((resolve, reject) => {
    if (!allowedMapMimes.has(file.type)) {
      reject(new Error('仅支持 PNG、JPEG 或 WebP 格式的本地图片。'))
      return
    }
    if (file.size > maxMapImageBytes) {
      reject(new Error('地图图像不能超过 2 MiB，请压缩后再试。'))
      return
    }
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取本地图片失败，请重试。'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) {
        reject(new Error('图片数据格式无效。'))
        return
      }
      resolve({
        mime: file.type as 'image/png' | 'image/jpeg' | 'image/webp',
        base64: result.slice(comma + 1),
      })
    }
    reader.readAsDataURL(file)
  })
}
