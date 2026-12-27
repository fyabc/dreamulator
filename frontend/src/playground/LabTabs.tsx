import { useEffect, useRef, useState } from 'react'

const layerTabWidth = 80
const moreControlWidth = 72

/** Select an experiment layer or model with arrow-key navigation. */
export function LabTabs<Value extends string>({ id, label, options, value, onChange, more, disabled }: {
  id: string
  label: string
  options: readonly { value: Value; label: string }[]
  value: Value
  onChange: (value: Value) => void
  disabled?: boolean
  more?: { label: string; title: string }
}) {
  const row = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(320)
  const layerTabs = Boolean(more)
  useEffect(() => {
    if (!layerTabs || options.length <= 2 || !row.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width)
    })
    observer.observe(row.current)
    return () => observer.disconnect()
  }, [layerTabs, options.length])

  const fits = options.length <= Math.max(2, Math.floor(width / layerTabWidth))
  const shown = layerTabs && !fits ? Math.max(1, Math.floor((width - moreControlWidth) / layerTabWidth)) : options.length
  const visible = options.slice(0, shown)
  const active = options.find(option => option.value === value)
  if (active && !visible.includes(active)) visible[visible.length - 1] = active
  const overflow = options.filter(option => !visible.includes(option))

  const selectTab = (next: Value) => {
    onChange(next)
    requestAnimationFrame(() => document.getElementById(`${id}-tab-${next}`)?.focus())
  }
  const tabStyle = layerTabs
    ? 'min-h-9 border-b-2 border-transparent px-3 text-xs font-semibold hover:text-gray-100 aria-selected:border-neon-cyan aria-selected:text-neon-cyan max-md:min-h-11'
    : 'min-h-9 max-md:min-h-11 rounded-lg border border-space-border bg-space-bg px-1.5 text-xs font-medium hover:border-neon-cyan/50 aria-selected:border-neon-cyan/55 aria-selected:bg-neon-cyan/10 aria-selected:text-neon-cyan'
  const listStyle = layerTabs ? 'flex justify-center' : 'grid auto-cols-fr grid-flow-col'

  return <div ref={row} className="flex items-center gap-1.5">
    <div role="tablist" aria-label={label} className={`min-w-0 flex-1 gap-1.5 ${listStyle}`}>
      {visible.map((option, index) => <button key={option.value} type="button" role="tab" id={`${id}-tab-${option.value}`}
        aria-controls={`${id}-panel-${option.value}`} aria-selected={option.value === value} title={option.label}
        disabled={disabled}
        tabIndex={option.value === value ? 0 : -1} onClick={() => onChange(option.value)}
        onKeyDown={event => {
          const count = visible.length
          const next = event.key === 'ArrowRight' ? (index + 1) % count
            : event.key === 'ArrowLeft' ? (index + count - 1) % count
              : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : undefined
          if (next === undefined) return
          event.preventDefault()
          selectTab(visible[next].value)
        }}
        className={`min-w-0 truncate text-center text-gray-300 disabled:cursor-not-allowed disabled:opacity-60 disabled:aria-selected:opacity-100 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-neon-cyan ${tabStyle}`}>
        {option.label}
      </button>)}
    </div>
    {more && overflow.length > 0 && <select aria-label={more.title} disabled={disabled} value="" onChange={event => {
      const next = overflow.find(option => option.value === event.target.value)
      if (next) selectTab(next.value)
    }} className="min-h-9 max-md:min-h-11 w-16 shrink-0 rounded border border-space-border bg-space-surface px-1 text-xs text-gray-200 focus-visible:outline focus-visible:outline-neon-cyan">
      <option value="" disabled>{more.label}</option>
      {overflow.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>}
  </div>
}
