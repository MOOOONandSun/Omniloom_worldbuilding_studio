import { isHistorySection } from './history/common'
import type { HistorySection } from './history/common'
import { isV03Section } from './v03/types'
import type { V03Section } from './v03/types'

export type WorkspaceRoute =
  | { section: HistorySection }
  | { section: 'about' }
  | { section: 'schema' }
  | { section: 'calendar' }
  | { section: 'entry'; id: string }
  | { section: 'docs'; id?: string }
  | { section: 'events'; id?: string }
  | { section: V03Section; id?: string }
  | { section: 'simulation'; id?: string }
  | { section: 'attachments' }
  | { section: 'trash' }

export type AppRoute =
  | { kind: 'home' }
  | { kind: 'world'; worldId: string; inner: WorkspaceRoute }

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string | undefined): value is string {
  return !!value && uuidPattern.test(value)
}

export function parseHash(raw: string): AppRoute {
  const cleaned = raw.replace(/^#/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!cleaned) return { kind: 'home' }
  const parts = cleaned.split('/')
  if (parts[0] !== 'world' || !isUuid(parts[1])) return { kind: 'home' }
  const worldId = parts[1]
  const section = parts[2]
  const itemId = parts[3]
  if (isHistorySection(section)) return { kind: 'world', worldId, inner: { section } }
  if (isV03Section(section)) {
    return { kind: 'world', worldId, inner: isUuid(itemId) ? { section, id: itemId } : { section } }
  }
  if (section === 'simulation') {
    return { kind: 'world', worldId, inner: isUuid(itemId) ? { section: 'simulation', id: itemId } : { section: 'simulation' } }
  }
  if (section === 'entry' && isUuid(itemId)) {
    return { kind: 'world', worldId, inner: { section: 'entry', id: itemId } }
  }
  if (section === 'docs') {
    return { kind: 'world', worldId, inner: isUuid(itemId) ? { section: 'docs', id: itemId } : { section: 'docs' } }
  }
  if (section === 'events') {
    return { kind: 'world', worldId, inner: isUuid(itemId) ? { section: 'events', id: itemId } : { section: 'events' } }
  }
  if (section === 'schema') {
    return { kind: 'world', worldId, inner: { section: 'schema' } }
  }
  if (section === 'calendar') {
    return { kind: 'world', worldId, inner: { section: 'calendar' } }
  }
  if (section === 'attachments') {
    return { kind: 'world', worldId, inner: { section: 'attachments' } }
  }
  if (section === 'trash') {
    return { kind: 'world', worldId, inner: { section: 'trash' } }
  }
  return { kind: 'world', worldId, inner: { section: 'about' } }
}

export function buildHash(route: AppRoute): string {
  if (route.kind === 'home') return '#/'
  const base = '#/world/' + route.worldId
  switch (route.inner.section) {
    case 'about': return base
    case 'schema': return base + '/schema'
    case 'calendar': return base + '/calendar'
    case 'attachments': return base + '/attachments'
    case 'trash': return base + '/trash'
    case 'timeline': case 'graph': case 'checks': case 'revisions': return base + '/' + route.inner.section
    case 'maps': case 'worldlines': case 'knowledge': case 'novels': case 'story-threads': case 'simulation':
      return route.inner.id ? base + '/' + route.inner.section + '/' + route.inner.id : base + '/' + route.inner.section
    case 'entry': return base + '/entry/' + route.inner.id
    case 'docs': return route.inner.id ? base + '/docs/' + route.inner.id : base + '/docs'
    case 'events': return route.inner.id ? base + '/events/' + route.inner.id : base + '/events'
  }
}
