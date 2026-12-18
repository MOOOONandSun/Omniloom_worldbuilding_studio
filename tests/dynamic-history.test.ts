import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'
import { parseDynamicReferences } from '../src/shared/history.js'
import type {
  Checks, EffectBatch, EffectPreview, EffectsInput, EventHistory, KnowledgeGraph, RevisionDiff, Timeline,
} from '../src/shared/history.js'
import type { EventDetail } from '../src/shared/events.js'
import type { EntityDetail, FieldDefinition, NamedDefinition, Project } from '../src/shared/projects.js'
import type { EntityState, RelationType } from '../src/shared/time.js'

const apps: ReturnType<typeof createApp>[] = []
const host = new URL(apiOrigin).host
const headers = { host, origin: apiOrigin, 'x-omniloom-write': '1', 'content-type': 'application/json' }
const known = (tick: number) => ({ kind: 'known', tick, precision: 0 })
const untimed = { kind: 'unbounded' }
const unknown = { kind: 'unknown' }
const text = (value: string) => ({ kind: 'text' as const, value })
const context = (expectedRevision: number | null) => ({ expectedRevision, canonStatus: 'canon', source: '测试记录' })
type Commit = { revision: number; factIds: string[]; relationIds: string[] }

afterEach(async () => { for (const app of apps.splice(0)) await app.close() })
async function fixture() {
  const app = createApp({ databasePath: ':memory:' })
  apps.push(app)
  const get = (url: string) => app.inject({ url, headers: { host } })
  const send = (url: string, payload: object, method: 'POST' | 'PATCH' = 'POST') => app.inject({ method, url, headers, payload })
  async function read<T>(url: string) {
    const response = await get(url)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<T>()
  }
  async function write<T>(url: string, payload: object, status = 201, method: 'POST' | 'PATCH' = 'POST') {
    const response = await send(url, payload, method)
    expect(response.statusCode, response.body).toBe(status)
    return response.json<T>()
  }
  async function project(name: string, calendarPreset: 'single' | 'standard365' = 'single') {
    const project = await write<Project>('/api/projects', { name, calendarPreset })
    const root = '/api/projects/' + project.id
    const type = await write<NamedDefinition>(root + '/types', { name: '人物' })
    const entity = (label: string) => write<EntityDetail>(root + '/entities', { label, typeId: type.id })
    const [a, b, c] = [await entity('甲'), await entity('乙'), await entity('丙')]
    const field = await write<FieldDefinition>(root + '/fields', {
      key: '身份', owner: { kind: 'type', id: type.id }, valueKind: 'text', cardinality: 'single', temporalMode: 'dynamic',
    })
    const ref = await write<FieldDefinition>(root + '/fields', {
      key: '师承', owner: { kind: 'type', id: type.id }, valueKind: 'reference', cardinality: 'single', temporalMode: 'dynamic',
    })
    const relation = await write<RelationType>(root + '/relation-types', { name: '是父母', inverseLabel: '是子女', symmetric: false })
    const time = root + '/entities/' + a.id + '/time'
    const input = { title: '授职', description: '只用于临时验收', startTick: 20, startPrecision: 0, endTick: null, endPrecision: null,
      locationId: null, source: '测试事件', canonStatus: 'canon', participantIds: [a.id] }
    const event = (patch = {}) => write<EventDetail>(root + '/events', { ...input, ...patch })
    const state = (tick: number, revision?: number) => read<EntityState>(time + '?tick=' + tick + (revision ? '&revision=' + revision : ''))
    const addTitle = (label: string, rev: number | null, from = known(10), to = known(40)) => write<Commit>(time + '/facts', {
      operation: 'add', fieldId: field.id, from, to, value: text(label), ...context(rev),
    })
    return { project, root, a, b, c, field, ref, relation, time, event, input, state, addTitle }
  }
  return { app, get, read, send, write, project, p: await project('临时测试世界') }
}

it('同一事件一次替换事实、结束关系；槽首生效、旧修订不变、重复提交不再应用', async () => {
  const { p, read, send, write } = await fixture()
  const old = await p.addTitle('骑士', null)
  const r = await write<Commit>(p.time + '/relations', { typeId: p.relation.id, targetId: p.b.id,
    from: untimed, to: untimed, ...context(old.revision) })
  const event = await p.event()
  const url = p.root + '/events/' + event.id
  const input: EffectsInput = { batchId: randomUUID(), expectedVersion: event.version, expectedRevision: r.revision, actions: [
    { action: 'replaceFact', entityId: p.a.id, factId: old.factIds[0]!, value: text('馆长') },
    { action: 'endRelation', sourceId: p.a.id, relationId: r.relationIds[0]! },
  ] }
  const preview = await write<EffectPreview>(url + '/effects/preview', input, 200)
  expect(preview.changes.map(c => [c.retained?.to, c.after?.from])).toEqual([[known(20), known(20)], [known(20), undefined]])
  expect((await p.state(20)).facts[0]?.value).toEqual(text('骑士'))
  expect((await send(url + '/effects', { ...input, token: '0'.repeat(64) })).statusCode).toBe(409)
  const batch = await write<EffectBatch>(url + '/effects', { ...input, token: preview.token })
  expect(batch.revision).toBe(r.revision + 1)
  expect(batch.changes).toMatchObject([
    { kind: 'fact', operation: 'replace', beforeId: old.factIds[0] },
    { kind: 'relation', operation: 'end', beforeId: r.relationIds[0], afterId: null },
  ])
  expect((await p.state(19)).facts[0]?.value).toEqual(text('骑士'))
  expect((await p.state(20)).facts[0]?.value).toEqual(text('馆长'))
  expect((await p.state(40)).facts).toEqual([])
  expect((await p.state(19)).relations).toHaveLength(1)
  expect((await p.state(20)).relations).toHaveLength(0)
  expect((await p.state(20, r.revision)).relations).toHaveLength(1)
  expect((await p.state(20, r.revision)).facts[0]?.value).toEqual(text('骑士'))
  expect(await write(url + '/effects', { ...input, token: preview.token })).toEqual(batch)
  expect((await send(url + '/effects', { ...input, batchId: randomUUID(), token: preview.token })).json().code).toBe('EFFECT_ALREADY_APPLIED')
  expect((await send(url + '/effects', { ...input, batchId: randomUUID(), actions: [...input.actions].reverse(),
    token: preview.token })).json().code).toBe('EFFECT_ALREADY_APPLIED')

  const edited = await write<EventDetail>(url, { ...p.input, startTick: 25, description: '只改事件', expectedVersion: event.version }, 200, 'PATCH')
  expect(edited.version).toBe(event.version + 1)
  expect((await p.state(20)).facts[0]?.value).toEqual(text('馆长'))
  expect((await read<EventHistory>(url + '/history')).batches[0]).toEqual(batch)
  expect((await read<Checks>(p.root + '/checks?tick=20')).issues.map(i => i.kind)).toContain('effectDateChanged')
})

it('整批提交中途失败回滚事实、关系、修订和可追溯记录；旧预览会失效', async () => {
  const { p, app, read, send, write } = await fixture()
  const event = await p.event()
  const url = p.root + '/events/' + event.id
  const input: EffectsInput = { batchId: randomUUID(), expectedVersion: event.version, expectedRevision: null, actions: [
    { action: 'addFact', entityId: p.a.id, fieldId: p.field.id, value: text('新增事实') },
    { action: 'addRelation', sourceId: p.a.id, targetId: p.b.id, typeId: p.relation.id },
  ] }
  const before = await write<EffectPreview>(url + '/effects/preview', input, 200)
  app.db!.exec("CREATE TEMP TRIGGER test_atomic BEFORE INSERT ON event_effect_items WHEN NEW.position = 1 BEGIN SELECT RAISE(ABORT, 'test second item'); END")
  expect((await send(url + '/effects', { ...input, token: before.token })).statusCode).toBe(500)
  expect((await p.state(20))).toMatchObject({ revision: null, facts: [], relations: [] })
  expect((await read<EventHistory>(url + '/history')).batches).toEqual([])
  app.db!.exec('DROP TRIGGER test_atomic')
  const seeded = await p.addTitle('后来写入的内容', null)
  expect((await send(url + '/effects', { ...input, token: before.token })).json().code).toBe('EFFECT_STALE')
  const newer = { ...input, expectedRevision: seeded.revision }
  const newPlan = await write<EffectPreview>(url + '/effects/preview', newer, 200)
  expect((await write<EffectBatch>(url + '/effects', { ...newer, token: newPlan.token })).changes).toHaveLength(2)
})

it('模糊发生窗口、时间待定与确切持续事件分别过滤；因果方向独立、不可跨世界', async () => {
  const { p, read, send, write, project } = await fixture()
  const a = await p.event({ title: '先见结果', startTick: 10, endTick: 15 })
  const b = await p.event({ title: '后来才有原因', startTick: 30 })
  const c = await p.event({ title: '可能在 12 至 18', startTick: -2 })
  const d = await p.event({ title: '时间待定', startTick: -10 })
  const unknownEvent = await write<{ event: EventDetail }>(p.root + '/events/' + d.id + '/timing',
    { expectedVersion: 1, timing: { kind: 'unknown' } }, 200, 'PATCH')
  await write(p.root + '/events/' + c.id + '/timing', {
    expectedVersion: 1, timing: { kind: 'range', earliestTick: 12, earliestPrecision: 0, latestTick: 18, latestPrecision: 0 },
  }, 200, 'PATCH')
  await write(p.root + '/timeline/causes', { causeId: b.id, effectId: a.id, note: '不强制采用现实的因果顺序' })
  const all = await read<Timeline>(p.root + '/timeline')
  expect(all.events.map(item => item.id)).toEqual([a.id, c.id, b.id, d.id])
  expect(all.links).toMatchObject([{ causeId: b.id, effectId: a.id }])
  expect((await read<Timeline>(p.root + '/timeline?from=15&to=19')).events.map(item => item.id)).toEqual([c.id, d.id])
  expect((await read<Timeline>(p.root + '/timeline?from=19&to=20')).events.map(item => item.id)).toEqual([d.id])
  expect((await read<Checks>(p.root + '/checks?tick=999')).issues.map(item => item.kind)).toContain('causalOrder')
  const foreign = await (await project('另一个世界')).event()
  expect((await send(p.root + '/timeline/causes', { causeId: b.id, effectId: foreign.id, note: '' })).statusCode).toBe(404)
  expect((await send(p.root + '/events/' + d.id + '/effects/preview', {
    batchId: randomUUID(), expectedVersion: unknownEvent.event.version, expectedRevision: null, actions: [
      { action: 'addFact', entityId: p.a.id, fieldId: p.field.id, value: text('不应写入') },
    ],
  })).json().code).toBe('EFFECT_TIME_UNKNOWN')
  const list = await read<EventDetail[]>(p.root + '/events')
  expect(list.map(item => item.id)).toEqual([a.id, c.id, b.id, d.id])
})

it('图谱按关系类型、刻度与修订筛选，未知边界只以待定边出现', async () => {
  const { p, read, write } = await fixture()
  const r1 = await write<Commit>(p.time + '/relations', { typeId: p.relation.id, targetId: p.b.id,
    from: known(5), to: known(10), ...context(null) })
  await write<Commit>(p.time + '/relations', { typeId: p.relation.id, targetId: p.c.id,
    from: unknown, to: known(20), ...context(r1.revision) })
  const graph = (query: string) => read<KnowledgeGraph>(p.root + '/graph?' + query)
  expect((await graph('tick=9&typeId=' + p.relation.id)).edges).toMatchObject([{ sourceId: p.a.id, targetId: p.b.id, pending: false }])
  expect((await graph('tick=10')).edges).toEqual([])
  expect((await graph('tick=10&pending=1')).edges).toMatchObject([{ targetId: p.c.id, pending: true }])
  expect((await graph('tick=9&pending=1&revision=' + r1.revision)).edges.map(e => e.targetId)).toEqual([p.b.id])
  expect((await graph('tick=9')).types[0]).toMatchObject({ name: '是父母', inverseLabel: '是子女' })
})

it('动态资料引用保留稳定编号、查所选世界时间与创作修订；语义冲突可记录例外，不改事实', async () => {
  const { p, read, write, project, get } = await fixture()
  const old = await p.addTitle('馆长', null)
  const newer = await p.addTitle('书记', old.revision, known(20), known(25))
  const lookup = p.root + '/reference?entityId=' + p.a.id + '&fieldId=' + p.field.id
  expect(await read(lookup + '&tick=18')).toMatchObject({ label: '甲', facts: [{ value: text('馆长'), conflict: false }] })
  const two = await read<{ facts: { conflict: boolean }[] }>(lookup + '&tick=20')
  expect(two.facts.map(i => i.conflict)).toEqual([true, true])
  expect(await read(lookup + '&tick=20&revision=' + old.revision)).toMatchObject({ facts: [{ value: text('馆长'), conflict: false }] })
  await write(p.root + '/entities/' + p.a.id, { label: '甲（已更名）' }, 200, 'PATCH')
  expect(await read(lookup + '&tick=25')).toMatchObject({ label: '甲（已更名）', facts: [{ value: text('馆长') }] })
  const marker = '[[资料:' + p.a.id + '/' + p.field.id + '@-1]]'
  expect(parseDynamicReferences(marker + ' [[资料:' + p.a.id + '@99999999999999999999]]')).toMatchObject([{ fixedTick: true, tick: -1, entityId: p.a.id }])
  const issues = await read<Checks>(p.root + '/checks?tick=20')
  const issue = issues.issues.find(row => row.kind === 'factConflict')!
  const saved = await write<Checks>(p.root + '/checks/' + issue.id + '?tick=20', { note: '同一身份有两方官方说法' }, 200, 'PATCH')
  expect(saved.issues[0]?.exception?.note).toBe('同一身份有两方官方说法')
  expect((await p.state(20)).revision).toBe(newer.revision)
  expect((await read<Checks>(p.root + '/checks?tick=25')).issues).toEqual([])
  expect((await get((await project('不可混用')).root + '/reference?entityId=' + p.a.id + '&tick=20')).statusCode).toBe(404)
})

it('回滚只追加修订，在历史时间切换下保持旧修订可读；有新写入要重新预览', async () => {
  const { p, read, send, write } = await fixture()
  const first = await p.addTitle('旧官职', null)
  const second = await write<Commit>(p.time + '/facts', { operation: 'change', tick: 20, factId: first.factIds[0],
    value: text('新官职'), ...context(first.revision) })
  const url = p.root + '/revisions'
  const visible = await read<RevisionDiff>(url + '/diff?from=1&to=2&tick=20')
  expect(visible.added).toMatchObject([{ value: text('新官职') }])
  const oldPlan = await read<RevisionDiff>(url + '/diff?from=2&to=1')
  const marker = await p.event({ title: '回滚后事件仍存在' })
  const third = await write<Commit>(p.time + '/relations', { typeId: p.relation.id, targetId: p.c.id,
    from: known(1), to: untimed, ...context(second.revision) })
  expect((await send(url + '/rollback', { target: 1, expectedRevision: 2, token: oldPlan.token })).json().code).toBe('ROLLBACK_STALE')
  const plan = await read<RevisionDiff>(url + '/diff?from=3&to=1')
  expect(plan.removed).toHaveLength(3)
  const rolled = await write<{ revision: number; target: number }>(url + '/rollback',
    { target: 1, expectedRevision: third.revision, token: plan.token }, 200)
  expect(rolled).toEqual({ revision: 4, target: 1 })
  expect((await p.state(25)).facts[0]?.value).toEqual(text('旧官职'))
  expect((await p.state(25, second.revision)).facts[0]?.value).toEqual(text('新官职'))
  expect((await p.state(25, third.revision)).relations).toHaveLength(1)
  expect((await p.state(25)).relations).toEqual([])
  expect((await read<EventDetail>(p.root + '/events/' + marker.id)).title).toBe('回滚后事件仍存在')
})

it('多级历法中的模糊最晚日期包含整天，不把最晚日期当成清晨', async () => {
  const { project, read, write } = await fixture()
  const p = await project('多级历法样例', 'standard365')
  const ev = await p.event({ startTick: 0 })
  await write(p.root + '/events/' + ev.id + '/timing', {
    expectedVersion: 1, timing: { kind: 'range', earliestTick: 0, earliestPrecision: 2, latestTick: 86400, latestPrecision: 2 },
  }, 200, 'PATCH')
  expect((await read<Timeline>(p.root + '/timeline?from=90000&to=100000')).events.map(item => item.id)).toEqual([ev.id])
  expect((await read<Timeline>(p.root + '/timeline?from=172800&to=172801')).events).toEqual([])
})

it('关系在同一槽首替换时不存在零长记录，旧创作修订仍可查询', async () => {
  const { p, write, read } = await fixture()
  const r = await write<Commit>(p.time + '/relations', { typeId: p.relation.id, targetId: p.b.id,
    from: known(20), to: known(40), ...context(null) })
  const ev = await p.event()
  const url = p.root + '/events/' + ev.id + '/effects'
  const input: EffectsInput = { batchId: randomUUID(), expectedVersion: 1, expectedRevision: r.revision,
    actions: [{ action: 'replaceRelation', sourceId: p.a.id, relationId: r.relationIds[0]!, targetId: p.c.id }] }
  const preview = await write<EffectPreview>(url + '/preview', input, 200)
  expect(preview.changes[0]?.retained).toBeNull()
  await write(url, { ...input, token: preview.token })
  expect((await read<KnowledgeGraph>(p.root + '/graph?tick=19')).edges).toEqual([])
  expect((await read<KnowledgeGraph>(p.root + '/graph?tick=20')).edges.map(row => row.targetId)).toEqual([p.c.id])
  expect((await read<KnowledgeGraph>(p.root + '/graph?tick=40')).edges).toEqual([])
  expect((await read<KnowledgeGraph>(p.root + '/graph?tick=20&revision=1')).edges.map(row => row.targetId)).toEqual([p.b.id])
})

