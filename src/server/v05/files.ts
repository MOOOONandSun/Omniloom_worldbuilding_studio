import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { fail } from '../history/statements.js'

export const maxBytes = 10 * 1024 * 1024
export const mime = z.enum(['image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain'])
export const filename = z.string().min(1).max(180).refine(value =>
  value === value.trim() && !/\p{Cs}/u.test(value) && !value.startsWith('.') &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"/\\|?*]/u.test(value) &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\s*\./i.test(value), '文件名不能包含路径、控制字符或保留名称')
export const description = z.string().max(10000).refine(text => !/[\0\p{Cs}]/u.test(text))
export const role = z.enum(['attachment', 'avatar', 'cover'])
export const content = z.string().min(1).max(Math.ceil(maxBytes / 3) * 4)
const extensions = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/webp': ['webp'],
  'application/pdf': ['pdf'], 'text/plain': ['txt'],
}

export function checkName(name: string, type: z.infer<typeof mime>) {
  if (!filename.safeParse(name).success || !name.includes('.') ||
      !extensions[type].includes(name.slice(name.lastIndexOf('.') + 1).toLowerCase())) {
    fail(422, 'INVALID_ATTACHMENT_NAME', '文件名或扩展名与文件类型不匹配')
  }
}

function validPng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return false
  let imageBytes = 0
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const end = offset + 8 + length
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false
    if (offset === 8 && (type !== 'IHDR' || length !== 13 || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20))) return false
    if (type === 'IDAT') imageBytes += length
    if (type === 'IEND') return length === 0 && end + 4 === bytes.length && imageBytes > 6
    offset = end + 4
  }
  return false
}

function validJpeg(bytes: Buffer) {
  if (bytes[0] !== 255 || bytes[1] !== 216) return false
  let frame = false
  let scan = false
  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset++] !== 255) return false
    while (bytes[offset] === 255) offset++
    const marker = bytes[offset++]!
    if (marker === 217) return scan && offset === bytes.length
    if (offset + 2 > bytes.length) return false
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return false
    if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
      if (length < 11 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)) return false
      frame = true
    }
    offset += length
    if (marker !== 218) continue
    if (!frame || length < 8) return false
    const start = offset
    while (offset < bytes.length) {
      if (bytes[offset] !== 255) { offset++; continue }
      const next = bytes[offset + 1]!
      if (next !== 0 && !(next >= 208 && next <= 215)) break
      offset += 2
    }
    if (offset === start) return false
    scan = true
  }
  return false
}

function webpChunks(bytes: Buffer, framesAllowed: boolean) {
  let image = false
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return false
    const type = bytes.toString('latin1', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + length + (length % 2)
    if (offset > bytes.length) return false
    if (type === 'VP8 ') {
      if (length <= 10 || bytes.readUIntLE(start + 3, 3) !== 0x2a019d ||
          !(bytes.readUInt16LE(start + 6) & 0x3fff) || !(bytes.readUInt16LE(start + 8) & 0x3fff)) return false
      image = true
    } else if (type === 'VP8L') {
      if (length <= 5 || bytes[start] !== 47 || bytes[start + 4]! >> 5) return false
      image = true
    } else if (type === 'ANMF') {
      if (!framesAllowed || length <= 16 || !webpChunks(bytes.subarray(start + 16, start + length), false)) return false
      image = true
    } else if (type === 'VP8X' && length !== 10) return false
  }
  return image
}

function matches(bytes: Buffer, type: z.infer<typeof mime>) {
  switch (type) {
    case 'image/png': return validPng(bytes)
    case 'image/jpeg': return validJpeg(bytes)
    case 'image/webp': return bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString('latin1', 8, 12) === 'WEBP' &&
      webpChunks(bytes.subarray(12), true)
    case 'application/pdf': return bytes.toString('latin1', 0, 5) === '%PDF-'
    case 'text/plain': {
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { return false }
      return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) &&
        !/<(?:!doctype\s+html|\?xml|\/?[a-z][a-z0-9:-]*(?:\s|\/?>))/i.test(text) &&
        !/^\s*(?:https?|file|javascript|data):/i.test(text) && !text.startsWith('%PDF-')
    }
  }
}

export function decodeFile(name: string, type: z.infer<typeof mime>, encoded: string) {
  checkName(name, type)
  if (!content.safeParse(encoded).success) fail(422, 'INVALID_ATTACHMENT', '请选择 1 字节至 10 MiB 的本机文件')
  const bytes = Buffer.from(encoded, 'base64')
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== encoded || !matches(bytes, type)) {
    fail(422, 'INVALID_ATTACHMENT', '请核对文件类型、规范 base64 编码及 10 MiB 上限')
  }
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

const metadata = z.object({
  id: z.uuid(), filename, description, mime, role, created_at: z.iso.datetime(), updated_at: z.iso.datetime(),
  archived_at: z.iso.datetime().nullable(), version: z.number().int().positive(),
  bytes: z.number().int().min(1).max(maxBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/),
})

export function verifyAttachments(db: DatabaseSync, reject: (message: string) => never) {
  for (const row of db.prepare('SELECT * FROM attachments').iterate()) {
    try {
      const item = metadata.parse(row)
      const decoded = decodeFile(item.filename, item.mime, String(row.content_base64))
      if (decoded.bytes.length === item.bytes && decoded.sha256 === item.sha256) continue
    } catch {
      // Use the same portable error for backups and single-project files.
    }
    reject('附件元数据、格式、长度或 SHA-256 校验失败')
  }
}
