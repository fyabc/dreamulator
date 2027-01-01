/**
 * Seamless explore renderer on CesiumJS. The engine owns the quadtree globe,
 * screen-space-error LOD, tile streaming, cross-fade, skirts, atmosphere and
 * logarithmic depth; this component supplies the world through two providers
 * (terrain heights and composed imagery, both from the explore tile worker) and
 * keeps the URL camera state, the refine hand-off and the debug HUD in sync.
 *
 * Progressive by construction: the globe appears on the cheap exchange raster,
 * the 8K truth swaps in when decoded, and refinement-repository windows are
 * fetched per tile only where they cover it — so there is no fixed-size relief
 * plane that can linger as a blurry square while the camera zooms.
 */

import './cesiumBase'
import 'cesium/Build/Cesium/Widgets/widgets.css'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import {
  type Billboard, BillboardCollection, BlendingState, BoundingSphere, Cartesian3, Color, ComponentDatatype, DistanceDisplayCondition, Ellipsoid,
  GeographicProjection, Geometry, GeometryAttribute, GeometryInstance, Globe, HorizontalOrigin,
  Material, MaterialAppearance, Math as CesiumMath, Matrix4, NearFarScalar, Primitive, PrimitiveType,
  ScreenSpaceEventType, ShadowMode, SkyAtmosphere, SkyBox, Transforms, VerticalOrigin, Viewer,
} from 'cesium'
import { api, API_BASE } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { useExploreSurface } from './useExploreSurface'
import useCellIdMap from '../map/useCellIdMap'
import { usePaletteStore } from '../../stores/paletteStore'
import { createOvershootDetector, heightToSpanKm } from '../map/crossScaleZoom'
import { scatteringMix } from '../voxel/atmosphereSky'
import { ExploreTileClient, sharedExploreClient, shouldRefreshTiles } from './exploreTileClient'
import {
  makeEllipsoid, makeImageryProvider, makeTerrainProvider, makeTilingScheme, type ProviderCounters,
} from './cesiumProviders'
import ExploreNavigation, { type NavigationView } from './ExploreNavigation'
import type { CityCatalogEntry } from '../../api/city'
import ExploreShortcuts from './ExploreShortcuts'
import ExploreTouchControls from './ExploreTouchControls'
import ExploreDebugHud, { type ExploreHudData } from './ExploreDebugHud'
import { ExploreCameraController, type ExploreCameraCommand, type ExploreRegime } from './exploreCamera'
import { createFilmCamera } from './exploreFilm'
import { MotionResolution } from './motionResolution'
import { installClouds } from './exploreClouds'
import { ExploreSkyRenderer, type ExploreSkyBodyStyle, type ExploreSkyPayload } from './exploreSky'
import { FOG_TOP_M, SCATTER_FULL_M, nearHaze, stableGroundScattering, sunDirectionAtElevation, twilightAtmosphere } from './exploreAtmosphere'
import { useExploreSky } from './useExploreSky'
import ExplorePanel from './ExplorePanel'
import SkyTimeControl from '../sky/SkyTimeControl'
import { SkyTimePanel } from '../sky/SkyTimePanel'
import CrossScaleZoomHint from '../../components/map/CrossScaleZoomHint'
import { useSkyTime } from '../sky/useSkyTime'
import type { SkyCatalog } from '../sky/types'
import ExploreLoading from './ExploreLoading'
import type { MapMetadata } from '../map/types'
import type { CityPlan } from '../../api/city'
import { createExploreCityLayer, localMetersToLonLat, type ExploreCityLayerHandle } from './exploreCityLayer'
import { cityOrbit, cityWalkHeading, filterCityScatter } from './cityGround'
import { regionOrbit } from './regionOrbit'
import { truthPalette } from '../packs/useRegionElevationSource'
import { useExploreLightingSettings } from '../../stores/exploreLightingSettings'
import { dayClock } from '../sky/timeFormat'
import type { ExploreSkyInfo } from './ExplorePlaceInfoPanel'
import {
  TREE_CLUSTER_SPRITE_OFFSET, TREE_SPRITE_URLS, treeSpriteIndex,
} from './treeSprites'
import {
  GROUND_COVER_KIND_BASE, type ExplorePlaceProbe, type ExploreRefinementSources,
} from './exploreTileProtocol'
import { createGroundDetailMask, createGroundDetailMaterial, setCityGroundMask, updateGroundDetailCamera } from './groundDetail'
import {
  GROUND_COVER_ASPECTS, GROUND_COVER_ATLAS_COLS, GROUND_COVER_ATLAS_ROWS,
  GROUND_COVER_ATLAS_URL, GROUND_COVER_FERN_MODEL, GROUND_COVER_GRASS_MODELS,
  GROUND_COVER_MODEL_COUNT, GROUND_COVER_ROCK_START, groundCoverBillboardUrls,
  groundCoverSpriteIndex,
} from './groundCoverSprites'

const CELL_MAP_WIDTH = 2048
const CELL_MAP_HEIGHT = 1024


// Tree sprites are baked from Quaternius Stylized Nature models (see
// treeSprites.ts); every tree renders as a billboard sized in metres.
const TREE_BILLBOARD_W = 128
const TREE_BILLBOARD_H = 128
const CLUSTER_BILLBOARD_W = 150
const CLUSTER_BILLBOARD_H = 100
const TREE_CLUSTER_MIN_KIND = 10
const TREE_STRIDE = 10

/** Shared soft ground-shadow quad assets reused by every near tree: a
 *  sun-stretched directional cast shadow and a tiny night contact patch. */
interface TreeShadowAsset { geometry: Geometry; appearance: MaterialAppearance }

interface CoverChunkData {
  positions: number[]
  normals: number[]
  sts: number[]
  tints: number[]
  indices: number[]
  vertexCount: number
  instanceCount: number
  cx: number
  cy: number
  cz: number
  radiusSq: number
}
let treeShadowAssets: { directional: TreeShadowAsset; contact: TreeShadowAsset } | null = null
function getTreeShadowAssets() {
  if (treeShadowAssets) return treeShadowAssets
  const positions = new Float64Array([
    -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
  ])
  const st = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
  const geometry = new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions,
      }),
      st: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: st,
      }),
    } as unknown as Geometry['attributes'],
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: BoundingSphere.fromVertices(Array.from(positions)),
  })
  const makeAsset = (stops: Array<[number, string]>): TreeShadowAsset => {
    const c = document.createElement('canvas')
    c.width = 64
    c.height = 64
    const ctx = c.getContext('2d')!
    const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30)
    for (const [offset, color] of stops) g.addColorStop(offset, color)
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 64, 64)
    const appearance = new MaterialAppearance({
      material: Material.fromType('Image', { image: c }),
      materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
      flat: true,
      translucent: false,
    })
    // Render in the opaque pass (with explicit alpha blending and no depth
    // write) so the tree cards always cover their own ground shadow. In the
    // translucent pass the blob blends over the opaque trunk of an embedded
    // card and visually cuts the root off the tree.
    appearance.isTranslucent = () => false
    appearance.getRenderState = () => ({
      depthTest: { enabled: true },
      depthMask: false,
      blending: BlendingState.ALPHA_BLEND,
      polygonOffset: { enabled: true, factor: -1, units: -2 },
    })
    return { geometry, appearance }
  }
  treeShadowAssets = {
    directional: makeAsset([[0, 'rgba(0,0,0,0.32)'], [0.55, 'rgba(0,0,0,0.13)'], [1, 'rgba(0,0,0,0)']]),
    contact: makeAsset([[0, 'rgba(0,0,0,0.26)'], [0.55, 'rgba(0,0,0,0.1)'], [1, 'rgba(0,0,0,0)']]),
  }
  return treeShadowAssets
}

export interface CesiumExploreProps {
  sources: ExploreRefinementSources
  world: string
  planet: string
  branch: string | null
  radiusKm: number
  tier: string
  lat: number
  lon: number
  heightKm: number
  meta: MapMetadata | undefined
  waitingForCity: boolean
  pressureAtm: number | undefined
  walk: boolean
  debug: boolean
  /** Pure overlay mode for capture frames (no time bar / HUD). */
  cleanMode?: boolean
  /** City plan overlays (ground land use, roads, water and 3D building massing). */
  cityPlan?: CityPlan
  entryPlan?: CityPlan
  currentFlight?: string
  fitCity: boolean
  aimAtRegion?: boolean
  autoDaylight: boolean
  cityLanding: boolean
  cityEntries?: CityCatalogEntry[]
  onFlyTo: (lat: number, lon: number, heightKm: number) => void
  /** Top-bar time button state: the time panel is hidden until opened. */
  timeOpen?: boolean
  onCloseTime: () => void
  inputMode?: ExploreRegime
  /** Astronomy catalog: enables the real sky and time axis when present. */
  skyCatalog?: SkyCatalog | null
  /** Authored planet rows (planets.yaml) joined for sky body colors. */
  skyBodyStyles?: readonly ExploreSkyBodyStyle[] | null
  /** Current explorer observer sub-point (falls back to the entry lat/lon). */
  observerLat?: number
  observerLon?: number
  /** Explicit camera command (repository tile jump), sequenced so URL echoes
   *  from the live camera never re-trigger it. */
  jump: { lat: number; lon: number; heightKm: number; seq: number; overhead?: boolean } | null
  cameraCommand?: ExploreCameraCommand | null
  onCameraChange?: (lat: number, lon: number, heightKm: number, aglM: number, headingDeg: number, pitchDeg: number) => void
  /** Throttled local sky/time snapshot for the place-info panel. */
  onSkyInfo?: (info: ExploreSkyInfo) => void
  /** Whether the place-info panel is open (drives refined point probes). */
  infoOpen?: boolean
  /** Refined surface probe at the current camera ground point. */
  onFlight?: (digest: string, loaded: boolean, scale?: number) => void
  onPlaceProbe?: (probe: ExplorePlaceProbe) => void
  onZoomOutPastMin?: (info?: { planetDiameterPx?: number; atDays?: number }) => void
  onRegimeChange?: (regime: ExploreRegime) => void
}

export default function CesiumExplore(props: CesiumExploreProps) {
  const { world, planet, branch, radiusKm, tier, meta, debug, jump, sources } = props
  const { t } = useTranslation('map')
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<Viewer | null>(null)
  const setCityRef = useRef<((plan?: CityPlan) => void) | null>(null)
  const clientRef = useRef<ExploreTileClient | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [navigationView, setNavigationView] = useState<NavigationView | null>(null)
  const [failure, setFailure] = useState('')
  const [interrupted, setInterrupted] = useState(false)
  const resumePose = useRef<ReturnType<ExploreCameraController['snapshot']> | null>(null)
  const [hud, setHud] = useState<ExploreHudData | null>(null)
  const [grid, setGrid] = useState(debug)
  const [zoomOutProgress, setZoomOutProgress] = useState(0)
  const zoomOutDecayTimerRef = useRef<number>(0)
  const appliedGridRef = useRef<boolean | null>(null)
  const appliedJumpRef = useRef(0)
  const lastMoveAtRef = useRef(0)
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastReloadAtRef = useRef(0)
  const rebuildImageryRef = useRef<((grid: boolean) => void) | null>(null)
  const cameraControllerRef = useRef<ExploreCameraController | null>(null)
  const skyRendererRef = useRef<ExploreSkyRenderer | null>(null)
  const skyPayloadRef = useRef<ExploreSkyPayload | null>(null)
  const tables = usePaletteStore(s => s.tables)
  const exposure = useExploreLightingSettings(s => s.exposure)

  // Real sky + time axis (existing sky ephemeris; fast path while playing).
  const skyCatalog = props.skyCatalog ?? null
  const skyObserverId = skyCatalog?.bodies?.some(body => body.id === planet) ? planet : null
  const skyEnabled = Boolean(skyCatalog && skyObserverId)
  const skyTime = useSkyTime()
  // The viewer effect is built once; hand it the latest clock ref every frame.
  const skyTimeRef = useRef(skyTime)
  skyTimeRef.current = skyTime
  const observerLat = props.observerLat ?? props.lat
  const observerLon = props.observerLon ?? props.lon
  const { result: skyResult, error: skyError } = useExploreSky({
    world,
    branch,
    observerId: skyObserverId,
    lat: observerLat,
    lon: observerLon,
    atDays: skyTime.atLive,
    enabled: skyEnabled,
    daylight: props.autoDaylight && !skyTime.interacting && skyTime.atLive === 0
      ? { stars: skyCatalog?.stars ?? [], commit: skyTime.setAt } : undefined,
  })
  const skyDayRef = useRef<number | null>(null)
  skyDayRef.current = skyResult?.solar_day_days ?? null
  // Playback speed is expressed in the observer's own solar days; feed the
  // engine's solar-day length into the clock (otherwise it falls back to one
  // Earth day and runs 3.2× slow on the demo satellite).
  const setSolarDay = skyTime.setSolarDay
  const solarDayDays = skyResult?.solar_day_days ?? null
  useEffect(() => { setSolarDay(solarDayDays) }, [setSolarDay, solarDayDays])
  const skyBackground = useQuery({
    queryKey: ['exploreSkyBackground', world, branch],
    queryFn: () => api.getSkyBackground(world, branch),
    enabled: skyEnabled,
    retry: false,
    staleTime: Infinity,
  })
  useEffect(() => {
    const payload: ExploreSkyPayload | null = skyEnabled && skyResult
      ? {
          result: skyResult,
          background: skyBackground.data ?? null,
          stars: skyCatalog?.stars ?? [],
          bodyStyles: props.skyBodyStyles ?? null,
        }
      : null
    skyPayloadRef.current = payload
    skyRendererRef.current?.setSky(payload)
  }, [skyEnabled, skyResult, skyBackground.data, skyCatalog, props.skyBodyStyles])

  // Entry camera and latest callbacks live in refs: the viewer is built once per
  // world/planet, and URL camera updates must never rebuild it.
  const entryRef = useRef(props)
  entryRef.current = props

  const { mesh, exchange, progress } = useExploreSurface(world, planet, branch, meta)
  const cellIdMap = useCellIdMap({ cvtMesh: mesh.data ?? null, width: CELL_MAP_WIDTH, height: CELL_MAP_HEIGHT })
  const preview = useQuery({
    queryKey: ['elevationPreview', world, planet, branch],
    queryFn: ({ signal }) => api.getElevationPreview(world, planet, branch, signal),
    enabled: !!meta && !exchange.data && !meta.browser_heightmap && (!isStaticMode() || !!meta.elevation_preview),
    retry: false, staleTime: Infinity,
  })
  const truth = useQuery({
    queryKey: ['surfaceTruth', world, planet, branch],
    queryFn: () => api.getTruthPngBlob(world, planet, branch),
    // Published city flights already supply local terrain. Keep the global
    // height field off the critical path until the first scene is ready.
    enabled: !!meta && (!isStaticMode() || !(props.waitingForCity || props.entryPlan) || !sources.flights?.length || status === 'ready'),
    retry: false, staleTime: Infinity,
  })

  const clientKey = useMemo(() => meta && JSON.stringify([
    world, planet, branch, tier, radiusKm, meta.sea_level_m, meta.elevation_min_m, meta.elevation_max_m,
    sources.flights?.map(f => ['flight-v4', f.parent, f.entry.digest, f.priority]), meta.truth?.hash, truthPalette(meta), sources.native?.revision, sources.preferBrowser,
    sources.browserTiles.map(tile => [tile.id, tile.signature]),
  ]), [world, planet, branch, tier, radiusKm, meta, sources])
  const waitingForCity = props.waitingForCity
  useEffect(() => {
    if (!clientKey || !meta || !truth.data) return
    // The truth PNG has its own uint16 scale, distinct from the exchange PNG.
    const range = truthPalette(meta)
    sharedExploreClient(clientKey).sendTruth(truth.data,
      range?.min ?? meta.elevation_min_m ?? -1, range?.max ?? meta.elevation_max_m ?? 1)
  }, [clientKey, meta, truth.data])

  useEffect(() => {
    const container = containerRef.current
    if (interrupted || waitingForCity || !clientKey || !container || !meta || !exchange.data || !mesh.data || !cellIdMap) return
    const resume = resumePose.current
    const entry = resume ? {
      ...entryRef.current, walk: false, fitCity: false, aimAtRegion: false, cityLanding: false,
      lat: CesiumMath.toDegrees(resume.position.latitude), lon: CesiumMath.toDegrees(resume.position.longitude),
      heightKm: resume.position.height / 1000,
    } : entryRef.current
    let cancelled = false
    let viewer: Viewer | null = null
    const cleanupExtras: Array<() => void> = []
    const counters: ProviderCounters = { terrainErrors: 0, imageryErrors: 0 }
    const cells = mesh.data.cells
    const hasLandClass = cells.some(cell => cell.water_class === 'land')
    const branchQuery = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    const client = sharedExploreClient(clientKey)
    const exchangeBlob = exchange.data
    client.initialize(() => ({
      cacheScope: clientKey,
      sources,
      exchangeBlob,
      elevMinM: meta.elevation_min_m ?? -1,
      elevMaxM: meta.elevation_max_m ?? 1,
      seaLevelM: meta.sea_level_m ?? 0,
      radiusKm,
      cellIdMap: cellIdMap.slice(),
      cellMapWidth: CELL_MAP_WIDTH,
      cellMapHeight: CELL_MAP_HEIGHT,
      cells: {
        ids: Uint32Array.from(cells, cell => cell.id),
        elevation: Float32Array.from(cells, cell => cell.elevation),
        land: Uint8Array.from(cells, cell => (hasLandClass ? cell.water_class === 'land' : cell.elevation > 0) ? 1 : 0),
        lake: Uint8Array.from(cells, cell => cell.is_lake ? 1 : 0),
        ice: Float32Array.from(cells, cell => cell.ice_thickness_m ?? 0),
        biome: cells.map(cell => cell.biome ?? ''),
        temperature: Float32Array.from(cells, cell => cell.temperature_C ?? NaN),
        precipitation: Float32Array.from(cells, cell => cell.precipitation_mm ?? NaN),
      },
      tables: usePaletteStore.getState().tables,
      repoUrl: isStaticMode() ? null
        : `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/window${branchQuery}`,
      statusUrl: isStaticMode() ? null
        : `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/status${branchQuery ? `${branchQuery}&` : '?'}tier=${tier}`,
      tier,
    }))
    client.setTables(usePaletteStore.getState().tables)
    client.onFlight = (digest, loaded, scale) => entryRef.current.onFlight?.(digest, loaded, scale)
    client.flights.forEach((loaded, digest) => client.onFlight?.(digest, loaded, client.flightScales.get(digest)))
    client.onError = (message) => { if (!cancelled) { setFailure(message); setStatus('error') } }
    const started = performance.now()
    void client.ready.then(async () => {
      if (cancelled) return
      const ellipsoid = makeEllipsoid(radiusKm)
      const scheme = makeTilingScheme(ellipsoid)
      const pin = entry.entryPlan?.tile?.window
      const probeCity = Boolean(pin || (entry.walk && entry.entryPlan))
      const depression = CesiumMath.toRadians(60)
      const regional = entry.aimAtRegion ? await regionOrbit(entry.lat, radiusKm * 1000,
        entry.heightKm * 1000, depression, async lat => {
          const hit = await client.probe({ lat, lon: entry.lon, waitRefine: true })
          return Math.max(0, hit.heightM - hit.seaLevelM)
        }) : undefined
      if (cancelled) return
      // Decode the exact surface before choosing a street or camera height.
      let warmupGroundM = regional?.ground ?? 0
      if (!regional) try {
        const spanDeg = 0.6 / 111
        const level = Math.min(18, Math.max(0, Math.round(Math.log2(360 / (2 * spanDeg)))))
        const tilesX = 2 * 2 ** level
        const tilesY = 2 ** level
        const px = Math.min(tilesX - 1, Math.floor(((entry.lon + 180) / 360) * tilesX))
        const py = Math.min(tilesY - 1, Math.floor(((90 - entry.lat) / 180) * tilesY))
        const rect = scheme.tileXYToRectangle(px, py, level)
        const probe = await client.heights({
          x: px, y: py, level, west: rect.west, south: rect.south, east: rect.east, north: rect.north,
          width: 3, height: 3, noRefine: !probeCity, waitRefine: probeCity,
        })
        for (const value of probe) {
          if (Number.isFinite(value) && value > warmupGroundM) warmupGroundM = value
        }
      } catch { /* fall back to the 2 km default */ }
      if (cancelled) return
      const resolved = !pin || client.flights.get(pin) === true
      const street = entry.walk && resolved && entry.entryPlan
      const globe = new Globe(ellipsoid)
      globe.maximumScreenSpaceError = 2
      // Retain more terrain/imagery tiles across camera moves so short
      // excursions and LOD revisits do not re-request the whole view.
      globe.tileCacheSize = 800
      // Go directly to visible street detail. The hidden horizon and near
      // frames also exercise the coastal water path when it is in view.
      const directStreet = Boolean(street)
      const defaultLimit = globe.loadingDescendantLimit
      const defaultPreload = globe.preloadAncestors
      if (directStreet) {
        globe.loadingDescendantLimit = globe.tileCacheSize
        globe.preloadAncestors = false
      }
      // Unloaded imagery tiles show the deep-ocean tone, not Cesium's default blue.
      globe.baseColor = Color.fromCssColorString('#091836')
      viewer = new Viewer(container, {
        showRenderLoopErrors: false,
        ellipsoid,
        globe,
        mapProjection: new GeographicProjection(ellipsoid),
        terrainProvider: makeTerrainProvider(client, ellipsoid, scheme, counters),
        baseLayer: false,
        skyBox: SkyBox.createEarthSkyBox(),
        skyAtmosphere: new SkyAtmosphere(ellipsoid),
        animation: false, timeline: false, baseLayerPicker: false, geocoder: false,
        homeButton: false, sceneModePicker: false, navigationHelpButton: false,
        fullscreenButton: false, infoBox: false, selectionIndicator: false, vrButton: false,
        scene3DOnly: true, shouldAnimate: false, requestRenderMode: false, targetFrameRate: 60,
        // No ion/base-layer credits are used; keep the credit display out of the view.
        creditContainer: document.createElement('div'),
      })
      // TerrainMesh builds its ray-pick transform with Ellipsoid.default, even
      // when the viewer has an explicit planet. Keep it aligned for the whole
      // lifetime of the explorer's cached meshes, then release the global.
      const previousEllipsoid = Ellipsoid.default
      Ellipsoid.default = ellipsoid
      cleanupExtras.push(() => {
        if (Ellipsoid.default === ellipsoid) Ellipsoid.default = previousEllipsoid
      })
      // Viewer installs entity selection/tracking even with both widgets off.
      // Its first scene.pick synchronously compiles a separate picking pass.
      // ExploreCameraController handles double-clicks with a terrain ray.
      viewer.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_CLICK)
      viewer.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_DOUBLE_CLICK)
      const filming = import.meta.env.DEV && entry.cleanMode && new URLSearchParams(location.search).get('film') === '1'
      viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, grid, filming))
      appliedGridRef.current = grid
      const scene = viewer.scene
      let acceptingInput = false
      const interrupt = () => {
        if (cancelled) return
        if (acceptingInput && cameraControllerRef.current) {
          resumePose.current = cameraControllerRef.current.snapshot()
        }
        setInterrupted(true)
      }
      // A render error can precede the DOM event. Stop and dispose the
      // entire viewer through effect cleanup, including its input handlers.
      const surface = viewer.canvas
      surface.addEventListener('webglcontextlost', interrupt)
      cleanupExtras.push(() => surface.removeEventListener('webglcontextlost', interrupt))
      cleanupExtras.push(scene.renderError.addEventListener((_scene, error) => {
        console.error('[Explorer]', error)
        interrupt()
      }))
      scene.globe.enableLighting = false
      const hasAir = scatteringMix(entry.pressureAtm) > 0.02
      globe.showGroundAtmosphere = hasAir
      let filmSampleScale = 1
      if (hasAir && meta.cloud_atlas) {
        cleanupExtras.push(installClouds(
          scene, api.cloudAtlasUrl(world, planet, branch), radiusKm, meta.cloud_atlas,
          () => skyRendererRef.current?.foreground, () => filmSampleScale,
        ))
      }
      // GlobeFS uses geocentric distance here. Our provider always supplies
      // vertex normals, so direct terrain lighting is independent of this fade.
      globe.lightingFadeOutDistance = ellipsoid.maximumRadius + FOG_TOP_M
      globe.lightingFadeInDistance = ellipsoid.maximumRadius + SCATTER_FULL_M
      scene.globe.depthTestAgainstTerrain = true
      // Replace Cesium's fixed 0.3 vertex-lighting floor with the configurable
      // ambient term; the direct multiplier is updated per frame from the sun
      // altitude (see onFrame).
      scene.globe.vertexShadowDarkness = useExploreLightingSettings.getState().ambientLight
      scene.globe.lambertDiffuseMultiplier = 0
      // Cesium enables logarithmic depth by default; the atmosphere is the
      // engine's own scattering, shown only when the planet has one.
      if (scene.skyAtmosphere) scene.skyAtmosphere.show = hasAir
      if (scene.sun) scene.sun.show = false
      if (scene.moon) scene.moon.show = false
      // Terrain self-shadowing with a single 2048² cascade (the engine default
      // runs 4 cascades, which halves ground frame rate on integrated GPUs).
      // Enabled only while the real sky supplies the sun light (ExploreSkyRenderer).
      scene.shadowMap.softShadows = false
      scene.shadowMap.maximumDistance = 3000
      {
        const sm = scene.shadowMap as unknown as {
          _numberOfCascades: number; _passes: unknown[]; _debugCascadeFrustums: unknown[]
          _terrainBias: { depthBias: number; normalOffsetScale: number; normalShading: boolean }
        }
        sm._numberOfCascades = 1
        sm._passes = [sm._passes[0]]
        sm._debugCascadeFrustums = [sm._debugCascadeFrustums[0]]
        // The single cascade spans the whole ground view frustum up to
        // maximumDistance (coarse texels near the ground); the default 0.0001
        // terrain depth bias self-shadows flat terrain as large dark blocks
        // when walking. A larger bias clears the acne without moving the
        // hand-placed tree contact shadows (which are separate geometry).
        sm._terrainBias.depthBias = 0.0012
        // GlobeFS already applies the normal to direct light. Cesium's
        // receiver otherwise multiplies even the ambient term by N·L again.
        sm._terrainBias.normalShading = false
        // Set size after the pass count so the one cascade uses the full
        // texture. Offset grazing receivers by one texel across its span.
        scene.shadowMap.size = 2048
        sm._terrainBias.normalOffsetScale = 2 * scene.shadowMap.maximumDistance / scene.shadowMap.size
      }
      scene.globe.shadows = ShadowMode.ENABLED
      // Near-ground fog doubles as atmospheric perspective: distant ridges fade
      // into the sky-lit haze. The FOG shader variant compiles during the hidden
      // low-altitude warm-up render, so later landing/detail tiles reuse it.
      scene.fog.enabled = hasAir
      let clearHorizon = false
      const updateHaze = () => {
        const density = hasAir ? nearHaze(scene.camera.positionCartographic.height) : 0
        scene.fog.visualDensityScalar = density
        scene.fog.renderable = density > 0 && !clearHorizon
      }
      updateHaze()
      cleanupExtras.push(scene.preUpdate.addEventListener(updateHaze))
      scene.screenSpaceCameraController.maximumZoomDistance = radiusKm * 1000 * 5
      // Near-ground CC0 detail overlay riding on the terrain material (fades
      // out beyond ~140 m; no decal geometry or z-fighting).
      const detailMask = createGroundDetailMask(
        cells, cellIdMap, CELL_MAP_WIDTH, CELL_MAP_HEIGHT, meta.sea_level_m ?? 0,
      )
      const detailMaterial = createGroundDetailMaterial(detailMask)
      globe.material = detailMaterial
      stableGroundScattering(globe)
      let city: ExploreCityLayerHandle | undefined
      const updateDetailCamera = () => {
        const carto = viewer?.camera.positionCartographic
        if (!carto) return
        updateGroundDetailCamera(detailMaterial, carto, ellipsoid.maximumRadius, city?.ground.rectangle)
      }
      updateDetailCamera()
      scene.preRender.addEventListener(updateDetailCamera)
      cleanupExtras.push(() => {
        scene.preRender.removeEventListener(updateDetailCamera)
        if (globe.material === detailMaterial) globe.material = undefined
        detailMaterial.destroy()
      })
      const skyRenderer = new ExploreSkyRenderer(viewer, ellipsoid)
      skyRendererRef.current = skyRenderer
      cleanupExtras.push(() => {
        skyRenderer.dispose()
        if (skyRendererRef.current === skyRenderer) skyRendererRef.current = null
      })
      if (skyPayloadRef.current) skyRenderer.setSky(skyPayloadRef.current)
      const frustum = viewer.camera.frustum
      const town = entry.fitCity && !street && entry.entryPlan
      const pose = town && 'fov' in frustum && frustum.fov
        ? cityOrbit(town, viewer.canvas.clientWidth / Math.max(1, viewer.canvas.clientHeight), frustum.fov, depression)
        : undefined
      const [entryLon, entryLat] = pose && town
        ? localMetersToLonLat(town.anchor, pose.east, pose.north, radiusKm)
        : [entry.lon, regional?.lat ?? entry.lat]
      // Missing city data must not drop a walker below a plateau, even for
      // older street links that specified an absolute height near zero.
      const minimum = !street && (entry.cityLanding || entry.fitCity) ? warmupGroundM + 800 : 20
      const entryHeightM = resume ? resume.position.height
        : pose ? warmupGroundM + pose.aboveGround : regional?.height ?? Math.max(minimum, entry.heightKm * 1000)
      const entryDestination = Cartesian3.fromDegrees(entryLon, entryLat, entryHeightM, ellipsoid)
      const entryOrientation = resume?.orientation ?? {
        heading: street ? cityWalkHeading(street) : 0,
        pitch: street ? CesiumMath.toRadians(-2) : regional?.pitch ?? (entryHeightM >= 2_000_000 ? -Math.PI / 2 : -depression),
        roll: 0,
      }
      viewer.camera.setView({ destination: entryDestination, orientation: entryOrientation })
      // Some shader variants (e.g. the quantized-height, textured globe program)
      // only compile once a fine terrain tile renders; precompile them at low
      // altitude behind the entry preview so the first landing does not hitch.
      const warmupAltM = Math.max(2000, warmupGroundM + 800)
      const undergroundColor = Color.clone(globe.undergroundColor)
      let finishLightingWarmup: (() => void) | undefined
      if (street) {
        viewer.canvas.style.opacity = '0'
        // Coarse parent tiles can briefly enclose the eye. Skip the
        // underground-only shader variant until the street is ready.
        globe.undergroundColor = Color.TRANSPARENT
        if (entryRef.current.skyCatalog?.bodies?.some(body => body.id === planet)) {
          finishLightingWarmup = skyRenderer.warmTerrainLighting()
        }
      }
      if (town) viewer.canvas.style.opacity = '0'
      if (entryHeightM > 5000 && !street) {
        // Hide the canvas during the low-altitude shader warm-up so the user
        // does not see a momentary ground flash before the entry view returns.
        // Straight down keeps the visible footprint tiny: only a handful of
        // fine tiles (and the covering refinement window) need to load instead
        // of the whole oblique horizon fan.
        viewer.canvas.style.opacity = '0'
        viewer.camera.setView({
          destination: Cartesian3.fromDegrees(entry.lon, entry.lat, warmupAltM, ellipsoid),
          orientation: { heading: 0, pitch: CesiumMath.toRadians(-90), roll: 0 },
        })
      }
      // A changed terrain source can invalidate both the imagery and the
      // geometry of Cesium's composed tiles. Replacing providers
      // recomposes EVERY cached tile, so a reload per fetch read as repeated
      // whole-globe refreshes while zooming: coalesce to one reload, after the
      // camera settles and at most one per 2.5 s.
      const doReload = () => {
        if (cancelled || !viewer) return
        viewer.terrainProvider = makeTerrainProvider(client, ellipsoid, scheme, counters)
        stableGroundScattering(globe)
        viewer.imageryLayers.removeAll()
        viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, appliedGridRef.current ?? grid, filming))
        city?.refreshHeights()
        lastReloadAtRef.current = performance.now()
      }
      const scheduleReload = () => {
        if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current)
        const requestedAt = performance.now()
        const arm = (delay: number) => {
          reloadTimerRef.current = setTimeout(() => {
            const now = performance.now()
            // Prefer to reload once the camera is still, but do not let a
            // camera flight/settle postpone the refresh for many seconds:
            // waiting until after arrival made Cesium recompose the view once
            // more after it had already rendered refined tiles during the
            // flight. Cap the deferral at ~1.6 s from the first window.
            if (now - lastMoveAtRef.current < 500 && now - requestedAt < 1600) { arm(500); return }
            if (now - lastReloadAtRef.current < 2500) { arm(2500 - (now - lastReloadAtRef.current)); return }
            doReload()
          }, delay)
        }
        arm(500)
      }
      let treeHeightsDirty = false
      client.onReload = (source) => {
        // A decoded joint window already owns the ground under the camera.
        // The worker has switched global samples and invalidated its own cache.
        // Keep visible tiles until normal LOD replacement: swapping providers
        // here strips the street of both imagery and terrain for several frames.
        const current = entryRef.current.currentFlight
        if (!shouldRefreshTiles(source, cameraController.regime, current, client.flights)) return
        walkTiles.clear()
        treeHeightsDirty = true
        scheduleReload()
      }
      rebuildImageryRef.current = (nextGrid: boolean) => {
        if (!viewer) return
        viewer.imageryLayers.removeAll()
        viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, nextGrid, filming))
        appliedGridRef.current = nextGrid
      }
      const treeImageUrls = TREE_SPRITE_URLS
      // Compile the tree billboard shader variant during the low-altitude
      // loading warm-up; otherwise the first forest after landing links the
      // program mid-descent.
      const warmTreePrims: BillboardCollection[] = []
      const clearWarmTreePrims = () => {
        for (const prim of warmTreePrims) scene.primitives.remove(prim)
        warmTreePrims.length = 0
      }
      cleanupExtras.push(clearWarmTreePrims)
      if (entryHeightM > 5000 || town || street) {
        // Put the warm-up cards inside the hidden view even for oblique
        // entries. Ground cover and tree clusters use different programs.
        const warmPos = Cartesian3.multiplyByScalar(viewer.camera.directionWC, 100, new Cartesian3())
        Cartesian3.add(viewer.camera.positionWC, warmPos, warmPos)
        const up = ellipsoid.geodeticSurfaceNormal(warmPos)
        for (const cluster of [false, true]) {
          const bills = new BillboardCollection({ scene })
          bills.add({
            image: treeImageUrls[cluster ? TREE_CLUSTER_SPRITE_OFFSET : 0], position: warmPos,
            width: TREE_BILLBOARD_W, height: TREE_BILLBOARD_H,
            sizeInMeters: true, scale: 12 / TREE_BILLBOARD_H,
            verticalOrigin: VerticalOrigin.BOTTOM, horizontalOrigin: HorizontalOrigin.CENTER,
            alignedAxis: up, rotation: 0.03,
            scaleByDistance: cluster ? new NearFarScalar(500, 1, 4000, 1.35) : undefined,
            distanceDisplayCondition: new DistanceDisplayCondition(0, 5000),
            translucencyByDistance: new NearFarScalar(500, 1, 4000, 0.1),
          })
          warmTreePrims.push(scene.primitives.add(bills))
        }
      }
      const cameraController = new ExploreCameraController(viewer)
      // Long command flights cruise above the world's highest terrain; the
      // metadata ceiling is relative to sea level like the worker's heights.
      const ceilingMaxM = truthPalette(meta)?.max ?? meta.elevation_max_m
      cameraController.setTerrainCeiling(
        ceilingMaxM !== null && ceilingMaxM !== undefined
          ? Math.max(0, ceilingMaxM - (meta.sea_level_m ?? 0))
          : null,
      )
      // Ground placement / walking needs refined terrain heights at points.
      // A small per-tile cache (33x33 worker height grid, world-anchored) keeps
      // per-frame walking samples local and fast: cached tiles resolve in a
      // microtask, missing tiles fetch once (waitRefine) and near-edge
      // neighbours are prefetched so downhill/uphill walking follows the
      // terrain smoothly instead of holding a stale height or clipping. The
      // 0.15 km tile with 65 samples puts samples ~2.4 m apart, matching the
      // rendered fine-mesh vertex spacing so the 1.7 m eye cannot sink into a
      // steep interpolated slope between coarse samples.
      const walkN = 65
      const walkTiles = new Map<string, Float32Array>()
      const walkPending = new Map<string, Promise<Float32Array>>()
      interface WalkTileSpec {
        x: number; y: number; level: number
        west: number; south: number; east: number; north: number
        key: string
      }
      const walkSpanKm = 0.15
      const walkLevel = Math.min(18, Math.max(0, Math.round(Math.log2(360 / (2 * (walkSpanKm / 111))))))
      const walkTilesX = 2 * 2 ** walkLevel
      const walkTilesY = 2 ** walkLevel
      const walkSpecAt = (x: number, y: number): WalkTileSpec => {
        const wx = ((x % walkTilesX) + walkTilesX) % walkTilesX
        const wy = Math.min(walkTilesY - 1, Math.max(0, y))
        const rect = scheme.tileXYToRectangle(wx, wy, walkLevel)
        return {
          x: wx, y: wy, level: walkLevel,
          west: CesiumMath.toDegrees(rect.west), south: CesiumMath.toDegrees(rect.south),
          east: CesiumMath.toDegrees(rect.east), north: CesiumMath.toDegrees(rect.north),
          key: `${wx},${wy},${walkLevel}`,
        }
      }
      const walkTileSpec = (lonDeg: number, latDeg: number): WalkTileSpec => {
        const x = Math.min(walkTilesX - 1, Math.max(0, Math.floor(((lonDeg + 180) / 360) * walkTilesX)))
        const y = Math.min(walkTilesY - 1, Math.max(0, Math.floor(((90 - latDeg) / 180) * walkTilesY)))
        return walkSpecAt(x, y)
      }
      const loadWalkTile = (spec: WalkTileSpec): Promise<Float32Array> => {
        const cached = walkTiles.get(spec.key)
        if (cached) return Promise.resolve(cached)
        const pending = walkPending.get(spec.key)
        if (pending) return pending
        const task = client.heights({
          x: spec.x, y: spec.y, level: spec.level,
          west: spec.west * Math.PI / 180, south: spec.south * Math.PI / 180,
          east: spec.east * Math.PI / 180, north: spec.north * Math.PI / 180,
          width: walkN, height: walkN, waitRefine: true,
        }).then(field => {
          walkPending.delete(spec.key)
          walkTiles.delete(spec.key)
          walkTiles.set(spec.key, field)
          if (walkTiles.size > 96) {
            const oldest = walkTiles.keys().next().value
            if (oldest !== undefined) walkTiles.delete(oldest)
          }
          return field
        }).catch(error => {
          walkPending.delete(spec.key)
          throw error
        })
        walkPending.set(spec.key, task)
        return task
      }
      let streetSampled = false
      cameraController.setTerrainSampler(async (lon, lat) => {
        const spec = walkTileSpec(lon, lat)
        // Prefetch the tile(s) we are about to walk into when near an edge.
        const fx = (lon - spec.west) / (spec.east - spec.west)
        const fy = (spec.north - lat) / (spec.north - spec.south)
        if (fx > 0.75) void loadWalkTile(walkSpecAt(spec.x + 1, spec.y)).catch(() => {})
        else if (fx < 0.25) void loadWalkTile(walkSpecAt(spec.x - 1, spec.y)).catch(() => {})
        if (fy > 0.75) void loadWalkTile(walkSpecAt(spec.x, spec.y + 1)).catch(() => {})
        else if (fy < 0.25) void loadWalkTile(walkSpecAt(spec.x, spec.y - 1)).catch(() => {})
        try {
          const field = await loadWalkTile(spec)
          const gx = CesiumMath.clamp((lon - spec.west) / (spec.east - spec.west) * (walkN - 1), 0, walkN - 1)
          const gy = CesiumMath.clamp((spec.north - lat) / (spec.north - spec.south) * (walkN - 1), 0, walkN - 1)
          const x0 = Math.floor(gx), y0 = Math.floor(gy)
          const x1 = Math.min(walkN - 1, x0 + 1), y1 = Math.min(walkN - 1, y0 + 1)
          const tx = gx - x0, ty = gy - y0
          const h00 = field[y0 * walkN + x0], h10 = field[y0 * walkN + x1]
          const h01 = field[y1 * walkN + x0], h11 = field[y1 * walkN + x1]
          const value = (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty
          return Number.isFinite(value) ? value : null
        } catch {
          return null
        } finally {
          streetSampled = true
        }
      })
      if (street) cameraController.startStreet(warmupGroundM)
      else if (entry.walk && !entry.entryPlan) cameraController.requestGroundEntry()
      cameraControllerRef.current = cameraController
      viewerRef.current = viewer
      clientRef.current = client
      setStatus('ready')

      // Vegetation (P2 natural terrain): one billboard layer renders the whole
      // forest from the camera to the horizon. The worker scatters
      // world-anchored trees (two-azimuth Quaternius CommonTree/Pine sprites)
      // and far three-tree cluster cards; near trees also receive a slope-
      // aligned soft ground-contact shadow. The double-buffered layer is built
      // in frame-budgeted chunks, with a distance-prioritized total instance
      // cap so large high-altitude radii stay within budget.
      const treeEllipsoid = scene.globe.ellipsoid
      const TREE_FULL_KM = 0.65
      const TREE_MAX_AGL_M = 3200
      const TREE_MAX_INSTANCES = 22000
      const SHADOW_RADIUS_M = 750
      const SHADOW_CHUNK = 700
      const TREE_SPRITE_CONTENT = 0.8984 // 460 px tree height in the 512 px card
      const TREE_SPRITE_BASE_LIFT = 0.043 // 22 px transparent margin under the base
      // Ground cover: world-anchored crossed-quad cards from one texture
      // atlas, rendered as opaque alpha-tested geometry. Unlike camera-facing
      // billboards, the crossed planes keep their world yaw as the camera
      // turns, so grass tussocks do not spin on the ground with the view.
      // Each atlas cell is 256 px; the model content fits a 236 px box with
      // its base 6 px above the cell bottom, and `size` from the worker is the
      // visible content height in metres (aspect metadata widens strips).
      const COVER_ATLAS_COLS = GROUND_COVER_ATLAS_COLS
      const COVER_ATLAS_ROWS = GROUND_COVER_ATLAS_ROWS
      const COVER_ATLAS_URL = GROUND_COVER_ATLAS_URL
      const COVER_CARD_PX = 256
      const COVER_FIT_PX = 236
      const COVER_BASE_MARGIN_PX = 6
      const COVER_MAX_AGL_M = 650
      const COVER_REBUILD_M = 110
      const COVER_SCATTER_KM = 0.38
      const COVER_MAX_INSTANCES = 50000
      const COVER_CHUNK_INSTANCES = 2500
      // The shader fades cards out between 150 m and 250 m (screen-door
      // discard keeps the opaque alpha-tested depth path).
      const COVER_VS = `
        in vec3 position3DHigh;
        in vec3 position3DLow;
        in vec3 normal;
        in vec2 st;
        in vec3 a_tint;
        in float batchId;
        out vec2 v_st;
        out vec3 v_tint;
        out float v_fade;
        void main() {
          vec4 p = czm_computePosition();
          float dist = length((czm_modelViewRelativeToEye * p).xyz);
          v_fade = 1.0 - smoothstep(150.0, 250.0, dist);
          v_st = st;
          v_tint = a_tint;
          gl_Position = czm_modelViewProjectionRelativeToEye * p;
        }
      `
      const COVER_FS = `
        in vec2 v_st;
        in vec3 v_tint;
        in float v_fade;
        void main() {
          czm_materialInput materialInput;
          materialInput.normalEC = vec3(0.0, 0.0, 1.0);
          materialInput.positionToEyeEC = vec3(0.0, 0.0, 1.0);
          materialInput.st = v_st;
          czm_material material = czm_getMaterial(materialInput);
          float dither = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
          if (v_fade <= 0.02 || dither > v_fade || material.alpha < 0.38) discard;
          vec3 shade = material.diffuse * v_tint;
          float lum = dot(shade, vec3(0.299, 0.587, 0.114));
          shade = mix(vec3(lum), shade, 0.62) * 0.93;
          out_FragColor = vec4(shade, 1.0);
        }
      `
      // Direct sunlight gain and twilight fade: lambertDiffuseMultiplier is set
      // to DIRECT_LIGHT_GAIN * daylight every frame so the sun fades out near
      // and below the horizon instead of staying at full strength all night.
      const DIRECT_LIGHT_GAIN = 1.1
      const ATMOSPHERE_LIGHT_INTENSITY = 50
      const resetTwilightAtmosphere = () => {
        const atmo = viewer?.scene.skyAtmosphere
        if (!atmo) return
        atmo.atmosphereLightIntensity = ATMOSPHERE_LIGHT_INTENSITY
        atmo.hueShift = 0
        atmo.saturationShift = 0
        atmo.brightnessShift = 0
        skyRendererRef.current?.setAtmosphereSunDirection(null)
      }
      cleanupExtras.push(() => { skyRendererRef.current?.setAtmosphereSunDirection(null) })
      const smoothStep = (e0: number, e1: number, x: number): number => {
        const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
        return t * t * (3 - 2 * t)
      }
      const daylightFromSunUp = (sunUp: number): number => smoothStep(-0.05, 0.12, sunUp)
      // Trees are unlit baked billboards: dim them with the same daylight curve
      // (with a small ambient-dependent night floor) so they do not stay bright
      // green after the terrain goes dark.
      const computeTreeBrightness = (
        sunDir: Cartesian3 | null, latDeg: number, lonDeg: number, ambient: number,
      ): number => {
        const sunUp = sunDir ? sunUpAt(latDeg, lonDeg, sunDir) : 0.77
        const daylight = sunDir ? daylightFromSunUp(sunUp) : 1
        const night = Math.max(0.03, Math.min(0.7, 0.06 + ambient * 1.75))
        const dayBright = night + (1 - night) * daylight
        if (!sunDir) return dayBright
        // Match the terrain's horizontal light intensity so cards do not glow
        // brightly against dimly lit ground at low sun angles.
        const terrainLit = Math.min(1, ambient + DIRECT_LIGHT_GAIN * daylight * Math.max(0, sunUp))
        return Math.max(night, Math.min(dayBright, terrainLit))
      }
      const treeHash = (lon: number, lat: number, salt: number): number => {
        const v = Math.sin(lon * 127.1 + lat * 311.7 + salt * 74.7) * 43758.5453
        return v - Math.floor(v)
      }
      const treeBillTint = (tint: number, s3: number): Color => {
        const base = 0.98 + (s3 - 0.5) * 0.06
        return new Color(
          Math.max(0, Math.min(1, base * (0.98 + tint * 0.04))),
          Math.max(0, Math.min(1, base)),
          Math.max(0, Math.min(1, base * (0.96 - tint * 0.04))),
          1,
        )
      }
      /** Distance-prioritized deterministic instance cap: fills the budget
       *  from the nearest distance band outward, randomizing only inside the
       *  boundary band so nearby detail stays intact at large radii. */
      const thinRecords = (
        records: Float32Array, maxInstances: number, centerLat: number, centerLon: number,
        farKm: number,
      ): Float32Array => {
        const total = Math.floor(records.length / TREE_STRIDE)
        if (total <= maxInstances) return records
        const bands = 16
        const counts = new Uint32Array(bands)
        const maxM = Math.max(1, farKm * 1000)
        const cosC = Math.max(0.05, Math.cos(centerLat * Math.PI / 180))
        const bandOf = (i: number): number => {
          const b = i * TREE_STRIDE
          const dx = (records[b + 1] - centerLat) * 111320
          const dy = (records[b] - centerLon) * 111320 * cosC
          return Math.min(bands - 1, Math.floor(Math.hypot(dx, dy) / maxM * bands))
        }
        for (let i = 0; i < total; i++) counts[bandOf(i)]++
        const keep = new Float32Array(bands)
        let remaining = maxInstances
        for (let b = 0; b < bands; b++) {
          const allow = Math.min(counts[b], remaining)
          remaining -= allow
          keep[b] = counts[b] > 0 ? allow / counts[b] : 0
        }
        const out = new Float32Array(total * TREE_STRIDE)
        let oi = 0
        for (let i = 0; i < total; i++) {
          const frac = keep[bandOf(i)]
          if (frac <= 0) continue
          const b = i * TREE_STRIDE
          if (frac < 1 && treeHash(records[b], records[b + 1], 9) > frac) continue
          out.set(records.subarray(b, b + TREE_STRIDE), oi)
          oi += TREE_STRIDE
        }
        return out.subarray(0, oi)
      }
      const shadowAssets = getTreeShadowAssets()
      const SHADOW_STRIDE = 7
      const SHADOW_LIFT_M = 0.08
      const SHADOW_SUN_COS = Math.cos(0.35 * Math.PI / 180)
      const SHADOW_MIN_INTERVAL_MS = 350
      const SHADOW_PROBE_MS = 180
      // Local ENU direction toward the sun when the world has no active sky
      // ephemeris (static daylight; shadows fall to the north-west).
      const FALLBACK_SUN_E = 0.45
      const FALLBACK_SUN_N = -0.45
      const FALLBACK_SUN_U = 0.77

      let billActive: BillboardCollection | null = null
      let billPending: BillboardCollection | null = null
      let shadowActive: Primitive[] = []
      let shadowPending: Primitive[] = []
      const newShadowChunks = () => ({
        directional: [] as GeometryInstance[], contact: [] as GeometryInstance[],
      })
      type ShadowChunks = ReturnType<typeof newShadowChunks>
      let activeShadowTrees = new Float32Array(0)
      let activeShadowLat = 0
      let activeShadowLon = 0
      let activeShadowSun: Cartesian3 | null = null
      let activeTreeColors = new Float32Array(0)
      let activeTreeBrightness = 1
      let treeTintJob: { next: number; total: number; factor: number } | null = null
      let coverActive: Primitive[] = []
      let coverPending: Primitive[] = []
      let coverActiveBills: BillboardCollection | null = null
      let activeCoverBillColors = new Float32Array(0)
      let coverBillTintJob: { next: number; total: number; factor: number } | null = null
      let coverBuild: {
        data: Float32Array; next: number; total: number
        chunk: CoverChunkData; bills: BillboardCollection; billColors: number[]
        billCount: number; centerLat: number; centerLon: number
      } | null = null
      let coverBuiltCamPos: Cartesian3 | null = null
      let coverRequesting = false
      let coverSeq = 0
      let activeCoverLat = 0
      let activeCoverLon = 0
      let coverBrightness = 1
      let lastCoverProbeAt = 0
      const tintScratch = new Color()
      let lastShadowBuildAt = 0
      let lastShadowProbeAt = 0
      const sunProbe = new Cartesian3()
      let shadowBuild: {
        records: Float32Array; next: number; total: number; sunDir: Cartesian3 | null
        chunks: ShadowChunks
      } | null = null
      /** Copies the current sky-ephemeris sun direction (planet to star, ECEF)
       *  into `out`; returns false when the real sky is not active. */
      const getSkySun = (out: Cartesian3): boolean => {
        const renderer = skyRendererRef.current
        return renderer !== null && renderer.getSunDirection(out) !== null
      }
      const effectiveSunCopy = (): Cartesian3 | null => {
        const out = new Cartesian3()
        return getSkySun(out) ? out : null
      }
      const sunUpAt = (latDeg: number, lonDeg: number, dir: Cartesian3): number => {
        const lat = latDeg * CesiumMath.RADIANS_PER_DEGREE
        const lon = lonDeg * CesiumMath.RADIANS_PER_DEGREE
        return dir.x * Math.cos(lat) * Math.cos(lon)
          + dir.y * Math.cos(lat) * Math.sin(lon)
          + dir.z * Math.sin(lat)
      }
      /** Builds one soft ground shadow instance. With the sun above the local
       *  terrain plane the radial texture is stretched along the sun's ground
       *  projection (length from tree height / sun elevation, capped) and the
       *  quad lies in the tree's tangent plane; at night or on slopes facing
       *  away from the sun only a tiny contact patch remains at the base. */
      const makeShadowInstance = (
        lon: number, lat: number, size: number, groundH: number, gE: number, gN: number,
        isCluster: boolean, sunDir: Cartesian3 | null,
      ): { style: 'directional' | 'contact'; instance: GeometryInstance } => {
        const latRad = lat * CesiumMath.RADIANS_PER_DEGREE
        const lonRad = lon * CesiumMath.RADIANS_PER_DEGREE
        const sinLat = Math.sin(latRad), cosLat = Math.cos(latRad)
        const sinLon = Math.sin(lonRad), cosLon = Math.cos(lonRad)
        const nLen = 1 / Math.hypot(gE, gN, 1)
        const nx = -gE * nLen, ny = -gN * nLen, nz = nLen
        let sunE: number, sunN: number, sunU: number
        if (sunDir) {
          sunE = -sunDir.x * sinLon + sunDir.y * cosLon
          sunN = -sunDir.x * sinLat * cosLon - sunDir.y * sinLat * sinLon + sunDir.z * cosLat
          sunU = sunDir.x * cosLat * cosLon + sunDir.y * cosLat * sinLon + sunDir.z * sinLat
        } else {
          sunE = FALLBACK_SUN_E
          sunN = FALLBACK_SUN_N
          sunU = FALLBACK_SUN_U
        }
        const denom = -gE * sunE - gN * sunN + sunU
        const sunOnPlane = denom * nLen
        const frame = Transforms.eastNorthUpToFixedFrame(
          Cartesian3.fromDegrees(lon, lat, groundH, treeEllipsoid), treeEllipsoid,
        )
        if (sunU > 0.005 && sunOnPlane > 0.03) {
          const treeH = size * 0.85
          const t = treeH / denom
          if (t > 0) {
            let sE = -t * sunE, sN = -t * sunN, sU = treeH - t * sunU
            let sLen = Math.hypot(sE, sN, sU)
            const maxLen = Math.max(size * 1.35, 3)
            if (sLen > maxLen) {
              const k = maxLen / sLen
              sE *= k; sN *= k; sU *= k
              sLen = maxLen
            }
            if (sLen > 1e-3) {
              const invS = 1 / sLen
              const dE = sE * invS, dN = sN * invS, dU = sU * invS
              let cE = ny * dU - nz * dN
              let cN = nz * dE - nx * dU
              let cU = nx * dN - ny * dE
              const cInv = 1 / (Math.hypot(cE, cN, cU) || 1)
              cE *= cInv; cN *= cInv; cU *= cInv
              const width = size * (isCluster ? 0.52 : 0.36)
              const length = Math.max(sLen + width * 0.5, width * 0.9)
              const local = Matrix4.fromColumnMajorArray([
                dE * length, dN * length, dU * length, 0,
                cE * width, cN * width, cU * width, 0,
                nx, ny, nz, 0,
                sE * 0.5 + nx * SHADOW_LIFT_M,
                sN * 0.5 + ny * SHADOW_LIFT_M,
                sU * 0.5 + nz * SHADOW_LIFT_M, 1,
              ], new Matrix4())
              const model = Matrix4.multiply(frame, local, new Matrix4())
              return {
                style: 'directional',
                instance: new GeometryInstance({
                  geometry: shadowAssets.directional.geometry, modelMatrix: model,
                }),
              }
            }
          }
        }
        const sx = size * (isCluster ? 0.38 : 0.26)
        const sy = sx * 0.85
        let t1x = 1 - nx * nx, t1y = -nx * ny, t1z = -nx * nz
        const t1Inv = 1 / (Math.hypot(t1x, t1y, t1z) || 1)
        t1x *= t1Inv; t1y *= t1Inv; t1z *= t1Inv
        const t2x = ny * t1z - nz * t1y
        const t2y = nz * t1x - nx * t1z
        const t2z = nx * t1y - ny * t1x
        const local = Matrix4.fromColumnMajorArray([
          t1x * sx, t1y * sx, t1z * sx, 0,
          t2x * sy, t2y * sy, t2z * sy, 0,
          nx, ny, nz, 0,
          nx * SHADOW_LIFT_M, ny * SHADOW_LIFT_M, nz * SHADOW_LIFT_M, 1,
        ], new Matrix4())
        const model = Matrix4.multiply(frame, local, new Matrix4())
        return {
          style: 'contact',
          instance: new GeometryInstance({
            geometry: shadowAssets.contact.geometry, modelMatrix: model,
          }),
        }
      }
      let billBuild: {
        data: Float32Array; next: number; total: number; target: BillboardCollection
        midKm: number; farKm: number; centerLat: number; centerLon: number
        sunDir: Cartesian3 | null
        shadowChunks: ShadowChunks
        shadowRecords: number[]
        treeBrightness: number
        treeColors: number[]
        sprites: Map<number, Billboard>
        attachedAt?: number
      } | null = null
      let billBuiltCamPos: Cartesian3 | null = null
      let billBuiltMidKm = 0
      let billBuiltFarKm = 0
      let billRequesting = false
      let billSeq = 0
      const clearPendingBills = () => {
        billBuild = null
        shadowBuild = null
        treeTintJob = null
        if (billPending) {
          scene.primitives.remove(billPending)
          billPending = null
        }
        for (const p of shadowPending) scene.primitives.remove(p)
        shadowPending = []
      }
      const clearBills = () => {
        clearPendingBills()
        if (billActive) {
          scene.primitives.remove(billActive)
          billActive = null
        }
        for (const p of shadowActive) scene.primitives.remove(p)
        shadowActive = []
        activeShadowTrees = new Float32Array(0)
        activeShadowSun = null
        activeTreeColors = new Float32Array(0)
        activeTreeBrightness = 1
        billBuiltCamPos = null
        billBuiltMidKm = 0
        billBuiltFarKm = 0
        billRequesting = false
        billSeq++
      }
      const clearTrees = () => clearBills()
      cleanupExtras.push(clearTrees)
      const rebuildTrees = (
        trees: Float32Array, camPos: Cartesian3, centerLat: number, centerLon: number,
        midKm: number, farKm: number, sunDir: Cartesian3 | null,
      ) => {
        clearPendingBills()
        billBuiltCamPos = camPos
        billBuiltMidKm = midKm
        billBuiltFarKm = farKm
        const wild = filterCityScatter(trees, city?.ground)
        const avenue = city?.streetTrees
        let records = wild
        if (avenue?.length) {
          records = trees.length >= wild.length + avenue.length
            ? trees.subarray(0, wild.length + avenue.length)
            : new Float32Array(wild.length + avenue.length)
          if (records.buffer !== wild.buffer) records.set(wild)
          records.set(avenue, wild.length)
        }
        const data = thinRecords(records, TREE_MAX_INSTANCES, centerLat, centerLon, farKm)
        const total = Math.floor(data.length / TREE_STRIDE)
        if (!total) {
          if (billActive) {
            scene.primitives.remove(billActive)
            billActive = null
          }
          for (const p of shadowActive) scene.primitives.remove(p)
          shadowActive = []
          activeShadowTrees = new Float32Array(0)
          activeShadowSun = null
          return
        }
        const target = new BillboardCollection({ scene })
        target.show = false
        billPending = target
        const ambient = useExploreLightingSettings.getState().ambientLight
        billBuild = {
          data, next: 0, total, target, midKm, farKm, centerLat, centerLon, sunDir,
          shadowChunks: newShadowChunks(), shadowRecords: [],
          treeBrightness: computeTreeBrightness(sunDir, centerLat, centerLon, ambient),
          treeColors: [], sprites: new Map(),
        }
      }
      const flushShadow = (chunks: ShadowChunks) => {
        for (const style of ['directional', 'contact'] as const) {
          const instances = chunks[style]
          if (!instances.length) continue
          const prim = new Primitive({
            geometryInstances: instances, appearance: shadowAssets[style].appearance,
            asynchronous: false, allowPicking: false,
          })
          prim.show = false
          scene.primitives.add(prim)
          shadowPending.push(prim)
          chunks[style] = []
        }
      }
      const startShadowRebuild = (sunDir: Cartesian3 | null) => {
        if (!activeShadowTrees.length) return
        for (const p of shadowPending) scene.primitives.remove(p)
        shadowPending = []
        shadowBuild = {
          records: activeShadowTrees, next: 0,
          total: Math.floor(activeShadowTrees.length / SHADOW_STRIDE),
          sunDir, chunks: newShadowChunks(),
        }
        lastShadowBuildAt = performance.now()
      }
      const stepShadowBuild = () => {
        const job = shadowBuild
        if (!job) return
        const startedAt = performance.now()
        while (job.next < job.total) {
          if (job.next > 0 && performance.now() - startedAt > 4) break
          const b = job.next++ * SHADOW_STRIDE
          const made = makeShadowInstance(
            job.records[b], job.records[b + 1], job.records[b + 2], job.records[b + 3],
            job.records[b + 4], job.records[b + 5], job.records[b + 6] > 0.5, job.sunDir,
          )
          job.chunks[made.style].push(made.instance)
          if (job.chunks[made.style].length >= SHADOW_CHUNK) flushShadow(job.chunks)
        }
        if (job.next >= job.total) {
          flushShadow(job.chunks)
          for (const p of shadowPending) p.show = true
          for (const p of shadowActive) scene.primitives.remove(p)
          shadowActive = shadowPending
          shadowPending = []
          activeShadowSun = job.sunDir ? Cartesian3.clone(job.sunDir) : null
          lastShadowBuildAt = performance.now()
          shadowBuild = null
        }
      }
      const stepTreeTint = () => {
        const job = treeTintJob
        if (!job) return
        const collection = billActive
        if (!collection) { treeTintJob = null; return }
        const startedAt = performance.now()
        const base = activeTreeColors
        const total = Math.min(job.total, collection.length)
        while (job.next < total) {
          if (job.next > 0 && performance.now() - startedAt > 4) break
          const i = job.next++
          const b = i * 3
          tintScratch.red = base[b] * job.factor
          tintScratch.green = base[b + 1] * job.factor
          tintScratch.blue = base[b + 2] * job.factor
          tintScratch.alpha = 1
          collection.get(i).color = tintScratch
        }
        if (job.next >= total) {
          activeTreeBrightness = job.factor
          treeTintJob = null
        }
      }
      /** Builds the next frame-budgeted chunk of tree billboards and shadows. */
      const stepBillBuild = () => {
        const job = billBuild
        if (!job) return
        const startedAt = performance.now()
        const treeFadeEndM = Math.max(800, job.midKm * 1000)
        const treeRange = new DistanceDisplayCondition(0, job.midKm * 1.02 * 1000)
        // Cesium's distance scalar uses a fifth root. Stagger the steep
        // near end across world-anchored trees, independent of rebuild order.
        const fades = Array.from({ length: 16 }, (_, i) => new NearFarScalar(
          TREE_FULL_KM * 1000 * (0.65 + i / 15), 1, treeFadeEndM, 0,
        ))
        const clusterStartM = Math.max(350, job.midKm * 0.78 * 1000)
        const clusterFadeEndM = Math.max(clusterStartM + 250, job.midKm * 1.12 * 1000)
        const clusterRange = new DistanceDisplayCondition(clusterStartM, job.farKm * 1.02 * 1000)
        const clusterFade = new NearFarScalar(clusterStartM, 0.0, clusterFadeEndM, 1.0)
        const cosCenter = Math.max(0.05, Math.cos(job.centerLat * Math.PI / 180))
        while (job.next < job.total) {
          if (job.next > 0 && performance.now() - startedAt > 4) break
          const i = job.next++
          const b = i * TREE_STRIDE
          const lon = job.data[b], lat = job.data[b + 1], h = job.data[b + 2], size = job.data[b + 3]
          const kind = Math.round(job.data[b + 4]), tint = job.data[b + 5]
          const gE = job.data[b + 6], gN = job.data[b + 7], groundH = job.data[b + 8]
          const snowy = job.data[b + 9] > 0.5
          const s1 = treeHash(lon, lat, 1)
          const s2 = treeHash(lon, lat, 2)
          const s3 = treeHash(lon, lat, 3)
          const isCluster = kind >= TREE_CLUSTER_MIN_KIND
          const variant = treeHash(lon, lat, 4) > 0.5 ? 1 : 0
          const imgIndex = treeSpriteIndex(kind, variant, snowy)
          const baseColor = treeBillTint(tint, s3)
          job.treeColors.push(baseColor.red, baseColor.green, baseColor.blue)
          const color = job.treeBrightness === 1 ? baseColor : new Color(
            baseColor.red * job.treeBrightness,
            baseColor.green * job.treeBrightness,
            baseColor.blue * job.treeBrightness,
            1,
          )
          const latRad = lat * CesiumMath.RADIANS_PER_DEGREE
          const lonRad = lon * CesiumMath.RADIANS_PER_DEGREE
          const sinLat = Math.sin(latRad), cosLat = Math.cos(latRad)
          const sinLon = Math.sin(lonRad), cosLon = Math.cos(lonRad)
          // Tilt the screen-aligned card partway toward the real 3D slope
          // normal (35% of the slope angle, capped at ~18 degrees) and feed
          // the resulting ECEF up axis to Cesium's alignedAxis. Screen-aligned
          // cards otherwise stay screen-vertical while the slope rotates with
          // the camera, so the apparent tree-ground angle changes on every
          // heading; tilting toward the ground normal keeps trees planted in
          // the terrain while still growing mostly upright.
          const slopeMag = Math.hypot(gE, gN)
          let nE = 0, nN = 0, nU = 1
          if (slopeMag > 1e-4) {
            const tilt = Math.min(0.35 * Math.atan(slopeMag), 0.32)
            const sinTilt = Math.sin(tilt)
            nE = (-gE / slopeMag) * sinTilt
            nN = (-gN / slopeMag) * sinTilt
            nU = Math.cos(tilt)
          }
          const ax = nE * -sinLon + nN * (-sinLat * cosLon) + nU * cosLat * cosLon
          const ay = nE * cosLon + nN * (-sinLat * sinLon) + nU * cosLat * sinLon
          const az = nN * cosLat + nU * sinLat
          const alignedAxis = new Cartesian3(ax, ay, az)
          if (isCluster) {
            const heightM = size * (1.05 + s3 * 0.25) / TREE_SPRITE_CONTENT
            const position = Cartesian3.fromDegrees(
              lon, lat, h + 0.1 - heightM * TREE_SPRITE_BASE_LIFT, treeEllipsoid,
            )
            job.target.add({
              image: treeImageUrls[imgIndex],
              position,
              width: CLUSTER_BILLBOARD_W, height: CLUSTER_BILLBOARD_H,
              sizeInMeters: true, scale: heightM / CLUSTER_BILLBOARD_H,
              verticalOrigin: VerticalOrigin.BOTTOM, horizontalOrigin: HorizontalOrigin.CENTER,
              color, alignedAxis, rotation: (s2 - 0.5) * 0.08,
              scaleByDistance: new NearFarScalar(clusterStartM, 1.0, job.farKm * 1000, 1.35),
              distanceDisplayCondition: clusterRange,
              translucencyByDistance: clusterFade,
            })
          } else {
            const heightM = size * (0.98 + s3 * 0.16) / TREE_SPRITE_CONTENT
            const widthUnits = Math.round(TREE_BILLBOARD_W * (0.82 + s1 * 0.36))
            const position = Cartesian3.fromDegrees(
              lon, lat, h + 0.1 - heightM * TREE_SPRITE_BASE_LIFT, treeEllipsoid,
            )
            job.target.add({
              image: treeImageUrls[imgIndex],
              position,
              width: widthUnits, height: TREE_BILLBOARD_H,
              sizeInMeters: true, scale: heightM / TREE_BILLBOARD_H,
              verticalOrigin: VerticalOrigin.BOTTOM, horizontalOrigin: HorizontalOrigin.CENTER,
              color, alignedAxis, rotation: (s2 - 0.5) * 0.10,
              distanceDisplayCondition: treeRange,
              translucencyByDistance: fades[Math.floor(s1 * fades.length)],
            })
          }
          if (!job.sprites.has(imgIndex)) job.sprites.set(imgIndex, job.target.get(i))
          if (Number.isFinite(groundH)) {
            const dx = (lat - job.centerLat) * 111320
            const dy = (lon - job.centerLon) * 111320 * cosCenter
            if (dx * dx + dy * dy <= SHADOW_RADIUS_M * SHADOW_RADIUS_M) {
              job.shadowRecords.push(lon, lat, size, groundH, gE, gN, isCluster ? 1 : 0)
              const made = makeShadowInstance(
                lon, lat, size, groundH, gE, gN, isCluster, job.sunDir,
              )
              job.shadowChunks[made.style].push(made.instance)
              if (job.shadowChunks[made.style].length >= SHADOW_CHUNK) {
                flushShadow(job.shadowChunks)
              }
            }
          }
        }
        if (job.next >= job.total) {
          const finished = job.target
          if (job.attachedAt === undefined) {
            flushShadow(job.shadowChunks)
            scene.primitives.add(finished)
            finished.show = true
            job.attachedAt = performance.now()
            return
          }
          // A new collection has a fresh texture atlas. Keep the previous
          // canopy and its shadows until each sprite has rendered, with a
          // bounded wait in case an image fails to load.
          if (performance.now() - job.attachedAt < 2000) {
            for (const card of job.sprites.values()) if (!card.ready) return
          }
          if (billActive) scene.primitives.remove(billActive)
          billActive = finished
          if (billPending === finished) billPending = null
          for (const p of shadowPending) p.show = true
          for (const p of shadowActive) scene.primitives.remove(p)
          shadowActive = shadowPending
          shadowPending = []
          activeShadowTrees = Float32Array.from(job.shadowRecords)
          activeShadowLat = job.centerLat
          activeShadowLon = job.centerLon
          activeShadowSun = job.sunDir ? Cartesian3.clone(job.sunDir) : null
          activeTreeColors = Float32Array.from(job.treeColors)
          activeTreeBrightness = job.treeBrightness
          treeTintJob = null
          lastShadowBuildAt = performance.now()
          billBuild = null
        }
      }

      const coverMaterial = Material.fromType('Image', {
        image: COVER_ATLAS_URL,
        color: new Color(1, 1, 1, 1),
      })
      const coverAppearance = new MaterialAppearance({
        material: coverMaterial,
        materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
        flat: true,
        translucent: false,
        vertexShaderSource: COVER_VS,
        fragmentShaderSource: COVER_FS,
      })
      coverAppearance.isTranslucent = () => false
      coverAppearance.getRenderState = () => ({
        depthTest: { enabled: true },
        depthMask: true,
        cull: { enabled: false },
      })
      const setCoverBrightness = (value: number) => {
        coverBrightness = value
        const color = coverMaterial.uniforms.color as Color
        color.red = value
        color.green = value
        color.blue = value
        color.alpha = 1
      }
      const createCoverChunk = (): CoverChunkData => ({
        positions: [], normals: [], sts: [], tints: [], indices: [],
        vertexCount: 0, instanceCount: 0, cx: 0, cy: 0, cz: 0, radiusSq: 0,
      })
      const flushCoverChunk = (job: NonNullable<typeof coverBuild>) => {
        const chunk = job.chunk
        if (chunk.vertexCount === 0) return
        const geometry = new Geometry({
          attributes: {
            position: new GeometryAttribute({
              componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3,
              values: new Float64Array(chunk.positions),
            }),
            normal: new GeometryAttribute({
              componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3,
              values: new Float32Array(chunk.normals),
            }),
            st: new GeometryAttribute({
              componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2,
              values: new Float32Array(chunk.sts),
            }),
            a_tint: new GeometryAttribute({
              componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3,
              values: new Float32Array(chunk.tints),
            }),
          } as unknown as Geometry['attributes'],
          indices: new Uint16Array(chunk.indices),
          primitiveType: PrimitiveType.TRIANGLES,
          boundingSphere: new BoundingSphere(
            new Cartesian3(chunk.cx, chunk.cy, chunk.cz),
            Math.max(1, Math.sqrt(chunk.radiusSq)),
          ),
        })
        const prim = new Primitive({
          geometryInstances: [new GeometryInstance({ geometry })],
          appearance: coverAppearance,
          asynchronous: false,
          allowPicking: false,
        })
        prim.show = false
        scene.primitives.add(prim)
        coverPending.push(prim)
        job.chunk = createCoverChunk()
      }
      const clearPendingCover = () => {
        coverBuild = null
        coverBillTintJob = null
        for (const prim of coverPending) scene.primitives.remove(prim)
        coverPending = []
      }
      const clearCover = () => {
        clearPendingCover()
        for (const prim of coverActive) scene.primitives.remove(prim)
        coverActive = []
        if (coverActiveBills) {
          scene.primitives.remove(coverActiveBills)
          coverActiveBills = null
        }
        activeCoverBillColors = new Float32Array(0)
        coverBuiltCamPos = null
        coverRequesting = false
        coverSeq++
      }
      cleanupExtras.push(clearCover)
      // City queries can resolve after the first scatter or switch while
      // walking. Cancel both old generations, including in-flight shadows.
      let activePlan: CityPlan | undefined
      setCityRef.current = plan => {
        if (activePlan === plan || !viewer) return
        activePlan = plan
        city?.dispose()
        city = plan ? createExploreCityLayer(viewer, plan, radiusKm, client, () => {
          billBuiltCamPos = null
        }) : undefined
        setCityGroundMask(detailMaterial, city?.mask, city?.inlay)
        clearTrees()
        clearCover()
      }
      setCityRef.current(entryRef.current.cityPlan)
      cleanupExtras.push(() => {
        setCityRef.current = null
        city?.dispose()
      })
      const rebuildCover = (
        records: Float32Array, camPos: Cartesian3, centerLat: number, centerLon: number,
        sunDir: Cartesian3 | null,
      ) => {
        clearPendingCover()
        coverBuiltCamPos = camPos
        const data = thinRecords(filterCityScatter(records, city?.ground), COVER_MAX_INSTANCES, centerLat, centerLon, COVER_SCATTER_KM)
        const total = Math.floor(data.length / TREE_STRIDE)
        const ambient = useExploreLightingSettings.getState().ambientLight
        setCoverBrightness(computeTreeBrightness(sunDir, centerLat, centerLon, ambient))
        if (!total) {
          for (const prim of coverActive) scene.primitives.remove(prim)
          coverActive = []
          if (coverActiveBills) {
            scene.primitives.remove(coverActiveBills)
            coverActiveBills = null
          }
          activeCoverBillColors = new Float32Array(0)
          return
        }
        const bills = new BillboardCollection({ scene })
        bills.show = false
        coverBuild = {
          data, next: 0, total, chunk: createCoverChunk(), bills, billColors: [],
          billCount: 0, centerLat, centerLon,
        }
      }
      const stepCoverBuild = () => {
        const job = coverBuild
        if (!job) return
        const startedAt = performance.now()
        const radiusM = treeEllipsoid.maximumRadius
        const cosRows = 1 / COVER_ATLAS_ROWS
        const cosCols = 1 / COVER_ATLAS_COLS
        while (job.next < job.total) {
          if (job.next > 0 && performance.now() - startedAt > 4) break
          const i = job.next++
          const b = i * TREE_STRIDE
          const lon = job.data[b], lat = job.data[b + 1], h = job.data[b + 2], size = job.data[b + 3]
          const kind = Math.round(job.data[b + 4])
          const tint = job.data[b + 5]
          const gE = job.data[b + 6], gN = job.data[b + 7]
          const model = Math.max(0, Math.min(GROUND_COVER_MODEL_COUNT - 1, kind - GROUND_COVER_KIND_BASE))
          const isGrass = model < GROUND_COVER_GRASS_MODELS
          const isRock = model >= GROUND_COVER_ROCK_START
          const isGeometry = isGrass || model === GROUND_COVER_FERN_MODEL
          const s1 = treeHash(lon, lat, 11)
          const s2 = treeHash(lon, lat, 12)
          const s3 = treeHash(lon, lat, 13)
          const variant = treeHash(lon, lat, 14) > 0.5 ? 1 : 0
          const spriteIndex = groundCoverSpriteIndex(model, variant)
          const aspect = GROUND_COVER_ASPECTS[spriteIndex] ?? 1
          const heightM = size * (0.9 + s1 * 0.2)
          const cardSide = heightM * (COVER_CARD_PX / COVER_FIT_PX) * Math.max(1, aspect)
          const latRad = lat * CesiumMath.RADIANS_PER_DEGREE
          const lonRad = lon * CesiumMath.RADIANS_PER_DEGREE
          const sinLat = Math.sin(latRad), cosLat = Math.cos(latRad)
          const sinLon = Math.sin(lonRad), cosLon = Math.cos(lonRad)
          const slopeMag = Math.hypot(gE, gN)
          let uE = 0, uN = 0, uU = 1
          if (slopeMag > 1e-4) {
            const strength = isRock ? 0.75 : isGrass ? 0.45 : 0.6
            const cap = isRock ? 0.55 : isGrass ? 0.32 : 0.45
            const tilt = Math.min(strength * Math.atan(slopeMag), cap)
            const sinTilt = Math.sin(tilt)
            uE = (-gE / slopeMag) * sinTilt
            uN = (-gN / slopeMag) * sinTilt
            uU = Math.cos(tilt)
          }
          const ux = uE * -sinLon + uN * (-sinLat * cosLon) + uU * cosLat * cosLon
          const uy = uE * cosLon + uN * (-sinLat * sinLon) + uU * cosLat * sinLon
          const uz = uN * cosLat + uU * sinLat
          let tr: number, tg: number, tb: number
          if (isRock) {
            const base = Math.max(0.2, Math.min(1, 0.9 + (s3 - 0.5) * 0.1 + tint * 0.05))
            tr = base; tg = base; tb = base
          } else {
            const c = treeBillTint(tint, s3)
            if (isGeometry) {
              // Blend grass/fern cards toward the local ground-detail palette:
              // dry biomes go straw-warm, lush ones stay gently green.
              const dry = job.data[b + 9] ?? 0
              tr = Math.min(1, c.red * (0.80 + 0.10 * dry))
              tg = Math.min(1, c.green * (0.90 - 0.06 * dry))
              tb = Math.min(1, c.blue * (0.80 - 0.22 * dry))
            } else {
              tr = c.red; tg = c.green; tb = c.blue
            }
          }
          if (!isGeometry) {
            const urls = groundCoverBillboardUrls(model)
            if (urls) {
              job.billColors.push(tr, tg, tb)
              const color = coverBrightness === 1 ? new Color(tr, tg, tb, 1) : new Color(
                tr * coverBrightness, tg * coverBrightness, tb * coverBrightness, 1,
              )
              const position = Cartesian3.fromDegrees(
                lon, lat, h + 0.03 - cardSide * (COVER_BASE_MARGIN_PX / COVER_CARD_PX), treeEllipsoid,
              )
              job.bills.add({
                image: urls[variant],
                position,
                width: 128, height: 128,
                sizeInMeters: true, scale: cardSide / 128,
                verticalOrigin: VerticalOrigin.BOTTOM, horizontalOrigin: HorizontalOrigin.CENTER,
                color, alignedAxis: new Cartesian3(ux, uy, uz), rotation: (s2 - 0.5) * 0.12,
                distanceDisplayCondition: new DistanceDisplayCondition(0, 250),
                translucencyByDistance: new NearFarScalar(150, 1.0, 250, 0.0),
              })
              job.billCount++
            }
            continue
          }
          const col = spriteIndex % COVER_ATLAS_COLS
          const row = Math.floor(spriteIndex / COVER_ATLAS_COLS)
          const uL0 = col * cosCols
          const uR0 = (col + 1) * cosCols
          const mirrored = treeHash(lon, lat, 16) > 0.5
          const uLeft = mirrored ? uR0 : uL0
          const uRight = mirrored ? uL0 : uR0
          // Cesium material textures have v=0 at the image bottom: map the
          // atlas card row (counted from the top) into bottom-up v and map
          // the card's top edge to the larger v.
          const vTop = 1 - row * cosRows
          const vBottom = 1 - (row + 1) * cosRows
          // Ground anchor in ECEF (sphere ellipsoid).
          const r = radiusM + h
          const groundX = r * cosLat * cosLon
          const groundY = r * cosLat * sinLon
          const groundZ = r * sinLat
          const margin = cardSide * (COVER_BASE_MARGIN_PX / COVER_CARD_PX)
          const bx = groundX - ux * margin
          const by = groundY - uy * margin
          const bz = groundZ - uz * margin
          // World-fixed yaw: first plane along a deterministic horizontal
          // direction, second plane perpendicular to it (crossed quads).
          const yaw = treeHash(lon, lat, 15) * Math.PI
          const yawE = Math.cos(yaw), yawN = Math.sin(yaw)
          const eastX = -sinLon, eastY = cosLon
          const northX = -sinLat * cosLon, northY = -sinLat * sinLon, northZ = cosLat
          let p1x = yawE * eastX + yawN * northX
          let p1y = yawE * eastY + yawN * northY
          let p1z = yawN * northZ
          const p1u = p1x * ux + p1y * uy + p1z * uz
          p1x -= ux * p1u; p1y -= uy * p1u; p1z -= uz * p1u
          const p1Inv = 1 / Math.max(1e-9, Math.hypot(p1x, p1y, p1z))
          p1x *= p1Inv; p1y *= p1Inv; p1z *= p1Inv
          const p2x = uy * p1z - uz * p1y
          const p2y = uz * p1x - ux * p1z
          const p2z = ux * p1y - uy * p1x
          const chunk = job.chunk
          const half = cardSide * 0.5
          const emitQuad = (rx: number, ry: number, rz: number) => {
            const blx = bx - rx * half, bly = by - ry * half, blz = bz - rz * half
            const brx = bx + rx * half, bry = by + ry * half, brz = bz + rz * half
            const tlx = blx + ux * cardSide, tly = bly + uy * cardSide, tlz = blz + uz * cardSide
            const trx = brx + ux * cardSide, try_ = bry + uy * cardSide, trz = brz + uz * cardSide
            if (chunk.vertexCount === 0) {
              chunk.cx = blx; chunk.cy = bly; chunk.cz = blz
            }
            const base = chunk.vertexCount
            const pts = [
              blx, bly, blz, brx, bry, brz, trx, try_, trz, tlx, tly, tlz,
            ]
            for (let k = 0; k < 12; k += 3) {
              chunk.positions.push(pts[k], pts[k + 1], pts[k + 2])
              const dx = pts[k] - chunk.cx, dy = pts[k + 1] - chunk.cy, dz = pts[k + 2] - chunk.cz
              const d2 = dx * dx + dy * dy + dz * dz
              if (d2 > chunk.radiusSq) chunk.radiusSq = d2
            }
            for (let k = 0; k < 4; k++) {
              chunk.normals.push(ux, uy, uz)
              chunk.tints.push(tr, tg, tb)
            }
            chunk.sts.push(
              uLeft, vBottom, uRight, vBottom, uRight, vTop, uLeft, vTop,
            )
            chunk.indices.push(base, base + 1, base + 2, base, base + 2, base + 3)
            chunk.vertexCount += 4
          }
          emitQuad(p1x, p1y, p1z)
          emitQuad(p2x, p2y, p2z)
          chunk.instanceCount++
          if (chunk.instanceCount >= COVER_CHUNK_INSTANCES) flushCoverChunk(job)
        }
        if (job.next >= job.total) {
          flushCoverChunk(job)
          for (const prim of coverPending) prim.show = true
          for (const prim of coverActive) scene.primitives.remove(prim)
          coverActive = coverPending
          coverPending = []
          let finishedBills: BillboardCollection | null = null
          if (job.billCount > 0) {
            job.bills.show = true
            scene.primitives.add(job.bills)
            finishedBills = job.bills
          }
          if (coverActiveBills) scene.primitives.remove(coverActiveBills)
          coverActiveBills = finishedBills
          activeCoverBillColors = Float32Array.from(job.billColors)
          coverBillTintJob = null
          activeCoverLat = job.centerLat
          activeCoverLon = job.centerLon
          coverBuild = null
        }
      }
      const stepCoverBillTint = () => {
        const job = coverBillTintJob
        if (!job) return
        const collection = coverActiveBills
        if (!collection) { coverBillTintJob = null; return }
        const startedAt = performance.now()
        const base = activeCoverBillColors
        const total = Math.min(job.total, collection.length)
        while (job.next < total) {
          if (job.next > 0 && performance.now() - startedAt > 4) break
          const i = job.next++
          const b = i * 3
          tintScratch.red = base[b] * job.factor
          tintScratch.green = base[b + 1] * job.factor
          tintScratch.blue = base[b + 2] * job.factor
          tintScratch.alpha = 1
          collection.get(i).color = tintScratch
        }
        if (job.next >= total) {
          coverBillTintJob = null
        }
      }

      const detector = createOvershootDetector()
      const canvas = viewer.canvas
      const onWheel = (event: WheelEvent) => {
        const cb = entryRef.current
        if (cameraController.regime !== 'space' || !cb.onZoomOutPastMin) return
        const cap = scene.screenSpaceCameraController.maximumZoomDistance ?? Infinity
        if (event.deltaY > 0 && viewer!.camera.positionCartographic.height >= cap - 1) {
          const step = detector.push(event.deltaY)
          setZoomOutProgress(step.progress)
          if (zoomOutDecayTimerRef.current) window.clearTimeout(zoomOutDecayTimerRef.current)
          if (step.triggered) {
            setZoomOutProgress(0)
            let planetDiameterPx: number | undefined
            try {
              const radiusM = ellipsoid.maximumRadius
              const centerDist = radiusM + viewer!.camera.positionCartographic.height
              if (centerDist > radiusM) {
                const tanAlpha = radiusM / Math.sqrt(centerDist * centerDist - radiusM * radiusM)
                const frustum = viewer!.camera.frustum as { fovy?: number; fov?: number; aspectRatio?: number }
                const vfov = frustum.fovy ?? 2 * Math.atan(
                  Math.tan(((frustum.fov ?? Math.PI / 3)) / 2) / Math.max(0.01, frustum.aspectRatio ?? 1),
                )
                planetDiameterPx = tanAlpha / Math.tan(vfov / 2) * canvas.clientHeight
              }
            } catch { /* fall back to the stellar viewer's default close-up size */ }
            cb.onZoomOutPastMin({ planetDiameterPx, atDays: skyTimeRef.current.liveAtRef.current })
          } else {
            zoomOutDecayTimerRef.current = window.setTimeout(() => setZoomOutProgress(0), 650)
          }
        } else {
          detector.reset()
          setZoomOutProgress(0)
        }
      }
      canvas.addEventListener('wheel', onWheel, { passive: true })

      let lastRegime: ExploreRegime = 'space'
      // Loading warm-up: render fine tiles at low altitude first to compile the
      // quantized globe shader variant, then restore the entry view and reveal.
      let shaderWarmup: 'low' | 'hide' | 'restore' | 'street' | 'horizon' | 'near' | 'orbit' | 'done' = street ? 'street' : 'low'
      let restoreImagery: (() => void) | undefined
      let turnAngle = 0
      let warmupFrames = 0
      let lastEmit = 0
      let lastFrame = performance.now()
      const resolution = new MotionResolution()
      const lastPosition = new Cartesian3()
      const lastDirection = new Cartesian3()
      let prevLat = entry.lat
      let prevLon = entry.lon
      let prevAlt = entry.heightKm
      let fps = 60
      let firstTileMs = 0
      let lastTreeAt = 0
      // A dedicated development capture tab owns the camera until unmount.
      // Do not feed orbital poses back into the URL or change the shot's observer.
      let filmReady = false
      let filmSeconds = 0
      let lastSkyInfoAt = 0
      let lastPlaceProbeAt = 0
      let placeProbeSeq = 0
      const onFrame = () => {
        const now = performance.now()
        const delta = now - lastFrame
        lastFrame = now
        fps = fps * 0.9 + (1000 / Math.max(delta, 1)) * 0.1
        if (!firstTileMs && client.stats.imageryTiles > 0) firstTileMs = now - started
        if (shaderWarmup !== 'done') {
          if (shaderWarmup === 'street') {
            // Let Cesium keep its temporary clearance above coarse terrain.
            // Rewriting the sampled eye every frame can keep the camera
            // underground until the finest tiles replace their parents.
            if (warmupFrames < 2) {
              cameraController.update(Math.min(0.1, delta / 1000))
              if (streetSampled) warmupFrames++
              return
            }
            if (!scene.globe.tilesLoaded) return
            globe.loadingDescendantLimit = defaultLimit
            // Once the street is populated, let the hidden turns fetch the
            // coarser coastal horizon. Otherwise the first visible turn can
            // synchronously link the fogged ocean programs.
            globe.preloadAncestors = defaultPreload
            // Allow the coarser horizon tiles to pick up imagery before
            // turning back towards nearby fill tiles.
            const camera = viewer!.camera
            const frustum = camera.frustum
            if (!filming) viewer!.resolutionScale = MotionResolution.scaleFor(canvas.clientWidth * canvas.clientHeight)
            turnAngle = 'fov' in frustum && typeof frustum.fov === 'number' ? frustum.fov / 2 : 0
            if (turnAngle) {
              camera.setView({ orientation: { heading: entryOrientation.heading - turnAngle, pitch: 0, roll: 0 } })
            }
            shaderWarmup = turnAngle ? 'horizon' : 'near'
            warmupFrames = 0
          } else if (shaderWarmup === 'horizon') {
            // Let the oblique view draw its textured parents before changing
            // fog. Stop after a few frames even if a remote tile is delayed.
            warmupFrames++
            if (warmupFrames < 3 || (!globe.tilesLoaded && warmupFrames < 12)) return
            if (!clearHorizon) {
              clearHorizon = true
              return
            }
            clearHorizon = false
            viewer!.camera.setView({ orientation: {
              heading: entryOrientation.heading + turnAngle, pitch: -turnAngle, roll: 0,
            } })
            shaderWarmup = 'near'
          } else if (shaderWarmup === 'near') {
            viewer!.resolutionScale = 1
            clearWarmTreePrims()
            finishLightingWarmup?.()
            globe.undergroundColor = undergroundColor
            cameraController.update(0)
            shaderWarmup = 'restore'
            warmupFrames = 0
          } else if (shaderWarmup === 'low') {
            if (scene.globe.tilesLoaded) {
              // An orbit immediately exposes coarser, unquantized tiles at
              // the horizon. Exercise them with imagery before the first turn.
              if (town && !resume && !filming) {
                viewer!.camera.setView({
                  destination: entryDestination,
                  orientation: { ...entryOrientation, pitch: CesiumMath.toRadians(-13) },
                })
                shaderWarmup = 'orbit'
                warmupFrames = 3
                return
              }
              const layer = viewer!.imageryLayers.get(0)
              if (layer) {
                layer.show = false
                shaderWarmup = 'hide'
                warmupFrames = 2
              } else {
                viewer!.camera.setView({ destination: entryDestination, orientation: entryOrientation })
                shaderWarmup = 'restore'
                warmupFrames = 0
              }
            }
          } else if (shaderWarmup === 'orbit') {
            // The same coarse tiles render without fog when they get closer.
            clearHorizon = warmupFrames === 2
            if (--warmupFrames <= 0) {
              // Exercise untextured fill tiles at the entry angle, without
              // unloading the imagery needed for the first visible frame.
              viewer!.camera.setView({ destination: entryDestination, orientation: entryOrientation })
              // The city inlay is a second imagery layer. Muting only the
              // base leaves a texture on every tile inside the city bounds.
              const layers = viewer!.imageryLayers
              const saved = Array.from({ length: layers.length }, (_, i) => {
                const layer = layers.get(i)
                const alpha = layer.alpha
                layer.alpha = 0
                return { layer, alpha }
              })
              restoreImagery = () => {
                for (const { layer, alpha } of saved) if (layers.contains(layer)) layer.alpha = alpha
              }
              shaderWarmup = 'hide'
              warmupFrames = 2
            }
          } else if (shaderWarmup === 'hide') {
            if (--warmupFrames <= 0) {
              const layer = viewer!.imageryLayers.get(0)
              if (restoreImagery) {
                restoreImagery()
                restoreImagery = undefined
              } else if (layer) layer.show = true
              clearWarmTreePrims()
              if (!town) viewer!.canvas.style.opacity = ''
              viewer!.camera.setView({ destination: entryDestination, orientation: entryOrientation })
              shaderWarmup = 'restore'
              warmupFrames = 0
              lastFrame = performance.now()
            }
          } else if (shaderWarmup === 'restore') {
            warmupFrames++
            if (warmupFrames >= 2 && scene.globe.tilesLoaded) {
              shaderWarmup = 'done'
              globe.loadingDescendantLimit = defaultLimit
              if (street || town) viewer!.canvas.style.opacity = ''
              if (resume) cameraController.restore(resume)
              resumePose.current = null
              acceptingInput = true
              setNavigationView({ viewer: viewer!, controller: cameraController })
            }
          }
          return
        }
        if (filming && !filmReady) {
          filmReady = true
          const setPose = createFilmCamera(viewer!)
          window.dispatchEvent(new CustomEvent('dreamulator:film-ready', {
            detail: {
              viewer,
              ready: () => ({
                city: !!city, sky: !!skyPayloadRef.current, at: skyTimeRef.current.atLive,
                treesPending: billRequesting || !!billBuild,
              }),
              setPose: (values: readonly number[], seconds = 0, sampleScale = 1) => {
                filmSampleScale = sampleScale
                filmSeconds = seconds
                setPose(values)
                skyRenderer.updateFrame(skyTimeRef.current.liveAtRef.current, filmSeconds)
              },
            },
          }))
        }
        if (!filming) {
          cameraController.update(Math.min(0.1, delta / 1000))
          const { positionWC, directionWC } = viewer!.camera
          const moving = !Cartesian3.equalsEpsilon(positionWC, lastPosition, 0, 0.01)
            || !Cartesian3.equalsEpsilon(directionWC, lastDirection, 0, 1e-5)
          Cartesian3.clone(positionWC, lastPosition)
          Cartesian3.clone(directionWC, lastDirection)
          viewer!.resolutionScale = resolution.update(delta, moving, canvas.clientWidth * canvas.clientHeight)
        }
        skyRendererRef.current?.updateFrame(skyTimeRef.current.liveAtRef.current, filming ? filmSeconds : undefined)
        if (entryRef.current.infoOpen && entryRef.current.onPlaceProbe
          && (cameraController.regime === 'ground' || cameraController.regime === 'fly')
          && now - lastPlaceProbeAt >= 500) {
          lastPlaceProbeAt = now
          const carto = viewer!.camera.positionCartographic
          const seq = ++placeProbeSeq
          const latDeg = CesiumMath.toDegrees(carto.latitude)
          const lonDeg = CesiumMath.toDegrees(carto.longitude)
          void client.probe({ lat: latDeg, lon: lonDeg }).then((probe) => {
            if (cancelled || seq !== placeProbeSeq) return
            if (entryRef.current.infoOpen) entryRef.current.onPlaceProbe?.(probe)
          }).catch(() => { /* panel probe is best-effort */ })
        }
        if (entryRef.current.onSkyInfo && now - lastSkyInfoAt >= 500) {
          lastSkyInfoAt = now
          const atDays = skyTimeRef.current.liveAtRef.current
          const solarDayDays = skyDayRef.current
          let sunAltitudeDeg: number | null = null
          let sunAzimuthDeg: number | null = null
          if (getSkySun(sunProbe)) {
            const carto = viewer!.camera.positionCartographic
            const lat = carto.latitude
            const lon = carto.longitude
            const sinLat = Math.sin(lat), cosLat = Math.cos(lat)
            const sinLon = Math.sin(lon), cosLon = Math.cos(lon)
            const east = -sunProbe.x * sinLon + sunProbe.y * cosLon
            const north = -sunProbe.x * sinLat * cosLon - sunProbe.y * sinLat * sinLon + sunProbe.z * cosLat
            const up = sunProbe.x * cosLat * cosLon + sunProbe.y * cosLat * sinLon + sunProbe.z * sinLat
            sunAltitudeDeg = Math.asin(Math.max(-1, Math.min(1, up))) * 180 / Math.PI
            sunAzimuthDeg = (Math.atan2(east, north) * 180 / Math.PI + 360) % 360
          }
          entryRef.current.onSkyInfo({
            sunAltitudeDeg, sunAzimuthDeg,
            localClock: dayClock(atDays, solarDayDays),
            solarDayDays, atDays,
          })
        }
        {
          const lighting = useExploreLightingSettings.getState()
          let daylight = 0
          const atmo = scene.skyAtmosphere
          if (getSkySun(sunProbe)) {
            city?.setSun(sunProbe)
            const cartoLight = viewer!.camera.positionCartographic
            const latDeg = CesiumMath.toDegrees(cartoLight.latitude)
            const lonDeg = CesiumMath.toDegrees(cartoLight.longitude)
            const sunUp = sunUpAt(latDeg, lonDeg, sunProbe)
            daylight = daylightFromSunUp(sunUp)
            if (atmo && atmo.show) {
              const elevationDeg = Math.asin(Math.max(-1, Math.min(1, sunUp))) * 180 / Math.PI
              const twilight = twilightAtmosphere(elevationDeg, cartoLight.height / 1000)
              atmo.atmosphereLightIntensity = ATMOSPHERE_LIGHT_INTENSITY * twilight.lightIntensityScale
              atmo.hueShift = twilight.hueShift
              atmo.saturationShift = twilight.saturationShift
              atmo.brightnessShift = twilight.brightnessShift
              const remapped = Math.abs(twilight.virtualElevationDeg - elevationDeg) > 1e-6
                ? sunDirectionAtElevation(
                  [sunProbe.x, sunProbe.y, sunProbe.z], latDeg, lonDeg, twilight.virtualElevationDeg,
                )
                : null
              skyRendererRef.current?.setAtmosphereSunDirection(
                remapped ? new Cartesian3(remapped[0], remapped[1], remapped[2]) : null,
              )
            }
          } else if (atmo && atmo.show) {
            resetTwilightAtmosphere()
          }
          scene.globe.vertexShadowDarkness = lighting.ambientLight
          scene.globe.lambertDiffuseMultiplier = DIRECT_LIGHT_GAIN * daylight
        }
        stepBillBuild()
        if (treeTintJob) stepTreeTint()
        if (coverBuild) stepCoverBuild()
        if (coverBillTintJob) stepCoverBillTint()
        if (now - lastCoverProbeAt >= SHADOW_PROBE_MS) {
          lastCoverProbeAt = now
          if (coverActive.length || coverActiveBills) {
            const ambientCover = useExploreLightingSettings.getState().ambientLight
            const coverTarget = computeTreeBrightness(
              getSkySun(sunProbe) ? sunProbe : null, activeCoverLat, activeCoverLon, ambientCover,
            )
            if (Math.abs(coverTarget - coverBrightness) > 0.02) {
              setCoverBrightness(coverTarget)
              if (coverActiveBills && activeCoverBillColors.length) {
                coverBillTintJob = {
                  next: 0, total: Math.floor(activeCoverBillColors.length / 3), factor: coverTarget,
                }
              }
            }
          }
        }
        if (shadowBuild) {
          stepShadowBuild()
        } else if (!billBuild && activeShadowTrees.length && now - lastShadowProbeAt >= SHADOW_PROBE_MS) {
          lastShadowProbeAt = now
          const hasSun = getSkySun(sunProbe)
          if (!treeTintJob && billActive && activeTreeColors.length) {
            const ambient = useExploreLightingSettings.getState().ambientLight
            const target = computeTreeBrightness(
              hasSun ? sunProbe : null, activeShadowLat, activeShadowLon, ambient,
            )
            if (Math.abs(target - activeTreeBrightness) > 0.02) {
              treeTintJob = {
                next: 0, total: Math.floor(activeTreeColors.length / 3), factor: target,
              }
            }
          }
          if (now - lastShadowBuildAt >= SHADOW_MIN_INTERVAL_MS) {
            let changed = false
            if (hasSun) {
              if (!activeShadowSun) {
                changed = true
              } else {
                const upNow = sunUpAt(activeShadowLat, activeShadowLon, sunProbe)
                const upOld = sunUpAt(activeShadowLat, activeShadowLon, activeShadowSun)
                // Deep night only draws tiny contact patches that do not depend
                // on the sun direction, so skip rebuilding until sunrise.
                if (upNow > 0.01 || upOld > 0.01) {
                  const dot = activeShadowSun.x * sunProbe.x
                    + activeShadowSun.y * sunProbe.y + activeShadowSun.z * sunProbe.z
                  if (dot < SHADOW_SUN_COS) changed = true
                  else if ((upNow > 0.01) !== (upOld > 0.01)) changed = true
                }
              }
            } else if (activeShadowSun) {
              changed = true
            }
            if (changed) startShadowRebuild(hasSun ? Cartesian3.clone(sunProbe) : null)
          }
        }
        // Refresh the forest when the camera leaves the hysteresis window or
        // changes the mid/far radius bands with altitude.
        if (filming || now - lastTreeAt > 400) {
          lastTreeAt = now
          if (treeHeightsDirty) {
            treeHeightsDirty = false
            billBuiltCamPos = null
            coverBuiltCamPos = null
          }
          const carto0 = viewer!.camera.positionCartographic
          const agl = filming
            ? Math.max(0, carto0.height - (globe.getHeight(carto0) ?? 0))
            : cameraController.aglM
          const clat = CesiumMath.toDegrees(carto0.latitude)
          const clon = CesiumMath.toDegrees(carto0.longitude)
          const camPos = viewer!.camera.positionWC
          if (agl < TREE_MAX_AGL_M) {
            const desiredMidKm = Math.max(2.0, Math.min(3.8, 2.0 + Math.min(agl, 2000) * 0.0009))
            const desiredFarKm = Math.max(6.0, Math.min(10.0, 6.0 + Math.min(agl, 2000) * 0.002))
            let needBill = !billBuiltCamPos
            if (billBuiltCamPos) {
              const moved = Cartesian3.distance(billBuiltCamPos, camPos)
              needBill = moved > Math.max(250, billBuiltMidKm * 180)
                || desiredMidKm > billBuiltMidKm * 1.3
                || desiredMidKm < billBuiltMidKm * 0.72
                || desiredFarKm > billBuiltFarKm * 1.25
                || desiredFarKm < billBuiltFarKm * 0.75
            }
            if (needBill && !billRequesting && !billBuild) {
              billRequesting = true
              const seq = ++billSeq
              const requestCam = Cartesian3.clone(camPos)
              void client.vegetation({
                lat: clat, lon: clon, fullRadiusKm: TREE_FULL_KM,
                midRadiusKm: desiredMidKm, farRadiusKm: desiredFarKm,
              }).then(trees => {
                if (cancelled || seq !== billSeq) return
                rebuildTrees(trees, requestCam, clat, clon, desiredMidKm, desiredFarKm, effectiveSunCopy())
              }).catch(() => { /* decorative; ignore */ }).finally(() => {
                if (seq === billSeq) billRequesting = false
              })
            }
          } else if (billActive || billPending || billBuild || billBuiltCamPos) {
            clearTrees()
          }
          if (agl < COVER_MAX_AGL_M) {
            let needCover = !coverBuiltCamPos
            if (coverBuiltCamPos) {
              needCover = Cartesian3.distance(coverBuiltCamPos, camPos) > COVER_REBUILD_M
            }
            if (needCover && !coverRequesting && !coverBuild) {
              coverRequesting = true
              const seq = ++coverSeq
              const requestCam = Cartesian3.clone(camPos)
              void client.cover({
                lat: clat, lon: clon, radiusKm: COVER_SCATTER_KM,
              }).then(cover => {
                if (cancelled || seq !== coverSeq) return
                rebuildCover(cover, requestCam, clat, clon, effectiveSunCopy())
              }).catch(() => { /* decorative; ignore */ }).finally(() => {
                if (seq === coverSeq) coverRequesting = false
              })
            }
          } else if (coverActive.length || coverPending.length || coverActiveBills || coverBuild || coverBuiltCamPos) {
            clearCover()
          }
        }
        if (filming) return
        if (cameraController.regime !== lastRegime) {
          lastRegime = cameraController.regime
          // Walking only changes the lens. Re-enable zoom-out prefetch for flight and orbit.
          if (directStreet && lastRegime !== 'ground') globe.preloadAncestors = defaultPreload
          entryRef.current.onRegimeChange?.(lastRegime)
        }
        if (now - lastEmit < 250) return
        lastEmit = now
        const carto = viewer!.camera.positionCartographic
        const lat = CesiumMath.toDegrees(carto.latitude)
        const lon = CesiumMath.toDegrees(carto.longitude)
        const altKm = carto.height / 1000
        if (Math.abs(lat - prevLat) > 1e-6 || Math.abs(lon - prevLon) > 1e-6 || Math.abs(altKm - prevAlt) > 1e-3) {
          lastMoveAtRef.current = now
          prevLat = lat
          prevLon = lon
          prevAlt = altKm
        }
        entryRef.current.onCameraChange?.(
          lat, lon, altKm, cameraController.aglM,
          CesiumMath.toDegrees(viewer!.camera.heading), CesiumMath.toDegrees(viewer!.camera.pitch),
        )
        if (entryRef.current.debug) {
          const frustum = viewer!.camera.frustum
          setHud({
            lat, lon, altKm,
            headingDeg: CesiumMath.toDegrees(viewer!.camera.heading),
            pitchDeg: CesiumMath.toDegrees(viewer!.camera.pitch),
            fovDeg: 'fov' in frustum ? CesiumMath.toDegrees((frustum as { fov: number }).fov) : 0,
            aglM: cameraController.aglM,
            fps,
            tilesLoaded: scene.globe.tilesLoaded,
            firstTileMs,
            setupMs: now - started,
            stats: client.stats,
            counters: { ...counters },
            regime: cameraController.regime,
            stepM: cameraController.lastStepM,
            eyeM: cameraController.eyeM,
            pivot: cameraController.pivotLatLon,
          })
        }
      }
      const removeFrame = scene.postRender.addEventListener(onFrame)
      cleanupExtras.push(() => {
        canvas.removeEventListener('wheel', onWheel)
        if (zoomOutDecayTimerRef.current) window.clearTimeout(zoomOutDecayTimerRef.current)
        removeFrame()
      })
    }).catch((error: unknown) => {
      if (!cancelled) { setFailure(String(error)); setStatus('error') }
    })
    return () => {
      cancelled = true
      client.onReload = null
      client.onFlight = null
      client.onError = null
      if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current)
      for (const extra of cleanupExtras) extra()
      setNavigationView(null)
      cameraControllerRef.current?.dispose()
      cameraControllerRef.current = null
      viewer?.destroy()
      viewerRef.current = null
      rebuildImageryRef.current = null
      clientRef.current = null
      // The shared worker stays alive across route mounts (see sharedExploreClient).
    }
  }, [meta, exchange.data, mesh.data, cellIdMap, clientKey, interrupted, waitingForCity, world, planet, branch, radiusKm, tier, sources])

  // Repository tile jumps move the camera through the regime controller, which
  // re-anchors pivot/orientation for whichever regime owns the view afterwards.
  useEffect(() => {
    const controller = cameraControllerRef.current
    // Switching tiers replaces the viewer. Its warm-up restores the entry
    // pose, so queue jumps until the replacement accepts navigation.
    if (!controller || controller !== navigationView?.controller || !jump || jump.seq === appliedJumpRef.current || status !== 'ready') return
    appliedJumpRef.current = jump.seq
    clientRef.current?.prefetch(jump.lat, jump.lon, heightToSpanKm(jump.heightKm))
    controller.jumpTo(jump.lat, jump.lon, jump.heightKm, jump.overhead)
  }, [jump, status, navigationView])

  const appliedCommand = useRef(0)
  useEffect(() => {
    const command = props.cameraCommand
    const controller = cameraControllerRef.current
    const viewer = viewerRef.current
    if (!command || command.seq === appliedCommand.current || status !== 'ready' || !controller || !viewer) return
    appliedCommand.current = command.seq
    if (command.action === 'switchView') return controller.toggleFirstPerson()
    if (command.action === 'takeOff') return controller.takeOff()
    // Landing commits to a concrete ground point (the orbit pivot, or the hover
    // observer under the camera): start the repository-window prefetch for that
    // point in the same click tick as the descent.
    if (controller.regime === 'orbit' && controller.pivotLatLon) {
      clientRef.current?.prefetch(controller.pivotLatLon.lat, controller.pivotLatLon.lon, 120)
    } else if (controller.regime === 'fly') {
      const carto = viewer.camera.positionCartographic
      clientRef.current?.prefetch(CesiumMath.toDegrees(carto.latitude), CesiumMath.toDegrees(carto.longitude), 120)
    }
    controller.landToGround()
  }, [props.cameraCommand, status])

  // Exposure is a display fallback separate from physical lighting: scale the
  // final canvas only (DOM overlays such as the HUD stay untouched).
  useEffect(() => {
    const canvas = viewerRef.current?.canvas
    if (!canvas) return
    canvas.style.filter = Math.abs(exposure - 1) < 1e-3 ? '' : `brightness(${exposure})`
  }, [exposure, status])

  // Palette edits rebuild the worker colour field and recompose the imagery layer.
  useEffect(() => {
    if (status !== 'ready' || !clientRef.current) return
    if (clientRef.current.setTables(tables)) rebuildImageryRef.current?.(appliedGridRef.current ?? grid)
  }, [tables, status, grid])

  // Debug mode defaults the tile grid on; toggling recomposes the imagery layer.
  useEffect(() => { setGrid(debug) }, [debug])
  useEffect(() => {
    if (status !== 'ready' || appliedGridRef.current === grid) return
    rebuildImageryRef.current?.(grid)
  }, [grid, status])

  useEffect(() => { setCityRef.current?.(props.cityPlan) }, [props.cityPlan])

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full" />
      <ExploreNavigation view={props.cleanMode ? null : navigationView} world={world} branch={branch}
        planet={planet} radiusKm={radiusKm} cities={props.cityEntries} onFlyTo={props.onFlyTo} />
      {!props.cleanMode && navigationView && props.inputMode && <>
        <ExploreShortcuts key={props.inputMode} regime={props.inputMode} />
        {(props.inputMode === 'ground' || props.inputMode === 'fly') &&
          <ExploreTouchControls controller={navigationView.controller} mode={props.inputMode} />}
      </>}
      <CrossScaleZoomHint label={t('viewer.transitionToStellar')} progress={zoomOutProgress} />
      {interrupted ? (
        <div role="alert" className="absolute inset-0 z-[470] grid place-items-center overflow-auto bg-space-bg p-4">
          <div className="glass-panel max-w-sm space-y-3 p-5 text-center">
            <h2 className="font-semibold">{t('explore.graphicsLost')}</h2>
            <p className="text-sm text-space-muted">{t('explore.graphicsHint')}</p>
            <button className="atlas-tool-button" onClick={() => {
              setStatus('loading')
              setInterrupted(false)
            }}>{t('explore.reopenScene')}</button>
          </div>
        </div>
      ) : status === 'error' || mesh.isError || exchange.isError ? (
        <p role="alert" className="absolute left-3 top-3 z-[460] rounded border border-space-border bg-space-panel/90 px-2 py-1 text-xs text-gray-300">
          {t('explore.loadFailed')}: {failure || mesh.error?.message || exchange.error?.message}
        </p>
      ) : !navigationView && (
        <ExploreLoading elevation={exchange.data ?? preview.data ?? undefined} meta={meta} lat={props.lat} lon={props.lon}
          city={props.cityEntries?.find(c => c.settlement_id === props.entryPlan?.settlement.id)?.settlement
            ?? props.entryPlan?.settlement} progress={progress}
          phase={status === 'ready' ? 'preparingView' : cellIdMap && exchange.data ? 'preparingScene' : 'loading'} />
      )}
      {debug && hud && <ExploreDebugHud data={hud} grid={grid} onToggleGrid={() => setGrid(!grid)} />}
      {props.timeOpen && props.cleanMode && skyEnabled && skyResult && (
        <SkyTimePanel cleanMode time={skyTime} solarDayDays={solarDayDays} referenceEpoch={skyCatalog?.reference_epoch} />
      )}
      {props.timeOpen && !props.cleanMode && (
        <ExplorePanel className="explore-clock" title={t('explore.time')} onClose={props.onCloseTime}>
          {skyEnabled && skyResult
            ? <SkyTimeControl panel time={skyTime} solarDayDays={solarDayDays} referenceEpoch={skyCatalog?.reference_epoch} />
            : <p role="status" className="pb-3 text-space-muted">
              {!skyEnabled || skyError ? t('explore.skyUnavailable') : t('explore.timeLoading')}
            </p>}
        </ExplorePanel>
      )}
      {!props.cleanMode && !props.timeOpen && skyEnabled && !skyResult && skyError && (
        <div className="pointer-events-auto absolute right-3 top-2 z-[465] max-w-[min(34rem,calc(100%-1.5rem))] rounded-lg border border-amber-400/40 bg-space-panel/95 px-3 py-2 text-xs text-amber-200"
          title={skyError}>
          {skyError.includes('spin_axis_ecliptic_longitude_deg')
            ? t('explore.skyNoSpinAxis')
            : t('explore.skyUnavailable')}
        </div>
      )}
    </div>
  )
}
