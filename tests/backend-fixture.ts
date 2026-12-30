import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect } from 'vitest'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'
import type { DocumentDetail } from '../src/shared/documents.js'
import type { EventDetail } from '../src/shared/events.js'
import type { EntityDetail, FieldDefinition, NamedDefinition, Project } from '../src/shared/projects.js'
import type { RelationType } from '../src/shared/time.js'

const jobs: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of jobs.splice(0).reverse()) await close() })
const host = new URL(apiOrigin).host
const headers = { host, origin: apiOrigin, 'x-omniloom-write': '1' }
export const known = (tick: number) => ({ kind: 'known' as const, tick })
export const unlimited = { kind: 'unbounded' as const }
export const text = (value: string) => ({ kind: 'text' as const, value })
export const ctx = (expectedRevision: number | null) => ({ expectedRevision, canonStatus: 'canon', source: '隔离样例' })
export type Applied = { revision: number; factIds: string[]; relationIds: string[] }
export type Bundle = { application: string; format: string; version: number; schemaVersion?: number; exportedAt: string; projectId: string; data: Record<string, Record<string, unknown>[]> }
export interface Imported { projectId: string; mainBranchId: string; name: string; schemaVersion: number; counts: Record<string, number> }

/** Construct pre-010 JSON fixtures with the exact columns those writers emitted. */
export function legacyColumns(file: Bundle) {
  for (const table of ['branches', 'historical_snapshots', 'simulation_experiments', 'simulation_rule_sets']) {
    for (const row of file.data[table] ?? []) {
      delete row.version
      delete row.archived_at
    }
  }
}

export async function backend(disk = false) {
  const dir = disk ? mkdtempSync(join(tmpdir(), 'omniloom-server-tests-')) : null
  const databasePath = dir ? join(dir, '样例.sqlite') : ':memory:'
  let app = createApp({ databasePath })
  jobs.push(async () => { await app.close(); if (dir) rmSync(dir, { recursive: true, force: true }) })
  const call = (url: string, payload?: object, method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = payload ? 'POST' : 'GET') =>
    app.inject({ url: '/api' + url, method, headers: payload ? { ...headers, 'content-type': 'application/json' } : headers, payload })
  async function read<T>(url: string, expected = 200) {
    const res = await call(url)
    expect(res.statusCode, res.body).toBe(expected)
    return res.json<T>()
  }
  async function write<T>(url: string, request: object, expected = 201, method: 'POST' | 'PATCH' = 'POST') {
    const res = await call(url, request, method)
    expect(res.statusCode, res.body).toBe(expected)
    return res.json<T>()
  }
  async function project(name = '隔离世界') {
    const row = await write<Project>('/projects', { name, calendarPreset: 'single' })
    const root = '/projects/' + row.id
    const type = await write<NamedDefinition>(root + '/types', { name: '人物' })
    const createEntity = (label: string) => write<EntityDetail>(root + '/entities', { label, typeId: type.id })
    const a = await createEntity('演员甲')
    const b = await createEntity('演员乙')
    const field = await write<FieldDefinition>(root + '/fields', {
      key: '身份', valueKind: 'text', cardinality: 'single', temporalMode: 'dynamic', owner: { kind: 'type', id: type.id },
    })
    const relation = await write<RelationType>(root + '/relation-types', { name: '认识', inverseLabel: '被认识', symmetric: false })
    const time = root + '/entities/' + a.id + '/time'
    const event = (startTick: number, title = '样例事件') => write<EventDetail>(root + '/events', {
      title, description: '', participantIds: [a.id], startTick, endTick: null, locationId: null, source: '', canonStatus: 'canon',
    })
    const doc = (body: string, entityIds = [a.id]) => write<DocumentDetail>(root + '/documents', { title: '笔记', body, entityIds, tags: ['样例'] })
    return { row, root, type, a, b, field, relation, time, event, doc, createEntity,
      add: (value: string, expectedRevision: number | null, start = 0, end = 100) =>
        write<Applied>(time + '/facts', { operation: 'add', fieldId: field.id, value: text(value), ...ctx(expectedRevision), from: known(start), to: known(end) }) }
  }
  return { call, read, write, project, get db() { return app.db! },
    async restart() { await app.close(); app = createApp({ databasePath }); await app.ready() } }
}
