import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  CalendarEra, CalendarLevel, CreateEntity, CreateEntry, CreateProject, DefineField, EntityDetail, EntitySummary,
  EntryResult, FactValue, FieldDefinition, NamedDefinition, Project, ProjectOverview, StaticFact, TemplatePreview,
  UpdateEntity, UpdateEntry, UpdateProject, WorldCalendar,
} from '../../shared/projects.js'
import { commitRevision, createProject, setEntityArchived } from '../storage/index.js'
import { transaction } from '../storage/migrations.js'

export class ProjectRequestError extends Error {
  constructor(readonly status: 404 | 409 | 422, readonly code: string, message: string,
    readonly details?: { counts: Record<string, number> }) {
    super(message)
  }
}

function invalid(message: string): never {
  throw new ProjectRequestError(422, 'INVALID_ASSOCIATION_OR_VALUE', message)
}

const projectColumns = 'id, name, summary, time_unit AS timeUnit, main_branch_id AS mainBranchId, archived_at AS archivedAt'
const entityColumns = 'id, label, type_id AS typeId, archived_at AS archivedAt'
const fieldColumns = `id, key, value_kind AS valueKind, cardinality, temporal_mode AS temporalMode,
  CASE WHEN type_id IS NULL THEN 'component' ELSE 'type' END AS ownerKind,
  coalesce(type_id, component_id) AS ownerId,
  (SELECT display_name FROM field_display_names n WHERE n.world_id=field_definitions.world_id AND n.field_id=field_definitions.id) AS displayName`

type EntityRow = Omit<EntitySummary, 'componentIds'>
type FieldRow = Omit<FieldDefinition, 'owner' | 'displayName'> & { ownerKind: 'type' | 'component'; ownerId: string; displayName: string | null }

function fieldFromRow({ ownerKind, ownerId, displayName, ...field }: FieldRow): FieldDefinition {
  return { ...field, ...(displayName ? { displayName } : {}), owner: { kind: ownerKind, id: ownerId } }
}

export function listProjects(db: DatabaseSync): Project[] {
  return db.prepare(`SELECT ${projectColumns} FROM worlds ORDER BY name, id`).all() as unknown as Project[]
}

function projectById(db: DatabaseSync, id: string): Project {
  const row = db.prepare(`SELECT ${projectColumns} FROM worlds WHERE id = ?`).get(id)
  if (!row) throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
  return row as unknown as Project
}

type DefinitionTable = 'entity_types' | 'components'

function namedDefinitions(db: DatabaseSync, worldId: string, table: DefinitionTable) {
  return db.prepare(`SELECT id, name FROM ${table} WHERE world_id = ? ORDER BY name, id`)
    .all(worldId) as unknown as NamedDefinition[]
}

type CalendarRow = {
  id: string
  name: string
  isDefault: number
  baseTickScale: number
  hasYearZero: number
  beforeEraPrefix: string
  leapRule: 'none'
  levelsJson: string
}

function listCalendars(db: DatabaseSync, worldId: string): WorldCalendar[] {
  const erasByCalendar = new Map<string, CalendarEra[]>()
  const eras = db.prepare(`
    SELECT id, calendar_id AS calendarId, name, anchor_tick AS anchorTick, epoch_tick AS epochTick,
      anchor_event_id AS anchorEventId
    FROM calendar_eras WHERE world_id = ? ORDER BY anchor_tick ASC, id ASC
  `).all(worldId) as unknown as CalendarEra[]
  for (const era of eras) {
    const list = erasByCalendar.get(era.calendarId)
    if (list) list.push(era)
    else erasByCalendar.set(era.calendarId, [era])
  }
  const rows = db.prepare(`
    SELECT id, name, is_default AS isDefault, base_tick_scale AS baseTickScale, has_year_zero AS hasYearZero,
      before_era_prefix AS beforeEraPrefix, leap_rule AS leapRule, levels_json AS levelsJson
    FROM calendars WHERE world_id = ? ORDER BY is_default DESC, name ASC, id ASC
  `).all(worldId) as unknown as CalendarRow[]
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    isDefault: row.isDefault === 1,
    baseTickScale: row.baseTickScale,
    hasYearZero: row.hasYearZero === 1,
    beforeEraPrefix: row.beforeEraPrefix,
    leapRule: row.leapRule,
    levels: JSON.parse(row.levelsJson) as CalendarLevel[],
    eras: erasByCalendar.get(row.id) ?? [],
  }))
}

export function overview(db: DatabaseSync, worldId: string): ProjectOverview {
  const project = projectById(db, worldId)
  const componentIdsByEntity = new Map<string, string[]>()
  for (const { entityId, componentId } of db.prepare(`
    SELECT entity_id AS entityId, component_id AS componentId FROM entity_components WHERE world_id = ?
    ORDER BY entity_id, component_id
  `).all(worldId) as unknown as { entityId: string; componentId: string }[]) {
    const ids = componentIdsByEntity.get(entityId)
    if (ids) ids.push(componentId)
    else componentIdsByEntity.set(entityId, [componentId])
  }
  const rows = db.prepare(`SELECT ${entityColumns} FROM entities WHERE world_id = ? ORDER BY label, id`)
    .all(worldId) as unknown as EntityRow[]
  const fields = db.prepare(`SELECT ${fieldColumns} FROM field_definitions WHERE world_id = ? ORDER BY key, id`)
    .all(worldId) as unknown as FieldRow[]

  return {
    project, types: namedDefinitions(db, worldId, 'entity_types'), components: namedDefinitions(db, worldId, 'components'),
    fields: fields.map(fieldFromRow), entities: rows.map(row => ({ ...row, componentIds: componentIdsByEntity.get(row.id) ?? [] })),
    calendars: listCalendars(db, worldId),
  }
}

export function createFromTemplate(db: DatabaseSync, input: CreateProject, template: TemplatePreview): Project {
  return transaction(db, () => {
    const { worldId } = createProject(db, input)
    const types = new Map(template.types.map(name => [name, addNamed(db, worldId, 'entity_types', name).id]))
    const components = new Map(template.components.map(name => [name, addNamed(db, worldId, 'components', name).id]))
    for (const { ownerKind, ownerName, ...field } of template.fields) {
      const id = (ownerKind === 'type' ? types : components).get(ownerName)
      if (!id) throw new Error('模板字段缺少所属定义')
      addField(db, worldId, { ...field, owner: { kind: ownerKind, id } })
    }
    return projectById(db, worldId)
  })
}

export function updateProject(db: DatabaseSync, worldId: string, input: UpdateProject): Project {
  return transaction(db, () => {
    requireEditableProject(db, worldId)
    db.prepare('UPDATE worlds SET name = coalesce(?, name), summary = coalesce(?, summary) WHERE id = ?')
      .run(input.name ?? null, input.summary ?? null, worldId)
    return projectById(db, worldId)
  })
}

export function archiveProject(db: DatabaseSync, worldId: string, archived: boolean): Project {
  return transaction(db, () => {
    const project = projectById(db, worldId)
    if (Boolean(project.archivedAt) !== archived) {
      db.prepare('UPDATE worlds SET archived_at = ? WHERE id = ?')
        .run(archived ? new Date().toISOString() : null, worldId)
    }
    return projectById(db, worldId)
  })
}

export function addNamed(db: DatabaseSync, worldId: string, table: DefinitionTable, name: string): NamedDefinition {
  requireEditableProject(db, worldId)
  const id = randomUUID()
  const write = db.prepare(`INSERT INTO ${table} (id, world_id, name) VALUES (?, ?, ?)
    ON CONFLICT (world_id, name) DO NOTHING`).run(id, worldId, name)
  if (!write.changes) throw new ProjectRequestError(409, 'DUPLICATE_DEFINITION', '该项目已有同名定义')
  return { id, name }
}

function requireDefinition(db: DatabaseSync, worldId: string, table: DefinitionTable, id: string) {
  if (!db.prepare(`SELECT 1 FROM ${table} WHERE world_id = ? AND id = ?`).get(worldId, id)) {
    invalid(table === 'entity_types' ? '实体类型必须属于当前项目' : '组件必须属于当前项目')
  }
}

export function addField(db: DatabaseSync, worldId: string, input: DefineField): FieldDefinition {
  requireEditableProject(db, worldId)
  const { owner, key, valueKind, cardinality, temporalMode } = input
  const isType = owner.kind === 'type'
  requireDefinition(db, worldId, isType ? 'entity_types' : 'components', owner.id)
  if (db.prepare(`SELECT 1 FROM field_definitions f JOIN field_display_names n ON n.world_id=f.world_id AND n.field_id=f.id
    WHERE f.world_id=? AND f.type_id IS ? AND f.component_id IS ? AND n.display_name=?`)
    .get(worldId, isType ? owner.id : null, isType ? null : owner.id, key)) {
    throw new ProjectRequestError(409, 'DUPLICATE_FIELD', '所属类型或组件已有同名字段')
  }
  const id = randomUUID()
  const written = db.prepare(`
    INSERT INTO field_definitions (id, world_id, type_id, component_id, key, value_kind, cardinality, temporal_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `).run(id, worldId, isType ? owner.id : null, isType ? null : owner.id, key, valueKind, cardinality, temporalMode)
  if (!written.changes) throw new ProjectRequestError(409, 'DUPLICATE_FIELD', '所属类型或组件已有同名字段')
  return { id, ...input }
}

function entityById(db: DatabaseSync, worldId: string, id: string): EntitySummary {
  const row = db.prepare(`SELECT ${entityColumns} FROM entities WHERE world_id = ? AND id = ?`).get(worldId, id)
  if (!row) throw new ProjectRequestError(404, 'ENTITY_NOT_FOUND', '找不到该项目的实体')
  const componentIds = db.prepare(`
    SELECT component_id FROM entity_components WHERE world_id = ? AND entity_id = ? ORDER BY component_id
  `).all(worldId, id).map(binding => binding.component_id as string)
  return { ...row as unknown as EntityRow, componentIds }
}

type StaticRow = Omit<StaticFact, 'value'> & {
  valueState: 'known' | 'unknown' | 'null'; valueKind: FactValue['kind']
  textValue: string; numberValue: number; boolValue: number; refId: string
}

function staticValue(row: StaticRow): FactValue {
  if (row.valueState !== 'known') return { kind: row.valueState }
  switch (row.valueKind) {
    case 'text': return { kind: 'text', value: row.textValue }
    case 'number': return { kind: 'number', value: row.numberValue }
    case 'boolean': return { kind: 'boolean', value: row.boolValue === 1 }
    case 'reference': return { kind: 'reference', value: row.refId }
    default: throw new Error('静态事实值类型无效')
  }
}

function readStaticFacts(db: DatabaseSync, project: Project, entityId: string): StaticFact[] {
  const rows = db.prepare(`
    SELECT f.id, f.field_id AS fieldId, f.source, f.created_rev AS createdRevision,
      f.value_state AS valueState, d.value_kind AS valueKind, f.text_value AS textValue,
      f.number_value AS numberValue, f.bool_value AS boolValue, f.ref_entity_id AS refId
    FROM facts f JOIN field_definitions d ON d.world_id = f.world_id AND d.id = f.field_id
    WHERE f.world_id = ? AND f.branch_id = ? AND f.entity_id = ? AND f.retired_rev IS NULL
      AND f.canon_status = 'canon' AND f.from_kind = 'unbounded' AND f.to_kind = 'unbounded'
      AND d.temporal_mode = 'static'
    ORDER BY f.field_id, f.created_rev, f.id
  `).all(project.id, project.mainBranchId, entityId) as unknown as StaticRow[]
  return rows.map(row => ({
    id: row.id, fieldId: row.fieldId, source: row.source, value: staticValue(row), createdRevision: row.createdRevision,
  }))
}

export function readEntity(db: DatabaseSync, worldId: string, id: string): EntityDetail {
  const project = projectById(db, worldId)
  return { ...entityById(db, worldId, id), staticFacts: readStaticFacts(db, project, id) }
}

type FieldEdit = NonNullable<CreateEntity['staticFields']>[number] & { expectedFactIds?: string[] }

function saveStaticFields(db: DatabaseSync, project: Project, entity: EntitySummary, edits: FieldEdit[]) {
  if (edits.length === 0) return
  if (new Set(edits.map(edit => edit.fieldId)).size !== edits.length) invalid('同一字段只能提交一次')
  const current = readStaticFacts(db, project, entity.id)
  const fieldQuery = db.prepare(`SELECT ${fieldColumns} FROM field_definitions WHERE world_id = ? AND id = ?`)
  const referenceQuery = db.prepare('SELECT 1 FROM entities WHERE world_id = ? AND id = ?')
  const retireFactIds: string[] = []
  const facts: NonNullable<Parameters<typeof commitRevision>[1]['facts']>[number][] = []
  for (const { fieldId, values, expectedFactIds, source } of edits) {
    const row = fieldQuery.get(project.id, fieldId) as unknown as FieldRow | undefined
    const applicable = row && (row.ownerKind === 'type' ? row.ownerId === entity.typeId : entity.componentIds.includes(row.ownerId))
    if (!row || !applicable || row.temporalMode !== 'static') {
      invalid(`字段「${row?.key ?? fieldId}」必须是主类型或已绑定组件的静态字段`)
    }
    if (row.cardinality === 'single' && values.length > 1) invalid(`字段「${row.key}」最多接收一个值`)
    for (const value of values) {
      if (value.kind !== row.valueKind && value.kind !== 'unknown' && value.kind !== 'null') {
        invalid(`字段「${row.key}」的值类型不匹配`)
      }
      if (value.kind === 'reference' && !referenceQuery.get(project.id, value.value)) {
        invalid(`字段「${row.key}」引用的实体必须属于当前项目`)
      }
    }
    const encodedValues = values.map(value => JSON.stringify(value)).sort()
    if (new Set(encodedValues).size !== values.length) invalid(`字段「${row.key}」不能重复提交相同值`)
    const previous = current.filter(fact => fact.fieldId === fieldId)
    if (expectedFactIds && JSON.stringify([...expectedFactIds].sort()) !== JSON.stringify(previous.map(fact => fact.id).sort())) {
      throw new ProjectRequestError(409, 'STATIC_FACTS_CHANGED', `字段「${row.key}」已变更，请重新载入后保存`)
    }
    if (JSON.stringify(encodedValues) === JSON.stringify(previous.map(fact => JSON.stringify(fact.value)).sort()) &&
      (!source || previous.every(fact => fact.source === source))) continue
    retireFactIds.push(...previous.map(fact => fact.id))
    for (const value of values) {
      facts.push({
        entityId: entity.id, fieldId, branchId: project.mainBranchId, value,
        from: { kind: 'unbounded' }, to: { kind: 'unbounded' }, canonStatus: 'canon', source: source ?? '手工录入',
      })
    }
  }
  if (facts.length || retireFactIds.length) {
    commitRevision(db, {
      worldId: project.id, reason: retireFactIds.length ? '更正实体静态字段' : '录入实体静态字段', facts, retireFactIds,
    })
  }
}

function updateBindings(db: DatabaseSync, worldId: string, entityId: string, attach: string[], detach: string[]) {
  const removal = new Set(detach)
  const remove = db.prepare('DELETE FROM entity_components WHERE world_id = ? AND entity_id = ? AND component_id = ?')
  const insert = db.prepare('INSERT INTO entity_components VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
  for (const id of removal) {
    requireDefinition(db, worldId, 'components', id)
    remove.run(worldId, entityId, id)
  }
  for (const id of new Set(attach)) {
    if (removal.has(id)) invalid('同一组件不能同时绑定和解绑')
    requireDefinition(db, worldId, 'components', id)
    insert.run(worldId, entityId, id)
  }
}

export function addEntity(db: DatabaseSync, worldId: string, input: CreateEntity): EntityDetail {
  return transaction(db, () => {
    const project = requireEditableProject(db, worldId)
    requireDefinition(db, worldId, 'entity_types', input.typeId)
    const id = randomUUID()
    db.prepare('INSERT INTO entities (id, world_id, type_id, label) VALUES (?, ?, ?, ?)')
      .run(id, worldId, input.typeId, input.label)
    updateBindings(db, worldId, id, input.componentIds ?? [], [])
    saveStaticFields(db, project, entityById(db, worldId, id), input.staticFields ?? [])
    return readEntity(db, worldId, id)
  })
}

export function updateEntity(db: DatabaseSync, worldId: string, id: string, input: UpdateEntity): EntityDetail {
  return transaction(db, () => {
    const project = requireEditableProject(db, worldId)
    entityById(db, worldId, id)
    if (input.typeId !== undefined) requireDefinition(db, worldId, 'entity_types', input.typeId)
    db.prepare('UPDATE entities SET label = coalesce(?, label), type_id = coalesce(?, type_id) WHERE world_id = ? AND id = ?')
      .run(input.label ?? null, input.typeId ?? null, worldId, id)
    updateBindings(db, worldId, id, input.attachComponentIds ?? [], input.detachComponentIds ?? [])
    saveStaticFields(db, project, entityById(db, worldId, id), input.staticFields ?? [])
    return readEntity(db, worldId, id)
  })
}

export function archiveEntity(db: DatabaseSync, worldId: string, id: string, archived: boolean): EntityDetail {
  return transaction(db, () => {
    requireEditableProject(db, worldId)
    const entity = entityById(db, worldId, id)
    if (Boolean(entity.archivedAt) !== archived) setEntityArchived(db, worldId, id, archived)
    return readEntity(db, worldId, id)
  })
}

function requireEditableProject(db: DatabaseSync, worldId: string): Project {
  const project = projectById(db, worldId)
  if (project.archivedAt !== null) {
    throw new ProjectRequestError(409, 'PROJECT_ARCHIVED', '世界观已删除，请先恢复后再修改')
  }
  return project
}

function entryAttributeEdits(
  db: DatabaseSync, worldId: string, typeId: string, attributes: NonNullable<CreateEntry['attributes']>,
  entityId?: string,
): NonNullable<UpdateEntity['staticFields']> {
  if (new Set(attributes.map(attribute => attribute.key)).size !== attributes.length) {
    invalid('同一属性名称只能提交一次')
  }
  const definition = db.prepare(`
    SELECT f.id, f.value_kind, f.cardinality, f.temporal_mode FROM field_definitions f
    LEFT JOIN field_display_names n ON n.world_id=f.world_id AND n.field_id=f.id
    WHERE f.world_id = ? AND f.type_id = ? AND (f.key = ? OR n.display_name = ?)
  `)
  const existingFact = db.prepare(`
    SELECT 1 FROM facts WHERE world_id = ? AND entity_id = ? AND field_id = ? AND retired_rev IS NULL LIMIT 1
  `)
  return attributes.map(({ key, value }) => {
    const existing = definition.get(worldId, typeId, key, key)
    if (existing && (existing.value_kind !== 'text' || existing.cardinality !== 'single' || existing.temporal_mode !== 'static')) {
      throw new ProjectRequestError(409, 'ATTRIBUTE_DEFINITION_CONFLICT', `属性「${key}」已有不兼容的字段定义`)
    }
    const fieldId = existing ? existing.id as string : addField(db, worldId, {
      owner: { kind: 'type', id: typeId }, key, valueKind: 'text', cardinality: 'single', temporalMode: 'static',
    }).id
    if (entityId !== undefined && existingFact.get(worldId, entityId, fieldId)) {
      throw new ProjectRequestError(409, 'STATIC_FACTS_CHANGED', `属性「${key}」已有事实，请载入已保存的值后按字段更正`)
    }
    return { fieldId, expectedFactIds: [], values: [{ kind: 'text', value }] }
  })
}

export function addEntry(db: DatabaseSync, worldId: string, input: CreateEntry): EntryResult {
  return transaction(db, () => {
    requireEditableProject(db, worldId)
    const { typeName, attributes = [], staticFields = [], ...entity } = input
    const existing = db.prepare('SELECT id FROM entity_types WHERE world_id = ? AND name = ?').get(worldId, typeName)
    const typeId = existing ? existing.id as string : addNamed(db, worldId, 'entity_types', typeName).id
    const attributeEdits = entryAttributeEdits(db, worldId, typeId, attributes)
    const detail = addEntity(db, worldId, { ...entity, typeId, staticFields: [...staticFields, ...attributeEdits] })
    return { detail, overview: overview(db, worldId) }
  })
}

export function updateEntry(db: DatabaseSync, worldId: string, id: string, input: UpdateEntry): EntryResult {
  return transaction(db, () => {
    requireEditableProject(db, worldId)
    const target = entityById(db, worldId, id)
    if (target.archivedAt !== null) {
      throw new ProjectRequestError(409, 'ENTITY_ARCHIVED', '该资料已删除，请先恢复后再修改')
    }
    const { attributes = [], staticFields = [], ...entity } = input
    const typeId = entity.typeId ?? target.typeId
    if (entity.typeId !== undefined) requireDefinition(db, worldId, 'entity_types', entity.typeId)
    const attributeEdits = entryAttributeEdits(db, worldId, typeId, attributes, id)
    const detail = updateEntity(db, worldId, id, { ...entity, staticFields: [...staticFields, ...attributeEdits] })
    return { detail, overview: overview(db, worldId) }
  })
}
