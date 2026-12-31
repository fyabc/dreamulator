import ComparisonPins from './ComparisonPins'
import type { Measurement } from '../../viewers/map/useMeasurement'
import { MeasurementOverlay } from './MeasurementOverlay'
import type { Pair, Focus } from '../../viewers/map/comparison'
/**
 * MapViewer — main map container combining Three.js terrain + SVG overlay.
 *
 * Coordinate system (mapCoords.ts):
 *   View state = { mapCenter: {lon, lat}, zoom }
 *   Forward:  geographic → screen via lonLatToScreen()
 *   Reverse:  screen → geographic via screenToLonLat()
 *   Drag:     pixel delta → mapCenter delta via applyDrag()
 *   Zoom:     factor → new mapCenter + zoom via applyZoom()
 *
 * mapCenter.lon wraps modulo 360° so it never overflows.
 */
import { cubeCellId } from '../../viewers/map/cubeProjection'
import RiverOverlay from './RiverOverlay'
import { lakeUniforms, type GlobalWater } from '../../viewers/map/globalWater'
import NetworkOverlay, { type NetworkScene } from './NetworkOverlay'
import MigrationOverlay from './MigrationOverlay'
import { plateUniforms, type PlateOverlay } from '../../viewers/map/plateTrialDisplay'
import { migrationUniforms, type MigrationScene } from '../../viewers/map/migrationDisplay'

import MapWindArrows, { type WindArrowProjector } from './MapWindArrows'
import { meshTextureDimensions, type ElevationRaster, type TerrainSource } from '../../viewers/map/elevationSource'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { WebGLRenderer } from 'three'
import type { CellIdMap } from '../../viewers/map/useCellIdMap'
import { useNightLights, type LightSites } from '../../viewers/map/nightLights'
import useGPUTerrain from '../../viewers/map/useGPUTerrain'
import { useTranslation } from 'react-i18next'
import type { TrialTerrain } from '../../playground/temperaturePreview'
import { GRID_H, GRID_W } from '../../playground/temperatureDraft'
import useRafCoalesced from '../../viewers/map/useRafCoalesced'
import { computeRegionWindowForZoom, createOvershootDetector, REGION_ENTRY_ZOOM } from '../../viewers/map/crossScaleZoom'
import { encodeRegionWindow, readRegionBoundary } from '../../viewers/map/regionWindow'
import CrossScaleZoomHint from './CrossScaleZoomHint'
import MapSvgOverlay from './MapSvgOverlay'
import SettlementOverlay from './SettlementOverlay'
import PlateMotionArrows, { type PlatePoles } from './PlateMotionArrows'
import FlowParticles from './FlowParticles'
import type { SettlementDocument, SettlementFunction, SettlementRecord } from '../../api/settlements'
import { settlementDisplayTier, settlementDisplayName } from '../../api/settlements'
import {
  labelMeasure, nearestSettlementMarker, placeSettlementLabels, projectSettlementMarkers,
  settlementLabelLimitForZoom, settlementLabelMarkers, settlementLabelRankForZoom,
} from '../../viewers/map/settlementLayer'
import {
  normalisedToMeters,
  lonLatToScreen,
  pickMapPoint,
  mapFrame,
  constrainCenter,
  defaultMapZoom,
  applyZoom,
  applyDrag,
  type MapViewState,
  type LonLat,
} from '../../viewers/map/utils/mapCoords'
import type {
  ColorMode,
  MapMetadata,
  PointProjector,
  VoronoiCell,
  CVTMesh,
} from '../../viewers/map/types'

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface MapViewerProps {
  migration?: MigrationScene
  candidatePlates?: PlateOverlay
  platePoles?: PlatePoles
  nativePlates?: import('../../viewers/map/nativePlates').NativePlates
  metadata: MapMetadata | null
  elevation: Float32Array | null
  terrainSource?: TerrainSource
  voronoiCells: VoronoiCell[]
  windCells?: VoronoiCell[]
  windGridColumns?: number
  fixedWindScale?: boolean
  cvtMesh?: CVTMesh | null
  cellIdMap?: CellIdMap | null
  yearlyData?: import('../../api/yearlyClimate').YearlyClimateData | null
  textureSize?: { width: number; height: number }
  layers?: Record<ColorMode, number>
  onZoomChange?: (zoom: number) => void
  onViewStateChange?: (state: {
    mapCenter: LonLat
    zoom: number
    containerWidth: number
    containerHeight: number
  }) => void
  onCursorMove?: (info: CursorInfo | null) => void
  inspectTerrainOnTap?: boolean
  onCellHover?: (cellId: number | null) => void
  onCellClick?: (cellId: number, ctrlKey: boolean, ll: LonLat) => void
  measurement?: Measurement
  comparison?: Pair | null
  /** Fills a form with the clicked point (region centre). Takes precedence over
   *  cell selection while set, including on plain clicks and taps. */
  onPickPoint?: (point: LonLat) => void
  /** Right-click clears the pinned selection (easier than double-clicking the
   *  same cell again when the map is zoomed out). */
  onClearSelection?: () => void
  /** Fired once the first frame with the baked terrain has been presented;
   *  the page keeps its loading placeholder up until then. */
  onReady?: () => void
  onScalarFrameRendered?: () => void
  /** Phone layout: skip idle pre-bakes that would hold extra 8 MB textures. */
  lowMemory?: boolean
  /** Pre-rendered terrain picture (display raster or baked elevation truth);
   *  null uses the bake path. */
  baseImage?: THREE.Texture | null
  /** Raster behind the cursor readout: the elevation truth while it is the
   *  terrain source; null reads the exchange raster. */
  cube?: import('../../viewers/map/cubeTerrain').CubeTerrain | null
  readout?: ElevationRaster | null
  /** Real-time GPU hillshade relief over the active map. */
  hillshade?: boolean
  /** Bump to restore the initial centre and zoom. */
  viewResetRevision?: number
  hoveredCell: number | null
  selectedCells: Set<number>
  regionBoundary?: readonly LonLat[] | null
  regionFocus?: LonLat | null
  regionMoveRevision?: number
  /** Subsolar longitude in degrees (day/night overlay). */
  sunLongitudeDeg?: number
  /** Solar declination in degrees (day/night overlay). */
  solarDeclinationDeg?: number
  /** Enable the day/night overlay. */
  dayNight?: boolean
  lightSites?: LightSites
  trialTemperature?: THREE.DataTexture | null
  trialTerrain?: TrialTerrain | null
  scalarThematic?: import('../../viewers/map/useMonthlyClimate').ScalarTexture | null
  koppenTexture?: THREE.DataTexture | null
  /** UCC classification thematic texture (UCC-01 step 4a), baked by the caller
   *  from `bakeUccLayer`; null when the yearly file lacks the fields. */
  uccTexture?: THREE.DataTexture | null
  /** Monthly wind arrows (tech debt 24): N×12 components in mesh-cell order. */
  monthlyWindEast?: Float32Array | null
  monthlyWindNorth?: Float32Array | null
  month?: number
  windMonths?: number
  /** Render wind/current layers as particle trails instead of arrows. */
  particleMode?: boolean
  /** Planet radius (metres) for the particle integrator. */
  planetRadiusM?: number
  axialTiltDeg?: number
  /** Render the SVG graticule. Off in clean/recording mode. */
  showGraticule?: boolean
  /** Fired when the user deliberately scrolls in past MAX_ZOOM. */
  onZoomInPastMax?: (center: LonLat, zoom: number) => void
  /** Fired when the user deliberately scrolls out past zoom=1. */
  onZoomOutPastMin?: () => void
  /** Derived settlements for the active world+branch (G4 phase 1A). */
  waterScene?: GlobalWater
  network?: NetworkScene
  settlements?: SettlementDocument | null
  /** Minimum tier rank selected by the layer filter (1 = village … 4 = metropolis). */
  settlementMinTierRank?: number
  settlementFunctions?: readonly SettlementFunction[] | null
  settlementLabels?: boolean
  /** Deep-linked settlement to centre the map on once. */
  settlementFocus?: Focus | null
  selectedSettlementId?: string | null
  onSettlementClick?: (record: SettlementRecord | null) => void
  /** Fired when the settlement marker under the pointer changes. */
  onSettlementHover?: (record: SettlementRecord | null) => void
}

export interface CursorInfo {
  lon: number
  lat: number
  elevation: number
  elevationM: number
  pixelX: number
  pixelY: number
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_ZOOM = REGION_ENTRY_ZOOM
// camera visible height at zoom=1
const BASE_VIS_H = 2 * 5 * Math.tan(THREE.MathUtils.degToRad(25))

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function MapViewer({
  metadata,
  elevation,
  terrainSource = 'mesh',
  voronoiCells,
  migration, candidatePlates,
  platePoles,
  nativePlates,
  cvtMesh, cellIdMap = null, yearlyData, textureSize,
  layers,
  windCells,
  windGridColumns,
  fixedWindScale,
  onZoomChange,
  onViewStateChange,
  onCursorMove,
  inspectTerrainOnTap = false,
  onCellHover,
  onCellClick, comparison, measurement,
  onPickPoint,
  onClearSelection,
  onReady,
  onScalarFrameRendered,
  lowMemory = false,
  baseImage = null,
  readout = null,
  cube = null,
  hillshade = false,
  viewResetRevision = 0,
  hoveredCell,
  selectedCells,
  regionBoundary,
  regionFocus,
  regionMoveRevision,
  sunLongitudeDeg = 0,
  solarDeclinationDeg = 0,
  dayNight = false, lightSites,
  trialTemperature = null,
  trialTerrain = null,
  scalarThematic = null,
  koppenTexture = null,
  uccTexture = null,
  monthlyWindEast = null,
  windMonths,
  monthlyWindNorth = null,
  month = 0,
  particleMode = false,
  planetRadiusM,
  axialTiltDeg, showGraticule = true,
  onZoomInPastMax,
  onZoomOutPastMin,
  network, waterScene,
  settlements = null,
  settlementMinTierRank = 1,
  settlementFunctions = null,
  settlementLabels = false,
  settlementFocus = null,
  selectedSettlementId = null,
  onSettlementClick,
  onSettlementHover,
}: MapViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<WebGLRenderer | null>(null)
  const sceneRef = useRef<THREE.Scene | null>(null)
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null)
  const meshRef = useRef<THREE.Mesh | null>(null)
  const ghostLeftRef = useRef<THREE.Mesh | null>(null)
  const ghostRightRef = useRef<THREE.Mesh | null>(null)
  const [containerSize, setContainerSize] = useState({ width: 800, height: 400 })
  const [rendererReady, setRendererReady] = useState(false)
  const [settlementHover, setSettlementHover] = useState<{ record: SettlementRecord; x: number; y: number } | null>(null)
  const settlementHoverRecordRef = useRef<SettlementRecord | null>(null)
  const onSettlementHoverRef = useRef(onSettlementHover)
  settlementHoverRecordRef.current = settlementHover?.record ?? null
  onSettlementHoverRef.current = onSettlementHover
  const settlementHoverId = settlementHover?.record.id ?? null
  useEffect(() => {
    onSettlementHoverRef.current?.(settlementHoverRecordRef.current)
  }, [settlementHoverId])
  useEffect(() => () => onSettlementHoverRef.current?.(null), [])

  // --- View state ---
  const [mapCenter, setMapCenter] = useState<LonLat>(() => regionFocus ?? { lon: 0, lat: 0 })
  const [zoom, setZoomState] = useState(1)

  // --- Refs for render loop (updated synchronously with state) ---
  const mapCenterRef = useRef(mapCenter)
  const zoomRef = useRef(1)
  const viewportRef = useRef(containerSize)
  const autoFit = useRef(true)
  /** Allocation-free projector handed to the particle overlay. */
  const mapPointProjectRef = useRef<PointProjector | null>(null)
  const windArrowProjectRef = useRef<WindArrowProjector | null>(null)

  // Sync helpers: update BOTH state and ref immediately
  const syncMapCenter = useCallback((mc: LonLat) => {
    const next = constrainCenter(mc, viewportRef.current, zoomRef.current)
    if (next.lon === mapCenterRef.current.lon && next.lat === mapCenterRef.current.lat) return
    mapCenterRef.current = next
    setMapCenter(next)
  }, [])
  const syncZoom = useCallback((z: number) => {
    zoomRef.current = z
    setZoomState(z)
  }, [])
  useEffect(() => {
    if (regionFocus) syncMapCenter(regionFocus)
  }, [regionFocus, regionMoveRevision, syncMapCenter])
  const comparing = !!comparison
  const prior = useRef<{ center: LonLat; zoom: number; fit: boolean } | null>(null)
  useEffect(() => {
    if (comparing) prior.current ??= { center: mapCenterRef.current, zoom: zoomRef.current, fit: autoFit.current }
    else if (prior.current) {
      autoFit.current = prior.current.fit
      syncZoom(prior.current.fit ? defaultMapZoom(viewportRef.current) : prior.current.zoom)
      syncMapCenter(prior.current.center)
      prior.current = null
    }
  }, [comparing, syncZoom, syncMapCenter])
  useEffect(() => {
    if (!settlementFocus) return
    if (settlementFocus.flatSpan) {
      const [dx, dy] = settlementFocus.flatSpan
      const { width, height } = viewportRef.current
      const scale = Math.min(width / 360, height / 180)
      autoFit.current = false
      syncZoom(Math.max(1, Math.min(24, 0.68 * Math.min(width / (dx || 1), height / (dy || 1)) / scale)))
    }
    syncMapCenter(settlementFocus)
  }, [settlementFocus?.id, syncMapCenter, syncZoom])
  // Reset button: return to the initial centre and zoom, like a fresh load.
  const resetRevisionRef = useRef(0)
  useEffect(() => {
    if (resetRevisionRef.current === viewResetRevision) return
    resetRevisionRef.current = viewResetRevision
    autoFit.current = true
    syncZoom(Math.min(MAX_ZOOM, defaultMapZoom(viewportRef.current)))
    syncMapCenter(regionFocus ?? { lon: 0, lat: 0 })
  }, [viewResetRevision, regionFocus, syncMapCenter, syncZoom])

  // Map dimensions
  const mapW = metadata?.width ?? 2048
  const mapH = metadata?.height ?? 1024
  const seaLevel = metadata?.sea_level_m ?? 0.0
  const elevMin = metadata?.elevation_min_m ?? -11000
  const elevMax = metadata?.elevation_max_m ?? 9000
  // Cursor readouts sample the elevation truth while it is the terrain source.
  const readoutData = readout?.data ?? elevation
  const readW = readout?.width ?? mapW
  const readH = readout?.height ?? mapH
  const readMin = cube?.minM ?? readout?.minM ?? elevMin
  const readMax = cube?.maxM ?? readout?.maxM ?? elevMax


  // Cell-ID map and layer bakes.  On phones both are capped at 2048 px wide
  // (same cap as usePlanetViewState) so the base textures, overlay textures and
  // cell-ID map share one memory budget instead of exceeding the GPU.
  const meshSize = useMemo(() => {
    if (textureSize) return textureSize
    const size = meshTextureDimensions(metadata)
    if (!lowMemory || size.width <= 2048 || size.width <= 0) return size
    return { width: 2048, height: Math.max(1, Math.round(size.height * 2048 / size.width)) }
  }, [textureSize, metadata, lowMemory])
  const canPickCell = !!(cvtMesh?.grid || cellIdMap)

  /** Pick cube cells directly. Legacy sites use the rendered ID texture. */
  const cellAtLonLat = useCallback((lon: number, lat: number): number => {
    if (cvtMesh?.grid) return cubeCellId(cvtMesh.grid, lon, lat)
    if (cellIdMap && meshSize.width > 0 && meshSize.height > 1) {
      const px = Math.max(0, Math.min(meshSize.width - 1,
        Math.round(((lon + 180) / 360) * (meshSize.width - 1))))
      const py = Math.max(0, Math.min(meshSize.height - 1,
        Math.round(((90 - lat) / 180) * (meshSize.height - 1))))
      const id = cellIdMap[py * meshSize.width + px]
      return id === 0xffffffff ? -1 : id
    }
    return -1
  }, [cvtMesh, cellIdMap, meshSize.width, meshSize.height])

  const { t } = useTranslation('map')
  // First-frame signal for the page's loading gate.  Re-armed whenever the
  // elevation data changes (planet / branch / terrain source switch).
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady
  const readyNotified = useRef(false)
  useEffect(() => { readyNotified.current = false }, [elevation])
  /** Set while a finger is on the map; compatibility mouse events emitted for
   *  touch must not run hover hit-testing or wheel handling. */
  const touchActiveRef = useRef(false)

  // Drag state
  const [isDragging, setIsDragging] = useState(false)
  const dragStart = useRef({ x: 0, y: 0, mapCenter: { lon: 0, lat: 0 } })

  // rAF throttle
  const rafRef = useRef<number>(0)
  const lastMousePos = useRef<{ px: number; py: number } | null>(null)

  // --- Container resize observer ---
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const observer = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect
      if (width <= 0 || height <= 0) return
      const size = { width, height }
      viewportRef.current = size
      if (autoFit.current) syncZoom(Math.min(MAX_ZOOM, defaultMapZoom(size)))
      syncMapCenter(mapCenterRef.current)
      setContainerSize(size)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [syncMapCenter, syncZoom])

  // --- Day/night sun params (radians for the shaders / CPU pass) ---
  const sunLonRad = (sunLongitudeDeg * Math.PI) / 180
  const sunDecRad = (solarDeclinationDeg * Math.PI) / 180
  const dayNightNum = dayNight ? (lightSites ? 2 : 1) : 0

  // --- GPU materials ---
  // Cell hover/selection highlights are drawn by the SVG overlay (not baked
  // into the texture), so hovering never triggers a texture re-bake.

  // Opacity sliders fire many events per frame; coalesce so the composite
  // pass (and any data-driven re-bake) runs at most once per animation frame.
  const renderLayers = useRafCoalesced(layers)

  const { material: gpuMaterial, renderComposite: gpuRenderComposite, warmOverlays: gpuWarmOverlays } = useGPUTerrain({
    elevation, width: mapW, height: mapH, seaLevel,
    terrainSource, meshWidth: meshSize.width, meshHeight: meshSize.height,
    elevMinM: elevMin, elevMaxM: elevMax,
    layers: renderLayers, cvtMesh, nativePlates, cellIdMap, yearlyData,
    namingRegions: settlements?.naming?.regions,
    sitingWater: settlements?.sitingWater,
    scalarThematic, koppenTexture,
    uccTexture,
    flipHorizontal: false,  // PlaneGeometry, not SphereGeometry
    sunLonRad, sunDecRad, dayNight: dayNightNum, lowMemory,
    baseImage: trialTerrain ? null : baseImage,
    hillshade: trialTerrain ? false : hillshade,
    reliefRaster: trialTerrain ? null : readout,
    cube: trialTerrain ? null : cube,
    ...(trialTerrain && {
      elevation: trialTerrain.elevation, width: GRID_W, height: GRID_H,
      terrainSource: 'raster', meshWidth: GRID_W, meshHeight: GRID_H,
      seaLevel: trialTerrain.params.seaLevelM, elevMinM: trialTerrain.params.elevMinM, elevMaxM: trialTerrain.params.elevMaxM,
      cvtMesh: null, cellIdMap: null, monthlyTemperature: trialTemperature,
    }),
  })

  // Ref so the (stable) rAF render loop always sees the current callback.
  const gpuCompositeRef = useRef(gpuRenderComposite)
  gpuCompositeRef.current = gpuRenderComposite
  const scalarFrameRef = useRef({ scalarThematic, onScalarFrameRendered })
  useEffect(() => {
    scalarFrameRef.current = { scalarThematic, onScalarFrameRendered }
  }, [scalarThematic, onScalarFrameRendered])

  useEffect(() => {
    if (rendererReady && rendererRef.current) return gpuWarmOverlays(rendererRef.current)
  }, [rendererReady, gpuWarmOverlays])

  const useGPU = gpuMaterial !== null
  useEffect(() => {
    if (gpuMaterial) Object.assign(gpuMaterial.uniforms, migrationUniforms(migration), plateUniforms(candidatePlates), lakeUniforms(waterScene?.lake))
  }, [gpuMaterial, migration, candidatePlates, waterScene?.lake])

  // --- WebGL init ---
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const renderer = new WebGLRenderer({ canvas, antialias: true })
    // sRGB textures + sRGB output: decode on sample, encode on write — a correct
    // round-trip for the pre-baked sRGB colour data (no double-encoding).
    renderer.outputColorSpace = THREE.SRGBColorSpace
    rendererRef.current = renderer
    const scene = new THREE.Scene()
    scene.background = new THREE.Color('#0b141a')
    sceneRef.current = scene
    const camera = new THREE.PerspectiveCamera(50, 2, 0.01, 100)
    camera.up.set(0, 0, -1)
    camera.position.set(0, 5, 0)
    camera.lookAt(0, 0, 0)
    cameraRef.current = camera
    setRendererReady(true)
    return () => {
      renderer.dispose()
      // dispose() releases Three's caches, but the browser can keep the
      // detached drawing buffer alive. StrictMode can reuse this canvas
      // in a second setup before the microtask runs.
      queueMicrotask(() => {
        if (rendererRef.current?.domElement !== canvas) renderer.forceContextLoss()
      })
      scene.clear()
      rendererRef.current = null
      sceneRef.current = null
      cameraRef.current = null
      meshRef.current = null
      ghostLeftRef.current = null
      ghostRightRef.current = null
    }
  }, [])

  // --- Mesh creation ---
  useEffect(() => {
    if (!rendererReady || !sceneRef.current || !cameraRef.current || !rendererRef.current) return
    const scene = sceneRef.current
    const camera = cameraRef.current
    const renderer = rendererRef.current

    for (const m of [meshRef.current, ghostLeftRef.current, ghostRightRef.current]) {
      if (m) { scene.remove(m); m.geometry.dispose(); if (m.material instanceof THREE.Material) m.material.dispose() }
    }
    ghostLeftRef.current = null; ghostRightRef.current = null
    let mat: THREE.Material | null
    if (useGPU) {
      mat = gpuMaterial!
    } else {
      mat = null
    }
    if (!mat) return

    const plane = mapFrame(containerSize)
    const unitsPerPixel = BASE_VIS_H / containerSize.height
    const geo = new THREE.PlaneGeometry(plane.width * unitsPerPixel, plane.height * unitsPerPixel)
    const mesh = new THREE.Mesh(geo, mat)
    mesh.rotation.x = -Math.PI / 2
    scene.add(mesh)
    meshRef.current = mesh

    // Ghost meshes: the cylindrical projection wraps horizontally, so the
    // seam is hidden by repeating the plane one width to each side.
    for (const dir of [-1, 1]) {
      const g = new THREE.Mesh(geo, gpuMaterial!)
      g.rotation.x = -Math.PI / 2
      scene.add(g)
      if (dir === -1) ghostLeftRef.current = g
      else ghostRightRef.current = g
    }

    camera.aspect = containerSize.width / containerSize.height
    camera.updateProjectionMatrix()
    renderer.setSize(containerSize.width, containerSize.height)
    gpuCompositeRef.current?.(renderer)
    renderer.render(scene, camera)

    return () => {
      // Cleanup meshes on unmount / re-creation
      for (const ref of [meshRef, ghostLeftRef, ghostRightRef]) {
        const m = ref.current
        if (m) {
          scene.remove(m)
          m.geometry?.dispose()
          if (m.material instanceof THREE.Material) m.material.dispose()
        }
      }
    }
  }, [rendererReady, useGPU, gpuMaterial, mapW, mapH, containerSize])

  const lights = useNightLights(lightSites, false, sunLongitudeDeg, solarDeclinationDeg)
  useEffect(() => {
    if (!lights || !rendererReady || !gpuMaterial) return
    // Attach to the moving planes so wrapping and panning use the same transform.
    const copies = [meshRef, ghostLeftRef, ghostRightRef].flatMap(({ current: plane }) => {
      if (!plane) return []
      const { width, height } = (plane.geometry as THREE.PlaneGeometry).parameters
      const copy = lights.clone()
      copy.onBeforeRender = lights.onBeforeRender
      copy.scale.set(width, height, 1)
      plane.add(copy)
      return [copy]
    })
    return () => { for (const copy of copies) copy.removeFromParent() }
  }, [lights, rendererReady, gpuMaterial, mapW, mapH, containerSize])

  const vp = containerSize
  const { insetX, insetY } = mapFrame(vp, zoom)

  // --- Forward projection (for SVG overlay) ---
  const project = useCallback(
    (lon: number, lat: number) => {
      // Use ref for zoom to stay in sync with render loop (no 1-frame lag)
      return lonLatToScreen({ lon, lat }, { mapCenter: mapCenterRef.current, zoom: zoomRef.current }, vp)
    },
    // Refs used inside for accuracy (no 1-frame lag), but mapCenter/zoom
    // in deps to trigger SVG re-render on pan.
    [vp, mapCenter, zoom],
  )

  const settlementOpacity = layers?.settlements ?? 0
  const projectedSettlements = useMemo(
    () => settlementOpacity > 0
      ? projectSettlementMarkers(settlements, zoom, project, containerSize.width, containerSize.height,
        selectedSettlementId, settlementMinTierRank, settlementFunctions)
      : [],
    [settlements, zoom, project, containerSize.width, containerSize.height, selectedSettlementId, settlementOpacity,
      settlementMinTierRank, settlementFunctions],
  )

  const measureName = useMemo(labelMeasure, [])
  const { names: labelLayout, markers: settlementMarkers } = useMemo(() => {
    if (!settlementLabels || !projectedSettlements.length) return { markers: projectedSettlements, names: [] }
    const candidates = settlementLabelMarkers(projectedSettlements, settlementLabelRankForZoom(zoom),
      selectedSettlementId, settlementLabelLimitForZoom(zoom))
    return placeSettlementLabels(candidates, containerSize.width, containerSize.height, selectedSettlementId,
      row => settlementDisplayName(row, tier => t(`settlement.tierLabel.${tier}`)), measureName, projectedSettlements)
  }, [settlementLabels, projectedSettlements, zoom, selectedSettlementId, containerSize.width, containerSize.height, measureName, t])

  // --- Reverse projection (screen → geographic) ---
  const unproject = useCallback(
    (px: number, py: number) => {
      return pickMapPoint(px, py, { mapCenter: mapCenterRef.current, zoom: zoomRef.current }, vp)
    },
    [vp, mapCenter, zoom],
  )

  // Particle projector: screen positions are CSS pixels relative to the view
  // container.  The epoch changes with the view, letting the trail canvas clear
  // on pan/zoom instead of smearing old screen-space segments.
  if (measurement || comparison || particleMode || platePoles || migration || network?.visible || waterScene?.visible) {
    const projector = ((lon, lat, out, direction) => {
      const p = project(lon, lat)
      out.x = p.x
      out.y = p.y
      out.edgeFade = 1
      if (direction) {
        // Equirectangular longitude stretches east-west distances by sec(latitude).
        direction.dx = direction.east
        direction.dy = -direction.north * Math.cos(lat * Math.PI / 180)
      }
      return true
    }) as PointProjector
    projector.epoch = hashViewKey(
      `${mapCenter.lon}|${mapCenter.lat}|${zoom}|${containerSize.width}x${containerSize.height}`,
    )
    projector.unproject = unproject
    mapPointProjectRef.current = projector
  }

  // The equirectangular projection keeps east horizontal and north vertical.
  windArrowProjectRef.current = windCells ? (lon, lat) => ({
    ...project(lon, lat), edgeFade: 1, zoomScale: zoom, ex: 1, ey: 0, nx: 0, ny: -1,
  }) : null

  // --- Continuous render loop ---
  useEffect(() => {
    let rafId: number
    let renderedScalar: typeof scalarThematic = null
    const loop = () => {
      const renderer = rendererRef.current
      const scene = sceneRef.current
      const camera = cameraRef.current
      const mesh = meshRef.current
      if (renderer && scene && camera && mesh) {
        const mc = mapCenterRef.current
        const z = Math.max(1, Math.min(MAX_ZOOM, zoomRef.current))

        camera.position.y = 5 / z
        camera.lookAt(0, 0, 0)

        // Use the actual plane dimensions for both panning and seam copies.
        const { width: worldW, height: worldH } = (mesh.geometry as THREE.PlaneGeometry).parameters
        mesh.position.x = -(mc.lon / 360) * worldW
        mesh.position.z = (mc.lat / 180) * worldH

        if (ghostLeftRef.current)
          ghostLeftRef.current.position.set(mesh.position.x - worldW, 0, mesh.position.z)
        if (ghostRightRef.current)
          ghostRightRef.current.position.set(mesh.position.x + worldW, 0, mesh.position.z)

        // Compose layer textures into the shared target (cheap fullscreen quad).
        gpuCompositeRef.current?.(renderer)
        renderer.render(scene, camera)
        const scalarFrame = scalarFrameRef.current
        if (scalarFrame.scalarThematic !== renderedScalar) {
          renderedScalar = scalarFrame.scalarThematic
          if (renderedScalar) scalarFrame.onScalarFrameRendered?.()
        }
        if (!readyNotified.current) {
          readyNotified.current = true
          onReadyRef.current?.()
        }
      }
      rafId = requestAnimationFrame(loop)
    }
    rafId = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafId)
  }, [])

  // --- Mouse handlers ---

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (touchActiveRef.current) return
      if (e.button !== 0 && e.button !== 1) return
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return
      setIsDragging(true)
      mouseDownPosRef.current = { x: e.clientX, y: e.clientY, dragged: false }
      dragStart.current = {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        mapCenter: { ...mapCenter },
      }
    },
    [mapCenter],
  )

  const handleMouseUp = useCallback(() => setIsDragging(false), [])

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (touchActiveRef.current) return
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top

      if (isDragging) {
        const dx = px - dragStart.current.x
        const dy = py - dragStart.current.y
        if (mouseDownPosRef.current && Math.hypot(dx, dy) > 6) mouseDownPosRef.current.dragged = true
        const startState: MapViewState = {
          mapCenter: dragStart.current.mapCenter,
          zoom,
        }
        const next = applyDrag(startState, { dx, dy }, vp)
        syncMapCenter(next.mapCenter)
        return
      }

      // Hover: rAF throttled
      lastMousePos.current = { px, py }
      if (rafRef.current) return
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0
        const pos = lastMousePos.current
        if (!pos) return
        const ll = unproject(pos.px, pos.py)
        if (!ll) {
          setSettlementHover(null)
          onCursorMove?.(null)
          onCellHover?.(null)
          return
        }
        if (settlementMarkers.length) {
          const hit = nearestSettlementMarker(settlementMarkers, pos.px, pos.py, 10, labelLayout)
          if (hit) {
            setSettlementHover({ record: hit.record, x: hit.x, y: hit.y })
            onCellHover?.(null)
          } else {
            setSettlementHover(null)
          }
        } else {
          setSettlementHover(null)
        }
        if (!readoutData && !cube) return

        // Elevation lookup
        const ep = lonLatToArrayPixel(ll, readW, readH)
        const elev = cube ? cube.at(ll.lon, ll.lat) : ep && readoutData ? (readoutData[ep.py * readW + ep.px] ?? 0) : 0

        // Cell lookup (KD-tree on desktop, cell-ID map on phones)
        const cellId = canPickCell ? cellAtLonLat(ll.lon, ll.lat) : -1
        if (canPickCell) onCellHover?.(cellId >= 0 ? cellId : null)
        // The truth picture is read per pixel; the cell mean stands in for the bakes.
        const meshElev = !cube && !readout && terrainSource === 'mesh' && cellId >= 0 ? voronoiCells[cellId]?.elevation : undefined
        onCursorMove?.({
          lon: Math.round(ll.lon * 100) / 100,
          lat: Math.round(ll.lat * 100) / 100,
          elevation: meshElev == null ? elev : (meshElev - readMin) / (readMax - readMin || 1),
          elevationM: meshElev ?? normalisedToMeters(elev, readMin, readMax),
          pixelX: ep?.px ?? 0,
          pixelY: ep?.py ?? 0,
        })
      })
    },
    [readoutData, readW, readH, readMin, readMax, cube, readout, isDragging, zoom, mapCenter, vp,
     onCursorMove, onCellHover, canPickCell, cellAtLonLat, terrainSource, voronoiCells, settlementMarkers, labelLayout],
  )

  // --- Touch: single-finger pan + two-finger pinch zoom ---
  // The desktop handlers above only cover mouse input; without these the
  // browser scrolls/zooms the whole page when a finger drags on the canvas.
  const touchRef = useRef<{
    mode: 'pan' | 'pinch'
    startX: number
    startY: number
    startCenter: { lon: number; lat: number }
    startZoom: number
    startDistance: number
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)
  // Mouse-down position, so a pan that ends with a click does not select or pick.
  const mouseDownPosRef = useRef<{ x: number; y: number; dragged: boolean } | null>(null)

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return
    suppressClickRef.current = false
    touchActiveRef.current = true
    if (e.touches.length >= 2) {
      const [a, b] = [e.touches[0], e.touches[1]]
      touchRef.current = {
        mode: 'pinch',
        startX: (a.clientX + b.clientX) / 2 - rect.left,
        startY: (a.clientY + b.clientY) / 2 - rect.top,
        startCenter: { ...mapCenterRef.current }, startZoom: zoomRef.current,
        startDistance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
        moved: true,
      }
      return
    }
    const touch = e.touches[0]
    touchRef.current = {
      mode: 'pan',
      startX: touch.clientX - rect.left, startY: touch.clientY - rect.top,
      startCenter: { ...mapCenterRef.current }, startZoom: zoomRef.current,
      startDistance: 0, moved: false,
    }
  }, [])

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    const touch = touchRef.current
    if (!touch) return
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return
    if (touch.mode === 'pinch' && e.touches.length >= 2) {
      const [a, b] = [e.touches[0], e.touches[1]]
      const distance = Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY))
      const nextZoom = Math.max(1, Math.min(MAX_ZOOM, touch.startZoom * distance / touch.startDistance))
      const next = applyZoom({ mapCenter: touch.startCenter, zoom: touch.startZoom },
        nextZoom / touch.startZoom, { x: touch.startX, y: touch.startY }, vp)
      const dx = (a.clientX + b.clientX) / 2 - rect.left - touch.startX
      const dy = (a.clientY + b.clientY) / 2 - rect.top - touch.startY
      autoFit.current = false
      suppressClickRef.current = true
      syncZoom(nextZoom)
      syncMapCenter(applyDrag(next, { dx, dy }, vp).mapCenter)
      return
    }
    if (e.touches.length !== 1) return
    const point = e.touches[0]
    const dx = (point.clientX - rect.left) - touch.startX
    const dy = (point.clientY - rect.top) - touch.startY
    if (Math.hypot(dx, dy) > 6) {
      touch.moved = true
      suppressClickRef.current = true
    }
    const next = applyDrag({ mapCenter: touch.startCenter, zoom: touch.startZoom }, { dx, dy }, vp)
    syncMapCenter(next.mapCenter)
  }, [syncMapCenter, syncZoom, vp])

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (e.touches.length === 0) {
      touchRef.current = null
      touchActiveRef.current = false
      return
    }
    // One finger lifted after a pinch: continue as a pan with the remaining one.
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) { touchRef.current = null; return }
    const point = e.touches[0]
    touchActiveRef.current = true
    touchRef.current = {
      mode: 'pan',
      startX: point.clientX - rect.left, startY: point.clientY - rect.top,
      startCenter: { ...mapCenterRef.current }, startZoom: zoomRef.current,
      startDistance: 0, moved: true,
    }
  }, [])

  // --- Zoom (native non-passive wheel listener) ---
  // React attaches wheel listeners passively, so preventDefault() inside an
  // onWheel handler is ignored and logs a console warning; attach our own with
  // { passive: false } so the page does not scroll under the map.
  const onZoomInPastMaxRef = useRef(onZoomInPastMax)
  onZoomInPastMaxRef.current = onZoomInPastMax
  const onZoomOutPastMinRef = useRef(onZoomOutPastMin)
  onZoomOutPastMinRef.current = onZoomOutPastMin
  const zoomInOvershootRef = useRef(createOvershootDetector())
  const zoomOutOvershootRef = useRef(createOvershootDetector())
  const [zoomInProgress, setZoomInProgress] = useState(0)
  const [zoomOutProgress, setZoomOutProgress] = useState(0)
  const zoomDecayTimerRef = useRef<number>(0)
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      if (event.deltaY < 0 && zoomRef.current >= MAX_ZOOM - 1e-6 && onZoomInPastMaxRef.current) {
        zoomOutOvershootRef.current.reset()
        setZoomOutProgress(0)
        const step = zoomInOvershootRef.current.push(Math.abs(event.deltaY))
        setZoomInProgress(step.progress)
        if (zoomDecayTimerRef.current) window.clearTimeout(zoomDecayTimerRef.current)
        if (step.triggered) {
          onZoomInPastMaxRef.current({ ...mapCenterRef.current }, MAX_ZOOM)
          setZoomInProgress(0)
        } else {
          zoomDecayTimerRef.current = window.setTimeout(() => setZoomInProgress(0), 650)
        }
        return
      }
      if (event.deltaY > 0 && zoomRef.current <= 1 + 1e-6 && onZoomOutPastMinRef.current) {
        zoomInOvershootRef.current.reset()
        setZoomInProgress(0)
        const step = zoomOutOvershootRef.current.push(event.deltaY)
        setZoomOutProgress(step.progress)
        if (zoomDecayTimerRef.current) window.clearTimeout(zoomDecayTimerRef.current)
        if (step.triggered) {
          onZoomOutPastMinRef.current()
          setZoomOutProgress(0)
        } else {
          zoomDecayTimerRef.current = window.setTimeout(() => setZoomOutProgress(0), 650)
        }
        return
      }
      zoomInOvershootRef.current.reset()
      zoomOutOvershootRef.current.reset()
      setZoomInProgress(0)
      setZoomOutProgress(0)
      const factor = event.deltaY > 0 ? 0.9 : 1.1
      const current = zoomRef.current
      const nextZoom = Math.max(1, Math.min(MAX_ZOOM, current * factor))
      const rect = element.getBoundingClientRect()
      const next = applyZoom({ mapCenter: mapCenterRef.current, zoom: current }, nextZoom / current,
        { x: event.clientX - rect.left, y: event.clientY - rect.top }, viewportRef.current)
      autoFit.current = false
      syncZoom(nextZoom)
      syncMapCenter(next.mapCenter)
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', onWheel)
      if (zoomDecayTimerRef.current) window.clearTimeout(zoomDecayTimerRef.current)
    }
  }, [syncMapCenter, syncZoom])

  const previewRegionBoundary = useMemo(() => {
    if (zoomInProgress <= 0) return null
    const radiusKm = (planetRadiusM ?? 6371000) / 1000
    const nextWindow = computeRegionWindowForZoom(mapCenter, radiusKm, MAX_ZOOM)
    return readRegionBoundary(encodeRegionWindow(nextWindow), radiusKm)
  }, [zoomInProgress, mapCenter, planetRadiusM])

  // --- Click ---
  // Picking mode (region centre) consumes plain clicks and taps; otherwise
  // Ctrl+click (single) toggles a cell without replacing other selections.
  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      if (suppressClickRef.current) { suppressClickRef.current = false; return }
      const start = mouseDownPosRef.current
      mouseDownPosRef.current = null
      // A pan releases with a click on the same element; treat movement as a drag.
      if (start && (start.dragged || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6)) return
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return
      const px = e.clientX - rect.left
      const py = e.clientY - rect.top
      const ctrl = e.ctrlKey || e.metaKey
      if (measurement) {
        const point = unproject(px, py)
        if (point) measurement.add(point)
        return
      }
      if (onSettlementClick && !onPickPoint && !ctrl) {
        const hit = nearestSettlementMarker(settlementMarkers, px, py, 10, labelLayout)
        if (hit || selectedSettlementId) onSettlementClick(hit?.record ?? null)
        if (hit) return
      }
      const ll = unproject(px, py)
      if (!ll) return
      // Ctrl/Cmd+click keeps its cell-selection meaning, so the "Use selected
      // point" workflow still works while the region form is open.
      if (onPickPoint && !ctrl) {
        onPickPoint({ lon: Math.round(ll.lon * 100) / 100, lat: Math.round(ll.lat * 100) / 100 })
        return
      }
      const isTouch = (e.nativeEvent as PointerEvent)?.pointerType === 'touch' ||
        (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
      // Plain click pans (desktop); a tap selects the cell on touch devices.
      if (!ctrl && !isTouch && !comparing) return
      const canReadRaster = inspectTerrainOnTap || Boolean(trialTemperature)
      if (!canPickCell && !canReadRaster) return
      const cellId = cellAtLonLat(ll.lon, ll.lat)
      if (cellId >= 0 || canReadRaster) {
        if (cellId >= 0) onCellClick?.(cellId, ctrl, ll)
        // A tap fires no mousemove, so update cursor/hover explicitly.
        const ep = lonLatToArrayPixel(ll, readW, readH)
        const elev = cube ? cube.at(ll.lon, ll.lat) : ep && readoutData ? (readoutData[ep.py * readW + ep.px] ?? 0) : 0
        const meshElev = !cube && !readout && terrainSource === 'mesh' ? voronoiCells[cellId]?.elevation : undefined
        onCursorMove?.({
          lon: Math.round(ll.lon * 100) / 100,
          lat: Math.round(ll.lat * 100) / 100,
          elevation: meshElev == null ? elev : (meshElev - readMin) / (readMax - readMin || 1),
          elevationM: meshElev ?? normalisedToMeters(elev, readMin, readMax),
          pixelX: ep?.px ?? 0,
          pixelY: ep?.py ?? 0,
        })
        onCellHover?.(cellId >= 0 ? cellId : null)
      }
    },
    [measurement, comparing, canPickCell, cellAtLonLat, trialTemperature, inspectTerrainOnTap, unproject, onCellClick, onPickPoint, readoutData, readW, readH, readMin, readMax, cube, readout, onCursorMove, onCellHover, terrainSource, voronoiCells, settlementMarkers, labelLayout, onSettlementClick, selectedSettlementId],
  )

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (touchActiveRef.current) return
      if (!canPickCell || !onCellClick) return
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return
      const x = e.clientX - rect.left
      const y = e.clientY - rect.top
      if (!e.ctrlKey && !e.metaKey && nearestSettlementMarker(settlementMarkers, x, y, 10, labelLayout)) return
      const ll = unproject(x, y)
      if (!ll) return
      const cellId = cellAtLonLat(ll.lon, ll.lat)
      if (cellId >= 0) onCellClick(cellId, e.ctrlKey || e.metaKey, ll)
    },
    [canPickCell, cellAtLonLat, unproject, onCellClick, settlementMarkers, labelLayout],
  )

  /** Right-click clears the selection.  The browser menu is suppressed only
   *  when there is a selection, so right-click elsewhere still behaves
   *  normally. */
  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    if (!onClearSelection) return
    if (e.currentTarget === e.target || (e.target as HTMLElement).tagName === 'CANVAS') {
      e.preventDefault()
      onClearSelection()
    }
  }, [onClearSelection])

  // --- Callback effect (throttled: the page re-renders on every update) ---
  const viewPending = useRef<{
    mapCenter: { lon: number; lat: number }
    zoom: number
    containerWidth: number
    containerHeight: number
  } | null>(null)
  const viewTimer = useRef(0)
  const viewLast = useRef(0)
  useEffect(() => {
    viewPending.current = {
      mapCenter, zoom,
      containerWidth: containerSize.width,
      containerHeight: containerSize.height,
    }
    if (viewTimer.current) return
    const flush = () => {
      viewTimer.current = 0
      viewLast.current = performance.now()
      const state = viewPending.current
      if (!state) return
      onZoomChange?.(state.zoom)
      onViewStateChange?.(state)
    }
    const wait = Math.max(0, 120 - (performance.now() - viewLast.current))
    viewTimer.current = window.setTimeout(flush, wait)
  }, [zoom, mapCenter, containerSize, onZoomChange, onViewStateChange])
  useEffect(() => () => {
    // StrictMode remounts run this cleanup; reset the ref as well, or the next
    // mount sees a stale timer id and never schedules another view-state flush.
    if (viewTimer.current) window.clearTimeout(viewTimer.current)
    viewTimer.current = 0
  }, [])

  // --- Cleanup on leave ---
  const handleMouseLeave = useCallback(() => {
    handleMouseUp()
    if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0 }
    setSettlementHover(null)
    onCursorMove?.(null)
    onCellHover?.(null)
  }, [handleMouseUp, onCursorMove, onCellHover])

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full overflow-hidden bg-[#0b141a] rounded-lg select-none touch-none"
      style={{ cursor: isDragging ? 'grabbing' : 'grab' }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onMouseMove={handleMouseMove}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      onMouseLeave={handleMouseLeave}
    >
      <div className="absolute inset-0"
        style={{ clipPath: insetX || insetY ? `inset(${insetY}px ${insetX}px)` : undefined }}>
        <canvas ref={canvasRef} className="absolute inset-0" />

        {particleMode && !trialTemperature && (
          <>
            <FlowParticles
              projectRef={mapPointProjectRef}
              kind="current"
              cells={voronoiCells}
              opacity={layers?.currents ?? 0}
              planetRadiusM={planetRadiusM}
              cellIdMap={cellIdMap}
              meshWidth={meshSize.width}
              meshHeight={meshSize.height}
              positioning="absolute"
            />
            <FlowParticles
              projectRef={mapPointProjectRef}
              kind="wind"
              cells={windCells ?? voronoiCells}
              opacity={layers?.winds ?? 0}
              monthlyWindEast={monthlyWindEast}
              monthlyWindNorth={monthlyWindNorth}
              month={month}
              planetRadiusM={planetRadiusM}
              positioning="absolute"
            />
          </>
        )}

        {onZoomInPastMax && (
          <CrossScaleZoomHint
            label={t('viewer.transitionToRegion')}
            progress={zoomInProgress}
          />
        )}
        {onZoomOutPastMin && (
          <CrossScaleZoomHint
            label={t('viewer.transitionToStellar')}
            progress={zoomOutProgress}
          />
        )}

        {measurement && <MeasurementOverlay tool={measurement} projectRef={mapPointProjectRef} wrap={mapFrame(vp, zoom).width} />}
        {comparison && <ComparisonPins pair={comparison} projectRef={mapPointProjectRef} />}
        {waterScene?.visible && <RiverOverlay scene={waterScene} projectRef={mapPointProjectRef} wrap={mapFrame(vp, zoom).width} />}
        {network?.visible && <NetworkOverlay scene={network} projectRef={mapPointProjectRef}
          wrap={mapFrame(vp, zoom).width} detail={zoom < 2 ? 'overview' : zoom < 4 ? 'regional' : 'local'} />}
        {migration && <MigrationOverlay scene={migration} projectRef={mapPointProjectRef} />}
        {platePoles && <PlateMotionArrows cells={voronoiCells} poles={platePoles} projectRef={mapPointProjectRef} />}
        {windCells && !particleMode && !trialTemperature && <MapWindArrows
          projectRef={windArrowProjectRef} flatViewport={containerSize}
          voronoiCells={windCells} windOpacity={layers?.winds ?? 0} modelGridColumns={windGridColumns}
          fixedScale={fixedWindScale} monthlyWindEast={monthlyWindEast} monthlyWindNorth={monthlyWindNorth}
          month={month} months={windMonths} />}

        {/* Cell hover/selection highlights — SVG overlay (never baked into the texture,
            (Equirectangular previously baked these into the GPU texture; the SVG
            overlay avoids a full texture re-bake on every hover.) */}
        <MapSvgOverlay
          viewWidth={containerSize.width}
          viewHeight={containerSize.height}
          project={project}
          zoom={zoom}
          panWrapOffset={0}
          voronoiCells={voronoiCells}
          cvtMesh={cvtMesh}
          hoveredCell={hoveredCell}
          selectedCells={selectedCells}
          regionBoundary={previewRegionBoundary ?? regionBoundary}
          currentOpacity={particleMode || trialTemperature ? 0 : layers?.currents ?? 0}
          windOpacity={windCells || particleMode || trialTemperature ? 0 : layers?.winds ?? 0}
          monthlyWindEast={monthlyWindEast}
          monthlyWindNorth={monthlyWindNorth}
          month={month}
          axialTiltDeg={axialTiltDeg}
          showGraticule={showGraticule}
        />

        {settlementOpacity > 0 && settlements && (
          <SettlementOverlay
            markers={settlementMarkers}
            names={labelLayout}
            opacity={settlementOpacity}
            viewWidth={containerSize.width}
            viewHeight={containerSize.height}
            selectedId={selectedSettlementId}
            hoveredId={settlementHover?.record.id ?? null}
          />
        )}
      </div>

      {settlementOpacity > 0 && settlementHover && (
        <div
          className="pointer-events-none absolute z-30 max-w-[240px] rounded border border-space-border bg-space-panel/95 px-2 py-1 text-[11px] text-gray-200 shadow-lg"
          style={{
            left: Math.min(Math.max(4, settlementHover.x + 12), Math.max(4, containerSize.width - 244)),
            top: Math.min(Math.max(4, settlementHover.y + 12), Math.max(4, containerSize.height - 64)),
          }}
        >
          <div className="truncate font-medium text-gray-100">
            {settlementDisplayName(settlementHover.record, tier => t(`settlement.tierLabel.${tier}`))}
          </div>
          <div className="truncate text-gray-400">
            {t(`settlement.tierLabel.${settlementDisplayTier(settlementHover.record.tier)}`)}
            {' · '}
            {settlementHover.record.population.toLocaleString()}
            {' · '}
            {t(`settlement.functionLabel.${settlementHover.record.primary_function}`)}
          </div>
        </div>
      )}
    </div>
  )
}

/** FNV-1a hash of the view key (pan/zoom/size) — used as a trail epoch. */
function hashViewKey(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 16777619)
  }
  return h >>> 0
}

// ---------------------------------------------------------------------------
// Local helper (avoids circular dependency with mapCoords)
// ---------------------------------------------------------------------------

function lonLatToArrayPixel(
  ll: LonLat,
  mapW: number,
  mapH: number,
): { px: number; py: number } | null {
  if (ll.lat < -90 || ll.lat > 90) return null
  const wLon = ((ll.lon + 180) % 360 + 360) % 360
  const px = Math.floor((wLon / 360) * mapW) % mapW
  const py = Math.max(0, Math.min(mapH - 1, Math.floor(((90 - ll.lat) / 180) * mapH)))
  return { px, py }
}
