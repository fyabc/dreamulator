import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from './AtlasIcon'
import type { HelpTopic } from './map/helpContent'
import useIsDesktop from '../hooks/useIsDesktop'

type Chapter = HelpTopic & { entries: HelpTopic[] }

function matchingChapters(chapters: Chapter[], term: string) {
  if (!term) return chapters
  return chapters.map(chapter => chapter.title.toLowerCase().includes(term) ? chapter : {
    ...chapter, entries: chapter.entries.filter(entry => entry.title.toLowerCase().includes(term)),
  }).filter(chapter => chapter.entries.length)
}

export function HelpContents({ chapters, page }: { chapters: Chapter[]; page: RefObject<HTMLDivElement> }) {
  const { t } = useTranslation('help')
  const { hash, key } = useLocation()
  const desktop = useIsDesktop()
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLElement>(null)
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState('start')
  const term = query.trim().toLowerCase()
  const current = chapters.find(c => c.id === active || c.entries.some(e => e.id === active)) ?? chapters[0]

  // Browser history and links move reading focus. Scrolling updates only the
  // outline, so Back still returns to the previous explicit navigation.
  useEffect(() => {
    const root = page.current
    if (!root) return
    const headings = Array.from(root.querySelectorAll<HTMLElement>('article [data-help-heading]'))
    const target = headings.find(h => h.id === hash.slice(1))
    const id = target?.id ?? 'start'
    setActive(id)
    setOpen(false)
    setQuery('')
    setExpanded(chapters.find(c => c.id === id || c.entries.some(e => e.id === id))?.id ?? null)
    if (target) {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'start' })
    } else root.scrollTop = 0

    let previous = root.scrollTop
    const track = () => {
      if (previous === root.scrollTop) return
      previous = root.scrollTop
      const line = root.getBoundingClientRect().top + (trigger.current?.offsetHeight || 0) + 32
      let visible = headings[0]
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top > line) break
        visible = heading
      }
      const atEnd = previous + root.clientHeight >= root.scrollHeight - 1
      setActive(atEnd ? headings[headings.length - 1].id : visible.id)
    }
    root.addEventListener('scroll', track)
    return () => root.removeEventListener('scroll', track)
  }, [chapters, hash, key, page])

  useLayoutEffect(() => { setExpanded(current.id) }, [current.id])
  useLayoutEffect(() => {
    const nav = list.current
    if (term || !nav || (!open && !desktop)) return
    // Opening a different chapter should keep its toggle in view, even if
    // the previous chapter collapsed far above it.
    const item = expanded === current.id
      ? nav.querySelector<HTMLElement>('[aria-current]')
      : nav.querySelector<HTMLElement>('[aria-expanded="true"]')
    if (!item) return
    const bounds = nav.getBoundingClientRect()
    const rect = item.getBoundingClientRect()
    if (rect.top < bounds.top) nav.scrollTop += rect.top - bounds.top
    else if (rect.bottom > bounds.bottom) nav.scrollTop += rect.bottom - bounds.bottom
  }, [active, current.id, expanded, desktop, open, term])

  const visible = matchingChapters(chapters, term)
  const dismiss = () => {
    setOpen(false)
    trigger.current?.focus()
  }

  return <aside className="sticky top-0 z-10 bg-space-bg py-1 lg:top-6 lg:self-start lg:py-0"
    onBlur={event => {
      if (!desktop && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !desktop && open) {
        event.preventDefault()
        dismiss()
      }
    }}>
    <button ref={trigger} type="button" aria-expanded={open} aria-controls="help-contents"
      onClick={() => setOpen(!open)}
      className="flex h-11 w-full items-center gap-3 rounded-lg border border-space-border bg-space-panel px-3 text-sm lg:hidden">
      <span className="shrink-0 font-semibold">{t('start.contents')}</span>
      <span className="ml-auto truncate text-neon-cyan">{current.title}</span>
      <AtlasIcon name="chevronDown" className={`size-4 ${open ? 'rotate-180' : ''}`} />
    </button>
    {!desktop && open && <div aria-hidden="true" className="fixed inset-0 -z-10 bg-black/30" onPointerDown={dismiss} />}
    <div id="help-contents" className={`${open ? 'flex' : 'hidden'} absolute inset-x-0 top-full max-h-[65dvh] flex-col gap-3 rounded-xl border border-space-border bg-space-panel p-3 shadow-xl lg:static lg:flex lg:max-h-[calc(100dvh-3rem)] lg:rounded-none lg:border-0 lg:border-r lg:bg-transparent lg:p-0 lg:pr-4 lg:shadow-none`}>
      <h2 className="hidden text-sm font-semibold text-gray-100 lg:block">{t('start.contents')}</h2>
      <label className="relative flex items-center">
        <AtlasIcon name="search" className="pointer-events-none absolute left-3 size-4 text-gray-400" />
        <input type="search" aria-label={t('start.search')} placeholder={t('start.search')} value={query}
          onChange={event => setQuery(event.target.value)}
          className="atlas-field w-full !pl-9 text-base lg:text-sm" />
      </label>
      <nav ref={list} aria-label={t('start.contents')} className="min-h-0 overflow-y-auto overscroll-contain">
        {!visible.length && <p role="status" className="px-2 py-4 text-sm text-gray-400">{t('start.noResults')}</p>}
        <ul className="space-y-0.5">
          {visible.map(({ id, title, entries }) => {
            const show = !!term || expanded === id
            const selected = current.id === id
            return <li key={id}>
              <div className={`flex items-center rounded-lg ${selected ? 'bg-neon-cyan/10 text-neon-cyan' : 'text-gray-200 hover:bg-space-surface'}`}>
                <Link to={{ hash: '#' + id }} aria-current={id === active || (selected && !show) ? 'location' : undefined}
                  className="flex min-h-11 min-w-0 flex-1 items-center py-1.5 pl-3 text-sm font-medium lg:min-h-8">{title}</Link>
                {!term && <button type="button" aria-expanded={show} aria-controls={'topics-' + id}
                  aria-label={t(show ? 'start.collapse' : 'start.expand', { title })}
                  className="grid size-11 shrink-0 place-items-center rounded-lg text-gray-400 hover:text-neon-cyan lg:size-8"
                  onClick={() => setExpanded(show ? null : id)}>
                  <AtlasIcon name="chevronDown" className={`size-4 ${show ? '' : '-rotate-90'}`} />
                </button>}
              </div>
              <ul id={'topics-' + id} hidden={!show} className="my-1 ml-4 border-l border-space-border">
                {entries.map(entry => <li key={entry.id}>
                  <Link to={{ hash: '#' + entry.id }} aria-current={entry.id === active ? 'location' : undefined}
                    className={`-ml-px flex min-h-10 items-center border-l-2 px-3 py-1 text-sm leading-5 hover:text-white lg:min-h-8 ${entry.id === active ? 'border-neon-cyan text-neon-cyan' : 'border-transparent text-gray-400'}`}>
                    {entry.title}
                  </Link>
                </li>)}
              </ul>
            </li>
          })}
        </ul>
      </nav>
    </div>
  </aside>
}
