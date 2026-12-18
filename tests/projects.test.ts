import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { InjectOptions } from 'fastify'
import type { EntityDetail, EntryResult, FieldDefinition, NamedDefinition, Project, ProjectOverview, TemplatePreview } from '../src/shared/projects.js'
import { projectWriteHeader } from '../src/shared/projects.js'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'

const host = new URL(apiOrigin).host
const activeApps = new Set<ReturnType<typeof createApp>>()
afterEach(async () => {
  await Promise.all([...activeApps].map(app => app.close()))
  activeApps.clear()
})

function fixture(path = ':memory:') {
  const app = createApp({ databasePath: path })
  activeApps.add(app)
  const get = (url: string) => app.inject({ url, headers: { host } })
  const write = (method: 'POST' | 'PATCH', url: string, payload: InjectOptions['payload']) => app.inject({
    method, url, payload,
    headers: { host, origin: apiOrigin, [projectWriteHeader]: '1', 'content-type': 'application/json' },
  })
  const post = (url: string, payload: InjectOptions['payload']) => write('POST', url, payload)
  const patch = (url: string, payload: InjectOptions['payload']) => write('PATCH', url, payload)
  async function project(name = '新项目') {
    const reply = await post('/api/projects', { name, timeUnit: '秒', templateId: 'blank' })
    expect(reply.statusCode, reply.body).toBe(201)
    const project = reply.json<Project>()
    const url = '/api/projects/' + project.id
    const type = (await post(url + '/types', { name: '条目' })).json<NamedDefinition>()
    const component = (await post(url + '/components', { name: '别名信息' })).json<NamedDefinition>()
    const summary = (await post(url + '/fields', {
      owner: { kind: 'type', id: type.id }, key: '简介', valueKind: 'text', cardinality: 'single', temporalMode: 'static',
    })).json<FieldDefinition>()
    const alias = (await post(url + '/fields', {
      owner: { kind: 'component', id: component.id }, key: '别名', valueKind: 'text', cardinality: 'multi', temporalMode: 'static',
    })).json<FieldDefinition>()
    return {
      ...project, url, typeId: type.id, componentId: component.id,
      summaryId: summary.id, aliasId: alias.id,
    }
  }
  return { app, get, post, patch, project }
}

it('快捷保存按项目精确复用类别和属性，兼容组件与专业编辑', async () => {
  const api = fixture()
  const project = await api.project()
  const entries = project.url + '/entries'
  const input = { typeName: '角色', label: '观测者', attributes: [{ key: '称呼', value: ' 星图\n绘制者 ' }] }
  const created = await api.post(entries, {
    ...input, componentIds: [project.componentId],
    staticFields: [{ fieldId: project.aliasId, values: [{ kind: 'text', value: '别名' }] }],
  })
  expect(created.statusCode, created.body).toBe(201)
  const { detail, overview } = created.json<EntryResult>()
  const title = overview.fields.find(field => field.key === '称呼')!
  expect(title).toMatchObject({
    owner: { kind: 'type', id: detail.typeId }, valueKind: 'text', cardinality: 'single', temporalMode: 'static',
  })
  const original = detail.staticFacts.find(fact => fact.fieldId === title.id)!
  expect(original.value).toEqual({ kind: 'text', value: input.attributes[0]!.value })
  expect(detail.componentIds).toEqual([project.componentId])
  expect(new Set(detail.staticFacts.map(fact => fact.createdRevision)).size).toBe(1)

  const second = (await api.post(entries, { ...input, label: '另一角色' })).json<EntryResult>()
  expect(second.detail.typeId).toBe(detail.typeId)
  expect(second.detail.staticFacts[0]?.fieldId).toBe(title.id)
  const otherProject = await api.project()
  const isolated = (await api.post(otherProject.url + '/entries', input)).json<EntryResult>()
  expect(isolated.detail.typeId).not.toBe(detail.typeId)
  expect(isolated.detail.staticFacts[0]?.fieldId).not.toBe(title.id)

  const url = entries + '/' + detail.id
  const added = await api.patch(url, { attributes: [{ key: '职责', value: '记录潮汐' }] })
  expect(added.statusCode, added.body).toBe(200)
  expect(added.json<EntryResult>().detail.staticFacts).toContainEqual(original)
  expect((await api.patch(url, { attributes: input.attributes })).statusCode).toBe(409)
  const corrected = await api.patch(url, { staticFields: [{
    fieldId: title.id, expectedFactIds: [original.id], values: [{ kind: 'text', value: '改正' }],
  }] })
  expect(corrected.statusCode, corrected.body).toBe(200)
  expect(corrected.json<EntryResult>().detail.staticFacts).toContainEqual(expect.objectContaining({
    fieldId: title.id, value: { kind: 'text', value: '改正' },
  }))
})

it('快捷保存拒绝不兼容、重复、归档及跨项目写入，失败时回滚所有新增定义', async () => {
  const api = fixture()
  const project = await api.project()
  const other = await api.project()
  const entries = project.url + '/entries'
  const created = (await api.post(entries, { typeName: '条目', label: '原名' })).json<EntryResult>()
  const url = entries + '/' + created.detail.id
  await api.post(project.url + '/fields', {
    owner: { kind: 'type', id: project.typeId }, key: '计数', valueKind: 'number', cardinality: 'single', temporalMode: 'static',
  })
  const snapshot = (await api.get(project.url)).json()
  expect((await api.patch(url, { label: '不应落盘', attributes: [
    { key: '先新增', value: '暂存' }, { key: '计数', value: '文本' },
  ] })).json().code).toBe('ATTRIBUTE_DEFINITION_CONFLICT')
  expect((await api.post(entries, {
    typeName: '未提交类别', label: '未提交条目', componentIds: [other.componentId],
    attributes: [{ key: '未提交属性', value: '值' }],
  })).statusCode).toBe(422)
  expect((await api.patch(url, { attributes: [{ key: '相同', value: '一' }, { key: ' 相同 ', value: '二' }] })).statusCode).toBe(422)
  expect((await api.patch(url, { attributes: [{ key: '空值', value: ' ' }] })).statusCode).toBe(400)
  expect((await api.patch(url, { attributes: [] })).statusCode).toBe(400)
  expect((await api.patch(other.url + '/entries/' + created.detail.id, { label: '跨项目' })).statusCode).toBe(404)
  expect((await api.get(project.url)).json()).toEqual(snapshot)
  await api.patch(project.url + '/entities/' + created.detail.id + '/archive', { archived: true })
  expect((await api.patch(url, { attributes: [{ key: '归档误写', value: '值' }] })).json().code).toBe('ENTITY_ARCHIVED')
  expect((await api.get(project.url)).json<ProjectOverview>().fields).toEqual(snapshot.fields)
})

it('空库无预置；预览不写数据；模板按项目复制；编辑项目保留单位和主分支', async () => {
  const api = fixture()
  expect((await api.get('/api/projects')).json()).toEqual([])
  const templates = (await api.get('/api/project-templates')).json<TemplatePreview[]>()
  expect(templates.map(template => template.id)).toEqual(['blank'])
  expect((await api.get('/api/project-templates/blank')).json()).toEqual(templates[0])
  expect((await api.get('/api/project-templates/general')).statusCode).toBe(404)
  expect((await api.post('/api/projects', { name: '禁用模板', templateId: 'general' })).statusCode).toBe(400)
  expect((await api.get('/api/projects')).json()).toEqual([])

  const blankReply = await api.post('/api/projects', { name: '同名', timeUnit: '自定义', calendarPreset: 'single' })
  expect(blankReply.statusCode, blankReply.body).toBe(201)
  const blank = blankReply.json<Project>()
  const blankOverview = (await api.get('/api/projects/' + blank.id)).json<ProjectOverview>()
  expect(blankOverview).toMatchObject({
    project: blank, types: [], components: [], fields: [], entities: [],
  })
  expect(blankOverview.calendars).toHaveLength(1)
  expect(blankOverview.calendars[0]).toMatchObject({
    name: '默认历法', isDefault: true, baseTickScale: 1, hasYearZero: false, beforeEraPrefix: '前', leapRule: 'none',
    levels: [{ name: '自定义', base: 1 }],
  })
  expect(blankOverview.calendars[0]!.eras).toEqual([
    expect.objectContaining({ name: '纪元', anchorTick: 0, epochTick: 0, anchorEventId: null }),
  ])

  const defaultWorldReply = await api.post('/api/projects', { name: '默认六级历' })
  expect(defaultWorldReply.statusCode, defaultWorldReply.body).toBe(201)
  const defaultWorld = defaultWorldReply.json<Project>()
  expect(defaultWorld.timeUnit).toBe('年')
  const defaultOverview = (await api.get('/api/projects/' + defaultWorld.id)).json<ProjectOverview>()
  expect(defaultOverview.calendars[0]!.levels).toEqual([
    { name: '年', base: 12 },
    { name: '月', base: 30, lengths: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] },
    { name: '日', base: 24 },
    { name: '时', base: 60 },
    { name: '分', base: 60 },
    { name: '秒', base: 1 },
  ])
  const first = await api.project('同名')
  const second = await api.project('同名')
  expect(first.typeId).not.toEqual(second.typeId)
  expect(first.componentId).not.toEqual(second.componentId)
  expect(first.summaryId).not.toEqual(second.summaryId)
  expect((await api.get(first.url)).json<ProjectOverview>().entities).toEqual([])
  expect((await api.patch(first.url, { summary: '简介' })).json<Project>().name).toBe('同名')
  const edited = (await api.patch(first.url, { name: '改名' })).json<Project>()
  expect(edited).toMatchObject({ name: '改名', summary: '简介', mainBranchId: first.mainBranchId, timeUnit: '秒' })
  expect((await api.patch(first.url, { timeUnit: '年' })).statusCode).toBe(400)
})

it('创建定义、绑定组件、局部保存及更正保留旧修订和未提交值', async () => {
  const api = fixture()
  const project = await api.project()
  const type = await api.post(project.url + '/types', { name: '作者的类型' })
  const component = await api.post(project.url + '/components', { name: '作者的组件' })
  expect(type.statusCode).toBe(201)
  expect(component.statusCode).toBe(201)
  expect((await api.post(project.url + '/types', { name: '作者的类型' })).statusCode).toBe(409)
  const componentId = component.json<NamedDefinition>().id
  const numberField = await api.post(project.url + '/fields', {
    owner: { kind: 'component', id: componentId }, key: '计数', valueKind: 'number', cardinality: 'single', temporalMode: 'static',
  })
  expect(numberField.statusCode).toBe(201)
  const numberId = numberField.json<FieldDefinition>().id
  const created = await api.post(project.url + '/entities', {
    label: '条目', typeId: project.typeId, componentIds: [project.componentId, componentId],
    staticFields: [
      { fieldId: project.summaryId, values: [{ kind: 'text', value: '原简介' }], source: '作者札记' },
      { fieldId: project.aliasId, values: [{ kind: 'text', value: '别名一' }, { kind: 'text', value: '别名二' }] },
      { fieldId: numberId, values: [{ kind: 'number', value: 0 }] },
    ],
  })
  expect(created.statusCode, created.body).toBe(201)
  const original = created.json<EntityDetail>()
  const url = project.url + '/entities/' + original.id
  const old = original.staticFacts.find(fact => fact.fieldId === project.summaryId)!
  const reply = await api.patch(url, {
    label: '新显示名', staticFields: [{
      fieldId: project.summaryId, expectedFactIds: [old.id], values: [{ kind: 'text', value: '更正后' }],
    }],
  })
  expect(reply.statusCode, reply.body).toBe(200)
  const corrected = reply.json<EntityDetail>()
  expect(corrected).toMatchObject({ id: original.id, label: '新显示名', componentIds: original.componentIds })
  expect(corrected.staticFacts.filter(fact => fact.fieldId !== project.summaryId))
    .toEqual(original.staticFacts.filter(fact => fact.fieldId !== project.summaryId))
  expect(api.app.db?.prepare('SELECT text_value, from_kind, to_kind, retired_rev FROM facts WHERE id = ?').get(old.id))
    .toEqual({ text_value: '原简介', from_kind: 'unbounded', to_kind: 'unbounded', retired_rev: 2 })

  expect((await api.patch(url, { label: '过期修改', staticFields: [{
    fieldId: project.summaryId, expectedFactIds: [old.id], values: [],
  }] })).json().code).toBe('STATIC_FACTS_CHANGED')
  expect((await api.get(url)).json()).toEqual(corrected)
  const detached = (await api.patch(url, { detachComponentIds: [componentId] })).json<EntityDetail>()
  expect(detached.componentIds).toEqual([project.componentId])
  expect(detached.staticFacts).toEqual(corrected.staticFacts)
  expect((await api.patch(url, { attachComponentIds: [componentId] })).json()).toEqual(corrected)
})

it('拒绝跨项目类型、组件、字段和引用，并回滚同次修改', async () => {
  const api = fixture()
  const a = await api.project()
  const b = await api.project()
  const foreign = (await api.post(b.url + '/entities', { label: 'B', typeId: b.typeId })).json<EntityDetail>()
  const local = (await api.post(a.url + '/entities', { label: 'A', typeId: a.typeId })).json<EntityDetail>()
  const url = a.url + '/entities/' + local.id
  expect((await api.get(a.url + '/entities/' + foreign.id)).statusCode).toBe(404)
  expect((await api.patch(url, { label: '不可留存', typeId: b.typeId })).statusCode).toBe(422)
  expect((await api.patch(url, { label: '不可留存', attachComponentIds: [a.componentId, b.componentId] })).statusCode).toBe(422)
  expect((await api.patch(url, {
    staticFields: [{ fieldId: b.summaryId, expectedFactIds: [], values: [{ kind: 'text', value: '串项目' }] }],
  })).statusCode).toBe(422)
  const field = (await api.post(a.url + '/fields', {
    owner: { kind: 'type', id: a.typeId }, key: '引用', valueKind: 'reference', cardinality: 'single', temporalMode: 'static',
  })).json<FieldDefinition>()
  expect((await api.patch(url, { label: '不可留存', staticFields: [
    { fieldId: a.summaryId, expectedFactIds: [], values: [{ kind: 'text', value: '不可留存' }] },
    { fieldId: field.id, expectedFactIds: [], values: [{ kind: 'reference', value: foreign.id }] },
  ] })).statusCode).toBe(422)
  expect((await api.get(url)).json()).toEqual(local)
  expect(api.app.db?.prepare('SELECT count(*) AS size FROM revisions WHERE world_id = ?').get(a.id)?.size).toBe(0)
  expect((await api.post(a.url + '/entities', { label: '事务撤销', typeId: a.typeId, staticFields: [
    { fieldId: a.summaryId, values: [{ kind: 'number', value: 5 }] },
  ] })).statusCode).toBe(422)
  expect((await api.get(a.url)).json<ProjectOverview>().entities).toHaveLength(1)
  expect((await api.post(a.url + '/fields', {
    owner: { kind: 'type', id: b.typeId }, key: '串项目', valueKind: 'text', cardinality: 'single', temporalMode: 'static',
  })).statusCode).toBe(422)
})

it('拒绝空输入、跨站写入以及缺失写入头或非 JSON 正文', async () => {
  const api = fixture()
  expect((await api.post('/api/projects', {}).then(response => response.statusCode))).toBe(400)
  expect((await api.post('/api/projects', { name: '  ', timeUnit: '' })).statusCode).toBe(400)
  const project = await api.project()
  expect((await api.patch(project.url, {})).statusCode).toBe(400)
  expect((await api.post(project.url + '/entities', { label: ' ', typeId: project.typeId })).statusCode).toBe(400)
  const injection = { method: 'POST', url: '/api/projects', payload: '{}' } as const
  expect((await api.app.inject({ ...injection, headers: { host, 'content-type': 'application/json' } })).statusCode).toBe(403)
  expect((await api.app.inject({ ...injection, headers: { host, [projectWriteHeader]: '1', 'content-type': 'text/plain' } })).statusCode).toBe(415)
  expect((await api.app.inject({
    ...injection, headers: { host, origin: 'http://example.org', [projectWriteHeader]: '1', 'content-type': 'application/json' },
  })).statusCode).toBe(403)
  const missingCalendar = project.url + '/calendars/00000000-0000-4000-8000-000000000000'
  expect((await api.app.inject({ method: 'DELETE', url: missingCalendar, headers: { host } })).statusCode).toBe(403)
  expect((await api.app.inject({
    method: 'DELETE', url: missingCalendar, headers: { host, [projectWriteHeader]: '1' },
  })).statusCode).toBe(404)
})

it('模板定义或事实写入失败时回滚外层事务及修订', async () => {
  const api = fixture()
  const project = await api.project()
  const created = (await api.post(project.url + '/entities', {
    label: '原名', typeId: project.typeId,
    staticFields: [{ fieldId: project.summaryId, values: [{ kind: 'text', value: '原值' }] }],
  })).json<EntityDetail>()
  const url = project.url + '/entities/' + created.id
  api.app.db!.exec(`
    CREATE TEMP TRIGGER inject_calendar_failure BEFORE INSERT ON calendars
    BEGIN SELECT RAISE(ABORT, 'fixture'); END;
    CREATE TEMP TRIGGER inject_fact_failure BEFORE INSERT ON facts
    BEGIN SELECT RAISE(ABORT, 'fixture'); END;
  `)
  expect((await api.post('/api/projects', { name: '事务撤销', timeUnit: '秒', templateId: 'blank' })).statusCode).toBe(500)
  expect((await api.get('/api/projects')).json<Project[]>()).toHaveLength(1)
  expect((await api.patch(url, { label: '不可留存', staticFields: [{
    fieldId: project.summaryId, expectedFactIds: [created.staticFacts[0]!.id], values: [{ kind: 'text', value: '新值' }],
  }] })).statusCode).toBe(500)
  expect((await api.get(url)).json()).toEqual(created)
  expect(api.app.db?.prepare('SELECT count(*) AS size FROM revisions').get()?.size).toBe(1)
})

it('关闭并重开临时库后可恢复归档实体，并保留引用和静态事实', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniloom-projects-'))
  const path = join(directory, 'test.sqlite')
  const first = fixture(path)
  let reopened: ReturnType<typeof fixture> | undefined
  try {
    const project = await first.project()
    const record = (await first.post(project.url + '/entities', {
      label: '保留', typeId: project.typeId, staticFields: [{ fieldId: project.summaryId, values: [{ kind: 'unknown' }] }],
    })).json<EntityDetail>()
    const url = project.url + '/entities/' + record.id
    const field = (await first.post(project.url + '/fields', {
      owner: { kind: 'type', id: project.typeId }, key: '引用', valueKind: 'reference', cardinality: 'single', temporalMode: 'static',
    })).json<FieldDefinition>()
    const reference = (await first.post(project.url + '/entities', {
      label: '引用者', typeId: project.typeId, staticFields: [{ fieldId: field.id, values: [{ kind: 'reference', value: record.id }] }],
    })).json<EntityDetail>()
    const archived = (await first.patch(url + '/archive', { archived: true })).json<EntityDetail>()
    expect(archived.archivedAt).toEqual(expect.any(String))
    await first.app.close()
    activeApps.delete(first.app)
    reopened = fixture(path)
    expect((await reopened.get(url)).json()).toEqual(archived)
    expect((await reopened.get(project.url)).json<ProjectOverview>().entities.find(entity => entity.id === record.id)?.archivedAt)
      .toBe(archived.archivedAt)
    expect((await reopened.get(project.url + '/entities/' + reference.id)).json()).toEqual(reference)
    expect((await reopened.patch(url + '/archive', { archived: false })).json()).toEqual(record)
  } finally {
    await first.app.close()
    await reopened?.app.close()
    if (reopened) activeApps.delete(reopened.app)
    activeApps.delete(first.app)
    unlinkSync(path)
    rmdirSync(directory)
  }
})

it('世界观归档后拒绝所有项目写入，隔离其他项目，恢复后重新可写', async () => {
  const api = fixture()
  const project = await api.project('主世界')
  const other = await api.project('平行项目')
  const entity = (await api.post(project.url + '/entities', { label: '观测站', typeId: project.typeId })).json<EntityDetail>()

  expect((await api.patch(project.url + '/archive', { archived: 'yes' })).statusCode).toBe(400)
  expect((await api.patch('/api/projects/00000000-0000-4000-8000-000000000000/archive', { archived: true })).statusCode).toBe(404)

  const archivedReply = await api.patch(project.url + '/archive', { archived: true })
  expect(archivedReply.statusCode, archivedReply.body).toBe(200)
  const archived = archivedReply.json<Project>()
  expect(archived.archivedAt).toEqual(expect.any(String))
  expect((await api.patch(project.url + '/archive', { archived: true })).json<Project>().archivedAt).toBe(archived.archivedAt)

  expect((await api.get('/api/projects')).json<Project[]>().find(item => item.id === project.id)?.archivedAt).toBe(archived.archivedAt)
  expect((await api.get(project.url)).json<ProjectOverview>().project.archivedAt).toBe(archived.archivedAt)
  expect((await api.get(project.url + '/entities/' + entity.id)).statusCode).toBe(200)

  const blocked = [
    api.patch(project.url, { name: '改名' }),
    api.post(project.url + '/types', { name: '新类别' }),
    api.post(project.url + '/components', { name: '新组件' }),
    api.post(project.url + '/fields', {
      owner: { kind: 'type', id: project.typeId }, key: '新字段', valueKind: 'text', cardinality: 'single', temporalMode: 'static',
    }),
    api.post(project.url + '/entities', { label: '新实体', typeId: project.typeId }),
    api.post(project.url + '/entries', { typeName: '角色', label: '新条目' }),
    api.patch(project.url + '/entities/' + entity.id, { label: '改实体名' }),
    api.patch(project.url + '/entries/' + entity.id, { label: '改条目名' }),
    api.patch(project.url + '/entities/' + entity.id + '/archive', { archived: true }),
  ]
  for (const response of await Promise.all(blocked)) {
    expect(response.statusCode, response.body).toBe(409)
    expect(response.json()).toEqual({ code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改' })
  }

  expect((await api.patch(other.url, { summary: '其他项目不受影响' })).statusCode).toBe(200)
  expect((await api.post(other.url + '/entities', { label: '其他实体', typeId: other.typeId })).statusCode).toBe(201)

  const restoredReply = await api.patch(project.url + '/archive', { archived: false })
  expect(restoredReply.statusCode, restoredReply.body).toBe(200)
  expect(restoredReply.json<Project>().archivedAt).toBeNull()
  expect((await api.patch(project.url + '/archive', { archived: false })).json<Project>().archivedAt).toBeNull()

  expect((await api.patch(project.url, { name: '恢复后改名' })).statusCode).toBe(200)
  expect((await api.post(project.url + '/types', { name: '恢复后类别' })).statusCode).toBe(201)
  expect((await api.post(project.url + '/fields', {
    owner: { kind: 'type', id: project.typeId }, key: '恢复后字段', valueKind: 'text', cardinality: 'single', temporalMode: 'static',
  })).statusCode).toBe(201)
  expect((await api.post(project.url + '/entries', { typeName: '角色', label: '恢复后条目' })).statusCode).toBe(201)
  expect((await api.patch(project.url + '/entities/' + entity.id, { label: '恢复后改名' })).statusCode).toBe(200)
  expect((await api.patch(project.url + '/entities/' + entity.id + '/archive', { archived: true })).statusCode).toBe(200)
})
