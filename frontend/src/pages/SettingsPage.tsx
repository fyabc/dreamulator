/**
 * SettingsPage — grouped, collapsible and searchable settings surface.
 *
 * Grouping convention (also documented in `frontend/AGENTS.md`):
 *   1. 常规与语言 — interface language and basic options.
 *   2. 地图与球面显示 — 2D map / 3D globe rendering, overlays, inspector details, colours.
 *   3. 视图与导航 — cross-scale wheel transitions and explorer lighting.
 *   4. 计算与存储 — compute devices, EPS initialization and browser model cache.
 *   5. 开发与实验 — developer mode and experimental features.
 *
 * Every new setting belongs to exactly one of these groups; add it inside that
 * group here and register its search keys (and any extra keywords) in
 * `settingsSearch.ts`. Do not change existing storage keys, defaults or
 * introduce migrations when moving UI: grouping/collapse/search is
 * presentation-only. The same content is shared by the full page and the
 * compact map-side settings drawer.
 */

import { useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { usePaletteStore, tripleToHex } from '../stores/paletteStore'
import AtlasIcon, { type AtlasIconName } from '../components/AtlasIcon'
import { usePlaceNameSettings } from '../stores/placeNameMode'
import LanguageSwitcher from '../components/LanguageSwitcher'
import ComputeDeviceSettings from '../components/compute/ComputeDeviceSettings'
import TerrainModelCacheSettings from '../components/compute/TerrainModelCacheSettings'
import { experimentalFeaturesAvailable, isStaticMode } from '../api/mode'
import { developerModeAvailable, useDeveloperMode, useDevModeStore } from '../stores/devModeStore'
import { useExperimentalStore } from '../stores/experimentalStore'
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

const GROUP_ICONS: Record<SettingsGroupId, AtlasIconName> = {
  general: 'globe', display: 'layers', navigation: 'compass', compute: 'cube', developer: 'sliders',
}

const INSPECTOR_IDS = inspectorDetailKeys.map((detail) => `inspector-${detail}`)

export function SettingsContent({ compact = false, showCompute = false }: { compact?: boolean; showCompute?: boolean }) {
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
  const { mode: placeNames, setMode: setPlaceNames } = usePlaceNameSettings()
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

  const [query, setQuery] = useState('')
  const results = useRef<HTMLDivElement>(null)
  const [foldedMatches, setFoldedMatches] = useState<SettingsGroupId[]>([])
  const updateSearch = (value: string) => {
    setQuery(value)
    setFoldedMatches([])
    results.current?.scrollTo(0, 0)
  }
  const [openGroups, setOpenGroups] = useState<Record<SettingsGroupId, boolean>>(
    () => Object.fromEntries(SETTINGS_GROUPS.map(group => [
      group.id, group.defaultOpen || (group.id === 'compute' && showCompute),
    ])) as Record<SettingsGroupId, boolean>,
  )
  const availableItems = useMemo(() => {
    const ids = new Set<string>()
    for (const group of SETTINGS_GROUPS) {
      for (const item of group.items) {
        if (item.id === 'developerMode' && !developerModeAvailable) continue
        ids.add(item.id)
      }
    }
    return ids
  }, [])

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
    itemHidden(id) ? null : <div key={id} data-settings-item={id} className={className}>
      {content}
    </div>
  )
  const clearSearch = () => {
    updateSearch('')
    searchRef.current?.focus()
  }

  const searchBar = (
    <div className={compact ? 'px-4 pb-3 pt-2' : 'px-1 pb-4'}>
      <label htmlFor={searchId} className="sr-only">{t('settings.search.label')}</label>
      <div className="relative">
        <AtlasIcon name="search" className="pointer-events-none absolute left-3 top-1/2 size-[18px] -translate-y-1/2 text-space-muted" />
        <input
          ref={searchRef}
          id={searchId}
          type="search"
          value={query}
          onChange={(event) => updateSearch(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && query && !event.nativeEvent.isComposing) {
              event.preventDefault()
              clearSearch()
            }
          }}
          placeholder={t('settings.search.placeholder')}
          aria-label={t('settings.search.label')}
          data-testid="settings-search"
          className="atlas-field min-h-11 w-full bg-space-panel pl-10 pr-11 text-base placeholder:text-space-muted md:min-h-11 md:text-sm [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <button
            type="button"
            onClick={clearSearch}
            aria-label={t('settings.search.clear')}
            title={t('settings.search.clear')}
            className="absolute inset-y-0 right-0 grid size-11 place-items-center rounded-lg text-space-muted hover:text-neon-cyan"
          >
            <AtlasIcon name="close" className="size-5" />
          </button>
        )}
      </div>
      {searching && (
        <p role="status" className="mt-2 text-sm text-space-muted">
          {search.visibleGroups.size === 0
            ? t('settings.search.empty')
            : t('settings.search.matchCount', { count: search.visibleItems.size })}
        </p>
      )}
    </div>
  )

  const groups = (
    <div ref={results} className={`space-y-3 overflow-y-auto overscroll-contain pb-6 ${compact ? 'px-4' : 'px-1'}`}>
      {SETTINGS_GROUPS.map((group) => {
        if (!search.visibleGroups.has(group.id)) return null
        const open = searching ? !foldedMatches.includes(group.id) : openGroups[group.id]
        const toggle = () => {
          if (searching) {
            setFoldedMatches(prev => open ? [...prev, group.id] : prev.filter(id => id !== group.id))
          } else {
            setOpenGroups(prev => ({ ...prev, [group.id]: !open }))
          }
        }
        const groupContent = () => {
          if (group.id === 'general') {
            return (
              <>
                {item('language', (
                  <label className="flex items-center justify-between gap-3 text-sm">
                    {t('settings.general.title')}
                    <LanguageSwitcher />
                  </label>
                ))}
                {item('placeNames', (
                  <label className="flex items-center justify-between gap-3 text-sm">
                    {t('settings.placeNames.title')}
                    <select className="atlas-field w-full max-w-[55%]" data-testid="settlement-name-mode"
                      value={placeNames} onChange={event => setPlaceNames(event.target.value)}>
                      <option value="locale">{t('settings.placeNames.locale')}</option>
                      <option value="original">{t('settings.placeNames.original')}</option>
                    </select>
                  </label>
                ))}
                {item('runtime', (
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
                    <span>{t('settings.runtime.title')}</span>
                    <span className="text-space-muted">{t(isStaticMode() ? 'settings.runtime.static' : 'settings.runtime.api')}</span>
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
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-2">
                      {Object.keys(paletteTables.reflectance).map(name => (
                        <label key={name} className="flex min-h-9 cursor-pointer items-center gap-2 text-xs text-gray-300">
                          <input
                            type="color"
                            value={tripleToHex(paletteTables.reflectance[name])}
                            onChange={(e) => setBiome(name, e.target.value)}
                            className="h-8 w-9 shrink-0 cursor-pointer rounded border border-space-border bg-transparent"
                          />
                          <span className="break-words">{t(`map:biome.${name}`, name)}</span>
                        </label>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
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
                          className="atlas-field w-full"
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
                {item('gcmInitialization', (
                  <div className="space-y-2">
                    <label className="block max-w-sm space-y-2">
                      <span className="block text-sm font-medium text-gray-100">{t('settings.gcmInitialization.label')}</span>
                      <select value={gcmStrategy} aria-describedby={gcmStrategyHelp} onChange={(event) => {
                        const strategy = event.target.value
                        if (isGcmInitializationStrategy(strategy)) setGcmStrategy(strategy)
                      }} className="atlas-field w-full">
                        <option value="fast">{t('settings.gcmInitialization.fast')}</option>
                        <option value="fixed288">{t('settings.gcmInitialization.fixed288')}</option>
                      </select>
                    </label>
                    <p id={gcmStrategyHelp} className="text-xs text-gray-400">{t('settings.gcmInitialization.help')}</p>
                  </div>
                ))}
                {item('modelCache', <TerrainModelCacheSettings card="space-y-3" />)}
              </>
            )
          }
          return (
            <>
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
          <section key={group.id} data-settings-group={group.id} data-settings-keywords={t(group.keywordsKey)}
            className={`rounded-xl border bg-space-panel ${open ? 'border-neon-cyan/30' : 'border-space-border'}`}>
            <button type="button" aria-expanded={open} onClick={toggle}
              className="flex w-full items-center gap-3 rounded-xl p-3 text-left hover:bg-space-surface sm:p-4">
              <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${open ? 'bg-space-active text-neon-cyan' : 'bg-space-surface text-space-muted'}`}>
                <AtlasIcon name={GROUP_ICONS[group.id]} className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{t(group.titleKey)}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-space-muted">{t(group.descKey)}</span>
              </span>
              <AtlasIcon name="chevronDown" className={`size-4 text-space-muted motion-safe:transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
            {open && (
              <div data-settings-group-content={group.id} className="mx-3 space-y-4 border-t border-space-border py-4 sm:mx-4">
                {groupContent()}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )

  return <div className="atlas-settings flex min-h-0 flex-1 flex-col">{searchBar}{groups}</div>
}

export default function SettingsPage() {
  const { t } = useTranslation('common')
  return (
    <div className="mx-auto flex h-full max-w-3xl flex-col px-3 pt-4 sm:px-6 sm:pt-7">
      <header className="mb-4 flex flex-wrap items-baseline gap-x-4 gap-y-1 px-1">
        <h1 className="atlas-page-title">{t('settings.title')}</h1>
        <p className="text-sm text-space-muted">{t('settings.subtitle')}</p>
      </header>
      <SettingsContent />
    </div>
  )
}
