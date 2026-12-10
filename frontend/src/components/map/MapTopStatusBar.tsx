import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '../../api/client'
import { buildPlanKey, type BuildPlan } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import { latestHeightmapClimate } from '../../projects/heightmapWorld'
import { getProject, projectKey } from '../../projects/projectStore'
import type { MapMode } from '../../viewers/map/useTemperatureTrialPreview'
import HoverHelp from '../HoverHelp'
import { useBuildJob } from '../world/useBuildJob'
import WorldBuildProgress from '../world/WorldBuildProgress'
import MapBuildStrip from './MapBuildStrip'
import { planLayerState } from './layerStripState'
import {
  buildKind,
  resultSegment,
  staleOnMtimeBasis,
  type BuildKind,
} from './mapTopStatusBarState'

export interface MapTopStatusBarProps {
  world: string
  branch: string | null
  /** The selected planet; picks the published browser trial manifest on the static site. */
  planet: string
  /** Map metadata and the heightmap are loaded (the page's `trialReady`); gates the result segment. */
  resultReady: boolean
  /** A browser heightmap world (`meta.browser_heightmap`): no engine plan; the climate is built in the browser. */
  browserWorld: boolean
  /** The official result has a heightmap but no mesh yet (`usePlanetViewState.awaitingBuild`). */
  awaitingBuild: boolean
  mode: MapMode
  /** A development result is loaded, whatever the current mode (`session.hasResult`). */
  hasResult: boolean
  onModeChange: (mode: MapMode) => void
  /** Open the experiment panel that builds a browser world's climate. */
  onRunClimate: () => void
  trialLabel?: 'fastTrial' | 'epsTrial'
  /** A build started from this bar succeeded; the viewer shows the official result. */
  onBuilt: () => void
}

const chipClass =
  'inline-flex items-center gap-1 whitespace-nowrap rounded border border-space-border bg-space-surface px-1.5 py-1 text-xs hover:border-neon-cyan/60 focus-visible:outline focus-visible:outline-neon-cyan'
const popoverClass =
  'absolute right-0 top-full z-40 mt-1 max-h-[calc(100vh-5rem)] w-96 max-w-[calc(100vw-1.5rem)] space-y-2 overflow-y-auto rounded border border-space-border bg-space-panel p-3 text-xs shadow-xl'

/**
 * The map's top bar: which result the map shows, and whether the official
 * result is up to date with the world's inputs plus the next action. One
 * component for the API mode and the static site; only the action area of the
 * popover changes with the deployment and the kind of world (see buildKind).
 */
export default function MapTopStatusBar({
  world, branch, planet, resultReady, browserWorld, awaitingBuild, mode, hasResult,
  onModeChange, onRunClimate, onBuilt, trialLabel,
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
        for (const key of [
          'mapMeta', 'elevationBlob', 'displayColor', 'truthBase', 'plates', 'cvtMesh', 'voronoi',
          'monthlyClimate', 'yearlyClimate',
        ]) {
          queryClient.invalidateQueries({ queryKey: [key, world, planet, branch] })
        }
        queryClient.invalidateQueries({ queryKey: buildPlanKey(world, branch) })
        queryClient.invalidateQueries({ queryKey: ['systemCatalog', world, branch] })
        queryClient.invalidateQueries({ queryKey: ['habitable-zones', world, branch] })
        onBuilt()
      }
    },
  })
  const job = tracker.job ?? null
  const active = tracker.active
  // The same query the climate lab runs; it tells whether this published map
  // can produce a development result in the browser at all.
  const trialManifest = useQuery({
    queryKey: ['climate-trial-inputs', world, planet, branch],
    queryFn: () => api.getClimateTrialInputs(world, planet, branch),
    enabled: staticMode && !browserWorld && resultReady,
    retry: false,
  })
  // A browser world's built climate is a saved trial of its local project.
  const project = useQuery({
    queryKey: projectKey(world),
    queryFn: () => getProject(world),
    enabled: staticMode && browserWorld,
  })
  const browserClimate = browserWorld && project.data ? latestHeightmapClimate(project.data) : undefined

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
  const result = resultSegment({
    staticMode, browserWorld, trialManifest: trialManifest.isSuccess, hasResult, mode, awaitingBuild,
  })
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

  const buildSegment = (() => {
    if (kind === 'unavailable') {
      return plan.isError ? (
        <span className="rounded border border-space-border px-2 py-0.5 text-xs text-slate-500"
          title={plan.error instanceof Error ? plan.error.message : undefined}>
          {t('buildPlan.unavailable')}
        </span>
      ) : null
    }
    if (kind === 'reference') {
      return <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className={chipClass}
        title={t('buildPlan.title')}>
        {t('buildPlan.referenceChip')}
        <span className="text-slate-500">{open ? '▴' : '▾'}</span>
      </button>
    }
    if (kind === 'browser') {
      return <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className={chipClass}
        title={t('buildPlan.title')}>
        {browserClimate
          ? t('buildPlan.summaryBrowserBuilt', { cells: browserClimate.cells })
          : t('buildPlan.summaryUnbuilt')}
        <span className="text-slate-500">{open ? '▴' : '▾'}</span>
      </button>
    }
    if (!data) return null
    return <MapBuildStrip plan={data} job={job} active={active} open={open} onToggle={() => setOpen(value => !value)} />
  })()

  return (
    <div className="inline-flex shrink-0 items-center gap-2 text-xs text-slate-400">
      {resultReady && (
        <>
          {result.control ? (
            <label className="inline-flex items-center gap-1.5"
              title={t(mode === 'trial' ? 'workbench.developmentHint' : 'workbench.officialHint')}>
              <span className="hidden sm:inline">{t('workbench.resultMode')}</span>
              <select aria-label={t('workbench.resultMode')} value={mode}
                onChange={event => onModeChange(event.target.value === 'trial' ? 'trial' : 'official')}
                className="rounded border border-space-border bg-space-surface px-1.5 py-0.5 text-xs text-slate-100 hover:border-neon-cyan/50 focus-visible:outline focus-visible:outline-neon-cyan">
                <option value="official">{t('workbench.official')}</option>
                <option value="trial" disabled={!hasResult}>{t('workbench.development')}</option>
              </select>
              {result.caption && <span className={`hidden whitespace-nowrap lg:inline ${result.caption === 'developmentMissing' || result.caption === 'sourceRaster' ? 'text-slate-500' : result.caption === 'sourceTrial' ? 'text-amber-200/90' : 'text-slate-400'}`}>
                {t(`workbench.${result.caption === 'sourceTrial' && trialLabel ? trialLabel : result.caption}`)}
              </span>}
            </label>
          ) : (
            <span className="inline-flex items-center gap-1.5"
              title={t(result.label === 'officialResult' ? 'workbench.officialOnlyHelp' : 'workbench.officialHint')}>
              <span className="hidden sm:inline">{t('workbench.resultMode')}</span>
              <strong className="font-medium text-slate-200">{t(`workbench.${result.label}`)}</strong>
              {result.caption && <span className={`hidden whitespace-nowrap lg:inline ${result.caption === 'sourceRaster' ? 'text-slate-500' : 'text-slate-400'}`}>
                {t(`workbench.${result.caption}`)}
              </span>}
            </span>
          )}
          <HoverHelp label={t('workbench.modeHelp')} align="right">{t('workbench.modeHelp')}</HoverHelp>
        </>
      )}
      {buildSegment && (
        <>
          <span aria-hidden="true" className="h-3 shrink-0 border-l border-space-border" />
          <div ref={wrapper} className="relative hidden shrink-0 items-center lg:flex">
            {buildSegment}
            {open && kind === 'reference' && data && (
              <div className={popoverClass}>
                <p className="font-medium text-gray-200">{t('buildPlan.title')}</p>
                {awaitingBuild && <p className="text-gray-300">{t('buildPlan.leadReference')}</p>}
                <LayerList plan={data} recompute={recompute} label={label} />
                {staleOnMtimeBasis(data) && <p className="text-gray-400">{t('buildPlan.mtimeNote')}</p>}
                <p className="text-gray-400">{t('worlds:build.referenceRoot')}</p>
              </div>
            )}
            {open && kind === 'browser' && (
              <div className={popoverClass}>
                <p className="font-medium text-gray-200">{t('buildPlan.title')}</p>
                {!browserClimate && <p className="text-gray-300">{t('emptyMap.browserHeightmapOnly')}</p>}
                <p className="text-gray-400">{t('buildPlan.browserBuildNote')}</p>
                <button type="button" onClick={() => { onRunClimate(); setOpen(false) }}
                  className="inline-flex min-h-8 w-full items-center justify-center rounded border border-neon-cyan/40 bg-neon-cyan/10 px-3 text-sm font-medium text-neon-cyan hover:bg-neon-cyan/20 focus-visible:outline focus-visible:outline-neon-cyan">
                  {t('buildPlan.build')}
                </button>
              </div>
            )}
            {open && (kind === 'server' || kind === 'static-published') && data && (
              <div className={popoverClass}>
                <p className="font-medium text-gray-200">{t('buildPlan.title')}</p>
                {awaitingBuild && <p className="text-gray-300">{t('buildPlan.leadUnbuilt')}</p>}
                <LayerList plan={data} recompute={recompute} label={label} />
                {staleOnMtimeBasis(data) && <p className="text-gray-400">{t('buildPlan.mtimeNote')}</p>}
                <p className="text-gray-400">
                  {data.start_layer
                    ? t('buildPlan.recompute', { layers: data.recompute.map(label).join(' → ') })
                    : t('buildPlan.fresh')}
                </p>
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
                {kind === 'static-published' ? (
                  <p className="text-gray-500">{t('buildPlan.staticNote')}</p>
                ) : (
                  <>
                    <button type="button" onClick={() => tracker.start.mutate()}
                      disabled={!data.start_layer || active || tracker.start.isPending}
                      className="inline-flex min-h-8 w-full items-center justify-center rounded border border-neon-cyan/40 bg-neon-cyan/10 px-3 text-sm font-medium text-neon-cyan hover:bg-neon-cyan/20 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-neon-cyan">
                      {active ? t('buildPlan.building')
                        : data.start_layer ? t('buildPlan.startFrom', { layer: label(data.start_layer) })
                          : t('buildPlan.fresh')}
                    </button>
                    <p className="text-gray-500">{t('buildPlan.note')}</p>
                    <Link className="block text-neon-cyan hover:underline" data-testid="build-full-link"
                      to={`/worlds/${encodeURIComponent(world)}${branch ? `?${new URLSearchParams({ branch })}` : ''}#build`}>
                      {t('buildPlan.fullBuild')}
                    </Link>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function LayerList({ plan, recompute, label }: { plan: BuildPlan; recompute: Set<string>; label: (name: string) => string }) {
  const { t } = useTranslation('map')
  return (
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
  )
}
