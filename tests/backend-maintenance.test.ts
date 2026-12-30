import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import type { Checks, EffectBatch, EffectPreview, EventHistory, ReferenceLookup } from '../src/shared/history.js'
import type { DocumentDetail } from '../src/shared/documents.js'
import type { EntityState } from '../src/shared/time.js'
import { parseDynamicReferences } from '../src/shared/history.js'
import { currentSchemaVersion } from '../src/server/recovery/store.js'
import { legacyColumns, backend, ctx, known, text, unlimited } from './backend-fixture.js'
import type { Applied, Bundle, Imported } from './backend-fixture.js'

it('从实际导出文件复制同名独立世界；映射正文、纪元和因果，重启后可查新旧修订', async () => {
  const api = await backend(true)
  const p = await api.project()
  const initial = await p.add('观察员', null, 0, 50)
  const upgraded = await api.write<Applied>(p.time + '/facts', {
    operation: 'change', factId: initial.factIds[0], tick: 20, value: text('馆长'), ...ctx(initial.revision),
  })
  const doc = await p.doc('当前：[[资料:' + p.a.id + '/' + p.field.id + '@25]]')
  const cause = await p.event(40, '因'), effect = await p.event(30, '果')
  await api.write(p.root + '/timeline/causes', { causeId: cause.id, effectId: effect.id, note: '创作者设定' })
  const checks = await api.read<Checks>(p.root + '/checks?tick=25')
  await api.write(p.root + '/checks/' + checks.issues[0]!.id + '?tick=25', { note: '设定例外' }, 200, 'PATCH')
  api.db.prepare('UPDATE calendar_eras SET anchor_event_id=? WHERE world_id=?').run(cause.id, p.row.id)
  const exported = await api.read<Bundle>(p.root + '/export')
  const clone = await api.write<Imported>('/projects/import', exported)
  expect(clone.name).toBe(p.row.name)
  expect(clone.projectId).not.toBe(p.row.id)
  const root = '/projects/' + clone.projectId
  const copy = await api.read<Bundle>(root + '/export')
  const worldRows = copy.data.worlds!
  expect(worldRows[0]?.main_branch_id).toBe(clone.mainBranchId)
  expect(copy.data.entities!.map(row => row.id)).not.toContain(p.a.id)
  const docs = copy.data.documents!
  expect(docs[0]?.id).not.toBe(doc.id)
  const marker = parseDynamicReferences(String(docs[0]?.body))[0]!
  expect(marker).toMatchObject({ tick: 25, fixedTick: true })
  expect(marker.entityId).not.toBe(p.a.id)
  expect(marker.fieldId).not.toBe(p.field.id)
  expect(copy.data.calendar_eras![0]?.anchor_event_id).toBe(copy.data.events!.find(row => row.title === '因')?.id)
  expect(copy.data.event_causality![0]?.cause_id).not.toBe(cause.id)
  expect((await api.read<Checks>(root + '/checks?tick=25')).issues[0]?.exception?.note).toBe('设定例外')
  await api.restart()
  const state = (revision: number) => api.read<EntityState>(root + '/entities/' + marker.entityId + '/time?tick=25&revision=' + revision)
  expect((await state(initial.revision)).facts[0]?.value).toEqual(text('观察员'))
  expect((await state(upgraded.revision)).facts[0]?.value).toEqual(text('馆长'))
  const clonedDoc = await api.read<DocumentDetail>(root + '/documents/' + docs[0]?.id)
  expect(clonedDoc.entityIds).toEqual([marker.entityId])
  expect((await api.read<Bundle>(p.root + '/export')).projectId).toBe(p.row.id)
})


it('复制世界后批次日志使用新编号，等价的既有事件效果不能重复追加', async () => {
  const api = await backend()
  const p = await api.project()
  const event = await p.event(20, '复制后复查')
  const path = p.root + '/events/' + event.id + '/effects'
  const input = { batchId: randomUUID(), expectedVersion: 1, expectedRevision: null,
    actions: [{ action: 'addFact', entityId: p.a.id, fieldId: p.field.id, value: text('新称号') }] }
  const plan = await api.write<EffectPreview>(path + '/preview', input, 200)
  const applied = await api.write<EffectBatch>(path, { ...input, token: plan.token })
  const clone = await api.write<Imported>('/projects/import', await api.read<Bundle>(p.root + '/export'))
  const root = '/projects/' + clone.projectId
  const copy = await api.read<Bundle>(root + '/export')
  const cloned = root + '/events/' + copy.data.events![0]?.id + '/effects'
  const action = { action: 'addFact', entityId: copy.data.facts![0]?.entity_id, fieldId: copy.data.facts![0]?.field_id, value: text('新称号') }
  const replay = { batchId: randomUUID(), expectedVersion: 1, expectedRevision: applied.revision, actions: [action] }
  const repeated = await api.write<EffectPreview>(cloned + '/preview', replay, 200)
  const denied = await api.call(cloned, { ...replay, token: repeated.token })
  expect(denied.statusCode).toBe(409)
  expect(denied.json().code).toBe('EFFECT_ALREADY_APPLIED')
  expect((await api.read<Bundle>(root + '/export')).data.facts).toHaveLength(1)
  const different = { ...replay, actions: [{ ...action, value: text('另一称号') }] }
  const next = await api.write<EffectPreview>(cloned + '/preview', different, 200)
  await api.write(cloned, { ...different, token: next.token })
})

it('导入拒绝坏外键、跨世界和坏正文引用，旧 v3/v5 文件升版；不修改现有项目', async () => {
  const api = await backend()
  const p = await api.project()
  await p.add('旧时代', null)
  await p.doc('安全正文')
  const raw = await api.read<Bundle>(p.root + '/export')
  for (const harm of ['field', 'scope', 'marker']) {
    const file = structuredClone(raw)
    if (harm === 'field') file.data.facts![0]!.field_id = randomUUID()
    if (harm === 'scope') file.data.documents![0]!.world_id = randomUUID()
    if (harm === 'marker') file.data.documents![0]!.body = '[[资料:' + randomUUID() + ']]'
    const result = await api.call('/projects/import', file)
    expect(result.statusCode, result.body).toBe(422)
    expect(result.json().code).toBe('INVALID_PROJECT_IMPORT')
  }
  expect((await api.read<unknown[]>('/projects')).length).toBe(1)
  const legacy = structuredClone(raw)
  legacyColumns(legacy)
  legacy.version = 3
  legacy.schemaVersion = 5
  const v5Tables = new Set(['worlds','branches','entity_types','components','entities','entity_components',
    'field_definitions','revisions','facts','relation_types','relations','documents','document_tags','document_links',
    'events','event_participants','calendars','calendar_eras','event_uncertainty','event_causality','event_effect_batches',
    'event_effect_items','consistency_exceptions'])
  for (const tab of Object.keys(legacy.data)) if (!v5Tables.has(tab)) delete legacy.data[tab]
  const result = await api.write<Imported>('/projects/import', legacy)
  expect(result.schemaVersion).toBe(currentSchemaVersion)
  expect(result.counts.facts).toBe(1)
})

it('单批效果撤回追加修订，不覆盖后来改的其他字段，重复撤回不会重复写入', async () => {
  const api = await backend()
  const p = await api.project()
  const first = await p.add('学徒', null)
  const event = await p.event(20)
  const endpoint = p.root + '/events/' + event.id
  const payload = { batchId: randomUUID(), expectedVersion: 1, expectedRevision: first.revision,
    actions: [{ action: 'replaceFact', entityId: p.a.id, factId: first.factIds[0], value: text('馆长') }] }
  const preview = await api.write<EffectPreview>(endpoint + '/effects/preview', payload, 200)
  const applied = await api.write<EffectBatch>(endpoint + '/effects', { ...payload, token: preview.token })
  const edge = await api.write<Applied>(p.time + '/relations', { typeId: p.relation.id, targetId: p.b.id,
    from: unlimited, to: unlimited, ...ctx(applied.revision) })
  const url = endpoint + '/effects/' + applied.id + '/reversal'
  const plan = await api.read<{ token: string; blockers: unknown[]; latestRevision: number }>(url)
  expect(plan.blockers).toEqual([])
  const reverted = await api.write<{ revision: number }>(url, { token: plan.token, expectedRevision: edge.revision }, 200)
  const after = await api.read<EntityState>(p.time + '?tick=25')
  expect(after.facts[0]?.value).toEqual(text('学徒'))
  expect(after.relations[0]?.targetId).toBe(p.b.id)
  expect((await api.read<EntityState>(p.time + '?tick=25&revision=' + applied.revision)).facts[0]?.value).toEqual(text('馆长'))
  expect(await api.write(url, { token: plan.token, expectedRevision: edge.revision }, 200)).toEqual(reverted)
  expect((await api.read<EventHistory>(endpoint + '/history')).batches[0]?.reversedRevision).toBe(reverted.revision)
})

it('效果就地创建动态属性可只预览；后续修改同一条记录阻止误撤回', async () => {
  const api = await backend()
  const p = await api.project()
  const e = await p.event(20)
  const url = p.root + '/events/' + e.id + '/effects'
  const input = { batchId: randomUUID(), expectedVersion: 1, expectedRevision: null,
    actions: [{ action: 'quickAddFact', entityId: p.a.id, fieldKey: '所在席位', value: text('东侧') }] }
  const plan = await api.write<EffectPreview>(url + '/preview', input, 200)
  expect(plan.createdFields?.[0]?.key).toBe('所在席位')
  expect(api.db.prepare("SELECT id FROM field_definitions WHERE key='所在席位'").get()).toBeUndefined()
  const applied = await api.write<EffectBatch>(url, { ...input, token: plan.token })
  const changeId = applied.changes[0]!.afterId!
  const next = await api.write<Applied>(p.time + '/facts', { operation: 'correct', factId: changeId, ...ctx(applied.revision),
    value: text('西侧'), from: known(20), to: unlimited })
  const undo = url + '/' + applied.id + '/reversal'
  const reversal = await api.read<{ blockers: { code: string }[]; token: string }>(undo)
  expect(reversal.blockers).toMatchObject([{ code: 'LATER_EDIT' }])
  expect((await api.call(undo, { token: reversal.token, expectedRevision: next.revision })).json().code).toBe('EFFECT_REVERSAL_CONFLICT')
  expect((await api.read<EntityState>(p.time + '?tick=25')).facts[0]?.value).toEqual(text('西侧'))
})

it('名称可改、引用用原编号，旧属性键照常可查；安全删除拒绝历史或正文依赖', async () => {
  const api = await backend()
  const p = await api.project()
  const initial = await p.add('新角色', null)
  const prefix = p.root + '/definitions/'
  await api.write(prefix + 'type/' + p.type.id, { name: '演员', expectedName: '人物' }, 200, 'PATCH')
  const name = await api.write<{ key: string; displayName: string }>(prefix + 'field/' + p.field.id,
    { name: '职业', expectedName: '身份' }, 200, 'PATCH')
  expect(name).toMatchObject({ key: '身份', displayName: '职业' })
  const res = await api.read<ReferenceLookup>(p.root + '/reference?tick=20&entityId=' + p.a.id + '&fieldId=' + p.field.id)
  expect(res.fieldKey).toBe('职业')
  expect(res.facts[0]?.value).toEqual(text('新角色'))
  const fact = await api.write<Applied & { createdField: boolean }>(p.time + '/facts', {
    operation: 'quickAdd', fieldKey: '职业', value: text('游侠'), ...ctx(initial.revision), from: known(101), to: unlimited,
  })
  expect(fact.createdField).toBe(false)
  expect((await api.call(prefix + 'field/' + p.field.id, undefined, 'DELETE')).json().code).toBe('DEFINITION_IN_USE')
  expect((await api.call(prefix + 'type/' + p.type.id, undefined, 'DELETE')).statusCode).toBe(409)
  await api.write(prefix + 'relationType/' + p.relation.id, { name: '熟知' }, 200, 'PATCH')
  expect((await api.call(prefix + 'relationType/' + p.relation.id, undefined, 'DELETE')).statusCode).toBe(200)
  const docField = await api.write<{ id: string }>(p.root + '/fields', {
    key: '别名', owner: { kind: 'type', id: p.type.id }, valueKind: 'text', temporalMode: 'dynamic', cardinality: 'single',
  })
  await p.doc('[[资料:' + p.a.id + '/' + docField.id + ']]')
  expect((await api.call(prefix + 'field/' + docField.id, undefined, 'DELETE')).statusCode).toBe(409)
})
