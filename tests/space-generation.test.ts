import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { databaseGenerationHeader as generation } from '../src/shared/backups.js'
import { projectWriteHeader } from '../src/shared/projects.js'

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

it('会话刷新和重新登录沿用当前空间代次，恢复只阻止该空间的旧页及在途写入', async () => {
  const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-generation-'))
  const secret = () => randomBytes(32).toString('hex')
  const a = secret(), b = secret()
  const host = 'studio.invalid'
  const origin = 'https://' + host
  const app = createApp({
    publicTest: {
      mode: 'custom', publicOrigin: origin, spacesDir, sessionSecret: secret(),
      invites: [{ code: a }, { code: b }],
    },
  })
  const started = gate(), resume = gate()
  app.addHook('preParsing', async (request, _reply, stream) => {
    if (request.headers['x-test-pause']) {
      started.release()
      await resume.ready
    }
    return stream
  })
  const get = (url: string, cookie: string) => app.inject({ url: '/api/' + url, headers: { host, cookie } })
  const post = (url: string, cookie: string, payload: object, gen?: string) => app.inject({
    method: 'POST', url: '/api/' + url, payload,
    headers: {
      host, origin, cookie, [projectWriteHeader]: '1', 'sec-fetch-site': 'same-origin',
      ...(gen ? { [generation]: gen } : {}),
    },
  })
  async function login(code: string, previous = '') {
    const response = await post('session/login', previous, { code })
    expect(response.statusCode).toBe(200)
    expect(response.headers[generation]).toBeTruthy()
    return { cookie: String(response.headers['set-cookie']).split(';')[0]!, gen: String(response.headers[generation]) }
  }
  try {
    const first = await login(a)
    const second = await login(b, first.cookie)
    expect(second.gen).not.toBe(first.gen)
    for (const { cookie, gen } of [first, second]) {
      const session = await get('session', cookie)
      expect(session.json().authenticated).toBe(true)
      expect(session.headers[generation]).toBe(gen)
    }
    expect(readdirSync(spacesDir)).toEqual([])
    for (const { cookie, gen } of [first, second]) {
      expect((await get('projects', cookie)).headers[generation]).toBe(gen)
    }
    const backup = await post('backups', first.cookie, {}, first.gen)
    const path = 'backups/' + backup.json().id
    const { token } = (await get(path + '/preview', first.cookie)).json()

    // A non-browser client sends no generation. Pause after onRequest, before parsing JSON.
    const slow = app.inject({
      method: 'POST', url: '/api/projects', payload: { name: '在途' },
      headers: { host, cookie: first.cookie, [projectWriteHeader]: '1', 'x-test-pause': '1' },
    }).then(response => response)
    await started.ready
    const result = await post(path + '/restore', first.cookie, { confirm: '恢复整库', token }, first.gen)
    resume.release()
    expect(result.statusCode).toBe(200)
    const current = String(result.headers[generation])
    expect(current).not.toBe(first.gen)
    for (const response of [
      await slow,
      await post('projects', first.cookie, { name: '旧页' }, first.gen),
      await post('projects', first.cookie, { name: '其他空间' }, second.gen),
    ]) {
      expect(response.statusCode).toBe(409)
      expect(response.json().code).toBe('RESTORED')
      expect(response.headers[generation]).toBe(current)
    }
    expect((await get('projects', first.cookie)).json()).toEqual([])
    expect((await get('session', first.cookie)).headers[generation]).toBe(current)
    const again = await login(a, second.cookie)
    expect(again.gen).toBe(current)
    expect((await post('projects', again.cookie, { name: '新页' }, current)).statusCode).toBe(201)
    expect((await get('session', second.cookie)).headers[generation]).toBe(second.gen)
    expect((await post('projects', second.cookie, { name: '乙' }, second.gen)).statusCode).toBe(201)
  } finally {
    resume.release()
    await app.close()
    rmSync(spacesDir, { recursive: true, force: true })
  }
})
