// Backend-only HTTP rehearsal with a fresh temporary database. No browser or public tunnel.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const host = '127.0.0.1'
const port = await new Promise((done, reject) => {
  const probe = createServer().once('error', reject)
  probe.listen(0, host, () => {
    const { port } = probe.address()
    probe.close(error => error ? reject(error) : done(port))
  })
})
// local.ts resolves the allowed origin at module load.
process.env.OMNILOOM_PORT = String(port)
const { createApp } = await import('../dist/server/app.js')
const { openStorage, createProject } = await import('../dist/server/storage/index.js')
const { saveDocument } = await import('../dist/server/documents/store.js')
const { transaction } = await import('../dist/server/storage/migrations.js')
const base = 'http://' + host + ':' + port + '/api'
const temp = resolve(tmpdir())
const dir = mkdtempSync(join(temp, 'omniloom-v05-http-'))
assert.match(relative(temp, resolve(dir)), /^omniloom-v05-http-[a-zA-Z0-9]+$/)
const databasePath = join(dir, '迁移演练.sqlite')
const file = join(dir, '世界观.json')
let app
let generation

async function start() {
  app = createApp({ databasePath })
  await app.listen({ host, port })
  const response = await send('/projects')
  generation = response.headers.get('x-omniloom-generation')
  assert.ok(generation)
  return response.json()
}

async function send(path, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
  const raw = typeof body?.pipe === 'function'
  const headers = { connection: 'close' }
  if (method !== 'GET') {
    headers['x-omniloom-generation'] = generation
    headers['x-omniloom-write'] = '1'
    headers['content-type'] = raw ? 'application/octet-stream' : 'application/json'
  }
  const response = await fetch(base + path, {
    method, headers, redirect: 'error', signal: AbortSignal.timeout(120_000),
    ...(raw ? { body, duplex: 'half' } : { body: JSON.stringify(body) }),
  }).catch(error => { throw Error(method + ' ' + path + ' failed', { cause: error }) })
  if (response.status !== status) {
    throw Error(method + ' ' + path + ' returned ' + response.status + ' ' + (await response.text()).slice(0, 250))
  }
  return response
}

async function json(path, body, status = body === undefined ? 200 : 201, method) {
  return (await send(path, body, status, method)).json()
}

function seedV8() {
  const db = openStorage(databasePath, undefined, 8)
  const hash = createHash('sha256')
  try {
    return transaction(db, () => {
      const { worldId } = createProject(db, { name: '隔离验收样例' })
      for (let i = 0; i < 112; i++) {
        const title = '卷' + String(i).padStart(3, '0')
        const body = (title + '："潮汐" 🌊\n').padEnd(100_000, '岛')
        hash.update(body)
        saveDocument(db, worldId, { title, body, tags: ['验收'], entityIds: [] }, {})
      }
      return { worldId, digest: hash.digest('hex') }
    })
  } finally { db.close() }
}

function checkDocuments(id, digest) {
  const hash = createHash('sha256')
  const rows = app.db.prepare('SELECT body FROM documents WHERE world_id=? ORDER BY title')
  let count = 0
  for (const row of rows.iterate(id)) {
    hash.update(row.body)
    count++
  }
  assert.equal(count, 112)
  assert.equal(hash.digest('hex'), digest)
}

try {
  const { worldId, digest } = seedV8()
  const projects = await start()
  assert.equal(projects.length, 1)
  assert.equal(projects[0].id, worldId)
  assert.equal(app.db.prepare('SELECT max(version) AS n FROM schema_migrations').get().n, 10)
  checkDocuments(worldId, digest)
  const p = '/projects/' + worldId
  const assets = p + '/v05/attachments'
  const caps = await json(p + '/v05/capabilities')
  assert.equal(caps.maxBytes, 10 * 1024 * 1024)
  const type = await json(p + '/types', { name: '人物' })
  const entity = await json(p + '/entities', { typeId: type.id, label: '样例甲' })
  const document = app.db.prepare('SELECT id FROM documents WHERE world_id=? AND title=?').get(worldId, '卷000')
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAA' +
    'C0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const cover = { role: 'cover', filename: '封面.png', mime: 'image/png', contentBase64: pixel }
  const original = await json(assets, cover)
  assert.equal((await json(assets, cover, 409)).code, 'ATTACHMENT_SLOT_TAKEN')
  await json(assets, { ...cover, role: 'avatar', filename: '头像.png', ownerType: 'entity', ownerId: entity.id })
  const text = Buffer.alloc(caps.maxBytes, 65)
  const item = await json(assets, {
    filename: '资料.txt', mime: 'text/plain', contentBase64: text.toString('base64'),
    ownerType: 'document', ownerId: document.id,
  })
  assert.equal(item.bytes, caps.maxBytes)
  const saved = await json(assets + '/' + item.id, { expectedVersion: 1, description: '第一卷' }, 200, 'PATCH')
  assert.equal(saved.version, 2)
  const oldVersion = await json(assets + '/' + item.id + '/archive', { archived: true, expectedVersion: 1 }, 409, 'PATCH')
  assert.equal(oldVersion.code, 'ATTACHMENT_CHANGED')
  const bin = await json(assets, { filename: '草稿.txt', mime: 'text/plain', contentBase64: 'YWJj' })
  await json(assets + '/' + bin.id + '/archive', { archived: true, expectedVersion: 1 }, 200, 'PATCH')

  async function checkFiles(root) {
    const directory = root + '/v05/attachments'
    const list = await json(directory)
    assert.equal(list.total, 3)
    assert.ok(list.items.every(row => !('contentBase64' in row) && !('content_base64' in row)))
    const archived = await json(directory + '?archived=true')
    assert.equal(archived.total, 1)
    assert.equal(archived.items[0].filename, '草稿.txt')
    assert.equal((await json(directory + '/' + archived.items[0].id + '/content', undefined, 409)).code, 'ATTACHMENT_ARCHIVED')
    if (root !== p) {
      assert.equal((await json(directory + '/' + original.id, undefined, 404)).code, 'ATTACHMENT_NOT_FOUND')
    }
    const id = root.slice('/projects/'.length)
    const who = app.db.prepare('SELECT id FROM entities WHERE world_id=? AND label=?').get(id, '样例甲')
    const doc = app.db.prepare('SELECT id FROM documents WHERE world_id=? AND title=?').get(id, '卷000')
    for (const row of list.items) {
      const image = row.role !== 'attachment'
      assert.equal(row.ownerId, row.role === 'avatar' ? who.id : row.role === 'cover' ? null : doc.id)
      if (!image) assert.equal(row.description, '第一卷')
      const response = await send(directory + '/' + row.id + '/content?inline=true')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.match(response.headers.get('content-disposition'), image ? /^inline;/ : /^attachment;/)
      const data = Buffer.from(await response.arrayBuffer())
      assert.equal(data.length, row.bytes)
      assert.equal(createHash('sha256').update(data).digest('hex'), row.sha256)
      assert.ok(data.equals(image ? Buffer.from(pixel, 'base64') : text))
    }
  }
  await checkFiles(p)

  const preview = await json(p + '/export/preview')
  assert.equal(preview.schemaVersion, 10)
  assert.equal(preview.version, 8)
  assert.ok(preview.canReimport && preview.bytes > 32 * 1024 * 1024)
  const startTime = performance.now()
  const download = await send(p + '/export')
  assert.equal(Number(download.headers.get('content-length')), preview.bytes)
  await pipeline(download.body, createWriteStream(file, { flags: 'wx' }))
  assert.equal(statSync(file).size, preview.bytes)
  const downloaded = performance.now()
  const broken = createReadStream(file, { end: preview.bytes - 9 })
  assert.equal((await json('/projects/import', broken, 422)).code, 'INVALID_PROJECT_IMPORT')
  assert.equal((await json('/projects')).length, 1)

  const rehearsal = await json('/projects/import/preview', createReadStream(file), 200)
  assert.equal(rehearsal.counts.attachments, 4)
  assert.equal((await json('/projects')).length, 1)
  const importStart = performance.now()
  const copy = await json('/projects/import', createReadStream(file))
  const imported = performance.now()
  assert.deepEqual(copy.counts, rehearsal.counts)
  assert.notEqual(copy.projectId, worldId)
  assert.equal(copy.counts.attachments, 4)
  checkDocuments(copy.projectId, digest)
  await checkFiles('/projects/' + copy.projectId)
  const checkpoint = await json('/backups', {})
  assert.equal(checkpoint.schemaVersion, 10)
  const cli = fileURLToPath(new URL('./import-project.mjs', import.meta.url))
  await promisify(execFile)(process.execPath, [cli, file], { windowsHide: true, timeout: 120_000 })
  const after = await json('/projects')
  assert.equal(after.length, 3)
  const cliCopy = after.find(w => w.id !== worldId && w.id !== copy.projectId)
  checkDocuments(cliCopy.id, digest)
  await checkFiles('/projects/' + cliCopy.id)

  const route = '/backups/' + checkpoint.id
  const plan = await json(route + '/preview')
  const restore = await send(route + '/restore', { token: plan.token, confirm: '恢复整库' })
  const receipt = await restore.json()
  assert.equal(receipt.projects.length, 2)
  assert.equal(receipt.safety.projectCount, 3)
  assert.notEqual(restore.headers.get('x-omniloom-generation'), generation)
  assert.equal((await json('/projects/import', createReadStream(file, { end: 256 * 1024 - 1 }), 409)).code, 'RESTORED')
  await app.close()
  assert.equal((await start()).length, 2)
  for (const id of [worldId, copy.projectId]) {
    checkDocuments(id, digest)
    await checkFiles('/projects/' + id)
  }
  assert.deepEqual(app.db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(app.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  console.log('PASS V0.5 渐进迁移、附件、截断拒绝、导入与 CLI、备份恢复、旧请求保护、重启和正文校验', {
    bytes: preview.bytes, rows: preview.rows, exportMs: Math.round(downloaded - startTime),
    importMs: Math.round(imported - importStart), peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  })
} finally {
  await app?.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
