import { closeSync, createReadStream, mkdtempSync, openSync, readSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import type { Readable } from 'node:stream'
import { ProjectRequestError } from '../projects/store.js'
import { transaction } from '../storage/migrations.js'
import { currentSchemaVersion, projectTables } from './store.js'

export const limits = { maxBytes: 128 * 1024 * 1024, maxRows: 200_000 } as const
export const limitMessage = '单世界 JSON 最多 128 MiB、200000 行。请改用整库备份，或缩减项目后再导出。'
export class TransferLimitError extends Error {
  constructor() { super(limitMessage) }
}

export function temporaryTransfer() {
  const dir = mkdtempSync(join(tmpdir(), 'omniloom-transfer-'))
  return {
    dir, file: join(dir, 'project.json'),
    cleanup() {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 2 }) }
      catch { console.warn('项目传输临时目录未能清理') }
    },
  }
}

function writeAll(fd: number, bytes: Uint8Array) {
  let offset = 0
  while (offset < bytes.length) {
    const size = writeSync(fd, bytes, offset, bytes.length - offset)
    if (!size) throw Error('无法写入项目临时文件')
    offset += size
  }
}

export async function receiveFile(stream: Readable, path: string) {
  const fd = openSync(path, 'wx', 0o600)
  let size = 0
  try {
    for await (const bytes of stream.iterator({ destroyOnReturn: false })) {
      size += bytes.length
      if (size > limits.maxBytes) {
        stream.resume()
        throw new TransferLimitError()
      }
      writeAll(fd, bytes)
    }
  } finally {
    closeSync(fd)
  }
}

export function measureProject(db: DatabaseSync, id: string, fd?: number) {
  return transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM worlds WHERE id = ?').get(id)) {
      throw new ProjectRequestError(404, 'PROJECT_NOT_FOUND', '找不到该项目')
    }
    const header = { application: 'omniloom', format: 'project-json', version: 6, schemaVersion: currentSchemaVersion,
      exportedAt: new Date().toISOString(), projectId: id }
    let bytes = 0
    let rows = 0
    let pending = ''
    const encoder = new TextEncoder()
    function flush() {
      const chunk = encoder.encode(pending)
      bytes += chunk.length
      pending = ''
      if (fd === undefined) return
      if (bytes > limits.maxBytes || rows > limits.maxRows) throw new TransferLimitError()
      writeAll(fd, chunk)
    }
    function emit(text: string) {
      pending += text
      if (pending.length >= 64 * 1024) flush()
    }
    emit(JSON.stringify(header).slice(0, -1) + ',"data":{')
    for (const [index, table] of projectTables.entries()) {
      emit((index ? ',' : '') + JSON.stringify(table) + ':[')
      const key = table === 'worlds' ? 'id' : 'world_id'
      let first = true
      for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).iterate(id)) {
        rows++
        emit((first ? '' : ',') + JSON.stringify(row))
        first = false
      }
      emit(']')
    }
    emit('}}')
    if (pending) flush()
    return { ...header, bytes, rows, limits, canReimport: bytes <= limits.maxBytes && rows <= limits.maxRows }
  })
}

export function exportFile(db: DatabaseSync, id: string) {
  const work = temporaryTransfer()
  try {
    const fd = openSync(work.file, 'wx', 0o600)
    let preview
    try { preview = measureProject(db, id, fd) }
    finally { closeSync(fd) }
    const stream = createReadStream(work.file)
    stream.once('close', work.cleanup)
    return { stream, bytes: preview.bytes }
  } catch (error) {
    work.cleanup()
    throw error
  }
}

// Index table byte ranges first. JSON members may appear in any order, including
// data before version. Decode each flat row independently when its table is loaded.
export class ProjectFile {
  private readonly buffer = Buffer.allocUnsafe(64 * 1024)
  private offset = 0
  private start = -1
  private end = -1
  private readonly decoder = new TextDecoder('utf8', { fatal: true })
  private readonly ranges = new Map<string, { start: number; end: number }>()

  constructor(private readonly fd: number) {}

  private peek() {
    if (this.offset < this.start || this.offset >= this.end) {
      this.start = this.offset
      this.end = this.start + readSync(this.fd, this.buffer, 0, this.buffer.length, this.start)
    }
    return this.offset === this.end ? -1 : this.buffer[this.offset - this.start]!
  }

  private whitespace() {
    let byte = this.peek()
    while (byte === 32 || byte === 9 || byte === 10 || byte === 13) {
      this.offset++
      byte = this.peek()
    }
    return byte
  }

  private take(char: string) {
    if (this.whitespace() !== char.charCodeAt(0)) throw SyntaxError('项目 JSON 结构错误')
    this.offset++
  }

  private decode(start: number): unknown {
    const length = this.offset - start
    if (start >= this.start) {
      return JSON.parse(this.decoder.decode(this.buffer.subarray(start - this.start, this.offset - this.start)))
    }
    const bytes = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const size = readSync(this.fd, bytes, read, length - read, start + read)
      if (!size) throw SyntaxError('项目 JSON 已截断')
      read += size
    }
    return JSON.parse(this.decoder.decode(bytes))
  }

  private skipString() {
    this.take('"')
    while (true) {
      const char = this.peek()
      if (char < 0) throw SyntaxError('字符串未结束')
      this.offset++
      if (char === 34) return
      if (char === 92) this.offset++
    }
  }

  private members(read: (key: string) => void) {
    this.take('{')
    const seen = new Set<string>()
    if (this.whitespace() !== 125) {
      do {
        if (seen.size) this.take(',')
        this.whitespace()
        const start = this.offset
        this.skipString()
        const key = this.decode(start) as string
        if (seen.has(key)) throw SyntaxError('项目 JSON 键重复')
        seen.add(key)
        this.take(':')
        read(key)
      } while (this.whitespace() === 44)
    }
    this.take('}')
  }

  private skipRow() {
    this.take('{')
    while (true) {
      const byte = this.peek()
      if (byte === 125) { this.offset++; return }
      if (byte < 0 || byte === 123 || byte === 91) throw SyntaxError('数据行必须为扁平对象')
      if (byte === 34) this.skipString()
      else this.offset++
    }
  }

  header() {
    const header: Record<string, unknown> = Object.create(null)
    let count = 0
    if (this.peek() === 0xef) {
      if (this.buffer[1] !== 0xbb || this.buffer[2] !== 0xbf || this.end < 3) throw SyntaxError('UTF-8 文件头无效')
      this.offset = 3
    }
    this.members(key => {
      if (key === 'data') {
        this.members(table => {
          if (!projectTables.some(name => name === table)) throw SyntaxError('未知数据表')
          this.take('[')
          const start = this.offset
          if (this.whitespace() !== 93) {
            let first = true
            do {
              if (!first) this.take(',')
              if (++count > limits.maxRows) throw new TransferLimitError()
              this.skipRow()
              first = false
            } while (this.whitespace() === 44)
          }
          this.ranges.set(table, { start, end: this.offset })
          this.take(']')
        })
        header.data = Object.fromEntries([...this.ranges.keys()].map(name => [name, true]))
      } else {
        if (!['application', 'format', 'version', 'schemaVersion', 'exportedAt', 'projectId'].includes(key)) {
          throw SyntaxError('未知项目头字段')
        }
        const byte = this.whitespace()
        const start = this.offset
        if (byte === 34) this.skipString()
        else {
          // JSON permits numeric version values such as 6.0 or 6e0.
          while (this.peek() >= 0 && ![9, 10, 13, 32, 44, 125].includes(this.peek())) this.offset++
        }
        header[key] = this.decode(start)
      }
    })
    if (this.whitespace() !== -1) throw SyntaxError('项目 JSON 尾部无效')
    return header
  }

  *rows(table: string) {
    const range = this.ranges.get(table)!
    this.offset = range.start
    this.whitespace()
    while (this.offset < range.end) {
      const start = this.offset
      this.skipRow()
      yield this.decode(start)
      this.whitespace()
      if (this.offset < range.end) this.take(',')
    }
  }
}
