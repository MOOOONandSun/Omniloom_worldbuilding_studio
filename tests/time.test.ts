import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { commitRevision, createProject, openStorage } from '../src/server/storage/index.js'
import { queryEntityState, readDefaultCalendar } from '../src/server/time/index.js'
import type { StateQuery } from '../src/server/time/index.js'
import { calendarToTick } from '../src/shared/calendar.js'

let db: DatabaseSync
beforeEach(() => { db = openStorage(':memory:') })
afterEach(() => db.close())

function fixture(suffix = '') {
  const { worldId, branchId } = createProject(db, { name: '艾瑟兰', timeUnit: '测试刻度' })
  const entityId = 'arthur' + suffix
  const targetId = 'orlan' + suffix
  const cityId = 'silver-city' + suffix
  const typeId = 'type' + suffix
  db.prepare('INSERT INTO entity_types VALUES (?, ?, ?)').run(typeId, worldId, '测试实体')
  const insertEntity = db.prepare('INSERT INTO entities (id, world_id, type_id, label) VALUES (?, ?, ?, ?)')
  for (const [id, label] of [[entityId, '亚瑟'], [targetId, '奥兰王国'], [cityId, '白银城']] as const) {
    insertEntity.run(id, worldId, typeId, label)
  }
  const insertField = db.prepare(`
    INSERT INTO field_definitions (id, world_id, type_id, key, value_kind, cardinality, temporal_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  for (const [id, kind, cardinality, mode] of [
    ['title', 'text', 'single', 'dynamic'], ['epithets', 'text', 'multi', 'dynamic'],
    ['birthplace', 'reference', 'single', 'static'], ['number', 'number', 'single', 'dynamic'],
    ['boolean', 'boolean', 'single', 'dynamic'], ['absent', 'text', 'single', 'dynamic'],
  ] as const) {
    insertField.run(id + suffix, worldId, typeId, id, kind, cardinality, mode)
  }
  const insertRelationType = db.prepare('INSERT INTO relation_types VALUES (?, ?, ?, ?, ?)')
  insertRelationType.run('governs' + suffix, worldId, '统治', '受统治', 0)
  insertRelationType.run('allied' + suffix, worldId, '结盟', null, 1)
  insertRelationType.run('notes' + suffix, worldId, '记录', null, 0)
  return { worldId, branchId, entityId, targetId, cityId }
}

const known = (tick: number) => ({ kind: 'known', tick }) as const
const unbounded = { kind: 'unbounded' } as const
const unknown = { kind: 'unknown' } as const
type Project = ReturnType<typeof fixture>
type RevisionInput = Parameters<typeof commitRevision>[1]
type Fact = NonNullable<RevisionInput['facts']>[number]
type Relation = NonNullable<RevisionInput['relations']>[number]

function fact(p: Project, value: string, start = 130, end = 145): Fact {
  return {
    branchId: p.branchId, entityId: p.entityId, fieldId: 'title', value: { kind: 'text', value },
    from: known(start), to: known(end), canonStatus: 'canon', source: '夹具来源',
  }
}

function edge(p: Project, start = 130, end = 145): Relation {
  return {
    branchId: p.branchId, sourceId: p.entityId, targetId: p.targetId, typeId: 'governs',
    from: known(start), to: known(end), canonStatus: 'canon', source: '关系来源',
  }
}

function commit(p: Project, values: Omit<RevisionInput, 'worldId' | 'reason'> = {}) {
  return commitRevision(db, { worldId: p.worldId, reason: '测试修订', ...values })
}

function state(p: Project, tick: number, options?: Partial<StateQuery>) {
  return queryEntityState(db, {
    worldId: p.worldId, branchId: p.branchId, entityId: p.entityId, tick, ...options,
  })
}

it('按 T00 亚瑟样例查询身份及半开区间边界', () => {
  const p = fixture()
  const { factIds } = commit(p, { facts: [
    fact(p, '骑士', 116, 130), fact(p, '国王', 130, 145),
    fact(p, '流亡者', 145, 155), fact(p, '国王', 155, 170),
  ] })
  const cases = [
    [115, null], [116, 0], [129, 0], [130, 1], [135, 1], [144, 1],
    [145, 2], [150, 2], [154, 2], [155, 3], [169, 3], [170, null],
  ] as const
  for (const [tick, index] of cases) {
    expect(state(p, tick).facts.map(item => item.id)).toEqual(index === null ? [] : [factIds[index]])
  }
  expect(state(p, 135).facts[0]).toMatchObject({
    value: { kind: 'text', value: '国王' }, from: known(130), to: known(145), source: '夹具来源',
  })
})

it('仅在已知边未排除时列出待定项，并保留无界和所有值状态', () => {
  const p = fixture()
  const timeless = { ...fact(p, ''), from: unbounded, to: unbounded }
  const { factIds, relationIds } = commit(p, {
    facts: [
      timeless, { ...timeless, fieldId: 'epithets', value: { kind: 'unknown' } },
      { ...timeless, fieldId: 'epithets', value: { kind: 'null' } },
      { ...timeless, fieldId: 'number', value: { kind: 'number', value: 0 } },
      { ...timeless, fieldId: 'boolean', value: { kind: 'boolean', value: false } },
      { ...timeless, fieldId: 'birthplace', value: { kind: 'reference', value: p.cityId } },
      { ...fact(p, '起点未知'), from: unknown },
      { ...fact(p, '终点未知'), to: unknown },
      { ...fact(p, '两端未知'), from: unknown, to: unknown },
    ],
    relations: [{ ...edge(p), from: unknown }, { ...edge(p), to: unknown }],
  })
  const result = state(p, 130)
  expect(Object.fromEntries(result.facts.map(item => [item.id, item.value]))).toEqual({
    [factIds[0]!]: { kind: 'text', value: '' },
    [factIds[1]!]: { kind: 'unknown' },
    [factIds[2]!]: { kind: 'null' },
    [factIds[3]!]: { kind: 'number', value: 0 },
    [factIds[4]!]: { kind: 'boolean', value: false },
    [factIds[5]!]: { kind: 'reference', value: p.cityId },
  })
  expect(result.facts.some(item => item.fieldId === 'absent')).toBe(false)
  expect(result.facts.find(item => item.id === factIds[0])).toMatchObject({ from: unbounded, to: unbounded })
  expect(result.timePending.facts.map(item => item.id)).toEqual(factIds.slice(6).sort())
  expect(result.timePending.relations.map(item => item.id)).toEqual([...relationIds].sort())
  expect(result.facts.every(item => !item.conflict)).toBe(true)
  expect(result.relations).toEqual([])
  expect(state(p, 129).timePending.facts.map(item => item.id)).toEqual([factIds[6], factIds[8]].sort())
  expect(state(p, 145).timePending.facts.map(item => item.id)).toEqual([factIds[7], factIds[8]].sort())
  expect(state(p, 129, { entityId: p.targetId }).timePending.relations.map(item => item.id)).toEqual([relationIds[0]])
  expect(state(p, 145).timePending.relations.map(item => item.id)).toEqual([relationIds[1]])
})

it('更正静态出生地保留旧修订，同一世界刻度可查看两版', () => {
  const p = fixture()
  const birthplace: Fact = {
    ...fact(p, ''), fieldId: 'birthplace', from: unbounded, to: unbounded,
    value: { kind: 'reference', value: p.targetId },
  }
  const first = commit(p, { facts: [birthplace] })
  const second = commit(p, {
    retireFactIds: first.factIds,
    facts: [{ ...birthplace, value: { kind: 'reference', value: p.cityId } }],
  })
  for (const tick of [Number.MIN_SAFE_INTEGER, 130, Number.MAX_SAFE_INTEGER]) {
    expect(state(p, tick, { revision: first.revision }).facts).toMatchObject([
      { id: first.factIds[0], createdRevision: first.revision, value: { kind: 'reference', value: p.targetId } },
    ])
    expect(state(p, tick).facts).toMatchObject([
      { id: second.factIds[0], createdRevision: second.revision, value: { kind: 'reference', value: p.cityId } },
    ])
  }
})

it('只标记查询刻度与创作修订中生效的所有不同值单值正史，保留同值和多值', () => {
  const p = fixture()
  const repeat = fact(p, '国王')
  const first = commit(p, { facts: [
    repeat, { ...repeat, source: '另一来源' },
    { ...repeat, fieldId: 'epithets' }, { ...fact(p, '骑士'), fieldId: 'epithets' },
    { ...fact(p, '草稿身份'), canonStatus: 'draft' }, { ...fact(p, '不确定身份'), from: unknown },
  ] })
  const second = commit(p, { facts: [fact(p, '摄政', 140, 144)] })
  const third = commit(p, { retireFactIds: second.factIds })
  const conflictIds = (tick: number, revision: number) => state(p, tick, {
    revision, canonStatuses: ['canon', 'draft'],
  }).facts.filter(item => item.conflict).map(item => item.id)
  expect(conflictIds(140, first.revision)).toEqual([])
  expect(conflictIds(139, second.revision)).toEqual([])
  expect(conflictIds(140, second.revision)).toEqual([...first.factIds.slice(0, 2).sort(), ...second.factIds])
  expect(conflictIds(143, second.revision)).toHaveLength(3)
  expect(conflictIds(144, second.revision)).toEqual([])
  expect(conflictIds(140, third.revision)).toEqual([])
  expect(state(p, 140).facts).toHaveLength(4)
  expect(state(p, 140, { canonStatuses: ['draft', 'draft'] }).facts.map(item => item.id)).toEqual([first.factIds[4]])
  expect(state(p, 140, { canonStatuses: [] }).facts).toEqual([])
  const statuses = commit(p, { facts: [
    { ...repeat, value: { kind: 'unknown' } }, { ...repeat, value: { kind: 'null' } },
  ] })
  expect(conflictIds(140, statuses.revision)).toHaveLength(4)
})

it('关系支持正查、反查及对称两端，按刻度、修订与设定状态过滤', () => {
  const p = fixture()
  const directed = edge(p)
  const symmetric = { ...directed, typeId: 'allied', sourceId: p.targetId, targetId: p.entityId }
  const first = commit(p, { relations: [
    directed, edge(p, 155, 170), symmetric,
    { ...directed, typeId: 'notes', targetId: p.entityId },
    { ...directed, typeId: 'notes', canonStatus: 'draft' },
  ] })
  const incoming = (tick: number, revision?: number) => state(p, tick, {
    entityId: p.targetId, ...(revision === undefined ? {} : { revision }),
  }).relations.filter(item => item.typeId === 'governs')
  expect(state(p, 135).relations.find(item => item.id === first.relationIds[0])).toMatchObject({
    direction: 'outgoing', label: '统治', otherEntityId: p.targetId, source: '关系来源',
  })
  expect(incoming(135)).toMatchObject([{
    direction: 'incoming', label: '受统治', name: '统治', inverseLabel: '受统治', otherEntityId: p.entityId,
  }])
  expect(incoming(145)).toEqual([])
  expect(incoming(150)).toEqual([])
  expect(incoming(155).map(item => item.id)).toEqual([first.relationIds[1]])
  expect(incoming(170)).toEqual([])
  for (const [entityId, otherEntityId] of [[p.entityId, p.targetId], [p.targetId, p.entityId]]) {
    expect(state(p, 135, { entityId }).relations.filter(item => item.typeId === 'allied')).toMatchObject([
      { id: first.relationIds[2], direction: 'symmetric', label: '结盟', otherEntityId },
    ])
  }
  expect(state(p, 135).relations.filter(item => item.typeId === 'notes')).toMatchObject([
    { id: first.relationIds[3], direction: 'self', otherEntityId: p.entityId },
  ])
  expect(state(p, 135, { entityId: p.targetId, canonStatuses: ['draft'] }).relations).toMatchObject([
    { id: first.relationIds[4], direction: 'incoming', label: null, inverseLabel: null },
  ])
  commit(p, { retireRelationIds: first.relationIds.slice(0, 1) })
  expect(incoming(135)).toEqual([])
  expect(incoming(135, first.revision).map(item => item.id)).toEqual([first.relationIds[0]])
})

it('拒绝无效输入及项目外分支、实体、修订，隔离同项目其他分支', () => {
  const a = fixture()
  const b = fixture('-b')
  expect(state(a, 135)).toMatchObject({ revision: null, facts: [], relations: [], timePending: { facts: [], relations: [] } })
  const branchId = 'extra-test-branch'
  db.prepare('INSERT INTO branches (id, world_id, name, is_main) VALUES (?, ?, ?, 0)').run(branchId, a.worldId, '额外分支')
  const { factIds, relationIds } = commit(a, {
    facts: [{ ...fact(a, '国王'), branchId }],
    relations: [{ ...edge(a), branchId }],
  })
  commit(b)
  commit(b)
  expect(state(a, 135)).toMatchObject({ revision: 1, facts: [], relations: [] })
  expect(state(a, 135, { branchId }).facts.map(item => item.id)).toEqual(factIds)
  expect(state(a, 135, { branchId }).relations.map(item => item.id)).toEqual(relationIds)
  expect(() => state(a, 135, { branchId: b.branchId })).toThrow(/该项目/)
  expect(() => state(a, 135, { entityId: b.entityId })).toThrow(/该项目/)
  expect(() => state(a, 135, { revision: 2 })).toThrow(/创作修订/)
  expect(() => state(a, 135, { worldId: "missing' OR 1=1 --" })).toThrow(/项目不存在/)
  expect(() => state(a, 135, { entityId: ' ' })).toThrow(/非空字符串/)
  expect(() => state(a, 135, { revision: 0 })).toThrow(/安全整数/)
  expect(() => state(a, 135.5)).toThrow(/安全整数/)
  expect(() => state(a, Number.MAX_SAFE_INTEGER + 1)).toThrow(/安全整数/)
  expect(() => state(a, 135, { canonStatuses: ['invalid'] as unknown as StateQuery['canonStatuses'] })).toThrow(/设定状态/)
})

it('可在已打开的只读模式下反复查询，顺序一致且连接仍归调用方', () => {
  const p = fixture()
  commit(p, { facts: [fact(p, '甲'), fact(p, '乙')], relations: [edge(p)] })
  db.exec('PRAGMA query_only = ON')
  db.exec('BEGIN')
  try {
    const first = state(p, 135)
    expect(first.facts).toHaveLength(2)
    expect(first.facts.map(item => item.id)).toEqual(first.facts.map(item => item.id).sort())
    expect(state(p, 135)).toEqual(first)
    expect(db.prepare('PRAGMA query_only').get()?.query_only).toBe(1)
    expect(db.prepare('SELECT count(*) AS size FROM revisions').get()?.size).toBe(1)
  } finally {
    db.exec('ROLLBACK')
  }
})

it('样例 1 与 6：年月日出生/死亡无缝切换与跨零点 [-1, +1) 半开区间精确生效', () => {
  const p = fixture()
  const cal = readDefaultCalendar(db, p.worldId)!
  const born = calendarToTick(cal, { values: [100, 3, 15], precision: 2 })
  const died = calendarToTick(cal, { values: [170, 10, 2], precision: 2 })
  commit(p, {
    facts: [
      {
        ...fact(p, '存活'),
        from: { kind: 'known', tick: born, precision: 2 },
        to: { kind: 'known', tick: died, precision: 2 },
      },
      {
        ...fact(p, '已故'),
        from: { kind: 'known', tick: died, precision: 2 },
        to: unbounded,
      },
      {
        ...fact(p, '奠基'),
        fieldId: 'epithets',
        from: { kind: 'known', tick: -1, precision: 5 },
        to: { kind: 'known', tick: 1, precision: 5 },
      },
    ],
  })

  expect(state(p, born - 1).facts).toEqual([])
  expect(state(p, born).facts).toMatchObject([{ value: { kind: 'text', value: '存活' }, conflict: false }])
  expect(state(p, died - 1).facts).toMatchObject([{ value: { kind: 'text', value: '存活' }, conflict: false }])
  expect(state(p, died).facts).toMatchObject([{ value: { kind: 'text', value: '已故' }, conflict: false }])

  expect(state(p, -2).facts).toEqual([])
  expect(state(p, -1).facts.map(item => item.value)).toEqual([{ kind: 'text', value: '奠基' }])
  expect(state(p, 0).facts.map(item => item.value)).toEqual([{ kind: 'text', value: '奠基' }])
  expect(state(p, 1).facts).toEqual([])
})

it('样例 4：粗粒度「130年」与细粒度「130年5月1日」按 M1 槽首对齐生效并标注 coarseBoundaryHint', () => {
  const p = fixture()
  const cal = readDefaultCalendar(db, p.worldId)!
  const y116 = calendarToTick(cal, { values: [116, 1, 1], precision: 2 })
  const y130 = calendarToTick(cal, { values: [130], precision: 0 })
  const y130Mar15 = calendarToTick(cal, { values: [130, 3, 15], precision: 2 })
  const y130May01 = calendarToTick(cal, { values: [130, 5, 1], precision: 2 })
  const y131Mar15 = calendarToTick(cal, { values: [131, 3, 15], precision: 2 })
  const y145 = calendarToTick(cal, { values: [145], precision: 0 })

  const { factIds, relationIds } = commit(p, {
    facts: [
      {
        ...fact(p, '国王'),
        from: { kind: 'known', tick: y130, precision: 0 },
        to: { kind: 'known', tick: y145, precision: 0 },
      },
      {
        ...fact(p, '骑士'),
        from: { kind: 'known', tick: y116, precision: 2 },
        to: { kind: 'known', tick: y130May01, precision: 2 },
      },
    ],
    relations: [
      {
        ...edge(p),
        from: { kind: 'known', tick: y130, precision: 0 },
        to: { kind: 'known', tick: y145, precision: 0 },
      },
    ],
  })

  // 在 130-03-15（日级查询）中，粗粒度“国王”仍为确定生效（不入 timePending），与“骑士”触发冲突并标 coarseBoundaryHint
  const mar15 = state(p, y130Mar15, { queryPrecision: 2 })
  expect(mar15.timePending.facts).toEqual([])
  expect(mar15.facts).toHaveLength(2)
  const king = mar15.facts.find(item => item.id === factIds[0])!
  const knight = mar15.facts.find(item => item.id === factIds[1])!
  expect(king.conflict).toBe(true)
  expect(king.coarseBoundaryHint).toBe(true)
  expect(knight.conflict).toBe(true)
  expect(knight.coarseBoundaryHint).toBeUndefined()
  expect(mar15.relations).toMatchObject([{ id: relationIds[0], coarseBoundaryHint: true }])

  // 在 130-05-01（日级查询）中，“骑士”已按半开终点失效，仅“国王”生效且仍在 130 年槽内带粗边界提示
  const may01 = state(p, y130May01, { queryPrecision: 2 })
  expect(may01.facts).toMatchObject([{ id: factIds[0], conflict: false, coarseBoundaryHint: true }])

  // 在 131-03-15（日级查询）中，已离开 130 年起点槽，不再标记 coarseBoundaryHint
  const nextYear = state(p, y131Mar15, { queryPrecision: 2 })
  expect(nextYear.facts[0]?.coarseBoundaryHint).toBeUndefined()
  expect(nextYear.relations[0]?.coarseBoundaryHint).toBeUndefined()

  // 非法 queryPrecision 抛错
  expect(() => state(p, y130Mar15, { queryPrecision: 6 })).toThrow(/查询精度/)
  expect(() => state(p, y130Mar15, { queryPrecision: -1 })).toThrow(/查询精度/)
})
