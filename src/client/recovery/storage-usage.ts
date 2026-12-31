import type { StorageFileUsage, StorageProjectUsage, StorageTotals, StorageUsage } from '../../shared/storage-usage'
import { parseErrorResponse, RequestError, studioRawFetch } from '../api'
import { formatBytes, formatCount } from '../v05/types'

export type { StorageFileUsage, StorageProjectUsage, StorageTotals, StorageUsage }

export type StorageUsageErrorState =
  | { kind: 'unsupported'; message: string }
  | { kind: 'unavailable'; message: string }
  | { kind: 'restored'; message: string }
  | { kind: 'auth'; message: string }
  | { kind: 'error'; message: string }

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function parseTotals(raw: unknown): StorageTotals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (!isNonNegativeInt(obj.records) || !isNonNegativeInt(obj.logicalBytes)) return null
  const att = obj.attachments
  if (!att || typeof att !== 'object' || Array.isArray(att)) return null
  const a = att as Record<string, unknown>
  if (
    !isNonNegativeInt(a.count) ||
    !isNonNegativeInt(a.bytes) ||
    !isNonNegativeInt(a.archivedCount) ||
    !isNonNegativeInt(a.archivedBytes)
  ) return null
  return {
    records: obj.records,
    logicalBytes: obj.logicalBytes,
    attachments: {
      count: a.count,
      bytes: a.bytes,
      archivedCount: a.archivedCount,
      archivedBytes: a.archivedBytes,
    },
  }
}

function parseFileUsage(raw: unknown): StorageFileUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.status === 'present') {
    if (!isNonNegativeInt(obj.bytes)) return null
    return { status: 'present', bytes: obj.bytes }
  }
  if ((obj.status === 'missing' || obj.status === 'unknown') && obj.bytes === null) {
    return { status: obj.status, bytes: null }
  }
  return null
}

function parseSqliteUsage(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (
    !isNonNegativeInt(obj.pageSize) ||
    !isNonNegativeInt(obj.pageCount) ||
    !isNonNegativeInt(obj.freelistCount) ||
    !isNonNegativeInt(obj.reusableBytes)
  ) return null
  return {
    pageSize: obj.pageSize,
    pageCount: obj.pageCount,
    freelistCount: obj.freelistCount,
    reusableBytes: obj.reusableBytes,
  }
}

export function validateStorageUsagePayload(raw: unknown): StorageUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.database !== 'disk' && obj.database !== 'memory' && obj.database !== 'missing') return null
  const totals = parseTotals(obj.totals)
  if (!totals || !Array.isArray(obj.projects)) return null

  const projects: StorageProjectUsage[] = []
  for (const item of obj.projects) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const pObj = item as Record<string, unknown>
    if (typeof pObj.projectId !== 'string' || !pObj.projectId.trim() || typeof pObj.archived !== 'boolean') return null
    const pTotals = parseTotals(pObj)
    if (!pTotals) return null
    projects.push({ projectId: pObj.projectId, archived: pObj.archived, ...pTotals })
  }

  if (obj.database === 'missing') {
    if (obj.sqlite !== null || obj.files !== null) return null
    return { database: 'missing', sqlite: null, files: null, projects, totals }
  }

  const sqlite = parseSqliteUsage(obj.sqlite)
  if (!sqlite) return null

  if (obj.database === 'memory') {
    if (obj.files !== null) return null
    return { database: 'memory', sqlite, files: null, projects, totals }
  }

  if (!obj.files || typeof obj.files !== 'object' || Array.isArray(obj.files)) return null
  const filesObj = obj.files as Record<string, unknown>
  const main = parseFileUsage(filesObj.main)
  const wal = parseFileUsage(filesObj.wal)
  const shm = parseFileUsage(filesObj.shm)
  const journal = parseFileUsage(filesObj.journal)
  if (!main || !wal || !shm || !journal) return null
  return {
    database: 'disk',
    sqlite,
    files: { main, wal, shm, journal },
    projects,
    totals,
  }
}

export function formatStorageFileCell(file: StorageFileUsage, pro = false): string {
  if (file.status === 'present') {
    return `${formatBytes(file.bytes)}${pro ? `（${formatCount(file.bytes)} B）` : ''}`
  }
  return file.status === 'missing' ? '未生成' : '无法测量'
}

export function classifyStorageUsageError(err: unknown): StorageUsageErrorState {
  if (err instanceof RequestError) {
    if (err.status === 404 || err.status === 405 || err.code === 'HTTP_404' || err.code === 'HTTP_405' || err.code === 'NOT_FOUND') {
      return {
        kind: 'unsupported',
        message: '当前服务版本暂未提供只读空间分析，以下仅显示导出预检与独立备份统计（未获取项不计为 0）。',
      }
    }
    if (err.code === 'AUTH_REQUIRED' || err.status === 401 || err.status === 403) {
      return {
        kind: 'auth',
        message: err.message || '当前会话权限已失效，请重新验证后再查看空间占用。',
      }
    }
    if (err.code === 'RESTORED') {
      return {
        kind: 'restored',
        message: err.message || '服务已重启或整库已恢复，已停止使用旧统计结果；请先保留未保存草稿并重新载入工作台。',
      }
    }
    if (err.code === 'STORAGE_USAGE_UNAVAILABLE') {
      return {
        kind: 'unavailable',
        message: '暂时无法统计空间占用（数据库可能正被占用、存在待处理日志、尚未打开或文件状态无法安全确认）。原有备份与导出工具可继续使用，请勿手动删除日志或旁文件。',
      }
    }
    if (err.code === 'SPACE_FILE_UNAVAILABLE') {
      return {
        kind: 'unavailable',
        message: '当前独立空间文件状态不安全或不可访问，已停止打开该空间；请联系维护者核查独立目录与文件链接，切勿强行删除或覆盖。',
      }
    }
    return {
      kind: 'error',
      message: err.message || '读取空间占用失败，请稍后手动刷新重试。',
    }
  }
  return {
    kind: 'error',
    message: err instanceof Error && err.message ? err.message : '无法读取空间占用，请稍后手动刷新重试。',
  }
}

export async function fetchStorageUsage(signal?: AbortSignal): Promise<StorageUsage> {
  let response: Response
  const timeoutSignal = AbortSignal.timeout(30_000)
  const combinedSignal = signal
    ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : signal)
    : timeoutSignal
  try {
    response = await studioRawFetch('/api/storage/usage', {
      method: 'GET',
      signal: combinedSignal,
      sendGeneration: true,
    })
  } catch (err) {
    if (err instanceof RequestError) throw err
    if (signal?.aborted) throw err
    throw new RequestError('REQUEST_FAILED', '无法连接服务读取空间占用，请检查服务状态后重试。')
  }
  if (!response.ok) {
    throw await parseErrorResponse(response, '暂时无法统计空间占用。', true)
  }
  const data = await response.json().catch(() => null)
  const parsed = validateStorageUsagePayload(data)
  if (!parsed) {
    throw new RequestError('INVALID_RESPONSE', '服务返回了无法解析的存储统计数据。')
  }
  return parsed
}
