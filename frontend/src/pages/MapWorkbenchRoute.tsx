import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Navigate, Outlet, useMatch, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import type { ClimateTrialResult } from '../api/climateTrials'
import { savedClimateKey, validClimateTrialParameters } from '../api/climateTrials'
import { stellarSynchronizationBlocker } from '../api/climateSupport'
import { epsForcingWithTrialParameters } from '../eps/mapForcing'
import { MapTemperatureTrial } from '../components/map/MapTemperatureTrial'
import { useDeveloperMode } from '../stores/devModeStore'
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
  const editor = useWorldParameterWorkspace()
  const queryClient = useQueryClient()
  const { openEditor, closeEditor, climateLab, reportDraft } = editor!
  const handleClimateDraft = useCallback((count: number) => {
    if (planet) reportDraft(`climate:${planet}`, count)
  }, [planet, reportDraft])
  const climateOpen = Boolean(editor?.open && editor.section === 'climate' && !clean)
  const labOpen = climateLab.open && !clean
  const [search, setSearch] = useSearchParams()
  const { enabled: developerMode } = useDeveloperMode()
  const staticMode = isStaticMode()
  const [epsSource, setEpsSource] = useState<EpsMapSource | null>(null)
  const [runBarHost, setRunBarHost] = useState<HTMLDivElement | null>(null)
  const [trialEngine, setTrialEngine] = useState<'ebm' | 'eps'>('ebm')
  const [visited, setVisited] = useState(climateOpen || labOpen || Boolean(saved))
  useEffect(() => { if (climateOpen || labOpen) setVisited(true) }, [climateOpen, labOpen])
  const [revision, setRevision] = useState(0)
  const [layerState, setLayerState] = useState(() => trialLayerState(saved ? 'temperature' : null))
  const [ebmRun, setEbmRun] = useState<{ result: ClimateTrialResult; jobId?: string; saveAvailable: boolean } | null>(null)
  const ebmResult = ebmRun?.result
  const [trialTime, setTrialTime] = useState<ClimateTrialTime>({ monthly: false, month: 0 })
  const scope = world && planet ? JSON.stringify([world, planet, branch, revision]) : null
  const epsRequested = import.meta.env.VITE_OUR_WEB_EPS_PREVIEW === '1' && Boolean(developerMode && scope && !clean && (inMap || epsSource?.read))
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
  const epsAvailable = eps.active && Boolean(eps.displayed)
  const viewingEps = mode === 'trial' && epsAvailable && (trialEngine === 'eps' || !ebmResult)
  const input = useMemo(() => {
    const params = new URLSearchParams({ world: world ?? '', planet: planet ?? '' })
    if (branch) params.set('branch', branch)
    if (saved) params.set('climateResult', saved)
    return params
  }, [world, planet, branch, saved])
  const writeResultMode = useCallback((next: MapMode) => {
    setSearch((previous) => {
      const params = new URLSearchParams(previous)
      params.set(RESULT_MODE_PARAM, resultModeValue(next))
      return params
    })
  }, [setSearch])
  const selectResult = (choice: MapResultChoice) => {
    if (choice !== 'base') setTrialEngine(choice === 'eps' ? 'eps' : 'ebm')
    writeResultMode(choice === 'base' ? 'official' : 'trial')
  }
  const showEbm = useCallback(() => {
    setTrialEngine('ebm')
    writeResultMode('trial')
  }, [writeResultMode])
  const showEps = () => {
    setTrialEngine('eps')
    writeResultMode('trial')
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
    attachRunBar: eps.enabled ? setRunBarHost : undefined,
    registerEpsSource: eps.enabled ? setEpsSource : undefined,
    mode, open: labOpen || Boolean(editor?.open && !clean), climateLabOpen: labOpen,
    openClimateLab: climateLab.show, closePanel: labOpen ? climateLab.close : closeEditor,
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
          return params
        })
        climateLab.show()
      },
      save: jobId && ebmRun?.saveAvailable && !savedClimate ? {
        run: () => { if (!trialSave.isPending) trialSave.mutate(jobId) },
        pending: trialSave.isPending,
        failed: Boolean(visibleSave?.error),
      } : undefined,
    },
    replaceElevation: () => {
      if (saved) return
      eps.exit()
      setEbmRun(null)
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
  const climateTrial = <MapTemperatureTrial search={input}
    open={climateOpen} labOpen={labOpen} labHost={climateLab.host} closeLab={climateLab.close} onEditInputs={() => openEditor('climate')}
    onResult={reportEbmResult} onTrialStart={() => setEbmRun(run => run ? { ...run, saveAvailable: false } : run)}
    onShow={showEbm} onSavedError={climateLab.show} trialSave={trialSave} epsSource={epsSource}
    referenceOnly={referenceOnly}
    onDraftCount={handleClimateDraft}
    epsDemo={eps.enabled ? eps : undefined}
    epsRunHost={inMap ? runBarHost : null}
    viewingEps={viewingEps} onShowEps={showEps}
    onClearEps={() => {
      eps.exit()
      setTrialEngine('ebm')
      if (viewingEps) writeResultMode('official')
    }}
    onRunEps={parameters => {
      if (!eps.enabled || !epsSource?.read || !epsSource.forcing || !validClimateTrialParameters(parameters)) return
      const { read, forcing: worldForcing } = epsSource
      const forcing = epsForcingWithTrialParameters(worldForcing, parameters)
      if (forcing.legacyRadiationBlocker || stellarSynchronizationBlocker(forcing.rotationPeriodDays, forcing.orbitalPeriodDays)) return
      eps.start(() => ({ ...read(), forcing }))
      showEps()
    }}
    onRestoreEps={() => {
      if (epsSource?.read && eps.restore(epsSource.read)) showEps()
    }} />
  return <>
    <Suspense fallback={<p role="status" className="p-6 text-sm text-gray-300">{t('action.loadingInput')}</p>}>
      <Outlet context={session} />
    </Suspense>
    {scope && (climateOpen || labOpen || visited || eps.savedCheckpoint) && editor?.climateHost &&
      createPortal(climateTrial, editor.climateHost, scope)}
  </>
}

function trialLayerState(layer: 'temperature' | null) {
  return initialLayerState(layer, false)
}
