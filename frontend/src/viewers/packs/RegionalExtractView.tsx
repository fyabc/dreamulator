import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useCrossScaleZoomStore } from '../../stores/crossScaleZoomSettings'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import RegionElevationDownload from '../../components/map/RegionElevationDownload'
import SaveProjectResult from '../../components/projects/SaveProjectResult'
import { openProjectRaster } from '../../projects/elevationProject'
import { getProject, projectKey } from '../../projects/projectStore'
import { importedRasterSpacingKm, rasterRowSpacingKm, rasterTier } from '../map/elevationSource'
import TerrainCompute, { type BrowserTerrainResult, type RefinementElevation } from './TerrainCompute'
import RefinementRepoPanel from './RefinementRepoPanel'
import { encodeRegionWindow, regionPackWindow, type RegionWindow } from '../map/regionWindow'
import type { LonLat } from '../map/utils/mapCoords'
import PackMap from './PackMap'
import PackStatusBar from './PackStatusBar'
import ProbePanel from './ProbePanel'
import RegionMapWorkspace from './RegionMapWorkspace'
import RegionLayerPanel from './RegionLayerPanel'
import { currentBrowserRefinement, matchingBrowserRegionResults } from './browserRegionResults'
import { regionContextWindow } from './packCoords'
import { elevationBlobKey, useRegionElevation, type ElevationInput } from './useRegionElevation'
import { useLocalRegionJob } from './useLocalRegionJob'
import { useRegionElevationSource } from './useRegionElevationSource'
import RegionElevationLegend from './RegionElevationLegend'
import LayerSourceSelect from '../../components/map/LayerSourceSelect'
import type { LayerSourceModel } from '../../hooks/useLayerSource'
import { useElevationPreview } from './useElevationPreview'
import { useBrowserRegionConditions } from './useBrowserRegionConditions'
import { terrainConditionSide } from './terrainConditions'
import { regionFieldLayers } from './regionPackLayers'
import type { ElevationFormat } from './elevationRaster'
import type { TerrainRecipe } from './terrainRecommendation'
import type { RegionRefinementPlan } from './types'

interface Props {
  world: string
  planet: string
  branch: string | null
  radiusKm: number
  selection: RegionWindow
  globalReturn: string
  regionParams: URLSearchParams
  /** The selection was moved or resized on the map. */
  onSelectionChange?: (next: RegionWindow) => void
}

/** The region map a local run of this selection saved, while it is shown in the frame. */
const currentLocalRefinement = 'current-local-refinement'

/** What is shown as the refined picture: the result of a run or of a saved one. */
type ShownResult = Pick<BrowserTerrainResult, 'raster' | 'recipe'> &
  Partial<Omit<BrowserTerrainResult, 'raster' | 'recipe'>> & {
    /** The region map a local run saved; a browser result is not saved yet. */
    pack?: string
  }

/** The settings a local run recorded in its plan, in the shape of a browser recipe. */
function localRecipe(plan: RegionRefinementPlan): TerrainRecipe {
  return plan.mode === 'blend'
    ? { method: 'blend', seed: plan.seed, residualGain: plan.residual_gain, preserveKm: plan.preserve_wavelength_km ?? 0 }
    : { method: 'redraw', seed: plan.seed, residualGain: plan.residual_gain }
}

export default function RegionalExtractView({ world, planet, branch, radiusKm, selection, globalReturn, regionParams, onSelectionChange }: Props) {
  const { t } = useTranslation('map')
  const navigate = useNavigate()
  const regionToGlobal = useCrossScaleZoomStore((s) => s.regionToGlobal)
  const staticMode = isStaticMode()
  const { lat, lon, spanKm } = selection
  const window = useMemo(() => regionPackWindow({ lat, lon, spanKm }, radiusKm), [lat, lon, spanKm, radiusKm])
  const contextWindow = useMemo(() => regionContextWindow(window), [window])
  const meta = useQuery({ queryKey: ['mapMeta', world, planet, branch], queryFn: () => api.getMapMeta(world, planet, branch), retry: false })
  // Sample the elevation truth (8K) when the world has one; the 4K exchange
  // raster repeats the model grid and is only the fallback.
  const elevationSource = useRegionElevationSource(meta.data, world, planet, branch)
  const { source: elevation } = elevationSource
  const min = elevation?.min ?? 0
  const max = elevation?.max ?? 0
  const sea = elevation?.sea ?? meta.data?.sea_level_m ?? 0
  const pixelCentres = Boolean(elevation?.pixelCentres)
  const decoded = useMemo<ElevationInput | null>(() => elevation
    ? { kind: 'global', blob: elevation.blob, min, max, window, pixelCentres, context: contextWindow,
      cacheKey: elevationBlobKey(elevation.blob) } : null,
    [elevation, min, max, window, pixelCentres, contextWindow])
  const height = useRegionElevation(decoded)
  // A moved selection is sampled in the background. Until its pictures arrive,
  // the previous selection's ones stay on the map, each registered on the
  // selection it was cut from.
  const before = height.previous
  const kept = !height.failed && !height.ready && before?.input.kind === 'global' ? before : null
  const sampled = height.ready?.kind === 'preview' ? height.ready : null
  const keptSample = kept?.ready?.kind === 'preview' ? kept.ready : null
  const shown = sampled ?? keptSample
  const shownWindow = sampled || !keptSample || kept?.input.kind !== 'global' ? window : kept.input.window
  // Refinement and export read the full picture; the quick first one only
  // bridges the time until it arrives.
  const preview = sampled && !sampled.coarse ? sampled : null
  const selectionKey = encodeRegionWindow(selection)
  const [browserResult, setBrowserResult] = useState<{ key: string; result: BrowserTerrainResult } | null>(null)
  // A result belongs to the selection it was made for and does not follow a move.
  const temporary = browserResult?.key === selectionKey ? browserResult.result : null
  const localSource = useMemo(() => staticMode ? null
    : { kind: 'world' as const, world, planet, branch, lat, lon, span_km: spanKm },
  [staticMode, world, planet, branch, lat, lon, spanKm])
  // The local backend's job is kept here: the frame waits for it and shows its result.
  const localJobs = useLocalRegionJob(localSource)
  const localJob = localJobs.job.data
  const [browserRunning, setBrowserRunning] = useState(false)
  // A run computes on the selection it was started for, so the frame is locked until it ends.
  const refining = localJobs.ongoing || browserRunning
  // A local run saves its result as a region map. Its refined elevation is read
  // back to be shown in the frame, as the picture of a browser run is.
  const localDone = localJob?.state === 'succeeded' && localJob.result_pack && localJob.plan.mode !== 'hydrology'
    ? localJob : null
  const localPack = localDone?.result_pack ?? null
  const localNumeric = useQuery({ queryKey: ['packElevation', localPack, 'refined-out'], enabled: localPack !== null,
    retry: false, staleTime: Infinity, queryFn: () => api.getPackElevation(localPack!, 'refined-out') })
  const localInput = useMemo<ElevationInput | null>(() => localNumeric.data
    ? { kind: 'pack', blob: localNumeric.data, previewSide: 2048 } : null, [localNumeric.data])
  const localHeight = useRegionElevation(localInput)
  const localPicture = localHeight.ready?.kind === 'preview' ? localHeight.ready : null
  const localTemporary: ShownResult | null = localDone && localPack && localPicture
    ? { raster: localPicture.raster, recipe: localRecipe(localDone.plan), pack: localPack,
      nativeSpacingKm: localDone.plan.native_scale_km } : null
  const [requestedSource, setRequestedSource] = useState('')
  const project = useQuery({ queryKey: projectKey(world), queryFn: () => getProject(world), enabled: staticMode, retry: false })
  const climateResult = staticMode && regionParams.get('climateResult') || undefined
  const savedResults = matchingBrowserRegionResults(project.data, { planet, branch, climateResult }, window)
  const saved = savedResults.find(({ layer }) => layer.id === requestedSource)
  // What the top selector names: a saved result, or the result of a run on this selection.
  const runs: Record<string, ShownResult | null> = { [currentBrowserRefinement]: temporary, [currentLocalRefinement]: localTemporary }
  const current = saved?.layer.id ?? (requestedSource && runs[requestedSource] ? requestedSource : '')
  const savedRasters = useQuery({ queryKey: ['region-saved-rasters', world, saved?.layer.id], enabled: Boolean(saved),
    retry: false, staleTime: Infinity, gcTime: 0,
    queryFn: async () => {
      const [original, raster] = await Promise.all([openProjectRaster(saved!.source), openProjectRaster(saved!.layer)])
      return { original, raster }
    } })
  const result: ShownResult | null = (current ? runs[current] : null) ?? (saved && savedRasters.data
    ? { ...saved.layer.settings, raster: savedRasters.data.raster } : null)
  const conditions = useBrowserRegionConditions(result?.conditioning)
  const refined = result?.raster
  const [selectedTier, setSelectedTier] = useState<'truth' | '90m' | '30m'>('truth')
  const repoRaster = useQuery({
    queryKey: ['refinementRepoWindow', world, planet, branch, lat, lon, spanKm, selectedTier],
    enabled: !staticMode && selectedTier !== 'truth',
    retry: false,
    staleTime: Infinity,
    queryFn: async () => {
      const blob = await api.getRefinementRepoWindow(world, planet, lat, lon, spanKm, selectedTier, 512, branch)
      if (!blob) return null
      const buf = await blob.arrayBuffer()
      const view = new DataView(buf)
      const major = view.getUint8(6)
      const headerLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true)
      const offset = (major === 1 ? 10 : 12) + headerLen
      const header = new TextDecoder().decode(new Uint8Array(buf, major === 1 ? 10 : 12, headerLen))
      const match = /\(\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(header)
      if (!match) return null
      const h = Number(match[1])
      const w = Number(match[2])
      const values = new Float32Array(buf.slice(offset, offset + h * w * 4))
      return { width: w, height: h, values }
    },
  })
  const tierRaster = selectedTier !== 'truth' ? repoRaster.data ?? null : null
  const [showRefined, setShowRefined] = useState(false)
  const [graticule, setGraticule] = useState(0)
  const [tileGridOpacity, setTileGridOpacity] = useState(0)
  const [tierTintOpacity, setTierTintOpacity] = useState(0)
  const repoStatus90 = useQuery({
    queryKey: ['refinementRepoStatus', world, planet, branch, '90m'],
    enabled: !staticMode,
    retry: false,
    queryFn: () => api.getRefinementRepoStatus(world, planet, '90m', 'default', branch),
  })
  const repoStatus30 = useQuery({
    queryKey: ['refinementRepoStatus', world, planet, branch, '30m'],
    enabled: !staticMode,
    retry: false,
    queryFn: () => api.getRefinementRepoStatus(world, planet, '30m', 'default', branch),
  })
  const tileCoverage = useMemo(() => {
    const boxes: Array<{ latMin: number; latMax: number; lonMin: number; lonMax: number; color: string; tier: string }> = []
    for (const [data, color, tier] of [
      [repoStatus90.data, '#38bdf8', '90m'],
      [repoStatus30.data, '#f59e0b', '30m'],
    ] as const) {
      if (!data) continue
      for (const chart of data.charts) {
        for (const box of chart.tile_boxes) {
          boxes.push({ latMin: box.lat_min, latMax: box.lat_max, lonMin: box.lon_min, lonMax: box.lon_max, color, tier })
        }
      }
    }
    return { boxes, gridOpacity: tileGridOpacity, tintOpacity: tierTintOpacity }
  }, [repoStatus90.data, repoStatus30.data, tileGridOpacity, tierTintOpacity])
  const original = saved ? savedRasters.data?.original : shown?.raster
  const showingResult = Boolean(current) && showRefined
  const displayed = (showingResult ? refined : tierRaster ?? original) ?? null
  const palette = saved?.source.frame ?? { min, max, sea }
  // The picture on screen belongs to the current selection or to the one kept
  // from before a move; each is registered on its own selection.
  const displayedWindow = showingResult || saved || tierRaster ? window : shownWindow
  const picture = useElevationPreview(displayed, palette.min, palette.max, palette.sea, true, displayedWindow)
  const base = picture ? { url: picture.url, window: picture.tag ?? window } : null
  const contextRaster = height.context ?? (before?.input.kind === 'global' ? before.context : null)
  const contextFrame = height.context || before?.input.kind !== 'global' ? contextWindow : before.input.context ?? null
  const surround = useElevationPreview(palette.sea === sea ? contextRaster : null, palette.min, palette.max, sea, false, contextFrame)
  const currentReference = Boolean(saved)
  const context = useMemo(() => contextFrame && surround
    ? { window: surround.tag ?? contextFrame, url: surround.url, currentReference } : null,
    [contextFrame, surround, currentReference])
  const stepKm = Math.PI * radiusKm / Math.max(1, (shown?.sourceHeight ?? 1) - (pixelCentres ? 0 : 1))
  // The native scale is the row spacing of the raster the selection is cut
  // from: an imported source keeps its original resolution, the truth raster
  // counts at its own spacing, as the local region pack records it.
  const nativeEstimateKm = meta.data && shown
    ? importedRasterSpacingKm(meta.data, shown.sourceWidth, shown.sourceHeight, radiusKm)
      ?? (elevationSource.truth ? rasterRowSpacingKm(shown.sourceWidth, shown.sourceHeight, radiusKm) : null)
    : null
  // The selection is cut from the truth raster, which the engine generated, or
  // from an imported heightmap that carries real terrain.
  const refinementElevation: RefinementElevation | undefined = elevationSource.truth ? 'generated'
    : meta.data?.elevation_import ? 'imported' : undefined
  // Same control, colours and vocabulary as the global map's toolbar: the
  // region is cut from the elevation truth (8K) or, without one, the 4K
  // exchange raster.
  const layerSource = useMemo<LayerSourceModel | null>(() => {
    if (!elevation) return null
    const truth = elevationSource.truth
    const sourceWidth = truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? 0
    return {
      kind: 'terrain',
      value: selectedTier,
      pending: selectedTier !== 'truth' && repoRaster.isFetching,
      failed: selectedTier !== 'truth' && repoRaster.isError,
      onChange: (next) => {
        if (next === 'truth' || next === '90m' || next === '30m') {
          setSelectedTier(next)
          setShowRefined(false)
        }
      },
      options: [
        {
          id: 'truth',
          label: t('packs.repo.tier.truth'),
          hint: truth ? t('source.hintTruth')
            : t('source.hintRaster', { width: sourceWidth, height: shown?.sourceHeight ?? 0 }),
        },
        { id: '90m', label: t('packs.repo.tier.90m'), hint: t('packs.repo.tierHint') },
        { id: '30m', label: t('packs.repo.tier.30m'), hint: t('packs.repo.tierHint') },
      ],
    }
  }, [elevation, elevationSource.truth, shown, meta.data, selectedTier, repoRaster.isFetching, repoRaster.isError, t])
  const [hover, setHover] = useState<LonLat | null>(null)
  const [pin, setPin] = useState<LonLat | null>(null)
  const [kmPerPx, setKmPerPx] = useState<number | undefined>(undefined)
  const [viewResetRevision, setViewResetRevision] = useState(0)
  // A moved selection has no result to show condition layers for.
  const showPlainElevation = useRef(conditions.setSelected)
  showPlainElevation.current = conditions.setSelected
  useEffect(() => { showPlainElevation.current('mapElevation') }, [selectionKey])
  // A finished local run replaces the original in the frame once its picture is there,
  // as a browser run does when it reports its result.
  useEffect(() => {
    if (!localPack || !localPicture) return
    setRequestedSource(currentLocalRefinement)
    setShowRefined(true)
    showPlainElevation.current('mapElevation')
  }, [localPack, localPicture])
  const missing = meta.isError || (!elevation && meta.isSuccess && !elevationSource.truth)
  const downloadRefined = (format: ElevationFormat) => {
    if (!result) return
    height.download(`${world}-${planet}-${lat}_${lon}-${result.recipe.method}`, null, format, {
      world, planet, branch, source: result.pack ? 'local_terrain_refinement' : 'browser_terrain_diffusion',
      ...(result.pack && { pack: result.pack }),
      seed: result.recipe.seed,
      ...(climateResult && { climate_result: climateResult }),
      ...(result.conditioning && { conditioning: result.conditioning.climate ? 'climate' : 'elevation_only', td_grid: result.conditioning }),
      ...(result.manifestSha256 && { model_manifest_sha256: result.manifestSha256 }),
      processing_mode: result.recipe.method, ...(result.recommendation && { processing_recommendation: result.recommendation }),
      ...(result.nativeSpacingKm != null && { source_native_spacing_km: result.nativeSpacingKm }),
      decoder_residual_gain: result.recipe.residualGain,
      ...(result.recipe.method === 'blend' && { preserve_wavelength_km: result.recipe.preserveKm }),
      projection: window.projection, center_lat: lat, center_lon: lon, radius_km: radiusKm,
      extent_km: { x: spanKm, y: spanKm }, sea_level_m: palette.sea, pixel_size_m: spanKm * 1000 / result.raster.width,
    }, result.raster)
  }

  return (
      <RegionMapWorkspace backTo={globalReturn} backLabel={t('regionWindow.back')}
        subtitle={t('regionWindow.summary', { lat, lon, spanKm })}
        layerSource={<LayerSourceSelect model={layerSource} />}
        status={<PackStatusBar hover={hover} window={window} kmPerPx={kmPerPx} onResetView={() => setViewResetRevision(revision => revision + 1)}
          legend={<RegionElevationLegend min={palette.min} max={palette.max} sea={palette.sea} />} />}
        inspector={<ProbePanel point={pin ?? hover} window={window} original={original} refined={refined} showingOriginal={!showingResult}
          fields={conditions.fields} active={conditions.active} source={conditions.conditionSource?.source} />}
        onClearPoint={pin ? () => setPin(null) : undefined}
        layers={<RegionLayerPanel availableBase={conditions.available} value={conditions.active} onSelect={conditions.setSelected}
          conditions={conditions.conditionSource} rasterSize={conditions.raster && `${conditions.raster.width} × ${conditions.raster.height}`}
          notice={result && !result.pack ? result.conditioning ? result.conditioning.climate ? undefined : 'elevationOnly' : 'missingGrid' : undefined}
          notes={{
            elevationTier: t(elevationSource.truth ? 'source.truth' : 'source.raster', {
              tier: rasterTier(elevationSource.truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? 0) }),
            meshCells: meta.data?.voronoi_num_cells,
            gridSize: conditions.raster?.width ?? (spanKm ? terrainConditionSide(spanKm) : null),
            // Before a result exists the inputs cannot be previewed, but they
            // exist in the world and refinement will read them.
            pending: result ? undefined : regionFieldLayers.filter(id => !conditions.available.has(id)),
          }}
          compare={refined ? { original: !showingResult, onChange: original => setShowRefined(!original) } : undefined}
          graticule={{ opacity: graticule, onChange: setGraticule }}
          tileGrid={{ opacity: tileGridOpacity, onChange: setTileGridOpacity }}
          tierCoverage={{ opacity: tierTintOpacity, onChange: setTierTintOpacity }} />}
        regionTools={<>
          <RefinementRepoPanel world={world} planet={planet} branch={branch} lat={lat} lon={lon}
            tier={selectedTier} onTierChange={(next) => { setSelectedTier(next); setShowRefined(false) }} />
          <TerrainCompute browser={{ raster: preview?.raster ?? null, spanKm, seaLevel: sea,
            nativeEstimateKm, elevation: refinementElevation, worldSource: { world, planet, branch, window, browserWorld: meta.data?.browser_heightmap, climateResult },
            sourceRowSpacingKm: shown && shown.sourceHeight > 1 ? stepKm : null, onResult: (result) => {
              setBrowserResult({ key: selectionKey, result })
              setRequestedSource(currentBrowserRefinement)
              setShowRefined(true)
              conditions.setSelected('mapElevation')
            } }} selectionKey={selectionKey} jobs={localJobs} onBrowserRunning={setBrowserRunning}
            local={localSource ? {
              source: localSource, elevation: refinementElevation, globalReturn,
              resultUrl: (pack) => {
                const params = new URLSearchParams(regionParams)
                params.set('pack', pack)
                return `/packs?${params}`
              },
            } : undefined} />
          {result && refined && <div className="space-y-2 rounded border border-space-border p-2">
            <p role="status">{t('packs.compute.resultSize', { width: refined.width, height: refined.height,
              metres: Math.round(spanKm * 1000 / refined.width) })}</p>
            <p>{t('packs.compute.resultMethod', { method: t(`packs.compute.method.${result.recipe.method}`) })}</p>
            <RegionElevationDownload fixedSize defaultSize={null} sourceStepKm={spanKm / refined.width} extentKm={spanKm}
              downloadLabel={t('packs.compute.download')} exporting={height.exporting} failed={height.failed}
              onDownload={(_, format) => downloadRefined(format)} />
            {current === currentBrowserRefinement && temporary && preview && <SaveProjectResult result={temporary} target={{ worldId: world, planet, branch,
              browserWorld: meta.data?.browser_heightmap,
              climateResult,
              sourceName: `${world} · ${planet} · ${lat}°, ${lon}° · ${spanKm} km`, raster: preview.raster,
              frame: { window, min, max, sea, sourceStepKm: stepKm } }} />}
          </div>}
        </>}>
        {shown || saved ? <><PackMap window={window} base={conditions.layer ? conditions.preview : savedRasters.isError ? null : base}
          loading={conditions.layer ? !conditions.preview : !savedRasters.isError && (!displayed || !base)} context={context}
          rivers={null} graticuleOpacity={graticule} tileCoverage={tileCoverage} pin={pin} onHover={setHover} onLockPoint={setPin}
          onZoomOutPastMin={regionToGlobal ? () => navigate(globalReturn) : undefined}
          onSelectionChange={onSelectionChange} selectionLocked={refining}
          onScaleChange={setKmPerPx} viewResetRevision={viewResetRevision} />
          {savedRasters.isError && <p role="alert" className="absolute left-3 top-3 z-[500] rounded border border-space-border bg-space-bg px-2 py-1 text-xs text-red-300">
            {t('packs.results.unreadable')}
          </p>}</> : (
          <div className="absolute inset-0 grid place-content-center gap-2 p-4 text-center text-sm text-gray-400">
            <p role={missing || height.failed ? 'alert' : 'status'}>{t(missing ? 'packs.export.missing' : height.failed ? 'packs.export.previewFailed' : 'status.loading')}</p>
            {height.failed && <button type="button" className="min-h-11 text-neon-cyan hover:underline" onClick={height.retry}>{t('packs.export.retry')}</button>}
          </div>
        )}
      </RegionMapWorkspace>
  )
}
