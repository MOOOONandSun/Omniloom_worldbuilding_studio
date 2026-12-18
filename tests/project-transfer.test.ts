import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { backend, type Bundle, type Imported } from './backend-fixture.js'
import { limits } from '../src/server/recovery/project-file.js'
import { transaction } from '../src/server/storage/migrations.js'
import { createApp } from '../src/server/app.js'
import { parseDynamicReferences, type Checks } from '../src/shared/history.js'
import { databaseGenerationHeader } from '../src/shared/backups.js'

interface Preview {
  bytes: number
  rows: number
  diagnosticRows: number
  limits: typeof limits
  canReimport: boolean
}

it('保留已解绑且从未录值的组件属性引用，拒绝缺失、跨项目和错误主类型的标记', async () => {
  const api = await backend()
  const p = await api.project()
  const other = await api.project()
  const component = await api.write<{id:string}>(p.root + '/components', { name: '别名' })
  const field = await api.write<{id:string}>(p.root + '/fields', {
    key: '称呼', owner: { kind: 'component', id: component.id }, valueKind: 'text', temporalMode: 'static', cardinality: 'single',
  })
  await api.write(p.root + '/entities/' + p.a.id, { attachComponentIds: [component.id] }, 200, 'PATCH')
  const original = '称呼 [[资料:' + p.a.id + '/' + field.id + '@-7]]'
  const doc = await p.doc(original)
  await api.write(p.root + '/entities/' + p.a.id, { detachComponentIds: [component.id] }, 200, 'PATCH')
  const portable = await api.read<Bundle>(p.root + '/export')
  const clone = await api.write<Imported>('/projects/import', portable)
  const copy = await api.read<Bundle>('/projects/' + clone.projectId + '/export')
  const marker = parseDynamicReferences(String(copy.data.documents![0]!.body))[0]!
  expect(marker.tick).toBe(-7)
  expect(marker.entityId).toBe(copy.data.entities!.find(row => row.label === p.a.label)?.id)
  expect(marker.fieldId).toBe(copy.data.field_definitions!.find(row => row.key === '称呼')?.id)
  expect(copy.data.facts).toEqual([])
  const wrong = await api.write<{id:string}>(p.root + '/types', { name: '地点' })
  const invalidField = await api.write<{id:string}>(p.root + '/fields', {
    key: '地形', owner: { kind: 'type', id: wrong.id }, valueKind: 'text', temporalMode: 'static', cardinality: 'single',
  })
  for (const bad of [randomUUID(), other.a.id, p.a.id + '/' + invalidField.id, p.a.id + '/' + other.field.id]) {
    const body = '保持原文 [[资料:' + bad + ']]'
    api.db.prepare('UPDATE documents SET body=? WHERE id=?').run(body, doc.id)
    for (const suffix of ['/export/preview', '/export']) {
      const result = await api.call(p.root + suffix)
      expect(result.statusCode).toBe(422)
      expect(result.json().code).toBe('INVALID_PROJECT_REFERENCE')
      expect(result.headers['content-disposition']).toBeUndefined()
    }
    expect(api.db.prepare('SELECT body FROM documents WHERE id=?').get(doc.id)?.body).toBe(body)
  }
})

it('多次复制保留检查例外，业务计数稳定，无例外时省略事实别名', async () => {
  const api = await backend()
  const p = await api.project()
  const first = await p.add('甲', null)
  await p.add('乙', first.revision)
  const initial = await api.read<Bundle>(p.root + '/export')
  const noNote = await api.write<Imported>('/projects/import', initial)
  expect((await api.read<Bundle>('/projects/' + noNote.projectId + '/export')).data.diagnostic_origins).toEqual([])
  const issue = (await api.read<Checks>(p.root + '/checks?tick=10')).issues[0]!
  await api.write(p.root + '/checks/' + issue.id + '?tick=10', { note: '作者有意保留' }, 200, 'PATCH')
  let root = p.root
  const original = await api.read<Preview>(root + '/export/preview')
  for (let round = 0; round < 2; round++) {
    const clone = await api.write<Imported>('/projects/import', await api.read<Bundle>(root + '/export'))
    root = '/projects/' + clone.projectId
    const preview = await api.read<Preview>(root + '/export/preview')
    expect(preview.rows).toBe(original.rows)
    expect(preview.diagnosticRows).toBe(2)
    expect(Object.values(clone.counts).reduce((sum, count) => sum + count, 0)).toBe(preview.rows)
    expect((await api.read<Checks>(root + '/checks?tick=10')).issues[0]?.exception?.note).toBe('作者有意保留')
  }
})

it('旧代次上传先消费请求流再拒绝，原项目列表保持为空', async () => {
  const app = createApp({ databasePath: ':memory:' })
  try {
    const headers = { host: '127.0.0.1:4310', 'content-type': 'application/json', 'x-omniloom-write': '1',
      [databaseGenerationHeader]: 'old:0', connection: 'close' }
    const response = await app.inject({ method: 'POST', url: '/api/projects/import', headers, payload: Buffer.alloc(1024 * 1024, 32) })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('RESTORED')
    expect(app.db?.prepare('SELECT count(*) AS n FROM worlds').get()?.n).toBe(0)
  } finally { await app.close() }
})

it('按下载字节预检并导入超过 32 MiB 与 60000 行的同一份 UTF-8 文件', async () => {
  const api = await backend(true)
  const project = await api.project()
  const body = '界'.repeat(100_000)
  const document = api.db.prepare(`INSERT INTO documents (id, world_id, title, body, version, updated_at)
    VALUES (?, ?, ?, ?, 1, ?)`)
  transaction(api.db, () => {
    for (let index = 0; index < 112; index++) {
      document.run(randomUUID(), project.row.id, '笔记' + index, body, new Date().toISOString())
    }
    api.db.prepare(`
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<60001)
      INSERT INTO entities(id,world_id,type_id,label) SELECT 'item-'||i,?,?, '记录'||i FROM seq
    `).run(project.row.id, project.type.id)
  })
  const preview = await api.read<Preview>(project.root + '/export/preview')
  expect(preview.bytes).toBeGreaterThan(32 * 1024 ** 2)
  expect(preview.rows).toBeGreaterThan(60000)
  expect(preview).toMatchObject({ canReimport: true, limits })
  const download = await api.call(project.root + '/export')
  expect(download.statusCode).toBe(200)
  expect(download.rawPayload.byteLength).toBe(preview.bytes)
  expect(Number(download.headers['content-length'])).toBe(preview.bytes)
  const response = await api.call('/projects/import', download.rawPayload)
  expect(response.statusCode, response.body).toBe(201)
  const copy = response.json<Imported>()
  expect(copy.counts).toMatchObject({ documents: 112, entities: 60003 })
  expect(Object.values(copy.counts).reduce((sum, n) => sum + n, 0)).toBe(preview.rows)
  expect(api.db.prepare('SELECT count(*) AS n FROM documents WHERE world_id=? AND body=?').get(copy.projectId, body)?.n).toBe(112)
  await api.restart()
  expect(api.db.prepare('SELECT count(*) AS n FROM worlds').get()?.n).toBe(2)
  expect(api.db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined()
}, 60_000)

it('导出和导入共用行数上限，拒绝时无下载头或残留项目', async () => {
  const api = await backend()
  const project = await api.project()
  api.db.prepare(`
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO revisions(world_id, seq, recorded_at, reason) SELECT ?, i, 'now', '批量' FROM seq
  `).run(limits.maxRows, project.row.id)
  const preview = await api.read<Preview>(project.root + '/export/preview')
  expect(preview.canReimport).toBe(false)
  expect(preview.rows).toBeGreaterThan(limits.maxRows)
  const tooLarge = await api.call(project.root + '/export')
  expect(tooLarge.statusCode).toBe(413)
  expect(tooLarge.headers['content-disposition']).toBeUndefined()
  expect(tooLarge.json().message).toContain('整库备份')
  const payload = Buffer.from('{"data":{"worlds":[' + '{},'.repeat(limits.maxRows) + '{}]}}')
  const upload = await api.call('/projects/import', payload)
  expect(upload.statusCode).toBe(413)
  expect(upload.json().code).toBe('PROJECT_TRANSFER_LIMIT')
  expect(api.db.prepare('SELECT count(*) AS n FROM worlds').get()?.n).toBe(1)
}, 30_000)

it('小文件兼容乱序头、缩进、转义、原始二进制上传，拒绝非法表、截断及坏编码', async () => {
  const api = await backend()
  const project = await api.project()
  const body = '手稿 \\ " } ] { , [ : \n' + '界'.repeat(48000)
  await project.doc(body)
  const file = await api.read<Bundle>(project.root + '/export')
  const { data, ...header } = file
  const bytes = Buffer.from(JSON.stringify({ data, ...header }, null, 2))
  const copy = await api.call('/projects/import', bytes)
  expect(copy.statusCode, copy.body).toBe(201)
  expect(api.db.prepare('SELECT body FROM documents WHERE world_id=?').get(copy.json().projectId)?.body).toBe(body)
  const invalid = structuredClone(file)
  invalid.data.foreign_table = []
  for (const bad of [invalid, bytes.subarray(0, -3), Buffer.concat([bytes, Buffer.from('x')]), Buffer.from([0xff])]) {
    const response = await api.call('/projects/import', bad)
    expect(response.statusCode, response.body).toBe(422)
    expect(response.json().code).toBe('INVALID_PROJECT_IMPORT')
  }
  expect(api.db.prepare('SELECT count(*) AS n FROM worlds').get()?.n).toBe(2)
  const app = createApp({ databasePath: ':memory:' })
  try {
    const headers = { host: '127.0.0.1:4310', 'content-type': 'application/octet-stream', 'x-omniloom-write': '1' }
    const request = { method: 'POST', url: '/api/projects/import', payload: bytes, headers } as const
    expect((await app.inject(request)).statusCode).toBe(201)
    expect((await app.inject({ ...request, url: '/api/projects' })).statusCode).toBe(415)
    expect((await app.inject({ ...request, headers: { ...headers, 'x-omniloom-write': '' } })).statusCode).toBe(403)
    expect((await app.inject({ ...request, headers: { ...headers, 'content-length': String(limits.maxBytes + 1) } })).statusCode).toBe(413)
    expect(app.db?.prepare('SELECT count(*) AS n FROM worlds').get()?.n).toBe(1)
  } finally {
    await app.close()
  }
})
