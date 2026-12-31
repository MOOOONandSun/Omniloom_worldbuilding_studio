import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { health } from '../shared/health.js'
import { apiOrigin, apiPort, devPort, isAllowedRequest } from './local.js'
import { clientKeyFromRequest, PublicSpaceManager } from './public-spaces.js'
import type { PublicSpaceSession, PublicTestConfig } from './public-spaces.js'
import { openStorage } from './storage/index.js'
import { reserveLocalDatabase } from './storage/maintenance-lock.js'
import { registerStorageUsage, storageUsagePath } from './storage/routes.js'
import { registerProjects } from './projects/routes.js'
import { registerDocuments } from './documents/routes.js'
import { registerTime } from './time/routes.js'
import { registerEvents } from './events/routes.js'
import { registerHistory } from './history/routes.js'
import { registerProjectPurge } from './projects/purge.js'
import { registerTrash } from './projects/trash.js'
import { registerDefinitions } from './projects/definitions.js'
import { registerWorldlines } from './v03/worldlines.js'
import { registerMaps } from './v03/maps.js'
import { registerKnowledge } from './v03/knowledge.js'
import { registerNovels } from './v03/novels.js'
import { registerStoryThreads } from './v03/story.js'
import { registerBranchHistory } from './v03/branch-history.js'
import { registerBackups } from './recovery/routes.js'
import { registerSimulation } from './v04/routes.js'
import { registerAttachments } from './v05/routes.js'

declare module 'fastify' {
  interface FastifyInstance {
    db: DatabaseSync | null
    publicMode: boolean
  }
  interface FastifyRequest {
    db: DatabaseSync | null
    publicSpace: PublicSpaceSession | null
  }
}

export interface CreateAppOptions {
  clientDir?: string
  development?: boolean
  databasePath?: string
  publicTest?: PublicTestConfig
}

const loginBodySchema = z.strictObject({
  code: z.string().trim().min(1).max(200),
})

export function createApp(options: CreateAppOptions = {}) {
  const app = Fastify()
  const publicSpaces = options.publicTest ? new PublicSpaceManager(options.publicTest) : null
  app.decorate('db', null)
  app.decorate('publicMode', Boolean(publicSpaces))
  app.decorateRequest('db', null)
  app.decorateRequest('publicSpace', null)

  const { databasePath } = options
  let releaseDatabase: (() => void) | undefined
  if (!publicSpaces && databasePath !== undefined) {
    app.addHook('onReady', async () => {
      const reservation = reserveLocalDatabase(databasePath)
      try {
        app.db = openStorage(reservation.path)
        releaseDatabase = reservation.release
      } catch (error) {
        reservation.release()
        throw error
      }
    })
  }
  app.addHook('onClose', async () => {
    publicSpaces?.closeAll()
    app.db?.close()
    app.db = null
    releaseDatabase?.()
    releaseDatabase = undefined
  })

  app.addHook('onRequest', async (request, reply) => {
    const headers = request.headers
    if (options.clientDir && request.method === 'GET' && request.url === '/' &&
      headers.host === `localhost:${apiPort}` && headers.origin === undefined &&
      headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document' &&
      ['none', 'same-origin', 'same-site'].includes(headers['sec-fetch-site'] ?? '')) {
      return reply.header('Cache-Control', 'no-store').redirect(apiOrigin + '/')
    }
    const allowed = isAllowedRequest(request.headers, {
      port: apiPort,
      development: options.development,
      devPort,
      publicMode: publicSpaces?.mode ?? null,
      publicOrigin: publicSpaces?.publicOrigin ?? null,
    })
    if (!allowed) {
      return reply.code(403).send({ message: publicSpaces ? '仅允许从授权访问地址打开工作台' : '仅允许从本机工作台访问' })
    }
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
  })

  app.get('/api/health', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return health
  })

  if (databasePath !== undefined || publicSpaces !== null) {
    app.register(async api => {
      await registerProjects(api)

      api.get('/session', async request => {
        if (!publicSpaces) return { publicMode: false, authenticated: true }
        const session = request.publicSpace
        if (!session) return { publicMode: true, authenticated: false }
        return { publicMode: true, authenticated: true, spaceLabel: session.label }
      })

      api.post('/session/login', async (request, reply) => {
        if (!publicSpaces) return { publicMode: false, authenticated: true }
        const { code } = loginBodySchema.parse(request.body)
        const clientKey = clientKeyFromRequest(
          request.headers,
          request.ip,
          publicSpaces.trustCfConnectingIp ? 'trycloudflare' : 'custom',
        )
        const result = publicSpaces.authenticate(code, clientKey)
        if (!result.ok) {
          return reply.code(result.status).send({ code: result.code, message: result.message })
        }
        request.publicSpace = result.session
        reply.header('Set-Cookie', publicSpaces.createSessionCookie(result.session, request.headers))
        return { publicMode: true, authenticated: true, spaceLabel: result.session.label }
      })

      api.post('/session/logout', async (request, reply) => {
        if (publicSpaces) {
          request.publicSpace = null
          reply.header('Set-Cookie', publicSpaces.clearSessionCookie(request.headers))
        }
        return { publicMode: Boolean(publicSpaces), authenticated: !publicSpaces }
      })

      if (publicSpaces) {
        // Resolve identity before the generation snapshot, without opening SQLite.
        api.addHook('onRequest', async request => {
          request.publicSpace = publicSpaces.readSession(request.headers)
        })
        api.addHook('preHandler', async (request, reply) => {
          const path = request.url.split('?')[0] ?? ''
          if (path === '/api/session' || path === '/api/session/login' || path === '/api/session/logout') return
          const session = publicSpaces.readSession(request.headers)
          // A session can expire while the request body is arriving.
          if (!session || session.spaceId !== request.publicSpace?.spaceId) {
            return reply.code(401).send({ code: 'AUTH_REQUIRED', message: '请先输入测试邀请码进入你的独立空间' })
          }
          // Import previews use temporary databases only, even on the first visit.
          if (request.method === 'POST' && request.routeOptions.url === '/api/projects/import/preview') return
          // Usage reads must not initialize or migrate an unopened space (including HEAD).
          if (request.routeOptions.url === '/api' + storageUsagePath) return
          request.db = publicSpaces.getDatabase(session.spaceId)
        })
      }

      registerBackups(api)
      registerStorageUsage(api, publicSpaces)
      // Workspace routes inherit the project API's write guard and error handler.
      registerDocuments(api)
      registerTime(api)
      registerEvents(api)
      registerHistory(api)
      registerDefinitions(api)
      registerProjectPurge(api)
      registerTrash(api)
      registerWorldlines(api)
      registerMaps(api)
      registerKnowledge(api)
      registerNovels(api)
      registerStoryThreads(api)
      registerBranchHistory(api)
      registerSimulation(api)
      registerAttachments(api)
    }, { prefix: '/api' })
  } else {
    app.get('/api/session', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store')
      return { publicMode: false, authenticated: true }
    })
  }

  if (options.clientDir) {
    app.register(fastifyStatic, { root: options.clientDir, dotfiles: 'deny' })
  }
  return app
}
