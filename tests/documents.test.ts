import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'
import { createProject, openStorage } from '../src/server/storage/index.js'
import { defaultMigrationsDir } from '../src/server/storage/migrations.js'
import { projectWriteHeader } from '../src/shared/projects.js'
import type { Project, EntryResult, EntityDetail } from '../src/shared/projects.js'
import type { DocumentDetail, DocumentSummary } from '../src/shared/documents.js'

const apps = new Set<ReturnType<typeof createApp>>()
const tempDirs: string[] = []
const host = new URL(apiOrigin).host

afterEach(async () => {
  for (const app of apps) await app.close()
  apps.clear()
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true })
})

function fixture(databasePath = ':memory:') {
  const app = createApp({ databasePath })
  apps.add(app)
  const get = (url: string) => app.inject({ url, headers: { host } })
  const write = (method: 'POST' | 'PATCH', url: string, payload: object) => app.inject({
    method, url, payload,
    headers: { host, origin: apiOrigin, [projectWriteHeader]: '1', 'content-type': 'application/json' },
  })
  async function project() {
    const response = await write('POST', '/api/projects', { name: '检索测试', timeUnit: '秒', templateId: 'blank' })
    expect(response.statusCode, response.body).toBe(201)
    const root = '/api/projects/' + response.json<Project>().id
    const added = await write('POST', root + '/entries', {
      typeName: '地点', label: '观测站', attributes: [{ key: '简介', value: '已确认观察记录' }],
    })
    expect(added.statusCode, added.body).toBe(201)
    return { root, documents: root + '/documents', entity: added.json<EntryResult>().detail }
  }
  return { app, get, write, project }
}

const note = { title: '港口记录', body: '海风\n    吹过 <script>潮汐</script>，留下 % 与 _。', tags: [' 观察 ', '海岸', '观察'], entityIds: [] }
const filter = (url: string, filters: Record<string, string>) => url + '?' + new URLSearchParams(filters)

it('从 001 升级并重开磁盘库，编辑、双字标题和正文搜索、精确标签与字面符号', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omniloom-documents-'))
  tempDirs.push(directory)
  const path = join(directory, 'test.sqlite')
  const legacy = join(directory, 'legacy')
  mkdirSync(legacy)
  copyFileSync(join(defaultMigrationsDir, '001_initial.sql'), join(legacy, '001_initial.sql'))
  const old = openStorage(path, legacy)
  const { worldId } = createProject(old, { name: '迁移前项目', timeUnit: '秒' })
  old.close()

  let api = fixture(path)
  const url = '/api/projects/' + worldId + '/documents'
  expect((await api.get(url)).json()).toEqual([])
  const newNote = { ...note, id: randomUUID() }
  const response = await api.write('POST', url, newNote)
  expect(response.statusCode, response.body).toBe(201)
  const saved = response.json<DocumentDetail>()
  expect(saved).toMatchObject({ title: note.title, body: note.body, tags: ['观察', '海岸'], version: 1 })
  expect((await api.write('POST', url, newNote)).json()).toEqual(saved)
  expect((await api.write('POST', url, { ...newNote, title: '另一个标题' })).statusCode).toBe(409)
  for (const filters of [{ q: '港口' }, { q: '潮汐' }, { tag: '海岸' }, { q: '%', tag: '观察' }, { q: '_' }]) {
    const results = (await api.get(filter(url, filters as Record<string, string>))).json<DocumentSummary[]>()
    expect(results.map(row => row.id)).toEqual([saved.id])
    expect(results[0]).not.toHaveProperty('body')
  }
  expect((await api.get(filter(url, { q: '潮汐', tag: '不存在' }))).json()).toEqual([])
  expect((await api.get(filter(url, { tag: '海' }))).json()).toEqual([])

  const detail = url + '/' + saved.id
  const update = await api.write('PATCH', detail, { ...note, title: '新标题', body: '星图\n\n', tags: [], expectedVersion: 1 })
  expect(update.statusCode, update.body).toBe(200)
  expect((await api.get(filter(url, { q: '潮汐' }))).json()).toEqual([])
  expect((await api.write('PATCH', detail, { ...note, expectedVersion: 1 })).statusCode).toBe(409)
  await api.app.close()
  apps.delete(api.app)
  api = fixture(path)
  expect((await api.get(detail)).json()).toEqual(update.json())
  expect((await api.get(detail)).json()).toMatchObject({ id: saved.id, body: '星图\n\n', tags: [], version: 2 })
})

it('项目隔离、实体改名仍可定位、文档写入不碰世界历史且失败时原子回滚', async () => {
  const api = fixture()
  const first = await api.project()
  const second = await api.project()
  const db = api.app.db!
  const history = () => ['facts', 'revisions', 'relations'].map(table => db.prepare('SELECT * FROM ' + table).all())
  const before = history()
  expect(before[0]!.length).toBeGreaterThan(0)
  const link = { ...note, entityIds: [first.entity.id] }
  const response = await api.write('POST', first.documents, link)
  expect(response.statusCode, response.body).toBe(201)
  const saved = response.json<DocumentDetail>()
  const detail = first.documents + '/' + saved.id
  const renamed = await api.write('PATCH', first.root + '/entities/' + first.entity.id, { label: '新观测站' })
  expect(renamed.statusCode, renamed.body).toBe(200)
  const linked = (await api.get(detail)).json<DocumentDetail>()
  expect(linked.entityIds).toEqual([first.entity.id])
  expect(renamed.json<EntityDetail>()).toMatchObject({ id: linked.entityIds[0], label: '新观测站' })
  expect((await api.get(second.documents)).json()).toEqual([])
  const otherDetail = second.documents + '/' + saved.id
  expect((await api.get(otherDetail)).statusCode).toBe(404)
  expect((await api.write('PATCH', otherDetail, { ...note, expectedVersion: 1 })).statusCode).toBe(404)
  expect((await api.write('POST', second.documents, link)).statusCode).toBe(422)
  expect((await api.get(second.documents)).json()).toEqual([])
  expect((await api.write('PATCH', detail, { ...link, title: '坏更新', tags: ['被回滚'],
    entityIds: [first.entity.id, second.entity.id], expectedVersion: 1 })).statusCode).toBe(422)
  expect((await api.get(detail)).json()).toEqual(saved)
  expect(() => db.prepare('INSERT INTO document_links VALUES (?, ?, ?, 2)')
    .run(db.prepare('SELECT world_id FROM documents WHERE id = ?').get(saved.id)!.world_id!, saved.id, second.entity.id))
    .toThrow(/FOREIGN KEY/)
  expect((await api.write('PATCH', detail, { ...note, title: '新记录', expectedVersion: 1 })).statusCode).toBe(200)
  expect((await api.get(detail)).json<DocumentDetail>().entityIds).toEqual([])
  expect(history()).toEqual(before)
})

it('继承工作台写保护，并校验项目、标题与输入', async () => {
  const api = fixture()
  const { documents } = await api.project()
  expect((await api.app.inject({ url: documents, method: 'POST', headers: { host }, payload: note })).statusCode).toBe(403)
  expect((await api.app.inject({ url: documents, method: 'POST', headers: {
    host, origin: 'https://example.com', [projectWriteHeader]: '1', 'content-type': 'application/json',
  }, payload: note })).statusCode).toBe(403)
  expect((await api.app.inject({ url: documents, method: 'POST', headers: {
    host, [projectWriteHeader]: '1', 'content-type': 'text/plain',
  }, payload: '文档' })).statusCode).toBe(415)
  expect((await api.write('POST', documents, { ...note, title: '   ' })).statusCode).toBe(400)
  expect((await api.write('POST', documents, { ...note, entityIds: ['invalid'] })).statusCode).toBe(400)
  expect((await api.get('/api/projects/' + randomUUID() + '/documents')).statusCode).toBe(404)
  expect((await api.get(documents)).json()).toEqual([])
})

it('搜索支持 ASCII 大小写不敏感，且保持中文子串搜索正常', async () => {
  const api = fixture()
  const { documents } = await api.project()
  const titleMatch = await api.write('POST', documents, {
    title: 'Arthur 的手记', body: '北境观星记录', tags: ['人物'], entityIds: [],
  })
  expect(titleMatch.statusCode, titleMatch.body).toBe(201)
  const bodyMatch = await api.write('POST', documents, {
    title: '星港密信', body: '致 ARTHUR：今夜潮汐微升', tags: ['信件'], entityIds: [],
  })
  expect(bodyMatch.statusCode, bodyMatch.body).toBe(201)
  const unrelated = await api.write('POST', documents, {
    title: '巡检备忘', body: '常规记录', tags: [], entityIds: [],
  })
  expect(unrelated.statusCode, unrelated.body).toBe(201)

  const expectedIds = [titleMatch.json<DocumentDetail>().id, bodyMatch.json<DocumentDetail>().id].sort()
  for (const q of ['arthur', 'ARTHUR', 'ArThUr']) {
    const response = await api.get(filter(documents, { q }))
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json<DocumentSummary[]>().map(row => row.id).sort()).toEqual(expectedIds)
  }

  expect((await api.get(filter(documents, { q: '观星' }))).json<DocumentSummary[]>().map(row => row.id))
    .toEqual([titleMatch.json<DocumentDetail>().id])
  expect((await api.get(filter(documents, { q: '星港' }))).json<DocumentSummary[]>().map(row => row.id))
    .toEqual([bodyMatch.json<DocumentDetail>().id])
  expect((await api.get(filter(documents, { q: '潮汐' }))).json<DocumentSummary[]>().map(row => row.id))
    .toEqual([bodyMatch.json<DocumentDetail>().id])
})

it('已归档世界观拒绝新建与更新文档，但保持列表与详情只读可用', async () => {
  const api = fixture()
  const { root, documents } = await api.project()
  const created = await api.write('POST', documents, note)
  expect(created.statusCode, created.body).toBe(201)
  const saved = created.json<DocumentDetail>()
  const detail = documents + '/' + saved.id

  const archived = await api.write('PATCH', root + '/archive', { archived: true })
  expect(archived.statusCode, archived.body).toBe(200)

  const createRejected = await api.write('POST', documents, { ...note, title: '归档后新建' })
  expect(createRejected.statusCode, createRejected.body).toBe(409)
  expect(createRejected.json()).toMatchObject({ code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改' })

  const updateRejected = await api.write('PATCH', detail, { ...note, title: '归档后修改', expectedVersion: 1 })
  expect(updateRejected.statusCode, updateRejected.body).toBe(409)
  expect(updateRejected.json()).toMatchObject({ code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改' })

  const listResponse = await api.get(documents)
  expect(listResponse.statusCode, listResponse.body).toBe(200)
  expect(listResponse.json<DocumentSummary[]>().map(row => row.id)).toEqual([saved.id])

  const searchResponse = await api.get(filter(documents, { q: '港口' }))
  expect(searchResponse.statusCode, searchResponse.body).toBe(200)
  expect(searchResponse.json<DocumentSummary[]>().map(row => row.id)).toEqual([saved.id])

  const detailResponse = await api.get(detail)
  expect(detailResponse.statusCode, detailResponse.body).toBe(200)
  expect(detailResponse.json()).toEqual(saved)

  const restored = await api.write('PATCH', root + '/archive', { archived: false })
  expect(restored.statusCode, restored.body).toBe(200)

  const updated = await api.write('PATCH', detail, { ...note, title: '恢复后修改', expectedVersion: 1 })
  expect(updated.statusCode, updated.body).toBe(200)
  expect(updated.json<DocumentDetail>()).toMatchObject({ id: saved.id, title: '恢复后修改', version: 2 })

  const createdAfterRestore = await api.write('POST', documents, { ...note, title: '恢复后新建' })
  expect(createdAfterRestore.statusCode, createdAfterRestore.body).toBe(201)
})

it('支持文档软删除与恢复、回收站查询、编辑拦截、世界删除保护与跨项目隔离', async () => {
  const api = fixture()
  const first = await api.project()
  const second = await api.project()

  const createdA = await api.write('POST', first.documents, note)
  expect(createdA.statusCode, createdA.body).toBe(201)
  const docA = createdA.json<DocumentDetail>()
  expect(docA.archivedAt).toBeNull()

  const createdB = await api.write('POST', first.documents, {
    title: '港口星图', body: '保留文档内容', tags: ['观察'], entityIds: [],
  })
  expect(createdB.statusCode, createdB.body).toBe(201)
  const docB = createdB.json<DocumentDetail>()

  const detailA = first.documents + '/' + docA.id
  const archiveA = detailA + '/archive'

  // 软删除 docA
  const deleted = await api.write('PATCH', archiveA, { archived: true })
  expect(deleted.statusCode, deleted.body).toBe(200)
  const deletedDoc = deleted.json<DocumentDetail>()
  expect(deletedDoc.archivedAt).toEqual(expect.any(String))
  expect(deletedDoc.version).toBe(docA.version)

  // 幂等：重复删除保持原 archivedAt
  const deletedAgain = await api.write('PATCH', archiveA, { archived: true })
  expect(deletedAgain.statusCode, deletedAgain.body).toBe(200)
  expect(deletedAgain.json<DocumentDetail>().archivedAt).toBe(deletedDoc.archivedAt)

  // 默认列表与搜索不出现已删除文档
  expect((await api.get(first.documents)).json<DocumentSummary[]>().map(row => row.id)).toEqual([docB.id])
  expect((await api.get(filter(first.documents, { q: '港口' }))).json<DocumentSummary[]>().map(row => row.id))
    .toEqual([docB.id])
  expect((await api.get(filter(first.documents, { includeDeleted: '0' }))).json<DocumentSummary[]>().map(row => row.id))
    .toEqual([docB.id])
  expect((await api.get(filter(first.documents, { includeDeleted: '2' }))).statusCode).toBe(400)

  // includeDeleted=1 可查到全部含已删除文档且带 archivedAt
  const withDeleted = (await api.get(filter(first.documents, { includeDeleted: '1' }))).json<DocumentSummary[]>()
  expect(withDeleted.map(row => row.id).sort()).toEqual([docA.id, docB.id].sort())
  expect(withDeleted.find(row => row.id === docA.id)?.archivedAt).toBe(deletedDoc.archivedAt)
  expect(withDeleted.find(row => row.id === docB.id)?.archivedAt).toBeNull()

  const searchWithDeleted = (await api.get(filter(first.documents, { q: '潮汐', includeDeleted: '1' })))
    .json<DocumentSummary[]>()
  expect(searchWithDeleted.map(row => row.id)).toEqual([docA.id])
  expect(searchWithDeleted[0]?.archivedAt).toBe(deletedDoc.archivedAt)

  // 已删除文档只读可读但禁止编辑（409 DOCUMENT_DELETED）
  const readDeleted = await api.get(detailA)
  expect(readDeleted.statusCode, readDeleted.body).toBe(200)
  expect(readDeleted.json()).toEqual(deletedDoc)

  const editDeleted = await api.write('PATCH', detailA, { ...note, title: '试图编辑已删文档', expectedVersion: 1 })
  expect(editDeleted.statusCode, editDeleted.body).toBe(409)
  expect(editDeleted.json()).toMatchObject({ code: 'DOCUMENT_DELETED', message: '该文档已删除，请先恢复后再修改' })

  // 跨项目隔离：其他项目无法删除/恢复本项目的文档
  const crossDelete = await api.write('PATCH', second.documents + '/' + docB.id + '/archive', { archived: true })
  expect(crossDelete.statusCode, crossDelete.body).toBe(404)
  expect(crossDelete.json()).toMatchObject({ code: 'DOCUMENT_NOT_FOUND' })
  expect((await api.get(first.documents + '/' + docB.id)).json<DocumentDetail>().archivedAt).toBeNull()

  // 已删除世界观禁止删除与恢复文档（409 PROJECT_ARCHIVED）
  expect((await api.write('PATCH', first.root + '/archive', { archived: true })).statusCode).toBe(200)
  const deleteInArchivedWorld = await api.write('PATCH', first.documents + '/' + docB.id + '/archive', { archived: true })
  expect(deleteInArchivedWorld.statusCode, deleteInArchivedWorld.body).toBe(409)
  expect(deleteInArchivedWorld.json()).toMatchObject({
    code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改',
  })
  const restoreInArchivedWorld = await api.write('PATCH', archiveA, { archived: false })
  expect(restoreInArchivedWorld.statusCode, restoreInArchivedWorld.body).toBe(409)
  expect(restoreInArchivedWorld.json()).toMatchObject({
    code: 'PROJECT_ARCHIVED', message: '世界观已删除，请先恢复后再修改',
  })

  // 恢复世界观后，恢复文档重新出现在默认列表且可编辑
  expect((await api.write('PATCH', first.root + '/archive', { archived: false })).statusCode).toBe(200)
  const restored = await api.write('PATCH', archiveA, { archived: false })
  expect(restored.statusCode, restored.body).toBe(200)
  expect(restored.json<DocumentDetail>().archivedAt).toBeNull()

  expect((await api.get(first.documents)).json<DocumentSummary[]>().map(row => row.id).sort())
    .toEqual([docA.id, docB.id].sort())
  const editedAfterRestore = await api.write('PATCH', detailA, { ...note, title: '恢复后已编辑', expectedVersion: 1 })
  expect(editedAfterRestore.statusCode, editedAfterRestore.body).toBe(200)
  expect(editedAfterRestore.json<DocumentDetail>()).toMatchObject({
    id: docA.id, title: '恢复后已编辑', version: 2, archivedAt: null,
  })
})
