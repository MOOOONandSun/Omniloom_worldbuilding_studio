// Synthetic fixtures, served only by this process on loopback with an in-memory database.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'

const host = '127.0.0.1'
const port = await new Promise((resolve, reject) => {
  const server = createServer().once('error', reject)
  server.listen(0, host, () => {
    const address = server.address()
    server.close(err => err ? reject(err) : resolve(address.port))
  })
})
process.env.OMNILOOM_PORT = String(port)
const { createApp } = await import('../dist/server/app.js')
const app = createApp({ databasePath: ':memory:' })
const origin = 'http://' + host + ':' + port
let generation

async function api(url, body, expected = body ? 201 : 200) {
  const headers = { origin, connection: 'close', 'sec-fetch-site': 'same-origin' }
  if (body) {
    headers['content-type'] = 'application/json'
    headers['x-omniloom-write'] = '1'
    headers['x-omniloom-generation'] = generation
  }
  const response = await fetch(origin + '/api' + url, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  const result = await response.json()
  assert.equal(response.status, expected, url + ' ' + response.status + ' ' + result.code)
  generation ??= response.headers.get('x-omniloom-generation')
  assert.ok(generation)
  assert.equal(response.headers.get('x-omniloom-generation'), generation)
  return result
}

const parameter = (key, value, unit) => ({ kind: 'parameter', key, value, unit })
const builtin = (key, steps) => ({ mode: 'rules', steps, template: { kind: 'builtin', key } })
const transfer = {
  mode: 'rules', steps: 3,
  program: { rules: [
    { name: '本步迁出人数', set: { key: 'moved', value: { op: 'min', left: { variable: 'a' }, right: { variable: 'rate' } } } },
    { name: '离开甲城', set: { key: 'a', value: { op: 'sub', left: { variable: 'a' }, right: { variable: 'moved' } } } },
    { name: '到达乙城', set: { key: 'b', value: { op: 'add', left: { variable: 'b' }, right: { variable: 'moved' } } } },
  ] },
}
const presets = [
  { title: '粮仓消耗', bindings: [parameter('stock', 11, '袋'), parameter('use', 3, '袋')], run: builtin('bounded-stock', 10) },
  { title: '商队损耗', bindings: [parameter('value', 40, '箱'), parameter('delta', -2, '箱')], run: builtin('fixed-growth', 5) },
  { title: '双城迁徙', bindings: ['a', 'b', 'rate', 'moved'].map((k, i) => parameter(k, [80, 20, 5, 0][i], '人')), run: transfer },
]

async function sandboxRun(e, body) {
  const saved = await api(e + '/runs', body)
  const url = e + '/runs/' + saved.id
  const detail = await api(url)
  assert.equal(detail.state, 'pending')
  assert.equal(detail.receipt, null)
  assert.deepEqual(detail.trace, saved.trace)
  const review = await api(url + '/review')
  assert.equal(review.token, null)
  assert.deepEqual(review.blockers, [{ code: 'NO_WRITABLE_OUTPUT' }])
  assert.deepEqual(review.events, [])
  assert.ok(review.changes.every(c => c.sandboxOnly && !c.entityId && !c.fieldId))
  assert.equal((await api(url + '/reproduce')).matches, true)
  return { url, detail }
}

try {
  await app.listen({ host, port })
  assert.deepEqual(await api('/projects'), [])
  const world = await api('/projects', { name: '联调样例', calendarPreset: 'single' })
  const p = '/projects/' + world.id
  const s = p + '/v04'
  const before = (await api(p + '/export')).data
  const templates = await api(s + '/templates')
  for (const [key, variables] of Object.entries({
    'bounded-stock': ['stock', 'use'], 'fixed-growth': ['delta', 'value'], 'variable-yield': ['high', 'low', 'total'],
  })) {
    assert.deepEqual(templates.find(item => item.key === key)?.variables.slice().sort(), variables)
  }
  assert.deepEqual((await api(s + '/experiments')).items, [])

  const experiments = []
  for (const { title, bindings, run } of presets) {
    const input = { title, bindings, branchId: world.mainBranchId, startTick: 37, stepTicks: 5 }
    const { id } = await api(s + '/experiments', input)
    const e = s + '/experiments/' + id
    const frozen = await api(e)
    assert.equal(frozen.branchId, world.mainBranchId)
    assert.equal(frozen.startTick, input.startTick)
    assert.equal(frozen.stepTicks, input.stepTicks)
    assert.equal(frozen.bindings.length, bindings.length)
    assert.ok(frozen.bindings.every(b => b.kind === 'parameter' && b.baseFactId === null))
    if (title === '双城迁徙') {
      // A rejected run leaves the frozen experiment intact. Retry only the second request.
      const wrong = await api(e + '/runs', builtin('fixed-growth', 3), 422)
      assert.equal(wrong.code, 'SIM_NUMERIC_VARIABLE')
      assert.deepEqual(await api(e), frozen)
      assert.deepEqual((await api(e + '/runs')).items, [])
    }
    const result = await sandboxRun(e, run)
    experiments.push({ e, ...result })
    console.log(title, result.detail.trace.final)
  }

  const [grain, caravan, cities] = experiments
  const stock = grain.detail.trace
  assert.equal(stock.endReason, 'condition')
  assert.equal(stock.executionSteps, 4)
  assert.equal(stock.endTick, 57)
  assert.deepEqual(stock.timeline.map(row => row.changes[0].after), [8, 5, 2, 0])
  assert.equal(caravan.detail.trace.final.find(v => v.key === 'value').value, 30)
  const population = { a: 80, b: 20 }
  for (const row of cities.detail.trace.timeline) {
    for (const change of row.changes) population[change.key] = change.after
    assert.equal(population.a + population.b, 100)
  }
  assert.deepEqual(population, { a: 65, b: 35, moved: 5 })

  // Same frozen experiment. B has a single change at step 2 and stops later than A.
  const b = await sandboxRun(grain.e, { mode: 'manual', steps: 6, manual: [{ step: 2, key: 'stock', value: 6 }] })
  assert.equal(b.detail.trace.executionSteps, 6)
  assert.equal(b.detail.experimentId, grain.detail.experimentId)
  assert.deepEqual(b.detail.trace.initial, stock.initial)
  assert.deepEqual(stock.timeline.map(row => row.tick), [42, 47, 52, 57])
  assert.deepEqual(b.detail.trace.timeline, [
    { step: 2, tick: 47, changes: [{ key: 'stock', before: 11, after: 6 }], events: [] },
  ])
  assert.equal(b.detail.trace.final.find(v => v.key === 'stock').value, 6)
  assert.equal(b.detail.trace.endTick, 67)
  const firstPage = await api(grain.e + '/runs?limit=1')
  assert.equal(firstPage.nextOffset, 1)
  const nextPage = await api(grain.e + '/runs?limit=1&offset=1')
  assert.deepEqual([firstPage.items[0].id, nextPage.items[0].id].sort(), [grain.detail.id, b.detail.id].sort())
  assert.deepEqual(await api(grain.url), grain.detail)
  assert.equal((await api(grain.e)).version, 3)
  assert.equal((await api(caravan.e)).version, 2)
  assert.equal((await api(caravan.e + '/runs/' + grain.detail.id, undefined, 404)).code, 'SIM_RUN_NOT_FOUND')

  const blocked = await api(grain.url + '/accept', { expectedRevision: 0, token: '0'.repeat(64) }, 409)
  assert.equal(blocked.code, 'SIM_APPROVAL_BLOCKED')
  const after = (await api(p + '/export')).data
  const expected = { simulation_experiments: 3, simulation_bindings: 8, simulation_runs: 4 }
  for (const [table, count] of Object.entries(expected)) {
    assert.equal(after[table].length, count)
    delete after[table]
    delete before[table]
  }
  assert.deepEqual(after, before)
  console.log('PASS V1.2 HTTP · 三个参数预设、失败重试、无正史输出、双运行详情与分页、提前停止与空步')
} finally {
  await app.close()
}
