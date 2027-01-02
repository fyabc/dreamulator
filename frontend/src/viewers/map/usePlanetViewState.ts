import { simulationCells } from '../../api/resultContract'
/**
 * usePlanetViewState — the shared view state of the 2D map page and the 3D
 * globe page.
 *
 * Both pages view the same planet data (meta / elevation / CVT mesh / monthly
 * climate) with the same URL-driven posture (?branch, ?layer, ?clean, ?month,
 * ?sun=&season=&night=), the same layer/time/sun panels, and the same
 * cell-selection semantics.  Before this hook existed each page carried a
 * ~500-line parallel copy of that wiring — every new layer or climate feature
 * had to be landed twice.  The pages now own only what genuinely differs:
 * the 2D renderer (Three.js plane + SVG overlay + minimap) versus the 3D
 * renderer (R3F sphere + orbit controls + spin + stellar transition).
 *
 * The hook is instantiated once per page; all effects use their cleanup paths
 * so React StrictMode double-mounting is safe.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { withGlobalAnisotropy } from './textureQuality'
import useIsDesktop from '../../hooks/useIsDesktop'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { movingPlates } from './plateMotion'
import { nativePlates, type NativePlates } from './nativePlates'
import { plateColors } from './plateColors'
import { worldBranchesKey } from '../../api/worldBranches'
import { api, ApiError } from '../../api/client'
import { buildPlanKey } from '../../api/buildJobs'
import { isStaticMode } from '../../api/mode'
import type { ImportElevationResult } from '../../components/map/ImportElevationButton'
import type { ImportedState } from '../../api/elevationImport'
import type { TemperatureOrigin } from '../../playground/temperatureDraft'
import { saveLastWorld } from '../../utils/lastWorld'
import { linkedOverlays, syncLinkedOverlays, applyLayerLink, initialLayerState, activeMainLayerId, inspectionLayerId } from '../../components/map/layerStateInit'
import type { LayerState } from '../../components/map/MapLayerPanel'
import { useMapBodies } from './useMapBodies'
import { EARTH_RADIUS_KM } from '../utils/scale'
import { catalogQuery, elevationQuery, mapMetaQuery } from './mapStartup'
import { decodePngToFloat32 } from './utils/elevationDecode'
import {
  climateTextureDimensions, meshTextureDimensions, terrainBaseFor, terrainSourceFor, terrainSourceOptions, truthRasterMeta,
  type BaseSource, type ElevationRaster, type TerrainSource,
} from './elevationSource'
import { cubeSources, useCubeTerrain } from './cubeTerrain'
import { maxTextureSize } from './gpuCaps'
import { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from './utils/terrainColor'
import { decodeTruthBase, useTruthTexture } from './useTruthBase'
import { truthTierWidth } from './truthBaseImage'
import { solarDeclinationDeg } from '../utils/solar'
import { cubeTheme } from './cubeCategories'
import useCellIdMap from './useCellIdMap'
import { useSurfacePicture } from './useSurfacePicture'
import { usePaletteStore } from '../../stores/paletteStore'
import { climateDownloads } from './mapDownloads'
import { useMonthlyClimate } from './useMonthlyClimate'
import { isScalarLayer } from './scalarLayers'
import { canWarmKoppen } from './mapIdle'
import { useClimateClassDownscale } from './useClimateClassDownscale'
import { climateInputKey } from '../../api/climateTrials'
import { koppenOrbitDays, localKoppenView } from './koppenBasis'
import { koppenProductFor } from './observedKoppen'
import { useObservedKoppen } from './useObservedKoppen'
import { needsMonth, timeTarget } from '../../components/map/mapTopics'
import { isMonthlyLayer, monthFromSearch } from '../../components/map/climateTime'
import { useYearlyClimate } from './useYearlyClimate'
import { useUccLayer } from './useUccLayer'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import { useExperimentalStore } from '../../stores/experimentalStore'
import { useDeveloperMode } from '../../stores/devModeStore'
import { getProject, projectKey } from '../../projects/projectStore'
import type { EbmMapView } from './useTemperatureTrialPreview'
import type { ColorMode, CVTMesh, MapMetadata, VoronoiCell } from './types'

/** The two pages this hook serves — decides the planet-redirect URL base. */
export type PlanetViewKind = 'map' | 'globe'
export type EmptyMapState = 'unbuilt' | 'needsHeightmap' | 'missingPlanet' | 'error'
const EMPTY_ELEVATION_DIMENSIONS = { w: 0, h: 0 }
type ImportMessage = { ok: boolean; text: string; temperatureOrigin?: TemperatureOrigin }
const assetMissing = (error: unknown) => error instanceof ApiError && error.status === 404

/** Neutral base while a palette override awaits recomposition: never flash the
 *  stale-palette server jpg. */
const PLACEHOLDER_BASE = new THREE.DataTexture(new Uint8Array([10, 12, 16, 255]), 1, 1, THREE.RGBAFormat)
PLACEHOLDER_BASE.needsUpdate = true

export interface PlanetViewState {
  // --- URL-derived posture (shared across 2D↔3D navigation) ---
  selectedBranch: string | null
  cleanMode: boolean
  setCleanMode: (v: boolean) => void

  // --- Layer state (?layer= deep link + slot semantics) ---
  layerState: LayerState
  setLayerState: (next: LayerState) => void
  activeMainLayer: string | null
  activeColorMode: ColorMode | null
  /** Client-composed satellite surface picture; null until composed. */
  surfaceTexture: THREE.DataTexture | null
  /** Satellite base picture: composer when ready; a neutral placeholder while
   *  a palette override awaits recomposition (never the stale-palette jpg); the
   *  server jpg only when no override is active. */
  surfaceBase: THREE.DataTexture | null

  // --- Monthly climate mode (Phase 4 / tech debt 24) ---
  monthlyMode: boolean
  monthlyOnly: boolean
  timeLayer: ReturnType<typeof timeTarget>
  handleMonthlyModeChange: (mode: boolean) => void
  selectMonth: (index: number) => void
  displayingMonthly: boolean
  /** Smooth (interpolated) picture for climate layers (?detail=downscaled). */
  downscale: boolean
  setDownscale: (enabled: boolean) => void
  /** Earth's observed Köppen: the original Beck raster instead of the cell classes. */
  observedDetail: boolean
  setObservedDetail: (enabled: boolean) => void
  /** Whether the smooth picture can be computed for the active main layer. */
  smoothAvailable: boolean
  /** The smooth picture is being computed (Köppen reclassification); the grid shows meanwhile. */
  smoothPending: boolean
  observedPending: boolean
  observedFailed: boolean
  /** The active Köppen layer is Earth's observed product, and whether its original raster is published. */
  koppenYearDays: number | null
  koppenObserved: boolean
  koppenObservedRaster: boolean

  // --- Particle-flow display for wind / ocean-current layers (?particles=1) ---
  particleMode: boolean
  setParticleMode: (v: boolean) => void
  /** Real-time GPU hillshade relief on the terrain layer (?relief=1). */
  hillshade: boolean
  setHillshade: (v: boolean) => void
  /** Draw coastline outlines on thematic layers (from mapDisplaySettings). */
  showCoastlines: boolean

  // --- Lighting (?sun=&season=&night=, shared with the other view) ---
  sunLongitudeDeg: number
  setSunLongitudeDeg: React.Dispatch<React.SetStateAction<number>>
  seasonDeg: number
  setSeasonDeg: React.Dispatch<React.SetStateAction<number>>
  dayNightEnabled: boolean
  setDayNightEnabled: (v: boolean) => void
  /** Undefined outside developer mode, including on shared preview links. */
  nightLights: boolean | undefined
  setNightLights: (enabled: boolean) => void
  solarDeclination: number

  // --- Planet identity + catalogs ---
  selectedPlanet: string
  mapPlanets: string[] | undefined
  meta: MapMetadata | undefined
  meshLoading: boolean
  awaitingNativePicture: boolean
  bodyByName: Map<string, any>
  /** Planet radius in metres (from the catalog; Earth radius when unknown). */
  planetRadiusM: number
  currentPlanetName: string | null
  axialTiltDeg: number
  platePoles: ReturnType<typeof movingPlates>
  nativePlates: NativePlates
  showPlateMotion: boolean
  setShowPlateMotion: (enabled: boolean) => void
  platesError: boolean
  mapLoadError: boolean
  monthlyFailed: boolean
  retryMap: () => Promise<void>
  emptyMap: EmptyMapState | null
  /** The map has a stored heightmap but no mesh yet (imported, not built). */
  awaitingBuild: boolean
  browserWorld: boolean

  // --- Raster + mesh data ---
  elevation: Float32Array | null
  elevationDims: { w: number; h: number }
  /** Original elevation PNG used for calculations that need its exact samples. */
  elevationBlob?: Blob
  nativeTerrain: import('./rasterDomain').ClimateRasterTerrain | null
  /** The client surface composer can serve the satellite layer (mesh + truth). */
  satelliteAvailable: boolean
  /** Data behind the terrain and land/sea bakes (raster or mesh). */
  terrainSource: TerrainSource
  /** Terrain picture source (?terrain=): elevation truth, imported heightmap
   *  or model mesh, whichever the world offers. */
  baseSource: BaseSource
  baseSourceOptions: BaseSource[]
  setBaseSource: (source: BaseSource) => void
  /** Elevation truth, decoded only while it is the terrain source. */
  cubeTerrain: ReturnType<typeof useCubeTerrain>
  truthRaster: ElevationRaster | null
  truthImage: THREE.Texture | null
  truthPending: boolean
  truthFailed: boolean
  meshTextureSize: { width: number; height: number }
  /** Output canvas for smoothed climate layers (decoupled from terrain caps). */
  climateTextureSize: { width: number; height: number }
  cvtMesh: CVTMesh | null
  voronoiCells: VoronoiCell[]
  cellIdMap: ReturnType<typeof useCellIdMap>

  // --- Monthly/UCC climate products ---
  scalarThematic: ReturnType<typeof useMonthlyClimate>['texture']
  koppenTexture: ReturnType<typeof useClimateClassDownscale>['texture']
  monthlyData: ReturnType<typeof useMonthlyClimate>['data']
  monthlyLoading: boolean
  loadSettlements: boolean
  monthlyMonth: number
  yearlyData: ReturnType<typeof useYearlyClimate>
  uccTexture: ReturnType<typeof useUccLayer>
  hasUcc: boolean

  // --- Cursor + cell selection (panel state machine) ---
  cursor: { lon: number; lat: number; elevation: number; elevationM: number; pixelX: number; pixelY: number } | null
  setCursor: React.Dispatch<React.SetStateAction<PlanetViewState['cursor']>>
  hoveredCell: number | null
  /** Hover setter that also remembers the last hovered cell (inspector retention). */
  handleCellHover: (cellId: number | null) => void
  lastCell: number | null
  selectedCells: Set<number>
  /** Shared selection semantics: Ctrl = toggle-in-place, plain = replace. */
  selectCell: (cellId: number, ctrlKey: boolean, point?: { lon: number; lat: number }) => void
  clearSelection: () => void
  selectedCellData: VoronoiCell | null
  hoveredCellData: VoronoiCell | null
  inspectorCell: VoronoiCell | null
  selectedCellObjects: VoronoiCell[] | undefined

  // --- Heightmap / geography import (live mode write ops) ---
  importMsg: ImportMessage | null
  setImportMsg: React.Dispatch<React.SetStateAction<ImportMessage | null>>
  handleImported: (r: ImportElevationResult) => void
}

export function usePlanetViewState(
  worldName: string | undefined,
  /** Planet ID from the route (optional segment on /map, mandatory on /globe). */
  routePlanetId: string | undefined,
  viewKind: PlanetViewKind,
  ebm?: EbmMapView | null,
  inspectorPinned = false,
  closeView = false,
): PlanetViewState {
  const { t } = useTranslation('map')
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()

  // --- Branch (?branch=) — derived from the URL so browser back/forward works ---
  const selectedBranch = searchParams.get('branch') || null

  // --- Clean view (?clean=1): hide every piece of UI for recording ---
  const cleanMode = searchParams.get('clean') === '1'
  const setCleanMode = (v: boolean) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (v) next.set('clean', '1')
      else next.delete('clean')
      return next
    }, { replace: true })
  }

  // --- Layers (?layer= deep link, slot semantics identical to panel clicks) ---
  // Tracks the CURRENT address, not just mount: an explicit ?layer= must never be
  // overridden by the satellite default, even if the formal meta arrives after
  // the user already picked a layer from the panel.
  const layerParamPresent = useRef(searchParams.has('layer'))
  layerParamPresent.current = searchParams.has('layer')
  const satelliteDefaultApplied = useRef<string | null>(null)
  const requestedLayer = searchParams.get('layer')
  const [lastLayerParam, setLastLayerParam] = useState(requestedLayer)
  const [officialLayers, setOfficialLayers] = useState<LayerState>(() =>
    initialLayerState(requestedLayer, worldName === 'earth', searchParams.get('overlays')))
  // Same-page links keep this component mounted. Resolve them before the URL
  // sync effect can publish the previous layer over the new destination.
  if (requestedLayer !== lastLayerParam) {
    setLastLayerParam(requestedLayer)
    if (!ebm) setOfficialLayers(applyLayerLink(officialLayers, requestedLayer, worldName === 'earth'))
  }
  const layerState = ebm?.layers ?? officialLayers
  // Panel picks are explicit choices: they earn a ?layer= deep link even when
  // they equal the default, and they block the satellite default flip.
  const explicitLayerChoice = useRef(false)
  const applyLayers = ebm?.setLayers ?? setOfficialLayers
  const setLayerState = useCallback((next: LayerState) => {
    explicitLayerChoice.current = true
    applyLayers(next)
  }, [applyLayers])
  const activeMainLayer = activeMainLayerId(layerState)
  const officialMainLayer = activeMainLayerId(officialLayers)
  const overlays = linkedOverlays(officialLayers)

  const [officialMonthlyMode, setOfficialMonthlyMode] = useState(
    () => searchParams.get('monthly') === '1' || searchParams.get('play') === '1',
  )
  const [officialMonth, setOfficialMonth] = useState(() => monthFromSearch(searchParams))
  const monthlyPreference = ebm?.time.monthly ?? officialMonthlyMode
  const monthlyMonth = ebm?.time.month ?? officialMonth
  const setTrialTime = ebm?.setTime
  const handleMonthlyModeChange = useCallback((monthly: boolean) => {
    if (setTrialTime) setTrialTime({ monthly, month: monthlyMonth })
    else setOfficialMonthlyMode(monthly)
  }, [setTrialTime, monthlyMonth])
  const selectMonth = useCallback((index: number) => {
    if (setTrialTime) setTrialTime({ monthly: true, month: index })
    else {
      setOfficialMonth(index)
      setOfficialMonthlyMode(true)
    }
  }, [setTrialTime])
  const downscale = searchParams.get('detail') === 'downscaled'
  const setDownscale = useCallback((enabled: boolean) => {
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      if (enabled) next.set('detail', 'downscaled')
      else next.delete('detail')
      return next
    }, { replace: true })
  }, [setSearchParams])
  const observedDetail = searchParams.get('koppenDetail') === 'observed'
  const setObservedDetail = useCallback((enabled: boolean) => {
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      if (enabled) next.set('koppenDetail', 'observed')
      else next.delete('koppenDetail')
      return next
    }, { replace: true })
  }, [setSearchParams])

  // --- Particle-flow display (wind / current layers) ---
  // URL-backed so the 2D↔3D switch and shared links keep the display style.
  const storedParticleMode = useMapDisplaySettings((s) => s.particleMode)
  const setStoredParticleMode = useMapDisplaySettings((s) => s.setParticleMode)
  const storedHillshade = useMapDisplaySettings((s) => s.hillshade)
  const setStoredHillshade = useMapDisplaySettings((s) => s.setHillshade)
  const showCoastlines = useMapDisplaySettings((s) => s.showCoastlines)
  const particleMode = searchParams.get('particles') === '1' || storedParticleMode
  const setParticleMode = useCallback((v: boolean) => {
    setStoredParticleMode(v)
    if (!v && searchParams.has('particles')) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev)
        next.delete('particles')
        return next
      }, { replace: true })
    }
  }, [setStoredParticleMode, searchParams, setSearchParams])
  const hillshade = searchParams.get('relief') === '1' || storedHillshade
  const setHillshade = useCallback((v: boolean) => {
    setStoredHillshade(v)
    if (!v && searchParams.has('relief')) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev)
        next.delete('relief')
        return next
      }, { replace: true })
    }
  }, [setStoredHillshade, searchParams, setSearchParams])

  const activeColorMode = inspectionLayerId(layerState)

  // --- Cursor + cell selection state ---
  const [cursor, setCursor] = useState<PlanetViewState['cursor']>(null)
  const [hoveredCell, setHoveredCell] = useState<number | null>(null)
  /** Last hovered cell — retained so the inspector doesn't reset on mouse-leave. */
  const [lastCell, setLastCell] = useState<number | null>(null)
  const [selectedCells, setSelectedCells] = useState<Set<number>>(new Set())
  const [pick, setPick] = useState<{ id: number; lon: number; lat: number } | null>(null)

  const handleCellHover = useCallback((cellId: number | null) => {
    setHoveredCell(cellId)
    if (cellId !== null) setLastCell(cellId)
  }, [])

  /** Shared selection semantics (2D and 3D): Ctrl+click toggles in place,
   * plain click replaces the selection. */
  const selectCell = useCallback((cellId: number, ctrlKey: boolean, point?: { lon: number; lat: number }) => {
    setPick(point ? { id: cellId, ...point } : null)
    setSelectedCells((prev) => {
      const alreadySelected = prev.has(cellId)
      if (ctrlKey) {
        const next = new Set(prev)
        if (alreadySelected) next.delete(cellId)
        else next.add(cellId)
        return next
      }
      if (alreadySelected && prev.size === 1) return new Set()
      return new Set([cellId])
    })
  }, [])

  const clearSelection = useCallback(() => setSelectedCells(new Set()), [])

  // --- Planet catalogs ---
  const staticMode = isStaticMode()
  const { data: mapPlanets, isPending: mapCatalogPending, isError: mapCatalogError } = useQuery({
    ...catalogQuery(worldName!, selectedBranch),
    enabled: !!worldName,
  })
  const project = useQuery({
    queryKey: projectKey(worldName ?? ''), queryFn: () => getProject(worldName!),
    enabled: staticMode && !!worldName, retry: false,
  })
  const browserWorld = staticMode && !!project.data && !project.data.published
  const { bodyByName, planets } = useMapBodies(worldName, selectedBranch)
  const { data: worldPlanets, isSuccess: worldPlanetsLoaded, isError: worldPlanetsError } = planets

  // --- Planet selection reconciliation ---
  const selectedPlanet = routePlanetId ?? mapPlanets?.[0] ?? worldPlanets?.[0]?.id ?? ''
  const savedRoute = !isStaticMode() && searchParams.has('climateResult')
  useEffect(() => {
    if (!savedRoute && mapPlanets?.length && !routePlanetId) {
      const qs = searchParams.toString()
      navigate(`/worlds/${worldName}/${viewKind}/${mapPlanets[0]}${qs ? `?${qs}` : ''}`, {
        replace: true,
      })
    }
  }, [mapPlanets, routePlanetId, navigate, worldName, searchParams, viewKind, savedRoute])

  // --- Map data queries ---
  const saved = ebm?.result.saved
  const useOfficialMap = !(savedRoute && saved)
  // An empty live or browser-owned catalog means no assets have been produced yet.
  // Older published snapshots may lack the map index, so retain their direct lookup.
  const noOfficialMap = !ebm && !searchParams.get('climateResult') && !mapCatalogError &&
    mapPlanets?.length === 0 && (!staticMode || browserWorld)
  const missingPlanet = !savedRoute && !mapCatalogError && !!routePlanetId && !!mapPlanets?.length &&
    !mapPlanets.includes(routePlanetId)
  const loadOfficialMap = useOfficialMap && !noOfficialMap && !missingPlanet && !mapCatalogPending &&
    (!staticMode || mapPlanets?.length !== 0 || !project.isPending) && !!worldName && !!selectedPlanet
  const { data: formalMeta, error: formalMetaFailure } = useQuery({
    ...mapMetaQuery(worldName!, selectedPlanet, selectedBranch),
    enabled: loadOfficialMap,
  })

  const { data: formalElevation, error: formalElevationFailure } = useQuery({
    ...elevationQuery(worldName!, selectedPlanet, selectedBranch),
    enabled: loadOfficialMap,
  })
  const meta = saved?.metadata.surface ?? (loadOfficialMap ? formalMeta : undefined)
  const elevationBlob = saved?.elevation ?? (loadOfficialMap ? formalElevation : undefined)

  // Decode the elevation PNG once per blob — both pages render from the same
  // Float32Array; the 3D texture bake also needs the decoded dimensions.
  const [decoded, setDecoded] = useState<{ blob: Blob; data: Float32Array | null; w: number; h: number } | null>(null)
  const currentElevation = decoded?.blob === elevationBlob ? decoded : null
  const elevation = currentElevation?.data ?? null
  const elevationDims = currentElevation ?? EMPTY_ELEVATION_DIMENSIONS
  useEffect(() => {
    if (!elevationBlob) return
    let cancelled = false
    decodePngToFloat32(elevationBlob).then(({ data, width, height }) => {
      if (!cancelled) {
        setDecoded({ blob: elevationBlob, data, w: width, h: height })
      }
    }).catch(() => {
      if (!cancelled) setDecoded({ blob: elevationBlob, data: null, w: 0, h: 0 })
    })
    return () => { cancelled = true }
  }, [elevationBlob])

  // Simulation grid for polygon rendering + cell lookups
  const noGridDeclared = simulationCells(formalMeta) === 0
  const loadOfficialMesh = loadOfficialMap && !!formalMeta && !noGridDeclared
  // On static hosts the large mesh competes with the exchange raster. Start
  // it during PNG decoding, so the first terrain preview has the line to itself.
  const layerIndex = formalMeta?.static_layers
  const terrainFetched = !layerIndex || !!formalElevation || !!formalElevationFailure
  const { data: officialMesh, error: officialMeshFailure, isPending: meshPending } = useQuery({
    queryKey: ['cvtMesh', worldName, selectedPlanet, selectedBranch],
    queryFn: () => api.getCvtMesh(worldName!, selectedPlanet, selectedBranch),
    enabled: loadOfficialMesh && terrainFetched,
    retry: false,
  })
  // Imports can write metadata with a planned cell count before the map files
  // exist. Confirm that mismatch against the formal build record.
  const baseAssetFailures = [formalMetaFailure, formalElevationFailure]
  const missingBaseAsset = baseAssetFailures.some(assetMissing)
  const missingMesh = assetMissing(officialMeshFailure)
  const checkImportedMap = !staticMode && !ebm && loadOfficialMap && (missingBaseAsset || missingMesh)
  const mapBuildPlan = useQuery({
    queryKey: buildPlanKey(worldName ?? '', selectedBranch),
    queryFn: () => api.getBuildPlan(worldName!, selectedBranch),
    enabled: checkImportedMap, retry: false, staleTime: 10_000,
  })
  const layers = mapBuildPlan.data?.layers ?? []
  const geology = layers.find(layer => layer.name === 'geological')
  const noFormalMapBuild = checkImportedMap && !!geology && !mapBuildPlan.data?.read_only &&
    geology.freshness_basis !== 'projection' &&
    !layers.some(layer => ['climate', 'ecology', 'civilization'].includes(layer.name) &&
      layer.derived_fresh !== 'absent')
  const checkingImportedGrid = noFormalMapBuild && assetMissing(formalElevationFailure) &&
    loadOfficialMesh && meshPending
  const mapAssetsUnbuilt = noFormalMapBuild && !checkingImportedGrid && assetMissing(formalElevationFailure) &&
    (!officialMeshFailure || missingMesh) && !officialMesh &&
    (!formalMetaFailure || assetMissing(formalMetaFailure)) && !worldPlanetsError && !mapCatalogError
  const checkingMapBuild = (checkImportedMap && mapBuildPlan.isPending) || checkingImportedGrid
  const meshNotBuilt = noGridDeclared || (noFormalMapBuild && missingMesh)
  const cvtMeshError = !ebm && loadOfficialMap && !!officialMeshFailure && !meshNotBuilt &&
    !checkingMapBuild
  const cvtMesh = ebm?.result.mesh ?? (loadOfficialMap ? officialMesh : undefined)
  const { data: plates, isError: officialPlatesError } = useQuery({
    queryKey: ['plates', worldName, selectedPlanet, selectedBranch],
    queryFn: () => api.getPlates(worldName!, selectedPlanet, selectedBranch),
    enabled: loadOfficialMap && Boolean(officialMesh) && (!layerIndex || layerState.layers.plates > 0),
    retry: false,
  })
  const [showPlateMotion, setShowPlateMotion] = useState(true)
  const showPlates = layerState.layers.plates > 0 && !ebm
  const surface = useMemo(() => {
    if (!showPlates || !plates?.some(p => p.surface) || !cvtMesh?.grid) return null
    return nativePlates(plates, cvtMesh.grid.id, plateColors(cvtMesh.cells))
  }, [showPlates, plates, cvtMesh])
  useEffect(() => () => surface?.tex.dispose(), [surface])
  const platePoles = useMemo(() => movingPlates(loadOfficialMap && !ebm ? plates ?? [] : []),
    [loadOfficialMap, ebm, plates])
  const platesError = loadOfficialMap && Boolean(officialMesh) && officialPlatesError
  const mapLoadError = !noOfficialMap && !mapAssetsUnbuilt && (mapCatalogError || worldPlanetsError || cvtMeshError ||
    (loadOfficialMap && baseAssetFailures.some(error => error &&
      !(checkingMapBuild && assetMissing(error)))) || currentElevation?.data === null)
  const publishedMapUnavailable = staticMode && !ebm && project.isSuccess && !browserWorld &&
    !mapCatalogPending && !selectedPlanet && worldPlanetsLoaded
  const emptyMap: EmptyMapState | null = missingPlanet ? 'missingPlanet'
    : noOfficialMap ? browserWorld ? 'needsHeightmap' : 'unbuilt'
    : mapAssetsUnbuilt ? 'unbuilt' : !elevation && (mapLoadError || publishedMapUnavailable) ? 'error' : null

  // A failed native archive cannot be replaced by an earlier world's cell IDs.
  const loadLegacyVoronoi = loadOfficialMap && !!meta && !meta.simulation_grid &&
    (cvtMeshError || cvtMesh === null)
  const { data: voronoi, isPending: voronoiPending } = useQuery({
    queryKey: ['voronoi', worldName, selectedPlanet, selectedBranch],
    queryFn: () => api.getVoronoi(worldName!, selectedPlanet, selectedBranch),
    enabled: loadLegacyVoronoi,
    retry: false,
  })

  const voronoiCells: VoronoiCell[] = useMemo(
    () => cvtMesh?.cells ?? voronoi?.cells ?? [],
    [cvtMesh, voronoi],
  )

  // Phones get half-resolution map textures: 4096×2048 RGBA per layer (terrain,
  // land/sea, coastline, composite target…) exhausts shared GPU memory and can
  // lose the WebGL context.  Browsing at 2048 is visually fine on a phone.
  const desktopLayout = useIsDesktop()
  const meshTextureSize = useMemo(() => {
    const size = meshTextureDimensions(meta)
    // Desktop bakes at the generated 4K budget (or the GPU ceiling); phones keep
    // the 2K memory cap shared with MapViewer's lowMemory path.
    const cap = desktopLayout ? Math.min(4096, maxTextureSize()) : 2048
    if (size.width <= cap || size.width <= 0) return size
    const scale = cap / size.width
    return { width: cap, height: Math.max(1, Math.round(size.height * scale)) }
  }, [meta, desktopLayout])
  const climateTextureSize = useMemo(
    () => climateTextureDimensions(meshTextureSize, desktopLayout, maxTextureSize()),
    [meshTextureSize, desktopLayout],
  )
  const hasMesh = Boolean(cvtMesh?.cells.length)
  const seaLevelM = meta?.sea_level_m ?? 0
  // --- Terrain picture source (?terrain=) ---
  // The elevation truth is an 8192 × 4096 raster (about 270 MB decoded with
  // its picture), so it is offered on the desktop layout only.
  const truthMeta = useOfficialMap ? truthRasterMeta(formalMeta) : null
  const hasCubeSource = useOfficialMap && cubeSources(meta?.cube_terrain, maxTextureSize()).length > 0
  const cubeSatellite = hasCubeSource && !!cvtMesh?.grid && !ebm
  const showingSurface = activeMainLayer === 'satellite' && cubeSatellite
  const awaitingSatellite = !layerParamPresent.current && !explicitLayerChoice.current &&
    loadOfficialMesh && !hasMesh && meshPending && (truthMeta !== null || hasCubeSource)
  const scalarLayer = isScalarLayer(activeMainLayer) ? activeMainLayer : null
  const smoothCube = !!cvtMesh?.grid && !!scalarLayer && downscale
  const cubeMeta = useOfficialMap && !awaitingSatellite && (showingSurface || smoothCube || activeMainLayer === 'terrain' || activeMainLayer === 'landsea')
    ? meta?.cube_terrain : undefined
  const choices = cubeSources(cubeMeta, maxTextureSize()).filter(id => desktopLayout || id !== 'auto')
  const baseSourceOptions = choices.length ? choices
    : terrainSourceOptions(meta, hasMesh, !!elevation, desktopLayout && truthMeta !== null)
  const baseSourceDefault = choices[0] ?? terrainSourceFor(baseSourceOptions, meta, null)
  const requested = searchParams.get('terrain')
  const preferred = requested === 'truth' ? 'native' : requested as BaseSource
  const baseSource = choices.length ? (choices.includes(preferred) ? preferred : baseSourceDefault)
    : terrainSourceFor(baseSourceOptions, meta, requested)
  const cubeTerrain = useCubeTerrain(worldName ?? '', selectedPlanet ?? '', selectedBranch,
    choices.length ? cubeMeta : undefined, seaLevelM,
    baseSource === 'native' || (baseSource === 'auto' && desktopLayout && closeView),
    showingSurface ? cvtMesh : null)
  const terrainSource = terrainBaseFor(baseSource, meta, hasMesh)
  const nativeTheme = cubeTheme(layerState.layers)
  const needsRasterClass = (nativeTheme === 'koppen' || nativeTheme === 'ucc') && (downscale || observedDetail)
  const waitingForCube = !!choices.length && !cubeTerrain.cube && !cubeTerrain.failed
  // Avoid baking a temporary elevation-only picture before the native layers arrive.
  const waitingForMeshPicture = !ebm && loadOfficialMesh && meshPending &&
    (!!scalarLayer || !!nativeTheme || waitingForCube || activeMainLayer === 'satellite' || awaitingSatellite)
  const nativePicture = cvtMesh?.grid && (!!scalarLayer || (nativeTheme ? !needsRasterClass : !!cubeTerrain.cube || waitingForCube))
  // Currents still use the ID raster for their ocean-only particle mask.
  const skipIds = nativePicture && !layerState.layers.currents
  const cellIdMap = useCellIdMap({ cvtMesh: skipIds ? null : cvtMesh ?? null, ...meshTextureSize })
  // A cube world needs no equirectangular truth image to compose the surface.
  const satelliteAvailable = cubeSatellite || (hasMesh && truthMeta !== null)
  const defaultMainLayer = satelliteAvailable ? 'satellite' : 'terrain'
  // When the composer can serve satellite imagery and the URL did not pick a
  // layer, default to it once per planet/branch load.
  useEffect(() => {
    const key = `${worldName ?? ''}:${selectedPlanet}:${selectedBranch ?? ''}`
    if (!satelliteAvailable || layerParamPresent.current || explicitLayerChoice.current ||
      satelliteDefaultApplied.current === key) return
    satelliteDefaultApplied.current = key
    setOfficialLayers(prev => {
      if (activeMainLayerId(prev) !== 'terrain') return prev
      return { ...prev, layers: { ...prev.layers, terrain: 0, satellite: 1 } }
    })
  }, [satelliteAvailable, worldName, selectedPlanet, selectedBranch])
  const paletteOverrideActive = usePaletteStore(st => Object.keys(st.overrides).length > 0)
  // Fine terrain for climate lapse correction: any decoded elevation raster
  // (imported heightmap or the generated exchange raster), not only imports.
  const native = useMemo(() => elevation && meta && elevation.length === elevationDims.w * elevationDims.h ? {
    elevation, width: elevationDims.w, height: elevationDims.h, minM: meta.elevation_min_m, maxM: meta.elevation_max_m, seaLevelM,
  } : null, [elevation, meta, elevationDims, seaLevelM])
  const legacySurface = !cubeSatellite || (cubeTerrain.failed && !cubeTerrain.cube && !!truthMeta)
  const rasterSurface = useSurfacePicture({
    world: worldName ?? '',
    planet: selectedPlanet ?? '',
    branch: selectedBranch,
    mesh: cvtMesh,
    cellIdMap,
    width: meshTextureSize.width,
    height: meshTextureSize.height,
    seaLevelM: meta?.sea_level_m ?? 0,
    // truth.png codes encode the truth's own range, not the mesh elevation range.
    elevMinM: truthRasterMeta(meta)?.minM ?? meta?.elevation_min_m ?? -1,
    elevMaxM: truthRasterMeta(meta)?.maxM ?? meta?.elevation_max_m ?? 1,
    enabled: loadOfficialMap && legacySurface && !nativeTheme && (layerState.layers.satellite > 0 || (!layerIndex && satelliteAvailable && !meta?.cube_terrain)),
    coarseElevation: native,
  })
  // Coarse hypsometric relief from the exchange raster: the first painted stage
  // while a palette override awaits the composer, so loading never shows grey.
  const surfaceTexture = legacySurface ? rasterSurface : null
  const coarseHyps = useMemo(() => {
    if (!legacySurface || !paletteOverrideActive || surfaceTexture || !elevation || elevationDims.w < 2) return null
    const w = 512
    const h = 256
    const color = makeTerrainColor(meta?.elevation_min_m ?? -1, meta?.elevation_max_m ?? 1,
      meta?.sea_level_m ?? 0, DEFAULT_WATER_DEPTH_FACTOR)
    const rgba = new Uint8Array(w * h * 4)
    const fx = elevationDims.w / w
    const fy = elevationDims.h / h
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = elevation[Math.min(elevation.length - 1, Math.round(y * fy) * elevationDims.w + Math.round(x * fx))]
        const c = color(v, v <= (meta?.sea_level_m ?? 0))
        const i = (y * w + x) * 4
        rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2]; rgba[i + 3] = 255
      }
    }
    const tex = new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat)
    tex.flipY = false
    tex.wrapS = THREE.RepeatWrapping
    tex.colorSpace = THREE.SRGBColorSpace
    tex.generateMipmaps = true
    tex.minFilter = THREE.LinearMipmapLinearFilter
    withGlobalAnisotropy(tex)
    tex.needsUpdate = true
    return tex
  }, [legacySurface, paletteOverrideActive, surfaceTexture, elevation, elevationDims.w, elevationDims.h, meta])
  const surfaceBase = surfaceTexture ?? coarseHyps ?? (paletteOverrideActive ? PLACEHOLDER_BASE : null)
  const setBaseSource = useCallback((source: BaseSource) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (source === baseSourceDefault) next.delete('terrain')
      else next.set('terrain', source)
      return next
    }, { replace: true })
  }, [setSearchParams, baseSourceDefault])
  const truthWanted = truthMeta !== null && (
    (activeMainLayer === 'terrain' && baseSource === 'truth') ||
    (activeMainLayer === 'satellite' && legacySurface && hasMesh && hillshade && desktopLayout)
  )
  const { data: truthBase, isLoading: truthLoading, isError: truthError } = useQuery({
    queryKey: ['truthBase', worldName, selectedPlanet, selectedBranch],
    queryFn: async () => {
      if (!truthMeta) throw new Error('This world has no elevation truth')
      const blob = await api.getTruthPngBlob(worldName!, selectedPlanet, selectedBranch)
      if (!blob) throw new Error('No elevation truth was published for this world')
      return decodeTruthBase(blob, truthMeta, meta?.sea_level_m ?? 0, truthTierWidth(truthMeta.width, maxTextureSize()))
    },
    enabled: truthWanted && !!worldName && !!selectedPlanet,
    retry: false,
    staleTime: Infinity,
  })
  const truthImage = useTruthTexture(truthWanted ? truthBase ?? null : null)

  // --- Lighting (?sun=&season=&night=) ---
  const [sunLongitudeDeg, setSunLongitudeDeg] = useState(() => {
    const v = Number(searchParams.get('sun'))
    return Number.isFinite(v) ? v : 0
  })
  const [seasonDeg, setSeasonDeg] = useState(() => {
    const v = Number(searchParams.get('season'))
    return Number.isFinite(v) ? v : 0
  })
  const [dayNightEnabled, setDayNightEnabled] = useState(() => searchParams.get('night') === '1')
  const { enabled: developerMode } = useDeveloperMode()
  const [requestedLights, setNightLights] = useState(() => developerMode && searchParams.get('lights') === '1')
  const nightLights = developerMode ? requestedLights : undefined

  // --- Monthly/UCC climate products ---
  const koppenActive = activeMainLayer === 'koppen'
  const experimental = useExperimentalStore((state) => state.experimental)
  const uccActive = experimental && activeMainLayer === 'ucc'
  const legacyObservation = worldName === 'earth' && selectedPlanet === 'planet_earth' && !selectedBranch &&
    formalMeta?.pipeline_version === 'etopo1-import'
  const koppenProduct = koppenProductFor(formalMeta?.koppen, legacyObservation, !!ebm)
  const observedRaster = koppenActive && koppenProduct.source === 'observed' && koppenProduct.raster
  const observedKoppen = useObservedKoppen(worldName, selectedPlanet, selectedBranch, observedRaster && observedDetail,
    desktopLayout ? undefined : 2048)
  const inspectCell = !cleanMode && (searchParams.has('compare') || selectedCells.size > 0 || (inspectorPinned && lastCell !== null))
  const windsVisible = layerState.layers.winds > 0
  const timeCandidate = isMonthlyLayer(activeMainLayer) ? activeMainLayer : windsVisible ? 'winds' : null
  const monthlyOnly = useMemo(() => needsMonth(timeCandidate, cvtMesh ?? null), [timeCandidate, cvtMesh])
  const monthlyMode = !!timeCandidate && (monthlyOnly || monthlyPreference)
  const demand = climateDownloads(layerIndex, activeMainLayer, windsVisible ? 'winds' : activeColorMode,
    monthlyMode, inspectCell, experimental)
  const loadSettlements = !staticMode || browserWorld || !!saved || searchParams.has('settlement') ||
    layerState.layers.roads > 0 || layerState.layers.shipping > 0 || layerState.layers.districts > 0 || layerState.layers.namingRegions > 0 || layerState.layers.settlements > 0 ||
    (formalMeta != null && (!layerIndex || (layerIndex.settlements && (inspectCell || (dayNightEnabled && nightLights === true)))))
  const { texture: scalarThematic, pending: scalarPending, data: monthlyData, loading: monthlyLoading, failed: monthlyFailed, displayingMonthly } = useMonthlyClimate({
    worldName: loadOfficialMap && officialMesh ? worldName : undefined,
    planetId: selectedPlanet, branch: selectedBranch, month: monthlyMonth,
    trialData: ebm?.result.monthly, enabled: demand.monthly,
    field: scalarLayer,
    monthlyMode, downscale, native, seaLevelM,
    cvtMesh: cvtMesh ?? null, cellIdMap,
    width: meshTextureSize.width, height: meshTextureSize.height,
    outputWidth: climateTextureSize.width, outputHeight: climateTextureSize.height,
    flipHorizontal: false,
  })
  const officialYearly = useYearlyClimate(!ebm && loadOfficialMap && officialMesh ? worldName : undefined,
    selectedPlanet, selectedBranch, demand.yearly)
  const yearlyProduct = ebm ? ebm.result.yearly : officialYearly
  const yearlyData = yearlyProduct && cvtMesh && yearlyProduct.numCells === cvtMesh.cells.length ? yearlyProduct : null
  const classification = uccActive ? 'ucc'
    : koppenProduct.source === 'model' && koppenProduct.same_grid_monthly ? 'koppen' : null
  const basis = useMapDisplaySettings(s => s.koppenBasis)
  const modelKoppen = koppenActive && classification === 'koppen'
  const physical = useQuery({
    queryKey: [...climateInputKey(worldName ?? ''), selectedPlanet, selectedBranch],
    queryFn: () => api.getMapClimateInputs(worldName!, selectedPlanet, selectedBranch),
    enabled: Boolean(modelKoppen && worldName && selectedPlanet && !saved),
    staleTime: 60_000, retry: false,
  })
  // An archived trial must keep its own orbit even if its parent world was edited.
  const input = saved ? saved.metadata.inputs.climate_input : physical.data?.formalInput
  const koppenYearDays = modelKoppen && input?.version === 1
    ? koppenOrbitDays(input.orbitalPeriodS, cvtMesh ?? null, monthlyData) : null
  const local = useMemo(() => basis === 'local' && koppenYearDays && cvtMesh && monthlyData
    ? localKoppenView(cvtMesh, monthlyData, koppenYearDays, seaLevelM) : null,
  [basis, koppenYearDays, cvtMesh, monthlyData, seaLevelM])
  const displayMesh = local?.mesh ?? cvtMesh ?? null
  const displayCells = local?.mesh.cells ?? voronoiCells
  // Reuse already decoded data only. A speculative job must not enable downloads,
  // change the active layer, or expose a busy state on another map.
  const warmKoppen = canWarmKoppen(desktopLayout, navigator) && !!native && !!cvtMesh?.grid &&
    !monthlyLoading && !scalarPending && !waitingForCube && !ebm
  const climateClass = useClimateClassDownscale(classification, (koppenActive || uccActive) && downscale,
    warmKoppen, monthlyData, yearlyData,
    JSON.stringify([worldName, selectedBranch, selectedPlanet]),
    displayMesh, cellIdMap, meshTextureSize.width, meshTextureSize.height, seaLevelM, native,
    climateTextureSize.width, climateTextureSize.height, local?.rainScale)
  const koppenTexture = observedKoppen.texture ?? (koppenActive ? climateClass.texture : null)
  const smoothAvailable = koppenActive || uccActive ? climateClass.available
    : isScalarLayer(activeMainLayer) && Boolean(cvtMesh)
  const uccGrid = useUccLayer(
    experimental && !cvtMesh?.grid ? yearlyData : null, cvtMesh ?? null, cellIdMap,
    meshTextureSize.width, meshTextureSize.height, false,
  )
  const uccTexture = (uccActive ? climateClass.texture : null) ?? uccGrid

  useEffect(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      // A comparison chart can switch layer and month in one click. React Router
      // replaces rather than queues concurrent search-param updates.
      // Only an explicit ?layer= deep link or an explicit panel choice writes the
      // param (satellite included, kept even when it equals the default). The
      // automatic satellite default must not write it: writing the stale initial
      // layer on the meta-arrival commit would race the default flip and pin the
      // wrong layer into the address.
      if (officialMainLayer && (prev.has('layer') || explicitLayerChoice.current)) {
        next.set('layer', officialMainLayer)
      } else next.delete('layer')
      syncLinkedOverlays(next, overlays)
      if (sunLongitudeDeg !== 0) next.set('sun', String(sunLongitudeDeg))
      else next.delete('sun')
      if (seasonDeg !== 0) next.set('season', String(seasonDeg))
      else next.delete('season')
      if (dayNightEnabled) next.set('night', '1')
      else next.delete('night')
      if (nightLights) next.set('lights', '1')
      else next.delete('lights')
      if (officialMonthlyMode) next.set('monthly', '1')
      else next.delete('monthly')
      if (officialMonthlyMode || officialMonth !== 0) next.set('month', String(officialMonth))
      else next.delete('month')
      next.delete('play')
      return next
    }, { replace: true })
  }, [officialMainLayer, defaultMainLayer, overlays, sunLongitudeDeg, seasonDeg, dayNightEnabled, nightLights,
    officialMonthlyMode, officialMonth, setSearchParams])

  // Let focused controls and dialogs consume Escape before dismissing map selections.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.repeat) return
      if (e.target instanceof Element && e.target.closest('dialog[open], [role="dialog"], textarea, select, [contenteditable="true"]')) return
      const key = searchParams.get('clean') === '1' ? 'clean' : 'settlement'
      if (searchParams.has(key)) {
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev)
          next.delete(key)
          return next
        }, { replace: true })
        return
      }
      setSelectedCells(new Set())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [searchParams, setSearchParams])

  // --- Panel state machine ---
  // 0 selected → show hovered cell (null when mouse leaves → planet summary)
  // 1 selected → show that cell (locked, survives mouse leave)
  // >1 selected → show aggregate stats
  const selectedCellData = useMemo(() => {
    if (selectedCells.size === 0) return null
    const id = [...selectedCells][0]
    return displayCells.find((c) => c.id === id) ?? null
  }, [displayCells, selectedCells])

  const hoveredCellData = useMemo(() => {
    if (hoveredCell === null) return null
    return displayCells.find((c) => c.id === hoveredCell) ?? null
  }, [displayCells, hoveredCell])

  const lastCellData = useMemo(() => {
    if (lastCell === null) return null
    return displayCells.find((c) => c.id === lastCell) ?? null
  }, [displayCells, lastCell])

  const pointPlate = useCallback((cell: VoronoiCell | null, position?: { lon: number; lat: number } | null) => {
    if (!cell || !position || !surface) return cell
    const id = surface.pick(position.lon, position.lat)
    return id && id !== cell.plate_id ? { ...cell, plate_id: id } : cell
  }, [surface])
  const inspectorCell = selectedCells.size === 1
    ? pointPlate(selectedCellData, pick?.id === selectedCellData?.id ? pick : null)
    : selectedCells.size > 1
      ? null  // triggers MultiCellStats
      : pointPlate(lastCellData, cursor)

  const selectedCellObjects = useMemo(() => {
    if (selectedCells.size === 0) return undefined
    return [...selectedCells].map((id) => displayCells.find((c) => c.id === id)).filter(Boolean) as VoronoiCell[]
  }, [displayCells, selectedCells])

  // --- Display name / axial tilt / declination ---
  const currentPlanetName = useMemo(() => {
    if (!selectedPlanet) return null
    return bodyByName.get(selectedPlanet)?.name ?? null
  }, [selectedPlanet, bodyByName])
  // Catalog `radius` is in Earth radii (e.g. 1.07); the particle
  // integrator converts m/s to degrees with the planet's own circumference.
  const planetRadiusM = useMemo(() => {
    if (saved) return saved.metadata.inputs.radius_km * 1000
    const r = bodyByName.get(selectedPlanet)?.radius
    return (typeof r === 'number' && r > 0 ? r : 1) * (EARTH_RADIUS_KM * 1000)
  }, [selectedPlanet, bodyByName, saved])
  const axialTiltDeg = useMemo(() => {
    if (ebm) return ebm.result.forcing.axial_tilt_deg
    if (!selectedPlanet) return 0
    return bodyByName.get(selectedPlanet)?.axial_tilt_deg ?? 0
  }, [selectedPlanet, bodyByName, ebm])
  const solarDeclination = solarDeclinationDeg(seasonDeg, axialTiltDeg)

  const queryClient = useQueryClient()
  // Keep the mounted renderer and camera. A decoded PNG can fail even when
  // the fetch succeeded, so explicitly request that blob again in this case.
  const retryMap = async () => {
    if (!worldName) return
    const keys = [
      worldBranchesKey(worldName),
      buildPlanKey(worldName, selectedBranch),
      ['cities', worldName, selectedBranch ?? ''],
      ['planets', worldName, selectedBranch],
      ['astronomy', worldName, selectedBranch],
      catalogQuery(worldName, selectedBranch).queryKey,
      mapMetaQuery(worldName, selectedPlanet, selectedBranch).queryKey,
      elevationQuery(worldName, selectedPlanet, selectedBranch).queryKey,
      ['cvtMesh', worldName, selectedPlanet, selectedBranch],
      ['monthlyClimate', worldName, selectedPlanet, selectedBranch],
      ['settlements', worldName, selectedBranch ?? ''],
    ]
    await Promise.all(keys.map(queryKey => queryClient.refetchQueries({
      queryKey, exact: true, type: 'active',
      predicate: query => query.state.status === 'error' ||
        (queryKey[0] === 'elevationBlob' && currentElevation?.data === null) ||
        (queryKey[0] === 'mapPlanets' && publishedMapUnavailable),
    }, { cancelRefetch: false })))
  }
  // --- Heightmap import (write op; live mode only) ---
  const [importMsg, setImportMsg] = useState<ImportMessage | null>(null)
  const handleImported = useCallback(
    (r: ImportElevationResult) => {
      void queryClient.invalidateQueries({ queryKey: ['mapPlanets', worldName, selectedBranch] })
      for (const key of ['elevationBlob', 'truthBase', 'cubeTerrain', 'voronoi', 'cvtMesh', 'plates', 'mapMeta']) {
        queryClient.invalidateQueries({
          queryKey: [key, worldName, selectedPlanet, selectedBranch],
        })
      }
      const res = t('msg.outputResolution', { w: r.output_resolution[0], h: r.output_resolution[1] })
      const stale = r.stale_layers?.length
        ? t('msg.staleLayers', { layers: r.stale_layers.join(t('msg.listSeparator')) })
        : ''
      setImportMsg({
        ok: true,
        temperatureOrigin: worldName && selectedPlanet ? { world: worldName, planet: selectedPlanet, branch: selectedBranch } : undefined,
        text: t('msg.importedHeightmap', {
          format: r.source_format,
          resolution: res,
          land: `${(r.land_area_fraction * 100).toFixed(1)}%`,
          stale: stale,
        }),
      })
    },
    [queryClient, worldName, selectedPlanet, selectedBranch],
  )

  // A finished import journey hands its result over in router state; show it
  // once, then drop the state so a refresh does not repeat the banner.
  const location = useLocation()
  useEffect(() => {
    const imported = (location.state as ImportedState | null)?.imported
    if (!imported || imported.world !== worldName) return
    handleImported(imported.result)
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null })
  }, [location.state, location.pathname, location.search, worldName, handleImported, navigate])

  // Remember where the author was, so the home page can offer to return.
  useEffect(() => {
    if (!worldName || !selectedPlanet) return
    saveLastWorld({
      world: worldName,
      planetId: selectedPlanet,
      branch: selectedBranch,
      path: `${location.pathname}${location.search}`,
    })
  }, [worldName, selectedPlanet, selectedBranch, location.pathname, location.search])

  return {
    selectedBranch,
    cleanMode, setCleanMode,
    layerState, setLayerState, activeMainLayer, activeColorMode, surfaceTexture, surfaceBase,
    monthlyMode, monthlyOnly, timeLayer: timeTarget(activeMainLayer, windsVisible, monthlyData),
    handleMonthlyModeChange, selectMonth, displayingMonthly,
    downscale, setDownscale, observedDetail, setObservedDetail, smoothAvailable, smoothPending: climateClass.pending || scalarPending,
    observedPending: observedKoppen.pending, observedFailed: observedKoppen.failed,
    koppenObserved: koppenActive && koppenProduct.source === 'observed', koppenObservedRaster: observedRaster,
    particleMode, setParticleMode, hillshade, setHillshade, showCoastlines,
    sunLongitudeDeg, setSunLongitudeDeg, seasonDeg, setSeasonDeg,
    dayNightEnabled, setDayNightEnabled, nightLights, setNightLights, solarDeclination,
    selectedPlanet, mapPlanets, meta, mapLoadError, emptyMap, browserWorld, monthlyFailed, retryMap,
    awaitingNativePicture: waitingForMeshPicture || (showingSurface && waitingForCube) || (!!cvtMesh?.grid && !!scalarLayer && !scalarThematic && monthlyLoading),
    meshLoading: (loadOfficialMesh && meshPending) || (loadLegacyVoronoi && voronoiPending),
    awaitingBuild: !ebm && useOfficialMap && !!elevation && meshNotBuilt,
    bodyByName, currentPlanetName, planetRadiusM, axialTiltDeg,
    platesError, platePoles, nativePlates: surface, showPlateMotion, setShowPlateMotion,
    elevation, elevationDims, elevationBlob, nativeTerrain: native, satelliteAvailable,
    terrainSource, baseSource, baseSourceOptions, setBaseSource, cubeTerrain,
    truthRaster: truthWanted ? truthBase?.raster ?? null : null, truthImage,
    truthPending: truthWanted && truthLoading, truthFailed: truthWanted && truthError,
    meshTextureSize, climateTextureSize,
    cvtMesh: displayMesh, voronoiCells: displayCells, cellIdMap, koppenYearDays,
    scalarThematic, koppenTexture, monthlyData, monthlyLoading, monthlyMonth, yearlyData, uccTexture, loadSettlements,
    hasUcc: !!uccTexture || !!(experimental && cvtMesh?.grid && yearlyData?.uccThermal && yearlyData.uccSupply),
    cursor, setCursor, hoveredCell, handleCellHover, lastCell, selectedCells,
    selectCell, clearSelection,
    selectedCellData, hoveredCellData: pointPlate(hoveredCellData, cursor), inspectorCell, selectedCellObjects,
    importMsg, setImportMsg, handleImported,
  }
}
