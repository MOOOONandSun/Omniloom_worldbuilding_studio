import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { backend, type Bundle, type Imported } from './backend-fixture.js'
import { limits } from '../src/server/recovery/project-file.js'
import { transaction } from '../src/server/storage/migrations.js'
import { createApp } from '../src/server/app.js'

interface Preview {
  bytes: number
  rows: number
  limits: typeof limits
  canReimport: boolean
}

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
