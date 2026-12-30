import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  archiveEntitySchema, archiveProjectSchema, createEntitySchema, createEntrySchema, createProjectSchema,
  defineFieldSchema, definitionNameSchema, projectIdSchema, projectWriteHeader, updateEntitySchema, updateEntrySchema,
  updateProjectSchema,
} from '../../shared/projects.js'
import {
  addEntity, addEntry, addField, addNamed, archiveEntity, archiveProject, createFromTemplate, listProjects, overview,
  ProjectRequestError, readEntity, updateEntity, updateEntry, updateProject,
} from './store.js'
import { templates } from './templates.js'
import { TransferLimitError } from '../recovery/project-file.js'

const projectParams = z.object({ projectId: projectIdSchema })
const entityParams = projectParams.extend({ entityId: projectIdSchema })
const templateParams = z.object({ templateId: z.string() })
function database(request: FastifyRequest) {
  const db = request.db ?? request.server.db
  if (!db) throw new Error('存储连接尚未就绪')
  return db
}

function templateById(id: string) {
  const template = templates.find(entry => entry.id === id)
  if (!template) throw new ProjectRequestError(404, 'TEMPLATE_NOT_FOUND', '找不到该模板')
  return template
}

export async function registerProjects(app: FastifyInstance) {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (['POST', 'PATCH', 'DELETE'].includes(request.method)) {
      if (request.headers[projectWriteHeader] !== '1') {
        return reply.code(403).send({ code: 'WRITE_HEADER_REQUIRED', message: '写入请求缺少工作台请求头' })
      }
      const path = request.url.split('?')[0]
      const isLogout = request.method === 'POST' && path === '/api/session/logout'
      if (request.method !== 'DELETE' && !isLogout) {
        const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
        const binaryImport = request.method === 'POST' && type === 'application/octet-stream' &&
          (path === '/api/projects/import' || path === '/api/projects/import/preview')
        if (type !== 'application/json' && !binaryImport) {
          return reply.code(415).send({ code: 'JSON_REQUIRED', message: '写入请求须使用 application/json' })
        }
      }
    }
  })
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof TransferLimitError) {
      return reply.code(413).send({ code: 'PROJECT_TRANSFER_LIMIT', message: error.message })
    }
    if (error instanceof z.ZodError) {
      return reply.code(400).send({
        code: 'INVALID_INPUT', message: '请检查请求字段和值',
        issues: error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
      })
    }
    if (error instanceof ProjectRequestError) {
      return reply.code(error.status).send({ code: error.code, message: error.message, ...error.details })
    }
    if (error instanceof Error && 'statusCode' in error &&
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ code: 'INVALID_REQUEST', message: '请求正文无法读取或超过大小限制' })
    }
    request.log.error(error)
    return reply.code(500).send({ code: 'STORAGE_ERROR', message: '无法完成存储操作' })
  })

  app.get('/project-templates', async () => templates)
  app.get('/project-templates/:templateId', async request => templateById(templateParams.parse(request.params).templateId))
  app.get('/projects', async request => listProjects(database(request)))
  app.post('/projects', async (request, reply) => {
    const input = createProjectSchema.parse(request.body)
    return reply.code(201).send(createFromTemplate(database(request), input, templateById(input.templateId)))
  })
  app.get('/projects/:projectId', async request => overview(database(request), projectParams.parse(request.params).projectId))
  app.patch('/projects/:projectId', async request => updateProject(
    database(request), projectParams.parse(request.params).projectId, updateProjectSchema.parse(request.body),
  ))
  app.patch('/projects/:projectId/archive', async request => archiveProject(
    database(request), projectParams.parse(request.params).projectId, archiveProjectSchema.parse(request.body).archived,
  ))
  app.post('/projects/:projectId/types', async (request, reply) => reply.code(201).send(addNamed(
    database(request), projectParams.parse(request.params).projectId, 'entity_types', definitionNameSchema.parse(request.body).name,
  )))
  app.post('/projects/:projectId/components', async (request, reply) => reply.code(201).send(addNamed(
    database(request), projectParams.parse(request.params).projectId, 'components', definitionNameSchema.parse(request.body).name,
  )))
  app.post('/projects/:projectId/fields', async (request, reply) => reply.code(201).send(addField(
    database(request), projectParams.parse(request.params).projectId, defineFieldSchema.parse(request.body),
  )))
  app.post('/projects/:projectId/entities', async (request, reply) => reply.code(201).send(addEntity(
    database(request), projectParams.parse(request.params).projectId, createEntitySchema.parse(request.body),
  )))
  app.post('/projects/:projectId/entries', async (request, reply) => reply.code(201).send(addEntry(
    database(request), projectParams.parse(request.params).projectId, createEntrySchema.parse(request.body),
  )))
  app.patch('/projects/:projectId/entries/:entityId', async request => {
    const { projectId, entityId } = entityParams.parse(request.params)
    return updateEntry(database(request), projectId, entityId, updateEntrySchema.parse(request.body))
  })
  app.get('/projects/:projectId/entities/:entityId', async request => {
    const { projectId, entityId } = entityParams.parse(request.params)
    return readEntity(database(request), projectId, entityId)
  })
  app.patch('/projects/:projectId/entities/:entityId', async request => {
    const { projectId, entityId } = entityParams.parse(request.params)
    return updateEntity(database(request), projectId, entityId, updateEntitySchema.parse(request.body))
  })
  app.patch('/projects/:projectId/entities/:entityId/archive', async request => {
    const { projectId, entityId } = entityParams.parse(request.params)
    return archiveEntity(database(request), projectId, entityId, archiveEntitySchema.parse(request.body).archived)
  })
}
