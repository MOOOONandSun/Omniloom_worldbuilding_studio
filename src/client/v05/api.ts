import { databaseGenerationHeader } from '../../shared/backups'
import { projectWriteHeader } from '../../shared/projects'
import {
  buildRequestError,
  checkResponseGeneration,
  getPageGeneration,
  parseErrorResponse,
  request,
  RequestError,
  studioRawFetch,
} from '../api'
import type { ProjectImportResult } from '../v03/types'
import {
  parseImportPreviewPayload,
  parseImportResultPayload,
  stripDataUrlPrefix,
} from './types'
import type {
  AttachmentListResponse,
  AttachmentOwnerType,
  AttachmentRecord,
  AttachmentRole,
  ExportPreview,
  ProjectImportPreview,
  V05Capabilities,
} from './types'

export async function probeV05Capabilities(root: string): Promise<V05Capabilities | undefined> {
  try {
    const caps = await request<V05Capabilities>(root + '/v05/capabilities')
    if (caps && caps.api === 'omniloom-v0.5-backend') return caps
    return undefined
  } catch {
    return undefined
  }
}

export async function fetchExportPreview(projectId: string, signal?: AbortSignal): Promise<ExportPreview> {
  return request<ExportPreview>(`/${projectId}/export/preview`, 'GET', undefined, {
    timeoutMs: 60_000,
    signal,
  })
}

function parseFilenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (star?.[1]) {
    try { return decodeURIComponent(star[1]) } catch { /* fall through */ }
  }
  const plain = /filename="([^"]+)"|filename=([^;\s]+)/i.exec(header)
  return (plain?.[1] || plain?.[2] || fallback).trim() || fallback
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = objectUrl
    anchor.download = filename
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500)
  }
}

export async function downloadProjectExport(
  projectId: string,
  options: {
    signal?: AbortSignal
    onProgress?: (progress: { loaded: number; total: number | null }) => void
    saveBlob?: (blob: Blob, filename: string) => void
  } = {},
): Promise<{ filename: string; bytes: number }> {
  const url = `/api/projects/${encodeURIComponent(projectId)}/export`
  let res: Response
  try {
    res = await studioRawFetch(url, { method: 'GET', signal: options.signal })
  } catch (err) {
    if (err instanceof RequestError) throw err
    if (options.signal?.aborted) {
      throw new RequestError('ABORTED', '已取消导出下载。')
    }
    throw new RequestError('TRANSFER_UNCERTAIN', '导出连接中断或超时，请稍后重试。')
  }

  if (!res.ok) {
    throw await parseErrorResponse(res, '导出世界观失败，请核对容量或引用状态。', true)
  }

  const filename = parseFilenameFromHeader(res.headers.get('Content-Disposition'), `omniloom-${projectId}.json`)
  const lengthRaw = res.headers.get('Content-Length')
  const total = lengthRaw && /^\d+$/.test(lengthRaw) ? Number(lengthRaw) : null

  let blob: Blob
  let loaded = 0
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: BlobPart[] = []
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          chunks.push(value)
          loaded += value.byteLength
          options.onProgress?.({ loaded, total })
        }
      }
    } catch (err) {
      if (options.signal?.aborted) {
        throw new RequestError('ABORTED', '已取消导出下载，未保存不完整文件。')
      }
      throw new RequestError('TRANSFER_UNCERTAIN', err instanceof Error ? err.message : '下载过程中连接中断，未保存不完整文件。')
    }
    blob = new Blob(chunks, { type: 'application/json' })
  } else {
    blob = await res.blob()
    loaded = blob.size
    options.onProgress?.({ loaded, total: total ?? loaded })
  }

  const saver = options.saveBlob ?? triggerBlobDownload
  saver(blob, filename)
  return { filename, bytes: loaded }
}

export interface BinaryUploadOptions {
  signal?: AbortSignal
  timeoutMs?: number
  onProgress?: (progress: { phase: 'uploading' | 'processing'; loaded: number; total: number }) => void
}

function isExactSameOriginPath(responseUrl: string, expectedPath: string): boolean {
  if (!responseUrl || typeof window === 'undefined') return true
  try {
    const parsed = new URL(responseUrl)
    return parsed.origin === window.location.origin && parsed.pathname === expectedPath
  } catch {
    return false
  }
}

async function postProjectBinary<T>(
  file: File | Blob,
  options: BinaryUploadOptions,
  config: {
    path: '/api/projects/import/preview' | '/api/projects/import'
    expectedStatus: 200 | 201
    isPreview: boolean
    validate: (raw: unknown) => T | null
    abortedMessage: string
    timeoutMessage: string
    networkErrorMessage: string
    fallbackErrorMessage: string
    invalidResponseMessage: string
  },
): Promise<T> {
  const generation = getPageGeneration()
  if (!generation) {
    throw new RequestError('GENERATION_MISSING', '请刷新页面以连接当前数据库。')
  }
  const total = file.size
  const timeoutMs = options.timeoutMs ?? 300_000

  if (typeof XMLHttpRequest !== 'undefined') {
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        options.signal?.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = () => {
        xhr.abort()
        finish(() => reject(new RequestError('ABORTED', config.abortedMessage)))
      }

      if (options.signal?.aborted) {
        onAbort()
        return
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      xhr.open('POST', config.path, true)
      xhr.timeout = timeoutMs
      xhr.setRequestHeader('Content-Type', 'application/octet-stream')
      xhr.setRequestHeader(projectWriteHeader, '1')
      xhr.setRequestHeader(databaseGenerationHeader, generation)
      xhr.setRequestHeader('Cache-Control', 'no-store')

      xhr.upload.onprogress = event => {
        const loaded = event.lengthComputable ? event.loaded : Math.min(total, event.loaded)
        options.onProgress?.({ phase: 'uploading', loaded, total: event.lengthComputable ? event.total : total })
      }
      xhr.upload.onload = () => {
        options.onProgress?.({ phase: 'processing', loaded: total, total })
      }

      xhr.onload = () => {
        finish(() => {
          if (!isExactSameOriginPath(xhr.responseURL, config.path)) {
            reject(new RequestError('REDIRECT_BLOCKED', '请求发生异常跳转，已中止读取。请核对服务状态。'))
            return
          }
          const ok = xhr.status >= 200 && xhr.status < 300
          try {
            checkResponseGeneration(xhr.getResponseHeader(databaseGenerationHeader), ok, { method: 'POST' })
          } catch (err) {
            reject(err)
            return
          }
          let parsed: unknown = null
          try {
            parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null
          } catch {
            parsed = null
          }
          if (config.isPreview && (xhr.status === 404 || xhr.status === 405)) {
            reject(new RequestError(
              'PREVIEW_UNSUPPORTED',
              '当前服务版本不支持导入前文件检查，尚未执行导入。',
              parsed,
              xhr.status,
            ))
            return
          }
          if (!ok) {
            reject(buildRequestError(xhr.status, parsed, config.fallbackErrorMessage, true))
            return
          }
          if (xhr.status !== config.expectedStatus) {
            reject(new RequestError('INVALID_RESPONSE', config.invalidResponseMessage, parsed, xhr.status))
            return
          }
          const validated = config.validate(parsed)
          if (!validated) {
            reject(new RequestError('INVALID_RESPONSE', config.invalidResponseMessage, parsed, xhr.status))
            return
          }
          resolve(validated)
        })
      }

      xhr.ontimeout = () => {
        finish(() => reject(new RequestError('TRANSFER_UNCERTAIN', config.timeoutMessage)))
      }

      xhr.onerror = () => {
        finish(() => reject(new RequestError('TRANSFER_UNCERTAIN', config.networkErrorMessage)))
      }

      xhr.onabort = () => {
        finish(() => reject(new RequestError('ABORTED', config.abortedMessage)))
      }

      xhr.send(file)
    })
  }

  // Fallback for environments without XMLHttpRequest (e.g. unit tests)
  options.onProgress?.({ phase: 'uploading', loaded: 0, total })
  let res: Response
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onExternalAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      res = await studioRawFetch(config.path, {
        method: 'POST',
        body: file,
        contentType: 'application/octet-stream',
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onExternalAbort)
    }
  } catch (err) {
    if (err instanceof RequestError) throw err
    if (options.signal?.aborted) {
      throw new RequestError('ABORTED', config.abortedMessage)
    }
    const isTimeout = err instanceof DOMException && err.name === 'AbortError'
    throw new RequestError('TRANSFER_UNCERTAIN', isTimeout ? config.timeoutMessage : config.networkErrorMessage)
  }

  options.onProgress?.({ phase: 'processing', loaded: total, total })
  if (config.isPreview && (res.status === 404 || res.status === 405)) {
    const body = await res.json().catch(() => null)
    throw new RequestError(
      'PREVIEW_UNSUPPORTED',
      '当前服务版本不支持导入前文件检查，尚未执行导入。',
      body,
      res.status,
    )
  }
  if (!res.ok) {
    throw await parseErrorResponse(res, config.fallbackErrorMessage, true)
  }
  if (res.status !== config.expectedStatus) {
    throw new RequestError('INVALID_RESPONSE', config.invalidResponseMessage, null, res.status)
  }
  const data = await res.json().catch(() => null)
  const validated = config.validate(data)
  if (!validated) {
    throw new RequestError('INVALID_RESPONSE', config.invalidResponseMessage, data, res.status)
  }
  return validated
}

export async function previewProjectImportBinary(
  file: File | Blob,
  options: BinaryUploadOptions = {},
): Promise<ProjectImportPreview> {
  return postProjectBinary(file, options, {
    path: '/api/projects/import/preview',
    expectedStatus: 200,
    isPreview: true,
    validate: parseImportPreviewPayload,
    abortedMessage: '已取消文件检查，未修改任何世界观。',
    timeoutMessage: '文件检查超时，未修改任何世界观，你可以重新检查。',
    networkErrorMessage: '检查连接已中断，未修改任何世界观，你可以重新检查。',
    fallbackErrorMessage: '未能完成文件检查，请核对世界观文件是否完整。',
    invalidResponseMessage: '无法确认检查结果，返回内容不完整。',
  })
}

export async function importProjectBinary(
  file: File | Blob,
  options: BinaryUploadOptions = {},
): Promise<ProjectImportResult> {
  return postProjectBinary(file, options, {
    path: '/api/projects/import',
    expectedStatus: 201,
    isPreview: false,
    validate: parseImportResultPayload,
    abortedMessage: '已停止等待导入响应。服务端可能仍在完成处理，请先刷新世界列表核对结果，切勿直接重复导入以免生成重复副本。',
    timeoutMessage: '导入等待已超时，无法确认服务端是否已完成写入。请先刷新世界列表核对，切勿直接重复上传。',
    networkErrorMessage: '上传连接已中断，无法确认服务端是否已收到并完成导入。请先刷新世界列表核对结果。',
    fallbackErrorMessage: '导入失败，请核对世界观文件是否完整。',
    invalidResponseMessage: '导入已响应但返回内容无效，请先刷新列表核对结果。',
  })
}

export function attachmentContentUrl(projectId: string, attachmentId: string, inline = false): string {
  return `/api/projects/${encodeURIComponent(projectId)}/v05/attachments/${encodeURIComponent(attachmentId)}/content${inline ? '?inline=true' : ''}`
}

export async function listAttachments(
  root: string,
  params: {
    ownerType?: AttachmentOwnerType
    ownerId?: string
    role?: AttachmentRole
    archived?: 'false' | 'true' | 'all'
    limit?: number
    offset?: number
  } = {},
  signal?: AbortSignal,
): Promise<AttachmentListResponse> {
  const q = new URLSearchParams()
  if (params.ownerType) q.set('ownerType', params.ownerType)
  if (params.ownerId) q.set('ownerId', params.ownerId)
  if (params.role) q.set('role', params.role)
  if (params.archived) q.set('archived', params.archived)
  if (params.limit !== undefined) q.set('limit', String(params.limit))
  if (params.offset !== undefined) q.set('offset', String(params.offset))
  const suffix = q.toString() ? `?${q}` : ''
  return request<AttachmentListResponse>(`${root}/v05/attachments${suffix}`, 'GET', undefined, { signal })
}

export async function getAttachment(root: string, attachmentId: string): Promise<AttachmentRecord> {
  return request<AttachmentRecord>(`${root}/v05/attachments/${encodeURIComponent(attachmentId)}`)
}

export async function uploadAttachment(
  root: string,
  payload: {
    filename: string
    mime: string
    contentBase64: string
    description?: string
    ownerType?: AttachmentOwnerType
    ownerId?: string
    role?: AttachmentRole
  },
): Promise<AttachmentRecord> {
  const body: Record<string, unknown> = {
    filename: payload.filename.trim(),
    mime: payload.mime,
    contentBase64: payload.contentBase64,
  }
  if (payload.description !== undefined && payload.description !== '') body.description = payload.description
  if (payload.ownerType && payload.ownerType !== 'world') {
    body.ownerType = payload.ownerType
    if (payload.ownerId) body.ownerId = payload.ownerId
  } else if (payload.ownerType === 'world') {
    body.ownerType = 'world'
  }
  if (payload.role) body.role = payload.role
  return request<AttachmentRecord>(`${root}/v05/attachments`, 'POST', body, { timeoutMs: 120_000 })
}

export async function updateAttachment(
  root: string,
  attachmentId: string,
  payload: { expectedVersion: number; filename?: string; description?: string },
): Promise<AttachmentRecord> {
  return request<AttachmentRecord>(
    `${root}/v05/attachments/${encodeURIComponent(attachmentId)}`,
    'PATCH',
    payload,
  )
}

export async function setAttachmentArchived(
  root: string,
  attachmentId: string,
  expectedVersion: number,
  archived: boolean,
): Promise<AttachmentRecord> {
  return request<AttachmentRecord>(
    `${root}/v05/attachments/${encodeURIComponent(attachmentId)}/archive`,
    'PATCH',
    { expectedVersion, archived },
  )
}

export async function downloadAttachmentContent(
  projectId: string,
  attachment: Pick<AttachmentRecord, 'id' | 'filename'>,
): Promise<void> {
  const url = attachmentContentUrl(projectId, attachment.id, false)
  let res: Response
  try {
    res = await studioRawFetch(url, { method: 'GET', signal: AbortSignal.timeout(120_000) })
  } catch (err) {
    if (err instanceof RequestError) throw err
    throw new RequestError('TRANSFER_UNCERTAIN', '下载附件失败，请检查本地连接后重试。')
  }
  if (!res.ok) {
    throw await parseErrorResponse(res, '无法下载该附件，请确认文件未删除。', true)
  }
  const blob = await res.blob()
  const filename = parseFilenameFromHeader(res.headers.get('Content-Disposition'), attachment.filename)
  triggerBlobDownload(blob, filename)
}

export function readFileAsRawBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取所选本地文件，请重试。'))
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('无法编码所选文件。'))
        return
      }
      resolve(stripDataUrlPrefix(reader.result))
    }
    reader.readAsDataURL(file)
  })
}
