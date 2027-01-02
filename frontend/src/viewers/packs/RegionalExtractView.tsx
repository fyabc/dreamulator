import { simulationCells } from '../../api/resultContract'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useWorkflowTutorial } from '../../tutorial/tutorialProgress'
import { useCrossScaleZoomStore } from '../../stores/crossScaleZoomSettings'
import { spanToHeightKm } from '../map/crossScaleZoom'
import { useDeveloperMode } from '../../stores/devModeStore'
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { MapResultMetadata } from '../../api/resultContract'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import RegionElevationDownload from '../../components/map/RegionElevationDownload'
import { projectButton } from '../../components/projects/SaveProjectResult'
import { openProjectRaster } from '../../projects/elevationProject'
import { getProject, persistBrowserRegionResult, projectKey, projectRegionPath } from '../../projects/projectStore'
import { importedRasterSpacingKm, rasterRowSpacingKm, rasterTier } from '../map/elevationSource'
import TerrainCompute, { type BrowserTerrainResult, type RefinementElevation } from './TerrainCompute'
import RefinementRepoPanel from './RefinementRepoPanel'
import { encodeRegionWindow, REGION_WINDOW_PARAM, regionPackWindow, type RegionWindow } from '../map/regionWindow'
import { overlayPictureInWindow, snapshotTerrainConditions } from './terrainConditions'
import { browser30mPublished, coarseKmForTier } from './terrainModelSource'
import type { RepositoryTile } from '../../td-core/tdWindow'
import type { LonLat } from '../map/utils/mapCoords'
import RegionLoading from './RegionLoading'
import PackMap from './PackMap'
import RegionDesk from './RegionDesk'
import JointRefinement from './JointRefinement'
import { contains, useRegionDesk } from './useRegionDesk'
import ProbePanel from './ProbePanel'

import RegionExportButton from './RegionExportButton'
import RegionLayerPanel, { RegionFieldLegend } from './RegionLayerPanel'
import RegionElevationLegend, { RegionReliefLegend } from './RegionElevationLegend'
import { browserRegionResults, browserResultTier, currentBrowserRefinement, matchingBrowserRegionResults } from './browserRegionResults'
import { browserTileCorners } from './browserRefinementTiles'
import { nativeCoverage } from './nativeRefinementWindow'
import { lonLatToKm, regionContextWindow } from './packCoords'
import { elevationBlobKey, useRegionElevation, type ElevationInput } from './useRegionElevation'
import { useLocalRegionJob } from './useLocalRegionJob'
import { browserTileQueryKey, useRefinementWindow } from './useRefinementWindow'
import { useRegionElevationSource } from './useRegionElevationSource'

import LayerSourceSelect from '../../components/map/LayerSourceSelect'
import type { LayerSourceModel } from '../../hooks/useLayerSource'
import { useElevationPreview } from './useElevationPreview'
import { useBrowserRegionConditions } from './useBrowserRegionConditions'
import { terrainConditionSide } from './terrainConditions'
import { regionFieldLayers, type RegionPackBaseLayer } from './regionPackLayers'
import { readElevationNpy, type ElevationFormat } from './elevationRaster'
import type { TerrainRecipe } from './terrainRecommendation'
import type { RegionRefinementPlan } from './types'
import { useSettlements } from '../map/useSettlements'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'

interface Props {
  meta: UseQueryResult<MapResultMetadata>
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
const tierColors = { '90m': '#38bdf8', '30m': '#f59e0b' }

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

// Keep the source and its worker mounted across the one-time URL replacement.
// The first preview then samples the same decoded raster that found the land.
export default function RegionalExtractView(props: Omit<Props, 'selection'> & { selection: RegionWindow | null }) {
  const { world, planet, branch, meta, radiusKm, selection, regionParams } = props
  const { state } = useLocation()
  const { t } = useTranslation('map')
  const elevationSource = useRegionElevationSource(meta.data, world, planet, branch,
    isStaticMode() ? regionParams.get('climateResult') || undefined : undefined)
  const elevation = elevationSource.source
  const settlements = useSettlements(world, branch, meta.data?.static_layers?.settlements !== false)
  const doc = settlements.data?.planet.id === planet ? settlements.data : null
  const mask = doc?.sitingWater
  const water = !selection && mask && !mask.stale && !doc?.water_update_available &&
    (mask.revision ?? null) === (meta.data?.water_overview ?? null) ? mask : undefined
  const locating = !selection
  const waiting = locating && settlements.isEnabled && settlements.isPending
  const lat = selection?.lat ?? 0, lon = selection?.lon ?? 0
  const spanKm = selection?.spanKm ?? Math.min(120, radiusKm)
  const spanKmY = selection?.spanKmY
  const window = useMemo(() => regionPackWindow({ lat, lon, spanKm, spanKmY }, radiusKm),
    [lat, lon, spanKm, spanKmY, radiusKm])
  const decoded = useMemo<ElevationInput | null>(() => elevation && !waiting
    ? { kind: 'global', ...elevation, window, cacheKey: elevationBlobKey(elevation.blob),
      locate: locating ? { sea: elevation.sea, water } : undefined } : null,
    [elevation, waiting, window, locating, water])
  const height = useRegionElevation(decoded)
  if (selection) {
    return <RegionView {...props} selection={selection} window={window} height={height} elevationSource={elevationSource}
      settlementDoc={doc} noLand={state?.noLandWindow === encodeRegionWindow(selection)} />
  }
  if (meta.isError || (!elevation && !elevationSource.pending) || height.failed) {
    return <div className="p-4 text-sm text-gray-300">
      <p role="alert">{t('packs.export.previewFailed')}</p>
      <button className="atlas-tool-button" onClick={() => {
        if (meta.isError) void meta.refetch()
        else if (!elevation) void elevationSource.retry()
        else height.retry()
      }}>{t('packs.export.retry')}</button>
    </div>
  }
  if (height.ready?.kind !== 'landing') return <RegionLoading phase={elevation ? 'locating' : 'elevation'} />
  const point = height.ready.point
  const next = new URLSearchParams(regionParams)
  const encoded = encodeRegionWindow({ lat: point?.lat ?? 0, lon: point?.lon ?? 0, spanKm })
  next.set('planet', planet)
  next.set('radius', String(radiusKm))
  next.set(REGION_WINDOW_PARAM, encoded)
  return <Navigate to={{ search: next.toString() }} replace
    state={{ ...state, noLandWindow: point ? undefined : encoded }} />
}

interface ViewProps extends Props {
  window: ReturnType<typeof regionPackWindow>
  height: ReturnType<typeof useRegionElevation>
  elevationSource: ReturnType<typeof useRegionElevationSource>
  settlementDoc: ReturnType<typeof useSettlements>['data']
  noLand: boolean
}

function RegionView({ world, planet, branch, meta, radiusKm, selection, globalReturn, regionParams, onSelectionChange,
  window, height, elevationSource, settlementDoc, noLand }: ViewProps) {
  const { t } = useTranslation('map')
  const navigate = useNavigate()
  const regionToGlobal = useCrossScaleZoomStore((s) => s.regionToGlobal)
  const regionToExplore = useCrossScaleZoomStore((s) => s.regionToExplore)
  const staticMode = isStaticMode()
  const [showSettlements, setShowSettlements] = useState(true)
  const settlementMinTier = useMapDisplaySettings((state) => state.settlementMinTier)
  const settlementFunctions = useMapDisplaySettings((state) => state.settlementFunctions)
  const settlementLabels = useMapDisplaySettings((state) => state.settlementLabels)
  const availableSettlements = Boolean(settlementDoc?.settlements.length)
  const { lat, lon, spanKm, spanKmY } = selection
  const spanY = spanKmY ?? spanKm
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedTier = searchParams.get('tier') ?? 'truth'
  const conditioningCoarseKm = selectedTier === '30m' || selectedTier === 'cond-30m' ? 7.86 : 23
  const contextWindow = useMemo(() => regionContextWindow(window), [window])
  const { enabled: developerMode } = useDeveloperMode()
  const nativeTerrain = developerMode && !searchParams.get('climateResult') ? meta.data?.native_refinement : undefined
  const { source: elevation } = elevationSource
  const min = elevation?.min ?? 0
  const max = elevation?.max ?? 0
  const sea = elevation?.sea ?? meta.data?.sea_level_m ?? 0
  const pixelCentres = Boolean(elevation?.pixelCentres)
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
    : { kind: 'world' as const, world, planet, branch, lat, lon, span_km: spanKm,
      ...(spanY !== spanKm ? { span_km_y: spanY } : {}) },
  [staticMode, world, planet, branch, lat, lon, spanKm, spanY])
  // The local backend's job is kept here: the frame waits for it and shows its result.
  const localJobs = useLocalRegionJob(localSource)
  const jointJobs = useLocalRegionJob(localSource, 'joint:')
  const localJob = localJobs.job.data
  const [browserRunning, setBrowserRunning] = useState(false)
  // A run computes on the selection it was started for, so the frame is locked until it ends.
  const refining = jointJobs.start.isPending || jointJobs.ongoing || localJobs.start.isPending || localJobs.ongoing || browserRunning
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
  const project = useQuery({ queryKey: projectKey(world), queryFn: () => getProject(world), retry: false })
  const climateResult = staticMode && regionParams.get('climateResult') || undefined
  const browserTiles = useMemo(() => browserRegionResults(project.data, { planet, branch, climateResult }),
    [project.data, planet, branch, climateResult])
  const savedResults = useMemo(() => matchingBrowserRegionResults(project.data, { planet, branch, climateResult }, window),
    [project.data, planet, branch, climateResult, window])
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
  // The TD input layers show whatever inputs exist: before any conditioning is
  // prepared they read the world's own coarse grid (truth elevation + CVT climate).
  // Display grid spans the whole context window so condition layers cover the
  // surroundings; the refinement job keeps its own selection-aligned grid.
  const conditionQueryWindow = contextWindow ?? window
  const inputConditionSelection = useMemo(() => ({
    world, planet, branch, window: conditionQueryWindow, browserWorld: meta.data?.browser_heightmap, climateResult,
  }), [world, planet, branch, conditionQueryWindow, meta.data?.browser_heightmap, climateResult])
  const inputConditions = useQuery({
    queryKey: ['world-terrain-conditions', inputConditionSelection, conditioningCoarseKm],
    // Let the base raster decode first. The condition worker also decodes
    // the full PNG and can otherwise compete with the first map paint.
    enabled: !result?.conditioning && !!meta.data && Boolean(preview || saved || height.failed),
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      const { loadWorldTerrainConditions } = await import('./loadWorldTerrainConditions')
      const truthBlob = elevationSource.truth ? elevation?.blob : undefined
      return loadWorldTerrainConditions({ ...inputConditionSelection, truthBlob }, new AbortController().signal,
        conditioningCoarseKm, undefined, conditioningCoarseKm)
    },
  })
  const inputSnapshot = useMemo(() => {
    if (result?.conditioning) return result.conditioning
    if (!inputConditions.data) return undefined
    const picture = preview?.raster ?? shown?.raster
    const grid = picture
      ? overlayPictureInWindow(inputConditions.data, picture, conditionQueryWindow, window)
      : inputConditions.data
    return snapshotTerrainConditions(grid)
  }, [result?.conditioning, inputConditions.data, preview?.raster, shown?.raster, conditionQueryWindow, window])
  const palette = saved?.source.frame ?? { min, max, sea }
  const conditions = useBrowserRegionConditions(inputSnapshot, palette)
  const conditionWindow = result?.conditioning ? window : conditionQueryWindow
  const refined = result?.raster
  // Tier and layer live in the address so a view can be copied and reopened.
  const syncParams = useCallback((patch: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams)
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key)
      else next.set(key, value)
    }
    // A no-op replacement would discard the landing notice and return state.
    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])
  const [repoTab, setRepoTab] = useState<'tiles' | 'conditioning'>('tiles')

  const { raster: repoRaster, preferBrowser, inventory, native } = useRefinementWindow(
    { world, planet, branch, climateResult }, window, selectedTier, browserTiles, preview?.raster, nativeTerrain?.revision)
  const fixedTiles = useMemo(() => (inventory.data ?? []).filter(tile => tile.radiusKm === window.radiusKm),
    [inventory.data, window.radiusKm])
  const condTier = selectedTier.startsWith('cond-') ? selectedTier.slice(5) : null
  const condRaster = useQuery({
    queryKey: ['refinementConditioningWindow', world, planet, branch, lat, lon, spanKm, spanY, condTier, staticMode, climateResult],
    enabled: condTier !== null && (staticMode ? condTier === '90m' : condTier === '90m' || condTier === '30m'),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const blob = await api.getRefinementConditioningWindow(
        world, planet, lat, lon, spanKm, staticMode ? 'browser' : condTier!, 512, branch, spanY, undefined, climateResult,
      )
      return blob ? readElevationNpy(await blob.arrayBuffer()) : null
    },
  })
  const conditionElevation = condTier && (!conditions.layer || conditions.layer === 'terrain')
    ? condRaster.data : null
  const fieldLayer = conditionElevation ? undefined : conditions.layer
  const activeLayer = condTier && !fieldLayer ? 'terrain' : conditions.active
  const availableLayers = condTier ? new Set<RegionPackBaseLayer>([...conditions.available, 'terrain']) : conditions.available
  const inspectorFields = conditionElevation ? {
    ...conditions.fields,
    terrain: { source: 'grid' as const, raster: conditionElevation, loading: false, failed: false },
  } : conditions.fields
  // The inspector reads the exact authority even where the picture blends levels.
  const repoRefined = !conditions.layer && (selectedTier === '90m' || selectedTier === '30m')
    ? repoRaster.data : undefined
  const tierRaster = condTier !== null
    ? condRaster.data ?? null
    : selectedTier !== 'truth' ? repoRaster.data?.displayRaster ?? repoRaster.data ?? null : null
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
  // In the static site the repository lives in this browser's project storage.
  const repoStatusBrowser = useQuery({
    queryKey: ['refinementRepoStatus', world, planet, branch, 'browser', lat, lon, spanKm, spanY, climateResult],
    enabled: staticMode,
    retry: false,
    queryFn: () => api.getRefinementRepoStatus(world, planet, 'browser', 'default', branch,
      { centerLat: lat, centerLon: lon, extentKmX: spanKm, extentKmY: spanY }, climateResult),
  })
  const serverTiles = useMemo(() => {
    const tiles = (status: typeof repoStatus90.data) => status?.charts.flatMap(chart =>
      chart.tile_boxes.map(tile => ({ chartId: chart.chart_id, row: tile.tile_row, col: tile.tile_col })))
    return { '90m': tiles(repoStatus90.data), '30m': tiles(repoStatus30.data) }
  }, [repoStatus90.data, repoStatus30.data])
  const tileCoverage = useMemo(() => {
    const tier = selectedTier === '30m' || selectedTier === 'cond-30m' ? '30m' : '90m'
    const rendered: RepositoryTile[] = fixedTiles.filter(tile => tile.tier === tier)
    for (const tile of serverTiles[tier] ?? []) rendered.push(tile)
    const grid = { rendered, color: tierColors[tier], coarseKm: coarseKmForTier(tier) }
    const boxes: Array<{ corners: LonLat[]; color: string }> = []
    const addBox = ({ lat_min, lat_max, lon_min, lon_max }: { lat_min: number; lat_max: number; lon_min: number; lon_max: number },
      color: string) => boxes.push({ color, corners: [
      { lat: lat_min, lon: lon_min }, { lat: lat_min, lon: lon_max },
      { lat: lat_max, lon: lon_max }, { lat: lat_max, lon: lon_min },
    ] })
    if (repoTab === 'conditioning') {
      const status = staticMode ? repoStatusBrowser.data : repoStatus90.data
      for (const entry of status?.conditioning ?? []) {
        const color = entry.tier_id === '30m' ? '#fbbf24' : '#34d399'
        for (const chart of entry.charts ?? []) {
          for (const box of chart.tile_boxes) {
            addBox(box, color)
          }
        }
      }
      return { boxes, grid, gridOpacity: tileGridOpacity, tintOpacity: tierTintOpacity }
    }
    for (const [data, tier] of [
      [repoStatus90.data, '90m'],
      [repoStatus30.data, '30m'],
    ] as const) {
      if (native.data) {
        for (const box of nativeCoverage(native.data.manifest, tier)) addBox(box, tierColors[tier])
      }
      for (const chart of data?.charts ?? []) {
        for (const box of chart.tile_boxes) {
          addBox(box, tierColors[tier])
        }
      }
    }
    for (const tile of fixedTiles) {
      boxes.push({ color: tierColors[tile.tier], corners: browserTileCorners(tile) })
    }
    return { boxes, grid, gridOpacity: tileGridOpacity, tintOpacity: tierTintOpacity }
  }, [repoTab, selectedTier, staticMode, repoStatus90.data, repoStatus30.data, repoStatusBrowser.data, serverTiles, fixedTiles, native.data, tileGridOpacity, tierTintOpacity])
  const original = savedRasters.data?.original ?? shown?.raster
  const showingResult = Boolean(current) && showRefined &&
    (!!result?.pack || (!!result && selectedTier === browserResultTier(result)))
  const waitingForPublishedTier = nativeTerrain && (selectedTier === '90m' || selectedTier === '30m') &&
    !native.isError && !repoRaster.isError && (native.isPending || repoRaster.isPending)
  // The preview keeps its previous picture and geographic registration while
  // the requested layer arrives. The regular raster is the settled fallback.
  const displayed = (showingResult ? refined : waitingForPublishedTier ? null : tierRaster ?? original) ?? null
  // The picture on screen belongs to the current selection or to the one kept
  // from before a move; each is registered on its own selection.
  const displayedWindow = fieldLayer ? conditionWindow
    : showingResult || savedRasters.data || tierRaster ? window : shownWindow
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
  const truthWidth = elevationSource.truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? meta.data?.width ?? 0
  // Equatorial ground spacing of the truth raster at this planet's radius.
  const truthResLabel = (() => {
    const km = truthWidth > 0 && radiusKm > 0 ? (2 * Math.PI * radiusKm) / truthWidth : 5
    if (km < 1) return `${Math.round(km * 1000)}m`
    return km >= 10 || Math.abs(km - Math.round(km)) < 0.15 ? `${Math.round(km)}km` : `${km.toFixed(1)}km`
  })()
  const stale90 = repoStatus90.data?.stale_tiles ?? 0
  const stale30 = repoStatus30.data?.stale_tiles ?? 0
  const tiles90 = Math.max(0, (repoStatus90.data?.total_tiles ?? 0) - stale90) +
    fixedTiles.filter(tile => tile.tier === '90m').length + (nativeTerrain?.tiles['90m'] ?? 0)
  const tiles30 = Math.max(0, (repoStatus30.data?.total_tiles ?? 0) - stale30) +
    fixedTiles.filter(tile => tile.tier === '30m').length + (nativeTerrain?.tiles['30m'] ?? 0)
  const selectTier = useCallback((next: string) => {
    setShowRefined(false)
    if (preferBrowser) {
      const exact = [...savedResults].reverse().find(({ layer }) => browserResultTier(layer.settings) === next)
      setRequestedSource(exact?.layer.id ?? '')
    } else if (next === 'truth') setRequestedSource('')
    if (!next.startsWith('cond-')) conditions.setSelected('mapElevation')
    syncParams({ water:'off', tier: next === 'truth' ? null : next, ...(next.startsWith('cond-') ? {} : { layer: null }) })
  }, [conditions.setSelected, savedResults, preferBrowser, syncParams])
  const layerSource = useMemo<LayerSourceModel | null>(() => {
    if (!elevation) return null
    const truth = elevationSource.truth
    const sourceWidth = truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? meta.data?.width ?? 0
    // One vocabulary in both modes: truth, then each tier's conditioning input
    // followed by the tier's refinement products. In the static site the 90 m
    // products are the browser-saved results.
    const condEntry = (tier: '90m' | '30m') => staticMode
      ? (tier === '90m' ? repoStatusBrowser.data?.conditioning?.[0] : undefined)
      : repoStatus90.data?.conditioning?.find((item) => item.tier_id === tier)
        ?? repoStatus30.data?.conditioning?.find((item) => item.tier_id === tier)
    const tierOption = (tier: '90m' | '30m') => {
      const tiles = (tier === '90m' ? tiles90 : tiles30) +
        (temporary && browserResultTier(temporary) === tier ? 1 : 0) +
        (browserTiles.some(({ layer }) => browserResultTier(layer.settings) === tier) ? 1 : 0)
      const stale = staticMode ? 0 : tier === '90m' ? stale90 : stale30
      return {
        id: tier,
        label: t(`packs.repo.tier.${tier}`),
        // While a TD input layer is displayed only conditioning tiers apply.
        disabled: tiles === 0 || Boolean(fieldLayer),
        hint: fieldLayer ? t('packs.repo.tierCondOnlyHint')
          : tiles === 0 ? stale > 0
            ? t('packs.repo.tierStaleHint', { tier, count: stale })
            : t('packs.repo.tierEmptyHint')
          : stale > 0 ? t('packs.repo.tierHintWithStale', { tier, count: stale })
            : t('packs.repo.tierHint'),
      }
    }
    const condOption = (tier: '90m' | '30m') => {
      const entry = condEntry(tier)
      const prepared = Boolean(entry?.prepared && !entry.stale)
      const unavailable = staticMode && tier === '30m' && !browser30mPublished
      return {
        id: `cond-${tier}`,
        label: t(`packs.repo.tier.cond${tier}`),
        disabled: unavailable || !prepared,
        hint: unavailable ? t('packs.refinement.browser30mUnavailable')
          : prepared ? t('packs.repo.tierCondHint', { tier, coarse: tier === '90m' ? '23 km' : '7.9 km' })
            : t('packs.repo.tierCondMissingHint', { tier }),
      }
    }
    return {
      kind: 'terrain',
      value: selectedTier,
      pending: selectedTier !== 'truth' && (condTier ? condRaster.isFetching : native.isFetching || repoRaster.isFetching),
      failed: selectedTier !== 'truth' && (condTier ? condRaster.isError : native.isError || repoRaster.isError),
      onChange: selectTier,
      options: [
        {
          id: 'truth',
          label: truth ? t('packs.repo.tier.truth', { res: truthResLabel }) : t('source.raster', { tier: truthResLabel }),
          disabled: Boolean(fieldLayer),
          hint: fieldLayer ? t('packs.repo.tierCondOnlyHint')
            : truth ? t('source.hintTruth')
              : t('source.hintRaster', { width: sourceWidth, height: shown?.sourceHeight ?? meta.data?.height ?? 0 }),
        },
        condOption('90m'),
        tierOption('90m'),
        condOption('30m'),
        tierOption('30m'),
      ],
    }
  }, [elevation, elevationSource.truth, shown, meta.data, selectedTier, native.isFetching, native.isError, repoRaster.isFetching, repoRaster.isError,
    condTier, condRaster.isFetching, condRaster.isError, repoStatus90.data, repoStatus30.data, repoStatusBrowser.data,
    truthResLabel, staticMode, tiles90, tiles30, stale90, stale30, browserTiles, temporary, fieldLayer, selectTier, t])
  // A copied address may name a tier this world cannot show (no tiles, or no
  // prepared conditioning); fall back to the truth instead of a dead active tab.
  const tierStatusReady = layerSource !== null && project.isFetched && inventory.isFetched && (staticMode
    ? repoStatusBrowser.isSuccess : repoStatus90.isSuccess && repoStatus30.isSuccess)
  useEffect(() => {
    if (!tierStatusReady || selectedTier === 'truth') return
    // A copied address must not leave a TD input displayed on a non-cond tier.
    if (!selectedTier.startsWith('cond-') && conditions.layer) {
      conditions.setSelected('mapElevation')
      syncParams({ layer: null })
      return
    }
    const option = layerSource?.options.find(item => item.id === selectedTier)
    if (!option || option.disabled) syncParams({ tier: null })
  }, [tierStatusReady, selectedTier, layerSource, conditions.layer, conditions.setSelected, syncParams])
  const [hover, setHover] = useState<LonLat | null>(null)
  const [pin, setPin] = useState<LonLat | null>(null)
  const [kmPerPx, setKmPerPx] = useState<number | undefined>(undefined)
  const desk=useRegionDesk({world,planet,branch,selection,frame:window,kmPerPx,sampleReady:!!preview,change:patch=>{
    setShowRefined(false); setRequestedSource(''); setPin(null); conditions.setSelected('mapElevation'); syncParams(patch)
  }, request:searchParams.get('water'), enabled:(!staticMode||!!meta.data?.region_sheets)&&!climateResult&&
    !searchParams.get('climateResult')&&!showingResult&&!saved&&!fieldLayer&&selectedTier==='truth'})
  const linkedExport = searchParams.get('export')
  const showPanel = desk.show
  useEffect(() => {
    if (linkedExport === 'region' || linkedExport === 'minecraft') showPanel('export')
  }, [linkedExport, showPanel])
  const cut=desk.cut
  const globalStyle=useMemo(()=>({shade:desk.shade,contours:false,cellM:window.extentKmX*1000/(displayed?.width||1)}),[desk.shade,window,displayed])
  const picture=useElevationPreview(!cut?displayed:null,palette.min,palette.max,palette.sea,false,displayedWindow,
    conditionElevation ? undefined : globalStyle)
  const deskBase=cut ? desk.picture : picture ? {url:picture.url,window:picture.tag,pixelated:Boolean(conditionElevation)} : null
  const update=(next:RegionWindow)=>{
    if(refining)return
    setPin(null)
    desk.mark(undefined)
    if(desk.current&&!searchParams.has('water')){
      const params=new URLSearchParams(searchParams)
      params.set('water',desk.current.digest)
      params.set('window',encodeRegionWindow(next))
      setSearchParams(params)
    }else onSelectionChange?.(next)
  }
  // A moved selection has no result to show condition layers for.
  const showPlainElevation = useRef(conditions.setSelected)
  showPlainElevation.current = conditions.setSelected
  // setSearchParams changes identity with the location, so effects that must run
  // only on a selection move read the writer through a ref instead of a dep.
  const syncParamsRef = useRef(syncParams)
  syncParamsRef.current = syncParams
  useEffect(() => {
    showPlainElevation.current('mapElevation')
    syncParamsRef.current({ layer: null })
  }, [selectionKey])
  // Restore the layer named by a copied address once, after the first paint.
  const initialLayer = useRef(searchParams.get('layer'))
  const initialTier = useRef(selectedTier)
  useEffect(() => {
    const wanted = initialLayer.current
    if (!wanted || wanted === 'mapElevation') return
    showPlainElevation.current(wanted as RegionPackBaseLayer)
    const tier = initialTier.current.startsWith('cond-') ? initialTier.current : 'cond-90m'
    syncParamsRef.current({ water:'off', layer: wanted, tier })
  }, [])
  // A finished local run replaces the original in the frame once its picture is there,
  // as a browser run does when it reports its result.
  useEffect(() => {
    if (!localPack || !localPicture) return
    setRequestedSource(currentLocalRefinement)
    setShowRefined(true)
    showPlainElevation.current('mapElevation')
  }, [localPack, localPicture])
  const missing = meta.isError ||
    (!elevation && meta.isSuccess && !elevationSource.truth && !elevationSource.pending)
  const downloadRefined = (format: ElevationFormat) => {
    if (!result) return
    height.download(`${world}-${planet}-${lat}_${lon}-${result.recipe.method}`, null, format, {
      world, planet, branch, source: result.pack ? 'local_terrain_refinement' : 'browser_terrain_diffusion',
      ...(result.pack && { pack: result.pack }),
      seed: result.recipe.seed,
      ...(climateResult && { climate_result: climateResult }),
      ...(result.conditioning && { conditioning: result.conditioning.climate ? 'climate' : 'elevation_only', td_grid: result.conditioning }),
      ...(result.manifestSha256 && { model_manifest_sha256: result.manifestSha256 }),
      ...(result.latentBatchSize && { latent_batch_size: result.latentBatchSize }),
      processing_mode: result.recipe.method, ...(result.recommendation && { processing_recommendation: result.recommendation }),
      ...(result.nativeSpacingKm != null && { source_native_spacing_km: result.nativeSpacingKm }),
      decoder_residual_gain: result.recipe.residualGain,
      ...(result.recipe.method === 'blend' && { preserve_wavelength_km: result.recipe.preserveKm }),
      projection: window.projection, center_lat: lat, center_lon: lon, radius_km: radiusKm,
      extent_km: { x: spanKm, y: spanY }, sea_level_m: palette.sea, pixel_size_m: spanKm * 1000 / result.raster.width,
    }, result.raster)
  }

  const queryClient = useQueryClient()
  const previousBrowserRunning = useRef(false)
  useEffect(() => {
    if (previousBrowserRunning.current && !browserRunning) {
      void queryClient.invalidateQueries({ queryKey: browserTileQueryKey({ world, planet, branch, climateResult }) })
    }
    previousBrowserRunning.current = browserRunning
  }, [browserRunning, queryClient, world, planet, branch, climateResult])
  const [repoOpen, setRepoOpen] = useState(false)
  const guidedStep = useWorkflowTutorial(({ progress: p }) => p?.tour === 'refinement' && !p.muted &&
    !branch && p.world === world && p.planet === planet ? p.step : undefined)
  useEffect(() => {
    if (guidedStep !== 'refine' && guidedStep !== 'repo' && guidedStep !== 'open') return
    setRepoOpen(false)
    showPanel(guidedStep === 'refine' ? 'refine' : guidedStep === 'repo' ? 'more' : '')
  }, [guidedStep, showPanel])
  const [autoSavedId, setAutoSavedId] = useState<string | null>(null)
  const [saveWarning, setSaveWarning] = useState<string | null>(null)
  // The static site prepares its conditioning in the browser and keeps it in the
  // project storage, so a later run reuses it without reloading the world inputs.
  const prepareBrowserConditioning = async () => {
    const [{ loadWorldTerrainConditions }, { saveRefinementConditioning, refinementConditioningKey }, { snapshotTerrainConditions }] =
      await Promise.all([import('./loadWorldTerrainConditions'), import('../../projects/projectStore'), import('./terrainConditions')])
    const grid = await loadWorldTerrainConditions(
      { world, planet, branch, window, browserWorld: meta.data?.browser_heightmap, climateResult },
      new AbortController().signal,
    )
    if (!grid) throw new Error('Conditioning inputs are unavailable for this selection')
    await saveRefinementConditioning(world, {
      key: refinementConditioningKey(planet, branch, window, climateResult),
      snapshot: snapshotTerrainConditions(grid),
      updatedAt: Date.now(),
      fingerprint: {
        radiusKm,
        truthWidth: meta.data?.truth?.width ?? null,
        version: grid.version,
      },
    }, meta.data?.browser_heightmap)
  }
  const invalidateRepo = () => {
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoStatus', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoWindow', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementConditioningWindow', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['browser-projects'] })
  }
  const prepareMutation = useMutation({
    mutationFn: async () => {
      if (staticMode) await prepareBrowserConditioning()
      else await api.prepareRefinementConditioning(world, planet, branch)
    },
    onSuccess: invalidateRepo,
  })
  // A finished repository job switches the map to the tier it just wrote — once per
  // job. syncParams changes identity whenever the URL changes (react-router's
  // setSearchParams closes over searchParams), so without this guard the effect would
  // re-run on every tier switch and force the view back to the written tier.
  const writtenTier = localJob?.state === 'succeeded' ? localJob.result_tier : null
  const finishedRepoJob = localJob?.plan.tier && !localJobs.ongoing ? localJob.id : null
  const refreshedRepoJob = useRef<string | null>(null)
  useEffect(() => {
    if (!finishedRepoJob || finishedRepoJob === refreshedRepoJob.current) return
    refreshedRepoJob.current = finishedRepoJob
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoStatus', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoWindow', world, planet, branch] })
    if (writtenTier !== '90m' && writtenTier !== '30m') return
    setShowRefined(false)
    syncParams({ water:'off', tier: writtenTier, layer: null })
  }, [writtenTier, finishedRepoJob, queryClient, world, planet, branch, syncParams])

  const [ground, setGround] = useState<{ point: LonLat; metres: number } | null>(null)
  const outside = pin && !contains(window, pin) ? pin : null
  useEffect(() => {
    if (!outside || !preview) return
    const { x, y } = lonLatToKm(outside, window)
    const port = height.sampleWindow(1, { x: x - .5, y: y + .5, span: 1 })
    port.onmessage = ({ data }) => {
      if (data) setGround({ point: outside, metres: data.values[0] })
      port.close()
    }
    return () => port.close()
  }, [outside, preview, window, height.sampleWindow])

  const exploreParams = new URLSearchParams({ world, planet, radius: String(radiusKm), aim: 'region',
    lat: String((pin??desk.view).lat), lon: String((pin??desk.view).lon), height: spanToHeightKm(desk.view.spanKm).toFixed(3),
    tier: selectedTier === '30m' || (cut && desk.current?.tier === '30m' && contains(window,pin??desk.view)) ? '30m' : '90m' })
  if (cut && desk.current) {
    exploreParams.set('water', desk.current.digest)
    exploreParams.set('region', encodeRegionWindow(selection))
  }
  else if(searchParams.get('water')==='off') exploreParams.set('water','off')
  if (branch) exploreParams.set('branch', branch)
  if (climateResult) exploreParams.set('climateResult', climateResult)
  const explorePath = `/worlds/${encodeURIComponent(world)}/explore/${encodeURIComponent(planet)}?${exploreParams}`

  // Never export a retained picture from a previous selection or a TD conditioning grid.
  const exportRaster = cut?.raster ?? (showingResult ? result?.pack ? localNumeric.data : refined
    : !condTier && selectedTier !== 'truth' ? tierRaster
    : savedRasters.data?.original ?? (preview ? height.sampleWindow : undefined))
  const exportSource = cut ? 'window:'+desk.current!.digest+':'+(desk.current!.water_mode??'strict') : showingResult ? result?.pack ?? current
    : !condTier && selectedTier !== 'truth' ? selectedTier
    : savedRasters.data ? saved!.source.id : elevationSource.truth ? 'truth' : elevation?.retained ? 'retained' : 'exchange'

  return (
      <RegionDesk backTo={globalReturn} desk={desk} selection={selection} radius={radiusKm} explore={explorePath}
        worldScale={truthResLabel} hover={hover} point={pin} update={update} locked={refining} kmPerPx={kmPerPx}
        legend={fieldLayer
          ? <RegionFieldLegend layer={fieldLayer} raster={conditions.raster} palette={palette} />
          : deskBase && (desk.scale || (desk.shade && !conditionElevation)
            ? <RegionReliefLegend scale={desk.scale} sea={palette.sea} max={palette.max} />
            : <RegionElevationLegend {...palette} />)}
        legacy={selectedTier!=='truth'?layerSource?.options.find(o=>o.id===selectedTier)?.label:undefined}
        exporter={desk.unavailable||desk.loading?<p>{t('desk.blocked')}</p>:
          <RegionExportButton frame={window} palette={cut?{...palette,sea:cut.sea}:palette} elevation={exportRaster}
            masks={cut?{pixels:cut.mask,width:cut.raster.width,height:cut.raster.height}:undefined}
            rivers={cut?.rivers}
            minecraft={{
              climate: inputSnapshot?.climate, climateFrame: conditionWindow,
              climateSize: inputSnapshot && [inputSnapshot.size, inputSnapshot.sizeY ?? inputSnapshot.size],
              pending: !inputSnapshot && inputConditions.isFetching,
              widths: cut?.widths, levels: cut?.lakeLevels, revision: cut ? desk.parent : undefined,
              tier: cut ? desk.current?.tier : exportSource ?? undefined,
              spacing: cut?.spacing ?? (exportRaster === height.sampleWindow ? (nativeEstimateKm ?? stepKm) * 1000 : undefined),
            }}
            origin={{ world, planet, branch, elevation_source: exportSource,
              ...(cut && {water_mode:desk.current?.water_mode??'strict'}),
              source: meta.data?.browser_heightmap || saved || temporary ? 'browser' : staticMode ? 'static' : 'api',
              ...(climateResult && { climate_result: climateResult }) }}
            nativeSize={cut?[cut.raster.width,cut.raster.height]:preview && exportRaster === height.sampleWindow ? [preview.sourceWidth, preview.sourceHeight] : undefined}
            settlements={settlementDoc?.planet.id === planet ? settlementDoc.settlements : undefined} />
        }
        layerSource={<LayerSourceSelect model={layerSource} />}
        repositoryControls={
          <div className="flex items-center gap-2 text-xs text-gray-300">
            {(staticMode ? repoStatusBrowser.data : repoStatus90.data)?.conditioning_ready === false && (
              <button
                type="button"
                disabled={prepareMutation.isPending}
                title={staticMode ? t('packs.repo.prepareHintBrowser') : t('packs.repo.prepareHintGlobal')}
                onClick={() => prepareMutation.mutate()}
                className="rounded border border-amber-400/50 bg-amber-500/15 px-2 py-1 text-xs text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
              >
                {prepareMutation.isPending ? t('packs.repo.preparingConditioning')
                  : t(staticMode ? 'packs.repo.prepareWindowConditioning' : 'packs.repo.prepareConditioning')}
              </button>
            )}
            <button
              type="button"
              data-tutorial-anchor="repoOpen"
              aria-expanded={repoOpen}
              onClick={() => {desk.show('');setRepoOpen(open => !open)}}
              title={t('packs.repo.openHint')}
              className={`rounded border px-2 py-1 text-xs transition-colors ${
                repoOpen
                  ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan'
                  : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
              }`}
            >
              {t('packs.repo.title')}
              <span className="ml-1.5 hidden font-mono text-[11px] text-gray-400 md:inline">
                {`90m: ${tiles90} · 30m: ${tiles30}`}
                {stale90 + stale30 > 0 && (
                  <span className="ml-1 text-amber-300" title={t('packs.repo.tileStaleHint')}>
                    {` · ${t('packs.repo.staleTiles', { count: stale90 + stale30 })}`}
                  </span>
                )}
              </span>
            </button>
          </div>
        }
        repoOverlay={repoOpen ? (
          <RefinementRepoPanel world={world} planet={planet} branch={branch} climateResult={climateResult} lat={lat} lon={lon} spanKm={spanKm} spanKmY={spanY}
            tier={selectedTier === '30m' || selectedTier === 'cond-30m' ? '30m' : '90m'}
            browserTiles={fixedTiles}
            nativeManifest={native.data?.manifest}
            onTierChange={selectTier}
            onJump={(jumpLat, jumpLon, jumpSpan) => onSelectionChange?.({ lat: jumpLat, lon: jumpLon, spanKm: jumpSpan })}
            onPrepare={staticMode ? prepareBrowserConditioning : undefined}
            tab={repoTab}
            onTabChange={setRepoTab}
            onClose={() => setRepoOpen(false)} />
        ) : undefined}
        inspector={outside ? <>
          <p>{t('desk.world')} · {truthResLabel}</p>
          <b className="text-2xl text-neon-cyan">{ground?.point === outside ? Math.round(ground.metres).toLocaleString() + ' m' : '—'}</b>
        </> : <ProbePanel point={pin ?? hover} window={fieldLayer ? conditionWindow : window} original={original}
          refined={refined ?? repoRefined ?? undefined} showingOriginal={!showingResult && !repoRefined}
          fields={inspectorFields} active={activeLayer} source="grid" />}
        onClearPoint={()=>setPin(null)}
        layers={<RegionLayerPanel availableBase={availableLayers} value={activeLayer}
          conditionsEnabled={condTier !== null}
          settlements={availableSettlements
            ? { opacity: showSettlements ? 1 : 0, onChange: (opacity) => setShowSettlements(opacity > 0) }
            : undefined}
          onSelect={id => {
            if (id === 'mapElevation' && condTier !== null) {
              selectTier('truth')
              return
            }
            // TD inputs belong to the conditioning tiers; picking one switches there.
            const switchTier = id !== 'mapElevation' && !selectedTier.startsWith('cond-')
            conditions.setSelected(id)
            syncParams({ water:'off', layer: id === 'mapElevation' ? null : id, ...(switchTier ? { tier: 'cond-90m' } : {}) })
          }}
          notice={result && !result.pack ? result.conditioning ? result.conditioning.climate ? undefined : 'elevationOnly' : 'missingGrid' : undefined}
          notes={{
            elevationTier: t(elevationSource.truth ? 'source.truth' : 'source.raster', {
              tier: rasterTier(elevationSource.truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? 0) }),
            meshCells: simulationCells(meta.data),
            gridSize: conditions.raster?.width ?? (spanKm ? terrainConditionSide(spanKm) : null),
            // Before a result exists the inputs cannot be previewed, but they
            // exist in the world and refinement will read them.
            pending: result ? undefined : regionFieldLayers.filter(id => !conditions.available.has(id)),
          }}
          graticule={{ opacity: graticule, onChange: setGraticule }}
          tileGrid={cut ? undefined : { opacity: tileGridOpacity, onChange: setTileGridOpacity }}
          tierCoverage={cut ? undefined : { opacity: tierTintOpacity, onChange: setTierTintOpacity }} />}
        jointTools={<JointRefinement world={world} planet={planet} branch={branch} desk={desk} selection={selection}
          jobs={jointJobs} update={update} locked={refining} staticMode={staticMode} />}
        regionTools={<>
          <TerrainCompute browser={{ resize: (spanKm, spanKmY) => update({ ...selection, spanKm, spanKmY }), raster: preview?.raster ?? null, repository: true, spanKm, spanKmY: spanY, seaLevel: sea,
            nativeEstimateKm, elevation: refinementElevation, worldSource: { world, planet, branch, window, browserWorld: meta.data?.browser_heightmap, climateResult },
            sourceRowSpacingKm: shown && shown.sourceHeight > 1 ? stepKm : null, onResult: (result) => {
              setBrowserResult({ key: selectionKey, result })
              setRequestedSource(currentBrowserRefinement)
              setShowRefined(true)
              conditions.setSelected('mapElevation')
              syncParams({ water:'off', layer: null, tier: browserResultTier(result) })
              if (result.repository) {
                invalidateRepo()
                void queryClient.invalidateQueries({ queryKey: browserTileQueryKey({ world, planet, branch, climateResult }) })
                return
              }
              // Persist the product so it survives reloads and lists in the repository.
              const inputRaster = preview?.raster ?? shown?.raster
              if (!inputRaster) return
              setAutoSavedId(null)
              setSaveWarning(null)
              void persistBrowserRegionResult({
                worldId: world, planet, branch, climateResult,
                sourceName: `${world} · ${planet} · ${lat}°, ${lon}° · ${spanKm} × ${spanY} km`,
                raster: inputRaster, frame: { window, min, max, sea, sourceStepKm: stepKm },
                browserWorld: meta.data?.browser_heightmap,
              }, result)
                .then((id) => {
                  setAutoSavedId(id)
                  invalidateRepo()
                })
                .catch((error: unknown) => setSaveWarning(error instanceof Error ? error.message : String(error)))
            } }} selectionKey={selectionKey} jobs={localJobs} onBrowserRunning={setBrowserRunning}
            local={localSource ? {
              source: localSource, elevation: refinementElevation, globalReturn, window, serverTiles,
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
            {current === currentBrowserRefinement && temporary && !result.repository && (saveWarning
              ? <p role="alert" className="text-red-300">{t('packs.compute.autoSaveFailed')} {saveWarning}</p>
              : autoSavedId
                ? <p role="status">{t('packs.compute.autoSaved')}{' '}
                  <Link className={projectButton} to={projectRegionPath(world, autoSavedId, branch)}>{t('worlds:worldData.openSaved')}</Link></p>
                : <p role="status">{t('packs.compute.autoSaving')}</p>)}
          </div>}
        </>}>
        {shown || saved || (!missing && !height.failed) ? <><PackMap window={window}
          initialLoading={<RegionLoading window={window} source={elevationSource.locator}
            phase={!elevation ? 'elevation' : !shown && !saved ? 'sampling' : 'drawing'} />}
          base={fieldLayer
          ? conditions.preview && { ...conditions.preview, window: conditionWindow }
          : savedRasters.isError ? null : deskBase}
          loading={fieldLayer ? !conditions.preview : !savedRasters.isError && (!displayed || !deskBase)}
          rivers={desk.water&&desk.picture ? desk.rivers:null} graticuleOpacity={graticule} tileCoverage={cut ? undefined : tileCoverage} pin={pin} onHover={setHover}
          onLockPoint={p=>{setPin(p);desk.show('probe')}}
          browse={{min,max,sea,terrain:desk.terrain,reduced:desk.reduced,showRivers:desk.water,chartRivers:desk.chartRivers,shade:desk.shade,sample:preview?height.sampleWindow:undefined,onView:desk.move,
            preview:desk.preview,footprints:desk.footprints,editing:desk.editing,onRiver:desk.mark,selected:desk.river}}
          settlements={settlementDoc} settlementOpacity={showSettlements ? 1 : 0}
          settlementMinTier={settlementMinTier}
          settlementFunctions={settlementFunctions}
          settlementLabels={settlementLabels}
          onZoomOutPastMin={regionToGlobal ? () => navigate(globalReturn) : undefined}
          onZoomInPastMax={regionToExplore ? () => navigate(explorePath) : undefined}
          onSelectionChange={desk.editing?update:undefined} selectionLocked={refining}
          onScaleChange={setKmPerPx} />
          {(noLand || elevationSource.fallback) && !saved && shown && !fieldLayer && !showingResult && !tierRaster &&
            <p role="status" className="pointer-events-none absolute inset-x-3 top-3 z-[470] mx-auto w-fit max-w-[82%] rounded-lg border border-space-border bg-space-bar/95 px-3 py-2 text-xs text-space-warning">
              {noLand && t('packs.entry.noLand')} {elevationSource.fallback && t('packs.loading.fallback')}
            </p>}
          {savedRasters.isError && <p role="alert" className="absolute left-3 top-3 z-[500] rounded border border-space-border bg-space-bg px-2 py-1 text-xs text-red-300">
            {t('packs.results.unreadable')}
          </p>}</> : (
          <div className="absolute inset-0 grid place-content-center gap-2 p-4 text-center text-sm text-gray-400">
            <p role="alert">{t(missing ? 'packs.export.missing' : 'packs.export.previewFailed')}</p>
            <button type="button" className="atlas-tool-button justify-self-center" onClick={() => {
              if (meta.isError) void meta.refetch()
              else if (missing) void elevationSource.retry()
              else height.retry()
            }}>{t('packs.export.retry')}</button>
          </div>
        )}
      </RegionDesk>
  )
}
