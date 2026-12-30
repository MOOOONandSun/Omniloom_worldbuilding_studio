export const databaseGenerationHeader = 'x-omniloom-generation'

export interface BackupRecord {
  id: string
  createdAt: string
  kind: 'manual' | 'safety'
  schemaVersion: number
  checksum: string
  bytes: number
  projectCount: number
}

export interface BackupList {
  available: boolean
  entries: BackupRecord[]
  unreadable: number
  unreadableIds?: string[]
}

export interface BackupProject {
  id: string
  name: string
  entities: number
  documents: number
  events: number
}

export interface RestorePreview {
  backup: BackupRecord
  current: BackupProject[]
  incoming: BackupProject[]
  token: string
}

export interface RestoreResult {
  safety: BackupRecord
  projects: BackupProject[]
}
