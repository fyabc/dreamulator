import { useCallback, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Navigate, Outlet, useMatch, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import type { ClimateTrialResult } from '../api/climateTrials'
import { validClimateTrialParameters } from '../api/climateTrials'
import { stellarSynchronizationBlocker } from '../api/climateSupport'
import { epsForcingWithTrialParameters } from '../eps/mapForcing'
import { MapTemperatureTrial, trialButtonId } from '../components/map/MapTemperatureTrial'
import { useDeveloperMode } from '../stores/devModeStore'
import { useOurEpsDemo } from '../playground/useOurEpsDemo'
import type { EpsMapSource } from '../viewers/map/useEpsMapSource'
import { MapParameterLab, parameterButtonId } from '../components/map/MapParameterLab'
import WorldContextSlot from '../components/map/WorldContextSlot'
import { WORLD_BRANCH_DRAFT_ID } from '../components/world/WorldContext'
import { initialLayerState } from '../components/map/layerStateInit'
import { canDefaultToHeightmapClimate, defaultHeightmapClimateSearch, heightmapPlanet } from '../projects/heightmapWorld'
import { getProject, projectKey, worldDataPath, worldOverviewPath } from '../projects/projectStore'
import { hasProjectHeightmap } from '../projects/elevationProject'
import { RESULT_MODE_PARAM, resolveMapMode, resultModeValue,
  type ClimateTrialTime, type MapLabPanel, type MapMode, type MapTemperatureTrialSession } from '../viewers/map/useTemperatureTrialPreview'
import { tutorialMilestone } from '../tutorial/tutorialProgress'

export default function MapWorkbenchRoute() {
  const match = useMatch('/worlds/:worldName/:view/:planetId?')
  const { worldName, view, planetId } = match?.params ?? {}
  const { t } = useTranslation('playground')
  const [search] = useSearchParams()
  const branch = search.get('branch') || null
  const draft = search.get('draft')
  const saved = search.get('climateResult')
  const clean = search.get('clean') === '1'
  const useBrowserDefault = isStaticMode() && !!worldName && canDefaultToHeightmapClimate(planetId, search)
  const project = useQuery({ queryKey: projectKey(worldName ?? ''), queryFn: () => getProject(worldName!),
    enabled: useBrowserDefault, retry: false })
  if (useBrowserDefault && project.isLoading) {
    return <p role="status" className="p-6 text-sm text-gray-300">{t('action.loadingInput')}</p>
  }
  const defaultSearch = useBrowserDefault && project.data ? defaultHeightmapClimateSearch(project.data, search) : null
  if (defaultSearch && worldName && view) {
    return <Navigate replace to={`${worldOverviewPath(worldName)}/${view}/${heightmapPlanet}?${defaultSearch}`} />
  }
  if (worldName && draft) return <Navigate to={worldDataPath(worldName, branch)} replace />
  return <TemperatureTrialSession key={JSON.stringify([worldName, planetId, branch, saved])}
    world={worldName} planet={planetId} branch={branch} saved={saved}
    clean={clean} initiallyOpen={search.get('trial') === 'climate'
      || (import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1' && search.get('ourEpsPreview') === '1')} />
}

function TemperatureTrialSession({ world, planet, branch, saved, clean, initiallyOpen }: {
  world?: string
  planet?: string
  branch: string | null
  saved?: string | null
  clean: boolean
  initiallyOpen: boolean
}) {
  const [open, setOpen] = useState(initiallyOpen)
  const { t } = useTranslation('playground')
  const [panel, setPanel] = useState<MapLabPanel>(initiallyOpen || saved ? 'climate' : 'parameters')
  const [climateDraftCount, setClimateDraftCount] = useState(0)
  const [worldDraftCount, setWorldDraftCount] = useState(0)
  const [search, setSearch] = useSearchParams()
  const { enabled: developerMode } = useDeveloperMode()
  const staticMode = isStaticMode()
  const [epsSource, setEpsSource] = useState<EpsMapSource | null>(null)
  const [visited, setVisited] = useState(initiallyOpen || Boolean(saved))
  const [revision, setRevision] = useState(0)
  const [layerState, setLayerState] = useState(() => trialLayerState(saved ? 'temperature' : null))
  const [ebmResult, setEbmResult] = useState<ClimateTrialResult | null>(null)
  const [trialTime, setTrialTime] = useState<ClimateTrialTime>({ monthly: false, month: 0 })
  const [panelHost] = useState(() => {
    const host = document.createElement('div')
    host.className = 'contents'
    return host
  })
  const panelTrigger = useRef<HTMLElement | null>(null)
  const scope = world && planet ? JSON.stringify([world, planet, branch, revision]) : null
  const epsRequested = import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1' && Boolean(developerMode && scope && !clean)
  const needsWorldMetadata = Boolean(world && world !== 'earth' && !branch && (visited || epsRequested))
  const localProject = useQuery({
    queryKey: projectKey(world ?? ''),
    queryFn: () => getProject(world!),
    enabled: staticMode && needsWorldMetadata,
    retry: false,
  })
  const browserWorld = staticMode && localProject.data && !localProject.data.published ? localProject.data : null
  const { data: worldMeta } = useQuery({
    queryKey: ['world', world],
    queryFn: () => api.getWorld(world!),
    enabled: needsWorldMetadata && (!staticMode || localProject.isSuccess && !browserWorld),
    retry: false,
  })
  const referenceOnly = !branch && (world === 'earth' || worldMeta?.reference_anchor === true)
  const eps = useOurEpsDemo(epsRequested && !referenceOnly && Boolean(branch || worldMeta ||
    (browserWorld && hasProjectHeightmap(browserWorld))), world && planet ? JSON.stringify([world, planet, branch]) : null)
  // The result source lives in the URL so refresh, share and back/forward keep it.
  const mode: MapMode = referenceOnly ? 'official' : resolveMapMode(search.get(RESULT_MODE_PARAM), saved)
  const input = useMemo(() => {
    const params = new URLSearchParams({ world: world ?? '', planet: planet ?? '' })
    if (branch) params.set('branch', branch)
    if (saved) params.set('climateResult', saved)
    return params
  }, [world, planet, branch, saved])
  const hasResult = eps.active || ebmResult !== null
  const openPanel = useCallback((target?: MapLabPanel) => {
    panelTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setVisited(true)
    setOpen(true)
    if (target) setPanel(target)
    if (world) tutorialMilestone({ type: 'labOpened', world })
  }, [world])
  const closePanel = useCallback(() => {
    setOpen(false)
    const trigger = panelTrigger.current
    if (trigger && trigger !== document.body && trigger.isConnected) trigger.focus({ preventScroll: true })
    else document.getElementById(staticMode ? trialButtonId : parameterButtonId)?.focus({ preventScroll: true })
  }, [staticMode])
  const writeResultMode = useCallback((next: MapMode) => {
    setSearch((previous) => {
      const params = new URLSearchParams(previous)
      params.set(RESULT_MODE_PARAM, resultModeValue(next))
      return params
    })
  }, [setSearch])
  const selectMode = useCallback((next: MapMode) => {
    if (referenceOnly && next === 'trial') return openPanel('climate')
    writeResultMode(next)
    if (next === 'trial' && !hasResult) openPanel('climate')
    if (next === 'official') setOpen(false)
  }, [writeResultMode, hasResult, openPanel, referenceOnly])
  const showTrial = useCallback(() => {
    if (!ebmResult) setLayerState(trialLayerState('temperature'))
    selectMode('trial')
  }, [ebmResult, selectMode])
  const reportEbmResult = useCallback((result: ClimateTrialResult) => {
    setEbmResult(result)
    if (!saved) showTrial()
  }, [saved, showTrial])
  const attachPanel = useCallback((slot: HTMLDivElement | null) => {
    if (slot) slot.append(panelHost)
    else panelHost.remove()
  }, [panelHost])
  const showSavedError = useCallback(() => { setPanel('climate'); setOpen(true) }, [])
  const session: MapTemperatureTrialSession = {
    ebm: mode === 'trial' && ebmResult ? {
      result: ebmResult, layers: layerState, setLayers: setLayerState, time: trialTime, setTime: setTrialTime,
    } : null,
    epsDemo: mode === 'trial' && eps.active ? eps : null,
    compactLabButton: epsRequested,
    registerEpsSource: eps.enabled ? setEpsSource : undefined,
    hasResult, mode, open: open && !clean, openPanel, closePanel, attachPanel,
    selectMode,
    replaceElevation: () => {
      if (saved) return
      eps.exit()
      setEbmResult(null)
      setTrialTime({ monthly: false, month: 0 })
      setLayerState(trialLayerState(null))
      setRevision(revision => revision + 1)
      // A replaced elevation invalidates the development result: return to the default.
      setSearch((previous) => {
        if (!previous.has(RESULT_MODE_PARAM)) return previous
        const params = new URLSearchParams(previous)
        params.delete(RESULT_MODE_PARAM)
        return params
      }, { replace: true })
    },
  }
  const climateLab = (embedded = false) => <MapTemperatureTrial search={input} embedded={embedded}
    open={session.open && (!embedded || panel === 'climate')} onClose={closePanel} onResult={reportEbmResult} onShow={showTrial}
    onSavedError={showSavedError} epsSource={epsSource}
    referenceOnly={referenceOnly}
    onDraftCount={setClimateDraftCount}
    epsDemo={eps.enabled ? { ...eps, exit: () => {
      eps.exit()
      if (eps.active && mode === 'trial' && !ebmResult) writeResultMode('official')
    } } : undefined}
    onRunEps={parameters => {
      if (!eps.enabled || !epsSource?.read || !epsSource.forcing || !validClimateTrialParameters(parameters)) return
      const { read, forcing: worldForcing } = epsSource
      const forcing = epsForcingWithTrialParameters(worldForcing, parameters)
      if (forcing.legacyRadiationBlocker || stellarSynchronizationBlocker(forcing.rotationPeriodDays, forcing.orbitalPeriodDays)) return
      eps.start(() => ({ ...read(), forcing }))
      writeResultMode('trial')
    }}
    onRestoreEps={() => {
      if (epsSource?.read && eps.restore(epsSource.read)) writeResultMode('trial')
    }} />
  return <>
    <Outlet context={session} />
    {climateDraftCount + worldDraftCount > 0 && <WorldContextSlot target={WORLD_BRANCH_DRAFT_ID}>
      <button type="button" data-testid="workspace-dirty" onClick={() => openPanel(climateDraftCount ? 'climate' : 'parameters')}
        aria-label={t('workspace.unsaved', { count: climateDraftCount + worldDraftCount })}
        title={t('workspace.unsaved', { count: climateDraftCount + worldDraftCount })}
        className="px-1 text-sm font-semibold text-amber-200 focus-visible:outline focus-visible:outline-neon-cyan">*</button>
    </WorldContextSlot>}
    {scope && visited && createPortal(staticMode ? climateLab()
      : <MapParameterLab open={session.open} onClose={closePanel} world={world} planet={planet} branch={branch}
          climateLab={climateLab(true)} panel={panel} onPanel={setPanel} onDraftCount={setWorldDraftCount} />,
    panelHost, scope)}
  </>
}

function trialLayerState(layer: 'temperature' | null) {
  return initialLayerState(layer, false)
}
