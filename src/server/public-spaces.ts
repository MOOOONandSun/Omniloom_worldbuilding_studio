import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { resolvePublicMode, resolvePublicOrigin } from './local.js'
import type { PublicMode } from './local.js'
import { openStorage } from './storage/index.js'
import { storageFiles } from './storage/files.js'
import { ProjectRequestError } from './projects/store.js'

export const sessionCookieName = 'omniloom_session'
export const defaultPublicSpacesDir = join(import.meta.dirname, '../../../data/test-spaces')
export const maxTrackedClients = 2000
const sessionTtlMs = 7 * 24 * 60 * 60 * 1000
const rateLimitWindowMs = 15 * 60 * 1000
const rateLimitMaxFailures = 10
const maxClientKeyLength = 64
const safeSpaceIdPattern = /^[0-9a-f]{16}$/
const tryCloudflareHostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/i

export interface InviteDefinition {
  label?: string
  code: string
}

export interface PublicTestConfig {
  mode: PublicMode
  publicOrigin?: string | null
  trustCfConnectingIp?: boolean
  invites: readonly InviteDefinition[]
  spacesDir: string
  sessionSecret?: string
}

export interface PublicSpaceSession {
  spaceId: string
  label: string
}

interface StoredInvite {
  spaceId: string
  label: string
  digest: Buffer
}

export type AuthResult =
  | { ok: true; session: PublicSpaceSession }
  | { ok: false; status: 401 | 429; code: 'INVALID_INVITE' | 'RATE_LIMITED'; message: string }

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

export function deriveSpaceId(code: string): string {
  return sha256Buffer(code).toString('hex').slice(0, 16)
}

function parseSingleInvite(rawEntry: string): InviteDefinition | null {
  const trimmed = rawEntry.trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  const separator = trimmed.indexOf(':')
  if (separator !== -1) {
    const label = trimmed.slice(0, separator).trim()
    const code = trimmed.slice(separator + 1).trim()
    if (code.length < 4) return null
    return label ? { label, code } : { code }
  }
  if (trimmed.length < 4) return null
  return { code: trimmed }
}

export function parseInviteLines(content: string): InviteDefinition[] {
  const entries: InviteDefinition[] = []
  for (const line of content.split(/\r?\n/)) {
    const parsed = parseSingleInvite(line)
    if (parsed) entries.push(parsed)
  }
  return entries
}

export function parseInviteCodes(raw: string): InviteDefinition[] {
  const entries: InviteDefinition[] = []
  for (const part of raw.split(',')) {
    const parsed = parseSingleInvite(part)
    if (parsed) entries.push(parsed)
  }
  return entries
}

export function resolvePublicTestConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PublicTestConfig | null {
  const mode = resolvePublicMode(env.OMNILOOM_PUBLIC_MODE)
  if (!mode) return null

  const publicOrigin = resolvePublicOrigin(env.OMNILOOM_PUBLIC_ORIGIN)
  if (mode === 'custom' && !publicOrigin) {
    throw new Error('自定义公网模式必须提供合法的 OMNILOOM_PUBLIC_ORIGIN')
  }

  const invites: InviteDefinition[] = []
  if (env.OMNILOOM_INVITES_FILE?.trim()) {
    const filePath = env.OMNILOOM_INVITES_FILE.trim()
    if (!existsSync(filePath)) {
      throw new Error(`找不到公网邀请码文件：${filePath}`)
    }
    invites.push(...parseInviteLines(readFileSync(filePath, 'utf8')))
  }
  if (env.OMNILOOM_INVITE_CODES?.trim()) {
    invites.push(...parseInviteCodes(env.OMNILOOM_INVITE_CODES))
  }
  if (invites.length === 0) {
    throw new Error('公网测试模式至少需要配置一个不少于 4 位的有效邀请码')
  }

  const spacesDir = env.OMNILOOM_SPACES_DIR?.trim() || defaultPublicSpacesDir
  const sessionSecret = env.OMNILOOM_SESSION_SECRET?.trim() || undefined
  return { mode, publicOrigin, invites, spacesDir, sessionSecret }
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=')
    if (eq === -1) continue
    if (pair.slice(0, eq).trim() === name) return pair.slice(eq + 1).trim()
  }
  return null
}

function lastHeaderSegment(raw: string | string[] | undefined): string {
  const joined = Array.isArray(raw) ? raw.join(',') : (raw ?? '')
  const segments = joined.split(',').map(part => part.trim()).filter(Boolean)
  return segments.length > 0 ? segments[segments.length - 1]! : ''
}

function isHttpsProxy(headers: IncomingHttpHeaders): boolean {
  return lastHeaderSegment(headers['x-forwarded-proto']).toLowerCase() === 'https'
}

export function clientKeyFromRequest(headers: IncomingHttpHeaders, fallbackIp: string, mode?: PublicMode): string {
  if (mode !== 'custom') {
    const cfIp = lastHeaderSegment(headers['cf-connecting-ip'])
    if (cfIp) return cfIp.slice(0, maxClientKeyLength)
  }
  const forwarded = lastHeaderSegment(headers['x-forwarded-for'])
  const key = forwarded || fallbackIp?.trim() || 'unknown'
  return key.slice(0, maxClientKeyLength)
}

export class PublicSpaceManager {
  readonly mode: PublicMode
  readonly publicOrigin: string | null
  readonly trustCfConnectingIp: boolean
  readonly spacesDir: string
  private readonly secret: Buffer
  private readonly invites: StoredInvite[] = []
  private readonly spacesById = new Map<string, StoredInvite>()
  private readonly pools = new Map<string, DatabaseSync>()
  private readonly failures = new Map<string, { count: number; resetAt: number }>()

  constructor(config: PublicTestConfig) {
    this.mode = config.mode
    this.publicOrigin = config.publicOrigin ?? null
    this.trustCfConnectingIp = config.trustCfConnectingIp ?? (config.mode === 'trycloudflare')
    this.spacesDir = config.spacesDir
    this.secret = config.sessionSecret ? sha256Buffer(config.sessionSecret) : randomBytes(32)
    for (const item of config.invites) {
      const code = item.code.trim()
      if (code.length < 4) continue
      const digest = sha256Buffer(code)
      const spaceId = digest.toString('hex').slice(0, 16)
      const label = item.label?.trim() || `测试空间-${spaceId.slice(0, 6)}`
      const stored: StoredInvite = { spaceId, label, digest }
      if (!this.spacesById.has(spaceId)) {
        this.invites.push(stored)
      } else {
        const index = this.invites.findIndex(entry => entry.spaceId === spaceId)
        if (index !== -1) this.invites[index] = stored
      }
      this.spacesById.set(spaceId, stored)
    }
  }

  get spaceCount(): number {
    return this.invites.length
  }

  get trackedFailureCount(): number {
    return this.failures.size
  }

  private pruneAndBoundFailures(now: number, incomingKey: string): void {
    if (this.failures.has(incomingKey) || this.failures.size < maxTrackedClients) return
    for (const [key, state] of this.failures) {
      if (now >= state.resetAt) this.failures.delete(key)
    }
    while (this.failures.size >= maxTrackedClients) {
      const oldest = this.failures.keys().next().value
      if (oldest === undefined) break
      this.failures.delete(oldest)
    }
  }

  authenticate(rawCode: string, rawClientKey: string, now = Date.now()): AuthResult {
    const clientKey = (rawClientKey.trim() || 'unknown').slice(0, maxClientKeyLength)
    const existing = this.failures.get(clientKey)
    if (existing && now < existing.resetAt && existing.count >= rateLimitMaxFailures) {
      return { ok: false, status: 429, code: 'RATE_LIMITED', message: '尝试次数过多，请 15 分钟后再试' }
    }

    const code = rawCode.trim()
    const candidate = sha256Buffer(code)
    let matched: StoredInvite | null = null
    for (const entry of this.invites) {
      if (timingSafeEqual(candidate, entry.digest)) {
        matched = entry
      }
    }

    if (code.length >= 4 && matched) {
      this.failures.delete(clientKey)
      return { ok: true, session: { spaceId: matched.spaceId, label: matched.label } }
    }

    if (!existing || now >= existing.resetAt) {
      if (existing) this.failures.delete(clientKey)
      this.pruneAndBoundFailures(now, clientKey)
      this.failures.set(clientKey, { count: 1, resetAt: now + rateLimitWindowMs })
    } else {
      existing.count += 1
    }
    return { ok: false, status: 401, code: 'INVALID_INVITE', message: '邀请码无效，请核对后重试' }
  }

  createSessionToken(session: PublicSpaceSession, now = Date.now()): string {
    const payload = Buffer.from(JSON.stringify({
      spaceId: session.spaceId,
      label: session.label,
      exp: now + sessionTtlMs,
    }), 'utf8').toString('base64url')
    const signature = createHmac('sha256', this.secret).update(payload).digest('base64url')
    return `${payload}.${signature}`
  }

  verifySessionToken(token: string | null, now = Date.now()): PublicSpaceSession | null {
    if (!token) return null
    const parts = token.split('.')
    if (parts.length !== 2) return null
    const [payload, signature] = parts as [string, string]
    if (!payload || !signature) return null
    const expected = createHmac('sha256', this.secret).update(payload).digest()
    let provided: Buffer
    try {
      provided = Buffer.from(signature, 'base64url')
    } catch {
      return null
    }
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        spaceId?: unknown
        exp?: unknown
      }
      if (typeof parsed.spaceId !== 'string' || typeof parsed.exp !== 'number' || parsed.exp <= now) return null
      const space = this.spacesById.get(parsed.spaceId)
      if (!space) return null
      return { spaceId: space.spaceId, label: space.label }
    } catch {
      return null
    }
  }

  readSession(headers: IncomingHttpHeaders, now = Date.now()): PublicSpaceSession | null {
    return this.verifySessionToken(readCookieValue(headers.cookie, sessionCookieName), now)
  }

  private shouldUseSecureCookie(headers: IncomingHttpHeaders): boolean {
    if (isHttpsProxy(headers)) return true
    const reqHost = headers.host?.trim().toLowerCase() ?? ''
    if (this.mode === 'trycloudflare' && tryCloudflareHostPattern.test(reqHost)) return true
    if (this.publicOrigin?.toLowerCase().startsWith('https://')) return true
    return false
  }

  createSessionCookie(session: PublicSpaceSession, headers: IncomingHttpHeaders, now = Date.now()): string {
    const token = this.createSessionToken(session, now)
    const maxAge = Math.floor(sessionTtlMs / 1000)
    const secure = this.shouldUseSecureCookie(headers) ? '; Secure' : ''
    return `${sessionCookieName}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`
  }

  clearSessionCookie(headers: IncomingHttpHeaders): string {
    const secure = this.shouldUseSecureCookie(headers) ? '; Secure' : ''
    return `${sessionCookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`
  }

  spaceFilePath(spaceId: string): string {
    if (!safeSpaceIdPattern.test(spaceId) || !this.spacesById.has(spaceId)) {
      throw new Error('无效的独立测试空间标识')
    }
    return join(this.spacesDir, `space-${spaceId}.sqlite`)
  }

  openedDatabase(spaceId: string): DatabaseSync | undefined {
    return this.pools.get(spaceId)
  }

  getDatabase(spaceId: string): DatabaseSync {
    const existing = this.openedDatabase(spaceId)
    if (existing) return existing
    const file = this.spaceFilePath(spaceId)
    // Reject aliases before a normal workspace request can open or migrate a different space.
    const files = Object.values(storageFiles(file))
    if (files.some(info => info.status === 'unknown')) {
      throw new ProjectRequestError(409, 'SPACE_FILE_UNAVAILABLE', '无法安全打开当前空间，请检查独立空间文件')
    }
    const db = openStorage(file)
    this.pools.set(spaceId, db)
    return db
  }

  closeAll(): void {
    for (const db of this.pools.values()) {
      try {
        db.close()
      } catch {
        // Ensure all remaining SQLite handles close cleanly on shutdown.
      }
    }
    this.pools.clear()
  }
}
