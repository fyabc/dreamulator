import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useCrossScaleZoomStore } from '../../stores/crossScaleZoomSettings'
import { spanToHeightKm } from '../map/crossScaleZoom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import RegionElevationDownload from '../../components/map/RegionElevationDownload'
import AtlasIcon from '../../components/AtlasIcon'
import { projectButton } from '../../components/projects/SaveProjectResult'
import { openProjectRaster } from '../../projects/elevationProject'
import { getProject, persistBrowserRegionResult, projectKey, projectRegionPath } from '../../projects/projectStore'
import { importedRasterSpacingKm, rasterRowSpacingKm, rasterTier } from '../map/elevationSource'
import TerrainCompute, { type BrowserTerrainResult, type RefinementElevation } from './TerrainCompute'
import RefinementRepoPanel from './RefinementRepoPanel'
import { encodeRegionWindow, regionPackWindow, type RegionWindow } from '../map/regionWindow'
import { overlayPictureInWindow, snapshotTerrainConditions } from './terrainConditions'
import { browser30mPublished } from './terrainModelSource'
import type { LonLat } from '../map/utils/mapCoords'
import PackMap, { type FrameAction, type PackMapControl } from './PackMap'
import PackStatusBar from './PackStatusBar'
import ProbePanel from './ProbePanel'
import RegionMapWorkspace from './RegionMapWorkspace'
import RegionLayerPanel, { RegionFieldLegend } from './RegionLayerPanel'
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
import { regionFieldLayers, type RegionPackBaseLayer } from './regionPackLayers'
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
  const regionToExplore = useCrossScaleZoomStore((s) => s.regionToExplore)
  const staticMode = isStaticMode()
  const { lat, lon, spanKm, spanKmY } = selection
  const spanY = spanKmY ?? spanKm
  const window = useMemo(() => regionPackWindow({ lat, lon, spanKm, spanKmY }, radiusKm), [lat, lon, spanKm, spanKmY, radiusKm])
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
    : { kind: 'world' as const, world, planet, branch, lat, lon, span_km: spanKm,
      ...(spanY !== spanKm ? { span_km_y: spanY } : {}) },
  [staticMode, world, planet, branch, lat, lon, spanKm, spanY])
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
  // The TD input layers show whatever inputs exist: before any conditioning is
  // prepared they read the world's own coarse grid (truth elevation + CVT climate).
  // Display grid spans the whole context window so condition layers cover the
  // surroundings; the refinement job keeps its own selection-aligned grid.
  const conditionQueryWindow = contextWindow ?? window
  const inputConditionSelection = useMemo(() => ({
    world, planet, branch, window: conditionQueryWindow, browserWorld: meta.data?.browser_heightmap, climateResult,
  }), [world, planet, branch, conditionQueryWindow, meta.data?.browser_heightmap, climateResult])
  const inputConditions = useQuery({
    queryKey: ['world-terrain-conditions', inputConditionSelection],
    enabled: !result?.conditioning && !!meta.data,
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      const { loadWorldTerrainConditions } = await import('./loadWorldTerrainConditions')
      const coarse = selectedTier === '30m' ? 7.86 : 23
      return loadWorldTerrainConditions(inputConditionSelection, new AbortController().signal, coarse, undefined, coarse)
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
  const [searchParams, setSearchParams] = useSearchParams()
  const syncParams = useCallback((patch: Record<string, string | null>) => setSearchParams(previous => {
    const next = new URLSearchParams(previous)
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key)
      else next.set(key, value)
    }
    return next
  }, { replace: true }), [setSearchParams])
  const [selectedTier, setSelectedTier] = useState<string>(() => searchParams.get('tier') ?? 'truth')
  const [repoTab, setRepoTab] = useState<'tiles' | 'conditioning'>('tiles')
  const [frameAction, setFrameAction] = useState<FrameAction | null>(null)
  const packControl = useRef<PackMapControl | null>(null)
  const repoRaster = useQuery({
    queryKey: ['refinementRepoWindow', world, planet, branch, lat, lon, spanKm, spanY, selectedTier],
    enabled: !staticMode && (selectedTier === '90m' || selectedTier === '30m'),
    retry: false,
    // Repository tiles can be re-refined outside this page (CLI/server jobs);
    // an infinite staleTime would keep showing the first-fetch coastline.
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const blob = await api.getRefinementRepoWindow(world, planet, lat, lon, spanKm, selectedTier, 512, branch, spanY)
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
  // Persisted repository tiles are a refined product too: the inspector must be
  // able to read adopted elevation and change from them, not only from a run.
  const repoRefined = !conditions.layer && (selectedTier === '90m' || selectedTier === '30m')
    ? repoRaster.data : undefined
  const condTier = selectedTier.startsWith('cond-') ? selectedTier.slice(5) : null
  const condRaster = useQuery({
    queryKey: ['refinementConditioningWindow', world, planet, branch, lat, lon, spanKm, spanY, condTier, staticMode],
    enabled: condTier !== null && (staticMode ? condTier === '90m' : condTier === '90m' || condTier === '30m'),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const blob = await api.getRefinementConditioningWindow(
        world, planet, lat, lon, spanKm, staticMode ? 'browser' : condTier!, 512, branch, spanY,
      )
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
  const tierRaster = condTier !== null
    ? condRaster.data ?? null
    : staticMode && selectedTier === '90m'
      ? savedRasters.data?.raster ?? null
      : selectedTier !== 'truth' ? repoRaster.data ?? null : null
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
    queryKey: ['refinementRepoStatus', world, planet, branch, 'browser', lat, lon, spanKm, spanY],
    enabled: staticMode,
    retry: false,
    queryFn: () => api.getRefinementRepoStatus(world, planet, 'browser', 'default', branch,
      { centerLat: lat, centerLon: lon, extentKmX: spanKm, extentKmY: spanY }),
  })
  const tileCoverage = useMemo(() => {
    const boxes: Array<{ latMin: number; latMax: number; lonMin: number; lonMax: number; color: string; tier: string }> = []
    if (repoTab === 'conditioning') {
      const status = staticMode ? repoStatusBrowser.data : repoStatus90.data
      for (const entry of status?.conditioning ?? []) {
        const color = entry.tier_id === '30m' ? '#fbbf24' : '#34d399'
        for (const chart of entry.charts ?? []) {
          for (const box of chart.tile_boxes) {
            boxes.push({ latMin: box.lat_min, latMax: box.lat_max, lonMin: box.lon_min, lonMax: box.lon_max, color, tier: `cond-${entry.tier_id}` })
          }
        }
      }
      return { boxes, gridOpacity: tileGridOpacity, tintOpacity: tierTintOpacity }
    }
    for (const [data, color, tier] of [
      [repoStatus90.data, '#38bdf8', '90m'],
      [repoStatus30.data, '#f59e0b', '30m'],
      [repoStatusBrowser.data, '#a78bfa', 'browser'],
    ] as const) {
      if (!data) continue
      for (const chart of data.charts) {
        for (const box of chart.tile_boxes) {
          boxes.push({ latMin: box.lat_min, latMax: box.lat_max, lonMin: box.lon_min, lonMax: box.lon_max, color, tier })
        }
      }
    }
    return { boxes, gridOpacity: tileGridOpacity, tintOpacity: tierTintOpacity }
  }, [repoTab, staticMode, repoStatus90.data, repoStatus30.data, repoStatusBrowser.data, tileGridOpacity, tierTintOpacity])
  const original = saved ? savedRasters.data?.original : shown?.raster
  const showingResult = Boolean(current) && showRefined
  const displayed = (showingResult ? refined : tierRaster ?? original) ?? null
  // The picture on screen belongs to the current selection or to the one kept
  // from before a move; each is registered on its own selection.
  const displayedWindow = conditions.layer ? conditionWindow
    : showingResult || saved || tierRaster ? window : shownWindow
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
  const truthWidth = elevationSource.truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? 0
  // Equatorial ground spacing of the truth raster at this planet's radius.
  const truthResLabel = (() => {
    const km = truthWidth > 0 && radiusKm > 0 ? (2 * Math.PI * radiusKm) / truthWidth : 5
    if (km < 1) return `${Math.round(km * 1000)}m`
    return km >= 10 || Math.abs(km - Math.round(km)) < 0.15 ? `${Math.round(km)}km` : `${km.toFixed(1)}km`
  })()
  const layerSource = useMemo<LayerSourceModel | null>(() => {
    if (!elevation) return null
    const truth = elevationSource.truth
    const sourceWidth = truth ? meta.data?.truth?.width ?? 0 : shown?.sourceWidth ?? 0
    // One vocabulary in both modes: truth, then each tier's conditioning input
    // followed by the tier's refinement products. In the static site the 90 m
    // products are the browser-saved results; 30 m needs the local model bundle.
    const tiles90 = staticMode ? repoStatusBrowser.data?.total_tiles ?? 0 : repoStatus90.data?.total_tiles ?? 0
    const tiles30 = staticMode ? 0 : repoStatus30.data?.total_tiles ?? 0
    const condEntry = (tier: '90m' | '30m') => staticMode
      ? (tier === '90m' ? repoStatusBrowser.data?.conditioning?.[0] : undefined)
      : repoStatus90.data?.conditioning?.find((item) => item.tier_id === tier)
        ?? repoStatus30.data?.conditioning?.find((item) => item.tier_id === tier)
    const tierOption = (tier: '90m' | '30m') => {
      const tiles = tier === '90m' ? tiles90 : tiles30
      const unavailable = staticMode && tier === '30m' && !browser30mPublished
      return {
        id: tier,
        label: t(`packs.repo.tier.${tier}`),
        // While a TD input layer is displayed only conditioning tiers apply.
        disabled: unavailable || tiles === 0 || Boolean(conditions.layer),
        hint: conditions.layer ? t('packs.repo.tierCondOnlyHint')
          : unavailable ? t('packs.refinement.browser30mUnavailable')
            : tiles === 0 ? t('packs.repo.tierEmptyHint')
              : staticMode ? t('packs.repo.tierBrowserHint') : t('packs.repo.tierHint'),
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
      value: staticMode && saved ? '90m' : selectedTier,
      pending: !staticMode && selectedTier !== 'truth' && repoRaster.isFetching,
      failed: !staticMode && selectedTier !== 'truth' && repoRaster.isError,
      onChange: (next) => {
        if (next === 'truth') {
          setSelectedTier('truth')
          setRequestedSource('')
          setShowRefined(false)
        } else if (next === '90m' && staticMode) {
          setSelectedTier('90m')
          if (savedResults[0]) {
            setRequestedSource(savedResults[0].layer.id)
            setShowRefined(true)
          }
        } else if (next === '90m' || next === '30m' || next.startsWith('cond-')) {
          setSelectedTier(next)
          setShowRefined(false)
        }
        // TD inputs belong to the conditioning tiers; leaving them returns to the base map.
        if (!next.startsWith('cond-')) conditions.setSelected('mapElevation')
        syncParams({ tier: next === 'truth' ? null : next, ...(next.startsWith('cond-') ? {} : { layer: null }) })
      },
      options: [
        {
          id: 'truth',
          label: t('packs.repo.tier.truth', { res: truthResLabel }),
          disabled: Boolean(conditions.layer),
          hint: conditions.layer ? t('packs.repo.tierCondOnlyHint')
            : truth ? t('source.hintTruth')
              : t('source.hintRaster', { width: sourceWidth, height: shown?.sourceHeight ?? 0 }),
        },
        condOption('90m'),
        tierOption('90m'),
        condOption('30m'),
        tierOption('30m'),
      ],
    }
  }, [elevation, elevationSource.truth, shown, meta.data, selectedTier, repoRaster.isFetching, repoRaster.isError, repoStatus90.data, repoStatus30.data, repoStatusBrowser.data, truthResLabel, staticMode, saved, savedResults, conditions.layer, conditions.setSelected, syncParams, t])
  // A copied address may name a tier this world cannot show (no tiles, or no
  // prepared conditioning); fall back to the truth instead of a dead active tab.
  const tierStatusReady = layerSource !== null && (staticMode || (repoStatus90.isSuccess && repoStatus30.isSuccess))
  useEffect(() => {
    if (!tierStatusReady || selectedTier === 'truth') return
    const option = layerSource?.options.find(item => item.id === selectedTier)
    if (!option || option.disabled) {
      setSelectedTier('truth')
      syncParams({ tier: null })
    }
    // A copied address must not leave a TD input displayed on a non-cond tier.
    if (!selectedTier.startsWith('cond-') && conditions.layer) {
      conditions.setSelected('mapElevation')
      syncParams({ layer: null })
    }
  }, [tierStatusReady, selectedTier, layerSource, conditions.layer, conditions.setSelected, syncParams])
  const [hover, setHover] = useState<LonLat | null>(null)
  const [pin, setPin] = useState<LonLat | null>(null)
  const [kmPerPx, setKmPerPx] = useState<number | undefined>(undefined)
  const [viewResetRevision, setViewResetRevision] = useState(0)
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
    if (tier !== initialTier.current) setSelectedTier(tier)
    syncParamsRef.current({ layer: wanted, tier })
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
      processing_mode: result.recipe.method, ...(result.recommendation && { processing_recommendation: result.recommendation }),
      ...(result.nativeSpacingKm != null && { source_native_spacing_km: result.nativeSpacingKm }),
      decoder_residual_gain: result.recipe.residualGain,
      ...(result.recipe.method === 'blend' && { preserve_wavelength_km: result.recipe.preserveKm }),
      projection: window.projection, center_lat: lat, center_lon: lon, radius_km: radiusKm,
      extent_km: { x: spanKm, y: spanY }, sea_level_m: palette.sea, pixel_size_m: spanKm * 1000 / result.raster.width,
    }, result.raster)
  }

  const queryClient = useQueryClient()
  const [repoOpen, setRepoOpen] = useState(false)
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
      key: refinementConditioningKey(planet, branch, window),
      snapshot: snapshotTerrainConditions(grid),
      updatedAt: Date.now(),
      fingerprint: {
        radiusKm,
        truthWidth: meta.data?.truth?.width ?? null,
        version: grid.version,
      },
    })
  }
  const invalidateRepo = () => {
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoStatus', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoWindow', world, planet, branch] })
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
  const appliedWrittenJob = useRef<string | null>(null)
  useEffect(() => {
    if (writtenTier !== '90m' && writtenTier !== '30m') return
    if (localJob?.id === appliedWrittenJob.current) return
    appliedWrittenJob.current = localJob?.id ?? null
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoStatus', world, planet, branch] })
    void queryClient.invalidateQueries({ queryKey: ['refinementRepoWindow', world, planet, branch] })
    setSelectedTier(writtenTier)
    setShowRefined(false)
    syncParams({ tier: writtenTier, layer: null })
  }, [writtenTier, localJob?.id, queryClient, world, planet, branch, syncParams])

  return (
      <RegionMapWorkspace backTo={globalReturn} backLabel={t('regionWindow.back')}
        subtitle={t('regionWindow.summary', { lat, lon, spanKm, spanKmY: spanY })}
        tools={
          <Link to={(() => {
            const params = new URLSearchParams({ world, planet, radius: String(radiusKm),
              lat: String(lat), lon: String(lon), height: spanToHeightKm(spanKm).toFixed(3),
              tier: selectedTier === '30m' ? '30m' : '90m' })
            if (branch) params.set('branch', branch)
            return `/worlds/${encodeURIComponent(world)}/explore/${encodeURIComponent(planet)}?${params}`
          })()}
            title={t('packs.entry.exploreHint')}
            className="atlas-tool-button min-h-11 gap-1.5 px-2.5 text-xs focus-visible:outline focus-visible:outline-neon-cyan lg:min-h-9">
            <AtlasIcon name="terrain" className="size-4" />
            <span className="hidden sm:inline">{t('packs.entry.explore')}</span>
          </Link>
        }
        layerSource={<LayerSourceSelect model={layerSource} />}
        sourceControl={
          <div className="flex items-center gap-2 text-xs text-gray-300">
            {(staticMode ? repoStatusBrowser.data : repoStatus90.data)?.conditioning_ready === false && (
              <button
                type="button"
                disabled={prepareMutation.isPending}
                title={staticMode ? t('packs.repo.prepareHintBrowser') : t('packs.repo.prepareHintGlobal')}
                onClick={() => prepareMutation.mutate()}
                className="rounded border border-amber-400/50 bg-amber-500/15 px-2 py-1 text-xs text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
              >
                {prepareMutation.isPending ? t('packs.repo.preparingConditioning') : t('packs.repo.prepareConditioning')}
              </button>
            )}
            <button
              type="button"
              aria-expanded={repoOpen}
              onClick={() => setRepoOpen(open => !open)}
              title={t('packs.repo.openHint')}
              className={`rounded border px-2 py-1 text-xs transition-colors ${
                repoOpen
                  ? 'border-neon-cyan/60 bg-neon-cyan/15 text-neon-cyan'
                  : 'border-space-border text-gray-300 hover:border-gray-500 hover:text-gray-100'
              }`}
            >
              {t('packs.repo.title')}
              <span className="ml-1.5 hidden font-mono text-[11px] text-gray-400 md:inline">
                {`90m: ${(staticMode ? repoStatusBrowser.data?.total_tiles : repoStatus90.data?.total_tiles) ?? 0} · 30m: ${staticMode ? 0 : repoStatus30.data?.total_tiles ?? 0}`}
              </span>
            </button>
          </div>
        }
        repoOverlay={repoOpen ? (
          <RefinementRepoPanel world={world} planet={planet} branch={branch} lat={lat} lon={lon} spanKm={spanKm} spanKmY={spanY}
            tier={selectedTier.startsWith('cond-') ? '90m' : selectedTier}
            onTierChange={(next) => {
              if (next === 'browser' && savedResults[0]) {
                setRequestedSource(savedResults[0].layer.id)
                setShowRefined(true)
              } else {
                setSelectedTier(next)
                setShowRefined(false)
                if (!next.startsWith('cond-')) conditions.setSelected('mapElevation')
                syncParams({ tier: next === 'truth' ? null : next, layer: null })
              }
            }}
            onJump={(jumpLat, jumpLon, jumpSpan) => onSelectionChange?.({ lat: jumpLat, lon: jumpLon, spanKm: jumpSpan })}
            onPrepare={staticMode ? prepareBrowserConditioning : undefined}
            tab={repoTab}
            onTabChange={setRepoTab}
            onClose={() => setRepoOpen(false)} />
        ) : undefined}
        status={<PackStatusBar hover={hover} window={window} leading={frameAction && (
          <button type="button" onClick={() => packControl.current?.reframe()}
            title={t(`packs.frame.${frameAction}Hint`)} aria-label={t(`packs.frame.${frameAction}`)}
            className="inline-flex size-5 items-center justify-center rounded text-gray-400 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
            <AtlasIcon name="compass" className="size-3.5" />
          </button>
        )} regionSummary={t('regionWindow.summary', { lat: selection.lat, lon: selection.lon, spanKm: selection.spanKm, spanKmY: spanY })} kmPerPx={kmPerPx} onResetView={() => setViewResetRevision(revision => revision + 1)}
          legend={conditions.layer
            ? <RegionFieldLegend layer={conditions.layer} raster={conditions.raster} palette={palette} />
            : <RegionElevationLegend min={palette.min} max={palette.max} sea={palette.sea} />} />}
        inspector={<ProbePanel point={pin ?? hover} window={conditions.layer ? conditionWindow : window} original={original}
          refined={refined ?? repoRefined ?? undefined} showingOriginal={!showingResult && !repoRefined}
          fields={conditions.fields} active={conditions.active} source="grid" />}
        onClearPoint={pin ? () => setPin(null) : undefined}
        layers={<RegionLayerPanel availableBase={conditions.available} value={conditions.active}
          conditionsEnabled={selectedTier.startsWith('cond-')}
          onSelect={id => {
            // TD inputs belong to the conditioning tiers; picking one switches there.
            const switchTier = id !== 'mapElevation' && !selectedTier.startsWith('cond-')
            if (switchTier) setSelectedTier('cond-90m')
            conditions.setSelected(id)
            syncParams({ layer: id === 'mapElevation' ? null : id, ...(switchTier ? { tier: 'cond-90m' } : {}) })
          }}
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
          graticule={{ opacity: graticule, onChange: setGraticule }}
          tileGrid={{ opacity: tileGridOpacity, onChange: setTileGridOpacity }}
          tierCoverage={{ opacity: tierTintOpacity, onChange: setTierTintOpacity }} />}
        regionTools={<>
          <TerrainCompute browser={{ raster: preview?.raster ?? null, spanKm, spanKmY: spanY, seaLevel: sea,
            nativeEstimateKm, elevation: refinementElevation, worldSource: { world, planet, branch, window, browserWorld: meta.data?.browser_heightmap, climateResult },
            sourceRowSpacingKm: shown && shown.sourceHeight > 1 ? stepKm : null, onResult: (result) => {
              setBrowserResult({ key: selectionKey, result })
              setRequestedSource(currentBrowserRefinement)
              setShowRefined(true)
              conditions.setSelected('mapElevation')
              syncParams({ layer: null })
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
                .then((id) => { setAutoSavedId(id); invalidateRepo() })
                .catch((error: unknown) => setSaveWarning(error instanceof Error ? error.message : String(error)))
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
            {current === currentBrowserRefinement && temporary && (saveWarning
              ? <p role="alert" className="text-red-300">{t('packs.compute.autoSaveFailed')} {saveWarning}</p>
              : autoSavedId
                ? <p role="status">{t('packs.compute.autoSaved')}{' '}
                  <Link className={projectButton} to={projectRegionPath(world, autoSavedId, branch)}>{t('worlds:worldData.openSaved')}</Link></p>
                : <p role="status">{t('packs.compute.autoSaving')}</p>)}
          </div>}
        </>}>
        {shown || saved ? <><PackMap window={window} base={conditions.layer
          ? conditions.preview && { ...conditions.preview, window: conditionWindow }
          : savedRasters.isError ? null : base}
          loading={conditions.layer ? !conditions.preview : !savedRasters.isError && (!displayed || !base)} context={context}
          rivers={null} graticuleOpacity={graticule} tileCoverage={tileCoverage} pin={pin} onHover={setHover} onLockPoint={setPin}
          onZoomOutPastMin={regionToGlobal ? () => navigate(globalReturn) : undefined}
          onZoomInPastMax={regionToExplore ? () => {
            const params = new URLSearchParams({ world, planet, radius: String(radiusKm),
              lat: String(lat), lon: String(lon), height: spanToHeightKm(spanKm).toFixed(3),
              tier: selectedTier === '30m' ? '30m' : '90m' })
            if (branch) params.set('branch', branch)
            navigate(`/worlds/${encodeURIComponent(world)}/explore/${encodeURIComponent(planet)}?${params}`)
          } : undefined}
          onSelectionChange={onSelectionChange} selectionLocked={refining}
          onFrameAction={setFrameAction} controlRef={packControl}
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
