import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PlateSession, usePlateSession } from '../components/map/usePlateTrial'
import { MigrationSession, useMigrationSettings } from '../components/map/useMigration'
import { Navigate, Outlet, useMatch, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import type { ClimateTrialResult } from '../api/climateTrials'
import { savedClimateKey } from '../api/climateTrials'
import { MapTemperatureTrial } from '../components/map/MapTemperatureTrial'
import { useOurEpsDemo } from '../playground/useOurEpsDemo'
import type { EpsMapSource } from '../viewers/map/useEpsMapSource'
import { useWorldParameterWorkspace } from '../components/world/worldParameterWorkspace'
import { initialLayerState } from '../components/map/layerStateInit'
import { canDefaultToHeightmapClimate, defaultHeightmapClimateSearch, heightmapPlanet } from '../projects/heightmapWorld'
import { getProject, projectKey, projectsKey, worldDataPath, worldOverviewPath } from '../projects/projectStore'
import { hasProjectHeightmap } from '../projects/elevationProject'
import { RESULT_MODE_PARAM, resolveMapMode, resultModeValue,
  type ClimateTrialTime, type MapMode, type MapResultChoice, type MapTemperatureTrialSession } from '../viewers/map/useTemperatureTrialPreview'

export default function MapWorkbenchRoute() {
  const match = useMatch('/worlds/:worldName/:view/:planetId?')
  const editor = useWorldParameterWorkspace()!
  const worldName = editor.scope?.id
  const { view, planetId } = match?.params ?? {}
  const inMap = view === 'map' || view === 'globe'
  const { t } = useTranslation('playground')
  const [search] = useSearchParams()
  const branch = editor.scope?.branch ?? null
  const draft = search.get('draft')
  const saved = search.get('climateResult')
  const clean = search.get('clean') === '1'
  const climatePlanet = editor.planet ?? undefined
  const useBrowserDefault = inMap && isStaticMode() && !!worldName && canDefaultToHeightmapClimate(planetId, search)
  const project = useQuery({ queryKey: projectKey(worldName ?? ''), queryFn: () => getProject(worldName!),
    enabled: useBrowserDefault, retry: false })
  if (useBrowserDefault && project.isLoading) {
    return <p role="status" className="p-6 text-sm text-gray-300">{t('action.loadingInput')}</p>
  }
  const defaultSearch = useBrowserDefault && project.data ? defaultHeightmapClimateSearch(project.data, search) : null
  if (defaultSearch && worldName && view) {
    return <Navigate replace to={`${worldOverviewPath(worldName)}/${view}/${heightmapPlanet}?${defaultSearch}`} />
  }
  if (inMap && worldName && draft) return <Navigate to={worldDataPath(worldName, branch)} replace />
  return <TemperatureTrialSession key={JSON.stringify([worldName, planetId, branch, saved])}
    world={worldName} planet={climatePlanet} branch={branch} saved={saved} clean={clean} inMap={inMap} />
}

function TemperatureTrialSession({ world, planet, branch, saved, clean, inMap }: {
  world?: string
  planet?: string
  branch: string | null
  saved?: string | null
  clean: boolean
  inMap: boolean
}) {
  const { t } = useTranslation('playground')
  const editor = useWorldParameterWorkspace()!
  const queryClient = useQueryClient()
  const { closeEditor, climateLab } = editor
  const { reportTrials } = climateLab
  const labOpen = climateLab.open && !clean
  const [search, setSearch] = useSearchParams()
  // Only inputs and the clock survive projection changes in this keyed workbench.
  const migration = useMigrationSettings()
  const geology = usePlateSession()
  const staticMode = isStaticMode()
  const [epsSource, setEpsSource] = useState<EpsMapSource | null>(null)
  const [fastBusy, setFastBusy] = useState(false)
  const [epsSelected, setEpsSelected] = useState(false)
  const [trialEngine, setTrialEngine] = useState<'ebm' | 'eps'>('ebm')
  const [visited, setVisited] = useState(labOpen || Boolean(saved))
  useEffect(() => { if (labOpen) setVisited(true) }, [labOpen])
  const [revision, setRevision] = useState(0)
  const [layerState, setLayerState] = useState(() => trialLayerState(saved ? 'temperature' : null))
  const [ebmRun, setEbmRun] = useState<{ result: ClimateTrialResult; jobId?: string; saveAvailable: boolean } | null>(null)
  const ebmResult = ebmRun?.result
  const [trialTime, setTrialTime] = useState<ClimateTrialTime>({ monthly: false, month: 0 })
  const scope = world && planet ? JSON.stringify([world, planet, branch, revision]) : null
  // A normal map visit needs neither EPS inputs nor a checkpoint lookup. Keep
  // the session alive when the lab closes or another result is displayed.
  const requestedMode = resolveMapMode(search.get(RESULT_MODE_PARAM), saved)
  const resumeEps = !saved && requestedMode === 'trial' && !ebmResult && search.get('trialEngine') !== 'ebm'
  const wantsEps = (labOpen && epsSelected) || resumeEps
  const [epsVisited, setEpsVisited] = useState(false)
  useEffect(() => { if (wantsEps) setEpsVisited(true) }, [wantsEps])
  const epsRequested = Boolean((wantsEps || epsVisited) && scope && !clean && (inMap || epsSource?.read))
  const needsWorldMetadata = Boolean(world && world !== 'earth' && !branch && (visited || epsRequested))
  const localProject = useQuery({
    queryKey: projectKey(world ?? ''),
    queryFn: () => getProject(world!),
    enabled: staticMode && needsWorldMetadata,
    retry: false,
  })
  const browserWorld = staticMode && localProject.data && !localProject.data.published ? localProject.data : null
  const { data: worldMeta, isFetching: loadingWorld } = useQuery({
    queryKey: ['world', world],
    queryFn: () => api.getWorld(world!),
    enabled: needsWorldMetadata && (!staticMode || localProject.isSuccess && !browserWorld),
    retry: false,
  })
  const referenceOnly = !branch && (world === 'earth' || worldMeta?.reference_anchor === true)
  // The result source lives in the URL so refresh, share and back/forward keep it.
  const mode: MapMode = referenceOnly ? 'official' : requestedMode
  const restoreEps = inMap && !saved && !fastBusy && wantsEps
  const eps = useOurEpsDemo(epsRequested && !referenceOnly && Boolean(branch || worldMeta ||
    (browserWorld && (Boolean(browserWorld.build) || hasProjectHeightmap(browserWorld)))),
    world && planet ? JSON.stringify([world, planet, branch]) : null,
    epsSource, restoreEps)
  const parametersLocked = fastBusy || eps.runLocked
  const activeTrials = parametersLocked || (eps.active && Boolean(eps.result)) || Boolean(ebmResult && !saved)
  useLayoutEffect(() => {
    reportTrials(activeTrials, parametersLocked)
    return () => reportTrials(false, false)
  }, [activeTrials, parametersLocked, reportTrials])
  const epsAvailable = eps.active && Boolean(eps.displayed)
  const viewingEps = mode === 'trial' && epsAvailable && (trialEngine === 'eps' || !ebmResult)
  const input = useMemo(() => {
    const params = new URLSearchParams({ world: world ?? '', planet: planet ?? '' })
    if (branch) params.set('branch', branch)
    if (saved) params.set('climateResult', saved)
    return params
  }, [world, planet, branch, saved])
  const writeResultMode = useCallback((next: MapMode, engine?: 'ebm' | 'eps') => {
    setSearch((previous) => {
      const params = new URLSearchParams(previous)
      params.set(RESULT_MODE_PARAM, resultModeValue(next))
      if (engine) params.set('trialEngine', engine)
      else params.delete('trialEngine')
      return params
    })
  }, [setSearch])
  const selectResult = (choice: MapResultChoice) => {
    const engine = choice === 'base' ? undefined : choice === 'eps' ? 'eps' : 'ebm'
    if (engine) setTrialEngine(engine)
    writeResultMode(engine ? 'trial' : 'official', engine)
  }
  const showEbm = useCallback(() => {
    setTrialEngine('ebm')
    writeResultMode('trial', 'ebm')
  }, [writeResultMode])
  const showEps = () => {
    setTrialEngine('eps')
    writeResultMode('trial', 'eps')
  }
  const reportEbmResult = useCallback((result: ClimateTrialResult, jobId?: string) => {
    setEbmRun({ result, jobId, saveAvailable: Boolean(jobId) })
    if (!ebmResult) setLayerState(trialLayerState('temperature'))
    if (!saved) showEbm()
  }, [ebmResult, saved, showEbm])
  const trialSave = useMutation({
    mutationFn: (jobId: string) => api.saveClimateTrial(world!, planet!, jobId, branch),
    onSuccess: (metadata, jobId) => {
      if (metadata.surface.browser_heightmap && mode === 'trial' && !eps.active && jobId === ebmRun?.jobId) {
        setSearch(previous => {
          const params = new URLSearchParams(previous)
          params.set('climateResult', metadata.id)
          params.delete('trial')
          return params
        }, { replace: true })
      }
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: savedClimateKey(world!) }),
        queryClient.invalidateQueries({ queryKey: projectsKey }),
      ])
    },
  })
  const visibleSave = trialSave.variables === ebmRun?.jobId ? trialSave : undefined
  const savedClimate = ebmResult?.saved?.metadata ?? visibleSave?.data
  const jobId = ebmRun?.jobId
  const session: MapTemperatureTrialSession = {
    ebm: mode === 'trial' && !viewingEps && ebmResult ? {
      result: ebmResult, layers: layerState, setLayers: setLayerState, time: trialTime, setTime: setTrialTime,
    } : null,
    epsDemo: viewingEps ? eps : null,
    registerEpsSource: eps.enabled ? setEpsSource : undefined,
    mode, open: labOpen || Boolean(editor.open && !clean), parametersOpen: editor.open && !clean, climateLabOpen: labOpen,
    openClimateLab: climateLab.show, closeClimateLab: climateLab.close,
    closePanels: () => {
      if (labOpen) climateLab.close()
      if (editor.open) closeEditor()
    },
    results: {
      current: viewingEps ? 'eps' : mode === 'trial' && ebmResult ? 'fast' : 'base',
      fastAvailable: Boolean(ebmResult) && !referenceOnly,
      epsAvailable,
      saved: savedClimate,
      select: selectResult,
      newTrial: () => {
        if (saved) setSearch(previous => {
          const params = new URLSearchParams(previous)
          params.delete('climateResult')
          params.set('trial', 'climate')
          params.set(RESULT_MODE_PARAM, 'official')
          params.delete('trialEngine')
          return params
        })
        climateLab.show()
      },
      save: staticMode && jobId && ebmRun?.saveAvailable && !savedClimate ? {
        run: () => { if (!trialSave.isPending) trialSave.mutate(jobId) },
        pending: trialSave.isPending,
        failed: Boolean(visibleSave?.error),
      } : undefined,
    },
    replaceElevation: () => {
      if (saved) return
      eps.exit()
      geology.clear()
      setEbmRun(null)
      setTrialTime({ monthly: false, month: 0 })
      setLayerState(trialLayerState(null))
      setRevision(revision => revision + 1)
      // A replaced elevation invalidates the development result: return to the default.
      setSearch((previous) => {
        if (!previous.has(RESULT_MODE_PARAM)) return previous
        const params = new URLSearchParams(previous)
        params.delete(RESULT_MODE_PARAM)
        params.delete('trialEngine')
        return params
      }, { replace: true })
    },
  }
  const climateTrial = <MapTemperatureTrial key={scope} search={input}
    civilizationHost={migration.setHost}
    geologyHost={geology.setHost} startOnGeology={search.get('trial') === 'geology'}
    startOnCivilization={search.get('trial') === 'civilization' || (migration.enabled && !search.has('trial'))}
    labOpen={labOpen} labHost={climateLab.host} labTabsHost={climateLab.tabsHost} closeLab={climateLab.close}
    fastBusy={fastBusy} onFastBusyChange={setFastBusy} parametersLocked={parametersLocked}
    onResult={reportEbmResult} onTrialStart={() => setEbmRun(run => run ? { ...run, saveAvailable: false } : run)}
    onDiscard={() => {
      setEbmRun(null)
      if (mode === 'trial' && !(trialEngine === 'eps' && eps.active)) writeResultMode('official')
    }}
    onShow={showEbm} onSavedError={climateLab.show} trialSave={trialSave} epsSource={epsSource}
    referenceOnly={referenceOnly} epsPreparing={loadingWorld || localProject.isFetching}
    epsDemo={inMap && eps.enabled ? eps : undefined}
    viewingEps={viewingEps} viewingEbm={mode === 'trial' && !viewingEps && Boolean(ebmResult)}
    onShowEps={showEps} onEpsSelected={setEpsSelected}
    onAdopted={() => writeResultMode('official')}
    onClearEps={() => {
      void eps.clear()
      setTrialEngine('ebm')
      if (viewingEps) writeResultMode('official')
    }}
    onRunEps={environment => {
      if (!eps.enabled || !epsSource?.read) return
      const { read } = epsSource
      eps.start(async () => ({ ...await read(), ...environment }))
      showEps()
    }}
    onUploadEps={async file => {
      if (await eps.uploadCheckpoint(file)) showEps()
    }} />
  return <>
    <Suspense fallback={<p role="status" className="p-6 text-sm text-gray-300">{t('action.loadingInput')}</p>}>
      <MigrationSession.Provider value={migration}><PlateSession.Provider value={geology}><Outlet context={session} /></PlateSession.Provider></MigrationSession.Provider>
    </Suspense>
    {scope && (labOpen || visited || eps.active) && climateLab.host && climateTrial}
  </>
}

function trialLayerState(layer: 'temperature' | null) {
  return initialLayerState(layer, false)
}
