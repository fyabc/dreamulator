import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'

/** Dock a work panel beside the world view on desktop and stack it on narrow screens. */
export function WorldWorkspacePane({ id, title, open, close, closeLabel, side = 'right', navigation, actions, compact = false, children }: {
  id: string
  title: ReactNode
  open: boolean
  close: () => void
  closeLabel?: string
  side?: 'left' | 'right'
  navigation?: ReactNode
  actions?: ReactNode
  compact?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (open) closeButton.current?.focus({ preventScroll: true }) }, [open])
  return <aside id={id} hidden={!open} aria-labelledby={`${id}-title`}
    className={`atlas-workspace-pane ${open ? 'flex' : 'hidden'} max-h-[42dvh] min-w-0 shrink-0 flex-col border-space-border bg-space-panel md:max-h-none md:w-80 xl:w-96 ${side === 'left' ? 'atlas-parameter-pane border-b md:border-b-0 md:border-r' : 'border-t md:border-t-0 md:border-l'}`}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }}>
    <header className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-space-border px-3 ${compact ? 'py-1' : 'py-1.5'}`}>
      <h2 id={`${id}-title`} className="flex shrink-0 items-center gap-2 text-base font-semibold">{title}</h2>
      {navigation && <div className="order-last min-w-0 basis-full">{navigation}</div>}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {actions}
        <button ref={closeButton} title={closeLabel ?? t('action.collapse')} type="button" onClick={close} className={`atlas-tool-button shrink-0 text-xs ${compact ? 'atlas-lab-button' : ''}`}>
          {side === 'left' ? <>
            <AtlasIcon name="close" className="size-4" />
            <span className="sr-only">{closeLabel ?? t('action.collapse')}</span>
          </> : closeLabel ?? t('action.collapse')}
        </button>
      </div>
    </header>
    {children}
  </aside>
}

/** Keep the active form's submit button in the workspace header. */
export function WorkspaceSaveButton({ host, form, busy, enabled }: {
  host?: HTMLElement | null
  form: string
  busy: boolean
  enabled: boolean
}) {
  const { t } = useTranslation('worlds')
  return host ? createPortal(<button type="submit" form={form} disabled={!enabled}
    className={enabled ? 'atlas-primary px-3' : 'atlas-tool-button px-3'} aria-label={t(busy ? 'parameters.saving' : 'parameters.save')}>
    <span className="atlas-save-full">{t(busy ? 'parameters.saving' : 'parameters.save')}</span>
    <span className="atlas-save-short">{t('common:action.save')}</span>
  </button>, host) : null
}
