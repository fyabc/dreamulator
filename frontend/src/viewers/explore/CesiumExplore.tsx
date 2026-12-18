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
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import {
  BoundingSphere, Cartesian3, Color, ColorGeometryInstanceAttribute, ComponentDatatype,
  CylinderGeometry, EllipsoidGeometry, GeographicProjection, Geometry, GeometryAttribute,
  GeometryInstance, Globe, Material, MaterialAppearance, Math as CesiumMath, Matrix3, Matrix4,
  PerInstanceColorAppearance, Primitive, PrimitiveType, Quaternion, SkyAtmosphere, SkyBox, Transforms,
  VertexFormat, Viewer,
} from 'cesium'
import { api, API_BASE } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import useCellIdMap from '../map/useCellIdMap'
import { usePaletteStore } from '../../stores/paletteStore'
import { createOvershootDetector, heightToSpanKm } from '../map/crossScaleZoom'
import { scatteringMix } from '../voxel/atmosphereSky'
import { ExploreTileClient, sharedExploreClient } from './exploreTileClient'
import {
  makeEllipsoid, makeImageryProvider, makeTerrainProvider, makeTilingScheme, type ProviderCounters,
} from './cesiumProviders'
import ExploreDebugHud, { type ExploreHudData } from './ExploreDebugHud'
import { ExploreCameraController, type ExploreRegime } from './exploreCamera'
import { ExploreSkyRenderer, type ExploreSkyPayload } from './exploreSky'
import { useExploreSky } from './useExploreSky'
import SkyTimeControl from '../sky/SkyTimeControl'
import { useSkyTime } from '../sky/useSkyTime'
import type { SkyCatalog } from '../sky/types'
import type { MapMetadata } from '../map/types'
import { truthPalette } from '../packs/useRegionElevationSource'

const CELL_MAP_WIDTH = 2048
const CELL_MAP_HEIGHT = 1024


// --- Tree impostor atlas & crossed-quad geometry (far LOD) -------------------
const TREE_ATLAS_PX = 256
let treeAtlasCanvas: HTMLCanvasElement | null = null
function treeAtlas(): HTMLCanvasElement {
  if (treeAtlasCanvas) return treeAtlasCanvas
  const c = document.createElement('canvas')
  c.width = TREE_ATLAS_PX
  c.height = TREE_ATLAS_PX
  const ctx = c.getContext('2d')!
  // Left half: broadleaf (shaded trunk + layered canopy clumps).
  const trunk = ctx.createLinearGradient(56, 0, 76, 0)
  trunk.addColorStop(0, 'rgb(86, 62, 42)')
  trunk.addColorStop(0.5, 'rgb(118, 86, 58)')
  trunk.addColorStop(1, 'rgb(72, 52, 36)')
  ctx.fillStyle = trunk
  ctx.beginPath()
  ctx.moveTo(58, 156); ctx.lineTo(71, 156); ctx.lineTo(77, 252); ctx.lineTo(51, 252); ctx.closePath()
  ctx.fill()
  const blob = (cx: number, cy: number, rx: number, ry: number, dark: string, light: string) => {
    const g = ctx.createRadialGradient(cx - rx * 0.35, cy - ry * 0.45, 1, cx, cy, Math.max(rx, ry))
    g.addColorStop(0, light)
    g.addColorStop(0.55, 'rgb(86, 142, 60)')
    g.addColorStop(1, dark)
    ctx.fillStyle = g
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.fill()
  }
  blob(48, 136, 34, 30, 'rgb(38, 76, 36)', 'rgb(132, 184, 86)')
  blob(82, 132, 34, 31, 'rgb(42, 82, 38)', 'rgb(140, 190, 92)')
  blob(64, 100, 42, 38, 'rgb(40, 78, 38)', 'rgb(148, 198, 98)')
  blob(36, 106, 26, 25, 'rgb(34, 68, 34)', 'rgb(118, 170, 78)')
  blob(92, 102, 25, 26, 'rgb(34, 68, 34)', 'rgb(124, 176, 82)')
  blob(65, 68, 30, 27, 'rgb(44, 84, 40)', 'rgb(160, 208, 106)')
  // Right half: conifer (layered boughs with shaded undersides).
  const ctrunk = ctx.createLinearGradient(184, 0, 198, 0)
  ctrunk.addColorStop(0, 'rgb(78, 56, 38)')
  ctrunk.addColorStop(0.5, 'rgb(108, 78, 52)')
  ctrunk.addColorStop(1, 'rgb(64, 46, 32)')
  ctx.fillStyle = ctrunk
  ctx.fillRect(187, 196, 10, 58)
  for (let k = 0; k < 5; k++) {
    const y0 = 22 + k * 38
    const w = 34 + k * 16
    const g = ctx.createLinearGradient(194 - w, y0, 194 + w, y0 + 64)
    g.addColorStop(0, 'rgb(52, 104, 62)')
    g.addColorStop(0.45, 'rgb(70, 132, 78)')
    g.addColorStop(1, 'rgb(28, 62, 42)')
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.moveTo(194, y0)
    ctx.lineTo(194 + w, y0 + 62)
    ctx.quadraticCurveTo(194, y0 + 46, 194 - w, y0 + 62)
    ctx.closePath()
    ctx.fill()
  }
  treeAtlasCanvas = c
  return c
}
function treeCrossGeometry(u0: number, u1: number): Geometry {
  const w = 0.36
  const pos: number[] = []
  const st: number[] = []
  const idx: number[] = []
  const addQuad = (axis: 0 | 1) => {
    const base = pos.length / 3
    // bottom edge (z=0) then top edge (z=1); texture v is 1 at the image top
    for (const [a, z] of [[-w, 0], [w, 0], [w, 1], [-w, 1]]) {
      pos.push(axis === 0 ? a : 0, axis === 0 ? 0 : a, z)
    }
    // ImageMaterial/Cesium texture v runs bottom->top: bottom edge v=0, top v=1
    st.push(u0, 0, u1, 0, u1, 1, u0, 1)
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  addQuad(0)
  addQuad(1)
  const positions = new Float64Array(pos)
  return new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions,
      }),
      st: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array(st),
      }),
    } as unknown as Geometry['attributes'],
    indices: new Uint16Array(idx),
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: BoundingSphere.fromVertices(positions),
  })
}

let treeImpostorBroad: { geometry: Geometry; appearance: MaterialAppearance } | null = null
let treeImpostorConifer: { geometry: Geometry; appearance: MaterialAppearance } | null = null
function getTreeImpostors() {
  if (!treeImpostorBroad || !treeImpostorConifer) {
    const image = treeAtlas().toDataURL()
    const make = (u0: number, u1: number) => ({
      geometry: treeCrossGeometry(u0, u1),
      appearance: new MaterialAppearance({
        material: Material.fromType('Image', { image }),
        materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
        flat: true,
        translucent: true,
      }),
    })
    treeImpostorBroad = make(0, 0.5)
    treeImpostorConifer = make(0.5, 1)
  }
  return { broad: treeImpostorBroad, conifer: treeImpostorConifer }
}

export interface CesiumExploreProps {
  world: string
  planet: string
  branch: string | null
  radiusKm: number
  tier: string
  lat: number
  lon: number
  heightKm: number
  meta: MapMetadata | undefined
  pressureAtm: number | undefined
  walk: boolean
  debug: boolean
  /** Pure overlay mode for capture frames (no time bar / HUD). */
  cleanMode?: boolean
  /** Top-bar time button state: the time panel is hidden until opened. */
  timeOpen?: boolean
  /** Astronomy catalog: enables the real sky and time axis when present. */
  skyCatalog?: SkyCatalog | null
  /** Current explorer observer sub-point (falls back to the entry lat/lon). */
  observerLat?: number
  observerLon?: number
  /** Explicit camera command (repository tile jump), sequenced so URL echoes
   *  from the live camera never re-trigger it. */
  jump: { lat: number; lon: number; heightKm: number; seq: number } | null
  /** Sequenced land command (top-bar button) from fly/orbit back to ground. */
  landSeq?: number
  /** Sequenced first-person toggle (top-bar button, same as V). */
  firstPersonSeq?: number
  onCameraChange?: (lat: number, lon: number, heightKm: number, aglM: number, headingDeg: number, pitchDeg: number) => void
  onZoomOutPastMin?: () => void
  onRegimeChange?: (regime: ExploreRegime) => void
}

export default function CesiumExplore(props: CesiumExploreProps) {
  const { world, planet, branch, radiusKm, tier, meta, walk, debug, jump } = props
  const { t } = useTranslation('map')
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<Viewer | null>(null)
  const clientRef = useRef<ExploreTileClient | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [firstLoadDone, setFirstLoadDone] = useState(false)
  const [failure, setFailure] = useState('')
  const [hud, setHud] = useState<ExploreHudData | null>(null)
  const [grid, setGrid] = useState(debug)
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
  })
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
          starIds: skyCatalog?.stars?.map(star => star.id) ?? [],
          starTemperatureK: skyCatalog?.stars?.[0]?.temperature_k ?? null,
        }
      : null
    skyPayloadRef.current = payload
    skyRendererRef.current?.setSky(payload)
  }, [skyEnabled, skyResult, skyBackground.data, skyCatalog])

  // Entry camera and latest callbacks live in refs: the viewer is built once per
  // world/planet, and URL camera updates must never rebuild it.
  const entryRef = useRef(props)
  entryRef.current = props

  const mesh = useQuery({
    queryKey: ['exploreMesh', world, planet, branch],
    queryFn: () => api.getCvtMesh(world, planet, branch),
    enabled: !!meta, retry: false, staleTime: Infinity,
  })
  const cellIdMap = useCellIdMap({ cvtMesh: mesh.data ?? null, width: CELL_MAP_WIDTH, height: CELL_MAP_HEIGHT })
  const exchange = useQuery({
    queryKey: ['exploreExchange', world, planet, branch],
    queryFn: () => api.getElevationBlob(world, planet, branch),
    enabled: !!meta, retry: false, staleTime: Infinity,
  })
  const truth = useQuery({
    queryKey: ['surfaceTruth', world, planet, branch],
    queryFn: () => api.getTruthPngBlob(world, planet, branch),
    enabled: !!meta, retry: false, staleTime: Infinity,
  })

  useEffect(() => {
    const container = containerRef.current
    const entry = entryRef.current
    if (!container || !meta || !exchange.data || !mesh.data || !cellIdMap) return
    let cancelled = false
    let viewer: Viewer | null = null
    const cleanupExtras: Array<() => void> = []
    const counters: ProviderCounters = { terrainErrors: 0, imageryErrors: 0 }
    const cells = mesh.data.cells
    const hasLandClass = cells.some(cell => cell.water_class === 'land')
    const branchQuery = branch ? `?branch=${encodeURIComponent(branch)}` : ''
    const clientKey = [world, planet, branch ?? '', tier, radiusKm, meta.sea_level_m ?? 0].join('|')
    const client = sharedExploreClient(clientKey, () => new ExploreTileClient({
      exchangeBlob: exchange.data,
      elevMinM: meta.elevation_min_m ?? -1,
      elevMaxM: meta.elevation_max_m ?? 1,
      // The truth PNG carries its own uint16 offset/scale; decoding it with the
      // map elevation range shifts shallow sea above zero (land where the region
      // map shows sea) and exaggerates relief.
      truthMinM: truthPalette(meta)?.min ?? meta.elevation_min_m ?? -1,
      truthMaxM: truthPalette(meta)?.max ?? meta.elevation_max_m ?? 1,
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
      },
      tables,
      repoUrl: isStaticMode() ? null
        : `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/window${branchQuery}`,
      statusUrl: isStaticMode() ? null
        : `${API_BASE}/worlds/${encodeURIComponent(world)}/maps/${encodeURIComponent(planet)}/refinement-repo/status${branchQuery ? `${branchQuery}&` : '?'}tier=${tier}`,
      tier,
    }))
    client.onError = (message) => { if (!cancelled) { setFailure(message); setStatus('error') } }
    const started = performance.now()
    void client.ready.then(async () => {
      if (cancelled) return
      const ellipsoid = makeEllipsoid(radiusKm)
      const scheme = makeTilingScheme(ellipsoid)
      // Cheap coarse-only ground probe so the low-altitude shader warm-up can
      // sit safely above terrain (fixed 2 km altitude is underground on high
      // mountain worlds); no refinement windows are fetched for this probe.
      let warmupGroundM = 0
      try {
        const spanDeg = 0.6 / 111
        const level = Math.min(18, Math.max(0, Math.round(Math.log2(360 / (2 * spanDeg)))))
        const tilesX = 2 * 2 ** level
        const tilesY = 2 ** level
        const px = Math.min(tilesX - 1, Math.floor(((entry.lon + 180) / 360) * tilesX))
        const py = Math.min(tilesY - 1, Math.floor(((90 - entry.lat) / 180) * tilesY))
        const rect = scheme.tileXYToRectangle(px, py, level)
        const probe = await client.heights({
          x: px, y: py, level, west: rect.west, south: rect.south, east: rect.east, north: rect.north,
          width: 3, height: 3, noRefine: true,
        })
        for (const value of probe) {
          if (Number.isFinite(value) && value > warmupGroundM) warmupGroundM = value
        }
      } catch { /* fall back to the 2 km default */ }
      if (cancelled) return
      const globe = new Globe(ellipsoid)
      globe.maximumScreenSpaceError = 2
      globe.tileCacheSize = 400
      // Unloaded imagery tiles show the deep-ocean tone, not Cesium's default blue.
      globe.baseColor = Color.fromCssColorString('#091836')
      viewer = new Viewer(container, {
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
      viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, grid))
      appliedGridRef.current = grid
      rebuildImageryRef.current = (nextGrid: boolean) => {
        if (!viewer) return
        viewer.imageryLayers.removeAll()
        viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, nextGrid))
        appliedGridRef.current = nextGrid
      }
      const scene = viewer.scene
      scene.globe.enableLighting = false
      scene.globe.showGroundAtmosphere = true
      scene.globe.depthTestAgainstTerrain = true
      // Cesium enables logarithmic depth by default; the atmosphere is the
      // engine's own scattering, shown only when the planet has one.
      if (scene.skyAtmosphere) scene.skyAtmosphere.show = scatteringMix(entry.pressureAtm) > 0.02
      if (scene.sun) scene.sun.show = false
      if (scene.moon) scene.moon.show = false
      // Keep fog culling but skip fog shader rendering: the globe shader then
      // never switches between FOG/no-FOG variants as altitude drops, so landings
      // do not stall while compiling a second multi-megabyte shader.
      scene.fog.enabled = true
      scene.fog.renderable = false
      scene.screenSpaceCameraController.minimumZoomDistance = 20
      scene.screenSpaceCameraController.maximumZoomDistance = radiusKm * 1000 * 5
      const skyRenderer = new ExploreSkyRenderer(viewer, ellipsoid)
      skyRendererRef.current = skyRenderer
      cleanupExtras.push(() => {
        skyRenderer.dispose()
        if (skyRendererRef.current === skyRenderer) skyRendererRef.current = null
      })
      if (skyPayloadRef.current) skyRenderer.setSky(skyPayloadRef.current)
      const entryHeightM = Math.max(20, entry.heightKm * 1000)
      const entryDestination = Cartesian3.fromDegrees(entry.lon, entry.lat, entryHeightM, ellipsoid)
      const entryOrientation = {
        heading: 0,
        pitch: CesiumMath.toRadians(entryHeightM >= 2_000_000 ? -90 : -60),
        roll: 0,
      }
      viewer.camera.setView({ destination: entryDestination, orientation: entryOrientation })
      // Some shader variants (e.g. the quantized-height, textured globe program)
      // only compile once a fine terrain tile renders; precompile them at low
      // altitude behind the loading chip so the first landing does not hitch.
      const warmupAltM = Math.max(2000, warmupGroundM + 800)
      if (entryHeightM > 5000) {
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
      // Cesium caches composed tiles; when the truth decode or a new refinement
      // window lands, the cached tiles are stale, so both providers are replaced
      // (public API) and the globe recomposes with cross-fade. Replacing providers
      // recomposes EVERY cached tile, so a reload per fetch read as repeated
      // whole-globe refreshes while zooming: coalesce to one reload, after the
      // camera settles and at most one per 2.5 s.
      const doReload = () => {
        if (cancelled || !viewer) return
        viewer.terrainProvider = makeTerrainProvider(client, ellipsoid, scheme, counters)
        viewer.imageryLayers.removeAll()
        viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, appliedGridRef.current ?? grid))
        lastReloadAtRef.current = performance.now()
      }
      const scheduleReload = () => {
        if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current)
        const arm = (delay: number) => {
          reloadTimerRef.current = setTimeout(() => {
            const now = performance.now()
            if (now - lastMoveAtRef.current < 600) { arm(600); return }
            if (now - lastReloadAtRef.current < 2500) { arm(2500 - (now - lastReloadAtRef.current)); return }
            doReload()
          }, delay)
        }
        arm(900)
      }
      client.onReload = () => {
        walkTiles.clear()
        scheduleReload()
      }
      rebuildImageryRef.current = (nextGrid: boolean) => {
        if (!viewer) return
        viewer.imageryLayers.removeAll()
        viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, nextGrid))
        appliedGridRef.current = nextGrid
      }
      // Build the tree impostor atlas / appearance before any landing asks for
      // it (canvas + toDataURL is a noticeable hitch if done mid-descent).
      const treeImpostorAppearance = getTreeImpostors()
      // Compile the tree materials (PerInstanceColor + textured impostors) during
      // the low-altitude loading warm-up; otherwise the first tree scatter after
      // landing links those programs mid-flight.
      const warmTreePrims: Primitive[] = []
      const clearWarmTreePrims = () => {
        for (const prim of warmTreePrims) scene.primitives.remove(prim)
        warmTreePrims.length = 0
      }
      cleanupExtras.push(clearWarmTreePrims)
      if (entryHeightM > 5000) {
        const aheadLat = entry.lat + 120 / 111320
        const warmPos = Cartesian3.fromDegrees(entry.lon, aheadLat, Math.max(0, warmupGroundM + 2), ellipsoid)
        const frame = Transforms.eastNorthUpToFixedFrame(warmPos, ellipsoid)
        const warmScale = Matrix4.multiplyByScale(frame, new Cartesian3(12, 12, 12), new Matrix4())
        const colorAttr = { color: ColorGeometryInstanceAttribute.fromColor(Color.WHITE) }
        const warmTrunk = new CylinderGeometry({
          length: 1, topRadius: 0.022, bottomRadius: 0.042, slices: 6, vertexFormat: VertexFormat.POSITION_AND_NORMAL,
        })
        const warmCone = new CylinderGeometry({
          length: 1, topRadius: 0.002, bottomRadius: 0.24, slices: 8, vertexFormat: VertexFormat.POSITION_AND_NORMAL,
        })
        const warmColorAppearance = new PerInstanceColorAppearance({ flat: false, translucent: false })
        warmTreePrims.push(scene.primitives.add(new Primitive({
          geometryInstances: [
            new GeometryInstance({ geometry: warmTrunk, modelMatrix: warmScale, attributes: colorAttr }),
            new GeometryInstance({ geometry: warmCone, modelMatrix: warmScale, attributes: colorAttr }),
          ],
          appearance: warmColorAppearance, asynchronous: false, allowPicking: false,
        })))
        warmTreePrims.push(scene.primitives.add(new Primitive({
          geometryInstances: [new GeometryInstance({ geometry: treeImpostorAppearance.broad.geometry, modelMatrix: warmScale })],
          appearance: treeImpostorAppearance.broad.appearance, asynchronous: false, allowPicking: false,
        })))
        warmTreePrims.push(scene.primitives.add(new Primitive({
          geometryInstances: [new GeometryInstance({ geometry: treeImpostorAppearance.conifer.geometry, modelMatrix: warmScale })],
          appearance: treeImpostorAppearance.conifer.appearance, asynchronous: false, allowPicking: false,
        })))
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
      // terrain smoothly instead of holding a stale height or clipping.
      const walkN = 33
      const walkTiles = new Map<string, Float32Array>()
      const walkPending = new Map<string, Promise<Float32Array>>()
      interface WalkTileSpec {
        x: number; y: number; level: number
        west: number; south: number; east: number; north: number
        key: string
      }
      const walkLevel = Math.min(18, Math.max(0, Math.round(Math.log2(360 / (2 * (0.6 / 111))))))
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
        }
      })
      cameraController.setForceGround(entry.walk)
      cameraControllerRef.current = cameraController
      viewerRef.current = viewer
      clientRef.current = client
      setStatus('ready')

      // Vegetation scatter (P2 natural terrain): deterministic trees from the
      // worker rendered as batched Cesium geometry instances near the camera.
      // A double-buffered rebuild keeps the previous forest visible while the
      // next one is built in chunks; scatter cells are world-anchored so common
      // trees keep their exact positions across refresh requests.
      let treeActive: Primitive[] = []
      let treePending: Primitive[] = []
      let treeBuild: { data: Float32Array; next: number; total: number; camPos: Cartesian3; target: Primitive[] } | null = null
      let treeRequestSeq = 0
      let treeRequesting = false
      let lastTreeAt = 0
      let treeBuiltCenter: { lat: number; lon: number } | null = null
      let treeBuiltRadiusKm = 0
      const removePrimitives = (list: Primitive[]) => {
        for (const p of list) scene.primitives.remove(p)
        list.length = 0
      }
      const clearPendingTrees = () => {
        treeBuild = null
        removePrimitives(treePending)
      }
      const clearTrees = () => {
        clearPendingTrees()
        removePrimitives(treeActive)
        treeBuiltCenter = null
        treeBuiltRadiusKm = 0
        treeRequesting = false
        treeRequestSeq++
      }
      cleanupExtras.push(clearTrees)
      let treeGeoms: { trunk: CylinderGeometry; cone: CylinderGeometry; crown: EllipsoidGeometry } | null = null
      let treeColorAppearance: PerInstanceColorAppearance | null = null
      const TREE_CHUNK = 24
      const treeHash = (lon: number, lat: number, salt: number): number => {
        const v = Math.sin(lon * 127.1 + lat * 311.7 + salt * 74.7) * 43758.5453
        return v - Math.floor(v)
      }
      const rebuildTrees = (trees: Float32Array, center: { lat: number; lon: number }, radiusKm: number) => {
        clearPendingTrees()
        treeBuiltCenter = center
        treeBuiltRadiusKm = radiusKm
        const n = Math.floor(trees.length / 6)
        if (n <= 0) {
          removePrimitives(treeActive)
          return
        }
        treeBuild = { data: trees, next: 0, total: n, camPos: viewer!.camera.positionWC.clone(), target: treePending }
      }
      /** Builds the next chunk of tree primitives; spread across frames so a
       *  fresh scatter (700 trees) does not block one long frame on landing. */
      const stepTreeBuild = () => {
        const job = treeBuild
        if (!job) return
        if (!treeGeoms) {
          treeGeoms = {
            trunk: new CylinderGeometry({
              length: 1, topRadius: 0.022, bottomRadius: 0.042, slices: 6, vertexFormat: VertexFormat.POSITION_AND_NORMAL,
            }),
            cone: new CylinderGeometry({
              length: 1, topRadius: 0.002, bottomRadius: 0.24, slices: 8, vertexFormat: VertexFormat.POSITION_AND_NORMAL,
            }),
            crown: new EllipsoidGeometry({
              radii: new Cartesian3(0.24, 0.24, 0.22), stackPartitions: 8, slicePartitions: 10,
              vertexFormat: VertexFormat.POSITION_AND_NORMAL,
            }),
          }
        }
        if (!treeColorAppearance) treeColorAppearance = new PerInstanceColorAppearance({ flat: false, translucent: false })
        const { trunk: trunkGeom, cone: coneGeom, crown: crownGeom } = treeGeoms
        const ell = scene.globe.ellipsoid
        const trunk: GeometryInstance[] = []
        const conifer: GeometryInstance[] = []
        const broadleaf: GeometryInstance[] = []
        const farBroad: GeometryInstance[] = []
        const farConifer: GeometryInstance[] = []
        const impostors = getTreeImpostors()
        const nearM = 320
        const camPos = job.camPos
        const end = Math.min(job.total, job.next + TREE_CHUNK)
        const localMatrix = (
          frame: Matrix4, angle: number, tx: number, ty: number, tz: number, sx: number, sy: number, sz: number,
        ) => {
          const rot = Matrix3.fromQuaternion(
            Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, angle, new Quaternion()),
            new Matrix3(),
          )
          const local = Matrix4.fromRotationTranslation(rot, new Cartesian3(tx, ty, tz), new Matrix4())
          Matrix4.multiplyByScale(local, new Cartesian3(sx, sy, sz), local)
          return Matrix4.multiply(frame, local, new Matrix4())
        }
        for (let i = job.next; i < end; i++) {
          const b = i * 6
          const lon = job.data[b], lat = job.data[b + 1], h = job.data[b + 2], size = job.data[b + 3]
          const kind = job.data[b + 4], tint = job.data[b + 5]
          const origin = Cartesian3.fromDegrees(lon, lat, h, ell)
          const frame = Transforms.eastNorthUpToFixedFrame(origin, ell)
          const s1 = treeHash(lon, lat, 1)
          const s2 = treeHash(lon, lat, 2)
          const s3 = treeHash(lon, lat, 3)
          const aspect = 0.78 + s1 * 0.48
          const angle = s2 * Math.PI * 2
          if (Cartesian3.distance(origin, camPos) > nearM) {
            // Far LOD: crossed textured quad (view-independent impostor).
            const hScale = size * (0.88 + s3 * 0.24)
            const model = localMatrix(frame, angle, 0, 0, 0, hScale * aspect, hScale * aspect, hScale)
            if (kind > 0.5) {
              farConifer.push(new GeometryInstance({ geometry: impostors.conifer.geometry, modelMatrix: model }))
            } else {
              farBroad.push(new GeometryInstance({ geometry: impostors.broad.geometry, modelMatrix: model }))
            }
            continue
          }
          const trunkH = size * 0.26
          const trunkColor = Color.fromBytes(
            Math.round(78 + s3 * 20), Math.round(58 + s3 * 14), Math.round(40 + s3 * 10), 255,
          )
          trunk.push(new GeometryInstance({
            geometry: trunkGeom,
            modelMatrix: localMatrix(frame, angle, 0, 0, trunkH / 2, size * 0.9 * aspect, size * 0.9 * aspect, trunkH),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(trunkColor) },
          }))
          if (kind > 0.5) {
            // Conifer: three overlapping bough tiers, darker and narrower upward.
            const crownH = size - trunkH
            const tiers = [
              { base: 0.0, ht: 0.54, w: 1.0, tone: 0 },
              { base: 0.28, ht: 0.44, w: 0.78, tone: 1 },
              { base: 0.52, ht: 0.48, w: 0.56, tone: 2 },
            ]
            for (const tier of tiers) {
              const tierH = crownH * tier.ht
              const tierW = size * tier.w * aspect
              const zc = trunkH + crownH * tier.base + tierH * 0.5
              const leaf = Color.fromBytes(
                Math.round(36 + tint * 10 + tier.tone * 4),
                Math.round(84 + tint * 20 + tier.tone * 7),
                Math.round(52 + tint * 10 + tier.tone * 3),
                255,
              )
              conifer.push(new GeometryInstance({
                geometry: coneGeom,
                modelMatrix: localMatrix(frame, angle, 0, 0, zc, tierW, tierW, tierH),
                attributes: { color: ColorGeometryInstanceAttribute.fromColor(leaf) },
              }))
            }
          } else {
            // Broadleaf: three overlapping crown lobes of varied widths.
            const leafBase = [
              Math.round(70 + tint * 20 + s3 * 12),
              Math.round(116 + tint * 26 + s3 * 14),
              Math.round(50 + tint * 12 + s3 * 8),
            ]
            const lobe = (tx: number, ty: number, tz: number, w: number, h: number, shade: number) => {
              const leaf = Color.fromBytes(
                Math.max(0, Math.min(255, leafBase[0] + shade)),
                Math.max(0, Math.min(255, leafBase[1] + shade)),
                Math.max(0, Math.min(255, leafBase[2] + Math.round(shade * 0.5))),
                255,
              )
              broadleaf.push(new GeometryInstance({
                geometry: crownGeom,
                modelMatrix: localMatrix(frame, angle, tx, ty, tz, w * aspect, w * aspect * (0.88 + s3 * 0.22), h),
                attributes: { color: ColorGeometryInstanceAttribute.fromColor(leaf) },
              }))
            }
            lobe(0, 0, trunkH + size * 0.38, size * 1.05, size * 1.25, 6)
            lobe(size * 0.23, size * 0.1, trunkH + size * 0.28, size * 0.76, size * 0.82, -10)
            lobe(-size * 0.2, -size * 0.14, trunkH + size * 0.46, size * 0.68, size * 0.74, 8)
          }
        }
        const appearance = treeColorAppearance
        const add = (instances: GeometryInstance[]) => {
          if (!instances.length) return
          const prim = new Primitive({ geometryInstances: instances, appearance, asynchronous: false, allowPicking: false })
          scene.primitives.add(prim)
          job.target.push(prim)
        }
        add(trunk); add(conifer); add(broadleaf)
        const addFar = (instances: GeometryInstance[], farAppearance: MaterialAppearance) => {
          if (!instances.length) return
          const prim = new Primitive({ geometryInstances: instances, appearance: farAppearance, asynchronous: false, allowPicking: false })
          scene.primitives.add(prim)
          job.target.push(prim)
        }
        addFar(farBroad, impostors.broad.appearance)
        addFar(farConifer, impostors.conifer.appearance)
        job.next = end
        if (job.next >= job.total) {
          const finished = job.target
          removePrimitives(treeActive)
          treeActive = finished
          if (treePending === finished) treePending = []
          treeBuild = null
        }
      }

      const detector = createOvershootDetector()
      const canvas = viewer.canvas
      const onWheel = (event: WheelEvent) => {
        const cb = entryRef.current
        if (cb.walk || !cb.onZoomOutPastMin) return
        const cap = scene.screenSpaceCameraController.maximumZoomDistance ?? Infinity
        if (event.deltaY > 0 && viewer!.camera.positionCartographic.height >= cap - 1) {
          if (detector.push(event.deltaY).triggered) cb.onZoomOutPastMin()
        } else detector.reset()
      }
      canvas.addEventListener('wheel', onWheel, { passive: true })

      let lastRegime: ExploreRegime = 'space'
      // Loading warm-up: render fine tiles at low altitude first to compile the
      // quantized globe shader variant, then restore the entry view and reveal.
      let shaderWarmup: 'low' | 'hide' | 'restore' | 'await' | 'done' = 'low'
      let warmupFrames = 0
      let lastEmit = 0
      let lastFrame = performance.now()
      let prevLat = entry.lat
      let prevLon = entry.lon
      let prevAlt = entry.heightKm
      let fps = 60
      let firstTileMs = 0
      const onFrame = () => {
        const now = performance.now()
        const delta = now - lastFrame
        lastFrame = now
        fps = fps * 0.9 + (1000 / Math.max(delta, 1)) * 0.1
        if (!firstTileMs && client.stats.imageryTiles > 0) firstTileMs = now - started
        if (shaderWarmup !== 'done') {
          if (shaderWarmup === 'low') {
            if (scene.globe.tilesLoaded) {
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
          } else if (shaderWarmup === 'hide') {
            if (--warmupFrames <= 0) {
              const layer = viewer!.imageryLayers.get(0)
              if (layer) layer.show = true
              clearWarmTreePrims()
              viewer!.canvas.style.opacity = ''
              viewer!.camera.setView({ destination: entryDestination, orientation: entryOrientation })
              shaderWarmup = 'restore'
              warmupFrames = 0
              lastFrame = performance.now()
            }
          } else if (shaderWarmup === 'restore') {
            warmupFrames++
            if (warmupFrames >= 2 && scene.globe.tilesLoaded) {
              shaderWarmup = 'done'
              setFirstLoadDone(true)
            }
          }
          return
        }
        cameraController.update(Math.min(0.1, delta / 1000))
        skyRendererRef.current?.updateFrame(skyTimeRef.current.liveAtRef.current)
        stepTreeBuild()
        // Refresh the near-camera tree scatter only when the camera leaves the
        // hysteresis window or zooms across a radius band; world-cell scatter
        // keeps common trees identical while the double buffer avoids gaps.
        if (now - lastTreeAt > 400) {
          lastTreeAt = now
          const carto0 = viewer!.camera.positionCartographic
          const agl = cameraController.aglM
          const clat = CesiumMath.toDegrees(carto0.latitude)
          const clon = CesiumMath.toDegrees(carto0.longitude)
          if (agl < 2500) {
            const desiredRadiusKm = Math.max(0.25, Math.min(2.4, agl * 0.0035 + 0.25))
            let need = !treeBuiltCenter
            if (treeBuiltCenter) {
              const dLat = (clat - treeBuiltCenter.lat) * 110.57
              const dLon = (clon - treeBuiltCenter.lon) * 111.32 * Math.max(0.05, Math.cos(clat * Math.PI / 180))
              const movedKm = Math.hypot(dLat, dLon)
              need = movedKm > Math.max(0.12, treeBuiltRadiusKm * 0.45)
                || desiredRadiusKm > treeBuiltRadiusKm * 1.35
                || desiredRadiusKm < treeBuiltRadiusKm * 0.72
            }
            if (need && !treeRequesting) {
              treeRequesting = true
              const seq = ++treeRequestSeq
              const center = { lat: clat, lon: clon }
              void client.vegetation({ lat: clat, lon: clon, radiusKm: desiredRadiusKm, count: 700 }).then(trees => {
                if (cancelled || seq !== treeRequestSeq) return
                rebuildTrees(trees, center, desiredRadiusKm)
              }).catch(() => { /* decorative; ignore */ }).finally(() => {
                if (seq === treeRequestSeq) treeRequesting = false
              })
            }
          } else if (treeActive.length || treePending.length || treeBuild) {
            clearTrees()
          }
        }
        if (cameraController.regime !== lastRegime) {
          lastRegime = cameraController.regime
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
        removeFrame()
      })
    }).catch((error: unknown) => {
      if (!cancelled) { setFailure(String(error)); setStatus('error') }
    })
    return () => {
      cancelled = true
      if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current)
      for (const extra of cleanupExtras) extra()
      cameraControllerRef.current?.dispose()
      cameraControllerRef.current = null
      viewer?.destroy()
      viewerRef.current = null
      clientRef.current = null
      // The shared worker stays alive across route mounts (see sharedExploreClient).
    }
  }, [meta, exchange.data, mesh.data, cellIdMap, tables, world, planet, branch, radiusKm, tier])

  // Repository tile jumps move the camera through the regime controller, which
  // re-anchors pivot/orientation for whichever regime owns the view afterwards.
  useEffect(() => {
    const controller = cameraControllerRef.current
    if (!controller || !jump || jump.seq === appliedJumpRef.current || status !== 'ready') return
    appliedJumpRef.current = jump.seq
    clientRef.current?.prefetch(jump.lat, jump.lon, heightToSpanKm(jump.heightKm))
    controller.jumpTo(jump.lat, jump.lon, jump.heightKm)
  }, [jump, status])

  const appliedLandRef = useRef(0)
  useEffect(() => {
    const seq = props.landSeq ?? 0
    if (!seq || seq === appliedLandRef.current || status !== 'ready') return
    appliedLandRef.current = seq
    const controller = cameraControllerRef.current
    const viewer = viewerRef.current
    if (!controller || !viewer) return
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
  }, [props.landSeq, status])

  const appliedFirstPersonRef = useRef(0)
  useEffect(() => {
    const seq = props.firstPersonSeq ?? 0
    if (!seq || seq === appliedFirstPersonRef.current || status !== 'ready') return
    appliedFirstPersonRef.current = seq
    cameraControllerRef.current?.toggleFirstPerson()
  }, [props.firstPersonSeq, status])

  useEffect(() => {
    cameraControllerRef.current?.setForceGround(walk)
  }, [walk, status])

  // Palette edits rebuild the worker colour field and recompose the imagery layer.
  useEffect(() => {
    if (status !== 'ready' || !clientRef.current) return
    clientRef.current.setTables(tables)
    rebuildImageryRef.current?.(appliedGridRef.current ?? grid)
  }, [tables, status, grid])

  // Debug mode defaults the tile grid on; toggling recomposes the imagery layer.
  useEffect(() => { setGrid(debug) }, [debug])
  useEffect(() => {
    if (status !== 'ready' || appliedGridRef.current === grid) return
    rebuildImageryRef.current?.(grid)
  }, [grid, status])

  // Full-resolution truth arrives after the first paint; the worker swaps its
  // height source and keeps serving tiles without a rebuild.
  useEffect(() => {
    if (truth.data && clientRef.current && status === 'ready' && !clientRef.current.stats.truthReady) {
      clientRef.current.sendTruth(truth.data)
    }
  }, [truth.data, status])

  return (
    <div className="relative h-full w-full">
      <div ref={containerRef} className="h-full w-full" />
      {(status !== 'ready' || !firstLoadDone) && (
        <p role="status" className="pointer-events-none absolute left-3 top-3 z-[460] w-fit rounded border border-space-border bg-space-panel/90 px-2 py-1 text-xs text-gray-300">
          {status === 'error' ? `${t('explore.loadFailed')}: ${failure}` : t('explore.loading')}
        </p>
      )}
      {debug && hud && <ExploreDebugHud data={hud} grid={grid} onToggleGrid={() => setGrid(!grid)} />}
      {!props.cleanMode && props.timeOpen && skyEnabled && skyResult && (
        <div className="pointer-events-auto absolute right-3 top-2 z-[465] w-[min(780px,calc(100%-1.5rem))] rounded-lg border border-space-border bg-space-panel/90 px-3 py-1.5 shadow-lg backdrop-blur">
          <SkyTimeControl
            time={skyTime}
            solarDayDays={skyResult.solar_day_days}
            referenceEpoch={skyCatalog?.reference_epoch}
          />
        </div>
      )}
      {!props.cleanMode && skyEnabled && !skyResult && skyError && (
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