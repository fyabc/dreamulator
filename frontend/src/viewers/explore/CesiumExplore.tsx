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
  BillboardCollection, Cartesian3, Color, DistanceDisplayCondition, GeographicProjection, Globe,
  HorizontalOrigin, Math as CesiumMath, NearFarScalar, SkyAtmosphere, SkyBox, VerticalOrigin, Viewer,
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
import { TREE_SPRITE_URLS } from './treeSprites'

const CELL_MAP_WIDTH = 2048
const CELL_MAP_HEIGHT = 1024


// Tree sprites are baked from Quaternius Stylized Nature models (see
// treeSprites.ts); every tree renders as a billboard sized in metres.
const TREE_BILLBOARD_W = 128
const TREE_BILLBOARD_H = 128
const CLUSTER_BILLBOARD_W = 150
const CLUSTER_BILLBOARD_H = 100
const TREE_CLUSTER_MIN_KIND = 10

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
      let treeHeightsDirty = false
      client.onReload = () => {
        walkTiles.clear()
        treeHeightsDirty = true
        scheduleReload()
      }
      rebuildImageryRef.current = (nextGrid: boolean) => {
        if (!viewer) return
        viewer.imageryLayers.removeAll()
        viewer.imageryLayers.addImageryProvider(makeImageryProvider(client, scheme, counters, nextGrid))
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
      if (entryHeightM > 5000) {
        const aheadLat = entry.lat + 120 / 111320
        const warmPos = Cartesian3.fromDegrees(entry.lon, aheadLat, Math.max(0, warmupGroundM + 2), ellipsoid)
        const warmBills = new BillboardCollection({ scene })
        treeImageUrls.forEach((image, i) => {
          const isCluster = i >= TREE_CLUSTER_MIN_KIND
          const hUnits = isCluster ? CLUSTER_BILLBOARD_H : TREE_BILLBOARD_H
          warmBills.add({
            image, position: warmPos,
            width: isCluster ? CLUSTER_BILLBOARD_W : TREE_BILLBOARD_W, height: hUnits,
            sizeInMeters: true, scale: (isCluster ? 22 : 12) / hUnits,
            verticalOrigin: VerticalOrigin.BOTTOM, horizontalOrigin: HorizontalOrigin.CENTER,
            color: new Color(1, 1, 1, 1), rotation: 0.03,
            distanceDisplayCondition: new DistanceDisplayCondition(0, 5000),
            translucencyByDistance: new NearFarScalar(500, 1, 4000, 0.1),
          })
        })
        warmTreePrims.push(scene.primitives.add(warmBills))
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

      // Vegetation (P2 natural terrain): one billboard layer renders the whole
      // forest from the camera to the horizon. The worker scatters
      // world-anchored trees (Quaternius CommonTree/Pine sprites) and far
      // three-tree cluster cards; the double-buffered layer is built in
      // frame-budgeted chunks so camera movement keeps the previous forest
      // visible until the next one is complete.
      const treeEllipsoid = scene.globe.ellipsoid
      const TREE_FULL_KM = 0.65
      const TREE_MAX_AGL_M = 3200
      const TREE_SPRITE_CONTENT = 0.8984 // 460 px tree height in the 512 px card
      const TREE_SPRITE_BASE_LIFT = 0.043 // 22 px transparent margin under the base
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

      let billActive: BillboardCollection | null = null
      let billPending: BillboardCollection | null = null
      let billBuild: {
        data: Float32Array; next: number; total: number; target: BillboardCollection; midKm: number; farKm: number
      } | null = null
      let billBuiltCamPos: Cartesian3 | null = null
      let billBuiltMidKm = 0
      let billBuiltFarKm = 0
      let billRequesting = false
      let billSeq = 0
      const clearPendingBills = () => {
        billBuild = null
        if (billPending) {
          scene.primitives.remove(billPending)
          billPending = null
        }
      }
      const clearBills = () => {
        clearPendingBills()
        if (billActive) {
          scene.primitives.remove(billActive)
          billActive = null
        }
        billBuiltCamPos = null
        billBuiltMidKm = 0
        billBuiltFarKm = 0
        billRequesting = false
        billSeq++
      }
      const clearTrees = () => clearBills()
      cleanupExtras.push(clearTrees)
      const rebuildTrees = (trees: Float32Array, camPos: Cartesian3, midKm: number, farKm: number) => {
        clearPendingBills()
        billBuiltCamPos = camPos
        billBuiltMidKm = midKm
        billBuiltFarKm = farKm
        const total = Math.floor(trees.length / 6)
        if (!total) {
          if (billActive) {
            scene.primitives.remove(billActive)
            billActive = null
          }
          return
        }
        const target = new BillboardCollection({ scene })
        target.show = false
        scene.primitives.add(target)
        billPending = target
        billBuild = { data: trees, next: 0, total, target, midKm, farKm }
      }
      /** Builds the next frame-budgeted chunk of tree billboards. */
      const stepBillBuild = () => {
        const job = billBuild
        if (!job) return
        const startedAt = performance.now()
        const treeFadeStartM = Math.max(500, job.midKm * 0.80 * 1000)
        const treeFadeEndM = Math.max(800, job.midKm * 1000)
        const treeRange = new DistanceDisplayCondition(0, job.midKm * 1.02 * 1000)
        const treeFade = new NearFarScalar(treeFadeStartM, 1.0, treeFadeEndM, 0.0)
        const clusterStartM = Math.max(350, job.midKm * 0.78 * 1000)
        const clusterFadeEndM = Math.max(clusterStartM + 250, job.midKm * 1.12 * 1000)
        const clusterRange = new DistanceDisplayCondition(clusterStartM, job.farKm * 1.02 * 1000)
        const clusterFade = new NearFarScalar(clusterStartM, 0.0, clusterFadeEndM, 1.0)
        while (job.next < job.total) {
          if (job.next > 0 && performance.now() - startedAt > 4) break
          const i = job.next++
          const b = i * 6
          const lon = job.data[b], lat = job.data[b + 1], h = job.data[b + 2], size = job.data[b + 3]
          const kind = Math.round(job.data[b + 4]), tint = job.data[b + 5]
          const s1 = treeHash(lon, lat, 1)
          const s2 = treeHash(lon, lat, 2)
          const s3 = treeHash(lon, lat, 3)
          const isCluster = kind >= TREE_CLUSTER_MIN_KIND
          const imgIndex = Math.max(0, Math.min(treeImageUrls.length - 1, kind))
          const color = treeBillTint(tint, s3)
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
              color, rotation: (s2 - 0.5) * 0.08,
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
              color, rotation: (s2 - 0.5) * 0.10,
              distanceDisplayCondition: treeRange,
              translucencyByDistance: treeFade,
            })
          }
        }
        if (job.next >= job.total) {
          const finished = job.target
          finished.show = true
          if (billActive) scene.primitives.remove(billActive)
          billActive = finished
          if (billPending === finished) billPending = null
          billBuild = null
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
      let lastTreeAt = 0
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
        stepBillBuild()
        // Refresh the forest when the camera leaves the hysteresis window or
        // changes the mid/far radius bands with altitude.
        if (now - lastTreeAt > 400) {
          lastTreeAt = now
          if (treeHeightsDirty) {
            treeHeightsDirty = false
            billBuiltCamPos = null
          }
          const carto0 = viewer!.camera.positionCartographic
          const agl = cameraController.aglM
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
                rebuildTrees(trees, requestCam, desiredMidKm, desiredFarKm)
              }).catch(() => { /* decorative; ignore */ }).finally(() => {
                if (seq === billSeq) billRequesting = false
              })
            }
          } else if (billActive || billPending || billBuild || billBuiltCamPos) {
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