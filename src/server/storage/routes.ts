import { closeSync, openSync, readSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { databaseGenerationHeader } from '../../shared/backups.js'
import { ProjectRequestError } from '../projects/store.js'
import type { PublicSpaceManager } from '../public-spaces.js'
import { storageFiles } from './files.js'
import { emptyStorageUsage, readStorageUsage } from './usage.js'

const noQuery = z.strictObject({})
export const storageUsagePath = '/storage/usage'

function unavailable(): never {
  throw new ProjectRequestError(409, 'STORAGE_USAGE_UNAVAILABLE',
    '暂时无法只读统计存储空间。请检查数据库状态，正常打开工作区后再试。')
}

// Only probe the header of a closed space. Even read-only WAL opens may create sidecars.
function requireRollbackMode(file: string) {
  const fd = openSync(file, 'r')
  try {
    const versions = Buffer.alloc(2)
    if (readSync(fd, versions, 0, 2, 18) !== 2 || versions[0] !== 1 || versions[1] !== 1) unavailable()
  } finally {
    closeSync(fd)
  }
}

function readDisk(file: string, active?: DatabaseSync) {
  const { main, wal, shm, journal } = storageFiles(file)
  // A SELECT on a writable connection can recover a hot journal. Never perform recovery here.
  if (main.status === 'unknown' || journal.status !== 'missing' || wal.status === 'unknown' ||
    shm.status === 'unknown' || wal.status !== shm.status) unavailable()
  if (active) {
    const location = active.location()
    if (!location || relative(file, location) !== '' || main.status !== 'present') unavailable()
  } else {
    if (wal.status !== 'missing') unavailable()
    if (main.status === 'missing') return emptyStorageUsage()
    requireRollbackMode(file)
  }

  // A separate handle cannot write data or inherit an uncommitted application transaction.
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return readStorageUsage(db)
  } finally {
    db.close()
  }
}

export function registerStorageUsage(api: FastifyInstance, spaces: PublicSpaceManager | null) {
  api.get(storageUsagePath, async (request, reply) => {
    noQuery.parse(request.query)
    const supplied = request.headers[databaseGenerationHeader]
    if (supplied !== undefined && supplied !== reply.getHeader(databaseGenerationHeader)) {
      throw new ProjectRequestError(409, 'RESTORED', '空间或数据已变化，请保留输入并刷新页面')
    }
    try {
      if (!spaces) {
        const db = request.server.db!
        const file = db.location()
        return file ? readDisk(file, db) : readStorageUsage(db)
      }
      const session = request.publicSpace
      if (!session) return reply.code(401).send({ code: 'AUTH_REQUIRED', message: '请先登录当前空间' })
      return readDisk(resolve(spaces.spaceFilePath(session.spaceId)), spaces.openedDatabase(session.spaceId))
    } catch {
      // Do not expose SQLite details, OS errors, or the path to a space.
      return unavailable()
    }
  })
}
