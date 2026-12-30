import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  createCalendarSchema, createEraSchema, updateCalendarSchema, updateEraSchema, validateCalendarLevels,
} from '../../shared/calendar.js'
import type {
  CalendarImpact, CreateCalendar, CreateEra, UpdateCalendar, UpdateEra,
} from '../../shared/calendar.js'
import { projectIdSchema, projectWriteHeader } from '../../shared/projects.js'
import type { CalendarEra, CalendarLevel, FactValue, WorldCalendar } from '../../shared/projects.js'
import {
  canSplit, canonStatusSchema, factWriteSchema, parseTick, precisionSchema, relationPatchSchema,
  relationTypeSchema, relationWriteSchema, sequenceSchema, tickSchema,
} from '../../shared/time.js'
import type {
  Boundary, FactWrite, RelationPatch, RelationType, RelationTypeWrite, RelationWrite,
} from '../../shared/time.js'
import { requireBranch } from '../history/statements.js'
import { ProjectRequestError } from '../projects/store.js'
import { commitRevision } from '../storage/index.js'
import { transaction } from '../storage/migrations.js'
import {
  queryEntityState, readEditableFact, readEditableRelation, readTimeHistory, readWorldCalendars,
} from './index.js'

const projectParams = z.object({ projectId: projectIdSchema })
const entityParams = projectParams.extend({ entityId: projectIdSchema })
const relationParams = entityParams.extend({ relationId: projectIdSchema })
const calendarParams = projectParams.extend({ calendarId: projectIdSchema })
const eraParams = calendarParams.extend({ eraId: projectIdSchema })
const integerText = z.string().transform(parseTick)
const stateQuery = z.strictObject({
  tick: integerText.pipe(tickSchema),
  precision: integerText.pipe(precisionSchema).optional(),
  revision: integerText.pipe(sequenceSchema).optional(),
  statuses: z.string().transform(value => value === '' ? [] : value.split(','))
    .pipe(z.array(canonStatusSchema).max(4)).optional(),
})

function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

function projectScope(db: DatabaseSync, worldId: string) {
  const row = db.prepare(`SELECT main_branch_id, archived_at,
    (SELECT max(seq) FROM revisions WHERE world_id = worlds.id) AS latest
    FROM worlds WHERE id = ?`).get(worldId)
  if (!row) throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
  return { worldId, branchId: row.main_branch_id as string, latest: row.latest as number | null, archived: row.archived_at !== null }
}

function entityScope(db: DatabaseSync, worldId: string, entityId: string, selectedBranch?: string) {
  const project = projectScope(db, worldId)
  if (selectedBranch) requireBranch(db, worldId, selectedBranch, true)
  const entity = db.prepare('SELECT type_id, archived_at FROM entities WHERE world_id = ? AND id = ?').get(worldId, entityId)
  if (!entity) throw new ProjectRequestError(404, 'ENTITY_NOT_FOUND', '该项目中找不到指定实体')
  return {
    ...project, branchId: selectedBranch ?? project.branchId, entityId, typeId: entity.type_id as string, archived: project.archived || entity.archived_at !== null,
  }
}

function validateWritable(scope: ReturnType<typeof entityScope>, expected: number | null) {
  if (scope.archived) throw new ProjectRequestError(409, 'TIME_ARCHIVED', '已删除的世界观或资料只能查看时间记录')
  if (expected !== scope.latest) {
    throw new ProjectRequestError(409, 'TIME_REVISION_CHANGED', '项目修订已变化，请刷新后核对影响再提交')
  }
}

function validateInterval(from: Boundary, to: Boundary) {
  if (from.kind === 'known' && to.kind === 'known' && from.tick >= to.tick) {
    throw new ProjectRequestError(422, 'INVALID_INTERVAL', '已知起点必须小于终点，终点不计入有效期')
  }
}

function requireEntity(db: DatabaseSync, worldId: string, id: string) {
  if (!db.prepare('SELECT 1 FROM entities WHERE world_id = ? AND id = ?').get(worldId, id)) {
    throw new ProjectRequestError(422, 'TIME_INVALID_REFERENCE', '引用或关系目标必须是当前项目的实体')
  }
}

function requireField(db: DatabaseSync, worldId: string, entityId: string, fieldId: string, value: FactValue) {
  const field = db.prepare(`SELECT f.value_kind FROM field_definitions AS f
    JOIN entities AS e ON e.world_id = f.world_id
    WHERE f.world_id = ? AND e.id = ? AND f.id = ? AND f.temporal_mode = 'dynamic'
    AND (f.type_id = e.type_id OR EXISTS (
      SELECT 1 FROM entity_components AS c
      WHERE c.world_id = e.world_id AND c.entity_id = e.id AND c.component_id = f.component_id
    ))`).get(worldId, entityId, fieldId)
  if (!field || (value.kind !== 'unknown' && value.kind !== 'null' && value.kind !== field.value_kind)) {
    throw new ProjectRequestError(422, 'TIME_INVALID_FIELD', '动态字段不适用于此实体，或事实值类型不匹配')
  }
  if (value.kind === 'reference') requireEntity(db, worldId, value.value)
}

function resolveQuickDynamicField(
  db: DatabaseSync, worldId: string, entityId: string, typeId: string, fieldKey: string, value: FactValue,
) {
  const existing = db.prepare(`SELECT f.id, f.value_kind, f.temporal_mode
    FROM field_definitions AS f
    JOIN entities AS e ON e.world_id = f.world_id
    LEFT JOIN field_display_names n ON n.world_id=f.world_id AND n.field_id=f.id
    WHERE f.world_id = ? AND e.id = ? AND (f.key = ? OR n.display_name = ?)
      AND (f.type_id = e.type_id OR EXISTS (
        SELECT 1 FROM entity_components AS c
        WHERE c.world_id = e.world_id AND c.entity_id = e.id AND c.component_id = f.component_id
      ))
    ORDER BY CASE WHEN f.type_id = e.type_id THEN 0 ELSE 1 END, f.id
    LIMIT 1`).get(worldId, entityId, fieldKey, fieldKey) as
    | { id: string; value_kind: string; temporal_mode: string }
    | undefined
  if (existing) {
    const compatible = existing.temporal_mode === 'dynamic' &&
      (value.kind === 'unknown' || value.kind === 'null' || value.kind === existing.value_kind)
    if (!compatible) {
      throw new ProjectRequestError(
        409, 'TIME_DYNAMIC_FIELD_CONFLICT', '该类别已有同名静态或其他类型属性，请换个名称或在专业模式调整',
      )
    }
    return { fieldId: existing.id, createdField: false }
  }
  const fieldId = randomUUID()
  const valueKind = value.kind === 'unknown' || value.kind === 'null' ? 'text' : value.kind
  db.prepare(`INSERT INTO field_definitions
    (id, world_id, type_id, component_id, key, value_kind, cardinality, temporal_mode)
    VALUES (?, ?, ?, NULL, ?, ?, 'single', 'dynamic')`)
    .run(fieldId, worldId, typeId, fieldKey, valueKind)
  return { fieldId, createdField: true }
}

export function writeFact(db: DatabaseSync, worldId: string, entityId: string, input: FactWrite, branchId?: string) {
  return transaction(db, () => {
    const scope = entityScope(db, worldId, entityId, branchId)
    validateWritable(scope, input.expectedRevision)
    function currentFact(factId: string) {
      const previous = readEditableFact(db, worldId, scope.branchId, entityId, factId)
      if (!previous) throw new ProjectRequestError(404, 'TIME_FACT_NOT_FOUND', '找不到此实体的当前动态事实')
      return previous
    }
    if (input.operation === 'retire') {
      return commitRevision(db, { worldId, reason: '移除动态事实', retireFactIds: [currentFact(input.factId).id] })
    }
    const base = { entityId, branchId: scope.branchId, source: input.source, canonStatus: input.canonStatus, value: input.value }
    if (input.operation === 'add') {
      requireField(db, worldId, entityId, input.fieldId, input.value)
      validateInterval(input.from, input.to)
      return commitRevision(db, { worldId, reason: '新增动态事实', facts: [
        { ...base, fieldId: input.fieldId, from: input.from, to: input.to },
      ] })
    }
    if (input.operation === 'quickAdd') {
      validateInterval(input.from, input.to)
      if (input.value.kind === 'reference') requireEntity(db, worldId, input.value.value)
      const { fieldId, createdField } = resolveQuickDynamicField(
        db, worldId, entityId, scope.typeId, input.fieldKey, input.value,
      )
      const committed = commitRevision(db, { worldId, reason: '新增动态事实', facts: [
        { ...base, fieldId, from: input.from, to: input.to },
      ] })
      return { ...committed, fieldId, createdField }
    }

    const previous = currentFact(input.factId)
    requireField(db, worldId, entityId, previous.fieldId, input.value)
    const replacement = { ...base, fieldId: previous.fieldId, from: previous.from, to: previous.to }
    const revision = { worldId, retireFactIds: [previous.id] }
    if (input.operation === 'correct') {
      const from = input.from ?? previous.from
      const to = input.to ?? previous.to
      validateInterval(from, to)
      return commitRevision(db, { ...revision, reason: '更正动态事实', facts: [{ ...replacement, from, to }] })
    }
    if (!canSplit(previous.from, previous.to, input.tick) || input.canonStatus !== previous.canonStatus) {
      throw new ProjectRequestError(422, 'TIME_INVALID_SPLIT', '变化刻度须位于确定有效期内部，并沿用原设定状态')
    }
    const split = {
      kind: 'known', tick: input.tick, ...(input.precision === undefined ? {} : { precision: input.precision }),
    } as const
    return commitRevision(db, {
      ...revision, reason: '记录世界变化', facts: [
        { ...replacement, source: previous.source, value: previous.value, to: split },
        { ...replacement, from: split },
      ],
    })
  })
}

export function writeRelation(db: DatabaseSync, worldId: string, entityId: string, input: RelationWrite, branchId?: string) {
  return transaction(db, () => {
    const scope = entityScope(db, worldId, entityId, branchId)
    validateWritable(scope, input.expectedRevision)
    validateInterval(input.from, input.to)
    requireEntity(db, worldId, input.targetId)
    if (!db.prepare('SELECT 1 FROM relation_types WHERE world_id = ? AND id = ?').get(worldId, input.typeId)) {
      throw new ProjectRequestError(422, 'TIME_INVALID_RELATION_TYPE', '关系类型须属于当前项目')
    }
    try {
      return commitRevision(db, { worldId, reason: '新增关系', relations: [{
        ...input, branchId: scope.branchId, sourceId: entityId,
      }] })
    } catch (error) {
      if (error instanceof Error && error.message.includes('relations_unique_current')) {
        throw new ProjectRequestError(409, 'TIME_DUPLICATE_RELATION', '相同端点、状态及有效期的关系已存在')
      }
      throw error
    }
  })
}

export function patchRelation(db: DatabaseSync, worldId: string, entityId: string, relationId: string, input: RelationPatch, branchId?: string) {
  return transaction(db, () => {
    const scope = entityScope(db, worldId, entityId, branchId)
    validateWritable(scope, input.expectedRevision)
    const previous = readEditableRelation(db, worldId, scope.branchId, entityId, relationId)
    if (!previous) throw new ProjectRequestError(404, 'TIME_RELATION_NOT_FOUND', '找不到此实体的当前关系')
    if (input.operation === 'retire') {
      return commitRevision(db, { worldId, reason: '移除关系', retireRelationIds: [previous.id] })
    }
    validateInterval(input.from, input.to)
    requireEntity(db, worldId, input.otherEntityId)
    const targetType = db.prepare('SELECT is_symmetric FROM relation_types WHERE world_id = ? AND id = ?')
      .get(worldId, input.typeId) as { is_symmetric: 0 | 1 } | undefined
    if (!targetType) {
      throw new ProjectRequestError(422, 'TIME_INVALID_RELATION_TYPE', '关系类型须属于当前项目')
    }
    let sourceId: string
    let targetId: string
    if (targetType.is_symmetric === 1) {
      [sourceId, targetId] = entityId <= input.otherEntityId
        ? [entityId, input.otherEntityId]
        : [input.otherEntityId, entityId]
    } else if (previous.direction === 'symmetric' || entityId === previous.sourceId) {
      sourceId = entityId
      targetId = input.otherEntityId
    } else {
      sourceId = input.otherEntityId
      targetId = entityId
    }
    try {
      return commitRevision(db, {
        worldId,
        reason: '更正关系',
        retireRelationIds: [previous.id],
        relations: [{
          typeId: input.typeId,
          sourceId,
          targetId,
          branchId: scope.branchId,
          from: input.from,
          to: input.to,
          canonStatus: input.canonStatus,
          source: input.source,
        }],
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('relations_unique_current')) {
        throw new ProjectRequestError(409, 'TIME_DUPLICATE_RELATION', '相同端点、状态及有效期的关系已存在')
      }
      throw error
    }
  })
}

function writeRelationType(db: DatabaseSync, worldId: string, input: RelationTypeWrite): RelationType {
  return transaction(db, () => {
    if (projectScope(db, worldId).archived) {
      throw new ProjectRequestError(409, 'TIME_ARCHIVED', '已删除的世界观只能查看关系类型')
    }
    if (db.prepare('SELECT 1 FROM relation_types WHERE world_id = ? AND name = ?').get(worldId, input.name)) {
      throw new ProjectRequestError(409, 'TIME_DUPLICATE_TYPE', '同名关系类型已存在')
    }
    const id = randomUUID()
    db.prepare('INSERT INTO relation_types (id, world_id, name, inverse_label, is_symmetric) VALUES (?, ?, ?, ?, ?)')
      .run(id, worldId, input.name, input.inverseLabel, Number(input.symmetric))
    return { id, ...input }
  })
}

function requireWriteHeader(request: FastifyRequest, reply: FastifyReply): boolean {
  if (request.headers[projectWriteHeader] !== '1') {
    reply.code(403).send({ code: 'WRITE_HEADER_REQUIRED', message: '写入请求缺少工作台请求头' })
    return false
  }
  return true
}

function requireActiveProject(db: DatabaseSync, worldId: string) {
  const scope = projectScope(db, worldId)
  if (scope.archived) {
    throw new ProjectRequestError(409, 'TIME_ARCHIVED', '已删除的世界观只能查看时间与历法配置')
  }
  return scope
}

function requireCalendar(db: DatabaseSync, worldId: string, calendarId: string): WorldCalendar {
  const found = readWorldCalendars(db, worldId).find(calendar => calendar.id === calendarId)
  if (!found) throw new ProjectRequestError(404, 'CALENDAR_NOT_FOUND', '该世界观中找不到指定历法')
  return found
}

function requireWorldEvent(db: DatabaseSync, worldId: string, eventId: string) {
  if (!db.prepare('SELECT 1 FROM events WHERE world_id = ? AND id = ?').get(worldId, eventId)) {
    throw new ProjectRequestError(422, 'CALENDAR_INVALID_EVENT', '纪元关联事件必须属于当前世界观')
  }
  if (db.prepare('SELECT 1 FROM event_uncertainty WHERE world_id = ? AND event_id = ?').get(worldId, eventId)) {
    throw new ProjectRequestError(422, 'CALENDAR_INVALID_EVENT', '纪元关联事件必须有确定起点，不能选模糊或待定事件')
  }
}

function assertValidLevels(levels: readonly CalendarLevel[], baseTickScale: number): CalendarLevel[] {
  try {
    return validateCalendarLevels(levels, baseTickScale)
  } catch (error) {
    throw new ProjectRequestError(
      422, 'INVALID_CALENDAR_LEVELS', error instanceof Error ? error.message : '时间层级定义无效',
    )
  }
}

function sameLengths(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === undefined && b === undefined) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

function isStructuralCalendarChange(
  current: WorldCalendar,
  next: { levels: readonly CalendarLevel[]; baseTickScale: number; hasYearZero: boolean },
): boolean {
  if (current.baseTickScale !== next.baseTickScale || current.hasYearZero !== next.hasYearZero) return true
  if (current.levels.length !== next.levels.length) return true
  return current.levels.some((level, index) => {
    const target = next.levels[index]!
    return level.base !== target.base || !sameLengths(level.lengths, target.lengths)
  })
}

function readCalendarImpact(db: DatabaseSync, worldId: string, calendarId: string): CalendarImpact {
  projectScope(db, worldId)
  requireCalendar(db, worldId, calendarId)
  const factRow = db.prepare(`
    SELECT count(*) AS count FROM facts WHERE world_id = ? AND (from_kind = 'known' OR to_kind = 'known')
  `).get(worldId) as { count: number }
  const relationRow = db.prepare(`
    SELECT count(*) AS count FROM relations WHERE world_id = ? AND (from_kind = 'known' OR to_kind = 'known')
  `).get(worldId) as { count: number }
  const eventRow = db.prepare(`
    SELECT count(*) AS count FROM events WHERE world_id = ?
  `).get(worldId) as { count: number }
  const factCount = factRow.count
  const relationCount = relationRow.count
  const eventCount = eventRow.count
  return { calendarId, factCount, relationCount, eventCount, totalCount: factCount + relationCount + eventCount }
}

function createCalendar(db: DatabaseSync, worldId: string, input: CreateCalendar): WorldCalendar {
  return transaction(db, () => {
    requireActiveProject(db, worldId)
    const levels = assertValidLevels(input.levels, input.baseTickScale)
    if (db.prepare('SELECT 1 FROM calendars WHERE world_id = ? AND name = ?').get(worldId, input.name)) {
      throw new ProjectRequestError(409, 'CALENDAR_DUPLICATE_NAME', '同名历法已存在')
    }
    const eraName = input.initialEra?.name ?? '纪元'
    const anchorTick = input.initialEra?.anchorTick ?? 0
    const epochTick = input.initialEra?.epochTick ?? anchorTick
    const anchorEventId = input.initialEra?.anchorEventId ?? null
    if (epochTick > anchorTick) {
      throw new ProjectRequestError(422, 'INVALID_ERA_ANCHOR', '纪元零点刻度不能大于启用锚点刻度')
    }
    if (anchorEventId !== null) requireWorldEvent(db, worldId, anchorEventId)

    const calendarId = randomUUID()
    const eraId = randomUUID()
    if (input.isDefault) {
      db.prepare('UPDATE calendars SET is_default = 0 WHERE world_id = ? AND is_default = 1').run(worldId)
    }
    db.prepare(`
      INSERT INTO calendars (id, world_id, name, is_default, base_tick_scale, has_year_zero, before_era_prefix, leap_rule, levels_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'none', ?)
    `).run(
      calendarId, worldId, input.name, Number(input.isDefault), input.baseTickScale,
      Number(input.hasYearZero), input.beforeEraPrefix, JSON.stringify(levels),
    )
    db.prepare(`
      INSERT INTO calendar_eras (id, world_id, calendar_id, name, anchor_tick, epoch_tick, anchor_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(eraId, worldId, calendarId, eraName, anchorTick, epochTick, anchorEventId)
    if (input.isDefault) {
      db.prepare('UPDATE worlds SET time_unit = ? WHERE id = ?').run(levels[0]!.name, worldId)
    }
    return requireCalendar(db, worldId, calendarId)
  })
}

function updateCalendar(
  db: DatabaseSync, worldId: string, calendarId: string, input: UpdateCalendar,
): { confirmRequired: true; impact: CalendarImpact } | { confirmRequired: false; calendar: WorldCalendar } {
  return transaction(db, () => {
    requireActiveProject(db, worldId)
    const current = requireCalendar(db, worldId, calendarId)
    if (input.isDefault === false && current.isDefault) {
      throw new ProjectRequestError(409, 'CALENDAR_DEFAULT_PROTECTED', '请先将其他历法设为默认历法')
    }
    const nextName = input.name ?? current.name
    if (nextName !== current.name &&
      db.prepare('SELECT 1 FROM calendars WHERE world_id = ? AND name = ? AND id <> ?').get(worldId, nextName, calendarId)) {
      throw new ProjectRequestError(409, 'CALENDAR_DUPLICATE_NAME', '同名历法已存在')
    }
    const nextBaseTickScale = input.baseTickScale ?? current.baseTickScale
    const nextHasYearZero = input.hasYearZero ?? current.hasYearZero
    const nextBeforeEraPrefix = input.beforeEraPrefix ?? current.beforeEraPrefix
    const nextIsDefault = input.isDefault ?? current.isDefault
    const nextLevels = assertValidLevels(input.levels ?? current.levels, nextBaseTickScale)

    if (isStructuralCalendarChange(current, {
      levels: nextLevels, baseTickScale: nextBaseTickScale, hasYearZero: nextHasYearZero,
    })) {
      const impact = readCalendarImpact(db, worldId, calendarId)
      if (impact.totalCount > 0 && input.confirmRecalculate !== true) {
        return { confirmRequired: true, impact }
      }
    }

    if (nextIsDefault && !current.isDefault) {
      db.prepare('UPDATE calendars SET is_default = 0 WHERE world_id = ? AND is_default = 1').run(worldId)
    }
    db.prepare(`
      UPDATE calendars
      SET name = ?, is_default = ?, base_tick_scale = ?, has_year_zero = ?, before_era_prefix = ?, levels_json = ?
      WHERE world_id = ? AND id = ?
    `).run(
      nextName, Number(nextIsDefault), nextBaseTickScale, Number(nextHasYearZero),
      nextBeforeEraPrefix, JSON.stringify(nextLevels), worldId, calendarId,
    )
    if (nextIsDefault) {
      db.prepare('UPDATE worlds SET time_unit = ? WHERE id = ?').run(nextLevels[0]!.name, worldId)
    }
    return { confirmRequired: false, calendar: requireCalendar(db, worldId, calendarId) }
  })
}

function deleteCalendar(db: DatabaseSync, worldId: string, calendarId: string) {
  return transaction(db, () => {
    requireActiveProject(db, worldId)
    const current = requireCalendar(db, worldId, calendarId)
    if (current.isDefault) {
      throw new ProjectRequestError(409, 'CALENDAR_DEFAULT_PROTECTED', '不能删除默认历法，请先将其他历法设为默认')
    }
    db.prepare('DELETE FROM calendars WHERE world_id = ? AND id = ?').run(worldId, calendarId)
    return { deleted: true, id: calendarId }
  })
}

function createEra(db: DatabaseSync, worldId: string, calendarId: string, input: CreateEra): CalendarEra {
  return transaction(db, () => {
    requireActiveProject(db, worldId)
    requireCalendar(db, worldId, calendarId)
    const epochTick = input.epochTick ?? input.anchorTick
    if (epochTick > input.anchorTick) {
      throw new ProjectRequestError(422, 'INVALID_ERA_ANCHOR', '纪元零点刻度不能大于启用锚点刻度')
    }
    if (input.anchorEventId !== null) requireWorldEvent(db, worldId, input.anchorEventId)
    if (db.prepare('SELECT 1 FROM calendar_eras WHERE world_id = ? AND calendar_id = ? AND name = ?')
      .get(worldId, calendarId, input.name)) {
      throw new ProjectRequestError(409, 'CALENDAR_ERA_DUPLICATE_NAME', '同一历法下已存在同名纪元')
    }
    if (db.prepare('SELECT 1 FROM calendar_eras WHERE world_id = ? AND calendar_id = ? AND anchor_tick = ?')
      .get(worldId, calendarId, input.anchorTick)) {
      throw new ProjectRequestError(409, 'CALENDAR_ERA_DUPLICATE_ANCHOR', '同一历法下该启用锚点已存在其他纪元')
    }
    const id = randomUUID()
    db.prepare(`
      INSERT INTO calendar_eras (id, world_id, calendar_id, name, anchor_tick, epoch_tick, anchor_event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, worldId, calendarId, input.name, input.anchorTick, epochTick, input.anchorEventId)
    return {
      id, calendarId, name: input.name, anchorTick: input.anchorTick, epochTick, anchorEventId: input.anchorEventId,
    }
  })
}

function updateEra(
  db: DatabaseSync, worldId: string, calendarId: string, eraId: string, input: UpdateEra,
): CalendarEra {
  return transaction(db, () => {
    requireActiveProject(db, worldId)
    const calendar = requireCalendar(db, worldId, calendarId)
    const current = calendar.eras.find(era => era.id === eraId)
    if (!current) throw new ProjectRequestError(404, 'CALENDAR_ERA_NOT_FOUND', '该历法中找不到指定纪元')

    const nextName = input.name ?? current.name
    const nextAnchorTick = input.anchorTick ?? current.anchorTick
    const nextEpochTick = input.epochTick ?? current.epochTick
    const nextAnchorEventId = input.anchorEventId === undefined ? current.anchorEventId : input.anchorEventId
    if (nextEpochTick > nextAnchorTick) {
      throw new ProjectRequestError(422, 'INVALID_ERA_ANCHOR', '纪元零点刻度不能大于启用锚点刻度')
    }
    if (nextAnchorEventId !== null) requireWorldEvent(db, worldId, nextAnchorEventId)
    if (nextName !== current.name &&
      db.prepare('SELECT 1 FROM calendar_eras WHERE world_id = ? AND calendar_id = ? AND name = ? AND id <> ?')
        .get(worldId, calendarId, nextName, eraId)) {
      throw new ProjectRequestError(409, 'CALENDAR_ERA_DUPLICATE_NAME', '同一历法下已存在同名纪元')
    }
    if (nextAnchorTick !== current.anchorTick &&
      db.prepare('SELECT 1 FROM calendar_eras WHERE world_id = ? AND calendar_id = ? AND anchor_tick = ? AND id <> ?')
        .get(worldId, calendarId, nextAnchorTick, eraId)) {
      throw new ProjectRequestError(409, 'CALENDAR_ERA_DUPLICATE_ANCHOR', '同一历法下该启用锚点已存在其他纪元')
    }
    db.prepare(`
      UPDATE calendar_eras
      SET name = ?, anchor_tick = ?, epoch_tick = ?, anchor_event_id = ?
      WHERE world_id = ? AND calendar_id = ? AND id = ?
    `).run(nextName, nextAnchorTick, nextEpochTick, nextAnchorEventId, worldId, calendarId, eraId)
    return {
      id: eraId, calendarId, name: nextName, anchorTick: nextAnchorTick,
      epochTick: nextEpochTick, anchorEventId: nextAnchorEventId,
    }
  })
}

function deleteEra(db: DatabaseSync, worldId: string, calendarId: string, eraId: string) {
  return transaction(db, () => {
    requireActiveProject(db, worldId)
    const calendar = requireCalendar(db, worldId, calendarId)
    const current = calendar.eras.find(era => era.id === eraId)
    if (!current) throw new ProjectRequestError(404, 'CALENDAR_ERA_NOT_FOUND', '该历法中找不到指定纪元')
    if (calendar.eras.length <= 1) {
      throw new ProjectRequestError(409, 'CALENDAR_LAST_ERA', '每个历法至少保留一个纪元')
    }
    db.prepare('DELETE FROM calendar_eras WHERE world_id = ? AND calendar_id = ? AND id = ?')
      .run(worldId, calendarId, eraId)
    return { deleted: true, id: eraId }
  })
}

export function registerTime(app: FastifyInstance) {
  const base = '/projects/:projectId/entities/:entityId'
  app.get(base + '/time', async request => {
    const { projectId, entityId } = entityParams.parse(request.params)
    const query = stateQuery.parse(request.query)
    const db = database(request)
    const scope = entityScope(db, projectId, entityId)
    const { tick, precision, revision, statuses } = query
    if (revision !== undefined && !db.prepare('SELECT 1 FROM revisions WHERE world_id = ? AND seq = ?').get(projectId, revision)) {
      throw new ProjectRequestError(404, 'TIME_REVISION_NOT_FOUND', '该项目中找不到指定创作修订')
    }
    return queryEntityState(db, {
      worldId: projectId, branchId: scope.branchId, entityId, tick,
      ...(precision === undefined ? {} : { queryPrecision: precision }),
      ...(revision === undefined ? {} : { revision }),
      ...(statuses === undefined ? {} : { canonStatuses: statuses }),
    })
  })
  app.get(base + '/time/history', async request => {
    const { projectId, entityId } = entityParams.parse(request.params)
    const db = database(request)
    const scope = entityScope(db, projectId, entityId)
    return readTimeHistory(db, projectId, scope.branchId, entityId)
  })
  app.post(base + '/time/facts', async (request, reply) => {
    const { projectId, entityId } = entityParams.parse(request.params)
    return reply.code(201).send(writeFact(database(request), projectId, entityId, factWriteSchema.parse(request.body)))
  })
  app.post(base + '/time/relations', async (request, reply) => {
    const { projectId, entityId } = entityParams.parse(request.params)
    return reply.code(201).send(writeRelation(database(request), projectId, entityId, relationWriteSchema.parse(request.body)))
  })
  app.patch(base + '/time/relations/:relationId', async request => {
    const { projectId, entityId, relationId } = relationParams.parse(request.params)
    return patchRelation(database(request), projectId, entityId, relationId, relationPatchSchema.parse(request.body))
  })
  app.post('/projects/:projectId/relation-types', async (request, reply) => {
    const { projectId } = projectParams.parse(request.params)
    return reply.code(201).send(writeRelationType(database(request), projectId, relationTypeSchema.parse(request.body)))
  })

  app.get('/projects/:projectId/calendars', async request => {
    const { projectId } = projectParams.parse(request.params)
    const db = database(request)
    projectScope(db, projectId)
    return readWorldCalendars(db, projectId)
  })
  app.get('/projects/:projectId/calendars/:calendarId/impact', async request => {
    const { projectId, calendarId } = calendarParams.parse(request.params)
    return readCalendarImpact(database(request), projectId, calendarId)
  })
  app.post('/projects/:projectId/calendars', async (request, reply) => {
    const { projectId } = projectParams.parse(request.params)
    return reply.code(201).send(createCalendar(database(request), projectId, createCalendarSchema.parse(request.body)))
  })
  app.patch('/projects/:projectId/calendars/:calendarId', async (request, reply) => {
    const { projectId, calendarId } = calendarParams.parse(request.params)
    const result = updateCalendar(database(request), projectId, calendarId, updateCalendarSchema.parse(request.body))
    if (result.confirmRequired) {
      return reply.code(409).send({
        code: 'CALENDAR_RECALC_CONFIRM_REQUIRED',
        message: `修改时间进制将按新历法重新换算展示 ${result.impact.totalCount} 条已有时间记录（底层物理刻度不变），请确认后再提交`,
        impact: result.impact,
      })
    }
    return result.calendar
  })
  app.delete('/projects/:projectId/calendars/:calendarId', async (request, reply) => {
    if (!requireWriteHeader(request, reply)) return reply
    const { projectId, calendarId } = calendarParams.parse(request.params)
    return deleteCalendar(database(request), projectId, calendarId)
  })
  app.post('/projects/:projectId/calendars/:calendarId/eras', async (request, reply) => {
    const { projectId, calendarId } = calendarParams.parse(request.params)
    return reply.code(201).send(createEra(database(request), projectId, calendarId, createEraSchema.parse(request.body)))
  })
  app.patch('/projects/:projectId/calendars/:calendarId/eras/:eraId', async request => {
    const { projectId, calendarId, eraId } = eraParams.parse(request.params)
    return updateEra(database(request), projectId, calendarId, eraId, updateEraSchema.parse(request.body))
  })
  app.delete('/projects/:projectId/calendars/:calendarId/eras/:eraId', async (request, reply) => {
    if (!requireWriteHeader(request, reply)) return reply
    const { projectId, calendarId, eraId } = eraParams.parse(request.params)
    return deleteEra(database(request), projectId, calendarId, eraId)
  })
}
