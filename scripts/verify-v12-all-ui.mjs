import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const chromePath = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(Boolean)

const shotDir = process.env.OMNILOOM_VERIFY_SHOT_DIR || ''
const workDir = await mkdtemp(join(tmpdir(), 'omniloom-v12-all-'))
const processes = new Set()

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', err => err ? reject(err) : resolve()))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

function launch(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
  processes.add(child)
  child.once('exit', () => processes.delete(child))
  return child
}

async function stop(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  const deadline = Date.now() + 4000
  while (child.exitCode === null && Date.now() < deadline) await wait(50)
  if (child.exitCode === null) child.kill('SIGKILL')
}

async function until(check, name, limit = 20_000) {
  const end = Date.now() + limit
  let lastErr = null
  while (Date.now() < end) {
    try {
      const value = await check()
      if (value) return value
    } catch (err) {
      lastErr = err
    }
    await wait(60)
  }
  throw new Error('Timed out: ' + name + (lastErr ? ' (' + lastErr.message + ')' : ''))
}

class CdpTab {
  constructor(wsUrl, origin) {
    this.wsUrl = wsUrl
    this.origin = origin
    this.seq = 0
    this.pending = new Map()
    this.consoleErrors = []
    this.externalRequests = []
    this.allRequests = []
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', reject, { once: true })
    })
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
        return
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleErrors.push(msg.params.exceptionDetails?.text ?? 'JS Exception')
      } else if (msg.method === 'Console.messageAdded' && msg.params.message.level === 'error') {
        this.consoleErrors.push(msg.params.message.text)
      } else if (msg.method === 'Network.requestWillBeSent') {
        const url = msg.params.request.url
        const method = msg.params.request.method
        this.allRequests.push({ method, url })
        if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(this.origin)) {
          this.externalRequests.push(url)
        }
      }
    })
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Console.enable')
    await this.send('Network.enable')
    await this.send('DOM.enable')
    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__cspViolations = []; document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push({ directive: e.violatedDirective, uri: e.blockedURI }));`,
    })
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')'
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    }
    return res.result.value
  }

  async goto(url) {
    await this.send('Page.navigate', { url })
    await until(() => this.eval(() => document.readyState === 'complete'), 'page complete ' + url)
  }

  async shows(text, scope = 'body', limit = 20_000) {
    await until(() => this.eval((t, s) => !!document.querySelector(s)?.innerText.includes(t), text, scope), 'shows ' + text, limit)
  }

  async hides(text, scope = 'body', limit = 20_000) {
    await until(() => this.eval((t, s) => !document.querySelector(s)?.innerText.includes(t), text, scope), 'hides ' + text, limit)
  }

  async click(text, scope = 'body', tag = 'button') {
    await until(() => this.eval((t, s, tg) => {
      const root = document.querySelector(s)
      if (!root) return false
      const els = [...root.querySelectorAll(tg)]
      const found = els.find(el => {
        if (el.disabled || el.offsetWidth === 0) return false
        const txt = el.innerText.trim()
        return txt === t || txt.startsWith(t + ' ') || txt.startsWith(t + '\n') || txt.startsWith(t + '（') || el.firstChild?.textContent?.trim() === t
      })
      if (!found) return false
      found.scrollIntoView({ block: 'center' })
      found.click()
      return true
    }, text, scope, tag), 'click ' + text)
  }

  async fillByAria(ariaLabel, value, scope = 'body') {
    await until(() => this.eval((lbl, val, s) => {
      const root = document.querySelector(s)
      const box = root?.querySelector(`[aria-label="${lbl}"]`)
      if (!box || box.disabled) return false
      const proto = box instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : box instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(box, val)
      box.dispatchEvent(new Event(box instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
      return true
    }, ariaLabel, value, scope), 'fill aria ' + ariaLabel)
  }

  async screenshot(name) {
    if (!shotDir) return
    await mkdir(shotDir, { recursive: true })
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(shotDir, name), Buffer.from(data, 'base64'))
  }

  close() { try { this.ws?.close() } catch {} }
}

const appPort = await freePort()
const debugPort = await freePort()
const origin = `http://127.0.0.1:${appPort}`
const dbPath = join(workDir, 'v12-all.sqlite')
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
baseEnv.OMNILOOM_PORT = String(appPort)
baseEnv.OMNILOOM_DB_PATH = dbPath

const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
const generation = await until(async () => {
  const res = await fetch(origin + '/api/projects')
  return res.ok ? res.headers.get('x-omniloom-generation') : null
}, 'server health')

const chrome = launch(chromePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1280,840', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(workDir, 'chrome-v12-all')}`, 'about:blank',
])
const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(t => t.type === 'page'), 'cdp target')
const tab = new CdpTab(target.webSocketDebuggerUrl, origin)
await tab.connect()

async function api(path, method = 'GET', body) {
  const headers = { 'X-Omniloom-Write': '1', 'X-Omniloom-Generation': generation, Origin: origin }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(origin + '/api/projects' + path, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`)
  return json
}

try {
  // Seed world with single-level year calendar for clean gap checks
  const created = await api('', 'POST', { name: 'V1.2 全量验收界', summary: '合成测试世界', timeUnit: '年', templateId: 'blank', calendarPreset: 'single' })
  const pid = created.id
  const p = '/' + pid
  const overview = await api(p)

  // === 1. Home: 12.5 Storage Overview (zero probe to /api/storage/usage) + 12.4 FeedbackPicker ===
  await tab.goto(origin + '/')
  await tab.shows('V1.2 全量验收界')
  await tab.click('备份、恢复与导入导出', 'body', 'summary')
  await tab.shows('存储概览与离线维护指引', '.backup-panel')
  await tab.shows('待接入后端只读空间分析接口（当前未探测，不将未知显示为 0）', '.storage-overview-section')
  await tab.click('离线整理数据库前的安全检查步骤', '.storage-overview-section', 'summary')
  await tab.shows('预留原库体积 2 倍以上', '.storage-overview-section')

  // Open 12.4 FeedbackPicker
  await tab.eval(() => document.querySelector('button.feedback-trigger')?.click())
  await tab.shows('程序化微音效', '.feedback-menu')
  await tab.click('已静音', '.feedback-menu')
  await tab.shows('已开启', '.feedback-menu')
  await tab.click('试听落点', '.feedback-menu')
  await tab.click('试听连线', '.feedback-menu')
  await tab.click('试听完成', '.feedback-menu')
  await tab.click('减少动态效果', '.feedback-menu')
  assert.equal(await tab.eval(() => document.documentElement.dataset.motion), 'reduce')
  await wait(160)
  await tab.screenshot('v12-full-01-storage-feedback.png')
  // Restore defaults (muted + system motion)
  await tab.click('跟随系统', '.feedback-menu')
  await tab.click('已开启', '.feedback-menu')
  await tab.eval(() => document.querySelector('button.feedback-trigger')?.click())

  // === 2. Enter World: 12.2 Chronicle Empty State ===
  await tab.goto(`${origin}/#/world/${pid}/timeline`)
  await tab.shows('记录第一件事', '.chronicle-empty')

  // === 3. 17.1 One-Sentence Wizard + 30s Presets + 17.3 A/B Compare ===
  await tab.goto(`${origin}/#/world/${pid}/simulation`)
  await tab.shows('30 秒试一试', '.sim-empty-try')

  // Clicking preset must produce ZERO write requests
  const reqCountBeforePreset = tab.allRequests.length
  await tab.click('双城迁徙', '.sim-empty-try')
  await tab.shows('一句话快速推演', '.sim-wiz-shell')
  await wait(150)
  const writesDuringSelect = tab.allRequests.slice(reqCountBeforePreset).filter(r => r.method !== 'GET')
  assert.equal(writesDuringSelect.length, 0, 'Selecting 30s preset must NOT make write requests')

  // Expand algorithm & run Dual-City Migration -> auto-opens playback with a=65, b=35!
  await tab.click('查看算法、变量与单位', '.sim-wiz-shell', 'summary')
  await tab.shows('受限顺序规则', '.sim-wiz-shell')
  await tab.click('保存沙盒并运行', '.sim-wiz-shell')
  await tab.shows('返回原记录', 'section[aria-label="沙盒逐步回放"]')
  // Jump to last step (step 3) and verify population conservation (65 + 35 = 100)
  await tab.eval(() => {
    const rng = document.querySelector('input[aria-label="回放步数进度条"]')
    if (rng) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rng, '3')
      rng.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.shows('65 人', 'section[aria-label="沙盒逐步回放"]')
  await tab.shows('35 人', 'section[aria-label="沙盒逐步回放"]')

  // Test Caravan negative-inventory guard + valid run
  await tab.click('30 秒试一试', '.sim-shell')
  await tab.click('商队损耗', '.sim-wiz-shell')
  await tab.fillByAria('行进站数', '25', '.sim-wiz-shell')
  await tab.shows('最多行进 20 站', '.sim-wiz-shell')
  await tab.fillByAria('行进站数', '5', '.sim-wiz-shell')
  await tab.click('保存沙盒并运行', '.sim-wiz-shell')
  await tab.shows('返回原记录', 'section[aria-label="沙盒逐步回放"]')

  // Seed two comparable runs on one bounded-stock experiment & one different-stepTicks experiment for 17.3 A/B
  const expAB = await api(`${p}/v04/experiments`, 'POST', {
    title: '白银港粮仓 A/B',
    note: '',
    startTick: 0,
    stepTicks: 1,
    bindings: [
      { kind: 'parameter', key: 'stock', unit: '袋', value: 11 },
      { kind: 'parameter', key: 'use', unit: '袋', value: 3 },
    ],
  })
  const runA = await api(`${p}/v04/experiments/${expAB.id}/runs`, 'POST', {
    mode: 'rules', steps: 10, seed: 0, manual: [], events: [],
    template: { kind: 'builtin', key: 'bounded-stock' },
  })
  const runB = await api(`${p}/v04/experiments/${expAB.id}/runs`, 'POST', {
    mode: 'mixed', steps: 10, seed: 0,
    manual: [{ step: 1, key: 'use', value: 2 }],
    events: [],
    template: { kind: 'builtin', key: 'bounded-stock' },
  })
  // Refresh simulation view, open expAB, open A/B compare
  await tab.goto(`${origin}/#/world/${pid}/simulation/${expAB.id}`)
  await tab.shows('白银港粮仓 A/B')
  await tab.shows('A/B 对比')
  await tab.click('A/B 对比')
  await tab.shows('两次推演 A/B 对照', '.sim-ab-panel')
  await tab.shows('首次分歧', '.sim-ab-panel')
  // Move synchronized cursor to max tick (beyond early-stopped side's end) -> must show 无该步 without zero-padding!
  await tab.eval(() => {
    const rng = document.querySelector('input[aria-label="同步对比时间游标"]')
    if (rng) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rng, rng.max)
      rng.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.shows('无该步', '.sim-ab-panel')
  // Verify on-demand reproduce
  await tab.click('核验 A 复算', '.sim-ab-panel')
  await tab.shows('A 侧复算：一致', '.sim-ab-panel')
  await tab.eval(() => document.querySelector('.sim-ab-panel')?.scrollIntoView({ behavior: 'instant', block: 'start' }))
  await wait(200)
  await tab.screenshot('v12-full-02-wizard-ab-compare.png')
  // Return to A approval page cleanly
  await tab.click('回到 A 侧原审批页', '.sim-ab-panel')
  await tab.hides('两次推演 A/B 对照')

  // === 4. 12.2 Chronicle Playback (same-tick, 412-year gap, range, unknown, heatmap zoom) ===
  const entA = (await api(`${p}/entries`, 'POST', { label: '林岚', typeName: '角色' })).detail
  const entB = (await api(`${p}/entries`, 'POST', { label: '周砚', typeName: '角色' })).detail
  const entC = (await api(`${p}/entries`, 'POST', { label: '苏禾', typeName: '角色' })).detail

  const ev0a = await api(`${p}/events`, 'POST', { title: '开埠仪式', description: '', startTick: 0, startPrecision: 0, endTick: null, locationId: null, source: '史志', canonStatus: 'canon', participantIds: [entA.id, entB.id, entC.id] })
  await api(`${p}/events`, 'POST', { title: '灯塔初燃', description: '', startTick: 0, startPrecision: 0, endTick: null, locationId: null, source: '史志', canonStatus: 'canon', participantIds: [entA.id] })
  await api(`${p}/events`, 'POST', { title: '四百载星潮', description: '', startTick: 412, startPrecision: 0, endTick: null, locationId: null, source: '史志', canonStatus: 'canon', participantIds: [entA.id, entB.id] })
  const evRange = await api(`${p}/events`, 'POST', { title: '漫长霜季', description: '', startTick: 120, startPrecision: 0, endTick: null, locationId: null, source: '传闻', canonStatus: 'canon', participantIds: [] })
  await api(`${p}/events/${evRange.id}/timing`, 'PATCH', { expectedVersion: evRange.version, timing: { kind: 'range', earliestTick: 100, earliestPrecision: 0, latestTick: 180, latestPrecision: 0 } })
  const evUnk = await api(`${p}/events`, 'POST', { title: '失落纪年谜案', description: '', startTick: 0, startPrecision: 0, endTick: null, locationId: null, source: '残卷', canonStatus: 'draft', participantIds: [] })
  await api(`${p}/events/${evUnk.id}/timing`, 'PATCH', { expectedVersion: evUnk.version, timing: { kind: 'unknown' } })

  await tab.goto(`${origin}/#/world/${pid}/timeline`)
  await tab.shows('编年史播放', '.chronicle-player')
  await tab.shows('同一时刻共记录 2 件事件', '.chronicle-player')
  await tab.shows('模糊 / 区间窗口事件（1 件', '.chronicle-player')
  await tab.click('下一个', '.chronicle-transport')
  await tab.shows('距上一刻：间隔 412 年', '.chronicle-player')
  await tab.shows('四百载星潮', '.chronicle-spotlight')
  // Zoom into populated bucket
  await tab.eval(() => document.querySelector('button.chronicle-heat-bucket.populated')?.click())
  await tab.shows('返回全览', '.chronicle-heatmap-wrap')
  await tab.click('返回全览', '.chronicle-heatmap-wrap')
  await wait(160)
  await tab.screenshot('v12-full-03-chronicle-heatmap.png')

  // === 5. 12.3 Era-Slice Graph ===
  const relType = await api(`${p}/relation-types`, 'POST', { name: '同盟', inverseLabel: null, symmetric: true })
  const stateA0 = await api(`${p}/entities/${entA.id}/time?tick=0`)
  await api(`${p}/entities/${entA.id}/time/relations`, 'POST', {
    expectedRevision: stateA0.revision, source: '史志', canonStatus: 'canon',
    typeId: relType.id, targetId: entB.id,
    from: { kind: 'known', tick: 0, precision: 0 }, to: { kind: 'known', tick: 10, precision: 0 },
  })
  const stateA1 = await api(`${p}/entities/${entA.id}/time?tick=10`)
  await api(`${p}/entities/${entA.id}/time/relations`, 'POST', {
    expectedRevision: stateA1.revision, source: '史志', canonStatus: 'canon',
    typeId: relType.id, targetId: entC.id,
    from: { kind: 'known', tick: 10, precision: 0 }, to: { kind: 'unbounded' },
  })

  await tab.goto(`${origin}/#/world/${pid}/graph`)
  await tab.send('Page.reload')
  await tab.shows('查看此时刻', '.history-time')
  // Sync graph tick to 10
  await tab.eval(() => {
    const inp = document.querySelector('.history-time input:not([type="checkbox"])')
    if (inp) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, '10')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.click('查看此时刻', '.history-time')
  await tab.shows('苏禾', '[aria-label="关系明细"]')
  // Enable era slice compare against tick 0
  await tab.eval(() => document.querySelector('.era-slice-bar input[type="checkbox"]')?.click())
  await tab.shows('对照基线时刻', '.era-slice-bar')
  await tab.eval(() => {
    const inp = document.querySelector('.era-slice-bar input:not([type="checkbox"])')
    if (inp) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, '0')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.shows('＋ 关系新增 1', '.era-slice-bar')
  await tab.shows('× 关系结束 1', '.era-slice-bar')
  await tab.shows('此刻无生效关系 1（未记录生死）', '.era-slice-bar')

  // === 6. 12.3a Old Map Pan/Zoom/Marker Drag + 409 Conflict + 12.3 Event Participant Arcs ===
  const mapObj = await api(`${p}/v03/maps`, 'POST', { name: '白银海湾图', summary: '测试图', width: 1200, height: 800, branchId: created.mainBranchId })
  const layerObj = await api(`${p}/v03/maps/${mapObj.id}/layers`, 'POST', { name: '海湾底图', sortIndex: 0, fromTick: null, toTick: null })
  const mkA1 = await api(`${p}/v03/maps/${mapObj.id}/layers/${layerObj.id}/markers`, 'POST', { label: '林岚港邸', note: '', entityId: entA.id, x: 0.2, y: 0.3, fromTick: null, toTick: null })
  await api(`${p}/v03/maps/${mapObj.id}/layers/${layerObj.id}/markers`, 'POST', { label: '林岚别院', note: '', entityId: entA.id, x: 0.35, y: 0.22, fromTick: null, toTick: null })
  const mkB = await api(`${p}/v03/maps/${mapObj.id}/layers/${layerObj.id}/markers`, 'POST', { label: '周砚灯塔', note: '', entityId: entB.id, x: 0.72, y: 0.65, fromTick: null, toTick: null })

  await tab.goto(`${origin}/#/world/${pid}/maps/${mapObj.id}`)
  await tab.shows('白银海湾图')
  await tab.shows('周砚灯塔', '.map-viewport')

  // B2 regression test: clicking an existing marker in normal view mode MUST select it, NOT open new marker form!
  await tab.eval(() => {
    const b = [...document.querySelectorAll('.map-viewport button.map-pin')].find(el => el.innerText.includes('周砚灯塔'))
    b?.scrollIntoView({ block: 'center' })
  })
  await wait(80)
  const normalPin = await tab.eval(() => {
    const b = [...document.querySelectorAll('.map-viewport button.map-pin')].find(el => el.innerText.includes('周砚灯塔'))
    const r = b.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: normalPin.x, y: normalPin.y, button: 'left', clickCount: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: normalPin.x, y: normalPin.y, button: 'left', clickCount: 1 })
  await tab.shows('周砚灯塔', '[aria-label="选中标记详情"]')
  assert.equal(await tab.eval(() => document.body.innerText.includes('放置新标记')), false, 'Clicking existing marker must NOT open new marker form')

  // Zoom controls
  await tab.click('＋ 放大', '.map-toolbar')
  await tab.shows('125%', '.map-toolbar')
  await tab.click('适合窗口', '.map-toolbar')
  await tab.shows('100%', '.map-toolbar')

  // Enter drag mode & drag 周砚灯塔 via real pointer events -> ZERO PATCH during drag, 1 PATCH on Save!
  await tab.click('拖拽调整标记', '.map-toolbar')
  const pinRect = await tab.eval(() => {
    const btns = [...document.querySelectorAll('.map-viewport button.map-pin')]
    const b = btns.find(el => el.innerText.includes('周砚灯塔'))
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  assert.ok(pinRect, 'Expected marker button rect')
  const patchCountBeforeDrag = tab.allRequests.filter(r => r.method === 'PATCH' && r.url.includes('/markers/')).length
  await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pinRect.x, y: pinRect.y, button: 'left', clickCount: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pinRect.x + 60, y: pinRect.y - 40, button: 'left', buttons: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pinRect.x + 60, y: pinRect.y - 40, button: 'left', clickCount: 1 })
  await tab.shows('调整位置草稿：周砚灯塔', '.map-drag-bar')
  const patchCountDuringDrag = tab.allRequests.filter(r => r.method === 'PATCH' && r.url.includes('/markers/')).length
  assert.equal(patchCountDuringDrag, patchCountBeforeDrag, 'Dragging marker MUST NOT send PATCH before Save')
  await tab.click('保存位置', '.map-drag-bar')
  await tab.hides('调整位置草稿：周砚灯塔')
  const patchCountAfterSave = tab.allRequests.filter(r => r.method === 'PATCH' && r.url.includes('/markers/')).length
  assert.equal(patchCountAfterSave, patchCountBeforeDrag + 1, 'Saving dragged marker must send exactly ONE PATCH')

  // Verify version conflict comparison on marker drag
  const latestMap = await api(`${p}/v03/maps/${mapObj.id}`)
  const latestMkB = latestMap.layers[0].markers.find(m => m.id === mkB.id)
  assert.ok(latestMkB.x > 0.72, 'Persisted marker X should have moved right after drag save')
  // Start dragging mkB again, then mutate it out-of-band via API to provoke 409!
  await tab.eval(() => {
    const b = [...document.querySelectorAll('.map-viewport button.map-pin')].find(el => el.innerText.includes('周砚灯塔'))
    b?.scrollIntoView({ block: 'center' })
  })
  await wait(80)
  const pinRect2 = await tab.eval(() => {
    const b = [...document.querySelectorAll('.map-viewport button.map-pin')].find(el => el.innerText.includes('周砚灯塔'))
    const r = b.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pinRect2.x, y: pinRect2.y, button: 'left', clickCount: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pinRect2.x - 40, y: pinRect2.y + 30, button: 'left', buttons: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pinRect2.x - 40, y: pinRect2.y + 30, button: 'left', clickCount: 1 })
  await tab.shows('调整位置草稿：周砚灯塔', '.map-drag-bar')
  // B3 regression test: out-of-band concurrent metadata update ('新并发说明') must be preserved on 409 override!
  await api(`${p}/v03/maps/${mapObj.id}/layers/${layerObj.id}/markers/${mkB.id}`, 'PATCH', {
    label: latestMkB.label, note: '新并发说明', entityId: latestMkB.entityId,
    x: 0.5, y: 0.5, fromTick: null, toTick: null, expectedVersion: latestMkB.version,
  })
  await tab.click('保存位置', '.map-drag-bar')
  await tab.shows('已保存的最新位置', '.map-conflict-compare')
  await tab.click('以最新版本覆盖保存草稿', '.map-conflict-compare')
  await tab.hides('调整位置草稿：周砚灯塔')
  const afterOverrideMap = await api(`${p}/v03/maps/${mapObj.id}`)
  const afterOverrideMkB = afterOverrideMap.layers[0].markers.find(m => m.id === mkB.id)
  assert.equal(afterOverrideMkB.note, '新并发说明', '409 override must preserve concurrent metadata edits')

  // 12.3 Event Participant Arcs with unknown-time guard (B4) + ambiguity disambiguation & clean teardown
  await tab.click('事件牵连联动', '.map-toolbar')
  await tab.shows('事件牵连弧线', '.map-event-link-box')
  // B4 check: unknown-time event MUST NOT draw arcs
  await tab.fillByAria('选择联动事件', evUnk.id, '.map-event-link-box')
  await tab.shows('时间待定，缺少确定时刻依据', '.map-event-link-box')
  assert.equal(await tab.eval(() => document.querySelectorAll('.map-arc-svg path.map-event-arc').length), 0)
  // Exact-time event -> disambiguate entA -> draws temporary gold arc
  await tab.fillByAria('选择联动事件', ev0a.id, '.map-event-link-box')
  await tab.shows('在图上有多个标记，请手动指定', '.map-event-link-box')
  await tab.shows('本图未定位的参与者（1）：苏禾', '.map-event-link-box')
  // Disambiguate entA -> mkA1 -> temporary gold SVG arc appears!
  await tab.eval((id) => {
    const sel = document.querySelector('.map-arc-ambiguous select')
    if (sel) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, id)
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }, mkA1.id)
  await tab.shows('绘制临时牵连弧线 1 条', '.map-event-link-box')
  const arcCountOpen = await tab.eval(() => document.querySelectorAll('.map-arc-svg path.map-event-arc').length)
  assert.equal(arcCountOpen, 1, 'Expected 1 temporary event arc')
  await wait(160)
  await tab.screenshot('v12-full-04-map-gestures-arcs.png')
  // Closing linkage removes arcs immediately
  await tab.click('关闭事件牵连', '.map-toolbar')
  assert.equal(await tab.eval(() => document.querySelectorAll('.map-arc-svg path.map-event-arc').length), 0)

  // === 7. Narrow Screen 390px & 320px Dark Mode Zero-Overflow + Forbidden Term Check ===
  await tab.eval(() => {
    if (document.documentElement.dataset.theme !== 'dark') {
      document.querySelector('header button.theme-toggle')?.click()
    }
  })
  await tab.goto(`${origin}/#/world/${pid}/timeline`)
  await tab.shows('编年史播放', '.chronicle-player')
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await wait(240)
  const ov390 = await tab.eval(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    theme: document.documentElement.dataset.theme,
    hasForbiddenArchiveWord: document.body.innerText.includes('归档'),
  }))
  assert.ok(ov390.scrollWidth <= ov390.innerWidth, '390px overflow: ' + JSON.stringify(ov390))
  assert.equal(ov390.hasForbiddenArchiveWord, false, 'UI must not show forbidden term 归档')
  await tab.screenshot('v12-full-05-narrow-390-dark.png')

  await tab.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 2, mobile: true })
  await wait(200)
  const ov320 = await tab.eval(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  assert.ok(ov320.scrollWidth <= ov320.innerWidth, '320px overflow: ' + JSON.stringify(ov320))

  // Global security & boundary assertions
  const cspViolations = await tab.eval(() => window.__cspViolations || [])
  const probedStorageUsage = tab.allRequests.filter(r => r.url.includes('/storage/usage')).length
  assert.equal(cspViolations.length, 0, 'CSP violations: ' + JSON.stringify(cspViolations))
  assert.equal(tab.externalRequests.length, 0, 'External requests: ' + tab.externalRequests.join(', '))
  assert.equal(probedStorageUsage, 0, 'Must NEVER probe unimplemented /api/storage/usage')
  const fatalConsole = tab.consoleErrors.filter(e => !e.includes('Failed to load resource') && !e.includes('409'))
  assert.equal(fatalConsole.length, 0, 'Console errors: ' + fatalConsole.join(' | '))

  console.log('V12_ALL_EXPERIENCE_UI_OK', {
    ov390,
    ov320,
    cspViolations: cspViolations.length,
    externalRequests: tab.externalRequests.length,
    probedStorageUsage,
  })
} finally {
  tab.close()
  await stop(chrome)
  await stop(server)
  for (const child of [...processes]) await stop(child)
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
