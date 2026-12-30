import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getPageGeneration,
  RequestError,
  setAuthExpiredHandler,
  setPageGeneration,
  setRestoredHandler,
} from '../src/client/api'
import { buildHash, parseHash } from '../src/client/router'
import { friendlyAttachmentError, friendlyTransferError } from '../src/client/v05/types'
import {
  confirmBackupDelete,
  emptyAttachmentTrash,
  emptyWorldTrash,
  fetchWorldTrash,
  previewAttachmentTrash,
  previewBackupDelete,
  previewTrashItem,
  previewWorldTrash,
  purgeAttachment,
  purgeTrashItem,
  purgeWorldTrash,
} from '../src/client/v11/api'
import {
  extractErrorCounts,
  formatCountsSummary,
  formatErrorWithCounts,
  formatPurgedSummary,
  sumTrashCounts,
  type TrashPreview,
} from '../src/client/v11/types'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  setPageGeneration(undefined)
  setAuthExpiredHandler(undefined)
  setRestoredHandler(undefined)
  vi.restoreAllMocks()
})

describe('V1.1 lifecycle formatting, routing, and error helpers', () => {
  it('formats known reason counts in Chinese and falls back safely for unknown keys', () => {
    expect(formatCountsSummary({ facts: 3, acceptedRuns: 1, ignoredZero: 0, futureKey: 2 }))
      .toBe('历史事实 3 · 已采纳推演运行 1 · futureKey 2')
    expect(formatCountsSummary(undefined)).toBe('')
  })

  it('formats purged category summaries and sums trash preview groups', () => {
    expect(formatPurgedSummary({ document: 2, map: 1, layer: 0, attachment: 3 }))
      .toBe('自由文档 2 · 历史地图 1 · 附件与图片 3')

    const preview: TrashPreview = {
      token: 'tok-1',
      counts: {
        document: { total: 2, eligible: 2, blocked: 0, cascade: 0 },
        entity: { total: 2, eligible: 1, blocked: 1, cascade: 0 },
        layer: { total: 1, eligible: 1, blocked: 0, cascade: 1 },
      },
      items: [],
      attachmentBytes: 1024,
      mapImageBytes: 2048,
    }
    expect(sumTrashCounts(preview)).toEqual({
      total: 5,
      eligible: 4,
      blocked: 1,
      cascade: 1,
      totalBytes: 3072,
    })
  })

  it('extracts structured counts from RequestError and normalizes user-facing text', () => {
    const err = new RequestError('TRASH_IN_USE', '资料尚有依赖', {
      code: 'TRASH_IN_USE',
      counts: { facts: 2, archivedBranch: 1, zeroVal: 0 },
    }, 409)
    expect(extractErrorCounts(err)).toEqual({ facts: 2, archivedBranch: 1 })
    const msg = formatErrorWithCounts(err, false)
    expect(msg).toContain('历史事实 2')
    expect(msg).toContain('所属世界线在回收站中')
  })

  it('parses and builds the world trash workspace hash route', () => {
    const wid = '11111111-1111-4111-8111-111111111111'
    const route = parseHash(`#/world/${wid}/trash`)
    expect(route).toEqual({ kind: 'world', worldId: wid, inner: { section: 'trash' } })
    expect(buildHash(route)).toBe(`#/world/${wid}/trash`)
  })

  it('reflects V1.1 v1–v8 import hints and backup/purge error guidance', () => {
    const imp = friendlyTransferError('INVALID_PROJECT_IMPORT', 'bad json', false)
    expect(imp.hint).toContain('v1–v8')

    expect(friendlyTransferError('UNSAFE_BACKUP', '', false).hint).toContain('非标准目录')
    expect(friendlyTransferError('BACKUP_DELETE_FAILED', '', false).hint).toContain('刷新备份列表')
    expect(friendlyTransferError('PURGE_STALE', '', false).hint).toContain('预览')
    expect(friendlyAttachmentError('ATTACHMENT_NOT_ARCHIVED', '')).toContain('回收站')
  })
})

describe('V1.1 lifecycle API client contracts', () => {
  it('omits projectId when emptying all world trash and includes it for single-world purge', async () => {
    setPageGeneration('gen-v11')
    const calls: Array<{ url: string; method?: string; body: unknown; contentType: string | null }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        contentType: headers.get('content-type'),
      })
      return new Response(JSON.stringify({ projects: [], token: 't-1', confirm: '清空世界观回收站', purged: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-omniloom-generation': 'gen-v11' },
      })
    }) as unknown as typeof fetch

    await previewWorldTrash()
    await previewWorldTrash('proj-1')
    await purgeWorldTrash({ token: 't-all', confirm: '清空世界观回收站' })
    await purgeWorldTrash({ projectId: 'proj-1', token: 't-one', confirm: '彻底删除世界观' })

    expect(calls[0]).toEqual({ url: '/api/projects/trash/preview', method: 'POST', body: {}, contentType: 'application/json' })
    expect(calls[1]).toEqual({ url: '/api/projects/trash/preview', method: 'POST', body: { projectId: 'proj-1' }, contentType: 'application/json' })
    expect(calls[2]).toEqual({ url: '/api/projects/trash/purge', method: 'POST', body: { token: 't-all', confirm: '清空世界观回收站' }, contentType: 'application/json' })
    expect('projectId' in (calls[2]?.body as Record<string, unknown>)).toBe(false)
    expect(calls[3]).toEqual({ url: '/api/projects/trash/purge', method: 'POST', body: { projectId: 'proj-1', token: 't-one', confirm: '彻底删除世界观' }, contentType: 'application/json' })
  })

  it('sends exact world trash preview, single purge, and batch empty payloads', async () => {
    setPageGeneration('gen-w1')
    const calls: Array<{ url: string; method?: string; body: unknown }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      return new Response(JSON.stringify({ token: 'tok-w', counts: {}, items: [], attachmentBytes: 0, mapImageBytes: 0, purged: {}, skipped: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-omniloom-generation': 'gen-w1' },
      })
    }) as unknown as typeof fetch

    await fetchWorldTrash('/w-1')
    await previewTrashItem('/w-1', 'document', 'd-1')
    await purgeTrashItem('/w-1', 'document', 'd-1', 'tok-d1')
    await emptyWorldTrash('/w-1', 'tok-all')

    expect(calls[0]).toEqual({ url: '/api/projects/w-1/trash', method: 'GET', body: undefined })
    expect(calls[1]).toEqual({ url: '/api/projects/w-1/trash/preview', method: 'POST', body: { kind: 'document', id: 'd-1' } })
    expect(calls[2]).toEqual({ url: '/api/projects/w-1/trash/purge', method: 'POST', body: { kind: 'document', id: 'd-1', token: 'tok-d1', confirm: '彻底删除' } })
    expect(calls[3]).toEqual({ url: '/api/projects/w-1/trash/empty', method: 'POST', body: { token: 'tok-all', confirm: '清空回收站' } })
  })

  it('sends bodyless DELETE with expectedVersion for attachment purge and scoped filters for attachment trash empty', async () => {
    setPageGeneration('gen-a1')
    const calls: Array<{ url: string; method?: string; body: unknown; contentType: string | null; write: string | null; gen: string | null }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
        contentType: headers.get('content-type'),
        write: headers.get('x-omniloom-write'),
        gen: headers.get('x-omniloom-generation'),
      })
      return new Response(JSON.stringify({ id: 'att-1', purged: 1, releasedBytes: 512, count: 1, token: 'tok-att' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-omniloom-generation': 'gen-a1' },
      })
    }) as unknown as typeof fetch

    await purgeAttachment('/w-1', 'att-1', 4)
    await previewAttachmentTrash('/w-1', { ownerType: 'world', ownerId: 'should-omit', role: 'cover' })
    await emptyAttachmentTrash('/w-1', { ownerType: 'entity', ownerId: 'e-1', role: 'avatar' }, 'tok-att')

    expect(calls[0]).toEqual({
      url: '/api/projects/w-1/v05/attachments/att-1?expectedVersion=4',
      method: 'DELETE',
      body: undefined,
      contentType: null,
      write: '1',
      gen: 'gen-a1',
    })
    expect(calls[1]).toMatchObject({
      url: '/api/projects/w-1/v05/attachments/trash/preview',
      method: 'POST',
      body: { ownerType: 'world', role: 'cover' },
      contentType: 'application/json',
    })
    expect(calls[2]).toMatchObject({
      url: '/api/projects/w-1/v05/attachments/trash/empty',
      method: 'POST',
      body: { ownerType: 'entity', ownerId: 'e-1', role: 'avatar', token: 'tok-att', confirm: '清空附件回收站' },
      contentType: 'application/json',
    })
  })

  it('sends GET for backup delete-preview and JSON-body DELETE for confirmBackupDelete, honoring RESTORED and 401 hooks', async () => {
    setPageGeneration('gen-b1')
    const calls: Array<{ url: string; method?: string; body: unknown; contentType: string | null; write: string | null }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        contentType: headers.get('content-type'),
        write: headers.get('x-omniloom-write'),
      })
      return new Response(JSON.stringify({ id: 'bk-1', backup: null, unreadable: true, files: ['bad.bin'], bytes: 12, token: 'tok-bk', deleted: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-omniloom-generation': 'gen-b1' },
      })
    }) as unknown as typeof fetch

    await previewBackupDelete('bk-1')
    await confirmBackupDelete('bk-1', 'tok-bk')

    expect(calls[0]).toEqual({
      url: '/api/backups/bk-1/delete-preview',
      method: 'GET',
      body: undefined,
      contentType: null,
      write: null,
    })
    expect(calls[1]).toEqual({
      url: '/api/backups/bk-1',
      method: 'DELETE',
      body: { confirm: '删除备份', token: 'tok-bk' },
      contentType: 'application/json',
      write: '1',
    })
    expect(getPageGeneration()).toBe('gen-b1')

    const restoredSpy = vi.fn()
    const authSpy = vi.fn()
    setRestoredHandler(restoredSpy)
    setAuthExpiredHandler(authSpy)

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'RESTORED', message: '已恢复' }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch
    await expect(confirmBackupDelete('bk-1', 'tok-bk')).rejects.toMatchObject({ code: 'RESTORED' })
    expect(restoredSpy).toHaveBeenCalledTimes(1)
    expect(authSpy).not.toHaveBeenCalled()

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ code: 'AUTH_REQUIRED', message: '未登录' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch
    await expect(previewBackupDelete('bk-1')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    expect(authSpy).toHaveBeenCalledTimes(1)
  })
})
