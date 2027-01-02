import { useComparison } from '../viewers/map/useComparison'
import ComparisonPanel, { AddComparison } from '../components/map/ComparisonPanel'
/**
 * MapViewerPage — full-page read-only map viewer with Three.js terrain + SVG overlay.
 *
 * Route: /worlds/:worldName/map and /worlds/:worldName/map/:planetId
 *
 * Shared posture (layers / branch / lighting / monthly climate / cell
 * selection) lives in usePlanetViewState — this page adds the 2D renderer
 * (Three.js plane + SVG overlay), the minimap, and the map-specific panels.
 */
import { usePlateTrial } from '../components/map/usePlateTrial'
import { useMigration } from '../components/map/useMigration'

import { useCallback, useEffect, useMemo, useState } from 'react'
import useIsDesktop from '../hooks/useIsDesktop'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import ImportElevationButton from '../components/map/ImportElevationButton'
import { useMeasurement } from '../viewers/map/useMeasurement'
import { MeasureButton, MeasurementPanel } from '../components/map/MeasurementPanel'
import MapExportButton from '../components/map/MapExportButton'
import LayerSourceSelect from '../components/map/LayerSourceSelect'
import { useLayerSource } from '../hooks/useLayerSource'
import GeographyRasterButton from '../components/map/GeographyRasterButton'
import MapViewer from '../components/map/MapViewer'
import AtlasIcon from '../components/AtlasIcon'
import MapLayerPanel from '../components/map/MapLayerPanel'
import { activeMainLayerId } from '../components/map/layerStateInit'
import MapCellInspector, { MobileCellCard } from '../components/map/MapCellInspector'
import SettlementInspector from '../components/map/SettlementInspector'
import NamingLegend from '../components/map/NamingLegend'
import SettlementLegend from '../components/map/SettlementLegend'
import SettlementLayerControls from '../components/map/SettlementLayerControls'
import { useMapDisplaySettings } from '../stores/mapDisplaySettings'
import { settlementCell, settlementsByCell, settlementTierRank } from '../viewers/map/settlementLayer'
import { useGlobalWater } from '../viewers/map/globalWater'
import { useNetwork, useSettlements } from '../viewers/map/useSettlements'
import useSettlementDeepLink from '../viewers/map/useSettlementDeepLink'
import type { SettlementFunction } from '../api/settlements'
import { GlobalMapInspector } from '../components/map/MapInspectorFields'
import MapLegend from '../components/map/MapLegend'
import ClimateLegend from '../components/map/ClimateLegend'
import MapStatusBar from '../components/map/MapStatusBar'
import MapMinimap from '../components/map/MapMinimap'
import { useNightLighting } from '../viewers/map/nightLights'
import SunControl from '../components/map/SunControl'
import { MapTimeControl } from '../components/map/TimeControl'
import { FormalMapViewControls } from '../components/map/MapFieldSelect'
import MapDataLoading from '../components/map/MapDataLoading'
import { HeightmapOnlyNotice, MapEmptyState, MapRecoveryNotice } from '../components/map/MapEmptyState'
import RegionWindowPanel from '../components/map/RegionWindowPanel'
import MapTopStatusBar from '../components/map/MapTopStatusBar'
import WorldContextSlot from '../components/map/WorldContextSlot'
import { MapLayerDrawer, MapWorkbenchToolbar } from '../components/map/MapWorkbenchToolbar'
import { MapPanelExpandButtons, MapPanelHeader } from '../components/map/MapPanelCollapse'
import { CleanModeButton, CleanModeExitButton } from '../components/map/CleanModeControls'
import { useInspectorPreference, useMapPanelCollapse } from '../hooks/useMapPanelCollapse'
import { encodeRegionWindow, readRegionBoundary, readRegionWindow, REGION_WINDOW_PARAM } from '../viewers/map/regionWindow'
import { bodySwitchQuery } from '../viewers/map/bodySwitch'
import { terrainPicture } from '../viewers/map/layerSource'
import { computeRegionWindowForZoom } from '../viewers/map/crossScaleZoom'
import { useCrossScaleZoomStore } from '../stores/crossScaleZoomSettings'
import { usePlanetViewState } from '../viewers/map/usePlanetViewState'
import { useMapTemperatureTrial } from '../viewers/map/useTemperatureTrialPreview'
import { useMapDisplayLayers } from '../viewers/map/useMapDisplayLayers'
import { EpsCellClimate, EpsMapReadings, EpsMapViewControls } from '../components/map/OurEpsDemo'
import { useEpsMapSource } from '../viewers/map/useEpsMapSource'
import { useEpsDemoMap } from '../viewers/map/useEpsDemoMap'

export default function MapViewerPage() {
  const { worldName, planetId: routePlanetId } = useParams<{
    worldName: string
    planetId?: string
  }>()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { t } = useTranslation('map')

  const trial = useMapTemperatureTrial()
  const { epsDemo } = trial
  const preference = useInspectorPreference()
  const [displayZoom, setDisplayZoom] = useState(1)
  const vs = usePlanetViewState(worldName, routePlanetId, 'map', trial.ebm, preference.preference === 'pinned', displayZoom >= 2.5)
  const {
    selectedBranch,
    cleanMode, setCleanMode,
    layerState, setLayerState, activeMainLayer,
    monthlyMode, handleMonthlyModeChange, selectMonth, displayingMonthly,
    particleMode, hillshade, showCoastlines,
    sunLongitudeDeg, setSunLongitudeDeg, seasonDeg, setSeasonDeg,
    dayNightEnabled, setDayNightEnabled, solarDeclination, axialTiltDeg,
    selectedPlanet, mapPlanets, meta, bodyByName, currentPlanetName, planetRadiusM,
    platesError, mapLoadError, emptyMap,
    elevation, elevationDims, cvtMesh, voronoiCells, awaitingBuild, terrainSource,
    scalarThematic, koppenTexture, monthlyData, monthlyLoading, monthlyMonth, yearlyData, uccTexture,
    cursor, setCursor, hoveredCell, handleCellHover, selectedCells,
    selectCell, clearSelection,
    hoveredCellData, inspectorCell, selectedCellData, selectedCellObjects,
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
  const cube = epsDemo ? null : vs.cubeTerrain.cube
  const elevationReady = !vs.awaitingNativePicture && Boolean(cube || (elevation && elevationDims.w > 0))
  const desktopLayout = useIsDesktop()
  const { baseImage, readout, terrainRange } = terrainPicture(vs, vs.surfaceBase)
  const layerSource = useLayerSource(vs, display, epsDemo, epsMap)
  // Crossing the mobile breakpoint mounts a different WebGL canvas.
  const [paintedDesktop, setPaintedDesktop] = useState<boolean | null>(null)
  useEffect(() => {
    if (!elevationReady) setPaintedDesktop(null)
  }, [elevationReady])
  // Stable empty set — clean mode suppresses hover/selection highlights without
  // changing cell-picking state underneath.
  const emptySelection = useMemo(() => new Set<number>(), [])
  const rawWindow = searchParams.get(REGION_WINDOW_PARAM)
  const regionBoundary = useMemo(() => readRegionBoundary(rawWindow, planetRadiusM / 1000),
    [rawWindow, planetRadiusM])
  const regionFocus = useMemo(() => readRegionWindow(rawWindow, planetRadiusM / 1000), [rawWindow, planetRadiusM])
  const [regionMoveRevision, setRegionMoveRevision] = useState(0)
  const [minimapOpen, setMinimapOpen] = useState(true)
  const [viewResetRevision, setViewResetRevision] = useState(0)
  const [regionPicking, setRegionPicking] = useState(false)
  const [regionPickedPoint, setRegionPickedPoint] = useState<{ lon: number; lat: number } | null>(null)
  const handleZoomInPastMax = useCallback((center: { lon: number; lat: number }, zoom: number) => {
    if (!worldName || !selectedPlanet) return
    const radiusKm = planetRadiusM / 1000
    const nextWindow = computeRegionWindowForZoom(center, radiusKm, zoom)
    const encoded = encodeRegionWindow(nextWindow)
    const params = new URLSearchParams({
      world: worldName,
      planet: selectedPlanet,
      radius: String(radiusKm),
      view: 'map',
      [REGION_WINDOW_PARAM]: encoded,
    })
    if (selectedBranch) params.set('branch', selectedBranch)
    if (cleanMode) params.set('clean', '1')
    const climateResult = searchParams.get('climateResult')
    if (climateResult) params.set('climateResult', climateResult)
    const returnParams = new URLSearchParams(searchParams)
    returnParams.set(REGION_WINDOW_PARAM, encoded)
    const regionReturn = `/worlds/${encodeURIComponent(worldName)}/map/${encodeURIComponent(selectedPlanet)}?${returnParams}`
    navigate(`/packs?${params}`, { state: { regionReturn } })
  }, [worldName, selectedPlanet, planetRadiusM, selectedBranch, searchParams, navigate])
  const mapToRegion = useCrossScaleZoomStore((s) => s.mapToRegion)
  const mapToStellar = useCrossScaleZoomStore((s) => s.mapToStellar)
  const handleZoomOutPastMin = useCallback(() => {
    if (!worldName) return
    const params = new URLSearchParams()
    if (selectedPlanet) params.set('focus', selectedPlanet)
    if (selectedBranch) params.set('branch', selectedBranch)
    params.set('focusMode', 'close-up')
    if (cleanMode) params.set('clean', '1')
    const query = params.toString()
    navigate(`/worlds/${encodeURIComponent(worldName)}/viewer3d${query ? `?${query}` : ''}`)
  }, [worldName, selectedPlanet, selectedBranch, cleanMode, navigate])
  const selectBody = useCallback((id: string) => {
    if (!worldName) return
    navigate(`/worlds/${worldName}/map/${id}${bodySwitchQuery(searchParams)}`)
  }, [worldName, searchParams, navigate])

  // Left panel drawer (mobile only)
  const [leftPanelOpen, setLeftPanelOpen] = useState(false)
  const trialFromClimate = searchParams.get('trial') === 'climate'
  const trialReady = Boolean(worldName && selectedPlanet && meta && elevation)
  const trialOpen = trial.open
  const openClimate = () => {
    setLeftPanelOpen(false)
    trial.openClimateLab()
  }


  // View state for minimap (reported by MapViewer)
  const [viewState, setViewState] = useState<{
    mapCenter: { lon: number; lat: number }
    zoom: number
    containerWidth: number
    containerHeight: number
  }>({
    mapCenter: { lon: 0, lat: 0 },
    zoom: 1,
    containerWidth: 800,
    containerHeight: 400,
  })

  // Forward current lighting (sun/season/night) + branch to the 3D globe link.
  const globeSearch = new URLSearchParams(searchParams)
  if (!meta?.browser_heightmap && globeSearch.get('trial') !== 'geology') globeSearch.delete('trial')
  const globeQS = globeSearch.size ? `?${globeSearch}` : ''
  const backSearch = new URLSearchParams()
  if (selectedBranch) backSearch.set('branch', selectedBranch)
  if ((!meta?.browser_heightmap && searchParams.has('climateResult'))) {
    backSearch.set('tab', 'data')
  } else if (trialFromClimate) {
    backSearch.set('tab', 'climate')
    if (selectedPlanet) backSearch.set('planet', selectedPlanet)
  }
  const comparison = useComparison(worldName ?? '', vs, true,
    !cleanMode && !epsDemo && !trial.ebm && !trial.open && !regionPicking && !searchParams.has('climateResult'),
    settlementDoc, selectedSettlement)
  const tool = useMeasurement(worldName ?? '', vs, !cleanMode && !regionPicking && !trial.open && !comparison.pair)
  const measuring = !!tool.path
  const inspectingPath = !!comparison.pair || measuring
  const toolPanel = measuring ? <MeasurementPanel tool={tool} /> : comparison.pair && <ComparisonPanel comparison={comparison} vs={vs} flat={true} mobile={!desktopLayout} />
  const showTimeControl = !!vs.timeLayer
  const { leftPanelCollapsed, setLeftPanelCollapsed, inspector, placeInspector } = useMapPanelCollapse(
    selectedCells.size > 0 || Boolean(selectedSettlement), showTimeControl || Boolean(epsDemo || trial.ebm), preference,
  )
  const showLayerButton = leftPanelCollapsed && !trial.parametersOpen
  const loading = <MapDataLoading view={vs} painted={paintedDesktop === desktopLayout && elevationReady}
    clean={cleanMode} layerButton={desktopLayout && showLayerButton} />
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
    cell={inspectorCell} cvtMesh={cvtMesh} planetName={currentPlanetName} selectedCells={selectedCellObjects}
    activeColorMode={epsDemo ? display.trialInspectionLayer : vs.activeColorMode} monthlyMode={monthlyMode} monthIndex={monthlyMonth}
    monthlyData={monthlyData} yearlyData={yearlyData} isEarth={worldName === 'earth'} seaLevelM={meta?.sea_level_m}
    settlement={panelSettlement} />
  </div>
  const effectiveLayers = useMemo(
    () => ({ ...display.state.layers, coastlines: showCoastlines ? 1 : 0 }),
    [display.state.layers, showCoastlines],
  )
  const geology = usePlateTrial(vs, trial.climateLabOpen, !!trial.ebm || !!epsDemo || regionPicking)
  const visiblePoles = !geology.overlay && display.state.layers.plates > 0 && vs.showPlateMotion && vs.platePoles.size
    ? vs.platePoles : undefined
  const migration = useMigration(vs, settlementDoc, regionPicking, trial)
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
  const legend = (inline = false) => !cleanMode && <>
    <ClimateLegend inline={inline} layer={activeMainLayerId(display.state)} mesh={cvtMesh}
      eps={epsDemo ? { period: epsDemo.period, field: epsDemo.mapField,
        seaLevelPressurePa: epsDemo.runEnvironment?.forcing.seaLevelPressurePa } : undefined} displayingMonthly={!epsDemo && displayingMonthly} monthlyMode={!epsDemo && monthlyMode} monthlyData={monthlyData} monthlyLoading={monthlyLoading} monthlyFailed={vs.monthlyFailed}
      monthIndex={monthlyMonth} yearlyData={yearlyData} meta={meta} terrainRange={terrainRange} />
    {display.state.layers.namingRegions > 0 && <NamingLegend regions={settlementDoc?.naming?.regions} inline={inline} />}
    {(display.state.layers.settlements ?? 0) > 0 && (
      <SettlementLegend inline={inline} functions={settlementLegendFunctions} />
    )}
  </>

  if (!worldName) {
    return <div className="text-center py-12 text-gray-400">{t('status.noWorld')}</div>
  }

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
      <MapWorkbenchToolbar title={currentPlanetName ?? selectedPlanet ?? t('title.mapFallback')} view="map"
        climateLab={trialReady ? { open: trial.climateLabOpen, toggle: trial.climateLabOpen ? trial.closeClimateLab : openClimate } : undefined}
        bodies={mapPlanets?.length && selectedPlanet ? { planets: mapPlanets, selected: selectedPlanet,
          nameOf: id => bodyByName.get(id)?.name ?? id, onSelect: selectBody } : undefined}
        layerSource={<LayerSourceSelect model={layerSource} />}
        backTo={`/worlds/${worldName}${backSearch.size ? `?${backSearch}` : ''}`}
        switchTo={selectedPlanet ? `/worlds/${worldName}/globe/${selectedPlanet}${globeQS}` : undefined}
        timeControls={emptyMap ? undefined : epsDemo ? <EpsMapViewControls trial={epsDemo} texture={epsMap.koppenTexture} />
          : <FormalMapViewControls state={display.state} onLayerChange={display.onChange} available={display.available}
            view={vs} earth={worldName === 'earth'} />}
        regionControls={selectedPlanet && (elevation || cvtMesh) ? (
          <RegionWindowPanel key={selectedPlanet} world={worldName} planet={selectedPlanet}
            climateResult={!epsDemo && meta?.browser_heightmap && trial.mode === 'trial' ? searchParams.get('climateResult') ?? undefined : undefined}
            branch={selectedBranch} radiusKm={planetRadiusM / 1000}
            onMoveToRegion={() => setRegionMoveRevision((revision) => revision + 1)}
            selectedPoint={selectedCells.size === 1 ? selectedCellData : null}
            pickedPoint={regionPickedPoint}
            onPickModeChange={setRegionPicking} />
        ) : undefined}
        layersOpen={leftPanelOpen && !trialOpen} onToggleLayers={emptyMap ? undefined : () => {
          if (trialOpen) trial.closePanels()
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
      </MapWorkbenchToolbar>
      )}

      {/* Error banner */}
      {!emptyMap && <MapRecoveryNotice partial={mapLoadError} monthly={vs.monthlyFailed}
        settlement={settlementsQuery.isError && vs.loadSettlements} missing={missingSettlement}
        dismiss={dismissMissingSettlement} retry={vs.retryMap} />}
      {!cleanMode && awaitingBuild && <HeightmapOnlyNotice browser={Boolean(meta?.browser_heightmap)} />}

      {/* Import result banner */}
      {!cleanMode && importMsg && (
        <div
          className={`${
            importMsg.ok
              ? 'bg-green-900/20 border-green-700/30 text-green-300'
              : 'bg-red-900/20 border-red-700/30 text-red-300'
          } border-b px-4 py-2 text-sm text-center`}
        >
          {importMsg.text}
          {importMsg.temperatureOrigin && trialReady && <button type="button" onClick={openClimate}
            className="mx-2 inline-flex min-h-11 items-center font-medium text-neon-cyan underline underline-offset-4">
            {t('msg.tryTemperature')}
          </button>}
        </div>
      )}

      {/* Main content */}
      {emptyMap && worldName ? <MapEmptyState retry={vs.retryMap} firstPlanet={mapPlanets?.[0]} status={emptyMap} world={worldName} branch={selectedBranch} /> : (
      <div className="relative isolate flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* === Mobile layout (default, hidden ≥ md) === */}
        <div className="flex flex-col flex-1 min-h-0 min-w-0 lg:hidden">
          {/* Map area — full width */}
          <div className="relative flex-1 flex flex-col min-h-0">
            {!desktopLayout && loading}
            {elevationReady && (
              <>
                <div className="relative flex-1 min-h-0">
                  {!desktopLayout && <MapViewer
                    metadata={meta ?? null}
                    elevation={elevation}
                    terrainSource={terrainSource}
                    baseImage={baseImage}
                    readout={readout} cube={cube}
                    hillshade={hillshade}
                    voronoiCells={voronoiCells}
                    cvtMesh={cvtMesh} cellIdMap={vs.cellIdMap} textureSize={vs.meshTextureSize} yearlyData={yearlyData}
                    layers={effectiveLayers}
                    platePoles={visiblePoles}
                    nativePlates={vs.nativePlates}

                    onCursorMove={setCursor}
                    inspectTerrainOnTap={Boolean(epsDemo)}
                    windCells={epsDemo ? epsMap.cells : voronoiCells}
                    fixedWindScale
                    windGridColumns={epsMap.windGridColumns}
                    onScalarFrameRendered={epsMap.countRenderedFrame}
                    onCellHover={handleCellHover}
                    onCellClick={measuring ? undefined : comparison.click} measurement={measuring ? tool : undefined} comparison={comparison.pair}
                    candidatePlates={geology.overlay} migration={migration.scene}
                    onPickPoint={regionPicking ? setRegionPickedPoint : migration.point
                      ? ({ lon, lat }) => migration.point?.(lon, lat) : undefined}
                    onClearSelection={inspectingPath ? undefined : clearSelection}
                    onReady={() => setPaintedDesktop(desktopLayout)}
                    hoveredCell={cleanMode ? null : hoveredCell}
                    selectedCells={cleanMode ? emptySelection : selectedCells}
                    regionBoundary={cleanMode ? null : regionBoundary}
                    regionFocus={regionFocus}
                    regionMoveRevision={regionMoveRevision}
                    sunLongitudeDeg={sunLongitudeDeg}
                    solarDeclinationDeg={solarDeclination}
                    dayNight={dayNightEnabled}
                    lightSites={lights?.sites}
                    scalarThematic={epsDemo ? epsMap.thematic : scalarThematic}
                    koppenTexture={epsDemo ? epsMap.koppenTexture : koppenTexture}
                    uccTexture={uccTexture}
                    monthlyWindEast={!epsDemo && monthlyMode ? monthlyData?.windEastMonthly ?? null : null}
                    monthlyWindNorth={!epsDemo && monthlyMode ? monthlyData?.windNorthMonthly ?? null : null}
                    month={monthlyMonth} windMonths={monthlyData?.months}
                    particleMode={renderParticles}
                    planetRadiusM={planetRadiusM}
                    axialTiltDeg={axialTiltDeg} showGraticule={!cleanMode}
                    waterScene={waterScene} network={network} settlements={settlementDoc?.planet.id === selectedPlanet ? settlementDoc : null}
                    settlementMinTierRank={settlementMinTierRank}
                    settlementFunctions={settlementFunctions}
                    settlementLabels={settlementLabels}
                    settlementFocus={tool.focus ?? comparison.focus ?? focusPoint}
                    selectedSettlementId={selectedSettlement?.id ?? null}
                    onSettlementClick={comparison.pair ? comparison.pickSite : selectSettlement}
                    onSettlementHover={setHoveredSettlement}
                    onZoomChange={setDisplayZoom}
                    onViewStateChange={setViewState}
                    onZoomInPastMax={mapToRegion ? handleZoomInPastMax : undefined}
                    onZoomOutPastMin={mapToStellar && !meta?.browser_heightmap ? handleZoomOutPastMin : undefined}
                    viewResetRevision={viewResetRevision}
                    lowMemory
                  />}
                  {legend()}
                </div>
                {!cleanMode && !desktopLayout && (
                  toolPanel || <MobileCellCard
                    seaLevelM={meta?.sea_level_m}
                    cell={selectedCells.size === 1 ? selectedCellData : null}
                    cursor={cursor}
                    onClose={clearSelection}
                    covered={trialOpen}
                    trialMode={Boolean(epsDemo)}
                    inspection={inspection}
                  />
                )}
              </>
            )}
          </div>

          {!cleanMode && !trialOpen && leftPanelOpen && (
            <MapLayerDrawer onClose={() => setLeftPanelOpen(false)}>
              {layers}
              {platesError && selectedPlanet && (
                <div className="text-xs text-gray-500 pt-2">
                  {t('msg.noPlateData')}
                </div>
              )}
              <div className="pt-3 border-t border-space-border">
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

        {/* === Desktop layout (≥ lg, hidden by default) === */}
        <div className="hidden lg:flex flex-1 min-h-0 min-w-0">
          {/* Left panel: layers */}
          {!cleanMode && !leftPanelCollapsed && !trial.parametersOpen && (
          <div data-tutorial-anchor="layerPanel" className="w-48 shrink-0 bg-space-panel border-r border-space-border overflow-y-auto">
            <MapPanelHeader side="left" onCollapse={() => setLeftPanelCollapsed(true)} />
            <div className="space-y-4 p-3">
              {layers}
              {platesError && selectedPlanet && (
                <div className="text-xs text-gray-500 pt-2">
                  {t('msg.noPlateData')}
                </div>
              )}
              <div className="pt-3 border-t border-space-border">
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

          {/* Center: map viewer */}
          <div className="relative flex min-w-0 flex-1">
          <div className="relative flex-1 flex flex-col min-w-0">
            {desktopLayout && loading}
            {elevationReady && (
              <>
                <div onClickCapture={placeInspector} className="flex-1 min-h-0 relative">
                  {desktopLayout && <MapViewer
                    metadata={meta ?? null}
                    elevation={elevation}
                    terrainSource={terrainSource}
                    baseImage={baseImage}
                    readout={readout} cube={cube}
                    hillshade={hillshade}
                    voronoiCells={voronoiCells}
                    cvtMesh={cvtMesh} cellIdMap={vs.cellIdMap} textureSize={vs.meshTextureSize} yearlyData={yearlyData}
                    layers={effectiveLayers}
                    platePoles={visiblePoles}
                    nativePlates={vs.nativePlates}

                    onCursorMove={setCursor}
                    inspectTerrainOnTap={Boolean(epsDemo)}
                    windCells={epsDemo ? epsMap.cells : voronoiCells}
                    fixedWindScale
                    windGridColumns={epsMap.windGridColumns}
                    onScalarFrameRendered={epsMap.countRenderedFrame}
                    onCellHover={handleCellHover}
                    onCellClick={measuring ? undefined : comparison.click} measurement={measuring ? tool : undefined} comparison={comparison.pair}
                    candidatePlates={geology.overlay} migration={migration.scene}
                    onPickPoint={regionPicking ? setRegionPickedPoint : migration.point
                      ? ({ lon, lat }) => migration.point?.(lon, lat) : undefined}
                    onClearSelection={inspectingPath ? undefined : clearSelection}
                    onReady={() => setPaintedDesktop(desktopLayout)}
                    hoveredCell={cleanMode ? null : hoveredCell}
                    selectedCells={cleanMode ? emptySelection : selectedCells}
                    regionBoundary={cleanMode ? null : regionBoundary}
                    regionFocus={regionFocus}
                    regionMoveRevision={regionMoveRevision}
                    sunLongitudeDeg={sunLongitudeDeg}
                    solarDeclinationDeg={solarDeclination}
                    dayNight={dayNightEnabled}
                    lightSites={lights?.sites}
                    scalarThematic={epsDemo ? epsMap.thematic : scalarThematic}
                    uccTexture={uccTexture}
                    koppenTexture={epsDemo ? epsMap.koppenTexture : koppenTexture}
                    monthlyWindEast={!epsDemo && monthlyMode ? monthlyData?.windEastMonthly ?? null : null}
                    monthlyWindNorth={!epsDemo && monthlyMode ? monthlyData?.windNorthMonthly ?? null : null}
                    month={monthlyMonth} windMonths={monthlyData?.months}
                    particleMode={renderParticles}
                    planetRadiusM={planetRadiusM}
                    axialTiltDeg={axialTiltDeg} showGraticule={!cleanMode}
                    waterScene={waterScene} network={network} settlements={settlementDoc?.planet.id === selectedPlanet ? settlementDoc : null}
                    settlementMinTierRank={settlementMinTierRank}
                    settlementFunctions={settlementFunctions}
                    settlementLabels={settlementLabels}
                    settlementFocus={tool.focus ?? comparison.focus ?? focusPoint}
                    selectedSettlementId={selectedSettlement?.id ?? null}
                    onSettlementClick={comparison.pair ? comparison.pickSite : selectSettlement}
                    onSettlementHover={setHoveredSettlement}
                    onZoomChange={setDisplayZoom}
                    onViewStateChange={setViewState}
                    onZoomInPastMax={mapToRegion ? handleZoomInPastMax : undefined}
                    onZoomOutPastMin={mapToStellar && !meta?.browser_heightmap ? handleZoomOutPastMin : undefined}
                    viewResetRevision={viewResetRevision}
                  />}

                  {!cleanMode && (
                    <MapPanelExpandButtons
                      leftCollapsed={showLayerButton}
                      inspectorLabel rightCollapsed={!inspectingPath && inspector.layout === 'hidden' && !trial.climateLabOpen}
                      onExpandLeft={() => setLeftPanelCollapsed(false)}
                      onExpandRight={inspector.pin}
                    />
                  )}

                  {/* Recording control — float in the map view's bottom-right
                      corner.  Fully hidden in clean mode (zero UI while
                      recording; exit via Esc). */}
                  {!cleanMode && (
                  <div className="absolute bottom-3 right-3 z-30">
                    <CleanModeButton onEnter={() => setCleanMode(true)} />
                  </div>
                  )}

                  {/* Base-map water/land legend — bottom-left, only while the
                      terrain or landsea base map is the active main layer. */}
                  {!cleanMode && (
                    <MapLegend cube={!!cube} water={waterScene.visible} visible={(epsDemo ? activeMainLayerId(display.state) : activeMainLayer) === 'landsea'} />
                  )}
                </div>
                {!cleanMode && (
                  <MapStatusBar cursor={cursor} zoom={displayZoom} hoveredCell={hoveredCellData}
                    selectedSettlement={measuring || regionPicking || migration.point ? null : selectedSettlement}
                    legend={legend(true)} onResetView={() => setViewResetRevision(revision => revision + 1)} />
                )}
              </>
            )}
          </div>

          {/* Right panel: cell inspector + minimap */}
          {!cleanMode && desktopLayout && (
          <GlobalMapInspector comparing={inspectingPath} inspector={inspectingPath ? { ...inspector, layout: 'docked' } : inspector} covered={trial.climateLabOpen} footer={!inspectingPath && elevation && (
              <div className="shrink-0 border-t border-space-border">
                <div className="flex items-center justify-between gap-2 px-2">
                  <h3 className="text-xs font-semibold uppercase leading-none tracking-wide text-gray-500">
                    {t('label.minimap')}
                  </h3>
                  <button type="button" aria-expanded={minimapOpen}
                    title={t(minimapOpen ? 'workbench.collapseMinimap' : 'workbench.showMinimap')}
                    aria-label={t(minimapOpen ? 'workbench.collapseMinimap' : 'workbench.showMinimap')}
                    onClick={() => setMinimapOpen(open => !open)}
                    className="inline-flex size-6 items-center justify-center rounded text-gray-400 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan">
                    <AtlasIcon name="arrow" className={`size-3.5 transition-transform ${minimapOpen ? 'rotate-90' : '-rotate-90'}`} />
                  </button>
                </div>
                {minimapOpen && <div className="p-3 pt-1">
                  <MapMinimap
                    surfaceRgba={vs.surfaceTexture ? { data: vs.surfaceTexture.image.data as Uint8Array, width: vs.surfaceTexture.image.width, height: vs.surfaceTexture.image.height } : null}
                    elevation={elevation}
                    width={meta?.width ?? 2048}
                    height={meta?.height ?? 1024}
                    seaLevelFraction={meta && meta.elevation_max_m > meta.elevation_min_m
                      ? (meta.sea_level_m - meta.elevation_min_m) / (meta.elevation_max_m - meta.elevation_min_m)
                      : 0}
                    mapCenter={viewState.mapCenter}
                    zoom={viewState.zoom}
                    containerWidth={viewState.containerWidth}
                    containerHeight={viewState.containerHeight}
                  />
                </div>}
              </div>
            )}>
            {toolPanel || inspection}
            {selectedCells.size > 1 && (
              <p className="text-[10px] text-gray-600 mt-2 text-center">
                {t('msg.escClearSelection')}
              </p>
            )}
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
