export type AttachmentOwnerType = 'world' | 'entity' | 'document' | 'event' | 'novel'
export type AttachmentRole = 'attachment' | 'avatar' | 'cover'

export interface V05Capabilities {
  api: string
  schemaVersion: number
  maxBytes: number
  mimeTypes: string[]
  roles: AttachmentRole[]
  ownerTypes: AttachmentOwnerType[]
}

export interface ExportPreviewLimits {
  maxBytes: number
  maxRows: number
  maxDiagnosticRows: number
}

export interface ExportPreview {
  application: string
  format: string
  version: number
  schemaVersion: number
  projectId: string
  exportedAt: string
  bytes: number
  rows: number
  diagnosticRows: number
  limits: ExportPreviewLimits
  canReimport: boolean
}

export interface ProjectImportPreview {
  name: string
  version: number
  sourceSchemaVersion: number
  schemaVersion: number
  counts: Record<string, number>
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function parseNonNegativeCounts(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isNonNegativeInt(value)) return null
    out[key] = value
  }
  return out
}

export function parseImportPreviewPayload(raw: unknown): ProjectImportPreview | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if ('projectId' in obj && obj.projectId !== undefined) return null
  if (typeof obj.name !== 'string' || !obj.name.length) return null
  if (!isNonNegativeInt(obj.version) || obj.version < 1) return null
  if (!isNonNegativeInt(obj.sourceSchemaVersion) || obj.sourceSchemaVersion < 1) return null
  if (!isNonNegativeInt(obj.schemaVersion) || obj.schemaVersion < 1) return null
  const counts = parseNonNegativeCounts(obj.counts)
  if (!counts) return null
  return {
    name: obj.name,
    version: obj.version,
    sourceSchemaVersion: obj.sourceSchemaVersion,
    schemaVersion: obj.schemaVersion,
    counts,
  }
}

export function parseImportResultPayload(raw: unknown): {
  projectId: string
  mainBranchId: string
  name: string
  schemaVersion: number
  counts: Record<string, number>
} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.projectId !== 'string' || !obj.projectId.trim()) return null
  if (typeof obj.mainBranchId !== 'string' || !obj.mainBranchId.trim()) return null
  if (typeof obj.name !== 'string' || !obj.name.length) return null
  if (!isNonNegativeInt(obj.schemaVersion) || obj.schemaVersion < 1) return null
  const counts = parseNonNegativeCounts(obj.counts)
  if (!counts) return null
  return {
    projectId: obj.projectId,
    mainBranchId: obj.mainBranchId,
    name: obj.name,
    schemaVersion: obj.schemaVersion,
    counts,
  }
}

export interface AttachmentRecord {
  id: string
  ownerType: AttachmentOwnerType
  ownerId: string | null
  role: AttachmentRole
  filename: string
  description: string
  mime: string
  bytes: number
  sha256: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  version: number
}

export interface AttachmentListResponse {
  items: AttachmentRecord[]
  total: number
  limit: number
  offset: number
}

export const MAX_PROJECT_TRANSFER_BYTES = 128 * 1024 * 1024 // 128 MiB
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024 // 10 MiB
export const MAX_ATTACHMENT_JSON_BYTES = 14 * 1024 * 1024 // 14 MiB
export const MAX_ATTACHMENT_NAME_LEN = 180
export const MAX_ATTACHMENT_DESC_LEN = 10_000

export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export const ALL_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  'text/plain',
] as const

export const ownerTypeLabels: Record<AttachmentOwnerType, string> = {
  world: '世界观',
  entity: '资料',
  document: '文档',
  event: '事件',
  novel: '小说',
}

export const roleLabels: Record<AttachmentRole, string> = {
  attachment: '普通附件',
  avatar: '头像',
  cover: '封面',
}

export const mimeShortLabels: Record<string, string> = {
  'image/png': 'PNG 图片',
  'image/jpeg': 'JPEG 图片',
  'image/webp': 'WebP 图片',
  'application/pdf': 'PDF 文档',
  'text/plain': '纯文本 TXT',
}

const extensionToMime: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
}

const reservedBaseNames = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function isImageMime(mime: string): boolean {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp'
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1)} MiB`
}

export function formatCount(count: number): string {
  return Number.isFinite(count) ? count.toLocaleString('zh-CN') : '0'
}

export function normalizeMime(raw: string | undefined): string {
  if (!raw) return ''
  const lower = raw.trim().toLowerCase().split(';')[0]?.trim() ?? ''
  if (lower === 'image/jpg') return 'image/jpeg'
  return lower
}

export function mimeFromExtension(filename: string): string | null {
  const trimmed = filename.trim()
  const dot = trimmed.lastIndexOf('.')
  if (dot <= 0 || dot === trimmed.length - 1) return null
  const ext = trimmed.slice(dot).toLowerCase()
  return extensionToMime[ext] ?? null
}

export function validateAttachmentFilename(filename: string): string | null {
  const name = filename.trim()
  if (!name) return '请填写文件名。'
  if (name.length > MAX_ATTACHMENT_NAME_LEN) return `文件名不能超过 ${MAX_ATTACHMENT_NAME_LEN} 个字符。`
  if (name === '.' || name === '..') return '文件名不能为“.”或“..”。'
  if (/[\\/]/.test(name)) return '文件名不能包含路径分隔符（/ 或 \\）。'
  if (/[\u0000-\u001f\u007f]/.test(name)) return '文件名不能包含控制字符。'
  if (/[<>:"|?*]/.test(name)) return '文件名包含不支持的特殊符号（<>:"|?*）。'
  if (/[. ]$/.test(name)) return '文件名末尾不能是空格或句点。'
  const base = name.includes('.') ? name.slice(0, name.indexOf('.')) : name
  if (reservedBaseNames.test(base)) return '文件名不能使用系统保留名称（如 CON、NUL 等）。'
  return null
}

export function validateAttachmentFile(
  file: { name: string; size: number; type?: string },
  role: AttachmentRole,
  maxBytes = MAX_ATTACHMENT_BYTES,
): { ok: true; mime: string } | { ok: false; message: string } {
  const nameError = validateAttachmentFilename(file.name)
  if (nameError) return { ok: false, message: nameError }

  if (file.size < 1) {
    return { ok: false, message: '所选文件为空（0 字节），无法上传。' }
  }
  if (file.size > maxBytes) {
    return {
      ok: false,
      message: `所选文件大小为 ${formatBytes(file.size)}，超出单件上限 ${formatBytes(maxBytes)}。`,
    }
  }

  const extMime = mimeFromExtension(file.name)
  if (!extMime) {
    return {
      ok: false,
      message: role === 'attachment'
        ? '仅支持 PNG、JPEG、WebP 图片，以及 PDF 和 UTF-8 纯文本（.txt）文件。'
        : '头像与封面仅支持 PNG、JPEG 或 WebP 图片文件。',
    }
  }

  const declared = normalizeMime(file.type)
  if (declared && declared !== 'application/octet-stream' && declared !== extMime) {
    return {
      ok: false,
      message: `文件扩展名与文件类型不一致（扩展名对应 ${mimeShortLabels[extMime] ?? extMime}，实际类型为 ${declared}），请核对原文件。`,
    }
  }

  if (role !== 'attachment' && !isImageMime(extMime)) {
    return {
      ok: false,
      message: `${roleLabels[role]}仅支持 PNG、JPEG 或 WebP 图片，不支持上传 ${mimeShortLabels[extMime] ?? extMime}。`,
    }
  }

  // Base64 grows by ~4/3; ensure JSON payload won't exceed 14 MiB limit
  const estimatedBase64Bytes = Math.ceil(file.size / 3) * 4
  if (estimatedBase64Bytes + 16 * 1024 > MAX_ATTACHMENT_JSON_BYTES) {
    return {
      ok: false,
      message: `文件编码后体积接近上传请求上限（${formatBytes(MAX_ATTACHMENT_JSON_BYTES)}），请压缩后重试。`,
    }
  }

  return { ok: true, mime: extMime }
}

export function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf(',')
  const raw = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl
  return raw.replace(/\s+/g, '')
}

export function friendlyTransferError(
  code: string,
  message: string,
  pro: boolean,
  context: 'preview' | 'import' | 'export' | 'backup' = 'import',
): { summary: string; hint?: string; suggestBackup?: boolean } {
  const clean = message.replaceAll('已归档', '已删除').replaceAll('归档', '删除')
  switch (code) {
    case 'PREVIEW_UNSUPPORTED':
      return {
        summary: clean || '当前服务版本不支持导入前文件检查，尚未执行导入。',
        hint: '请核对当前运行的织界版本，或由你主动决定是否直接点击「直接导入为新世界」。系统不会自动改为正式导入。',
      }
    case 'GENERATION_MISSING':
      return {
        summary: clean || '尚未获取当前数据库状态，无法校验或提交文件。',
        hint: '请先刷新页面重新连接当前空间，再继续操作。',
      }
    case 'PROJECT_TRANSFER_LIMIT':
      return {
        summary: clean || '该世界观超出单世界导入导出容量上限（128 MiB 或 20 万行）。',
        hint: '建议改用上方的「整库备份」保存全部世界与附件；已导出的超限旧版 JSON 无法直接作为整库快照恢复，请保留原文件。',
        suggestBackup: true,
      }
    case 'INVALID_PROJECT_REFERENCE':
      return {
        summary: clean || '世界观中存在失效的正文引用，暂无法生成可导回的单世界文件。',
        hint: '请根据提示定位并修正对应文档或引用；修正前可先使用「整库备份」保护全部数据。',
        suggestBackup: true,
      }
    case 'INVALID_PROJECT_IMPORT':
      return {
        summary: clean || (context === 'preview' ? '单世界 JSON 文件检查未通过，未修改任何世界观。' : '单世界 JSON 文件校验未通过，未新增世界观。'),
        hint: '请确认文件未截断、未被手动改坏，且版本为受支持的织界单世界导出文件（v1–v8）。原文件不会被修改。',
      }
    case 'LOCAL_EXPORT_REQUIRED':
      return {
        summary: clean || '该项目包含附件（含回收站内的附件），需要在本机工作台中导出。',
        hint: '公网测试空间仅支持导出不含附件的世界观；请在本机织界工作台完成带附件导出。',
      }
    case 'RESTORED':
      return {
        summary: clean || (context === 'preview' ? '服务已重启或整库已恢复，已清除过期的文件检查摘要。' : '服务已重启或整库已恢复，当前页面已过期。'),
        hint: '请先保留并复制页面中尚未保存的内容，然后重新载入工作台。',
      }
    case 'PREVIEW_CHANGED':
      return {
        summary: clean || '恢复预览已过期，因为当前库或所选备份发生了变化。',
        hint: '已为你重新获取最新恢复范围，请核对后再确认恢复。',
      }
    case 'INVALID_BACKUP':
      return {
        summary: clean || '所选整库备份校验失败，原数据库保持不变。',
        hint: '请核对备份文件完整性，或改选其他可用备份。',
      }
    case 'UNSAFE_BACKUP':
      return {
        summary: clean || '备份目录含链接、未知文件或无法安全读取的内容，已中止删除。',
        hint: '系统拒绝递归强删非标准目录，请手动核对本机备份目录。',
      }
    case 'BACKUP_DELETE_FAILED':
      return {
        summary: clean || '备份删除未能完整结束（可能文件被占用或中途中断）。',
        hint: '请先刷新备份列表并核对磁盘剩余文件，不要盲目重复删除。',
      }
    case 'BACKUP_NOT_FOUND':
      return {
        summary: clean || '找不到该备份目录，可能已在其他页面删除。',
        hint: '请刷新备份列表核对最新状态。',
      }
    case 'PURGE_STALE':
    case 'PURGE_CONFIRMATION':
      return {
        summary: clean || '清理范围或数据状态已发生变化，原确认已失效。',
        hint: '请重新预览并确认后再提交。',
      }
    case 'PUBLIC_MODE_DISABLED':
      return {
        summary: '当前为公网测试模式，此功能仅在本机工作台中可用。',
      }
    case 'STORAGE_USAGE_UNAVAILABLE':
      return {
        summary: clean || '暂时无法只读统计存储空间。',
        hint: '数据库可能正被占用、存在待处理日志或文件状态无法安全确认。原有备份与导出仍可使用，请勿手动删除日志或旁文件。',
      }
    case 'SPACE_FILE_UNAVAILABLE':
      return {
        summary: clean || '当前独立空间文件状态不安全或不可访问，已停止打开该空间。',
        hint: '请联系维护者核查独立空间目录与文件链接，不要覆盖或强行删除文件。',
      }
    case 'ABORTED':
    case 'TRANSFER_UNCERTAIN':
      return {
        summary: clean,
        hint: context === 'preview'
          ? '只检查文件不会修改数据库，你可以随时重新检查。'
          : '请先点击「刷新世界列表核对」确认目标世界是否已经生成，切勿在未核对前直接重复提交。',
      }
    default:
      return {
        summary: pro ? clean : clean.replaceAll('项目', '世界观').replaceAll('实体', '资料'),
      }
  }
}

export function friendlyAttachmentError(code: string, message: string): string {
  const clean = message.replaceAll('已归档', '已删除').replaceAll('归档', '删除')
  switch (code) {
    case 'ATTACHMENT_CHANGED':
      return '该文件已在其他页面被修改，已刷新为最新版本，请核对后再决定是否继续操作。'
    case 'ATTACHMENT_SLOT_TAKEN':
      return '当前位置已有另一张活动图片（可能来自其他页面），已刷新最新状态，请核对后再决定是否替换。'
    case 'OWNER_ARCHIVED':
      return '所属内容已在回收站中，请先恢复后再上传或修改附件。'
    case 'ATTACHMENT_ARCHIVED':
      return '该附件已在回收站中，请先恢复后再查看正文或编辑信息。'
    case 'ATTACHMENT_NOT_ARCHIVED':
      return '该附件仍在使用中，请先移入回收站后再彻底删除。'
    case 'PURGE_STALE':
      return '回收站文件已发生变化，原清空预览已失效，请重新预览后再确认。'
    case 'PROJECT_ARCHIVED':
      return '当前世界观已在回收站中，请先恢复世界观后再修改附件。'
    case 'INVALID_ATTACHMENT_NAME':
      return clean || '文件名不符合安全规范，请检查是否含非法字符或超出长度限制。'
    case 'INVALID_ATTACHMENT':
      return clean || '文件内容与类型校验未通过（可能文件损坏、扩展名不符或编码无效），请检查原文件。'
    case 'INVALID_ATTACHMENT_ROLE':
    case 'INVALID_OWNER':
      return clean || '所选文件用途与当前位置不匹配。'
    case 'OWNER_NOT_FOUND':
    case 'ATTACHMENT_NOT_FOUND':
      return clean || '找不到对应目标或附件，可能已被移除，请刷新列表核对。'
    case 'PUBLIC_MODE_DISABLED':
      return '公网测试模式下暂不开放附件功能，请在本机工作台使用。'
    case 'RESTORED':
      return '服务已重启或整库已恢复，请先保留当前输入，重新载入页面后再试。'
    default:
      return clean || '附件操作失败，请核对文件与网络状态后重试。'
  }
}
