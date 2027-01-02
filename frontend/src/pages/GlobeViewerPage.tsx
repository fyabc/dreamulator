import { useComparison } from '../viewers/map/useComparison'
import ComparisonPanel, { AddComparison } from '../components/map/ComparisonPanel'
import ComparisonPins from '../components/map/ComparisonPins'
/**
 * GlobeViewerPage — 3D 球面地形可视化.
 *
 * Route: /worlds/:worldName/globe/:planetId
 *
 * Shared posture (layers / branch / lighting / monthly climate / cell
 * selection) lives in usePlanetViewState — this page adds the 3D renderer
 * (R3F sphere + orbit controls + spin + stellar transition) and the 3D
 * wind/current arrow overlays.  Layout mirrors MapViewerPage:
 *   left panel (layers) · centre (globe) · right panel (inspector)
 */
import { cubeCellId } from '../viewers/map/cubeProjection'
import { usePlateTrial } from '../components/map/usePlateTrial'
import { useMigration } from '../components/map/useMigration'
import RiverOverlay from '../components/map/RiverOverlay'
import NetworkOverlay from '../components/map/NetworkOverlay'
import MigrationOverlay from '../components/map/MigrationOverlay'

import { useParams, useSearchParams, Link, useNavigate } from 'react-router-dom'
import { useState, useMemo, useCallback, useRef, useEffect } from 'react'
import useIsDesktop from '../hooks/useIsDesktop'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import GlobeViewer, { type GlobeVertex, type GlobeRegion, type GlobeRegionFlight } from '../viewers/GlobeViewer'
import MapStatusBar from '../components/map/MapStatusBar'
import MapLayerPanel from '../components/map/MapLayerPanel'
import { activeMainLayerId } from '../components/map/layerStateInit'
import MapCellInspector, { MobileCellCard } from '../components/map/MapCellInspector'
import SettlementInspector from '../components/map/SettlementInspector'
import NamingLegend from '../components/map/NamingLegend'
import SettlementLegend from '../components/map/SettlementLegend'
import SettlementLayerControls from '../components/map/SettlementLayerControls'
import GlobeSettlementOverlay from '../components/map/GlobeSettlementOverlay'
import { useMapDisplaySettings } from '../stores/mapDisplaySettings'
import { settlementCell, settlementsByCell, settlementTierRank } from '../viewers/map/settlementLayer'
import { useGlobalWater } from '../viewers/map/globalWater'
import { useNetwork, useSettlements } from '../viewers/map/useSettlements'
import useSettlementDeepLink from '../viewers/map/useSettlementDeepLink'
import type { SettlementFunction } from '../api/settlements'
import { GlobalMapInspector } from '../components/map/MapInspectorFields'
import { useNightLighting } from '../viewers/map/nightLights'
import SunControl from '../components/map/SunControl'
import { MapTimeControl } from '../components/map/TimeControl'
import { FormalMapViewControls } from '../components/map/MapFieldSelect'
import ClimateLegend from '../components/map/ClimateLegend'
import RegionWindowPanel from '../components/map/RegionWindowPanel'
import AtlasIcon from '../components/AtlasIcon'
import MapTopStatusBar from '../components/map/MapTopStatusBar'
import MapDataLoading from '../components/map/MapDataLoading'
import { HeightmapOnlyNotice, MapEmptyState, MapRecoveryNotice } from '../components/map/MapEmptyState'
import WorldContextSlot from '../components/map/WorldContextSlot'
import { MapLayerDrawer, MapWorkbenchToolbar } from '../components/map/MapWorkbenchToolbar'
import { MapPanelExpandButtons, MapPanelHeader } from '../components/map/MapPanelCollapse'
import { CleanModeButton, CleanModeExitButton } from '../components/map/CleanModeControls'
import { useInspectorPreference, useMapPanelCollapse } from '../hooks/useMapPanelCollapse'
import useGPUTerrain from '../viewers/map/useGPUTerrain'
import { useMapTemperatureTrial } from '../viewers/map/useTemperatureTrialPreview'
import { useMapDisplayLayers } from '../viewers/map/useMapDisplayLayers'
import { EpsCellClimate, EpsMapReadings, EpsMapViewControls } from '../components/map/OurEpsDemo'
import { useEpsMapSource } from '../viewers/map/useEpsMapSource'
import { useEpsDemoMap } from '../viewers/map/useEpsDemoMap'
import useRafCoalesced from '../viewers/map/useRafCoalesced'
import type { PointProjector } from '../viewers/map/types'
import { normalisedToMeters } from '../viewers/map/utils/mapCoords'
import GlobeCurrentArrows from '../components/map/GlobeCurrentArrows'
import MapWindArrows from '../components/map/MapWindArrows'
import FlowParticles from '../components/map/FlowParticles'
import ImportElevationButton from '../components/map/ImportElevationButton'
import { useMeasurement } from '../viewers/map/useMeasurement'
import { MeasureButton, MeasurementPanel } from '../components/map/MeasurementPanel'
import { MeasurementOverlay } from '../components/map/MeasurementOverlay'
import MapExportButton from '../components/map/MapExportButton'
import LayerSourceSelect from '../components/map/LayerSourceSelect'
import { useLayerSource } from '../hooks/useLayerSource'
import GeographyRasterButton from '../components/map/GeographyRasterButton'
import PlateMotionArrows from '../components/map/PlateMotionArrows'
import { usePlanetViewState } from '../viewers/map/usePlanetViewState'
import { encodeRegionWindow, readRegionBoundary, readRegionWindow, REGION_WINDOW_PARAM } from '../viewers/map/regionWindow'
import { bodySwitchQuery } from '../viewers/map/bodySwitch'
import { terrainPicture } from '../viewers/map/layerSource'
import { computeRegionWindowForZoom, REGION_ENTRY_ZOOM } from '../viewers/map/crossScaleZoom'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { savedGlobeRegion } from '../viewers/map/utils/globeRegionDetail'
import { isStaticMode } from '../api/mode'
import { openProjectRaster } from '../projects/elevationProject'
import { getProject, projectKey, worldDataPath } from '../projects/projectStore'

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function GlobeViewerPage() {
  const { worldName, planetId } = useParams<{ worldName: string; planetId?: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { t } = useTranslation('map')
  const desktopLayout = useIsDesktop()

  const trial = useMapTemperatureTrial()
  const { epsDemo } = trial
  const preference = useInspectorPreference()
  const [globeZoom, setGlobeZoom] = useState(2.8)
  const vs = usePlanetViewState(worldName, planetId, 'globe', trial.ebm, preference.preference === 'pinned', globeZoom < 1.85)
  const {
    selectedBranch,
    cleanMode, setCleanMode,
    layerState, setLayerState, activeMainLayer,
    monthlyMode, handleMonthlyModeChange, selectMonth, displayingMonthly,
    particleMode, hillshade, showCoastlines,
    sunLongitudeDeg, setSunLongitudeDeg, seasonDeg, setSeasonDeg,
    dayNightEnabled, setDayNightEnabled, solarDeclination, axialTiltDeg,
    selectedPlanet, mapPlanets, meta, mapLoadError, emptyMap, awaitingBuild,
    bodyByName, planetRadiusM,
    elevation, elevationDims, cvtMesh, voronoiCells, cellIdMap, terrainSource, meshTextureSize,
    scalarThematic, koppenTexture, monthlyData, monthlyLoading, monthlyMonth, yearlyData, uccTexture,
    cursor, setCursor, handleCellHover, selectedCells,
    selectCell, clearSelection,
    hoveredCell, hoveredCellData, inspectorCell, selectedCellData, selectedCellObjects,
    importMsg, setImportMsg, handleImported,
  } = vs
  const epsMap = useEpsDemoMap(epsDemo)
  useEpsMapSource(trial.registerEpsSource, vs, worldName)
  const settlementsQuery = useSettlements(worldName, selectedBranch, vs.loadSettlements || trial.climateLabOpen,
    cvtMesh ? cvtMesh.grid?.id ?? null : undefined)
  const settlementDoc = settlementsQuery.data ?? null
  const lights = useNightLighting(worldName, vs, settlementsQuery)
  const settlementCount = settlementDoc?.settlements.length ?? 0
  const settlementMinTier = useMapDisplaySettings((state) => state.settlementMinTier)
  const settlementMinTierRank = settlementTierRank(settlementMinTier)
  const settlementFunctions = useMapDisplaySettings((state) => state.settlementFunctions)
  const settlementLabels = useMapDisplaySettings((state) => state.settlementLabels)
  const settlementByCell = useMemo(() => settlementsByCell(settlementDoc, selectedPlanet, cvtMesh?.grid),
    [settlementDoc, selectedPlanet, cvtMesh?.grid])
  const display = useMapDisplayLayers(trial, layerState, setLayerState, cvtMesh, monthlyData,
    vs.hasUcc, Boolean(vs.satelliteAvailable && !trial.ebm), settlementCount > 0, trial.ebm ? undefined : vs.meta?.static_layers,
    Boolean(settlementDoc?.naming?.regions?.length), Boolean(settlementDoc?.grid?.network_key && settlementDoc.planet.id === selectedPlanet),
    Boolean(settlementDoc?.grid?.shipping_routes && settlementDoc.planet.id === selectedPlanet),
    Boolean(!trial.ebm && meta?.water_overview && meta.radius_km))
  const waterScene = useGlobalWater(worldName, selectedPlanet, selectedBranch,
    display.available.has('rivers') ? meta : null, display.state.layers, settlementDoc)
  const network = useNetwork(worldName, selectedBranch, settlementDoc?.planet.id === selectedPlanet
    ? settlementDoc?.grid?.network_key : null, display.state.layers)
  const { state: displayState, onChange: changeDisplayLayers } = display
  const enableSettlementLayer = useCallback(() => {
    if ((displayState.layers.settlements ?? 0) > 0) return
    changeDisplayLayers({ ...displayState, layers: { ...displayState.layers, settlements: 1 } })
  }, [displayState, changeDisplayLayers])
  const {
    selectedSettlement, hoveredSettlement, setHoveredSettlement, selectSettlement, focusPoint,
    missingSettlement, dismissMissingSettlement,
  } = useSettlementDeepLink({
    worldName,
    planet: selectedPlanet,
    branch: selectedBranch,
    document: settlementDoc,
    settlementsReady: settlementsQuery.isSuccess,
    settlementsOpacity: displayState.layers.settlements ?? 0,
    enableSettlementLayer,
  })
  const settlementLegendFunctions = settlementDoc
    ? Object.keys(settlementDoc.summary.by_function).filter((fn) => settlementFunctions.includes(fn as SettlementFunction))
    : undefined
  const renderParticles = particleMode && !epsDemo && display.state.layers.windSpeed <= 0

  // Auto spin (?spin=1): slow continuous orbit for recording.  Independent of
  // clean mode so ?clean=1&spin=1 is the standard recording posture.
  const autoSpin = searchParams.get('spin') === '1'
  const setAutoSpin = (v: boolean) => {
    // The URL is the source of truth; navigate with the param toggled.
    const next = new URLSearchParams(searchParams)
    if (v) next.set('spin', '1')
    else next.delete('spin')
    navigate(`?${next.toString()}`, { replace: true })
  }

  // Stable empty set — clean mode suppresses hover/selection highlights without
  // changing cell-picking state underneath.
  const emptySelection = useMemo(() => new Set<number>(), [])
  const rawWindow = searchParams.get(REGION_WINDOW_PARAM)
  const regionBoundary = useMemo(() => readRegionBoundary(rawWindow, planetRadiusM / 1000),
    [rawWindow, planetRadiusM])
  const regionFocus = useMemo(() => readRegionWindow(rawWindow, planetRadiusM / 1000), [rawWindow, planetRadiusM])
  const [regionMoveRevision, setRegionMoveRevision] = useState(0)
  const [regionPicking, setRegionPicking] = useState(false)
  const [regionPickedPoint, setRegionPickedPoint] = useState<{ lon: number; lat: number } | null>(null)
  const globeToStellar = useCrossScaleZoomStore((s) => s.globeToStellar)
  const globeToRegion = useCrossScaleZoomStore((s) => s.globeToRegion)
  const pickRegionPoint = (lon: number, lat: number) =>
    setRegionPickedPoint({ lon: Math.round(lon * 100) / 100, lat: Math.round(lat * 100) / 100 })
  const handleZoomInPastMin = useCallback((center: { lon: number; lat: number }) => {
    if (!worldName || !selectedPlanet) return
    const radiusKm = planetRadiusM / 1000
    const nextWindow = computeRegionWindowForZoom(center, radiusKm, REGION_ENTRY_ZOOM)
    const encoded = encodeRegionWindow(nextWindow)
    const params = new URLSearchParams({
      world: worldName,
      planet: selectedPlanet,
      radius: String(radiusKm),
      view: 'globe',
      [REGION_WINDOW_PARAM]: encoded,
    })
    if (selectedBranch) params.set('branch', selectedBranch)
    if (cleanMode) params.set('clean', '1')
    const climateResult = searchParams.get('climateResult')
    if (climateResult) params.set('climateResult', climateResult)
    const returnParams = new URLSearchParams(searchParams)
    returnParams.set(REGION_WINDOW_PARAM, encoded)
    const regionReturn = `/worlds/${encodeURIComponent(worldName)}/globe/${encodeURIComponent(selectedPlanet)}?${returnParams}`
    navigate(`/packs?${params}`, { state: { regionReturn } })
  }, [worldName, selectedPlanet, planetRadiusM, selectedBranch, searchParams, navigate])
  const scalePreview = searchParams.get('zoomPreview') === '1' && !cleanMode
  const [regionFlight, setRegionFlight] = useState<GlobeRegionFlight | null>(null)
  const detailEnabled = isStaticMode() && scalePreview && activeMainLayer === 'terrain' && !!worldName && !!selectedPlanet && !!regionFocus
  const savedWorld = useQuery({ queryKey: projectKey(worldName ?? ''), queryFn: () => getProject(worldName!), enabled: detailEnabled, retry: false })
  const savedDetail = detailEnabled ? savedGlobeRegion(savedWorld.data, {
    world: worldName!, planet: selectedPlanet!, branch: selectedBranch, radiusKm: planetRadiusM / 1000, selection: regionFocus!,
  }) : null
  const detail = useQuery({ queryKey: [...projectKey(worldName ?? ''), 'globe-detail', savedDetail?.result.id],
    queryFn: async () => ({ raster: await openProjectRaster(savedDetail!.result), frame: savedDetail!.frame }),
    enabled: savedDetail !== null, gcTime: 0, retry: false })
  const regionDetail = savedDetail ? detail.data : null

  const globeProjectRef = useRef<((lon: number, lat: number) => { x: number; y: number; edgeFade: number; zoomScale: number; ex: number; ey: number; nx: number; ny: number } | null) | null>(null)
  const globePointProjectRef = useRef<PointProjector | null>(null)
  const roadDetail = globeZoom > 2.25 ? 'overview' : globeZoom > 1.65 ? 'regional' : 'local'
  const [viewResetRevision, setViewResetRevision] = useState(0)

  const elevMin = meta?.elevation_min_m ?? -11000
  const elevMax = meta?.elevation_max_m ?? 9000
  const seaLevel = meta?.sea_level_m ?? 0

  // --- GPU texture ---
  // Opacity sliders fire many events per frame; coalesce so the composite
  // pass (and any data-driven re-bake) runs at most once per animation frame.
  const effectiveLayers = useMemo(
    () => ({ ...display.state.layers, coastlines: showCoastlines ? 1 : 0 }),
    [display.state.layers, showCoastlines],
  )
  const renderLayers = useRafCoalesced(effectiveLayers)
  const { baseImage, readout, terrainRange } = terrainPicture(vs, vs.surfaceBase)
  const layerSource = useLayerSource(vs, display, epsDemo, epsMap)

  const cube = epsDemo ? null : vs.cubeTerrain.cube
  const { texture: terrainTexture, renderComposite, directCube } = useGPUTerrain({
    elevation: vs.awaitingNativePicture ? null : elevation,
    width: elevationDims.w, height: elevationDims.h,
    terrainSource, meshWidth: meshTextureSize.width, meshHeight: meshTextureSize.height,
    seaLevel, elevMinM: elevMin, elevMaxM: elevMax,
    layers: renderLayers,
    cvtMesh,
    nativePlates: vs.nativePlates,
    cellIdMap, yearlyData,
    scalarThematic: epsDemo ? epsMap.thematic : scalarThematic,
    namingRegions: settlementDoc?.naming?.regions,
    sitingWater: settlementDoc?.planet.id === selectedPlanet ? settlementDoc.sitingWater : undefined,
    koppenTexture: epsDemo ? epsMap.koppenTexture : koppenTexture,
    uccTexture,
    flipHorizontal: false,
    lowMemory: !desktopLayout,
    baseImage,
    hillshade,
    reliefRaster: readout, cube,
  })

  const renderGlobe = useCallback((renderer: Parameters<typeof renderComposite>[0]) => {
    renderComposite(renderer)
    epsMap.reportGlobeFrame()
  }, [renderComposite, epsMap.reportGlobeFrame])

  // useGPUTerrain returns a 1px placeholder DataTexture before the real
  // terrain bake completes.  Passing it to GlobeViewer would mount the
  // Canvas early (black globe with gridlines), and the later material
  // swap when the 4096px texture arrives would fail (needsUpdate consumed
  // by the placeholder).  Keep the loading UI until the real texture lands.
  const displayTexture = useMemo(() => {
    if (terrainTexture) {
      const w = (terrainTexture.image as any)?.width ?? 0
      if (w <= 1) return null  // placeholder — stay in loading state
      terrainTexture.needsUpdate = true
      // Signal the performance observer that the real texture is ready.
      import('../utils/perf').then(({ mark }) => mark('first-paint-end'))
    }
    return terrainTexture
  }, [terrainTexture])

  // A layer may briefly have no texture while its worker runs. Keep the
  // existing canvas and orbit controls alive for the same view.
  const viewKey = JSON.stringify([worldName, selectedBranch, selectedPlanet, desktopLayout])
  const [paintedView, setPaintedView] = useState<string | null>(null)
  const painted = paintedView === viewKey
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    if (displayTexture) { setWaiting(false); return }
    const timer = window.setTimeout(() => setWaiting(true), 250)
    return () => window.clearTimeout(timer)
  }, [displayTexture])

  // --- KD-tree ---

  // --- CVT mesh data for polygon highlights ---
  const globeVertices = useMemo<GlobeVertex[] | undefined>(() => cvtMesh?.vertices, [cvtMesh])
  const globeRegions = useMemo<GlobeRegion[] | undefined>(() => cvtMesh?.regions, [cvtMesh])
  // --- Handlers ---

  /** Pick cube cells directly. Legacy sites use the rendered ID texture. */
  const cellAtLonLat = useCallback((lon: number, lat: number): number => {
    if (cvtMesh?.grid) return cubeCellId(cvtMesh.grid, lon, lat)
    if (!cellIdMap || meshTextureSize.width < 2 || meshTextureSize.height < 2) return -1
    const px = Math.max(0, Math.min(meshTextureSize.width - 1,
      Math.round(((lon + 180) / 360) * (meshTextureSize.width - 1))))
    const py = Math.max(0, Math.min(meshTextureSize.height - 1,
      Math.round(((90 - lat) / 180) * (meshTextureSize.height - 1))))
    const id = cellIdMap[py * meshTextureSize.width + px]
    return id === 0xffffffff ? -1 : id
  }, [cvtMesh, cellIdMap, meshTextureSize.width, meshTextureSize.height])

  const handleCellHoverLonLat = useCallback((lon: number, lat: number) => {
    // Readouts sample the elevation truth while it is the terrain source.
    const mapW = readout?.width ?? elevationDims.w
    const mapH = readout?.height ?? elevationDims.h
    const minM = cube?.minM ?? readout?.minM ?? elevMin
    const maxM = cube?.maxM ?? readout?.maxM ?? elevMax
    const px = Math.floor((((lon + 180) % 360 + 360) % 360) / 360 * mapW)
    const py = Math.min(mapH - 1, Math.floor(((90 - lat) / 180) * mapH))
    const source = readout?.data ?? elevation
    const elev = cube ? cube.at(lon, lat) : source
      ? (source[Math.max(0, Math.min(mapH - 1, py)) * mapW + Math.max(0, Math.min(mapW - 1, px))] ?? 0)
      : 0

    const cellId = cellAtLonLat(lon, lat)
    if (cellId >= 0) {
      handleCellHover(cellId)
      // The truth picture is read per pixel; the cell mean stands in for the bakes.
      const meshElev = !cube && !readout && terrainSource === 'mesh' ? voronoiCells[cellId]?.elevation : undefined
      setCursor({
        lon: Math.round(lon * 100) / 100,
        lat: Math.round(lat * 100) / 100,
        elevation: meshElev == null ? elev : (meshElev - minM) / (maxM - minM || 1),
        elevationM: meshElev != null ? Math.round(meshElev) : Math.round(normalisedToMeters(elev, minM, maxM)),
        pixelX: px,
        pixelY: py,
      })
    } else {
      handleCellHover(null)
      setCursor({
        lon: Math.round(lon * 100) / 100,
        lat: Math.round(lat * 100) / 100,
        elevation: elev,
        elevationM: Math.round(normalisedToMeters(elev, minM, maxM)),
        pixelX: px,
        pixelY: py,
      })
    }
  }, [elevation, elevationDims, elevMin, elevMax, cube, readout, cellAtLonLat, voronoiCells, terrainSource, handleCellHover, setCursor])

  const comparison = useComparison(worldName ?? '', vs, false,
    !cleanMode && !epsDemo && !trial.ebm && !trial.open && !regionPicking && !searchParams.has('climateResult'),
    settlementDoc, selectedSettlement)
  const tool = useMeasurement(worldName ?? '', vs, !cleanMode && !regionPicking && !trial.open && !comparison.pair)
  const measuring = !!tool.path
  const inspectingPath = !!comparison.pair || measuring
  const toolPanel = measuring ? <MeasurementPanel tool={tool} /> : comparison.pair && <ComparisonPanel comparison={comparison} vs={vs} flat={false} mobile={!desktopLayout} />
  const handleCellClickLonLat = useCallback((lon: number, lat: number, ctrlKey: boolean) => {
    if (!cvtMesh?.grid && !cellIdMap) {
      if (epsDemo) handleCellHoverLonLat(lon, lat)
      return
    }
    const cellId = cellAtLonLat(lon, lat)
    if (cellId < 0) return
    comparison.click(cellId, ctrlKey, { lon, lat })
  }, [cvtMesh?.grid, cellIdMap, cellAtLonLat, comparison.click, epsDemo, handleCellHoverLonLat])

  // --- URLs ---
  const branchQS = selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : ''
  const stellarQS = `${branchQS}${branchQS ? '&' : '?'}focus=${encodeURIComponent(selectedPlanet)}`
  // Forward current lighting (sun/season) + branch when switching to the 2D map.
  const mapQS = searchParams.toString() ? `?${searchParams.toString()}` : ''
  const handleTransition = useCallback(() => {
    const params = new URLSearchParams()
    if (selectedBranch) params.set('branch', selectedBranch)
    if (selectedPlanet) params.set('focus', selectedPlanet)
    params.set('focusMode', 'close-up')
    if (cleanMode) params.set('clean', '1')
    navigate(`/worlds/${worldName}/viewer3d?${params.toString()}`)
  }, [navigate, worldName, selectedBranch, selectedPlanet, cleanMode])
  const selectBody = useCallback((id: string) => {
    if (!worldName) return
    navigate(`/worlds/${worldName}/globe/${id}${bodySwitchQuery(searchParams)}`)
  }, [worldName, searchParams, navigate])

  // --- Mobile panel state ---
  const [leftPanelOpen, setLeftPanelOpen] = useState(false)
  const trialReady = Boolean(worldName && selectedPlanet && meta && elevation)
  const openClimate = () => {
    setLeftPanelOpen(false)
    trial.openClimateLab()
  }

  // --- Render ---
  const geology = usePlateTrial(vs, trial.climateLabOpen, !!trial.ebm || !!epsDemo || regionPicking)
  const migration = useMigration(vs, settlementDoc, regionPicking, trial)
  const currentPlanet = selectedPlanet ? bodyByName.get(selectedPlanet) : undefined
  const showTimeControl = !!vs.timeLayer
  const { leftPanelCollapsed, setLeftPanelCollapsed, inspector, placeInspector } = useMapPanelCollapse(
    selectedCells.size > 0 || Boolean(selectedSettlement), showTimeControl || Boolean(epsDemo || trial.ebm), preference,
  )
  const showLayerButton = leftPanelCollapsed && !trial.parametersOpen
  const loading = <MapDataLoading view={vs} painted={painted && !waiting} globe
    clean={cleanMode} layerButton={desktopLayout && showLayerButton} />
  if (!worldName) {
    return <div className="flex items-center justify-center h-full text-gray-500">{t('status.noWorldOrPlanet')}</div>
  }

  const epsPoint = selectedCells.size === 1 ? selectedCellData : cursor
  const group = inspectorCell ? settlementByCell.get(inspectorCell.id) : null
  const cellSettlement = group?.find(r => r.id === selectedSettlement?.id) ?? group?.[0] ?? null
  const panelSettlement = selectedCells.size === 1 ? cellSettlement : hoveredSettlement ?? cellSettlement
  const inspection = <div className="space-y-3">
    <AddComparison comparison={comparison} />
    {epsDemo && <EpsMapReadings trial={epsDemo} sampleTemperature={epsMap.sampleTemperature} sampleHydrology={epsMap.sampleHydrology}
      sampleDiagnostic={epsMap.sampleDiagnostic} koppenYear={epsMap.koppenYear} point={epsPoint} />}
    {!epsDemo && showTimeControl && <div className="border-b border-space-border pb-3">
      <MapTimeControl mesh={cvtMesh}
        layer={vs.timeLayer} monthlyOnly={vs.monthlyOnly}
        monthlyData={monthlyData} loading={monthlyLoading} monthlyMode={monthlyMode} cell={inspectorCell}
        onMonthlyModeChange={handleMonthlyModeChange} monthIndex={monthlyMonth} onSelectMonth={selectMonth} />
    </div>}
    {selectedSettlement && settlementDoc && (
      <SettlementInspector
        record={selectedSettlement}
        network={network}
        neighbors={settlementByCell.get(settlementCell(selectedSettlement, cvtMesh?.grid))}
        onLocate={record => selectSettlement(record, true)}
        document={settlementDoc}
        onClose={() => selectSettlement(null)}
        onSelectCell={(cellId) => selectCell(cellId, false)}
        worldName={worldName}
        planet={selectedPlanet}
        branch={selectedBranch}
      />
    )}
    <MapCellInspector trialMode={Boolean(epsDemo)} cursor={cursor} showKoppenBasis={!epsDemo && vs.koppenYearDays != null}
    climateDetails={epsDemo && epsPoint
      ? terrainLand => <EpsCellClimate trial={epsDemo} terrainLand={terrainLand} point={epsPoint}
          sampleTemperature={epsMap.sampleTemperature} sampleHydrology={epsMap.sampleHydrology}
          sampleDiagnostic={epsMap.sampleDiagnostic} sampleSeasonal={epsMap.sampleSeasonal}
          koppen={epsMap.sampleKoppen(epsPoint.lat, epsPoint.lon)} /> : undefined}
    cell={inspectorCell} cvtMesh={cvtMesh} planetName={currentPlanet?.name ?? selectedPlanet} selectedCells={selectedCellObjects}
    activeColorMode={epsDemo ? display.trialInspectionLayer : vs.activeColorMode} monthlyMode={monthlyMode} monthIndex={monthlyMonth}
    monthlyData={monthlyData} yearlyData={yearlyData} isEarth={worldName === 'earth'} seaLevelM={meta?.sea_level_m}
    settlement={panelSettlement} />
  </div>
  const visiblePoles = !geology.overlay && display.state.layers.plates > 0 && vs.showPlateMotion && vs.platePoles.size
    ? vs.platePoles : undefined
  const layers = <MapLayerPanel state={display.state} onChange={display.onChange} available={display.available} isEarth={worldName === 'earth'}
    monthlyMode={!epsDemo && monthlyMode} monthlyData={epsDemo ? null : monthlyData}
    epsPreview={Boolean(epsDemo)}
    epsKoppenAvailable={Boolean(epsDemo?.koppenYear)}
    windSpeedMonthlyOnly={display.windSpeedMonthlyOnly} windParticles={renderParticles}
    temperaturePeriodLabel={epsDemo ? t(`playground:epsPreview.${epsDemo.period}`) : undefined}
    monthIndex={monthlyMonth} onMonthlyModeChange={handleMonthlyModeChange}
    plateMotion={vs.platePoles.size ? { enabled: vs.showPlateMotion, onChange: vs.setShowPlateMotion } : undefined}
    toggleControls={(id, disabled) => id === 'settlements' ? <SettlementLayerControls
      disabled={disabled} records={settlementDoc?.settlements}
      water={settlementDoc?.planet.id === selectedPlanet ? settlementDoc.sitingWater : undefined}
      sitingRivers={waterScene.sitingRivers}
      waterChanged={settlementDoc?.water_update_available} onLocate={record => selectSettlement(record, true)} /> : null} />
  const legend = (inline = false) => !cleanMode && displayTexture && <>
    <ClimateLegend inline={inline} layer={activeMainLayerId(display.state)} mesh={cvtMesh}
      eps={epsDemo ? { period: epsDemo.period, field: epsDemo.mapField,
        seaLevelPressurePa: epsDemo.runEnvironment?.forcing.seaLevelPressurePa } : undefined} displayingMonthly={!epsDemo && displayingMonthly} monthlyMode={!epsDemo && monthlyMode} monthlyData={monthlyData} monthlyLoading={monthlyLoading} monthlyFailed={vs.monthlyFailed}
      monthIndex={monthlyMonth} yearlyData={yearlyData} meta={meta} terrainRange={terrainRange} />
    {display.state.layers.namingRegions > 0 && <NamingLegend regions={settlementDoc?.naming?.regions} inline={inline} />}
    {(display.state.layers.settlements ?? 0) > 0 && (
      <SettlementLegend inline={inline} functions={settlementLegendFunctions} />
    )}
  </>

  const flowOverlays = (
    <>
      {renderParticles ? (
        <>
          <FlowParticles
            projectRef={globePointProjectRef}
            kind="current"
            cells={voronoiCells}
            opacity={display.state.layers.currents ?? 0}
            planetRadiusM={planetRadiusM}
            cellIdMap={cellIdMap}
            meshWidth={meshTextureSize.width}
            meshHeight={meshTextureSize.height}
          />
          <FlowParticles
            projectRef={globePointProjectRef}
            kind="wind"
            cells={epsDemo ? epsMap.cells : voronoiCells}
            opacity={display.state.layers.winds ?? 0}
            monthlyWindEast={!epsDemo && monthlyMode ? monthlyData?.windEastMonthly ?? null : null}
            monthlyWindNorth={!epsDemo && monthlyMode ? monthlyData?.windNorthMonthly ?? null : null}
            month={monthlyMonth}
            planetRadiusM={planetRadiusM}
          />
        </>
      ) : (
        <>
          <GlobeCurrentArrows
            projectRef={globeProjectRef}
            voronoiCells={voronoiCells}
            currentOpacity={display.state.layers.currents ?? 0}
          />
          <MapWindArrows
            projectRef={globeProjectRef}
            voronoiCells={epsDemo ? epsMap.cells : voronoiCells}
            modelGridColumns={epsMap.windGridColumns} fixedScale
            windOpacity={display.state.layers.winds ?? 0}
            monthlyWindEast={!epsDemo && monthlyMode ? monthlyData?.windEastMonthly ?? null : null}
            monthlyWindNorth={!epsDemo && monthlyMode ? monthlyData?.windNorthMonthly ?? null : null}
            month={monthlyMonth} months={monthlyData?.months}
          />
        </>
      )}
      <GlobeCurrentArrows
        projectRef={globeProjectRef}
        voronoiCells={voronoiCells}
        currentOpacity={display.state.layers.currentError ?? 0}
        deviation
      />
      <MapWindArrows
        projectRef={globeProjectRef}
        voronoiCells={voronoiCells}
        windOpacity={display.state.layers.windError ?? 0}
        deviation
      />
    </>
  )

  return (
    <div className={cleanMode
      ? 'fixed inset-0 z-40 flex flex-col bg-[#030308]'
      : 'atlas-workbench flex flex-col'}>
      {migration.panel}
      {geology.panel}
      <WorldContextSlot>
        {worldName && selectedPlanet && <MapTopStatusBar key={selectedBranch ?? 'root'} world={worldName} branch={selectedBranch}
          planet={selectedPlanet} resultReady={trialReady} browserWorld={Boolean(meta?.browser_heightmap)} browserOwned={vs.browserWorld}
          awaitingBuild={awaitingBuild} results={trial.results} onBuilt={() => trial.results.select('base')} />}
      </WorldContextSlot>
      {!cleanMode && (
      <MapWorkbenchToolbar title={currentPlanet?.name ?? selectedPlanet ?? t('title.globe')} view="globe"
        climateLab={trialReady ? { open: trial.climateLabOpen, toggle: trial.climateLabOpen ? trial.closeClimateLab : openClimate } : undefined}
        bodies={mapPlanets?.length && selectedPlanet ? { planets: mapPlanets, selected: selectedPlanet,
          nameOf: id => bodyByName.get(id)?.name ?? id, onSelect: selectBody } : undefined}
        layerSource={<LayerSourceSelect model={layerSource} />}
        backTo={(!meta?.browser_heightmap && searchParams.has('climateResult')) ? worldDataPath(worldName, selectedBranch) :
          `/worlds/${worldName}${selectedBranch ? `?branch=${encodeURIComponent(selectedBranch)}` : ''}`}
        switchTo={selectedPlanet ? `/worlds/${worldName}/map/${selectedPlanet}${mapQS}` : undefined}
        timeControls={emptyMap ? undefined : epsDemo ? <EpsMapViewControls trial={epsDemo} texture={epsMap.koppenTexture} />
          : <FormalMapViewControls state={display.state} onLayerChange={display.onChange} available={display.available}
            view={vs} earth={worldName === 'earth'} />}
        regionControls={selectedPlanet && (elevation || cvtMesh) ? (
          <RegionWindowPanel key={selectedPlanet} world={worldName} planet={selectedPlanet}
            climateResult={!epsDemo && meta?.browser_heightmap && trial.mode === 'trial' ? searchParams.get('climateResult') ?? undefined : undefined}
            branch={selectedBranch} radiusKm={planetRadiusM / 1000}
            onMoveToRegion={() => {
              setRegionFlight(null)
              setRegionMoveRevision((revision) => revision + 1)
            }}
            onRegionScale={scalePreview && regionFocus
              ? (scale) => setRegionFlight({ window: regionFocus, scale, radiusKm: planetRadiusM / 1000 }) : undefined}
            scaleDetail={detailEnabled ? regionDetail ? 'ready' : savedWorld.isPending || (savedDetail && detail.isPending)
              ? 'loading' : savedWorld.isError || detail.isError ? 'failed' : 'missing' : undefined}
            scaleAltitudeKm={globeZoom > 1 ? (globeZoom - 1) * planetRadiusM / 1000 : undefined}
            selectedPoint={selectedCells.size === 1 ? selectedCellData : null}
            pickedPoint={regionPickedPoint}
            onPickModeChange={setRegionPicking} />
        ) : undefined}
        layersOpen={leftPanelOpen && !trial.open} onToggleLayers={emptyMap ? undefined : () => {
          if (trial.open) trial.closePanels()
          setLeftPanelOpen(open => !open)
        }}>
        {selectedPlanet && !emptyMap && <MeasureButton tool={tool} />}
        {selectedPlanet && worldName && !emptyMap &&
          <MapExportButton key={JSON.stringify([worldName, selectedPlanet, selectedBranch])} world={worldName} vs={vs}
            trial={Boolean(epsDemo || trial.ebm || searchParams.has('climateResult'))} />}
        {selectedPlanet && (
          <ImportElevationButton
            worldName={worldName!}
            planetId={selectedPlanet}
            branch={selectedBranch}
            onImported={(result) => {
              trial.replaceElevation()
              handleImported(result)
            }}
          />
        )}
        <GeographyRasterButton
          worldName={worldName!}
          branch={selectedBranch}
          onUploaded={(r) =>
            setImportMsg(
              r.ok
                ? { ok: true, text: t('msg.geographyRasterSaved') }
                : { ok: false, text: t('msg.uploadFailed', { detail: r.detail ?? t('msg.unknownError') }) },
            )
          }
        />
        {!meta?.browser_heightmap && <Link to={`/worlds/${worldName}/viewer3d${stellarQS}`} className="atlas-tool-button text-sm">
          {t('label.stellarShort')}
        </Link>}
      </MapWorkbenchToolbar>
      )}

      {/* Error / info banner */}
      {!cleanMode && importMsg && (
        <div className={`border-b px-4 py-2 text-sm text-center ${
          importMsg.ok ? 'bg-green-900/20 border-green-700/30 text-green-300' : 'bg-red-900/20 border-red-700/30 text-red-300'
        }`}>
          {importMsg.text}
          {importMsg.temperatureOrigin && trialReady && <button type="button" onClick={openClimate}
            className="mx-2 inline-flex min-h-11 items-center font-medium text-neon-cyan underline underline-offset-4">
            {t('msg.tryTemperature')}
          </button>}
        </div>
      )}
      {!emptyMap && <MapRecoveryNotice partial={mapLoadError} monthly={vs.monthlyFailed}
        settlement={settlementsQuery.isError && vs.loadSettlements} missing={missingSettlement}
        dismiss={dismissMissingSettlement} retry={vs.retryMap} />}
      {!cleanMode && awaitingBuild && <HeightmapOnlyNotice browser={Boolean(meta?.browser_heightmap)} />}

      {/* Main content */}
      {emptyMap ? <MapEmptyState retry={vs.retryMap} firstPlanet={mapPlanets?.[0]} status={emptyMap} world={worldName} branch={selectedBranch} /> : (
      <div className="relative isolate flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* === Mobile layout (visible only < md) === */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:hidden">
          <div className="flex-1 flex flex-col min-h-0">
            <div className="flex-1 min-h-0 relative" onContextMenu={(e) => { e.preventDefault(); if (!inspectingPath) clearSelection() }}>
              {!desktopLayout && loading}
              {!desktopLayout && (displayTexture || painted) && <GlobeViewer key={viewKey}
                texture={displayTexture}
                onReady={() => setPaintedView(viewKey)}
                renderComposite={renderGlobe}
                onTransition={globeToStellar && !meta?.browser_heightmap ? handleTransition : undefined}
                onZoomInPastMin={globeToRegion ? handleZoomInPastMin : undefined}
                planetRadiusKm={planetRadiusM / 1000}
                onCellHover={handleCellHoverLonLat}
                onCellClick={measuring ? undefined : handleCellClickLonLat}
                lakeLayer={waterScene.lake} cubeLayer={directCube} candidatePlates={geology.overlay} migration={migration.scene} onPickPoint={measuring ? (lon, lat) => tool.add({ lon, lat }) : regionPicking ? pickRegionPoint : migration.point ?? (comparison.pair ? comparison.pickPoint : undefined)}
                viewResetRevision={viewResetRevision}
                onHoverOut={() => { handleCellHover(null); setCursor(null) }}
                onDistanceChange={setGlobeZoom}
                vertices={globeVertices}
                regions={globeRegions}
                hoveredCellId={cleanMode ? null : hoveredCell}
                selectedCellIds={cleanMode ? emptySelection : selectedCells}
                regionBoundary={cleanMode ? null : regionBoundary}
                regionFocus={regionFocus}
                comparing={!!comparison.pair} focusPoint={tool.focus ?? comparison.focus ?? focusPoint}
                regionMoveRevision={regionMoveRevision}
                scalePreview={scalePreview}
                regionFlight={scalePreview && regionFlight?.window === regionFocus ? regionFlight : null}
                regionDetail={regionDetail}
                sunLongitudeDeg={sunLongitudeDeg}
                solarDeclinationDeg={solarDeclination}
                dayNight={dayNightEnabled}
                lightSites={lights?.sites}
                autoSpin={autoSpin && !inspectingPath}
                axialTiltDeg={axialTiltDeg} chrome={!cleanMode}
                interactive={!cleanMode}
                frameless={cleanMode}
                globeProjectRef={globeProjectRef}
                globePointProjectRef={globePointProjectRef}
              />}
            {!desktopLayout && measuring && <MeasurementOverlay tool={tool} projectRef={globePointProjectRef} />}
            {!desktopLayout && comparison.pair && <ComparisonPins pair={comparison.pair} projectRef={globePointProjectRef} />}
          {!desktopLayout && waterScene.visible && displayTexture && <RiverOverlay scene={waterScene} projectRef={globePointProjectRef} />}
            {!desktopLayout && network.visible && displayTexture && <NetworkOverlay scene={network} projectRef={globePointProjectRef} detail={roadDetail} />}
            {!desktopLayout && migration.scene && displayTexture && <MigrationOverlay scene={migration.scene} projectRef={globePointProjectRef} />}
            {!desktopLayout && visiblePoles && displayTexture && <PlateMotionArrows cells={voronoiCells} poles={visiblePoles} projectRef={globePointProjectRef} />}
            {!desktopLayout && flowOverlays}
            {!desktopLayout && (
              <GlobeSettlementOverlay
                projectRef={globePointProjectRef}
                document={settlementDoc}
                opacity={migration.point ? 0 : display.state.layers.settlements ?? 0}
                distance={globeZoom}
                selectedId={selectedSettlement?.id ?? null}
                minTierRank={settlementMinTierRank}
                functions={settlementFunctions}
                labels={settlementLabels}
                interactive={!cleanMode && !measuring && !regionPicking && !migration.point}
                onSelect={comparison.pair ? comparison.pickSite : selectSettlement}
                onHoverChange={setHoveredSettlement}
              />
            )}
            {legend()}
          </div>
          {!cleanMode && !desktopLayout && (
            toolPanel || <MobileCellCard
              seaLevelM={meta?.sea_level_m}
              cell={selectedCells.size === 1 ? selectedCellData : null}
              cursor={cursor}
              onClose={clearSelection}
              covered={trial.open}
              trialMode={Boolean(epsDemo)}
              inspection={inspection}
            />
          )}
        </div>

        {!cleanMode && !trial.open && leftPanelOpen && (
          <MapLayerDrawer onClose={() => setLeftPanelOpen(false)}>
            {layers}
            <div className="mt-3 pt-3 border-t border-space-border">
              <SunControl
                sunLongitudeDeg={sunLongitudeDeg}
                onLongitudeChange={setSunLongitudeDeg}
                seasonDeg={seasonDeg} onSeasonChange={setSeasonDeg} solarDeclination={solarDeclination} axialTiltDeg={axialTiltDeg}
                enabled={dayNightEnabled}
                onEnabledChange={setDayNightEnabled} lights={lights}
              />
            </div>
          </MapLayerDrawer>
        )}
      </div>

        {/* === Desktop layout (≥ md) === */}
        <div className="hidden min-h-0 min-w-0 flex-1 lg:flex">
          {/* Left panel: layers */}
          {!cleanMode && !leftPanelCollapsed && !trial.parametersOpen && (
          <div data-tutorial-anchor="layerPanel" className="w-48 shrink-0 bg-space-panel border-r border-space-border overflow-y-auto">
            <MapPanelHeader side="left" onCollapse={() => setLeftPanelCollapsed(true)} />
            <div className="p-3 space-y-4">
            {layers}
            <div className="mt-3 pt-3 border-t border-space-border">
              <SunControl
                  sunLongitudeDeg={sunLongitudeDeg}
                  onLongitudeChange={setSunLongitudeDeg}
                  seasonDeg={seasonDeg} onSeasonChange={setSeasonDeg} solarDeclination={solarDeclination} axialTiltDeg={axialTiltDeg}
                  enabled={dayNightEnabled}
                  onEnabledChange={setDayNightEnabled} lights={lights}
                />
            </div>
            </div>
          </div>
          )}

      {/* Centre: globe */}
      <div className="relative flex min-w-0 flex-1">
      <div className="flex-1 flex flex-col min-w-0">
        <div onClickCapture={placeInspector} className="flex-1 min-h-0 relative" onContextMenu={(e) => { e.preventDefault(); if (!inspectingPath) clearSelection() }}>
          {desktopLayout && loading}
          {desktopLayout && (displayTexture || painted) && <GlobeViewer key={viewKey}
            texture={displayTexture}
            onReady={() => setPaintedView(viewKey)}
            renderComposite={renderGlobe}
            onTransition={globeToStellar ? handleTransition : undefined}
            onZoomInPastMin={globeToRegion ? handleZoomInPastMin : undefined}
            planetRadiusKm={planetRadiusM / 1000}
            onCellHover={handleCellHoverLonLat}
            onCellClick={measuring ? undefined : handleCellClickLonLat}
            lakeLayer={waterScene.lake} cubeLayer={directCube} candidatePlates={geology.overlay} migration={migration.scene} onPickPoint={measuring ? (lon, lat) => tool.add({ lon, lat }) : regionPicking ? pickRegionPoint : migration.point ?? (comparison.pair ? comparison.pickPoint : undefined)}
            viewResetRevision={viewResetRevision}
            onHoverOut={() => { handleCellHover(null); setCursor(null) }}
            onDistanceChange={setGlobeZoom}
            vertices={globeVertices}
            regions={globeRegions}
            hoveredCellId={cleanMode ? null : hoveredCell}
            selectedCellIds={cleanMode ? emptySelection : selectedCells}
            regionBoundary={cleanMode ? null : regionBoundary}
            regionFocus={regionFocus}
            comparing={!!comparison.pair} focusPoint={tool.focus ?? comparison.focus ?? focusPoint}
            regionMoveRevision={regionMoveRevision}
            scalePreview={scalePreview}
            regionFlight={scalePreview && regionFlight?.window === regionFocus ? regionFlight : null}
            regionDetail={regionDetail}
            sunLongitudeDeg={sunLongitudeDeg}
            solarDeclinationDeg={solarDeclination}
            dayNight={dayNightEnabled}
            lightSites={lights?.sites}
            autoSpin={autoSpin && !inspectingPath}
            axialTiltDeg={axialTiltDeg} chrome={!cleanMode}
            interactive={!cleanMode}
            frameless={cleanMode}
            globeProjectRef={globeProjectRef}
            globePointProjectRef={globePointProjectRef}
          />}
          {desktopLayout && measuring && <MeasurementOverlay tool={tool} projectRef={globePointProjectRef} />}
          {desktopLayout && comparison.pair && <ComparisonPins pair={comparison.pair} projectRef={globePointProjectRef} />}
          {desktopLayout && waterScene.visible && displayTexture && <RiverOverlay scene={waterScene} projectRef={globePointProjectRef} />}
          {desktopLayout && network.visible && displayTexture && <NetworkOverlay scene={network} projectRef={globePointProjectRef} detail={roadDetail} />}
          {desktopLayout && migration.scene && displayTexture && <MigrationOverlay scene={migration.scene} projectRef={globePointProjectRef} />}
          {desktopLayout && visiblePoles && displayTexture && <PlateMotionArrows cells={voronoiCells} poles={visiblePoles} projectRef={globePointProjectRef} />}
          {desktopLayout && flowOverlays}
          {desktopLayout && (
            <GlobeSettlementOverlay
              projectRef={globePointProjectRef}
              document={settlementDoc}
              opacity={migration.point ? 0 : display.state.layers.settlements ?? 0}
              distance={globeZoom}
              selectedId={selectedSettlement?.id ?? null}
              minTierRank={settlementMinTierRank}
              functions={settlementFunctions}
              labels={settlementLabels}
              interactive={!cleanMode && !measuring && !regionPicking && !migration.point}
              onSelect={comparison.pair ? comparison.pickSite : selectSettlement}
              onHoverChange={setHoveredSettlement}
            />
          )}

          {!cleanMode && (
            <MapPanelExpandButtons
              leftCollapsed={showLayerButton}
              inspectorLabel rightCollapsed={!inspectingPath && inspector.layout === 'hidden' && !trial.climateLabOpen}
              onExpandLeft={() => setLeftPanelCollapsed(false)}
              onExpandRight={inspector.pin}
            />
          )}

          {/* Recording controls — float in the globe view's bottom-right corner
              (the view area has spare room; the top bar is already crowded).
              Fully hidden in clean mode: the mouse is not controllable during a
              recording, so even hover-only buttons would pollute the frame. */}
          {!cleanMode && (
          <div className="absolute bottom-3 right-3 z-30 flex items-center gap-2">
            <button
              onClick={() => setAutoSpin(!autoSpin)}
              className={`w-9 h-9 rounded-full flex items-center justify-center text-sm border shadow-lg transition-colors ${
                autoSpin
                  ? 'bg-neon-cyan/20 text-neon-cyan border-neon-cyan/40'
                  : 'bg-space-panel/80 text-gray-400 border-space-border hover:text-neon-cyan hover:border-neon-cyan/40'
              }`}
              title={t('label.autoSpin')}
            >
              <AtlasIcon name="spin" className="size-5" />
            </button>
            <CleanModeButton onEnter={() => setCleanMode(true)} />
          </div>
          )}
        </div>
        {!cleanMode && (
          <MapStatusBar cursor={cursor} zoom={globeZoom} hoveredCell={hoveredCellData}
            selectedSettlement={measuring || regionPicking || migration.point ? null : selectedSettlement}
            legend={legend(true)} onResetView={() => setViewResetRevision(revision => revision + 1)} />
        )}
      </div>

      {/* Right panel: cell inspector */}
      {!cleanMode && desktopLayout && (
      <GlobalMapInspector comparing={inspectingPath} inspector={inspectingPath ? { ...inspector, layout: 'docked' } : inspector} covered={trial.climateLabOpen}>
        {toolPanel || inspection}
      </GlobalMapInspector>
      )}
      </div>
    </div>


{/* Help is now a standalone page at /help, opened via the ? button above. */}
  </div>
  )}

  {/* Clean-mode exit — invisible until hovered, so it never pollutes a recording */}
  {cleanMode && <CleanModeExitButton onExit={() => setCleanMode(false)} />}
  </div>
)
}
