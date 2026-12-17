import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { usePaletteStore, tripleToHex } from '../stores/paletteStore'
import LanguageSwitcher from '../components/LanguageSwitcher'
import ComputeDeviceSettings from '../components/compute/ComputeDeviceSettings'
import TerrainModelCacheSettings from '../components/compute/TerrainModelCacheSettings'
import { experimentalFeaturesAvailable } from '../api/mode'
import { developerModeAvailable, useDeveloperMode, useDevModeStore } from '../stores/devModeStore'
import { useExperimentalStore } from '../stores/experimentalStore'
import {
  useCrossScaleZoomStore,
  type CrossScaleZoomKey,
} from '../stores/crossScaleZoomSettings'
import { inspectorDetailKeys, useMapDisplaySettings } from '../stores/mapDisplaySettings'
import { useGcmInitializationSettings } from '../stores/gcmInitializationSettings'
import {
  ORBIT_LIFTOFF_MAX_DEG, ORBIT_LIFTOFF_MIN_DEG, useExploreSettings,
} from '../stores/exploreSettings'
import { isGcmInitializationStrategy } from '../eps/mapInitialization'

const ZOOM_ITEMS: { key: CrossScaleZoomKey; labelKey: string }[] = [
  { key: 'stellarToGlobe', labelKey: 'settings.zoom.stellarToGlobe' },
  { key: 'globeToStellar', labelKey: 'settings.zoom.globeToStellar' },
  { key: 'globeToRegion', labelKey: 'settings.zoom.globeToRegion' },
  { key: 'mapToStellar', labelKey: 'settings.zoom.mapToStellar' },
  { key: 'mapToRegion', labelKey: 'settings.zoom.mapToRegion' },
  { key: 'regionToGlobal', labelKey: 'settings.zoom.regionToGlobal' },
  { key: 'regionToExplore', labelKey: 'settings.zoom.regionToExplore' },
  { key: 'exploreToRegion', labelKey: 'settings.zoom.exploreToRegion' },
]

export function SettingsContent({ compact = false }: { compact?: boolean }) {
  const paletteTables = usePaletteStore(st => st.tables)
  const setBiome = usePaletteStore(st => st.setBiome)
  const savePalette = usePaletteStore(st => st.save)
  const paletteSavedAt = usePaletteStore(st => st.savedAt)
  const { t } = useTranslation('common')
  const gcmStrategyHelp = useId()
  const gcmStrategy = useGcmInitializationSettings((state) => state.strategy)
  const setGcmStrategy = useGcmInitializationSettings((state) => state.setStrategy)
  const { enabled: devMode, forced: devModeForced } = useDeveloperMode()
  const setDevMode = useDevModeStore((s) => s.setDevMode)
  const experimental = useExperimentalStore((s) => s.experimental)
  const setExperimental = useExperimentalStore((s) => s.setExperimental)
  const zoomStore = useCrossScaleZoomStore()
  const hillshade = useMapDisplaySettings((s) => s.hillshade)
  const setHillshade = useMapDisplaySettings((s) => s.setHillshade)
  const particleMode = useMapDisplaySettings((s) => s.particleMode)
  const setParticleMode = useMapDisplaySettings((s) => s.setParticleMode)
  const showCoastlines = useMapDisplaySettings((s) => s.showCoastlines)
  const setShowCoastlines = useMapDisplaySettings((s) => s.setShowCoastlines)
  const inspectorDetails = useMapDisplaySettings((s) => s.inspectorDetails)
  const setInspectorDetail = useMapDisplaySettings((s) => s.setInspectorDetail)
  const orbitLiftoffDeg = useExploreSettings((s) => s.orbitLiftoffDeg)
  const setOrbitLiftoffDeg = useExploreSettings((s) => s.setOrbitLiftoffDeg)
  const orbitLiftoffEnabled = orbitLiftoffDeg !== null
  const orbitLiftoffSlider = orbitLiftoffDeg ?? 1.24

  const card = compact
    ? 'rounded-lg border border-space-border bg-space-bg/60 p-4 space-y-3'
    : 'rounded-xl border border-space-border bg-space-panel p-5 space-y-4'

  return (
    <div className={compact ? 'space-y-4' : 'space-y-6'}>
      {/* General / Language */}
      <section className={card}>
        <div>
          <h2 className="text-base font-medium text-gray-100">{t('settings.general.title')}</h2>
          <p className="text-xs text-gray-400 mt-0.5">{t('settings.general.desc')}</p>
        </div>
        <div className="max-w-xs">
          <LanguageSwitcher />
        </div>
      </section>

      {import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1' && (
        <section className={card}>
          <label className="block max-w-sm space-y-2">
            <span className="block text-base font-medium text-gray-100">{t('settings.gcmInitialization.label')}</span>
            <select value={gcmStrategy} aria-describedby={gcmStrategyHelp} onChange={(event) => {
              const strategy = event.target.value
              if (isGcmInitializationStrategy(strategy)) setGcmStrategy(strategy)
            }} className="w-full rounded border border-space-border bg-space-bg px-2.5 py-1.5 text-sm text-gray-200
              focus-visible:outline focus-visible:outline-neon-cyan">
              <option value="fast">{t('settings.gcmInitialization.fast')}</option>
              <option value="fixed288">{t('settings.gcmInitialization.fixed288')}</option>
            </select>
          </label>
          <p id={gcmStrategyHelp} className="text-xs text-gray-400">{t('settings.gcmInitialization.help')}</p>
        </section>
      )}

      {/* Map display (terrain relief, flow particles) */}
      <section className={card}>
        <div>
          <h2 className="text-base font-medium text-gray-100">{t('settings.mapDisplay.title')}</h2>
          <p className="text-xs text-gray-400 mt-0.5">{t('settings.mapDisplay.desc')}</p>
        </div>
        <div className="space-y-3">
          <label className="flex items-start gap-3 text-sm text-gray-200 cursor-pointer">
            <input
              type="checkbox"
              checked={showCoastlines}
              onChange={(e) => setShowCoastlines(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-space-border accent-neon-cyan"
            />
            <span className="min-w-0">
              <span className="block">{t('settings.mapDisplay.coastlines')}</span>
              <span className="block text-xs text-gray-400 mt-0.5">{t('settings.mapDisplay.coastlinesHint')}</span>
            </span>
          </label>
          <label className="flex items-start gap-3 text-sm text-gray-200 cursor-pointer">
            <input
              type="checkbox"
              checked={hillshade}
              onChange={(e) => setHillshade(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-space-border accent-neon-cyan"
            />
            <span className="min-w-0">
              <span className="block">{t('settings.mapDisplay.hillshade')}</span>
              <span className="block text-xs text-gray-400 mt-0.5">{t('settings.mapDisplay.hillshadeHint')}</span>
            </span>
          </label>
          <label className="flex items-start gap-3 text-sm text-gray-200 cursor-pointer">
            <input
              type="checkbox"
              checked={particleMode}
              onChange={(e) => setParticleMode(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-space-border accent-neon-cyan"
            />
            <span className="min-w-0">
              <span className="block">{t('settings.mapDisplay.particles')}</span>
              <span className="block text-xs text-gray-400 mt-0.5">{t('settings.mapDisplay.particlesHint')}</span>
            </span>
          </label>
        </div>
        <div className="border-t border-space-border pt-4">
          <fieldset className="min-w-0 space-y-3">
            <legend className="text-sm font-medium text-gray-100">{t('settings.mapDisplay.inspector.title')}</legend>
            {inspectorDetailKeys.map((detail) => (
              <label key={detail} className="flex cursor-pointer items-start gap-3 text-sm text-gray-200">
                <input
                  type="checkbox"
                  checked={inspectorDetails[detail] === true}
                  onChange={(event) => setInspectorDetail(detail, event.target.checked)}
                  className="mt-0.5 size-4 shrink-0 rounded border-space-border accent-neon-cyan"
                />
                <span className="min-w-0">
                  <span className="block">{t(`settings.mapDisplay.inspector.${detail}.label`)}</span>
                  <span className="mt-0.5 block text-xs text-gray-400">{t(`settings.mapDisplay.inspector.${detail}.hint`)}</span>
                </span>
              </label>
            ))}
          </fieldset>
        </div>
      </section>

      {/* Map cross-scale wheel transitions */}
      <section className={card}>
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

      {/* Explore view: wheel zoom-out hand-over to orbit */}
      <section className={card}>
        <div>
          <h2 className="text-base font-medium text-gray-100">{t('settings.explore.title')}</h2>
          <p className="text-xs text-gray-400 mt-0.5">{t('settings.explore.desc')}</p>
        </div>
        <div className="space-y-3">
          <label className="flex items-start gap-3 text-sm text-gray-200 cursor-pointer">
            <input
              type="checkbox"
              checked={orbitLiftoffEnabled}
              onChange={(e) => setOrbitLiftoffDeg(e.target.checked ? orbitLiftoffSlider : null)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-space-border accent-neon-cyan"
            />
            <span className="min-w-0">
              <span className="block">{t('settings.explore.orbitLiftoffToggle')}</span>
              <span className="block text-xs text-gray-400 mt-0.5">{t('settings.explore.orbitLiftoffToggleHint')}</span>
            </span>
          </label>
          <label className={`block space-y-2 ${orbitLiftoffEnabled ? '' : 'opacity-50'}`}>
            <span className="block text-sm text-gray-200">
              {t('settings.explore.orbitLiftoffLabel', { value: orbitLiftoffSlider.toFixed(2) })}
            </span>
            <input
              type="range"
              min={ORBIT_LIFTOFF_MIN_DEG}
              max={ORBIT_LIFTOFF_MAX_DEG}
              step={0.05}
              value={orbitLiftoffSlider}
              disabled={!orbitLiftoffEnabled}
              onChange={(e) => setOrbitLiftoffDeg(Number(e.target.value))}
              className="w-full max-w-md accent-neon-cyan"
            />
          </label>
          <p className="text-xs text-gray-400">{t('settings.explore.orbitLiftoffHint')}</p>
        </div>
      </section>

      {/* Compute devices: the GPU the browser offers and the local backend's environment */}
      <ComputeDeviceSettings card={card} />
      {/* Shared browser storage of the TD web bundles, per tier */}
      <TerrainModelCacheSettings card={card} />

      {/* Developer & Experimental */}
      {developerModeAvailable && (
        <section className={card}>
          <div>
            <h2 className="text-base font-medium text-gray-100">{t(experimentalFeaturesAvailable ? 'settings.developer.title' : 'devMode.toggle')}</h2>
            {experimentalFeaturesAvailable && <p className="text-xs text-gray-400 mt-0.5">{t('settings.developer.desc')}</p>}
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
            {experimentalFeaturesAvailable && (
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
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-gray-200">{t('settings.paletteTitle')}</h3>
        <p className="text-xs text-gray-400">{t('settings.paletteHint')}</p>
        <div className="grid grid-cols-2 gap-2">
          {Object.keys(paletteTables.reflectance).map(name => (
            <label key={name} className="flex items-center gap-2 text-xs text-gray-300">
              <input
                type="color"
                value={tripleToHex(paletteTables.reflectance[name])}
                onChange={(e) => setBiome(name, e.target.value)}
                className="h-6 w-8 cursor-pointer rounded border border-space-border bg-transparent"
              />
              <span className="truncate">{t(`map:biome.${name}`, name)}</span>
            </label>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={savePalette}
            className="rounded border border-neon-cyan/60 bg-neon-cyan/15 px-2.5 py-1 text-xs text-neon-cyan disabled:opacity-50">
            {t('settings.paletteSave')}
          </button>
          <button type="button" data-testid="palette-reset" onClick={() => usePaletteStore.getState().reset()}
            className="rounded border border-space-border px-2.5 py-1 text-xs text-gray-300 hover:bg-space-surface">
            {t('settings.paletteReset')}
          </button>
          {paletteSavedAt && <span className="text-xs text-gray-400">{t('settings.paletteSaved')}</span>}
        </div>
      </section>
    </div>
  )
}

export default function SettingsPage() {
  const { t } = useTranslation('common')
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <header className="border-b border-space-border pb-4">
        <h1 className="text-2xl font-semibold text-gray-100">{t('settings.title')}</h1>
        <p className="mt-1 text-sm text-gray-400">{t('settings.subtitle')}</p>
      </header>
      <SettingsContent />
    </div>
  )
}
