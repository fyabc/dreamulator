/**
 * Three-regime explore camera, the control scheme seamless globe engines converge
 * on (Google Earth / MSFS / SpaceEngine family): a space regime orbiting the
 * planet centre, an aerial regime orbiting a picked ground point, and a ground
 * regime at eye level. Regimes switch on altitude bands with hysteresis and the
 * pivot/orientation are re-anchored from the live camera so switches never jump.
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

export type ExploreRegime = 'space' | 'air' | 'ground'

const SPACE_ENTER_M = 2_000_000
const SPACE_EXIT_M = 1_500_000
const GROUND_ENTER_M = 25
const GROUND_EXIT_M = 60
const EYE_M = 1.7
const WALK_MPS = 12
const MIN_AIR_RADIUS_M = 8
const MAX_AIR_RADIUS_M = 3_000_000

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
  private viewer: Viewer
  private canvas: HTMLCanvasElement
  private air: AirState | null = null
  private ground = { yaw: 0, pitch: 0, eye: EYE_M }
  private keys = new Set<string>()
  private drag: { button: number; pan: boolean; lx: number; ly: number } | null = null
  private forceGround = false
  private airDirty = true
  private groundSurface: number | null = null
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
    const onKeyDown = (event: KeyboardEvent) => { this.keys.add(event.code) }
    const onKeyUp = (event: KeyboardEvent) => { this.keys.delete(event.code) }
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
    this.setNativeEnabled(true)
  }

  setForceGround(on: boolean): void {
    this.forceGround = on
  }

  /** Repository tile jump / entry command: move to a place at a scale-matched
   *  altitude using whichever regime owns the camera afterwards. */
  jumpTo(lat: number, lon: number, heightKm: number): void {
    const height = Math.max(EYE_M, heightKm * 1000)
    // The blend starts from the old camera, so altitude-based regime switching
    // would cancel the command mid-flight; lock it until the blend lands.
    this.commandLockUntil = performance.now() + 700
    const destination = Cartesian3.fromDegrees(lon, lat, height)
    if (height >= SPACE_ENTER_M) {
      this.regime = 'space'
      this.setNativeEnabled(true)
      this.viewer.camera.flyTo({
        destination,
        orientation: { heading: 0, pitch: CesiumMath.toRadians(-90), roll: 0 },
        duration: 1.2,
      })
      return
    }
    const pivot = Cartesian3.fromDegrees(lon, lat, 0)
    this.regime = height <= GROUND_ENTER_M ? 'ground' : 'air'
    this.setNativeEnabled(this.regime !== 'air')
    if (this.regime === 'ground') {
      this.ground.eye = EYE_M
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
    const height = this.viewer.camera.positionCartographic.height
    const previous = this.regime
    const locked = performance.now() < this.commandLockUntil
    if (this.forceGround) this.regime = 'ground'
    else if (locked) {
      // keep the commanded regime while the camera is in flight
    } else if (this.regime === 'space') {
      if (height < SPACE_EXIT_M) this.regime = 'air'
    } else if (this.regime === 'air') {
      if (height > SPACE_ENTER_M) this.regime = 'space'
      else if (this.air && this.air.radius < GROUND_ENTER_M) this.regime = 'ground'
    } else if (!this.forceGround && height > GROUND_EXIT_M) {
      this.regime = 'air'
    }
    if (this.regime !== previous) this.enterRegime(this.regime)
    if (this.regime === 'air') this.updateAir(delta)
    else if (this.regime === 'ground') this.updateGround(delta)
    this.airDirty = false
    this.pivotLatLon = this.regime === 'space' || !this.air ? null : this.toLatLon(this.air.pivot)
  }

  dispose(): void {
    this.disposed = true
    for (const cleanup of this.cleanups) cleanup()
    this.cleanups = []
    this.setNativeEnabled(true)
  }

  private setNativeEnabled(on: boolean): void {
    const controller = this.viewer.scene.screenSpaceCameraController
    controller.enableRotate = on
    controller.enableTranslate = on
    controller.enableZoom = on
    controller.enableTilt = on
    controller.enableLook = on
  }

  private enterRegime(regime: ExploreRegime): void {
    const camera = this.viewer.camera
    // Regime switches re-anchor the pivot; blend the first 0.4 s from the live
    // camera so any residual frame/derivation mismatch reads as a move, not a jump.
    this.blendFrom = { pos: camera.positionWC.clone(), heading: camera.heading, pitch: camera.pitch }
    this.blendT = 0
    // Ground reuses the native controller too (its low-altitude strafe/look and
    // collision detection are engine-coherent); only WASD and the eye clamp are
    // ours. Space and ground native, aerial custom.
    this.setNativeEnabled(regime !== 'air')
    if (regime === 'air') {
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
    if (regime === 'ground') {
      const carto = camera.positionCartographic
      this.ground.yaw = camera.heading
      this.ground.pitch = CesiumMath.clamp(camera.pitch, -1.2, 1.2)
      this.ground.eye = EYE_M
      this.groundSurface = null
      const pivot = Cartesian3.fromRadians(carto.longitude, carto.latitude, 0)
      const pc = this.viewer.scene.globe.ellipsoid.cartesianToCartographic(pivot, this.scratchCarto)
      const surface = pc ? this.viewer.scene.globe.getHeight(pc) : undefined
      if (surface !== undefined) this.groundSurface = surface
      this.viewer.camera.flyTo({
        destination: Cartesian3.fromRadians(carto.longitude, carto.latitude, (this.groundSurface ?? 0) + this.ground.eye),
        orientation: { heading: this.ground.yaw, pitch: this.ground.pitch, roll: 0 },
        duration: 0.4,
      })
      return
    }
    this.air = null
    const carto = camera.positionCartographic
    this.viewer.camera.flyTo({
      destination: Cartesian3.fromRadians(carto.longitude, carto.latitude, Math.max(SPACE_EXIT_M, carto.height)),
      orientation: { heading: camera.heading, pitch: CesiumMath.toRadians(-90), roll: 0 },
      duration: 0.6,
    })
  }

  private groundPointBelowCamera(): Cartesian3 {
    const carto = this.viewer.camera.positionCartographic
    return Cartesian3.fromRadians(carto.longitude, carto.latitude, 0)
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
    const air = this.air
    if (!air) return
    const oldRadius = air.radius
    air.radius = CesiumMath.clamp(oldRadius * Math.exp(event.deltaY * 0.0012), MIN_AIR_RADIUS_M, MAX_AIR_RADIUS_M)
    // Zoom toward the cursor: converge the pivot onto the picked point by the
    // fraction of distance removed, so the cursor target stays under the cursor.
    if (air.radius < oldRadius) {
      const pick = this.pickGround(event.offsetX, event.offsetY)
      if (pick) {
        const fraction = CesiumMath.clamp(1 - air.radius / oldRadius, 0, 0.6)
        Cartesian3.lerp(air.pivot, pick, fraction, air.pivot)
      }
    }
    air.targetRadius = null
    air.targetPivot = null
    this.airDirty = true
  }

  private onDown(event: PointerEvent): void {
    if (this.regime !== 'air') return
    this.drag = {
      button: event.button,
      pan: event.button === 1 || (event.button === 0 && (event.ctrlKey || event.metaKey)) || event.button === 2,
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
    if (!drag || this.regime !== 'air') return
    const dx = event.clientX - drag.lx
    const dy = event.clientY - drag.ly
    drag.lx = event.clientX
    drag.ly = event.clientY
    const air = this.air
    if (!air) return
    if (drag.pan) {
      const frame = Transforms.eastNorthUpToFixedFrame(air.pivot, this.viewer.scene.globe.ellipsoid, this.scratchFrame)
      const scale = air.radius * 0.0016
      const offset = new Cartesian3(-dx * scale, dy * scale, 0)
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
        destination: Cartesian3.fromRadians(carto.longitude, carto.latitude, 50_000),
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
      const surface = this.viewer.scene.globe.getHeight(carto)
      if (surface !== undefined && carto.height < surface + 2) {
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
    const carto = this.viewer.scene.globe.ellipsoid.cartesianToCartographic(pivot, this.scratchCarto)
    if (!carto) return
    const surface = this.viewer.scene.globe.getHeight(carto)
    if (surface !== undefined) this.groundSurface = surface
    Cartesian3.fromRadians(carto.longitude, carto.latitude, (this.groundSurface ?? 0) + this.ground.eye, this.viewer.scene.globe.ellipsoid, this.scratchWorld)
    this.viewer.camera.setView({
      destination: this.scratchWorld,
      orientation: { heading: this.ground.yaw, pitch: this.ground.pitch, roll: 0 },
    })
  }

  private updateGround(delta: number): void {
    const keys = this.keys
    if (keys.size === 0) return
    const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1
    let forward = 0
    let right = 0
    if (keys.has('KeyW') || keys.has('ArrowUp')) forward += 1
    if (keys.has('KeyS') || keys.has('ArrowDown')) forward -= 1
    if (keys.has('KeyD') || keys.has('ArrowRight')) right += 1
    if (keys.has('KeyA') || keys.has('ArrowLeft')) right -= 1
    const step = WALK_MPS * sprint * delta
    this.lastStepM = step
    this.eyeM = this.ground.eye
    const camera = this.viewer.camera
    if (forward) camera.moveForward(forward * step)
    if (right) camera.moveRight(right * step)
    // Cancel the vertical component of the look direction and clamp to the eye
    // height above the loaded terrain.
    const carto = camera.positionCartographic
    const surface = this.viewer.scene.globe.getHeight(carto)
    if (surface !== undefined) this.groundSurface = surface
    const height = (this.groundSurface ?? carto.height - this.ground.eye) + this.ground.eye
    if (Math.abs(carto.height - height) > 0.01) {
      camera.position = Cartesian3.fromRadians(carto.longitude, carto.latitude, height)
    }
  }
}
