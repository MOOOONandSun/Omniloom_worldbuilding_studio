import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createApp } from '../src/server/app.js'
import { createProject, openStorage } from '../src/server/storage/index.js'
import { migrate } from '../src/server/storage/migrations.js'
import { verifySimulationData } from '../src/server/v04/integrity.js'
import { createExperiment, createRuleSet } from '../src/server/v04/store.js'
import { databaseGenerationHeader as generation } from '../src/shared/backups.js'
import { projectWriteHeader } from '../src/shared/projects.js'
import { backend } from './backend-fixture.js'

type API = Awaited<ReturnType<typeof backend>>
type Item = { id: string; version: number }
type Run = { id: string; experimentVersion: number }
const experiment = { title: '港口计划', startTick: 1, stepTicks: 1 }
const eventRun = { mode: 'manual', steps: 1, events: [{ step: 1, title: '停船' }] }
const program = { rules: [{ name: '试算', event: { title: '补给' } }] }
const reject = (reason: string): never => { throw new Error(reason) }
async function remove(api: API, url: string, version?: number, status = 200) {
  const response = await api.call(url + (version === undefined ? '' : '?expectedVersion=' + version), undefined, 'DELETE')
  expect(response.statusCode, response.body).toBe(status)
  return response.json()
}
async function review(api: API, url: string) {
  const plan = await api.read<{ token: string; latestRevision: number }>(url + '/review')
  expect(plan.token).toBeTruthy()
  return { token: plan.token, expectedRevision: plan.latestRevision }
}

it('实验编辑只改标题和备注，删除时原子清除未采纳运行和字段绑定，仍保留原始事实', async () => {
  const api = await backend(), p = await api.project()
  const base = await p.add('船员', null)
  const list = p.root + '/v04/experiments'
  const e = await api.write<Item>(list, { ...experiment, bindings: [
    { kind: 'fact', entityId: p.a.id, fieldId: p.field.id, key: 'job' },
  ] })
  const url = list + '/' + e.id
  expect(e).toMatchObject({ version: 1, archivedAt: null, bindings: [{ baseFactId: base.factIds[0] }] })
  for (const input of [{}, { title: ' ' }, { stepTicks: 8 }, { bindings: [] }, { title: '改名', basisRevision: 0 }]) {
    await api.write(url, { expectedVersion: 1, ...input }, 400, 'PATCH')
  }
  const edited = await api.write(url, { expectedVersion: 1, title: ' 新标题 ', note: '初稿' }, 200, 'PATCH')
  expect(edited).toEqual({ ...e, title: '新标题', note: '初稿', version: 2 })
  expect(await api.write(url, { expectedVersion: 1, note: '旧页' }, 409, 'PATCH')).toMatchObject({ code: 'SIM_EXPERIMENT_CHANGED' })
  const run = await api.write<Run>(url + '/runs', eventRun)
  await api.write(url + '/runs/' + run.id + '/discard', {}, 200)
  const next = await api.write<Run>(url + '/runs', eventRun)
  expect(next.experimentVersion).toBe(5)
  const field = p.root + '/definitions/field/' + p.field.id
  expect(await api.read(field + '/dependencies')).toMatchObject({ counts: { experiments: 1, history: 1 } })
  await remove(api, url, undefined, 400)
  expect(await remove(api, url, 2, 409)).toMatchObject({ code: 'SIM_EXPERIMENT_CHANGED' })
  api.db.exec(`CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON simulation_experiments
    BEGIN SELECT RAISE(ABORT,'rollback test'); END`)
  try {
    await remove(api, url, 5, 500)
    expect((await api.read<{ items: Run[] }>(url + '/runs')).items).toHaveLength(2)
    expect(await api.read(field + '/dependencies')).toMatchObject({ counts: { experiments: 1 } })
  } finally { api.db.exec('DROP TRIGGER fail_delete') }
  expect(await remove(api, url, 5)).toEqual({ id: e.id, deleted: true, counts: { runs: 2, bindings: 1 } })
  expect(await api.read(field + '/dependencies')).toMatchObject({ canDelete: false, counts: { experiments: 0, history: 1 } })
  expect(await remove(api, field, undefined, 409)).toMatchObject({ code: 'DEFINITION_IN_USE' })
  await api.read(url + '/runs/' + next.id, 404)
  expect(api.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  verifySimulationData(api.db, reject)
})

it('规则集元数据和规则版本分开计数，旧版本、待采纳和已放弃的引用都能阻止删除', async () => {
  const api = await backend(), p = await api.project(), path = p.root + '/v04'
  const s = await api.write<Item & { latest: Item }>(path + '/rule-sets', { name: '起点', program })
  const set = path + '/rule-sets/' + s.id
  await api.write(path + '/rule-sets', { name: '占用', program })
  expect(await api.write(set, { name: ' 占用 ', expectedVersion: 1 }, 409, 'PATCH')).toMatchObject({ code: 'SIM_RULE_SET_NAME_TAKEN' })
  await api.write(set, { program, expectedVersion: 1 }, 400, 'PATCH')
  expect(await api.write(set, { name: '新名称', summary: '说明', expectedVersion: 1 }, 200, 'PATCH'))
    .toMatchObject({ version: 2, name: '新名称', summary: '说明' })
  await api.write(set, { summary: '旧页', expectedVersion: 1 }, 409, 'PATCH')
  const v2 = await api.write<Item>(set + '/versions', { expectedVersion: 1, program })
  expect(v2).toMatchObject({ version: 2, ruleSetVersion: 3 })
  expect(await api.read(set)).toMatchObject({ version: 3, items: [{ id: v2.id }, { id: s.latest.id }] })
  expect(await remove(api, set, 2, 409)).toMatchObject({ code: 'SIM_RULE_SET_CHANGED' })
  const e = await api.write<Item>(path + '/experiments', experiment)
  const runs = path + '/experiments/' + e.id + '/runs'
  const run = (ruleVersionId: string) => api.write<Run>(runs, { mode: 'rules', steps: 1, template: { kind: 'saved', ruleVersionId } })
  const first = await run(s.latest.id), second = await run(v2.id)
  const discarded = runs + '/' + first.id
  for (let n = 0; n < 2; n++) expect(await api.write(discarded + '/discard', {}, 200)).toMatchObject({ experimentVersion: 4 })
  expect(await remove(api, set, 3, 409)).toMatchObject({ code: 'SIM_RULE_SET_IN_USE', counts: { runs: 2 } })
  expect(await remove(api, runs + '/' + second.id)).toMatchObject({ deleted: true, experimentVersion: 5 })
  expect(await remove(api, set, 3, 409)).toMatchObject({ code: 'SIM_RULE_SET_IN_USE', counts: { runs: 1 } })
  expect(await remove(api, discarded)).toMatchObject({ deleted: true, experimentVersion: 6 })
  await remove(api, discarded, undefined, 404)
  expect(await remove(api, set, 3)).toMatchObject({ deleted: true, counts: { versions: 2 } })
  for (const v of [s.latest, v2]) await api.read(path + '/rule-versions/' + v.id, 404)
  verifySimulationData(api.db, reject)
})

it('采纳收据不可删除，归档实验仍可查阅和复算，恢复后旧预览过期', async () => {
  const api = await backend(true), p = await api.project()
  const list = p.root + '/v04/experiments', e = await api.write<Item>(list, experiment)
  const url = list + '/' + e.id, runs = url + '/runs'
  const first = runs + '/' + (await api.write<Run>(runs, eventRun)).id
  const old = await review(api, first)
  await api.write(url, { title: '更名', expectedVersion: 2 }, 200, 'PATCH')
  expect(await api.write(first + '/accept', old, 409)).toMatchObject({ code: 'SIM_APPROVAL_STALE' })
  const saved = await api.write<{ eventIds: string[] }>(first + '/accept', await review(api, first), 200)
  expect(saved).toMatchObject({ experimentVersion: 4, eventIds: [expect.any(String)] })
  const pending = runs + '/' + (await api.write<Run>(runs, eventRun)).id
  const before = await review(api, pending)
  expect(await remove(api, url, 5, 409)).toMatchObject({ code: 'SIM_EXPERIMENT_HAS_ACCEPTED_RUNS', counts: { acceptedRuns: 1 } })
  const archive = (archived: boolean, expectedVersion: number, status = 200) =>
    api.write(url + '/archive', { archived, expectedVersion }, status, 'PATCH')
  expect(await archive(true, 5)).toMatchObject({ archivedAt: expect.any(String), version: 6 })
  expect(await archive(true, 6)).toMatchObject({ version: 6 })
  await api.restart()
  expect(await api.read(list)).toEqual({ items: [], nextOffset: null })
  expect(await api.read(list + '?includeDeleted=1&branchId=' + p.row.mainBranchId)).toMatchObject({ items: [{ id: e.id, version: 6 }] })
  expect(await api.read(first)).toMatchObject({ state: 'accepted', receipt: { eventIds: saved.eventIds } })
  expect(await api.read(first + '/reproduce')).toMatchObject({ matches: true })
  expect(await api.read(pending + '/review')).toMatchObject({ token: null, blockers: [{ code: 'EXPERIMENT_ARCHIVED' }] })
  expect(await remove(api, first, undefined, 409)).toMatchObject({ code: 'SIM_RUN_ACCEPTED' })
  expect(await remove(api, url, 6, 409)).toMatchObject({ code: 'SIM_EXPERIMENT_HAS_ACCEPTED_RUNS' })
  for (const result of [
    await remove(api, pending, undefined, 409), await api.write(pending + '/accept', before, 409),
    await api.write(runs, eventRun, 409), await api.write(pending + '/discard', {}, 409),
    await api.write(url, { expectedVersion: 6, note: '归档误改' }, 409, 'PATCH'),
  ]) expect(result).toMatchObject({ code: 'SIM_EXPERIMENT_ARCHIVED' })
  await archive(false, 5, 409)
  expect(await archive(false, 6)).toMatchObject({ version: 7, archivedAt: null })
  expect(await api.read(list)).toMatchObject({ items: [{ id: e.id }] })
  expect(await api.write(pending + '/accept', before, 409)).toMatchObject({ code: 'SIM_APPROVAL_STALE' })
  expect(await api.read(p.root + '/events')).toMatchObject([{ id: saved.eventIds[0] }])
  expect(await remove(api, first, undefined, 409)).toMatchObject({ code: 'SIM_RUN_ACCEPTED' })
  verifySimulationData(api.db, reject)
})

it('跨世界和跨实验的编号不能用来编辑、归档或删除', async () => {
  const api = await backend(), a = await api.project(), b = await api.project('另一世界')
  const list = a.root + '/v04/experiments', e = await api.write<Item>(list, experiment)
  const url = list + '/' + e.id, other = list + '/' + (await api.write<Item>(list, experiment)).id
  const run = (await api.write<Run>(url + '/runs', eventRun)).id
  const sets = a.root + '/v04/rule-sets', set = sets + '/' + (await api.write<Item>(sets, { name: '补给', program })).id
  const foreign = (path: string) => path.replace(a.root, b.root)
  await api.write(foreign(url), { expectedVersion: 2, note: '越界' }, 404, 'PATCH')
  await api.write(foreign(url) + '/archive', { expectedVersion: 2, archived: true }, 404, 'PATCH')
  await api.write(foreign(set), { expectedVersion: 1, name: '越界' }, 404, 'PATCH')
  await remove(api, foreign(set), 1, 404)
  await remove(api, foreign(url), 2, 404)
  await remove(api, other + '/runs/' + run, undefined, 404)
  await remove(api, foreign(url) + '/runs/' + run, undefined, 404)
  await api.read(url + '/runs/' + run)
  expect(await api.read(url)).toMatchObject({ note: '', archivedAt: null, version: 2 })
  expect(await api.read(set)).toMatchObject({ name: '补给', version: 1 })
})

it('归档世界线禁止新增、修改和清理推演，恢复后重新核对采纳预览', async () => {
  const api = await backend(), p = await api.project()
  const branch = await api.write<Item>(p.root + '/v03/branches', { name: '分线', parentId: p.row.mainBranchId, forkTick: 0 })
  const list = p.root + '/v04/experiments', input = { ...experiment, branchId: branch.id }
  const url = list + '/' + (await api.write<Item>(list, input)).id
  const run = url + '/runs/' + (await api.write<Run>(url + '/runs', eventRun)).id
  const old = await review(api, run)
  const change = api.db.prepare('UPDATE branches SET archived_at=?, version=version+1 WHERE world_id=? AND id=?')
  change.run(new Date().toISOString(), p.row.id, branch.id)
  expect(await api.read(run + '/review')).toMatchObject({ token: null, blockers: [{ code: 'BRANCH_ARCHIVED' }] })
  for (const result of [
    await api.write(list, input, 409), await api.write(url + '/runs', eventRun, 409),
    await api.write(run + '/accept', old, 409), await api.write(run + '/discard', {}, 409),
    await api.write(url, { expectedVersion: 2, title: '误改' }, 409, 'PATCH'),
    await api.write(url + '/archive', { expectedVersion: 2, archived: true }, 409, 'PATCH'),
    await remove(api, run, undefined, 409), await remove(api, url, 2, 409),
  ]) expect(result).toMatchObject({ code: 'BRANCH_ARCHIVED' })
  change.run(null, p.row.id, branch.id)
  expect(await api.write(run + '/accept', old, 409)).toMatchObject({ code: 'SIM_APPROVAL_STALE' })
  await api.write(url + '/archive', { expectedVersion: 2, archived: true }, 200, 'PATCH')
  expect(await remove(api, url, 3)).toMatchObject({ deleted: true, counts: { runs: 1 } })
})

it.each([8, 9])('schema %i 旧实验和规则能先校验再迁移，新列校验拒绝错误时间及不安全版本', schema => {
  const db = openStorage(':memory:', undefined, schema)
  try {
    const { worldId } = createProject(db, { name: '旧实验' })
    createRuleSet(db, worldId, { name: '旧规则', summary: '', program })
    createExperiment(db, worldId, { ...experiment, bindings: [], note: '' })
    verifySimulationData(db, reject)
    migrate(db)
    verifySimulationData(db, reject)
    db.exec("UPDATE simulation_experiments SET archived_at='2026-02-30T00:00:00.000Z'")
    expect(() => verifySimulationData(db, reject)).toThrow()
    db.exec('UPDATE simulation_experiments SET archived_at=NULL, version=9007199254740992')
    expect(() => verifySimulationData(db, reject)).toThrow()
    db.exec('UPDATE simulation_experiments SET version=1; UPDATE simulation_rule_sets SET version=9007199254740992')
    expect(() => verifySimulationData(db, reject)).toThrow()
  } finally { db.close() }
})

it('独立空间只允许本空间会话与正确代次删除推演实验', async () => {
  const spacesDir = mkdtempSync(join(tmpdir(), 'omniloom-simulation-spaces-'))
  const secret = () => randomBytes(32).toString('hex')
  const a = secret(), b = secret(), host = 'studio.invalid', origin = 'https://' + host
  const app = createApp({ publicTest: { mode: 'custom', publicOrigin: origin, spacesDir,
    sessionSecret: secret(), invites: [{ code: a }, { code: b }] } })
  const headers = { host, origin, [projectWriteHeader]: '1', 'sec-fetch-site': 'same-origin' }
  async function login(code: string) {
    const response = await app.inject({ method: 'POST', url: '/api/session/login', headers, payload: { code } })
    expect(response.statusCode).toBe(200)
    return { ...headers, cookie: String(response.headers['set-cookie']).split(';')[0]!, [generation]: String(response.headers[generation]) }
  }
  try {
    const first = await login(a), second = await login(b)
    const project = await app.inject({ method: 'POST', url: '/api/projects', headers: first, payload: { name: '沙盒' } })
    expect(project.statusCode).toBe(201)
    const list = '/api/projects/' + project.json().id + '/v04/experiments'
    const created = await app.inject({ method: 'POST', url: list, headers: first, payload: experiment })
    expect(created.statusCode).toBe(201)
    const url = list + '/' + created.json().id + '?expectedVersion=1'
    expect((await app.inject({ method: 'DELETE', url, headers: second })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url, headers: { ...first, [generation]: second[generation] } })).statusCode).toBe(409)
    expect((await app.inject({ method: 'DELETE', url, headers: first })).statusCode).toBe(200)
  } finally {
    await app.close()
    rmSync(spacesDir, { recursive: true, force: true })
  }
})
