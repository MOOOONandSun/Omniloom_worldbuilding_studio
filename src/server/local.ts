import type { IncomingHttpHeaders } from 'node:http'

export const defaultApiPort = 4310

export function resolveApiPort(raw?: string): number {
  const trimmed = raw?.trim()
  if (!trimmed || !/^[1-9]\d*$/.test(trimmed)) return defaultApiPort
  const port = Number(trimmed)
  return port >= 1024 && port <= 65535 ? port : defaultApiPort
}

export const host = '127.0.0.1'
export const apiPort = resolveApiPort(process.env.OMNILOOM_PORT)
export const devPort = 5173
export const apiOrigin = `http://${host}:${apiPort}`
export const devOrigin = `http://${host}:${devPort}`

export type PublicMode = 'trycloudflare' | 'custom'

export interface RequestAccessOptions {
  port: number
  development?: boolean
  devPort?: number
  publicMode?: PublicMode | null
  publicOrigin?: string | null
}

const tryCloudflareHostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/i

export function resolvePublicMode(raw?: string): PublicMode | null {
  const value = raw?.trim().toLowerCase()
  if (value === 'trycloudflare' || value === 'custom') return value
  return null
}

export function resolvePublicOrigin(raw?: string): string | null {
  const value = raw?.trim()
  if (!value) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null
    return parsed.origin
  } catch {
    return null
  }
}

// The development proxy preserves the browser's Host header.
export function isLocalRequest(headers: IncomingHttpHeaders, port: number) {
  const authority = `${host}:${port}`
  return headers.host === authority &&
    (headers.origin === undefined || headers.origin === `http://${authority}`) &&
    headers['sec-fetch-site'] !== 'cross-site'
}

export function isAllowedRequest(headers: IncomingHttpHeaders, options: RequestAccessOptions): boolean {
  if (headers['sec-fetch-site'] === 'cross-site') return false
  if (isLocalRequest(headers, options.port)) return true
  if (options.development && isLocalRequest(headers, options.devPort ?? devPort)) return true
  if (!options.publicMode) return false

  const reqHost = headers.host?.trim().toLowerCase()
  if (!reqHost) return false

  if (options.publicOrigin) {
    const normalized = resolvePublicOrigin(options.publicOrigin)
    if (normalized) {
      const originUrl = new URL(normalized)
      if (reqHost === originUrl.host.toLowerCase()) {
        return headers.origin === undefined || headers.origin.toLowerCase() === originUrl.origin.toLowerCase()
      }
    }
  }

  if (options.publicMode === 'trycloudflare' && tryCloudflareHostPattern.test(reqHost)) {
    return headers.origin === undefined || headers.origin.toLowerCase() === `https://${reqHost}`
  }

  return false
}
