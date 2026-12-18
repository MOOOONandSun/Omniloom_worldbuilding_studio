import { projectWriteHeader } from '../shared/projects'
import type { ProjectError } from '../shared/projects'
import { databaseGenerationHeader } from '../shared/backups'

let pageGeneration: string | undefined
let authExpiredHandler: ((message: string) => void) | undefined

export interface SessionState {
  publicMode: boolean
  authenticated: boolean
  spaceLabel?: string
}

export function setAuthExpiredHandler(handler?: (message: string) => void) {
  authExpiredHandler = handler
}

export async function studioFetch(url: string, body?: unknown, method = body !== undefined ? 'POST' : 'GET', signal?: AbortSignal) {
  const headers = new Headers()
  const isSessionAuth = url === '/api/session/login' || url === '/api/session/logout'
  if (method !== 'GET') {
    if (!pageGeneration && !isSessionAuth) throw Error('请刷新页面以连接当前数据库')
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    headers.set(projectWriteHeader, '1')
    if (pageGeneration) headers.set(databaseGenerationHeader, pageGeneration)
  }
  const response = await fetch(url, {
    method,
    headers,
    cache: 'no-store',
    signal,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const generation = response.headers.get(databaseGenerationHeader)
  if (generation && response.ok) {
    if (method === 'POST' && (url.endsWith('/restore') || isSessionAuth)) pageGeneration = generation
    else if (!pageGeneration && method === 'GET') pageGeneration = generation
    else if (generation !== pageGeneration) throw new RequestError('RESTORED', '服务已重启或整库已恢复，请保留输入并刷新页面。')
  }
  return response
}

export class RequestError extends Error {
  constructor(readonly code: string, message: string, readonly data?: unknown) { super(message) }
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
  if (!data) throw Error('服务没有返回有效内容，请检查连接。')
  if (!res.ok) {
    const { code, message, issues } = data as ProjectError
    const explanation = [message, ...(issues ?? []).map(i => i.message)].join(' ') || '请求失败，请核对输入后重试。'
    if (notifyAuth && res.status === 401 && code === 'AUTH_REQUIRED') {
      authExpiredHandler?.(explanation)
    }
    throw new RequestError(code, explanation, data)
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

export async function request<T>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await studioFetch('/api' + (path === '/project-templates' ? path : '/projects' + path), body, method, AbortSignal.timeout(15000))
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
