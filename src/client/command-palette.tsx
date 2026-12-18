import { useEffect, useId, useMemo, useRef, useState } from 'react'

export interface CommandItem {
  id: string
  group: string
  label: string
  meta?: string
  keywords?: string
  shortcut?: string
  action: () => void
}

export function CommandPalette({
  open,
  onClose,
  items,
  placeholder = '搜索资料、视图或快速操作…',
}: {
  open: boolean
  onClose: () => void
  items: CommandItem[]
  placeholder?: string
}) {
  const listId = useId()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items.slice(0, 40)
    return items.filter(item =>
      item.label.toLowerCase().includes(q)
      || (item.meta && item.meta.toLowerCase().includes(q))
      || (item.group && item.group.toLowerCase().includes(q))
      || (item.keywords && item.keywords.toLowerCase().includes(q)),
    ).slice(0, 40)
  }, [items, query])

  const safeIndex = filtered.length ? Math.min(index, filtered.length - 1) : 0

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (open) {
      setQuery('')
      setIndex(0)
      if (!el.open) el.showModal()
      requestAnimationFrame(() => inputRef.current?.focus())
    } else if (el.open) {
      el.close()
    }
  }, [open])

  useEffect(() => {
    setIndex(0)
  }, [query])

  useEffect(() => {
    if (!open || !filtered.length) return
    const activeEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [open, safeIndex, filtered.length])

  function runSelected(item?: CommandItem) {
    if (!item) return
    onClose()
    item.action()
  }

  const activeOptionId = filtered[safeIndex] ? `${listId}-opt-${safeIndex}` : undefined

  return <dialog
    ref={dialogRef}
    className="cmd-dialog"
    aria-label="快速跳转与指令"
    onCancel={e => { e.preventDefault(); onClose() }}
    onClick={e => { if (e.target === dialogRef.current) onClose() }}
  >
    <div className="cmd-shell" onKeyDown={e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setIndex(prev => filtered.length ? (Math.min(prev, filtered.length - 1) + 1) % filtered.length : 0)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setIndex(prev => filtered.length ? (Math.min(prev, filtered.length - 1) - 1 + filtered.length) % filtered.length : 0)
      } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
        e.preventDefault()
        runSelected(filtered[safeIndex])
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }}>
      <div className="cmd-head">
        <svg className="cmd-search-icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7" /><path d="m20 20-3.8-3.8" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={activeOptionId}
          className="cmd-input"
          placeholder={placeholder}
          value={query}
          onChange={e => setQuery(e.target.value)}
          aria-label="搜索命令或资料"
        />
        <kbd>Esc</kbd>
      </div>
      <div id={listId} ref={listRef} className="cmd-list" role="listbox" aria-label="匹配结果">
        {filtered.length ? filtered.map((item, idx) => {
          const prevGroup = idx > 0 ? filtered[idx - 1]!.group : ''
          const showGroup = item.group !== prevGroup
          return <div key={item.id}>
            {showGroup && <div className="cmd-group">{item.group}</div>}
            <button
              id={`${listId}-opt-${idx}`}
              type="button"
              role="option"
              aria-selected={idx === safeIndex}
              className={'cmd-item' + (idx === safeIndex ? ' active' : '')}
              onMouseEnter={() => setIndex(idx)}
              onClick={() => runSelected(item)}
            >
              <span className="cmd-item-label">{item.label}</span>
              {item.meta && <span className="cmd-item-meta">{item.meta}</span>}
              {item.shortcut && <kbd>{item.shortcut}</kbd>}
            </button>
          </div>
        }) : <div className="cmd-empty">没有匹配项</div>}
      </div>
      <div className="cmd-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span><kbd>↵</kbd> 打开</span>
        <span><kbd>Esc</kbd> 关闭</span>
      </div>
    </div>
  </dialog>
}
