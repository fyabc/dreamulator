/**
 * StellarSystemViewer — main 3D visualization container.
 *
 * Renders an interactive Three.js scene at **real astronomical proportions**:
 * - All distances in AU (1 scene unit = 1 AU)
 * - Star and planet radii at true scale
 * - Camera frames the system, an orbit with its primary, or a single body
 *
 * Visibility of sub-pixel bodies is handled by Label components
 * (dot + leader line), not by distorting proportions.
 *
 * Uses logarithmicDepthBuffer to handle the enormous near/far ratio
 * (camera at 10 AU viewing objects at 0.00004 AU radius).
 */

import { useState, useMemo, Suspense, useRef, useCallback, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Canvas, useFrame } from '@react-three/fiber'
import { OrbitControls, Stars } from '@react-three/drei'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import StarMesh from './StarMesh'
import { StellarLabels } from './Label'
import { hostStar } from './celestial/surface'
import type { PlanetMaps } from './celestial/clouds'
import PlanetMesh from './PlanetMesh'
import OrbitLine from './OrbitLine'
import HabitableZoneRing from './HabitableZoneRing'
import { overviewUnitsPerKpc } from './cosmicGeometry'
import { cosmicDistance, cosmicView, wheelZoomSpeed, ZOOM_SPEED } from './cosmicZoom'
import CosmicScaleGroups, { type CosmicScale } from './CosmicScaleGroups'
import type { GalaxyNeighborhood } from '../api/client'
import InfoPanel from './InfoPanel'
import ErrorBoundary from '../components/ErrorBoundary'
import CrossScaleZoomHint from '../components/map/CrossScaleZoomHint'
import { CleanModeButton } from '../components/map/CleanModeControls'
import { createOvershootDetector } from './map/crossScaleZoom'
import { computeOrbitalPosition, earthRadiiToAU, orbitalAnomalyDeg, solarRadiiToAU } from './utils/scale'
import {
  followStellarAnchor, orbitFrameDirection, orbitFrameNormal, orbitFrameRadius, stellarCloseUpDistance, stellarFrameDistance, stellarNearPlane,
  STELLAR_DEFAULT_NEAR_AU, STELLAR_MAX_POLAR_ANGLE, type StellarFocusMode,
} from './utils/stellarCamera'
import type { StarData } from './StarMesh'
import type { PlanetData, OrbitalElementsData } from './PlanetMesh'
import type { SelectedBody } from './InfoPanel'
import type { CatalogBody, CatalogStar } from '../api/catalogAdapter'
import type { CVTMesh } from './map/types'

type Vec3 = [number, number, number]

interface CameraFlight {
  frameRadius?: number
  orbitNormal?: THREE.Vector3
  elapsed: number
  /** Duration in seconds; defaults to 0.9 for ordinary target/orbit flights. */
  duration?: number
  /** Close-up flights fly toward the destination body itself (log-distance
   *  anchored on the destination, target rotating to it early) so the body
   *  stays framed and grows smoothly instead of zooming past empty space. */
  closeUpPath?: boolean
  start?: {
    target: THREE.Vector3
    direction: THREE.Vector3
    distance: number
    anchorDirection?: THREE.Vector3
    anchorDistance?: number
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface StellarSystemData {
  name?: string
  stars?: StarData[]
  orbits?: OrbitalElementsData[]
}

interface HabitableZoneData {
  [key: string]: unknown
  habitable_zone?: {
    recent_venus_au?: number
    runaway_greenhouse_au?: number
    max_greenhouse_au?: number
    early_mars_au?: number
  }
  habitable_zone_center_au?: number
  condensation_lines?: {
    rock_line_au?: number
    water_snow_line_au?: number
    co2_ice_line_au?: number
    co_snow_line_au?: number
  }
}

interface StellarSystemViewerProps {
  stellar: StellarSystemData | null | undefined
  planets: PlanetData[] | null | undefined
  habitableZones: HabitableZoneData | null | undefined
  /** Planet ID → terrain texture (equirectangular).  Populated by the page. */
  planetTextures?: Map<string, PlanetMaps>
  focusBodyId?: string
  trackingId?: string
  onRelease: () => void
  focusRequest?: { id: string; mode: StellarFocusMode; nonce: number } | null
  /** Arrive already framed close-up on the focus body (no system-view fly-in). */
  initialCloseUp?: boolean
  /** On-screen planet diameter in CSS px from the previous planet view, used to
   *  keep the apparent size continuous across the route switch. */
  initialDiameterPx?: number
  detailsOpen: boolean
  onCloseDetails: () => void
  /** CVT mesh for the currently selected planet — enables terrain summary in InfoPanel. */
  selectedPlanetCvtMesh?: CVTMesh | null
  /** System-catalog entries by body id — enriches the InfoPanel (orbit/derived fields). */
  bodyCatalog?: Map<string, CatalogBody>
  /** System-catalog entries by star id — enriches the InfoPanel (age/HZ fields). */
  starCatalog?: Map<string, CatalogStar>
  /** Called when the user selects or deselects a body. */
  onSelectionChange?: (body: SelectedBody) => void
  /** Called when the user scrolls in past minDistance on a focused body with map data. */
  onZoomIn?: () => void
  /** Banner label for the wheel zoom-in transition target. */
  zoomInLabel?: string
  galaxyData?: GalaxyNeighborhood | null
  activeScale?: CosmicScale
  scaleRequestNonce?: number
  onScaleChange?: (scale: CosmicScale) => void
  /** Shared sky-ephemeris time in days since the catalog epoch; moves bodies along their orbits. */
  atDays?: number
  /** Clean recording mode: hide bottom status/legend bar and details panel. */
  cleanMode?: boolean
  /** Enter clean view (button rendered inside the main 3D canvas area). */
  onEnterCleanMode?: () => void
  /** Stellarium-style floating icon controls in the bottom-left of the 3D canvas. */
  cornerControls?: React.ReactNode
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildOrbitLookup(orbits: OrbitalElementsData[]): Map<string, OrbitalElementsData> {
  const map = new Map<string, OrbitalElementsData>()
  for (const orbit of orbits) {
    map.set(orbit.body_id, orbit)
  }
  return map
}

/**
 * Resolve absolute 3D positions for all bodies in the system.
 *
 * Handles hierarchical orbits: a moon orbiting a planet has its position
 * computed as planet_position + moon_relative_position.
 * Uses recursive lookup with memoization to resolve chains like
 * star → planet → moon.
 */
function resolvePositions(
  stars: StarData[],
  allBodies: PlanetData[],
  orbitMap: Map<string, OrbitalElementsData>,
  atDays: number = 0,
): Map<string, Vec3> {
  const positions = new Map<string, Vec3>()
  const ORIGIN: Vec3 = [0, 0, 0]

  // Seed star positions
  for (const star of stars) {
    const pos: Vec3 = star.position
      ? [star.position.x, star.position.y, star.position.z]
      : ORIGIN
    positions.set(star.id, pos)
  }

  /** Recursively resolve a body's absolute position. */
  function resolve(bodyId: string, visited: Set<string>): Vec3 {
    const cached = positions.get(bodyId)
    if (cached) return cached

    // Guard against circular references
    if (visited.has(bodyId)) return ORIGIN
    visited.add(bodyId)

    const orbit = orbitMap.get(bodyId)
    if (!orbit) return ORIGIN

    // Recursively resolve parent position first
    const parentPos = resolve(orbit.parent_id, visited)
    const relative = computeOrbitalPosition(orbit, orbitalAnomalyDeg(orbit.period_days, atDays))
    const abs: Vec3 = [
      parentPos[0] + relative[0],
      parentPos[1] + relative[1],
      parentPos[2] + relative[2],
    ]
    positions.set(bodyId, abs)
    return abs
  }

  // Resolve each body (recursion handles parent-first ordering)
  for (const body of allBodies) {
    resolve(body.id, new Set())
  }

  return positions
}

function resolveHZ(hz: HabitableZoneData | null | undefined): HabitableZoneData | null {
  if (!hz) return null
  if (hz.habitable_zone) return hz
  const stars = (hz as Record<string, unknown>).stars
  if (Array.isArray(stars) && stars.length > 0) return stars[0] as HabitableZoneData
  return null
}

/**
 * Compute a good initial camera distance based on the outermost planet orbit.
 */
function computeInitialCameraDistance(
  orbits: OrbitalElementsData[],
): number {
  if (orbits.length === 0) return 3
  const maxAU = Math.max(...orbits.map((o) => o.semi_major_axis_au))
  return Math.max(2, maxAU * 2.2)
}

/**
 * Build a map of body_id → number of satellites orbiting it.
 */
function buildSatelliteCountMap(orbits: OrbitalElementsData[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const orbit of orbits) {
    const count = map.get(orbit.parent_id) ?? 0
    map.set(orbit.parent_id, count + 1)
  }
  return map
}

/**
 * Angular size threshold (radians) below which a child body's label is hidden.
 *
 * When a moon's orbit subtends less than this angle from the camera,
 * its label overlaps the parent's label and is suppressed.
 * ~0.04 rad ≈ 2.3° ≈ 4% of a 50° FOV viewport.
 */
const DECLUTTER_THRESHOLD = 0.04

// ---------------------------------------------------------------------------
// Scale display — shows current view distance in AU
// ---------------------------------------------------------------------------

function formatCameraDistance(distance: number) {
  if (distance > 1) return `${distance.toFixed(2)} AU`
  if (distance > 0.001) return `${(distance * 1000).toFixed(1)} × 10⁻³ AU`
  return `${(distance * 149_597_870.7).toFixed(0)} km`
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

function Scene({
  stellar,
  allBodies,
  positionMap,
  atDays,
  satelliteCountMap,
  orbitMap,
  habitableZones,
  planetTextures,
  selected,
  selectedRadius,
  onSelect,
  controlsRef,
  onViewDistance,
  trackingId,
  focusRequest,
  onRelease,
  anchorRadius,
  hasNeighborhood,
  displayScale,
  initialFocus,
  activeScale,
}: {
  stellar: StellarSystemData | null | undefined
  allBodies: PlanetData[]
  positionMap: Map<string, Vec3>
  atDays: number
  satelliteCountMap: Map<string, number>
  orbitMap: Map<string, OrbitalElementsData>
  habitableZones: HabitableZoneData | null | undefined
  planetTextures?: Map<string, PlanetMaps>
  selected: SelectedBody
  selectedRadius: number
  onSelect: (body: SelectedBody) => void
  controlsRef: React.MutableRefObject<OrbitControlsImpl | null>
  onViewDistance: (distance: number) => void
  trackingId?: string
  anchorRadius: number
  hasNeighborhood: boolean
  displayScale: CosmicScale
  focusRequest: StellarSystemViewerProps['focusRequest']
  onRelease: () => void
  initialFocus: { radiusAU: number; diameterPx?: number } | null
  activeScale: CosmicScale
}) {
  const orbits = stellar?.orbits ?? []
  const hzData = useMemo(() => resolveHZ(habitableZones), [habitableZones])
  const hzOrigin = stellar?.stars?.find(star => star.id === hzData?.id)?.position
  const selectedId = selected?.data.id
  const selectedPosition = useMemo(() => {
    const position = selectedId && positionMap.get(selectedId)
    return position ? new THREE.Vector3(...position) : null
  }, [positionMap, selectedId])
  const [orbitHidden, setOrbitHidden] = useState(Boolean(initialFocus))
  const flightRef = useRef<CameraFlight | null>(null)
  const pivotRadiusRef = useRef<number | null>(null)
  const gesturePivot = useRef<THREE.Vector3 | null>(null)
  const lastRequest = useRef<string | null>(null)
  const requestKey = JSON.stringify([selectedId, trackingId, focusRequest?.mode, focusRequest?.nonce])
  const released = useRef(false)
  const anchor = useMemo(() => {
    if (activeScale !== 'system' || !trackingId) return null
    if (trackingId === selectedId) return selectedPosition
    const point = positionMap.get(trackingId)
    return point ? new THREE.Vector3(...point) : null
  }, [activeScale, trackingId, selectedId, selectedPosition, positionMap])
  const lastSize = useRef({ id: selectedId, radius: selectedRadius })

  // Label decluttering — hide child labels when angular size is too small
  const [labelVisibility, setLabelVisibility] = useState<Record<string, boolean>>({})
  const prevVisRef = useRef<string>('')
  useFrame(({ camera }) => {
    const next: Record<string, boolean> = {}
    for (const body of allBodies) {
      const orbit = orbitMap.get(body.id)
      if (!orbit) {
        next[body.id] = true
        continue
      }
      const parentPos = positionMap.get(orbit.parent_id)
      if (!parentPos) {
        next[body.id] = true
        continue
      }
      const camPos = camera.position
      const camDist = Math.sqrt(
        (camPos.x - parentPos[0]) ** 2 +
        (camPos.y - parentPos[1]) ** 2 +
        (camPos.z - parentPos[2]) ** 2,
      )
      const angularSize = orbit.semi_major_axis_au / Math.max(camDist, 0.001)
      next[body.id] = angularSize >= DECLUTTER_THRESHOLD
    }
    // Only setState when visibility actually changed (avoids per-frame re-renders)
    const key = JSON.stringify(next)
    if (key !== prevVisRef.current) {
      prevVisRef.current = key
      setLabelVisibility(next)
    }
  })

  useFrame(({ camera, size }, delta) => {
    const controls = controlsRef.current
    if (!controls || !(camera instanceof THREE.PerspectiveCamera)) return

    // Only a user request starts a flight. A new ephemeris sample moves its
    // destination without resetting elapsed time or re-framing the camera.
    if (!anchor) {
      gesturePivot.current = null
      flightRef.current = null
      if (!trackingId) lastRequest.current = requestKey
    } else if (lastRequest.current !== requestKey) {
      const arrive = lastRequest.current === null && initialFocus && !focusRequest
      if (arrive && (size.width <= 0 || size.height <= 0)) return
      lastRequest.current = requestKey
      released.current = false
      gesturePivot.current = null
      pivotRadiusRef.current = anchorRadius > 0 ? anchorRadius : null
      if (arrive) {
        const aspect = size.width / size.height
        const diameterFraction = initialFocus.diameterPx
          ? THREE.MathUtils.clamp(initialFocus.diameterPx / size.height, 0.06, 1.7)
          : null
        let distance: number
        if (diameterFraction != null && initialFocus.radiusAU > 0) {
          const tanAlpha = diameterFraction * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)
          distance = initialFocus.radiusAU / Math.sin(Math.atan(tanAlpha))
        } else if (initialFocus.radiusAU > 0) {
          distance = stellarCloseUpDistance(initialFocus.radiusAU, camera.fov, aspect)
        } else {
          distance = Math.max(camera.position.distanceTo(controls.target), 0.005)
        }
        const direction = camera.position.clone().normalize()
        if (direction.lengthSq() < 1e-12) direction.set(0, 0, 1)
        controls.minDistance = pivotRadiusRef.current == null ? 0.005 : pivotRadiusRef.current * 1.5
        controls.target.copy(anchor)
        camera.position.copy(anchor).addScaledVector(direction, distance)
        camera.lookAt(anchor)
        controls.update()
      } else {
        const orbit = selectedId && focusRequest?.mode === 'orbit' ? orbitMap.get(selectedId) : null
        const closeUp = focusRequest?.mode === 'close-up'
        flightRef.current = orbit ? {
          frameRadius: orbitFrameRadius(orbit, selectedRadius, anchorRadius),
          orbitNormal: orbitFrameNormal(orbit),
          elapsed: 0,
        } : {
          frameRadius: closeUp && selectedRadius > 0 ? selectedRadius : undefined,
          closeUpPath: closeUp,
          duration: closeUp ? 1.5 : 0.9,
          elapsed: 0,
        }
      }
    } else if (gesturePivot.current && !gesturePivot.current.equals(controls.target)) {
      gesturePivot.current = null
      released.current = true
      onRelease()
    }
    if (anchor && !released.current && !flightRef.current) {
      followStellarAnchor(camera.position, controls.target, anchor)
    }

    // A radius edit must not put the close-up camera inside the body. Preserve
    // the viewing direction and small size changes, and leave orbit framing alone.
    const previous = lastSize.current
    if (previous.id !== selectedId || previous.radius !== selectedRadius) {
      lastSize.current = { id: selectedId, radius: selectedRadius }
      if (anchor && trackingId === selectedId && previous.id === selectedId && previous.radius > 0 && selectedRadius > 0 &&
          pivotRadiusRef.current === previous.radius) {
        pivotRadiusRef.current = selectedRadius
        const pending = flightRef.current
        if (pending?.closeUpPath) pending.frameRadius = selectedRadius
        if (!pending && selectedPosition && controls.target.distanceTo(selectedPosition) < previous.radius) {
          const offset = camera.position.clone().sub(controls.target)
          const distance = offset.length()
          const fit = stellarFrameDistance(selectedRadius, camera.fov, camera.aspect)
          const close = stellarCloseUpDistance(selectedRadius, camera.fov, camera.aspect)
          const wasClose = distance <= 2 * stellarCloseUpDistance(previous.radius, camera.fov, camera.aspect)
          const next = wasClose ? THREE.MathUtils.clamp(distance, fit, 2 * close) : Math.max(distance, fit)
          camera.position.copy(controls.target).add(offset.setLength(next))
        }
      }
    }
    const pivotRadius = pivotRadiusRef.current
    controls.minDistance = pivotRadius == null ? 0.005 : pivotRadius * 1.5
    const flight = flightRef.current
    if (flight && anchor) {
      const duration = flight.duration ?? 0.9
      // Clamp first-frame/lag spikes (shader compilation, background tab) so a
      // flight is never skipped in a single frame.
      const dt = Math.min(Math.max(delta, 0), 0.05)
      const destination = anchor
      const start = flight.start ??= flight.closeUpPath
        ? (() => {
            const position = camera.position.clone()
            const offset = position.clone().sub(destination)
            const anchorDistance = offset.length()
            const anchorDirection = anchorDistance > 1e-12
              ? offset.clone().divideScalar(anchorDistance)
              : camera.position.clone().sub(controls.target).normalize()
            return {
              target: controls.target.clone(),
              direction: anchorDirection.clone(),
              distance: Math.max(anchorDistance, controls.minDistance),
              anchorDirection,
              anchorDistance: Math.max(anchorDistance, controls.minDistance),
            }
          })()
        : {
            target: controls.target.clone(),
            direction: camera.position.clone().sub(controls.target).normalize(),
            distance: Math.max(camera.position.distanceTo(controls.target), controls.minDistance),
          }
      const frameDistance = flight.frameRadius == null
        ? start.distance
        : flight.orbitNormal ? stellarFrameDistance(flight.frameRadius, camera.fov, camera.aspect)
        : stellarCloseUpDistance(flight.frameRadius, camera.fov, camera.aspect)
      flight.elapsed += dt
      const progress = THREE.MathUtils.smoothstep(flight.elapsed, 0, duration)
      if (flight.closeUpPath) {
        const dir = start.anchorDirection ?? start.direction
        const d0 = Math.max(start.anchorDistance ?? start.distance, 1e-12)
        const distance = Math.exp(THREE.MathUtils.lerp(Math.log(d0), Math.log(Math.max(frameDistance, 1e-12)), progress))
        // Turn toward the destination body early, then keep it centred while
        // exponential distance easing pulls the camera in smoothly.
        const aim = THREE.MathUtils.smoothstep(progress, 0, 0.4)
        controls.target.lerpVectors(start.target, destination, aim)
        camera.position.copy(destination).addScaledVector(dir, distance)
      } else {
        const destinationDirection = flight.orbitNormal ? orbitFrameDirection(start.direction, flight.orbitNormal) : start.direction
        const distance = Math.exp(THREE.MathUtils.lerp(Math.log(start.distance), Math.log(frameDistance), progress))
        const direction = start.direction.clone().lerp(destinationDirection, progress).normalize()
        controls.target.lerpVectors(start.target, destination, progress)
        camera.position.copy(controls.target).addScaledVector(direction, distance)
      }
      camera.lookAt(controls.target)
      if (progress === 1) flightRef.current = null
    }

    gesturePivot.current?.copy(controls.target)
    const distance = camera.position.distanceTo(controls.target)
    const near = stellarNearPlane(distance)
    if (Math.abs(near - camera.near) > camera.near * 0.1) {
      camera.near = near
      camera.updateProjectionMatrix()
    }
    const hideOrbit = selectedPosition != null && selectedRadius > 0 &&
      camera.position.distanceTo(selectedPosition) <= stellarCloseUpDistance(selectedRadius, camera.fov, camera.aspect) * 1.1
    if (orbitHidden !== hideOrbit) setOrbitHidden(hideOrbit)
    onViewDistance(distance)
  })

  const stopFlight = useCallback(() => {
    flightRef.current = null
    // OrbitControls also fires start for wheel and rotation. Only a moved pivot is a pan.
    if (activeScale === 'system' && trackingId && !gesturePivot.current) {
      gesturePivot.current = controlsRef.current?.target.clone() ?? null
    }
  }, [activeScale, controlsRef, trackingId])
  const systemGroupRef = useRef<THREE.Group | null>(null)
  useFrame(({ camera }) => {
    const g = systemGroupRef.current
    if (!g) return
    const target = controlsRef.current?.target ?? new THREE.Vector3()
    const dist = camera.position.distanceTo(target)
    const fade = hasNeighborhood ? cosmicView(dist).near : 0
    g.visible = fade < 1
    g.scale.setScalar(1 - 0.99 * fade)
    // During the system fade, collapse around the tracked object so that its
    // rendered centre and the controls' pivot still coincide.
    g.position.copy(target).multiplyScalar(activeScale === 'system' && trackingId ? 1 - g.scale.x : 0)
  })

  return (
    <>
      {/* Minimal ambient — space is dark */}
      <ambientLight intensity={0.08} />

      {/* Background star field (far beyond the 4500-unit galaxy view) */}
      <Stars
        radius={8000}
        depth={3000}
        count={4000}
        factor={160}
        saturation={0.15}
        fade
        speed={0.3}
      />

      <group ref={systemGroupRef}>
      <StellarLabels>
      {/* Stars */}
      {stellar?.stars?.map((star) => (
        <StarMesh
          key={star.id}
          star={star}
          labelVisible={displayScale === 'system'}
          onSelect={(s) => onSelect({ type: 'star', data: s })}
          isSelected={selected?.type === 'star' && selected.data.id === star.id}
        />
      ))}

      {/* Orbit lines (real AU) — translated to parent body position */}
      {orbits.map((orbit) => {
        const highlighted = selectedId === orbit.body_id
        if (highlighted && orbitHidden) return null
        const parentPos = positionMap.get(orbit.parent_id) ?? null
        return (
          <group key={orbit.body_id}>
            {orbit.comparison && <OrbitLine orbit={orbit.comparison} parentPosition={parentPos} comparison />}
            <OrbitLine orbit={orbit} parentPosition={parentPos} highlighted={highlighted || !!orbit.comparison} />
          </group>
        )
      })}

      {/* All bodies (planets + moons + asteroids) */}
      {allBodies.map((body) => (
        <PlanetMesh
          key={body.id}
          planet={body}
          atDays={atDays}
          starPosition={positionMap.get(hostStar(body.orbits, orbitMap) ?? '')}
          position={positionMap.get(body.id) ?? [1, 0, 0]}
          terrainTexture={planetTextures?.get(body.id)?.terrain}
          cloudTexture={planetTextures?.get(body.id)?.clouds}
          labelVisible={displayScale === 'system' && (selectedId === body.id || (labelVisibility[body.id] ?? true))}
          satelliteCount={satelliteCountMap.get(body.id) ?? 0}
          onSelect={(p) => onSelect({ type: 'planet', data: p })}
          isSelected={selected?.type === 'planet' && selected.data.id === body.id}
        />
      ))}

      {/* Habitable zone */}
      {hzData && <group position={[hzOrigin?.x ?? 0, hzOrigin?.y ?? 0, hzOrigin?.z ?? 0]}>
        <HabitableZoneRing data={hzData} />
      </group>}
      </StellarLabels>
      </group>

      {/* Camera controls — extreme zoom range for real scale */}
      <OrbitControls
        ref={controlsRef}
        makeDefault
        enableDamping
        dampingFactor={0.08}
        minDistance={0.005}
        maxDistance={4500}
        maxPolarAngle={STELLAR_MAX_POLAR_ANGLE}
        zoomSpeed={ZOOM_SPEED}
        onStart={stopFlight}
      />
    </>
  )
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export default function StellarSystemViewer({
  stellar,
  planets,
  habitableZones,
  planetTextures,
  focusBodyId,
  trackingId,
  onRelease,
  focusRequest,
  initialCloseUp = false,
  initialDiameterPx,
  detailsOpen,
  onCloseDetails,
  selectedPlanetCvtMesh,
  bodyCatalog,
  starCatalog,
  onSelectionChange,
  onZoomIn,
  zoomInLabel,
  galaxyData,
  atDays = 0,
  activeScale = 'system',
  scaleRequestNonce = 0,
  onScaleChange,
  cleanMode = false,
  onEnterCleanMode,
  cornerControls,
}: StellarSystemViewerProps) {
  const { t } = useTranslation('map')
  const canvasWrapRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<OrbitControlsImpl | null>(null)
  const [readout, setReadout] = useState({ label: '', hint: 'scaleHint', scale: activeScale })
  const lastDistanceLabel = useRef('')
  const [zoomInProgress, setZoomInProgress] = useState(0)
  const onZoomInRef = useRef(onZoomIn)
  onZoomInRef.current = onZoomIn
  const zoomInOvershootRef = useRef(createOvershootDetector())
  const zoomInDecayTimerRef = useRef<number>(0)

  useEffect(() => {
    const element = canvasWrapRef.current
    if (!element) return
    // OrbitControls reads only the sign of deltaY. Set this event's logarithmic
    // step before its canvas handler and restore the pinch speed afterwards.
    const prepareWheel = (event: WheelEvent) => {
      const controls = controlsRef.current
      if (controls && galaxyData) {
        controls.zoomSpeed = wheelZoomSpeed(controls.getDistance(), event.deltaY, event.deltaMode)
      }
    }
    const onWheel = (event: WheelEvent) => {
      const controls = controlsRef.current
      if (controls) controls.zoomSpeed = ZOOM_SPEED
      if (!controls || !onZoomInRef.current) return
      const dist = controls.getDistance()
      const minDist = Math.max(controls.minDistance, 1e-6)
      if (event.deltaY < 0 && dist <= minDist * 1.15) {
        const step = zoomInOvershootRef.current.push(Math.abs(event.deltaY))
        setZoomInProgress(step.progress)
        if (zoomInDecayTimerRef.current) window.clearTimeout(zoomInDecayTimerRef.current)
        if (step.triggered) {
          onZoomInRef.current()
          setZoomInProgress(0)
        } else {
          zoomInDecayTimerRef.current = window.setTimeout(() => setZoomInProgress(0), 650)
        }
        return
      }
      zoomInOvershootRef.current.reset()
      setZoomInProgress(0)
    }
    element.addEventListener('wheel', prepareWheel, { capture: true, passive: true })
    element.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      element.removeEventListener('wheel', prepareWheel, true)
      element.removeEventListener('wheel', onWheel)
      if (zoomInDecayTimerRef.current) window.clearTimeout(zoomInDecayTimerRef.current)
    }
  }, [galaxyData])

  // The page passes the catalog's merged body list (stellar.yaml +
  // planets.yaml joined server-side, planets.yaml taking priority for shared
  // fields) — no client-side merging/dedup needed anymore.
  const allBodies = useMemo(() => planets ?? [], [planets])
  const selectedPlanet = allBodies.find((body) => body.id === focusBodyId)
  const selectedStar = stellar?.stars?.find((star) => star.id === focusBodyId)
  const selected: SelectedBody = selectedPlanet ? { type: 'planet', data: selectedPlanet }
    : selectedStar ? { type: 'star', data: selectedStar } : null

  const orbits = stellar?.orbits ?? []
  const orbitMap = useMemo(() => buildOrbitLookup(orbits), [orbits])
  const satelliteCountMap = useMemo(() => buildSatelliteCountMap(orbits), [orbits])
  const positionMap = useMemo(
    () => resolvePositions(stellar?.stars ?? [], allBodies, orbitMap, atDays),
    [stellar?.stars, allBodies, orbitMap, atDays],
  )
  const initialDist = useMemo(() => computeInitialCameraDistance(orbits), [orbits])

  const unitsPerKpc = galaxyData ? overviewUnitsPerKpc(galaxyData) : null
  const handleViewDistance = useCallback((distance: number) => {
    const view = unitsPerKpc ? cosmicView(distance) : null
    const hint = view?.transition ? 'transitionScale' : view?.scale === 'galaxy' ? 'galaxyScale'
      : view?.scale === 'neighborhood' ? 'neighborScale' : 'scaleHint'
    const label = unitsPerKpc && view?.near ? cosmicDistance(distance, unitsPerKpc) : formatCameraDistance(distance)
    const key = view?.scale + hint + label
    if (key !== lastDistanceLabel.current) {
      lastDistanceLabel.current = key
      setReadout({ hint, label, scale: view?.scale ?? 'system' })
    }
  }, [unitsPerKpc])

  const bodyRadiusAU = useCallback((id: string) => {
    const body = allBodies.find((candidate) => candidate.id === id)
    if (body) return earthRadiiToAU(body.radius)
    const star = stellar?.stars?.find((candidate) => candidate.id === id)
    return star ? solarRadiiToAU(star.derived?.computed_radius ?? star.radius ?? 0) : 0
  }, [allBodies, stellar?.stars])

  const initialFocus = useMemo(() => {
    if (!initialCloseUp || !focusBodyId) return null
    return { radiusAU: bodyRadiusAU(focusBodyId), diameterPx: initialDiameterPx }
  }, [initialCloseUp, focusBodyId, bodyRadiusAU, initialDiameterPx])

  // InfoPanel enrichment: catalog entries + orbit-derived context
  const selectedCatalogBody =
    selected?.type === 'planet' ? bodyCatalog?.get(selected.data.id) : undefined
  const selectedCatalogStar =
    selected?.type === 'star' ? starCatalog?.get(selected.data.id) : undefined
  const selectedOrbit = selected ? orbitMap.get(selected.data.id) : undefined
  const selectedParentName = selectedOrbit
    ? bodyCatalog?.get(selectedOrbit.parent_id)?.name ??
      starCatalog?.get(selectedOrbit.parent_id)?.name
    : undefined
  const selectedSatelliteCount = selected
    ? satelliteCountMap.get(selected.data.id) ?? 0
    : 0

  if (!stellar?.stars?.length) {
    return (
      <div className="glass-panel p-8 text-center text-gray-400">
        {t('viewer.noData')}
      </div>
    )
  }

  const distLabel = readout.label || (initialFocus ? '' : formatCameraDistance(Math.hypot(initialDist, initialDist * 0.4)))
  const showLegend = readout.hint === 'scaleHint' && !!resolveHZ(habitableZones)

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="relative min-h-0 flex-1 bg-[#030308]">
        <ErrorBoundary message={t('viewer.renderError')}>
          <div ref={canvasWrapRef} className="relative h-full w-full">
          {onZoomIn && <CrossScaleZoomHint label={zoomInLabel ?? t('viewer.transitionToGlobe')} progress={zoomInProgress} />}
          <Suspense
            fallback={
              <div className="flex items-center justify-center h-full text-gray-300">
                {t('viewer.loading')}
              </div>
            }
          >
            <Canvas
              className="isolate"
              camera={{
                position: [0, initialDist * 0.4, initialDist],
                fov: 50,
                near: STELLAR_DEFAULT_NEAR_AU,
                far: 20000,
              }}
              gl={{
                logarithmicDepthBuffer: true,
                antialias: true,
                toneMapping: THREE.ACESFilmicToneMapping,
                toneMappingExposure: 1.2,
              }}
              onPointerMissed={event => { if (event.button === 0) onSelectionChange?.(null) }}
            >
              <Scene
                stellar={stellar}
                allBodies={allBodies}
                positionMap={positionMap}
                atDays={atDays}
                satelliteCountMap={satelliteCountMap}
                orbitMap={orbitMap}
                habitableZones={habitableZones}
                planetTextures={planetTextures}
                selected={selected}
                selectedRadius={focusBodyId ? bodyRadiusAU(focusBodyId) : 0}
                onSelect={(body) => onSelectionChange?.(body)}
                controlsRef={controlsRef}
                onViewDistance={handleViewDistance}
                trackingId={trackingId}
                hasNeighborhood={!!galaxyData}
                displayScale={readout.scale}
                anchorRadius={trackingId ? bodyRadiusAU(trackingId) : 0}
                focusRequest={focusRequest}
                onRelease={onRelease}
                initialFocus={initialFocus}
                activeScale={activeScale}
              />
              {galaxyData && onScaleChange && (
                <CosmicScaleGroups
                  data={galaxyData}
                  displayScale={readout.scale}
                  keepSystemTarget={!!trackingId}
                  activeScale={activeScale}
                  scaleRequestNonce={scaleRequestNonce}
                  onScaleChange={onScaleChange}
                  controlsRef={controlsRef}
                />
              )}
            </Canvas>
          </Suspense>
          </div>
        </ErrorBoundary>
        {detailsOpen && <InfoPanel
          key={selected?.data.id}
          selected={selected}
          onClose={onCloseDetails}
          cvtMesh={selectedPlanetCvtMesh}
          catalogBody={selectedCatalogBody}
          catalogStar={selectedCatalogStar}
          parentName={selectedParentName}
          satelliteCount={selectedSatelliteCount}
        />}
        {!cleanMode && cornerControls && (
          <div className="absolute bottom-3 left-3 z-30 flex items-center gap-2">
            {cornerControls}
          </div>
        )}
        {!cleanMode && onEnterCleanMode && (
          <div className="absolute bottom-3 right-3 z-30">
            <CleanModeButton onEnter={onEnterCleanMode} />
          </div>
        )}
      </div>
      {!cleanMode && (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-space-border bg-space-bg px-3 py-2 text-xs text-gray-300 sm:px-5">
        <span className="font-semibold text-gray-100">{t(`viewer.${readout.hint}`)}</span>
        <span className="tabular-nums">{t('viewer.distance')} {readout.hint === 'transitionScale' ? '≈ ' : ''}{distLabel}</span>
        {showLegend && <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:ml-auto">
          <li className="flex items-center gap-1.5"><span className="h-1.5 w-3 rounded-sm bg-green-500/60" />{t('viewer.habitableZone')}</li>
          <li className="flex items-center gap-1.5"><span className="w-3 border-t border-dashed border-green-400" />{t('viewer.habitableZoneOptimistic')}</li>
          <li className="flex items-center gap-1.5"><span className="w-3 border-t border-dashed border-blue-400" />{t('viewer.snowLine')}</li>
        </ul>}
      </div>
      )}
    </div>
  )
}
