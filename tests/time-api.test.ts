import { afterEach, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'
import { calendarToTick, formatCalendarDate } from '../src/shared/calendar.js'
import type { CalendarImpact } from '../src/shared/calendar.js'
import { buildCalendarLevels, projectWriteHeader } from '../src/shared/projects.js'
import type {
  CalendarEra, EntityDetail, FieldDefinition, NamedDefinition, Project, ProjectOverview, WorldCalendar,
} from '../src/shared/projects.js'
import { parseTick } from '../src/shared/time.js'
import type { EntityState, RelationType, TimeHistory } from '../src/shared/time.js'

const apps: ReturnType<typeof createApp>[] = []
const host = new URL(apiOrigin).host
const headers = { host, origin: apiOrigin, [projectWriteHeader]: '1', 'content-type': 'application/json' }
const known = (tick: number) => ({ kind: 'known', tick })
const unbounded = { kind: 'unbounded' }
const unknown = { kind: 'unknown' }
const text = (value: string) => ({ kind: 'text', value })

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

async function fixture() {
  const app = createApp({ databasePath: ':memory:' })
  apps.push(app)
  const read = (url: string) => app.inject({ url, headers: { host } })
  const write = (url: string, payload: object, method: 'POST' | 'PATCH' = 'POST') => app.inject({ method, url, payload, headers })
  const remove = (url: string, withWriteHeader = true) => app.inject({
    method: 'DELETE',
    url,
    headers: withWriteHeader ? { host, origin: apiOrigin, [projectWriteHeader]: '1' } : { host, origin: apiOrigin },
  })
  async function create<T>(url: string, payload: object) {
    const response = await write(url, payload)
    expect(response.statusCode, response.body).toBe(201)
    return response.json<T>()
  }
  async function project(name: string) {
    const { id } = await create<Project>('/api/projects', { name, timeUnit: '年' })
    const root = '/api/projects/' + id
    const type = await create<NamedDefinition>(root + '/types', { name: '样例实体' })
    const actor = await create<EntityDetail>(root + '/entities', { label: '亚瑟', typeId: type.id })
    const kingdom = await create<EntityDetail>(root + '/entities', { label: '奥兰王国', typeId: type.id })
    const define = (key: string, valueKind = 'text', temporalMode = 'dynamic') => create<FieldDefinition>(root + '/fields', {
      key, valueKind, temporalMode, cardinality: 'single', owner: { kind: 'type', id: type.id },
    })
    const title = await define('身份')
    const path = root + '/entities/' + actor.id + '/time'
    return { root, actor, kingdom, title, path, define, type }
  }
  async function state(path: string, tick: number, filter = '') {
    const response = await read(path + '?tick=' + tick + filter)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<EntityState>()
  }
  const p = await project('艾瑟兰')
  return { p, app, project, read, write, remove, create, state }
}

const context = (expectedRevision: number | null, canonStatus = 'canon') => ({
  expectedRevision, canonStatus, source: '测试资料',
})
interface Commit { revision: number; factIds: string[]; relationIds: string[] }

it('从接口录入亚瑟四段身份，按刻度、设定状态及创作修订读回完整冲突来源', async () => {
  const { p, create, state, read } = await fixture()
  let revision: number | null = null
  for (const [start, end, title] of [[116, 130, '骑士'], [130, 145, '国王'], [145, 155, '流亡者'], [155, 170, '国王']] as const) {
    const added: Commit = await create(p.path + '/facts', {
      operation: 'add', fieldId: p.title.id, value: text(title), from: known(start), to: known(end), ...context(revision),
    })
    revision = added.revision
  }
  for (const [tick, title] of [[135, '国王'], [145, '流亡者'], [150, '流亡者'], [155, '国王']] as const) {
    expect((await state(p.path, tick)).facts.map(item => item.value)).toEqual([text(title)])
  }
  expect((await state(p.path, 170)).facts).toEqual([])
  const conflict = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('摄政'), from: known(135), to: known(136), ...context(revision), source: '异说',
  })
  const draft = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('备选'), from: unknown, to: known(136), ...context(conflict.revision, 'draft'),
  })
  const both = await state(p.path, 135, '&statuses=canon,draft')
  expect(both.facts.map(item => [item.source, item.conflict])).toEqual([['测试资料', true], ['异说', true]])
  expect(both.timePending.facts.map(item => item.id)).toEqual(draft.factIds)
  expect((await state(p.path, 135, '&revision=4')).facts[0]?.conflict).toBe(false)
  expect((await state(p.path, 136, '&statuses=draft')).timePending.facts).toEqual([])
  expect((await read(p.path + '?tick=0&revision=999')).statusCode).toBe(404)
})

it('更正保留有效期，世界变化原子拆分指定记录，旧修订不变且拒绝过期预览', async () => {
  const { p, app, create, state, write, read } = await fixture()
  const add = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('骑士'), from: known(116), to: known(170), ...context(null),
  })
  const correct = await create<Commit>(p.path + '/facts', {
    operation: 'correct', factId: add.factIds[0], value: text('国王'), ...context(add.revision), source: '更正记录',
  })
  const change = { operation: 'change', factId: correct.factIds[0], value: text('流亡者'), ...context(correct.revision), source: '失位记录' }
  expect((await write(p.path + '/facts', { ...change, tick: 116 })).statusCode).toBe(422)
  expect((await write(p.path + '/facts', { ...change, tick: 145, canonStatus: 'draft' })).statusCode).toBe(422)
  app.db!.exec(`CREATE TEMP TRIGGER fail_change BEFORE INSERT ON facts WHEN NEW.text_value = '流亡者'
    BEGIN SELECT RAISE(ABORT, '模拟第二段写入失败'); END`)
  expect((await write(p.path + '/facts', { ...change, tick: 145 })).statusCode).toBe(500)
  const rolledBack = await state(p.path, 145)
  expect(rolledBack.revision).toBe(2)
  expect(rolledBack.facts).toMatchObject([{ id: correct.factIds[0], from: known(116), to: known(170) }])
  app.db!.exec('DROP TRIGGER fail_change')
  const changed = await create<Commit>(p.path + '/facts', { ...change, tick: 145 })
  expect(changed.revision).toBe(3)
  expect((await write(p.path + '/facts', { ...change, tick: 145 })).json()).toMatchObject({ code: 'TIME_REVISION_CHANGED' })
  expect((await state(p.path, 135)).facts).toMatchObject([{ value: text('国王'), from: known(116), to: known(145), source: '更正记录' }])
  expect((await state(p.path, 145)).facts).toMatchObject([{ value: text('流亡者'), from: known(145), to: known(170), source: '失位记录' }])
  expect((await state(p.path, 145, '&revision=1')).facts).toMatchObject([{ value: text('骑士'), from: known(116), to: known(170) }])
  expect((await state(p.path, 145, '&revision=2')).facts).toMatchObject([{ value: text('国王'), to: known(170) }])
  const history = (await read(p.path + '/history')).json<TimeHistory>()
  expect(history.revisions.map(item => item.revision)).toEqual([3, 2, 1])
  expect(history.facts.find(item => item.id === add.factIds[0])?.retiredRevision).toBe(2)
  expect(history.facts.find(item => item.id === correct.factIds[0])?.retiredRevision).toBe(3)
})

it('创建方向与对称关系并从另一端反查两段有效期，同一对称边不会重复写入', async () => {
  const { p, create, state, write } = await fixture()
  const rules = p.root + '/relation-types'
  const governs = await create<RelationType>(rules, { name: '统治', inverseLabel: '受统治', symmetric: false })
  const alliance = await create<RelationType>(rules, { name: '结盟', inverseLabel: null, symmetric: true })
  const other = p.root + '/entities/' + p.kingdom.id + '/time'
  const writePath = p.path + '/relations'
  const relation = { typeId: governs.id, targetId: p.kingdom.id }
  await create(writePath, { ...relation, from: known(130), to: known(145), ...context(null) })
  await create(writePath, { ...relation, from: known(155), to: known(170), ...context(1) })
  const bounds = { from: unbounded, to: unbounded }
  const linked = await create<Commit>(writePath, { typeId: alliance.id, targetId: p.kingdom.id, ...bounds, ...context(2) })
  expect((await write(other + '/relations', { typeId: alliance.id, targetId: p.actor.id, ...bounds, ...context(3) }))
    .json()).toMatchObject({ code: 'TIME_DUPLICATE_RELATION' })
  for (const tick of [135, 155]) {
    expect((await state(other, tick)).relations.find(item => item.typeId === governs.id)).toMatchObject({
      label: '受统治', otherEntityId: p.actor.id, direction: 'incoming',
    })
  }
  for (const tick of [145, 150, 170]) {
    expect((await state(other, tick)).relations.map(item => item.id)).toEqual(linked.relationIds)
  }
  expect((await state(p.path, 135)).relations.filter(item => item.typeId === alliance.id).map(item => item.id)).toEqual(linked.relationIds)
  expect((await state(other, 155, '&revision=1')).relations).toEqual([])
  expect((await state(other, 155)).revision).toBe(3)
})

it('校验项目归属、值型、边界、同源写保护和归档只读', async () => {
  const { p, project, app, write, create, read, state } = await fixture()
  const foreign = await project('另一个项目')
  const reference = await p.define('居所', 'reference')
  const staticField = await p.define('简介', 'text', 'static')
  const route = p.path + '/facts'
  const payload = { operation: 'add', from: known(-5), to: unbounded, ...context(null), fieldId: p.title.id, value: text('') }
  expect((await app.inject({ method: 'POST', url: route, payload, headers: { host } })).statusCode).toBe(403)
  expect((await app.inject({ method: 'POST', url: route, payload, headers: { ...headers, origin: 'http://example.test' } })).statusCode).toBe(403)
  expect((await app.inject({ method: 'POST', url: route, payload: JSON.stringify(payload), headers: { ...headers, 'content-type': 'text/plain' } })).statusCode).toBe(415)
  expect((await write(route, { ...payload, fieldId: reference.id, value: { kind: 'reference', value: foreign.actor.id } })).statusCode).toBe(422)
  expect((await write(route, { ...payload, fieldId: foreign.title.id })).statusCode).toBe(422)
  expect((await write(route, { ...payload, fieldId: staticField.id })).statusCode).toBe(422)
  expect((await write(route, { ...payload, from: known(Number.MAX_SAFE_INTEGER + 1) })).statusCode).toBe(400)
  expect((await write(route, { ...payload, to: known(-5) })).statusCode).toBe(422)
  const type = await create<RelationType>(p.root + '/relation-types', {
    name: '主要成员', inverseLabel: '成员所属', symmetric: false,
  })
  const foreignType = await create<RelationType>(foreign.root + '/relation-types', {
    name: '非本项目定义', inverseLabel: null, symmetric: false,
  })
  const edge = { ...context(null), from: unbounded, to: unbounded }
  expect((await write(p.path + '/relations', { ...edge, typeId: type.id, targetId: foreign.actor.id })).statusCode).toBe(422)
  expect((await write(p.path + '/relations', { ...edge, typeId: foreignType.id, targetId: p.kingdom.id })).statusCode).toBe(422)
  expect((await read(p.root + '/entities/' + foreign.actor.id + '/time/history')).statusCode).toBe(404)
  for (const invalid of ['', '1.5', '1e2', '9007199254740992']) {
    expect((await read(p.path + '?tick=' + invalid)).statusCode).toBe(400)
    expect(parseTick(invalid)).toBeUndefined()
  }
  const added = await create<Commit>(route, payload)
  expect(added.revision).toBe(1)
  expect((await state(p.path, Number.MAX_SAFE_INTEGER)).facts[0]?.value).toEqual(text(''))
  const archived = await write(p.path.replace('/time', '/archive'), { archived: true }, 'PATCH')
  expect(archived.statusCode).toBe(200)
  expect((await write(route, { ...payload, ...context(1) })).json()).toMatchObject({ code: 'TIME_ARCHIVED' })
  expect((await state(p.path, 0)).facts).toHaveLength(1)
})

it('接口保存有限数、布尔、同项目引用、未知与显式空值', async () => {
  const { p, state, create } = await fixture()
  const values = [
    ['number', { kind: 'number', value: 0 }], ['boolean', { kind: 'boolean', value: false }],
    ['reference', { kind: 'reference', value: p.kingdom.id }], ['text', { kind: 'unknown' }],
    ['text', { kind: 'null' }],
  ] as const
  let revision: number | null = null
  for (const [index, [kind, value]] of values.entries()) {
    const field = await p.define('字段 ' + index, kind)
    const added: Commit = await create(p.path + '/facts', {
      operation: 'add', fieldId: field.id, from: unbounded, to: unbounded, value, ...context(revision),
    })
    revision = added.revision
  }
  expect((await state(p.path, Number.MIN_SAFE_INTEGER)).facts.map(item => item.value)).toEqual(
    expect.arrayContaining(values.map(([, value]) => value)),
  )
})

it('动态事实更正可同时修正有效区间，旧修订保留原区间并拒绝非法区间', async () => {
  const { p, create, state, write, read } = await fixture()
  const added = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('骑士'), from: known(116), to: known(130), ...context(null),
  })
  const badInterval = await write(p.path + '/facts', {
    operation: 'correct', factId: added.factIds[0], value: text('统帅'),
    from: known(140), to: known(130), ...context(added.revision),
  })
  expect(badInterval.statusCode).toBe(422)
  expect(badInterval.json()).toMatchObject({ code: 'INVALID_INTERVAL' })

  const corrected = await create<Commit>(p.path + '/facts', {
    operation: 'correct', factId: added.factIds[0], value: text('王室骑士'),
    from: known(118), to: known(132), ...context(added.revision), source: '年表勘误',
  })
  expect(corrected.revision).toBe(2)
  expect((await state(p.path, 117)).facts).toEqual([])
  expect((await state(p.path, 131)).facts).toMatchObject([
    { id: corrected.factIds[0], value: text('王室骑士'), from: known(118), to: known(132), source: '年表勘误' },
  ])
  expect((await state(p.path, 132)).facts).toEqual([])
  expect((await state(p.path, 117, '&revision=1')).facts).toMatchObject([
    { id: added.factIds[0], value: text('骑士'), from: known(116), to: known(130) },
  ])
  const onlyFrom = await create<Commit>(p.path + '/facts', {
    operation: 'correct', factId: corrected.factIds[0], value: text('王室骑士'),
    from: known(119), ...context(corrected.revision), source: '再勘误',
  })
  expect((await state(p.path, 119)).facts).toMatchObject([
    { id: onlyFrom.factIds[0], from: known(119), to: known(132) },
  ])
  const history = (await read(p.path + '/history')).json<TimeHistory>()
  expect(history.facts.find(item => item.id === added.factIds[0])?.retiredRevision).toBe(2)
  expect(history.facts.find(item => item.id === corrected.factIds[0])?.retiredRevision).toBe(3)
})

it('quickAdd 自动创建并复用动态字段，静态或类型冲突报 409 且失败回滚不残留字段', async () => {
  const { p, app, create, state, write, read } = await fixture()
  await p.define('静态简介', 'text', 'static')
  const fieldsOf = async () => (await read(p.root)).json<ProjectOverview>().fields

  const first = await create<Commit & { fieldId: string; createdField: boolean }>(p.path + '/facts', {
    operation: 'quickAdd', fieldKey: '封号', value: text('白银骑士'),
    from: known(120), to: known(130), ...context(null),
  })
  expect(first.createdField).toBe(true)
  expect(first.revision).toBe(1)
  expect((await state(p.path, 125)).facts).toMatchObject([
    { fieldId: first.fieldId, fieldKey: '封号', value: text('白银骑士') },
  ])

  const second = await create<Commit & { fieldId: string; createdField: boolean }>(p.path + '/facts', {
    operation: 'quickAdd', fieldKey: '封号', value: text('圣剑守护者'),
    from: known(130), to: known(140), ...context(first.revision),
  })
  expect(second.createdField).toBe(false)
  expect(second.fieldId).toBe(first.fieldId)

  const unknownCreated = await create<Commit & { fieldId: string; createdField: boolean }>(p.path + '/facts', {
    operation: 'quickAdd', fieldKey: '秘闻', value: { kind: 'unknown' },
    from: unbounded, to: unbounded, ...context(second.revision),
  })
  expect(unknownCreated.createdField).toBe(true)
  expect((await fieldsOf()).find(item => item.id === unknownCreated.fieldId)).toMatchObject({
    key: '秘闻', valueKind: 'text', cardinality: 'single', temporalMode: 'dynamic',
  })

  const staticConflict = await write(p.path + '/facts', {
    operation: 'quickAdd', fieldKey: '静态简介', value: text('冲突值'),
    from: known(100), to: unbounded, ...context(unknownCreated.revision),
  })
  expect(staticConflict.statusCode).toBe(409)
  expect(staticConflict.json()).toMatchObject({ code: 'TIME_DYNAMIC_FIELD_CONFLICT' })

  const kindConflict = await write(p.path + '/facts', {
    operation: 'quickAdd', fieldKey: '封号', value: { kind: 'number', value: 7 },
    from: known(140), to: known(150), ...context(unknownCreated.revision),
  })
  expect(kindConflict.statusCode).toBe(409)
  expect(kindConflict.json()).toMatchObject({ code: 'TIME_DYNAMIC_FIELD_CONFLICT' })

  const beforeFailCount = (await fieldsOf()).length
  app.db!.exec(`CREATE TEMP TRIGGER fail_quick_fact BEFORE INSERT ON facts WHEN NEW.text_value = '触发回滚'
    BEGIN SELECT RAISE(ABORT, '模拟事实提交失败'); END`)
  const failed = await write(p.path + '/facts', {
    operation: 'quickAdd', fieldKey: '应回滚属性', value: text('触发回滚'),
    from: known(100), to: known(110), ...context(unknownCreated.revision),
  })
  app.db!.exec('DROP TRIGGER fail_quick_fact')
  expect(failed.statusCode).toBe(500)
  expect((await fieldsOf()).length).toBe(beforeFailCount)
  expect((await fieldsOf()).some(item => item.key === '应回滚属性')).toBe(false)
})

it('关系更正保持正反向与对称语义并拦截重复冲突，退役后不再出现但旧修订可回查', async () => {
  const { p, create, state, write, read } = await fixture()
  const merlin = await create<EntityDetail>(p.root + '/entities', { label: '梅林', typeId: p.type.id })
  const governs = await create<RelationType>(p.root + '/relation-types', {
    name: '统治', inverseLabel: '受统治', symmetric: false,
  })
  const mentor = await create<RelationType>(p.root + '/relation-types', {
    name: '效忠', inverseLabel: '被效忠', symmetric: false,
  })
  const alliance = await create<RelationType>(p.root + '/relation-types', {
    name: '结盟', inverseLabel: null, symmetric: true,
  })
  const actorPath = p.path
  const kingdomPath = p.root + '/entities/' + p.kingdom.id + '/time'

  // 1. 建立有向关系：亚瑟 -> 统治 -> 奥兰王国 [130, 145)
  const rel1 = await create<Commit>(actorPath + '/relations', {
    typeId: governs.id, targetId: p.kingdom.id, from: known(130), to: known(145), ...context(null),
  })
  // 2. 在反向视角（奥兰王国）更正该关系，将另一端改为梅林，验证入向不翻转（变为 梅林 -> 统治 -> 奥兰王国）
  const incomingCorrected = await write(kingdomPath + '/relations/' + rel1.relationIds[0], {
    operation: 'correct', typeId: governs.id, otherEntityId: merlin.id,
    from: known(132), to: known(148), ...context(rel1.revision), source: '王室编年勘误',
  }, 'PATCH')
  expect(incomingCorrected.statusCode, incomingCorrected.body).toBe(200)
  const rev2 = incomingCorrected.json<Commit>()
  expect(rev2.revision).toBe(2)
  expect((await state(kingdomPath, 135)).relations).toMatchObject([{
    id: rev2.relationIds[0], sourceId: merlin.id, targetId: p.kingdom.id,
    otherEntityId: merlin.id, direction: 'incoming', label: '受统治',
    from: known(132), to: known(148), source: '王室编年勘误',
  }])
  expect((await state(kingdomPath, 135, '&revision=1')).relations).toMatchObject([{
    id: rel1.relationIds[0], sourceId: p.actor.id, targetId: p.kingdom.id, direction: 'incoming',
  }])

  // 3. 正向视角（梅林）更正类型、目标与区间（改为 梅林 -> 效忠 -> 亚瑟 [135, 160)）
  const merlinPath = p.root + '/entities/' + merlin.id + '/time'
  const outgoingCorrected = await write(merlinPath + '/relations/' + rev2.relationIds[0], {
    operation: 'correct', typeId: mentor.id, otherEntityId: p.actor.id,
    from: known(135), to: known(160), ...context(rev2.revision), source: '骑士誓约',
  }, 'PATCH')
  expect(outgoingCorrected.statusCode, outgoingCorrected.body).toBe(200)
  const rev3 = outgoingCorrected.json<Commit>()
  expect((await state(merlinPath, 140)).relations).toMatchObject([{
    id: rev3.relationIds[0], typeId: mentor.id, sourceId: merlin.id, targetId: p.actor.id,
    direction: 'outgoing', label: '效忠', from: known(135), to: known(160),
  }])

  // 4. 对称关系更正（从任意端点操作均按字典序满足约束）与重复冲突 409
  const sym1 = await create<Commit>(actorPath + '/relations', {
    typeId: alliance.id, targetId: p.kingdom.id, from: known(140), to: known(150), ...context(rev3.revision),
  })
  const sym2 = await create<Commit>(actorPath + '/relations', {
    typeId: alliance.id, targetId: merlin.id, from: known(140), to: known(150), ...context(sym1.revision),
  })
  // 把 sym2 更正为与 sym1 完全相同，触发 409 TIME_DUPLICATE_RELATION 且不退役 sym2
  const duplicate = await write(merlinPath + '/relations/' + sym2.relationIds[0], {
    operation: 'correct', typeId: alliance.id, otherEntityId: p.kingdom.id,
    from: known(140), to: known(150), ...context(sym2.revision),
  }, 'PATCH')
  // 注意：merlin <-> kingdom 与 actor <-> kingdom 端点不同，先测 merlin 改到同端点冲突：
  expect(duplicate.statusCode, duplicate.body).toBe(200)
  const rev6 = duplicate.json<Commit>()
  // 在 kingdom 视角下把 sym1 (actor <-> kingdom) 改成与 rev6 (merlin <-> kingdom) 重复
  const realDup = await write(kingdomPath + '/relations/' + sym1.relationIds[0], {
    operation: 'correct', typeId: alliance.id, otherEntityId: merlin.id,
    from: known(140), to: known(150), ...context(rev6.revision),
  }, 'PATCH')
  expect(realDup.statusCode).toBe(409)
  expect(realDup.json()).toMatchObject({ code: 'TIME_DUPLICATE_RELATION' })
  expect((await state(actorPath, 145)).relations.some(item => item.id === sym1.relationIds[0])).toBe(true)

  // 5. 退役关系，验证状态查询移除、旧修订可回查、重复退役报 404
  const retired = await write(actorPath + '/relations/' + sym1.relationIds[0], {
    operation: 'retire', expectedRevision: rev6.revision,
  }, 'PATCH')
  expect(retired.statusCode, retired.body).toBe(200)
  const rev7 = retired.json<Commit>()
  expect(rev7.revision).toBe(rev6.revision + 1)
  expect((await state(actorPath, 145)).relations.some(item => item.id === sym1.relationIds[0])).toBe(false)
  expect((await state(actorPath, 145, '&revision=' + rev6.revision)).relations.some(item => item.id === sym1.relationIds[0])).toBe(true)
  const history = (await read(actorPath + '/history')).json<TimeHistory>()
  expect(history.relations.find(item => item.id === sym1.relationIds[0])?.retiredRevision).toBe(rev7.revision)

  const retireAgain = await write(actorPath + '/relations/' + sym1.relationIds[0], {
    operation: 'retire', expectedRevision: rev7.revision,
  }, 'PATCH')
  expect(retireAgain.statusCode).toBe(404)
  expect(retireAgain.json()).toMatchObject({ code: 'TIME_RELATION_NOT_FOUND' })
})

it('归档实体与归档世界均拒绝新接口写入', async () => {
  const { p, create, write } = await fixture()
  const governs = await create<RelationType>(p.root + '/relation-types', {
    name: '统治', inverseLabel: '受统治', symmetric: false,
  })
  const fact = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('国王'), from: known(130), to: known(145), ...context(null),
  })
  const rel = await create<Commit>(p.path + '/relations', {
    typeId: governs.id, targetId: p.kingdom.id, from: known(130), to: known(145), ...context(fact.revision),
  })

  // 归档实体
  expect((await write(p.path.replace('/time', '/archive'), { archived: true }, 'PATCH')).statusCode).toBe(200)
  for (const response of [
    await write(p.path + '/facts', {
      operation: 'quickAdd', fieldKey: '新动态属性', value: text('测试'),
      from: known(130), to: known(140), ...context(rel.revision),
    }),
    await write(p.path + '/facts', {
      operation: 'correct', factId: fact.factIds[0], value: text('大帝'),
      from: known(131), to: known(146), ...context(rel.revision),
    }),
    await write(p.path + '/relations/' + rel.relationIds[0], {
      operation: 'correct', typeId: governs.id, otherEntityId: p.kingdom.id,
      from: known(131), to: known(146), ...context(rel.revision),
    }, 'PATCH'),
    await write(p.path + '/relations/' + rel.relationIds[0], {
      operation: 'retire', expectedRevision: rel.revision,
    }, 'PATCH'),
  ]) {
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'TIME_ARCHIVED' })
  }

  // 恢复实体后归档整个世界（项目），仍应拒绝新接口写入
  expect((await write(p.path.replace('/time', '/archive'), { archived: false }, 'PATCH')).statusCode).toBe(200)
  expect((await write(p.root + '/archive', { archived: true }, 'PATCH')).statusCode).toBe(200)
  for (const response of [
    await write(p.path + '/facts', {
      operation: 'quickAdd', fieldKey: '新动态属性', value: text('测试'),
      from: known(130), to: known(140), ...context(rel.revision),
    }),
    await write(p.path + '/relations/' + rel.relationIds[0], {
      operation: 'retire', expectedRevision: rel.revision,
    }, 'PATCH'),
  ]) {
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'TIME_ARCHIVED' })
  }
})

it('样例 2 与 3：同日时分秒拆分、跨改元瞬间查询、多历法并行视图与事件松耦合锚点', async () => {
  const { p, project, create, state, write, read } = await fixture()
  const foreign = await project('域外世界')
  const calendars = (await read(p.root + '/calendars')).json<WorldCalendar[]>()
  expect(calendars).toHaveLength(1)
  const mainCal = calendars[0]!
  expect(mainCal.isDefault).toBe(true)

  // 将默认历法在空世界下切为规则360历并将初始纪元改名为“旧历”
  const regLevels = buildCalendarLevels('regular360', '年')
  const switched = await write(p.root + '/calendars/' + mainCal.id, { levels: regLevels }, 'PATCH')
  expect(switched.statusCode, switched.body).toBe(200)
  const oldEraRes = await write(p.root + '/calendars/' + mainCal.id + '/eras/' + mainCal.eras[0]!.id, { name: '旧历' }, 'PATCH')
  expect(oldEraRes.statusCode, oldEraRes.body).toBe(200)
  const regCal = (await read(p.root + '/calendars')).json<WorldCalendar[]>()[0]!

  const transitionTick = calendarToTick(regCal, { values: [130, 5, 12], precision: 2 })
  const y116 = calendarToTick(regCal, { values: [116, 1, 1], precision: 2 })
  const y145 = calendarToTick(regCal, { values: [145, 8, 3], precision: 2 })

  // 创建建国事件与域外事件，验证 anchorEventId 归属校验
  const foundingEvent = await create<{ id: string }>(p.root + '/events', {
    title: '帝国建国', description: '', startTick: transitionTick, endTick: null,
    locationId: null, source: '帝国史', canonStatus: 'canon', participantIds: [p.actor.id],
  })
  const foreignEvent = await create<{ id: string }>(foreign.root + '/events', {
    title: '域外事件', description: '', startTick: 0, endTick: null,
    locationId: null, source: '异界', canonStatus: 'canon', participantIds: [],
  })
  expect((await write(p.root + '/calendars/' + mainCal.id + '/eras', {
    name: '非法关联纪元', anchorTick: transitionTick, anchorEventId: foreignEvent.id,
  })).statusCode).toBe(422)

  // 新增“帝国历”改元：旧历 130-05-12 起重置为 帝国历 1-01-01
  const imperialEra = await create<CalendarEra>(p.root + '/calendars/' + mainCal.id + '/eras', {
    name: '帝国历', anchorTick: transitionTick, anchorEventId: foundingEvent.id,
  })
  expect(imperialEra.epochTick).toBe(transitionTick)

  // 新增并行历法“星辉历”
  const starCal = await create<WorldCalendar>(p.root + '/calendars', {
    name: '星辉历',
    levels: [
      { name: '年', base: 4 },
      { name: '季', base: 90 },
      { name: '日', base: 24 },
      { name: '时', base: 60 },
      { name: '分', base: 60 },
      { name: '秒', base: 1 },
    ],
    initialEra: { name: '星辉历', anchorTick: -100 * 360 * 86_400 },
  })

  // 录入跨改元事实：[旧历 116-01-01, 旧历 130-05-12) 骑士，[帝国历 1-01-01, 145-08-03) 皇帝
  const f1 = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('骑士'),
    from: { kind: 'known', tick: y116, precision: 2 },
    to: { kind: 'known', tick: transitionTick, precision: 2 },
    ...context(null),
  })
  const f2 = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('皇帝'),
    from: { kind: 'known', tick: transitionTick, precision: 2 },
    to: { kind: 'known', tick: y145, precision: 2 },
    ...context(f1.revision),
  })

  // 跨改元瞬间查询：改元前 1 秒为骑士，改元瞬间为皇帝且零冲突
  expect((await state(p.path, transitionTick - 1)).facts).toMatchObject([{ value: text('骑士'), conflict: false }])
  expect((await state(p.path, transitionTick)).facts).toMatchObject([{ value: text('皇帝'), conflict: false }])
  const updatedMain = (await read(p.root + '/calendars')).json<WorldCalendar[]>()[0]!
  expect(formatCalendarDate(updatedMain, transitionTick - 1, 5)).toBe('旧历 130年5月11日 23:59:59')
  expect(formatCalendarDate(updatedMain, transitionTick, 2)).toBe('帝国历 1年1月1日')
  expect(formatCalendarDate(starCal, transitionTick, 2)).toBe('星辉历 230年2季42日')

  // 样例 2：同日 09:30:05 展开秒精度拆分，同日同精度拆分被拒绝
  expect((await write(p.path + '/facts', {
    operation: 'change', factId: f2.factIds[0], tick: transitionTick, precision: 2,
    value: text('同日同起点非法拆分'), ...context(f2.revision),
  })).statusCode).toBe(422)

  const splitTick = transitionTick + 9 * 3600 + 30 * 60 + 5
  const splitRes = await create<Commit>(p.path + '/facts', {
    operation: 'change', factId: f2.factIds[0], tick: splitTick, precision: 5,
    value: text('受袭皇帝'), ...context(f2.revision), source: '刺杀记录',
  })
  expect(splitRes.revision).toBe(3)
  expect((await state(p.path, splitTick - 1)).facts).toMatchObject([
    { value: text('皇帝'), to: { kind: 'known', tick: splitTick, precision: 5 } },
  ])
  expect((await state(p.path, splitTick)).facts).toMatchObject([
    { value: text('受袭皇帝'), from: { kind: 'known', tick: splitTick, precision: 5 } },
  ])
})

it('样例 5 与非空改进制预检：改单位名与纪元名零受损，改进制需 409 确认且底层刻度零改写', async () => {
  const { p, create, state, write, read } = await fixture()
  const mainCal = (await read(p.root + '/calendars')).json<WorldCalendar[]>()[0]!
  const y130 = calendarToTick(mainCal, { values: [130], precision: 0 })
  const y130Mar15 = calendarToTick(mainCal, { values: [130, 3, 15], precision: 2 })
  const y145 = calendarToTick(mainCal, { values: [145], precision: 0 })

  const added = await create<Commit>(p.path + '/facts', {
    operation: 'add', fieldId: p.title.id, value: text('国王'),
    from: { kind: 'known', tick: y130, precision: 0 },
    to: { kind: 'known', tick: y145, precision: 0 },
    ...context(null),
  })
  // 验证接口 ?precision=2 联动 coarseBoundaryHint
  const dayQuery = await state(p.path, y130Mar15, '&precision=2')
  expect(dayQuery.facts).toMatchObject([{ id: added.factIds[0], coarseBoundaryHint: true }])

  // 1. 仅修改 6 级单位名称（不改进制）与纪元名称：直接 200 生效，不触发 409，不增加修订，且同步 worlds.time_unit
  const renamedLevels = mainCal.levels.map((level, index) => ({
    ...level,
    name: ['纪', '季', '旬', '日', '刻', '息'][index]!,
  }))
  const renameRes = await write(p.root + '/calendars/' + mainCal.id, { levels: renamedLevels }, 'PATCH')
  expect(renameRes.statusCode, renameRes.body).toBe(200)
  const eraRenameRes = await write(p.root + '/calendars/' + mainCal.id + '/eras/' + mainCal.eras[0]!.id, {
    name: '第一圣朝历',
  }, 'PATCH')
  expect(eraRenameRes.statusCode, eraRenameRes.body).toBe(200)

  const overviewAfterRename = (await read(p.root)).json<ProjectOverview>()
  expect(overviewAfterRename.project.timeUnit).toBe('纪')
  const historyAfterRename = (await read(p.path + '/history')).json<TimeHistory>()
  expect(historyAfterRename.revisions).toHaveLength(1)
  expect(historyAfterRename.facts[0]).toMatchObject({
    id: added.factIds[0], from: { kind: 'known', tick: y130, precision: 0 },
  })
  expect(formatCalendarDate(renameRes.json<WorldCalendar>(), y130, 0)).toBe('130纪')

  // 2. 查看 impact 并尝试修改时间进制（365天 -> 360天）：未传 confirmRecalculate 返回 409 + impact
  const impact = (await read(p.root + '/calendars/' + mainCal.id + '/impact')).json<CalendarImpact>()
  expect(impact).toMatchObject({ calendarId: mainCal.id, factCount: 1, relationCount: 0, eventCount: 0, totalCount: 1 })

  const regLevels = buildCalendarLevels('regular360', '纪')
  const needConfirm = await write(p.root + '/calendars/' + mainCal.id, { levels: regLevels }, 'PATCH')
  expect(needConfirm.statusCode).toBe(409)
  expect(needConfirm.json()).toMatchObject({
    code: 'CALENDAR_RECALC_CONFIRM_REQUIRED',
    impact: { factCount: 1, totalCount: 1 },
  })

  // 传 confirmRecalculate: true 后成功生效，且底层 facts tick 零改写、不产生新修订
  const confirmed = await write(p.root + '/calendars/' + mainCal.id, {
    levels: regLevels, confirmRecalculate: true,
  }, 'PATCH')
  expect(confirmed.statusCode, confirmed.body).toBe(200)
  expect((await state(p.path, y130)).facts).toMatchObject([
    { id: added.factIds[0], from: { kind: 'known', tick: y130, precision: 0 } },
  ])
  expect((await read(p.path + '/history')).json<TimeHistory>().revisions).toHaveLength(1)
})

it('历法与纪元删除保护、DELETE 写头校验、已删除世界拦截与对称转有向方向确定性', async () => {
  const { p, create, state, write, remove, read } = await fixture()
  const mainCal = (await read(p.root + '/calendars')).json<WorldCalendar[]>()[0]!
  const extraCal = await create<WorldCalendar>(p.root + '/calendars', {
    name: '辅助历法',
    levels: buildCalendarLevels('single', '轮'),
  })
  const extraEra = await create<CalendarEra>(p.root + '/calendars/' + mainCal.id + '/eras', {
    name: '新纪元', anchorTick: 1000,
  })

  // DELETE 缺少 x-omniloom-write 返回 403 WRITE_HEADER_REQUIRED
  const noHeaderCal = await remove(p.root + '/calendars/' + extraCal.id, false)
  expect(noHeaderCal.statusCode).toBe(403)
  expect(noHeaderCal.json()).toMatchObject({ code: 'WRITE_HEADER_REQUIRED' })
  const noHeaderEra = await remove(p.root + '/calendars/' + mainCal.id + '/eras/' + extraEra.id, false)
  expect(noHeaderEra.statusCode).toBe(403)
  expect(noHeaderEra.json()).toMatchObject({ code: 'WRITE_HEADER_REQUIRED' })

  // 禁止删除默认历法
  const delDefault = await remove(p.root + '/calendars/' + mainCal.id, true)
  expect(delDefault.statusCode).toBe(409)
  expect(delDefault.json()).toMatchObject({ code: 'CALENDAR_DEFAULT_PROTECTED' })

  // 正常删除非默认历法与非最后纪元，再删最后纪元报 409 CALENDAR_LAST_ERA
  expect((await remove(p.root + '/calendars/' + extraCal.id, true)).statusCode).toBe(200)
  expect((await remove(p.root + '/calendars/' + mainCal.id + '/eras/' + extraEra.id, true)).statusCode).toBe(200)
  const delLastEra = await remove(p.root + '/calendars/' + mainCal.id + '/eras/' + mainCal.eras[0]!.id, true)
  expect(delLastEra.statusCode).toBe(409)
  expect(delLastEra.json()).toMatchObject({ code: 'CALENDAR_LAST_ERA' })

  // 对称关系更正为有向关系时，方向由当前操作主体确定（不受两端 UUID 字典序影响）
  const alliance = await create<RelationType>(p.root + '/relation-types', {
    name: '结盟', inverseLabel: null, symmetric: true,
  })
  const governs = await create<RelationType>(p.root + '/relation-types', {
    name: '统治', inverseLabel: '受统治', symmetric: false,
  })
  const symA = await create<Commit>(p.path + '/relations', {
    typeId: alliance.id, targetId: p.kingdom.id, from: known(10), to: known(20), ...context(null),
  })
  const symB = await create<Commit>(p.path + '/relations', {
    typeId: alliance.id, targetId: p.kingdom.id, from: known(30), to: known(40), ...context(symA.revision),
  })
  const kingdomPath = p.root + '/entities/' + p.kingdom.id + '/time'
  // 从 actor 视角将 symA 转为有向 -> sourceId 必须为 actor
  const fromActor = await write(p.path + '/relations/' + symA.relationIds[0], {
    operation: 'correct', typeId: governs.id, otherEntityId: p.kingdom.id,
    from: known(10), to: known(20), ...context(symB.revision),
  }, 'PATCH')
  expect(fromActor.statusCode, fromActor.body).toBe(200)
  expect((await state(p.path, 15)).relations).toMatchObject([
    { sourceId: p.actor.id, targetId: p.kingdom.id, direction: 'outgoing' },
  ])
  // 从 kingdom 视角将 symB 转为有向 -> sourceId 必须为 kingdom
  const fromKingdom = await write(kingdomPath + '/relations/' + symB.relationIds[0], {
    operation: 'correct', typeId: governs.id, otherEntityId: p.actor.id,
    from: known(30), to: known(40), ...context(fromActor.json<Commit>().revision),
  }, 'PATCH')
  expect(fromKingdom.statusCode, fromKingdom.body).toBe(200)
  expect((await state(kingdomPath, 35)).relations).toMatchObject([
    { sourceId: p.kingdom.id, targetId: p.actor.id, direction: 'outgoing' },
  ])

  // 已删除世界观拦截所有历法/纪元写接口（409 TIME_ARCHIVED）
  expect((await write(p.root + '/archive', { archived: true }, 'PATCH')).statusCode).toBe(200)
  for (const response of [
    await write(p.root + '/calendars', { name: '禁止新建', levels: buildCalendarLevels('single', '年') }),
    await write(p.root + '/calendars/' + mainCal.id, { name: '禁止改名' }, 'PATCH'),
    await remove(p.root + '/calendars/' + mainCal.id, true),
    await write(p.root + '/calendars/' + mainCal.id + '/eras', { name: '禁止纪元', anchorTick: 100 }),
    await write(p.root + '/calendars/' + mainCal.id + '/eras/' + mainCal.eras[0]!.id, { name: '禁止改纪元' }, 'PATCH'),
    await remove(p.root + '/calendars/' + mainCal.id + '/eras/' + mainCal.eras[0]!.id, true),
  ]) {
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'TIME_ARCHIVED' })
  }
})
