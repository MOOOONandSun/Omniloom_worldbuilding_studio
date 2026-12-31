import { Component, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, ErrorInfo, LazyExoticComponent, ReactNode } from 'react'

// Module-level recovery registry:
// 1. React 19 caches rejected promises inside a React.lazy instance permanently.
// 2. Browsers following the HTML ES Module Map spec permanently cache failed fetches for
//    an exact chunk URL in the document. On explicit retry or revisit, we retry normally
//    and, if needed, fall back to a strictly same-origin `/assets/*.js?retry=N` import
//    without ever reloading the page or losing unsaved drafts.
const failedLazyUrlMap = new WeakMap<object, string | null>()
const recoveredLazyCache = new WeakMap<object, unknown>()
let globalRetrySeq = 0

export function extractSameOriginChunkUrl(error: unknown, origin: string): string | null {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const match = raw.match(/https?:\/\/[^\s'"`)]+\.js(?:\?[^\s'"`)]*)?/i)
  if (!match) return null
  try {
    const parsed = new URL(match[0])
    if (parsed.origin !== origin) return null
    if (!parsed.pathname.startsWith('/assets/') || !parsed.pathname.endsWith('.js')) return null
    parsed.search = ''
    return parsed.href
  } catch {
    return null
  }
}

export interface ChunkErrorSummary {
  isChunkError: boolean
  title: string
  detail: string
}

export function classifyChunkLoadError(error: unknown, restoredElsewhere = false): ChunkErrorSummary {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const lower = raw.toLowerCase()
  const isChunkError =
    lower.includes('dynamically imported module') ||
    lower.includes('failed to fetch') ||
    lower.includes('importing a module script failed') ||
    lower.includes('chunkloaderror') ||
    lower.includes('loading chunk') ||
    lower.includes('loading css chunk')

  if (restoredElsewhere) {
    return {
      isChunkError: true,
      title: '服务已更新或数据库已恢复，无法加载该视图模块',
      detail: '你的未保存草稿仍保留在当前页面中。请先核对或复制草稿，再手动刷新工作台，或返回其他已打开的视图。',
    }
  }
  if (isChunkError) {
    return {
      isChunkError: true,
      title: '视图模块加载失败',
      detail: '可能是本地服务刚重启、版本已更新或网络中断。你的当前输入仍保留，可点击「重试加载」重新拉取该视图，不会自动刷新整页。',
    }
  }
  return {
    isChunkError: false,
    title: '视图渲染遇到异常',
    detail: raw || '请尝试重试加载或返回工作台概览，未保存的输入仍保留在页面中。',
  }
}

interface BoundaryProps {
  label: string
  resetKey: string
  hidden?: boolean
  hasUnsaved?: boolean
  restoredElsewhere?: boolean
  backLabel?: string
  onBack?: () => void
  onErrorCaught?: (error: unknown) => void
  onRetry: () => void
  children: ReactNode
}

interface BoundaryState {
  error: unknown
}

export class ViewErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error }
  }

  override componentDidCatch(error: Error, _info: ErrorInfo) {
    this.props.onErrorCaught?.(error)
  }

  override componentDidUpdate(prevProps: BoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null })
    }
  }

  override render() {
    if (this.state.error === null) return this.props.children
    if (this.props.hidden) return null
    const summary = classifyChunkLoadError(this.state.error, this.props.restoredElsewhere)
    return <section className="lazy-view-error" role="alert" aria-label={this.props.label + '加载失败'}>
      <h3>{this.props.label} · {summary.title}</h3>
      <p>{summary.detail}</p>
      {this.props.hasUnsaved && (
        <p className="lazy-view-unsaved">当前页面仍有未保存的草稿，已完整保留。如需刷新整页，请先返回保存或复制草稿。</p>
      )}
      <div className="wrap">
        <button
          type="button"
          className="primary"
          onClick={() => {
            this.setState({ error: null })
            this.props.onRetry()
          }}
        >
          重试加载
        </button>
        {this.props.onBack && (
          <button type="button" onClick={this.props.onBack}>
            {this.props.backLabel ?? '返回世界概览'}
          </button>
        )}
        <button type="button" className="quiet" onClick={() => window.location.reload()}>
          {this.props.hasUnsaved ? '放弃草稿并刷新整页' : '手动刷新页面'}
        </button>
      </div>
    </section>
  }
}

function makeRetryLoader<P extends object>(
  retryLoader: () => Promise<{ default: ComponentType<P> }>,
  exportName: string | undefined,
  knownFailedUrl: string | null,
): () => Promise<{ default: ComponentType<P> }> {
  return async () => {
    try {
      return await retryLoader()
    } catch (err) {
      const origin = typeof window !== 'undefined' ? window.location.origin : ''
      const chunkUrl = (origin && (extractSameOriginChunkUrl(err, origin) ?? knownFailedUrl)) || null
      if (!chunkUrl || !exportName) throw err
      const retryUrl = new URL(chunkUrl)
      retryUrl.searchParams.set('retry', String(++globalRetrySeq))
      const mod = await import(/* @vite-ignore */ retryUrl.href) as Record<string, unknown>
      const comp = mod[exportName]
      if (typeof comp !== 'function') throw err
      return { default: comp as ComponentType<P> }
    }
  }
}

function resolveInitialLazy<P extends object>(
  initialComponent: LazyExoticComponent<ComponentType<P>>,
  retryLoader: () => Promise<{ default: ComponentType<P> }>,
  exportName?: string,
): LazyExoticComponent<ComponentType<P>> {
  const cached = recoveredLazyCache.get(initialComponent) as LazyExoticComponent<ComponentType<P>> | undefined
  if (cached) return cached
  if (failedLazyUrlMap.has(initialComponent)) {
    const failedUrl = failedLazyUrlMap.get(initialComponent) ?? null
    const fresh = lazy(makeRetryLoader(retryLoader, exportName, failedUrl))
    failedLazyUrlMap.delete(initialComponent)
    recoveredLazyCache.set(initialComponent, fresh)
    return fresh
  }
  return initialComponent
}

export function LazyViewSlot<P extends object>({
  label,
  initialComponent,
  retryLoader,
  exportName,
  componentProps,
  resetKey = '',
  hidden = false,
  hasUnsaved = false,
  restoredElsewhere = false,
  backLabel,
  onBack,
  silentFallback = false,
}: {
  label: string
  initialComponent: LazyExoticComponent<ComponentType<P>>
  retryLoader: () => Promise<{ default: ComponentType<P> }>
  exportName?: string
  componentProps: P
  resetKey?: string
  hidden?: boolean
  hasUnsaved?: boolean
  restoredElsewhere?: boolean
  backLabel?: string
  onBack?: () => void
  silentFallback?: boolean
}) {
  const [attempt, setAttempt] = useState(0)
  const lastFailedUrlRef = useRef<string | null>(null)
  const [activeComponent, setActiveComponent] = useState<LazyExoticComponent<ComponentType<P>>>(
    () => resolveInitialLazy(initialComponent, retryLoader, exportName),
  )

  useEffect(() => {
    setActiveComponent(() => resolveInitialLazy(initialComponent, retryLoader, exportName))
    setAttempt(0)
  }, [initialComponent, retryLoader, exportName])

  const handleErrorCaught = useCallback((error: unknown) => {
    const origin = typeof window !== 'undefined' ? window.location.origin : ''
    const extracted = origin ? extractSameOriginChunkUrl(error, origin) : null
    if (extracted) lastFailedUrlRef.current = extracted
    recoveredLazyCache.delete(initialComponent)
    failedLazyUrlMap.set(initialComponent, extracted ?? lastFailedUrlRef.current)
  }, [initialComponent])

  const handleRetry = useCallback(() => {
    const knownUrl = failedLazyUrlMap.get(initialComponent) ?? lastFailedUrlRef.current
    const fresh = lazy(makeRetryLoader(retryLoader, exportName, knownUrl))
    failedLazyUrlMap.delete(initialComponent)
    recoveredLazyCache.set(initialComponent, fresh)
    setAttempt(n => n + 1)
    setActiveComponent(() => fresh)
  }, [initialComponent, retryLoader, exportName])

  const ActiveComponent = activeComponent

  return <ViewErrorBoundary
    label={label}
    resetKey={`${resetKey}:${attempt}`}
    hidden={hidden}
    hasUnsaved={hasUnsaved}
    restoredElsewhere={restoredElsewhere}
    backLabel={backLabel}
    onBack={onBack}
    onErrorCaught={handleErrorCaught}
    onRetry={handleRetry}
  >
    <Suspense fallback={silentFallback || hidden ? null : <div className="lazy-view-loading" role="status" aria-live="polite">
      正在加载「{label}」…
    </div>}>
      <ActiveComponent {...componentProps} />
    </Suspense>
  </ViewErrorBoundary>
}
