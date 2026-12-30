import { randomUUID } from 'node:crypto'
import fs, {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createApp } from '../src/server/app.js'
import { databaseGenerationHeader as generation } from '../src/shared/backups.js'
import type { BackupRecord, RestorePreview } from '../src/shared/backups.js'
import { projectWriteHeader } from '../src/shared/projects.js'
import { backend } from './backend-fixture.js'

const confirm = '删除备份'
type Preview = { id: string; token: string; bytes: number; backup: BackupRecord | null; unreadable: boolean; files: string[] }
async function fixture() {
  const api = await backend(true)
  const backup = await api.write<BackupRecord>('/backups', {})
  const id = backup.id
  const base = dirname(api.db.location()!)
  const parent = join(base, 'backups')
  const root = join(parent, readdirSync(parent)[0]!)
  const folder = join(root, id)
  const snapshot = join(folder, 'snapshot.sqlite')
  const manifest = join(folder, 'manifest.json')
  const url = '/backups/' + id
  const preview = () => api.read<Preview>(url + '/delete-preview')
  const remove = (token: string) => api.call(url, { confirm, token }, 'DELETE')
  return { ...api, base, parent, root, folder, snapshot, manifest, id, url, preview, remove, backup }
}

it('只能用对应备份的删除预览和明确确认删除一份备份，保留其他备份和当前库', async () => {
  const api = await fixture()
  const other = await api.write<BackupRecord>('/backups', {})
  const { row } = await api.project()
  const plan = await api.preview()
  expect(plan).toMatchObject({
    id: api.id, unreadable: false, backup: api.backup,
    bytes: api.backup.bytes + readFileSync(api.manifest).length,
    files: ['snapshot.sqlite', 'manifest.json'],
  })
  for (const payload of [{}, { confirm: '恢复整库', token: plan.token }, { confirm, token: plan.token, path: api.folder }]) {
    expect((await api.call(api.url, payload, 'DELETE')).statusCode).toBe(400)
  }
  const restore = await api.read<RestorePreview>(api.url + '/preview')
  const otherPlan = await api.read<Preview>('/backups/' + other.id + '/delete-preview')
  for (const token of [restore.token, otherPlan.token]) {
    expect((await api.remove(token)).json().code).toBe('PREVIEW_CHANGED')
  }
  expect(existsSync(api.snapshot)).toBe(true)
  const results = await Promise.all([api.remove(plan.token), api.remove(plan.token)])
  expect(results.map(result => result.statusCode).sort()).toEqual([200, 404])
  expect(results.find(result => result.statusCode === 200)!.json()).toEqual({ id: api.id, deleted: true, bytes: plan.bytes })
  expect(existsSync(api.folder)).toBe(false)
  expect(await api.read('/backups')).toMatchObject({ entries: [other], unreadable: 0, unreadableIds: [] })
  expect(await api.read('/projects')).toMatchObject([{ id: row.id }])
})

it('拒绝无效 UUID、穿越路径、缺失备份以及内存库', async () => {
  const api = await fixture()
  const plan = await api.preview()
  for (const invalid of ['other', '..%2F' + api.id, api.id + '%5C..', api.id + '%00']) {
    expect((await api.call('/backups/' + invalid, { confirm, token: plan.token }, 'DELETE')).statusCode).toBe(400)
  }
  expect((await api.call('/backups/' + randomUUID() + '/delete-preview')).json().code).toBe('BACKUP_NOT_FOUND')
  expect(existsSync(api.folder)).toBe(true)
  const memory = await backend()
  expect((await memory.call(api.url + '/delete-preview')).json().code).toBe('MEMORY_DATABASE')
})

it.each(['invalid', 'no-manifest', 'no-snapshot', 'truncated'])('列出并单独清理损坏备份 %s', async fault => {
  const api = await fixture()
  if (fault === 'invalid') writeFileSync(api.manifest, '{')
  if (fault === 'no-manifest') unlinkSync(api.manifest)
  if (fault === 'no-snapshot') unlinkSync(api.snapshot)
  if (fault === 'truncated') writeFileSync(api.snapshot, '损坏')
  expect(await api.read('/backups')).toMatchObject({ entries: [], unreadable: 1, unreadableIds: [api.id] })
  const plan = await api.preview()
  expect(plan.unreadable).toBe(true)
  expect((await api.remove(plan.token)).statusCode).toBe(200)
  expect(existsSync(api.folder)).toBe(false)
  expect(await api.read('/backups')).toMatchObject({ entries: [], unreadable: 0, unreadableIds: [] })
})

it('清单损坏后修复、等长快照被改写、恢复整库后均须重新预览', async () => {
  const api = await fixture()
  const manifest = readFileSync(api.manifest)
  writeFileSync(api.manifest, '{')
  const damaged = await api.preview()
  writeFileSync(api.manifest, manifest)
  expect((await api.remove(damaged.token)).json().code).toBe('PREVIEW_CHANGED')
  const plan = await api.preview()
  const restore = await api.read<RestorePreview>(api.url + '/preview')
  await api.write(api.url + '/restore', { confirm: '恢复整库', token: restore.token }, 200)
  expect((await api.remove(plan.token)).json().code).toBe('PREVIEW_CHANGED')
  const refreshed = await api.preview()
  writeFileSync(api.snapshot, Buffer.alloc(api.backup.bytes))
  expect((await api.remove(refreshed.token)).json().code).toBe('PREVIEW_CHANGED')
  expect((await api.preview()).unreadable).toBe(true)
  expect(existsSync(api.snapshot)).toBe(true)
})

it.each(['file', 'directory', 'hardlink'])('发现额外内容或硬链接时拒绝整个操作 %s', async kind => {
  const api = await fixture()
  const plan = await api.preview()
  const extra = join(api.folder, '自存资料')
  if (kind === 'file') writeFileSync(extra, '不可删除')
  if (kind === 'directory') mkdirSync(extra)
  if (kind === 'hardlink') linkSync(api.snapshot, join(api.base, '副本'))
  expect((await api.remove(plan.token)).json().code).toBe('UNSAFE_BACKUP')
  expect((await api.call(api.url + '/delete-preview')).statusCode).toBe(409)
  expect(existsSync(api.manifest) && existsSync(api.snapshot)).toBe(true)
  if (kind !== 'hardlink') expect(existsSync(extra)).toBe(true)
})

it.each(['parent', 'root', 'folder', 'snapshot', 'manifest'] as const)('拒绝替换成链接或 Windows 目录联接的 %s', async part => {
  const api = await fixture()
  const plan = await api.preview()
  const path = api[part]
  const saved = join(api.base, '保存')
  renameSync(path, saved)
  const file = part === 'snapshot' || part === 'manifest'
  const target = file && process.platform === 'win32' ? join(api.base, '链接到目录') : saved
  if (target !== saved) mkdirSync(target)
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : file ? 'file' : 'dir')
  const result = await api.remove(plan.token)
  expect([409, 422]).toContain(result.statusCode)
  expect(['UNSAFE_BACKUP', 'INVALID_BACKUP']).toContain(result.json().code)
  expect(existsSync(saved)).toBe(true)
  if (!file) expect(existsSync(join(saved, api.snapshot.slice(path.length)))).toBe(true)
})

it('删除遇到系统占用时恢复原目录，可重新预览', async () => {
  const api = await fixture()
  const plan = await api.preview()
  const fail = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw Error('文件占用') })
  try {
    expect((await api.remove(plan.token)).json().code).toBe('BACKUP_DELETE_FAILED')
  } finally {
    fail.mockRestore()
  }
  expect(existsSync(api.snapshot)).toBe(true)
  expect((await api.preview()).unreadable).toBe(false)
})

it('公网独立空间不能列出、预览或删除别人的备份，且须通过写入与代次校验', async () => {
  const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-backup-spaces-'))
  const host = 'studio.invalid'
  const origin = 'https://' + host
  const headers = { origin, host, [projectWriteHeader]: '1', 'sec-fetch-site': 'same-origin' }
  const invites = [{ code: randomUUID() }, { code: randomUUID() }]
  const app = createApp({ publicTest: { mode: 'custom', publicOrigin: origin, spacesDir, invites } })
  const login = async (payload: object) => {
    const res = await app.inject({ method: 'POST', url: '/api/session/login', headers, payload })
    expect(res.statusCode).toBe(200)
    return { ...headers, cookie: String(res.headers['set-cookie']).split(';')[0]!, [generation]: String(res.headers[generation]) }
  }
  try {
    const a = await login(invites[0]!)
    const b = await login(invites[1]!)
    const backup = await app.inject({ method: 'POST', url: '/api/backups', headers: a, payload: {} })
    expect(backup.statusCode).toBe(201)
    const url = '/api/backups/' + backup.json().id
    const preview = await app.inject({ url: url + '/delete-preview', headers: a })
    const payload = { confirm, token: preview.json().token }
    const remove = (headers: Record<string, string>) => app.inject({ method: 'DELETE', url, headers, payload })
    expect((await app.inject({ url: '/api/backups', headers: b })).json().entries).toEqual([])
    expect((await app.inject({ url: url + '/delete-preview', headers: b })).statusCode).toBe(404)
    expect((await remove(b)).statusCode).toBe(404)
    expect((await remove({ ...b, [generation]: a[generation] })).json().code).toBe('RESTORED')
    expect((await remove({ ...a, [projectWriteHeader]: '0' })).statusCode).toBe(403)
    const deleted = await remove(a)
    expect(deleted.statusCode).toBe(200)
    expect(deleted.headers[generation]).toBe(a[generation])
  } finally {
    await app.close()
    rmSync(spacesDir, { recursive: true, force: true })
  }
})
