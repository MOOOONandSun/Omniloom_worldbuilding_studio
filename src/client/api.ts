import type { ProjectError } from '../shared/projects'
import { databaseGenerationHeader, projectWriteHeader } from './constants'

let pageGeneration: string | undefined
let authExpiredHandler: ((message: string) => void) | undefined
let restoredHandler: ((message: string) => void) | undefined

export interface SessionState {
  publicMode: boolean
  authenticated: boolean
  spaceLabel?: string
}

export function setAuthExpiredHandler(handler?: (message: string) => void) {
  authExpiredHandler = handler
}

export function setRestoredHandler(handler?: (message: string) => void) {
  restoredHandler = handler
}

export function getPageGeneration(): string | undefined {
  return pageGeneration
}

export function setPageGeneration(generation: string | undefined) {
  pageGeneration = generation
}

export function notifyAuthExpired(message: string) {
  authExpiredHandler?.(message)
}

export function notifyRestored(message: string) {
  restoredHandler?.(message)
}

export class RequestError extends Error {
  constructor(readonly code: string, message: string, readonly data?: unknown, readonly status?: number) {
    super(message)
  }
}

export function checkResponseGeneration(
  generation: string | null,
  ok: boolean,
  options: { method: string; isRestore?: boolean; isSessionAuth?: boolean },
) {
  if (!generation || !ok) return
  if (options.method === 'POST' && (options.isRestore || options.isSessionAuth)) {
    pageGeneration = generation
    return
  }
  if (!pageGeneration && options.method === 'GET') {
    pageGeneration = generation
    return
  }
  if (generation !== pageGeneration) {
    const msg = '服务已重启或整库已恢复，请先保留当前页面未保存的内容，再重新载入工作台。'
    notifyRestored(msg)
    throw new RequestError('RESTORED', msg, { code: 'RESTORED', message: msg }, 409)
  }
}

export function buildRequestError(status: number, data: unknown, fallback = '请求失败，请核对输入后重试。', notifyAuth = true): RequestError {
  const parsed = (data && typeof data === 'object' ? data : null) as ProjectError | null
  const code = parsed?.code || (status === 401 ? 'AUTH_REQUIRED' : status === 413 ? 'INVALID_REQUEST' : 'REQUEST_FAILED')
  const issues = Array.isArray(parsed?.issues) ? parsed.issues.map(i => i.message).filter(Boolean) : []
  const explanation = [parsed?.message, ...issues].filter(Boolean).join(' ') || fallback
  if (notifyAuth && status === 401 && code === 'AUTH_REQUIRED') {
    notifyAuthExpired(explanation)
  }
  if (status === 409 && code === 'RESTORED') {
    notifyRestored(explanation)
  }
  return new RequestError(code, explanation, data, status)
}

export async function parseErrorResponse(res: Response, fallback = '请求失败，请核对输入后重试。', notifyAuth = true): Promise<RequestError> {
  const data = await res.json().catch(() => null)
  if (!data) {
    if (notifyAuth && res.status === 401) {
      const msg = '会话已失效，请重新输入测试邀请码。'
      notifyAuthExpired(msg)
      return new RequestError('AUTH_REQUIRED', msg, null, 401)
    }
    return new RequestError('HTTP_' + res.status, fallback, null, res.status)
  }
  return buildRequestError(res.status, data, fallback, notifyAuth)
}

export async function studioRawFetch(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    body?: BodyInit
    contentType?: string
    signal?: AbortSignal
    isRestore?: boolean
    isSessionAuth?: boolean
    sendGeneration?: boolean
  } = {},
) {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET')
  const headers = new Headers()
  const isSessionAuth = !!options.isSessionAuth || url === '/api/session/login' || url === '/api/session/logout'
  const isRestore = !!options.isRestore || (method === 'POST' && url.endsWith('/restore'))
  if (method !== 'GET') {
    if (!pageGeneration && !isSessionAuth) throw new RequestError('GENERATION_MISSING', '请刷新页面以连接当前数据库。')
    if (options.contentType) headers.set('Content-Type', options.contentType)
    headers.set(projectWriteHeader, '1')
    if (pageGeneration) headers.set(databaseGenerationHeader, pageGeneration)
  } else if (options.sendGeneration && pageGeneration) {
    headers.set(databaseGenerationHeader, pageGeneration)
  }
  const response = await fetch(url, {
    method,
    headers,
    cache: 'no-store',
    redirect: 'error',
    signal: options.signal,
    ...(options.body !== undefined ? { body: options.body } : {}),
  })
  checkResponseGeneration(response.headers.get(databaseGenerationHeader), response.ok, {
    method,
    isRestore,
    isSessionAuth,
  })
  return response
}

export async function studioFetch(url: string, body?: unknown, method = body !== undefined ? 'POST' : 'GET', signal?: AbortSignal) {
  return studioRawFetch(url, {
    method: method as 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    contentType: body !== undefined ? 'application/json' : undefined,
    signal,
  })
}

export function formatErrorMessage(message: string, pro: boolean): string {
  const base = message.replaceAll('已归档', '已删除').replaceAll('归档', '删除')
  if (pro) return base
  return base
    .replaceAll('项目', '世界观')
    .replaceAll('实体', '资料')
    .replaceAll('单值', '只允许填写一项的')
    .replaceAll('字段', '属性')
}

async function parseApiResponse<T>(res: Response, notifyAuth = true): Promise<T> {
  const data = await res.json().catch(() => null)
  if (!data) {
    if (!res.ok) throw await parseErrorResponse(res, '服务没有返回有效内容，请检查连接。', notifyAuth)
    throw Error('服务没有返回有效内容，请检查连接。')
  }
  if (!res.ok) {
    throw buildRequestError(res.status, data, '请求失败，请核对输入后重试。', notifyAuth)
  }
  return data
}

export async function fetchSession(): Promise<SessionState> {
  let res: Response
  try {
    res = await studioFetch('/api/session', undefined, 'GET', AbortSignal.timeout(15000))
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw Error('无法连接工作台服务，请检查后重试。')
  }
  return parseApiResponse<SessionState>(res, false)
}

export async function loginSession(code: string): Promise<SessionState> {
  let res: Response
  try {
    res = await studioFetch('/api/session/login', { code }, 'POST', AbortSignal.timeout(15000))
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw Error('无法连接工作台服务，请稍后重试。')
  }
  return parseApiResponse<SessionState>(res, false)
}

export async function logoutSession(): Promise<SessionState> {
  let res: Response
  try {
    res = await studioFetch('/api/session/logout', {}, 'POST', AbortSignal.timeout(15000))
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw Error('退出失败，请检查网络连接后重试。')
  }
  return parseApiResponse<SessionState>(res, false)
}

export async function request<T>(
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
  body?: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  let res: Response
  const signal = options?.signal ?? AbortSignal.timeout(options?.timeoutMs ?? 15000)
  try {
    res = await studioFetch('/api' + (path === '/project-templates' ? path : '/projects' + path), body, method, signal)
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw Error('无法连接本地服务，请检查后重试。' + (body !== undefined ? '如提交已发出，请先核对是否已保存。' : ''))
  }
  return parseApiResponse<T>(res, true)
}

export function remember(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem('omniloom.' + key, value)
    return localStorage.getItem('omniloom.' + key)
  } catch { return null }
}
