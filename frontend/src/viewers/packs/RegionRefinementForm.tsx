/**
 * RegionRefinementForm — the one refinement form, shared by the local and the
 * browser backend of a selection. Both backends take the same settings: the
 * method, the native spacing, the seed and the detail gain. Only hydrology and
 * its river threshold are local. The section under the start button reports the
 * active backend's own progress and result.
 */

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useWriteProtection } from '../../components/world/useWriteProtection'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import AtlasIcon from '../../components/AtlasIcon'
import type { HardwareGpu } from '../../compute/webGpuDevice'
import { MAX_REGION_SPAN_KM } from '../map/crossScaleZoom'
import type { ElevationRaster } from './elevationRaster'
import type { LatentBatchSize } from './terrainBatch'
import type { WorldTerrainSelection } from './loadWorldTerrainConditions'
import { prepareTerrainConditions, snapshotTerrainConditions, terrainConditionSide, withPictureElevation,
  type TerrainConditionSnapshot } from './terrainConditions'
import { defaultEnhancedGain, defaultTerrainSeed, enhancedTerrainGain, maxEnhancedGain, maxTerrainSeed, minEnhancedGain,
  nativeTerrainSpacing, recommendTerrain, recommendedOutputTier, terrainRecipe, terrainSeed, type TerrainMethod, type TerrainRecipe } from './terrainRecommendation'
import { localRequest, methodSupported, refinementMethods, resolveMethod, type RefinementBackend, type RefinementMethod } from './refinementOptions'
import { readTerrainModelCacheBytes } from './terrainModelCache'
import { useSettingsDrawerStore } from '../../stores/settingsDrawerStore'
import { browser30mPublished, coarseKmForTier, terrainModelHashFor } from './terrainModelSource'
import TerrainRefinementProgress from './TerrainRefinementProgress'
import RefinementBudget, { type RefinementBudget as Budget } from './TerrainRefinementBudget'
import { TerrainParameter } from './TerrainParameter'
import { fitTerrainSpan, makeTerrainPlan, maxTerrainSpanKm, minTerrainSpanKm, supportsTerrainSpan } from './terrainTiles'
import { repositoryBudget } from './terrainEstimate'
import { makeGlobalGrid, selectChart, windowCellOrigin } from './refinementGrid'
import { kmToLonLat, type PackWindow } from './packCoords'
import { planSelection } from '../../td-core/tdSelection'
import type { RepositoryTile } from '../../td-core/tdWindow'
import { recipe as gridRecipe } from '../../td-core/tdRecipe.ts'
import { refinementWindowSpec } from './browserRefinementTiles'
import { type LocalRegionJobs } from './useLocalRegionJob'
import { useRefinementRun } from './useRefinementRun'
import type { RegionRefinementSource } from './types'

export interface BrowserTerrainResult {
  raster: ElevationRaster
  manifestSha256: string
  nativeSpacingKm: number | null
  recommendation: TerrainMethod | null
  recipe: TerrainRecipe
  /** Older browser results used batch 1 and may omit this field. */
  latentBatchSize?: LatentBatchSize
  conditioning?: TerrainConditionSnapshot
  /** Coarse conditioning spacing of the tier this product was refined at. */
  coarseKm?: number
  repository?: { generated: number; reused: number }
}

/** Where the elevation being refined comes from; generated terrain has no surveyed detail to preserve. */
export type RefinementElevation = 'imported' | 'generated'

export interface BrowserRefinementInput {
  resize?: (width: number, height: number) => void
  raster: ElevationRaster | null
  spanKm: number
  spanKmY?: number
  sourceRowSpacingKm: number | null
  nativeEstimateKm?: number | null
  elevation?: RefinementElevation
  seaLevel: number
  worldSource?: WorldTerrainSelection
  /** World selections refine into the fixed repository. Imported snapshots refine as windows. */
  repository?: boolean
  onResult: (result: BrowserTerrainResult) => void
}

/** The local backend refines a saved region map or a world selection into a new region map. */
export interface LocalRefinementInput {
  source: RegionRefinementSource
  window?: PackWindow
  serverTiles?: Record<'90m' | '30m', RepositoryTile[] | undefined>
  /** What the selection or the region map was cut from. */
  elevation?: RefinementElevation
  resultUrl: (pack: string) => string
  globalReturn?: string | null
}

interface Props {
  backend: RefinementBackend
  /** Hardware adapter for the browser backend; null while another backend is active. */
  gpu: HardwareGpu | null
  /** Backend/GPU chooser shown in the top row, after the start button. */
  computeControl?: ReactNode
  /** The run writes into a refinement repository (local store or browser storage). */
  repository?: boolean
  /** Name of the active compute device, used for the runtime estimate. */
  deviceName?: string | null
  browser?: BrowserRefinementInput
  local?: LocalRefinementInput
  /** The local backend's job, kept by the page so that the map can follow it too. */
  jobs?: LocalRegionJobs
  /** Identifies the selection; a browser run is stopped when it changes. */
  selectionKey?: string
  /** Reports whether a browser run is in progress, so that the page can lock what the run depends on. */
  onBrowserRunning?: (running: boolean) => void
}

const button = 'rounded border border-space-border bg-space-surface px-2 py-1 text-neon-cyan disabled:opacity-50'
const modelCacheKey = ['terrain-model-cache'] as const
const maxRiverThreshold = 2 ** 31 - 1
const repoTiers = ['90m', '30m'] as const

function formatCacheSize(bytes: number, language: string) {
  const [unit, divisor] = bytes >= 1e9 ? ['gigabyte', 1e9] as const : bytes >= 1e6 ? ['megabyte', 1e6] as const
    : bytes >= 1e3 ? ['kilobyte', 1e3] as const : ['byte', 1] as const
  return new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 2 }).format(bytes / divisor)
}

export default function RegionRefinementForm({ backend, gpu, browser, local, jobs, selectionKey, onBrowserRunning, computeControl, repository = false, deviceName }: Props) {
  const { t, i18n } = useTranslation('map', { keyPrefix: 'packs.compute' })
  const { t: map } = useTranslation('map')
  const helpId = useId()
  const isLocal = backend === 'local'
  const onBrowser = backend === 'webgpu'
  const localSource = local?.source ?? null
  const run = useRefinementRun(backend, jobs, selectionKey, onBrowserRunning)
  const job = jobs?.job
  const runningJob = jobs?.ongoing
  const { busy } = run
  const [open, setOpen] = useState(true)
  const [choice, setChoice] = useState<RefinementMethod | null>(null)
  const [native, setNative] = useState('')
  const [wavelength, setWavelength] = useState('')
  const [gain, setGain] = useState('')
  const [seed, setSeed] = useState('')
  const [riverThreshold, setRiverThreshold] = useState('')
  const [tierChoice, setTierChoice] = useState<'90m' | '30m'>('90m')
  const [tierTouched, setTierTouched] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(true)
  const openSettings = useSettingsDrawerStore((state) => state.openDrawer)

  const spanKm = browser?.spanKm
  const spanKmY = browser?.spanKmY ?? spanKm
  const browserCoarseKm = coarseKmForTier(tierChoice)
  const worldSource = browser?.worldSource
  const fixedSource = browser?.repository ? worldSource : undefined
  // Anchor the browser run at the repository's global cell coordinates so its
  // tiles and conditioning match the server realization for the same place.
  const browserOrigin = useMemo(() => worldSource
    ? windowCellOrigin(worldSource.window, browserCoarseKm, (x, y) => kmToLonLat(x, y, worldSource.window))
    : undefined, [worldSource, browserCoarseKm])
  const browserChart = useMemo(() => worldSource && browserOrigin
    ? selectChart(makeGlobalGrid(worldSource.window.radiusKm, browserCoarseKm), worldSource.window.centerLat)
    : undefined, [worldSource, browserCoarseKm, browserOrigin])
  const browserPlan = useMemo(() => {
    if (!onBrowser || spanKm === undefined || !supportsTerrainSpan(spanKm, spanKmY)) return null
    if (!fixedSource) return { ...makeTerrainPlan(spanKm, browserCoarseKm, browserOrigin, spanKmY), coverageTiles: undefined }
    const spec = refinementWindowSpec(fixedSource.window)
    const plan = planSelection({ window: spec, tier: tierChoice, runtime: { kind: 'browser' }, saved: [] })
    if (!plan.tiles || !plan.stages) return null
    const { nX, nY } = plan.output
    return { sizeX: nX, sizeY: nY, inputSizeX: gridRecipe.tileCells, inputSizeY: gridRecipe.tileCells,
      totals: plan.stages, coverageTiles: plan.tiles.length }
  }, [onBrowser, spanKm, spanKmY, browserCoarseKm, browserOrigin, fixedSource, tierChoice])
  const conditions = useQuery({ queryKey: ['world-terrain-conditions', worldSource, browserCoarseKm, browserOrigin],
    enabled: onBrowser && !!worldSource && !fixedSource && open && !!browserPlan, retry: false, staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!worldSource) return null
      const { loadWorldTerrainConditions } = await import('./loadWorldTerrainConditions')
      return loadWorldTerrainConditions(worldSource, signal, browserCoarseKm, browserOrigin, browserCoarseKm)
    } })
  const cache = useQuery({ queryKey: modelCacheKey, queryFn: readTerrainModelCacheBytes,
    enabled: !!browser, staleTime: 30_000, retry: false })

  // A blank setting means "use the backend's own default".
  const nativeKm = nativeTerrainSpacing(native)
  const invalidNative = native !== '' && nativeKm === null
  const wavelengthKm = nativeTerrainSpacing(wavelength)
  const threshold = Number(riverThreshold)
  const invalidThreshold = riverThreshold !== '' && (!Number.isInteger(threshold) || threshold < 1 || threshold > maxRiverThreshold)
  // Redraw is the default everywhere: blending keeps the input's coarse
  // coastline verbatim, which reads as a defect until the v2 blend lands.
  const scope = isLocal && localSource?.kind === 'world' ? localSource : worldSource
  const protection = useWriteProtection(scope?.world, scope?.branch ?? null, 'region')
  const repoMode = repository || (isLocal && localSource?.kind === 'world')
  const requestedGrid = localSource?.kind === 'world' ? localSource.input_px ?? 512 : null
  const localMethod: RefinementMethod = choice && methodSupported('local', choice) &&
    (!repoMode || choice === 'redraw' || choice === 'blend') ? choice : 'redraw'
  const localInference = localMethod !== 'hydrology'
  const request = localSource ? localRequest(localSource, { method: localMethod, inputPx: requestedGrid,
    tier: repoMode ? tierChoice : null, nativeKm, wavelengthKm,
    riverThreshold: !localInference && riverThreshold && !invalidThreshold ? threshold : null,
    gain: gain.trim() !== '' ? enhancedTerrainGain(gain) : null,
    seed: seed.trim() !== '' ? terrainSeed(seed) : null }) : null
  const invalidLocalOptions = (localMethod === 'blend' && invalidNative) ||
    (localMethod === 'blend' && wavelength !== '' && wavelengthKm === null) || (!localInference && invalidThreshold) ||
    (localMethod === 'enhanced' && enhancedTerrainGain(gain) === null) || (localInference && terrainSeed(seed) === null)
  // A selection wider than the local limit is answered here, in the reader's language, before it reaches the server.
  const tooLarge = isLocal && localSource?.kind === 'world' && Math.max(localSource.span_km, localSource.span_km_y ?? 0) > MAX_REGION_SPAN_KM
  const fit = browser?.resize && spanKm && spanKmY && (tooLarge || (onBrowser && !browserPlan))
    ? fitTerrainSpan(spanKm, spanKmY, onBrowser ? minTerrainSpanKm : 0.1, onBrowser ? maxTerrainSpanKm : MAX_REGION_SPAN_KM)
    : null
  const localPlan = useQuery({ queryKey: ['region-refinement-plan', request], queryFn: () => api.planRegionRefinement(request!),
    enabled: isLocal && open && request !== null && !tooLarge && !invalidLocalOptions && !busy &&
      (jobs?.jobId === null || !job?.isPending),
    retry: false, placeholderData: previous => {
      if (localSource?.kind !== 'world' || !previous) return previous
      return previous.tier === tierChoice && previous.span_km === localSource.span_km &&
        (previous.span_km_y ?? previous.span_km) === (localSource.span_km_y ?? localSource.span_km) ? previous : undefined
    } })
  const plan = runningJob ? job?.data?.plan : localPlan.data
  // Adaptive default: the tier whose conditioning grid is closest to the source
  // spacing; a manual choice wins over the recommendation.
  const nativeForTier = browser?.nativeEstimateKm ?? plan?.native_scale_km ?? null
  useEffect(() => {
    if (!tierTouched && nativeForTier !== null) setTierChoice(recommendedOutputTier(nativeForTier))
  }, [tierTouched, nativeForTier])
  const repoWindow = local?.window
  const savedTiles = local?.serverTiles?.[tierChoice]
  const repo = useMemo(() => isLocal && repoWindow && repoMode && plan
    ? repositoryBudget(refinementWindowSpec(repoWindow), browserCoarseKm, savedTiles) : undefined,
  [isLocal, repoWindow, repoMode, plan, browserCoarseKm, savedTiles])
  const budget: Budget | null = onBrowser
    ? browserPlan && browser ? { windowKm: browser.spanKm, windowKmY: browser.spanKmY ?? browser.spanKm,
      modelSize: browserPlan.inputSizeX, modelSizeY: browserPlan.inputSizeY, outputSize: browserPlan.sizeX, outputSizeY: browserPlan.sizeY,
      nativeKm: browser.nativeEstimateKm ?? null, tiles: browserPlan.totals, tier: tierChoice,
      coverageTiles: browserPlan.coverageTiles, modelCoarseKm: fixedSource ? browserCoarseKm : undefined } : null
    : plan ? { windowKm: plan.span_km, windowKmY: plan.span_km_y ?? plan.span_km,
      modelSize: localMethod === 'hydrology' ? null : terrainConditionSide(plan.span_km, coarseKmForTier(tierChoice)),
      modelSizeY: localMethod === 'hydrology' ? null : terrainConditionSide(plan.span_km_y ?? plan.span_km, coarseKmForTier(tierChoice)),
      outputSize: plan.output_px, outputSizeY: plan.output_px_y ?? plan.output_px, nativeKm: plan.native_scale_km,
      tiles: repo || localMethod === 'hydrology' || !supportsTerrainSpan(plan.span_km, plan.span_km_y ?? plan.span_km)
          ? undefined : makeTerrainPlan(plan.span_km, coarseKmForTier(tierChoice), undefined, plan.span_km_y ?? plan.span_km).totals,
      repo, coverageTiles: repo?.covered, modelCoarseKm: repo ? browserCoarseKm : undefined } : null
  const modelKm = budget?.modelCoarseKm ?? (budget?.modelSize ? budget.windowKm / budget.modelSize : null)
  const outputKm = budget ? budget.windowKm / budget.outputSize : null
  const effectiveNative = nativeKm ?? budget?.nativeKm ?? null
  const generated = (isLocal ? local?.elevation : browser?.elevation) === 'generated'
  const recommendation = useMemo(() => effectiveNative !== null && modelKm !== null && outputKm !== null
    ? recommendTerrain(effectiveNative, modelKm, outputKm, { generated }) : null, [effectiveNative, modelKm, outputKm, generated])
  const { method, follow } = resolveMethod(
    backend,
    repoMode && choice !== 'blend' && choice !== 'redraw' ? null : choice,
    recommendation?.method ?? null,
  )
  const minimumWavelength = outputKm === null ? null : outputKm * 4
  const invalidWavelength = method === 'blend' && wavelength !== '' &&
    (wavelengthKm === null || (onBrowser && minimumWavelength !== null && wavelengthKm < minimumWavelength))
  const defaultWavelength = effectiveNative === null ? null : effectiveNative * 4
  const browserMethod = method && methodSupported('webgpu', method) ? method : null
  const recipe = onBrowser && browserPlan && browserMethod && outputKm !== null
    ? terrainRecipe(browserMethod, effectiveNative, outputKm, { seed, gain, wavelength }) : null
  const blendNeedsSpacing = onBrowser && method === 'blend' && !(effectiveNative !== null && outputKm !== null && effectiveNative > outputKm)
  const browserReady = !!browser && !!gpu && !!recipe && !!browser.raster &&
    (!worldSource || !!fixedSource || (conditions.isSuccess && !conditions.isFetching))
  const localReady = run.canStartLocal && !!request && !!localPlan.data && !localPlan.isFetching && !localPlan.isError
  const canStart = !protection && !busy && (isLocal ? localReady : browserReady)

  const start = () => {
    if (!canStart) return
    if (isLocal) {
      if (request) run.start({ backend: 'local', source: request })
      return
    }
    const raster = browser?.raster
    if (!browserReady || !browser || !gpu || !recipe || !raster) return
    // The model is conditioned on the elevation the map shows; the world's source adds the climate.
    const conditioning = fixedSource ? undefined : conditions.data
      ? withPictureElevation(conditions.data, raster, browser.spanKm, browserCoarseKm, browserOrigin, worldSource?.window, browserChart, browser.spanKmY)
      : prepareTerrainConditions(raster, browser.spanKm, undefined, browserCoarseKm, browser.spanKmY)
    run.start({
      backend: 'webgpu', gpu,
      job: { raster, spanKm: browser.spanKm, spanKmY: browser.spanKmY, sea: browser.seaLevel, recipe, conditioning, tier: tierChoice,
        origin: browserOrigin, repository: fixedSource },
      onResult: (result) => browser.onResult({
        raster: result.raster, latentBatchSize: result.latentBatchSize,
        manifestSha256: terrainModelHashFor(tierChoice), nativeSpacingKm: effectiveNative,
        recommendation: recommendation?.method ?? null, recipe,
        conditioning: conditioning ? snapshotTerrainConditions(conditioning) : undefined,
        coarseKm: browserCoarseKm, repository: result.repository,
      }),
    })
  }
  const followLabel = !follow ? t('method.choose')
    : recommendation?.method ? t('method.follow', { method: t(`method.${follow}`) })
      : t('method.default', { method: t(`method.${follow}`) })

  return <div className="space-y-2 text-xs text-gray-400">
    {protection && <p role="status" className="text-amber-200">{protection}</p>}
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <button type="button"
          className="flex-1 rounded border border-neon-cyan/50 bg-neon-cyan/15 px-3 py-1.5 font-semibold text-neon-cyan hover:bg-neon-cyan/25 disabled:opacity-45"
          data-tutorial-anchor={onBrowser ? 'browserRefineRun' : 'refineRun'}
          disabled={!canStart} onClick={start}>
          {isLocal && method === 'hydrology' ? map('packs.refinement.startHydrology') : t('run')}
        </button>
        {run.cancellable && <button type="button" className={button} disabled={run.cancelling} onClick={run.cancel}>
          {t(run.cancelling ? 'cancelling' : 'cancel')}
        </button>}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {computeControl && <div className="min-w-40 flex-1">{computeControl}</div>}
        <div className="min-w-48 flex-1">
          {tooLarge
            ? <p role="status">{map('packs.refinement.tooLarge', { max: MAX_REGION_SPAN_KM })}</p>
            : (budget || isLocal) && <RefinementBudget budget={budget} pending={localPlan.isPending}
            backend={isLocal ? 'local' : 'webgpu'} deviceName={deviceName} />}
        </div>
      </div>
      {!busy && onBrowser && !method && <p role="status" className="text-amber-200">
        {t(recommendation?.reason === 'detail' ? 'method.chooseDetail' : 'method.chooseBeforeStart')}
      </p>}
    </div>
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group border-t border-space-border pt-1">
      <summary data-tutorial-anchor={onBrowser ? 'browserRefine' : 'refine'}
        className="atlas-parameter-heading flex min-h-6 cursor-pointer list-none items-center gap-1.5 text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
        <AtlasIcon name="chevronDown" className="size-3 shrink-0 -rotate-90 group-open:rotate-0" />
        {map('packs.refinement.title')}
      </summary>
      <div className="atlas-parameter-fields mt-1.5 space-y-2">
      {!busy && <>
        {onBrowser && browserPlan && (fixedSource ? <p>{t(fixedSource.climateResult
          ? 'conditions.trialRepository' : 'conditions.repository')}</p> : worldSource && conditions.isError ? <div className="space-y-1">
          <p role="alert" className="text-red-300">{t('conditions.failed')}</p>
          <button type="button" className={button} onClick={() => void conditions.refetch()}>{t('conditions.retry')}</button>
        </div> : <p role="status">{t(worldSource && (conditions.isPending || conditions.isFetching) ? 'conditions.loading'
          : conditions.data ? worldSource?.climateResult ? 'conditions.browserClimate' : 'conditions.climate' : 'conditions.elevation',
          { size: browserPlan.inputSizeX })}</p>)}
        {onBrowser && !browserPlan && <p>{t('windowLimit', { min: minTerrainSpanKm, max: maxTerrainSpanKm })}</p>}
        {fit && <button className={button} type="button" onClick={() => browser?.resize?.(fit.width, fit.height)}>
          {map('joint.adjust', { width: +fit.width.toFixed(3), height: +fit.height.toFixed(3) })}
        </button>}
        {budget && <div className="space-y-1">
          {method !== 'hydrology' && <>
            <label className="flex items-center justify-between gap-1"
              title={t(budget.nativeKm === null ? 'method.nativeSpacingHelp'
                : onBrowser ? 'method.nativeSpacingEstimate' : 'method.nativeSpacingLocal')}>
              <span>{t('method.nativeSpacing')}</span>
              <input type="number" step="any" min="0" inputMode="decimal" value={native} onChange={(event) => setNative(event.currentTarget.value)}
                placeholder={budget.nativeKm === null ? t('method.unknown') : t('method.nativeSpacingAuto')}
                aria-invalid={invalidNative} className="w-20 rounded border border-space-border bg-space-surface p-1 text-right text-gray-200" />
            </label>
            {invalidNative && <p id={`${helpId}-reason`} aria-live="polite" className="text-amber-200">
              {t('method.invalidSpacing')}</p>}
          </>}
          <label data-tutorial-anchor="regionMethod" className="flex items-center justify-between gap-1"
            title={`${t(`method.help.${method ?? 'choose'}`)} ${t(`method.reason.${recommendation?.reason ?? 'unknown'}`)}`}>
            <span>{t('method.label')}</span>
            <select className={`${button} min-w-0`} value={choice && methodSupported(backend, choice) ? choice : ''}
              onChange={(event) => setChoice(refinementMethods.find((item) => item === event.currentTarget.value) ?? null)}>
              <option value="">{followLabel}</option>
              {refinementMethods.map((item) => <option key={item} value={item}
                disabled={!methodSupported(backend, item) || (repoMode && item !== 'redraw' && item !== 'blend')}>
                {t(`method.${item}`)}{methodSupported(backend, item) ? '' : t(backend === 'local' ? 'method.browserOnly' : 'method.localOnly')}
              </option>)}
            </select>
          </label>
          {method === 'enhanced' && <TerrainParameter label={t('parameters.gain')} value={gain} onChange={setGain}
            min={minEnhancedGain} max={maxEnhancedGain} placeholder={String(defaultEnhancedGain)}
            invalid={enhancedTerrainGain(gain) === null} help={t('parameters.gainHelp', { min: minEnhancedGain, max: maxEnhancedGain })} />}
          {method === 'blend' && <>
            <TerrainParameter label={t('parameters.wavelength')} value={wavelength} onChange={setWavelength} min={minimumWavelength ?? undefined}
              placeholder={defaultWavelength === null || !Number.isFinite(defaultWavelength) ? t('parameters.auto') : String(+defaultWavelength.toPrecision(5))}
              invalid={invalidWavelength} help={t(invalidWavelength ? 'parameters.wavelengthMin' : 'parameters.wavelengthHelp')} />
            {blendNeedsSpacing && <p>{t('method.blendNeedsSpacing')}</p>}
          </>}
          {repoMode && <div className="space-y-0.5">
            <label className="flex items-center justify-between gap-1" title={map('packs.refinement.outputTierHint')}>
              <span>{map('packs.refinement.outputTier')}</span>
              <select className={button} value={tierChoice} onChange={(event) => { setTierTouched(true); setTierChoice(event.target.value as '90m' | '30m') }}>
              {repoTiers.map((tier) => (
                <option key={tier} value={tier} disabled={tier === '30m' && onBrowser && !browser30mPublished}
                  title={tier === '30m' && onBrowser && !browser30mPublished ? map('packs.refinement.browser30mUnavailable') : undefined}>
                  {tier}
                </option>
              ))}
              </select>
            </label>
            <p className="text-[10px] text-gray-500">
              {map('packs.refinement.outputTierConditioning', { coarse: tierChoice === '30m' ? '7.9 km' : '23 km' })}
            </p>
          </div>}
          <details className="group/advanced border-t border-space-border pt-1"
            open={advancedOpen || (isLocal && !localInference && riverThreshold !== '') || (method !== null && method !== 'hydrology' && terrainSeed(seed) === null)}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
            <summary className="atlas-parameter-heading flex min-h-6 cursor-pointer list-none items-center gap-1.5 text-gray-100 hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
              <AtlasIcon name="chevronDown" className="size-3 shrink-0 -rotate-90 group-open/advanced:rotate-0" />
              {t('parameters.advanced')}
            </summary>
            <div className="atlas-parameter-fields mt-1 space-y-1">
              {isLocal && !localInference && <TerrainParameter label={map('packs.refinement.riverThreshold')} value={riverThreshold} onChange={setRiverThreshold}
                min={1} max={maxRiverThreshold} step={1} placeholder={t('parameters.auto')}
                invalid={invalidThreshold} help={map(invalidThreshold ? 'packs.refinement.riverThresholdInvalid' : 'packs.refinement.riverThresholdHelp',
                  { max: maxRiverThreshold })} />}
              {method && method !== 'hydrology' && <TerrainParameter label={t('parameters.seed')} value={seed} onChange={setSeed} min={0} max={maxTerrainSeed} step={1}
                placeholder={String(defaultTerrainSeed)} invalid={terrainSeed(seed) === null} helpInTitle
                help={t(terrainSeed(seed) === null ? 'parameters.seedInvalid' : 'parameters.seedHelp', { max: maxTerrainSeed })} />}
            </div>
          </details>
        </div>}
      </>}
      {!busy && onBrowser && recipe && <p>{t('browserHint')}</p>}
      <TerrainRefinementProgress view={run.view} buttonClassName={button} />
      {isLocal && localPlan.error && <p role="alert" className="break-words text-red-300">{localPlan.error.message}</p>}
      {isLocal && localPlan.isError && <button type="button" className={button} onClick={() => void localPlan.refetch()}>
        {map('packs.export.retry')}</button>}
      {onBrowser && browser && <div className="flex items-center gap-2 border-t border-space-border pt-1.5 text-[11px] text-gray-400">
        <span className="tabular-nums">
          {cache.isError ? t('modelCache.readFailed') : cache.data !== undefined
            ? t('modelCache.size', { size: formatCacheSize(cache.data, i18n.language) }) : t('modelCache.checking')}
        </span>
        <button type="button" className={`${button} ml-auto`} onClick={() => openSettings('models')}>
          {t('modelCache.manage')}
        </button>
      </div>}
    </div>
  </details>
  </div>
}
