// Compiled local API and real maintenance CLI. All databases belong to this run.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { json } from 'node:stream/consumers'
import { promisify } from 'node:util'

const host = '127.0.0.1'
const port = await new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject)
  probe.listen(0, host, () => {
    const { port } = probe.address()
    probe.close(error => error ? reject(error) : resolve(port))
  })
})
const origin = 'http://' + host + ':' + port
const generation = 'x-omniloom-generation'
const parent = realpathSync.native(tmpdir())
const folder = mkdtempSync(join(parent, 'loom-v12-maint-'))
const identity = lstatSync(folder, { bigint: true })
function checkFolder() {
  const current = lstatSync(folder, { bigint: true })
  assert.ok(current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino)
  assert.match(relative(parent, folder), /^loom-v12-maint-[a-zA-Z0-9]+$/)
  assert.equal(relative(folder, realpathSync.native(folder)), '')
}
checkFolder()
const target = join(folder, 'omniloom.sqlite')
const other = join(folder, 'other', 'omniloom.sqlite')
for (const key of Object.keys(process.env)) if (/^OMNILOOM_/i.test(key)) delete process.env[key]
Object.assign(process.env, { OMNILOOM_DB_PATH: target, OMNILOOM_PORT: String(port), TEMP: folder, TMP: folder, TMPDIR: folder })

async function cli(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'maintain-storage.mjs'), ...args], {
    env: { ...process.env, NODE_OPTIONS: '', OMNILOOM_DB_PATH: target }, windowsHide: true, timeout: 30_000,
  })
  return JSON.parse(stdout)
}
const refused = (...args) => assert.rejects(cli(...args), error => Number.isInteger(error.code) && error.code > 0)

async function serve(databasePath, exercise) {
  const { createApp } = await import('../dist/server/app.js')
  const app = createApp({ databasePath })
  async function api(path, body, status = body ? 201 : 200, method = body ? 'POST' : 'GET', epoch = api.epoch) {
    const address = app.server.address()
    assert.ok(address?.address === host && address.port === port)
    const headers = { origin, 'sec-fetch-site': 'same-origin' }
    if (body) Object.assign(headers, { [generation]: epoch, 'x-omniloom-write': '1', 'content-type': 'application/json' })
    // Direct socket to our own listener. No environment proxy, redirects or shared connection pool.
    const res = await new Promise((resolve, reject) => {
      request({ host, port, path: '/api' + path, method, headers, agent: false, signal: AbortSignal.timeout(15_000) },
        resolve).once('error', reject).end(JSON.stringify(body))
    })
    const data = await json(res)
    assert.equal(res.statusCode, status, method + ' ' + path + ' ' + res.statusCode + ' ' + data.code)
    if (status !== 404) {
      const current = res.headers[generation]
      assert.ok(current)
      if (api.epoch && !(status === 200 && path.endsWith('/restore'))) assert.equal(current, api.epoch)
      api.epoch = current
    }
    return data
  }
  try {
    await app.listen({ host, port })
    assert.equal(relative(databasePath, app.db.location()), '')
    assert.doesNotMatch(app.printRoutes({ commonPrefix: false }), /maintenance|vacuum|compact/i)
    return await exercise(api)
  } finally {
    await app.close()
  }
}

async function contents(api) {
  const worlds = await api('/projects')
  return Promise.all(worlds.sort((a, b) => a.id.localeCompare(b.id)).map(async world =>
    (await api('/projects/' + world.id + '/export')).data))
}

try {
  const { manual, expected, pages } = await serve(target, async api => {
    assert.deepEqual(await api('/projects'), [])
    await api('/storage/maintenance', {}, 404)
    await api('/storage/vacuum', {}, 404)
    const world = await api('/projects', { name: '试验场' })
    await api('/projects', { name: '同库另一个项目' })
    const root = '/projects/' + world.id
    const { detail } = await api(root + '/entries', { typeName: '地点', label: '渡口', attributes: [{ key: '方位', value: '北' }] })
    const note = { title: '航线', body: '临时内容'.repeat(24_000), tags: ['草稿'], entityIds: [detail.id] }
    const doc = await api(root + '/documents', note)
    await api(root + '/documents/' + doc.id, { ...note, body: '保留内容', expectedVersion: doc.version }, 200, 'PATCH')
    await api(root + '/v05/attachments', { filename: '航线.txt', mime: 'text/plain', contentBase64: 'YWJj' })
    const manual = await api('/backups', {})
    const pages = (await api('/storage/usage')).sqlite.freelistCount
    assert.ok(pages > 0)
    return { manual, expected: await contents(api), pages }
  })
  assert.equal(expected.length, 2)
  const base = '/backups/' + manual.id
  const beforeBytes = statSync(target).size
  const check = await cli('--check')
  assert.equal(check.beforeBytes, beforeBytes)
  assert.ok(typeof check.confirmation === 'string' && check.confirmation.length > 0)

  const stale = await serve(target, async api => {
    await refused('--check')
    await refused('--apply', check.confirmation)
    assert.deepEqual((await api('/backups')).entries, [manual])
    const { token } = await api(base + '/preview')
    await refused('--check')
    await refused('--apply', check.confirmation)
    return { epoch: api.epoch, body: { token, confirm: '恢复整库' } }
  })
  assert.equal(statSync(target).size, beforeBytes)

  // An unrelated database with the same filename stays online throughout maintenance.
  const result = await serve(other, async api => {
    assert.deepEqual(await api('/projects'), [])
    await api('/projects', { name: '隔离空间' })
    const data = await contents(api)
    assert.equal(data.length, 1)
    const bytes = readFileSync(other)
    const plan = await cli('--check')
    const result = await cli('--apply', plan.confirmation)
    assert.deepEqual(readFileSync(other), bytes)
    assert.deepEqual(await contents(api), data)
    assert.deepEqual((await api('/backups')).entries, [])
    return result
  })
  assert.equal(result.beforeBytes, beforeBytes)
  assert.equal(result.afterBytes, statSync(target).size)
  assert.ok(result.afterBytes > 0 && result.afterBytes < beforeBytes)

  await serve(target, async api => {
    assert.deepEqual(await contents(api), expected)
    assert.notEqual(api.epoch, stale.epoch)
    assert.ok((await api('/storage/usage')).sqlite.freelistCount < pages)
    const backups = await api('/backups')
    assert.equal(backups.unreadable, 0)
    assert.equal(backups.entries.length, 2)
    assert.deepEqual(backups.entries.find(b => b.id === manual.id), manual)
    assert.equal(backups.entries.find(b => b.id === result.backupId)?.kind, 'safety')
    assert.equal((await api('/projects', { name: '旧页' }, 409, 'POST', stale.epoch)).code, 'RESTORED')
    assert.equal((await api(base + '/restore', stale.body, 409, 'POST', stale.epoch)).code, 'RESTORED')
    assert.equal((await api(base + '/restore', stale.body, 409)).code, 'PREVIEW_CHANGED')
    assert.deepEqual(await api('/backups'), backups)
    assert.deepEqual(await contents(api), expected)

    await api('/projects', { name: '整理后新增' })
    assert.equal((await api('/projects')).length, expected.length + 1)
    const safety = '/backups/' + result.backupId
    const { token } = await api(safety + '/preview')
    await api(safety + '/restore', { token, confirm: '恢复整库' }, 200)
    assert.deepEqual(await contents(api), expected)
  })
  console.log('PASS V1.2 停服整理、空间隔离、旧页与旧预览拒绝、安全副本恢复', beforeBytes, '→', result.afterBytes, 'bytes')
} finally {
  checkFolder()
  rmSync(folder, { recursive: true, maxRetries: 3 })
}
