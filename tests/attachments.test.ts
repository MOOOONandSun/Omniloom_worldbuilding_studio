import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { legacyColumns, backend, type Bundle, type Imported } from './backend-fixture.js'

const encoded = (text: string) => Buffer.from(text).toString('base64')
const txt = { filename: '笔记.txt', mime: 'text/plain', contentBase64: encoded('中文资料\n第二行') }
const png = { filename: '封面.png', mime: 'image/png',
  contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=' }
type Item = { id: string; ownerId: string | null; version: number; bytes: number; sha256: string; archivedAt: string | null }

it('头像接受完整的小图，拒绝仅文件头、损坏的 PNG 校验码及截断的容器', async () => {
  const api = await backend()
  const p = await api.project()
  const base = p.root + '/v05/attachments'
  const jpeg = { mime: 'image/jpeg', filename: '照片.jpg', contentBase64: '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==' }
  const webp = { mime: 'image/webp', filename: '头像.webp', contentBase64: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA' }
  for (const image of [png, jpeg, webp]) {
    const avatar = { ...image, role: 'avatar', ownerType: 'entity', ownerId: p.a.id }
    const bytes = Buffer.from(image.contentBase64, 'base64')
    for (const length of [image === png ? 8 : image === jpeg ? 3 : 12, bytes.length - 1]) {
      expect((await api.call(base, { ...avatar, contentBase64: bytes.subarray(0, length).toString('base64') })).statusCode).toBe(422)
    }
    if (image === png) {
      bytes[52] = bytes[52]! ^ 1
      expect((await api.call(base, { ...avatar, contentBase64: bytes.toString('base64') })).statusCode).toBe(422)
    }
    const item = await api.write<Item>(base, avatar)
    await api.write(base + '/' + item.id + '/archive', { archived: true, expectedVersion: 1 }, 200, 'PATCH')
  }
})

it('限制归属、并发版本和唯一活动角色，回收站恢复冲突保留两份内容', async () => {
  const api = await backend()
  const p = await api.project()
  const other = await api.project()
  const base = p.root + '/v05/attachments'
  const avatar = { ...png, ownerType: 'entity', ownerId: p.a.id, role: 'avatar' }
  expect((await api.call(base, { ...avatar, ownerId: other.a.id })).statusCode).toBe(404)
  const first = await api.write<Item>(base, avatar)
  const path = base + '/' + first.id
  expect((await api.call(other.root + '/v05/attachments/' + first.id + '/content')).statusCode).toBe(404)
  expect((await api.call(base, avatar)).statusCode).toBe(409)
  const updated = await api.write<Item>(path, { expectedVersion: 1, filename: '头像.png', description: '原图' }, 200, 'PATCH')
  expect(updated.version).toBe(2)
  expect((await api.call(path, { expectedVersion: 1, description: '过期' }, 'PATCH')).statusCode).toBe(409)
  expect((await api.call(path, { expectedVersion: 2, filename: '改名.pdf' }, 'PATCH')).statusCode).toBe(422)
  const archive = (archived: boolean, expectedVersion: number) => api.call(path + '/archive', { archived, expectedVersion }, 'PATCH')
  expect((await archive(true, 2)).statusCode).toBe(200)
  expect((await api.call(path + '/content')).statusCode).toBe(409)
  const second = await api.write<Item>(base, avatar)
  expect((await archive(false, 3)).statusCode).toBe(409)
  const bin = await api.read<{items: Item[];total:number}>(base + '?ownerType=entity&ownerId=' + p.a.id + '&role=avatar&archived=true')
  expect(bin.total).toBe(1)
  expect(bin.items[0]?.id).toBe(first.id)
  expect(JSON.stringify(bin)).not.toContain(png.contentBase64)
  expect((await api.read<Item>(base + '/' + second.id)).archivedAt).toBeNull()
  await api.write(base + '/' + second.id + '/archive', { expectedVersion: 1, archived: true }, 200, 'PATCH')
  expect((await archive(false, 3)).statusCode).toBe(200)
  const image = await api.call(path + '/content?inline=true')
  expect(image.headers['content-disposition']).toMatch(/^inline/)
  expect(image.headers['x-content-type-options']).toBe('nosniff')
  expect(image.rawPayload.toString('base64')).toBe(png.contentBase64)
  expect(() => api.db.prepare('UPDATE attachments SET bytes=1 WHERE id=?').run(first.id)).toThrow()
  expect(() => api.db.prepare('DELETE FROM attachments WHERE id=?').run(first.id)).toThrow()
  await api.write(p.root + '/entities/' + p.a.id + '/archive', { archived: true }, 200, 'PATCH')
  expect((await archive(true, 4)).statusCode).toBe(409)
  api.db.prepare("UPDATE worlds SET archived_at='now' WHERE id=?").run(p.row.id)
  expect((await api.call(base, txt)).statusCode).toBe(409)
})

it('校验文件名、格式、角色、编码和大小，PDF 和文本强制下载', async () => {
  const api = await backend()
  const p = await api.project()
  const base = p.root + '/v05/attachments'
  const max = 10 * 1024 * 1024
  expect(await api.read(p.root + '/v05/capabilities')).toMatchObject({ maxBytes: max, schemaVersion: 10 })
  for (const invalid of [
    { ...txt, filename: '../文件.txt' }, { ...txt, filename: 'a\r\n.txt' }, { ...txt, filename: 'a.svg' },
    { ...txt, contentBase64: '/w==' }, { ...txt, contentBase64: 'YQ=' }, { ...txt, contentBase64: encoded('<svg/>') },
    { ...txt, contentBase64: encoded('<html>页面</html>') }, { ...txt, contentBase64: encoded('https://example.org') },
    { ...txt, role: 'cover' }, { ...png, contentBase64: txt.contentBase64 }, { ...png, role: 'avatar' },
    { ...txt, contentBase64: Buffer.alloc(max + 1, 65).toString('base64') },
  ]) expect([400, 422]).toContain((await api.call(base, invalid)).statusCode)
  expect(await api.read(base)).toMatchObject({ total: 0 })
  const file = await api.write<Item>(base, { ...txt, contentBase64: Buffer.alloc(max, 65).toString('base64') })
  expect(file.bytes).toBe(max)
  for (const source of [txt, { filename: '文档.pdf', mime: 'application/pdf', contentBase64: encoded('%PDF-1.7\n%%EOF') }]) {
    const item = await api.write<Item>(base, source)
    const bytes = await api.call(base + '/' + item.id + '/content?inline=true')
    expect(bytes.headers['content-disposition']).toMatch(/^attachment/)
    expect(bytes.rawPayload.toString('base64')).toBe(source.contentBase64)
    expect(item.sha256).toBe(createHash('sha256').update(bytes.rawPayload).digest('hex'))
  }
  expect(await api.read(base + '?offset=1&limit=1')).toMatchObject({ total: 3, items: [expect.anything()] })
}, 20000)

it('跨版本导入、重启和备份恢复核对四类归属及世界封面，拒绝篡改的内容与元数据', async () => {
  const api = await backend(true)
  const p = await api.project()
  const doc = await p.doc('测试')
  const event = await p.event(1)
  const novel = randomUUID()
  api.db.prepare("INSERT INTO novels VALUES (?,?,'作品','',1,NULL)").run(novel, p.row.id)
  const base = p.root + '/v05/attachments'
  for (const [ownerType, ownerId] of [['document', doc.id], ['event', event.id], ['entity', p.a.id]]) {
    await api.write(base, { ...txt, ownerType, ownerId })
  }
  const cover = await api.write<Item>(base, { ...png, role: 'cover' })
  expect((await api.call(base, { ...png, role: 'cover' })).statusCode).toBe(409)
  await api.write(base, { ...png, role: 'cover', ownerType: 'novel', ownerId: novel })
  const backup = await api.write<{id:string}>('/backups', {})
  const original = await api.read<Bundle>(p.root + '/export')
  expect(original).toMatchObject({ version: 8, schemaVersion: 10 })
  const copied = await api.write<Imported>('/projects/import', original)
  const clone = await api.read<Bundle>('/projects/' + copied.projectId + '/export')
  expect(clone.data.attachments).toHaveLength(5)
  for (const [column, table] of Object.entries({ entity_id: 'entities', novel_id: 'novels', document_id: 'documents', event_id: 'events' })) {
    const owner = clone.data.attachments!.find(row => row[column] !== null)![column]
    expect(clone.data[table]!.map(row => row.id)).toContain(owner)
    expect(original.data[table]!.map(row => row.id)).not.toContain(owner)
  }
  for (const corrupt of [{ filename: '../坏文件.txt' }, { sha256: '0'.repeat(64) }, { content_base64: 'YQ==' },
    { filename: String(original.data.attachments![0]!.filename) + '\0恶意后缀' }, { description: '说明\0丢失内容' }]) {
    const bad = structuredClone(original)
    Object.assign(bad.data.attachments![0]!, corrupt)
    expect((await api.call('/projects/import', bad)).statusCode).toBe(422)
  }
  expect((await api.read<unknown[]>('/projects')).length).toBe(2)
  const legacy = structuredClone(original)
  legacyColumns(legacy)
  legacy.version = 6
  legacy.schemaVersion = 8
  delete legacy.data.attachments
  expect((await api.write<Imported>('/projects/import', legacy)).counts.attachments).toBe(0)
  await api.restart()
  const location = '/backups/' + backup.id
  const preview = await api.read<{token:string}>(location + '/preview')
  await api.write(location + '/restore', { token: preview.token, confirm: '恢复整库' }, 200)
  expect((await api.read<unknown[]>('/projects')).length).toBe(1)
  expect((await api.call(base + '/' + cover.id + '/content')).rawPayload.toString('base64')).toBe(png.contentBase64)
  const path = api.db.location()!
  const folder = join(dirname(path), 'backups', createHash('sha256').update('样例.sqlite').digest('hex'), backup.id)
  const file = join(folder, 'snapshot.sqlite')
  const snapshot = new DatabaseSync(file)
  try {
    snapshot.prepare("UPDATE attachments SET filename='wrong.pdf' WHERE id=?").run(cover.id)
  } finally { snapshot.close() }
  const manifest = join(folder, 'manifest.json')
  const bytes = readFileSync(file)
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest,'utf8')), bytes: bytes.length,
    checksum: createHash('sha256').update(bytes).digest('hex') }))
  expect((await api.call(location + '/preview')).statusCode).toBe(422)
}, 20000)
