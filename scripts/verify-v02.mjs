// Offline V0.2 smoke test through the Windows launch entry and a fresh headless Chrome profile.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'

const chromePath = process.env.OMNILOOM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
assert.ok(existsSync(chromePath), 'Need local Chrome or OMNILOOM_CHROME')
const dir = await mkdtemp(join(tmpdir(), 'omniloom-v02-e2e-'))
const ports = async () => {
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return port
}
const appPort = await ports()
const debugPort = await ports()
const origin = 'http://127.0.0.1:' + appPort
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('OMNILOOM_')))
env.OMNILOOM_PORT = String(appPort)
env.OMNILOOM_DB_PATH = join(dir, '隔离验收.sqlite')
let server, browser, ws, generation
const processes = new Set()
const browserErrors = []
const unexpectedRequests = []
const warnings = []

function launch(file, args, options = {}) {
  const process = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options })
  process.on('error', error => warnings.push(String(error)))
  process.stdout.on('data', () => {})
  process.stderr.on('data', () => {})
  processes.add(process)
  return process
}
async function stop(child) {
  if (!child) return
  const pid = child.pid
  if (pid && child.exitCode === null) {
    if (process.platform === 'win32') {
      try { await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }) }
      catch (err) { if (child.exitCode === null) throw err }
    } else child.kill()
  }
  processes.delete(child)
}
async function until(task, name, limit = 12500) {
  const start = Date.now()
  let error
  while (Date.now() - start < limit) {
    try { const result = await task(); if (result) return result }
    catch (err) { error = err }
    await wait(90)
  }
  throw Error('Timed out: ' + name + (error ? ' (' + error.message + ')' : ''))
}
async function start() {
  const windows = process.platform === 'win32'
  server = launch(windows ? process.env.ComSpec ?? 'cmd.exe' : process.execPath,
    windows ? ['/d', '/c', 'call', '启动织界.cmd', '--no-open'] : ['dist/server/main.js'], { env })
  await until(async () => (await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1500) })).ok, 'Windows launch menu')
  generation = (await fetch(origin + '/api/projects')).headers.get('x-omniloom-generation')
  assert.ok(generation, 'Application must be running its production API')
}
async function api(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(origin + '/api' + path, {
    method, headers: body ? {
      'Content-Type': 'application/json', 'x-omniloom-write': '1', 'x-omniloom-generation': generation,
    } : undefined, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000),
  })
  const value = await response.json()
  assert.ok(response.ok, method + ' ' + path + ' ' + response.status + ' ' + JSON.stringify(value))
  return value
}
let seq = 0
const commands = new Map()
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { commands.delete(id); reject(Error('Chromium command timeout: ' + method)) }, 7000)
    commands.set(id, { resolve, reject, timer })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
function onCdp(message) {
  const { id, method, params, result, error } = JSON.parse(message.data)
  if (id) {
    const callback = commands.get(id)
    if (!callback) return
    clearTimeout(callback.timer); commands.delete(id)
    if (error) callback.reject(Error(error.message))
    else callback.resolve(result)
    return
  }
  if (method === 'Runtime.exceptionThrown') browserErrors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
  if (method === 'Runtime.consoleAPICalled' && params.type === 'error') browserErrors.push(params.args.map(arg => arg.value ?? arg.description).join(' '))
  if (method === 'Fetch.requestPaused') {
    const { requestId, request } = params
    const local = request.url.startsWith(origin + '/')
    if (!local) unexpectedRequests.push(request.url)
    void cdp(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', local ? { requestId } : { requestId, errorReason: 'BlockedByClient' })
      .catch(err => browserErrors.push(err.message))
  }
}
async function evaluate(fn, ...args) {
  const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')'
  const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}
const shows = (body, scope = 'body') => until(() => evaluate((body, selector) =>
  !!document.querySelector(selector)?.innerText.includes(body), body, scope), 'visible text ' + body)
const click = (text, scope = 'body', tag = 'button') => until(() => evaluate((text, scope, tag) => {
  const elements = [...(document.querySelector(scope)?.querySelectorAll(tag) ?? [])]
  const found = elements.find(el => el.offsetWidth > 0 && !el.disabled &&
    (el.innerText.trim() === text || el.innerText.trim().startsWith(text + ' ') || el.firstChild?.textContent?.trim() === text))
  if (!found) return false
  found.click(); return true
}, text, scope, tag), 'click ' + text)
const fill = (label, value, scope = 'body') => until(() => evaluate((label, value, scope) => {
  const all = [...(document.querySelector(scope)?.querySelectorAll('label') ?? [])]
  const box = all.filter(el => el.offsetWidth && el.innerText.trim().startsWith(label))
    .map(el => el.querySelector('input, textarea, select')).find(el => el && !el.disabled && el.offsetWidth)
  if (!box) return false
  const isSelect = box instanceof HTMLSelectElement
  if (isSelect && ![...box.options].some(option => option.value === value)) return false
  const proto = isSelect ? HTMLSelectElement.prototype : box instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(box, value)
  box.dispatchEvent(new Event(isSelect ? 'change' : 'input', { bubbles: true }))
  return true
}, label, value, scope), 'fill ' + label)
const selectHash = hash => evaluate(hash => { location.hash = hash }, hash)
async function capture(name, width, height) {
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await wait(180)
  const widths = await evaluate(() => ({ scroll: document.documentElement.scrollWidth, display: innerWidth }))
  assert.ok(widths.scroll <= widths.display + 1, 'Horizontal overflow at ' + width + ': ' + JSON.stringify(widths))
  await mkdir('test-results', { recursive: true })
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
  await writeFile(join('test-results', 'V02-' + name + '.png'), Buffer.from(data, 'base64'))
}
async function seed() {
  const project = await api('/projects', { name: '织界 V0.2 隔离验收', calendarPreset: 'single' })
  const root = '/projects/' + project.id
  const type = await api(root + '/types', { name: '人物' })
  const person = label => api(root + '/entities', { label, typeId: type.id })
  const actor = await person('样例作者'), child = await person('样例后代')
  const definition = await api(root + '/fields', {
    key: '身份', valueKind: 'text', temporalMode: 'dynamic', cardinality: 'single', owner: { kind: 'type', id: type.id },
  })
  const relationType = await api(root + '/relation-types', { name: '亲子示例', inverseLabel: '有长辈', symmetric: false })
  const time = root + '/entities/' + actor.id + '/time'
  const boundary = { kind: 'unbounded' }
  const first = await api(time + '/facts', {
    operation: 'add', fieldId: definition.id, value: { kind: 'text', value: '学徒' },
    from: boundary, to: boundary, canonStatus: 'canon', source: '验收', expectedRevision: null,
  })
  await api(time + '/relations', { typeId: relationType.id, targetId: child.id,
    from: boundary, to: boundary, canonStatus: 'canon', source: '验收', expectedRevision: first.revision })
  const event = (title, startTick) => api(root + '/events', { title, startTick, endTick: null, startPrecision: 0,
    description: '临时样例', locationId: null, source: '', canonStatus: 'canon', participantIds: [actor.id] })
  const appointment = await event('任命', 20)
  const cause = await event('后来发生的原因', 40)
  const pending = await event('尚未确定哪一天', 60)
  const doc = await api(root + '/documents', { title: '设定短文', body: '身份：', tags: [], entityIds: [actor.id] })
  return { root, hash: '/world/' + project.id, actor, child, time, relationType, first, appointment, cause, pending, doc, definition }
}

try {
  await start()
  const p = await seed()
  browser = launch(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-proxy-server',
    '--remote-debugging-port=' + debugPort, '--user-data-dir=' + join(dir, 'chrome'), 'about:blank'])
  const pages = await until(async () => {
    const res = await fetch('http://127.0.0.1:' + debugPort + '/json/list', { signal: AbortSignal.timeout(1000) })
    return res.ok && (await res.json()).find(item => item.type === 'page')
  }, 'isolated Chromium')
  ws = new WebSocket(pages.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.addEventListener('message', onCdp)
  await cdp('Runtime.enable')
  await cdp('Page.enable')
  await cdp('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] })
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  await cdp('Page.navigate', { url: origin + '/' })
  await shows('我的世界观', 'h1')
  await selectHash(p.hash + '/events/' + p.appointment.id)
  await shows('事件时间与效果')
  await click('编辑并应用事件效果', '.event-history', 'summary')
  await fill('效果操作', 'replaceFact', '.effect-builder')
  await fill('目标资料', p.actor.id, '.effect-builder')
  await fill('原事实记录', p.first.factIds[0], '.effect-builder')
  await fill('事实值', '馆长', '.effect-builder')
  await click('加入待应用效果', '.effect-builder')
  await click('预览整批效果', '.effect-builder')
  await shows('从此刻开始', '.history-preview')
  await click('确认应用整批效果', '.history-preview')
  await shows('修订 3', '.event-history')
  assert.equal((await api(p.time + '?tick=19')).facts[0].value.value, '学徒')
  assert.equal((await api(p.time + '?tick=20')).facts[0].value.value, '馆长')
  console.log('PASS: effect preview/application + exact boundary')

  await selectHash(p.hash + '/events/' + p.pending.id)
  await until(() => evaluate(() => document.querySelector('label input[required]')?.value === '尚未确定哪一天'), 'open uncertain event')
  await click('编辑时间的确定程度', '.event-history', 'summary')
  await fill('发生时间确定度', 'unknown', '.event-history')
  await click('保存时间确定度', '.event-history')
  await shows('发生时间待定', '.event-history')
  await click('历史时间线', '#directory')
  await shows('时间待定 · 1 条')
  await click('新增因果连接', '.history-panel[aria-label="历史时间线"]', 'summary')
  await fill('原因事件', p.cause.id)
  await fill('结果事件', p.appointment.id)
  await fill('因果说明', '特意写成倒因')
  await click('保存因果连接')
  await shows('特意写成倒因', '.history-list')
  await capture('timeline-desktop', 1280, 900)
  await evaluate(() => document.querySelector('.history-network')?.scrollIntoView({ block: 'center' }))
  await capture('causality-desktop', 1280, 900)
  console.log('PASS: uncertainty, timeline and directed causes')

  await click('知识图谱', '#directory')
  await shows('亲子示例', '[aria-label="关系明细"]')
  await click('家族树')
  await fill('关系类型', p.relationType.id, '[aria-label="知识图谱"]')
  await fill('中心人物', p.actor.id, '[aria-label="知识图谱"]')
  await shows('样例后代', '.family-columns')
  await click('专业')
  await shows('样例后代', '.family-columns')
  await click('基础')
  await shows('样例后代', '.family-columns')
  await capture('family-mobile', 390, 820)
  await capture('family-narrow', 320, 740)
  await evaluate(() => document.querySelector('.family-columns')?.scrollIntoView({ block: 'center' }))
  await capture('family-result-narrow', 320, 740)
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  console.log('PASS: knowledge graph and family tree at 390px and 320px')

  await click('一致性检查', '#directory')
  await shows('因果顺序提示', '.checks-list')
  await click('标记为有意例外', '.checks-list', 'summary')
  await fill('说明为什么保留', '作者有意设定', '.checks-list')
  await click('保存例外说明', '.checks-list')
  await shows('有意例外：作者有意设定', '.checks-list')
  console.log('PASS: explanatory check + persistent exception')

  await selectHash(p.hash + '/docs/' + p.doc.id)
  await shows('关联资料')
  await click('动态引用', '.dynamic-reference', 'summary')
  await fill('引用资料', p.actor.id, '.dynamic-reference')
  await fill('引用属性', p.definition.id, '.dynamic-reference')
  await click('插入动态引用', '.dynamic-reference')
  await shows('学徒', '[aria-label="动态引用预览"]')
  await fill('年', '20', '.dynamic-reference .history-time')
  await click('查看此时刻', '.dynamic-reference .history-time')
  await shows('馆长', '[aria-label="动态引用预览"]')
  await click('保存文档（Ctrl+S）', '[aria-label="自由文档"]')
  await until(async () => (await api(p.root + '/documents/' + p.doc.id)).body.includes('[[资料:'), 'document persisted')
  console.log('PASS: stable dynamic reference and document save')

  await click('创作修订', '#directory')
  await click('比较修订', '[aria-label="创作修订"]')
  await shows('新增可见', '[aria-label="创作修订"]')
  await click('预览回滚到原修订', '[aria-label="创作修订"]')
  await shows('确认回滚并创建新修订', '.history-preview')
  await click('确认回滚并创建新修订', '.history-preview')
  await shows('旧历史仍可查看', '[aria-label="创作修订"]')
  assert.equal((await api(p.time + '?tick=20')).facts[0].value.value, '学徒')
  assert.equal((await api(p.time + '?tick=20&revision=3')).facts[0].value.value, '馆长')
  await capture('revisions-desktop', 1280, 900)
  console.log('PASS: revision comparison, append-only rollback')

  assert.deepEqual(browserErrors, [], 'No browser error')
  assert.deepEqual(unexpectedRequests, [], 'No external HTTP(S) request')
  ws.close()
  await stop(browser)
  await stop(server)
  await start()
  assert.equal((await api(p.time + '?tick=20')).facts[0].value.value, '学徒')
  assert.equal((await api(p.root + '/events/' + p.appointment.id + '/history')).batches.length, 1)
  assert.equal((await api(p.root + '/checks?tick=0')).issues[0].exception.note, '作者有意设定')
  assert.deepEqual(warnings, [], 'No start transport failures')
  console.log('PASS: persisted after restart; no external requests or browser errors')
} finally {
  if (ws?.readyState === WebSocket.OPEN) ws.close()
  for (const child of [...processes]) await stop(child)
  assert.ok(dir.startsWith(join(tmpdir(), 'omniloom-v02-e2e-')), 'Cleanup must stay inside created temporary folder')
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
