/**
 * RegionRefinementForm — the one refinement form, shared by the local and the
 * browser backend of a selection. Both backends take the same settings: the
 * method, the native spacing, the seed and the detail gain. Only hydrology and
 * its river threshold are local. The section under the start button reports the
 * active backend's own progress and result.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError, api } from '../../api/client'
import type { HardwareGpu } from '../../compute/webGpuDevice'
import { MAX_REGION_SPAN_KM } from '../map/crossScaleZoom'
import { tutorialMilestone } from '../../tutorial/tutorialProgress'
import type { ElevationRaster } from './elevationRaster'
import type { WorldTerrainSelection } from './loadWorldTerrainConditions'
import { prepareTerrainConditions, snapshotTerrainConditions, terrainConditionSide, withPictureElevation,
  type TerrainConditionSnapshot } from './terrainConditions'
import { defaultEnhancedGain, defaultTerrainSeed, enhancedTerrainGain, maxEnhancedGain, maxTerrainSeed, minEnhancedGain,
  nativeTerrainSpacing, recommendTerrain, terrainRecipe, terrainSeed, type TerrainMethod, type TerrainRecipe } from './terrainRecommendation'
import { localRequest, methodSupported, refinementMethods, resolveMethod, type RefinementBackend, type RefinementMethod } from './refinementOptions'
import { clearTerrainModelCache, readTerrainModelCacheBytes } from './terrainModelCache'
import { terrainModelHash } from './terrainModelSource'
import { BrowserRunProgress, BrowserRunSummary, LocalRunProgress, LocalRunSummary } from './TerrainRefinementProgress'
import RefinementBudget, { type RefinementBudget as Budget } from './TerrainRefinementBudget'
import { TerrainParameter } from './TerrainParameter'
import { makeTerrainPlan, maxTerrainSpanKm, minTerrainSpanKm, supportsTerrainSpan } from './terrainTiles'
import { regionJobKey, type LocalRegionJobs } from './useLocalRegionJob'
import { useBrowserTerrainRun } from './useBrowserTerrainRun'
import type { RegionRefinementSource } from './types'

export interface BrowserTerrainResult {
  raster: ElevationRaster
  manifestSha256: string
  nativeSpacingKm: number | null
  recommendation: TerrainMethod | null
  recipe: TerrainRecipe
  conditioning?: TerrainConditionSnapshot
}

/** Where the elevation being refined comes from; generated terrain has no surveyed detail to preserve. */
export type RefinementElevation = 'imported' | 'generated'

export interface BrowserRefinementInput {
  raster: ElevationRaster | null
  spanKm: number
  sourceRowSpacingKm: number | null
  nativeEstimateKm?: number | null
  elevation?: RefinementElevation
  seaLevel: number
  worldSource?: WorldTerrainSelection
  onResult: (result: BrowserTerrainResult) => void
}

/** The local backend refines a saved region map or a world selection into a new region map. */
export interface LocalRefinementInput {
  source: RegionRefinementSource
  /** What the selection or the region map was cut from. */
  elevation?: RefinementElevation
  resultUrl: (pack: string) => string
  globalReturn?: string | null
}

interface Props {
  backend: RefinementBackend
  /** Hardware adapter for the browser backend; null while another backend is active. */
  gpu: HardwareGpu | null
  browser?: BrowserRefinementInput
  local?: LocalRefinementInput
  /** The local backend's job, kept by the page so that the map can follow it too. */
  jobs: LocalRegionJobs
  /** Identifies the selection; a browser run is stopped when it changes. */
  selectionKey?: string
  /** Reports whether a browser run is in progress, so that the page can lock what the run depends on. */
  onBrowserRunning?: (running: boolean) => void
}

const button = 'rounded border border-space-border bg-space-surface px-2 py-1 text-neon-cyan disabled:opacity-50'
const modelCacheKey = ['terrain-model-cache'] as const
const maxRiverThreshold = 2 ** 31 - 1
const packSizes = [256, 512, 1024]

function formatCacheSize(bytes: number, language: string) {
  const [unit, divisor] = bytes >= 1e9 ? ['gigabyte', 1e9] as const : bytes >= 1e6 ? ['megabyte', 1e6] as const
    : bytes >= 1e3 ? ['kilobyte', 1e3] as const : ['byte', 1] as const
  return new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 2 }).format(bytes / divisor)
}

export default function RegionRefinementForm({ backend, gpu, browser, local, jobs, selectionKey, onBrowserRunning }: Props) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const { t: map } = useTranslation('map')
  const helpId = useId()
  const queryClient = useQueryClient()
  const isLocal = backend === 'local'
  const onBrowser = backend === 'webgpu'
  const localSource = local?.source ?? null
  const browserRun = useBrowserTerrainRun(onBrowser, selectionKey)
  const reportRunning = useRef(onBrowserRunning)
  reportRunning.current = onBrowserRunning
  useEffect(() => { reportRunning.current?.(browserRun.busy) }, [browserRun.busy])
  // The page locks the selection while a run is on; a form that goes away must not leave it locked.
  useEffect(() => () => reportRunning.current?.(false), [])
  const job = jobs.job
  const runningJob = jobs.ongoing
  const busy = isLocal ? runningJob : browserRun.busy
  const [open, setOpen] = useState(() => localSource !== null && sessionStorage.getItem(regionJobKey(localSource)) !== null)
  const [choice, setChoice] = useState<RefinementMethod | null>(null)
  const [native, setNative] = useState('')
  const [wavelength, setWavelength] = useState('')
  const [gain, setGain] = useState('')
  const [seed, setSeed] = useState('')
  const [riverThreshold, setRiverThreshold] = useState('')
  const [gridChoice, setGridChoice] = useState<number | null>(null)
  const [modelManagerOpen, setModelManagerOpen] = useState(false)

  const spanKm = browser?.spanKm
  const browserPlan = useMemo(() => spanKm !== undefined && supportsTerrainSpan(spanKm) ? makeTerrainPlan(spanKm) : null, [spanKm])
  const worldSource = browser?.worldSource
  const conditions = useQuery({ queryKey: ['world-terrain-conditions', worldSource],
    enabled: onBrowser && !!worldSource && open && !!browserPlan, retry: false, staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!worldSource) return null
      const { loadWorldTerrainConditions } = await import('./loadWorldTerrainConditions')
      return loadWorldTerrainConditions(worldSource, signal)
    } })
  const cache = useQuery({ queryKey: modelCacheKey, queryFn: readTerrainModelCacheBytes,
    enabled: !!browser && modelManagerOpen && !busy, staleTime: 0, retry: false })
  const clearCache = useMutation({ mutationFn: clearTerrainModelCache,
    onSettled: () => queryClient.invalidateQueries({ queryKey: modelCacheKey }) })
  const canClearCache = !busy && !clearCache.isPending && !cache.isFetching && !cache.isError && !!cache.data

  // A blank setting means "use the backend's own default".
  const nativeKm = nativeTerrainSpacing(native)
  const invalidNative = native !== '' && nativeKm === null
  const wavelengthKm = nativeTerrainSpacing(wavelength)
  const threshold = Number(riverThreshold)
  const invalidThreshold = riverThreshold !== '' && (!Number.isInteger(threshold) || threshold < 1 || threshold > maxRiverThreshold)
  const requestedGrid = gridChoice ?? (localSource?.kind === 'world' ? localSource.input_px ?? 512 : null)
  const localMethod: RefinementMethod = choice && methodSupported('local', choice) ? choice : 'redraw'
  const localInference = localMethod !== 'hydrology'
  const request = localSource ? localRequest(localSource, { method: localMethod, inputPx: requestedGrid, nativeKm, wavelengthKm,
    riverThreshold: riverThreshold && !invalidThreshold ? threshold : null,
    gain: gain.trim() !== '' ? enhancedTerrainGain(gain) : null,
    seed: seed.trim() !== '' ? terrainSeed(seed) : null }) : null
  const invalidLocalOptions = (localMethod === 'blend' && invalidNative) ||
    (localMethod === 'blend' && wavelength !== '' && wavelengthKm === null) || invalidThreshold ||
    (localMethod === 'enhanced' && enhancedTerrainGain(gain) === null) || (localInference && terrainSeed(seed) === null)
  // A selection wider than the local limit is answered here, in the reader's language, before it reaches the server.
  const tooLarge = isLocal && localSource?.kind === 'world' && localSource.span_km > MAX_REGION_SPAN_KM
  const localPlan = useQuery({ queryKey: ['region-refinement-plan', request], queryFn: () => api.planRegionRefinement(request!),
    enabled: isLocal && open && request !== null && !tooLarge && !invalidLocalOptions && !runningJob && (jobs.jobId === null || !job.isPending),
    retry: false, placeholderData: (previous) => previous })
  const plan = runningJob ? job.data?.plan : localPlan.data
  // The model reads a coarse grid whatever the backend: the browser plans it
  // here, the local pipeline conditions the pack on the same 23 km cells.
  const budget: Budget | null = onBrowser
    ? browserPlan && browser ? { windowKm: browser.spanKm, modelSize: browserPlan.inputSize, outputSize: browserPlan.size,
      nativeKm: browser.nativeEstimateKm ?? null, sourceRowKm: browser.sourceRowSpacingKm, tiles: browserPlan.totals } : null
    : plan ? { windowKm: plan.span_km, modelSize: localMethod === 'hydrology' ? null : terrainConditionSide(plan.span_km),
      mapSize: plan.input_px, outputSize: plan.output_px, nativeKm: plan.native_scale_km, sourceRowKm: null } : null
  const modelKm = budget?.modelSize ? budget.windowKm / budget.modelSize : null
  const outputKm = budget ? budget.windowKm / budget.outputSize : null
  const effectiveNative = nativeKm ?? budget?.nativeKm ?? null
  const generated = (isLocal ? local?.elevation : browser?.elevation) === 'generated'
  const recommendation = useMemo(() => effectiveNative !== null && modelKm !== null && outputKm !== null
    ? recommendTerrain(effectiveNative, modelKm, outputKm, { generated }) : null, [effectiveNative, modelKm, outputKm, generated])
  const { method, follow } = resolveMethod(backend, choice, recommendation?.method ?? null)
  const minimumWavelength = outputKm === null ? null : outputKm * 4
  const invalidWavelength = method === 'blend' && wavelength !== '' &&
    (wavelengthKm === null || (onBrowser && minimumWavelength !== null && wavelengthKm < minimumWavelength))
  const defaultWavelength = effectiveNative === null ? null : effectiveNative * 4
  const browserMethod = method && methodSupported('webgpu', method) ? method : null
  const recipe = onBrowser && browserPlan && browserMethod && outputKm !== null
    ? terrainRecipe(browserMethod, effectiveNative, outputKm, { seed, gain, wavelength }) : null
  const blendNeedsSpacing = onBrowser && method === 'blend' && !(effectiveNative !== null && outputKm !== null && effectiveNative > outputKm)
  const browserReady = !!browser && !!gpu && !!recipe && !!browser.raster &&
    (!worldSource || (conditions.isSuccess && !conditions.isFetching))
  const missingJob = job.error instanceof ApiError && job.error.status === 404
  const localReady = !!localPlan.data && !localPlan.isFetching && !localPlan.isError && !jobs.start.isPending &&
    (jobs.jobId === null || job.isSuccess || missingJob)
  const canStart = !busy && (isLocal ? localReady : browserReady && !clearCache.isPending)
  const cancelling = isLocal ? runningJob && !!job.data && job.data.stage !== 'publishing' : browserRun.state.kind === 'running'

  const start = () => {
    if (busy) return
    if (isLocal) {
      if (!localReady || !request) return
      jobs.cancel.reset()
      jobs.start.mutate(request)
      return
    }
    const raster = browser?.raster
    if (!browserReady || !browser || !gpu || !recipe || !raster || clearCache.isPending) return
    clearCache.reset()
    // The model is conditioned on the elevation the map shows; the world's source adds the climate.
    const conditioning = conditions.data
      ? withPictureElevation(conditions.data, raster, browser.spanKm)
      : prepareTerrainConditions(raster, browser.spanKm)
    void browserRun.run({ raster, spanKm: browser.spanKm, sea: browser.seaLevel, recipe, conditioning }, gpu, (result) => browser.onResult({
      raster: result, manifestSha256: terrainModelHash, nativeSpacingKm: effectiveNative,
      recommendation: recommendation?.method ?? null, recipe, conditioning: snapshotTerrainConditions(conditioning),
    }))
  }
  const cancel = () => {
    if (isLocal) { if (job.data) jobs.cancel.mutate(job.data.id) } else browserRun.cancel()
  }
  const detail = jobs.cancel.error ?? jobs.start.error ?? localPlan.error
  const browserState = browserRun.state
  const browserProgress = browserState.kind === 'running' || browserState.kind === 'cancelling' || browserState.kind === 'error'
    ? browserState : null
  const followLabel = !follow ? t('method.choose')
    : recommendation?.method ? t('method.follow', { method: t(`method.${follow}`) })
      : t('method.default', { method: t(`method.${follow}`) })

  return <div className="space-y-2 text-xs text-gray-400">
    <div className="flex flex-wrap gap-2">
      <button type="button"
        className="flex-1 rounded border border-neon-cyan/50 bg-neon-cyan/15 px-3 py-1.5 font-semibold text-neon-cyan hover:bg-neon-cyan/25 disabled:opacity-45"
        data-tutorial-anchor={onBrowser ? 'browserRefineRun' : 'refineRun'}
        disabled={!canStart} onClick={start}>
        {isLocal && method === 'hydrology' ? map('packs.refinement.startHydrology') : t('run')}
      </button>
      {cancelling && <button type="button" className={button}
        disabled={isLocal ? jobs.cancel.isPending || jobs.cancel.isSuccess : browserRun.state.kind === 'cancelling'} onClick={cancel}>
        {isLocal ? map(jobs.cancel.isSuccess ? 'packs.refinement.cancelling' : 'packs.refinement.cancel') : t('cancel')}
      </button>}
    </div>
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}
      className="rounded border border-space-border p-2">
      <summary data-tutorial-anchor={onBrowser ? 'browserRefine' : 'refine'} className="cursor-pointer font-medium text-gray-200">
        {map('packs.refinement.title')}
      </summary>
      <div className="mt-2 space-y-2">
      {!busy && <>
        {onBrowser && browserPlan && (worldSource && conditions.isError ? <div className="space-y-1">
          <p role="alert" className="text-red-300">{t('conditions.failed')}</p>
          <button type="button" className={button} onClick={() => void conditions.refetch()}>{t('conditions.retry')}</button>
        </div> : <p role="status">{t(worldSource && (conditions.isPending || conditions.isFetching) ? 'conditions.loading'
          : conditions.data ? worldSource?.browserWorld ? 'conditions.browserClimate' : 'conditions.climate' : 'conditions.elevation',
          { size: browserPlan.inputSize })}</p>)}
        {onBrowser && !browserPlan && <p>{t('windowLimit', { min: minTerrainSpanKm, max: maxTerrainSpanKm })}</p>}
        {tooLarge
          ? <p role="status">{map('packs.refinement.tooLarge', { max: MAX_REGION_SPAN_KM })}</p>
          : (budget || isLocal) && <RefinementBudget budget={budget} pending={localPlan.isPending} />}
        {budget && <div className="space-y-1">
          {method !== 'hydrology' && <>
            <label className="flex items-center justify-between gap-1" title={t('method.nativeSpacingHint')}>
              <span>{t('method.nativeSpacing')}</span>
              <input type="number" step="any" min="0" inputMode="decimal" value={native} onChange={(event) => setNative(event.currentTarget.value)}
                placeholder={budget.nativeKm === null ? t('method.unknown') : t('method.nativeSpacingAuto')} aria-describedby={`${helpId}-native`}
                aria-invalid={invalidNative} className="w-20 rounded border border-space-border bg-space-surface p-1 text-right text-gray-200" />
            </label>
            <p id={`${helpId}-native`}>{t(budget.nativeKm === null ? 'method.nativeSpacingHelp'
              : onBrowser ? 'method.nativeSpacingEstimate' : 'method.nativeSpacingLocal')}</p>
            <p id={`${helpId}-reason`} aria-live="polite">
              {t(invalidNative ? 'method.invalidSpacing' : `method.reason.${recommendation?.reason ?? 'unknown'}`)}</p>
          </>}
          <label className="flex items-center justify-between gap-1" title={t('method.methodHint')}>
            <span>{t('method.label')}</span>
            <select className={`${button} min-w-0`} aria-describedby={`${helpId}-method`} value={choice && methodSupported(backend, choice) ? choice : ''}
              onChange={(event) => setChoice(refinementMethods.find((item) => item === event.currentTarget.value) ?? null)}>
              <option value="">{followLabel}</option>
              {refinementMethods.map((item) => <option key={item} value={item} disabled={!methodSupported(backend, item)}>
                {t(`method.${item}`)}{methodSupported(backend, item) ? '' : t(backend === 'local' ? 'method.browserOnly' : 'method.localOnly')}
              </option>)}
            </select>
          </label>
          <p id={`${helpId}-method`}>{t(`method.help.${method ?? 'choose'}`)}</p>
          {method === 'enhanced' && <TerrainParameter label={t('parameters.gain')} value={gain} onChange={setGain}
            min={minEnhancedGain} max={maxEnhancedGain} placeholder={String(defaultEnhancedGain)}
            invalid={enhancedTerrainGain(gain) === null} help={t('parameters.gainHelp', { min: minEnhancedGain, max: maxEnhancedGain })} />}
          {method === 'blend' && <>
            <TerrainParameter label={t('parameters.wavelength')} value={wavelength} onChange={setWavelength} min={minimumWavelength ?? undefined}
              placeholder={defaultWavelength === null || !Number.isFinite(defaultWavelength) ? t('parameters.auto') : String(+defaultWavelength.toPrecision(5))}
              invalid={invalidWavelength} help={t(invalidWavelength ? 'parameters.wavelengthMin' : 'parameters.wavelengthHelp')} />
            {blendNeedsSpacing && <p>{t('method.blendNeedsSpacing')}</p>}
          </>}
          {isLocal && local?.source.kind === 'world' && <label className="block">
            <span className="mr-2">{map('packs.refinement.grid')}</span>
            <select className={button} value={requestedGrid ?? 512} onChange={(event) => setGridChoice(Number(event.target.value))}>
              {packSizes.map((pixels) => <option key={pixels} value={pixels}>{pixels * 2} × {pixels * 2}</option>)}
            </select>
          </label>}
          <details className="rounded border border-space-border p-2"
            open={(isLocal && riverThreshold !== '') || (method !== null && method !== 'hydrology' && terrainSeed(seed) === null) || undefined}>
            <summary className="cursor-pointer">{t('parameters.advanced')}</summary>
            <div className="mt-1 space-y-1">
              {isLocal && <TerrainParameter label={map('packs.refinement.riverThreshold')} value={riverThreshold} onChange={setRiverThreshold}
                min={1} max={maxRiverThreshold} step={1} placeholder={t('parameters.auto')}
                invalid={invalidThreshold} help={map(invalidThreshold ? 'packs.refinement.riverThresholdInvalid' : 'packs.refinement.riverThresholdHelp',
                  { max: maxRiverThreshold })} />}
              {method && method !== 'hydrology' && <TerrainParameter label={t('parameters.seed')} value={seed} onChange={setSeed} min={0} max={maxTerrainSeed} step={1}
                placeholder={String(defaultTerrainSeed)} invalid={terrainSeed(seed) === null}
                help={t(terrainSeed(seed) === null ? 'parameters.seedInvalid' : 'parameters.seedHelp', { max: maxTerrainSeed })} />}
            </div>
          </details>
        </div>}
      </>}
      {!busy && onBrowser && recipe && <p>{t('browserHint')}</p>}
      {browserProgress && <BrowserRunProgress state={browserProgress} />}
      {onBrowser && browserState.kind === 'completed' && <BrowserRunSummary state={browserState} />}
      {onBrowser && browserState.kind === 'cancelled' && <p role="status">{t('cancelled')}</p>}
      {isLocal && local && job.data && <>
        {runningJob && <LocalRunProgress job={job.data} />}
        {job.data.state === 'succeeded' && <LocalRunSummary job={job.data} />}
        {job.data.state === 'failed' && <p role="alert" className="break-words text-red-300">{map('packs.refinement.failed')} {job.data.error}</p>}
        {job.data.state === 'cancelled' && <p role="status">{map('packs.refinement.cancelled')}</p>}
        {job.data.result_pack && <Link data-tutorial-anchor={job.data.plan.mode === 'hydrology' ? undefined : 'regionResult'}
          onClick={() => { if (local.source.kind === 'world' && job.data.plan.mode !== 'hydrology') {
            tutorialMilestone({ type: 'regionResult', world: local.source.world, planet: local.source.planet, branch: local.source.branch })
          } }}
          className="block text-neon-cyan hover:underline" to={local.resultUrl(job.data.result_pack)} state={{ regionReturn: local.globalReturn }}>
          {map(job.data.plan.mode === 'hydrology' ? 'packs.refinement.hydrologyResult' : 'packs.refinement.result')}</Link>}
        {job.error && !missingJob && <button type="button" className={button} onClick={() => void job.refetch()}>
          {map('packs.refinement.reconnect')}</button>}
        {missingJob && <p role="status">{map('packs.refinement.missing')}</p>}
      </>}
      {isLocal && detail && <p role="alert" className="break-words text-red-300">{detail.message}</p>}
      {isLocal && localPlan.isError && <button type="button" className={button} onClick={() => void localPlan.refetch()}>
        {map('packs.export.retry')}</button>}
      {onBrowser && browser && <details className="rounded border border-space-border p-2" onToggle={(event) => setModelManagerOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer">{t('modelCache.title')}</summary>
        <div className="mt-1 space-y-1">
          {(cache.isError || cache.data !== undefined || !busy) && <p role="status" className="tabular-nums">
            {cache.isError ? t('modelCache.readFailed') : cache.data !== undefined
              ? t('modelCache.size', { size: formatCacheSize(cache.data, i18n.language) }) : t('modelCache.checking')}
          </p>}
          <p id={`${helpId}-model-cache`}>{t(busy ? 'modelCache.busy' : 'modelCache.help')}</p>
          <button type="button" className={button} disabled={!canClearCache} aria-describedby={`${helpId}-model-cache`}
            onClick={() => { if (canClearCache && window.confirm(t('modelCache.confirm'))) clearCache.mutate() }}>
            {t(clearCache.isPending ? 'modelCache.clearing' : 'modelCache.clear')}</button>
          {clearCache.isSuccess && <p role="status">{t('modelCache.cleared')}</p>}
          {clearCache.isError && <p role="alert" className="text-red-300">{t('modelCache.clearFailed')}</p>}
        </div>
      </details>}
    </div>
  </details>
  </div>
}
