import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { parseDynamicReferences } from '../../shared/history.js'
import { fail, scope } from '../history/statements.js'
import { fingerprint } from '../recovery/store.js'
import { transaction } from '../storage/migrations.js'
import { baseParams, dbOf, id } from '../v03/core.js'
import { deleteExperiment } from '../v04/store.js'
import { checkReceipt, receipt, token } from './purge.js'
import { ProjectRequestError } from './store.js'

// Only these ownership edges can bring a live child into a parent's purge.
// External references (including a novel's story threads) never cascade.
const kinds = ['document','map','layer','marker','novel','volume','chapter','scene',
  'thread','node','knowledge','entity','event','attachment','branch','experiment'] as const
type Kind = typeof kinds[number]
type Target = { kind: Kind; id: string }
type Entry = Target & {
  title: string; archivedAt: string | null; version: number | null; bytes: number
  counts: Record<string, number>; keeps: { entry: Entry; reason: string }[]
}
type Spec = { table: string; title: string; parent?: [Kind, string]; branch?: string }
const specs: Record<Kind, Spec> = {
  document: { table: 'documents', title: 'title' },
  map: { table: 'world_maps', title: 'name', branch: 'branch_id' },
  layer: { table: 'map_layers', title: 'name', parent: ['map','map_id'] },
  marker: { table: 'map_markers', title: 'label', parent: ['layer','layer_id'] },
  novel: { table: 'novels', title: 'title' },
  volume: { table: 'novel_volumes', title: 'title', parent: ['novel','novel_id'] },
  chapter: { table: 'novel_chapters', title: 'title', parent: ['volume','volume_id'] },
  scene: { table: 'novel_scenes', title: 'title', parent: ['chapter','chapter_id'], branch: 'branch_id' },
  thread: { table: 'story_threads', title: 'title' },
  node: { table: 'story_thread_nodes', title: 'title', parent: ['thread','thread_id'], branch: 'branch_id' },
  knowledge: { table: 'knowledge_records', title: 'substr(claim,1,80)', branch: 'branch_id' },
  entity: { table: 'entities', title: 'label' },
  event: { table: 'events', title: 'title', branch: 'branch_id' },
  attachment: { table: 'attachments', title: 'filename' },
  branch: { table: 'branches', title: 'name' },
  experiment: { table: 'simulation_experiments', title: 'title', branch: 'branch_id' },
}

const key = (kind: Kind, value: unknown) => kind + ':' + String(value)
const blocked = (row: Entry) => Object.keys(row.counts).length > 0
function candidates(db: DatabaseSync, world: string, target?: Target) {
  scope(db, world, true)
  const pool = new Map<string, Entry>()
  const archivedBranches = new Set(db.prepare('SELECT id FROM branches WHERE world_id=? AND archived_at IS NOT NULL')
    .all(world).map(row => row.id))
  const queue: Entry[] = []
  function block(entry: Entry, reason: string) {
    if (!blocked(entry)) queue.push(entry)
    entry.counts[reason] = (entry.counts[reason] ?? 0) + 1
  }
  function dependency(source: Entry | undefined, dest: Entry | undefined, reason: string) {
    if (!dest) return
    if (!source) block(dest, reason)
    else source.keeps.push({ entry: dest, reason })
  }
  // Process parents before children. A surviving child retains its parent.
  // A surviving parent retains any child not separately selected for deletion.
  for (const kind of kinds) {
    const { table, title, parent, branch } = specs[kind]
    const version = kind === 'entity' ? 'NULL' : 'version'
    const bytes = kind === 'attachment' ? 'bytes' : kind === 'layer'
      ? "coalesce(length(image_base64)/4*3-(length(image_base64)-length(rtrim(image_base64,'='))),0)" : '0'
    const branchColumn = kind === 'layer' || kind === 'marker'
      ? '(SELECT m.branch_id FROM world_maps m WHERE m.world_id=' + table + '.world_id AND m.id=' + table + '.map_id)'
      : branch ?? 'NULL'
    const sql = `SELECT id, ${title} AS label, archived_at, ${version} AS version, ${bytes} AS bytes,
      ${parent?.[1] ?? 'NULL'} AS parent, ${branchColumn} AS branch FROM ${table} WHERE world_id=? ORDER BY id`
    for (const row of db.prepare(sql).iterate(world)) {
      const owner = parent && pool.get(key(parent[0], row.parent))
      const selected = target ? kind === target.kind && row.id === target.id : row.archived_at !== null
      if (selected && row.archived_at === null) fail(409, 'NOT_ARCHIVED', '请先将此项移入回收站')
      if (!selected && !owner) continue
      const entry: Entry = { kind, id: String(row.id), title: String(row.label), bytes: Number(row.bytes),
        archivedAt: row.archived_at as string | null, version: row.version as number | null, counts: {}, keeps: [] }
      pool.set(key(kind, row.id), entry)
      if (owner) {
        dependency(entry, owner, kind)
        if (!selected) dependency(owner, entry, 'parent')
      }
      if (kind === 'branch') block(entry, 'branchHistory')
      if (archivedBranches.has(row.branch)) block(entry, 'archivedBranch')
    }
  }
  if (target && !pool.has(key(target.kind,target.id))) fail(404, 'TRASH_NOT_FOUND', '当前世界观中找不到该项')

  // Read each reference list once. Rows outside the selection always survive.
  // Runtime values are bound parameters. All identifiers below are server constants.
  function links(to: Kind, table: string, column: string, from?: Kind, source = 'id', reason = table) {
    const sql = `SELECT ${column} AS dest, ${from ? source : 'NULL'} AS source FROM ${table}
      WHERE world_id=? AND ${column} IS NOT NULL`
    for (const row of db.prepare(sql).iterate(world)) {
      dependency(from && pool.get(key(from, row.source)), pool.get(key(to, row.dest)), reason)
    }
  }
  links('entity','facts','entity_id')
  links('entity','facts','ref_entity_id',undefined,'id','referenceFacts')
  links('entity','relations','source_id')
  links('entity','relations','target_id',undefined,'id','incomingRelations')
  links('entity','simulation_bindings','entity_id','experiment','experiment_id')
  links('entity','document_links','entity_id','document','document_id')
  links('entity','event_participants','entity_id','event','event_id')
  links('entity','events','location_id','event')
  links('entity','map_markers','entity_id','marker')
  links('entity','knowledge_records','holder_id','knowledge')
  links('entity','knowledge_records','subject_id','knowledge','id','subjects')
  links('entity','novel_scene_entities','entity_id','scene','scene_id')
  links('entity','story_threads','character_id','thread')
  links('event','calendar_eras','anchor_event_id')
  links('event','event_effect_batches','event_id')
  links('event','simulation_outputs','event_id')
  links('event','knowledge_records','source_event_id','knowledge')
  links('event','novel_scenes','event_id','scene')
  links('event','story_thread_nodes','event_id','node')
  links('knowledge','knowledge_records','received_from_id','knowledge')
  links('novel','story_threads','novel_id','thread')
  links('scene','story_thread_nodes','scene_id','node')
  for (const kind of ['document','event','entity','novel'] as const) links(kind,'attachments',kind + '_id','attachment')
  for (const row of db.prepare("SELECT experiment_id FROM simulation_runs WHERE world_id=? AND state='accepted'").iterate(world)) {
    const entry = pool.get(key('experiment', row.experiment_id))
    if (entry) block(entry, 'acceptedRuns')
  }
  if ([...pool.values()].some(item => item.kind === 'entity')) {
    for (const kind of ['document','scene'] as const) {
      const sql = 'SELECT id, body FROM ' + specs[kind].table + ' WHERE world_id=?'
      for (const row of db.prepare(sql).iterate(world)) {
        const refs = new Set(parseDynamicReferences(String(row.body)).map(marker => marker.entityId))
        for (const ref of refs) dependency(pool.get(key(kind,row.id)), pool.get(key('entity',ref)), kind + 'References')
      }
    }
  }
  // Propagate blockers to a fixed point, including chains of received knowledge.
  for (const current of queue) for (const { entry, reason } of current.keeps) block(entry, reason)
  if (target) {
    const entry = pool.get(key(target.kind,target.id))!
    if (blocked(entry)) throw new ProjectRequestError(409, 'TRASH_IN_USE',
      '此项或其子项仍有历史记录或其他引用，已保留', { counts: entry.counts })
  }
  return [...pool.values()]
}

function summarize(rows: Entry[]) {
  const counts = Object.fromEntries(kinds.map(kind => [kind, { total: 0, eligible: 0, blocked: 0, cascade: 0 }]))
  const purged: Record<string, number> = {}
  let attachmentBytes = 0, mapImageBytes = 0
  const items = []
  for (const row of rows) {
    const group = counts[row.kind]!
    const kept = blocked(row)
    if (row.archivedAt !== null) {
      group.total++
      if (kept) group.blocked++
      else group.eligible++
    } else if (kept) continue
    else group.cascade++
    if (!kept) {
      purged[row.kind] = (purged[row.kind] ?? 0) + 1
      if (row.kind === 'attachment') attachmentBytes += row.bytes
      if (row.kind === 'layer') mapImageBytes += row.bytes
    }
    items.push({ kind: row.kind, id: row.id, title: row.title, archivedAt: row.archivedAt,
      version: row.version, cascade: row.archivedAt === null, eligible: !kept, counts: row.counts })
  }
  return { counts, items, purged, attachmentBytes, mapImageBytes }
}

function remove(db: DatabaseSync, world: string, rows: Entry[]) {
  db.exec('PRAGMA defer_foreign_keys=ON')
  // Children and parents may both be selected. Remove dependants before owners.
  const actions = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  function run(sql: string, ...args: string[]) {
    if (!actions.has(sql)) actions.set(sql, db.prepare(sql))
    return actions.get(sql)!.run(...args)
  }
  for (const { kind, id, version, counts } of rows.reverse()) {
    if (Object.keys(counts).length || kind === 'branch') continue
    if (kind === 'experiment') {
      deleteExperiment(db, world, id, version!)
      continue
    }
    if (kind === 'event') {
      run(`DELETE FROM diagnostic_origins WHERE world_id=? AND kind='cause' AND record_id IN
        (SELECT id FROM event_causality WHERE world_id=? AND (cause_id=? OR effect_id=?))`, world, world, id, id)
      run('DELETE FROM event_causality WHERE world_id=? AND (cause_id=? OR effect_id=?)', world, id, id)
      run('DELETE FROM event_uncertainty WHERE world_id=? AND event_id=?', world, id)
    }
    if (kind === 'entity') run('DELETE FROM entity_components WHERE world_id=? AND entity_id=?', world, id)
    if (kind === 'scene') run('DELETE FROM novel_scene_entities WHERE world_id=? AND scene_id=?', world, id)
    const result = run('DELETE FROM ' + specs[kind].table + ' WHERE world_id=? AND id=?', world, id)
    if (result.changes !== 1) fail(409, 'PURGE_STALE', '清理范围已变化，请重新预览')
  }
  if (db.prepare('PRAGMA foreign_key_check').get()) fail(409, 'TRASH_IN_USE', '清理后仍有引用，已取消本次操作')
}

const target = z.strictObject({ kind: z.enum(kinds), id })
const single = target.extend({ token, confirm: z.literal('彻底删除') })
const all = z.strictObject({ token, confirm: z.literal('清空回收站') })
function trash(db: DatabaseSync, reply: FastifyReply, world: string, target?: Target, supplied?: string) {
  return transaction(db, () => {
    const rows = candidates(db, world, target)
    const { counts, items, purged, attachmentBytes, mapImageBytes } = summarize(rows)
    const current = receipt(reply, 'trash', [world, target?.kind, target?.id, fingerprint(db, world)])
    if (supplied === undefined) return { token: current, counts, items, attachmentBytes, mapImageBytes }
    checkReceipt(supplied, current)
    remove(db, world, rows)
    return { purged, skipped: items.filter(row => !row.eligible), attachmentBytes, mapImageBytes }
  })
}

export function registerTrash(api: FastifyInstance) {
  const path = '/projects/:projectId/trash'
  api.get(path, async (request, reply) => trash(dbOf(request), reply, baseParams.parse(request.params).projectId))
  api.post(path + '/preview', async (request, reply) =>
    trash(dbOf(request), reply, baseParams.parse(request.params).projectId, target.parse(request.body)))
  api.post(path + '/purge', async (request, reply) => {
    const input = single.parse(request.body)
    return trash(dbOf(request), reply, baseParams.parse(request.params).projectId, input, input.token)
  })
  api.post(path + '/empty', async (request, reply) =>
    trash(dbOf(request), reply, baseParams.parse(request.params).projectId, undefined, all.parse(request.body).token))
}
