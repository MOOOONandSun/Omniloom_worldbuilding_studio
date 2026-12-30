// Compiled HTTP endpoints, synthetic data, loopback only. No invitation files or tunnel.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

const host = '127.0.0.1'
const port = await new Promise((ok, fail) => {
  const probe = createServer().once('error', fail)
  probe.listen(0, host, () => {
    const { port } = probe.address()
    probe.close(err => err ? fail(err) : ok(port))
  })
})
process.env.OMNILOOM_PORT = String(port)
const { createApp } = await import('../dist/server/app.js')
const origin = 'http://' + host + ':' + port
const folder = mkdtempSync(join(tmpdir(), 'loom-v11-http-'))
assert.match(relative(resolve(tmpdir()), resolve(folder)), /^loom-v11-http-[a-zA-Z0-9]+$/)
const generation = 'x-omniloom-generation'

function client() {
  let cookie, epoch
  return async (path, body, status = body === undefined ? 200 : 201,
    method = body === undefined ? 'GET' : 'POST', override = {}) => {
    const headers = { origin, connection: 'close', 'sec-fetch-site': 'same-origin' }
    if (cookie) headers.cookie = cookie
    if (method !== 'GET') {
      headers['x-omniloom-write'] = '1'
      if (body !== undefined) headers['content-type'] = 'application/json'
      if (epoch) headers[generation] = epoch
    }
    const res = await fetch(origin + '/api' + path, {
      method, headers: { ...headers, ...override }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    })
    const data = await res.json()
    assert.equal(res.status, status, method + ' ' + path + ' ' + res.status + ' ' + data.code)
    if (res.ok) {
      if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0]
      const current = res.headers.get(generation)
      assert.ok(current)
      if (epoch && !path.endsWith('/restore')) assert.equal(current, epoch)
      epoch = current
    }
    return data
  }
}

async function exercise(api, other) {
  assert.deepEqual(await api('/projects'), [])
  const world = await api('/projects', { name: '示例工作区' })
  const p = '/projects/' + world.id
  const patch = (path, body, status = 200) => api(path, body, status, 'PATCH')
  const del = (path, status = 200) => api(path, undefined, status, 'DELETE')
  const preview = (target = {}) => api('/projects/trash/preview', target, 200)
  const project = { projectId: world.id }
  await api('/projects/trash/preview', project, 409)
  const component = await api(p + '/components', { name: '自定义' })
  const definition = p + '/definitions/component/' + component.id
  await patch(definition, { name: '备用', expectedName: '自定义' })
  assert.equal((await del(definition)).deleted, true)
  const fork = await api(p + '/v03/branches', { name: '另一条路', parentId: world.mainBranchId, forkTick: 0 })
  const branch = p + '/v03/branches/' + fork.id
  await patch(branch + '/archive', { archived: true, expectedVersion: 1 })
  assert.equal((await api(p + '/v03/branches')).length, 1)
  await api(p + '/v03/maps', { name: '不可写', branchId: fork.id, width: 8, height: 8 }, 409)
  const e = await api(p + '/v04/experiments', { title: '实验', startTick: 0, stepTicks: 1 })
  const exp = p + '/v04/experiments/' + e.id
  await patch(exp, { title: '修订实验', expectedVersion: 1 })
  const run = await api(exp + '/runs', { mode: 'manual', steps: 1, events: [{ step: 1, title: '发布' }] })
  const r = exp + '/runs/' + run.id
  const plan = await api(r + '/review')
  const saved = await api(r + '/accept', { token: plan.token, expectedRevision: plan.latestRevision }, 200)
  assert.equal((await del(r, 409)).code, 'SIM_RUN_ACCEPTED')
  await patch(exp + '/archive', { expectedVersion: saved.experimentVersion, archived: true })
  await patch(p + '/events/' + saved.eventIds[0] + '/archive', { archived: true })

  const assets = p + '/v05/attachments'
  const asset = await api(assets, { filename: '说明.txt', mime: 'text/plain', contentBase64: 'YWJj' })
  const item = assets + '/' + asset.id
  await del(item + '?expectedVersion=1', 409)
  await patch(item + '/archive', { archived: true, expectedVersion: 1 })
  await api(item + '?expectedVersion=2', undefined, 403, 'DELETE', { 'x-omniloom-write': '0' })
  await api(item + '?expectedVersion=2', undefined, 409, 'DELETE', { [generation]: randomUUID() })
  await api(item + '?expectedVersion=2', undefined, 403, 'DELETE', { origin: 'https://other.invalid' })
  const exported = await api(p + '/export')
  assert.equal(exported.schemaVersion, 10)
  assert.equal(exported.version, 8)
  const check = await api('/projects/import/preview', exported, 200)
  const copy = await api('/projects/import', exported)
  assert.deepEqual(copy.counts, check.counts)
  const copyRoot = '/projects/' + copy.projectId
  const trash = await api(p + '/trash')
  assert.equal(trash.counts.experiment.blocked, 1)
  assert.equal(trash.counts.event.blocked, 1)
  assert.equal(trash.counts.branch.blocked, 1)
  const empty = { token: trash.token, confirm: '清空回收站' }
  await api(copyRoot + '/trash/empty', empty, 409)
  const result = await api(p + '/trash/empty', empty, 200)
  assert.deepEqual(result.purged, { attachment: 1 })
  assert.equal(result.skipped.length, 3)
  assert.equal((await api(copyRoot + '/trash')).attachmentBytes, 3)

  const backup = await api('/backups', {})
  const base = '/backups/' + backup.id
  await patch(p + '/archive', { archived: true })
  const { token, confirm } = await preview(project)
  const purge = { ...project, token, confirm }
  if (other) {
    await other(p + '/trash', undefined, 404)
    await other('/projects/trash/purge', purge, 404)
    await other(base + '/delete-preview', undefined, 404)
    const second = await other('/projects', { name: '空间二' })
    await other('/projects/' + second.id + '/archive', { archived: true }, 200, 'PATCH')
    const all = await preview()
    await other('/projects/trash/purge', { token: all.token, confirm: all.confirm }, 409)
  }
  assert.equal((await api('/projects/trash/purge', purge, 200)).purged[0].id, world.id)
  assert.deepEqual((await api('/projects')).map(w => w.id), [copy.projectId])
  const restore = await api(base + '/preview')
  await api(base + '/restore', { token: restore.token, confirm: '恢复整库' }, 200)
  assert.equal((await api('/projects')).length, 2)
  assert.equal((await api(r)).state, 'accepted')
  const deletion = await api(base + '/delete-preview')
  await api(base, { token: deletion.token, confirm: '删除备份' }, 200, 'DELETE')
  await api(base + '/delete-preview', undefined, 404)
  if (other) assert.equal((await other('/projects')).length, 1)
}

async function verify(spaces) {
  const invites = [randomUUID(), randomUUID()].map(code => ({ code }))
  const server = createApp(spaces ? { publicTest: {
    mode: 'custom', publicOrigin: 'https://studio.invalid', spacesDir: join(folder,'spaces'),
    invites, sessionSecret: randomUUID(),
  } } : { databasePath: join(folder, 'local.sqlite') })
  try {
    await server.listen({ host, port })
    const api = client(), other = client()
    if (spaces) {
      await api('/projects/trash/preview', {}, 401)
      await api('/session/login', invites[0], 200)
      await other('/session/login', invites[1], 200)
    }
    await exercise(api, spaces ? other : undefined)
  } finally {
    await server.close()
  }
}

try {
  await verify(false)
  await verify(true)
  console.log('PASS V1.1 HTTP · 本机与双独立空间、写入保护、历史保留、世界清理、导入与恢复、备份删除')
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
}
