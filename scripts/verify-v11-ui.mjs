// Real-browser V1.1 E2E verifier against the built V1.1 server (isolated temporary DBs only).
// Covers all 9 V1.1 lifecycle capabilities:
// 1. Home world recycle bin: single-world purge & empty all world trash (with typed confirmation)
// 2. Whole-DB backup deletion & unreadable/corrupted backup inspection + cleanup (and v1–v8 import hint)
// 3. World inner recycle bin (#/world/:id/trash): KPIs, cascaded live children, history-protected skip reasons,
//    batch empty receipt, and in-place single-item quick purge (document)
// 4. Attachments recycle bin: single purge & scoped empty with released bytes
// 5. Dynamic fact retire (POST {base}/facts { operation: 'retire' }) preserving history
// 6. Definitions Component tab: check deps, rename, delete
// 7. Worldlines / Universes / Realms / Snapshots: edit/delete realm & universe & snapshot, edit/archive/restore fork branch
// 8. Simulation sandbox lifecycle: rule set edit & delete, experiment edit / run delete / archive / restore / delete,
//    and accepted-run protection fallback to recycle bin with preserved receipt & verify
// 9. Public-mode two-space isolation + 390px narrow-screen dark mode layout + zero external requests
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'

const chromePath = process.env.OMNILOOM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
assert.ok(existsSync(chromePath), `Chrome not found at ${chromePath}`)
const screenshotDir = process.env.OMNILOOM_VERIFY_SHOT_DIR ?? ''

const workDir = await mkdtemp(join(tmpdir(), 'omniloom-v11-ui-'))
const processes = new Set()

function makePng(width = 2, height = 2, rgba = [31, 110, 106, 255]) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const t = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0)
    return Buffer.concat([len, t, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const rows = []
  for (let y = 0; y < height; y++) {
    rows.push(Buffer.from([0]))
    for (let x = 0; x < width; x++) rows.push(Buffer.from(rgba))
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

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
    await wait(120)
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

  async fillInputByLabel(labelPrefix, value, scope = 'body') {
    await until(() => this.eval((lbl, val, s) => {
      const labels = [...(document.querySelector(s)?.querySelectorAll('label') ?? [])]
      const box = labels
        .filter(el => el.offsetWidth > 0 && el.innerText.trim().startsWith(lbl))
        .map(el => el.querySelector('input, textarea, select'))
        .find(el => el && !el.disabled)
      if (!box) return false
      const proto = box instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : box instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(box, val)
      box.dispatchEvent(new Event(box instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
      return true
    }, labelPrefix, value, scope), 'fill ' + labelPrefix)
  }

  async fillInputByAria(ariaLabel, value, scope = 'body') {
    await until(() => this.eval((aria, val, s) => {
      const el = document.querySelector(s)?.querySelector(`[aria-label="${aria}"]`)
      if (!el || el.disabled || el.offsetWidth === 0) return false
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, val)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    }, ariaLabel, value, scope), 'fill aria ' + ariaLabel)
  }

  async screenshot(name) {
    if (!screenshotDir) return
    await mkdir(screenshotDir, { recursive: true })
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(screenshotDir, name), Buffer.from(data, 'base64'))
  }

  close() {
    try { this.ws?.close() } catch {}
  }
}

async function runLocalV11Suite() {
  const appPort = await freePort()
  const debugPort = await freePort()
  const origin = `http://127.0.0.1:${appPort}`
  const dbPath = join(workDir, 'v11-local.sqlite')
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
  baseEnv.OMNILOOM_PORT = String(appPort)
  baseEnv.OMNILOOM_DB_PATH = dbPath

  const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
  await until(async () => (await fetch(origin + '/api/health')).ok, 'local v11 server health')

  const sessionRes = await fetch(origin + '/api/session')
  let gen = sessionRes.headers.get('x-omniloom-generation')
  assert.ok(gen, 'missing generation on /api/session')

  async function api(path, method = 'GET', body) {
    const headers = {}
    if (method !== 'GET') {
      headers['x-omniloom-write'] = '1'
      headers['x-omniloom-generation'] = gen
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(origin + '/api' + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
    const nextGen = res.headers.get('x-omniloom-generation')
    if (nextGen) gen = nextGen
    assert.ok(res.ok, `${method} ${path} failed: ${res.status} ${await res.clone().text()}`)
    return res.json()
  }

  // Seed 3 worlds: 1 main working world + 2 archived worlds for Home Trash testing
  const world = await api('/projects', 'POST', { name: '星港编年史', timeUnit: '年', summary: 'V1.1 生命周期全量验收世界' })
  const trashWorld1 = await api('/projects', 'POST', { name: '待单删旧界', timeUnit: '年', summary: '将单独彻底删除' })
  const trashWorld2 = await api('/projects', 'POST', { name: '待清空废界', timeUnit: '年', summary: '将批量清空' })
  await api(`/projects/${trashWorld1.id}/documents`, 'POST', { title: '废弃残页', body: '内容', tags: [], entityIds: [] })
  await api(`/projects/${trashWorld1.id}/archive`, 'PATCH', { archived: true })
  await api(`/projects/${trashWorld2.id}/archive`, 'PATCH', { archived: true })

  // Seed rich data inside `world` for World Trash, Attachments, Time Retire, Definitions, Worldlines & Simulation
  const p = `/projects/${world.id}`
  // 1) Clean archived doc + in-place quick-purge doc
  const cleanDoc = await api(`${p}/documents`, 'POST', { title: '待批量清理草案', body: '可安全清除', tags: [], entityIds: [] })
  await api(`${p}/documents/${cleanDoc.id}/archive`, 'PATCH', { archived: true })
  await api(`${p}/documents`, 'POST', { title: '原地快删笔记', body: '用于文档页单条彻底删除', tags: [], entityIds: [] })

  // 2) Archived map with live layer & live marker (cascade children!)
  const oldMap = await api(`${p}/v03/maps`, 'POST', { name: '旧港海图', branchId: world.mainBranchId, width: 100, height: 100 })
  const oldLayer = await api(`${p}/v03/maps/${oldMap.id}/layers`, 'POST', { name: '暗礁等深层', sortIndex: 1 })
  await api(`${p}/v03/maps/${oldMap.id}/layers/${oldLayer.id}/markers`, 'POST', { label: '北口灯标', x: 0.3, y: 0.4 })
  await api(`${p}/v03/maps/${oldMap.id}/archive`, 'PATCH', { archived: true, expectedVersion: oldMap.version })

  // 3) Unreferenced archived entity + History-protected archived entity + Active entity for dynamic fact retire
  const disposableEnt = (await api(`${p}/entries`, 'POST', { typeName: '角色', label: '临时过客', attributes: [] })).detail
  await api(`${p}/entities/${disposableEnt.id}/archive`, 'PATCH', { archived: true })

  const protectedEnt = (await api(`${p}/entries`, 'POST', { typeName: '角色', label: '白露·史册受保人', attributes: [] })).detail
  const protTime = await api(`${p}/entities/${protectedEnt.id}/time?tick=0`)
  await api(`${p}/entities/${protectedEnt.id}/time/facts`, 'POST', {
    operation: 'quickAdd',
    fieldKey: '职衔',
    value: { kind: 'text', value: '首任领航员' },
    from: { kind: 'known', tick: 0 },
    to: { kind: 'unbounded' },
    source: '港务档案',
    canonStatus: 'canon',
    expectedRevision: typeof protTime.revision === 'number' ? protTime.revision : (protTime.revision?.seq ?? null),
  })
  await api(`${p}/entities/${protectedEnt.id}/archive`, 'PATCH', { archived: true })

  const activeEnt = (await api(`${p}/entries`, 'POST', { typeName: '角色', label: '沈航', attributes: [] })).detail
  const activeTime = await api(`${p}/entities/${activeEnt.id}/time?tick=0`)
  await api(`${p}/entities/${activeEnt.id}/time/facts`, 'POST', {
    operation: 'quickAdd',
    fieldKey: '驻地',
    value: { kind: 'text', value: '东灯塔' },
    from: { kind: 'known', tick: 0 },
    to: { kind: 'unbounded' },
    source: '值班表',
    canonStatus: 'canon',
    expectedRevision: typeof activeTime.revision === 'number' ? activeTime.revision : (activeTime.revision?.seq ?? null),
  })

  // 4) Archived attachments for world trash + extra attachments for attachment trash UI
  const attTrash = await api(`${p}/v05/attachments`, 'POST', {
    ownerType: 'world',
    role: 'attachment',
    filename: 'trash-world-file.txt',
    mime: 'text/plain',
    contentBase64: Buffer.from('world trash attachment bytes', 'utf8').toString('base64'),
  })
  await api(`${p}/v05/attachments/${attTrash.id}/archive`, 'PATCH', { archived: true, expectedVersion: attTrash.version })

  // 5) Component for Definitions Component tab
  await api(`${p}/components`, 'POST', { name: '待改名组件' })

  // 6) Universe, Realm, Snapshot, Fork Branch for Worldlines UI
  const uni = await api(`${p}/v03/universes`, 'POST', { name: '旧星域', summary: '测试宇宙' })
  await api(`${p}/v03/realms`, 'POST', { universeId: uni.id, name: '边缘星港', summary: '测试内部世界' })
  await api(`${p}/v03/snapshots`, 'POST', { name: '基线快照', branchId: world.mainBranchId, tick: 0, summary: '初始记录' })
  await api(`${p}/v03/branches`, 'POST', { name: '支线甲', parentId: world.mainBranchId, forkTick: 0 })

  // 7) Simulation: 1 custom rule set, 1 unaccepted experiment with 1 pending run, 1 accepted experiment
  const tpls = await api(`${p}/v04/templates`)
  await api(`${p}/v04/rule-sets`, 'POST', {
    name: '临时规则集',
    summary: '待编辑后删除',
    program: tpls[0].program,
  })
  const expDraft = await api(`${p}/v04/experiments`, 'POST', {
    title: '可删实验',
    note: '初始备注',
    startTick: 0,
    stepTicks: 1,
  })
  await api(`${p}/v04/experiments/${expDraft.id}/runs`, 'POST', {
    mode: 'manual',
    steps: 1,
    events: [{ step: 1, title: '待删运行事件' }],
  })
  const expAccepted = await api(`${p}/v04/experiments`, 'POST', {
    title: '已采纳受保实验',
    note: '不可直接彻底删除',
    startTick: 0,
    stepTicks: 1,
  })
  const accRun = await api(`${p}/v04/experiments/${expAccepted.id}/runs`, 'POST', {
    mode: 'manual',
    steps: 1,
    events: [{ step: 1, title: '已写入正史事件' }],
  })
  const accPlan = await api(`${p}/v04/experiments/${expAccepted.id}/runs/${accRun.id}/review`)
  await api(`${p}/v04/experiments/${expAccepted.id}/runs/${accRun.id}/accept`, 'POST', {
    token: accPlan.token,
    expectedRevision: accPlan.latestRevision,
  })

  const chrome = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1366,900', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(workDir, 'chrome-v11')}`, 'about:blank',
  ])
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
    return list.find(t => t.type === 'page')
  }, 'chrome v11 target')

  const tab = new CdpTab(target.webSocketDebuggerUrl, origin)
  await tab.connect()
  try {
    await tab.goto(origin + '/')
    await tab.shows('我的世界观')
    await tab.shows('星港编年史')

    // === 1. Home World Recycle Bin: single purge + empty all ===
    await tab.click('回收站 · 已删除世界观', 'body', 'summary')
    await tab.shows('待单删旧界', '.archived-worlds')
    await tab.shows('待清空废界', '.archived-worlds')

    // Single purge 待单删旧界
    await tab.eval(() => {
      const rows = [...document.querySelectorAll('.archived-worlds .project-row')]
      const row = rows.find(r => r.innerText.includes('待单删旧界'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '彻底删除')
      btn?.click()
    })
    await tab.shows('确认彻底删除世界观', '.archived-worlds')
    await tab.shows('文档 1 篇', '.archived-worlds')
    await tab.fillInputByLabel('输入“彻底删除世界观”', '彻底删除世界观', '.archived-worlds')
    await tab.click('确认彻底删除世界观', '.archived-worlds')
    await tab.hides('待单删旧界', '.archived-worlds')
    await tab.shows('待清空废界', '.archived-worlds')

    // Empty remaining world trash
    await tab.click('清空世界观回收站', '.archived-worlds')
    await tab.shows('确认清空世界观回收站', '.archived-worlds')
    await tab.fillInputByLabel('输入“清空世界观回收站”', '清空世界观回收站', '.archived-worlds')
    await tab.click('确认清空世界观回收站', '.archived-worlds')
    await until(() => tab.eval(() => !document.querySelector('.archived-worlds')), 'world recycle bin emptied')
    await tab.shows('星港编年史', '.world-list')

    // === 2. Whole-DB Backup Deletion & Unreadable Backup Cleanup + v1-v8 hint ===
    await tab.click('备份、恢复与导入导出', 'body', 'summary')
    await tab.shows('v1–v8', '.import-box')
    await tab.click('创建整库备份', '.backup-panel')
    await tab.shows('整库备份已创建')
    await tab.shows('删除备份', '.backup-panel')

    // Drop a synthetic corrupted UUID backup folder into temp backups directory
    const backupRoot = join(dirname(dbPath), 'backups', createHash('sha256').update(basename(dbPath)).digest('hex'))
    const badId = '11111111-2222-4333-8444-555555555555'
    await mkdir(join(backupRoot, badId), { recursive: true })
    await writeFile(join(backupRoot, badId, 'manifest.json'), '{broken-manifest', 'utf8')

    await tab.click('刷新备份列表', '.backup-panel')
    await tab.shows('发现 1 份无法读取或清单损坏的备份', '.v11-unreadable-box')
    await tab.click('检查并清理', '.v11-unreadable-box')
    await tab.shows('确认删除损坏备份', '.v11-unreadable-box')
    await tab.eval(() => document.querySelector('.v11-unreadable-box')?.scrollIntoView({ block: 'center' }))
    await wait(120)
    await tab.screenshot('v11-01-home-backup-cleanup.png')

    await tab.fillInputByLabel('输入“删除备份”', '删除备份', '.v11-unreadable-box')
    await tab.click('确认删除备份', '.v11-unreadable-box')
    await until(() => tab.eval(() => !document.querySelector('.v11-unreadable-box')), 'corrupted backup removed')

    // Delete valid backup too
    await tab.click('删除备份', '.backup-entry')
    await tab.shows('确认删除此整库备份', '.backup-entry')
    await tab.fillInputByLabel('输入“删除备份”', '删除备份', '.backup-entry')
    await tab.click('确认删除备份', '.backup-entry')
    await tab.shows('暂无可用备份。', '.backup-panel')

    // === 3. World Inner Trash (#/world/:id/trash) + Cascade + Protected Skip + In-place quick purge ===
    await tab.click('星港编年史', '.world-list')
    await tab.shows('世界回收站', 'nav#directory')
    await tab.click('世界回收站', 'nav#directory')
    await until(() => tab.eval(() => location.hash.endsWith('/trash')), 'navigated to /trash')
    await tab.shows('世界内回收站')
    await tab.shows('暗礁等深层')
    await tab.shows('白露·史册受保人')
    await tab.shows('历史事实')
    await wait(120)
    await tab.screenshot('v11-02-world-trash-desktop.png')

    // Batch empty world trash -> eligible items purged, history-protected entity skipped with reason!
    await tab.click('清空可删除项')
    await tab.shows('确认清空世界内回收站')
    await tab.fillInputByLabel('输入“清空回收站”', '清空回收站')
    await tab.click('确认清空回收站')
    await tab.shows('回收站清理完成', '.v11-receipt-box')
    await tab.shows('白露·史册受保人', '.v11-receipt-box')
    await tab.shows('历史事实', '.v11-receipt-box')
    await tab.hides('待批量清理草案')
    await tab.hides('旧港海图')
    await tab.hides('临时过客')

    // In-place document quick purge
    await tab.click('自由文档', 'nav#directory')
    await tab.shows('原地快删笔记')
    await tab.click('原地快删笔记')
    await tab.click('删除文档')
    await tab.click('确认删除', 'dialog[open]')
    await tab.click('回收站 · 已删除文档', 'body', 'summary')
    await tab.shows('原地快删笔记', '.trash-section')
    await tab.click('彻底删除', '.trash-section')
    await tab.shows('彻底删除自由文档', 'dialog.v11-dialog[open]')
    await tab.click('确认彻底删除', 'dialog.v11-dialog[open]')
    await tab.hides('原地快删笔记')

    // === 4. Attachments Recycle Bin: single purge + empty ===
    const att1 = await api(`${p}/v05/attachments`, 'POST', {
      ownerType: 'world', role: 'attachment', filename: 'single-purge.txt', mime: 'text/plain',
      contentBase64: Buffer.from('one', 'utf8').toString('base64'),
    })
    const att2 = await api(`${p}/v05/attachments`, 'POST', {
      ownerType: 'world', role: 'attachment', filename: 'batch-purge.txt', mime: 'text/plain',
      contentBase64: Buffer.from('two two', 'utf8').toString('base64'),
    })
    await api(`${p}/v05/attachments/${att1.id}/archive`, 'PATCH', { archived: true, expectedVersion: att1.version })
    await api(`${p}/v05/attachments/${att2.id}/archive`, 'PATCH', { archived: true, expectedVersion: att2.version })

    await tab.click('附件与媒体', 'nav#directory')
    await tab.shows('全部附件与媒体')
    await tab.fillInputByLabel('显示状态', 'true', '[aria-label="附件筛选与管理"]')
    await tab.shows('single-purge.txt')
    await tab.shows('batch-purge.txt')
    // Single purge first attachment
    await tab.eval(() => {
      const items = [...document.querySelectorAll('.v05-file-row')]
      const card = items.find(el => el.innerText.includes('single-purge.txt'))
      const btn = [...(card?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '彻底删除')
      btn?.click()
    })
    await tab.click('确认彻底删除', 'dialog[open]')
    await tab.hides('single-purge.txt', '.v05-file-list')
    await tab.shows('batch-purge.txt', '.v05-file-list')
    // Empty remaining attachment trash
    await tab.click('清空附件回收站')
    await tab.shows('确认清空附件回收站')
    await tab.click('确认清空附件回收站')
    await tab.hides('batch-purge.txt', '.v05-file-list')

    // === 5. Dynamic Fact Retire ===
    await tab.click('沈航', 'nav#directory')
    await tab.shows('时间与关系', '.time-panel')
    await tab.eval(() => {
      const det = document.querySelector('details.time-panel')
      if (det && !det.open) det.querySelector('summary')?.click()
    })
    await tab.shows('东灯塔', '.time-panel')
    await tab.click('移除事实', '.time-panel')
    await tab.shows('确认移除', '.time-panel')
    await tab.click('确认移除', '.time-panel')
    await tab.shows('动态事实已移除，历史修订仍完整保留')
    await tab.hides('东灯塔', '.time-panel')

    // === 6. Definitions Component Tab: check deps, rename, delete ===
    await tab.click('专业', 'header .switch')
    await tab.click('类型与字段', 'nav#directory')
    await tab.shows('改名与删除已有定义')
    await tab.click('扩展组件', '[aria-label="定义类别"]')
    await tab.shows('待改名组件')
    await tab.click('检查引用', '[aria-label="改名与删除已有定义"]')
    await tab.click('改名', '[aria-label="改名与删除已有定义"]')
    await tab.fillInputByAria('新名称', '已改名组件', '[aria-label="改名与删除已有定义"]')
    await tab.click('保存名称', '[aria-label="改名与删除已有定义"]')
    await tab.shows('已改名组件')
    await tab.click('删除', '[aria-label="改名与删除已有定义"]')
    await tab.click('确认删除', 'dialog[open]')
    await tab.hides('已改名组件', '[aria-label="改名与删除已有定义"]')

    // === 7. Worldlines / Universes / Realms / Snapshots ===
    await tab.click('世界线与快照', 'nav#directory')
    await tab.shows('支线甲', '[aria-label="世界线列表"]')
    // Rename branch
    await tab.eval(() => {
      const items = [...document.querySelectorAll('.branch-card')]
      const row = items.find(el => el.innerText.includes('支线甲'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '编辑')
      btn?.click()
    })
    await tab.fillInputByLabel('世界线名称', '支线甲·改', '[aria-label="编辑世界线"]')
    await tab.click('保存', '[aria-label="编辑世界线"]')
    await tab.shows('支线甲·改', '[aria-label="世界线列表"]')
    // Archive and restore fork branch
    await tab.eval(() => {
      const items = [...document.querySelectorAll('.branch-card')]
      const row = items.find(el => el.innerText.includes('支线甲·改'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '移入回收站')
      btn?.click()
    })
    await tab.click('确认移入回收站', 'dialog[open]')
    await tab.hides('支线甲·改', '[aria-label="世界线列表"]')
    await tab.click('查看回收站世界线')
    await tab.shows('支线甲·改', '[aria-label="世界线列表"]')
    await tab.eval(() => {
      const items = [...document.querySelectorAll('.branch-card')]
      const row = items.find(el => el.innerText.includes('支线甲·改'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '恢复世界线')
      btn?.click()
    })
    await tab.shows('世界线已恢复')

    // Space tab: edit & delete realm, delete universe
    await tab.click('宇宙与内部世界', '[aria-label="世界线功能分区"]')
    await tab.shows('旧星域')
    await tab.shows('边缘星港')
    await tab.eval(() => {
      const items = [...document.querySelectorAll('[aria-label="内部世界管理"] .v03-item')]
      const row = items.find(el => el.innerText.includes('边缘星港'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '编辑')
      btn?.click()
    })
    await tab.fillInputByLabel('名称', '边缘星港·改', '[aria-label="内部世界管理"]')
    await tab.click('保存', '[aria-label="内部世界管理"]')
    await tab.shows('边缘星港·改')
    await tab.eval(() => {
      const items = [...document.querySelectorAll('[aria-label="内部世界管理"] .v03-item')]
      const row = items.find(el => el.innerText.includes('边缘星港·改'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '删除')
      btn?.click()
    })
    await tab.click('确认删除', 'dialog[open]')
    await tab.hides('边缘星港·改', '[aria-label="内部世界管理"]')
    await tab.eval(() => {
      const items = [...document.querySelectorAll('[aria-label="宇宙管理"] .v03-item')]
      const row = items.find(el => el.innerText.includes('旧星域'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '删除')
      btn?.click()
    })
    await tab.click('确认删除', 'dialog[open]')
    await tab.hides('旧星域', '[aria-label="宇宙管理"]')

    // Snapshots tab: edit & delete snapshot
    await tab.click('历史快照', '[aria-label="世界线功能分区"]')
    await tab.shows('基线快照')
    await tab.eval(() => {
      const items = [...document.querySelectorAll('[aria-label="历史快照列表"] .v03-item')]
      const row = items.find(el => el.innerText.includes('基线快照'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '编辑')
      btn?.click()
    })
    await tab.fillInputByLabel('快照名称', '基线快照·改', '[aria-label="编辑历史快照"]')
    await tab.click('保存', '[aria-label="编辑历史快照"]')
    await tab.shows('基线快照·改')
    await tab.eval(() => {
      const items = [...document.querySelectorAll('[aria-label="历史快照列表"] .v03-item')]
      const row = items.find(el => el.innerText.includes('基线快照·改'))
      const btn = [...(row?.querySelectorAll('button') ?? [])].find(b => b.innerText.trim() === '删除')
      btn?.click()
    })
    await tab.click('确认删除', 'dialog[open]')
    await tab.hides('基线快照·改', '[aria-label="历史快照列表"]')

    // === 8. Simulation Sandbox Lifecycle ===
    await tab.click('推演沙盒', 'nav#directory')
    await tab.shows('可删实验')
    await tab.shows('已采纳受保实验')

    // Edit & delete rule set first
    await tab.click('规则与模板库', '[aria-label="推演分区"]')
    await tab.shows('临时规则集')
    await tab.click('编辑名称/说明')
    await tab.fillInputByLabel('规则集名称', '临时规则集·改', '[aria-label="编辑规则集信息"]')
    await tab.click('保存修改', '[aria-label="编辑规则集信息"]')
    await tab.shows('临时规则集·改')
    await tab.click('删除规则集')
    await tab.click('确认删除规则集', 'dialog[open]')
    await tab.hides('临时规则集·改', '[aria-label="自定义规则集"]')

    // Back to sandbox: edit draft experiment, delete pending run, delete experiment
    await tab.click('沙盒实验', '[aria-label="推演分区"]')
    await tab.click('可删实验')
    await tab.click('编辑标题/备注')
    await tab.fillInputByLabel('实验标题', '可删实验·改', '[aria-label="编辑推演实验"]')
    await tab.click('保存修改', '[aria-label="编辑推演实验"]')
    await tab.shows('可删实验·改')
    await tab.click('删除运行')
    await tab.click('确认删除运行', 'dialog[open]')
    await tab.shows('已彻底删除该推演运行记录')
    await tab.click('彻底删除实验')
    await tab.click('确认彻底删除', 'dialog[open]')
    await tab.hides('可删实验·改', '.sim-shell')

    // Accepted experiment: attempting delete -> protected error -> one-click archive -> inspect in trash + verify!
    await tab.click('已采纳受保实验')
    await tab.shows('已采纳受保实验')
    await tab.click('彻底删除实验')
    await tab.click('确认彻底删除', 'dialog[open]')
    await tab.shows('改为移入回收站')
    await wait(120)
    await tab.screenshot('v11-03-simulation-lifecycle.png')
    await tab.click('改为移入回收站')
    await tab.click('确认移入回收站', 'dialog[open]')
    await tab.shows('实验已移入回收站')
    await tab.click('查看回收站实验')
    await tab.shows('已采纳受保实验')
    await tab.click('已采纳受保实验')
    await tab.shows('此推演实验已移入回收站')
    await tab.shows('复算校验')
    await tab.click('复算校验')
    await tab.shows('确定性复算完全一致')

    // === 9. 390px narrow-screen dark mode check on World Trash ===
    await tab.eval(() => {
      if (document.documentElement.dataset.theme !== 'dark') {
        document.querySelector('header button.theme-toggle')?.click()
      }
    })
    await tab.click('世界回收站', 'nav#directory')
    await tab.shows('世界内回收站')
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await wait(200)
    const overflow = await tab.eval(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      theme: document.documentElement.dataset.theme,
      hasArchiveWord: document.body.innerText.includes('归档'),
    }))
    assert.ok(overflow.scrollWidth <= overflow.innerWidth, '390px horizontal overflow: ' + JSON.stringify(overflow))
    assert.equal(overflow.hasArchiveWord, false, 'UI must not display forbidden term 归档')
    await tab.screenshot('v11-04-world-trash-390-dark.png')

    assert.equal(tab.externalRequests.length, 0, 'External requests: ' + tab.externalRequests.join(', '))
    const fatalConsole = tab.consoleErrors.filter(e => !e.includes('Failed to load resource'))
    assert.equal(fatalConsole.length, 0, 'Console errors: ' + fatalConsole.join(' | '))
    console.log('LOCAL_V11_UI_OK', overflow)
  } finally {
    tab.close()
    await stop(chrome)
    await stop(server)
  }
}

async function runPublicMultiSpaceV11Suite() {
  const appPort = await freePort()
  const debugPortA = await freePort()
  const debugPortB = await freePort()
  const origin = `http://127.0.0.1:${appPort}`
  const invitesPath = join(workDir, 'v11-invites.txt')
  const spacesDir = join(workDir, 'v11-public-spaces')
  await mkdir(spacesDir, { recursive: true })
  await writeFile(invitesPath, '空间甲:ALPHA-V11-CODE\n空间乙:BETA-V11-CODE\n', 'utf8')

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
  baseEnv.OMNILOOM_PORT = String(appPort)
  baseEnv.OMNILOOM_PUBLIC_MODE = 'trycloudflare'
  baseEnv.OMNILOOM_INVITES_FILE = invitesPath
  baseEnv.OMNILOOM_SPACES_DIR = spacesDir

  const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
  await until(async () => (await fetch(origin + '/api/health')).ok, 'public v11 server health')

  const chromeA = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,860', `--remote-debugging-port=${debugPortA}`, `--user-data-dir=${join(workDir, 'chrome-v11-a')}`, 'about:blank',
  ])
  const chromeB = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,860', `--remote-debugging-port=${debugPortB}`, `--user-data-dir=${join(workDir, 'chrome-v11-b')}`, 'about:blank',
  ])
  const targetA = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPortA}/json/list`)).json()).find(t => t.type === 'page'), 'target A')
  const targetB = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPortB}/json/list`)).json()).find(t => t.type === 'page'), 'target B')

  const tabA = new CdpTab(targetA.webSocketDebuggerUrl, origin)
  const tabB = new CdpTab(targetB.webSocketDebuggerUrl, origin)
  await tabA.connect()
  await tabB.connect()
  try {
    // Space A logs in, creates a world, archives it, creates a backup
    await tabA.goto(origin + '/')
    await tabA.fillInputByLabel('测试邀请码', 'ALPHA-V11-CODE')
    await tabA.click('进入测试空间')
    await tabA.shows('测试空间 · 空间甲')
    await tabA.fillInputByLabel('世界名称', '甲空间可删界')
    await tabA.click('创建世界观')
    await tabA.shows('创建角色')
    await tabA.click('← 我的世界观', 'nav#directory')
    await tabA.shows('甲空间可删界')
    await tabA.click('备份、恢复与导入导出', 'body', 'summary')
    await tabA.click('创建整库备份', '.backup-panel')
    await tabA.shows('整库备份已创建')
    await tabA.eval(() => document.querySelector('.world-card .project-archive')?.click())
    await tabA.click('确认删除', 'dialog[open]')
    await tabA.click('回收站 · 已删除世界观', 'body', 'summary')

    // Space B logs in independently, creates a world & backup
    await tabB.goto(origin + '/')
    await tabB.fillInputByLabel('测试邀请码', 'BETA-V11-CODE')
    await tabB.click('进入测试空间')
    await tabB.shows('测试空间 · 空间乙')
    await tabB.fillInputByLabel('世界名称', '乙空间常驻界')
    await tabB.click('创建世界观')
    await tabB.shows('创建角色')
    await tabB.click('← 我的世界观', 'nav#directory')
    await tabB.shows('乙空间常驻界')
    await tabB.click('备份、恢复与导入导出', 'body', 'summary')
    await tabB.click('创建整库备份', '.backup-panel')
    await tabB.shows('整库备份已创建')

    // Space A empties its world recycle bin & deletes its backup
    await tabA.click('清空世界观回收站', '.archived-worlds')
    await tabA.fillInputByLabel('输入“清空世界观回收站”', '清空世界观回收站', '.archived-worlds')
    await tabA.click('确认清空世界观回收站', '.archived-worlds')
    await until(() => tabA.eval(() => !document.querySelector('.archived-worlds')), 'space A world trash emptied')
    await tabA.click('删除备份', '.backup-entry')
    await tabA.fillInputByLabel('输入“删除备份”', '删除备份', '.backup-entry')
    await tabA.click('确认删除备份', '.backup-entry')
    await tabA.shows('暂无可用备份。', '.backup-panel')

    // Space B must remain 100% untouched!
    await tabB.click('刷新备份列表', '.backup-panel')
    await tabB.shows('乙空间常驻界', '.world-list')
    await tabB.shows('预览恢复范围', '.backup-panel')

    // Space A logs out & switches to Space B -> zero leaked state
    await tabA.click('退出', 'header')
    await tabA.shows('进入内测空间')
    await tabA.fillInputByLabel('测试邀请码', 'BETA-V11-CODE')
    await tabA.click('进入测试空间')
    await tabA.shows('测试空间 · 空间乙')
    await tabA.shows('乙空间常驻界')
    assert.equal(await tabA.eval(() => document.body.innerText.includes('甲空间可删界')), false)
    console.log('PUBLIC_MULTISPACE_V11_UI_OK')
  } finally {
    tabA.close()
    tabB.close()
    await stop(chromeA)
    await stop(chromeB)
    await stop(server)
  }
}

try {
  await runLocalV11Suite()
  await runPublicMultiSpaceV11Suite()
  console.log('ALL_V11_UI_CHECKS_PASSED')
} finally {
  for (const child of [...processes]) await stop(child)
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
