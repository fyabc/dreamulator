import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import AtlasIcon from './AtlasIcon'

/** Small help button with a hover/focus tooltip. */
export default function HoverHelp({ label, children, align = 'left', above = false, textTrigger = false }: {
  label: string
  children: ReactNode
  align?: 'left' | 'right'
  above?: boolean | 'auto'
  textTrigger?: boolean
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const tooltip = useRef<HTMLSpanElement>(null)
  const [placeAbove, setPlaceAbove] = useState(false)
  useLayoutEffect(() => {
    const tip = tooltip.current
    const anchor = tip?.parentElement
    if (!open || above !== 'auto' || !tip || !anchor) return
    let bottom = window.innerHeight
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowY !== 'visible') {
        bottom = Math.min(bottom, parent.getBoundingClientRect().bottom)
      }
    }
    setPlaceAbove(anchor.getBoundingClientRect().bottom + tip.offsetHeight + 4 > bottom)
  }, [open, above])
  const showAbove = above === 'auto' ? placeAbove : above
  return (
    <span className="relative inline-flex"
      onPointerEnter={event => { if (event.pointerType === 'mouse') setOpen(true) }}
      onPointerLeave={event => { if (event.pointerType === 'mouse') setOpen(false) }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false)
      }}>
      <button type="button" aria-label={label} aria-expanded={open} aria-describedby={open ? id : undefined}
        onClick={() => setOpen(value => !value)}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setOpen(true) }}
        onKeyDown={event => {
          if (event.key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
          }
        }}
        className={textTrigger
          ? 'cursor-help rounded underline decoration-dotted underline-offset-4 focus-visible:outline focus-visible:outline-neon-cyan'
          : 'inline-grid size-5 place-items-center rounded text-gray-400 hover:text-neon-cyan focus-visible:text-neon-cyan focus-visible:outline focus-visible:outline-2 focus-visible:outline-neon-cyan'}>
        {textTrigger ? label : <AtlasIcon name="help" className="size-3.5" />}
      </button>
      {open && <span ref={tooltip} id={id} role="tooltip" className={`absolute z-50 w-64 rounded border border-space-border bg-space-panel px-2.5 py-2 text-xs font-normal leading-relaxed text-gray-200 shadow-xl ${showAbove ? 'bottom-full mb-1' : 'top-full mt-1'} ${align === 'right' ? 'right-0' : 'left-0'}`}>
        {children}
      </span>}
    </span>
  )
}
