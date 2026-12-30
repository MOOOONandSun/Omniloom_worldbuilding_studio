// Offline V0.5 full-stack browser E2E verification script (isolated temp DB + local headless Chrome via CDP).
// Run in an integrated V0.5 build directory (never against the author's real database).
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
assert.ok(existsSync(chromePath), 'Need local Chrome or OMNILOOM_CHROME')

const screenshotDir = process.env.OMNILOOM_V05_SHOTS || ''
if (screenshotDir) await mkdir(screenshotDir, { recursive: true })

const workDir = await mkdtemp(join(tmpdir(), 'omniloom-v05-ui-'))
const fixturesDir = join(workDir, 'fixtures')
await mkdir(fixturesDir, { recursive: true })

const processes = new Set()

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => resolve(port))
    })
  })
}

function launch(file, args, options = {}) {
  const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options })
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})
  processes.add(child)
  return child
}

async function stop(child) {
  if (!child) return
  const pid = child.pid
  if (pid && child.exitCode === null) {
    if (process.platform === 'win32') {
      try { await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }) }
      catch { /* already exited */ }
    } else {
      child.kill()
    }
  }
  processes.delete(child)
}

async function until(task, name, limit = 20_000) {
  const start = Date.now()
  let lastErr
  while (Date.now() - start < limit) {
    try {
      const value = await task()
      if (value) return value
    } catch (err) {
      lastErr = err
    }
    await wait(90)
  }
  throw new Error('Timed out: ' + name + (lastErr ? ' (' + lastErr.message + ')' : ''))
}

// ---------- Valid binary fixtures matching src/server/v05/files.ts ----------
function makePng(r, g, b) {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex')
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const t = Buffer.from(type, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0)
    return Buffer.concat([len, t, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(2, 0)
  ihdr.writeUInt32BE(2, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.from([
    0, r, g, b, r, g, b,
    0, r, g, b, r, g, b,
  ])
  const idat = deflateSync(raw)
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

// Valid minimal 1x1 3-component JPEG (decodable by Chrome and validJpeg)
const VALID_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==',
  'base64',
)

// Valid minimal 1x1 VP8 WebP (decodable by Chrome and webpChunks)
const VALID_WEBP = Buffer.from(
  'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
  'base64',
)

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'latin1')
const VALID_TXT = Buffer.from('织界 V0.5 虚构设定笔记：星港历第一年。\n', 'utf8')
const CORRUPT_PNG = Buffer.from('89504e470d0a1a0a0000000149484452deadbeef', 'hex')

const pngPath = join(fixturesDir, 'cover.png')
const jpgPath = join(fixturesDir, 'avatar.jpg')
const webpPath = join(fixturesDir, 'avatar-v2.webp')
const pdfPath = join(fixturesDir, 'dossier.pdf')
const txtPath = join(fixturesDir, 'notes.txt')
const corruptPngPath = join(fixturesDir, 'broken.png')
const exact10MibPath = join(fixturesDir, 'exact-10mib.txt')
const over10MibPath = join(fixturesDir, 'over-10mib.txt')
const truncatedJsonPath = join(fixturesDir, 'truncated.json')

await writeFile(pngPath, makePng(31, 110, 106))
await writeFile(jpgPath, VALID_JPEG)
await writeFile(webpPath, VALID_WEBP)
await writeFile(pdfPath, VALID_PDF)
await writeFile(txtPath, VALID_TXT)
await writeFile(corruptPngPath, CORRUPT_PNG)
await writeFile(exact10MibPath, Buffer.alloc(10 * 1024 * 1024, 0x41))
await writeFile(over10MibPath, Buffer.alloc(10 * 1024 * 1024 + 1, 0x41))
await writeFile(truncatedJsonPath, '{"application":"omniloom","format":"project-json","version":7', 'utf8')

// ---------- Minimal CDP Client ----------
class CdpTab {
  constructor(wsUrl, origin) {
    this.wsUrl = wsUrl
    this.origin = origin
    this.seq = 0
    this.pending = new Map()
    this.consoleErrors = []
    this.unexpectedRequests = []
    this.apiRequests = []
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', reject, { once: true })
    })
    this.ws.addEventListener('message', event => this.onMessage(event))
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('DOM.enable')
    await this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
  }

  onMessage(event) {
    const { id, method, params, result, error } = JSON.parse(event.data)
    if (id) {
      const cb = this.pending.get(id)
      if (!cb) return
      clearTimeout(cb.timer)
      this.pending.delete(id)
      if (error) cb.reject(new Error(error.message))
      else cb.resolve(result)
      return
    }
    if (method === 'Runtime.exceptionThrown') {
      this.consoleErrors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
    }
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      this.consoleErrors.push(params.args.map(a => a.value ?? a.description).join(' '))
    }
    if (method === 'Fetch.requestPaused') {
      const { requestId, request } = params
      const local = request.url.startsWith(this.origin + '/') || request.url.startsWith('blob:') || request.url.startsWith('data:')
      if (request.url.startsWith(this.origin + '/api/')) {
        this.apiRequests.push(request.method + ' ' + request.url.slice(this.origin.length))
      }
      if (!local) this.unexpectedRequests.push(request.url)
      void this.send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', local ? { requestId } : { requestId, errorReason: 'BlockedByClient' })
        .catch(() => {})
    }
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('CDP timeout: ' + method))
      }, 20_000)
      this.pending.set(id, { resolve, reject, timer })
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
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(screenshotDir, name), Buffer.from(data, 'base64'))
  }

  close() {
    try { this.ws?.close() } catch { /* ignore */ }
  }
}

async function runLocalSuite() {
  const appPort = await freePort()
  const debugPort = await freePort()
  const origin = `http://127.0.0.1:${appPort}`
  const dbPath = join(workDir, 'local-qa.sqlite')
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
  baseEnv.OMNILOOM_PORT = String(appPort)
  baseEnv.OMNILOOM_DB_PATH = dbPath

  const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
  await until(async () => (await fetch(origin + '/api/health')).ok, 'local server health')
  const session = await (await fetch(origin + '/api/session')).json()
  assert.equal(session.publicMode, false, 'Must run in local mode')
  let generation = (await fetch(origin + '/api/projects')).headers.get('x-omniloom-generation')
  assert.ok(generation, 'Missing database generation header')

  async function api(path, body, method = body ? 'POST' : 'GET') {
    const res = await fetch(origin + '/api' + path, {
      method,
      headers: body !== undefined ? {
        'Content-Type': 'application/json',
        'x-omniloom-write': '1',
        'x-omniloom-generation': generation,
      } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    })
    const data = await res.json()
    assert.ok(res.ok, `${method} ${path} -> ${res.status} ${JSON.stringify(data)}`)
    return data
  }

  // Launch headless Chrome
  const userDataDir = join(workDir, 'chrome-local')
  const chrome = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1360,920', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`, 'about:blank',
  ])
  const targets = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
    return list.find(t => t.type === 'page')
  }, 'chrome target')

  const tab = new CdpTab(targets.webSocketDebuggerUrl, origin)
  await tab.connect()
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 920, deviceScaleFactor: 1, mobile: false })

  try {
    // 1. Open app & create World A through UI
    await tab.goto(origin + '/')
    await tab.shows('我的世界观')
    await tab.fillInputByLabel('世界名称', '星港测试界')
    await tab.click('创建世界观')
    await tab.shows('世界观封面')
    const worldAId = await tab.eval(() => {
      const m = /#\/world\/([0-9a-f-]{36})/i.exec(location.hash)
      return m ? m[1] : ''
    })
    assert.ok(worldAId, 'World A ID must appear in hash')

    // 2. Upload World Cover (PNG) via UI & verify real rendered pixels
    await tab.setFileInput('section[aria-label="世界观封面"] input[type="file"]', [pngPath])
    await tab.shows('世界观封面已更新为「cover.png」')
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="世界观封面"] img')
      return !!img && img.complete && img.naturalWidth === 2
    }), 'world cover image decoded')
    await tab.screenshot('01-world-cover-desktop.png')

    // 3. Upload World Attachment (PNG) + 10 MiB exact TXT + reject >10 MiB TXT
    await tab.setFileInput('section[aria-label="世界观附件"] input[type="file"]', [pngPath])
    await tab.fillInputByLabel('附件说明', '星港地图原稿', 'section[aria-label="世界观附件"]')
    await tab.click('上传附件', 'section[aria-label="世界观附件"]')
    await tab.shows('已上传附件「cover.png」', 'section[aria-label="世界观附件"]')

    await tab.setFileInput('section[aria-label="世界观附件"] input[type="file"]', [over10MibPath])
    await tab.shows('超出单件上限', 'section[aria-label="世界观附件"]')

    await tab.setFileInput('section[aria-label="世界观附件"] input[type="file"]', [exact10MibPath])
    await tab.click('上传附件', 'section[aria-label="世界观附件"]')
    await tab.shows('已上传附件「exact-10mib.txt」', 'section[aria-label="世界观附件"]', 40_000)
    await tab.shows('exact-10mib.txt', 'section[aria-label="世界观附件"] .v05-file-list')

    // Rename & description edit + concurrent 409 ATTACHMENT_CHANGED verification
    await tab.click('改名/说明', 'section[aria-label="世界观附件"]')
    const worldAtts = await api(`/projects/${worldAId}/v05/attachments?ownerType=world&role=attachment&limit=25`)
    const targetAtt = worldAtts.items[0]
    assert.ok(targetAtt, 'Expected uploaded world attachment')
    // Simulate Tab 2 updating the same attachment concurrently
    await api(`/projects/${worldAId}/v05/attachments/${targetAtt.id}`, {
      expectedVersion: targetAtt.version,
      filename: 'tab2-updated.txt',
      description: '另一标签页的说明',
    }, 'PATCH')
    await tab.fillInputByLabel('说明', '我未保存的新说明', 'section[aria-label="世界观附件"] .v05-file-edit')
    await tab.click('保存修改', 'section[aria-label="世界观附件"] .v05-file-edit')
    await tab.shows('检测到其他页面的较新保存', 'section[aria-label="世界观附件"]')
    const preservedDraft = await tab.eval(() => document.querySelector('section[aria-label="世界观附件"] .v05-file-edit textarea')?.value)
    assert.equal(preservedDraft, '我未保存的新说明', 'Typed description must survive 409 conflict')
    await tab.click('以我的修改覆盖保存', 'section[aria-label="世界观附件"] .v05-file-edit')
    await tab.shows('已更新附件', 'section[aria-label="世界观附件"]')

    // Delete & Restore attachment via Trash tab
    await tab.click('删除', 'section[aria-label="世界观附件"] .v05-file-row')
    await tab.click('确认删除', 'dialog[open]')
    await tab.shows('移入回收站', 'section[aria-label="世界观附件"]')
    await tab.click('回收站', 'section[aria-label="世界观附件"]')
    await tab.shows('恢复附件', 'section[aria-label="世界观附件"]')
    await tab.click('恢复附件', 'section[aria-label="世界观附件"]')
    await tab.shows('已恢复附件', 'section[aria-label="世界观附件"]')

    // 4. Create Character Entity, test Avatar Upload, 2-step Replace, Failed Replace + One-click Old Avatar Restore, and Entity JPEG Attachment
    await tab.click('创建角色')
    await tab.fillInputByLabel('角色名称', '艾拉')
    await tab.click('保存')
    await tab.shows('资料头像')
    await tab.setFileInput('section[aria-label="资料头像"] input[type="file"]', [jpgPath])
    await tab.shows('资料头像已更新为「avatar.jpg」')
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="资料头像"] img')
      return !!img && img.complete && img.naturalWidth > 0
    }), 'entity jpg avatar decoded')

    // Two-step replace JPG -> WebP
    await tab.setFileInput('section[aria-label="资料头像"] input[type="file"]', [webpPath])
    await tab.shows('更换资料头像', 'dialog[open]')
    await tab.click('确认更换', 'dialog[open]')
    await tab.shows('已更换资料头像为「avatar-v2.webp」')
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="资料头像"] img')
      return !!img && img.complete && img.naturalWidth > 0
    }), 'entity webp avatar decoded')
    await tab.screenshot('02-entity-avatar-desktop.png')

    // Failed Step-2 replacement with corrupted PNG -> verify One-click Restore Old Image
    await tab.setFileInput('section[aria-label="资料头像"] input[type="file"]', [corruptPngPath])
    await tab.shows('更换资料头像', 'dialog[open]')
    await tab.click('确认更换', 'dialog[open]')
    await tab.shows('一键恢复旧图（avatar-v2.webp）')
    await tab.click('一键恢复旧图（avatar-v2.webp）')
    await tab.shows('已恢复资料头像「avatar-v2.webp」')
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="资料头像"] img')
      return !!img && img.complete && img.naturalWidth > 0
    }), 'entity avatar restored after failed replace')

    // Upload Entity JPEG attachment
    await tab.setFileInput('section[aria-label="资料附件"] input[type="file"]', [jpgPath])
    await tab.click('上传附件', 'section[aria-label="资料附件"]')
    await tab.shows('已上传附件「avatar.jpg」', 'section[aria-label="资料附件"]')

    // 5. Document (WebP attachment), Event (PDF attachment), Novel (Cover PNG + TXT attachment)
    await tab.click('自由文档', 'nav#directory')
    await tab.click('＋ 新建文档')
    await tab.fillInputByLabel('标题', '星港商约')
    await tab.eval(() => {
      const ta = document.querySelector('textarea[aria-label="正文"]')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, '第一条：自由通商。')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await tab.click('保存文档（Ctrl+S）')
    await tab.shows('文档附件')
    await tab.setFileInput('section[aria-label="文档附件"] input[type="file"]', [webpPath])
    await tab.click('上传附件', 'section[aria-label="文档附件"]')
    await tab.shows('已上传附件「avatar-v2.webp」', 'section[aria-label="文档附件"]')

    await tab.click('事件', 'nav#directory')
    await tab.click('＋ 新建事件')
    await tab.fillInputByLabel('标题', '开港仪式')
    await tab.click('保存事件')
    await tab.shows('事件附件')
    await tab.setFileInput('section[aria-label="事件附件"] input[type="file"]', [pdfPath])
    await tab.click('上传附件', 'section[aria-label="事件附件"]')
    await tab.shows('已上传附件「dossier.pdf」', 'section[aria-label="事件附件"]')

    await tab.click('小说工坊', 'nav#directory')
    await tab.click('＋ 新建小说')
    await tab.fillInputByLabel('作品标题', '星港编年')
    await tab.click('创建小说')
    await tab.shows('小说封面')
    await tab.setFileInput('section[aria-label="小说封面"] input[type="file"]', [pngPath])
    await tab.shows('小说封面已更新为「cover.png」')
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="小说封面"] img')
      return !!img && img.complete && img.naturalWidth === 2
    }), 'novel cover decoded')
    await tab.setFileInput('section[aria-label="小说附件"] input[type="file"]', [txtPath])
    await tab.click('上传附件', 'section[aria-label="小说附件"]')
    await tab.shows('已上传附件「notes.txt」', 'section[aria-label="小说附件"]')

    // 6. Seed 25 more world attachments (total >25) and verify Attachments Library pagination + filters
    const txtB64 = VALID_TXT.toString('base64')
    for (let i = 1; i <= 25; i++) {
      await api(`/projects/${worldAId}/v05/attachments`, {
        filename: `batch-${String(i).padStart(2, '0')}.txt`,
        mime: 'text/plain',
        contentBase64: txtB64,
      })
    }
    await tab.click('附件与媒体', 'nav#directory')
    await tab.shows('加载更多（已显示 25 /')
    await tab.screenshot('03-attachments-library-desktop.png')
    await tab.click('加载更多')
    await until(() => tab.eval(() => document.querySelectorAll('section[aria-label="附件筛选与管理"] .v05-file-row').length > 25), 'attachments pagination loaded >25')

    // 7. P2: Seed 102 rule sets, 52 versions on rule set #1, and 52 runs on an experiment, then verify UI Load More
    const simpleProgram = { rules: [{ name: '步进增长', set: { key: 'x', value: { op: 'add', left: { variable: 'x' }, right: 1 } } }] }
    let firstRuleSetId = ''
    for (let i = 1; i <= 102; i++) {
      const created = await api(`/projects/${worldAId}/v04/rule-sets`, {
        name: `规则集-${String(i).padStart(3, '0')}`,
        summary: `分页测试 ${i}`,
        program: simpleProgram,
      })
      if (i === 1) firstRuleSetId = created.id
    }
    for (let v = 1; v <= 51; v++) {
      await api(`/projects/${worldAId}/v04/rule-sets/${firstRuleSetId}/versions`, {
        expectedVersion: v,
        program: { rules: [{ name: '步进增长', set: { key: 'x', value: { op: 'add', left: { variable: 'x' }, right: v + 1 } } }] },
      })
    }
    const overview = await api(`/projects/${worldAId}`)
    const exp = await api(`/projects/${worldAId}/v04/experiments`, {
      title: '分页推演实验',
      branchId: overview.project.mainBranchId,
      startTick: 0,
      stepTicks: 1,
      bindings: [{ kind: 'parameter', key: 'x', unit: '', value: 1 }],
    })
    for (let r = 1; r <= 52; r++) {
      await api(`/projects/${worldAId}/v04/experiments/${exp.id}/runs`, {
        mode: 'rules',
        steps: 1,
        seed: r,
        program: simpleProgram,
      })
    }

    await tab.click('推演沙盒', 'nav#directory')
    await tab.shows('加载更多运行记录')
    await tab.click('加载更多运行记录')
    await until(() => tab.eval(() => document.querySelectorAll('.sim-run-card').length === 52), 'all 52 runs loaded')

    await tab.click('规则与模板库')
    await tab.shows('加载更多规则集')
    await tab.click('加载更多规则集')
    await until(() => tab.eval(() => document.querySelectorAll('section[aria-label="自定义规则集"] .v03-item').length === 102), 'all 102 rule sets loaded')
    // Select 规则集-001 (which has 52 versions)
    await tab.click('规则集-001', 'section[aria-label="自定义规则集"]')
    await tab.shows('加载更多版本')
    await tab.click('加载更多版本')
    await tab.shows('v1', 'section[aria-label="自定义规则集"]')

    // 8. P0: Return home, test Export Preview, Export Download (v7 with attachments), Re-import v7 + >32 MiB v6 + truncated rejection
    await tab.click('← 我的世界观', 'nav#directory')
    await tab.shows('备份、恢复与导入导出')
    await tab.eval(() => {
      const details = document.querySelector('details.backup-panel')
      if (details && !details.open) details.querySelector('summary')?.click()
    })
    await tab.shows('导出预检结果')
    await tab.shows('可导回本机')
    await tab.eval(() => document.querySelector('.transfer-preview-card')?.scrollIntoView({ block: 'center' }))
    await tab.screenshot('04-backup-transfer-desktop.png')

    // Fetch real v7 export bytes and write to disk so we can feed it into the browser's <input type="file">
    const v7Res = await fetch(`${origin}/api/projects/${worldAId}/export`)
    assert.equal(v7Res.status, 200)
    const v7Buf = Buffer.from(await v7Res.arrayBuffer())
    const v7Path = join(fixturesDir, 'exported-v7.json')
    await writeFile(v7Path, v7Buf)

    // Also trigger the actual UI "下载世界观 JSON" button to verify zero error & status receipt
    await tab.click('下载世界观 JSON')
    await tab.shows('已保存 omniloom-')

    // Import truncated JSON -> must fail cleanly without adding a project
    const beforeCount = (await api('/projects')).length
    await tab.setFileInput('.import-box input[type="file"]', [truncatedJsonPath])
    await tab.click('直接导入为新世界', '.import-box')
    await tab.shows('导入未完成', '.import-box')
    assert.equal((await api('/projects')).length, beforeCount, 'Truncated import must not leave partial project')

    // Build a >32 MiB valid v6 JSON (by downgrading a clean empty-attachment world export to v6 with large Chinese documents)
    const v6World = await api('/projects', { name: '大于32M旧版世界', summary: '', timeUnit: '年', templateId: 'blank', calendarPreset: 'standard365' })
    const bigBody = '星港旧史记录。'.repeat(14_000) // ~98,000 chars (< 100k doc limit, ~294 KB UTF-8 per doc)
    for (let d = 0; d < 120; d++) {
      await api(`/projects/${v6World.id}/documents`, { title: `旧档-${d + 1}`, body: bigBody, tags: [], entityIds: [] })
    }
    const bigRaw = await (await fetch(`${origin}/api/projects/${v6World.id}/export`)).json()
    bigRaw.version = 6
    bigRaw.schemaVersion = 8
    delete bigRaw.data.attachments
    for (const row of bigRaw.data.branches ?? []) { delete row.version; delete row.archived_at }
    for (const row of bigRaw.data.historical_snapshots ?? []) { delete row.version }
    for (const row of bigRaw.data.simulation_experiments ?? []) { delete row.version; delete row.archived_at }
    for (const row of bigRaw.data.simulation_rule_sets ?? []) { delete row.version }
    const bigV6Buf = Buffer.from(JSON.stringify(bigRaw), 'utf8')
    assert.ok(bigV6Buf.length > 32 * 1024 * 1024, `Expected >32 MiB v6 file, got ${bigV6Buf.length}`)
    const bigV6Path = join(fixturesDir, 'large-v6.json')
    await writeFile(bigV6Path, bigV6Buf)

    // Import >32 MiB v6 via browser file input
    await tab.setFileInput('.import-box input[type="file"]', [bigV6Path])
    await tab.click('直接导入为新世界', '.import-box')
    await tab.shows('已导入「大于32M旧版世界」为独立新世界', '.import-box', 60_000)
    await until(() => tab.eval(() => !document.querySelector('.import-box input[type="file"]')?.disabled), 'import input ready for v7')

    // Import v7 (with attachments) via browser file input & open imported copy
    await tab.setFileInput('.import-box input[type="file"]', [v7Path])
    await tab.click('直接导入为新世界', '.import-box')
    await tab.shows('已导入「星港测试界」为独立新世界', '.import-box', 60_000)
    const receiptText = await tab.eval(() => document.querySelector('.transfer-receipt')?.innerText || '')
    assert.ok(/\d+ 个附件/.test(receiptText), 'Import receipt must show attachment count: ' + receiptText)
    await tab.click('立即打开新世界', '.import-box')
    await until(() => tab.eval(oldId => {
      const m = /#\/world\/([0-9a-f-]{36})/i.exec(location.hash)
      return !!m && m[1] !== oldId
    }, worldAId), 'opened distinct imported copy')
    await until(() => tab.eval(() => {
      const img = document.querySelector('section[aria-label="世界观封面"] img')
      return !!img && img.complete && img.naturalWidth === 2
    }), 'imported world cover intact')

    // 9. Whole-DB Backup + Preview + Restore + 409 RESTORED draft preservation in Tab 2
    await tab.click('← 我的世界观', 'nav#directory')
    await tab.shows('备份、恢复与导入导出')
    await tab.eval(() => {
      const details = document.querySelector('details.backup-panel')
      if (details && !details.open) details.querySelector('summary')?.click()
    })
    await tab.click('创建整库备份')
    await tab.shows('整库备份已创建')

    // Open Tab 2 with unsaved input
    const tab2Target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(origin + '/')}`, { method: 'PUT' })).json()
    const tab2 = new CdpTab(tab2Target.webSocketDebuggerUrl, origin)
    await tab2.connect()
    try {
      await tab2.shows('我的世界观')
      await tab2.fillInputByLabel('世界名称', '不能丢失的草稿世界')

      // Tab 1 previews and restores whole DB
      await tab.click('预览恢复范围')
      await tab.shows('输入“恢复整库”确认覆盖')
      await tab.fillInputByLabel('输入“恢复整库”确认覆盖', '恢复整库')
      await tab.click('确认恢复整库')
      await tab.shows('整库恢复成功', 'body', 40_000)

      // Tab 2 should show restored alert, preserve unsaved input, and NOT set inert on #body
      await tab2.shows('重新载入工作台')
      const tab2Check = await tab2.eval(() => {
        const body = document.getElementById('body')
        const input = document.querySelector('form.start input')
        return { inert: body?.hasAttribute('inert'), value: input?.value }
      })
      assert.equal(tab2Check.inert, false, 'Old tab #body must NOT be inert so author can copy unsaved input')
      assert.equal(tab2Check.value, '不能丢失的草稿世界', 'Unsaved input must be preserved after restore')
    } finally {
      tab2.close()
    }

    // 10. 390px Mobile Responsive + Dark Theme check
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await tab.eval(() => document.querySelector('header button.theme-toggle')?.click())
    await tab.goto(`${origin}/#/world/${worldAId}/attachments`)
    await tab.shows('全部附件与媒体')
    const overflow = await tab.eval(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      theme: document.documentElement.dataset.theme,
    }))
    assert.ok(overflow.scrollWidth <= overflow.innerWidth + 1, `390px horizontal overflow: ${overflow.scrollWidth} > ${overflow.innerWidth}`)
    assert.equal(overflow.theme, 'dark')
    await tab.screenshot('05-attachments-390-dark.png')

    assert.deepEqual(tab.unexpectedRequests, [], 'Unexpected external network requests: ' + tab.unexpectedRequests.join(', '))
    const fatalErrors = tab.consoleErrors.filter(e => !e.includes('409') && !e.includes('422') && !e.includes('400'))
    assert.deepEqual(fatalErrors, [], 'Browser console errors: ' + fatalErrors.join('\n'))
    console.log('LOCAL_V05_UI_OK', { worldAId, v7Bytes: v7Buf.length, v6Bytes: bigV6Buf.length, overflow })
  } finally {
    tab.close()
    await stop(chrome)
    await stop(server)
  }
}

async function runPublicModeCheck() {
  const appPort = await freePort()
  const debugPort = await freePort()
  const origin = `http://127.0.0.1:${appPort}`
  const invitesPath = join(workDir, 'test-invites.txt')
  const spacesDir = join(workDir, 'public-spaces')
  await mkdir(spacesDir, { recursive: true })
  await writeFile(invitesPath, '虚构测试员:TEST-INVITE-V05-ONLY\n', 'utf8')
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('OMNILOOM_')))
  baseEnv.OMNILOOM_PORT = String(appPort)
  baseEnv.OMNILOOM_PUBLIC_MODE = 'trycloudflare'
  baseEnv.OMNILOOM_INVITES_FILE = invitesPath
  baseEnv.OMNILOOM_SPACES_DIR = spacesDir

  const server = launch(process.execPath, ['dist/server/main.js', '--no-open'], { env: baseEnv })
  await until(async () => (await fetch(origin + '/api/health')).ok, 'public mode server health')
  const session = await (await fetch(origin + '/api/session')).json()
  assert.equal(session.publicMode, true)

  const chrome = launch(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,860', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(workDir, 'chrome-pub')}`, 'about:blank',
  ])
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
    return list.find(t => t.type === 'page')
  }, 'public chrome target')

  const tab = new CdpTab(target.webSocketDebuggerUrl, origin)
  await tab.connect()
  try {
    await tab.goto(origin + '/')
    await tab.shows('进入内测空间')
    await tab.fillInputByLabel('测试邀请码', 'TEST-INVITE-V05-ONLY')
    await tab.click('进入测试空间')
    await tab.shows('我的世界观')

    // Verify full backup, restore, and single-world import/export are enabled in public mode
    await tab.click('备份、恢复与导入导出', 'body', 'summary')
    await tab.shows('整库备份与恢复')
    const homeFlags = await tab.eval(() => {
      const text = document.body.innerText
      return {
        hasImport: text.includes('导入单个世界观'),
        hasWholeBackup: text.includes('创建整库备份'),
        hasBackupSummary: text.includes('备份、恢复与导入导出'),
      }
    })
    assert.equal(homeFlags.hasImport, true, 'Import must be enabled in public mode')
    assert.equal(homeFlags.hasWholeBackup, true, 'Whole-space backup must be enabled in public mode')
    assert.equal(homeFlags.hasBackupSummary, true)

    await tab.fillInputByLabel('世界名称', '公网完整功能测试界')
    await tab.click('创建世界观')
    await tab.shows('创建角色')
    await tab.shows('世界观封面')
    await tab.shows('附件与媒体')
    await tab.shows('推演沙盒')

    const pubWorldFlags = await tab.eval(() => ({
      hasAttachmentsNav: document.body.innerText.includes('附件与媒体'),
      hasCoverSection: !!document.querySelector('section[aria-label="世界观封面"]'),
      hasSimNav: document.body.innerText.includes('推演沙盒'),
    }))
    assert.equal(pubWorldFlags.hasAttachmentsNav, true, 'Attachments nav must be enabled in public mode')
    assert.equal(pubWorldFlags.hasCoverSection, true, 'World cover must be enabled in public mode')
    assert.equal(pubWorldFlags.hasSimNav, true, 'Simulation nav must be enabled in public mode')
    console.log('PUBLIC_MODE_V05_UI_OK')
  } finally {
    tab.close()
    await stop(chrome)
    await stop(server)
  }
}

try {
  await runLocalSuite()
  await runPublicModeCheck()
  console.log('ALL_V05_UI_CHECKS_PASSED')
} finally {
  for (const child of [...processes]) await stop(child)
  await rm(workDir, { recursive: true, force: true }).catch(() => {})
}
