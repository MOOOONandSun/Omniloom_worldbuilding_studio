import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { apiOrigin, defaultApiPort, devOrigin, isAllowedRequest, resolveApiPort } from '../src/server/local.js'
import {
  clientKeyFromRequest, deriveSpaceId, maxTrackedClients, parseInviteCodes, parseInviteLines, PublicSpaceManager,
} from '../src/server/public-spaces.js'
import { databaseGenerationHeader } from '../src/shared/backups.js'
import { healthSchema } from '../src/shared/health.js'
import { projectWriteHeader } from '../src/shared/projects.js'

const local = new URL(apiOrigin).host
const dev = new URL(devOrigin).host
const url = '/api/health'
const app = createApp()

describe('本地服务', () => {
  it('返回前端可识别且不会缓存的健康状态', async () => {
    const res = await app.inject({ url, headers: { host: local, origin: apiOrigin } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(healthSchema.parse(res.json())).toEqual({ service: 'omniloom', status: 'ok' })
  })

  it.each([
    { host: 'example.org' },
    { host: local, origin: 'https://example.org' },
    { host: local, origin: 'null' },
    { host: local, 'sec-fetch-site': 'cross-site' },
    { host: dev, origin: devOrigin },
  ])('生产服务拒绝非本机同源请求 %o', async (headers) => {
    const res = await app.inject({ url, headers })
    expect(res.statusCode).toBe(403)
  })

  it('开发模式允许本机 Vite 代理', async () => {
    const api = createApp({ development: true })
    try {
      const res = await api.inject({ url, headers: { host: dev, origin: devOrigin } })
      expect(res.statusCode).toBe(200)
    } finally {
      await api.close()
    }
  })

  it('不会把未知接口当作正常响应', async () => {
    const res = await app.inject({ url: '/api/missing', headers: { host: local } })
    expect(res.statusCode).toBe(404)
    expect(healthSchema.safeParse(res.json()).success).toBe(false)
  })

  it('仅引导 localhost 首页的正常浏览器导航到固定本机地址', async () => {
    const site = createApp({ clientDir: join(import.meta.dirname, '../public') })
    const navigation = {
      host: new URL(apiOrigin).host.replace('127.0.0.1', 'localhost'),
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none',
    }
    try {
      const home = await site.inject({ url: '/', headers: navigation })
      expect(home.statusCode).toBe(302)
      expect(home.headers.location).toBe(apiOrigin + '/')
      expect(home.headers['cache-control']).toBe('no-store')

      const blocked = [
        { url: '/api/health', headers: navigation },
        { url: '/compass.svg', headers: navigation },
        { url: '/?next=https://example.org', headers: navigation },
        { url: '/', headers: { host: navigation.host } },
        { url: '/', headers: { ...navigation, host: 'example.org' } },
        { url: '/', headers: { ...navigation, origin: 'null' } },
        { url: '/', headers: { ...navigation, origin: 'https://example.org' } },
        { url: '/', headers: { ...navigation, 'sec-fetch-site': 'cross-site' } },
        { url: '/', headers: { ...navigation, 'sec-fetch-dest': 'iframe' } },
      ]
      for (const request of blocked) expect((await site.inject(request)).statusCode).toBe(403)
      expect((await site.inject({ method: 'POST', url: '/', headers: navigation })).statusCode).toBe(403)
    } finally {
      await site.close()
    }
  })

  it('静态服务只提供指定目录中的资源，并保持接口来源限制', async () => {
    const site = createApp({ clientDir: join(import.meta.dirname, '../public') })
    try {
      const headers = { host: local }
      const icon = await site.inject({ url: '/compass.svg', headers })
      expect(icon.statusCode).toBe(200)
      expect(icon.headers['content-security-policy']).toContain("default-src 'self'")
      expect(icon.headers['content-security-policy']).toContain("script-src 'self';")
      expect(icon.headers['content-security-policy']).not.toContain('sha256-pTcgY0yp9oeofLJJ3Qb5LMT7SXrfo0yfrjkbMNtu3Bw=')
      expect(icon.headers['content-security-policy']).not.toContain('sha256-')
      const blocked = await site.inject({ url: '/compass.svg', headers: { host: 'example.org' } })
      expect(blocked.statusCode).toBe(403)
      for (const path of ['/package.json', '/src/server/main.ts', '/README.md']) {
        expect((await site.inject({ url: path, headers })).statusCode).toBe(404)
      }
    } finally {
      await site.close()
    }
  })
  it('严格校验 OMNILOOM_PORT 端口并在非法或缺失时回退默认端口', () => {
    expect(resolveApiPort('1024')).toBe(1024)
    expect(resolveApiPort('4310')).toBe(4310)
    expect(resolveApiPort('4320')).toBe(4320)
    expect(resolveApiPort(' 8080 ')).toBe(8080)
    expect(resolveApiPort('65535')).toBe(65535)
    for (const invalid of [
      undefined, '', '   ', '0', '1023', '65536', '-4310', '+4310',
      '4310.5', '04310', '4310abc', '0x10d6', 'NaN', '999999999999999999',
    ]) {
      expect(resolveApiPort(invalid), `input=${String(invalid)}`).toBe(defaultApiPort)
    }
  })

  it('校验公网与本地主机来源规则，并正确解析邀请码清单', () => {
    expect(isAllowedRequest({ host: 'abc-123.trycloudflare.com' }, { port: 4310 })).toBe(false)
    expect(isAllowedRequest(
      { host: 'abc-123.trycloudflare.com', origin: 'https://abc-123.trycloudflare.com' },
      { port: 4310, publicMode: 'trycloudflare' },
    )).toBe(true)
    expect(isAllowedRequest(
      { host: 'abc-123.trycloudflare.com', origin: 'http://abc-123.trycloudflare.com' },
      { port: 4310, publicMode: 'trycloudflare' },
    )).toBe(false)
    expect(isAllowedRequest(
      { host: 'a.b.trycloudflare.com' },
      { port: 4310, publicMode: 'trycloudflare' },
    )).toBe(false)
    expect(isAllowedRequest(
      { host: 'abc-123.trycloudflare.com', 'sec-fetch-site': 'cross-site' },
      { port: 4310, publicMode: 'trycloudflare' },
    )).toBe(false)
    expect(isAllowedRequest(
      { host: 'demo.example.com', origin: 'https://demo.example.com' },
      { port: 4310, publicMode: 'custom', publicOrigin: 'https://demo.example.com' },
    )).toBe(true)
    expect(isAllowedRequest(
      { host: 'abc-123.trycloudflare.com' },
      { port: 4310, publicMode: 'custom', publicOrigin: 'https://demo.example.com' },
    )).toBe(false)

    expect(parseInviteLines('# 注释\n\n朋友甲:alpha-1234\nbeta-5678\n短:123\n')).toEqual([
      { label: '朋友甲', code: 'alpha-1234' },
      { code: 'beta-5678' },
    ])
    expect(parseInviteCodes('甲:code-1111, code-2222, bad')).toEqual([
      { label: '甲', code: 'code-1111' },
      { code: 'code-2222' },
    ])
  })

  it('公网测试模式支持邀请码登录、限流、独立空间隔离及全功能开放（含备份恢复代次隔离）', async () => {
    const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-public-spaces-'))
    const tunnelHost = 'demo-room.trycloudflare.com'
    const tunnelOrigin = `https://${tunnelHost}`
    const publicApp = createApp({
      clientDir: join(import.meta.dirname, '../public'),
      publicTest: {
        mode: 'trycloudflare',
        spacesDir,
        sessionSecret: 'test-session-secret-32-bytes-minimum',
        invites: [
          { label: '朋友甲', code: 'invite-alpha-01' },
          { code: 'invite-beta-02' },
        ],
      },
    })
    try {
      const baseHeaders = { host: tunnelHost, origin: tunnelOrigin, 'x-forwarded-proto': 'https' }
      const writeHeaders = {
        ...baseHeaders,
        [projectWriteHeader]: '1',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      }

      // 无需登录即可访问健康检查、静态资源与会话状态
      expect((await publicApp.inject({ url: '/api/health', headers: { host: tunnelHost } })).statusCode).toBe(200)
      expect((await publicApp.inject({ url: '/compass.svg', headers: { host: tunnelHost } })).statusCode).toBe(200)
      const beforeSession = await publicApp.inject({ url: '/api/session', headers: { host: tunnelHost } })
      expect(beforeSession.statusCode).toBe(200)
      expect(beforeSession.json()).toEqual({ publicMode: true, authenticated: false })

      // 未登录拒绝访问业务接口
      const unauth = await publicApp.inject({ url: '/api/projects', headers: { host: tunnelHost } })
      expect(unauth.statusCode).toBe(401)
      expect(unauth.json()).toEqual({ code: 'AUTH_REQUIRED', message: '请先输入测试邀请码进入你的独立空间' })

      // 防爆破限流：同一 X-Forwarded-For 连续失败 10 次后返回 429
      for (let i = 0; i < 10; i++) {
        const failed = await publicApp.inject({
          method: 'POST', url: '/api/session/login',
          headers: { ...writeHeaders, 'x-forwarded-for': '203.0.113.10' },
          payload: { code: 'wrong-code' },
        })
        expect(failed.statusCode).toBe(401)
        expect(failed.json().code).toBe('INVALID_INVITE')
      }
      const limited = await publicApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'x-forwarded-for': '203.0.113.10' },
        payload: { code: 'invite-alpha-01' },
      })
      expect(limited.statusCode).toBe(429)
      expect(limited.json().code).toBe('RATE_LIMITED')

      // 朋友甲从其他 IP 登录（免除 RESTORED 代次拦截），获得 HttpOnly + SameSite=Lax + Secure Cookie
      const loginA = await publicApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'x-forwarded-for': '203.0.113.20' },
        payload: { code: 'invite-alpha-01' },
      })
      expect(loginA.statusCode, loginA.body).toBe(200)
      expect(loginA.json()).toEqual({ publicMode: true, authenticated: true, spaceLabel: '朋友甲' })
      const setCookieA = String(loginA.headers['set-cookie'])
      expect(setCookieA).toContain('omniloom_session=')
      expect(setCookieA).toContain('HttpOnly')
      expect(setCookieA).toContain('SameSite=Lax')
      expect(setCookieA).toContain('Secure')
      const cookieA = setCookieA.split(';')[0]!
      const generation = String(loginA.headers[databaseGenerationHeader])

      const sessionA = await publicApp.inject({ url: '/api/session', headers: { host: tunnelHost, cookie: cookieA } })
      expect(sessionA.json()).toEqual({ publicMode: true, authenticated: true, spaceLabel: '朋友甲' })

      // 朋友甲创建世界观，完整开放 V0.4 推演、V0.5 附件、单世界导入导出及本空间整库备份恢复
      const createdA = await publicApp.inject({
        method: 'POST', url: '/api/projects',
        headers: { ...writeHeaders, cookie: cookieA, [databaseGenerationHeader]: generation },
        payload: { name: '甲的世界' },
      })
      expect(createdA.statusCode, createdA.body).toBe(201)
      const projectA = createdA.json<{ id: string }>()
      for (const path of ['graph?tick=0', 'timeline', 'revisions', 'checks?tick=0']) {
        const url = '/api/projects/' + projectA.id + '/' + path
        expect((await publicApp.inject({ url, headers: { host: tunnelHost } })).statusCode).toBe(401)
        expect((await publicApp.inject({ url, headers: { host: tunnelHost, cookie: cookieA } })).statusCode).toBe(200)
      }

      const simUrl = '/api/projects/' + projectA.id + '/v04/capabilities'
      expect((await publicApp.inject({ url: simUrl, headers: { host: tunnelHost } })).statusCode).toBe(401)
      const simCaps = await publicApp.inject({ url: simUrl, headers: { host: tunnelHost, cookie: cookieA } })
      expect(simCaps.statusCode, simCaps.body).toBe(200)
      expect(simCaps.json().api).toBe('omniloom-v0.4-backend')

      for (const endpoint of ['capabilities', 'attachments']) {
        const url = '/api/projects/' + projectA.id + '/v05/' + endpoint
        expect((await publicApp.inject({ url, headers: { host: tunnelHost } })).statusCode).toBe(401)
        const allowed = await publicApp.inject({ url, headers: { host: tunnelHost, cookie: cookieA } })
        expect(allowed.statusCode, allowed.body).toBe(200)
      }

      // 朋友甲上传本空间附件并导出/重导入含附件的单世界 JSON
      const uploadedA = await publicApp.inject({
        method: 'POST', url: `/api/projects/${projectA.id}/v05/attachments`,
        headers: { ...writeHeaders, cookie: cookieA, [databaseGenerationHeader]: generation },
        payload: {
          ownerType: 'world',
          role: 'attachment',
          filename: 'note.txt',
          mime: 'text/plain',
          contentBase64: Buffer.from('公网测试空间附件', 'utf8').toString('base64'),
          description: '独立空间测试',
        },
      })
      expect(uploadedA.statusCode, uploadedA.body).toBe(201)

      const exportedA = await publicApp.inject({
        url: `/api/projects/${projectA.id}/export`,
        headers: { host: tunnelHost, cookie: cookieA },
      })
      expect(exportedA.statusCode, exportedA.body).toBe(200)
      expect(exportedA.json()).toMatchObject({ format: 'project-json', version: 8, schemaVersion: 10, projectId: projectA.id })

      const importedA = await publicApp.inject({
        method: 'POST', url: '/api/projects/import',
        headers: {
          ...baseHeaders,
          [projectWriteHeader]: '1',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/octet-stream',
          cookie: cookieA,
          [databaseGenerationHeader]: generation,
        },
        payload: exportedA.rawPayload,
      })
      expect(importedA.statusCode, importedA.body).toBe(201)
      expect(importedA.json().counts.attachments).toBe(1)

      // 未登录调用备份接口仍返回 401；朋友甲可在自己的独立空间创建、预览并恢复整库备份
      expect((await publicApp.inject({ url: '/api/backups', headers: { host: tunnelHost } })).statusCode).toBe(401)
      const createdBackupA = await publicApp.inject({
        method: 'POST', url: '/api/backups',
        headers: { ...writeHeaders, cookie: cookieA, [databaseGenerationHeader]: generation },
        payload: {},
      })
      expect(createdBackupA.statusCode, createdBackupA.body).toBe(201)
      const backupA = createdBackupA.json<{ id: string }>()
      const previewA = await publicApp.inject({
        url: `/api/backups/${backupA.id}/preview`,
        headers: { host: tunnelHost, cookie: cookieA },
      })
      expect(previewA.statusCode, previewA.body).toBe(200)

      // 朋友乙登录（无昵称邀请码不泄露明文邀请码）且与朋友甲完全隔离（含备份与恢复代次）
      const loginB = await publicApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'x-forwarded-for': '203.0.113.30' },
        payload: { code: 'invite-beta-02' },
      })
      expect(loginB.statusCode).toBe(200)
      expect(loginB.json().spaceLabel).not.toContain('invite-beta-02')
      const cookieB = String(loginB.headers['set-cookie']).split(';')[0]!
      const generationB = String(loginB.headers[databaseGenerationHeader])
      expect((await publicApp.inject({ url: '/api/projects/' + projectA.id + '/graph?tick=0',
        headers: { host: tunnelHost, cookie: cookieB } })).statusCode).toBe(404)

      expect((await publicApp.inject({ url: '/api/projects', headers: { host: tunnelHost, cookie: cookieB } })).json()).toEqual([])
      expect((await publicApp.inject({ url: '/api/backups', headers: { host: tunnelHost, cookie: cookieB } })).json().entries).toEqual([])
      const crossPreview = await publicApp.inject({
        url: `/api/backups/${backupA.id}/preview`,
        headers: { host: tunnelHost, cookie: cookieB },
      })
      expect(crossPreview.statusCode).toBe(422)
      expect(crossPreview.json().code).toBe('INVALID_BACKUP')
      expect((await publicApp.inject({
        url: `/api/projects/${projectA.id}/export`,
        headers: { host: tunnelHost, cookie: cookieB },
      })).statusCode).toBe(404)

      // 朋友甲恢复整库只递增甲的代次，不影响朋友乙的正常写入
      const restoredA = await publicApp.inject({
        method: 'POST', url: `/api/backups/${backupA.id}/restore`,
        headers: { ...writeHeaders, cookie: cookieA, [databaseGenerationHeader]: generation },
        payload: { confirm: '恢复整库', token: previewA.json().token },
      })
      expect(restoredA.statusCode, restoredA.body).toBe(200)
      expect(String(restoredA.headers[databaseGenerationHeader])).not.toBe(generation)

      const staleA = await publicApp.inject({
        method: 'POST', url: '/api/projects',
        headers: { ...writeHeaders, cookie: cookieA, [databaseGenerationHeader]: generation },
        payload: { name: '旧代次拒写' },
      })
      expect(staleA.statusCode).toBe(409)
      expect(staleA.json().code).toBe('RESTORED')

      const createdB = await publicApp.inject({
        method: 'POST', url: '/api/projects',
        headers: { ...writeHeaders, cookie: cookieB, [databaseGenerationHeader]: generationB },
        payload: { name: '乙的世界' },
      })
      expect(createdB.statusCode, createdB.body).toBe(201)

      const files = readdirSync(spacesDir).filter(name => name.endsWith('.sqlite')).sort()
      expect(files).toEqual([
        `space-${deriveSpaceId('invite-alpha-01')}.sqlite`,
        `space-${deriveSpaceId('invite-beta-02')}.sqlite`,
      ].sort())

      // 登出仅需写头（不要求 JSON body，且免除 RESTORED 代次拦截）
      const logoutA = await publicApp.inject({
        method: 'POST', url: '/api/session/logout',
        headers: { ...baseHeaders, [projectWriteHeader]: '1', 'sec-fetch-site': 'same-origin', cookie: cookieA },
      })
      expect(logoutA.statusCode, logoutA.body).toBe(200)
      expect(String(logoutA.headers['set-cookie'])).toContain('Max-Age=0')
      expect(logoutA.json()).toEqual({ publicMode: true, authenticated: false })
    } finally {
      await publicApp.close()
      rmSync(spacesDir, { recursive: true, force: true })
    }
  })

  it('防爆破限流优先采用 cf-connecting-ip、防 X-Forwarded-For 伪造、限制状态容量并强制 trycloudflare Secure Cookie', async () => {
    // clientKeyFromRequest 优先级与截断
    expect(clientKeyFromRequest({
      'cf-connecting-ip': '198.51.100.7',
      'x-forwarded-for': '1.1.1.1, 2.2.2.2',
    }, '127.0.0.1', 'trycloudflare')).toBe('198.51.100.7')
    expect(clientKeyFromRequest({
      'x-forwarded-for': '198.51.100.1, 203.0.113.99',
    }, '127.0.0.1', 'trycloudflare')).toBe('203.0.113.99')
    expect(clientKeyFromRequest({
      'cf-connecting-ip': '198.51.100.7',
      'x-forwarded-for': '198.51.100.1, 203.0.113.99',
    }, '127.0.0.1', 'custom')).toBe('203.0.113.99')
    expect(clientKeyFromRequest({ 'cf-connecting-ip': 'a'.repeat(120) }, '127.0.0.1')).toHaveLength(64)

    // failures Map 硬容量上限与驱逐最旧键
    const manager = new PublicSpaceManager({
      mode: 'trycloudflare',
      spacesDir: join(tmpdir(), 'omniloom-unused-cap'),
      sessionSecret: 'short-secret',
      invites: [{ label: '测试员', code: 'real-invite-9999' }],
    })
    const baseNow = 1_700_000_000_000
    for (let i = 0; i < maxTrackedClients + 25; i++) {
      const res = manager.authenticate('bad-code', `198.51.100.${i}`, baseNow)
      expect(res.ok).toBe(false)
    }
    expect(manager.trackedFailureCount).toBe(maxTrackedClients)

    // 即使未传 x-forwarded-proto 或末段为 http，trycloudflare.com 仍强制附加 ; Secure
    const tokenSession = { spaceId: deriveSpaceId('real-invite-9999'), label: '测试员' }
    const cfNoProto = manager.createSessionCookie(tokenSession, { host: 'demo-room.trycloudflare.com' })
    expect(cfNoProto).toContain('; Secure')
    const cfLogout = manager.clearSessionCookie({ host: 'demo-room.trycloudflare.com', 'x-forwarded-proto': 'https, http' })
    expect(cfLogout).toContain('; Secure')
    // 本机 HTTP 访问且 x-forwarded-proto 末段为 http 不误加 Secure；末段为 https 才加 Secure
    expect(manager.createSessionCookie(tokenSession, { host: '127.0.0.1:4311', 'x-forwarded-proto': 'https, http' }))
      .not.toContain('; Secure')
    expect(manager.createSessionCookie(tokenSession, { host: '127.0.0.1:4311', 'x-forwarded-proto': 'http, https' }))
      .toContain('; Secure')

    // 端到端验证：攻击者每次轮换 X-Forwarded-For，但 cf-connecting-ip 固定，第 11 次仍触发 429
    const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-cf-limit-'))
    const tunnelHost = 'cf-guard.trycloudflare.com'
    const publicApp = createApp({
      publicTest: {
        mode: 'trycloudflare',
        spacesDir,
        sessionSecret: 'cf-test-secret',
        invites: [{ label: '甲', code: 'valid-code-8888' }],
      },
    })
    try {
      const writeHeaders = {
        host: tunnelHost,
        origin: `https://${tunnelHost}`,
        [projectWriteHeader]: '1',
        'content-type': 'application/json',
      }
      for (let i = 0; i < 10; i++) {
        const res = await publicApp.inject({
          method: 'POST', url: '/api/session/login',
          headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.88', 'x-forwarded-for': `10.0.0.${i}` },
          payload: { code: 'wrong-code' },
        })
        expect(res.statusCode).toBe(401)
      }
      const blocked = await publicApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.88', 'x-forwarded-for': '10.0.0.99' },
        payload: { code: 'valid-code-8888' },
      })
      expect(blocked.statusCode).toBe(429)
      expect(blocked.json().code).toBe('RATE_LIMITED')

      // 无 x-forwarded-proto 头时登录仍强制带 Secure Cookie
      const okLogin = await publicApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.99' },
        payload: { code: 'valid-code-8888' },
      })
      expect(okLogin.statusCode).toBe(200)
      expect(String(okLogin.headers['set-cookie'])).toContain('; Secure')
    } finally {
      await publicApp.close()
      rmSync(spacesDir, { recursive: true, force: true })
    }
  })

  it('custom 模式默认忽略伪造 cf-connecting-ip，而 trustCfConnectingIp=true 时优先采用 cf-connecting-ip', async () => {
    const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-custom-cf-'))
    const customHost = 'studio.example.com'
    const customOrigin = `https://${customHost}`
    const writeHeaders = {
      host: customHost,
      origin: customOrigin,
      [projectWriteHeader]: '1',
      'content-type': 'application/json',
    }

    // 1. custom 模式默认（trustCfConnectingIp=false）：轮换伪造 cf-connecting-ip 无法绕过 X-Forwarded-For 限流
    const untrustedApp = createApp({
      publicTest: {
        mode: 'custom',
        publicOrigin: customOrigin,
        spacesDir,
        sessionSecret: 'custom-untrusted-secret',
        invites: [{ label: '甲', code: 'named-code-1111' }],
      },
    })
    // 2. Named Tunnel 模式（custom + trustCfConnectingIp=true）：优先使用 cf-connecting-ip，且拒绝 trycloudflare.com
    const trustedApp = createApp({
      publicTest: {
        mode: 'custom',
        publicOrigin: customOrigin,
        trustCfConnectingIp: true,
        spacesDir,
        sessionSecret: 'custom-trusted-secret',
        invites: [{ label: '甲', code: 'named-code-1111' }],
      },
    })
    try {
      for (let i = 0; i < 10; i++) {
        const res = await untrustedApp.inject({
          method: 'POST', url: '/api/session/login',
          headers: { ...writeHeaders, 'cf-connecting-ip': `198.51.100.${i}`, 'x-forwarded-for': '203.0.113.50' },
          payload: { code: 'wrong-code' },
        })
        expect(res.statusCode).toBe(401)
      }
      const blockedUntrusted = await untrustedApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.250', 'x-forwarded-for': '203.0.113.50' },
        payload: { code: 'named-code-1111' },
      })
      expect(blockedUntrusted.statusCode).toBe(429)
      expect(blockedUntrusted.json().code).toBe('RATE_LIMITED')

      expect((await trustedApp.inject({
        url: '/api/health', headers: { host: 'random-sub.trycloudflare.com' },
      })).statusCode).toBe(403)
      for (let i = 0; i < 10; i++) {
        const res = await trustedApp.inject({
          method: 'POST', url: '/api/session/login',
          headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.77', 'x-forwarded-for': `10.0.0.${i}` },
          payload: { code: 'wrong-code' },
        })
        expect(res.statusCode).toBe(401)
      }
      const blockedTrusted = await trustedApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.77', 'x-forwarded-for': '10.0.0.250' },
        payload: { code: 'named-code-1111' },
      })
      expect(blockedTrusted.statusCode).toBe(429)
      expect(blockedTrusted.json().code).toBe('RATE_LIMITED')
      const okTrusted = await trustedApp.inject({
        method: 'POST', url: '/api/session/login',
        headers: { ...writeHeaders, 'cf-connecting-ip': '198.51.100.78', 'x-forwarded-for': '10.0.0.1' },
        payload: { code: 'named-code-1111' },
      })
      expect(okTrusted.statusCode).toBe(200)
      expect(String(okTrusted.headers['set-cookie'])).toContain('; Secure')
    } finally {
      await untrustedApp.close()
      await trustedApp.close()
      rmSync(spacesDir, { recursive: true, force: true })
    }
  })
})

afterAll(() => app.close())
