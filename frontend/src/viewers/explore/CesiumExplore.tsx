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
  GeometryInstance, Globe, Material, MaterialAppearance, Math as CesiumMath, Matrix4,
  PerInstanceColorAppearance, Primitive, PrimitiveType, SkyAtmosphere, SkyBox, Transforms,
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
  // Left half: broadleaf (trunk + ellipsoid crown). Right half: conifer tiers.
  ctx.fillStyle = 'rgb(118, 88, 58)'
  ctx.fillRect(58, 155, 14, 101)
  ctx.fillStyle = 'rgb(92, 156, 68)'
  ctx.beginPath(); ctx.ellipse(64, 108, 54, 58, 0, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = 'rgb(76, 136, 58)'
  ctx.beginPath(); ctx.ellipse(48, 92, 26, 26, 0, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = 'rgb(112, 80, 52)'
  ctx.fillRect(188, 210, 12, 46)
  ctx.fillStyle = 'rgb(42, 98, 56)'
  for (let k = 0; k < 4; k++) {
    const w = 58 - k * 12
    const y0 = 30 + k * 46
    ctx.beginPath()
    ctx.moveTo(194, y0)
    ctx.lineTo(194 + w, y0 + 70)
    ctx.lineTo(194 - w, y0 + 70)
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
    void client.ready.then(() => {
      if (cancelled) return
      const ellipsoid = makeEllipsoid(radiusKm)
      const scheme = makeTilingScheme(ellipsoid)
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
      if (entryHeightM > 5000) {
        // Hide the canvas during the low-altitude shader warm-up so the user
        // does not see a momentary ground flash before the entry view returns.
        viewer.canvas.style.opacity = '0'
        viewer.camera.setView({
          destination: Cartesian3.fromDegrees(entry.lon, entry.lat, 2000, ellipsoid),
          orientation: { heading: 0, pitch: CesiumMath.toRadians(-60), roll: 0 },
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
      client.onReload = scheduleReload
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
        const aheadLat = entry.lat + 200 / 111320
        const warmPos = Cartesian3.fromDegrees(entry.lon, aheadLat, Math.max(0, 1500), ellipsoid)
        const frame = Transforms.eastNorthUpToFixedFrame(warmPos, ellipsoid)
        const warmScale = Matrix4.multiplyByScale(frame, new Cartesian3(12, 12, 12), new Matrix4())
        const colorAttr = { color: ColorGeometryInstanceAttribute.fromColor(Color.WHITE) }
        const warmTrunk = new CylinderGeometry({ length: 1, topRadius: 0.02, bottomRadius: 0.032, vertexFormat: VertexFormat.POSITION_ONLY })
        const warmCone = new CylinderGeometry({ length: 1, topRadius: 0.004, bottomRadius: 0.24, vertexFormat: VertexFormat.POSITION_ONLY })
        const warmColorAppearance = new PerInstanceColorAppearance({ flat: true, translucent: false })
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
      // Ground-eye placement needs the refined surface height at a point; the
      // globe's own pick/getHeight only see resident tiles and read nothing once
      // the eye dips underground, so sample the worker's height field instead.
      cameraController.setTerrainSampler(async (lon, lat) => {
        const spanDeg = 0.6 / 111
        const level = Math.min(18, Math.max(0, Math.round(Math.log2(360 / (2 * spanDeg)))))
        const tilesX = 2 * 2 ** level
        const tilesY = 2 ** level
        const x = Math.min(tilesX - 1, Math.floor(((lon + 180) / 360) * tilesX))
        const y = Math.min(tilesY - 1, Math.floor(((90 - lat) / 180) * tilesY))
        const rect = scheme.tileXYToRectangle(x, y, level)
        const n = 33
        const field = await client.heights({
          x, y, level, west: rect.west, south: rect.south, east: rect.east, north: rect.north, width: n, height: n,
        })
        // Bilinear at the exact point (row 0 = north); a tile max would float the
        // eye above saddles, a tile centre would miss the point on slopes.
        const fx = CesiumMath.clamp(((lon - CesiumMath.toDegrees(rect.west)) / CesiumMath.toDegrees(rect.east - rect.west)) * (n - 1), 0, n - 1)
        const fy = CesiumMath.clamp(((CesiumMath.toDegrees(rect.north) - lat) / CesiumMath.toDegrees(rect.north - rect.south)) * (n - 1), 0, n - 1)
        const x0 = Math.floor(fx), y0 = Math.floor(fy)
        const x1 = Math.min(n - 1, x0 + 1), y1 = Math.min(n - 1, y0 + 1)
        const tx = fx - x0, ty = fy - y0
        const h00 = field[y0 * n + x0], h10 = field[y0 * n + x1], h01 = field[y1 * n + x0], h11 = field[y1 * n + x1]
        const value = (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty
        return Number.isFinite(value) ? value : null
      })
      cameraController.setForceGround(entry.walk)
      cameraControllerRef.current = cameraController
      viewerRef.current = viewer
      clientRef.current = client
      setStatus('ready')

      // Vegetation scatter (P2 natural terrain): deterministic trees from the
      // worker rendered as batched Cesium geometry instances near the camera.
      let treePrimitives: Primitive[] = []
      let treeRequestSeq = 0
      let lastTreeAt = 0
      let lastTreeKey = ''
      const clearTrees = () => {
        treeBuild = null
        for (const p of treePrimitives) scene.primitives.remove(p)
        treePrimitives = []
      }
      cleanupExtras.push(clearTrees)
      let treeBuild: { data: Float32Array; next: number; total: number; camPos: Cartesian3 } | null = null
      let treeGeoms: { trunk: CylinderGeometry; cone: CylinderGeometry; crown: EllipsoidGeometry } | null = null
      let treeColorAppearance: PerInstanceColorAppearance | null = null
      const TREE_CHUNK = 24
      const rebuildTrees = (trees: Float32Array) => {
        clearTrees()
        const n = Math.floor(trees.length / 6)
        if (n <= 0) return
        treeBuild = { data: trees, next: 0, total: n, camPos: viewer!.camera.positionWC.clone() }
      }
      /** Builds the next chunk of tree primitives; spread across frames so a
       *  fresh scatter (700 trees) does not block one long frame on landing. */
      const stepTreeBuild = () => {
        const job = treeBuild
        if (!job) return
        if (!treeGeoms) {
          treeGeoms = {
            trunk: new CylinderGeometry({ length: 1, topRadius: 0.02, bottomRadius: 0.032, vertexFormat: VertexFormat.POSITION_ONLY }),
            cone: new CylinderGeometry({ length: 1, topRadius: 0.004, bottomRadius: 0.24, vertexFormat: VertexFormat.POSITION_ONLY }),
            crown: new EllipsoidGeometry({ radii: new Cartesian3(0.24, 0.24, 0.22), vertexFormat: VertexFormat.POSITION_ONLY }),
          }
        }
        if (!treeColorAppearance) treeColorAppearance = new PerInstanceColorAppearance({ flat: true, translucent: false })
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
        const trunkColor = Color.fromBytes(96, 70, 48, 255)
        const end = Math.min(job.total, job.next + TREE_CHUNK)
        for (let i = job.next; i < end; i++) {
          const b = i * 6
          const lon = job.data[b], lat = job.data[b + 1], h = job.data[b + 2], size = job.data[b + 3]
          const kind = job.data[b + 4], tint = job.data[b + 5]
          const origin = Cartesian3.fromDegrees(lon, lat, h, ell)
          const frame = Transforms.eastNorthUpToFixedFrame(origin, ell)
          if (Cartesian3.distance(origin, camPos) > nearM) {
            // Far LOD: crossed textured quad (view-independent impostor).
            const model = Matrix4.multiplyByScale(frame, new Cartesian3(size, size, size), new Matrix4())
            if (kind > 0.5) {
              farConifer.push(new GeometryInstance({ geometry: impostors.conifer.geometry, modelMatrix: model }))
            } else {
              farBroad.push(new GeometryInstance({ geometry: impostors.broad.geometry, modelMatrix: model }))
            }
            continue
          }
          const trunkH = size * 0.38
          const mt = Matrix4.fromTranslation(new Cartesian3(0, 0, trunkH / 2))
          Matrix4.multiplyByScale(mt, new Cartesian3(size, size, trunkH), mt)
          trunk.push(new GeometryInstance({
            geometry: trunkGeom, modelMatrix: Matrix4.multiply(frame, mt, new Matrix4()),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(trunkColor) },
          }))
          const leaf = kind > 0.5
            ? Color.fromBytes(Math.round(48 + tint * 14), Math.round(110 + tint * 22), Math.round(62 + tint * 10), 255)
            : Color.fromBytes(Math.round(92 + tint * 22), Math.round(156 + tint * 30), Math.round(68 + tint * 14), 255)
          if (kind > 0.5) {
            const crownH = size * 0.78
            const mc = Matrix4.fromTranslation(new Cartesian3(0, 0, trunkH + crownH * 0.46))
            Matrix4.multiplyByScale(mc, new Cartesian3(size, size, crownH), mc)
            conifer.push(new GeometryInstance({
              geometry: coneGeom, modelMatrix: Matrix4.multiply(frame, mc, new Matrix4()),
              attributes: { color: ColorGeometryInstanceAttribute.fromColor(leaf) },
            }))
          } else {
            const mc = Matrix4.fromTranslation(new Cartesian3(0, 0, trunkH + size * 0.2))
            Matrix4.multiplyByScale(mc, new Cartesian3(size, size, size * 1.05), mc)
            broadleaf.push(new GeometryInstance({
              geometry: crownGeom, modelMatrix: Matrix4.multiply(frame, mc, new Matrix4()),
              attributes: { color: ColorGeometryInstanceAttribute.fromColor(leaf) },
            }))
          }
        }
        const appearance = treeColorAppearance
        const add = (instances: GeometryInstance[]) => {
          if (!instances.length) return
          const prim = new Primitive({ geometryInstances: instances, appearance, asynchronous: false, allowPicking: false })
          scene.primitives.add(prim)
          treePrimitives.push(prim)
        }
        add(trunk); add(conifer); add(broadleaf)
        const addFar = (instances: GeometryInstance[], farAppearance: MaterialAppearance) => {
          if (!instances.length) return
          const prim = new Primitive({ geometryInstances: instances, appearance: farAppearance, asynchronous: false, allowPicking: false })
          scene.primitives.add(prim)
          treePrimitives.push(prim)
        }
        addFar(farBroad, impostors.broad.appearance)
        addFar(farConifer, impostors.conifer.appearance)
        job.next = end
        if (job.next >= job.total) treeBuild = null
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
        // Refresh the near-camera tree scatter (deterministic, world-anchored).
        if (now - lastTreeAt > 700) {
          lastTreeAt = now
          const carto0 = viewer!.camera.positionCartographic
          const agl = cameraController.aglM
          const clat = CesiumMath.toDegrees(carto0.latitude)
          const clon = CesiumMath.toDegrees(carto0.longitude)
          if (agl < 2500) {
            const radiusKm = Math.max(0.25, Math.min(2.4, agl * 0.0035 + 0.25))
            const cellDeg = Math.max(0.002, radiusKm / 111 * 0.5)
            const ckey = `${Math.round(clat / cellDeg)}|${Math.round(clon / cellDeg)}|${radiusKm.toFixed(2)}`
            if (ckey !== lastTreeKey) {
              lastTreeKey = ckey
              const seq = ++treeRequestSeq
              void client.vegetation({ lat: clat, lon: clon, radiusKm, count: 700 }).then(trees => {
                if (cancelled || seq !== treeRequestSeq) return
                rebuildTrees(trees)
              }).catch(() => { /* decorative; ignore */ })
            }
          } else if (treePrimitives.length || treeBuild) {
            lastTreeKey = ''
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
      {!props.cleanMode && skyEnabled && skyResult && (
        <div className="pointer-events-auto absolute bottom-2 right-3 z-[465] w-[min(780px,calc(100%-1.5rem))] rounded-lg border border-space-border bg-space-panel/90 px-3 py-1.5 backdrop-blur">
          <SkyTimeControl
            time={skyTime}
            solarDayDays={skyResult.solar_day_days}
            referenceEpoch={skyCatalog?.reference_epoch}
          />
        </div>
      )}
      {!props.cleanMode && skyEnabled && !skyResult && skyError && (
        <div className="pointer-events-auto absolute bottom-2 right-3 z-[465] max-w-[min(34rem,calc(100%-1.5rem))] rounded-lg border border-amber-400/40 bg-space-panel/95 px-3 py-2 text-xs text-amber-200"
          title={skyError}>
          {skyError.includes('spin_axis_ecliptic_longitude_deg')
            ? t('explore.skyNoSpinAxis')
            : t('explore.skyUnavailable')}
        </div>
      )}
    </div>
  )
}