/**
 * Four-regime explore camera (Google Earth / MSFS / SpaceEngine family, with a
 * Dyson Sphere Program / Minecraft-creative ground+fly feel): a space regime
 * orbiting the planet centre, an orbit regime around a picked ground point, a
 * ground regime at eye level, and a persistent hover fly regime. Space↔orbit
 * switch on altitude bands with hysteresis; ground↔fly and fly↔orbit are control
 * triggered. Pivot/orientation re-anchor from the live camera so switches never jump.
 *
 * Space and ground reuse Cesium's native ScreenSpaceCameraController (it already
 * zooms toward the cursor, spins the globe at altitude and strafes/looks with
 * collision at eye level); ground adds WASD plus an eye-height clamp. The aerial
 * regime is custom because the native rotate pivots on the ellipsoid centre at
 * altitude, which reads as "locked to the planet centre" once the view is oblique.
 */

import {
  Cartesian3, Cartographic, Cartesian2, Math as CesiumMath, Matrix4, Transforms, type Viewer,
} from 'cesium'
import { orbitLiftoffHeightM, useExploreSettings } from '../../stores/exploreSettings'

/** space = globe orbit (native); orbit = aerial orbit around a ground point;
 *  ground = walking at eye level; fly = persistent hover (jet on, DSP/MC creative)
 *  with ground-like controls but faster. `air`/AirState below hold the ORBIT state. */
export type ExploreRegime = 'space' | 'orbit' | 'ground' | 'fly'

const SPACE_ENTER_M = 2_000_000
const SPACE_EXIT_M = 1_500_000
const GROUND_ENTER_M = 25
/** Shared hover height: double-tap raises the eye to this AGL, and holding Space
 *  past this AGL on the ground switches to persistent fly (below it, a jump). */
const FLY_HOVER_M = 5
/** Fly→orbit at or above this AGL; orbit→fly a little below it (hysteresis so the
 *  boundary does not flap); fly→ground at or below GROUND_LAND_M. */
const FLY_TO_ORBIT_M = 150
const ORBIT_TO_FLY_M = 140
const GROUND_LAND_M = 2
/** Entering orbit from ground/fly lifts to at least this AGL so the hand-off does
 *  not sit inside the orbit→fly band on the next frame. */
const ORBIT_LIFTOFF_M = 160
const EYE_M = 1.7
const WALK_MPS = 12
const FLY_MPS = 40
/** Flight speed grows with AGL: +FLY_MPS per FLY_SPEED_ALT_M of height, capped. */
const FLY_SPEED_ALT_M = 200
const FLY_MAX_MPS = 2000
const MIN_AIR_RADIUS_M = 8
const MAX_AIR_RADIUS_M = 3_000_000
// Ground/fly (Dyson Sphere Program / Minecraft creative hybrid): wheel zooms the
// view (FOV), not height; widening past LIFTOFF_FOV lifts off in place (ground→fly,
// fly→orbit). Space tap = jump (ground), double-tap = toggle fly, hold = ascend.
const GROUND_MIN_FOV = CesiumMath.toRadians(20)
/** Wide but still undistorted lens; past this the wheel zoom-out dollies the
 *  camera upward for a true bird's-eye view instead of fisheye-ing further. */
const GROUND_WIDE_FOV = CesiumMath.toRadians(90)
/** FOV cap when the orbit hand-over is disabled (pure lens zoom, no dolly). */
const GROUND_MAX_FOV = CesiumMath.toRadians(160)
const JUMP_MPS = 6
const GRAVITY_MPS2 = 18
const RISE_MPS = 30
const SPACE_TAP_MS = 200
const SPACE_DOUBLE_MS = 300
const SPACE_HOLD_MS = 200

interface AirState {
  pivot: Cartesian3
  radius: number
  azimuth: number
  elevation: number
  targetPivot: Cartesian3 | null
  targetRadius: number | null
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
  private air: AirState | null = null
  private ground = { yaw: 0, pitch: 0, eye: EYE_M }
  /** Extra height above the eye from jumping / holding Space (m). */
  private groundLift = 0
  /** Bird's-eye dolly height above the resting eye/hover from wheel zoom-out (m). */
  private zoomAltM = 0
  private groundVel = 0
  private jumping = false
  private spaceHeld = false
  private spaceDownAt = 0
  private lastSpaceTapAt = 0
  private jumpTimer: ReturnType<typeof setTimeout> | null = null
  private baseFov = CesiumMath.toRadians(60)
  private keys = new Set<string>()
  private drag: { button: number; pan: boolean; lx: number; ly: number } | null = null
  private forceGround = false
  private airDirty = true
  private groundSurface: number | null = null
  /** Terrain height the ground regime is anchored to (exit band reference). */
  private groundAnchor: number | null = null
  private terrainSampler: ((lon: number, lat: number) => Promise<number | null>) | null = null
  private lastGroundSampleAt = 0
  /** Worker-sampled terrain under the camera, refreshed ~2 Hz; keeps the air eye
   *  above the refined surface at low altitude where getHeight reads nothing. */
  private terrainCacheM: number | null = null
  private lastTerrainSampleAt = 0
  private blendFrom: { pos: Cartesian3; heading: number; pitch: number } | null = null
  private blendT = 0
  private commandLockUntil = 0
  private disposed = false
  private cleanups: Array<() => void> = []
  private scratchFrame = new Matrix4()
  private scratchInv = new Matrix4()
  private scratchLocal = new Cartesian3()
  private scratchWorld = new Cartesian3()
  private scratchCarto = new Cartographic()

  constructor(viewer: Viewer) {
    this.viewer = viewer
    this.canvas = viewer.canvas
    const onWheel = (event: WheelEvent) => this.onWheel(event)
    const onDown = (event: PointerEvent) => this.onDown(event)
    const onMove = (event: PointerEvent) => this.onMove(event)
    const onUp = () => { this.drag = null }
    const onDbl = (event: MouseEvent) => this.onDoubleClick(event)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Space') { this.onSpaceDown(event); return }
      this.keys.add(event.code)
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') { this.onSpaceUp(); return }
      this.keys.delete(event.code)
    }
    this.canvas.addEventListener('wheel', onWheel, { passive: false })
    this.canvas.addEventListener('pointerdown', onDown)
    this.canvas.addEventListener('pointermove', onMove)
    this.canvas.addEventListener('pointerup', onUp)
    this.canvas.addEventListener('dblclick', onDbl)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    this.cleanups.push(() => {
      this.canvas.removeEventListener('wheel', onWheel)
      this.canvas.removeEventListener('pointerdown', onDown)
      this.canvas.removeEventListener('pointermove', onMove)
      this.canvas.removeEventListener('pointerup', onUp)
      this.canvas.removeEventListener('dblclick', onDbl)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    })
    this.setNativeEnabled(true, true)
  }

  setForceGround(on: boolean): void {
    this.forceGround = on
  }

  /** The planet's custom ellipsoid. Every fromDegrees/fromRadians must use it:
   *  the default WGS84 (6371 km) places the camera hundreds of km underground on
   *  a planet whose radius differs from Earth's. */
  private get ellipsoid() {
    return this.viewer.scene.globe.ellipsoid
  }

  /** Point-height source backed by the tile worker (truth/refined), used to place
   *  the ground eye above the local rendered terrain. globe.pick/getHeight only
   *  see resident tiles and return nothing once the eye is underground. */
  setTerrainSampler(fn: (lon: number, lat: number) => Promise<number | null>): void {
    this.terrainSampler = fn
  }

  /** Repository tile jump / entry command: move to a place at a scale-matched
   *  altitude using whichever regime owns the camera afterwards. */
  jumpTo(lat: number, lon: number, heightKm: number): void {
    const height = Math.max(EYE_M, heightKm * 1000)
    // The blend starts from the old camera, so altitude-based regime switching
    // would cancel the command mid-flight; lock it until the blend lands.
    this.commandLockUntil = performance.now() + 700
    const destination = Cartesian3.fromDegrees(lon, lat, height, this.ellipsoid)
    if (height >= SPACE_ENTER_M) {
      this.regime = 'space'
      this.setNativeEnabled(true, true)
      this.viewer.camera.flyTo({
        destination,
        orientation: { heading: 0, pitch: CesiumMath.toRadians(-90), roll: 0 },
        duration: 1.2,
      })
      return
    }
    const pivot = Cartesian3.fromDegrees(lon, lat, 0, this.ellipsoid)
    this.regime = height <= GROUND_ENTER_M ? 'ground' : 'orbit'
    this.setNativeEnabled(false, false)
    if (this.regime === 'ground') {
      this.ground.eye = EYE_M
      this.groundLift = 0
      this.zoomAltM = 0
      this.groundVel = 0
      this.jumping = false
      this.spaceHeld = false
      this.ground.yaw = 0
      this.ground.pitch = CesiumMath.toRadians(-30)
      if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
      const frustum = this.viewer.camera.frustum
      if ('fov' in frustum) {
        this.baseFov = CesiumMath.toRadians(60)
        ;(frustum as { fov: number }).fov = this.baseFov
      }
      this.placeGround(pivot)
      return
    }
    this.air = {
      pivot,
      radius: Math.max(MIN_AIR_RADIUS_M, height),
      // Camera south of the target looking north: heading reads 360 like entry.
      azimuth: Math.PI,
      elevation: CesiumMath.toRadians(55),
      targetPivot: null,
      targetRadius: null,
    }
    this.blendFrom = { pos: this.viewer.camera.positionWC.clone(), heading: this.viewer.camera.heading, pitch: this.viewer.camera.pitch }
    this.blendT = 0
    this.airDirty = true
    this.applyAir()
  }

  update(delta: number): void {
    if (this.disposed) return
    const carto = this.viewer.camera.positionCartographic
    const height = carto.height
    // The ground band is height above the local terrain, not above the ellipsoid:
    // standing on a 4 km mountain the absolute height is 4 km, and an absolute
    // band would flip ground back to air on the very next frame. globe.getHeight
    // returns undefined whenever the precise tile under the camera is not resident
    // (common during/after a fast zoom), so in air we measure against the orbit
    // pivot, which the zoom-to-cursor lerp already rests on the terrain.
    let agl = height
    if (this.regime === 'orbit' && this.air) {
      const pivotCarto = this.ellipsoid.cartesianToCartographic(this.air.pivot, this.scratchCarto)
      agl = height - (pivotCarto ? pivotCarto.height : 0)
    } else if (this.regime === 'ground' || this.regime === 'fly') {
      const base = this.groundAnchor ?? this.terrainCacheM
      if (base !== null) agl = height - base
    }
    this.aglM = agl
    const now = performance.now()
    if (this.terrainSampler && now - this.lastTerrainSampleAt > 500) {
      this.lastTerrainSampleAt = now
      const lon = CesiumMath.toDegrees(carto.longitude)
      const lat = CesiumMath.toDegrees(carto.latitude)
      void this.terrainSampler(lon, lat).then(sampled => {
        if (!this.disposed && sampled !== null && Number.isFinite(sampled)) this.terrainCacheM = sampled
      })
    }
    const previous = this.regime
    const locked = performance.now() < this.commandLockUntil
    if (this.forceGround) this.regime = 'ground'
    else if (locked) {
      // keep the commanded regime while the camera is in flight
    } else if (this.regime === 'space') {
      if (height < SPACE_EXIT_M) this.regime = 'orbit'
    } else if (this.regime === 'orbit') {
      if (height > SPACE_ENTER_M) this.regime = 'space'
      // Low orbit hands over to hovering flight at the same height (it does not
      // drop straight to ground; the fly band decides landing at GROUND_LAND_M).
      else if (agl < ORBIT_TO_FLY_M) this.regime = 'fly'
    } else if (this.regime === 'fly') {
      // Fly persists (no gravity) but hands over to orbit once high enough, and
      // lands when descended to near the surface.
      if (agl > FLY_TO_ORBIT_M) this.regime = 'orbit'
      else if (agl <= GROUND_LAND_M) this.regime = 'ground'
    }
    // ground has no altitude auto-exit: leaving it is an explicit act (Space /
    // wheel / land), so a jump or a short hold never gets pressed back mid-air.
    if (this.regime !== previous) this.enterRegime(this.regime, previous)
    if (this.regime === 'orbit') this.updateAir(delta)
    else if (this.regime === 'ground') { this.updateGround(delta); this.clampGroundEye() }
    else if (this.regime === 'fly') this.updateFly(delta)
    this.airDirty = false
    this.pivotLatLon = this.regime === 'orbit' && this.air ? this.toLatLon(this.air.pivot) : null
  }

  dispose(): void {
    this.disposed = true
    for (const cleanup of this.cleanups) cleanup()
    this.cleanups = []
    this.setNativeEnabled(true, true)
  }

  private resetFov(): void {
    const frustum = this.viewer.camera.frustum
    if ('fov' in frustum) (frustum as { fov: number }).fov = this.baseFov
  }

  private setNativeEnabled(on: boolean, zoom: boolean): void {
    const controller = this.viewer.scene.screenSpaceCameraController
    controller.enableRotate = on
    controller.enableTranslate = on
    // Native zoom only in space: in air our custom wheel owns zoom, and in ground
    // native zoom would drive the eye down to minimumZoomDistance (sinking it).
    controller.enableZoom = zoom
    controller.enableTilt = on
    controller.enableLook = on
  }

  private enterRegime(regime: ExploreRegime, from: ExploreRegime = 'space'): void {
    const camera = this.viewer.camera
    // Regime switches re-anchor the pivot; blend the first 0.4 s from the live
    // camera so any residual frame/derivation mismatch reads as a move, not a jump.
    this.blendFrom = { pos: camera.positionWC.clone(), heading: camera.heading, pitch: camera.pitch }
    this.blendT = 0
    // Only space uses the native controller. Air and ground are fully custom
    // (orbit / free-look + WASD + wheel): native orbit/pan/zoom at low altitude
    // fights the eye clamp and drives the camera into the terrain.
    this.setNativeEnabled(regime === 'space', regime === 'space')
    if (regime !== 'ground') this.resetFov()
    if (regime === 'orbit') {
      const carto = camera.positionCartographic
      if (from === 'ground' || from === 'fly') {
        // Entering orbit from low altitude must preserve (or lift) height, not
        // derive elevation from the look pitch: a shallow/upward look would put
        // the orbit eye near the ground (agl<orbit→fly) and snap straight back.
        // Anchor the pivot directly below at the terrain, choose a fixed oblique
        // elevation, and size the radius so vertical offset = target height.
        const base = this.groundAnchor ?? this.terrainCacheM ?? (this.viewer.scene.globe.getHeight(carto) ?? carto.height)
        const agl = Math.max(carto.height - base, 0)
        const targetHeight = Math.max(agl, ORBIT_LIFTOFF_M)
        const elevation = CesiumMath.toRadians(55)
        const pivot = Cartesian3.fromRadians(carto.longitude, carto.latitude, base, this.ellipsoid)
        this.air = {
          pivot,
          radius: Math.max(MIN_AIR_RADIUS_M, targetHeight / Math.sin(elevation)),
          azimuth: camera.heading + Math.PI,
          elevation,
          targetPivot: null,
          targetRadius: null,
        }
        this.airDirty = true
        return
      }
      // From space: re-anchor around a screen-centre pick, preserving heading/pitch.
      const pivot = this.pickGroundAtScreenCentre() ?? this.groundPointBelowCamera()
      const frame = Transforms.eastNorthUpToFixedFrame(pivot, this.viewer.scene.globe.ellipsoid, this.scratchFrame)
      Matrix4.inverseTransformation(frame, this.scratchInv)
      Matrix4.multiplyByPoint(this.scratchInv, camera.positionWC, this.scratchLocal)
      const radius = Math.max(MIN_AIR_RADIUS_M, Cartesian3.magnitude(this.scratchLocal))
      this.air = {
        pivot,
        radius,
        // Preserve the live heading/pitch: deriving them from the pivot vector
        // spins the view (atan2 of a near-zero horizontal offset at nadir).
        azimuth: camera.heading + Math.PI,
        elevation: CesiumMath.clamp(-camera.pitch, CesiumMath.toRadians(2), CesiumMath.toRadians(89)),
        targetPivot: null,
        targetRadius: null,
      }
      this.airDirty = true
      return
    }
    if (regime === 'fly') {
      // Persistent hover (jet on): keep the current height, no gravity. Controls
      // mirror ground (free-look + WASD) but faster; Space ascends, Shift descends.
      this.commandLockUntil = performance.now() + 300
      this.ground.yaw = camera.heading
      this.ground.pitch = CesiumMath.clamp(camera.pitch, -1.45, 1.2)
      this.groundLift = 0
      this.zoomAltM = 0
      this.groundVel = 0
      this.jumping = false
      if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
      const carto = camera.positionCartographic
      if (this.groundAnchor === null) this.groundAnchor = this.terrainCacheM ?? carto.height - EYE_M
      this.air = null
      return
    }
    if (regime === 'ground') {
      // The 0.4 s descent crosses terrain whose tiles may not be loaded yet;
      // without a lock a missing surface reads as a huge AGL and flips the
      // regime back to air mid-flight, re-anchoring a far-away pivot.
      this.commandLockUntil = performance.now() + 1200
      const carto = camera.positionCartographic
      this.ground.yaw = camera.heading
      this.ground.pitch = CesiumMath.clamp(camera.pitch, -1.45, 1.2)
      this.ground.eye = EYE_M
      this.groundLift = 0
      this.zoomAltM = 0
      this.groundVel = 0
      this.jumping = false
      this.spaceHeld = false
      if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
      const frustum = camera.frustum
      if ('fov' in frustum) {
        this.baseFov = CesiumMath.toRadians(60)
        ;(frustum as { fov: number }).fov = this.baseFov
      }
      // Land on the air orbit pivot, but the eye must clear the REFINED terrain
      // that loads as we approach: the air-LOD pick can sit below it, and an eye
      // underground makes Cesium cull every tile (the view collapses to skybox).
      const airPivot = this.air ? this.ellipsoid.cartesianToCartographic(this.air.pivot, this.scratchCarto) : null
      const lon = airPivot ? airPivot.longitude : carto.longitude
      const lat = airPivot ? airPivot.latitude : carto.latitude
      const fallback = airPivot ? airPivot.height : (this.viewer.scene.globe.getHeight(carto) ?? 0)
      void this.placeGroundAt(lon, lat, fallback)
      return
    }
    this.air = null
    const carto = camera.positionCartographic
    this.viewer.camera.flyTo({
      destination: Cartesian3.fromRadians(carto.longitude, carto.latitude, Math.max(SPACE_EXIT_M, carto.height), this.ellipsoid),
      orientation: { heading: camera.heading, pitch: CesiumMath.toRadians(-90), roll: 0 },
      duration: 0.6,
    })
  }

  private groundPointBelowCamera(): Cartesian3 {
    const carto = this.viewer.camera.positionCartographic
    return Cartesian3.fromRadians(carto.longitude, carto.latitude, 0, this.ellipsoid)
  }

  private pickGround(windowX: number, windowY: number): Cartesian3 | undefined {
    const ray = this.viewer.camera.getPickRay(new Cartesian2(windowX, windowY))
    return ray ? this.viewer.scene.globe.pick(ray, this.viewer.scene) : undefined
  }

  private pickGroundAtScreenCentre(): Cartesian3 | undefined {
    return this.pickGround(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2)
  }

  private toLatLon(point: Cartesian3): { lat: number; lon: number } {
    const carto = this.viewer.scene.globe.ellipsoid.cartesianToCartographic(point, this.scratchCarto)
    return carto
      ? { lat: CesiumMath.toDegrees(carto.latitude), lon: CesiumMath.toDegrees(carto.longitude) }
      : { lat: 0, lon: 0 }
  }

  private onWheel(event: WheelEvent): void {
    if (this.regime === 'space') return
    event.preventDefault()
    if (this.regime === 'fly') {
      // In hover flight the altitude is owned by Space/Shift, so the wheel only
      // zooms the lens: it must never raise the camera (which used to push AGL
      // past the fly→orbit band and jump into orbit on a zoom-out).
      const frustum = this.viewer.camera.frustum
      if (!('fov' in frustum)) return
      const persp = frustum as { fov: number }
      persp.fov = CesiumMath.clamp(persp.fov * Math.exp(event.deltaY * 0.0012), GROUND_MIN_FOV, GROUND_WIDE_FOV)
      return
    }
    if (this.regime === 'ground') {
      // Ground wheel: first widen the lens up to a comfortable FOV; past that it
      // dollies the camera upward for a true bird's-eye view (unlimited zoom-out,
      // not a fisheye-pinned FOV cap), handing over to orbit when it reaches the
      // configured horizon-dip height. With the hand-over disabled the wheel stays
      // a pure FOV zoom.
      const frustum = this.viewer.camera.frustum
      if (!('fov' in frustum)) return
      const persp = frustum as { fov: number }
      const liftoffDeg = useExploreSettings.getState().orbitLiftoffDeg
      const liftoffM = liftoffDeg === null
        ? null
        : orbitLiftoffHeightM(liftoffDeg, this.viewer.scene.globe.ellipsoid.maximumRadius)
      const enabled = liftoffM !== null
      const delta = event.deltaY
      const factor = Math.exp(delta * 0.0012)
      const maxFov = enabled ? GROUND_WIDE_FOV : GROUND_MAX_FOV
      const camera = this.viewer.camera
      const carto = camera.positionCartographic
      const base = this.groundAnchor ?? this.terrainCacheM ?? (carto.height - EYE_M)
      const rest = this.ground.eye + this.groundLift
      const agl = Math.max(carto.height - base, 0)

      if (delta > 0) {
        // zoom out
        if (persp.fov < maxFov - 1e-6) {
          persp.fov = CesiumMath.clamp(persp.fov * factor, GROUND_MIN_FOV, maxFov)
          return
        }
        if (!enabled) return // pure lens zoom, never rises or enters orbit
        const goal = Math.max(liftoffM!, rest + 1)
        const step = Math.max(5, (goal - rest) * 0.08)
        const nextAgl = Math.max(agl * factor, agl + step)
        if (nextAgl >= liftoffM!) { this.enterOrbitAt(liftoffM!); return }
        this.zoomAltM = Math.max(0, nextAgl - rest)
        return
      }
      // zoom in
      if (this.zoomAltM > 0.01) {
        this.zoomAltM = Math.max(0, this.zoomAltM * factor - 4)
        return
      }
      persp.fov = CesiumMath.clamp(persp.fov * factor, GROUND_MIN_FOV, maxFov)
      return
    }
    const air = this.air
    if (!air) return
    // Ease toward a target radius instead of stepping it per wheel event: the
    // native space zoom has inertia, and an immediate per-event radius read as
    // notchy next to it. updateAir converges radius/pivot over ~1/6 s.
    const oldRadius = air.targetRadius ?? air.radius
    const nextRadius = CesiumMath.clamp(oldRadius * Math.exp(event.deltaY * 0.0012), MIN_AIR_RADIUS_M, MAX_AIR_RADIUS_M)
    air.targetRadius = nextRadius
    // Zoom toward the cursor: converge the pivot onto the picked point by the
    // fraction of distance removed, so the cursor target stays under the cursor.
    if (nextRadius < oldRadius) {
      const pick = this.pickGround(event.offsetX, event.offsetY)
      if (pick) {
        const fraction = CesiumMath.clamp(1 - nextRadius / oldRadius, 0, 0.6)
        air.targetPivot = Cartesian3.lerp(air.pivot, pick, fraction, new Cartesian3())
      }
    }
    this.airDirty = true
  }

  private onDown(event: PointerEvent): void {
    if (this.regime !== 'orbit' && this.regime !== 'ground' && this.regime !== 'fly') return
    this.drag = {
      button: event.button,
      // Ground drag is free-look only (no pan): native orbit/pan at eye level
      // drives the camera into the terrain (clipping), so position never moves.
      pan: this.regime === 'orbit' && (event.button === 1 || (event.button === 0 && (event.ctrlKey || event.metaKey)) || event.button === 2),
      lx: event.clientX,
      ly: event.clientY,
    }
    try {
      this.canvas.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic or already-released pointers have no active capture target.
    }
  }

  private onMove(event: PointerEvent): void {
    const drag = this.drag
    if (!drag) return
    const dx = event.clientX - drag.lx
    const dy = event.clientY - drag.ly
    drag.lx = event.clientX
    drag.ly = event.clientY
    if (this.regime === 'ground' || this.regime === 'fly') {
      // Free-look: rotate heading/pitch in place; height is owned by Space/clamp,
      // so dragging on the ground can no longer push the camera through the surface.
      // Grab-style (world follows the cursor), matching the globe/orbit drag feel.
      this.ground.yaw -= dx * 0.003
      this.ground.pitch = CesiumMath.clamp(this.ground.pitch + dy * 0.003, -1.45, 1.2)
      this.viewer.camera.setView({
        destination: this.viewer.camera.positionWC,
        orientation: { heading: this.ground.yaw, pitch: this.ground.pitch, roll: 0 },
      })
      return
    }
    if (this.regime !== 'orbit') return
    const air = this.air
    if (!air) return
    if (drag.pan) {
      // Pan in the camera's current ground-plane axes (screen right/forward), not
      // fixed east/north: after the view is rotated, a fixed world axis makes the
      // map slide sideways relative to the cursor. heading is clockwise from north,
      // so screen-right in ENU is (cos h, -sin h) and forward is (sin h, cos h).
      const frame = Transforms.eastNorthUpToFixedFrame(air.pivot, this.viewer.scene.globe.ellipsoid, this.scratchFrame)
      const scale = air.radius * 0.0016
      const h = this.viewer.camera.heading
      const east = (-dx * Math.cos(h) + dy * Math.sin(h)) * scale
      const north = (dx * Math.sin(h) + dy * Math.cos(h)) * scale
      const offset = new Cartesian3(east, north, 0)
      Matrix4.multiplyByPoint(frame, offset, this.scratchWorld)
      Cartesian3.subtract(this.scratchWorld, air.pivot, this.scratchWorld)
      Cartesian3.add(air.pivot, this.scratchWorld, air.pivot)
      air.targetPivot = null
      this.airDirty = true
      return
    }
    air.azimuth -= dx * 0.005
    air.elevation = CesiumMath.clamp(air.elevation + dy * 0.004, CesiumMath.toRadians(2), CesiumMath.toRadians(89))
    this.airDirty = true
  }

  private onDoubleClick(event: MouseEvent): void {
    const pick = this.pickGround(event.offsetX, event.offsetY)
    if (!pick) return
    if (this.regime === 'space') {
      const carto = this.viewer.scene.globe.ellipsoid.cartesianToCartographic(pick, this.scratchCarto)
      if (!carto) return
      this.viewer.camera.flyTo({
        destination: Cartesian3.fromRadians(carto.longitude, carto.latitude, 50_000, this.ellipsoid),
        orientation: { heading: 0, pitch: CesiumMath.toRadians(-60), roll: 0 },
        duration: 1.2,
      })
      return
    }
    if (this.regime === 'ground') {
      this.placeGround(pick)
      return
    }
    const air = this.air
    if (!air) return
    air.targetPivot = pick
    air.targetRadius = Math.min(air.radius, 5_000)
    this.airDirty = true
  }

  private updateAir(delta: number): void {
    const air = this.air
    if (!air) return
    if (this.blendFrom) this.blendT += delta
    const easing = air.targetPivot !== null || air.targetRadius !== null
    if (!this.airDirty && !easing && !this.blendFrom) return
    const ease = Math.min(1, delta * 6)
    if (air.targetPivot) {
      Cartesian3.lerp(air.pivot, air.targetPivot, ease, air.pivot)
      if (Cartesian3.distance(air.pivot, air.targetPivot) < 1) air.targetPivot = null
    }
    if (air.targetRadius !== null) {
      air.radius += (air.targetRadius - air.radius) * ease
      if (Math.abs(air.radius - air.targetRadius) < 1) air.targetRadius = null
    }
    this.applyAir()
    this.airDirty = true
  }

  private applyAir(): void {
    const air = this.air
    if (!air) return
    const ellipsoid = this.viewer.scene.globe.ellipsoid
    const frame = Transforms.eastNorthUpToFixedFrame(air.pivot, ellipsoid, this.scratchFrame)
    const horizontal = air.radius * Math.cos(air.elevation)
    const local = new Cartesian3(
      horizontal * Math.sin(air.azimuth),
      horizontal * Math.cos(air.azimuth),
      air.radius * Math.sin(air.elevation),
    )
    Matrix4.multiplyByPoint(frame, local, this.scratchWorld)
    // Keep the eye above the loaded terrain so oblique views never dip underground.
    const carto = ellipsoid.cartesianToCartographic(this.scratchWorld, this.scratchCarto)
    if (carto) {
      // getHeight only sees resident tiles; the worker cache covers the refined
      // surface so a low oblique eye never dips underground (which culls the globe).
      const sampled = this.terrainCacheM
      const surface = Math.max(this.viewer.scene.globe.getHeight(carto) ?? -Infinity, sampled ?? -Infinity)
      if (Number.isFinite(surface) && carto.height < surface + 2) {
        carto.height = surface + 2
        Cartesian3.fromRadians(carto.longitude, carto.latitude, carto.height, ellipsoid, this.scratchWorld)
      }
    }
    this.writeCamera(this.scratchWorld.clone(), air.azimuth + Math.PI, -air.elevation)
  }

  private writeCamera(destination: Cartesian3, heading: number, pitch: number): void {
    const camera = this.viewer.camera
    if (this.blendFrom && this.blendT < 0.4) {
      const t = CesiumMath.clamp(this.blendT / 0.4, 0, 1)
      const k = t * t * (3 - 2 * t)
      Cartesian3.lerp(this.blendFrom.pos, destination, k, destination)
      // Wrap the heading delta to the short way round: azimuth+pi can land a
      // full turn away from the live heading and a raw lerp spins the view.
      let dHeading = (heading - this.blendFrom.heading) % (2 * Math.PI)
      if (dHeading > Math.PI) dHeading -= 2 * Math.PI
      if (dHeading < -Math.PI) dHeading += 2 * Math.PI
      heading = this.blendFrom.heading + dHeading * k
      pitch = this.blendFrom.pitch + (pitch - this.blendFrom.pitch) * k
      if (this.blendT >= 0.4) this.blendFrom = null
    }
    camera.setView({ destination, orientation: { heading, pitch, roll: 0 } })
  }

  private placeGround(pivot: Cartesian3): void {
    const carto = this.ellipsoid.cartesianToCartographic(pivot, this.scratchCarto)
    if (!carto) return
    // A double-click pick already rests on the rendered terrain; prefer its own
    // height, then let the worker sample clear any refined relief above it.
    const fallback = this.viewer.scene.globe.getHeight(carto) ?? carto.height
    void this.placeGroundAt(carto.longitude, carto.latitude, fallback)
  }

  /** Place the eye above the local refined terrain (worker sample), falling back
   *  to the air-LOD pick height when no sampler is wired (static mode). */
  private async placeGroundAt(lon: number, lat: number, fallback: number): Promise<void> {
    let anchor = fallback
    if (this.terrainSampler) {
      const sampled = await this.terrainSampler(CesiumMath.toDegrees(lon), CesiumMath.toDegrees(lat))
      if (sampled !== null && Number.isFinite(sampled)) anchor = Math.max(anchor, sampled)
    }
    if (this.disposed || this.regime !== 'ground') return
    this.groundAnchor = anchor
    this.groundSurface = anchor
    this.lastGroundSampleAt = performance.now()
    this.commandLockUntil = performance.now() + 450
    this.viewer.camera.flyTo({
      destination: Cartesian3.fromRadians(lon, lat, anchor + this.ground.eye, this.ellipsoid),
      orientation: { heading: this.ground.yaw, pitch: this.ground.pitch, roll: 0 },
      duration: 0.4,
    })
  }

  /** Keep the eye above the local terrain while in ground. The worker sample is
   *  refreshed about once a second (refinement keeps loading after entry); between
   *  refreshes the cached anchor raises the eye if it ever dips below the surface.
   *  Only raises, never lowers, so wheel-out can still lift the camera to air. */
  private clampGroundEye(): void {
    const now = performance.now()
    if (this.terrainSampler && now - this.lastGroundSampleAt > 1000) {
      this.lastGroundSampleAt = now
      const carto = this.viewer.camera.positionCartographic
      const lon = CesiumMath.toDegrees(carto.longitude)
      const lat = CesiumMath.toDegrees(carto.latitude)
      void this.terrainSampler(lon, lat).then(sampled => {
        if (this.disposed || this.regime !== 'ground' || sampled === null || !Number.isFinite(sampled)) return
        if (this.groundAnchor === null || sampled > this.groundAnchor) {
          this.groundAnchor = sampled
          this.groundSurface = sampled
        }
      })
    }
    if (this.groundAnchor === null) return
    const camera = this.viewer.camera
    const carto = camera.positionCartographic
    const target = this.groundAnchor + this.ground.eye
    if (carto.height < target - 0.01) {
      camera.position = Cartesian3.fromRadians(carto.longitude, carto.latitude, target, this.ellipsoid)
    }
  }

  private updateGround(delta: number): void {
    const keys = this.keys
    const camera = this.viewer.camera
    const now = performance.now()
    // Vertical: holding Space ascends; a tap imparted a jump velocity that gravity
    // pulls back to the eye. Height is owned here, never by the wheel.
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
    const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1
    let forward = 0
    let right = 0
    if (keys.has('KeyW') || keys.has('ArrowUp')) forward += 1
    if (keys.has('KeyS') || keys.has('ArrowDown')) forward -= 1
    if (keys.has('KeyD') || keys.has('ArrowRight')) right += 1
    if (keys.has('KeyA') || keys.has('ArrowLeft')) right -= 1
    const step = WALK_MPS * sprint * delta
    this.lastStepM = step
    if (forward) camera.moveForward(forward * step)
    if (right) camera.moveRight(right * step)
    // Follow the terrain underfoot while walking so climbing a slope does not read
    // as leaving the ground regime.
    const carto = camera.positionCartographic
    const surface = this.viewer.scene.globe.getHeight(carto)
    if (surface !== undefined) {
      this.groundSurface = surface
      this.groundAnchor = surface
    }
    const base = this.groundAnchor ?? this.groundSurface ?? (carto.height - this.ground.eye - this.groundLift - this.zoomAltM)
    const height = base + this.ground.eye + this.groundLift + this.zoomAltM
    if (Math.abs(carto.height - height) > 0.01) {
      camera.position = Cartesian3.fromRadians(carto.longitude, carto.latitude, height, this.ellipsoid)
    }
    this.eyeM = this.ground.eye + this.groundLift
    // Holding Space past the hover height switches to persistent fly (jet on); a
    // shorter hold is a jump and falls back on release (handled in onSpaceUp).
    if (this.groundLift > FLY_HOVER_M) this.enterFly()
  }

  /** Persistent hover (Dyson Sphere Program / MC creative). Raise the eye to at
   *  least FLY_HOVER_M so a double-tap from the eye visibly lifts off. */
  /** Hand over from ground to orbit at a chosen vertical offset (bird's-eye dolly
   *  reached the configured height); locks the regime across the 0.4 s blend. */
  private enterOrbitAt(heightM: number): void {
    const from = this.regime
    this.regime = 'orbit'
    this.enterRegime('orbit', from)
    if (this.air) {
      this.air.radius = Math.max(ORBIT_LIFTOFF_M, heightM) / Math.sin(this.air.elevation)
      this.airDirty = true
    }
    this.commandLockUntil = performance.now() + 600
  }

  private enterFly(): void {
    const camera = this.viewer.camera
    const carto = camera.positionCartographic
    const base = this.groundAnchor ?? this.terrainCacheM ?? carto.height - EYE_M
    const agl = carto.height - base
    const target = Math.max(agl, FLY_HOVER_M)
    if (target > agl + 0.01) {
      camera.position = Cartesian3.fromRadians(carto.longitude, carto.latitude, base + target, this.ellipsoid)
    }
    this.regime = 'fly'
    this.enterRegime('fly', 'ground')
  }

  /** Land in place: drop to the eye above the terrain anchor and walk. */
  landToGround(): void {
    const from = this.regime
    if (from !== 'fly' && from !== 'orbit') return
    this.regime = 'ground'
    this.enterRegime('ground', from)
  }

  private updateFly(delta: number): void {
    const keys = this.keys
    const camera = this.viewer.camera
    // Space ascends, Shift descends (MC creative); no gravity while the jet is on.
    let vertical = 0
    if (this.spaceHeld) vertical += 1
    if (keys.has('ShiftLeft') || keys.has('ShiftRight')) vertical -= 1
    let forward = 0
    let right = 0
    if (keys.has('KeyW') || keys.has('ArrowUp')) forward += 1
    if (keys.has('KeyS') || keys.has('ArrowDown')) forward -= 1
    if (keys.has('KeyD') || keys.has('ArrowRight')) right += 1
    if (keys.has('KeyA') || keys.has('ArrowLeft')) right -= 1
    const carto = camera.positionCartographic
    const base = this.groundAnchor ?? this.terrainCacheM ?? (carto.height - EYE_M)
    const agl = Math.max(carto.height - base, 0)
    // Flight speed grows with height above ground so crossing a mountain is easy:
    // FLY_MPS at the surface, doubling every FLY_SPEED_ALT_M, capped at FLY_MAX_MPS.
    const speed = Math.min(FLY_MAX_MPS, FLY_MPS * (1 + agl / FLY_SPEED_ALT_M))
    const step = speed * delta
    this.lastStepM = step
    if (forward) camera.moveForward(forward * step)
    if (right) camera.moveRight(right * step)
    // Ascend/descend along geodetic up, not camera up (camera up is nearly
    // horizontal at a steep look pitch, so moveUp would barely climb).
    if (vertical) {
      camera.position = Cartesian3.fromRadians(carto.longitude, carto.latitude, carto.height + vertical * RISE_MPS * delta, this.ellipsoid)
    }
    const nowCarto = camera.positionCartographic
    const surface = this.viewer.scene.globe.getHeight(nowCarto) ?? this.terrainCacheM ?? this.groundAnchor
    if (surface !== undefined && surface !== null) {
      this.groundSurface = surface
      this.groundAnchor = surface
      // Never dip underground; landing near the surface is handled by the AGL band.
      const floor = surface + this.ground.eye
      if (nowCarto.height < floor) {
        camera.position = Cartesian3.fromRadians(nowCarto.longitude, nowCarto.latitude, floor, this.ellipsoid)
      }
    }
    this.eyeM = camera.positionCartographic.height - (this.groundAnchor ?? camera.positionCartographic.height)
  }

  private onSpaceDown(event: KeyboardEvent): void {
    if ((this.regime !== 'ground' && this.regime !== 'fly') || event.repeat) return
    event.preventDefault()
    this.spaceHeld = true
    this.spaceDownAt = performance.now()
  }

  private onSpaceUp(): void {
    const regime = this.regime
    if (regime !== 'ground' && regime !== 'fly') { this.spaceHeld = false; return }
    const held = performance.now() - this.spaceDownAt
    this.spaceHeld = false
    this.groundVel = 0
    if (held >= SPACE_TAP_MS) {
      // A hold that stayed below the hover height is a jump: let gravity bring it
      // back. Past the hover height updateGround already switched to persistent fly.
      if (regime === 'ground' && this.groundLift > 0 && this.groundLift <= FLY_HOVER_M) {
        this.jumping = true
      }
      return
    }
    const now = performance.now()
    if (now - this.lastSpaceTapAt < SPACE_DOUBLE_MS) {
      // double tap toggles: ground→fly (jet on), fly→ground (land), MC-style
      this.lastSpaceTapAt = 0
      if (this.jumpTimer) { clearTimeout(this.jumpTimer); this.jumpTimer = null }
      if (regime === 'ground') this.enterFly()
      else this.landToGround()
      return
    }
    this.lastSpaceTapAt = now
    if (regime !== 'ground') return
    // single tap: jump, deferred past the double-tap window so a second tap cancels it
    if (this.jumpTimer) clearTimeout(this.jumpTimer)
    this.jumpTimer = setTimeout(() => {
      this.jumpTimer = null
      if (this.regime !== 'ground') return
      this.jumping = true
      this.groundVel = JUMP_MPS
    }, SPACE_DOUBLE_MS)
  }

  /** Leave the ground in place: pivot directly below the camera at the terrain
   *  anchor, radius = current AGL, so the hand-off to flight reads as lifting off
   *  rather than jumping to a far screen-centre pick. */
}
