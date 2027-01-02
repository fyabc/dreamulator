import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '../../api/client'
import { buildPlanKey, mapBuildOutputs, type BuildPlan } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import { climateTrialOptionsKey } from '../../api/climateTrials'
import { worldParametersKey } from '../../api/worldParameters'
import type { MapResultChoice, MapResultView } from '../../viewers/map/useTemperatureTrialPreview'
import AtlasIcon from '../AtlasIcon'
import { useBuildJob } from '../world/useBuildJob'
import WorldBuildProgress from '../world/WorldBuildProgress'
import MapBuildStrip from './MapBuildStrip'
import { planLayerState } from './layerStripState'
import {
  baseResultLabel,
  buildKind,
  buildSummaryKind,
  resultSegment,
  staleOnMtimeBasis,
  type BuildKind,
} from './mapTopStatusBarState'

export interface MapTopStatusBarProps {
  world: string
  branch: string | null
  /** The selected planet for saved climate details and refreshed map products. */
  planet: string
  /** Map metadata and the heightmap are loaded (the page's `trialReady`); gates the result segment. */
  resultReady: boolean
  /** Map metadata indicates a browser world, including a full build. */
  browserWorld: boolean
  browserOwned?: boolean
  /** The official result has a heightmap but no mesh yet (`usePlanetViewState.awaitingBuild`). */
  awaitingBuild: boolean
  results?: MapResultView
  /** A build started from this bar succeeded; the viewer shows the official result. */
  onBuilt?: () => void
}

const chipClass =
  'inline-flex min-h-11 items-center gap-1 whitespace-nowrap md:min-h-7 rounded border border-space-border bg-space-surface px-2 text-xs text-slate-200 hover:border-neon-cyan/60 focus-visible:outline focus-visible:outline-neon-cyan disabled:opacity-60'
const popoverClass =
  'absolute right-0 top-full z-40 mt-1 max-h-[calc(100vh-5rem)] w-96 max-w-[calc(100vw-1.5rem)] space-y-2 overflow-y-auto rounded border border-space-border bg-space-panel p-3 text-xs shadow-xl'

/**
 * The map's top bar: which result the map shows, and whether the official
 * result is up to date with the world's inputs plus the next action. One
 * component for the API mode and the static site; only the action area of the
 * popover changes with the deployment and the kind of world (see buildKind).
 */
export default function MapTopStatusBar({
  world, branch, planet, resultReady, browserWorld, browserOwned, awaitingBuild, results, onBuilt,
}: MapTopStatusBarProps) {
  const { t } = useTranslation('map')
  const queryClient = useQueryClient()
  const staticMode = isStaticMode()
  const [open, setOpen] = useState(false)
  const wrapper = useRef<HTMLDivElement>(null)

  const plan = useQuery({
    queryKey: buildPlanKey(world, branch),
    queryFn: () => api.getBuildPlan(world, branch),
    enabled: !!world,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  })
  const tracker = useBuildJob(world, branch, { startLayer: plan.data?.start_layer ?? null }, {
    enabled: !staticMode,
    onFinished: (job, { startedHere }) => {
      if (job?.state === 'succeeded' && startedHere) {
        for (const key of mapBuildOutputs) {
          queryClient.invalidateQueries({ queryKey: [key, world, planet, branch] })
        }
        queryClient.invalidateQueries({ queryKey: buildPlanKey(world, branch) })
        queryClient.invalidateQueries({ queryKey: ['systemCatalog', world, branch] })
        queryClient.invalidateQueries({ queryKey: ['habitable-zones', world, branch] })
        onBuilt?.()
      }
    },
  })
  const job = tracker.job ?? null
  const active = tracker.active

  // Close on outside click / Escape while the popover is open.
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // The parameter lab points here after saving.
  useEffect(() => {
    const openPlan = () => setOpen(true)
    window.addEventListener('dreamulator:open-build-plan', openPlan)
    return () => window.removeEventListener('dreamulator:open-build-plan', openPlan)
  }, [])

  const data: BuildPlan | null = plan.data ?? null
  const kind: BuildKind = plan.isError ? 'unavailable' : buildKind({ staticMode, browserWorld, plan: data })
  const result = results && resultReady ? resultSegment(baseResultLabel(kind, data, awaitingBuild), results) : null
  const localBuild = staticMode && (browserOwned || browserWorld) && Boolean(data)
  const source = result?.selected.label
  const sourceHelp = source ? t(`workbench.sourceHelp.${source}`) : undefined
  const savedClimate = browserWorld && source === 'savedClimate' ? results?.saved : undefined
  const savedDetails = open && Boolean(savedClimate)
  const currentForcing = useQuery({
    queryKey: [...climateTrialOptionsKey(world), planet, branch],
    queryFn: () => api.getClimateTrialInputs(world, planet, branch),
    enabled: savedDetails, retry: false, staleTime: 0,
  })
  const currentGrid = useQuery({
    queryKey: worldParametersKey(world, branch),
    queryFn: () => api.getWorldParameters(world, branch),
    enabled: savedDetails, retry: false, staleTime: 0,
  })
  const gridCells = currentGrid.data?.num_cells
  const forcing = currentForcing.data
  const changed = savedClimate && (
    gridCells != null && gridCells !== savedClimate.cells ||
    forcing && (['axial_tilt_deg', 'rotation_period_days'] as const)
      .some(key => Math.abs(forcing[key] - savedClimate.inputs.forcing[key]) > 1e-7) ||
    (forcing?.climate_input && savedClimate.inputs.climate_input && (
      forcing.climate_input.co2MoleFraction !== savedClimate.inputs.climate_input.co2MoleFraction ||
      forcing.climate_input.seaLevelPressurePa !== savedClimate.inputs.climate_input.seaLevelPressurePa
    ))
  )
  const label = (name: string) => t(`worlds:layer.${name}`)

  // Show a finished success only while it still matches the current plan; a
  // stale plan with an old completed job is a historical record, not progress.
  const showJob = Boolean(job) && (active || job?.state === 'failed' || !data?.start_layer)
  const runningLayer = job?.stages.find(stage => stage.state === 'running')?.layer
  const doneStages = job?.stages.filter(stage => stage.state === 'succeeded' || stage.state === 'skipped').length ?? 0
  const totalStages = job?.stages.length ?? 0
  const failure = job?.error || job?.stages.flatMap(stage => stage.errors)[0] ||
    job?.result?.errors[0] || (tracker.start.error instanceof Error ? tracker.start.error.message : null)
  const recompute = new Set(data?.recompute)
  const summary = data ? buildSummaryKind(data, active) : null
  const buildLabel = summary === 'building' ? t('buildPlan.summaryBuilding', { done: doneStages, total: totalStages || '…' })
    : summary === 'pending' ? t('buildPlan.summaryPending', { count: data?.recompute.length ?? 0 })
      : summary === 'unverified' ? t('buildPlan.unverified')
        : summary === 'unbuilt' ? t('buildPlan.summaryUnbuilt') : t('buildPlan.fresh')
  const browserAction = browserWorld && (source === 'sourceRaster' || source === 'savedClimate')
  const fastSave = browserWorld && source === 'fastTrial' ? results?.save : undefined
  const detailLabel = savedClimate || kind === 'reference' ? t('workbench.details')
    : data ? buildLabel : null
  const hasBuildDetails = localBuild || kind === 'server' || kind === 'static-published'
  const detailTitle = savedClimate ? t('workbench.climateDetails') : t('buildPlan.title')

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-xs text-slate-400">
      {result && results && <div role="group" aria-label={t('workbench.mapDisplay')} className="inline-flex min-w-0 items-center gap-1.5">
        {result.options.length > 1 ? <select aria-label={t('workbench.mapDisplay')} title={sourceHelp} value={result.selected.value}
          onChange={event => { setOpen(false); results.select(event.currentTarget.value as MapResultChoice) }}
          className={`${chipClass} atlas-result-picker min-w-0 max-w-full truncate`}>
          {result.options.map(option => <option key={option.value} value={option.value}>{t(`workbench.${option.label}`)}</option>)}
        </select> : <span title={sourceHelp} className="whitespace-nowrap font-medium text-slate-200">
          {t(`workbench.${result.selected.label}`)}
        </span>}
        {browserAction && <button type="button" className={chipClass} onClick={results.newTrial}>
          {t(source === 'savedClimate' ? 'workbench.regenerateClimate' : 'workbench.generateClimate')}
        </button>}
        {fastSave && <button type="button" className={chipClass} disabled={fastSave.pending} onClick={fastSave.run}>
          {t(fastSave.pending ? 'workbench.savingClimate' : 'workbench.saveClimate')}
        </button>}
      </div>}
      {fastSave?.failed && <span role="alert" className="text-red-300">{t('playground:ebm.saved.saveFailed')}</span>}
      {plan.isError && <span className="text-slate-400">{t('buildPlan.unavailable')}</span>}
      {detailLabel && <div ref={wrapper} className="relative flex shrink-0 items-center">
        <button type="button" aria-expanded={open} aria-label={savedClimate || kind === 'reference'
          ? detailTitle : `${detailTitle} · ${detailLabel}`} title={detailTitle}
          onClick={() => setOpen(value => !value)} className={chipClass}
          data-compact-status={hasBuildDetails && summary === 'fresh' && !savedClimate ? '' : undefined}>
          {hasBuildDetails && <AtlasIcon name="wrench" className="size-3.5 text-slate-300" />}
          <span>{detailLabel}</span>
          <AtlasIcon name="chevronDown" className={`size-3.5 text-slate-400 ${open ? 'rotate-180' : ''}`} />
        </button>
        {open && kind === 'reference' && data && (
          <div className={popoverClass}>
            <p className="font-medium text-gray-200">{t('buildPlan.title')}</p>
            {awaitingBuild && <p className="text-gray-300">{t('buildPlan.leadReference')}</p>}
            <LayerList plan={data} recompute={recompute} label={label} />
            <p className="text-gray-400">{t('worlds:build.referenceRoot')}</p>
          </div>
        )}
        {open && savedClimate && (
          <div className={popoverClass}>
            <p className="font-medium text-gray-200">{t('workbench.savedClimate')}</p>
            <p className="text-gray-300">{t('workbench.savedGrid', { cells: savedClimate.cells.toLocaleString() })}</p>
            {changed ? <p className="text-amber-200">{t('workbench.savedInputsChanged')}</p>
              : forcing && gridCells != null && <p className="text-gray-300">{t('workbench.savedInputsMatch')}</p>}
          </div>
        )}
        {open && !savedClimate && hasBuildDetails && data && (
          <div className={popoverClass}>
            <p className="font-medium text-gray-200">{t('buildPlan.title')}</p>
            {awaitingBuild && <p className="text-gray-300">{t('buildPlan.leadUnbuilt')}</p>}
            <MapBuildStrip plan={data} job={job} active={active} />
            <LayerList plan={data} recompute={recompute} label={label} />
            {data.start_layer && <p className="text-gray-400">
              {t('buildPlan.recompute', { layers: data.recompute.map(label).join(' → ') })}
            </p>}
            {showJob && active && <p role="status" className="text-amber-200">
              {t('buildPlan.progress', { done: doneStages, total: totalStages || '…',
                seconds: Math.round(job?.elapsed_seconds ?? 0) })}
              {runningLayer ? ` · ${label(runningLayer)}` : ''}
            </p>}
            {showJob && job && job.stages.length > 0 && <WorldBuildProgress key={job.id} job={job} running={active} />}
            {showJob && job?.state === 'succeeded' && <p role="status" className="text-green-300">{t('buildPlan.done')}</p>}
            {showJob && job?.state === 'failed' && failure && <p role="alert" className="break-words text-red-300">
              {t('buildPlan.failed')}: {failure}
            </p>}
            {!active && tracker.start.isError && failure && <p role="alert" className="break-words text-red-300">{failure}</p>}
            {localBuild ? (
              <Link className="block text-neon-cyan hover:underline" to={`/worlds/${encodeURIComponent(world)}${branch ? `?branch=${encodeURIComponent(branch)}` : ''}#build`}>
                {t('buildPlan.fullBuild')}
              </Link>
            ) : kind === 'static-published' ? (
              <p className="text-gray-500">{t('buildPlan.staticNote')}</p>
            ) : (
              <>
                {data.build_origin?.protected_layers.length ? <p className="text-amber-200">
                  {data.build_origin.pinned_layers?.length ? t('worlds:build.pinned')
                    : t('worlds:build.protected', { layers: data.build_origin.protected_layers.map(label).join(' · ') })}
                </p> : data.start_layer && <>
                  <button type="button" onClick={() => tracker.start.mutate()}
                    disabled={active || tracker.start.isPending}
                    className="inline-flex min-h-8 w-full items-center justify-center rounded border border-neon-cyan/40 bg-neon-cyan/10 px-3 text-sm font-medium text-neon-cyan hover:bg-neon-cyan/20 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-neon-cyan">
                    {active ? t('buildPlan.building') : t('buildPlan.startFrom', { layer: label(data.start_layer) })}
                  </button>
                  <p className="text-gray-500">{t('buildPlan.note')}</p>
                </>}
                <Link className="block text-neon-cyan hover:underline" data-testid="build-full-link"
                  to={`/worlds/${encodeURIComponent(world)}${branch ? `?${new URLSearchParams({ branch })}` : ''}#build`}>
                  {t('buildPlan.fullBuild')}
                </Link>
              </>
            )}
          </div>
        )}
      </div>}
    </div>
  )
}

function LayerList({ plan, recompute, label }: { plan: BuildPlan; recompute: Set<string>; label: (name: string) => string }) {
  const { t } = useTranslation('map')
  return (
    <>
      <ul className="space-y-1">
        {plan.layers.map(layer => {
          const state = planLayerState(layer, recompute)
          return <li key={layer.name} className="flex items-center justify-between gap-2">
            <span className="text-gray-300">{label(layer.name)}</span>
            <span className={state === 'stale' ? 'text-amber-200'
              : state === 'upstream' ? 'text-amber-200/70'
                : state === 'fresh' ? 'text-gray-500' : 'text-slate-400'}>
              {t(`buildPlan.state.${state}`)}
              {!layer.input_source && layer.derived_fresh === 'absent' && ` · ${t('buildPlan.noInput')}`}
            </span>
          </li>
        })}
      </ul>
      {plan.layers.some(layer => layer.derived_fresh === 'unverified') &&
        <p className="text-gray-400">{t('buildPlan.unverifiedNote')}</p>}
      {staleOnMtimeBasis(plan) && <p className="text-gray-400">{t('buildPlan.mtimeNote')}</p>}
    </>
  )
}
