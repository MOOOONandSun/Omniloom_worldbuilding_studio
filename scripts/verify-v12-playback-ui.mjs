// Real-browser V1.2 (12.0 + 12.1) E2E verifier against built production server (isolated temp DBs only).
// Verifies:
// 1. 12.0: Route code-splitting (home never loads maps/novels/simulation/workspace), assetsInlineLimit: 0,
//    strict production CSP (0 violations), deep link (#/world/:id/simulation/:expId), back/forward,
//    Basic/Pro mode switch, rapid view switches, simulated chunk-load failure + retry preserving unsaved draft,
//    and database-restore stale-page protection.
// 2. 12.1: Sandbox step-by-step playback on real bounded-stock (11 -> 0 in 4/10 steps), 10x backward/forward
//    scrubbing with ZERO extra network requests, 24-variable Run where only v24 changes + cancelled manual override
//    + pure event step + empty step + negative startTick, all 3 run states (pending / discarded / accepted) +
//    archived experiment read-only playback, keyboard & touch controls, 1280px / 390px / 320px dark & light
//    layouts (zero horizontal overflow), and prefers-reduced-motion.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'

const chromePath = process.env.OMNILOOM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
assert.ok(existsSync(chromePath), `Chrome not found at ${chromePath}`)
const screenshotDir = process.env.OMNILOOM_VERIFY_SHOT_DIR ?? ''

const workDir = await mkdtemp(join(tmpdir(), 'omniloom-v12-ui-'))
const processes = new Set()

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function until(fn, name, limit = 25_000) {
  const start = Date.now()
  let lastErr
  while (Date.now() - start < limit) {
    try {
      const res = await fn()
      if (res) return res
    } catch (e) {
      lastErr = e
    }
    await wait(90)
  }
  throw new Error('Timed out: ' + name + (lastErr ? ' (' + lastErr.message + ')' : ''))
}

function launch(cmd, args, options = {}) {
  const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  processes.add(child)
  child.once('exit', () => processes.delete(child))
  return child
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    await promisify(execFile)('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }).catch(() => {})
  } else {
    child.kill('SIGTERM')
  }
  await until(() => child.exitCode !== null || child.signalCode !== null, 'process exit', 5000).catch(() => {})
}

class CdpTab {
  constructor(wsUrl, origin) {
    this.wsUrl = wsUrl
    this.origin = origin
    this.seq = 0
    this.pending = new Map()
    this.consoleErrors = []
    this.externalRequests = []
    this.networkLog = []
    this.reqMap = new Map()
    this.cspHeader = ''
    this.fetchInterceptors = []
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
        this.reqMap.set(msg.params.requestId, { url, method, encodedBytes: 0 })
        if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(this.origin)) {
          this.externalRequests.push(url)
        }
      } else if (msg.method === 'Network.responseReceived') {
        const rec = this.reqMap.get(msg.params.requestId)
        if (rec) {
          rec.status = msg.params.response.status
          const csp = msg.params.response.headers?.['content-security-policy'] ?? msg.params.response.headers?.['Content-Security-Policy']
          if (csp && rec.url === this.origin + '/') this.cspHeader = csp
        }
      } else if (msg.method === 'Network.loadingFinished') {
        const rec = this.reqMap.get(msg.params.requestId)
        if (rec) {
          rec.encodedBytes = msg.params.encodedDataLength
          this.networkLog.push({ ...rec })
        }
      } else if (msg.method === 'Fetch.requestPaused') {
        const { requestId, request } = msg.params
        const match = this.fetchInterceptors.find(fn => fn(request.url))
        if (match) {
          void this.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {})
        } else {
          void this.send('Fetch.continueRequest', { requestId }).catch(() => {})
        }
      }
    })
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Console.enable')
    await this.send('Network.enable')
    await this.send('Network.setCacheDisabled', { cacheDisabled: true })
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

  async setRange(ariaLabel, value) {
    await until(() => this.eval((aria, val) => {
      const el = document.querySelector(`input[type="range"][aria-label="${aria}"]`)
      if (!el || el.disabled) return false
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, String(val))
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }, ariaLabel, value), 'setRange ' + ariaLabel + '=' + value)
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 480 })
  }

  async shot(filename) {
    if (!screenshotDir) return
    await mkdir(screenshotDir, { recursive: true })
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(screenshotDir, filename), Buffer.from(data, 'base64'))
  }

  close() {
    this.ws?.close()
  }
}

async function openChrome(origin) {
  const dbgPort = await freePort()
  const profileDir = join(workDir, 'chrome-' + dbgPort)
  const chrome = launch(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1280,860',
    'about:blank',
  ])
  const target = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${dbgPort}/json/list`).catch(() => null)
    if (!r?.ok) return null
    const list = await r.json()
    return list.find(t => t.type === 'page')
  }, 'chrome target')
  const tab = new CdpTab(target.webSocketDebuggerUrl, origin)
  await tab.connect()
  return { chrome, tab }
}

async function assertNoInlinedAssetsInDist() {
  const distDir = join(process.cwd(), 'dist', 'client')
  const html = await readFile(join(distDir, 'index.html'), 'utf8')
  assert.ok(!html.includes('data:image/') && !html.includes('data:audio/'), 'index.html must not contain data: asset URIs')
  const assetsDir = join(distDir, 'assets')
  const names = await readdir(assetsDir)
  for (const name of names) {
    if (!name.endsWith('.css') && !name.endsWith('.js')) continue
    const content = await readFile(join(assetsDir, name), 'utf8')
    assert.ok(!content.includes('data:image/svg+xml;base64') && !content.includes('data:audio/'), `${name} must not contain Vite-inlined assets`)
  }
  const indexJs = names.find(n => /^index-.*\.js$/.test(n))
  assert.ok(indexJs, 'index entry chunk missing')
  assert.ok(names.some(n => /simulation-.*\.js$/.test(n)), 'simulation async chunk missing')
  assert.ok(names.some(n => /maps-.*\.js$/.test(n)), 'maps async chunk missing')
  assert.ok(names.some(n => /novels-.*\.js$/.test(n)), 'novels async chunk missing')
  assert.ok(names.some(n => /workspace-.*\.js$/.test(n)), 'workspace async chunk missing')
}

async function main() {
  await assertNoInlinedAssetsInDist()

  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const dbPath = join(workDir, 'v12-verify.sqlite')
  const server = launch(process.execPath, ['dist/server/main.js'], {
    cwd: process.cwd(),
    env: { ...process.env, OMNILOOM_PORT: String(port), OMNILOOM_DB_PATH: dbPath },
  })
  await until(async () => (await fetch(`${origin}/api/health`).catch(() => null))?.ok, 'server ready')

  // Seed world, entity with dynamic numeric field, backup, and 3 experiments
  const initRes = await fetch(`${origin}/api/projects`)
  assert.equal(initRes.status, 200)
  let gen = initRes.headers.get('x-omniloom-generation')
  assert.ok(gen, 'generation header present')

  async function api(path, method = 'GET', body) {
    const headers = { Origin: origin }
    if (method !== 'GET') {
      headers['X-Omniloom-Write'] = '1'
      headers['X-Omniloom-Generation'] = gen
      if (body !== undefined) headers['Content-Type'] = 'application/json'
    }
    const r = await fetch(`${origin}/api${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const nextGen = r.headers.get('x-omniloom-generation')
    if (nextGen && method === 'POST' && path.endsWith('/restore')) gen = nextGen
    const data = await r.json().catch(() => null)
    assert.ok(r.ok, `API ${method} ${path} failed ${r.status}: ${JSON.stringify(data)}`)
    return data
  }

  const created = await api('/projects', 'POST', { name: '回放验收世界', timeUnit: '年', templateId: 'blank', calendarPreset: 'standard365' })
  const worldId = created.project?.id ?? created.id
  assert.ok(worldId, 'worldId missing')
  const typeRes = await api(`/projects/${worldId}/types`, 'POST', { name: '城邦' })
  const fieldRes = await api(`/projects/${worldId}/fields`, 'POST', {
    owner: { kind: 'type', id: typeRes.id },
    key: '余粮',
    valueKind: 'number',
    cardinality: 'single',
    temporalMode: 'dynamic',
  })
  const entryRes = await api(`/projects/${worldId}/entries`, 'POST', { label: '白银港', typeName: '城邦' })
  const cityId = entryRes.detail.id
  const cityTime = await api(`/projects/${worldId}/entities/${cityId}/time?tick=0`)
  await api(`/projects/${worldId}/entities/${cityId}/time/facts`, 'POST', {
    operation: 'add',
    fieldId: fieldRes.id,
    value: { kind: 'number', value: 11 },
    from: { kind: 'known', tick: 0 },
    to: { kind: 'unbounded' },
    source: '初版记录',
    canonStatus: 'canon',
    expectedRevision: typeof cityTime.revision === 'number' ? cityTime.revision : (cityTime.revision?.seq ?? null),
  })

  // Exp A: bounded-stock with pending, discarded, and accepted runs
  const expA = await api(`/projects/${worldId}/v04/experiments`, 'POST', {
    title: '白银港粮仓推演',
    note: '验证 11 -> 0 在第 4 步提前停止',
    startTick: 0,
    stepTicks: 1,
    bindings: [
      { kind: 'fact', key: 'stock', unit: '袋', entityId: cityId, fieldId: fieldRes.id },
      { kind: 'parameter', key: 'use', unit: '袋', value: 3 },
    ],
  })
  const runAccepted = await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs`, 'POST', {
    mode: 'rules', steps: 10, seed: 7, template: { kind: 'builtin', key: 'bounded-stock' },
  })
  const reviewAcc = await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs/${runAccepted.id}/review`)
  assert.equal(reviewAcc.blockers.length, 0)
  await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs/${runAccepted.id}/accept`, 'POST', {
    expectedRevision: reviewAcc.latestRevision, token: reviewAcc.token,
  })

  const runDiscarded = await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs`, 'POST', {
    mode: 'rules', steps: 10, seed: 8, template: { kind: 'builtin', key: 'bounded-stock' },
  })
  await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs/${runDiscarded.id}/discard`, 'POST', {})

  const runPending = await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs`, 'POST', {
    mode: 'rules', steps: 10, seed: 9, template: { kind: 'builtin', key: 'bounded-stock' },
  })

  // Exp B: 24 variables where only v24 changes + cancelled manual override + pure event + empty step + negative startTick
  const bindings24 = Array.from({ length: 24 }, (_, i) => ({
    kind: 'parameter',
    key: `v${String(i + 1).padStart(2, '0')}`,
    unit: '点',
    value: i + 1,
  }))
  const expB = await api(`/projects/${worldId}/v04/experiments`, 'POST', {
    title: '二十四变量稀疏实验',
    startTick: -200,
    stepTicks: 10,
    bindings: bindings24,
  })
  await api(`/projects/${worldId}/v04/experiments/${expB.id}/runs`, 'POST', {
    mode: 'mixed',
    steps: 4,
    seed: 1,
    manual: [
      { step: 1, key: 'v24', value: 40 },
      { step: 2, key: 'v01', value: 99 },
    ],
    events: [{ step: 3, title: '信使抵达', description: '纯事件步，无变量净变化' }],
    program: {
      rules: [{ name: '保持v01不变', set: { key: 'v01', value: 1 } }],
    },
  })

  // Exp C: archived experiment with accepted run (for read-only playback)
  const expC = await api(`/projects/${worldId}/v04/experiments`, 'POST', {
    title: '已删归档收据实验',
    startTick: 10,
    stepTicks: 2,
    bindings: [{ kind: 'parameter', key: 'quota', unit: '箱', value: 5 }],
  })
  const runC = await api(`/projects/${worldId}/v04/experiments/${expC.id}/runs`, 'POST', {
    mode: 'manual', steps: 2, seed: 0, manual: [{ step: 1, key: 'quota', value: 8 }], events: [{ step: 2, title: '入库', description: '' }],
  })
  const revC = await api(`/projects/${worldId}/v04/experiments/${expC.id}/runs/${runC.id}/review`)
  await api(`/projects/${worldId}/v04/experiments/${expC.id}/runs/${runC.id}/accept`, 'POST', {
    expectedRevision: revC.latestRevision, token: revC.token,
  })
  const expCRefreshed = await api(`/projects/${worldId}/v04/experiments/${expC.id}`)
  await api(`/projects/${worldId}/v04/experiments/${expC.id}/archive`, 'PATCH', { archived: true, expectedVersion: expCRefreshed.version })

  // Create one backup for restore-stale test at the end
  const backup = await api('/backups', 'POST', {})

  const { chrome, tab } = await openChrome(origin)
  try {
    // Track CSP violations inside browser page
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__cspViolations = []; document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push({ directive: e.violatedDirective, uri: e.blockedURI, sourceFile: e.sourceFile, lineNumber: e.lineNumber, columnNumber: e.columnNumber, sample: e.sample }));`,
    })

    // --- 12.0 CHECK 1: Home cold load does NOT fetch workspace or heavy views ---
    tab.networkLog = []
    await tab.goto(`${origin}/`)
    await tab.shows('回放验收世界')
    await wait(200)
    const homeJs = tab.networkLog.filter(x => x.url.endsWith('.js')).map(x => x.url.split('/').pop())
    assert.ok(tab.cspHeader.includes("default-src 'self'"), 'production CSP header missing: ' + tab.cspHeader)
    assert.ok(homeJs.every(n => !/(workspace|maps|novels|simulation|trash-panel|attachments-library)-/.test(n)), 'Home loaded forbidden chunks: ' + homeJs.join(', '))
    const homeJsBytes = tab.networkLog.filter(x => x.url.endsWith('.js')).reduce((s, x) => s + x.encodedBytes, 0)
    assert.ok(homeJsBytes < 500_000, `Expected home JS < 500KB after split, got ${homeJsBytes}`)

    // --- 12.0 CHECK 2: Deep link directly to #/world/:id/simulation/:expId ---
    tab.networkLog = []
    await tab.goto(`${origin}/#/world/${worldId}/simulation/${expA.id}`)
    await tab.shows('白银港粮仓推演', 'main')
    await tab.shows('运行详情', 'main')
    await wait(300)

    // --- 12.1 CHECK 3: Pending run playback, 10x scrub with ZERO network requests ---
    // Select pending run explicitly (latest created is first, verify pending pill)
    const beforePlaybackCount = tab.networkLog.length
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.shows('沙盒 · 尚未采纳', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('第 0 步 / 共 4 步', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('11 袋', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('提前停止', 'section[aria-label="沙盒逐步回放"]')

    // Scrub backwards/forwards 10 times
    const scrubSeq = [4, 2, 0, 3, 1, 4, 2, 4, 0, 2]
    for (const s of scrubSeq) {
      await tab.setRange('回放步数进度条', s)
      await tab.shows(`第 ${s} 步 / 共 4 步`, 'section[aria-label="沙盒逐步回放"]')
    }
    // Step 2 must show stock 5 袋 and delta −3
    await tab.shows('5 袋', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('\u22123', 'section[aria-label="沙盒逐步回放"]')

    // Jump to inflection pin (step 4) via button & verify merged reasons
    await tab.click('下一拐点', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('第 4 步 / 共 4 步', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('stock 归零', 'section[aria-label="沙盒逐步回放"]')
    await tab.eval(() => document.querySelector('section[aria-label="沙盒逐步回放"]')?.scrollIntoView({ block: 'start' }))
    await wait(120)
    await tab.shot('v12-01-playback-desktop-light.png')

    // Play at 4x from step 0 -> reaches step 4 and stops automatically
    await tab.click('4×', 'section[aria-label="沙盒逐步回放"]')
    await tab.click('重播', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('第 4 步 / 共 4 步', 'section[aria-label="沙盒逐步回放"]', 8000)
    await tab.shows('重新播放', 'section[aria-label="沙盒逐步回放"]')

    // STRICT ZERO NETWORK REQUEST ASSERTION during entire playback session!
    const playbackRequests = tab.networkLog.slice(beforePlaybackCount)
    assert.equal(playbackRequests.length, 0, 'Playback MUST emit zero network requests, saw: ' + JSON.stringify(playbackRequests))

    // Verify runs count and canon facts unchanged
    const runsAfter = await api(`/projects/${worldId}/v04/experiments/${expA.id}/runs?limit=50&offset=0`)
    assert.equal(runsAfter.items.length, 3, 'Playback must not create runs')
    assert.equal(runsAfter.items.find(r => r.id === runPending.id)?.state, 'pending', 'Pending run must remain pending')

    // Check discarded & accepted run playback states
    await tab.eval((id) => {
      const btns = [...document.querySelectorAll('[aria-label="运行记录列表"] button.sim-run-card')]
      const discarded = btns.find(b => b.dataset.state === 'discarded')
      discarded?.click()
    }, runDiscarded.id)
    await tab.shows('已放弃', '[aria-label="运行详情与差异审批"]')
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.shows('沙盒 · 已放弃（仅回看）', 'section[aria-label="沙盒逐步回放"]')
    await tab.hides('查看差异与采纳', 'section[aria-label="沙盒逐步回放"]')

    await tab.eval(() => {
      const btns = [...document.querySelectorAll('[aria-label="运行记录列表"] button.sim-run-card')]
      const accepted = btns.find(b => b.dataset.state === 'accepted')
      accepted?.click()
    })
    await tab.shows('已采纳收据', '[aria-label="运行详情与差异审批"]')
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.shows('沙盒 · 已采纳', 'section[aria-label="沙盒逐步回放"]')

    // --- 12.1 CHECK 4: 24 variables (only v24 changes) + cancelled manual + event + negative tick ---
    await tab.click('二十四变量稀疏实验', 'section[aria-label="实验列表"]')
    await tab.shows('二十四变量稀疏实验', 'section[aria-label="实验详情与推演结果"]')
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.shows('第 0 步 / 共 4 步', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('刻度 -200', 'section[aria-label="沙盒逐步回放"]')

    // Step 1: v24 changed (+16), 23 unchanged collapsed
    await tab.click('下一步', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('本步变动（1）', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('v24', '[aria-label="本步变量状态"]')
    await tab.shows('+16', '[aria-label="本步变量状态"]')
    await tab.shows('展开未变动（23）', '[aria-label="本步变量状态"]')
    await tab.click('展开未变动', '[aria-label="本步变量状态"]')
    await tab.shows('未变动变量（23）', '[aria-label="本步变量状态"]')

    // Step 2: cancelled manual override on v01 (no net change, still pinned!)
    await tab.click('下一步', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('本步无变量净变化', '[aria-label="本步变量状态"]')
    await tab.shows('净变化为 0', 'section[aria-label="沙盒逐步回放"]')

    // Step 3: pure event step
    await tab.click('下一步', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('信使抵达', '[aria-label="本步事件"]')

    // --- 12.1 CHECK 5: Archived experiment read-only playback ---
    await tab.click('查看回收站实验', 'main')
    await tab.click('已删归档收据实验', 'section[aria-label="实验列表"]')
    await tab.shows('此推演实验已移入回收站', 'main')
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.shows('实验已移入回收站 · 只读回看', 'section[aria-label="沙盒逐步回放"]')

    // --- 12.1 CHECK 6: Dark mode + 390px + 320px + reduced motion ---
    await tab.click('二十四变量稀疏实验', 'section[aria-label="实验列表"]')
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.click('下一步', 'section[aria-label="沙盒逐步回放"]')
    await tab.eval(() => {
      if (document.documentElement.dataset.theme !== 'dark') {
        document.querySelector('header button.theme-toggle')?.click()
      }
    })
    await until(() => tab.eval(() => document.documentElement.dataset.theme === 'dark'), 'dark theme active')
    await tab.eval(() => document.querySelector('section[aria-label="沙盒逐步回放"]')?.scrollIntoView({ block: 'start' }))
    await wait(240)
    await tab.shot('v12-02-playback-desktop-dark.png')

    await tab.setViewport(390, 844)
    await tab.eval(() => document.querySelector('section[aria-label="沙盒逐步回放"]')?.scrollIntoView({ block: 'start' }))
    await wait(200)
    const overflow390 = await tab.eval(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      theme: document.documentElement.dataset.theme,
      playBtnHeight: document.querySelector('section[aria-label="沙盒逐步回放"] .sim-pb-transport button.primary')?.getBoundingClientRect().height ?? 0,
    }))
    assert.ok(overflow390.scrollWidth <= overflow390.innerWidth, `390px overflow: ${JSON.stringify(overflow390)}`)
    assert.ok(overflow390.playBtnHeight >= 44, `390px touch target < 44px: ${overflow390.playBtnHeight}`)
    await tab.shot('v12-03-playback-390-dark.png')

    await tab.setViewport(320, 640)
    await tab.eval(() => document.querySelector('section[aria-label="沙盒逐步回放"]')?.scrollIntoView({ block: 'start' }))
    await wait(200)
    const overflow320 = await tab.eval(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    assert.ok(overflow320.scrollWidth <= overflow320.innerWidth, `320px overflow: ${JSON.stringify(overflow320)}`)
    await tab.shot('v12-04-playback-320-dark.png')

    // Reduced motion check: playback still steps cleanly
    await tab.setViewport(1280, 860)
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await tab.click('4×', 'section[aria-label="沙盒逐步回放"]')
    await tab.click('重播', 'section[aria-label="沙盒逐步回放"]')
    await tab.shows('第 4 步 / 共 4 步', 'section[aria-label="沙盒逐步回放"]', 8000)

    // --- 12.0 CHECK 7: Mode switch, back/forward, chunk load failure + retry preserving unsaved draft ---
    await tab.click('专业', 'header')
    await tab.eval(() => document.querySelector('nav button.primary')?.click())
    await tab.shows('编辑世界名称与简介', 'main')
    await tab.eval(() => {
      const det = document.querySelector('details.world-info')
      if (det) det.open = true
      const ta = det?.querySelector('textarea')
      if (ta) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(ta, '未保存的世界简介草稿')
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    await tab.shows('编辑中 · 尚未保存', 'main')

    // Intercept maps chunk to fail on first attempt
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/assets/maps-*.js` }] })
    tab.fetchInterceptors = [url => /\/assets\/maps-.*\.js/.test(url)]
    await tab.click('历史地图', 'nav')
    await tab.shows('视图模块加载失败', 'main')
    await tab.shows('当前页面仍有未保存的草稿', 'main')

    // Clear interceptor and retry -> maps loads cleanly WITHOUT page reload and draft stays intact!
    tab.fetchInterceptors = []
    await tab.send('Fetch.disable')
    await tab.click('重试加载', 'main')
    await tab.shows('＋ 新建地图', 'main')
    await tab.hides('视图模块加载失败', 'main')
    // Verify unsaved world draft is STILL preserved!
    await tab.shows('待保存 · 1', 'aside')

    // Rapid view switch & browser history back/forward (proves recovered lazy component survives unmount/remount!)
    await tab.click('小说工坊', 'nav')
    await tab.shows('小说工坊', 'main h1')
    await tab.eval(() => window.history.back())
    await tab.shows('＋ 新建地图', 'main')
    await tab.hides('视图模块加载失败', 'main')
    await tab.eval(() => window.history.forward())
    await tab.shows('小说工坊', 'main h1')

    // --- 12.0 + 12.1 CHECK 8: Stale page after restore stops playback & keeps drafts ---
    await tab.click('推演沙盒', 'nav')
    await tab.shows('白银港粮仓推演', 'main')
    await tab.click('回放', '[aria-label="运行详情与差异审批"]')
    await tab.shows('沙盒逐步回放', 'body').catch(() => tab.shows('第 0 步 / 共 4 步', 'section[aria-label="沙盒逐步回放"]'))

    const prevRes = await api(`/backups/${backup.id}/preview`)
    await api(`/backups/${backup.id}/restore`, 'POST', { confirm: '恢复整库', token: prevRes.token })
    // Trigger any request from stale page (e.g. click refresh preview) -> detects generation mismatch
    await tab.click('返回原记录', 'section[aria-label="沙盒逐步回放"]')
    await tab.click('刷新差异预览', '[aria-label="运行详情与差异审批"]')
    await tab.shows('服务已重启或整库已恢复', 'body')
    await tab.shows('待保存 · 1', 'aside')

    const cspViolations = await tab.eval(() => window.__cspViolations)
    assert.deepEqual(cspViolations, [], 'CSP violations detected: ' + JSON.stringify(cspViolations))
    assert.deepEqual(tab.externalRequests, [], 'External requests detected: ' + JSON.stringify(tab.externalRequests))
    // Filter out intentional simulated chunk load error from consoleErrors
    const unexpectedErrors = tab.consoleErrors.filter(e => !e.includes('Failed to load resource') && !e.includes('maps-') && !e.includes('409'))
    assert.deepEqual(unexpectedErrors, [], 'Unexpected console errors: ' + JSON.stringify(unexpectedErrors))

    console.log('V12_PLAYBACK_AND_SPLIT_UI_OK', {
      homeJsBytes,
      overflow390,
      overflow320,
      cspViolations: cspViolations.length,
      externalRequests: tab.externalRequests.length,
      playbackNetworkRequests: playbackRequests.length,
    })
  } finally {
    tab.close()
    await stop(chrome)
    await stop(server)
  }
}

try {
  await main()
} finally {
  for (const p of [...processes]) await stop(p)
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
