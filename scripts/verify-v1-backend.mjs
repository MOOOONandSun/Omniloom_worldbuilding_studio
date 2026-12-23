// Production entry point, a fresh local database, and one fictional writing session.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const host = '127.0.0.1'
const port = await new Promise((done, reject) => {
  const socket = createServer().once('error', reject)
  socket.listen(0, host, () => {
    const { port } = socket.address()
    socket.close(error => error ? reject(error) : done(port))
  })
})
const origin = 'http://' + host + ':' + port
const folder = mkdtempSync(join(tmpdir(), 'omniloom-v1-story-'))
assert.match(relative(resolve(tmpdir()), resolve(folder)), /^omniloom-v1-story-[a-zA-Z0-9]+$/)
const file = join(folder, '样例.json')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OMNILOOM_/i.test(key)))
env.OMNILOOM_DB_PATH = join(folder, '联调.sqlite')
env.OMNILOOM_PORT = String(port)
const generationHeader = 'x-omniloom-generation'
let active, generation

async function start() {
  const child = spawn(process.execPath, ['dist/server/main.js', '--no-open'], { env, windowsHide: true })
  active = { child, closed: new Promise(resolve => child.once('close', resolve)) }
  let log = ''
  child.on('error', err => { log += err.message })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data })
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    if (log.includes(origin + '/')) {
      const session = await request('/session')
      assert.deepEqual(await session.json(), { publicMode: false, authenticated: true })
      generation = session.headers.get(generationHeader)
      assert.ok(generation)
      return
    }
    await delay(80)
  }
  throw Error('本机入口未启动，请检查前后端构建产物。' + log.slice(-240))
}

async function stop() {
  if (!active) return
  const { child, closed } = active
  if (child.exitCode === null && child.signalCode === null) child.kill()
  await closed
  active = undefined
}

async function request(path, body, expected = 200, method = body === undefined ? 'GET' : 'POST') {
  const raw = Buffer.isBuffer(body)
  const headers = { origin, connection: 'close', 'sec-fetch-site': 'same-origin' }
  if (body !== undefined) {
    headers['content-type'] = raw ? 'application/octet-stream' : 'application/json'
    headers['x-omniloom-write'] = '1'
    headers[generationHeader] = generation
  }
  const response = await fetch(origin + '/api' + path, {
    method, headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
    body: raw ? body : JSON.stringify(body),
  })
  if (response.status !== expected) {
    throw Error(method + ' ' + path + ' HTTP ' + response.status + ' ' + (await response.text()).slice(0, 160))
  }
  return response
}

async function json(path, body, expected = body === undefined ? 200 : 201, method) {
  return (await request(path, body, expected, method)).json()
}

const known = tick => ({ kind: 'known', tick })
const text = value => ({ kind: 'text', value })
const context = expectedRevision => ({ source: '值班簿', canonStatus: 'canon', expectedRevision })
const time = (p, id) => p + '/entities/' + id + '/time'
const role = (p, id, tick, revision) => json(time(p, id) + '?tick=' + tick + (revision ? '&revision=' + revision : ''))
const checkFile = () => promisify(execFile)(process.execPath, ['scripts/import-project.mjs', '--check', file],
  { env, windowsHide: true, timeout: 30_000 })

try {
  await start()
  assert.deepEqual(await json('/projects'), [])
  const world = await json('/projects', { name: '潮汐站日志' })
  const p = '/projects/' + world.id
  const person = (await json(p + '/entries', { typeName: '角色', label: '阿岚', attributes: [] })).detail
  const city = (await json(p + '/entries', { typeName: '城市', label: '北湾', attributes: [] })).detail
  const state = time(p, person.id)
  const job = await json(state + '/facts', {
    operation: 'quickAdd', fieldKey: '职务', value: text('学徒'),
    from: known(0), to: { kind: 'unbounded' }, ...context(null),
  })
  const field = (await role(p, person.id, 1)).facts[0].fieldId
  const relation = await json(p + '/relation-types', { name: '驻守', inverseLabel: '驻守者', symmetric: false })
  const duty = await json(state + '/relations', {
    typeId: relation.id, targetId: city.id, from: known(0), to: { kind: 'unbounded' }, ...context(job.revision),
  })
  const event = await json(p + '/events', { title: '离港', startTick: 20, endTick: null, locationId: city.id,
    participantIds: [person.id], description: '随船出发', source: '航海日志', canonStatus: 'canon' })
  const actions = [
    { action: 'replaceFact', entityId: person.id, factId: job.factIds[0], value: text('领航员') },
    { action: 'endRelation', sourceId: person.id, relationId: duty.relationIds[0] },
  ]
  const input = { batchId: randomUUID(), expectedRevision: duty.revision, expectedVersion: event.version, actions }
  const path = p + '/events/' + event.id + '/effects'
  const plan = await json(path + '/preview', input, 200)
  assert.deepEqual((await role(p, person.id, 20)).facts[0].value, text('学徒'))
  const batch = await json(path, { ...input, token: plan.token })
  assert.deepEqual(await json(path, { ...input, token: plan.token }), batch)

  const note = { title: '日志', body: '离港时的职务 [[资料:' + person.id + '/' + field + '@20]]',
    tags: ['航程'], entityIds: [person.id, city.id] }
  const doc = await json(p + '/documents', note)
  const staleDraft = { ...note, body: '旧页未提交稿', expectedVersion: doc.version }
  const revised = { ...note, body: note.body + '\n起航。', expectedVersion: doc.version }
  await json(p + '/documents/' + doc.id, revised, 200, 'PATCH')
  assert.equal((await json(p + '/documents/' + doc.id, staleDraft, 409, 'PATCH')).code, 'DOCUMENT_CHANGED')
  const attachment = Buffer.from('第 20 刻开始领航。')
  await json(p + '/v05/attachments', { filename: '记录.txt', mime: 'text/plain', ownerType: 'document',
    ownerId: doc.id, contentBase64: attachment.toString('base64') })


  async function checkWorld(id) {
    const root = '/projects/' + id
    const { entities } = await json(root)
    const author = entities.find(item => item.label === person.label)
    const place = entities.find(item => item.label === city.label)
    if (id !== world.id) assert.notEqual(author.id, person.id)
    const before = await role(root, author.id, 19)
    const after = await role(root, author.id, 20)
    assert.deepEqual(before.facts[0].value, text('学徒'))
    assert.deepEqual(after.facts[0].value, text('领航员'))
    assert.deepEqual((await role(root, author.id, 20, duty.revision)).facts[0].value, text('学徒'))
    const incoming = (await role(root, place.id, 19)).relations[0]
    assert.equal(incoming.direction, 'incoming')
    assert.equal(incoming.otherEntityId, author.id)
    assert.deepEqual((await role(root, place.id, 20)).relations, [])
    const hits = await json(root + '/documents?q=' + encodeURIComponent('起航'))
    assert.equal(hits.length, 1)
    const saved = await json(root + '/documents/' + hits[0].id)
    assert.equal(saved.body, '离港时的职务 [[资料:' + author.id + '/' + after.facts[0].fieldId + '@20]]\n起航。')
    assert.deepEqual(saved.entityIds, [author.id, place.id])
    const assets = root + '/v05/attachments'
    const { items } = await json(assets + '?ownerType=document&ownerId=' + saved.id)
    assert.equal(items.length, 1)
    const content = await request(assets + '/' + items[0].id + '/content')
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), attachment)
  }

  await checkWorld(world.id)
  const download = await request(p + '/export')
  const bytes = Buffer.from(await download.arrayBuffer())
  assert.equal(bytes.length, Number(download.headers.get('content-length')))
  writeFileSync(file, bytes, { flag: 'wx' })
  const previewPath = '/projects/import/preview'
  const preview = await json(previewPath, bytes, 200)
  assert.equal(preview.name, world.name)
  assert.equal(preview.counts.attachments, 1)
  assert.ok(!('projectId' in preview))
  assert.match((await checkFile()).stdout, /演练通过，未导入/)
  assert.deepEqual(readFileSync(file), bytes)
  writeFileSync(file, bytes.subarray(0, 100))
  await assert.rejects(checkFile(), err => err.code === 1 && err.stderr.includes('演练失败，未导入'))
  assert.equal((await json('/projects')).length, 1)
  const backup = await json('/backups', {})
  const copy = await json('/projects/import', bytes)
  assert.notEqual(copy.projectId, world.id)
  assert.deepEqual(copy.counts, preview.counts)
  await checkWorld(copy.projectId)

  async function restore(id) {
    const url = '/backups/' + id
    const plan = await json(url + '/preview')
    const response = await request(url + '/restore', { token: plan.token, confirm: '恢复整库' })
    const receipt = await response.json()
    const next = response.headers.get(generationHeader)
    assert.ok(next && next !== generation)
    assert.equal((await json(previewPath, bytes, 409)).code, 'RESTORED')
    generation = next
    return receipt
  }

  const first = await restore(backup.id)
  assert.equal(first.safety.projectCount, 2)
  await stop()
  await start()
  assert.deepEqual((await json('/projects')).map(item => item.id), [world.id])
  await checkWorld(world.id)
  const second = await restore(first.safety.id)
  assert.equal(second.projects.length, 2)
  await checkWorld(world.id)
  await checkWorld(copy.projectId)
  console.log('V1.0 本机 HTTP 验收通过。事件、反向关系、旧修订、文档、附件、演练、导入、重启及安全副本均已核对。')
} finally {
  await stop()
  rmSync(folder, { recursive: true, force: true })
}
