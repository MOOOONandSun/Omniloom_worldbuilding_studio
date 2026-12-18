import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export function Help({ title, children }: { title: string; children: string }) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const [open, show] = useState(false)
  const tip = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    function position() {
      if (!button.current || !tip.current) return
      const r = button.current.getBoundingClientRect(), box = tip.current
      box.style.left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 24, r.left - 10)) + 'px'
      box.style.top = Math.max(8, Math.min(innerHeight - box.offsetHeight - 10, r.bottom + 8 + box.offsetHeight > innerHeight ? r.top - box.offsetHeight - 8 : r.bottom + 8)) + 'px'
    }
    const outside = (e: Event) => { if (!button.current?.contains(e.target as Node) && !tip.current?.contains(e.target as Node)) show(false) }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') show(false) }
    position()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  return <><button type="button" ref={button} aria-label={title + '帮助'} className="help"
    aria-expanded={open} aria-describedby={open ? id : undefined}
    onMouseEnter={() => show(true)} onMouseLeave={() => { if (document.activeElement !== button.current) show(false) }}
    onFocus={() => show(true)} onBlur={() => show(false)} onClick={() => show(true)}>?</button>
    {open && createPortal(<span className="tip" ref={tip} role="tooltip" id={id}>{children}</span>, document.body)}</>
}

export interface ConfirmRequest {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  onConfirm: () => void
  onCancel?: () => void
}

export function ConfirmDialog({ request, onClose }: { request?: ConfirmRequest; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (request && !el.open) el.showModal()
    else if (!request && el.open) el.close()
  }, [request])
  return <dialog ref={ref} onCancel={e => {
    e.preventDefault()
    request?.onCancel?.()
    onClose()
  }}>
    {request && <>
      <h2>{request.title}</h2>
      <p>{request.message}</p>
      <div className="wrap">
        <button type="button" className="primary" onClick={() => {
          const action = request.onConfirm
          onClose()
          action()
        }}>{request.confirmLabel ?? '确认'}</button>
        <button type="button" onClick={() => {
          const cancel = request.onCancel
          onClose()
          cancel?.()
        }}>{request.cancelLabel ?? '取消'}</button>
      </div>
    </>}
  </dialog>
}

const labels = new WeakMap<object, Map<string, string>>()
export function distinguish(rows: { id: string; label: string }[], id: string) {
  let names = labels.get(rows)
  if (!names) {
    names = new Map<string, string>()
    const groups = new Map<string, string[]>()
    for (const row of rows) {
      if (!groups.has(row.label)) groups.set(row.label, [])
      groups.get(row.label)!.push(row.id)
    }
    for (const [label, ids] of groups) {
      ids.sort().forEach((key, i) => names!.set(key, label + (ids.length > 1 ? '（同名 ' + (i + 1) + '）' : '')))
    }
    labels.set(rows, names)
  }
  return names.get(id) ?? '不可用'
}

const presets: Record<string, [string, string]> = {
  角色: ['身份、外貌、愿望', 'M15 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M3 21a8 7 0 0 1 16 0M19 8v6m-3-3h6'],
  国家: ['首都、政体、语言', 'M5 22V3m0 1c6-5 8 5 15 0v11c-7 5-9-5-15 0'],
  城市: ['位置、地标、居民', 'M2 21h20M4 21V9h6v12m0-15 9-4v19M14 8h1m-1 4h1m-1 4h1'],
  种族: ['特征、习俗、栖息地', 'M12 21V11C2 11 3 4 3 3c7 0 9 4 9 8 0-6 5-8 9-8 0 6-4 8-9 8M4 15q5 0 8 5 3-5 8-5'],
}
export const hint = (category: string) => Object.hasOwn(presets, category) ? presets[category]![0] : '起源、特点、用途'
export function Categories({ names, start, disabled }: { names: string[]; start: (category: string) => void; disabled?: boolean }) {
  const choices = [...new Set([...Object.keys(presets), ...names]), '']
  return <section className="choices">
    <h2>从哪里开始？ <Help title="类别">类别把相似的资料放在一起。比如创建“途径”，以后就可以继续添加不同途径。</Help></h2>
    <div className="tiles">{choices.map(name => <button key={name} type="button" disabled={disabled} onClick={() => start(name)}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={Object.hasOwn(presets, name) ? presets[name]![1] : name ? 'M12 2 2 8l10 6 10-6ZM2 13l10 6 10-6' : 'M12 4v16M4 12h16'} /></svg>
      <b>{name ? '创建' + name : '自定义类别'}</b><small>{name ? hint(name) : '例如途径、组织'}</small>
    </button>)}</div>
  </section>
}
