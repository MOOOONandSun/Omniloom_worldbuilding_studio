import { createHash, randomUUID } from 'node:crypto'
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { databaseGenerationHeader } from '../src/shared/backups.js'
import { createApp } from '../src/server/app.js'
import { apiOrigin } from '../src/server/local.js'
import { commitRevision, createProject, openStorage } from '../src/server/storage/index.js'
import { defaultMigrationsDir } from '../src/server/storage/migrations.js'
import type { BackupRecord, RestorePreview, RestoreResult } from '../src/shared/backups.js'

const headers = { host: new URL(apiOrigin).host, origin: apiOrigin, 'x-omniloom-write': '1', 'content-type': 'application/json' }
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function fixture(beforeReady?: (app: ReturnType<typeof createApp>) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'omniloom-t08-'))
  const databasePath = join(dir, '测试.sqlite')
  let app = createApp({ databasePath })
  cleanups.push(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  beforeReady?.(app)
  await app.ready()
  const get = (url: string) => app.inject({ url: '/api' + url, headers })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url: '/api' + url, headers, payload })
  async function save() {
    const response = await post('/backups', {})
    expect(response.statusCode, response.body).toBe(201)
    return response.json<BackupRecord>()
  }
  async function preview(id: string) {
    const response = await get('/backups/' + id + '/preview')
    expect(response.statusCode, response.body).toBe(200)
    return response.json<RestorePreview>()
  }
  function restore(id: string, token: string) {
    return post('/backups/' + id + '/restore', { confirm: '恢复整库', token })
  }
  return {
    get app() { return app },
    get db() { return app.db! },
    get, post, save, preview, restore,
    folder(id: string) {
      const root = join(dir, 'backups')
      return join(root, readdirSync(root)[0]!, id)
    },
    async restart() {
      await app.close()
      app = createApp({ databasePath })
      await app.ready()
    },
  }
}

function seed(db: DatabaseSync, name: string) {
  const { worldId, branchId } = createProject(db, { name, timeUnit: '轮' })
  const type = randomUUID()
  const entity = randomUUID()
  const other = randomUUID()
  const component = randomUUID()
  const field = randomUUID()
  const relation = randomUUID()
  const doc = randomUUID()
  const event = randomUUID()
  db.prepare('INSERT INTO entity_types VALUES (?, ?, ?)').run(type, worldId, name)
  db.prepare('INSERT INTO components VALUES (?, ?, ?)').run(component, worldId, name)
  const create = db.prepare('INSERT INTO entities VALUES (?, ?, ?, ?, NULL)')
  create.run(entity, worldId, type, name)
  create.run(other, worldId, type, name + '目标')
  db.prepare('INSERT INTO entity_components VALUES (?, ?, ?)').run(worldId, entity, component)
  db.prepare("INSERT INTO field_definitions VALUES (?, ?, ?, NULL, '身份', 'text', 'single', 'dynamic')")
    .run(field, worldId, type)
  db.prepare("INSERT INTO relation_types VALUES (?, ?, '认识', NULL, 0)").run(relation, worldId)
  const context = {
    branchId, from: { kind: 'known', tick: -1 }, to: { kind: 'unbounded' }, canonStatus: 'canon', source: name,
  } as const
  const fact = { ...context, entityId: entity, fieldId: field, value: { kind: 'text', value: name } } as const
  const first = commitRevision(db, { worldId, reason: '初稿', facts: [fact],
    relations: [{ ...context, sourceId: entity, targetId: other, typeId: relation }] })
  commitRevision(db, { worldId, reason: '修订', retireFactIds: first.factIds,
    facts: [{ ...fact, value: { kind: 'text', value: name + '新版' } }] })
  db.prepare('INSERT INTO documents (id, world_id, title, body, version, updated_at) VALUES (?, ?, ?, ?, 2, ?)')
    .run(doc, worldId, name, name + '正文', new Date().toISOString())
  db.prepare('INSERT INTO document_tags VALUES (?, ?, ?, 0)').run(worldId, doc, name + '标签')
  db.prepare('INSERT INTO document_links VALUES (?, ?, ?, 0)').run(worldId, doc, entity)
  db.prepare(`INSERT INTO events (id, world_id, branch_id, title, description, start_tick, end_tick, location_id,
    source, canon_status, version, start_precision, end_precision) VALUES (?, ?, ?, ?, ?, 0, 2, ?, ?, 'canon', 1, 0, 0)`)
    .run(event, worldId, branchId, name, name + '描述', other, name)
  db.prepare('INSERT INTO event_participants VALUES (?, ?, ?, 0)').run(worldId, event, entity)
  return worldId
}

function allRows(db: DatabaseSync) {
  return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(({ name }) => [String(name), db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()] as const))
}

it('WAL 下整库恢复后重启核对全部业务表，恢复前副本可再次恢复，导出仅含所选项目', async () => {
  const api = await fixture()
  api.db.exec('PRAGMA journal_mode = WAL')
  const a = seed(api.db, '中文样例')
  const b = seed(api.db, '仅乙可见')
  const before = allRows(api.db)
  const download = await api.get('/projects/' + a + '/export')
  expect(download.headers['content-disposition']).toContain('attachment')
  expect(download.headers['content-type']).toContain('utf-8')
  expect(download.body).not.toContain('仅乙可见')
  expect(download.body).not.toContain(b)
  expect(download.body).toContain('中文样例正文')
  const file = download.json()
  expect(file).toMatchObject({ application: 'omniloom', format: 'project-json', version: 8, schemaVersion: 10, projectId: a })
  expect(file.data.calendars).toHaveLength(1)
  expect(file.data.calendar_eras).toHaveLength(1)
  expect(Object.keys(file.data).sort()).toEqual(Object.keys(before).filter(name => name !== 'schema_migrations').sort())
  for (const [name, rows] of Object.entries(before)) {
    if (name === 'schema_migrations') continue
    const expected = rows.filter(row => (name === 'worlds' ? row.id : row.world_id) === a)
    expect(file.data[name]).toHaveLength(expected.length)
    expect(file.data[name]).toEqual(expect.arrayContaining(expected))
  }
  const original = await api.save()
  await api.restart()
  expect((await api.get('/backups')).json().entries[0].id).toBe(original.id)
  seed(api.db, '多出的项目')
  api.db.exec("UPDATE documents SET body='更改正文'; UPDATE events SET description='改过'")
  const changed = allRows(api.db)
  const preview = await api.preview(original.id)
  expect(preview.current).toHaveLength(3)
  expect(preview.incoming).toHaveLength(2)
  const response = await api.restore(original.id, preview.token)
  expect(response.statusCode, response.body).toBe(200)
  const safety = response.json<RestoreResult>().safety
  expect(safety.kind).toBe('safety')
  expect(allRows(api.db)).toEqual(before)
  expect(() => api.db.exec('DELETE FROM facts')).toThrow(/历史记录/)
  await api.restart()
  expect(allRows(api.db)).toEqual(before)
  expect((await api.restore(safety.id, (await api.preview(safety.id)).token)).statusCode).toBe(200)
  expect(allRows(api.db)).toEqual(changed)
})

it('拒绝任意路径、缺少确认、跨站写入和失效的预览', async () => {
  const api = await fixture()
  expect((await api.post('/backups', { path: 'other.sqlite' })).statusCode).toBe(400)
  expect((await api.get('/backups/no-file/preview')).statusCode).toBe(400)
  expect((await api.app.inject({ method: 'POST', url: '/api/backups', headers: { ...headers, origin: 'https://example.org' },
    payload: {} })).statusCode).toBe(403)
  const backup = await api.save()
  const { token } = await api.preview(backup.id)
  expect((await api.post('/backups/' + backup.id + '/restore', { token })).statusCode).toBe(400)
  seed(api.db, '预览后新增')
  const before = allRows(api.db)
  expect((await api.restore(backup.id, token)).statusCode).toBe(409)
  expect(allRows(api.db)).toEqual(before)
})

it('恢复前已开始接收的请求不能在恢复后写入', async () => {
  let started!: () => void
  let resume!: () => void
  const received = new Promise<void>(resolve => { started = resolve })
  const waitForRestore = new Promise<void>(resolve => { resume = resolve })
  const api = await fixture(app => {
    app.addHook('preValidation', async request => {
      if (request.method === 'POST' && request.url === '/api/projects') {
        started()
        await waitForRestore
      }
    })
  })
  const empty = await api.save()
  seed(api.db, '待替换')
  const { token } = await api.preview(empty.id)
  const pending = api.post('/projects', { name: '延迟提交', timeUnit: '秒' }).then(reply => reply)
  await received
  try {
    expect((await api.restore(empty.id, token)).statusCode).toBe(200)
  } finally {
    resume()
  }
  expect((await pending).statusCode).toBe(409)
  expect((await api.get('/projects')).json()).toEqual([])
})

it('客户端只在本页恢复成功后更新首次读取时绑定的代次', async () => {
  const { studioFetch } = await import('../src/client/api.js')
  let generation = 'initial:0'
  const writes: (string | null)[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') writes.push(new Headers(init.headers).get(databaseGenerationHeader))
    if (url.endsWith('/restore')) generation = 'initial:1'
    return new Response('{}', { headers: { [databaseGenerationHeader]: generation } })
  })
  await studioFetch('/api/projects')
  await studioFetch('/api/backups/fixture/restore', {})
  await studioFetch('/api/projects', {})
  generation = 'restarted:0'
  await expect(studioFetch('/api/projects')).rejects.toMatchObject({ code: 'RESTORED' })
  await expect(studioFetch('/api/projects', {})).rejects.toMatchObject({ code: 'RESTORED' })
  expect(writes).toEqual(['initial:0', 'initial:1', 'initial:1'])
})

it('浏览器写入绑定服务实例和代次，恢复页能继续使用，其他页面须重新加载', async () => {
  const api = await fixture()
  const browser = { ...headers, 'sec-fetch-site': 'same-origin' }
  const write = (generation?: string) => api.app.inject({
    method: 'POST', url: '/api/projects', payload: { name: '新项目', timeUnit: '秒' },
    headers: generation ? { ...browser, [databaseGenerationHeader]: generation } : browser,
  })
  const first = (await api.get('/projects')).headers[databaseGenerationHeader] as string
  expect(first).toBeTruthy()
  const backup = await api.save()
  expect((await write()).statusCode).toBe(409)
  expect((await write(first)).statusCode).toBe(201)
  const { token } = await api.preview(backup.id)
  const response = await api.app.inject({
    method: 'POST', url: '/api/backups/' + backup.id + '/restore',
    headers: { ...browser, [databaseGenerationHeader]: first }, payload: { confirm: '恢复整库', token },
  })
  expect(response.statusCode).toBe(200)
  const next = response.headers[databaseGenerationHeader] as string
  expect(next).not.toBe(first)
  expect((await write(first)).statusCode).toBe(409)
  expect((await api.get('/projects')).json()).toEqual([])
  expect((await write(next)).statusCode).toBe(201)
  await api.restart()
  expect((await write(next)).statusCode).toBe(409)
  const fresh = (await api.get('/projects')).headers[databaseGenerationHeader] as string
  expect((await write(fresh)).statusCode).toBe(201)
})

it('恢复提交后快照关闭及临时目录清理报错仍返回成功并更新代次', async () => {
  const api = await fixture()
  const backup = await api.save()
  seed(api.db, '将被覆盖')
  const { token } = await api.preview(backup.id)
  const before = (await api.get('/projects')).headers[databaseGenerationHeader]
  const originalClose = DatabaseSync.prototype.close
  const originalRemove = fs.rmSync
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
    const file = this.location()
    originalClose.call(this)
    if (file?.endsWith('verified.sqlite')) throw Error('模拟关闭出错')
  })
  vi.spyOn(fs, 'rmSync').mockImplementation((path, options) => {
    originalRemove(path, options)
    if (String(path).includes('omniloom-verify-')) throw Error('模拟清理出错')
  })
  const response = await api.restore(backup.id, token)
  expect(response.statusCode, response.body).toBe(200)
  expect(warnings).toHaveBeenCalledTimes(2)
  const after = response.headers[databaseGenerationHeader]
  expect(after).not.toBe(before)
  const projects = await api.get('/projects')
  expect(projects.headers[databaseGenerationHeader]).toBe(after)
  expect(projects.json()).toEqual([])
})

it.each(['损坏', '版本', '身份', '侧文件', '结构', '外键', '事实类型', '引用类型', '对称关系'])('拒绝异常备份并保留可写原库：%s', async problem => {
  const api = await fixture()
  seed(api.db, '备份')
  const record = await api.save()
  seed(api.db, '原库新增')
  const before = allRows(api.db)
  const { token } = await api.preview(record.id)
  const file = join(api.folder(record.id), 'snapshot.sqlite')
  const manifest = join(api.folder(record.id), 'manifest.json')
  const meta = JSON.parse(readFileSync(manifest, 'utf8'))
  if (problem === '损坏') writeFileSync(file, '损坏')
  if (problem === '侧文件') writeFileSync(file + '-wal', '旧日志')
  if (problem === '版本') meta.version++
  if (problem === '身份') meta.application = 'other'
  if (['结构', '外键', '事实类型', '引用类型', '对称关系'].includes(problem)) {
    const snapshot = new DatabaseSync(file)
    try {
      if (problem === '结构') snapshot.exec('CREATE TABLE unexpected(id TEXT)')
      if (problem === '外键') snapshot.exec("PRAGMA foreign_keys=OFF; UPDATE document_links SET entity_id='missing'")
      if (problem === '事实类型' || problem === '引用类型') {
        const trigger = snapshot.prepare("SELECT sql FROM sqlite_schema WHERE name='field_definitions_keep_history'").get()
        snapshot.exec('DROP TRIGGER field_definitions_keep_history')
        snapshot.prepare('UPDATE field_definitions SET value_kind = ?').run(problem === '事实类型' ? 'number' : 'reference')
        snapshot.exec(String(trigger?.sql))
      }
      if (problem === '对称关系') {
        const triggers = snapshot.prepare(`SELECT sql FROM sqlite_schema
          WHERE name IN ('relation_types_keep_history','relations_keep_history')`).all()
        snapshot.exec(`
          DROP TRIGGER relation_types_keep_history;
          DROP TRIGGER relations_keep_history;
          UPDATE relation_types SET is_symmetric=1;
          UPDATE relations SET source_id=max(source_id,target_id), target_id=min(source_id,target_id);
        `)
        for (const trigger of triggers) snapshot.exec(String(trigger.sql))
      }
    } finally {
      snapshot.close()
    }
    const bytes = readFileSync(file)
    meta.bytes = bytes.length
    meta.checksum = createHash('sha256').update(bytes).digest('hex')
  }
  writeFileSync(manifest, JSON.stringify(meta))
  expect((await api.get('/backups/' + record.id + '/preview')).statusCode).toBe(422)
  expect((await api.restore(record.id, token)).statusCode).toBe(422)
  expect(allRows(api.db)).toEqual(before)
  seed(api.db, '仍可写入')
})

it('恢复中注入失败，整库和历史保护触发器一起回滚，重启仍可写入', async () => {
  const api = await fixture()
  seed(api.db, '原始')
  const record = await api.save()
  seed(api.db, '新项目')
  const before = allRows(api.db)
  api.db.exec("CREATE TEMP TRIGGER fail_restore BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'failure'); END")
  const response = await api.restore(record.id, (await api.preview(record.id)).token)
  expect(response.statusCode).toBe(422)
  expect(allRows(api.db)).toEqual(before)
  expect(() => api.db.exec('DELETE FROM facts')).toThrow(/历史记录/)
  expect((await api.get('/backups')).json().entries.some((entry: BackupRecord) => entry.kind === 'safety')).toBe(true)
  await api.restart()
  expect(allRows(api.db)).toEqual(before)
  seed(api.db, '可写入')
})

it('通过 R2 只读校验并临时升新版恢复 v3 旧备份，拒绝篡改的备份与超前版本', async () => {
  const api = await fixture()
  seed(api.db, '当前库项目')
  // 创建一次备份以初始化本机备份根目录
  const anchor = await api.save()
  expect(anchor.schemaVersion).toBe(10)
  const backupRoot = join(api.folder(anchor.id), '..')

  // 构造真实的 v3 备份快照
  const v3Id = randomUUID()
  const v3Folder = join(backupRoot, v3Id)
  fs.mkdirSync(v3Folder, { recursive: true })
  const v3File = join(v3Folder, 'snapshot.sqlite')
  const v3Db = openStorage(v3File, defaultMigrationsDir, 3)
  let legacyWorldId = ''
  try {
    const created = createProject(v3Db, { name: '旧版世界', timeUnit: '纪年' })
    legacyWorldId = created.worldId
    const typeId = randomUUID()
    const entityId = randomUUID()
    const fieldId = randomUUID()
    v3Db.prepare('INSERT INTO entity_types VALUES (?, ?, ?)').run(typeId, legacyWorldId, '人物')
    v3Db.prepare('INSERT INTO entities VALUES (?, ?, ?, ?, NULL)').run(entityId, legacyWorldId, typeId, '旧人物')
    v3Db.prepare("INSERT INTO field_definitions VALUES (?, ?, ?, NULL, '身份', 'text', 'single', 'dynamic')").run(fieldId, legacyWorldId, typeId)
    commitRevision(v3Db, {
      worldId: legacyWorldId, reason: '旧修订',
      facts: [{
        branchId: created.branchId, entityId, fieldId, value: { kind: 'text', value: '初代' },
        from: { kind: 'known', tick: 42 }, to: { kind: 'unbounded' }, canonStatus: 'canon', source: '手稿',
      }],
    })
    v3Db.prepare("INSERT INTO events VALUES (?, ?, ?, '旧事件', '描述', 10, 20, NULL, '手稿', 'canon', 1)")
      .run(randomUUID(), legacyWorldId, created.branchId)
  } finally {
    v3Db.close()
  }
  const v3Bytes = readFileSync(v3File)
  const v3Manifest = {
    application: 'omniloom', format: 'sqlite-backup', version: 1, schemaVersion: 3,
    id: v3Id, createdAt: new Date().toISOString(), kind: 'manual',
    checksum: createHash('sha256').update(v3Bytes).digest('hex'),
    bytes: v3Bytes.length, projectCount: 1,
  }
  writeFileSync(join(v3Folder, 'manifest.json'), JSON.stringify(v3Manifest, null, 2))

  // v3 旧备份可在列表可见、预览并通过 R2 升级恢复
  const list = (await api.get('/backups')).json()
  expect(list.unreadable).toBe(0)
  expect(list.entries.find((entry: BackupRecord) => entry.id === v3Id)?.schemaVersion).toBe(3)
  const preview = await api.preview(v3Id)
  expect(preview.incoming.map(item => item.name)).toEqual(['旧版世界'])
  const restored = await api.restore(v3Id, preview.token)
  expect(restored.statusCode, restored.body).toBe(200)

  // 验证恢复后原刻度保留、精度与默认历法/纪元均正确回填并通过 UUID 校验
  const factRow = api.db.prepare('SELECT from_tick, from_precision, to_precision FROM facts WHERE world_id = ?').get(legacyWorldId)
  expect(factRow).toEqual({ from_tick: 42, from_precision: 0, to_precision: null })
  const eventRow = api.db.prepare('SELECT start_tick, start_precision, end_tick, end_precision FROM events WHERE world_id = ?').get(legacyWorldId)
  expect(eventRow).toEqual({ start_tick: 10, start_precision: 0, end_tick: 20, end_precision: 0 })
  const cal = api.db.prepare('SELECT id, name, is_default, levels_json FROM calendars WHERE world_id = ?').get(legacyWorldId) as Record<string, unknown>
  expect(z.uuid().safeParse(cal.id).success).toBe(true)
  expect(cal).toMatchObject({ name: '默认历法', is_default: 1 })
  expect(JSON.parse(String(cal.levels_json))).toEqual([{ name: '纪年', base: 1 }])
  const era = api.db.prepare('SELECT id, name, anchor_tick, epoch_tick FROM calendar_eras WHERE world_id = ?').get(legacyWorldId) as Record<string, unknown>
  expect(z.uuid().safeParse(era.id).success).toBe(true)
  expect(era).toEqual({ id: era.id, name: '纪元', anchor_tick: 0, epoch_tick: 0 })
  expect(() => api.db.exec('DELETE FROM facts')).toThrow(/历史记录/)

  // 拒绝被注入不可信触发器的 v3 备份
  const badV3 = new DatabaseSync(v3File)
  try {
    badV3.exec("CREATE TRIGGER evil AFTER INSERT ON worlds BEGIN SELECT RAISE(ABORT, 'pwned'); END")
  } finally {
    badV3.close()
  }
  const badBytes = readFileSync(v3File)
  writeFileSync(join(v3Folder, 'manifest.json'), JSON.stringify({
    ...v3Manifest, bytes: badBytes.length, checksum: createHash('sha256').update(badBytes).digest('hex'),
  }))
  expect((await api.get('/backups/' + v3Id + '/preview')).statusCode).toBe(422)

  // 拒绝超前版本 schemaVersion = 11 的备份
  writeFileSync(join(v3Folder, 'manifest.json'), JSON.stringify({ ...v3Manifest, schemaVersion: 11 }))
  expect((await api.get('/backups/' + v3Id + '/preview')).statusCode).toBe(422)

  // v5 仍拒绝违反 T10 历法不变量（缺失纪元）的备份
  const v4Record = await api.save()
  const v4File = join(api.folder(v4Record.id), 'snapshot.sqlite')
  const v4ManifestFile = join(api.folder(v4Record.id), 'manifest.json')
  const v4Meta = JSON.parse(readFileSync(v4ManifestFile, 'utf8'))
  const tamper = new DatabaseSync(v4File)
  try {
    tamper.exec('DELETE FROM calendar_eras')
  } finally {
    tamper.close()
  }
  const tamperedBytes = readFileSync(v4File)
  writeFileSync(v4ManifestFile, JSON.stringify({
    ...v4Meta, bytes: tamperedBytes.length, checksum: createHash('sha256').update(tamperedBytes).digest('hex'),
  }))
  expect((await api.get('/backups/' + v4Record.id + '/preview')).statusCode).toBe(422)
})

it('真实 schema v4 备份先只读校验再升新版，旧数据不重写，快照文件未被修改', async () => {
  const api = await fixture()
  seed(api.db, '升级后的项目')
  const anchor = await api.save()
  const id = randomUUID()
  const folder = join(api.folder(anchor.id), '..', id)
  fs.mkdirSync(folder)
  const file = join(folder, 'snapshot.sqlite')
  const legacy = openStorage(file, defaultMigrationsDir, 4)
  const worldId = seed(legacy, '已有多级历法的原始项目')
  const old = allRows(legacy)
  legacy.close()
  const bytes = readFileSync(file)
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
    ...anchor, id, schemaVersion: 4, checksum: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, projectCount: 1,
  }))
  const preview = await api.preview(id)
  expect(preview.backup.schemaVersion).toBe(4)
  expect((await api.restore(id, preview.token)).statusCode).toBe(200)
  const restored = allRows(api.db)
  for (const [table, rows] of Object.entries(old)) {
    if (table === 'schema_migrations') continue
    expect(restored[table]).toEqual(table === 'branches' ? rows.map(row => ({ ...row, archived_at: null, version: 1 })) : rows)
  }
  for (const table of ['event_uncertainty', 'event_causality', 'event_effect_batches', 'event_effect_items', 'consistency_exceptions']) {
    expect(restored[table]).toEqual([])
  }
  expect(readFileSync(file)).toEqual(bytes)
  expect((await api.get('/projects/' + worldId + '/export')).json()).toMatchObject({ version: 8, schemaVersion: 10 })
  await api.restart()
  expect(allRows(api.db)).toEqual(restored)
})

it('备份恢复保留 V0.2 因果、效果与例外，纯元数据改动也使恢复预览失效', async () => {
  const api = await fixture()
  const id = seed(api.db, '新数据示例')
  const base = '/projects/' + id
  const found = api.db.prepare('SELECT id, branch_id FROM events WHERE world_id = ?').get(id)!
  const cause = String(found.id)
  const effect = randomUUID()
  const third = randomUUID()
  const sql = api.db.prepare(`INSERT INTO events (id, world_id, branch_id, title, description, start_tick, start_precision, canon_status, source, version)
    VALUES (?, ?, ?, ?, '', ?, 0, 'canon', '', 1)`)
  sql.run(effect, id, found.branch_id!, '较早的结果', -10)
  sql.run(third, id, found.branch_id!, '另一个事件', 8)
  expect((await api.post(base + '/timeline/causes', { causeId: cause, effectId: effect, note: '有意的倒因' })).statusCode).toBe(201)
  const checks = (await api.get(base + '/checks?tick=0')).json()
  const issueId = checks.issues[0].id
  const patch = (path: string, payload: object) => api.app.inject({ method: 'PATCH', url: '/api' + path, headers, payload })
  expect((await patch(base + '/checks/' + issueId + '?tick=0', { note: '赋予角色预知' })).statusCode).toBe(200)
  expect((await patch(base + '/events/' + third + '/timing', { expectedVersion: 1, timing: { kind: 'unknown' } })).statusCode).toBe(200)

  const fact = api.db.prepare('SELECT id, entity_id FROM facts WHERE world_id = ? AND retired_rev IS NULL').get(id)!
  const input = { batchId: randomUUID(), expectedVersion: 1, expectedRevision: 2,
    actions: [{ action: 'replaceFact', entityId: fact.entity_id, factId: fact.id, value: { kind: 'text', value: '归档验证效果' } }] }
  const endpoint = base + '/events/' + cause + '/effects'
  const previewFx = await api.post(endpoint + '/preview', input)
  expect(previewFx.statusCode, previewFx.body).toBe(200)
  expect((await api.post(endpoint, { ...input, token: previewFx.json().token })).statusCode).toBe(201)

  const saved = await api.save()
  const before = allRows(api.db)
  const preview = await api.preview(saved.id)
  expect((await api.post(base + '/timeline/causes', { causeId: third, effectId: effect, note: '只改因果元数据' })).statusCode).toBe(201)
  expect((await api.restore(saved.id, preview.token)).statusCode).toBe(409)
  expect((await api.restore(saved.id, (await api.preview(saved.id)).token)).statusCode).toBe(200)
  expect(allRows(api.db)).toEqual(before)
  expect((await api.get(base + '/events/' + cause + '/history')).json().batches).toMatchObject([{ id: input.batchId, revision: 3 }])
  expect((await api.get(base + '/events/' + third + '/history')).json().timing).toEqual({ kind: 'unknown' })
  expect((await api.get(base + '/checks?tick=0')).json().issues[0].exception.note).toBe('赋予角色预知')
})

