import { lazy, useCallback, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Navigate, Outlet, useMatch, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../api/client'
import { isStaticMode } from '../api/mode'
import type { ClimateTrialResult } from '../api/climateTrials'
import { MapTemperatureTrial, trialButtonId } from '../components/map/MapTemperatureTrial'
import { MapParameterLab } from '../components/map/MapParameterLab'
import { initialLayerState } from '../components/map/layerStateInit'
import type { TemperatureOrigin } from '../playground/temperatureDraft'
import { canDefaultToHeightmapClimate, defaultHeightmapClimateSearch, heightmapPlanet } from '../projects/heightmapWorld'
import { getProject, projectKey, worldOverviewPath } from '../projects/projectStore'
import { RESULT_MODE_PARAM, developmentResultPresent, resolveMapMode, resultModeValue,
  useTemperatureTrialPreview,
  type ClimateTrialTime, type MapMode, type MapTemperatureTrialSession } from '../viewers/map/useTemperatureTrialPreview'
import { tutorialMilestone } from '../tutorial/tutorialProgress'

const TemperatureLab = lazy(() => import('../playground/TemperatureLab'))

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
  if (worldName && planetId && draft) {
    return <DraftWorkbench key={JSON.stringify([worldName, planetId, branch, draft])}
      world={worldName} planet={planetId} branch={branch} draft={draft} clean={clean} />
  }
  return <TemperatureTrialSession key={JSON.stringify([worldName, planetId, branch, saved])}
    world={worldName} planet={planetId} branch={branch} saved={saved}
    clean={clean} initiallyOpen={search.get('trial') === 'climate'} />
}

function DraftWorkbench({ world, planet, branch, draft, clean }: TemperatureOrigin & { draft: string; clean: boolean }) {
  const { t } = useTranslation('playground')
  const maps = useQuery({ queryKey: ['mapPlanets', world, branch],
    queryFn: () => api.listMapPlanets(world, branch), retry: false })
  const mapped = maps.data?.includes(planet) ?? false
  const meta = useQuery({ queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet, branch), enabled: mapped, retry: false })
  const elevation = useQuery({ queryKey: ['elevationBlob', world, planet, branch],
    queryFn: () => api.getElevationBlob(world, planet, branch), enabled: mapped, retry: false })

  if ((!maps.isPending && !mapped) || meta.isError || elevation.isError) {
    const input = new URLSearchParams({ world, planet, draft })
    if (branch) input.set('branch', branch)
    return <TemperatureLab search={input} />
  }
  if (!meta.data || !elevation.data) {
    return <p role="status" className="p-6 text-sm text-gray-300">{t('action.loadingInput')}</p>
  }
  return <TemperatureTrialSession world={world} planet={planet} branch={branch} draft={draft} clean={clean} initiallyOpen />
}

function TemperatureTrialSession({ world, planet, branch, draft, saved, clean, initiallyOpen }: {
  world?: string
  planet?: string
  branch: string | null
  draft?: string
  saved?: string | null
  clean: boolean
  initiallyOpen: boolean
}) {
  const [open, setOpen] = useState(initiallyOpen)
  const [search, setSearch] = useSearchParams()
  const [visited, setVisited] = useState(initiallyOpen || Boolean(saved))
  const [revision, setRevision] = useState(0)
  const [layerState, setLayerState] = useState(() => trialLayerState(saved ? 'temperature' : null))
  const [ebmResult, setEbmResult] = useState<ClimateTrialResult | null>(null)
  const [trialTime, setTrialTime] = useState<ClimateTrialTime>({ monthly: false, month: 0 })
  const [panelHost] = useState(() => document.createElement('div'))
  const panelTrigger = useRef<HTMLElement | null>(null)
  const scope = world && planet ? JSON.stringify([world, planet, branch, revision]) : null
  // The result source lives in the URL so refresh, share and back/forward keep it.
  const mode: MapMode = resolveMapMode(search.get(RESULT_MODE_PARAM), saved)
  const input = useMemo(() => {
    const params = new URLSearchParams({ world: world ?? '', planet: planet ?? '' })
    if (branch) params.set('branch', branch)
    if (draft) params.set('draft', draft)
    if (saved) params.set('climateResult', saved)
    return params
  }, [world, planet, branch, draft, saved])
  const trial = useTemperatureTrialPreview(scope, mode, search.get('detail') === 'downscaled')
  const { report } = trial
  const hasResult = developmentResultPresent(trial.available, ebmResult)
  const openPanel = useCallback(() => {
    panelTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setVisited(true)
    setOpen(true)
    if (world) tutorialMilestone({ type: 'labOpened', world })
  }, [world])
  const closePanel = useCallback(() => {
    setOpen(false)
    const trigger = panelTrigger.current
    if (trigger && trigger !== document.body && trigger.isConnected) trigger.focus({ preventScroll: true })
    else document.getElementById(trialButtonId)?.focus({ preventScroll: true })
  }, [])
  const selectMode = useCallback((next: MapMode) => {
    setSearch((previous) => {
      const params = new URLSearchParams(previous)
      params.set(RESULT_MODE_PARAM, resultModeValue(next))
      return params
    })
    if (next === 'trial' && !hasResult) openPanel()
    if (next === 'official') setOpen(false)
  }, [setSearch, hasResult, openPanel])
  const showTrial = useCallback(() => {
    if (!ebmResult) setLayerState(trialLayerState('temperature'))
    selectMode('trial')
  }, [ebmResult, selectMode])
  const reportEbmResult = useCallback((result: ClimateTrialResult) => {
    report(null)
    setEbmResult(result)
    if (!saved) showTrial()
  }, [report, saved, showTrial])
  const reportPreview = useCallback((preview: Parameters<typeof report>[0]) => {
    if (preview) setEbmResult(null)
    report(preview)
  }, [report])
  const attachPanel = useCallback((slot: HTMLDivElement | null) => {
    if (slot) slot.append(panelHost)
    else panelHost.remove()
  }, [panelHost])
  const showSavedError = useCallback(() => setOpen(true), [])
  const session: MapTemperatureTrialSession = {
    ...trial, ebm: mode === 'trial' && ebmResult ? {
      result: ebmResult, layers: layerState, setLayers: setLayerState, time: trialTime, setTime: setTrialTime,
    } : null,
    mode, hasResult, layerState, setLayerState, open: open && !clean, openPanel, closePanel, attachPanel,
    selectMode,
    replaceElevation: () => {
      if (draft || saved) return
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
  return <>
    <Outlet context={session} />
    {scope && visited && createPortal(!isStaticMode()
      ? <MapParameterLab open={session.open} onClose={closePanel} world={world} planet={planet} branch={branch} />
      : <MapTemperatureTrial search={input}
        open={session.open} onClose={closePanel} onPreview={reportPreview} onResult={reportEbmResult} onShow={showTrial}
        onSavedError={showSavedError} />,
    panelHost, scope)}
  </>
}

function trialLayerState(layer: 'temperature' | null) {
  return initialLayerState(layer, false)
}
