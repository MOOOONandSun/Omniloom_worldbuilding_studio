import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { archiveEventSchema, eventCreateSchema, eventUpdateSchema } from '../../shared/events.js'
import type { SnapshotStatement } from '../../shared/history.js'
import { canonStatusSchema, factWriteSchema, precisionSchema, relationPatchSchema, relationWriteSchema } from '../../shared/time.js'
import { archiveEvent, listEvents, readEvent, saveEvent } from '../events/store.js'
import { applyStatements, fail, lookupField, omitRecordId, requireEntity, scope, signature, snapshot } from '../history/statements.js'
import { ProjectRequestError } from '../projects/store.js'
import { transaction } from '../storage/migrations.js'
import { queryEntityState, readTimeHistory } from '../time/index.js'
import { patchRelation, writeFact, writeRelation } from '../time/routes.js'
import {
  archiveBody, baseParams, branchOf, branchRevision, dbOf, id, name, patchRow, revision, revQuery, rowById,
  setArchived, summary, tick, tickQuery, v03, version, writeable,
} from './core.js'

const universeParams = baseParams.extend({ universeId: id })
const realmParams = baseParams.extend({ realmId: id })
const branchParams = baseParams.extend({ branchId: id })
const entityParams = branchParams.extend({ entityId: id })
const relationParams = entityParams.extend({ relationId: id })
const eventParams = branchParams.extend({ eventId: id })
const snapshotParams = baseParams.extend({ snapshotId: id })
const nameAndSummary = z.strictObject({ name, summary: summary.default('') })
const universeUpdate = nameAndSummary.extend({ expectedVersion: version })
const metadataUpdate = z.strictObject({ name: name.optional(), summary: summary.optional(), expectedVersion: version })
  .refine(input => input.name !== undefined || input.summary !== undefined, '请填写名称或简介')
const deleteQuery = z.strictObject({ expectedVersion: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(version) })
const realmInput = nameAndSummary.extend({ universeId: id })
const branchQuery = z.strictObject({ includeDeleted: z.enum(['0','1']).optional() })
const branchUpdate = z.strictObject({
  name: name.optional(), universeId: id.nullable().optional(), realmId: id.nullable().optional(), expectedVersion: version,
}).refine(input => input.name !== undefined || input.universeId !== undefined || input.realmId !== undefined,
  '请填写名称或选择空间归属')
const forkInput = z.strictObject({
  name, parentId: id, forkTick: tick, basisRevision: revision.optional(), universeId: id.optional(), realmId: id.optional(),
})
const snapshotInput = nameAndSummary.extend({ branchId: id, tick, revision: revision.optional() })
const query = z.strictObject({
  tick: tickQuery, revision: revQuery.optional(), precision: z.string().regex(/^[0-5]$/).transform(Number).pipe(precisionSchema).optional(),
  statuses: z.string().transform(s => s === '' ? [] : s.split(',')).pipe(z.array(canonStatusSchema).max(4)).optional(),
})
const location = z.strictObject({ branchId: id, tick, revision: revision.optional() })
const compareInput = z.strictObject({ from: location, to: location })
const branchEventQuery = z.strictObject({ entityId: id.optional(), includeDeleted: z.enum(['0','1']).optional() })

function spaceDto(row: ReturnType<typeof rowById>) {
  return { id: row.id, name: row.name, summary: row.summary, version: row.version,
    ...(row.universe_id === undefined ? {} : { universeId: row.universe_id }) }
}

function deleteSpace(db: DatabaseSync, worldId: string, table: 'universes' | 'realms', spaceId: string, expected: number) {
  return transaction(db, () => {
    scope(db, worldId, true)
    writeable(rowById(db, table, worldId, spaceId), expected)
    // Deleted branches still own their spatial references and may be restored.
    if (table === 'universes') {
      const counts = db.prepare(`SELECT
        (SELECT count(*) FROM realms WHERE world_id=? AND universe_id=?) AS realms,
        (SELECT count(*) FROM worldline_forks WHERE world_id=? AND universe_id=?) AS branches`)
        .get(worldId, spaceId, worldId, spaceId) as { realms: number; branches: number }
      if (counts.realms || counts.branches) {
        throw new ProjectRequestError(409, 'UNIVERSE_IN_USE', '宇宙仍有关联的内部世界或世界线，无法删除', { counts })
      }
    } else {
      const counts = db.prepare('SELECT count(*) AS branches FROM worldline_forks WHERE world_id=? AND realm_id=?')
        .get(worldId, spaceId) as { branches: number }
      if (counts.branches) {
        throw new ProjectRequestError(409, 'REALM_IN_USE', '内部世界仍有关联的世界线，无法删除', { counts })
      }
    }
    db.prepare('DELETE FROM ' + table + ' WHERE world_id=? AND id=?').run(worldId, spaceId)
    return { id: spaceId, deleted: true }
  })
}

function branchSpace(db: DatabaseSync, worldId: string, previous: ReturnType<typeof branchOf>,
  input: { universeId?: string | null; realmId?: string | null }) {
  const universeId = input.universeId === undefined ? previous.universeId : input.universeId
  const realmId = input.realmId !== undefined ? input.realmId : universeId === previous.universeId ? previous.realmId : null
  if (universeId) rowById(db, 'universes', worldId, universeId)
  if (realmId && (!universeId || rowById(db, 'realms', worldId, realmId).universe_id !== universeId)) {
    fail(422, 'REALM_OUTSIDE_UNIVERSE', '内部世界不属于所选宇宙')
  }
  return { universeId, realmId }
}

function requireFreeBranchName(db: DatabaseSync, worldId: string, name: string, except: string | null = null) {
  if (db.prepare('SELECT 1 FROM branches WHERE world_id=? AND name=? AND id IS NOT ?').get(worldId, name, except)) {
    fail(409, 'BRANCH_NAME_TAKEN', '该世界观已有同名世界线，请同时检查回收站')
  }
}

function createFork(db: DatabaseSync, worldId: string, input: z.infer<typeof forkInput>) {
  return transaction(db, () => {
    const { latest } = scope(db, worldId, true, input.parentId)
    const basis = input.basisRevision ?? latest ?? 0
    const parent = branchRevision(db, worldId, input.parentId, basis)
    const { universeId, realmId } = branchSpace(db, worldId, parent, input)
    requireFreeBranchName(db, worldId, input.name)
    const inherited = snapshot(db, worldId, parent.id, basis)
      .filter(row => row.from.kind !== 'known' || row.from.tick <= input.forkTick)
    if (inherited.some(row => row.kind === 'fact' && !lookupField(db, worldId, row.entityId, row.fieldId))) {
      fail(409, 'BRANCH_FIELD_UNAVAILABLE', '基线包含已解绑字段，请重新关联组件后再创建世界线')
    }
    const branchId = randomUUID()
    db.prepare('INSERT INTO branches (id,world_id,name,is_main) VALUES (?,?,?,0)').run(branchId, worldId, input.name)
    const { revision: createdRevision } = applyStatements(db, worldId, branchId, '分叉世界线：' + input.name,
      [], inherited.map(omitRecordId))
    db.prepare(`INSERT INTO worldline_forks (world_id,branch_id,parent_id,basis_revision,created_revision,fork_tick,universe_id,realm_id)
      VALUES (?,?,?,?,?,?,?,?)`).run(worldId, branchId, parent.id, basis || null, createdRevision, input.forkTick, universeId, realmId)
    return { ...branchOf(db, worldId, branchId), inherited: { facts: inherited.filter(r => r.kind === 'fact').length,
      relations: inherited.filter(r => r.kind === 'relation').length } }
  })
}

function updateBranch(db: DatabaseSync, worldId: string, branchId: string, input: z.infer<typeof branchUpdate>) {
  return transaction(db, () => {
    scope(db, worldId, true, branchId)
    const current = branchOf(db, worldId, branchId)
    if (current.version !== input.expectedVersion) fail(409, 'V03_CHANGED', '世界线已被修改，请重新读取后再保存')
    if (input.name !== undefined) requireFreeBranchName(db, worldId, input.name, branchId)
    if (input.universeId !== undefined || input.realmId !== undefined) {
      if (current.isMain) fail(409, 'BRANCH_MAIN_PROTECTED', '主分支只能修改名称')
      if (!current.parentId) fail(409, 'BRANCH_FORK_MISSING', '世界线缺少分叉记录，无法修改空间归属')
      const { universeId, realmId } = branchSpace(db, worldId, current, input)
      db.prepare('UPDATE worldline_forks SET universe_id=?, realm_id=? WHERE world_id=? AND branch_id=?')
        .run(universeId, realmId, worldId, branchId)
    }
    patchRow(db, 'branches', worldId, branchId, { name: input.name ?? current.name })
    return branchOf(db, worldId, branchId)
  })
}

function archiveBranch(db: DatabaseSync, worldId: string, branchId: string, input: z.infer<typeof archiveBody>) {
  return transaction(db, () => {
    scope(db, worldId, true)
    const current = branchOf(db, worldId, branchId)
    if (current.version !== input.expectedVersion) fail(409, 'V03_CHANGED', '世界线已被修改，请重新读取后再保存')
    if (current.isMain) fail(409, 'BRANCH_MAIN_PROTECTED', '主分支不能移入回收站')
    if (input.archived) {
      const child = db.prepare(`SELECT 1 FROM worldline_forks f
        JOIN branches b ON b.world_id=f.world_id AND b.id=f.branch_id
        WHERE f.world_id=? AND f.parent_id=? AND b.archived_at IS NULL LIMIT 1`).get(worldId, branchId)
      if (child) fail(409, 'BRANCH_HAS_CHILDREN', '请先删除这条世界线下仍在使用的子分支')
    } else if (current.parentId && branchOf(db, worldId, current.parentId).archivedAt !== null) {
      fail(409, 'BRANCH_PARENT_ARCHIVED', '请先恢复父分支')
    }
    setArchived(db, 'branches', worldId, branchId, input.archived, input.expectedVersion)
    return branchOf(db, worldId, branchId)
  })
}

function writeBranchEvent<T>(db: DatabaseSync, worldId: string, branchId: string, operation: () => T) {
  return transaction(db, () => {
    scope(db, worldId, true, branchId)
    return operation()
  })
}

function resolve(db: DatabaseSync, worldId: string, coordinate: z.infer<typeof location>) {
  const rev = coordinate.revision ?? scope(db, worldId).latest ?? 0
  const branch = branchRevision(db, worldId, coordinate.branchId, rev)
  return { branchId: branch.id, tick: coordinate.tick, revision: rev }
}
function count(values: SnapshotStatement[]) {
  const records = new Map<string, number>()
  for (const item of values) { const key = signature(omitRecordId(item)); records.set(key, (records.get(key) ?? 0) + 1) }
  return records
}
function removeMatching(left: SnapshotStatement[], right: SnapshotStatement[]) {
  const counts = count(right)
  return left.filter(item => {
    const key = signature(omitRecordId(item)), prior = counts.get(key) ?? 0
    if (!prior) return true
    counts.set(key, prior - 1)
    return false
  })
}
function dtoSnapshot(row: Record<string, unknown>) {
  return { id: row.id, name: row.name, summary: row.summary, branchId: row.branch_id, tick: row.tick,
    revision: row.revision ?? 0, capturedAt: row.captured_at, version: row.version }
}
function snapshotMetadata(db: DatabaseSync, world: string, id: string) {
  const row = db.prepare('SELECT * FROM historical_snapshots WHERE world_id=? AND id=?').get(world, id)
  if (!row) fail(404, 'SNAPSHOT_NOT_FOUND', '找不到这个世界观的历史快照')
  return row
}
export function registerWorldlines(api: FastifyInstance) {
  api.get(v03 + '/universes', async request => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request); scope(db, projectId)
    return db.prepare('SELECT * FROM universes WHERE world_id=? ORDER BY name,id').all(projectId).map(spaceDto)
  })
  api.post(v03 + '/universes', async (request, reply) => transaction(dbOf(request), () => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request); scope(db, projectId, true)
    const input = nameAndSummary.parse(request.body), universeId = randomUUID()
    const row = db.prepare('INSERT INTO universes VALUES (?,?,?,?,1) ON CONFLICT(world_id,name) DO NOTHING RETURNING *')
      .get(universeId, projectId, input.name, input.summary)
    if (!row) fail(409, 'UNIVERSE_NAME_TAKEN', '该世界观已有同名宇宙')
    return reply.code(201).send(spaceDto(row))
  }))
  api.patch(v03 + '/universes/:universeId', async request => transaction(dbOf(request), () => {
    const { projectId, universeId } = universeParams.parse(request.params)
    const db = dbOf(request); scope(db, projectId, true)
    const input = universeUpdate.parse(request.body); writeable(rowById(db, 'universes', projectId, universeId), input.expectedVersion)
    if (db.prepare('SELECT 1 FROM universes WHERE world_id=? AND name=? AND id<>?').get(projectId,input.name,universeId)) {
      fail(409, 'UNIVERSE_NAME_TAKEN', '该世界观已有同名宇宙')
    }
    return spaceDto(patchRow(db,'universes',projectId,universeId,{ name: input.name, summary: input.summary }))
  }))
  api.delete(v03 + '/universes/:universeId', async request => {
    const { projectId, universeId } = universeParams.parse(request.params)
    return deleteSpace(dbOf(request), projectId, 'universes', universeId, deleteQuery.parse(request.query).expectedVersion)
  })
  api.get(v03 + '/realms', async request => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request); scope(db, projectId)
    const { universeId } = z.strictObject({ universeId: id.optional() }).parse(request.query)
    if (universeId) rowById(db,'universes',projectId,universeId)
    return db.prepare('SELECT * FROM realms WHERE world_id=? AND (? IS NULL OR universe_id=?) ORDER BY name,id')
      .all(projectId, universeId ?? null, universeId ?? null).map(spaceDto)
  })
  api.post(v03 + '/realms', async (request, reply) => transaction(dbOf(request), () => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request); scope(db, projectId,true)
    const input = realmInput.parse(request.body); rowById(db,'universes',projectId,input.universeId)
    const row = db.prepare('INSERT INTO realms VALUES (?,?,?,?,?,1) ON CONFLICT(world_id,universe_id,name) DO NOTHING RETURNING *')
      .get(randomUUID(),projectId,input.universeId,input.name,input.summary)
    if (!row) fail(409, 'REALM_NAME_TAKEN', '该宇宙已有同名内部世界')
    return reply.code(201).send(spaceDto(row))
  }))
  api.patch(v03 + '/realms/:realmId', async request => transaction(dbOf(request), () => {
    const { projectId, realmId } = realmParams.parse(request.params)
    const db = dbOf(request); scope(db, projectId, true)
    const { expectedVersion, ...changes } = metadataUpdate.parse(request.body)
    const current = rowById(db, 'realms', projectId, realmId)
    writeable(current, expectedVersion)
    if (changes.name !== undefined && db.prepare('SELECT 1 FROM realms WHERE world_id=? AND universe_id=? AND name=? AND id<>?')
      .get(projectId, current.universe_id!, changes.name, realmId)) {
      fail(409, 'REALM_NAME_TAKEN', '该宇宙已有同名内部世界')
    }
    return spaceDto(patchRow(db, 'realms', projectId, realmId, changes))
  }))
  api.delete(v03 + '/realms/:realmId', async request => {
    const { projectId, realmId } = realmParams.parse(request.params)
    return deleteSpace(dbOf(request), projectId, 'realms', realmId, deleteQuery.parse(request.query).expectedVersion)
  })
  api.get(v03 + '/branches', async request => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request); scope(db, projectId)
    const { includeDeleted } = branchQuery.parse(request.query)
    return db.prepare('SELECT id FROM branches WHERE world_id=? AND (?=1 OR archived_at IS NULL) ORDER BY is_main DESC,name,id')
      .all(projectId, includeDeleted === '1' ? 1 : 0).map(row => branchOf(db,projectId,String(row.id)))
  })
  api.post(v03 + '/branches', async (request, reply) => reply.code(201).send(
    createFork(dbOf(request),baseParams.parse(request.params).projectId,forkInput.parse(request.body))))
  api.patch(v03 + '/branches/:branchId', async request => {
    const { projectId, branchId } = branchParams.parse(request.params)
    return updateBranch(dbOf(request), projectId, branchId, branchUpdate.parse(request.body))
  })
  api.patch(v03 + '/branches/:branchId/archive', async request => {
    const { projectId, branchId } = branchParams.parse(request.params)
    return archiveBranch(dbOf(request), projectId, branchId, archiveBody.parse(request.body))
  })
  api.get(v03 + '/branches/:branchId/entities/:entityId/state', async request => {
    const { projectId, branchId, entityId } = entityParams.parse(request.params); const db = dbOf(request)
    const args = query.parse(request.query)
    const rev = args.revision ?? scope(db,projectId).latest ?? 0
    branchRevision(db,projectId,branchId,rev); requireEntity(db,projectId,entityId)
    if (rev === 0) return { worldId:projectId,branchId,entityId,tick:args.tick,revision:null,
      facts:[],relations:[],timePending:{facts:[],relations:[]} }
    return queryEntityState(db, { worldId:projectId,branchId,entityId,tick:args.tick,revision:rev,
      canonStatuses:args.statuses,queryPrecision:args.precision })
  })
  api.get(v03 + '/branches/:branchId/entities/:entityId/history', async request => {
    const { projectId, branchId, entityId } = entityParams.parse(request.params); const db = dbOf(request)
    const branch = branchOf(db,projectId,branchId); requireEntity(db,projectId,entityId)
    const history = readTimeHistory(db,projectId,branchId,entityId)
    const relevant = new Set([branch.createdRevision, ...[...history.facts, ...history.relations]
      .flatMap(row => [row.createdRevision, row.retiredRevision ?? 0])])
    return { ...history, latestRevision: scope(db,projectId).latest,
      revisions: history.revisions.filter(item => relevant.has(item.revision)) }
  })
  api.post(v03 + '/branches/:branchId/entities/:entityId/facts', async (request,reply) => {
    const { projectId, branchId, entityId } = entityParams.parse(request.params)
    return reply.code(201).send(writeFact(dbOf(request),projectId,entityId,factWriteSchema.parse(request.body),branchId))
  })
  api.post(v03 + '/branches/:branchId/entities/:entityId/relations', async (request,reply) => {
    const { projectId, branchId, entityId } = entityParams.parse(request.params)
    return reply.code(201).send(writeRelation(dbOf(request),projectId,entityId,relationWriteSchema.parse(request.body),branchId))
  })
  api.patch(v03 + '/branches/:branchId/entities/:entityId/relations/:relationId', async request => {
    const { projectId, branchId, entityId, relationId } = relationParams.parse(request.params)
    return patchRelation(dbOf(request),projectId,entityId,relationId,relationPatchSchema.parse(request.body),branchId)
  })
  api.get(v03 + '/branches/:branchId/events', async request => {
    const { projectId, branchId } = branchParams.parse(request.params); const db = dbOf(request)
    const args = branchEventQuery.parse(request.query)
    if (args.entityId) requireEntity(db,projectId,args.entityId)
    return listEvents(db,projectId,{entityId:args.entityId,includeDeleted:args.includeDeleted==='1',branchId})
  })
  api.post(v03 + '/branches/:branchId/events', async (request,reply) => {
    const { projectId, branchId } = branchParams.parse(request.params)
    const { id, ...input }=eventCreateSchema.parse(request.body)
    const db = dbOf(request)
    return reply.code(201).send(writeBranchEvent(db, projectId, branchId,
      () => saveEvent(db, projectId, input, id, undefined, branchId)))
  })
  api.get(v03 + '/branches/:branchId/events/:eventId', async request => {
    const { projectId, branchId, eventId } = eventParams.parse(request.params)
    return readEvent(dbOf(request),projectId,eventId,branchId)
  })
  api.patch(v03 + '/branches/:branchId/events/:eventId', async request => {
    const { projectId, branchId, eventId } = eventParams.parse(request.params)
    const { expectedVersion, ...input }=eventUpdateSchema.parse(request.body)
    const db = dbOf(request)
    return writeBranchEvent(db, projectId, branchId, () => saveEvent(db, projectId, input, eventId, expectedVersion, branchId))
  })
  api.patch(v03 + '/branches/:branchId/events/:eventId/archive', async request => {
    const { projectId, branchId, eventId } = eventParams.parse(request.params)
    const db = dbOf(request)
    const { archived } = archiveEventSchema.parse(request.body)
    return writeBranchEvent(db, projectId, branchId, () => archiveEvent(db, projectId, eventId, archived, branchId))
  })
  api.get(v03 + '/snapshots', async request => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request); scope(db,projectId)
    return db.prepare('SELECT * FROM historical_snapshots WHERE world_id=? ORDER BY captured_at DESC,id').all(projectId).map(dtoSnapshot)
  })
  api.post(v03 + '/snapshots', async (request,reply) => transaction(dbOf(request), () => {
    const { projectId } = baseParams.parse(request.params); const db = dbOf(request)
    const input = snapshotInput.parse(request.body)
    scope(db, projectId, true, input.branchId)
    const location = resolve(db,projectId,input)
    const row = db.prepare(`INSERT INTO historical_snapshots (id,world_id,branch_id,name,summary,tick,revision,captured_at)
      VALUES (?,?,?,?,?,?,?,?) RETURNING *`)
      .get(randomUUID(),projectId,location.branchId,input.name,input.summary,input.tick,location.revision || null,new Date().toISOString())!
    return reply.code(201).send(dtoSnapshot(row))
  }))
  api.get(v03 + '/snapshots/:snapshotId', async request => {
    const { projectId,snapshotId }=snapshotParams.parse(request.params); const db=dbOf(request); scope(db,projectId)
    const row=snapshotMetadata(db,projectId,snapshotId)
    return {...dtoSnapshot(row),statements:snapshot(db,projectId,String(row.branch_id),Number(row.revision??0),Number(row.tick))}
  })
  api.patch(v03 + '/snapshots/:snapshotId', async request => transaction(dbOf(request), () => {
    const { projectId, snapshotId } = snapshotParams.parse(request.params)
    const db = dbOf(request); scope(db, projectId, true)
    const { expectedVersion, ...changes } = metadataUpdate.parse(request.body)
    writeable(snapshotMetadata(db, projectId, snapshotId), expectedVersion)
    return dtoSnapshot(patchRow(db, 'historical_snapshots', projectId, snapshotId, changes))
  }))
  api.delete(v03 + '/snapshots/:snapshotId', async request => transaction(dbOf(request), () => {
    const { projectId, snapshotId } = snapshotParams.parse(request.params)
    const db = dbOf(request); scope(db, projectId, true)
    const { expectedVersion } = deleteQuery.parse(request.query)
    writeable(snapshotMetadata(db, projectId, snapshotId), expectedVersion)
    db.prepare('DELETE FROM historical_snapshots WHERE world_id=? AND id=?').run(projectId, snapshotId)
    return { id: snapshotId, deleted: true }
  }))
  api.post(v03 + '/branches/compare', async request => {
    const { projectId }=baseParams.parse(request.params); const db=dbOf(request); scope(db,projectId)
    const input=compareInput.parse(request.body)
    const from=resolve(db,projectId,input.from), to=resolve(db,projectId,input.to)
    const left=snapshot(db,projectId,from.branchId,from.revision,from.tick), right=snapshot(db,projectId,to.branchId,to.revision,to.tick)
    return {from,to,removed:removeMatching(left,right),added:removeMatching(right,left)}
  })
}
