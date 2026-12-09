import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsDrawerStore } from '../stores/settingsDrawerStore'
import { SettingsContent } from '../pages/SettingsPage'

/**
 * Slide-over settings drawer anchored on the right edge so users can tweak
 * map rendering and navigation options while watching the live map/globe update.
 */
export default function SettingsDrawer() {
  const { t } = useTranslation('common')
  const open = useSettingsDrawerStore((s) => s.open)
  const closeDrawer = useSettingsDrawerStore((s) => s.closeDrawer)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeDrawer()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, closeDrawer])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-[560] flex justify-end">
      {/* Light backdrop so the live map remains visible behind the drawer */}
      <div
        className="fixed inset-0 bg-black/25 transition-opacity"
        onClick={closeDrawer}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-space-border bg-space-panel/95 shadow-2xl backdrop-blur-md"
      >
        <div className="flex items-center justify-between border-b border-space-border px-5 py-3.5">
          <div>
            <h2 className="text-base font-semibold text-gray-100">{t('settings.title')}</h2>
            <p className="text-xs text-gray-400">{t('settings.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={closeDrawer}
            aria-label={t('action.close')}
            className="inline-flex size-8 items-center justify-center rounded-md text-gray-400 hover:bg-space-surface hover:text-gray-100 transition-colors"
          >
            ✕
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-5">
          <SettingsContent compact />
        </div>
      </aside>
    </div>
  )
}
