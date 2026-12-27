import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsDrawerStore } from '../stores/settingsDrawerStore'
import { SettingsContent } from '../pages/SettingsPage'
import AtlasIcon from './AtlasIcon'

/** Keep the map visible behind the drawer while the browser manages modal focus. */
export default function SettingsDrawer() {
  const open = useSettingsDrawerStore((s) => s.open)
  return open ? <SettingsDialog /> : null
}

function SettingsDialog() {
  const { t } = useTranslation('common')
  const section = useSettingsDrawerStore((s) => s.section)
  const closeDrawer = useSettingsDrawerStore((s) => s.closeDrawer)
  const dialog = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    node.showModal()
    // The element must be in the top layer before it can receive focus or scroll.
    if (section) {
      const target = node.querySelector<HTMLElement>('[data-drawer-section="' + section + '"]')
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'start' })
    }
    return () => node.close()
  }, [section])

  return (
    <dialog
      ref={dialog}
      aria-label={t('settings.title')}
      onCancel={closeDrawer}
      onClick={event => { if (event.target === event.currentTarget) closeDrawer() }}
      className="fixed inset-0 m-0 ml-auto h-full max-h-full w-full max-w-md border-l border-space-border bg-space-bg p-0 text-space-text shadow-2xl backdrop:bg-black/25"
    >
      <div className="flex h-full flex-col">
        <header className="flex items-center justify-between gap-3 px-4 pt-3">
          <h2 className="text-xl font-semibold">{t('settings.title')}</h2>
          <button
            type="button"
            onClick={closeDrawer}
            aria-label={t('action.close')}
            className="inline-flex size-11 items-center justify-center rounded-lg text-space-muted hover:bg-space-surface hover:text-space-text"
          >
            <AtlasIcon name="close" className="size-5" />
          </button>
        </header>
        <SettingsContent compact showCompute={section !== null} />
      </div>
    </dialog>
  )
}
