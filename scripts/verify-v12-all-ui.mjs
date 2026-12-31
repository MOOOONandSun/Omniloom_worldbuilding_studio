import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const chromePath = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(Boolean)

const shotDir = process.env.OMNILOOM_VERIFY_SHOT_DIR || ''
const tmpRoot = process.env.OMNILOOM_TMP_DIR
  || (existsSync('D:\\Omniloom-Work\\tmp') ? 'D:\\Omniloom-Work\\tmp' : tmpdir())
await mkdir(tmpRoot, { recursive: true })
const workDir = await mkdtemp(join(tmpRoot, 'omniloom-v12-joint-'))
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
    this.fetchHandler = null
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
      if (msg.method === 'Fetch.requestPaused' && this.fetchHandler) {
        void this.fetchHandler(msg.params)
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

  async fillInputByLabel(labelText, value, scope = 'body') {
    await until(() => this.eval((lbl, val, s) => {
      const root = document.querySelector(s)
      if (!root) return false
      const labels = [...root.querySelectorAll('label')]
      const target = labels.find(el => el.innerText.includes(lbl))
      const box = target?.querySelector('input, textarea, select')
      if (!box || box.disabled) return false
      const proto = box instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : box instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(box, val)
      box.dispatchEvent(new Event(box instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
      return true
    }, labelText, value, scope), 'fill label ' + labelText)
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
const publicPort = await freePort()
const debugPort = await freePort()
const origin = `http://127.0.0.1:${appPort}`
const publicOrigin = `http://127.0.0.1:${publicPort}`
const dbPath = join(workDir, 'omniloom.sqlite')
const spacesDir = join(workDir, 'public-spaces')
await mkdir(spacesDir, { recursive: true })

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
const localEnv = { ...cleanEnv, OMNILOOM_PORT: String(appPort), OMNILOOM_DB_PATH: dbPath }
const publicEnv = {
  ...cleanEnv,
  OMNILOOM_PORT: String(publicPort),
  OMNILOOM_PUBLIC_MODE: 'custom',
  OMNILOOM_PUBLIC_ORIGIN: publicOrigin,
  OMNILOOM_SPACES_DIR: spacesDir,
  OMNILOOM_INVITE_CODES: '甲空间:v12-alpha-space,乙空间:v12-beta-space',
}

const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: localEnv })
const publicServer = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: publicEnv })

let generation = await until(async () => {
  const res = await fetch(origin + '/api/projects')
  return res.ok ? res.headers.get('x-omniloom-generation') : null
}, 'local server health')

await until(async () => {
  const res = await fetch(publicOrigin + '/api/session')
  return res.ok
}, 'public server health')

const chrome = launch(chromePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1280,860', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(workDir, 'chrome-v12-joint')}`, 'about:blank',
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
  const nextGen = res.headers.get('x-omniloom-generation')
  if (nextGen) generation = nextGen
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`)
  return json
}

async function rawLocalApi(urlPath, method = 'GET', body) {
  const headers = { 'X-Omniloom-Write': '1', 'X-Omniloom-Generation': generation, Origin: origin }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(origin + urlPath, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const nextGen = res.headers.get('x-omniloom-generation')
  if (nextGen) generation = nextGen
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

try {
  // Seed world with single-level year calendar for clean gap checks
  const created = await api('', 'POST', { name: 'V1.2 全量验收界', summary: '合成测试世界', timeUnit: '年', templateId: 'blank', calendarPreset: 'single' })
  const pid = created.id
  const p = '/' + pid

  // === 1. Home: 12.5 Real Storage Usage API (collapsed = 0, expand = 1, manual refresh, attachment lifecycle, lock degrade, PREVIEW_CHANGED, 安全副本) ===
  await tab.goto(origin + '/')
  await tab.shows('V1.2 全量验收界')
  await wait(160)
  const usageBeforeOpen = tab.allRequests.filter(r => r.url.includes('/api/storage/usage'))
  assert.equal(usageBeforeOpen.length, 0, 'Collapsed backup panel MUST NOT call /api/storage/usage')

  await tab.click('备份、恢复与导入导出', 'body', 'summary')
  await tab.shows('空间占用与维护指引', '.backup-panel')
  await tab.shows('本机磁盘库', '.storage-overview-section')
  await tab.shows('主库文件', '.storage-overview-section')
  await tab.shows('未生成', '.storage-overview-section')
  await tab.shows('库内可复用空闲页', '.storage-overview-section')
  await tab.shows('项目表记录合计', '.storage-overview-section')
  await tab.shows('V1.2 全量验收界', '.storage-project-table')

  const usageAfterOpen = tab.allRequests.filter(r => r.url.includes('/api/storage/usage'))
  assert.equal(usageAfterOpen.length, 1, 'Expanding panel should issue exactly 1 GET /api/storage/usage')
  assert.equal(usageAfterOpen[0].method, 'GET')
  assert.equal(new URL(usageAfterOpen[0].url).search, '', '/api/storage/usage MUST carry zero query parameters')

  // Verify honest terminology & zero online compaction button
  const storageText = await tab.eval(() => document.querySelector('.storage-overview-section')?.innerText ?? '')
  assert.equal(storageText.includes('可释放磁盘空间'), false, 'Must not label reusable pages as 可释放磁盘空间')
  assert.equal(storageText.includes('资料条数'), false, 'Must not label project records as 资料条数')
  assert.equal(storageText.includes('归档'), false, 'Storage UI must not contain 归档')
  assert.equal(storageText.includes('恢复前副本'), false, 'Must not contain old label 恢复前副本')
  await tab.click('本机停服整理数据库指引', '.storage-overview-section', 'summary')
  await tab.shows('node scripts/maintain-storage.mjs --check', '.storage-overview-section')
  await tab.shows('3 倍再加 1 MiB', '.storage-overview-section')

  // Verify legacy 404 fallback hides storage breakdown cleanly while preserving export preview & backups
  tab.fetchHandler = async params => {
    await tab.send('Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: 404,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify({ code: 'NOT_FOUND', message: 'Not Found' })).toString('base64'),
    })
  }
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*api/storage/usage*' }] })
  await tab.click('刷新容量分析', '.storage-overview-section')
  await tab.shows('旧版服务', '.storage-overview-section')
  await tab.shows('当前服务版本暂未提供只读空间分析', '.storage-overview-section')
  await tab.hides('主库文件', '.storage-overview-section')
  await tab.send('Fetch.disable')
  tab.fetchHandler = null
  await tab.click('刷新容量分析', '.storage-overview-section')
  await tab.shows('本机磁盘库', '.storage-overview-section')

  // Attachment lifecycle: upload 128 KiB -> archive -> permanent delete -> manual refresh (must NOT call /api/backups)
  const attBytes = 128 * 1024
  const att = await api(`${p}/v05/attachments`, 'POST', {
    ownerType: 'world', role: 'attachment',
    filename: 'v12-storage-sample.txt', description: '容量验收附件', mime: 'text/plain',
    contentBase64: Buffer.alloc(attBytes, 65).toString('base64'),
  })
  const backupsReqBeforeRefresh = tab.allRequests.filter(r => r.url.includes('/api/backups')).length
  await tab.click('刷新容量分析', '.storage-overview-section')
  await tab.shows('1 份 · 128 KB', '.storage-overview-section')
  await tab.shows('0 份 · 0 B', '.storage-overview-section')
  assert.equal(
    tab.allRequests.filter(r => r.url.includes('/api/backups')).length,
    backupsReqBeforeRefresh,
    'Manual storage refresh MUST NOT call /api/backups',
  )

  // Archive attachment -> archivedCount/bytes updates
  await api(`${p}/v05/attachments/${att.id}/archive`, 'PATCH', { archived: true, expectedVersion: att.version })
  await tab.click('刷新容量分析', '.storage-overview-section')
  await tab.shows('1 份 · 128 KB', '.storage-overview-section')
  await tab.shows('回收站 1 份（128 KB）', '.storage-project-table')

  // Permanently delete attachment -> attachments back to 0, SQLite freelist reusable pages > 0!
  await api(`${p}/v05/attachments/${att.id}?expectedVersion=${att.version + 1}`, 'DELETE')
  await tab.click('刷新容量分析', '.storage-overview-section')
  await tab.shows('0 份 · 0 B', '.storage-overview-section')
  const freelistText = await tab.eval(() => {
    const dts = [...document.querySelectorAll('.storage-overview-section dt')]
    const dt = dts.find(el => el.innerText.includes('库内可复用空闲页'))
    return dt?.nextElementSibling?.innerText ?? ''
  })
  assert.ok(!freelistText.startsWith('0 页'), 'Freelist should grow after purging 128 KiB attachment, got: ' + freelistText)

  // Real 409 STORAGE_USAGE_UNAVAILABLE degradation under external EXCLUSIVE lock + clean recovery
  const locker = new DatabaseSync(dbPath)
  try {
    locker.exec('BEGIN EXCLUSIVE')
    await tab.click('刷新容量分析', '.storage-overview-section')
    await tab.shows('暂时无法统计空间占用', '.storage-overview-section')
  } finally {
    try { locker.exec('ROLLBACK') } catch {}
    locker.close()
  }
  await tab.click('刷新容量分析', '.storage-overview-section')
  await tab.shows('本机磁盘库', '.storage-overview-section')
  await tab.hides('暂时无法统计空间占用', '.storage-overview-section')

  // Backup + PREVIEW_CHANGED (clear confirmation, never auto-restore) + 安全副本 copy verification!
  await tab.click('创建整库备份', '.backup-panel')
  await tab.shows('手动备份', '.backup-panel')
  await tab.click('预览恢复范围', '.backup-entry')
  await tab.shows('确认恢复整库', '.backup-preview')
  // Create a second world out-of-band to stale the preview!
  const tempWorld = await api('', 'POST', { name: '预览后新增世界', summary: '', timeUnit: '年', templateId: 'blank', calendarPreset: 'single' })
  await tab.fillInputByLabel('输入“恢复整库”确认覆盖', '恢复整库', '.backup-preview')
  await tab.click('确认恢复整库', '.backup-preview')
  await tab.shows('已自动重新生成恢复预览', '.backup-panel')
  // Confirmation input must have been cleared and tempWorld must STILL exist!
  const confirmVal = await tab.eval(() => document.querySelector('.backup-preview input')?.value ?? 'MISSING')
  assert.equal(confirmVal, '', '409 PREVIEW_CHANGED must clear confirmation input')
  const worldsAfterStale = await api('')
  assert.ok(worldsAfterStale.some(w => w.id === tempWorld.id), '409 PREVIEW_CHANGED must NOT auto-execute restore')
  // Now re-type confirmation and actually restore -> safety backup MUST be labeled 安全副本!
  // Open Tab 2 with storage panel expanded + unsaved world name draft to verify 409 RESTORED clears stale usage without losing draft!
  const tab2Target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
  const tab2 = new CdpTab(tab2Target.webSocketDebuggerUrl, origin)
  await tab2.connect()
  try {
    await tab2.goto(origin + '/')
    await tab2.shows('V1.2 全量验收界')
    await tab2.fillInputByLabel('世界名称', '二号页珍贵草稿', '.start')
    await tab2.click('备份、恢复与导入导出', 'body', 'summary')
    await tab2.shows('本机磁盘库', '.storage-overview-section')

    await tab.fillInputByLabel('输入“恢复整库”确认覆盖', '恢复整库', '.backup-preview')
    await tab.click('确认恢复整库', '.backup-preview')
    await tab.shows('已自动留存安全副本', '.backup-panel')
    await tab.shows('安全副本', '.backup-entry')
    // Same-tab restore must also refresh export preview automatically (never leave 暂未获取)
    await tab.hides('暂未获取', '.storage-ref-band')
    const panelTextAfterRestore = await tab.eval(() => document.querySelector('.backup-panel')?.innerText ?? '')
    assert.equal(panelTextAfterRestore.includes('恢复前副本'), false, 'Backup panel must replace 恢复前副本 with 安全副本')

    // Tab 2 must preserve draft AND clear stale storage usage immediately!
    await tab2.shows('空间统计已过期', '.storage-overview-section')
    await tab2.hides('本机磁盘库', '.storage-overview-section')
    const tab2Draft = await tab2.eval(() => document.querySelector('.start-line input')?.value)
    assert.equal(tab2Draft, '二号页珍贵草稿', 'Tab 2 draft must survive restore while stale storage usage clears')
  } finally {
    tab2.close()
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${tab2Target.id}`).catch(() => {})
  }
  // Re-sync our helper's generation header after browser-initiated restore
  const genRes = await rawLocalApi('/api/projects')
  assert.equal(genRes.status, 200)

  // Open 12.4 FeedbackPicker & capture desktop screenshot of 12.5 storage usage + feedback picker
  await tab.eval(() => document.querySelector('button.feedback-trigger')?.click())
  await tab.shows('程序化微音效', '.feedback-menu')
  await tab.click('已静音', '.feedback-menu')
  await tab.shows('已开启', '.feedback-menu')
  await tab.click('试听落点', '.feedback-menu')
  await tab.click('试听连线', '.feedback-menu')
  await tab.click('试听完成', '.feedback-menu')
  await tab.click('减少动态效果', '.feedback-menu')
  assert.equal(await tab.eval(() => document.documentElement.dataset.motion), 'reduce')
  await tab.eval(() => document.querySelector('.storage-overview-section')?.scrollIntoView({ behavior: 'instant', block: 'center' }))
  await wait(160)
  await tab.screenshot('v12-joint-01-storage-usage-desktop.png')
  // Restore defaults
  await tab.click('跟随系统', '.feedback-menu')
  await tab.click('已开启', '.feedback-menu')
  await tab.eval(() => document.querySelector('button.feedback-trigger')?.click())

  // === 1B. Public Mode Dual-Invite-Space Isolation + Local-Only Maintenance Guide Check ===
  const pubTargetResp = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })
  const pubTarget = await pubTargetResp.json()
  const pubTab = new CdpTab(pubTarget.webSocketDebuggerUrl, publicOrigin)
  await pubTab.connect()
  try {
    await pubTab.goto(publicOrigin + '/')
    await pubTab.shows('进入内测空间')
    await pubTab.fillInputByLabel('测试邀请码', 'v12-alpha-space', '.auth-form')
    await pubTab.click('进入测试空间', '.auth-form')
    await pubTab.shows('测试空间 · 甲空间')
    await pubTab.fillInputByLabel('世界名称', '甲空间界', '.start')
    await pubTab.click('创建世界观', '.start')
    await pubTab.shows('甲空间界')
    await pubTab.goto(publicOrigin + '/#/')
    await pubTab.shows('甲空间界', '.world-list')
    await pubTab.click('备份、恢复与导入导出', 'body', 'summary')
    await pubTab.shows('独立空间磁盘库', '.storage-overview-section')
    await pubTab.shows('甲空间界', '.storage-project-table')
    await pubTab.shows('离线停服整理仅适用于本机磁盘库', '.storage-overview-section')
    assert.equal(
      await pubTab.eval(() => !!document.querySelector('.storage-maintenance-checklist')),
      false,
      'Public mode MUST NOT show local CLI compaction checklist',
    )

    // Switch to Space Beta -> Space Alpha stats must be completely cleared!
    await pubTab.click('退出', 'header')
    await pubTab.shows('进入内测空间')
    await pubTab.fillInputByLabel('测试邀请码', 'v12-beta-space', '.auth-form')
    await pubTab.click('进入测试空间', '.auth-form')
    await pubTab.shows('测试空间 · 乙空间')
    await pubTab.click('备份、恢复与导入导出', 'body', 'summary')
    await pubTab.shows('独立空间磁盘库', '.storage-overview-section')
    await pubTab.shows('当前空间暂无世界观记录', '.storage-overview-section')
    const betaText = await pubTab.eval(() => document.querySelector('.storage-overview-section')?.innerText ?? '')
    assert.equal(betaText.includes('甲空间界'), false, 'Space Beta must NEVER display Space Alpha storage stats')
    assert.equal(pubTab.externalRequests.length, 0)
  } finally {
    pubTab.close()
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${pubTarget.id}`).catch(() => {})
  }

  // === 2. Enter World: 12.2 Chronicle Empty State ===
  await tab.goto(`${origin}/#/world/${pid}/timeline`)
  await tab.shows('记录第一件事', '.chronicle-empty')

  // === 3. 17.1 One-Sentence Wizard (Basic Mode Dual-City + NO_WRITABLE_OUTPUT + Caravan + Decimal Reject) + 17.3 Exact Handoff A/B ===
  await tab.goto(`${origin}/#/world/${pid}/simulation`)
  await tab.shows('30 秒试一试', '.sim-empty-try')

  // Ensure Basic mode for Dual-City Migration
  const isPro = await tab.eval(() => document.querySelector('.switch button:last-child')?.getAttribute('aria-pressed') === 'true')
  if (isPro) await tab.click('基础', '.switch')

  // Selecting preset + closing must produce ZERO write requests
  const reqCountBeforePreset = tab.allRequests.length
  await tab.click('双城迁徙', '.sim-empty-try')
  await tab.shows('一句话快速推演', '.sim-wiz-shell')
  await tab.click('取消', '.sim-wiz-shell')
  await tab.hides('一句话快速推演')
  await wait(120)
  const writesDuringCancel = tab.allRequests.slice(reqCountBeforePreset).filter(r => r.method !== 'GET')
  assert.equal(writesDuringCancel.length, 0, 'Selecting and canceling 30s preset must produce ZERO writes')

  // Re-open Dual-City Migration in Basic mode & run -> auto-opens playback with a=65, b=35!
  await tab.click('双城迁徙', '.sim-empty-try')
  await tab.shows('一句话快速推演', '.sim-wiz-shell')
  await tab.click('保存沙盒并运行', '.sim-wiz-shell')
  await tab.shows('返回原记录', 'section[aria-label="沙盒逐步回放"]')
  await tab.eval(() => {
    const rng = document.querySelector('input[aria-label="回放步数进度条"]')
    if (rng) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rng, '3')
      rng.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.shows('65 人', 'section[aria-label="沙盒逐步回放"]')
  await tab.shows('35 人', 'section[aria-label="沙盒逐步回放"]')
  // Return to approval area: pure parameter run MUST display 结果仅供沙盒查看 and NO accept button!
  await tab.click('返回原记录', 'section[aria-label="沙盒逐步回放"]')
  await tab.shows('结果仅供沙盒查看', '[aria-label="差异预览与审批"]')
  assert.equal(
    await tab.eval(() => document.querySelector('[aria-label="差异预览与审批"]')?.innerText.includes('确认采纳并写入世界线')),
    false,
    'NO_WRITABLE_OUTPUT run must NOT offer accept button',
  )

  // Verify decimal step rejection in normal run form (no silent truncation of 1.5 -> 1)
  await tab.click('▶ 启动新推演', '.sim-shell')
  await tab.fillInputByLabel('推演步数', '1.5', '[aria-label="配置新推演运行"]')
  await tab.click('开始离线推演', '[aria-label="配置新推演运行"]')
  await tab.shows('不能填写小数', '#error')
  await tab.click('取消', '[aria-label="配置新推演运行"]')

  // Caravan negative-inventory guard + Pro-mode cancel zero-writes + Step-2 failure retry without duplicating experiments
  await tab.click('专业', '.switch')
  await tab.click('30 秒试一试', '.sim-shell')
  await tab.shows('一句话快速推演', '.sim-wiz-shell')
  const proBeforeCancel = tab.allRequests.length
  await tab.click('粮仓消耗', '.sim-wiz-shell')
  await tab.click('取消', '.sim-wiz-shell')
  await tab.hides('一句话快速推演')
  await wait(100)
  assert.equal(tab.allRequests.slice(proBeforeCancel).filter(r => r.method !== 'GET').length, 0, 'Pro-mode wizard select + cancel must produce ZERO writes')

  // Step-2 422 rejection retains created experiment so retry reuses it (exp count increases by ONLY 1!)
  const expsBeforeCaravan = (await api(`${p}/v04/experiments?limit=50&offset=0`)).items.length
  await tab.click('30 秒试一试', '.sim-shell')
  await tab.click('商队损耗', '.sim-wiz-shell')
  await tab.fillByAria('行进站数', '25', '.sim-wiz-shell')
  await tab.shows('最多行进 20 站', '.sim-wiz-shell')
  await tab.fillByAria('行进站数', '5', '.sim-wiz-shell')

  let injectedStep2Failure = false
  tab.fetchHandler = async params => {
    if (!injectedStep2Failure && params.request.method === 'POST' && params.request.url.includes('/runs')) {
      injectedStep2Failure = true
      await tab.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 422,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ code: 'SIM_NUMERIC_VARIABLE', message: '模拟第二步运行参数校验拒绝' })).toString('base64'),
      })
      return
    }
    await tab.send('Fetch.continueRequest', { requestId: params.requestId })
  }
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*v04/experiments/*/runs*' }] })
  await tab.click('保存沙盒并运行', '.sim-wiz-shell')
  await tab.shows('重试运行（复用已建实验）', '.sim-wiz-shell')
  assert.equal(injectedStep2Failure, true, 'Expected one-shot Step 2 422 injection')
  await tab.send('Fetch.disable')
  tab.fetchHandler = null
  await tab.click('重试运行（复用已建实验）', '.sim-wiz-shell')
  await tab.shows('返回原记录', 'section[aria-label="沙盒逐步回放"]')
  const expsAfterCaravan = (await api(`${p}/v04/experiments?limit=50&offset=0`)).items.length
  assert.equal(expsAfterCaravan, expsBeforeCaravan + 1, 'Step-2 retry MUST reuse pending experiment instead of creating a duplicate')
  await tab.click('基础', '.switch')

  // Exact V1.2 handoff A/B fixture: startTick=37, stepTicks=5, bounded-stock rules vs sparse manual step=2 stock=6
  const expAB = await api(`${p}/v04/experiments`, 'POST', {
    title: '白银港粮仓 A/B',
    note: '',
    startTick: 37,
    stepTicks: 5,
    bindings: [
      { kind: 'parameter', key: 'stock', unit: '袋', value: 11 },
      { kind: 'parameter', key: 'use', unit: '袋', value: 3 },
    ],
  })
  await api(`${p}/v04/experiments/${expAB.id}/runs`, 'POST', {
    mode: 'rules', steps: 10, seed: 0, manual: [], events: [],
    template: { kind: 'builtin', key: 'bounded-stock' },
  })
  await api(`${p}/v04/experiments/${expAB.id}/runs`, 'POST', {
    mode: 'manual', steps: 6, seed: 0,
    manual: [{ step: 2, key: 'stock', value: 6 }],
    events: [],
  })
  await tab.goto(`${origin}/#/world/${pid}/simulation/${expAB.id}`)
  await tab.shows('白银港粮仓 A/B')
  await tab.shows('A/B 对比')
  await tab.click('A/B 对比')
  await tab.shows('两次推演 A/B 对照', '.sim-ab-panel')
  await tab.shows('首次分歧：刻度 42', '.sim-ab-panel')
  await tab.eval(() => {
    const rng = document.querySelector('input[aria-label="同步对比时间游标"]')
    if (rng) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rng, rng.max)
      rng.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.shows('无该步', '.sim-ab-panel')
  await tab.click('核验 A 复算', '.sim-ab-panel')
  await tab.shows('A 侧复算：一致', '.sim-ab-panel')
  await tab.eval(() => document.querySelector('.sim-ab-panel')?.scrollIntoView({ behavior: 'instant', block: 'start' }))
  await wait(160)
  await tab.screenshot('v12-joint-02-ab-compare.png')
  await tab.click('回到 A 侧原审批页', '.sim-ab-panel')
  await tab.hides('两次推演 A/B 对照')

  // === 4. 12.2 Chronicle Playback ===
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
  await tab.eval(() => document.querySelector('button.chronicle-heat-bucket.populated')?.click())
  await tab.shows('返回全览', '.chronicle-heatmap-wrap')
  await tab.click('返回全览', '.chronicle-heatmap-wrap')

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
  await tab.eval(() => {
    const inp = document.querySelector('.history-time input:not([type="checkbox"])')
    if (inp) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, '10')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await tab.click('查看此时刻', '.history-time')
  await tab.shows('苏禾', '[aria-label="关系明细"]')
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

  // B2 regression: clicking existing marker in normal mode selects it, never opens new marker form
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

  await tab.click('＋ 放大', '.map-toolbar')
  await tab.shows('125%', '.map-toolbar')
  await tab.click('适合窗口', '.map-toolbar')
  await tab.shows('100%', '.map-toolbar')
  await tab.click('拖拽调整标记', '.map-toolbar')
  const pinRect = await tab.eval(() => {
    const b = [...document.querySelectorAll('.map-viewport button.map-pin')].find(el => el.innerText.includes('周砚灯塔'))
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  const patchCountBeforeDrag = tab.allRequests.filter(r => r.method === 'PATCH' && r.url.includes('/markers/')).length
  await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pinRect.x, y: pinRect.y, button: 'left', clickCount: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pinRect.x + 60, y: pinRect.y - 40, button: 'left', buttons: 1 })
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pinRect.x + 60, y: pinRect.y - 40, button: 'left', clickCount: 1 })
  await tab.shows('调整位置草稿：周砚灯塔', '.map-drag-bar')
  assert.equal(tab.allRequests.filter(r => r.method === 'PATCH' && r.url.includes('/markers/')).length, patchCountBeforeDrag)
  await tab.click('保存位置', '.map-drag-bar')
  await tab.hides('调整位置草稿：周砚灯塔')
  assert.equal(tab.allRequests.filter(r => r.method === 'PATCH' && r.url.includes('/markers/')).length, patchCountBeforeDrag + 1)

  // B3 regression: 409 conflict side-by-side comparison preserves concurrent metadata edits on override
  const latestMap = await api(`${p}/v03/maps/${mapObj.id}`)
  const latestMkB = latestMap.layers[0].markers.find(m => m.id === mkB.id)
  assert.ok(latestMkB.x > 0.72, 'Persisted marker X should have moved right after drag save')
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

  await tab.click('事件牵连联动', '.map-toolbar')
  await tab.fillByAria('选择联动事件', evUnk.id, '.map-event-link-box')
  await tab.shows('时间待定，缺少确定时刻依据', '.map-event-link-box')
  await tab.fillByAria('选择联动事件', ev0a.id, '.map-event-link-box')
  await tab.shows('在图上有多个标记，请手动指定', '.map-event-link-box')
  await tab.shows('本图未定位的参与者（1）：苏禾', '.map-event-link-box')
  await tab.eval((id) => {
    const sel = document.querySelector('.map-arc-ambiguous select')
    if (sel) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, id)
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }, mkA1.id)
  await tab.shows('绘制临时牵连弧线 1 条', '.map-event-link-box')
  await tab.click('关闭事件牵连', '.map-toolbar')

  // === 7. Narrow Screen 390px & 320px Dark Mode Zero-Overflow (Storage Panel Open!) + Global Security Checks ===
  await tab.eval(() => {
    if (document.documentElement.dataset.theme !== 'dark') {
      document.querySelector('header button.theme-toggle')?.click()
    }
  })
  await tab.goto(origin + '/#/')
  await tab.shows('V1.2 全量验收界')
  await tab.click('备份、恢复与导入导出', 'body', 'summary')
  await tab.shows('本机磁盘库', '.storage-overview-section')
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await tab.eval(() => document.querySelector('.storage-overview-section')?.scrollIntoView({ behavior: 'instant', block: 'start' }))
  await wait(240)
  const ov390 = await tab.eval(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    theme: document.documentElement.dataset.theme,
    hasForbiddenArchiveWord: document.body.innerText.includes('归档'),
    hasLegacySafetyCopy: document.body.innerText.includes('恢复前副本'),
  }))
  assert.ok(ov390.scrollWidth <= ov390.innerWidth, '390px overflow: ' + JSON.stringify(ov390))
  assert.equal(ov390.hasForbiddenArchiveWord, false, 'UI must not show forbidden term 归档')
  assert.equal(ov390.hasLegacySafetyCopy, false, 'UI must not show legacy 恢复前副本')
  await tab.screenshot('v12-joint-03-storage-390-dark.png')

  await tab.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 760, deviceScaleFactor: 2, mobile: true })
  await wait(200)
  const ov320 = await tab.eval(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  assert.ok(ov320.scrollWidth <= ov320.innerWidth, '320px overflow: ' + JSON.stringify(ov320))

  // Global security & boundary assertions
  const cspViolations = await tab.eval(() => window.__cspViolations || [])
  const compactionReqs = tab.allRequests.filter(r =>
    r.url.includes('/storage/vacuum')
    || r.url.includes('/storage/compact')
    || r.url.includes('/storage/maintain')
    || (r.url.includes('/storage/usage') && r.method !== 'GET'),
  )
  assert.equal(cspViolations.length, 0, 'CSP violations: ' + JSON.stringify(cspViolations))
  assert.equal(tab.externalRequests.length, 0, 'External requests: ' + tab.externalRequests.join(', '))
  assert.equal(compactionReqs.length, 0, 'Web UI must NEVER call compaction endpoints: ' + JSON.stringify(compactionReqs))
  const fatalConsole = tab.consoleErrors.filter(e => !e.includes('Failed to load resource') && !e.includes('409'))
  assert.equal(fatalConsole.length, 0, 'Console errors: ' + fatalConsole.join(' | '))

  console.log('V12_ALL_EXPERIENCE_UI_OK', {
    tmpRoot,
    ov390,
    ov320,
    storageUsageGets: tab.allRequests.filter(r => r.url.includes('/api/storage/usage')).length,
    compactionReqs: compactionReqs.length,
    cspViolations: cspViolations.length,
    externalRequests: tab.externalRequests.length,
  })
} finally {
  tab.close()
  await stop(chrome)
  await stop(server)
  await stop(publicServer)
  for (const child of [...processes]) await stop(child)
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
