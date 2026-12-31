export type StorageFileUsage =
  | { status: 'present'; bytes: number }
  | { status: 'missing' | 'unknown'; bytes: null }

export interface StorageTotals {
  records: number
  /** 数据库存储值的逻辑字节，包含已删除记录、诊断来源和编码后的附件。 */
  logicalBytes: number
  /** 附件原始大小单独展示。已删除附件是其中的子集。 */
  attachments: { count: number; bytes: number; archivedCount: number; archivedBytes: number }
}

export interface StorageProjectUsage extends StorageTotals {
  projectId: string
  archived: boolean
}

interface SQLiteUsage {
  pageSize: number
  pageCount: number
  freelistCount: number
  reusableBytes: number
}

export type StorageUsage = {
  projects: StorageProjectUsage[]
  totals: StorageTotals
} & (
  | { database: 'missing'; sqlite: null; files: null }
  | { database: 'memory'; sqlite: SQLiteUsage; files: null }
  | { database: 'disk'; sqlite: SQLiteUsage; files: Record<'main' | 'wal' | 'shm' | 'journal', StorageFileUsage> }
)
