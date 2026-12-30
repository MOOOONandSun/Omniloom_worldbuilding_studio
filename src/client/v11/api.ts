import { parseErrorResponse, request, RequestError, studioFetch } from '../api'
import type {
  AttachmentPurgeResult,
  AttachmentTrashEmptyResult,
  AttachmentTrashFilter,
  AttachmentTrashPreview,
  BackupDeletePreview,
  BackupDeleteResult,
  TrashKind,
  TrashPreview,
  TrashPurgeResult,
  WorldPurgePreview,
  WorldPurgeResult,
} from './types'

function buildAttachmentFilterBody(filter: AttachmentTrashFilter): Record<string, string> {
  const body: Record<string, string> = {}
  if (filter.ownerType) body.ownerType = filter.ownerType
  if (filter.ownerId && filter.ownerType && filter.ownerType !== 'world') {
    body.ownerId = filter.ownerId
  }
  if (filter.role) body.role = filter.role
  return body
}

export async function previewWorldTrash(projectId?: string): Promise<WorldPurgePreview> {
  return request<WorldPurgePreview>(
    '/trash/preview',
    'POST',
    projectId ? { projectId } : {},
    { timeoutMs: 60_000 },
  )
}

export async function purgeWorldTrash(params: {
  projectId?: string
  token: string
  confirm: '彻底删除世界观' | '清空世界观回收站'
}): Promise<WorldPurgeResult> {
  const body = params.projectId
    ? { projectId: params.projectId, token: params.token, confirm: params.confirm }
    : { token: params.token, confirm: params.confirm }
  return request<WorldPurgeResult>('/trash/purge', 'POST', body, { timeoutMs: 180_000 })
}

export async function fetchWorldTrash(root: string): Promise<TrashPreview> {
  return request<TrashPreview>(`${root}/trash`, 'GET', undefined, { timeoutMs: 60_000 })
}

export async function previewTrashItem(root: string, kind: TrashKind, id: string): Promise<TrashPreview> {
  return request<TrashPreview>(`${root}/trash/preview`, 'POST', { kind, id }, { timeoutMs: 60_000 })
}

export async function purgeTrashItem(
  root: string,
  kind: TrashKind,
  id: string,
  token: string,
): Promise<TrashPurgeResult> {
  return request<TrashPurgeResult>(
    `${root}/trash/purge`,
    'POST',
    { kind, id, token, confirm: '彻底删除' },
    { timeoutMs: 120_000 },
  )
}

export async function emptyWorldTrash(root: string, token: string): Promise<TrashPurgeResult> {
  return request<TrashPurgeResult>(
    `${root}/trash/empty`,
    'POST',
    { token, confirm: '清空回收站' },
    { timeoutMs: 180_000 },
  )
}

export async function purgeAttachment(
  root: string,
  attachmentId: string,
  expectedVersion: number,
): Promise<AttachmentPurgeResult> {
  const q = new URLSearchParams({ expectedVersion: String(expectedVersion) })
  return request<AttachmentPurgeResult>(
    `${root}/v05/attachments/${encodeURIComponent(attachmentId)}?${q}`,
    'DELETE',
    undefined,
    { timeoutMs: 60_000 },
  )
}

export async function previewAttachmentTrash(
  root: string,
  filter: AttachmentTrashFilter = {},
): Promise<AttachmentTrashPreview> {
  return request<AttachmentTrashPreview>(
    `${root}/v05/attachments/trash/preview`,
    'POST',
    buildAttachmentFilterBody(filter),
    { timeoutMs: 60_000 },
  )
}

export async function emptyAttachmentTrash(
  root: string,
  filter: AttachmentTrashFilter,
  token: string,
): Promise<AttachmentTrashEmptyResult> {
  return request<AttachmentTrashEmptyResult>(
    `${root}/v05/attachments/trash/empty`,
    'POST',
    {
      ...buildAttachmentFilterBody(filter),
      token,
      confirm: '清空附件回收站',
    },
    { timeoutMs: 120_000 },
  )
}

async function backupJsonRequest<T>(
  path: string,
  method: 'GET' | 'DELETE',
  body?: object,
  timeoutMs = 60_000,
): Promise<T> {
  let response: Response
  try {
    response = await studioFetch('/api/backups' + path, body, method, AbortSignal.timeout(timeoutMs))
  } catch (err) {
    if (err instanceof RequestError) throw err
    throw new RequestError('TRANSFER_UNCERTAIN', '备份操作超时或连接中断，请先刷新备份列表核对磁盘状态。')
  }
  if (!response.ok) {
    throw await parseErrorResponse(response, '备份清理请求失败，请刷新列表后核对。', true)
  }
  const result = await response.json().catch(() => null)
  if (!result) throw new RequestError('INVALID_RESPONSE', '服务返回了无法解析的备份清理信息。')
  return result as T
}

export async function previewBackupDelete(id: string): Promise<BackupDeletePreview> {
  return backupJsonRequest<BackupDeletePreview>(`/${encodeURIComponent(id)}/delete-preview`, 'GET', undefined, 60_000)
}

export async function confirmBackupDelete(id: string, token: string): Promise<BackupDeleteResult> {
  return backupJsonRequest<BackupDeleteResult>(
    `/${encodeURIComponent(id)}`,
    'DELETE',
    { confirm: '删除备份', token },
    120_000,
  )
}
