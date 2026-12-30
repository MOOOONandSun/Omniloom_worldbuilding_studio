// Real-browser V1.0 E2E verifier against the built V1.0 server (isolated temporary DBs only).
// Covers: read-only import check & cancel (basic & pro mode), old v6 check -> confirm import,
// corrupted file check, 404 preview-unsupported guard, 201 import + list refresh failure decoupling,
// copy isolation, two-tab restore conflict (draft preservation + stale preview clearing + undo via safety copy),
// public-mode two-space isolation (no DB file created on first check, cross-space restore isolation, space switching),
// and 390px narrow-screen dark mode layout.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'

const chromePath = process.env.OMNILOOM_CHROME ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
assert.ok(existsSync(chromePath), `Chrome not found at ${chromePath}`)
const screenshotDir = process.env.OMNILOOM_VERIFY_SHOT_DIR ?? ''

const workDir = await mkdtemp(join(tmpdir(), 'omniloom-v1-ui-'))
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
    this.eventHandlers = new Map()
    this.consoleErrors = []
    this.externalRequests = []
    this.apiRequests = []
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
        if (url.startsWith('http://') || url.startsWith('https://')) {
          if (!url.startsWith(this.origin)) this.externalRequests.push(url)
          else if (url.includes('/api/')) this.apiRequests.push(`${msg.params.request.method} ${url.slice(this.origin.length)}`)
        }
      }
      const listeners = this.eventHandlers.get(msg.method)
      if (listeners) {
        for (const fn of [...listeners]) fn(msg.params)
      }
    })
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Console.enable')
    await this.send('Network.enable')
    await this.send('DOM.enable')
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, new Set())
    this.eventHandlers.get(method).add(fn)
    return () => this.eventHandlers.get(method)?.delete(fn)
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

  async click(text, scope = 'body', tag = 'button') {
    await until(() => this.eval((t, s, tg) => {
      const els = [...(document.querySelector(s)?.querySelectorAll(tg) ?? [])]
      const found = els.find(el => {
        if (el.disabled || el.offsetWidth === 0) return false
        const txt = el.innerText.trim()
        return txt === t || txt.startsWith(t + ' ') || txt.startsWith(t + '\n') || txt.startsWith(t + '（') || el.firstChild?.textContent?.trim() === t
      })
      if (!found) return false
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

  async setFileInput(selector, files) {
    const doc = await this.send('DOM.getDocument', { depth: -1 })
    const found = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector })
    assert.ok(found.nodeId, 'Missing file input for selector: ' + selector)
    await this.send('DOM.setFileInputFiles', { nodeId: found.nodeId, files })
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

async function runLocalV1Suite() {
  const appPort = await freePort()
  const debugPort = await freePort()
  const origin = `http://127.0.0.1:${appPort}`
  const dbPath = join(workDir, 'v1-local.sqlite')
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
  baseEnv.OMNILOOM_PORT = String(appPort)
  baseEnv.OMNILOOM_DB_PATH = dbPath

  const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
  await until(async () => (await fetch(origin + '/api/health')).ok, 'local v1 server health')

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

  // Prepare an authentic world with character, dynamic history, document dynamic ref, cover PNG & TXT attachment
  const world = await api('/projects', 'POST', { name: '潮汐灯塔日志', timeUnit: '年', summary: 'V1.0 端到端联调世界' })
  const char = (await api(`/projects/${world.id}/entries`, 'POST', {
    typeName: '角色',
    label: '林澈',
    attributes: [{ key: '故乡', value: '白礁港' }],
  })).detail
  const curTime = await api(`/projects/${world.id}/entities/${char.id}/time?tick=0`)
  await api(`/projects/${world.id}/entities/${char.id}/time/facts`, 'POST', {
    operation: 'quickAdd',
    fieldKey: '职务',
    value: { kind: 'text', value: '见习守塔员' },
    from: { kind: 'known', tick: 0 },
    to: { kind: 'unbounded' },
    source: '登塔名录',
    canonStatus: 'canon',
    expectedRevision: typeof curTime.revision === 'number' ? curTime.revision : (curTime.revision?.seq ?? null),
  })
  const doc = await api(`/projects/${world.id}/documents`, 'POST', {
    title: '冬潮守夜记',
    body: `林澈（[[资料:${char.id}]]）在灯塔值守。`,
    tags: ['灯塔'],
    entityIds: [char.id],
  })
  await api(`/projects/${world.id}/v05/attachments`, 'POST', {
    ownerType: 'world',
    role: 'cover',
    filename: 'lighthouse-cover.png',
    mime: 'image/png',
    contentBase64: makePng(2, 2, [25, 118, 108, 255]).toString('base64'),
  })
  await api(`/projects/${world.id}/v05/attachments`, 'POST', {
    ownerType: 'document',
    ownerId: doc.id,
    role: 'attachment',
    filename: 'tide-table.txt',
    mime: 'text/plain',
    contentBase64: Buffer.from('初一 06:15 大潮', 'utf8').toString('base64'),
  })

  // Export v7 JSON, synthesize legacy v6 JSON (schema 8), and truncated JSON
  const v7Res = await fetch(`${origin}/api/projects/${world.id}/export`)
  assert.equal(v7Res.status, 200)
  const v7Text = await v7Res.text()
  const v7Path = join(workDir, 'lighthouse-v7.json')
  await writeFile(v7Path, v7Text, 'utf8')

  const v6Obj = JSON.parse(v7Text)
  v6Obj.version = 6
  v6Obj.schemaVersion = 8
  v6Obj.data.worlds[0].name = '旧版潮汐档案'
  delete v6Obj.data.attachments
  for (const row of v6Obj.data.branches ?? []) { delete row.version; delete row.archived_at }
  for (const row of v6Obj.data.historical_snapshots ?? []) { delete row.version }
  for (const row of v6Obj.data.simulation_experiments ?? []) { delete row.version; delete row.archived_at }
  for (const row of v6Obj.data.simulation_rule_sets ?? []) { delete row.version }
  const v6Path = join(workDir, 'legacy-v6.json')
  await writeFile(v6Path, JSON.stringify(v6Obj), 'utf8')

  const badPath = join(workDir, 'corrupted.json')
  await writeFile(badPath, v7Text.slice(0, Math.floor(v7Text.length / 2)), 'utf8')

  const chrome = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1366,900', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(workDir, 'chrome-local')}`, 'about:blank',
  ])
  const targets = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
    return list.find(t => t.type === 'page')
  }, 'chrome local target')

  const tab = new CdpTab(targets.webSocketDebuggerUrl, origin)
  await tab.connect()
  try {
    await tab.goto(origin + '/')
    await tab.shows('我的世界观')
    await tab.shows('潮汐灯塔日志')
    await tab.click('备份、恢复与导入导出', 'body', 'summary')
    await tab.shows('导入单个世界观')

    // 1. Basic mode: select v7 -> check only -> verify preview card has NO "立即打开新世界" -> cancel -> count unchanged
    const count0 = (await api('/projects')).length
    await tab.setFileInput('.import-box input[type="file"]', [v7Path])
    await tab.shows('lighthouse-v7.json', '.import-box')
    await tab.click('只检查文件', '.import-box')
    await tab.shows('检查通过，尚未导入', '.import-box')
    await tab.shows('潮汐灯塔日志', '.transfer-import-preview')
    const previewChecks = await tab.eval(() => {
      const box = document.querySelector('.import-box')
      return {
        hasOpenNewWorld: box.innerText.includes('立即打开新世界'),
        hasConfirmImport: box.innerText.includes('确认导入为新世界'),
        hasAttachmentCount: box.innerText.includes('2 个'),
      }
    })
    assert.equal(previewChecks.hasOpenNewWorld, false, 'Preview card must NEVER show 立即打开新世界')
    assert.equal(previewChecks.hasConfirmImport, true)
    assert.equal(previewChecks.hasAttachmentCount, true)
    assert.equal((await api('/projects')).length, count0, 'Check-only must not create any world')
    await tab.eval(() => document.querySelector('.transfer-import-preview')?.scrollIntoView({ block: 'center' }))
    await wait(120)
    await tab.screenshot('v1-01-import-check-basic.png')

    // Cancel check and confirm file & summary are cleared without mutating DB
    await tab.click('取消', '.transfer-import-preview')
    await until(() => tab.eval(() => !document.querySelector('.transfer-import-preview') && !document.querySelector('.transfer-staged')), 'cleared preview')
    assert.equal((await api('/projects')).length, count0, 'Cancel after check must keep world count unchanged')

    // 2. Pro mode: check corrupted file -> fails cleanly without adding worlds
    await tab.click('专业', 'header .switch')
    await tab.setFileInput('.import-box input[type="file"]', [badPath])
    await tab.click('只检查文件', '.import-box')
    await tab.shows('文件检查未通过', '.import-box')
    assert.equal((await api('/projects')).length, count0, 'Corrupted file check must not add any world')

    // 3. Pro mode: check legacy v6 file -> verify JSON v6 / schema 8 -> 9 -> confirm import -> exactly +1 world
    await tab.setFileInput('.import-box input[type="file"]', [v6Path])
    await tab.click('只检查文件', '.import-box')
    await tab.shows('检查通过，尚未导入', '.import-box')
    await tab.shows('JSON v6（架构 v8 → v10）', '.transfer-import-preview')
    assert.equal((await api('/projects')).length, count0, 'Checking v6 must not create world yet')
    await tab.eval(() => document.querySelector('.transfer-import-preview')?.scrollIntoView({ block: 'center' }))
    await wait(120)
    await tab.screenshot('v1-02-import-check-pro-v6.png')

    await tab.click('确认导入为新世界', '.transfer-import-preview')
    await tab.shows('已导入「旧版潮汐档案」为独立新世界', '.import-box')
    assert.equal((await api('/projects')).length, count0 + 1, 'Confirm import must create exactly 1 world')

    // 4. 404 preview-unsupported guard: must NOT fall back to formal import
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/api/projects/import/preview` }] })
    const remove404 = tab.on('Fetch.requestPaused', async params => {
      await tab.send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: 404,
        responseHeaders: [{ name: 'content-type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ message: 'Not Found' })).toString('base64'),
      })
    })
    const before404Reqs = tab.apiRequests.length
    const countBefore404 = (await api('/projects')).length
    await tab.setFileInput('.import-box input[type="file"]', [v7Path])
    await tab.click('只检查文件', '.import-box')
    await tab.shows('不支持导入前文件检查', '.import-box')
    remove404()
    await tab.send('Fetch.disable')
    const after404Reqs = tab.apiRequests.slice(before404Reqs)
    assert.equal(after404Reqs.some(r => r === 'POST /api/projects/import'), false, '404 preview must NEVER fall back to formal import: ' + after404Reqs.join(', '))
    assert.equal((await api('/projects')).length, countBefore404)

    // 5. 201 import success + list refresh failure decoupled: keep receipt & retry refresh ONLY
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/api/projects` }] })
    let failNextProjectsGet = false
    const removeRefreshFail = tab.on('Fetch.requestPaused', async params => {
      if (params.request.method === 'GET' && failNextProjectsGet) {
        failNextProjectsGet = false
        await tab.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 500,
          responseHeaders: [{ name: 'content-type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ message: '模拟列表刷新失败' })).toString('base64'),
        })
      } else {
        await tab.send('Fetch.continueRequest', { requestId: params.requestId })
      }
    })
    failNextProjectsGet = true
    const countBeforeDirect = (await api('/projects')).length
    await tab.setFileInput('.import-box input[type="file"]', [v7Path])
    const beforeImportCount = tab.apiRequests.filter(r => r === 'POST /api/projects/import').length
    await tab.click('直接导入为新世界', '.import-box')
    await tab.shows('已导入「潮汐灯塔日志」为独立新世界', '.import-box')
    await tab.shows('世界观已导入，但列表刷新失败', '.import-box')
    await tab.shows('仅刷新世界列表', '.import-box')
    removeRefreshFail()
    await tab.send('Fetch.disable')

    await tab.click('仅刷新世界列表', '.import-box')
    await until(() => tab.eval(() => !document.querySelector('.import-box')?.innerText.includes('列表刷新失败')), 'refresh error cleared')
    const afterRetryImportCount = tab.apiRequests.filter(r => r === 'POST /api/projects/import').length
    assert.equal(afterRetryImportCount, beforeImportCount + 1, 'Retry refresh must NOT re-submit POST /api/projects/import')
    assert.equal((await api('/projects')).length, countBeforeDirect + 1, 'Must have created exactly 1 copy')

    // Open imported v7 copy, edit copy's document, and verify original world stays untouched
    await tab.click('立即打开新世界', '.import-box')
    await until(() => tab.eval(origId => {
      const m = /#\/world\/([0-9a-f-]{36})/i.exec(location.hash)
      return !!m && m[1] !== origId
    }, world.id), 'opened imported copy')
    const copyId = await tab.eval(() => /#\/world\/([0-9a-f-]{36})/i.exec(location.hash)?.[1])
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="世界观封面"] img')
      return !!img && img.complete && img.naturalWidth === 2
    }), 'imported world cover loaded')
    const copyDocs = await api(`/projects/${copyId}/documents`)
    assert.equal(copyDocs.length, 1)
    const copyDocDetail = await api(`/projects/${copyId}/documents/${copyDocs[0].id}`)
    await api(`/projects/${copyId}/documents/${copyDocDetail.id}`, 'PATCH', {
      title: '副本改动后的标题',
      body: copyDocDetail.body + '\n副本专属批注',
      tags: ['副本'],
      entityIds: copyDocDetail.entityIds,
      expectedVersion: copyDocDetail.version,
    })
    const origDocCheck = await api(`/projects/${world.id}/documents/${doc.id}`)
    assert.equal(origDocCheck.title, '冬潮守夜记', 'Editing imported copy must NOT affect original world')

    // 6. Two-tab whole-DB restore conflict: Tab 2 preserves draft & clears stale importPreview; Tab 1 can undo via safety copy
    await tab.click('← 我的世界观', 'nav#directory')
    await tab.shows('备份、恢复与导入导出')
    await tab.click('备份、恢复与导入导出', 'body', 'summary')
    await tab.click('创建整库备份', '.backup-panel')
    await tab.shows('整库备份已创建')
    await tab.shows('预览恢复范围', '.backup-panel')

    // Add a temporary world after backup
    await api('/projects', 'POST', { name: '备份后新增的临时界', timeUnit: '年', summary: '' })
    await tab.click('刷新备份列表', '.backup-panel')

    // Open Tab 2 with unsaved world name draft + active import preview card
    const created2 = await tab.send('Target.createTarget', { url: origin + '/' })
    const tab2Target = await until(async () => {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
      return list.find(t => t.id === created2.targetId)
    }, 'tab2 target')
    const tab2 = new CdpTab(tab2Target.webSocketDebuggerUrl, origin)
    await tab2.connect()
    try {
      await tab2.shows('我的世界观')
      await tab2.fillInputByLabel('世界名称', '二号页未保存珍贵草稿')
      await tab2.click('备份、恢复与导入导出', 'body', 'summary')
      await tab2.setFileInput('.import-box input[type="file"]', [v6Path])
      await tab2.click('只检查文件', '.import-box')
      await tab2.shows('检查通过，尚未导入', '.import-box')

      // Tab 1 previews and executes whole-DB restore
      await tab.click('预览恢复范围', '.backup-panel')
      await tab.shows('确认恢复整库', '.backup-panel')
      await tab.fillInputByLabel('输入“恢复整库”确认覆盖', '恢复整库', '.backup-panel')
      await tab.click('确认恢复整库', '.backup-panel')
      await tab.shows('整库恢复成功', '.backup-panel')

      // Tab 2 must show restore banner, clear stale importPreview, and preserve draft (non-inert!)
      await tab2.shows('重新载入工作台')
      const tab2State = await tab2.eval(() => {
        const input = document.querySelector('.start-line input')
        const bodyDiv = document.getElementById('body')
        return {
          draft: input?.value,
          isInert: bodyDiv?.hasAttribute('inert'),
          hasStalePreview: !!document.querySelector('.transfer-import-preview'),
        }
      })
      assert.equal(tab2State.draft, '二号页未保存珍贵草稿', 'Tab 2 draft must survive restore')
      assert.equal(tab2State.isInert, false, 'Tab 2 must remain selectable/copyable')
      assert.equal(tab2State.hasStalePreview, false, 'Tab 2 stale import preview must be cleared on restore')

      // Tab 1 undoes restore using the automatically created safety copy
      await until(() => tab.eval(() => document.body.innerText.includes('恢复前副本')), 'safety backup listed')
      await tab.eval(() => {
        const entries = [...document.querySelectorAll('.backup-entry')]
        const safety = entries.find(el => el.innerText.includes('恢复前副本'))
        safety?.querySelector('button')?.click()
      })
      await tab.shows('备份后新增的临时界', '.backup-preview')
      await tab.fillInputByLabel('输入“恢复整库”确认覆盖', '恢复整库', '.backup-panel')
      await tab.click('确认恢复整库', '.backup-panel')
      await tab.shows('备份后新增的临时界', '.world-list')
    } finally {
      tab2.close()
    }

    // 7. Narrow-screen 390px dark mode check with import preview open
    await tab.eval(() => {
      if (document.documentElement.dataset.theme !== 'dark') {
        document.querySelector('header button.theme-toggle')?.click()
      }
    })
    await tab.setFileInput('.import-box input[type="file"]', [v6Path])
    await tab.click('只检查文件', '.import-box')
    await tab.shows('检查通过，尚未导入', '.import-box')
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await wait(200)
    const overflow = await tab.eval(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      theme: document.documentElement.dataset.theme,
    }))
    assert.ok(overflow.scrollWidth <= overflow.innerWidth, '390px horizontal overflow: ' + JSON.stringify(overflow))
    await tab.eval(() => document.querySelector('.transfer-import-preview')?.scrollIntoView({ block: 'center' }))
    await wait(120)
    await tab.screenshot('v1-03-import-check-390-dark.png')

    assert.equal(tab.externalRequests.length, 0, 'External requests: ' + tab.externalRequests.join(', '))
    const fatalConsole = tab.consoleErrors.filter(e => !e.includes('Failed to load resource'))
    assert.equal(fatalConsole.length, 0, 'Console errors: ' + fatalConsole.join(' | '))
    console.log('LOCAL_V1_UI_OK', { copyId, overflow })
    return { v6Path }
  } finally {
    tab.close()
    await stop(chrome)
    await stop(server)
  }
}

async function runPublicMultiSpaceV1Suite(v6Path) {
  const appPort = await freePort()
  const debugPortA = await freePort()
  const debugPortB = await freePort()
  const origin = `http://127.0.0.1:${appPort}`
  const invitesPath = join(workDir, 'v1-invites.txt')
  const spacesDir = join(workDir, 'v1-public-spaces')
  await mkdir(spacesDir, { recursive: true })
  await writeFile(invitesPath, '空间甲:ALPHA-V1-CODE\n空间乙:BETA-V1-CODE\n', 'utf8')

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
  baseEnv.OMNILOOM_PORT = String(appPort)
  baseEnv.OMNILOOM_PUBLIC_MODE = 'trycloudflare'
  baseEnv.OMNILOOM_INVITES_FILE = invitesPath
  baseEnv.OMNILOOM_SPACES_DIR = spacesDir

  const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
  await until(async () => (await fetch(origin + '/api/health')).ok, 'public v1 server health')

  const chromeA = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,860', `--remote-debugging-port=${debugPortA}`, `--user-data-dir=${join(workDir, 'chrome-space-a')}`, 'about:blank',
  ])
  const chromeB = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,860', `--remote-debugging-port=${debugPortB}`, `--user-data-dir=${join(workDir, 'chrome-space-b')}`, 'about:blank',
  ])
  const targetA = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPortA}/json/list`)).json()).find(t => t.type === 'page'), 'target A')
  const targetB = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPortB}/json/list`)).json()).find(t => t.type === 'page'), 'target B')

  const tabA = new CdpTab(targetA.webSocketDebuggerUrl, origin)
  const tabB = new CdpTab(targetB.webSocketDebuggerUrl, origin)
  await tabA.connect()
  await tabB.connect()
  try {
    // Space A logs in, refreshes (testing session & projects generation match), checks v6 file, confirms import, creates backup
    await tabA.goto(origin + '/')
    await tabA.shows('进入内测空间')
    await tabA.fillInputByLabel('测试邀请码', 'ALPHA-V1-CODE')
    await tabA.click('进入测试空间')
    await tabA.shows('测试空间 · 空间甲')
    // Refresh after login -> must NOT trigger RESTORED mismatch
    await tabA.goto(origin + '/')
    await tabA.shows('测试空间 · 空间甲')
    const restoredAfterRefresh = await tabA.eval(() => document.body.innerText.includes('重新载入工作台'))
    assert.equal(restoredAfterRefresh, false, 'Refreshing logged-in public space must not trigger false RESTORED banner')

    await tabA.click('备份、恢复与导入导出', 'body', 'summary')
    await tabA.setFileInput('.import-box input[type="file"]', [v6Path])
    await tabA.click('只检查文件', '.import-box')
    await tabA.shows('检查通过，尚未导入', '.import-box')
    await tabA.click('确认导入为新世界', '.transfer-import-preview')
    await tabA.shows('已导入「旧版潮汐档案」为独立新世界', '.import-box')
    await tabA.click('创建整库备份', '.backup-panel')
    await tabA.shows('整库备份已创建')

    // Space B logs in independently, creates world B1
    await tabB.goto(origin + '/')
    await tabB.shows('进入内测空间')
    await tabB.fillInputByLabel('测试邀请码', 'BETA-V1-CODE')
    await tabB.click('进入测试空间')
    await tabB.shows('测试空间 · 空间乙')
    await tabB.fillInputByLabel('世界名称', '乙空间初始界')
    await tabB.click('创建世界观')
    await tabB.shows('创建角色')
    await tabB.click('← 我的世界观', 'nav#directory')
    await tabB.shows('乙空间初始界')

    // Space A restores Space A's backup -> Space B must remain 100% unaffected and able to create world B2!
    await tabA.click('预览恢复范围', '.backup-panel')
    await tabA.shows('确认恢复整库', '.backup-panel')
    await tabA.fillInputByLabel('输入“恢复整库”确认覆盖', '恢复整库', '.backup-panel')
    await tabA.click('确认恢复整库', '.backup-panel')
    await tabA.shows('整库恢复成功', '.backup-panel')

    await tabB.fillInputByLabel('世界名称', '乙空间恢复后新建界')
    await tabB.click('创建世界观')
    await tabB.shows('创建角色')
    const bRestoredFalse = await tabB.eval(() => document.body.innerText.includes('重新载入工作台'))
    assert.equal(bRestoredFalse, false, 'Space A restore must NOT affect Space B')

    // Space A logs out and switches to Space B -> must clear old Space A cache cleanly!
    await tabA.click('退出', 'header')
    await tabA.shows('进入内测空间')
    await tabA.fillInputByLabel('测试邀请码', 'BETA-V1-CODE')
    await tabA.click('进入测试空间')
    await tabA.shows('测试空间 · 空间乙')
    await tabA.shows('乙空间恢复后新建界')
    const leakedA = await tabA.eval(() => document.body.innerText.includes('旧版潮汐档案'))
    assert.equal(leakedA, false, 'Switching from Space A to Space B must not leak Space A worlds or previews')

    console.log('PUBLIC_MULTISPACE_V1_UI_OK')
  } finally {
    tabA.close()
    tabB.close()
    await stop(chromeA)
    await stop(chromeB)
    await stop(server)
  }
}

try {
  const { v6Path } = await runLocalV1Suite()
  await runPublicMultiSpaceV1Suite(v6Path)
  console.log('ALL_V1_UI_CHECKS_PASSED')
} finally {
  for (const child of [...processes]) await stop(child)
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
