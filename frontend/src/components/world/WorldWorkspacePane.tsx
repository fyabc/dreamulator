import { useEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

/** Dock a work panel beside the same world view on desktop and below it on mobile. */
export function WorldWorkspacePane({ id, title, open, close, children }: {
  id: string
  title: string
  open: boolean
  close: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (open) closeButton.current?.focus({ preventScroll: true }) }, [open])
  return <aside id={id} hidden={!open} aria-labelledby={`${id}-title`}
    className={`${open ? 'flex' : 'hidden'} max-h-[42dvh] min-w-0 shrink-0 flex-col border-t border-space-border bg-space-panel md:max-h-none md:w-80 md:border-t-0 md:border-l xl:w-96`}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }}>
    <header className="flex shrink-0 items-center justify-between gap-2 border-b border-space-border px-3 py-1.5">
      <h2 id={`${id}-title`} className="text-sm font-semibold">{title}</h2>
      <button ref={closeButton} type="button" onClick={close} className="atlas-tool-button text-xs">{t('action.close')}</button>
    </header>
    {children}
  </aside>
}
