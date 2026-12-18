import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getPageGeneration,
  RequestError,
  setAuthExpiredHandler,
  setPageGeneration,
  setRestoredHandler,
} from '../src/client/api'
import { buildHash, parseHash } from '../src/client/router'
import { mergePagedItems } from '../src/client/v04/types'
import { downloadProjectExport, importProjectBinary } from '../src/client/v05/api'
import {
  formatBytes,
  friendlyAttachmentError,
  friendlyTransferError,
  MAX_ATTACHMENT_BYTES,
  stripDataUrlPrefix,
  validateAttachmentFile,
  validateAttachmentFilename,
} from '../src/client/v05/types'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  setPageGeneration(undefined)
  setAuthExpiredHandler(undefined)
  setRestoredHandler(undefined)
  vi.restoreAllMocks()
})

describe('V0.5 attachment validation helpers', () => {
  it('accepts all five supported attachment types within 1 B to 10 MiB', () => {
    expect(validateAttachmentFile({ name: 'map.png', size: 1, type: 'image/png' }, 'attachment')).toEqual({ ok: true, mime: 'image/png' })
    expect(validateAttachmentFile({ name: 'hero.jpg', size: MAX_ATTACHMENT_BYTES, type: 'image/jpeg' }, 'avatar')).toEqual({ ok: true, mime: 'image/jpeg' })
    expect(validateAttachmentFile({ name: 'cover.webp', size: 4096, type: 'image/webp' }, 'cover')).toEqual({ ok: true, mime: 'image/webp' })
    expect(validateAttachmentFile({ name: 'lore.pdf', size: 2048, type: 'application/pdf' }, 'attachment')).toEqual({ ok: true, mime: 'application/pdf' })
    expect(validateAttachmentFile({ name: 'notes.txt', size: 12, type: 'text/plain' }, 'attachment')).toEqual({ ok: true, mime: 'text/plain' })
    expect(validateAttachmentFile({ name: 'fallback.txt', size: 12, type: '' }, 'attachment')).toEqual({ ok: true, mime: 'text/plain' })
  })

  it('rejects empty, oversized, mismatched, non-image slot, and unsafe filenames', () => {
    expect(validateAttachmentFile({ name: 'zero.png', size: 0, type: 'image/png' }, 'attachment').ok).toBe(false)
    expect(validateAttachmentFile({ name: 'huge.png', size: MAX_ATTACHMENT_BYTES + 1, type: 'image/png' }, 'attachment').ok).toBe(false)
    expect(validateAttachmentFile({ name: 'doc.pdf', size: 100, type: 'application/pdf' }, 'avatar').ok).toBe(false)
    expect(validateAttachmentFile({ name: 'notes.txt', size: 100, type: 'text/plain' }, 'cover').ok).toBe(false)
    expect(validateAttachmentFile({ name: 'fake.png', size: 100, type: 'application/pdf' }, 'attachment').ok).toBe(false)
    expect(validateAttachmentFile({ name: 'script.svg', size: 100, type: 'image/svg+xml' }, 'attachment').ok).toBe(false)
    expect(validateAttachmentFilename('../secret.png')).not.toBeNull()
    expect(validateAttachmentFilename('CON.png')).not.toBeNull()
    expect(validateAttachmentFilename('bad.')).not.toBeNull()
    expect(validateAttachmentFilename('ok-file.png')).toBeNull()
  })

  it('strips data URL prefix and whitespace from Base64 strings', () => {
    expect(stripDataUrlPrefix('data:text/plain;base64,SGVs\nbG8=')).toBe('SGVsbG8=')
    expect(stripDataUrlPrefix('SGVsbG8=')).toBe('SGVsbG8=')
    expect(formatBytes(1024 * 1024)).toBe('1.00 MiB')
  })

  it('produces actionable plain-text Chinese guidance for transfer and attachment codes', () => {
    const limit = friendlyTransferError('PROJECT_TRANSFER_LIMIT', '超过 128 MiB', false)
    expect(limit.suggestBackup).toBe(true)
    expect(limit.hint).toContain('整库备份')

    const refErr = friendlyTransferError('INVALID_PROJECT_REFERENCE', '文档引用失效', false)
    expect(refErr.suggestBackup).toBe(true)

    expect(friendlyAttachmentError('ATTACHMENT_SLOT_TAKEN', '')).toContain('刷新')
    expect(friendlyAttachmentError('OWNER_ARCHIVED', '')).toContain('回收站')
  })
})

describe('V0.5 raw binary transfer client', () => {
  it('sends raw Blob with application/octet-stream, write header, and generation header', async () => {
    setPageGeneration('gen-1')
    const blob = new Blob(['{"application":"omniloom"}'], { type: 'application/json' })
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('/api/projects/import')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      const headers = new Headers(init?.headers)
      expect(headers.get('content-type')).toBe('application/octet-stream')
      expect(headers.get('x-omniloom-write')).toBe('1')
      expect(headers.get('x-omniloom-generation')).toBe('gen-1')
      expect(init?.body).toBe(blob)
      return new Response(JSON.stringify({
        projectId: 'p-new',
        mainBranchId: 'b-main',
        name: '新世界',
        schemaVersion: 9,
        counts: { entities: 2, documents: 3, events: 1, attachments: 4 },
      }), {
        status: 201,
        headers: {
          'content-type': 'application/json',
          'x-omniloom-generation': 'gen-1',
        },
      })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const result = await importProjectBinary(blob)
    expect(result.projectId).toBe('p-new')
    expect(result.counts.attachments).toBe(4)
    expect(getPageGeneration()).toBe('gen-1')
  })

  it('notifies restored handler on 409 RESTORED and distinguishes 401 vs 403', async () => {
    setPageGeneration('gen-old')
    const restoredSpy = vi.fn()
    const authSpy = vi.fn()
    setRestoredHandler(restoredSpy)
    setAuthExpiredHandler(authSpy)

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 'RESTORED',
      message: '数据库已恢复',
    }), { status: 409, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    await expect(importProjectBinary(new Blob(['{}']))).rejects.toMatchObject({ code: 'RESTORED' })
    expect(restoredSpy).toHaveBeenCalledTimes(1)
    expect(authSpy).not.toHaveBeenCalled()

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 'PUBLIC_MODE_DISABLED',
      message: '公网禁用',
    }), { status: 403, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    await expect(importProjectBinary(new Blob(['{}']))).rejects.toMatchObject({ code: 'PUBLIC_MODE_DISABLED' })
    expect(authSpy).not.toHaveBeenCalled()

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 'AUTH_REQUIRED',
      message: '请登录',
    }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    await expect(importProjectBinary(new Blob(['{}']))).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(authSpy).toHaveBeenCalledTimes(1)
  })

  it('never saves error JSON as a world file on failed export and saves valid stream on 200', async () => {
    setPageGeneration('gen-1')
    const saveBlob = vi.fn()
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      code: 'PROJECT_TRANSFER_LIMIT',
      message: '超过 128 MiB',
    }), { status: 413, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

    await expect(downloadProjectExport('world-1', { saveBlob })).rejects.toBeInstanceOf(RequestError)
    expect(saveBlob).not.toHaveBeenCalled()

    globalThis.fetch = vi.fn(async () => new Response('{"application":"omniloom","version":7}', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-disposition': 'attachment; filename="omniloom-world-1.json"',
        'content-length': '38',
        'x-omniloom-generation': 'gen-1',
      },
    })) as unknown as typeof fetch

    const ok = await downloadProjectExport('world-1', { saveBlob })
    expect(ok).toEqual({ filename: 'omniloom-world-1.json', bytes: 38 })
    expect(saveBlob).toHaveBeenCalledTimes(1)
  })
})

describe('V0.4 pagination merge and V0.5 attachments route', () => {
  it('merges paginated items past 100 and 50 without duplicates and resets cleanly', () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: `rs-${i + 1}` }))
    const page2 = [{ id: 'rs-100' }, { id: 'rs-101' }, { id: 'rs-102' }]
    const merged = mergePagedItems(page1, page2, true)
    expect(merged).toHaveLength(102)
    expect(merged[100]?.id).toBe('rs-101')
    expect(mergePagedItems(merged, [{ id: 'fresh-1' }], false)).toEqual([{ id: 'fresh-1' }])
  })

  it('parses and builds the attachments workspace hash route', () => {
    const wid = '11111111-1111-4111-8111-111111111111'
    const route = parseHash(`#/world/${wid}/attachments`)
    expect(route).toEqual({ kind: 'world', worldId: wid, inner: { section: 'attachments' } })
    expect(buildHash(route)).toBe(`#/world/${wid}/attachments`)
  })
})
