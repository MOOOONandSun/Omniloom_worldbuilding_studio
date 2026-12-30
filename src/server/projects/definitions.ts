import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { parseDynamicReferences } from '../../shared/history.js'
import { definitionNameSchema, projectIdSchema } from '../../shared/projects.js'
import { ProjectRequestError } from './store.js'
import { fail, scope } from '../history/statements.js'
import { transaction } from '../storage/migrations.js'

const tables = { type: 'entity_types', component: 'components', field: 'field_definitions', relationType: 'relation_types' } as const
type Kind = keyof typeof tables
const params = z.object({ projectId: projectIdSchema, kind: z.enum(['type', 'component', 'field', 'relationType']), definitionId: projectIdSchema })
const name = definitionNameSchema.shape.name
const body = z.strictObject({
  name, expectedName: name.optional(), inverseLabel: name.nullable().optional(),
})
function dbOf(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw Error('存储连接尚未就绪')
  return db
}
function definition(db: DatabaseSync, worldId: string, kind: Kind, id: string) {
  const row = db.prepare('SELECT * FROM ' + tables[kind] + ' WHERE world_id = ? AND id = ?').get(worldId, id)
  if (!row) return fail(404, 'DEFINITION_NOT_FOUND', '找不到这个世界观的定义')
  return row
}
function count(db: DatabaseSync, sql: string, worldId: string, id: string) {
  return Number(db.prepare(sql).get(worldId, id)?.n ?? 0)
}
function dependencies(db: DatabaseSync, worldId: string, kind: Kind, id: string): Record<string, number> {
  if (kind === 'component') return {
    entities: count(db, 'SELECT count(*) AS n FROM entity_components WHERE world_id=? AND component_id=?', worldId, id),
    fields: count(db, 'SELECT count(*) AS n FROM field_definitions WHERE world_id=? AND component_id=?', worldId, id),
  }
  if (kind === 'type') return {
    entities: count(db, 'SELECT count(*) AS n FROM entities WHERE world_id=? AND type_id=?', worldId, id),
    fields: count(db, 'SELECT count(*) AS n FROM field_definitions WHERE world_id=? AND type_id=?', worldId, id),
  }
  if (kind === 'relationType') return {
    history: count(db, 'SELECT count(*) AS n FROM relations WHERE world_id=? AND type_id=?', worldId, id),
  }
  const markerLike = db.prepare('SELECT body FROM documents WHERE world_id=? AND instr(lower(body), ?) > 0')
  let references = 0
  for (const row of markerLike.iterate(worldId, id.toLowerCase())) {
    if (parseDynamicReferences(String(row.body)).some(marker => marker.fieldId === id.toLowerCase())) references++
  }
  const sceneLike = db.prepare('SELECT body FROM novel_scenes WHERE world_id=? AND instr(lower(body), ?) > 0')
  let scenes = 0
  for (const row of sceneLike.iterate(worldId, id.toLowerCase())) {
    if (parseDynamicReferences(String(row.body)).some(marker => marker.fieldId === id.toLowerCase())) scenes++
  }
  return { history: count(db, 'SELECT count(*) AS n FROM facts WHERE world_id=? AND field_id=?', worldId, id), documents: references, scenes,
    experiments: count(db, 'SELECT count(*) AS n FROM simulation_bindings WHERE world_id=? AND field_id=?', worldId, id) }
}

function update(db: DatabaseSync, worldId: string, kind: Kind, id: string, input: z.infer<typeof body>) {
  return transaction(db, () => {
    scope(db, worldId, true)
    const row = definition(db, worldId, kind, id)
    if (kind === 'field') {
      if (input.inverseLabel !== undefined) fail(422, 'DEFINITION_INVALID_LABEL', '字段没有反向名称')
      const previous = db.prepare('SELECT display_name FROM field_display_names WHERE world_id=? AND field_id=?').get(worldId, id)
      if (input.expectedName !== undefined && input.expectedName !== (previous?.display_name ?? row.key)) {
        fail(409, 'DEFINITION_CHANGED', '显示名称已变化，请重新读取')
      }
      const exists = db.prepare(`SELECT 1 FROM field_definitions f LEFT JOIN field_display_names n
        ON n.world_id=f.world_id AND n.field_id=f.id WHERE f.world_id=? AND f.id<>? AND
        f.type_id IS ? AND f.component_id IS ? AND (f.key=? OR n.display_name=?)`)
        .get(worldId, id, row.type_id!, row.component_id!, input.name, input.name)
      if (exists) fail(409, 'DUPLICATE_FIELD', '所属类型或组件已有同名字段')
      if (input.name === row.key) db.prepare('DELETE FROM field_display_names WHERE world_id=? AND field_id=?').run(worldId, id)
      else db.prepare(`INSERT INTO field_display_names (world_id,field_id,display_name) VALUES (?,?,?)
        ON CONFLICT(world_id,field_id) DO UPDATE SET display_name=excluded.display_name`).run(worldId, id, input.name)
      return { id, key: row.key, displayName: input.name }
    }
    if (input.expectedName !== undefined && input.expectedName !== row.name) fail(409, 'DEFINITION_CHANGED', '定义名称已变化，请重新读取')
    if (db.prepare('SELECT 1 FROM ' + tables[kind] + ' WHERE world_id=? AND name=? AND id<>?').get(worldId, input.name, id)) {
      fail(409, 'DUPLICATE_DEFINITION', '这个世界观已有同名定义')
    }
    if (kind === 'type' || kind === 'component') {
      if (input.inverseLabel !== undefined) fail(422, 'DEFINITION_INVALID_LABEL', '类别和组件没有反向名称')
      db.prepare('UPDATE ' + tables[kind] + ' SET name=? WHERE world_id=? AND id=?').run(input.name, worldId, id)
      return { id, name: input.name }
    }
    const inverse = input.inverseLabel === undefined ? row.inverse_label ?? null : input.inverseLabel
    if (row.is_symmetric === 1 && inverse !== null) fail(422, 'DEFINITION_INVALID_LABEL', '对称关系使用同一个名称')
    db.prepare('UPDATE relation_types SET name=?, inverse_label=? WHERE world_id=? AND id=?').run(input.name, inverse, worldId, id)
    return { id, name: input.name, inverseLabel: inverse, symmetric: row.is_symmetric === 1 }
  })
}

export function registerDefinitions(api: FastifyInstance) {
  const path = '/projects/:projectId/definitions/:kind/:definitionId'
  api.get(path + '/dependencies', async request => {
    const { projectId, kind, definitionId } = params.parse(request.params)
    const db = dbOf(request)
    scope(db, projectId)
    definition(db, projectId, kind, definitionId)
    const counts = dependencies(db, projectId, kind, definitionId)
    return { id: definitionId, counts, canDelete: Object.values(counts).every(value => value === 0) }
  })
  api.patch(path, async request => {
    const { projectId, kind, definitionId } = params.parse(request.params)
    const schema = kind === 'component' ? body.extend({ expectedName: name }) : body
    return update(dbOf(request), projectId, kind, definitionId, schema.parse(request.body))
  })
  api.delete(path, async request => {
    const { projectId, kind, definitionId } = params.parse(request.params)
    const db = dbOf(request)
    return transaction(db, () => {
      scope(db, projectId, true)
      definition(db, projectId, kind, definitionId)
      const counts = dependencies(db, projectId, kind, definitionId)
      if (Object.values(counts).some(value => value > 0)) {
        throw new ProjectRequestError(409, 'DEFINITION_IN_USE', '定义仍被资料、字段、历史或正文引用，不能删除', { counts })
      }
      db.prepare('DELETE FROM ' + tables[kind] + ' WHERE world_id=? AND id=?').run(projectId, definitionId)
      return { id: definitionId, deleted: true }
    })
  })
}
