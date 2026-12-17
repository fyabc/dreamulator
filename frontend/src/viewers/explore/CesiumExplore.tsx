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
  Cartesian3, Color, GeographicProjection, Globe, Math as CesiumMath,
  SkyAtmosphere, SkyBox, Viewer,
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
import type { MapMetadata } from '../map/types'
import { truthPalette } from '../packs/useRegionElevationSource'

const CELL_MAP_WIDTH = 2048
const CELL_MAP_HEIGHT = 1024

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
  /** Explicit camera command (repository tile jump), sequenced so URL echoes
   *  from the live camera never re-trigger it. */
  jump: { lat: number; lon: number; heightKm: number; seq: number } | null
  /** Sequenced land command (top-bar button) from fly/orbit back to ground. */
  landSeq?: number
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
  const tables = usePaletteStore(s => s.tables)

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
      scene.fog.enabled = true
      scene.screenSpaceCameraController.minimumZoomDistance = 20
      scene.screenSpaceCameraController.maximumZoomDistance = radiusKm * 1000 * 5
      viewer.camera.setView({
        destination: Cartesian3.fromDegrees(entry.lon, entry.lat, Math.max(20, entry.heightKm * 1000), ellipsoid),
        // Planet mode looks straight down so the whole globe is centred; lower
        // entries are oblique with a horizon.
        orientation: { heading: 0, pitch: CesiumMath.toRadians(entry.heightKm * 1000 >= 2_000_000 ? -90 : -60), roll: 0 },
      })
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
      let lastTilesLoaded = false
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
        cameraController.update(Math.min(0.1, delta / 1000))
        if (scene.globe.tilesLoaded && !lastTilesLoaded) {
          lastTilesLoaded = true
          setFirstLoadDone(true)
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
    cameraControllerRef.current?.landToGround()
  }, [props.landSeq, status])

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
    </div>
  )
}