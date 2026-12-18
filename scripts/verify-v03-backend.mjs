import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const host = '127.0.0.1'
const port = await new Promise((resolve, reject) => {
  const server = createServer().once('error', reject)
  server.listen(0, host, () => {
    const bound = server.address().port
    server.close(error => error ? reject(error) : resolve(bound))
  })
})
const root = 'http://' + host + ':' + port + '/api'
const isolated = mkdtempSync(join(tmpdir(), 'omniloom-v03-http-'))
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OMNILOOM_/i.test(key)))
Object.assign(env, { OMNILOOM_PORT: String(port), OMNILOOM_DB_PATH: join(isolated, 'fictional.sqlite') })
let active
let generation
let log = ''
async function start() {
  log = ''
  const child = spawn(process.execPath, ['dist/server/main.js', '--no-open'], { env, windowsHide: true })
  active = { child, closed: new Promise(resolve => child.once('close', resolve)) }
  child.once('error', error => { log += String(error) })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += String(chunk) })
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) break
    if (!log.includes('http://' + host + ':' + port + '/')) { await delay(80); continue }
    try {
      if ((await fetch(root + '/health', { signal: AbortSignal.timeout(300) })).ok) {
        await api('/projects')
        return
      }
    } catch { /* wait for bind */ }
    await delay(80)
  }
  throw new Error('后端未在验收端口就绪：\n' + log)
}
async function stop() {
  if (!active) return
  const { child, closed } = active
  if (child.exitCode === null && child.signalCode === null) child.kill()
  await closed
  active = null
}
async function api(path, input, status = input === undefined ? 200 : 201, method = input === undefined ? 'GET' : 'POST') {
  const response = await fetch(root + path, {
    method, body: input === undefined ? undefined : JSON.stringify(input),
    headers: input === undefined ? {} : {
      'content-type': 'application/json', 'x-omniloom-write': '1', 'x-omniloom-generation': generation,
    },
    signal: AbortSignal.timeout(8000),
  })
  const body = await response.json()
  assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(body))
  if (method === 'GET') {
    generation = response.headers.get('x-omniloom-generation')
    assert.ok(generation)
  }
  return body
}
const val = value => ({ kind: 'text', value })
const edge = tick => ({ kind: 'known', tick })
try {
  await start()
  const world = await api('/projects', { name: '虚构联调世界', calendarPreset: 'single' })
  const p = '/projects/' + world.id
  const v = p + '/v03'
  const type = await api(p + '/types', { name: '人物' })
  const entity = await api(p + '/entities', { typeId: type.id, label: '样例馆长' })
  const field = await api(p + '/fields', { key: '职务', valueKind: 'text', cardinality: 'single', temporalMode: 'dynamic', owner: { kind: 'type', id: type.id } })
  await api(p + '/definitions/field/' + field.id, { name: '馆内职务' }, 200, 'PATCH')
  const time = p + '/entities/' + entity.id + '/time'
  const fact = await api(time + '/facts', { operation: 'add', fieldId: field.id, value: val('守门人'),
    from: edge(0), to: edge(90), expectedRevision: null, canonStatus: 'canon', source: '虚构夹具' })
  const universe = await api(v + '/universes', { name: '虚构宇宙' })
  const realm = await api(v + '/realms', { name: '虚构世界', universeId: universe.id })
  const fork = await api(v + '/branches', { name: '平行世界线', parentId: world.mainBranchId, forkTick: 20,
    basisRevision: fact.revision, universeId: universe.id, realmId: realm.id })
  const branch = v + '/branches/' + fork.id
  const stateUrl = branch + '/entities/' + entity.id + '/state?tick=25'
  const pre = await api(stateUrl)
  assert.deepEqual(pre.facts[0].value, val('守门人'))
  const snap = await api(v + '/snapshots', { name: '改写前', branchId: fork.id, tick: 25 })
  const event = await api(branch + '/events', { title: '受命', startTick: 25, endTick: null, participantIds: [entity.id],
    description: '', source: '', locationId: null, canonStatus: 'canon' })
  const e = branch + '/events/' + event.id + '/effects'
  const plan = { batchId: randomUUID(), expectedVersion: event.version, expectedRevision: fork.createdRevision,
    actions: [{ action: 'replaceFact', entityId: entity.id, factId: pre.facts[0].id, value: val('馆长') }] }
  const preview = await api(e + '/preview', plan, 200)
  const batch = await api(e, { ...plan, token: preview.token })
  assert.deepEqual((await api(stateUrl)).facts[0].value, val('馆长'))
  assert.deepEqual((await api(time + '?tick=25')).facts[0].value, val('守门人'))
  const undo = e + '/' + batch.id + '/reversal'
  const check = await api(undo)
  await api(undo, { token: check.token, expectedRevision: check.latestRevision }, 200)
  const map = await api(v + '/maps', { name: '港湾图', width: 640, height: 360, branchId: fork.id })
  const m = v + '/maps/' + map.id
  const layer = await api(m + '/layers', { name: '港区', fromTick: 0, toTick: 100 })
  await api(m + '/layers/' + layer.id + '/markers', { label: '北码头', entityId: entity.id, x: .25, y: .5 })
  const k = v + '/knowledge'
  const known = await api(k, { holderId: entity.id, claim: '疑似离任', attitude: 'doubts',
    learnedTick: 20, branchId: fork.id, sourceEventId: event.id })
  const novel = await api(v + '/novels', { title: '港边小说' })
  const outline = v + '/novels/' + novel.id + '/outline'
  const volume = await api(outline + '/volumes', { title: '卷首' })
  const chap = await api(outline + '/chapters', { title: '序章', parentId: volume.id })
  const scene = await api(outline + '/scenes', { title: '港口', parentId: chap.id, entityIds: [entity.id], worldTick: 25,
    branchId: fork.id, eventId: event.id, body: '穿过[[资料:' + entity.id + '/' + field.id + ']]' })
  const arc = await api(v + '/story-threads', { title: '去与留', novelId: novel.id, kind: 'characterArc', characterId: entity.id })
  const thread = v + '/story-threads/' + arc.id
  await api(thread + '/nodes', { title: '离开的念头', phase: 'turningPoint', sceneId: scene.id, worldTick: 25 })
  const portable = await api(p + '/export')
  assert.ok(Number.isInteger(portable.schemaVersion) && portable.schemaVersion >= 7)
  const clone = await api('/projects/import', portable)
  assert.notEqual(clone.projectId, world.id)
  assert.equal(clone.name, world.name)
  assert.equal(clone.counts.story_thread_nodes, 1)
  const savedGeneration = generation
  await stop()
  await start()
  assert.notEqual(generation, savedGeneration)
  assert.deepEqual((await api(stateUrl)).facts[0].value, val('守门人'))
  assert.equal((await api(v + '/snapshots/' + snap.id)).statements[0].value.value, '守门人')
  assert.equal((await api(m + '?tick=25')).layers[0].markers[0].label, '北码头')
  assert.equal((await api(k + '/' + known.id)).claim, '疑似离任')
  assert.equal((await api(thread + '?order=world')).nodes[0].sceneId, scene.id)
  const copy = await api('/projects/' + clone.projectId + '/export')
  assert.match(copy.data.novel_scenes[0].body, new RegExp(copy.data.entities[0].id))
  assert.notEqual(copy.data.story_thread_nodes[0].id, portable.data.story_thread_nodes[0].id)
  console.log('V0.3 后端 HTTP 验收通过：编译产物、本机回环、导入与重启读回。')
} finally {
  await stop()
  // The path is always newly created under the system temporary directory.
  rmSync(isolated, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
}
