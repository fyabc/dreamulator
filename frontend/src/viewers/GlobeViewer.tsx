import type { Focus } from './map/comparison'
/**
 * GlobeViewer — 3D globe visualisation of planet terrain.
 *
 * Renders an equirectangular terrain texture on a sphere inside an
 * R3F Canvas with OrbitControls.  Supports cell hover / selection
 * via raycasting + KD-tree (same pipeline as 2D MapViewer).
 *
 * Interaction:
 *   - Left drag: rotate
 *   - Right drag / Ctrl+drag: pan
 *   - Scroll: zoom
 *   - Hover: blue polygon highlight on sphere
 *   - Ctrl+Double-click: toggle cell selection (yellow polygon)
 *   - Double-click: replace cell selection
 *   - Zoom out far enough → "转入星系视图" transition → onTransition
 */
import { tintCubeGlobe, type CubeLayer } from './map/cubeShader'
import { tintLakeGlobe, type LakeLayer } from './map/globalWater'
import { tintPlateGlobe, type PlateOverlay } from './map/plateTrialDisplay'
import { tintGlobe, type MigrationScene } from './map/migrationDisplay'

import { Suspense, useRef, useState, useEffect, useLayoutEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Line, OrbitControls, Stars } from '@react-three/drei'
import * as THREE from 'three'

import { latitudeGuides } from './map/latitudeGuides'
import { useNightLights, type LightSites } from './map/nightLights'
import { sunDirection } from './utils/solar'
import { measureFromStart } from '../utils/perf'
import CrossScaleZoomHint from '../components/map/CrossScaleZoomHint'
import { computeRegionWindowForZoom, createOvershootDetector, REGION_ENTRY_ZOOM } from './map/crossScaleZoom'
import { encodeRegionWindow, readRegionBoundary } from './map/regionWindow'
import type { PointProjector } from './map/types'
import type { RegionWindow } from './map/regionWindow'
import type { LonLat } from './map/utils/mapCoords'
import { globeSurface, lonLatToGlobePosition, projectGlobeSurface, raycastGlobe } from './map/utils/globeCoords'
import GlobeRegionMaterial, { type GlobeRegionDetail } from './GlobeRegionMaterial'
import {
  globeCameraPath, globeNearPlane, GLOBE_MAX_DISTANCE, GLOBE_OVERVIEW_DISTANCE, GLOBE_PREVIEW_MIN_DISTANCE,
  AXIS_RADIUS, GLOBE_REGION_ENTRY_DISTANCE, POLE_LABEL_HEIGHT, POLE_LABEL_SIZE,
  overviewCameraDistance, overviewProjectionZoom, regionCameraDistance, type GlobeScale,
} from './map/utils/globeScale'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SPHERE_RADIUS = globeSurface.radius
const TRANSITION_START_DIST = 4.5
const TRANSITION_END_DIST = GLOBE_MAX_DISTANCE
const DIST_POLL_MS = 80
const HIGHLIGHT_R = SPHERE_RADIUS * 1.003
// OrbitControls autoRotateSpeed: 2.0 = 30s per orbit, so 0.5 ≈ 120s/orbit —
// a slow, stately pace for recording (tune this one constant only).
const AUTO_ROTATE_SPEED = 0.5

// ---------------------------------------------------------------------------
// Types (mirror CVTVertex / CVTRegion from types.ts — transformed by adaptCvtMesh)
// ---------------------------------------------------------------------------

export interface GlobeVertex { id: number; lon: number; lat: number }
export interface GlobeRegion { id: number; vertex_ids: number[] }
export interface GlobeRegionFlight { window: RegionWindow; radiusKm: number; scale: GlobeScale }

interface GlobeViewerProps {
  texture: THREE.Texture | null
  onReady?: () => void
  /** Layer-composite pass (useGPUTerrain) — called once per frame before the
   *  scene renders; refreshes the shared composited texture when dirty. */
  renderComposite?: (renderer: THREE.WebGLRenderer) => void
  onTransition?: () => void
  transitionLabel?: string
  /** Fired when the user deliberately scrolls in past minDistance to enter regional map. */
  onZoomInPastMin?: (center: LonLat) => void
  /** Planet radius in km used to compute the regional preview outline. */
  planetRadiusKm?: number
  onCellHover?: (lon: number, lat: number) => void
  onCellClick?: (lon: number, lat: number, ctrlKey: boolean) => void
  /** Fills a form with the clicked point (region centre); takes precedence over
   *  cell selection while set. A drag that rotates the globe does not pick. */
  migration?: MigrationScene
  candidatePlates?: PlateOverlay
  lakeLayer?: LakeLayer
  cubeLayer?: CubeLayer | null
  onPickPoint?: (lon: number, lat: number) => void
  /** Bump to restore the default north-up overview camera. */
  viewResetRevision?: number
  /** Called when the pointer leaves the globe surface. */
  onHoverOut?: () => void
  /** Called with current camera distance (planet radii). */
  onDistanceChange?: (dist: number) => void
  /** CVT vertices (lon/lat). */
  vertices?: GlobeVertex[]
  /** CVT regions (cell → vertex IDs). */
  regions?: GlobeRegion[]
  /** Currently hovered cell ID (blue highlight). */
  hoveredCellId?: number | null
  /** Selected cell IDs (yellow highlight). */
  selectedCellIds?: Set<number>
  regionBoundary?: readonly LonLat[] | null
  regionFocus?: LonLat | null
  regionMoveRevision?: number
  /** Deep-linked settlement to rotate the globe toward (keeps camera distance). */
  focusPoint?: Focus | null
  comparing?: boolean
  scalePreview?: boolean
  regionFlight?: GlobeRegionFlight | null
  regionDetail?: GlobeRegionDetail | null
  /** Sun longitude in degrees (0 = noon at prime meridian). */
  sunLongitudeDeg?: number
  /** Solar declination (subsolar latitude) in degrees — varies with season. */
  solarDeclinationDeg?: number
  /** Enable directional sun lighting (day/night terminator). Off = evenly lit. */
  dayNight?: boolean
  lightSites?: LightSites
  /** Slow continuous camera orbit for video recording (?spin=1). Pauses while
   *  the user drags or during the N-key north-pole fly animation. */
  autoSpin?: boolean
  axialTiltDeg?: number
  /** Render scene chrome (graticule + polar axis). Off for clean/recording mode. */
  chrome?: boolean
  /** Enable pointer interactions (hover / click cell picking). Off in clean mode
   *  so mouse movement over the recorded globe draws no highlight polygons. */
  interactive?: boolean
  /** Zero the canvas border radius for full-bleed recording. */
  frameless?: boolean
  /** Ref that receives a (lon,lat)→screen{x,y}|null projector, updated every frame. */
  globeProjectRef?: React.MutableRefObject<((lon: number, lat: number) => { x: number; y: number; edgeFade: number; zoomScale: number } | null) | null>
  /** Allocation-free point projector for the particle overlay, updated every frame. */
  globePointProjectRef?: React.MutableRefObject<PointProjector | null>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// sphereToLonLat removed — UV-based lookup used instead (matches texture mapping).
// Old: lon = atan2(z, x), lat = asin(y). This gave 3D positions that don't match
// the equirectangular texture UV mapping on SphereGeometry.

// ---------------------------------------------------------------------------
// SunLight — directional light positioned by sun longitude + declination
// ---------------------------------------------------------------------------

const SUN_DIST = 8
const SUN_INTENSITY = 1.2

/**
 * Directional light aimed from the subsolar point. The sun longitude drives the
 * diurnal (day/night) rotation; the solar declination — derived from the season
 * and axial tilt upstream — tilts the terminator so the poles get midnight-sun
 * / polar-night behaviour across the year.
 */
function SunLight({ sunLongitudeDeg = 0, solarDeclinationDeg = 0 }: { sunLongitudeDeg?: number; solarDeclinationDeg?: number }) {
  const lightPos = useMemo(() => {
    const [x, y, z] = sunDirection(sunLongitudeDeg, solarDeclinationDeg)
    return [x * SUN_DIST, y * SUN_DIST, z * SUN_DIST] as [number, number, number]
  }, [sunLongitudeDeg, solarDeclinationDeg])

  return <directionalLight position={lightPos} intensity={SUN_INTENSITY} />
}

// ---------------------------------------------------------------------------
// Graticule
// ---------------------------------------------------------------------------

const GRID_STEP = 30
const GRID_R = SPHERE_RADIUS * 1.003

function Graticule({ axialTiltDeg }: { axialTiltDeg?: number }) {
  const lines = useMemo(() => {
    const result: { points: [number, number, number][]; key: string; guide?: { dash: number; gap: number } }[] = []

    for (const { lat, kind, dash, gap } of latitudeGuides(axialTiltDeg)) {
      const phi = THREE.MathUtils.degToRad(lat)
      const r = GRID_R * Math.cos(phi)
      const y = GRID_R * Math.sin(phi)
      const pts: [number, number, number][] = []
      for (let i = 0; i <= 128; i++) {
        const theta = (i / 128) * Math.PI * 2
        pts.push([r * Math.cos(theta), y, r * Math.sin(theta)])
      }
      // Fit an integer number of dash cycles around the parallel.
      const circumference = 2 * Math.PI * r
      const cycles = dash ? Math.max(1, Math.round(circumference * 240 / (dash + gap))) : 1
      const unit = dash ? circumference / cycles / (dash + gap) : 0
      const guide = kind === 'grid' ? undefined : { dash: dash * unit, gap: gap * unit }
      result.push({ points: pts, key: `lat-${lat}`, guide })
    }

    for (let lon = -180; lon < 180; lon += GRID_STEP) {
      const theta = THREE.MathUtils.degToRad(lon)
      const pts: [number, number, number][] = []
      for (let i = 0; i <= 128; i++) {
        const phi = (i / 128) * Math.PI
        const r = GRID_R * Math.sin(phi)
        const y = GRID_R * Math.cos(phi)
        pts.push([r * Math.cos(theta), y, r * Math.sin(theta)])
      }
      result.push({ points: pts, key: `lon-${lon}` })
    }
    return result
  }, [axialTiltDeg])

  return (
    <group>
      {lines.map(({ points, key, guide }) => guide ? (
        <group key={key}>
          <Line points={points} dashed={!!guide.dash} dashSize={guide.dash} gapSize={guide.gap}
            color="#07151e" lineWidth={2.5} opacity={0.26} depthWrite={false} transparent toneMapped={false} renderOrder={1} />
          <Line points={points} dashed={!!guide.dash} dashSize={guide.dash} gapSize={guide.gap}
            color="#fff" lineWidth={1} opacity={guide.dash ? 0.76 : 0.44} depthWrite={false} transparent toneMapped={false} renderOrder={2} />
        </group>
      ) : (
        <line key={key}>
          <bufferGeometry>
            <bufferAttribute
              attach="attributes-position"
              array={new Float32Array(points.flat())}
              count={points.length} itemSize={3}
            />
          </bufferGeometry>
          <lineBasicMaterial color="rgba(255,255,255,0.12)" transparent opacity={0.25} depthTest />
        </line>
      ))}
    </group>
  )
}

// ---------------------------------------------------------------------------
// Polar axis
// ---------------------------------------------------------------------------

function PoleLabel({ label, height, color }: { label: 'N' | 'S'; height: number; color: string }) {
  const canvas = useMemo(() => {
    const image = document.createElement('canvas')
    image.width = image.height = 64
    const context = image.getContext('2d')
    if (!context) return null
    context.font = '48px sans-serif'
    context.textAlign = 'center'
    context.textBaseline = 'middle'
    context.fillStyle = '#fff'
    context.fillText(label, 32, 32)
    return image
  }, [label])

  if (!canvas) return null
  return (
    <mesh position={[0, height, 0]}>
      <planeGeometry args={[POLE_LABEL_SIZE, POLE_LABEL_SIZE]} />
      <meshBasicMaterial color={color} side={THREE.DoubleSide} transparent depthWrite={false}>
        <canvasTexture attach="map" args={[canvas]} />
      </meshBasicMaterial>
    </mesh>
  )
}

function PolarAxis() {
  const axisPoints = useMemo(() => new Float32Array([0, -AXIS_RADIUS, 0, 0, AXIS_RADIUS, 0]), [])
  return (
    <group>
      <line>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" array={axisPoints} count={2} itemSize={3} />
        </bufferGeometry>
        <lineBasicMaterial color="#444466" transparent opacity={0.5} />
      </line>
      <mesh position={[0, AXIS_RADIUS, 0]}>
        <coneGeometry args={[0.025, 0.08, 8, 4]} />
        <meshBasicMaterial color="#e53935" />
      </mesh>
      <PoleLabel label="N" height={POLE_LABEL_HEIGHT} color="#e53935" />
      <mesh position={[0, -AXIS_RADIUS, 0]} rotation={[Math.PI, 0, 0]}>
        <coneGeometry args={[0.025, 0.08, 8, 4]} />
        <meshBasicMaterial color="#42a5f5" />
      </mesh>
      <PoleLabel label="S" height={-POLE_LABEL_HEIGHT} color="#42a5f5" />
    </group>
  )
}

// ---------------------------------------------------------------------------
// Cell polygon highlight
// ---------------------------------------------------------------------------

interface CellPolygonProps {
  vertices: GlobeVertex[]
  region: GlobeRegion
  color: string
  opacity?: number
}

/** Renders a single Voronoi cell as a coloured polygon patch on the sphere. */
function CellPolygon({ vertices, region, color, opacity = 0.55 }: CellPolygonProps) {
  const geometry = useMemo(() => {
    const vids = region.vertex_ids
    if (!vids || vids.length < 3) return null

    // vertices are {id, lon, lat} — build lookup and convert to 3D
    const vLookup = new Map<number, GlobeVertex>()
    for (const v of vertices) vLookup.set(v.id, v)

    const pts3D: [number, number, number][] = []
    for (const vid of vids) {
      const v = vLookup.get(vid)
      if (!v) continue
      const phi = THREE.MathUtils.degToRad(v.lat)
      const theta = THREE.MathUtils.degToRad(v.lon)
      const cosLat = Math.cos(phi)
      // Negate z to match SphereGeometry UV mapping:
      // texture pixel (lon,lat) displays at 3D position (cos*cos, sin, -cos*sin)
      pts3D.push([cosLat * Math.cos(theta), Math.sin(phi), -cosLat * Math.sin(theta)])
    }

    if (pts3D.length < 3) return null

    const scaled = pts3D.map(([x, y, z]) => {
      const len = Math.sqrt(x * x + y * y + z * z)
      return [x / len * HIGHLIGHT_R, y / len * HIGHLIGHT_R, z / len * HIGHLIGHT_R] as const
    })

    const positions: number[] = []
    for (let i = 1; i < scaled.length - 1; i++) {
      positions.push(...scaled[0], ...scaled[i], ...scaled[i + 1])
    }

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
    geo.computeVertexNormals()
    return geo
  }, [vertices, region])

  if (!geometry) return null

  return (
    <mesh geometry={geometry} renderOrder={1}>
      <meshBasicMaterial
        color={color} transparent opacity={opacity}
        depthTest depthWrite={false} side={THREE.DoubleSide}
        polygonOffset polygonOffsetFactor={-2} polygonOffsetUnits={-2}
      />
    </mesh>
  )
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

function RegionOutline({ boundary }: { boundary: readonly LonLat[] }) {
  const { points, dashSize } = useMemo(() => {
    const radius = SPHERE_RADIUS * 1.004
    const points = boundary.map((point) => new THREE.Vector3(...lonLatToGlobePosition(point, radius)))
    const length = points.slice(1).reduce((total, point, index) => total + point.distanceTo(points[index]), 0)
    return { points, dashSize: length / 28 }
  }, [boundary])

  if (dashSize <= 0) return null

  return (
    <group name="region-outline">
      <Line points={points} dashed dashSize={dashSize} gapSize={dashSize * 0.6}
        color="#171923" lineWidth={4} depthWrite={false} transparent toneMapped={false} renderOrder={1} />
      <Line points={points} dashed dashSize={dashSize} gapSize={dashSize * 0.6}
        color="#fff" lineWidth={2} depthWrite={false} transparent toneMapped={false} renderOrder={2} />
    </group>
  )
}

interface GlobeSceneProps {
  texture: THREE.Texture | null
  onReady?: () => void
  renderComposite?: (renderer: THREE.WebGLRenderer) => void
  distanceRef: React.MutableRefObject<number>
  cameraLonLatRef: React.MutableRefObject<LonLat>
  onCellHover?: (lon: number, lat: number) => void
  onCellClick?: (lon: number, lat: number, ctrlKey: boolean) => void
  migration?: MigrationScene
  candidatePlates?: PlateOverlay
  lakeLayer?: LakeLayer
  cubeLayer?: CubeLayer | null
  onPickPoint?: (lon: number, lat: number) => void
  viewResetRevision?: number
  onHoverOut?: () => void
  vertices?: GlobeVertex[]
  regions?: GlobeRegion[]
  hoveredCellId?: number | null
  selectedCellIds?: Set<number>
  regionBoundary?: readonly LonLat[] | null
  regionFocus?: LonLat | null
  regionMoveRevision?: number
  focusPoint?: Focus | null
  comparing?: boolean
  scalePreview?: boolean
  regionFlight?: GlobeRegionFlight | null
  regionDetail?: GlobeRegionDetail | null
  sunLongitudeDeg?: number
  solarDeclinationDeg?: number
  dayNight?: boolean
  lightSites?: LightSites
  autoSpin?: boolean
  axialTiltDeg?: number
  chrome?: boolean
  interactive?: boolean
  /** Ref that receives a (lon,lat)→screen{x,y}|null projector, updated every frame. */
  globeProjectRef?: React.MutableRefObject<((lon: number, lat: number) => { x: number; y: number; edgeFade: number; zoomScale: number } | null) | null>
  /** Allocation-free point projector for the particle overlay, updated every frame. */
  globePointProjectRef?: React.MutableRefObject<PointProjector | null>
}

// North-pole fly animation duration (ms)
const NORTH_ANIM_DURATION = 600
const REGION_FLIGHT_DURATION_MS = 1000
// Default view: camera on +Z axis, north pole (+Y) = top of screen
const NORTH_VIEW_POS = new THREE.Vector3(0, 0, GLOBE_OVERVIEW_DISTANCE)
const NORTH_VIEW_TARGET = new THREE.Vector3(0, 0, 0)

interface NorthAnimState {
  startTime: number
  startPos: THREE.Vector3
  startTarget: THREE.Vector3
}

function GlobeScene({
  texture, onReady, renderComposite, distanceRef, cameraLonLatRef, onCellHover, onCellClick, onPickPoint, migration, candidatePlates, lakeLayer, cubeLayer, viewResetRevision = 0, onHoverOut,
  vertices, regions, hoveredCellId, selectedCellIds, regionBoundary, regionFocus,
  regionMoveRevision, focusPoint, comparing, scalePreview = false, regionFlight, regionDetail,
  sunLongitudeDeg, solarDeclinationDeg, dayNight, lightSites,
  autoSpin = false, axialTiltDeg, chrome = true, interactive = true,
  globeProjectRef, globePointProjectRef,
}: GlobeSceneProps) {
  const lights = useNightLights(lightSites, true, sunLongitudeDeg, solarDeclinationDeg)
  const camera = useThree((state) => state.camera)
  const { width, height } = useThree((state) => state.size)
  const controlsRef = useRef<any>(null)
  const northAnimRef = useRef<NorthAnimState | null>(null)
  const regionFlightRef = useRef<{ startTime: number; path: ReturnType<typeof globeCameraPath> } | null>(null)
  const userDraggingRef = useRef(false)
  // Pointer-down position, so a click after rotating the globe does not pick a point.
  const pickStartRef = useRef<{ x: number; y: number } | null>(null)
  // The sphere must have drawn, not just entered its first useFrame tick.
  const firstFrameRef = useRef(true)
  // Particle-projector state: the epoch bumps whenever the camera or viewport
  // changed, so the screen-space trail canvas can clear instead of smearing.
  const pointEpochRef = useRef(0)
  const prevCameraMatrixRef = useRef<number[] | null>(null)
  const prevProjectionMatrixRef = useRef<number[] | null>(null)
  const viewProjRef = useRef(new THREE.Matrix4())
  const cameraWorldPosRef = useRef(new THREE.Vector3())

  useLayoutEffect(() => {
    if (!(camera instanceof THREE.PerspectiveCamera) || width <= 0 || height <= 0) return
    camera.zoom = scalePreview ? 1 : overviewProjectionZoom(camera.fov, width / height, chrome)
    camera.updateProjectionMatrix()
  }, [camera, chrome, height, scalePreview, width])

  useEffect(() => {
    const controls = controlsRef.current
    if (!regionFocus || !controls) return
    northAnimRef.current = null
    regionFlightRef.current = null
    const radius = controls.getDistance()
    const damping = controls.enableDamping
    controls.enableDamping = false
    controls.update()
    controls.target.set(0, 0, 0)
    controls.object.position.set(...lonLatToGlobePosition(regionFocus, radius))
    controls.update()
    controls.enableDamping = damping
  }, [regionFocus, regionMoveRevision])

  const returnPose = useRef<{ position: THREE.Vector3; target: THREE.Vector3 } | null>(null)
  useEffect(() => {
    const ctrl = controlsRef.current
    if (!ctrl) return
    if (comparing) {
      returnPose.current ??= { position: ctrl.object.position.clone(), target: ctrl.target.clone() }
    } else if (returnPose.current) {
      ctrl.object.position.copy(returnPose.current.position)
      ctrl.target.copy(returnPose.current.target)
      ctrl.update()
      returnPose.current = null
    }
  }, [comparing])

  useEffect(() => {
    const controls = controlsRef.current
    if (!focusPoint || !controls) return
    northAnimRef.current = null
    regionFlightRef.current = null
    const radius = controls.getDistance()
    const damping = controls.enableDamping
    controls.enableDamping = false
    controls.update()
    controls.target.set(0, 0, 0)
    const half = (focusPoint.span ?? 0) / 2
    const cam = controls.object as THREE.PerspectiveCamera
    const tangent = Math.tan(cam.fov * Math.PI / 360) * Math.min(1, cam.aspect) / cam.zoom
    const fit = Math.max(1.13, Math.cos(half) + Math.sin(half) / (0.74 * tangent))
    controls.object.position.set(...lonLatToGlobePosition(focusPoint, focusPoint.span == null ? radius : fit))
    controls.update()
    controls.enableDamping = damping
  }, [focusPoint?.id])

  useEffect(() => {
    regionFlightRef.current = null
    const controls = controlsRef.current
    const camera = controls?.object as THREE.Camera | undefined
    if (!regionFlight || !(camera instanceof THREE.PerspectiveCamera)) return

    northAnimRef.current = null
    const damping = controls.enableDamping
    controls.enableDamping = false
    controls.autoRotate = false
    controls.update()
    controls.enableDamping = damping
    const { window: region, radiusKm, scale } = regionFlight
    const distance = scale === 'region' ? regionCameraDistance(region.spanKm, radiusKm, camera.fov, camera.aspect)
      : overviewCameraDistance(camera.fov, camera.aspect)
    const end = new THREE.Vector3(...lonLatToGlobePosition(region, distance))
    const path = globeCameraPath(camera.position, end)
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      path(camera.position, 1)
      controls.update()
    } else {
      regionFlightRef.current = { startTime: performance.now(), path }
    }
  }, [regionFlight])

  // Track drag state so auto-spin yields to the user and resumes on release.
  useEffect(() => {
    const controls = controlsRef.current
    if (!controls) return
    const onStart = () => {
      userDraggingRef.current = true
      regionFlightRef.current = null
    }
    const onEnd = () => { userDraggingRef.current = false }
    controls.addEventListener('start', onStart)
    controls.addEventListener('end', onEnd)
    return () => {
      controls.removeEventListener('start', onStart)
      controls.removeEventListener('end', onEnd)
    }
  }, [])

  // Auto-spin enablement, recomposed every frame (no React re-render):
  // paused while dragging or during the north-pole fly animation.
  useFrame(() => {
    const controls = controlsRef.current
    if (controls) {
      controls.autoRotate = !!autoSpin && !scalePreview && !northAnimRef.current && !userDraggingRef.current
    }
  })

  // Refresh the composited layer texture before the globe renders it
  // (negative priority → runs ahead of the default useFrame subscribers).
  useFrame(({ gl }) => {
    renderComposite?.(gl)
  }, -1)

  useFrame(({ camera }) => {
    const flight = regionFlightRef.current
    if (flight) {
      const progress = Math.min(1, (performance.now() - flight.startTime) / REGION_FLIGHT_DURATION_MS)
      flight.path(camera.position, progress)
      controlsRef.current?.update()
      if (progress >= 1) regionFlightRef.current = null
    }
    const distance = camera.position.length()
    distanceRef.current = distance
    if (distance > 0) {
      const lat = Math.asin(Math.max(-1, Math.min(1, camera.position.y / distance))) * (180 / Math.PI)
      const lon = Math.atan2(-camera.position.z, camera.position.x) * (180 / Math.PI)
      cameraLonLatRef.current = { lon, lat }
    }
    if (camera instanceof THREE.PerspectiveCamera) {
      const near = globeNearPlane(distance / SPHERE_RADIUS)
      if (near > 0 && near !== camera.near) {
        camera.near = near
        camera.updateProjectionMatrix()
      }
    }
  })

  // Scale rotation speed with zoom so the surface stays under the cursor.
  // The visible surface is at distance (d - R) from the camera, not d.
  // Calibrated so that at the default camera distance (2.8) the speed
  // matches the original OrbitControls default (rotateSpeed = 1.0).
  useFrame(({ camera }) => {
    const controls = controlsRef.current
    if (controls) {
      const d = camera.position.length()
      controls.rotateSpeed = Math.max(scalePreview ? 0.01 : 0.05, (d - SPHERE_RADIUS) / 1.8)
      if (scalePreview) controls.zoomSpeed = 0.8 * Math.min(1, (d - SPHERE_RADIUS) / 0.2)
    }
  })

  // Update the globe→screen projectors for the arrow and particle overlays.
  useFrame(({ camera: frameCamera, gl: frameGl }) => {
    if (!globeProjectRef && !globePointProjectRef) return
    const el = frameGl.domElement
    const w = el.clientWidth
    const h = el.clientHeight
    frameCamera.updateMatrixWorld()

    if (globeProjectRef) {
      globeProjectRef.current = (lon: number, lat: number) => {
        const u = (lon + 180) / 360
        const phi = (90 - lat) / 180 * Math.PI
        const theta = u * 2 * Math.PI
        const r = SPHERE_RADIUS
        const worldPos = new THREE.Vector3(
          -r * Math.cos(theta) * Math.sin(phi),
          r * Math.cos(phi),
          r * Math.sin(theta) * Math.sin(phi),
        )
        const normal = worldPos.clone().normalize()
        const toCamera = frameCamera.position.clone().sub(worldPos).normalize()
        const facing = normal.dot(toCamera)
        if (facing < 0) return null
        const edgeFade = Math.min(1, facing * 4)
        const screenPos = worldPos.clone().project(frameCamera)
        const dist = frameCamera.position.length()
        const zoomScale = Math.max(0.3, Math.min(2.5, 3.0 / Math.max(dist, 1.0)))
        // Project local east/north tangent basis to screen space.
        // Uses the camera's world→screen transform directly (no finite diffs).
        const de = 0.01  // rad (~0.57°) for tangent projection
        const east3 = new THREE.Vector3(
          r * Math.sin(theta) * Math.sin(phi) * de,
          0,
          r * Math.cos(theta) * Math.sin(phi) * de,
        )
        const north3 = new THREE.Vector3(
          r * Math.cos(theta) * Math.cos(phi) * de,
          r * Math.sin(phi) * de,
          -r * Math.sin(theta) * Math.cos(phi) * de,
        )
        const sxBase = (screenPos.x * 0.5 + 0.5) * w
        const syBase = (-screenPos.y * 0.5 + 0.5) * h
        const pe = worldPos.clone().add(east3).project(frameCamera)
        const pn = worldPos.clone().add(north3).project(frameCamera)
        const ex = (pe.x * 0.5 + 0.5) * w - sxBase
        const ey = (-pe.y * 0.5 + 0.5) * h - syBase
        const nx = (pn.x * 0.5 + 0.5) * w - sxBase
        const ny = (-pn.y * 0.5 + 0.5) * h - syBase
        // Normalise to unit screen-space vectors
        let exN = 1; let eyN = 0; let nxN = 0; let nyN = -1
        const ed = Math.sqrt(ex * ex + ey * ey)
        const nd = Math.sqrt(nx * nx + ny * ny)
        if (ed > 1e-6) { exN = ex / ed; eyN = ey / ed }
        if (nd > 1e-6) { nxN = nx / nd; nyN = ny / nd }
        return {
          x: sxBase, y: syBase,
          edgeFade, zoomScale,
          ex: exN, ey: eyN, nx: nxN, ny: nyN,
        }
      }
    }

    if (globePointProjectRef) {
      // Bump the epoch when the camera or projection changed, so the particle
      // overlay clears its screen-space trails rather than smearing them.
      const camM = frameCamera.matrixWorld.elements
      const projM = frameCamera.projectionMatrix.elements
      const prevCam = prevCameraMatrixRef.current
      const prevProj = prevProjectionMatrixRef.current
      let changed = !prevCam || !prevProj
      if (!changed) {
        for (let i = 0; i < 16; i++) {
          if (Math.abs(camM[i] - prevCam![i]) > 1e-7 ||
              Math.abs(projM[i] - prevProj![i]) > 1e-7) {
            changed = true
            break
          }
        }
      }
      if (changed) {
        prevCameraMatrixRef.current = camM.slice()
        prevProjectionMatrixRef.current = projM.slice()
        pointEpochRef.current += 1
      }

      viewProjRef.current.multiplyMatrices(
        frameCamera.projectionMatrix,
        frameCamera.matrixWorldInverse,
      )
      const e = viewProjRef.current.elements
      const camPos = frameCamera.getWorldPosition(cameraWorldPosRef.current)
      const cx = camPos.x
      const cy = camPos.y
      const cz = camPos.z
      const r = SPHERE_RADIUS
      const epoch = pointEpochRef.current
      const projector = ((lon, lat, out, direction) => {
        const theta = ((lon + 180) / 360) * 2 * Math.PI
        const phi = ((90 - lat) / 180) * Math.PI
        const sinPhi = Math.sin(phi)
        const cosPhi = Math.cos(phi)
        const sinTheta = Math.sin(theta)
        const cosTheta = Math.cos(theta)
        const x = -r * cosTheta * sinPhi
        const y = r * cosPhi
        const z = r * sinTheta * sinPhi
        const dx = cx - x
        const dy = cy - y
        const dz = cz - z
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
        const facing = (x * dx + y * dy + z * dz) / (r * dist)
        if (facing <= 0) return false
        out.edgeFade = Math.min(1, facing * 4)
        const clipW = e[3] * x + e[7] * y + e[11] * z + e[15]
        if (clipW <= 1e-6) return false
        const clipX = e[0] * x + e[4] * y + e[8] * z + e[12]
        const clipY = e[1] * x + e[5] * y + e[9] * z + e[13]
        if (direction) {
          // Three.js mirrors geographic Z. Differentiate the perspective divide
          // along the unit tangent, preserving foreshortening towards the limb.
          const { east, north } = direction
          const tx = east * sinTheta + north * cosTheta * cosPhi
          const ty = north * sinPhi
          const tz = east * cosTheta - north * sinTheta * cosPhi
          const dw = e[3] * tx + e[7] * ty + e[11] * tz
          direction.dx = w * (e[0] * tx + e[4] * ty + e[8] * tz - clipX / clipW * dw)
          direction.dy = -h * (e[1] * tx + e[5] * ty + e[9] * tz - clipY / clipW * dw)
        }
        out.x = ((clipX / clipW) * 0.5 + 0.5) * w
        out.y = (-(clipY / clipW) * 0.5 + 0.5) * h
        return true
      }) as PointProjector
      projector.unproject = (x, y) => {
        const ray = new THREE.Raycaster()
        ray.setFromCamera(new THREE.Vector2(2 * x / w - 1, 1 - 2 * y / h), frameCamera)
        const hit = ray.ray.intersectSphere(globeSurface, new THREE.Vector3())
        return hit ? {
          lon: Math.atan2(-hit.z, hit.x) * 180 / Math.PI,
          lat: Math.atan2(hit.y, Math.hypot(hit.x, hit.z)) * 180 / Math.PI,
        } : null
      }
      projector.epoch = epoch
      projector.pixelsPerRadian = h * projM[5] * r / (2 * Math.max(1e-6, camPos.length() - r))
      globePointProjectRef.current = projector
    }
  })

  // Smooth camera animation (north-pole fly)
  useFrame(({ camera }) => {
    const anim = northAnimRef.current
    if (!anim) return
    const controls = controlsRef.current
    if (!controls) return

    const elapsed = performance.now() - anim.startTime
    const t = Math.min(1, elapsed / NORTH_ANIM_DURATION)
    const ease = 1 - (1 - t) ** 3

    camera.position.lerpVectors(anim.startPos, NORTH_VIEW_POS, ease)
    controls.target.lerpVectors(anim.startTarget, NORTH_VIEW_TARGET, ease)
    controls.update()

    if (t >= 1) northAnimRef.current = null
  })

  // Keyboard shortcut: N → reset to default view (north pole = top of screen)
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'n' && e.key !== 'N') return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

      const controls = controlsRef.current
      if (!controls) return
      const camera = controls.object as THREE.Camera

      if (scalePreview) {
        regionFlightRef.current = { startTime: performance.now(), path: globeCameraPath(camera.position, NORTH_VIEW_POS) }
        return
      }
      northAnimRef.current = {
        startTime: performance.now(),
        startPos: camera.position.clone(),
        startTarget: controls.target.clone(),
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [scalePreview])

  // Status-bar reset button: same destination as the N-key shortcut.
  const resetRevisionRef = useRef(0)
  useEffect(() => {
    if (resetRevisionRef.current === viewResetRevision) return
    resetRevisionRef.current = viewResetRevision
    const controls = controlsRef.current
    if (!controls) return
    const camera = controls.object as THREE.Camera
    if (scalePreview) {
      regionFlightRef.current = { startTime: performance.now(), path: globeCameraPath(camera.position, NORTH_VIEW_POS) }
      return
    }
    northAnimRef.current = {
      startTime: performance.now(),
      startPos: camera.position.clone(),
      startTarget: controls.target.clone(),
    }
  }, [viewResetRevision, scalePreview])

  // Build region lookup: cellId → region
  const regionMap = useMemo(() => {
    const m = new Map<number, GlobeRegion>()
    if (regions) for (const r of regions) m.set(r.id, r)
    return m
  }, [regions])

  const hasPolyData = !!(vertices && vertices.length && regions && regions.length)

  const HoverHighlight = hoveredCellId != null && hasPolyData && regionMap.has(hoveredCellId) && (
    <CellPolygon vertices={vertices!} region={regionMap.get(hoveredCellId)!} color="#4da6ff" opacity={0.5} />
  )

  const SelectionHighlights = selectedCellIds && hasPolyData && [...selectedCellIds]
    .filter((id) => regionMap.has(id))
    .map((id) => (
      <CellPolygon key={`sel-${id}`} vertices={vertices!} region={regionMap.get(id)!} color="#f0c040" opacity={0.55} />
    ))

  const programKey = [!!candidatePlates, !!migration, !!lakeLayer, !!cubeLayer].join('-')
  const overlayKey = [programKey, candidatePlates?.texture.uuid, candidatePlates?.opacity,
    migration?.field.uuid, lakeLayer?.texture.uuid, lakeLayer?.opacity, cubeLayer?.cube?.tex.uuid, cubeLayer?.cube?.surface?.tex.uuid,
    cubeLayer?.scalar?.tex.uuid, cubeLayer?.scalar?.smooth, cubeLayer?.scalarOpacity,
    cubeLayer?.water?.texture.uuid, cubeLayer?.categories?.tex.uuid, cubeLayer?.categories?.opacity.toArray().join(','),
    cubeLayer?.nativePlates?.tex.uuid, cubeLayer?.coast, cubeLayer?.relief, cubeLayer?.landsea].join(':')
  function applyOverlays(shader: THREE.WebGLProgramParametersWithUniforms) {
    if (lakeLayer) tintLakeGlobe(shader, lakeLayer)
    if (candidatePlates) tintPlateGlobe(shader, candidatePlates)
    else if (migration) tintGlobe(shader, migration)
    if (cubeLayer) tintCubeGlobe(shader, cubeLayer)
    projectGlobeSurface(shader)
  }

  return (
    <>
      <Stars radius={50} depth={30} count={2000} factor={4} saturation={0} fade speed={0.2} />
      <ambientLight color={lights ? '#b0cfff' : '#ffffff'} intensity={lights ? .165 : dayNight ? .25 : 1.0} />
      {dayNight && (
        <SunLight sunLongitudeDeg={sunLongitudeDeg} solarDeclinationDeg={solarDeclinationDeg} />
      )}

      {/* Planet sphere with pointer events (disabled in clean mode so mouse
          movement over the recorded globe draws no highlight polygons) */}
      <mesh
        raycast={raycastGlobe}
        onAfterRender={() => {
          if (!firstFrameRef.current) return
          firstFrameRef.current = false
          measureFromStart('first-frame')
          onReady?.()
        }}
        onPointerMove={interactive ? (e: any) => {
          // Skip hit-testing while a button is held: this is an OrbitControls
          // rotation/zoom, and updating the hovered cell per pointermove would
          // re-render the whole page every frame during the drag.
          if ((e.nativeEvent as PointerEvent | undefined)?.buttons) return
          // raycastGlobe returns the same sphere coordinates used for shading.
          const uv = e.uv as { x: number; y: number } | undefined
          if (uv) {
            const lon = uv.x * 360 - 180
            const lat = uv.y * 180 - 90
            onCellHover?.(lon, lat)
          }
        } : undefined}
        onPointerDown={interactive ? (e: any) => {
          const native = e.nativeEvent as PointerEvent
          pickStartRef.current = { x: native.clientX, y: native.clientY }
        } : undefined}
        onPointerOut={interactive ? () => onHoverOut?.() : undefined}
        onClick={interactive ? (e: any) => {
          const uv = e.uv as { x: number; y: number } | undefined
          const ctrl = !!(e.nativeEvent as MouseEvent)?.ctrlKey || !!(e.nativeEvent as MouseEvent)?.metaKey
          if (onPickPoint && !ctrl) {
            const native = e.nativeEvent as MouseEvent
            const start = pickStartRef.current
            pickStartRef.current = null
            // OrbitControls also fires a click after a drag; ignore that.
            if (start && Math.hypot(native.clientX - start.x, native.clientY - start.y) > 6) return
            if (!uv) return
            e.stopPropagation()
            const lon = uv.x * 360 - 180
            const lat = uv.y * 180 - 90
            onPickPoint(lon, lat)
            onCellHover?.(lon, lat)
            return
          }
          // Ctrl+click → toggle cell; tap (touch) → select cell.
          const isTouch = (e.nativeEvent as PointerEvent)?.pointerType === 'touch' ||
            (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
          if (!ctrl && !isTouch) return
          e.stopPropagation()
          if (uv) {
            const lon = uv.x * 360 - 180
            const lat = uv.y * 180 - 90
            onCellClick?.(lon, lat, ctrl)
            // A tap fires no pointermove, so refresh the cursor coords too.
            onCellHover?.(lon, lat)
          }
        } : undefined}
        onDoubleClick={interactive ? (e: any) => {
          const uv = e.uv as { x: number; y: number } | undefined
          if (uv) {
            const lon = uv.x * 360 - 180
            const lat = uv.y * 180 - 90
            const ctrl = !!(e.nativeEvent as MouseEvent)?.ctrlKey || !!(e.nativeEvent as MouseEvent)?.metaKey
            onCellClick?.(lon, lat, ctrl)
          }
        } : undefined}
      >
        <sphereGeometry args={[SPHERE_RADIUS, 64, 32]} />
        {texture && (candidatePlates || migration || lakeLayer || cubeLayer) ? (
          dayNight ? <meshStandardMaterial key={overlayKey} map={texture} roughness={0.9} metalness={0.05}
            customProgramCacheKey={() => programKey} onBeforeCompile={applyOverlays} />
            : <meshBasicMaterial key={overlayKey} map={texture} toneMapped={false}
              customProgramCacheKey={() => programKey} onBeforeCompile={applyOverlays} />
        ) : texture && scalePreview && regionDetail ? (
          <GlobeRegionMaterial map={texture} detail={regionDetail} />
        ) : texture ? (
          dayNight ? (
            <meshStandardMaterial map={texture} roughness={0.9} metalness={0.05} onBeforeCompile={projectGlobeSurface} />
          ) : (
            <meshBasicMaterial map={texture} toneMapped={false} onBeforeCompile={projectGlobeSurface} />
          )
        ) : (
          <meshStandardMaterial color="#4488aa" roughness={0.8} metalness={0.1} />
        )}
      </mesh>

      {lights && <primitive object={lights} />}
      {/* Cell polygon highlights */}
      {HoverHighlight}
      {SelectionHighlights}
      {regionBoundary && <RegionOutline boundary={regionBoundary} />}

      {chrome && <Graticule axialTiltDeg={axialTiltDeg} />}
      {chrome && <PolarAxis />}

      {/* Atmosphere shell */}
      <mesh scale={1.015}>
        <sphereGeometry args={[SPHERE_RADIUS, 48, 24]} />
        <meshBasicMaterial color={new THREE.Color(0.4, 0.6, 1.0)} transparent opacity={0.08}
          side={THREE.BackSide} depthWrite={false} />
      </mesh>

      <OrbitControls ref={controlsRef} enableDamping dampingFactor={0.08} enablePan={!scalePreview}
        minDistance={scalePreview ? GLOBE_PREVIEW_MIN_DISTANCE : GLOBE_REGION_ENTRY_DISTANCE} maxDistance={TRANSITION_END_DIST}
        maxPolarAngle={Math.PI} target={[0, 0, 0]}
        zoomSpeed={0.8} autoRotateSpeed={AUTO_ROTATE_SPEED} />
    </>
  )
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export default function GlobeViewer({
  texture, onReady, renderComposite, onTransition, transitionLabel, onZoomInPastMin, planetRadiusKm = 6371,
  onCellHover, onCellClick, onPickPoint, migration, candidatePlates, lakeLayer, cubeLayer, viewResetRevision, onHoverOut, onDistanceChange,
  vertices, regions, hoveredCellId, selectedCellIds, regionBoundary, regionFocus,
  regionMoveRevision, focusPoint, comparing, scalePreview = false, regionFlight, regionDetail,
  sunLongitudeDeg, solarDeclinationDeg, dayNight, lightSites,
  autoSpin = false, axialTiltDeg, chrome = true, interactive = true, frameless = false,
  globeProjectRef, globePointProjectRef,
}: GlobeViewerProps) {
  const { t } = useTranslation('map')
  const resolvedLabel = transitionLabel ?? t('viewer.transitionToStellar')
  const viewerRef = useRef<HTMLDivElement>(null)
  const distanceRef = useRef(TRANSITION_START_DIST - 1)
  const cameraLonLatRef = useRef<LonLat>({ lon: 0, lat: 0 })
  const [progress, setProgress] = useState(0)
  const [zoomInProgress, setZoomInProgress] = useState(0)
  const [previewCenter, setPreviewCenter] = useState<LonLat | null>(null)
  const navigateRef = useRef(false)
  const onZoomInPastMinRef = useRef(onZoomInPastMin)
  onZoomInPastMinRef.current = onZoomInPastMin
  const zoomInOvershootRef = useRef(createOvershootDetector())
  const zoomInDecayTimerRef = useRef<number>(0)

  useEffect(() => {
    const element = viewerRef.current
    if (!element) return
    const minDist = scalePreview ? GLOBE_PREVIEW_MIN_DISTANCE : GLOBE_REGION_ENTRY_DISTANCE
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && distanceRef.current <= minDist + 0.08 && onZoomInPastMinRef.current) {
        const step = zoomInOvershootRef.current.push(Math.abs(event.deltaY))
        setZoomInProgress(step.progress)
        setPreviewCenter({ ...cameraLonLatRef.current })
        if (zoomInDecayTimerRef.current) window.clearTimeout(zoomInDecayTimerRef.current)
        if (step.triggered) {
          onZoomInPastMinRef.current({ ...cameraLonLatRef.current })
          setZoomInProgress(0)
          setPreviewCenter(null)
        } else {
          zoomInDecayTimerRef.current = window.setTimeout(() => {
            setZoomInProgress(0)
            setPreviewCenter(null)
          }, 650)
        }
        return
      }
      zoomInOvershootRef.current.reset()
      setZoomInProgress(0)
      setPreviewCenter(null)
    }
    element.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      element.removeEventListener('wheel', onWheel)
      if (zoomInDecayTimerRef.current) window.clearTimeout(zoomInDecayTimerRef.current)
    }
  }, [scalePreview])

  const previewRegionBoundary = useMemo(() => {
    if (zoomInProgress <= 0 || !previewCenter) return null
    const nextWindow = computeRegionWindowForZoom(previewCenter, planetRadiusKm, REGION_ENTRY_ZOOM)
    return readRegionBoundary(encodeRegionWindow(nextWindow), planetRadiusKm)
  }, [zoomInProgress, previewCenter, planetRadiusKm])

  useEffect(() => {
    const interval = setInterval(() => {
      if (scalePreview && !viewerRef.current?.clientWidth) return
      const dist = distanceRef.current
      onDistanceChange?.(dist)
      if (scalePreview || dist <= TRANSITION_START_DIST) { setProgress(0); return }
      const p = Math.min(1, (dist - TRANSITION_START_DIST) / (TRANSITION_END_DIST - TRANSITION_START_DIST))
      setProgress(p)
      if (p >= 1 && onTransition && !navigateRef.current) {
        navigateRef.current = true
        setTimeout(() => onTransition(), 300)
      }
      if (p < 0.98) navigateRef.current = false
    }, DIST_POLL_MS)
    return () => clearInterval(interval)
  }, [onTransition, onDistanceChange, scalePreview])

  useEffect(() => { setProgress(0); navigateRef.current = false }, [texture])

  return (
    <div ref={viewerRef} className="w-full h-full relative">
      {onTransition && <CrossScaleZoomHint progress={progress} label={resolvedLabel} />}
      {onZoomInPastMin && <CrossScaleZoomHint progress={zoomInProgress} label={t('viewer.transitionToRegion')} />}
      <Suspense fallback={null}>
        <Canvas
          frameloop={texture ? 'always' : 'never'}
          camera={{ position: [0, 0, GLOBE_OVERVIEW_DISTANCE], fov: 40 }}
          gl={{ antialias: true, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1.0 }}
          style={{ background: '#030308', borderRadius: frameless ? 0 : '0.75rem' }}
        >
          <GlobeScene
            texture={texture} onReady={onReady} renderComposite={renderComposite} distanceRef={distanceRef}
            cameraLonLatRef={cameraLonLatRef}
            onCellHover={onCellHover} onCellClick={onCellClick} onPickPoint={onPickPoint} migration={migration} lakeLayer={lakeLayer} cubeLayer={cubeLayer} candidatePlates={candidatePlates}
            viewResetRevision={viewResetRevision}
            onHoverOut={onHoverOut}
            vertices={vertices} regions={regions}
            hoveredCellId={hoveredCellId} selectedCellIds={selectedCellIds}
            regionBoundary={previewRegionBoundary ?? regionBoundary}
            regionFocus={regionFocus}
            regionMoveRevision={regionMoveRevision}
            focusPoint={focusPoint} comparing={comparing}
            scalePreview={scalePreview}
            regionFlight={regionFlight}
            regionDetail={regionDetail}
            sunLongitudeDeg={sunLongitudeDeg} solarDeclinationDeg={solarDeclinationDeg}
            dayNight={dayNight} lightSites={lightSites}
            autoSpin={autoSpin}
            axialTiltDeg={axialTiltDeg} chrome={chrome} interactive={interactive}
            globeProjectRef={globeProjectRef}
            globePointProjectRef={globePointProjectRef}
          />
        </Canvas>
      </Suspense>
    </div>
  )
}
