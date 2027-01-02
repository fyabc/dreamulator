import DiscoverWorld from '../components/world/DiscoverWorld'
import { useWorldSystemCatalog } from '../components/world/useWorldSystemCatalog'
import AstronomyOverview from '../components/world/AstronomyOverview'
import { mapExportPath, worldMapPath, worldOverviewPath } from '../projects/worldRoutes'
import { useParams, Link, Navigate, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { worldLoadError } from '../api/staticDataError'
import { savedClimateMapPath } from '../api/climateTrials'
import ClimateOverview from '../components/world/ClimateOverview'
import { climateMapLink, climatePlanet } from '../components/world/climateModel'
import GeologyOverview from '../components/world/GeologyOverview'
import { geologyMapLink } from '../components/world/geologyModel'
import NarratorPanel from '../components/NarratorPanel'
import LayerDocuments from '../components/LayerDocuments'
import { identifyNote } from '../projects/settingFiles'
import { readNote } from '../projects/noteText'
import CivMapEntry from '../components/civmap/CivMapEntry'
import AtlasIcon, { type AtlasIconName } from '../components/AtlasIcon'
import { WorldLoadingLabel, WorldPlaceholder } from '../components/world/WorldLoading'
import WorldSummary from '../components/world/WorldSummary'
import '../components/world/worldOverview.css'
import WorldCityEntry from '../components/world/WorldCityEntry'
import LifeOverview from '../components/world/LifeOverview'
import { hasDesignRecord } from '../components/world/designNotes'
import ProjectCopy from '../components/world/ProjectCopy'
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
const LocalBranchPanel = lazy(() => import('../components/world/LocalBranchPanel'))
const BrowserWorldBuildPanel = lazy(() => import('../components/world/BrowserWorldBuildPanel'))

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
  const staticMode = isStaticMode()
  const browserWorld = useQuery({ queryKey: projectKey(worldName ?? ''), queryFn: () => getProject(worldName!),
    enabled: staticMode && !!worldName, retry: false })
  const rootWorld = staticMode && browserWorld.data && !browserWorld.data.published ? browserWorld.data : null
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedBranch = searchParams.get('branch') || null
  const resolved = useQuery({
    queryKey: [...projectKey(worldName ?? ''), 'branch', selectedBranch, rootWorld?.updatedAt],
    queryFn: async () => (await import('../projects/branchFiles')).branchView(rootWorld!, selectedBranch),
    enabled: !!rootWorld && !!selectedBranch, retry: false, gcTime: 0,
  })
  const localWorld = selectedBranch && rootWorld ? resolved.data ?? null : rootWorld

  const canWriteNotes = staticMode ? !!localWorld : !['demo', 'earth'].includes(worldName?.toLowerCase() ?? '')
  const noteFiles = useQuery({ queryKey: ['setting-files', worldName], queryFn: () => api.settingFiles(worldName!),
    enabled: canWriteNotes && !staticMode, retry: false })
  const requestedTab = searchParams.get('tab') as TabType
  const notesFor = (layer: WorldLayer | 'design-notes') => Object.entries(localWorld?.documents ?? noteFiles.data ?? {}).flatMap(([path, source]) => {
    const info = identifyNote(path)
    if (!info || info.subject !== layer || info.trash) return []
    const note = readNote(path, source)
    return localWorld || (!selectedBranch && note.private) ? [note] : []
  })
  const designNotes = notesFor('design-notes').filter(note => hasDesignRecord({
    has_content: !!note.body.trim(), type: note.kind, status: note.status,
  }))
  const designs = useQuery({
    queryKey: ['layer-documents', worldName, 'design-notes', selectedBranch],
    queryFn: () => api.listDesignDocuments(worldName!, selectedBranch),
    enabled: !!worldName && !rootWorld && (!staticMode || !browserWorld.isPending),
    retry: false, staleTime: 30_000,
  })
  const checkPrivate = canWriteNotes && !staticMode && !selectedBranch
  const hasNotes = !!designNotes.length || (!localWorld && designs.data?.some(hasDesignRecord))
  const notesFailed = !localWorld && (designs.isError || (checkPrivate && noteFiles.isError))
  const confirmedEmpty = !hasNotes && (!!localWorld || (
    (!checkPrivate || (noteFiles.isSuccess && !noteFiles.isFetching)) &&
    designs.isSuccess && !designs.isFetching
  ))
  const showDesign = hasNotes || notesFailed || (requestedTab === 'design-notes' && !confirmedEmpty)
  const availableTabs: readonly TabType[] = (staticMode ? WORLD_TABS : NATIVE_TABS)
    .filter(tab => tab !== 'design-notes' || showDesign)
  const activeTab = availableTabs.includes(requestedTab) ? requestedTab : availableTabs[0]
  const legacyLayer = staticMode && activeTab === 'data' ? searchParams.get('layer') : null
  useEffect(() => {
    if (confirmedEmpty && requestedTab === 'design-notes') {
      const next = new URLSearchParams(searchParams)
      next.delete('tab')
      next.delete('doc')
      setSearchParams(next, { replace: true })
    }
  }, [confirmedEmpty, requestedTab, searchParams, setSearchParams])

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
  const loadPublished = !!worldName && !rootWorld && legacyLayer === null && !storageFailure &&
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
  const localOverview = useQuery({ queryKey: ['browser-world-overview', worldName, selectedBranch, localWorld?.updatedAt],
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

  const { data: publishedStellarSystem, isLoading: loadingSystem, isError: systemError, refetch: retrySystem } = useQuery({
    queryKey: ['astronomy', worldName, selectedBranch],
    queryFn: () => api.getStellarSystem(worldName!, selectedBranch),
    enabled: loadPublished &&
      (activeTab === 'astronomy' || (activeTab === 'overview' && !!world && !world.stellar_system)),
    retry: false,
  })

  const showCatalog = (loadPublished || !!localWorld?.build) && activeTab === 'astronomy'
  const catalogQuery = useWorldSystemCatalog(showCatalog ? worldName : undefined, selectedBranch)

  const planetQuery = useQuery({
    queryKey: ['planets', worldName, selectedBranch],
    queryFn: () => api.getPlanets(worldName!, selectedBranch),
    enabled: loadPublished && (activeTab === 'planets' || (showCatalog && catalogQuery.unbuilt)),
    retry: false,
  })

  const climate = useQuery({
    queryKey: ['climateSummary', worldName, selectedBranch, localWorld?.build?.savedAt],
    queryFn: () => api.getClimateSummary(worldName!, selectedBranch),
    enabled: !!worldName && (localWorld ? !!localWorld.build : loadPublished) && activeTab === 'climate',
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
  const waiting = isLoading || (rootWorld && selectedBranch && resolved.isPending) || (staticMode && !!worldName && browserWorld.isPending)
  const offlineData = staticMode && !!error && browserWorld.data?.published === true
  const builtPlanet = Object.keys(localWorld?.build?.maps ?? {})[0]
  const localMap = localWorld && builtPlanet ? worldMapPath(localWorld.id, builtPlanet)
    + (selectedBranch ? '?' + new URLSearchParams({ branch: selectedBranch }) : '')
    : localWorld && hasProjectHeightmap(localWorld) ? heightmapMapPath(localWorld.id) : null
  const firstMappedPlanet = overviewMaps.data?.[0]
  const map = localMap ?? (worldName && firstMappedPlanet ? worldMapPath(worldName, guideMap ? firstMappedPlanet : null)
    + (selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : '') : null)
  const [snapshotHost, setSnapshotHost] = useState<HTMLDivElement | null>(null)
  const exportPlanets = localWorld
    ? localWorld.build ? Object.keys(localWorld.build.maps) : hasProjectHeightmap(localWorld) ? [heightmapPlanet] : []
    : overviewMaps.data ?? []
  const requested = searchParams.get('planet')
  const planets = localWorld ? localOverview.data?.planets : planetQuery.data
  const selectedMap = requested && (exportPlanets.includes(requested) || planets?.some(p => p.id === requested))
    ? requested : exportPlanets[0]
  const climateTrial = localWorld && !localWorld.build ? latestHeightmapClimate(localWorld) : undefined
  const climateTarget = climateTrial?.planet ?? climatePlanet(climate.data, exportPlanets)
  let mapEntry = map
  if (activeTab === 'climate' && worldName && climateTarget) {
    mapEntry = climateTrial ? savedClimateMapPath(worldName, climateTrial)
      : climateMapLink(worldName, climateTarget, selectedBranch, 'temperature')
  } else if (activeTab === 'planets' && worldName) {
    mapEntry = selectedMap && exportPlanets.includes(selectedMap)
      ? geologyMapLink(worldName, selectedMap, selectedBranch, 'terrain') : null
  }
  const showBuild = activeTab === 'overview'
  const snapshot = localOverview.data
  const title = localWorld?.name ?? (nativeStarter ? world.metadata.description : worldName) ?? ''
  const overviewWorld = localWorld ? snapshot?.world : world
  const overviewSystem = localWorld ? snapshot?.stellarSystem : world?.stellar_system ?? publishedStellarSystem
  const stellarSystem = localWorld ? snapshot?.stellarSystem : publishedStellarSystem
  const layerStatus = (layer: WorldLayer | 'design-notes') => {
    if (layer === 'design-notes') return 'noNotes'
    if (localWorld?.build && ['astronomy', 'geological', 'climate', 'ecology', 'civilization'].includes(layer)) return 'built'
    if (layer === 'climate' && climateTrial) return 'savedClimate'
    if (layer === 'geological' && climateTrial) return 'savedGrid'
    if (layer === 'geological' && localMap) return 'heightmap'
    if (archive && localOverview.isPending) return 'reading'
    if (localOverview.isError) return 'unavailable'
    return snapshot?.inputs.includes(layer) ? 'inputs' : 'notBuilt'
  }
  const layerDocuments = (layer: WorldLayer | 'design-notes') => {
    const notes = layer === 'design-notes' ? designNotes : notesFor(layer)
    if (layer === 'ecology' || layer === 'civilization') return <LifeOverview
      key={JSON.stringify([worldName, selectedBranch, layer])} worldName={worldName!} layer={layer}
      branch={selectedBranch} notes={notes} writable={canWriteNotes} local={!!localWorld}
      savedAt={localWorld?.build?.savedAt} maps={exportPlanets} />
    if (layer === 'climate') return <ClimateOverview
      key={JSON.stringify([worldName, selectedBranch])} worldName={worldName!} branch={selectedBranch}
      notes={notes} writable={canWriteNotes} local={!!localWorld}
      data={climate.data} trial={climateTrial} target={climateTarget}
      loading={climate.isLoading || overviewMaps.isLoading}
      failed={climate.isError || overviewMaps.isError}
      retry={() => {
        if (climate.isError) void climate.refetch()
        if (overviewMaps.isError) void overviewMaps.refetch()
      }} />
    if (layer === 'geological') return <GeologyOverview
      key={JSON.stringify([worldName, selectedBranch])} worldName={worldName!} branch={selectedBranch}
      notes={notes} writable={canWriteNotes} local={!!localWorld} planets={planets ?? []} maps={exportPlanets}
      loading={localWorld ? localOverview.isLoading : planetQuery.isLoading || overviewMaps.isLoading}
      failed={localWorld ? localOverview.isError : planetQuery.isError || overviewMaps.isError}
      retry={() => {
        if (!localWorld) { void planetQuery.refetch(); void overviewMaps.refetch() }
        else if (archive) void localOverview.refetch()
      }} />
    if (layer === 'astronomy') return <AstronomyOverview
      key={JSON.stringify([worldName, selectedBranch])} worldName={worldName!} branch={selectedBranch}
      notes={notes} writable={canWriteNotes} local={!!localWorld}
      system={stellarSystem} catalog={showCatalog && !catalogQuery.unbuilt ? catalogQuery.catalog : undefined} planets={planets}
      loading={(showCatalog && catalogQuery.loading) || (localWorld ? localOverview.isLoading : loadingSystem)}
      failed={(showCatalog && !!catalogQuery.error && !catalogQuery.unbuilt) || (localWorld ? localOverview.isError : systemError)}
      retry={() => {
        if (showCatalog) catalogQuery.retry()
        if (!localWorld) void retrySystem()
        else if (archive) void localOverview.refetch()
      }} />
    return <>
      {localWorld && layer !== 'design-notes' && <p className="text-sm text-gray-300 mb-3">{t(`browserOverview.status.${layerStatus(layer)}`)}</p>}
      <LayerDocuments key={layer} worldName={worldName!} layer={layer} branch={selectedBranch}
        notes={notes} writable={canWriteNotes} local={!!localWorld} />
    </>
  }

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

  if (rootWorld && selectedBranch && !resolved.data) return <div className="world-page">
    {resolved.isPending ? <p role="status">{t('worldData.loading')}</p>
      : <Link to={worldOverviewPath(rootWorld.id)}>{t('localBranch.missing')}</Link>}
  </div>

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
            <span>{t('status.loadError')} · {worldLoadError(error, t)}</span>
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
                  {!offlineData && worldName !== 'earth' && (staticMode ? !!rootWorld?.creationSnapshot && !rootWorld.published
                    : !!world && !world.reference_anchor) && <ProjectCopy key={JSON.stringify([worldName, selectedBranch, "copy"])}
                    world={worldName} branch={selectedBranch} title={title} />}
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
                  {mapEntry && <Link to={mapEntry} data-tutorial-anchor={localMap ? 'browserMap' : 'map'} className="atlas-primary">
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

              {showBuild && !offlineData && (!localWorld || localWorld.build) &&
                <DiscoverWorld world={worldName} branch={selectedBranch} maps={exportPlanets} savedAt={localWorld?.build?.savedAt} />}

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
                {showBuild && rootWorld?.creationSnapshot && <LocalBranchPanel key={selectedBranch ?? ''}
                  root={rootWorld} current={localWorld} branch={selectedBranch} />}
                {!selectedBranch && <BrowserWorldBuildPanel key={localWorld.id} project={localWorld} visible={showBuild} />}
              </Suspense>}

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

            {activeTab === 'astronomy' && layerDocuments('astronomy')}

            {activeTab === 'planets' && layerDocuments('geological')}

            {activeTab === 'climate' && <>
              {layerDocuments('climate')}
              <TemperatureTrialEntry key={selectedBranch ?? ''} world={worldName!} branch={selectedBranch}
                preferred={searchParams.get('planet') ?? climateTarget ?? null} />
            </>}

            {activeTab === 'ecology' && layerDocuments('ecology')}

            {activeTab === 'civilization' && (
              <div className="space-y-4">
                {!localWorld && <CivMapEntry world={worldName!} branch={selectedBranch} />}
                {layerDocuments('civilization')}
              </div>
            )}

            {activeTab === 'design-notes' && <>
              {notesFailed && <div className="subject-message">
                {t('notes.readFailed')}
                <button onClick={() => {
                  if (designs.isError) void designs.refetch()
                  if (checkPrivate && noteFiles.isError) void noteFiles.refetch()
                }}>{t('notes.retry')}</button>
              </div>}
              {(!notesFailed || hasNotes) && layerDocuments('design-notes')}
            </>}

            {activeTab === 'narrate' && !staticMode && (
              <NarratorPanel worldName={worldName!} branch={selectedBranch} />
            )}
          </>
        )}
      </div>
    </div>
  )
}
