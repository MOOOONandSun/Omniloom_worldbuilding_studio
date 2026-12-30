import { expect, it } from 'vitest'
import { scope } from '../src/server/history/statements.js'
import { createProject, openStorage } from '../src/server/storage/index.js'
import { branchOf } from '../src/server/v03/core.js'
import type { EntityDetail } from '../src/shared/projects.js'
import type { EntityState } from '../src/shared/time.js'
import { backend, ctx, text, unlimited } from './backend-fixture.js'
import type { Applied } from './backend-fixture.js'

type RecordId = { id: string }
type Branch = RecordId & { name: string; version: number; createdRevision: number; archivedAt: string | null }
const retire = (factId: string, expectedRevision: number) => ({ operation: 'retire', factId, expectedRevision })

async function setup() {
  const api = await backend()
  const p = await api.project()
  const root = p.root + '/v03'
  const branches = root + '/branches', snapshots = root + '/snapshots'
  const universes = root + '/universes', realms = root + '/realms'
  const main = p.row.mainBranchId
  const patch = (path: string, input: object, status = 200) => api.write(path, input, status, 'PATCH')
  const archive = (id: string, archived: boolean, expectedVersion: number, status = 200) =>
    patch(branches + '/' + id + '/archive', { archived, expectedVersion }, status)
  async function remove(path: string, expectedVersion: number, status = 200) {
    const res = await api.call(path + '?expectedVersion=' + expectedVersion, undefined, 'DELETE')
    expect(res.statusCode, res.body).toBe(status)
    return res.json()
  }
  const fork = (name: string, parentId = main, space: object = {}) =>
    api.write<Branch>(branches, { parentId, name, forkTick: 5, ...space })
  return { api, p, root, branches, snapshots, universes, realms, main, patch, archive, remove, fork }
}

it('宇宙和内部世界按版本删除，依赖计数包含回收站分支，改名只检查同一宇宙', async () => {
  const { api, main, universes, realms, branches, patch, fork, remove, archive } = await setup()
  const u = await api.write<RecordId>(universes, { name: '东部' })
  const v = await api.write<RecordId>(universes, { name: '西部' })
  const a = await api.write<RecordId>(realms, { universeId: u.id, name: '北境', summary: '简介' })
  const b = await api.write<RecordId>(realms, { universeId: u.id, name: '南境' })
  await api.write(realms, { universeId: v.id, name: '新境' })
  const universe = universes + '/' + u.id, realm = realms + '/' + a.id
  expect(await patch(realm, { name: '南境', expectedVersion: 1 }, 409)).toMatchObject({ code: 'REALM_NAME_TAKEN' })
  expect(await patch(realm, { name: '新境', expectedVersion: 1 })).toMatchObject({ version: 2, name: '新境', summary: '简介' })
  expect(await patch(realm, { summary: '新简介', expectedVersion: 2 })).toMatchObject({ version: 3, name: '新境', summary: '新简介' })
  expect(await patch(realm, { summary: '旧稿', expectedVersion: 2 }, 409)).toMatchObject({ code: 'V03_CHANGED' })
  expect(await remove(realm, 2, 409)).toMatchObject({ code: 'V03_CHANGED' })
  for (const suffix of ['', '?expectedVersion=0', '?expectedVersion=1.5', '?expectedVersion=3&expectedVersion=1']) {
    expect((await api.call(realm + suffix, undefined, 'DELETE')).statusCode).toBe(400)
  }
  const f = await fork('新支线', main, { universeId: u.id, realmId: a.id })
  await archive(f.id, true, 1)
  expect(await remove(universe, 1, 409)).toMatchObject({ code: 'UNIVERSE_IN_USE', counts: { realms: 2, branches: 1 } })
  expect(await remove(realm, 3, 409)).toMatchObject({ code: 'REALM_IN_USE', counts: { branches: 1 } })
  await archive(f.id, false, 2)
  await patch(branches + '/' + f.id, { realmId: null, expectedVersion: 3 })
  expect(await remove(realm, 3)).toEqual({ deleted: true, id: a.id })
  await remove(realms + '/' + b.id, 1)
  expect(await remove(universe, 1, 409)).toMatchObject({ counts: { realms: 0, branches: 1 } })
  await patch(branches + '/' + f.id, { universeId: null, expectedVersion: 4 })
  await patch(universe, { name: '旧东部', expectedVersion: 1 })
  expect(await remove(universe, 1, 409)).toMatchObject({ code: 'V03_CHANGED' })
  expect(await remove(universe, 2)).toEqual({ id: u.id, deleted: true })
  expect(await api.read(universes)).toMatchObject([{ id: v.id }])
  expect(api.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('主线只可改名，分支可变更或清除空间归属，分叉坐标不变，跨项目请求不可写入', async () => {
  const { api, main, branches, universes, realms, patch, archive, remove, fork } = await setup()
  const mainUrl = branches + '/' + main
  expect(await patch(mainUrl, { name: '正传', expectedVersion: 1 })).toMatchObject({ id: main, name: '正传', version: 2 })
  expect(await patch(mainUrl, { universeId: null, expectedVersion: 2 }, 409)).toMatchObject({ code: 'BRANCH_MAIN_PROTECTED' })
  expect(await archive(main, true, 2, 409)).toMatchObject({ code: 'BRANCH_MAIN_PROTECTED' })
  const u = await api.write<RecordId>(universes, { name: '宇宙甲' })
  const v = await api.write<RecordId>(universes, { name: '宇宙乙' })
  const a = await api.write<RecordId>(realms, { universeId: u.id, name: '甲地' })
  const f = await fork('初始线')
  const url = branches + '/' + f.id
  await patch(url, { name: '无版本' }, 400)
  await patch(url, { expectedVersion: 1, forkTick: 9 }, 400)
  expect(await patch(url, { name: '正传', expectedVersion: 1 }, 409)).toMatchObject({ code: 'BRANCH_NAME_TAKEN' })
  expect(await patch(url, { name: '误改', universeId: v.id, realmId: a.id, expectedVersion: 1 }, 422))
    .toMatchObject({ code: 'REALM_OUTSIDE_UNIVERSE' })
  expect(await api.read(branches)).toMatchObject([{ id: main }, { id: f.id, name: '初始线', version: 1, universeId: null }])
  expect(await patch(url, { name: '支线', universeId: u.id, realmId: a.id, expectedVersion: 1 }))
    .toMatchObject({ name: '支线', universeId: u.id, realmId: a.id, version: 2, parentId: main, forkTick: 5,
      createdRevision: f.createdRevision })
  expect(await patch(url, { universeId: null, expectedVersion: 1 }, 409)).toMatchObject({ code: 'V03_CHANGED' })
  expect(await patch(url, { universeId: v.id, expectedVersion: 2 })).toMatchObject({ universeId: v.id, realmId: null, version: 3 })
  const other = (await api.project('另一个项目')).root + '/v03'
  const foreign = await api.write<RecordId>(other + '/universes', { name: '宇宙甲' })
  await patch(url, { universeId: foreign.id, expectedVersion: 3 }, 404)
  await patch(other + '/branches/' + f.id, { name: '误改', expectedVersion: 3 }, 404)
  await remove(other + '/universes/' + u.id, 1, 404)
  await remove(other + '/realms/' + a.id, 1, 404)
})

it('子分支先删除后恢复，回收站仍保留分支名称，重复提交检查版本', async () => {
  const { api, main, branches, fork, archive } = await setup()
  const parent = await fork('父线'), child = await fork('子线', parent.id)
  expect(await archive(parent.id, true, 1, 409)).toMatchObject({ code: 'BRANCH_HAS_CHILDREN' })
  expect(await archive(child.id, true, 1)).toMatchObject({ archivedAt: expect.any(String), version: 2 })
  expect(await archive(child.id, true, 1, 409)).toMatchObject({ code: 'V03_CHANGED' })
  expect(await archive(child.id, true, 2)).toMatchObject({ version: 2 })
  await archive(parent.id, true, 1)
  expect(await api.read(branches)).toMatchObject([{ id: main }])
  expect((await api.read<Branch[]>(branches + '?includeDeleted=1')).filter(b => b.archivedAt)).toHaveLength(2)
  expect(await api.write(branches, { name: '子线', parentId: main, forkTick: 0 }, 409)).toMatchObject({ code: 'BRANCH_NAME_TAKEN' })
  expect(await archive(child.id, false, 2, 409)).toMatchObject({ code: 'BRANCH_PARENT_ARCHIVED' })
  await archive(parent.id, false, 2)
  expect(await archive(child.id, false, 2)).toMatchObject({ version: 3, archivedAt: null })
  expect(await api.read(branches)).toHaveLength(3)
})

it('已删除分支保留历史、事件、比较和快照，禁止分叉及事实、关系和事件写入', async () => {
  const { api, p, main, branches, snapshots, fork, archive, patch } = await setup()
  await p.add('原值', null)
  const f = await fork('旧线')
  const base = branches + '/' + f.id, entity = base + '/entities/' + p.a.id
  const state = await api.read<EntityState>(entity + '/state?tick=5')
  const point = { branchId: f.id, tick: 5 }
  const snapshot = await api.write<RecordId>(snapshots, { name: '留存', ...point })
  const input = { title: '入城', description: '', participantIds: [], startTick: 5, endTick: null, locationId: null,
    source: '', canonStatus: 'canon' }
  const e = await api.write<RecordId>(base + '/events', input)
  const event = base + '/events/' + e.id
  await archive(f.id, true, 1)
  const blocked = { code: 'BRANCH_ARCHIVED' }
  expect(await patch(base, { name: '改名', expectedVersion: 2 }, 409)).toMatchObject(blocked)
  expect(await api.write(branches, { name: '子线', parentId: f.id, forkTick: 5 }, 409)).toMatchObject(blocked)
  expect(await api.write(snapshots, { name: '新建', ...point }, 409)).toMatchObject(blocked)
  expect(await api.write(entity + '/facts', retire(state.facts[0]!.id, f.createdRevision), 409)).toMatchObject(blocked)
  expect(await api.write(entity + '/relations', { ...ctx(f.createdRevision), typeId: p.relation.id, targetId: p.b.id,
    from: unlimited, to: unlimited }, 409)).toMatchObject(blocked)
  expect(await api.write(base + '/events', input, 409)).toMatchObject(blocked)
  expect(await patch(event, { ...input, expectedVersion: 1 }, 409)).toMatchObject(blocked)
  expect(await patch(event + '/archive', { archived: true }, 409)).toMatchObject(blocked)
  expect(await patch(event + '/timing', { timing: { kind: 'unknown' }, expectedVersion: 1 }, 409)).toMatchObject(blocked)
  expect(await api.read(event)).toMatchObject({ title: '入城', version: 1, archivedAt: null })
  expect(await api.read(entity + '/state?tick=5')).toEqual(state)
  expect(await api.read(entity + '/history')).toMatchObject({ latestRevision: f.createdRevision, facts: [{ value: text('原值') }] })
  expect(await api.read(snapshots + '/' + snapshot.id)).toMatchObject({ statements: [{ value: text('原值') }] })
  expect(await api.write(branches + '/compare', { from: point, to: { branchId: main, tick: 5 } }, 200))
    .toMatchObject({ added: [], removed: [] })
  await archive(f.id, false, 2)
  expect(await patch(event, { ...input, title: '离城', expectedVersion: 1 })).toMatchObject({ version: 2, title: '离城' })
})

it('主线与分支移除动态事实只追加修订，快照的坐标保持冻结且删除快照不改变账本', async () => {
  const { api, p, main, branches, snapshots, fork, patch, remove } = await setup()
  const original = await p.add('旧值', null)
  const f = await fork('副线')
  const entity = branches + '/' + f.id + '/entities/' + p.a.id
  const child = (await api.read<EntityState>(entity + '/state?tick=5')).facts[0]!
  const point = { branchId: f.id, tick: 5, revision: f.createdRevision }
  const shot = await api.write<RecordId & { capturedAt: string }>(snapshots, { name: '初始', ...point })
  const path = snapshots + '/' + shot.id
  expect(await api.read(snapshots)).toMatchObject([{ ...point, id: shot.id, version: 1 }])
  for (const forbidden of [{ revision: 0 }, { branchId: main }, { tick: 10 }]) {
    await patch(path, { ...forbidden, name: '误改', expectedVersion: 1 }, 400)
  }
  expect(await patch(path, { expectedVersion: 1, name: '定稿', summary: '说明' })).toMatchObject({
    ...point, capturedAt: shot.capturedAt, name: '定稿', summary: '说明', version: 2,
  })
  expect(await patch(path, { name: '旧稿', expectedVersion: 1 }, 409)).toMatchObject({ code: 'V03_CHANGED' })
  expect(await remove(path, 1, 409)).toMatchObject({ code: 'V03_CHANGED' })
  const other = await api.project('隔离项目')
  await remove(other.root + '/v03/snapshots/' + shot.id, 2, 404)

  const mainFacts = p.time + '/facts', childFacts = entity + '/facts'
  const originalId = original.factIds[0]!
  const request = retire(originalId, f.createdRevision)
  await api.write(mainFacts, { ...request, source: '不应接受多余字段' }, 400)
  expect(await api.write(mainFacts, retire(originalId, original.revision), 409)).toMatchObject({ code: 'TIME_REVISION_CHANGED' })
  expect(await api.write(childFacts, request, 404)).toMatchObject({ code: 'TIME_FACT_NOT_FOUND' })
  expect(await api.write(p.root + '/entities/' + p.b.id + '/time/facts', request, 404)).toMatchObject({ code: 'TIME_FACT_NOT_FOUND' })
  const first = await api.write<Applied>(mainFacts, request)
  expect(first).toEqual({ revision: f.createdRevision + 1, factIds: [], relationIds: [] })
  expect(await api.read(p.time + '?tick=5')).toMatchObject({ facts: [] })
  expect(await api.read(p.time + '?tick=5&revision=' + original.revision)).toMatchObject({ facts: [{ id: originalId }] })
  expect(await api.read(entity + '/state?tick=5')).toMatchObject({ facts: [{ id: child.id }] })
  expect(await api.write(mainFacts, retire(originalId, first.revision), 404)).toMatchObject({ code: 'TIME_FACT_NOT_FOUND' })
  const second = await api.write<Applied>(childFacts, retire(child.id, first.revision))
  expect(second.revision).toBe(first.revision + 1)
  expect(await api.read(entity + '/state?tick=5')).toMatchObject({ facts: [] })
  expect(await api.read(entity + '/history')).toMatchObject({ facts: [{ id: child.id, retiredRevision: second.revision }] })
  expect(await api.read(path)).toMatchObject({ ...point, version: 2, statements: [{ id: child.id, value: text('旧值') }] })
  expect(await remove(path, 2)).toEqual({ id: shot.id, deleted: true })
  expect(await api.read(path, 404)).toMatchObject({ code: 'SNAPSHOT_NOT_FOUND' })
  expect(api.db.prepare('SELECT id,retired_rev FROM facts WHERE world_id=? ORDER BY created_rev').all(p.row.id))
    .toEqual([{ id: originalId, retired_rev: first.revision }, { id: child.id, retired_rev: second.revision }])
  expect(api.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('移除动态事实的接口不接受静态事实或其他项目的事实', async () => {
  const { api, p } = await setup()
  const field = await api.write<RecordId>(p.root + '/fields', {
    key: '固定属性', valueKind: 'text', cardinality: 'single', temporalMode: 'static', owner: { kind: 'type', id: p.type.id },
  })
  const entity = await api.write<EntityDetail>(p.root + '/entities/' + p.a.id, {
    staticFields: [{ fieldId: field.id, values: [text('固定值')], expectedFactIds: [] }],
  }, 200, 'PATCH')
  const fact = entity.staticFacts[0]!
  const other = await api.project('另一个世界')
  const foreign = await other.add('另一个值', null)
  for (const id of [fact.id, foreign.factIds[0]!]) {
    expect(await api.write(p.time + '/facts', retire(id, fact.createdRevision), 404)).toMatchObject({ code: 'TIME_FACT_NOT_FOUND' })
  }
  expect(await api.read(p.root + '/entities/' + p.a.id)).toEqual(entity)
})

it('校验旧结构时可读取未添加删除时间与版本号的分支', () => {
  const db = openStorage(':memory:', undefined, 9)
  try {
    const { worldId, branchId } = createProject(db, { name: '旧结构' })
    expect(scope(db, worldId, false, branchId)).toMatchObject({ branchId })
    expect(branchOf(db, worldId, branchId)).toMatchObject({ id: branchId, archivedAt: null, version: 1 })
  } finally {
    db.close()
  }
})
