/**
 * SettingsPage — grouped, collapsible and searchable settings surface.
 *
 * Grouping convention (also documented in `frontend/AGENTS.md`):
 *   1. 常规与语言 — interface language and basic options.
 *   2. 地图与球面显示 — 2D map / 3D globe rendering, overlays, inspector details, colours.
 *   3. 视图与导航 — cross-scale wheel transitions and explorer lighting.
 *   4. 计算与存储 — compute devices, runtime environment and browser model cache.
 *   5. 开发与实验 — developer mode, experimental features and experimental initialization.
 *
 * Every new setting belongs to exactly one of these groups; add it inside that
 * group here and register its search keys (and any extra keywords) in
 * `settingsSearch.ts`. Do not change existing storage keys, defaults or
 * introduce migrations when moving UI: grouping/collapse/search is
 * presentation-only. The same content is shared by the full page and the
 * compact map-side settings drawer.
 */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { usePaletteStore, tripleToHex } from '../stores/paletteStore'
import LanguageSwitcher from '../components/LanguageSwitcher'
import ComputeDeviceSettings from '../components/compute/ComputeDeviceSettings'
import TerrainModelCacheSettings from '../components/compute/TerrainModelCacheSettings'
import { experimentalFeaturesAvailable, isStaticMode } from '../api/mode'
import { developerModeAvailable, useDeveloperMode, useDevModeStore } from '../stores/devModeStore'
import { useExperimentalStore } from '../stores/experimentalStore'
import { useSettingsDrawerStore } from '../stores/settingsDrawerStore'
import {
  isStellarZoomTarget,
  useCrossScaleZoomStore,
  type CrossScaleZoomKey,
} from '../stores/crossScaleZoomSettings'
import { inspectorDetailKeys, useMapDisplaySettings } from '../stores/mapDisplaySettings'
import { useGcmInitializationSettings } from '../stores/gcmInitializationSettings'
import {
  AMBIENT_MAX, AMBIENT_MIN, AMBIENT_STEP, EXPOSURE_MAX, EXPOSURE_MIN, EXPOSURE_STEP,
  useExploreLightingSettings,
} from '../stores/exploreLightingSettings'
import { isGcmInitializationStrategy } from '../eps/mapInitialization'
import { filterSettings, SETTINGS_GROUPS, type SettingsGroupId } from './settingsSearch'

const ZOOM_ITEMS: { key: CrossScaleZoomKey; labelKey: string }[] = [
  { key: 'globeToStellar', labelKey: 'settings.zoom.globeToStellar' },
  { key: 'globeToRegion', labelKey: 'settings.zoom.globeToRegion' },
  { key: 'mapToStellar', labelKey: 'settings.zoom.mapToStellar' },
  { key: 'mapToRegion', labelKey: 'settings.zoom.mapToRegion' },
  { key: 'regionToGlobal', labelKey: 'settings.zoom.regionToGlobal' },
  { key: 'regionToExplore', labelKey: 'settings.zoom.regionToExplore' },
  { key: 'exploreToStellar', labelKey: 'settings.zoom.exploreToStellar' },
]

const INSPECTOR_IDS = inspectorDetailKeys.map((detail) => `inspector-${detail}`)

export function SettingsContent({ compact = false }: { compact?: boolean }) {
  const paletteTables = usePaletteStore(st => st.tables)
  const setBiome = usePaletteStore(st => st.setBiome)
  const savePalette = usePaletteStore(st => st.save)
  const paletteSavedAt = usePaletteStore(st => st.savedAt)
  const { t } = useTranslation('common')
  const gcmStrategyHelp = useId()
  const searchId = useId()
  const searchRef = useRef<HTMLInputElement>(null)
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
  const ambientLight = useExploreLightingSettings((s) => s.ambientLight)
  const setAmbientLight = useExploreLightingSettings((s) => s.setAmbientLight)
  const exposure = useExploreLightingSettings((s) => s.exposure)
  const setExposure = useExploreLightingSettings((s) => s.setExposure)
  const resetLighting = useExploreLightingSettings((s) => s.resetDefaults)

  const gcmAvailable = import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1'
  const [query, setQuery] = useState('')
  const [openGroups, setOpenGroups] = useState<Record<SettingsGroupId, boolean>>(
    () => Object.fromEntries(SETTINGS_GROUPS.map((group) => [group.id, group.defaultOpen])) as Record<SettingsGroupId, boolean>,
  )
  const drawerSection = useSettingsDrawerStore((s) => s.section)
  const drawerGroup: SettingsGroupId | null =
    drawerSection === 'compute' || drawerSection === 'models' ? 'compute' : null
  useEffect(() => {
    if (!drawerGroup) return
    setOpenGroups((prev) => (prev[drawerGroup] ? prev : { ...prev, [drawerGroup]: true }))
    setQuery('')
  }, [drawerSection, drawerGroup])

  const availableItems = useMemo(() => {
    const ids = new Set<string>()
    for (const group of SETTINGS_GROUPS) {
      for (const item of group.items) {
        if (item.id === 'gcmInitialization' && !gcmAvailable) continue
        if (item.id === 'developerMode' && !developerModeAvailable) continue
        ids.add(item.id)
      }
    }
    return ids
  }, [gcmAvailable])

  const paletteNames = Object.keys(paletteTables.reflectance)
    .map((name) => t(`map:biome.${name}`, name))
    .join(' ')
  const search = useMemo(
    () => filterSettings(query, (key) => t(key), availableItems, { palette: paletteNames }),
    [query, t, availableItems, paletteNames],
  )
  const searching = query.trim().length > 0
  const itemHidden = (id: string) => searching && !search.visibleItems.has(id)
  const item = (id: string, content: ReactNode, className?: string) => (
    <div key={id} data-settings-item={id} hidden={itemHidden(id)} className={className}>
      {content}
    </div>
  )
  const clearSearch = () => {
    setQuery('')
    searchRef.current?.focus()
  }

  const card = compact
    ? 'rounded-lg border border-space-border bg-space-bg/60 p-4 space-y-3'
    : 'rounded-xl border border-space-border bg-space-panel p-5 space-y-4'

  return (
    <div className={compact ? 'space-y-4' : 'space-y-6'}>
      <div className="space-y-2">
        <label htmlFor={searchId} className="sr-only">{t('settings.search.label')}</label>
        <div className="relative">
          <input
            ref={searchRef}
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('settings.search.placeholder')}
            aria-label={t('settings.search.label')}
            data-testid="settings-search"
            className="w-full rounded-lg border border-space-border bg-space-panel px-3 py-2 pr-9 text-sm text-gray-100
              placeholder:text-gray-500 focus-visible:outline focus-visible:outline-neon-cyan"
          />
          {query && (
            <button
              type="button"
              onClick={clearSearch}
              aria-label={t('settings.search.clear')}
              title={t('settings.search.clear')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-gray-400 hover:text-gray-100"
            >
              ✕
            </button>
          )}
        </div>
        {searching && (
          <p role="status" className="text-xs text-gray-400">
            {search.visibleGroups.size === 0
              ? t('settings.search.empty')
              : t('settings.search.matchCount', { count: search.visibleItems.size })}
          </p>
        )}
      </div>

      {SETTINGS_GROUPS.map((group) => {
        if (!search.visibleGroups.has(group.id)) return null
        const open = searching || openGroups[group.id] || drawerGroup === group.id
        const groupContent = () => {
          if (group.id === 'general') {
            return (
              <>
                {item('language', (
                  <div className="max-w-xs"><LanguageSwitcher /></div>
                ))}
                {item('runtime', (
                  <div className="space-y-1 text-sm text-gray-200">
                    <p className="font-medium">{t('settings.runtime.title')}</p>
                    <p className="text-gray-300">{t(isStaticMode() ? 'settings.runtime.static' : 'settings.runtime.api')}</p>
                    <p className="text-xs text-gray-400">{t('settings.runtime.desc')}</p>
                  </div>
                ))}
              </>
            )
          }
          if (group.id === 'display') {
            const showInspector = INSPECTOR_IDS.some((id) => !itemHidden(id))
            return (
              <>
                {item('coastlines', (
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
                ))}
                {item('hillshade', (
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
                ))}
                {item('particles', (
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
                ))}
                {showInspector && (
                  <div className="border-t border-space-border pt-4">
                    <fieldset className="min-w-0 space-y-3">
                      <legend className="text-sm font-medium text-gray-100">{t('settings.mapDisplay.inspector.title')}</legend>
                      {inspectorDetailKeys.map((detail) => item(`inspector-${detail}`, (
                        <label className="flex cursor-pointer items-start gap-3 text-sm text-gray-200">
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
                      ), 'block'))}
                    </fieldset>
                  </div>
                )}
                {item('palette', (
                  <div className="space-y-3 border-t border-space-border pt-4">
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
                  </div>
                ))}
              </>
            )
          }
          if (group.id === 'navigation') {
            return (
              <>
                {item('zoom', (
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <h3 className="text-sm font-medium text-gray-100">{t('settings.zoom.title')}</h3>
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
                      <label className="block max-w-md space-y-1.5">
                        <span className="block text-sm text-gray-200">{t('settings.zoom.stellarZoomTarget')}</span>
                        <select
                          value={zoomStore.stellarZoomTarget}
                          onChange={(e) => {
                            if (isStellarZoomTarget(e.target.value)) zoomStore.setStellarZoomTarget(e.target.value)
                          }}
                          className="w-full rounded border border-space-border bg-space-bg px-2.5 py-1.5 text-sm text-gray-200
                            focus-visible:outline focus-visible:outline-neon-cyan"
                        >
                          <option value="explore">{t('settings.zoom.stellarTargetExplore')}</option>
                          <option value="globe">{t('settings.zoom.stellarTargetGlobe')}</option>
                          <option value="off">{t('settings.zoom.stellarTargetOff')}</option>
                        </select>
                        <span className="block text-xs text-gray-400">{t('settings.zoom.stellarZoomTargetHint')}</span>
                      </label>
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
                  </div>
                ))}
                {item('exploreLighting', (
                  <div className="space-y-3 border-t border-space-border pt-4">
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <h3 className="text-sm font-medium text-gray-100">{t('settings.exploreLighting.title')}</h3>
                        <p className="text-xs text-gray-400 mt-0.5">{t('settings.exploreLighting.desc')}</p>
                      </div>
                      <button
                        type="button"
                        onClick={resetLighting}
                        className="shrink-0 rounded-md border border-space-border px-2.5 py-1 text-xs text-gray-300 hover:border-neon-cyan hover:text-neon-cyan transition-colors"
                      >
                        {t('settings.exploreLighting.reset')}
                      </button>
                    </div>
                    <div className="space-y-4">
                      <label className="block space-y-1.5">
                        <span className="flex items-center justify-between gap-3 text-sm text-gray-200">
                          <span>{t('settings.exploreLighting.ambient')}</span>
                          <span className="tabular-nums text-xs text-gray-400">{Math.round(ambientLight * 100)}%</span>
                        </span>
                        <input
                          type="range"
                          min={AMBIENT_MIN}
                          max={AMBIENT_MAX}
                          step={AMBIENT_STEP}
                          value={ambientLight}
                          onChange={(e) => setAmbientLight(Number(e.target.value))}
                          className="w-full accent-neon-cyan"
                          aria-label={t('settings.exploreLighting.ambient')}
                        />
                        <span className="block text-xs text-gray-400">{t('settings.exploreLighting.ambientHint')}</span>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="flex items-center justify-between gap-3 text-sm text-gray-200">
                          <span>{t('settings.exploreLighting.exposure')}</span>
                          <span className="tabular-nums text-xs text-gray-400">{Math.round(exposure * 100)}%</span>
                        </span>
                        <input
                          type="range"
                          min={EXPOSURE_MIN}
                          max={EXPOSURE_MAX}
                          step={EXPOSURE_STEP}
                          value={exposure}
                          onChange={(e) => setExposure(Number(e.target.value))}
                          className="w-full accent-neon-cyan"
                          aria-label={t('settings.exploreLighting.exposure')}
                        />
                        <span className="block text-xs text-gray-400">{t('settings.exploreLighting.exposureHint')}</span>
                      </label>
                    </div>
                  </div>
                ))}
              </>
            )
          }
          if (group.id === 'compute') {
            return (
              <>
                {item('computeDevices', <ComputeDeviceSettings card="space-y-3" />)}
                {item('modelCache', <TerrainModelCacheSettings card="space-y-3" />)}
              </>
            )
          }
          return (
            <>
              {gcmAvailable && item('gcmInitialization', (
                <div className="space-y-2">
                  <label className="block max-w-sm space-y-2">
                    <span className="block text-sm font-medium text-gray-100">{t('settings.gcmInitialization.label')}</span>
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
                </div>
              ))}
              {developerModeAvailable && (
                item('developerMode', (
                  <div className="space-y-3">
                    <div>
                      <h3 className="text-sm font-medium text-gray-100">{t(experimentalFeaturesAvailable ? 'settings.developer.title' : 'devMode.toggle')}</h3>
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
                  </div>
                ))
              )}
            </>
          )
        }

        return (
          <section key={group.id} data-settings-group={group.id} data-settings-keywords={t(group.keywordsKey)} className={card}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpenGroups(prev => ({ ...prev, [group.id]: !open }))}
              className="flex w-full items-start justify-between gap-4 text-left"
            >
              <span className="min-w-0">
                <span className="block text-base font-medium text-gray-100">{t(group.titleKey)}</span>
                <span className="mt-0.5 block text-xs text-gray-400">{t(group.descKey)}</span>
              </span>
              <span aria-hidden className={`mt-0.5 shrink-0 text-xs text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`}>▾</span>
            </button>
            <div hidden={!open} data-settings-group-content={group.id}>
              {groupContent()}
            </div>
          </section>
        )
      })}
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
