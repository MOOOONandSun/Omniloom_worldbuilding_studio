import { randomUUID } from 'node:crypto'
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { deriveSpaceId } from '../src/server/public-spaces.js'
import { openStorage } from '../src/server/storage/index.js'
import { fileUsage } from '../src/server/storage/files.js'
import { databaseGenerationHeader as generation } from '../src/shared/backups.js'
import { projectWriteHeader } from '../src/shared/projects.js'
import type { StorageUsage } from '../src/shared/storage-usage.js'
import { backend } from './backend-fixture.js'
import type { Bundle } from './backend-fixture.js'

const usage = '/storage/usage'
const zero = { count: 0, bytes: 0, archivedCount: 0, archivedBytes: 0 }

it('空内存库只读统计，不接受路径、空间或 SQL 参数，不提供整理操作', async () => {
  const api = await backend()
  const res = await api.call(usage)
  expect(res.statusCode).toBe(200)
  expect(res.headers['cache-control']).toBe('no-store')
  expect(res.headers[generation]).toBeTruthy()
  expect(res.json()).toMatchObject({
    database: 'memory', files: null, projects: [],
    totals: { records: 0, logicalBytes: 0, attachments: zero },
  })
  for (const field of ['path', 'spaceId', 'sql', 'projectId']) {
    expect((await api.call(usage + '?' + field + '=other')).statusCode).toBe(400)
  }
  expect((await api.call(usage, {})).statusCode).toBe(404)
  expect((await api.call('/storage/vacuum', {})).statusCode).toBe(404)
})

it('按项目汇总 UTF-8 字节、历史、回收站及附件原始大小，不暴露正文或标题', async () => {
  const api = await backend()
  const p = await api.project('未公开标题')
  const q = await api.project('另一项目')
  await p.doc('中文📚\n私有内容')
  await p.add('记录甲', null)
  await p.event(-1, '记录乙')
  const base = p.root + '/v05/attachments'
  const text = '附件信息'
  const upload = (value: string) => api.write<{ id: string }>(base, {
    filename: '保密.txt', mime: 'text/plain', contentBase64: Buffer.from(value).toString('base64'),
  })
  await upload(text)
  const item = await upload('123')
  await api.write(base + '/' + item.id + '/archive', { archived: true, expectedVersion: 1 }, 200, 'PATCH')
  await api.write(q.root + '/archive', { archived: true }, 200, 'PATCH')
  const result = await api.read<StorageUsage>(usage)
  expect(result.projects).toHaveLength(2)
  const a = result.projects.find(row => row.projectId === p.row.id)!
  const b = result.projects.find(row => row.projectId === q.row.id)!
  const attachments = { count: 2, bytes: Buffer.byteLength(text) + 3, archivedCount: 1, archivedBytes: 3 }
  expect(a).toMatchObject({ archived: false, attachments })
  expect(b).toMatchObject({ archived: true, attachments: zero })
  // An independent oracle for a small fixture. Production never materializes project rows.
  const rows = Object.values((await api.read<Bundle>(p.root + '/export')).data).flat()
  const bytes = rows.flatMap(row => Object.values(row)).reduce<number>(
    (sum, v) => sum + (v === null ? 0 : Buffer.byteLength(String(v))), 0)
  expect(a.records).toBe(rows.length)
  expect(a.logicalBytes).toBe(bytes)
  expect(result.totals).toEqual({ records: a.records + b.records, logicalBytes: a.logicalBytes + b.logicalBytes, attachments })
  expect(JSON.stringify(result)).not.toMatch(/未公开标题|保密|私有内容|附件信息|字段|content_base64|\.sqlite/)
})

it('只读事务可与外部写锁共存，不写数据或备份目录，磁盘长度与可复用空页分别计量', async () => {
  const api = await backend(true)
  const { root } = await api.project()
  const base = root + '/v05/attachments'
  const item = await api.write<{ id: string }>(base, {
    filename: '示例.txt', mime: 'text/plain', contentBase64: Buffer.alloc(256 * 1024, 97).toString('base64'),
  })
  const url = base + '/' + item.id
  await api.write(url + '/archive', { archived: true, expectedVersion: 1 }, 200, 'PATCH')
  expect((await api.call(url + '?expectedVersion=2', undefined, 'DELETE')).statusCode).toBe(200)
  const file = api.db.location()!
  const before = readFileSync(file)
  const outside = new DatabaseSync(file)
  let result: StorageUsage
  try {
    outside.exec('BEGIN IMMEDIATE')
    result = await api.read<StorageUsage>(usage)
  } finally {
    outside.close()
  }
  expect(result.database).toBe('disk')
  expect(result.files?.main).toEqual({ status: 'present', bytes: statSync(file).size })
  expect(result.files?.wal).toEqual({ status: 'missing', bytes: null })
  const pages = result.sqlite!
  expect(pages.freelistCount).toBeGreaterThan(0)
  expect(pages.reusableBytes).toBe(pages.pageSize * pages.freelistCount)
  expect(pages.pageCount * pages.pageSize).toBe(before.length)
  expect(result.totals.attachments).toEqual(zero)
  expect(readFileSync(file).equals(before)).toBe(true)
  expect(readdirSync(dirname(file))).toEqual(['样例.sqlite'])
  expect(api.db.isTransaction).toBe(false)
  await api.restart()
  expect(await api.read(usage)).toEqual(result)
})

it('已打开的 WAL 库使用只读查询，分别报告主文件与日志，不合并或截断日志', async () => {
  const api = await backend(true)
  await api.call(usage)
  const db = api.db, file = db.location()!
  db.exec('PRAGMA journal_mode = WAL')
  await api.project()
  db.exec('PRAGMA query_only = ON')
  const before = [file, file + '-wal'].map(name => readFileSync(name))
  const result = await api.read<StorageUsage>(usage)
  expect(result.projects).toHaveLength(1)
  for (const [key, path] of [['main', file], ['wal', file + '-wal'], ['shm', file + '-shm']] as const) {
    expect(result.files?.[key]).toEqual({ status: 'present', bytes: statSync(path).size })
  }
  expect(readFileSync(file).equals(before[0]!)).toBe(true)
  expect(readFileSync(file + '-wal').equals(before[1]!)).toBe(true)
})

it('独占锁导致统计不可用，失败释放读事务，解除锁后可以重试', async () => {
  const api = await backend(true)
  await api.project()
  const outside = new DatabaseSync(api.db.location()!)
  try {
    outside.exec('BEGIN EXCLUSIVE')
    const res = await api.call(usage)
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('STORAGE_USAGE_UNAVAILABLE')
    expect(res.body).not.toContain(api.db.location())
    expect(api.db.isTransaction).toBe(false)
  } finally {
    outside.close()
  }
  expect((await api.read<StorageUsage>(usage)).projects).toHaveLength(1)
})

it('已打开的主库有回滚日志时不接管恢复，也不返回未提交值', async () => {
  const api = await backend(true)
  await api.project()
  const file = api.db.location()!
  const writer = new DatabaseSync(file)
  try {
    writer.exec("BEGIN IMMEDIATE; UPDATE worlds SET name = '未提交的内容'")
    const journal = file + '-journal'
    const before = readFileSync(journal)
    const res = await api.call(usage)
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('STORAGE_USAGE_UNAVAILABLE')
    expect(readFileSync(journal).equals(before)).toBe(true)
    expect(writer.isTransaction).toBe(true)
  } finally {
    writer.close()
  }
  expect((await api.read<StorageUsage>(usage)).projects).toHaveLength(1)
})

it('统计跟随本空间整库恢复，不轮换代次，不改写独立备份', async () => {
  const api = await backend(true)
  await api.project()
  const gen = (await api.call(usage)).headers[generation]
  const backup = await api.write<{ id: string }>('/backups', {})
  const path = '/backups/' + backup.id
  const list = await api.read('/backups')
  await api.project('稍后创建')
  expect((await api.read<StorageUsage>(usage)).projects).toHaveLength(2)
  expect(await api.read('/backups')).toEqual(list)
  expect((await api.call(usage)).headers[generation]).toBe(gen)
  const { token } = await api.read<{ token: string }>(path + '/preview')
  await api.write(path + '/restore', { token, confirm: '恢复整库' }, 200)
  const restored = await api.call(usage)
  expect(restored.headers[generation]).not.toBe(gen)
  expect(restored.json().projects).toHaveLength(1)
})

function spaces(dir: string, codes: string[]) {
  const host = 'usage.invalid', origin = 'https://' + host
  const app = createApp({ publicTest: {
    mode: 'custom', publicOrigin: origin, spacesDir: dir, invites: codes.map(code => ({ code })),
  } })
  const headers = { host, origin, [projectWriteHeader]: '1', 'sec-fetch-site': 'same-origin' }
  async function login(code: string) {
    const res = await app.inject({ method: 'POST', url: '/api/session/login', headers, payload: { code } })
    expect(res.statusCode).toBe(200)
    return { ...headers, cookie: String(res.headers['set-cookie']).split(';')[0]!, [generation]: String(res.headers[generation]) }
  }
  const read = (session: Record<string, string> = headers, method: 'GET' | 'HEAD' = 'GET') =>
    app.inject({ method, url: '/api' + usage, headers: session })
  return { app, login, read }
}

it('未登录拒绝，首次邀请空间 GET/HEAD 不建库，重启后只读原空间，拒绝串用代次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-usage-'))
  const a = randomUUID(), b = randomUUID()
  let client = spaces(dir, [a, b])
  try {
    expect((await client.read()).statusCode).toBe(401)
    const first = await client.login(a), second = await client.login(b)
    expect((await client.read(first, 'HEAD')).statusCode).toBe(200)
    expect((await client.read(first)).json()).toMatchObject({ database: 'missing', files: null, sqlite: null, projects: [] })
    expect(readdirSync(dir)).toEqual([])
    const ids: string[] = []
    for (const headers of [first, second]) {
      const res = await client.app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: '同名' } })
      expect(res.statusCode).toBe(201)
      ids.push(res.json().id)
    }
    const wrong = await client.read({ ...second, [generation]: first[generation] })
    expect(wrong.statusCode).toBe(409)
    expect(wrong.json().code).toBe('RESTORED')
    for (const [i, session] of [first, second].entries()) {
      const res = await client.read(session)
      expect(res.headers[generation]).toBe(session[generation])
      expect(res.json().projects).toEqual([expect.objectContaining({ projectId: ids[i] })])
    }
    await client.app.close()
    const names = readdirSync(dir)
    const snapshots = names.map(name => readFileSync(join(dir, name)))
    client = spaces(dir, [a, b])
    const reread = await client.read(await client.login(a))
    expect(reread.json().projects).toEqual([expect.objectContaining({ projectId: ids[0] })])
    expect(readdirSync(dir)).toEqual(names)
    names.forEach((name, i) => expect(readFileSync(join(dir, name)).equals(snapshots[i]!)).toBe(true))
  } finally {
    await client.app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('已经打开的空间产生跨库硬链接后停止统计，另一空间普通请求也不能打开它', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-usage-link-'))
  const a = randomUUID(), b = randomUUID()
  const client = spaces(dir, [a, b])
  try {
    const first = await client.login(a), second = await client.login(b)
    const projects = (headers: Record<string, string>) => client.app.inject({ url: '/api/projects', headers })
    expect((await projects(first)).statusCode).toBe(200)
    const path = (code: string) => join(dir, 'space-' + deriveSpaceId(code) + '.sqlite')
    linkSync(path(a), path(b))
    for (const headers of [first, second]) {
      const res = await client.read(headers)
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('STORAGE_USAGE_UNAVAILABLE')
    }
    const denied = await projects(second)
    expect(denied.statusCode).toBe(409)
    expect(denied.json().code).toBe('SPACE_FILE_UNAVAILABLE')
  } finally {
    await client.app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('未打开的 WAL 库即使暂时没有旁文件也不尝试打开，避免创建共享内存文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-usage-wal-'))
  const code = randomUUID()
  const client = spaces(dir, [code])
  try {
    const file = join(dir, 'space-' + deriveSpaceId(code) + '.sqlite')
    const db = openStorage(file)
    try {
      db.exec('PRAGMA journal_mode = WAL')
    } finally {
      db.close()
    }
    const original = readFileSync(file)
    const names = readdirSync(dir)
    expect(names).toHaveLength(1)
    const res = await client.read(await client.login(code))
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('STORAGE_USAGE_UNAVAILABLE')
    expect(readFileSync(file).equals(original)).toBe(true)
    expect(readdirSync(dir)).toEqual(names)
  } finally {
    await client.app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('未开启的旧库、硬链接和不安全的旁文件不被当作空库或自动升级', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-usage-unsafe-'))
  const a = randomUUID(), b = randomUUID()
  const client = spaces(dir, [a, b])
  try {
    const path = (code: string) => join(dir, 'space-' + deriveSpaceId(code) + '.sqlite')
    const old = path(a)
    openStorage(old, undefined, 9).close()
    const original = readFileSync(old)
    const first = await client.login(a), second = await client.login(b)
    const res = await client.read(first)
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('STORAGE_USAGE_UNAVAILABLE')
    expect(res.body).not.toContain(dir)
    expect(readFileSync(old).equals(original)).toBe(true)
    openStorage(path(b)).close()
    const shared = path(b) + '-wal'
    linkSync(old, shared)
    expect(fileUsage(shared)).toEqual({ status: 'unknown', bytes: null })
    expect((await client.read(first)).statusCode).toBe(409)
    expect((await client.read(second)).statusCode).toBe(409)
    expect(readFileSync(old).equals(original)).toBe(true)
  } finally {
    await client.app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
