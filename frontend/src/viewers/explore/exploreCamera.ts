/**
 * Four-regime explore camera, split into an OBSERVER and a CAMERA RIG.
 *
 * Observer: where the player is and which way they face — a planet-fixed point
 * (lon/lat radians), the terrain height under it, an absolute eye/position height
 * and view heading/pitch. Authoritative in ground and fly (first person), and the
 * orbit target point in orbit mode.
 *
 * Rig: how the camera is mounted for the current regime:
 *   ground — first person at the observer (eye height + jump lift);
 *   fly    — first person at the observer's free altitude (hover jet);
 *   orbit  — third person orbit around the observer point (radius/azimuth/elevation);
 *   space  — Cesium's native globe camera.
 * Mode switches only change the rig (and, where needed, the observer's altitude)
 * while keeping the view direction, so switching never spins or jumps the view.
 */

import {
  Cartesian3, Cartographic, Cartesian2, Math as CesiumMath, Matrix4, Transforms, type Viewer,
} from 'cesium'

/** space = globe orbit (native); orbit = aerial orbit around a ground point;
 *  ground = walking at eye level; fly = persistent hover (jet on) with
 *  ground-like controls but faster. */
export type ExploreRegime = 'space' | 'orbit' | 'ground' | 'fly'

export interface ExploreCameraCommand {
  action: 'land' | 'takeOff' | 'switchView'
  seq: number
}

const SPACE_ENTER_M = 2_000_000
const SPACE_EXIT_M = 1_500_000
/** Orbit→space: wheeling out past this orbit radius (camera-to-target distance)
 *  enters space regardless of view elevation; space→orbit uses camera height
 *  below SPACE_EXIT_M around the retained observer. */
const ORBIT_TO_SPACE_M = 2_000_000
const GROUND_ENTER_M = 25
/** Shared hover height: double-tap raises the eye to this AGL, and holding Space
 *  past this AGL on the ground switches to persistent fly (below it, a jump). */
const FLY_HOVER_M = 5
/** Orbit→fly at or below this AGL. Hover never auto-enters orbit: switching
 *  to orbit from hover/ground is an explicit V / top-bar action so mountain
 *  flight is not interrupted by terrain-relative AGL changes. */
const ORBIT_TO_FLY_M = 140
const GROUND_LAND_M = 2
/** Entering orbit from low altitude lifts to at least this AGL. */
const ORBIT_LIFTOFF_M = 160
const EYE_M = 1.7
const WALK_MPS = 12
const FLY_MPS = 40
/** Flight speed grows with AGL: +FLY_MPS per FLY_SPEED_ALT_M of height, capped. */
const FLY_SPEED_ALT_M = 200
const FLY_MAX_MPS = 2000
const MIN_ORBIT_RADIUS_M = 8
const MAX_ORBIT_RADIUS_M = 3_000_000
const GROUND_MIN_FOV = CesiumMath.toRadians(20)
/** Ground/fly lens range: the wheel only zooms the view, never height or regime. */
const GROUND_MAX_FOV = CesiumMath.toRadians(100)
/** Ground/hover look pitch range; the upper bound stops just short of the zenith.
 *  Cesium uses pitch > 0 for looking up. */
const GROUND_PITCH_MIN = -1.45
const GROUND_PITCH_MAX = CesiumMath.toRadians(89)
const JUMP_MPS = 6
const GRAVITY_MPS2 = 18
const RISE_MPS = 30
const SPACE_TAP_MS = 200
const SPACE_DOUBLE_MS = 300
const SPACE_HOLD_MS = 200
const BLEND_S = 0.4

interface OrbitState {
  radius: number
  azimuth: number
  elevation: number
  targetRadius: number | null
  targetObs: { lon: number; lat: number; surfaceM: number } | null
}

/** Destination camera pose for a command flight. */
interface FlightTarget {
  lon: number
  lat: number
  /** Camera height above the destination surface (or absolute ellipsoid height
   *  when the destination is space and its surface base is 0). */
  heightAboveM: number
  heading: number
  pitch: number
  /** Destination regime class; orbit/ground targets fly the phased command
   *  path (climb → travel → descend → approach), space keeps the sweep. */
  kind: 'ground' | 'orbit' | 'space'
}

/** Active command flight (custom path, see updateFlight / flightPose). */
interface FlightState {
  start: {
    lon: number
    lat: number
    heightM: number
    heading: number
    pitch: number
  }
  target: FlightTarget
  /** Destination surface height for the frame (smoothed toward surfaceTargetM). */
  surfaceM: number
  /** Latest sampled destination surface height. */
  surfaceTargetM: number
  style: 'descend' | 'sweep'
  flare: boolean
  /** First fraction of the timeline spent climbing vertically at the start to
   *  the cruise altitude (0 when the start is already at/above cruise). */
  climbDur: number
  /** End of the align/travel phase (climb + horizontal travel). */
  alignFrac: number
  /** Absolute cruise altitude used while crossing horizontally. */
  cruiseM: number
  /** Smoothed destination pitch; async slope probing updates target.pitch and
   *  this eases toward it without jolting the path. */
  livePitch: number
  /** Start of the final approach: a point behind the target along the view
   *  heading, where the descent ends and the camera flies forward to the target
   *  while tilting to the target pitch (preloads the view ahead). */
  approachLon: number
  approachLat: number
  duration: number
  elapsed: number
  /** Wall seconds spent in the slowed final approach while tiles load. */
  extraWall: number
  /** Seconds the globe has continuously reported tilesLoaded (debounces the
   *  adaptive slowdown release). */
  readyWall: number
  /** Smoothed time-rate applied to the flight clock. */
  rate: number
  done: (surfaceM: number) => void
}

/** Ground landing flare: altitude above the target surface where the descent
 *  stops looking straight down and tilts up to the horizon. */
const FLARE_AGL_M = 120
const FLARE_START_FRAC = 0.55
/** Third-person orbit cameras keep at least this clearance above terrain at
 *  the camera position (prevents orbiting into a hillside when entering from a
 *  slope or dragging the orbit across ridges). */
const ORBIT_CLEARANCE_M = 30
const ORBIT_TERRAIN_SAMPLE_MS = 20
/** Short horizontal hops stay local; longer command flights climb above the
 *  world's terrain ceiling before crossing it. */
const LOCAL_TRAVEL_M = 2500
const CRUISE_CLEARANCE_M = 300
/** Auto-landing look direction: face the horizon on flat ground, and tilt up
 *  enough above the local forward slope to keep sky in view on hillsides. */
const LAND_PITCH_MARGIN = CesiumMath.toRadians(3)
const LAND_MIN_PITCH = CesiumMath.toRadians(3)
const LAND_MAX_PITCH = CesiumMath.toRadians(30)
const LAND_PROBE_M = 45

/** Observer = player position + view direction (see file header). */
interface Observer {
  /** Geodetic position of the player/target point, radians. */
  lon: number
  lat: number
  /** Terrain/sea-level height under the observer point, metres. */
  surfaceM: number
  /** Absolute ellipsoid height of the observer's eye/position, metres. */
  elevM: number
  /** View yaw (clockwise from north) and pitch (negative = down), radians. */
  heading: number
  pitch: number
}

export class ExploreCameraController {
  regime: ExploreRegime = 'space'
  pivotLatLon: { lat: number; lon: number } | null = null
  lastStepM = 0
  eyeM = EYE_M
  /** Height above the local terrain (m), for the top-bar readout. */
  aglM = 0
  private viewer: Viewer
  private canvas: HTMLCanvasElement
  private obs: Observer = {
    lon: 0, lat: 0, surfaceM: 0, elevM: EYE_M, heading: 0, pitch: -Math.PI / 3,
  }
  private orbit: OrbitState | null = null
  private groundLift = 0
  private groundVel = 0
  private jumping = false
  private spaceHeld = false
  private spaceDownAt = 0
  private lastSpaceTapAt = 0
  private jumpTimer: ReturnType<typeof setTimeout> | null = null
  private baseFov = CesiumMath.toRadians(60)
  private keys = new Set<string>()
  private stickForward = 0
  private stickRight = 0
  private touchLift = 0
  private pointers = new Map<number, { x: number; y: number; pan: boolean; touch: boolean }>()
  private pinch: { x: number; y: number; span: number } | null = null
  private pinchMoved = false
  private groundEntryPending = false
  /** Whether obs holds a real observer anchor (set by ground/fly/orbit, cleared
   *  by a space jump); lets orbit and space keep the same observer. */
  private hasObserver = false
  private orbitDirty = true
  private terrainSampler: ((lon: number, lat: number) => Promise<number | null>) | null = null
  /** Worker-sampled terrain under the camera, refreshed ~2 Hz; keeps low-altitude
   *  cameras above the refined surface where getHeight reads nothing. */
  private terrainCacheM: number | null = null
  private lastTerrainSampleAt = 0
  private groundSampleInFlight = false
  /** Maximum terrain height above sea level (from map metadata); command
   *  flights cruise above it when crossing terrain. */
  private terrainCeilingM: number | null = null
  /** Worker-sampled terrain at the orbit camera's candidate ground point. */
  private orbitTerrainM: number | null = null
  private orbitTerrainLon = 0
  private orbitTerrainLat = 0
  private orbitTerrainKey = ''
  private orbitTerrainPending = false
  private orbitSampleSeq = 0
  private lastOrbitTerrainAt = 0
  /** Worker-sampled ground height under the orbit pivot while panning. */
  private orbitPivotSampleInFlight = false
  /** Last computed actual clearance above terrain for the orbit readout. */
  private orbitClearanceM: number | null = null
  private placementSeq = 0
  private blendFrom: { pos: Cartesian3; heading: number; pitch: number } | null = null
  private blendT = 0
  /** Long command flights (repo jump, landing) follow a custom spherical path
   *  while update skips regime logic; commandSeq invalidates async terrain
   *  sampling from superseded commands. */
  private flight: FlightState | null = null
  private commandSeq = 0
  private commandLockUntil = 0
  private disposed = false
  private cleanups: Array<() => void> = []
  private scratchFrame = new Matrix4()
  private scratchLocal = new Cartesian3()
  private scratchWorld = new Cartesian3()
  private scratchCarto = new Cartographic()

  constructor(viewer: Viewer) {
    this.viewer = viewer
    this.canvas = viewer.canvas
    const onWheel = (event: WheelEvent) => this.onWheel(event)
    const onDown = (event: PointerEvent) => this.onDown(event)
    const onMove = (event: PointerEvent) => this.onMove(event)
    const onUp = (event: PointerEvent) => {
      if (!this.pointers.has(event.pointerId)) return
      if (event.type === 'pointerup') this.applyPinch()
      this.pointers.delete(event.pointerId)
      this.pinch = this.pointerPair()
      this.pinchMoved = false
    }
    const onDbl = (event: MouseEvent) => this.onDoubleClick(event)
    const isTypingTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null
      if (!el || !el.tagName) return false
      if (el.isContentEditable) return true
      const tag = el.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
    }
    const isButtonTarget = (target: EventTarget | null): boolean => {
      const tag = (target as HTMLElement | null)?.tagName
      return tag === 'BUTTON' || tag === 'A'
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // Leave browser shortcuts and form fields alone. Focused buttons keep
      // Space for activation, but V/L/WASD still work after clicking the top bar.
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      if (event.code === 'Space' && isButtonTarget(event.target)) return
      if (this.animating) return
      if (event.code === 'Space') { this.onSpaceDown(event); return }
      if (event.code === 'KeyV') { if (!event.repeat) this.toggleFirstPerson(); return }
      if (event.code === 'KeyL') { if (!event.repeat) this.landToGround(); return }
      this.keys.add(event.code)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)
        || (event.code === 'Space' && isButtonTarget(event.target))) {
        this.keys.delete(event.code)
        return
      }
      if (event.code === 'Space') { this.onSpaceUp(); return }
      this.keys.delete(event.code)
    }
    const onBlur = () => {
      this.resetPointers()
      this.keys.clear()
      this.spaceHeld = false
      this.spaceDownAt = 0
      this.jumping = false
      this.groundVel = 0
    }
    this.canvas.addEventListener('wheel', onWheel, { passive: false })
    this.canvas.addEventListener('pointerdown', onDown)
    this.canvas.addEventListener('pointermove', onMove)
    this.canvas.addEventListener('pointerup', onUp)
    this.canvas.addEventListener('pointercancel', onUp)
    this.canvas.addEventListener('lostpointercapture', onUp)
    this.canvas.addEventListener('dblclick', onDbl)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    this.cleanups.push(() => {
      this.canvas.removeEventListener('wheel', onWheel)
      this.canvas.removeEventListener('pointerdown', onDown)
      this.canvas.removeEventListener('pointermove', onMove)
      this.canvas.removeEventListener('pointerup', onUp)
      this.canvas.removeEventListener('pointercancel', onUp)
      this.canvas.removeEventListener('lostpointercapture', onUp)
      this.canvas.removeEventListener('dblclick', onDbl)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    })
    this.setNativeEnabled(true)
  }

  private get animating(): boolean {
    return this.flight !== null
  }

  /** Copy the stable camera rig only. Never retain the old Viewer or resume
   * input gestures and asynchronous flights after a graphics reset. */
  snapshot() {
    const { positionCartographic, heading, pitch, roll, frustum } = this.viewer.camera
    return {
      position: Cartographic.clone(positionCartographic),
      orientation: { heading, pitch, roll },
      fov: 'fov' in frustum ? frustum.fov : undefined,
      regime: this.regime, observer: { ...this.obs },
      orbit: this.orbit && { ...this.orbit, targetObs: null, targetRadius: null },
    }
  }

  restore(snapshot: ReturnType<ExploreCameraController['snapshot']>): void {
    const { regime, orbit, observer, fov } = snapshot
    const { frustum } = this.viewer.camera
    if (fov != null && 'fov' in frustum) frustum.fov = fov
    // The entry warm-up already restored the absolute camera pose.
    if (regime === 'space') return
    this.obs = { ...observer }
    this.regime = regime
    this.hasObserver = true
    this.setNativeEnabled(false)
    this.orbit = orbit && { ...orbit }
    this.orbitDirty = !!orbit
    this.terrainCacheM = observer.surfaceM
    this.update(0)
  }

  /** While the street is hidden, start at the local ground probe and let
   * the normal walk sampler place the eye. Blending from sea level here
   * renders underground tiles and shader variants the user will never see. */
  startStreet(surfaceM: number): void {
    const camera = this.viewer.camera
    const { longitude, latitude } = camera.positionCartographic
    this.commitGround(longitude, latitude, surfaceM, camera.heading, camera.pitch)
    this.updateGround(0)
  }

  /** Resolve the deep link once, after any shader warm-up has restored the camera. */
  requestGroundEntry(): void {
    this.groundEntryPending = true
  }

  /** The planet's custom ellipsoid. Every fromDegrees/fromRadians must use it. */
  private get ellipsoid() {
    return this.viewer.scene.globe.ellipsoid
  }
  private get radiusM(): number {
    return this.ellipsoid.maximumRadius
  }

  setTerrainSampler(fn: (lon: number, lat: number) => Promise<number | null>): void {
    this.terrainSampler = fn
  }

  setTerrainCeiling(maxElevationAboveSeaM: number | null): void {
    this.terrainCeilingM = maxElevationAboveSeaM !== null && Number.isFinite(maxElevationAboveSeaM)
      ? Math.max(0, maxElevationAboveSeaM)
      : null
  }

  private resetOrbitTerrainSample(): void {
    this.orbitTerrainM = null
    this.orbitTerrainKey = ''
    this.orbitTerrainPending = false
    this.orbitClearanceM = null
    this.lastOrbitTerrainAt = 0
    this.orbitSampleSeq++
  }

  // ---- command flights -----------------------------------------------------

  /** Cancel any running flight and invalidate earlier pending commands. */
  private beginCommand(): number {
    if (this.flight) this.flight = null
    this.viewer.camera.cancelFlight()
    if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
    this.resetPointers()
    this.commandLockUntil = performance.now() + 4000
    return ++this.commandSeq
  }

  /** Camera-interpolation duration: short for small moves, several seconds for
   *  planet-scale jumps so tiles stream in while flying instead of popping in. */
  private flightDurationSeconds(distanceKm: number, minDuration: number): number {
    return CesiumMath.clamp(0.8 + 1.3 * Math.log10(1 + distanceKm), minDuration, 6.8)
  }

  private static easeInOut(t: number): number {
    return t * t * (3 - 2 * t)
  }

  private static shortDelta(from: number, to: number): number {
    let delta = (to - from) % (2 * Math.PI)
    if (delta > Math.PI) delta -= 2 * Math.PI
    if (delta < -Math.PI) delta += 2 * Math.PI
    return delta
  }

  /** Great-circle interpolation of lon/lat (radians); t=0 start, t=1 target. */
  private static slerpLonLat(
    lon0: number, lat0: number, lon1: number, lat1: number, t: number,
  ): { lon: number; lat: number } {
    if (t <= 0) return { lon: lon0, lat: lat0 }
    if (t >= 1) return { lon: lon1, lat: lat1 }
    const ax = Math.cos(lat0) * Math.cos(lon0)
    const ay = Math.cos(lat0) * Math.sin(lon0)
    const az = Math.sin(lat0)
    const bx = Math.cos(lat1) * Math.cos(lon1)
    const by = Math.cos(lat1) * Math.sin(lon1)
    const bz = Math.sin(lat1)
    const dot = CesiumMath.clamp(ax * bx + ay * by + az * bz, -1, 1)
    const omega = Math.acos(dot)
    if (omega < 1e-8) {
      return { lon: lon0 + (lon1 - lon0) * t, lat: lat0 + (lat1 - lat0) * t }
    }
    const sinOmega = Math.sin(omega)
    const ka = Math.sin((1 - t) * omega) / sinOmega
    const kb = Math.sin(t * omega) / sinOmega
    const x = ax * ka + bx * kb
    const y = ay * ka + by * kb
    const z = az * ka + bz * kb
    return {
      lon: Math.atan2(y, x),
      lat: Math.asin(CesiumMath.clamp(z, -1, 1)),
    }
  }

  private static angularDistanceDeg(lon0: number, lat0: number, lon1: number, lat1: number): number {
    const ax = Math.cos(lat0) * Math.cos(lon0)
    const ay = Math.cos(lat0) * Math.sin(lon0)
    const az = Math.sin(lat0)
    const bx = Math.cos(lat1) * Math.cos(lon1)
    const by = Math.cos(lat1) * Math.sin(lon1)
    const bz = Math.sin(lat1)
    const dot = CesiumMath.clamp(ax * bx + ay * by + az * bz, -1, 1)
    return CesiumMath.toDegrees(Math.acos(dot))
  }

  /** Start a custom command flight. The path is spherical and keeps the camera
   *  looking down at the target through the descent; ground landings finish with
   *  a low-altitude flare that tilts the view up to the horizon. The destination
   *  surface can be refined asynchronously through flight.surfaceTargetM. */
  private startFlight(
    target: FlightTarget,
    provisionalSurfaceM: number,
    done: (surfaceM: number) => void,
    minDuration = 2.2,
  ): FlightState {
    const camera = this.viewer.camera
    const carto = camera.positionCartographic
    const start = {
      lon: carto.longitude,
      lat: carto.latitude,
      heightM: carto.height,
      heading: camera.heading,
      pitch: camera.pitch,
    }
    const targetAbsHeight = provisionalSurfaceM + target.heightAboveM
    const startPos = Cartesian3.fromRadians(start.lon, start.lat, start.heightM, this.ellipsoid)
    const endPos = Cartesian3.fromRadians(target.lon, target.lat, targetAbsHeight, this.ellipsoid)
    const distanceKm = Cartesian3.distance(startPos, endPos) / 1000
    const duration = this.flightDurationSeconds(distanceKm, minDuration)
    const style: 'descend' | 'sweep' = target.kind === 'space' ? 'sweep' : 'descend'
    const flare = style === 'descend' && target.pitch >= CesiumMath.toRadians(-10)
    const angularDeg = ExploreCameraController.angularDistanceDeg(start.lon, start.lat, target.lon, target.lat)
    const baseAlign = style !== 'descend' ? 0 : angularDeg > 1 ? 0.3 : angularDeg > 0.05 ? 0.2 : 0.08
    const approachDistM = style !== 'descend' || flare ? 0 : Math.min(100_000, Math.max(1000, target.heightAboveM * 0.5))
    const cosLat = Math.max(0.05, Math.cos(target.lat))
    const approachLat = CesiumMath.clamp(
      target.lat - Math.cos(target.heading) * approachDistM / this.radiusM,
      -Math.PI / 2,
      Math.PI / 2,
    )
    let approachLon = target.lon - Math.sin(target.heading) * approachDistM / (this.radiusM * cosLat)
    approachLon = ((approachLon + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI
    // Unified command flight plan: orbit/ground targets use a phased path
    // (optional vertical climb → great-circle travel at cruise altitude →
    // descend over the approach point → final approach/flare). Any horizontal
    // travel climbs above the world's terrain ceiling first, so ground-to-
    // ground and low-altitude jumps cannot sweep through the terrain.
    let cruiseM = start.heightM
    let climbDur = 0
    let alignFrac = baseAlign
    if (style === 'descend') {
      const travelM = angularDeg * Math.PI / 180 * this.radiusM
      cruiseM = Math.max(
        start.heightM,
        targetAbsHeight,
        provisionalSurfaceM + (flare ? FLARE_AGL_M : 0),
      )
      if (travelM > LOCAL_TRAVEL_M) {
        if (this.terrainCeilingM !== null) {
          cruiseM = Math.max(cruiseM, this.terrainCeilingM + CRUISE_CLEARANCE_M)
        } else {
          cruiseM = Math.max(
            cruiseM,
            Math.max(start.heightM, targetAbsHeight) + CesiumMath.clamp(travelM * 0.02, 300, 15000),
          )
        }
      }
      if (cruiseM > start.heightM + 1) {
        climbDur = Math.max(0, Math.min(0.14, FLARE_START_FRAC - 0.12 - baseAlign))
        alignFrac = baseAlign + climbDur
      }
    }
    const flight: FlightState = {
      start,
      target,
      surfaceM: provisionalSurfaceM,
      surfaceTargetM: provisionalSurfaceM,
      style,
      flare,
      climbDur,
      alignFrac,
      cruiseM,
      livePitch: target.pitch,
      approachLon,
      approachLat,
      duration,
      elapsed: 0,
      extraWall: 0,
      readyWall: 0,
      rate: 1,
      done,
    }
    this.flight = flight
    this.blendFrom = null
    this.setNativeEnabled(false)
    camera.cancelFlight()
    this.writeFlightPose(flight, 0)
    return flight
  }

  /** Path pose at normalized time t. */
  private flightPose(flight: FlightState, t: number): {
    lon: number; lat: number; heightM: number; heading: number; pitch: number
  } {
    const { start, target } = flight
    const finalHeight = flight.surfaceM + target.heightAboveM
    const aimPitch = flight.livePitch
    const cruise = Math.max(flight.cruiseM, flight.surfaceM + (flight.flare ? FLARE_AGL_M : target.heightAboveM))
    if (flight.style === 'sweep') {
      const k = ExploreCameraController.easeInOut(t)
      const { lon, lat } = ExploreCameraController.slerpLonLat(start.lon, start.lat, target.lon, target.lat, k)
      return {
        lon,
        lat,
        heightM: start.heightM + (finalHeight - start.heightM) * k,
        heading: start.heading + ExploreCameraController.shortDelta(start.heading, target.heading) * k,
        pitch: start.pitch + (aimPitch - start.pitch) * k,
      }
    }
    if (flight.climbDur > 0 && t <= flight.climbDur) {
      const u = ExploreCameraController.easeInOut(t / flight.climbDur)
      return {
        lon: start.lon,
        lat: start.lat,
        heightM: start.heightM + (cruise - start.heightM) * u,
        heading: start.heading,
        pitch: start.pitch,
      }
    }
    const alignFrac = flight.alignFrac
    if (t <= alignFrac && alignFrac > 0) {
      const span = alignFrac - flight.climbDur
      const u = ExploreCameraController.easeInOut(span > 0 ? (t - flight.climbDur) / span : 1)
      const { lon, lat } = ExploreCameraController.slerpLonLat(start.lon, start.lat, flight.approachLon, flight.approachLat, u)
      return {
        lon,
        lat,
        heightM: cruise,
        heading: start.heading + ExploreCameraController.shortDelta(start.heading, target.heading) * u,
        pitch: start.pitch,
      }
    }
    if (t <= FLARE_START_FRAC) {
      const span = FLARE_START_FRAC - alignFrac
      const u = ExploreCameraController.easeInOut(span > 0 ? (t - alignFrac) / span : 1)
      const endHeight = flight.flare
        ? flight.surfaceM + FLARE_AGL_M
        : finalHeight
      return {
        lon: flight.approachLon,
        lat: flight.approachLat,
        heightM: cruise + (endHeight - cruise) * u,
        heading: target.heading,
        pitch: start.pitch,
      }
    }
    const raw = CesiumMath.clamp((t - FLARE_START_FRAC) / (1 - FLARE_START_FRAC), 0, 1)
    const u = ExploreCameraController.easeInOut(raw)
    const { lon, lat } = ExploreCameraController.slerpLonLat(
      flight.approachLon, flight.approachLat, target.lon, target.lat, u,
    )
    const fromHeight = flight.flare ? flight.surfaceM + FLARE_AGL_M : finalHeight
    // Ground landings drop to near-final height early and creep the last metres
    // so Cesium requests and composites the eye-level tiles before touchdown;
    // pitch still tilts smoothly across the whole flare.
    const heightU = flight.flare ? 1 - (1 - raw) * (1 - raw) * (1 - raw) : u
    return {
      lon,
      lat,
      heightM: fromHeight + (finalHeight - fromHeight) * heightU,
      heading: target.heading,
      pitch: start.pitch + (aimPitch - start.pitch) * u,
    }
  }

  private writeFlightPose(flight: FlightState, t: number): void {
    const pose = this.flightPose(flight, t)
    this.viewer.camera.setView({
      destination: Cartesian3.fromRadians(pose.lon, pose.lat, pose.heightM, this.ellipsoid),
      orientation: { heading: pose.heading, pitch: pose.pitch, roll: 0 },
    })
  }

  private updateFlight(delta: number): void {
    const flight = this.flight
    if (!flight) return
    // Slow the final approach while Cesium is still streaming target tiles:
    // the camera keeps moving (never freezes), giving tiles a few extra seconds
    // to arrive before touchdown / orbit settle, capped so a stubborn tile
    // cannot stall the command. The rate is smoothed and the loaded state is
    // debounced so tilesLoaded flickering cannot jolt the camera speed mid-tilt.
    const tilesLoaded = this.viewer.scene.globe.tilesLoaded
    flight.readyWall = tilesLoaded ? flight.readyWall + delta : 0
    const nearFinish = flight.elapsed / flight.duration > (flight.flare ? 0.78 : 0.93)
    const slow = nearFinish && flight.readyWall < 0.25 && flight.extraWall < 2.5
    if (slow) flight.extraWall += delta
    const targetRate = slow ? 0.3 : 1
    flight.rate += (targetRate - flight.rate) * (1 - Math.exp(-delta * 4))
    flight.elapsed += delta * flight.rate
    const alpha = 1 - Math.exp(-delta * 8)
    flight.surfaceM += (flight.surfaceTargetM - flight.surfaceM) * alpha
    flight.livePitch += (flight.target.pitch - flight.livePitch) * (1 - Math.exp(-delta * 4))
    const t = CesiumMath.clamp(flight.elapsed / flight.duration, 0, 1)
    if (t >= 0.995) flight.surfaceM = flight.surfaceTargetM
    this.writeFlightPose(flight, t)
    this.aglM = Math.max(0, this.viewer.camera.positionCartographic.height)
    if (t >= 1) {
      const surfaceM = flight.surfaceTargetM
      flight.target.pitch = flight.livePitch
      this.flight = null
      flight.done(surfaceM)
      this.commandLockUntil = performance.now() + 300
    }
  }

  private targetSurfaceFallback(lon: number, lat: number): number {
    const carto = new Cartographic(lon, lat, 0)
    const height = this.viewer.scene.globe.getHeight(carto)
    return height !== undefined && Number.isFinite(height) ? Math.max(0, height) : 0
  }

  private async sampleSurfaceAt(lon: number, lat: number, fallback: number): Promise<number> {
    if (!this.terrainSampler) return fallback
    try {
      const sampled = await this.terrainSampler(CesiumMath.toDegrees(lon), CesiumMath.toDegrees(lat))
      return sampled !== null && Number.isFinite(sampled) ? Math.max(fallback, sampled) : fallback
    } catch {
      return fallback
    }
  }

  /** Target camera pose of an orbit around (lon, lat) at the given orbit state. */
  private orbitTargetSpec(
    lon: number, lat: number, surfaceM: number, radius: number, azimuth: number, elevation: number,
  ): FlightTarget {
    const pivot = Cartesian3.fromRadians(lon, lat, surfaceM, this.ellipsoid)
    const frame = Transforms.eastNorthUpToFixedFrame(pivot, this.ellipsoid, this.scratchFrame)
    const horizontal = radius * Math.cos(elevation)
    const local = new Cartesian3(
      horizontal * Math.sin(azimuth),
      horizontal * Math.cos(azimuth),
      radius * Math.sin(elevation),
    )
    const destination = Matrix4.multiplyByPoint(frame, local, new Cartesian3())
    const carto = this.ellipsoid.cartesianToCartographic(destination, new Cartographic())
    return {
      lon: carto ? carto.longitude : lon,
      lat: carto ? carto.latitude : lat,
      heightAboveM: carto ? carto.height - surfaceM : radius * Math.sin(elevation),
      heading: azimuth + Math.PI,
      pitch: -elevation,
      kind: 'orbit',
    }
  }

  private commitGround(lon: number, lat: number, surfaceM: number, heading: number, pitch: number): void {
    this.regime = 'ground'
    this.orbit = null
    this.hasObserver = true
    this.resetOrbitTerrainSample()
    this.setNativeEnabled(false)
    this.resetGroundLook(lon, lat, heading, pitch)
    this.obs.surfaceM = surfaceM
    this.obs.elevM = surfaceM + EYE_M
    this.blendFrom = null
  }

  private commitOrbit(
    lon: number, lat: number, surfaceM: number, radius: number, azimuth: number, elevation: number,
  ): void {
    this.regime = 'orbit'
    this.hasObserver = true
    this.setNativeEnabled(false)
    this.obs.lon = lon
    this.obs.lat = lat
    this.obs.surfaceM = surfaceM
    this.obs.elevM = surfaceM
    this.obs.heading = azimuth + Math.PI
    this.obs.pitch = -elevation
    this.resetOrbitTerrainSample()
    this.orbit = {
      radius,
      azimuth,
      elevation,
      targetRadius: null,
      targetObs: null,
    }
    this.resetFov()
    this.blendFrom = null
    this.orbitDirty = true
  }

  /** Auto-landing pitch: sample the terrain a short distance ahead along the
   *  facing heading and tilt up above that local slope so a hillside does not
   *  fill the whole view with ground; flat/downhill landings keep a small
   *  upward bias. */
  private async landingPitchFor(lon: number, lat: number, heading: number, baseSurfaceM: number): Promise<number> {
    if (!this.terrainSampler) return LAND_MIN_PITCH
    const cosLat = Math.max(0.05, Math.cos(lat))
    const north = Math.cos(heading) * LAND_PROBE_M
    const east = Math.sin(heading) * LAND_PROBE_M
    const latAhead = CesiumMath.clamp(lat + north / this.radiusM, -Math.PI / 2, Math.PI / 2)
    let lonAhead = lon + east / (this.radiusM * cosLat)
    lonAhead = ((lonAhead + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI
    try {
      const ahead = await this.terrainSampler(CesiumMath.toDegrees(lonAhead), CesiumMath.toDegrees(latAhead))
      if (ahead === null || !Number.isFinite(ahead)) return LAND_MIN_PITCH
      const slope = Math.atan2(ahead - baseSurfaceM, LAND_PROBE_M)
      return CesiumMath.clamp(Math.max(0, slope) + LAND_PITCH_MARGIN, LAND_MIN_PITCH, LAND_MAX_PITCH)
    } catch {
      return LAND_MIN_PITCH
    }
  }

  /** Repository tile jump / entry command: fly to the place at a scale-matched
   *  altitude using whichever regime owns the view afterwards. */
  jumpTo(lat: number, lon: number, heightKm: number, overhead = false): void {
    const height = Math.max(EYE_M, heightKm * 1000)
    const lonRad = lon * Math.PI / 180
    const latRad = lat * Math.PI / 180
    const seq = this.beginCommand()
    if (height >= SPACE_ENTER_M) {
      const target: FlightTarget = {
        lon: lonRad,
        lat: latRad,
        heightAboveM: height,
        heading: 0,
        pitch: CesiumMath.toRadians(-90),
        kind: 'space',
      }
      this.startFlight(target, 0, () => {
        if (this.disposed) return
        this.regime = 'space'
        this.orbit = null
        this.hasObserver = false
        this.setNativeEnabled(true)
      })
      return
    }
    const fallback = this.targetSurfaceFallback(lonRad, latRad)
    if (height <= GROUND_ENTER_M) {
      const heading = 0
      const target: FlightTarget = {
        lon: lonRad,
        lat: latRad,
        heightAboveM: EYE_M,
        heading,
        pitch: LAND_MIN_PITCH,
        kind: 'ground',
      }
      const flight = this.startFlight(target, fallback, (surfaceM) => {
        if (this.disposed) return
        this.commitGround(lonRad, latRad, surfaceM, heading, target.pitch)
      })
      void this.sampleSurfaceAt(lonRad, latRad, fallback).then(surfaceM => {
        if (this.disposed || seq !== this.commandSeq) return
        if (this.flight === flight) {
          flight.surfaceTargetM = surfaceM
          void this.landingPitchFor(lonRad, latRad, heading, surfaceM).then(pitch => {
            if (!this.disposed && seq === this.commandSeq && this.flight === flight) target.pitch = pitch
          })
        }
      })
      return
    }
    const elev = CesiumMath.toRadians(overhead ? 90 : 55)
    const azimuth = Math.PI
    const radius = Math.max(MIN_ORBIT_RADIUS_M, height / Math.sin(elev))
    const target = this.orbitTargetSpec(lonRad, latRad, fallback, radius, azimuth, elev)
    const flight = this.startFlight(target, fallback, (surfaceM) => {
      if (this.disposed) return
      this.commitOrbit(lonRad, latRad, surfaceM, radius, azimuth, elev)
    })
    void this.sampleSurfaceAt(lonRad, latRad, fallback).then(surfaceM => {
      if (this.disposed || seq !== this.commandSeq) return
      if (this.flight === flight) flight.surfaceTargetM = surfaceM
    })
  }

  update(delta: number): void {
    if (this.disposed) return
    this.applyPinch()
    if (this.blendFrom) {
      this.blendT += delta
      if (this.blendT >= BLEND_S) {
        this.blendFrom = null
        // Ensure the orbit rig writes its exact destination once the blend ends
        // (otherwise the last blended frame stays on screen).
        if (this.regime === 'orbit') this.orbitDirty = true
      }
    }
    const camera = this.viewer.camera
    if (this.flight) {
      this.updateFlight(delta)
      return
    }
    const now = performance.now()
    if (this.terrainSampler && now - this.lastTerrainSampleAt > 500) {
      this.lastTerrainSampleAt = now
      const carto = camera.positionCartographic
      const lon = CesiumMath.toDegrees(carto.longitude)
      const lat = CesiumMath.toDegrees(carto.latitude)
      void this.terrainSampler(lon, lat).then(sampled => {
        if (!this.disposed && sampled !== null && Number.isFinite(sampled)) this.terrainCacheM = sampled
      })
    }
    const locked = now < this.commandLockUntil
    const height = camera.positionCartographic.height
    const flyAgl = this.obs.elevM - this.obs.surfaceM
    const orbitAgl = this.orbit ? this.orbit.radius * Math.sin(this.orbit.elevation) : 0
    if (this.groundEntryPending) {
      this.groundEntryPending = false
      if (this.regime !== 'ground') this.enterGround(this.regime)
    } else if (locked) { /* keep commanded regime while a placement/flight settles */ }
    else if (this.regime === 'space') {
      if (height < SPACE_EXIT_M) this.enterOrbitFromSpace()
    } else if (this.regime === 'orbit') {
      if (orbitAgl < ORBIT_TO_FLY_M && this.orbit) this.enterFlyFromOrbit()
    } else if (this.regime === 'fly') {
      if (flyAgl <= GROUND_LAND_M) this.enterGround('fly')
    }
    if (this.regime === 'orbit') this.updateOrbit(delta)
    else if (this.regime === 'ground') { this.updateGround(delta) }
    else if (this.regime === 'fly') this.updateFly(delta)
    this.updateReadouts()
    this.orbitDirty = false
  }

  dispose(): void {
    this.disposed = true
    this.flight = null
    this.viewer.camera.cancelFlight()
    for (const cleanup of this.cleanups) cleanup()
    this.cleanups = []
    this.setNativeEnabled(true)
  }

  private setNativeEnabled(on: boolean): void {
    this.resetPointers()
    const controller = this.viewer.scene.screenSpaceCameraController
    // Cesium still enforces terrain clearance before rendering with native
    // input disabled. Its space zoom limit would lift a walking eye to 20 m.
    controller.minimumZoomDistance = on ? 20 : EYE_M
    controller.enableRotate = on
    controller.enableTranslate = on
    controller.enableZoom = on
    controller.enableTilt = on
    controller.enableLook = on
  }

  private updateReadouts(): void {
    if (this.regime === 'space') {
      this.aglM = this.viewer.camera.positionCartographic.height
      this.pivotLatLon = null
      return
    }
    if (this.regime === 'orbit' && this.orbit) {
      this.aglM = this.orbitClearanceM ?? this.orbit.radius * Math.sin(this.orbit.elevation)
      this.pivotLatLon = {
        lat: CesiumMath.toDegrees(this.obs.lat),
        lon: CesiumMath.toDegrees(this.obs.lon),
      }
      return
    }
    this.pivotLatLon = null
    this.aglM = this.obs.elevM - this.obs.surfaceM
    this.eyeM = this.regime === 'ground' ? EYE_M + this.groundLift : this.aglM
  }

  // ---- camera writes -------------------------------------------------------

  private beginBlend(): void {
    const camera = this.viewer.camera
    this.blendFrom = {
      pos: camera.positionWC.clone(),
      heading: camera.heading,
      pitch: camera.pitch,
    }
    this.blendT = 0
  }

  private writeCamera(destination: Cartesian3, heading: number, pitch: number): void {
    const camera = this.viewer.camera
    let pos = destination
    if (this.blendFrom && this.blendT < BLEND_S) {
      const t = CesiumMath.clamp(this.blendT / BLEND_S, 0, 1)
      const k = t * t * (3 - 2 * t)
      pos = Cartesian3.lerp(this.blendFrom.pos, destination, k, new Cartesian3())
      let dHeading = (heading - this.blendFrom.heading) % (2 * Math.PI)
      if (dHeading > Math.PI) dHeading -= 2 * Math.PI
      if (dHeading < -Math.PI) dHeading += 2 * Math.PI
      heading = this.blendFrom.heading + dHeading * k
      pitch = this.blendFrom.pitch + (pitch - this.blendFrom.pitch) * k
      if (this.blendT >= BLEND_S) this.blendFrom = null
    }
    camera.setView({ destination: pos, orientation: { heading, pitch, roll: 0 } })
  }

  private resetFov(): void {
    const frustum = this.viewer.camera.frustum
    if ('fov' in frustum) (frustum as { fov: number }).fov = this.baseFov
  }

  // ---- observer helpers ----------------------------------------------------

  private moveObserver(eastM: number, northM: number): void {
    const cosLat = Math.max(0.05, Math.cos(this.obs.lat))
    this.obs.lat = CesiumMath.clamp(this.obs.lat + northM / this.radiusM, -Math.PI / 2, Math.PI / 2)
    let lon = this.obs.lon + eastM / (this.radiusM * cosLat)
    lon = ((lon + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI
    this.obs.lon = lon
  }

  private surfaceAtObserver(): number | undefined {
    const carto = this.scratchCarto
    carto.longitude = this.obs.lon
    carto.latitude = this.obs.lat
    carto.height = 0
    return this.viewer.scene.globe.getHeight(carto)
  }

  private observerCartesian(heightM: number): Cartesian3 {
    return Cartesian3.fromRadians(this.obs.lon, this.obs.lat, heightM, this.ellipsoid)
  }

  private pickGround(windowX: number, windowY: number): Cartesian3 | undefined {
    const ray = this.viewer.camera.getPickRay(new Cartesian2(windowX, windowY))
    return ray ? this.viewer.scene.globe.pick(ray, this.viewer.scene) : undefined
  }

  pickLocation(x: number, y: number) {
    const hit = this.pickGround(x, y)
    const point = hit && this.ellipsoid.cartesianToCartographic(hit)
    return point && {
      lat: CesiumMath.toDegrees(point.latitude),
      lon: CesiumMath.toDegrees(point.longitude),
      heightM: point.height,
    }
  }

  private pickGroundAtScreenCentre(): Cartesian3 | undefined {
    return this.pickGround(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2)
  }

  private groundPointBelowCamera(): Cartesian3 {
    const carto = this.viewer.camera.positionCartographic
    return Cartesian3.fromRadians(carto.longitude, carto.latitude, 0, this.ellipsoid)
  }

  // ---- regime transitions --------------------------------------------------

  /** space→orbit: orbit the retained observer when the camera still looks near
   *  it, otherwise re-anchor to the screen-centre pick. Heading and pitch carry
   *  over from the camera (deriving azimuth from the pivot vector near vertical
   *  made the view spin when entering orbit). */
  private enterOrbitFromSpace(): void {
    const camera = this.viewer.camera
    camera.cancelFlight()
    let pivot: Cartesian3 | undefined
    if (this.hasObserver) {
      const candidate = this.observerCartesian(this.obs.surfaceM)
      const frame = Transforms.eastNorthUpToFixedFrame(candidate, this.ellipsoid, this.scratchFrame)
      Matrix4.multiplyByPoint(Matrix4.inverseTransformation(frame, new Matrix4()), camera.positionWC, this.scratchLocal)
      const dist = Cartesian3.magnitude(this.scratchLocal)
      const toPivot = Cartesian3.subtract(candidate, camera.positionWC, new Cartesian3())
      Cartesian3.normalize(toPivot, toPivot)
      const alignment = Cartesian3.dot(camera.directionWC, toPivot)
      if (
        this.scratchLocal.z > 0
        && dist >= MIN_ORBIT_RADIUS_M
        && dist <= MAX_ORBIT_RADIUS_M
        && alignment > Math.cos(CesiumMath.toRadians(45))
      ) {
        pivot = candidate
      }
    }
    if (!pivot) {
      pivot = this.pickGroundAtScreenCentre() ?? this.groundPointBelowCamera()
      const pivotCarto = this.ellipsoid.cartesianToCartographic(pivot, this.scratchCarto)
      if (pivotCarto) {
        this.obs.lon = pivotCarto.longitude
        this.obs.lat = pivotCarto.latitude
        this.obs.surfaceM = pivotCarto.height
      }
    }
    this.hasObserver = true
    const frame = Transforms.eastNorthUpToFixedFrame(pivot, this.ellipsoid, this.scratchFrame)
    Matrix4.multiplyByPoint(Matrix4.inverseTransformation(frame, new Matrix4()), camera.positionWC, this.scratchLocal)
    const radius = Math.max(MIN_ORBIT_RADIUS_M, Cartesian3.magnitude(this.scratchLocal))
    this.resetOrbitTerrainSample()
    this.regime = 'orbit'
    this.setNativeEnabled(false)
    this.orbit = {
      radius,
      azimuth: camera.heading + Math.PI,
      elevation: CesiumMath.clamp(-camera.pitch, CesiumMath.toRadians(2), CesiumMath.toRadians(89)),
      targetRadius: null,
      targetObs: null,
    }
    this.beginBlend()
    this.orbitDirty = true
  }

  /** ground/fly→orbit: orbit the current observer, keeping view pitch and a
   *  vertical offset of max(current AGL, ORBIT_LIFTOFF_M). */
  private enterOrbitFromFirstPerson(): void {
    const elev = CesiumMath.clamp(-this.obs.pitch, CesiumMath.toRadians(5), CesiumMath.toRadians(89))
    const agl = Math.max(this.obs.elevM - this.obs.surfaceM, 0)
    const target = Math.max(agl, ORBIT_LIFTOFF_M)
    this.resetOrbitTerrainSample()
    this.regime = 'orbit'
    this.hasObserver = true
    this.setNativeEnabled(false)
    this.orbit = {
      radius: Math.max(MIN_ORBIT_RADIUS_M, target / Math.sin(elev)),
      azimuth: this.obs.heading + Math.PI,
      elevation: elev,
      targetRadius: null,
      targetObs: null,
    }
    if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
    this.groundLift = 0
    this.groundVel = 0
    this.jumping = false
    this.spaceHeld = false
    this.resetFov()
    this.beginBlend()
    this.orbitDirty = true
  }

  /** orbit→fly below the orbit→fly band: transfer observer to the camera's
   *  sub-point at the camera's altitude, preserving heading/pitch. */
  private enterFlyFromOrbit(): void {
    const camera = this.viewer.camera
    const carto = camera.positionCartographic
    this.obs.lon = carto.longitude
    this.obs.lat = carto.latitude
    const surface = this.surfaceAtObserver()
    this.obs.surfaceM = surface ?? this.terrainCacheM ?? (carto.height - EYE_M)
    this.obs.elevM = carto.height
    this.obs.heading = camera.heading
    this.obs.pitch = camera.pitch
    this.regime = 'fly'
    this.orbit = null
    this.resetOrbitTerrainSample()
    this.beginBlend()
  }

  /** orbit→space: native camera re-centring at the current location. The
   *  observer anchor is kept so zooming back in orbits the same ground point. */
  private enterSpace(): void {
    const camera = this.viewer.camera
    camera.cancelFlight()
    const carto = camera.positionCartographic
    this.commandLockUntil = performance.now() + 900
    this.regime = 'space'
    this.orbit = null
    this.resetOrbitTerrainSample()
    this.setNativeEnabled(true)
    camera.flyTo({
      destination: Cartesian3.fromRadians(carto.longitude, carto.latitude, Math.max(SPACE_ENTER_M, carto.height), this.ellipsoid),
      orientation: { heading: camera.heading, pitch: CesiumMath.toRadians(-90), roll: 0 },
      duration: 0.6,
    })
  }

  private resetGroundLook(lon: number, lat: number, heading: number, pitch: number): void {
    this.obs.lon = lon
    this.obs.lat = lat
    this.obs.heading = heading
    this.obs.pitch = pitch
    this.groundLift = 0
    this.groundVel = 0
    this.jumping = false
    this.spaceHeld = false
    if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
    const frustum = this.viewer.camera.frustum
    if ('fov' in frustum) {
      this.baseFov = CesiumMath.toRadians(60)
      ;(frustum as { fov: number }).fov = this.baseFov
    }
  }

  /** Enter ground from fly/orbit/space. Keeps the view where possible; places
   *  the observer at the orbit target or the camera's sub-point. */
  private enterGround(from: ExploreRegime): void {
    const camera = this.viewer.camera
    const carto = camera.positionCartographic
    const seq = ++this.placementSeq
    this.regime = 'ground'
    this.orbit = null
    this.hasObserver = true
    this.resetOrbitTerrainSample()
    this.setNativeEnabled(false)
    let lon = carto.longitude
    let lat = carto.latitude
    if (from === 'orbit') {
      lon = this.obs.lon
      lat = this.obs.lat
    }
    // Orbit cameras are pitched down at the pivot; landing faces the horizon.
    const pitch = from === 'orbit' ? 0 : CesiumMath.clamp(camera.pitch, GROUND_PITCH_MIN, GROUND_PITCH_MAX)
    this.resetGroundLook(lon, lat, camera.heading, pitch)
    const fallback = from === 'orbit' ? this.obs.surfaceM
      : (this.surfaceAtObserver() ?? this.terrainCacheM ?? Math.max(0, carto.height - EYE_M))
    void this.placeGroundAsync(lon, lat, fallback, seq)
  }

  private landToGroundFromFly(): void {
    if (this.regime !== 'fly') return
    this.landToGround()
  }

  /** V: toggle first-person ↔ third-person orbit around the observer.
   *  orbit→hover keeps the camera where it is (observer becomes the camera);
   *  ground/hover→orbit orbits the current observer, preserving height and pitch. */
  toggleFirstPerson(): void {
    if (this.animating) return
    if (this.regime === 'orbit') this.enterFlyFromOrbit()
    else if (this.regime === 'fly' || this.regime === 'ground') this.enterOrbitFromFirstPerson()
  }

  /** Land in place: fly down to the eye above the terrain and walk, facing the
   *  horizon (orbit cameras are pitched down at the pivot). */
  landToGround(): void {
    const from = this.regime
    if (from !== 'fly' && from !== 'orbit') return
    const seq = this.beginCommand()
    const lon = this.obs.lon
    const lat = this.obs.lat
    const heading = from === 'orbit' ? this.viewer.camera.heading : this.obs.heading
    const fallback = this.obs.surfaceM
    const minDuration = from === 'orbit' ? 3.0 : 0.8
    const target: FlightTarget = {
      lon, lat, heightAboveM: EYE_M, heading, pitch: LAND_MIN_PITCH, kind: 'ground',
    }
    const flight = this.startFlight(target, fallback, (surfaceM) => {
      if (this.disposed) return
      this.commitGround(lon, lat, surfaceM, heading, target.pitch)
    }, minDuration)
    void this.sampleSurfaceAt(lon, lat, fallback).then(surfaceM => {
      if (this.disposed || seq !== this.commandSeq) return
      if (this.flight === flight) {
        flight.surfaceTargetM = surfaceM
        void this.landingPitchFor(lon, lat, heading, surfaceM).then(pitch => {
          if (!this.disposed && seq === this.commandSeq && this.flight === flight) target.pitch = pitch
        })
      }
    })
  }

  /** Async ground placement (worker-sampled refined terrain clears the eye). */
  private async placeGroundAsync(lon: number, lat: number, fallback: number, seq: number = ++this.placementSeq): Promise<void> {
    this.commandLockUntil = performance.now() + 1200
    let surface = fallback
    if (this.terrainSampler) {
      const sampled = await this.terrainSampler(CesiumMath.toDegrees(lon), CesiumMath.toDegrees(lat))
      if (sampled !== null && Number.isFinite(sampled)) surface = Math.max(surface, sampled)
    }
    if (this.disposed || seq !== this.placementSeq || this.regime !== 'ground') return
    this.hasObserver = true
    this.obs.lon = lon
    this.obs.lat = lat
    this.obs.surfaceM = surface
    this.obs.elevM = surface + EYE_M + this.groundLift
    this.beginBlend()
    this.commandLockUntil = performance.now() + 450
  }

  /** Double-click ground: place the observer at a picked point on the ground. */
  private placeGroundAtPoint(point: Cartesian3): void {
    const carto = this.ellipsoid.cartesianToCartographic(point, this.scratchCarto)
    if (!carto) return
    const lon = carto.longitude
    const lat = carto.latitude
    const fallback = this.viewer.scene.globe.getHeight(carto) ?? carto.height
    this.obs.lon = lon
    this.obs.lat = lat
    void this.placeGroundAsync(lon, lat, fallback)
  }

  // ---- wheel / pointer / keyboard -----------------------------------------

  private onWheel(event: WheelEvent): void {
    if (this.animating) { event.preventDefault(); return }
    if (this.regime === 'space') return
    event.preventDefault()
    this.zoom(Math.exp(event.deltaY * 0.0012), event.offsetX, event.offsetY)
  }

  private zoom(factor: number, x: number, y: number): void {
    if (this.regime === 'fly' || this.regime === 'ground') {
      const frustum = this.viewer.camera.frustum
      if (!('fov' in frustum)) return
      const persp = frustum as { fov: number }
      persp.fov = CesiumMath.clamp(persp.fov * factor, GROUND_MIN_FOV, GROUND_MAX_FOV)
      return
    }
    const orbit = this.orbit
    if (!orbit) return
    const oldRadius = orbit.targetRadius ?? orbit.radius
    const nextRadius = CesiumMath.clamp(oldRadius * factor, MIN_ORBIT_RADIUS_M, MAX_ORBIT_RADIUS_M)
    // Wheel out past ORBIT_TO_SPACE_M hands over to space at the same observer
    // regardless of elevation; there is no automatic orbit→space height check.
    if (factor > 1 && nextRadius >= ORBIT_TO_SPACE_M) {
      this.enterSpace()
      return
    }
    orbit.targetRadius = nextRadius
    if (nextRadius < oldRadius) {
      const pick = this.pickGround(x, y)
      if (pick) {
        const p = this.ellipsoid.cartesianToCartographic(pick, this.scratchCarto)
        if (p) {
          const fraction = CesiumMath.clamp(1 - nextRadius / oldRadius, 0, 0.6)
          this.obs.lon += (p.longitude - this.obs.lon) * fraction
          this.obs.lat += (p.latitude - this.obs.lat) * fraction
          this.obs.surfaceM += (p.height - this.obs.surfaceM) * fraction
        }
      }
    }
    this.orbitDirty = true
  }

  private resetPointers(): void {
    this.setMoveStick(0, 0)
    this.setTouchLift(0)
    this.pointers.clear()
    this.pinch = null
    this.pinchMoved = false
  }

  private pointerPair() {
    if (this.pointers.size !== 2) return null
    const [a, b] = this.pointers.values()
    return {
      x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
      span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    }
  }

  // Pointer moves arrive separately for each finger. Consume the pair together
  // once per camera frame so a parallel drag cannot briefly zoom in and out.
  private applyPinch(): void {
    if (!this.pinchMoved || !this.pinch) return
    this.pinchMoved = false
    const last = this.pinch
    const next = this.pointerPair()
    this.pinch = next
    if (!next || this.animating || this.regime === 'space') return
    if (this.regime === 'orbit' && (next.x !== last.x || next.y !== last.y)) {
      this.panOrbit(next.x - last.x, next.y - last.y)
    }
    if (next.span !== last.span) this.zoom(last.span / next.span, next.x, next.y)
  }

  private onDown(event: PointerEvent): void {
    if (this.animating || this.regime === 'space') return
    const touch = event.pointerType === 'touch'
    const [first] = this.pointers.values()
    if (first && !(first.touch && touch)) return
    this.pointers.set(event.pointerId, {
      x: event.offsetX, y: event.offsetY, touch,
      pan: this.regime === 'orbit' && (event.button === 1 || (event.button === 0 && (event.ctrlKey || event.metaKey)) || event.button === 2),
    })
    this.pinch = this.pointerPair()
    this.pinchMoved = false
    try {
      this.canvas.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic or already-released pointers have no active capture target.
    }
  }

  private onMove(event: PointerEvent): void {
    const drag = this.pointers.get(event.pointerId)
    if (!drag) return
    const dx = event.offsetX - drag.x
    const dy = event.offsetY - drag.y
    drag.x = event.offsetX
    drag.y = event.offsetY
    if (this.pointers.size !== 1) {
      this.pinchMoved = this.pointers.size === 2
      return
    }
    if (this.regime === 'ground' || this.regime === 'fly') {
      // Grab-style in-place look (world follows cursor).
      this.obs.heading -= dx * 0.003
      this.obs.pitch = CesiumMath.clamp(this.obs.pitch + dy * 0.003, GROUND_PITCH_MIN, GROUND_PITCH_MAX)
      return
    }
    if (this.regime !== 'orbit' || !this.orbit) return
    const orbit = this.orbit
    if (drag.pan) return this.panOrbit(dx, dy)
    orbit.azimuth -= dx * 0.005
    orbit.elevation = CesiumMath.clamp(orbit.elevation + dy * 0.004, CesiumMath.toRadians(2), CesiumMath.toRadians(89))
    this.orbitDirty = true
  }

  private panOrbit(dx: number, dy: number): void {
    const orbit = this.orbit
    if (!orbit) return
    // Pan along the camera's current ground-plane right/forward axes.
    const h = orbit.azimuth + Math.PI
    const scale = orbit.radius * 0.0016
    const east = (-dx * Math.cos(h) + dy * Math.sin(h)) * scale
    const north = (dx * Math.sin(h) + dy * Math.cos(h)) * scale
    this.moveObserver(east, north)
    orbit.targetObs = null
    this.orbitDirty = true
    this.requestOrbitPivotSurface()
  }

  private onDoubleClick(event: MouseEvent): void {
    if (this.animating) return
    const pick = this.pickGround(event.offsetX, event.offsetY)
    if (!pick) return
    if (this.regime === 'space') {
      const carto = this.ellipsoid.cartesianToCartographic(pick, this.scratchCarto)
      if (!carto) return
      // Double-click in space re-anchors the observer to the picked ground.
      this.obs.lon = carto.longitude
      this.obs.lat = carto.latitude
      this.obs.surfaceM = carto.height
      this.hasObserver = true
      // Lock the space→orbit band switch for the whole flight: switching mid-way
      // would build the orbit rig from a mid-flight camera while Cesium keeps
      // animating the camera to the destination (rig and camera out of sync).
      const destination = Cartesian3.fromRadians(carto.longitude, carto.latitude, 50_000, this.ellipsoid)
      const distanceKm = Cartesian3.distance(this.viewer.camera.positionWC, destination) / 1000
      const duration = this.flightDurationSeconds(distanceKm, 2.2)
      this.commandLockUntil = performance.now() + duration * 1000 + 400
      this.viewer.camera.flyTo({
        destination,
        orientation: { heading: 0, pitch: CesiumMath.toRadians(-60), roll: 0 },
        duration,
      })
      return
    }
    if (this.regime === 'ground') {
      this.placeGroundAtPoint(pick)
      return
    }
    if (this.regime !== 'orbit' || !this.orbit) return
    const carto = this.ellipsoid.cartesianToCartographic(pick, this.scratchCarto)
    if (!carto) return
    this.orbit.targetObs = { lon: carto.longitude, lat: carto.latitude, surfaceM: carto.height }
    this.orbit.targetRadius = Math.min(this.orbit.radius, 5_000)
    this.orbitDirty = true
  }

  private onSpaceDown(event: KeyboardEvent): void {
    if (this.animating) return
    if ((this.regime !== 'ground' && this.regime !== 'fly') || event.repeat) return
    event.preventDefault()
    this.spaceHeld = true
    this.spaceDownAt = performance.now()
  }

  private onSpaceUp(): void {
    if (this.animating) return
    const regime = this.regime
    if (regime !== 'ground' && regime !== 'fly') { this.spaceHeld = false; return }
    const held = performance.now() - this.spaceDownAt
    this.spaceHeld = false
    this.groundVel = 0
    if (held >= SPACE_TAP_MS) {
      // A hold below the hover height on the ground is a jump; gravity returns it.
      if (regime === 'ground' && this.groundLift > 0 && this.groundLift <= FLY_HOVER_M) this.jumping = true
      return
    }
    const now = performance.now()
    if (now - this.lastSpaceTapAt < SPACE_DOUBLE_MS) {
      this.lastSpaceTapAt = 0
      if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
      if (regime === 'ground') this.enterFly()
      else this.landToGroundFromFly()
      return
    }
    this.lastSpaceTapAt = now
    if (regime !== 'ground') return
    if (this.jumpTimer) clearTimeout(this.jumpTimer)
    this.jumpTimer = setTimeout(() => {
      this.jumpTimer = null
      this.jump()
    }, SPACE_DOUBLE_MS)
  }

  jump(): void {
    if (this.animating || this.regime !== 'ground') return
    this.jumping = true
    this.groundVel = JUMP_MPS
  }

  takeOff(): void {
    if (!this.animating && this.regime === 'ground') this.enterFly()
  }

  // The stick feeds the same movement axes as WASD. Keep input sources
  // separate so releasing a finger never releases a physical key.
  setMoveStick(forward: number, right: number): void {
    const scale = Math.max(1, Math.hypot(forward, right))
    const active = !this.animating && (this.regime === 'ground' || this.regime === 'fly')
    this.stickForward = active ? forward / scale : 0
    this.stickRight = active ? right / scale : 0
  }

  setTouchLift(direction: -1 | 0 | 1): void {
    this.touchLift = !this.animating && this.regime === 'fly' ? direction : 0
  }

  private movementAxes() {
    const keys = this.keys
    const forward = Number(keys.has('KeyW') || keys.has('ArrowUp')) - Number(keys.has('KeyS') || keys.has('ArrowDown'))
    const right = Number(keys.has('KeyD') || keys.has('ArrowRight')) - Number(keys.has('KeyA') || keys.has('ArrowLeft'))
    return { forward: forward || this.stickForward, right: right || this.stickRight }
  }

  /** ground→fly: hover jets on, raising the eye to at least FLY_HOVER_M. */
  private enterFly(): void {
    const agl = this.obs.elevM - this.obs.surfaceM
    const target = Math.max(agl, FLY_HOVER_M)
    this.obs.elevM = this.obs.surfaceM + target
    this.regime = 'fly'
    this.hasObserver = true
    this.groundLift = 0
    this.groundVel = 0
    this.jumping = false
    this.resetFov()
    this.beginBlend()
  }

  // ---- per-regime updates --------------------------------------------------

  private updateGround(delta: number): void {
    const now = performance.now()
    if (this.spaceHeld && now - this.spaceDownAt > SPACE_HOLD_MS) {
      this.groundVel = RISE_MPS
      this.jumping = false
    } else if (this.jumping) {
      this.groundVel -= GRAVITY_MPS2 * delta
    } else {
      this.groundVel = 0
    }
    if (this.groundVel !== 0) {
      this.groundLift += this.groundVel * delta
      if (this.groundLift <= 0) { this.groundLift = 0; this.groundVel = 0; this.jumping = false }
    }
    const keys = this.keys
    const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1
    const { forward, right } = this.movementAxes()
    const step = WALK_MPS * sprint * delta
    this.lastStepM = step
    if (forward || right) {
      const fwd = forward * step * Math.cos(this.obs.pitch)
      const str = right * step
      const { heading } = this.obs
      this.moveObserver(
        Math.sin(heading) * fwd + Math.cos(heading) * str,
        Math.cos(heading) * fwd - Math.sin(heading) * str,
      )
    }
    if (this.terrainSampler) {
      // Follow the terrain every frame with the cached walk sampler: the
      // promise resolves in a microtask for the resident tile, so uphill and
      // downhill steps both update the surface height promptly. Never reuse a
      // stale higher/lower height (downhill float) nor wait for a 1 Hz clamp
      // (uphill clipping).
      this.requestGroundSurface()
    } else {
      const surface = this.surfaceAtObserver()
      if (surface !== undefined) this.obs.surfaceM = surface
    }
    this.obs.elevM = this.obs.surfaceM + EYE_M + this.groundLift
    this.writeCamera(this.observerCartesian(this.obs.elevM), this.obs.heading, this.obs.pitch)
    if (EYE_M + this.groundLift > FLY_HOVER_M) this.enterFly()
  }

  private requestGroundSurface(): void {
    const sampler = this.terrainSampler
    if (!sampler || this.groundSampleInFlight) return
    this.groundSampleInFlight = true
    const lon = this.obs.lon
    const lat = this.obs.lat
    void sampler(CesiumMath.toDegrees(lon), CesiumMath.toDegrees(lat)).then(sampled => {
      this.groundSampleInFlight = false
      if (this.disposed || this.regime !== 'ground') return
      if (sampled === null || !Number.isFinite(sampled)) return
      // Discard a result for a position the observer has already left far behind.
      const dLon = lon - this.obs.lon
      const dLat = lat - this.obs.lat
      if (Math.hypot(dLon * Math.cos(this.obs.lat) * this.radiusM, dLat * this.radiusM) > 3) return
      this.obs.surfaceM = sampled
      this.obs.elevM = sampled + EYE_M + this.groundLift
    }).catch(() => {
      this.groundSampleInFlight = false
    })
  }

  private updateFly(delta: number): void {
    const keys = this.keys
    const vertical = Number(this.spaceHeld) - Number(keys.has('ShiftLeft') || keys.has('ShiftRight')) || this.touchLift
    const { forward, right } = this.movementAxes()
    const surface = this.surfaceAtObserver() ?? this.terrainCacheM ?? this.obs.surfaceM
    this.obs.surfaceM = surface
    const agl = Math.max(this.obs.elevM - this.obs.surfaceM, 0)
    const speed = Math.min(FLY_MAX_MPS, FLY_MPS * (1 + agl / FLY_SPEED_ALT_M))
    const step = speed * delta
    this.lastStepM = step
    if (forward || right) {
      const fwd = forward * step * Math.cos(this.obs.pitch)
      const str = right * step
      const { heading } = this.obs
      this.moveObserver(
        Math.sin(heading) * fwd + Math.cos(heading) * str,
        Math.cos(heading) * fwd - Math.sin(heading) * str,
      )
      this.obs.elevM += forward * step * Math.sin(this.obs.pitch)
    }
    if (vertical) this.obs.elevM += vertical * RISE_MPS * delta
    const floor = this.obs.surfaceM + EYE_M
    if (this.obs.elevM < floor) this.obs.elevM = floor
    this.writeCamera(this.observerCartesian(this.obs.elevM), this.obs.heading, this.obs.pitch)
  }

  private updateOrbit(delta: number): void {
    const orbit = this.orbit
    if (!orbit) return
    // Keyboard pan matches ground/hover: WASD or arrows move the pivot along
    // the camera's horizontal axes, Shift boosts. Both the pivot and its orbit
    // rig translate together, keeping radius and elevation.
    const keys = this.keys
    const forward = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0)
      - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0)
    const right = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0)
      - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0)
    if (forward || right) {
      const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1
      const speed = Math.min(1500, Math.max(20, orbit.radius * 0.1)) * sprint
      const step = speed * delta
      const heading = orbit.azimuth + Math.PI
      const fwd = forward * step
      const str = right * step
      this.moveObserver(
        Math.sin(heading) * fwd + Math.cos(heading) * str,
        Math.cos(heading) * fwd - Math.sin(heading) * str,
      )
      orbit.targetObs = null
      this.orbitDirty = true
      this.lastStepM = step
      this.requestOrbitPivotSurface()
    }
    this.maybeSampleOrbitTerrain(orbit)
    const easing = orbit.targetRadius !== null || orbit.targetObs !== null
    if (!this.orbitDirty && !easing && !this.blendFrom) return
    const ease = Math.min(1, delta * 6)
    if (orbit.targetObs) {
      this.obs.lon += (orbit.targetObs.lon - this.obs.lon) * ease
      this.obs.lat += (orbit.targetObs.lat - this.obs.lat) * ease
      this.obs.surfaceM += (orbit.targetObs.surfaceM - this.obs.surfaceM) * ease
      const dLon = orbit.targetObs.lon - this.obs.lon
      const dLat = orbit.targetObs.lat - this.obs.lat
      const dM = orbit.targetObs.surfaceM - this.obs.surfaceM
      if (Math.abs(dLon) + Math.abs(dLat) < 1e-9 && Math.abs(dM) < 1) orbit.targetObs = null
    }
    if (orbit.targetRadius !== null) {
      orbit.radius += (orbit.targetRadius - orbit.radius) * ease
      if (Math.abs(orbit.radius - orbit.targetRadius) < 1) orbit.targetRadius = null
    }
    this.applyOrbit()
    this.orbitDirty = true
  }

  /** Follow the terrain under the orbit pivot while it pans (drag or WASD),
   *  so orbiting across ridges keeps the target on the ground. */
  private requestOrbitPivotSurface(): void {
    const sampler = this.terrainSampler
    if (!sampler || this.orbitPivotSampleInFlight) return
    this.orbitPivotSampleInFlight = true
    const lon = this.obs.lon
    const lat = this.obs.lat
    void sampler(CesiumMath.toDegrees(lon), CesiumMath.toDegrees(lat)).then(sampled => {
      this.orbitPivotSampleInFlight = false
      if (this.disposed || this.regime !== 'orbit') return
      if (sampled === null || !Number.isFinite(sampled)) return
      const dLon = lon - this.obs.lon
      const dLat = lat - this.obs.lat
      if (Math.hypot(dLon * Math.cos(this.obs.lat) * this.radiusM, dLat * this.radiusM) > 8) return
      if (Math.abs(sampled - this.obs.surfaceM) > 0.01) {
        this.obs.surfaceM = sampled
        this.orbitDirty = true
      }
    }).catch(() => {
      this.orbitPivotSampleInFlight = false
    })
  }

  /** Request a worker terrain sample under the desired orbit camera point when
   *  the orbit moves; the result lifts the camera clear of hillsides. */
  private maybeSampleOrbitTerrain(orbit: OrbitState): void {
    if (!this.terrainSampler) return
    const ellipsoid = this.ellipsoid
    const pivot = this.observerCartesian(this.obs.surfaceM)
    const frame = Transforms.eastNorthUpToFixedFrame(pivot, ellipsoid, this.scratchFrame)
    const horizontal = orbit.radius * Math.cos(orbit.elevation)
    const local = new Cartesian3(
      horizontal * Math.sin(orbit.azimuth),
      horizontal * Math.cos(orbit.azimuth),
      orbit.radius * Math.sin(orbit.elevation),
    )
    Matrix4.multiplyByPoint(frame, local, this.scratchWorld)
    const carto = ellipsoid.cartesianToCartographic(this.scratchWorld, this.scratchCarto)
    if (!carto) return
    const lonDeg = CesiumMath.toDegrees(carto.longitude)
    const latDeg = CesiumMath.toDegrees(carto.latitude)
    const key = `${lonDeg.toFixed(4)},${latDeg.toFixed(4)}`
    if (key === this.orbitTerrainKey || this.orbitTerrainPending) return
    const now = performance.now()
    if (now - this.lastOrbitTerrainAt < ORBIT_TERRAIN_SAMPLE_MS) return
    this.lastOrbitTerrainAt = now
    this.orbitTerrainPending = true
    const requestSeq = ++this.orbitSampleSeq
    const lonRad = carto.longitude
    const latRad = carto.latitude
    void this.terrainSampler(lonDeg, latDeg)
      .then(sampled => {
        if (requestSeq !== this.orbitSampleSeq) return
        this.orbitTerrainPending = false
        if (this.disposed || this.regime !== 'orbit') return
        this.orbitTerrainKey = key
        if (sampled !== null && Number.isFinite(sampled)) {
          this.orbitTerrainM = sampled
          this.orbitTerrainLon = lonRad
          this.orbitTerrainLat = latRad
          this.orbitDirty = true
        }
      })
      .catch(() => {
        if (requestSeq === this.orbitSampleSeq) this.orbitTerrainPending = false
      })
  }

  private applyOrbit(): void {
    const orbit = this.orbit
    if (!orbit) return
    const ellipsoid = this.ellipsoid
    const pivot = this.observerCartesian(this.obs.surfaceM)
    const frame = Transforms.eastNorthUpToFixedFrame(pivot, ellipsoid, this.scratchFrame)
    const horizontal = orbit.radius * Math.cos(orbit.elevation)
    const azimuth = orbit.azimuth
    const local = new Cartesian3(
      horizontal * Math.sin(azimuth),
      horizontal * Math.cos(azimuth),
      orbit.radius * Math.sin(orbit.elevation),
    )
    Matrix4.multiplyByPoint(frame, local, this.scratchWorld)
    const carto = ellipsoid.cartesianToCartographic(this.scratchWorld, this.scratchCarto)
    let ground = -Infinity
    if (carto) {
      const globeHeight = this.viewer.scene.globe.getHeight(carto)
      if (globeHeight !== undefined && Number.isFinite(globeHeight)) ground = Math.max(ground, globeHeight)
      if (this.orbitTerrainM !== null) {
        const dLon = carto.longitude - this.orbitTerrainLon
        const dLat = carto.latitude - this.orbitTerrainLat
        // Reuse the worker sample only when it is at essentially this spot
        // (a loose tolerance let fast orbit/zoom reuse a stale hillside height
        // from hundreds of metres away and clip through ridges).
        const distM = Math.hypot(dLon * Math.cos(carto.latitude) * this.radiusM, dLat * this.radiusM)
        if (distM < 60) ground = Math.max(ground, this.orbitTerrainM)
      }
    }
    const stateVertical = orbit.radius * Math.sin(orbit.elevation)
    let effectiveVertical = stateVertical
    let clearance: number | null = null
    if (Number.isFinite(ground)) {
      const minVertical = ground + ORBIT_CLEARANCE_M - this.obs.surfaceM
      if (minVertical > effectiveVertical) effectiveVertical = minVertical
      clearance = Math.max(0, this.obs.surfaceM + effectiveVertical - ground)
    }
    this.orbitClearanceM = clearance
    if (effectiveVertical !== stateVertical) {
      local.z = effectiveVertical
      Matrix4.multiplyByPoint(frame, local, this.scratchWorld)
    }
    const effectiveElevation = Math.atan2(effectiveVertical, Math.max(1e-6, horizontal))
    this.writeCamera(this.scratchWorld.clone(), azimuth + Math.PI, -effectiveElevation)
  }
}
