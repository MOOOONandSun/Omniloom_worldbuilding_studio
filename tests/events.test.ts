import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'
import { commitRevision, createProject, openStorage } from '../src/server/storage/index.js'
import { defaultMigrationsDir } from '../src/server/storage/migrations.js'
import type { EventDetail, EventInput } from '../src/shared/events.js'
import { projectWriteHeader } from '../src/shared/projects.js'
import type { EntryResult, Project, ProjectOverview } from '../src/shared/projects.js'

const apps: ReturnType<typeof createApp>[] = []
const directories: string[] = []
const host = new URL(apiOrigin).host
const record: EventInput = {
  title: '观察日食', description: '记录本次观测。', startTick: -2, endTick: null,
  canonStatus: 'draft', source: '观测日志', participantIds: [], locationId: null,
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true })
})

function fixture(databasePath = ':memory:') {
  const app = createApp({ databasePath })
  apps.push(app)
  const get = (url: string) => app.inject({ url, headers: { host } })
  const write = (method: 'POST' | 'PATCH', url: string, payload: object) => app.inject({
    method, url, payload,
    headers: { host, origin: apiOrigin, [projectWriteHeader]: '1', 'content-type': 'application/json' },
  })
  async function project(name: string) {
    const response = await write('POST', '/api/projects', { name, timeUnit: '轮', templateId: 'blank' })
    expect(response.statusCode, response.body).toBe(201)
    const project = response.json<Project>()
    const root = '/api/projects/' + project.id
    async function entity(label: string) {
      const added = await write('POST', root + '/entries', {
        label, typeName: '条目',
        attributes: [{ key: '简介', value: '已确认观测资料' }],
      })
      expect(added.statusCode, added.body).toBe(201)
      return added.json<EntryResult>().detail.id
    }
    return { project, root, events: root + '/events', entity, person: await entity('观测者'), site: await entity('观测站') }
  }
  return { app, get, write, project }
}

it('从 002 升级，点时间可改为半开区间，按时间列出并在重开磁盘库后读回', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniloom-events-'))
  directories.push(directory)
  const path = join(directory, 'test.sqlite')
  const legacy = join(directory, 'legacy')
  mkdirSync(legacy)
  for (const name of ['001_initial.sql', '002_documents.sql']) {
    copyFileSync(join(defaultMigrationsDir, name), join(legacy, name))
  }
  const old = openStorage(path, legacy)
  const { worldId, branchId } = createProject(old, { name: '旧项目', timeUnit: '轮' })
  old.close()

  const api = fixture(path)
  const root = '/api/projects/' + worldId
  const url = root + '/events'
  expect((await api.get(url)).json()).toEqual([])
  expect((await api.get(root)).json<ProjectOverview>().project).toMatchObject({ mainBranchId: branchId, timeUnit: '轮' })
  const id = randomUUID()
  const payload = { ...record, id }
  const created = await api.write('POST', url, payload)
  expect(created.statusCode, created.body).toBe(201)
  expect(created.json()).toEqual({ ...payload, startPrecision: 0, endPrecision: null, archivedAt: null, version: 1 })
  expect((await api.write('POST', url, payload)).json()).toEqual(created.json())
  expect((await api.write('POST', url, { ...payload, title: '重复 ID' })).statusCode).toBe(409)
  const detailUrl = url + '/' + id
  const updated = await api.write('PATCH', detailUrl, { ...record, endTick: 0, expectedVersion: 1 })
  expect(updated.statusCode, updated.body).toBe(200)
  expect(updated.json()).toEqual({ ...payload, startPrecision: 0, endTick: 0, endPrecision: 0, archivedAt: null, version: 2 })
  expect((await api.write('PATCH', detailUrl, { ...record, expectedVersion: 1 })).statusCode).toBe(409)
  expect((await api.write('POST', url, { ...record, startTick: 3 })).statusCode).toBe(201)
  await api.app.close()
  apps.splice(apps.indexOf(api.app), 1)

  const reopened = fixture(path)
  expect((await reopened.get(url)).json()).toEqual([
    { id, title: record.title, startTick: -2, startPrecision: 0, endTick: 0, endPrecision: 0, canonStatus: 'draft', archivedAt: null },
    expect.objectContaining({ startTick: 3, startPrecision: 0, endTick: null, endPrecision: null, archivedAt: null }),
  ])
  expect((await reopened.get(detailUrl)).json()).toEqual(updated.json())
})

it('按项目及主分支隔离，失败写入整笔回滚，独立于事实、关系和修订', async () => {
  const api = fixture()
  const a = await api.project('第一项目')
  const b = await api.project('第二项目')
  const db = api.app.db!
  const { id: worldId, mainBranchId: branchId } = a.project
  const typeId = randomUUID()
  db.prepare('INSERT INTO relation_types (id, world_id, name, is_symmetric) VALUES (?, ?, ?, 0)')
    .run(typeId, worldId, '观察')
  commitRevision(db, { worldId, reason: '测试关系', relations: [{
    branchId, typeId, sourceId: a.person, targetId: a.site, source: '观测日志', canonStatus: 'canon',
    from: { kind: 'known', tick: -5 }, to: { kind: 'known', tick: 5 },
  }] })
  const history = () => ['facts', 'relations', 'revisions'].map(table =>
    db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all())
  const priorHistory = history()
  expect(priorHistory.every(rows => rows.length > 0)).toBe(true)
  const input = { ...record, locationId: a.site, participantIds: [a.person, a.site] }
  const result = await api.write('POST', a.events, input)
  expect(result.statusCode, result.body).toBe(201)
  const saved = result.json<EventDetail>()
  expect(saved).toMatchObject(input)
  const detail = a.events + '/' + saved.id

  expect((await api.write('POST', b.events, { ...record, locationId: a.site })).statusCode).toBe(422)
  expect((await api.write('POST', b.events, { ...record, participantIds: [b.person, a.person] })).statusCode).toBe(422)
  expect((await api.get(b.events)).json()).toEqual([])
  expect((await api.get(b.events + '/' + saved.id)).statusCode).toBe(404)
  expect((await api.write('PATCH', b.events + '/' + saved.id, { ...record, expectedVersion: 1 })).statusCode).toBe(404)
  expect((await api.write('PATCH', detail, {
    ...input, title: '回滚标题', participantIds: [a.site, b.person], expectedVersion: 1,
  })).statusCode).toBe(422)
  expect((await api.get(detail)).json()).toEqual(saved)

  const otherBranch = randomUUID()
  const otherEvent = randomUUID()
  db.prepare('INSERT INTO branches (id, world_id, name, is_main) VALUES (?, ?, ?, 0)')
    .run(otherBranch, worldId, '测试分支')
  db.prepare(`INSERT INTO events (id, world_id, branch_id, title, description, start_tick, source, canon_status, version)
    VALUES (?, ?, ?, '分支事件', '', 0, '', 'draft', 1)`).run(otherEvent, worldId, otherBranch)
  expect((await api.get(a.events)).json()).toEqual([expect.objectContaining({ id: saved.id })])
  expect((await api.get(a.events + '/' + otherEvent)).statusCode).toBe(404)
  expect((await api.write('PATCH', a.events + '/' + otherEvent, { ...record, expectedVersion: 1 })).statusCode).toBe(404)
  expect(() => db.prepare('UPDATE events SET location_id = ? WHERE id = ?').run(b.site, saved.id))
    .toThrow(/FOREIGN KEY/)
  expect(() => db.prepare('INSERT INTO event_participants VALUES (?, ?, ?, 2)').run(worldId, saved.id, b.person))
    .toThrow(/FOREIGN KEY/)

  const updated = await api.write('PATCH', detail, { ...input, description: '只更正描述', expectedVersion: 1 })
  expect(updated.statusCode, updated.body).toBe(200)
  expect(updated.json()).toEqual({ ...saved, description: '只更正描述', version: 2 })
  expect(history()).toEqual(priorHistory)
})

it('沿用写保护，拒绝越界、非整数、空区间、非法状态与额外事件效果', async () => {
  const api = fixture()
  const { events } = await api.project('写入校验')
  const post = (headers: Record<string, string>, payload: object | string) =>
    api.app.inject({ url: events, method: 'POST', headers: { host, ...headers }, payload })
  expect((await post({}, record)).statusCode).toBe(403)
  expect((await post({ origin: 'https://example.com', [projectWriteHeader]: '1' }, record)).statusCode).toBe(403)
  expect((await post({ [projectWriteHeader]: '1', 'content-type': 'text/plain' }, '事件')).statusCode).toBe(415)
  for (const invalid of [
    { startTick: Number.MAX_SAFE_INTEGER + 1 }, { startTick: 0.1 }, { endTick: record.startTick },
    { endTick: record.startTick - 1 }, { canonStatus: 'unknown' }, { effects: [] },
  ]) {
    expect((await api.write('POST', events, { ...record, ...invalid })).statusCode).toBe(400)
  }
  expect((await api.get(events)).json()).toEqual([])
  expect((await api.write('POST', events, {
    ...record, startTick: Number.MIN_SAFE_INTEGER, endTick: Number.MAX_SAFE_INTEGER,
  })).statusCode).toBe(201)
})

it('支持按 entityId 反向筛选关联事件，不重复返回并保持跨项目与主分支隔离', async () => {
  const api = fixture()
  const a = await api.project('关联筛选项目')
  const b = await api.project('对照隔离项目')
  const idle = await a.entity('未参与实体')

  const create = async (url: string, input: Partial<EventInput>) => {
    const response = await api.write('POST', url, { ...record, ...input })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<EventDetail>()
  }
  const byLocation = await create(a.events, { title: '按地点命中', startTick: 2, locationId: a.site, participantIds: [] })
  const byParticipant = await create(a.events, { title: '按参与者命中', startTick: 1, locationId: null, participantIds: [a.person] })
  const both = await create(a.events, { title: '地点且参与', startTick: 0, locationId: a.site, participantIds: [a.person, a.site] })
  await create(a.events, { title: '无关事件', startTick: -1, locationId: null, participantIds: [] })
  await create(b.events, { title: '他项目事件', startTick: 0, locationId: b.site, participantIds: [b.person] })

  const otherBranch = randomUUID()
  const otherEvent = randomUUID()
  api.app.db!.prepare('INSERT INTO branches (id, world_id, name, is_main) VALUES (?, ?, ?, 0)')
    .run(otherBranch, a.project.id, '非主分支')
  api.app.db!.prepare(`INSERT INTO events (id, world_id, branch_id, title, description, start_tick, location_id, source, canon_status, version)
    VALUES (?, ?, ?, '分支关联事件', '', -5, ?, '', 'draft', 1)`).run(otherEvent, a.project.id, otherBranch, a.site)

  expect((await api.get(`${a.events}?entityId=${a.site}`)).json()).toEqual([
    { id: both.id, title: '地点且参与', startTick: 0, startPrecision: 0, endTick: null, endPrecision: null, canonStatus: 'draft', archivedAt: null },
    { id: byLocation.id, title: '按地点命中', startTick: 2, startPrecision: 0, endTick: null, endPrecision: null, canonStatus: 'draft', archivedAt: null },
  ])
  expect((await api.get(`${a.events}?entityId=${a.person}`)).json()).toEqual([
    { id: both.id, title: '地点且参与', startTick: 0, startPrecision: 0, endTick: null, endPrecision: null, canonStatus: 'draft', archivedAt: null },
    { id: byParticipant.id, title: '按参与者命中', startTick: 1, startPrecision: 0, endTick: null, endPrecision: null, canonStatus: 'draft', archivedAt: null },
  ])
  expect((await api.get(`${a.events}?entityId=${idle}`)).json()).toEqual([])
  expect((await api.get(`${a.events}?entityId=${b.site}`)).json()).toEqual([])
  expect((await api.get(`${b.events}?entityId=${a.site}`)).json()).toEqual([])
  expect((await api.get(`${b.events}?entityId=${a.person}`)).json()).toEqual([])

  for (const invalid of [
    '?entityId=not-a-uuid', '?entityId=', `?entityId=${a.site}&extra=1`, '?unknown=1', '?includeDeleted=true', '?includeDeleted=2',
  ]) {
    expect((await api.get(a.events + invalid)).statusCode).toBe(400)
  }
})

it('已删除世界观拒绝新建、更新和删除事件但保留只读查询，恢复后可写入', async () => {
  const api = fixture()
  const a = await api.project('归档测试项目')
  const created = await api.write('POST', a.events, { ...record, locationId: a.site, participantIds: [a.person] })
  expect(created.statusCode, created.body).toBe(201)
  const saved = created.json<EventDetail>()
  const detailUrl = `${a.events}/${saved.id}`

  expect((await api.write('PATCH', `${a.root}/archive`, { archived: true })).statusCode).toBe(200)

  const blockedCreate = await api.write('POST', a.events, { ...record, title: '归档期新建' })
  expect(blockedCreate.statusCode).toBe(409)
  expect(blockedCreate.json()).toEqual({ code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改' })

  const blockedUpdate = await api.write('PATCH', detailUrl, { ...record, title: '归档期更新', expectedVersion: 1 })
  expect(blockedUpdate.statusCode).toBe(409)
  expect(blockedUpdate.json()).toEqual({ code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改' })

  const blockedArchive = await api.write('PATCH', `${detailUrl}/archive`, { archived: true })
  expect(blockedArchive.statusCode).toBe(409)
  expect(blockedArchive.json()).toEqual({ code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改' })

  expect((await api.get(a.events)).statusCode).toBe(200)
  expect((await api.get(a.events)).json()).toEqual([
    {
      id: saved.id, title: saved.title, startTick: saved.startTick, startPrecision: 0,
      endTick: saved.endTick, endPrecision: null, canonStatus: saved.canonStatus, archivedAt: null,
    },
  ])
  expect((await api.get(`${a.events}?entityId=${a.site}`)).json()).toEqual([
    {
      id: saved.id, title: saved.title, startTick: saved.startTick, startPrecision: 0,
      endTick: saved.endTick, endPrecision: null, canonStatus: saved.canonStatus, archivedAt: null,
    },
  ])
  expect((await api.get(detailUrl)).json()).toEqual(saved)

  expect((await api.write('PATCH', `${a.root}/archive`, { archived: false })).statusCode).toBe(200)

  const resumedCreate = await api.write('POST', a.events, { ...record, title: '恢复后新建', startTick: 5 })
  expect(resumedCreate.statusCode, resumedCreate.body).toBe(201)
  const resumedUpdate = await api.write('PATCH', detailUrl, { ...record, title: '恢复后更新', expectedVersion: 1 })
  expect(resumedUpdate.statusCode, resumedUpdate.body).toBe(200)
  expect(resumedUpdate.json<EventDetail>()).toMatchObject({ id: saved.id, title: '恢复后更新', version: 2 })
})

it('支持点事件与持续事件精度读写、精度组合校验及同日不同精度确定性排序', async () => {
  const api = fixture()
  const a = await api.project('精度与排序项目')

  // 点事件精度读写与幂等创建
  const pointId = randomUUID()
  const pointPayload = { ...record, id: pointId, title: '日级点事件', startTick: 100, startPrecision: 2, endTick: null }
  const pointCreated = await api.write('POST', a.events, pointPayload)
  expect(pointCreated.statusCode, pointCreated.body).toBe(201)
  expect(pointCreated.json()).toMatchObject({ id: pointId, startPrecision: 2, endTick: null, endPrecision: null, archivedAt: null, version: 1 })
  expect((await api.write('POST', a.events, pointPayload)).json()).toEqual(pointCreated.json())

  // 持续事件显式精度与默认补齐 endPrecision = startPrecision
  const spanExplicit = await api.write('POST', a.events, {
    ...record, title: '显式区间精度', startTick: 200, startPrecision: 2, endTick: 500, endPrecision: 4,
  })
  expect(spanExplicit.statusCode, spanExplicit.body).toBe(201)
  expect(spanExplicit.json()).toMatchObject({ startPrecision: 2, endTick: 500, endPrecision: 4 })

  const spanDefault = await api.write('POST', a.events, {
    ...record, title: '默认终点精度', startTick: 300, startPrecision: 3, endTick: 600,
  })
  expect(spanDefault.statusCode, spanDefault.body).toBe(201)
  expect(spanDefault.json()).toMatchObject({ startPrecision: 3, endTick: 600, endPrecision: 3 })

  // 持续事件改回点事件，以及点事件改为持续事件
  const spanId = spanDefault.json<EventDetail>().id
  const toPoint = await api.write('PATCH', `${a.events}/${spanId}`, {
    ...record, title: '改回点事件', startTick: 300, startPrecision: 3, endTick: null, endPrecision: null, expectedVersion: 1,
  })
  expect(toPoint.statusCode, toPoint.body).toBe(200)
  expect(toPoint.json()).toMatchObject({ startPrecision: 3, endTick: null, endPrecision: null, version: 2 })

  // 校验 endTick === null 时禁止非空 endPrecision，以及精度越界/非整数
  for (const invalid of [
    { endTick: null, endPrecision: 0 },
    { endTick: null, endPrecision: 3 },
    { startPrecision: -1 },
    { startPrecision: 6 },
    { startPrecision: 1.5 },
    { startTick: 10, endTick: 20, endPrecision: 6 },
    { startTick: 10, endTick: 20, endPrecision: -1 },
  ]) {
    expect((await api.write('POST', a.events, { ...record, ...invalid })).statusCode).toBe(400)
  }

  // 样例 2：同日不同精度确定性排序（day 全天事件 -> 00:00:00 -> 09:30 -> 09:30:05）
  const b = await api.project('同日排序项目')
  const dayStart = 86400 * 100
  const idLow = '00000000-0000-4000-8000-000000000001'
  const idHigh = '00000000-0000-4000-8000-000000000002'
  for (const item of [
    { title: '09:30:05 秒级事件', startTick: dayStart + 9 * 3600 + 30 * 60 + 5, startPrecision: 5 },
    { title: '00:00:00 秒级事件', startTick: dayStart, startPrecision: 5 },
    { title: '09:30 分钟事件', startTick: dayStart + 9 * 3600 + 30 * 60, startPrecision: 4 },
    { id: idHigh, title: 'day 全天事件 B', startTick: dayStart, startPrecision: 2 },
    { id: idLow, title: 'day 全天事件 A', startTick: dayStart, startPrecision: 2 },
  ]) {
    const res = await api.write('POST', b.events, { ...record, ...item })
    expect(res.statusCode, res.body).toBe(201)
  }
  const ordered = (await api.get(b.events)).json<{ title: string; startPrecision: number }[]>()
  expect(ordered.map(item => [item.title, item.startPrecision])).toEqual([
    ['day 全天事件 A', 2],
    ['day 全天事件 B', 2],
    ['00:00:00 秒级事件', 5],
    ['09:30 分钟事件', 4],
    ['09:30:05 秒级事件', 5],
  ])
})

it('支持事件软删除、幂等性、回收站可见性、编辑保护、恢复及锚点外键兼容', async () => {
  const api = fixture()
  const a = await api.project('事件软删除项目')
  const b = await api.project('其他项目')
  const created = await api.write('POST', a.events, {
    ...record, title: '锚点事件', startTick: 0, startPrecision: 2, locationId: a.site, participantIds: [a.person],
  })
  expect(created.statusCode, created.body).toBe(201)
  const anchored = created.json<EventDetail>()
  const keepRes = await api.write('POST', a.events, { ...record, title: '保留事件', startTick: 10 })
  expect(keepRes.statusCode, keepRes.body).toBe(201)
  const keep = keepRes.json<EventDetail>()

  // 关联到 calendar_eras.anchor_event_id，验证物理删除被外键阻止而软删除不破坏外键
  const db = api.app.db!
  const calendar = db.prepare('SELECT id FROM calendars WHERE world_id = ? LIMIT 1').get(a.project.id) as { id: string }
  const eraId = randomUUID()
  db.prepare(`INSERT INTO calendar_eras (id, world_id, calendar_id, name, anchor_tick, epoch_tick, anchor_event_id)
    VALUES (?, ?, ?, '锚定纪元', 100, 0, ?)`).run(eraId, a.project.id, calendar.id, anchored.id)
  expect(() => db.prepare('DELETE FROM events WHERE id = ?').run(anchored.id)).toThrow(/FOREIGN KEY/)

  const detailUrl = `${a.events}/${anchored.id}`
  const archiveUrl = `${detailUrl}/archive`

  // 软删除并校验幂等性（重复删除保持原时间戳）
  const deleted1 = await api.write('PATCH', archiveUrl, { archived: true })
  expect(deleted1.statusCode, deleted1.body).toBe(200)
  const deletedDetail = deleted1.json<EventDetail>()
  expect(deletedDetail.archivedAt).toEqual(expect.any(String))
  const deleted2 = await api.write('PATCH', archiveUrl, { archived: true })
  expect(deleted2.statusCode, deleted2.body).toBe(200)
  expect(deleted2.json<EventDetail>().archivedAt).toBe(deletedDetail.archivedAt)

  // 外键锚点仍完整指向该事件
  const eraRow = db.prepare('SELECT anchor_event_id FROM calendar_eras WHERE id = ?').get(eraId) as { anchor_event_id: string }
  expect(eraRow.anchor_event_id).toBe(anchored.id)

  // 默认列表隐藏，includeDeleted=0 隐藏，includeDeleted=1 可见（含按 entityId 组合筛选）
  expect((await api.get(a.events)).json()).toEqual([expect.objectContaining({ id: keep.id, archivedAt: null })])
  expect((await api.get(`${a.events}?includeDeleted=0`)).json()).toEqual([expect.objectContaining({ id: keep.id })])
  expect((await api.get(`${a.events}?entityId=${a.site}`)).json()).toEqual([])
  expect((await api.get(`${a.events}?includeDeleted=1`)).json()).toEqual([
    expect.objectContaining({ id: anchored.id, archivedAt: deletedDetail.archivedAt }),
    expect.objectContaining({ id: keep.id, archivedAt: null }),
  ])
  expect((await api.get(`${a.events}?entityId=${a.site}&includeDeleted=1`)).json()).toEqual([
    expect.objectContaining({ id: anchored.id, archivedAt: deletedDetail.archivedAt }),
  ])

  // 只读详情仍可读，编辑报 409 EVENT_DELETED
  expect((await api.get(detailUrl)).json()).toEqual(deletedDetail)
  const blockedEdit = await api.write('PATCH', detailUrl, { ...record, title: '尝试编辑已删事件', expectedVersion: 1 })
  expect(blockedEdit.statusCode).toBe(409)
  expect(blockedEdit.json()).toEqual({ code: 'EVENT_DELETED', message: '该事件已删除，请先恢复后再修改' })

  // 跨项目和非法参数校验
  expect((await api.write('PATCH', `${b.events}/${anchored.id}/archive`, { archived: false })).statusCode).toBe(404)
  expect((await api.write('PATCH', archiveUrl, { archived: 'yes' as unknown as boolean })).statusCode).toBe(400)

  // 恢复（及幂等恢复）后重新出现在默认列表并可正常编辑
  const restored = await api.write('PATCH', archiveUrl, { archived: false })
  expect(restored.statusCode, restored.body).toBe(200)
  expect(restored.json<EventDetail>().archivedAt).toBeNull()
  expect((await api.write('PATCH', archiveUrl, { archived: false })).statusCode).toBe(200)
  expect((await api.get(a.events)).json()).toHaveLength(2)
  const edited = await api.write('PATCH', detailUrl, {
    ...record, title: '恢复后已编辑', startTick: 0, startPrecision: 2, expectedVersion: 1,
  })
  expect(edited.statusCode, edited.body).toBe(200)
  expect(edited.json<EventDetail>()).toMatchObject({ id: anchored.id, title: '恢复后已编辑', version: 2, archivedAt: null })
})
