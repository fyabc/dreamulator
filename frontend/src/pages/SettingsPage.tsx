import { useTranslation } from 'react-i18next'
import LanguageSwitcher from '../components/LanguageSwitcher'
import { isStaticMode } from '../api/mode'
import { useDeveloperMode, useDevModeStore } from '../stores/devModeStore'
import { useExperimentalStore } from '../stores/experimentalStore'
import {
  useCrossScaleZoomStore,
  type CrossScaleZoomKey,
} from '../stores/crossScaleZoomSettings'

const ZOOM_ITEMS: { key: CrossScaleZoomKey; labelKey: string }[] = [
  { key: 'stellarToGlobe', labelKey: 'settings.zoom.stellarToGlobe' },
  { key: 'globeToStellar', labelKey: 'settings.zoom.globeToStellar' },
  { key: 'globeToRegion', labelKey: 'settings.zoom.globeToRegion' },
  { key: 'mapToStellar', labelKey: 'settings.zoom.mapToStellar' },
  { key: 'mapToRegion', labelKey: 'settings.zoom.mapToRegion' },
  { key: 'regionToGlobal', labelKey: 'settings.zoom.regionToGlobal' },
]

export default function SettingsPage() {
  const { t } = useTranslation('common')
  const { enabled: devMode, forced: devModeForced } = useDeveloperMode()
  const setDevMode = useDevModeStore((s) => s.setDevMode)
  const experimental = useExperimentalStore((s) => s.experimental)
  const setExperimental = useExperimentalStore((s) => s.setExperimental)
  const zoomStore = useCrossScaleZoomStore()

  const showDevSection = !isStaticMode() || import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1'

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <header className="border-b border-space-border pb-4">
        <h1 className="text-2xl font-semibold text-gray-100">{t('settings.title')}</h1>
        <p className="mt-1 text-sm text-gray-400">{t('settings.subtitle')}</p>
      </header>

      {/* General / Language */}
      <section className="rounded-xl border border-space-border bg-space-panel p-5 space-y-4">
        <div>
          <h2 className="text-base font-medium text-gray-100">{t('settings.general.title')}</h2>
          <p className="text-xs text-gray-400 mt-0.5">{t('settings.general.desc')}</p>
        </div>
        <div className="max-w-xs">
          <LanguageSwitcher />
        </div>
      </section>

      {/* Map cross-scale wheel transitions */}
      <section className="rounded-xl border border-space-border bg-space-panel p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-medium text-gray-100">{t('settings.zoom.title')}</h2>
            <p className="text-xs text-gray-400 mt-0.5">{t('settings.zoom.desc')}</p>
          </div>
          <button
            type="button"
            onClick={zoomStore.resetDefaults}
            className="shrink-0 rounded-md border border-space-border px-2.5 py-1 text-xs text-gray-300 hover:border-neon-cyan hover:text-neon-cyan transition-colors"
          >
            {t('settings.zoom.reset')}
          </button>
        </div>
        <div className="space-y-2.5">
          {ZOOM_ITEMS.map(({ key, labelKey }) => (
            <label key={key} className="flex items-center gap-3 text-sm text-gray-200 cursor-pointer">
              <input
                type="checkbox"
                checked={zoomStore[key]}
                onChange={(e) => zoomStore.setFlag(key, e.target.checked)}
                className="h-4 w-4 rounded border-space-border accent-neon-cyan"
              />
              <span>{t(labelKey)}</span>
            </label>
          ))}
        </div>
      </section>

      {/* Developer & Experimental */}
      {showDevSection && (
        <section className="rounded-xl border border-space-border bg-space-panel p-5 space-y-4">
          <div>
            <h2 className="text-base font-medium text-gray-100">{t('settings.developer.title')}</h2>
            <p className="text-xs text-gray-400 mt-0.5">{t('settings.developer.desc')}</p>
          </div>
          <div className="space-y-3">
            <label
              className={`flex items-center gap-3 text-sm text-gray-200 ${devModeForced ? 'cursor-default opacity-80' : 'cursor-pointer'}`}
              title={devModeForced ? t('devMode.forced') : undefined}
            >
              <input
                type="checkbox"
                checked={devMode}
                disabled={devModeForced}
                onChange={(e) => setDevMode(e.target.checked)}
                className="h-4 w-4 rounded border-space-border accent-neon-cyan"
              />
              <span>{t('devMode.toggle')}</span>
            </label>
            {!isStaticMode() && (
              <label className="flex items-center gap-3 text-sm text-gray-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={experimental}
                  onChange={(e) => setExperimental(e.target.checked)}
                  className="h-4 w-4 rounded border-space-border accent-neon-cyan"
                />
                <span>{t('experimental.toggle')}</span>
              </label>
            )}
          </div>
        </section>
      )}
    </div>
  )
}
