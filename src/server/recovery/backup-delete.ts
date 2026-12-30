import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import fs, { lstatSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { ProjectRequestError } from '../projects/store.js'
import { backupDirectory, checksumFile, readManifest } from './store.js'

const key = randomBytes(32)
const allowed = ['snapshot.sqlite', 'manifest.json']

function unsafe(): never {
  throw new ProjectRequestError(409, 'UNSAFE_BACKUP', '备份目录含链接、未知文件或无法安全读取的内容，请手动核对')
}

function changed(): never {
  throw new ProjectRequestError(409, 'PREVIEW_CHANGED', '备份已改变，请重新预览删除范围')
}

function inspect(db: DatabaseSync, id: string) {
  const root = backupDirectory(db, false)
  const folder = join(root, z.uuid().parse(id))
  const dir = lstatSync(folder, { bigint: true, throwIfNoEntry: false })
  if (!dir) throw new ProjectRequestError(404, 'BACKUP_NOT_FOUND', '找不到该备份')
  if (!dir.isDirectory() || dir.isSymbolicLink() || relative(folder, realpathSync.native(folder)) !== '') unsafe()
  const names = readdirSync(folder)
  if (names.some(name => !allowed.includes(name))) unsafe()
  const files = allowed.filter(name => names.includes(name)).map(name => {
    const path = join(folder, name)
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || relative(path, realpathSync.native(path)) !== '') unsafe()
    return {
      name, bytes: Number(stat.size),
      stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/'),
    }
  })
  return { root, identity: [dir.dev, dir.ino, dir.birthtimeNs].join('/'), files }
}

type Inventory = ReturnType<typeof inspect>
function recheck(db: DatabaseSync, id: string, expected: Inventory) {
  if (JSON.stringify(inspect(db, id)) !== JSON.stringify(expected)) changed()
}

function plan(db: DatabaseSync, id: string, generation: string) {
  try {
    const state = inspect(db, id)
    const files = state.files.map(file => file.name)
    const hashes = files.map(name => checksumFile(join(state.root, id, name)).checksum)
    let backup = null
    if (files.includes('manifest.json')) {
      try {
        backup = readManifest(state.root, id)
      } catch (error) {
        // Missing or malformed metadata does not grant permission to delete any additional paths.
        if (!(error instanceof SyntaxError || error instanceof ProjectRequestError)) throw error
      }
    }
    recheck(db, id, state)
    const bytes = state.files.reduce((sum, file) => sum + file.bytes, 0)
    const snapshot = files.indexOf('snapshot.sqlite')
    const unreadable = !backup || backup.checksum !== hashes[snapshot] || backup.bytes !== state.files[snapshot]?.bytes
    const token = createHmac('sha256', key).update(JSON.stringify([generation, id, state, hashes])).digest('hex')
    return { state, preview: { id, backup, unreadable, files, bytes, token } }
  } catch (error) {
    if (error instanceof ProjectRequestError || error instanceof z.ZodError) throw error
    unsafe()
  }
}

export function previewBackupDeletion(db: DatabaseSync, id: string, generation: string) {
  return plan(db, id, generation).preview
}

export function deleteBackup(db: DatabaseSync, id: string, generation: string, token: string) {
  const { state, preview } = plan(db, id, generation)
  if (preview.token !== token) changed()

  // Claim this directory atomically. A crash leaves a discoverable UUID, never a hidden trash tree.
  const claimed = randomUUID()
  const source = join(state.root, id)
  const target = join(state.root, claimed)
  let moved = false
  try {
    if (lstatSync(target, { throwIfNoEntry: false })) changed()
    renameSync(source, target)
    moved = true
    for (const name of preview.files) {
      recheck(db, claimed, state)
      fs.unlinkSync(join(target, name))
      state.files.shift()
    }
    recheck(db, claimed, state)
    rmdirSync(target)
    return { id, deleted: true, bytes: preview.bytes }
  } catch (error) {
    if (moved) {
      try {
        recheck(db, claimed, state)
        if (!lstatSync(source, { throwIfNoEntry: false })) renameSync(target, source)
      } catch {
        // Leave the claimed UUID for manual review if its identity or contents have changed.
      }
    }
    if (error instanceof ProjectRequestError) throw error
    throw new ProjectRequestError(409, 'BACKUP_DELETE_FAILED', '删除未完成，请刷新备份列表，核对剩余文件后重新预览')
  }
}
