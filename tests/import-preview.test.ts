import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { legacyColumns, backend, type Bundle, type Imported } from './backend-fixture.js'
import { createApp } from '../src/server/app.js'
import { limits } from '../src/server/recovery/project-file.js'
import { databaseGenerationHeader as generation } from '../src/shared/backups.js'
import { projectWriteHeader } from '../src/shared/projects.js'

const preview = '/projects/import/preview'

it('只读目标库可演练旧版迁移，预览只给摘要，正式导入重新验证正文引用', async () => {
  const api = await backend()
  const project = await api.project()
  await project.doc('保密正文 [[资料:' + project.a.id + ']]')
  const file = await api.read<Bundle>(project.root + '/export')
  const old = structuredClone(file)
  legacyColumns(old)
  old.version = 6
  old.schemaVersion = 8
  delete old.data.attachments
  const changes = () => api.db.prepare('SELECT total_changes() AS n').get()!.n
  const before = changes()
  api.db.exec('PRAGMA query_only=ON')
  const counts = Object.fromEntries(Object.entries(file.data)
    .filter(([table]) => table !== 'diagnostic_origins').map(([table, rows]) => [table, rows.length]))
  for (const source of [old, file]) {
    const summary = await api.write(preview, Buffer.from(JSON.stringify(source)), 200)
    expect(summary).toEqual({
      name: project.row.name, version: source.version, schemaVersion: 10, sourceSchemaVersion: source.schemaVersion, counts,
    })
  }
  api.db.exec('PRAGMA query_only=OFF')
  const damaged = structuredClone(old)
  damaged.data.documents![0]!.body = '[[资料:' + randomUUID() + ']]'
  for (const path of [preview, '/projects/import']) {
    expect(await api.write(path, damaged, 422)).toMatchObject({ code: 'INVALID_PROJECT_IMPORT' })
  }
  expect(await api.write(preview, Buffer.from('{"data":'), 422)).toMatchObject({ code: 'INVALID_PROJECT_IMPORT' })
  const over = Buffer.from('{"data":{"worlds":[' + '{},'.repeat(limits.maxRows) + '{}]}}')
  expect(await api.write(preview, over, 413)).toMatchObject({ code: 'PROJECT_TRANSFER_LIMIT' })
  expect(changes()).toBe(before)
  const imported = await api.write<Imported>('/projects/import', old)
  expect(imported).toEqual({
    projectId: expect.any(String), mainBranchId: expect.any(String), name: project.row.name, schemaVersion: 10, counts,
  })
  expect(imported.projectId).not.toBe(project.row.id)
})

it('独立空间的二进制演练沿用认证、同源、写头、代次及字节限制，不新增项目', async () => {
  const api = await backend()
  const project = await api.project()
  const payload = (await api.call(project.root + '/export')).rawPayload
  const host = 'studio.invalid'
  const origin = 'https://' + host
  const code = randomBytes(32).toString('hex')
  const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-preview-'))
  const app = createApp({ publicTest: {
    mode: 'custom', publicOrigin: origin, spacesDir, sessionSecret: randomBytes(32).toString('hex'), invites: [{ code }],
  } })
  try {
    const base = { host, origin, 'sec-fetch-site': 'same-origin', [projectWriteHeader]: '1' }
    const login = await app.inject({ method: 'POST', url: '/api/session/login', headers: base, payload: { code } })
    expect(login.statusCode).toBe(200)
    const cookie = String(login.headers['set-cookie']).split(';')[0]!
    const gen = String(login.headers[generation])
    expect(readdirSync(spacesDir)).toEqual([])
    const headers = { ...base, cookie, 'content-type': 'application/octet-stream' }
    const send = (extra: Record<string, string>) => app.inject({
      method: 'POST', url: '/api' + preview, payload, headers: { ...headers, ...extra },
    })
    expect((await send({ cookie: '' })).statusCode).toBe(401)
    expect((await send({ origin: 'https://other.invalid' })).statusCode).toBe(403)
    expect((await send({ [projectWriteHeader]: '' })).statusCode).toBe(403)
    const invalidGenerations: Record<string, string>[] = [{}, { [generation]: randomUUID() }]
    for (const extra of invalidGenerations) {
      const denied = await send(extra)
      expect(denied.statusCode).toBe(409)
      expect(denied.json().code).toBe('RESTORED')
    }
    expect((await send({ [generation]: gen, 'content-length': String(limits.maxBytes + 1) })).statusCode).toBe(413)
    expect(readdirSync(spacesDir)).toEqual([])
    const ok = await send({ [generation]: gen })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ name: project.row.name, version: 8, counts: { documents: 0 } })
    expect(readdirSync(spacesDir)).toEqual([])
    const projects = await app.inject({ url: '/api/projects', headers: { host, cookie } })
    expect(projects.headers[generation]).toBe(gen)
    expect(projects.json()).toEqual([])
  } finally {
    await app.close()
    rmSync(spacesDir, { recursive: true, force: true })
  }
})
