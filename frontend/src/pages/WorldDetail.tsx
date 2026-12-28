import { mapExportPath, worldMapPath } from '../projects/worldRoutes'
import { useParams, Link, Navigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { busy, useBrowserBuild } from '../projects/browserBuildTask'
import useIsDesktop from '../hooks/useIsDesktop'
import { useTranslation } from 'react-i18next'
import { formatRadius, formatMass } from '../viewers/utils/scale'
import NarratorPanel from '../components/NarratorPanel'
import LayerDocuments from '../components/LayerDocuments'
import CivMapEntry from '../components/civmap/CivMapEntry'
import AtlasIcon, { type AtlasIconName } from '../components/AtlasIcon'
import { WorldLoadingLabel, WorldPlaceholder } from '../components/world/WorldLoading'
import WorldSummary from '../components/world/WorldSummary'
import '../components/world/worldOverview.css'
import WorldCityEntry from '../components/world/WorldCityEntry'
import LayerTabSection from '../components/world/LayerTabSection'
import WorldUpgrade from '../components/world/WorldUpgrade'
import WorldHeightmapImport from '../components/world/WorldHeightmapImport'
import TemperatureTrialEntry from '../components/world/TemperatureTrialEntry'
import WorldBuildPanel from '../components/world/WorldBuildPanel'
import WorldStorageNotice from '../components/world/WorldStorageNotice'
import WorldSourceBadge from '../components/world/WorldSourceBadge'
import { getProject, projectKey, projectRegionPath } from '../projects/projectStore'
import { creationRules } from '../projects/worldCreation'
import { hasProjectHeightmap } from '../projects/elevationProject'
import { heightmapMapPath, heightmapPlanet, latestHeightmapClimate } from '../projects/heightmapWorld'
import { worldLayers, type WorldLayer } from '../projects/worldLayers'
import { useWorkflowTutorial } from '../tutorial/tutorialProgress'

const WorldDataPanel = lazy(() => import('../components/world/WorldDataPanel'))
const BrowserWorldBuildPanel = lazy(() => import('../components/world/BrowserWorldBuildPanel'))

/** Pick a Unicode glyph + color class based on body type and mass. */
function bodyIcon(planetType: string | undefined, massEarth: number | undefined) {
  switch (planetType) {
    case 'natural_satellite':
      return { glyph: '☽', cls: 'text-gray-400' }
    case 'gas_giant':
      return { glyph: '●', cls: 'text-orange-400' }
    case 'ice_giant':
      return { glyph: '●', cls: 'text-cyan-400' }
    case 'ocean_world':
      return { glyph: '●', cls: 'text-blue-400' }
    case 'terrestrial':
      return { glyph: '●', cls: 'text-stone-400' }
    case 'dwarf':
      return { glyph: '·', cls: 'text-gray-500' }
    default:
      // Fallback: mass-based heuristic for bodies with generic "planet" type
      if (massEarth != null && massEarth >= 50) return { glyph: '●', cls: 'text-orange-400' }
      if (massEarth != null && massEarth >= 5) return { glyph: '●', cls: 'text-cyan-400' }
      return { glyph: '●', cls: 'text-stone-400' }
  }
}

/** Render free-form narrative text with section headers and bullet points. */
function renderNarrative(text: string) {
  const sections = text.trim().split(/\n\s*\n/).filter(Boolean)
  const intro = sections[0] ?? ''
  const rest = sections.slice(1)
  return (
    <>
      <p className="text-gray-300 text-sm leading-relaxed whitespace-pre-line mb-3">
        {intro}
      </p>
      {rest.map((section: string, i: number) => {
        const lines = section.split('\n').map((l: string) => l.trim())
        const header = lines[0]?.replace(/[：:]\s*$/, '') ?? ''
        const bullets = lines
          .slice(1)
          .filter((l: string) => l.startsWith('- ') || l.startsWith('— '))
          .map((l: string) => l.replace(/^[-—]\s*/, ''))
        const hasBullets = bullets.length > 0
        return (
          <div key={i} className="mt-3">
            <h4 className="text-sm font-semibold text-amber-300 mb-1.5">{header}</h4>
            {hasBullets ? (
              <ul className="space-y-1.5 text-sm text-gray-300">
                {bullets.map((b: string, j: number) => (
                  <li key={j} className="flex gap-2">
                    <span className="text-amber-500/60 mt-0.5 shrink-0">›</span>
                    <span className="leading-relaxed">{b}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-gray-300 leading-relaxed whitespace-pre-line">
                {lines.join('\n')}
              </p>
            )}
          </div>
        )
      })}
    </>
  )
}

const WORLD_TABS = ['overview', 'data', 'astronomy', 'planets', 'climate', 'ecology', 'civilization', 'design-notes'] as const
const NATIVE_TABS = [...WORLD_TABS, 'narrate'] as const
type TabType = typeof NATIVE_TABS[number]
const tabIcons: Record<TabType, AtlasIconName> = {
  overview: 'overview', data: 'folder', astronomy: 'orbit', planets: 'geology', climate: 'climate',
  ecology: 'leaf', civilization: 'temple', 'design-notes': 'layers', narrate: 'stars',
}

export default function WorldDetail() {
  const { worldName } = useParams<{ worldName: string }>()
  const { t, i18n } = useTranslation('worlds')
  const desktopLayout = useIsDesktop()
  const buildingHere = useBrowserBuild(({ task }) => task?.job.world === worldName && busy(task))
  const staticMode = isStaticMode()
  const browserWorld = useQuery({ queryKey: projectKey(worldName ?? ''), queryFn: () => getProject(worldName!),
    enabled: staticMode && !!worldName, retry: false })
  const localWorld = staticMode && browserWorld.data && !browserWorld.data.published ? browserWorld.data : null

  const availableTabs: readonly TabType[] = staticMode ? WORLD_TABS : NATIVE_TABS

  const [searchParams, setSearchParams] = useSearchParams()
  const requestedTab = searchParams.get('tab') as TabType
  const activeTab = availableTabs.includes(requestedTab) ? requestedTab : availableTabs[0]
  const legacyLayer = staticMode && activeTab === 'data' ? searchParams.get('layer') : null

  // Branch and tab persisted in URL search params (?branch=climate-dev&tab=civilization)
  const selectedBranch = localWorld ? null : searchParams.get('branch') || null

  // Sync activeTab to URL
  const setActiveTabAndPersist = (tab: TabType) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (tab === 'overview') next.delete('tab')
      else next.set('tab', tab)
      // The selected document belongs to the previous tab's layer — drop it
      // so the new tab starts at its own _overview.md.
      next.delete('doc')
      if (tab !== 'data') next.delete('layer')
      return next
    }, { replace: true })
  }

  const catalog = useQuery({ queryKey: ['worlds'], queryFn: api.listWorlds, enabled: staticMode && browserWorld.isError })
  const storageFailure = staticMode && browserWorld.isError && !catalog.data?.includes(worldName ?? '')
  const loadPublished = !!worldName && !localWorld && legacyLayer === null && !storageFailure &&
    (!staticMode || !browserWorld.isPending)
  const {
    data: world,
    refetch: reloadWorld,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['world', worldName],
    queryFn: () => api.getWorld(worldName!),
    enabled: loadPublished,
  })
  const nativeStarter = !staticMode && world?.metadata?.tags?.includes(creationRules.starterTag)
  const archive = localWorld?.creationSnapshot
  const localOverview = useQuery({ queryKey: ['browser-world-overview', worldName, localWorld?.updatedAt],
    queryFn: async () => (await import('../projects/browserWorldOverview')).readBrowserWorldOverview(archive!),
    enabled: !!archive && activeTab !== 'data', retry: false, staleTime: Infinity })
  const overviewMaps = useQuery({ queryKey: ['mapPlanets', worldName, selectedBranch],
    queryFn: () => api.listMapPlanets(worldName!, selectedBranch),
    // The map index only depends on the selected world and branch. Wait for the
    // local/project distinction, but not the independent world description.
    enabled: loadPublished && !error,
    retry: false,
  })
  const guideMap = useWorkflowTutorial(state => state.progress?.step === 'map' && state.progress.world === worldName && !selectedBranch)

  const { data: publishedStellarSystem, isLoading: loadingSystem } = useQuery({
    queryKey: ['astronomy', worldName, selectedBranch],
    queryFn: () => api.getStellarSystem(worldName!, selectedBranch),
    enabled: loadPublished &&
      (activeTab === 'astronomy' || (activeTab === 'overview' && !!world && !world.stellar_system)),
    retry: false,
  })

  const { data: systemCatalog } = useQuery({
    queryKey: ['systemCatalog', worldName, selectedBranch],
    queryFn: () => api.getSystemCatalog(worldName!, selectedBranch),
    enabled: loadPublished && activeTab === 'astronomy',
    retry: false,
  })

  const { data: publishedPlanets } = useQuery({
    queryKey: ['planets', worldName, selectedBranch],
    queryFn: () => api.getPlanets(worldName!, selectedBranch),
    enabled: loadPublished && activeTab === 'planets',
    retry: false,
  })

  const { data: climateData } = useQuery({
    queryKey: ['climate', worldName, selectedBranch],
    queryFn: () => api.getClimate(worldName!, selectedBranch),
    enabled: !!worldName && (localWorld ? !!localWorld.build : loadPublished) && activeTab === 'climate',
    retry: false,
  })

  const { data: ecologyData } = useQuery({
    queryKey: ['ecology', worldName, selectedBranch],
    queryFn: () => api.getEcology(worldName!, selectedBranch),
    enabled: !!worldName && (localWorld ? !!localWorld.build : loadPublished) && activeTab === 'ecology',
    retry: false,
  })

  const TAB_LABELS: Record<TabType, string> = {
    overview: t('tab.overview'),
    astronomy: t('tab.astronomy'),
    planets: t('tab.planets'),
    climate: t('tab.climate'),
    ecology: t('tab.ecology'),
    civilization: t('tab.civilization'),
    'design-notes': t('tab.designNotes'),
    narrate: t('tab.narrate'),
    data: t('worldData.title'),
  }
  const waiting = isLoading || (staticMode && !!worldName && browserWorld.isPending)
  const offlineData = staticMode && !!error && browserWorld.data?.published === true
  const builtPlanet = Object.keys(localWorld?.build?.maps ?? {})[0]
  const localMap = localWorld && builtPlanet ? worldMapPath(localWorld.id, builtPlanet)
    : localWorld && hasProjectHeightmap(localWorld) ? heightmapMapPath(localWorld.id) : null
  const firstMappedPlanet = overviewMaps.data?.[0]
  const map = localMap ?? (worldName && firstMappedPlanet ? worldMapPath(worldName, guideMap ? firstMappedPlanet : null)
    + (selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : '') : null)
  const [snapshotHost, setSnapshotHost] = useState<HTMLDivElement | null>(null)
  const exportPlanets = localWorld
    ? localWorld.build ? Object.keys(localWorld.build.maps) : hasProjectHeightmap(localWorld) ? [heightmapPlanet] : []
    : overviewMaps.data ?? []
  const showBuild = activeTab === 'overview'
  const snapshot = localOverview.data
  const title = localWorld?.name ?? (nativeStarter ? world.metadata.description : worldName) ?? ''
  const overviewWorld = localWorld ? snapshot?.world : world
  const overviewSystem = localWorld ? snapshot?.stellarSystem : world?.stellar_system ?? publishedStellarSystem
  const stellarSystem = localWorld ? snapshot?.stellarSystem : publishedStellarSystem
  const planets = localWorld ? snapshot?.planets : publishedPlanets
  const stars = localWorld ? snapshot?.stellarSystem?.stars ?? [] : systemCatalog?.stars ?? []
  const latestClimate = localWorld ? latestHeightmapClimate(localWorld) : undefined
  const format = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 })
  const layerStatus = (layer: WorldLayer | 'design-notes') => {
    if (layer === 'design-notes') return 'noNotes'
    if (localWorld?.build && ['astronomy', 'geological', 'climate', 'ecology', 'civilization'].includes(layer)) return 'built'
    if (layer === 'climate' && latestClimate) return 'savedClimate'
    if (layer === 'geological' && latestClimate) return 'savedGrid'
    if (layer === 'geological' && localMap) return 'heightmap'
    if (archive && localOverview.isPending) return 'reading'
    if (localOverview.isError) return 'unavailable'
    return snapshot?.inputs.includes(layer) ? 'inputs' : 'notBuilt'
  }
  const layerDocuments = (layer: WorldLayer | 'design-notes') => localWorld ? (
    <p className="text-sm text-gray-300">{t(`browserOverview.status.${layerStatus(layer)}`)}</p>
  ) : <LayerDocuments worldName={worldName!} layer={layer} branch={selectedBranch} />

  const selectedTab = offlineData ? 'data' : activeTab
  const tabs = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const bar = tabs.current
    const button = bar?.querySelector<HTMLElement>('[aria-current]')
    if (!bar || !button) return
    const observer = new ResizeObserver(() => {
      if (bar.scrollWidth > bar.clientWidth) {
        bar.scrollLeft = button.offsetLeft - (bar.clientWidth - button.offsetWidth) / 2
      }
    })
    observer.observe(bar)
    return () => observer.disconnect()
  }, [selectedTab, waiting, i18n.language])

  if (storageFailure) return <div className="world-page">
    {catalog.isPending ? <p role="status">{t('worldData.loading')}</p>
      : <WorldStorageNotice query={browserWorld} showWorlds />}
  </div>

  if (worldName && legacyLayer !== null) {
    return <Navigate to={projectRegionPath(worldName, legacyLayer, selectedBranch)} replace />
  }

  return (
    <div className="world-detail">
      <div className="world-detail-content">
        {!worldName && (
          <div className="text-center py-12 text-gray-400">{t('status.noWorld')}</div>
        )}

        {worldName && <Link to="/worlds" className="atlas-text-action text-space-muted hover:text-neon-cyan">
          <AtlasIcon name="back" className="size-4" />{t('title.list')}
        </Link>}
        {error && !offlineData && (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-8 text-red-300">
            <span>{t('status.loadError')}: {error.message}</span>
            <button type="button" className="atlas-tool-button" onClick={() => void reloadWorld()}>
              {t('common:action.retry')}
            </button>
          </div>
        )}

        {worldName && (!error || offlineData) && (
          <>
            <header>
              <div className="overview-title">
                <div className="flex min-w-0 flex-wrap items-center gap-3">
                  <h1 className="atlas-page-title">
                    {title}
                  </h1>
                  {staticMode && (waiting ? <WorldPlaceholder className="h-5 w-20" />
                    : <WorldSourceBadge source={localWorld ? 'browser' : offlineData ? 'offline' : 'published'} />)}
                </div>
                {waiting ? <div className="flex max-w-full items-center gap-2">
                  <WorldPlaceholder className="h-11 w-28 md:h-[38px]" />
                  <WorldPlaceholder className="h-11 w-24 md:h-[38px]" />
                </div> : <div className="flex flex-wrap items-center gap-2">
                  {!offlineData && (!localWorld || localWorld.creationSnapshot) && <WorldUpgrade
                    key={JSON.stringify([worldName, selectedBranch])} world={worldName}
                    branch={selectedBranch} published={staticMode && !localWorld} />}
                  {!staticMode && world && overviewMaps.data?.length === 0 &&
                    (selectedBranch || !(worldName === 'earth' || world.reference_anchor)) &&
                    <WorldHeightmapImport key={JSON.stringify([worldName, selectedBranch, "import"])} world={worldName}
                      branch={selectedBranch} planets={world.planet_ids ?? []} />}
                  {showBuild && exportPlanets.length === 1 &&
                    <Link className="atlas-tool-button gap-2" to={mapExportPath(worldName, exportPlanets[0], selectedBranch)}>
                      <AtlasIcon name="download" className="size-4" />{t('map:mapExport.title')}
                    </Link>}
                  {map && <Link to={map} data-tutorial-anchor={localMap ? 'browserMap' : 'map'} className="atlas-primary">
                    <AtlasIcon name="globe" className="size-4" />{t('library.explore')}
                  </Link>}
                  {!map && !localWorld && !offlineData && overviewMaps.isLoading &&
                    <WorldLoadingLabel>{t('library.loadingMap')}</WorldLoadingLabel>}
                </div>}
              </div>
            </header>
            <div ref={tabs} className="overview-tabs">
              {(offlineData ? ['data'] as const : availableTabs).map(tab => (
                <button key={tab} type="button" aria-current={selectedTab === tab ? 'page' : undefined}
                  onClick={() => setActiveTabAndPersist(tab)}>
                  <AtlasIcon name={tabIcons[tab]} className="size-4" />{TAB_LABELS[tab]}
                </button>
              ))}
            </div>

            {waiting && (showBuild
              ? <WorldSummary title={title} loading openAstronomy={() => setActiveTabAndPersist('astronomy')} />
              : <WorldLoadingLabel>{t('library.loadingOverview')}</WorldLoadingLabel>)}
          </>
        )}
        {worldName && !waiting && (!error || offlineData) && (
          <>
            {(activeTab === 'data' || offlineData) && <Suspense fallback={<p>{t('worldData.loading')}</p>}>
              <WorldDataPanel key={worldName} id={worldName} published={!localWorld} publishedAvailable={!!world}
                planets={exportPlanets} branch={selectedBranch} snapshotHost={setSnapshotHost}
                loadingMaps={!localWorld && overviewMaps.isLoading} />
            </Suspense>}

            <div className="overview-sections" hidden={!showBuild || offlineData}>
              {showBuild && (overviewWorld || localWorld) && <WorldSummary
                title={title}
                metadata={overviewWorld?.metadata}
                seed={overviewWorld?.seed?.seed}
                system={overviewSystem}
                loading={loadingSystem || localOverview.isLoading}
                openAstronomy={() => setActiveTabAndPersist('astronomy')}
              />}

              {!desktopLayout && (staticMode || activeTab !== 'data') ? (showBuild && !buildingHere && <p role="status" className="flex items-start gap-2 text-sm leading-relaxed text-space-muted">
                <AtlasIcon name="help" className="mt-0.5 size-4" />{t('browserBuild.mobileUnavailable')}
              </p>) : <>
                {!staticMode && world && (
                  <WorldBuildPanel
                    key={JSON.stringify([worldName, selectedBranch])}
                    world={worldName}
                    branch={selectedBranch}
                    readOnly={!selectedBranch && (worldName === 'earth' || world.reference_anchor === true)}
                    visible={showBuild}
                    hasMap={!!firstMappedPlanet}
                    snapshotHost={snapshotHost}
                  />
                )}

                {localWorld && <Suspense fallback={null}>
                  <BrowserWorldBuildPanel key={localWorld.id} project={localWorld} visible={showBuild} />
                </Suspense>}
              </>}

              {showBuild && !localWorld && !offlineData && <WorldCityEntry world={worldName} branch={selectedBranch} />}

              {showBuild && localWorld && <section className="overview-panel" aria-labelledby="world-layer-status">
                <h2 id="world-layer-status" className="overview-heading mb-3"><AtlasIcon name="layers" />{t('browserOverview.layers')}</h2>
                <dl className="divide-y divide-space-border text-sm">
                  {worldLayers.map(layer => {
                    const tab = layer === 'geological' ? 'planets' : layer
                    return <div key={layer} className="grid grid-cols-[minmax(6rem,1fr)_2fr] items-baseline gap-2 py-2">
                      <dt>{tab === 'physics' || tab === 'chemistry' ? t(`layer.${layer}`) :
                        <button type="button" className="inline-flex min-h-9 items-center gap-1 text-neon-cyan hover:underline"
                          onClick={() => setActiveTabAndPersist(tab)}>{t(`layer.${layer}`)}<AtlasIcon name="arrow" className="size-4" /></button>}</dt>
                      <dd className="text-gray-300">{t(`browserOverview.status.${layerStatus(layer)}`)}</dd>
                    </div>
                  })}
                </dl>
              </section>}
            </div>

            {activeTab === 'astronomy' && (
              <LayerTabSection
                worldName={worldName!}
                tab="astronomy"
                documents={layerDocuments('astronomy')}
                input={!!localWorld}
                derived={localWorld && !stellarSystem ? null : (
              <div>
                {stellarSystem ? (
                  <div>
                    <p className="mb-4">
                      <span className="text-gray-500">{t('field.systemName')}</span>
                      {stellarSystem.name}
                    </p>

                    {/* System description / formation history */}
                    {stellarSystem.description && (
                      <section className="mb-6 bg-space-surface/40 rounded-lg p-5 border border-space-border">
                        {renderNarrative(stellarSystem.description as string)}
                      </section>
                    )}

                    {/* Body encyclopedia — merged system catalog (auto-generated
                        from stellar.yaml + planets.yaml; planets.yaml is
                        authoritative for shared fields) */}
                    {(stars.length > 0 || (systemCatalog?.bodies?.length ?? 0) > 0) && (
                      <section className="mb-6">
                        <h3 className="text-sm font-semibold text-gray-400 uppercase tracking-wide mb-3">
                          {t('detail.bodyEncyclopedia')}
                          <span className="ml-2 text-xs text-gray-600 normal-case tracking-normal">
                            {!localWorld && t('detail.bodyEncyclopediaHint')}
                          </span>
                        </h3>

                        {/* Star cards */}
                        {stars.length > 0 && (
                          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 mb-3">
                            {stars.map((star: any) => (
                              <div
                                key={star.id}
                                className="bg-space-surface/60 rounded-lg p-4 border border-space-border"
                              >
                                <div className="flex items-center gap-2 mb-2">
                                  <span className="text-yellow-400">★</span>
                                  <span className="font-semibold text-neon-cyan">
                                    {star.name ?? star.id}
                                  </span>
                                  <span className="text-xs text-gray-600 font-mono">{star.id}</span>
                                  <span className="text-xs px-1.5 py-0.5 rounded bg-yellow-400/15 text-yellow-300 border border-yellow-400/20">
                                    {star.spectral_class ?? '?'}{star.luminosity_class ?? ''}
                                  </span>
                                </div>
                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1 text-sm">
                                  {star.luminosity_sol != null && (
                                    <p><span className="text-gray-500">{t('field.luminosity')}</span>{star.luminosity_sol} L☉</p>
                                  )}
                                  {star.mass_sol != null && (
                                    <p><span className="text-gray-500">{t('field.mass')}</span>{star.mass_sol} M☉</p>
                                  )}
                                  {star.radius_sol != null && (
                                    <p><span className="text-gray-500">{t('field.radius')}</span>{star.radius_sol} R☉</p>
                                  )}
                                  {star.temperature_k != null && (
                                    <p><span className="text-gray-500">{t('field.temperature')}</span>{Math.round(star.temperature_k)} K</p>
                                  )}
                                  {star.age_gyr != null && (
                                    <p><span className="text-gray-500">{t('field.age')}</span>{star.age_gyr} Gyr</p>
                                  )}
                                  {star.ms_lifetime_gyr != null && (
                                    <p><span className="text-gray-500">{t('field.msLifetime')}</span>{star.ms_lifetime_gyr} Gyr</p>
                                  )}
                                  {star.evolution_progress != null && (
                                    <p>
                                      <span className="text-gray-500">{t('field.evolutionProgress')}</span>
                                      {(star.evolution_progress * 100).toFixed(1)}%
                                    </p>
                                  )}
                                  {star.habitable_zone_center_au != null && (
                                    <p><span className="text-gray-500">{t('field.habitableZoneCenter')}</span>{star.habitable_zone_center_au} AU</p>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Body cards — hierarchical by parent_id (satellites nest under
                            their planet; planets orbit the star shown above) */}
                        {systemCatalog && (() => {
                          const bodies = (systemCatalog.bodies as any[]) ?? []
                          const bodyIds = new Set(bodies.map((b: any) => b.id))
                          const childrenOf = new Map<string, any[]>()
                          for (const b of bodies) {
                            if (b.parent_id && bodyIds.has(b.parent_id)) {
                              const list = childrenOf.get(b.parent_id) ?? []
                              list.push(b)
                              childrenOf.set(b.parent_id, list)
                            }
                          }
                          // Roots = bodies whose parent is a star (or unknown), i.e. not another body
                          const roots = bodies.filter(
                            (b: any) => !b.parent_id || !bodyIds.has(b.parent_id),
                          )

                          const renderBodyCard = (body: any) => {
                            const phys = body.physical ?? {}
                            const orb = body.orbit ?? {}
                            const der = body.derived ?? {}
                            const icon = bodyIcon(body.body_type, phys.mass_earth)
                            return (
                              <div className="bg-space-surface/60 rounded-lg p-4 border border-space-border">
                                <div className="flex items-center gap-2 mb-2 flex-wrap">
                                  <span className={icon.cls}>{icon.glyph}</span>
                                  <span className="font-semibold text-neon-cyan">
                                    {body.name ?? body.id}
                                  </span>
                                  <span className="text-xs text-gray-600 font-mono">{body.id}</span>
                                  {systemCatalog.target_body_id === body.id && (
                                    <span className="text-xs px-1.5 py-0.5 rounded bg-neon-cyan/15 text-neon-cyan border border-neon-cyan/20">
                                      {t('detail.targetBody')}
                                    </span>
                                  )}
                                  {der.tidally_locked && (
                                    <span className="text-xs px-1.5 py-0.5 rounded bg-amber-400/15 text-amber-300 border border-amber-400/20">
                                      {t('detail.tidallyLocked')}
                                    </span>
                                  )}
                                  {der.in_conservative_habitable_zone && (
                                    <span className="text-xs px-1.5 py-0.5 rounded bg-green-400/15 text-green-300 border border-green-400/20">
                                      {t('detail.inHabitableZone')}
                                    </span>
                                  )}
                                </div>
                                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                                  {phys.mass_earth != null && (
                                    <p><span className="text-gray-500">{t('field.mass')}</span>{formatMass(phys.mass_earth)}</p>
                                  )}
                                  {phys.radius_earth != null && (
                                    <p><span className="text-gray-500">{t('field.radius')}</span>{formatRadius(phys.radius_earth)}</p>
                                  )}
                                  {phys.gravity_m_s2 != null && (
                                    <p><span className="text-gray-500">{t('field.gravity')}</span>{phys.gravity_m_s2} m/s²</p>
                                  )}
                                  {phys.rotation_period_days != null && (
                                    <p><span className="text-gray-500">{t('field.rotation')}</span>{phys.rotation_period_days} {t('unit.days')}</p>
                                  )}
                                  {phys.axial_tilt_deg != null && (
                                    <p><span className="text-gray-500">{t('field.tilt')}</span>{phys.axial_tilt_deg}°</p>
                                  )}
                                  {phys.albedo != null && (
                                    <p><span className="text-gray-500">{t('field.albedo')}</span>{phys.albedo}</p>
                                  )}
                                  {orb.semi_major_axis_au != null && (
                                    <p>
                                      <span className="text-gray-500">{t('field.orbit')}</span>
                                      {orb.semi_major_axis_au < 0.01
                                        ? `${(orb.semi_major_axis_au * 149597870.7).toFixed(0)} km`
                                        : `${orb.semi_major_axis_au} AU`}
                                      {body.parent_id ? t('detail.orbiting', { parent: body.parent_id }) : ''}
                                    </p>
                                  )}
                                  {orb.period_days != null && (
                                    <p><span className="text-gray-500">{t('field.orbitalPeriod')}</span>{orb.period_days} {t('unit.days')}</p>
                                  )}
                                  {orb.eccentricity != null && (
                                    <p><span className="text-gray-500">{t('field.eccentricity')}</span>{orb.eccentricity}</p>
                                  )}
                                  {orb.inclination_deg != null && (
                                    <p><span className="text-gray-500">{t('field.inclination')}</span>{orb.inclination_deg}°</p>
                                  )}
                                  {der.instellation_earth_ratio != null && (
                                    <p><span className="text-gray-500">{t('field.instellation')}</span>{der.instellation_earth_ratio}{t('unit.earthRatio')}</p>
                                  )}
                                  {der.equilibrium_temperature_k != null && (
                                    <p><span className="text-gray-500">{t('field.equilibriumTemp')}</span>{der.equilibrium_temperature_k} K</p>
                                  )}
                                  {der.solar_day_days != null && (
                                    <p><span className="text-gray-500">{t('field.solarDay')}</span>{der.solar_day_days} {t('unit.days')}</p>
                                  )}
                                  {der.days_per_year != null && (
                                    <p><span className="text-gray-500">{t('field.daysPerYear')}</span>{der.days_per_year} {t('unit.solarDays')}</p>
                                  )}
                                  {body.atmosphere && (
                                    <p>
                                      <span className="text-gray-500">{t('field.atmosphere')}</span>
                                      {body.atmosphere.surface_pressure_atm ?? 1} atm
                                      {body.atmosphere.greenhouse_factor
                                        ? t('detail.greenhouse', { k: body.atmosphere.greenhouse_factor })
                                        : ''}
                                    </p>
                                  )}
                                  {body.hydrosphere?.water_coverage != null && (
                                    <p>
                                      <span className="text-gray-500">{t('field.waterCoverage')}</span>
                                      {Math.round(body.hydrosphere.water_coverage * 100)}%
                                    </p>
                                  )}
                                </div>
                                {body.description?.surface && (
                                  <p className="mt-2 pt-2 border-t border-space-border/50 text-sm text-gray-400">
                                    {body.description.surface}
                                  </p>
                                )}
                              </div>
                            )
                          }

                          const renderNode = (body: any, depth: number) => {
                            const children = childrenOf.get(body.id) ?? []
                            return (
                              <div key={body.id}>
                                <div style={{ marginLeft: depth * 24 }}>{renderBodyCard(body)}</div>
                                {children.length > 0 && (
                                  <div className="mt-3 space-y-3">
                                    {children.map((c: any) => renderNode(c, depth + 1))}
                                  </div>
                                )}
                              </div>
                            )
                          }

                          return (
                            <div className="space-y-3">
                              {roots.map((b: any) => renderNode(b, 0))}
                            </div>
                          )
                        })()}
                      </section>
                    )}
                    {localWorld && snapshot?.stellarSystem?.orbits.map(orbit => (
                      <p key={orbit.body_id} className="mt-2 text-sm text-gray-300">
                        <span className="text-gray-500">{t('field.orbit')}</span>
                        {orbit.body_id} {t('detail.orbiting', { parent: orbit.parent_id })}
                        {typeof orbit.semi_major_axis_au === 'number' && ` · ${format.format(orbit.semi_major_axis_au)} AU`}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p className="text-gray-500">{t('detail.noStarSystem')}</p>
                )}
              </div>
                )}
              />
            )}

            {activeTab === 'planets' && (
              <LayerTabSection
                worldName={worldName!}
                tab="planets"
                documents={layerDocuments('geological')}
                input={!!localWorld}
                derived={localWorld && !planets?.length ? null : (
              <div>
                {planets ? (
                  <div className="space-y-4">
                    {planets.length > 0 ? (
                      planets.map((planet: any) => (
                        <div
                          key={planet.id}
                          className="bg-space-surface/60 rounded-lg p-4 border border-space-border"
                        >
                          <div className="flex items-center gap-2 mb-3">
                            <span className={bodyIcon(planet.planet_type, planet.mass).cls}>
                              {bodyIcon(planet.planet_type, planet.mass).glyph}
                            </span>
                            <span className="font-semibold text-neon-cyan">
                              {planet.name}
                            </span>
                            <span className="text-xs text-gray-600 font-mono">
                              {planet.id}
                            </span>
                            <span className="text-xs px-1.5 py-0.5 rounded bg-space-surface text-gray-400 border border-space-border">
                              {planet.planet_type}
                            </span>
                          </div>

                          {/* Physical properties */}
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1 text-sm mb-3">
                            <p>
                              <span className="text-gray-500">{t('field.orbit')}</span>
                              {planet.orbits}
                            </p>
                            <p>
                              <span className="text-gray-500">{t('field.mass')}</span>
                              {typeof planet.mass === 'number' ? formatMass(planet.mass) : '—'}
                            </p>
                            <p>
                              <span className="text-gray-500">{t('field.radius')}</span>
                              {typeof planet.radius === 'number' ? formatRadius(planet.radius) : '—'}
                            </p>
                            <p>
                              <span className="text-gray-500">{t('field.albedo')}</span>
                              {planet.albedo ?? '—'}
                            </p>
                            {planet.rotation_period_days != null && (
                              <p>
                                <span className="text-gray-500">{t('field.rotationPeriod')}</span>
                                {planet.rotation_period_days} {t('unit.days')}
                              </p>
                            )}
                            {planet.axial_tilt_deg != null && (
                              <p>
                                <span className="text-gray-500">{t('field.axialTilt')}</span>
                                {planet.axial_tilt_deg}°
                              </p>
                            )}
                            {planet.magnetic_field_strength != null && (
                              <p>
                                <span className="text-gray-500">{t('field.magneticField')}</span>
                                {planet.magnetic_field_strength} μT
                              </p>
                            )}
                          </div>

                          {/* Sub-systems: atmosphere, hydrosphere, lithosphere */}
                          <div className="flex flex-wrap gap-2 text-xs">
                            {planet.atmosphere && (
                              <span className="px-2 py-1 rounded bg-blue-900/30 text-blue-300 border border-blue-800/30">
                                {t('badge.atmosphere')} {planet.atmosphere.surface_pressure_atm} atm
                                {planet.atmosphere.composition &&
                                  ` · ${Object.keys(planet.atmosphere.composition).join(', ')}`}
                              </span>
                            )}
                            {planet.hydrosphere && (
                              <span className="px-2 py-1 rounded bg-cyan-900/30 text-cyan-300 border border-cyan-800/30">
                                {t('badge.hydrosphere')} {Math.round((planet.hydrosphere.water_coverage ?? 0) * 100)}%
                                {planet.hydrosphere.salinity_ppt != null &&
                                  ` · ${planet.hydrosphere.salinity_ppt}‰`}
                              </span>
                            )}
                            {planet.lithosphere && (
                              <span className="px-2 py-1 rounded bg-amber-900/30 text-amber-300 border border-amber-800/30">
                                {t('badge.lithosphere')}
                                {planet.lithosphere.has_plate_tectonics
                                  ? ` · ${planet.lithosphere.num_plates} ${t('badge.plates')}`
                                  : ` · ${t('badge.noPlates')}`}
                              </span>
                            )}
                            {planet.satellite_ids?.length > 0 && (
                              <span className="px-2 py-1 rounded bg-purple-900/30 text-purple-300 border border-purple-800/30">
                                {planet.satellite_ids.length} {t('badge.satellites')}
                              </span>
                            )}
                          </div>
                        </div>
                      ))
                    ) : (
                      <p className="text-gray-500">{t('detail.noGeologyData')}</p>
                    )}
                  </div>
                ) : (
                  <p className="text-gray-500">{t('detail.noGeologyLayer')}</p>
                )}
              </div>
                )}
              />
            )}

            {activeTab === 'climate' && <>
              <TemperatureTrialEntry key={selectedBranch ?? ''} world={worldName!} branch={selectedBranch} preferred={searchParams.get('planet')} />
              <LayerTabSection
                worldName={worldName!}
                tab="climate"
                documents={layerDocuments('climate')}
                derived={localWorld && !localWorld.build ? latestClimate && (
                  <dl className="grid grid-cols-2 gap-4 text-sm">
                    {[
                      [t('browserOverview.climate.solver'), `${latestClimate.solver === 'orogen' ? t('playground:ebm.model.fast.name') : 'EBM'} ${latestClimate.inputs.solver_version}`],
                      [t('parameters.grid'), format.format(latestClimate.cells)],
                      [t('field.axialTilt'), `${format.format(latestClimate.inputs.forcing.axial_tilt_deg)}°`],
                      ...(latestClimate.solver === 'ebm' ? [[t('field.albedo'), format.format(latestClimate.inputs.forcing.albedo)]] : []),
                    ].map(([label, value]) => <div key={label}>
                      <dt className="text-gray-400">{label}</dt>
                      <dd className="mt-0.5 tabular-nums">{value}</dd>
                    </div>)}
                  </dl>
                ) : (
              <div>
                {climateData ? (
                  <pre className="text-sm text-gray-300 whitespace-pre-wrap font-mono bg-space-surface/40 rounded-lg p-4 overflow-auto">
                    {JSON.stringify(climateData, null, 2)}
                  </pre>
                ) : (
                  <p className="text-gray-500">{t('detail.noClimateData')}</p>
                )}
              </div>
                )}
              />
            </>}

            {activeTab === 'ecology' && (
              <LayerTabSection
                worldName={worldName!}
                tab="ecology"
                documents={layerDocuments('ecology')}
                derived={localWorld ? null : (
              <div>
                {ecologyData ? (
                  <pre className="text-sm text-gray-300 whitespace-pre-wrap font-mono bg-space-surface/40 rounded-lg p-4 overflow-auto">
                    {JSON.stringify(ecologyData, null, 2)}
                  </pre>
                ) : (
                  <p className="text-gray-500">{t('detail.noEcologyData')}</p>
                )}
              </div>
                )}
              />
            )}

            {activeTab === 'civilization' && (
              <div className="space-y-4">
                {!localWorld && <CivMapEntry world={worldName!} branch={selectedBranch} />}
                {layerDocuments('civilization')}
              </div>
            )}

            {activeTab === 'design-notes' && (
              layerDocuments('design-notes')
            )}

            {activeTab === 'narrate' && !staticMode && (
              <NarratorPanel worldName={worldName!} branch={selectedBranch} />
            )}
          </>
        )}
      </div>
    </div>
  )
}
