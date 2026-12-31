import { lstatSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { StorageFileUsage } from '../../shared/storage-usage.js'

// Inspect parents from the root down, without resolving a symlink or a Windows junction.
export function fileUsage(path: string): StorageFileUsage {
  try {
    path = resolve(path)
    const parents: string[] = []
    for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) parents.push(dir)
    for (const parent of parents.reverse()) {
      const dir = lstatSync(parent, { throwIfNoEntry: false })
      if (!dir) return { status: 'missing', bytes: null }
      if (dir.isSymbolicLink() || !dir.isDirectory()) return { status: 'unknown', bytes: null }
    }
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (!file) return { status: 'missing', bytes: null }
    if (file.isFile() && !file.isSymbolicLink() && file.nlink === 1 && Number.isSafeInteger(file.size)) {
      return { status: 'present', bytes: file.size }
    }
  } catch {
    // Inaccessible files and unsafe paths have no trustworthy measurement.
  }
  return { status: 'unknown', bytes: null }
}

export function storageFiles(path: string) {
  return {
    main: fileUsage(path), wal: fileUsage(path + '-wal'),
    shm: fileUsage(path + '-shm'), journal: fileUsage(path + '-journal'),
  }
}
