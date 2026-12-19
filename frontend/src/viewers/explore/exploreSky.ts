/**
 * Real sky for the seamless explorer, driven by the shared sky ephemeris.
 *
 * The sky-page chart is a 2D planetarium; here the same ephemeris result and
 * ecliptic-frame background are turned into Cesium primitives: background
 * stars as one rotated PointPrimitiveCollection (ecliptic frame), solar-system
 * bodies as screen-aligned glow billboards sized from their angular diameters,
 * and the star direction becomes the scene's directional light so the globe
 * atmosphere day/night terminator follows the engine's own astronomy instead
 * of Cesium's Earth-only sun.
 *
 * Ephemeris results arrive at the polling rate (~10 Hz); between results the
 * planet's rotation is extrapolated per frame from the last two samples, so
 * the starfield, body positions and terminator move at display rate instead
 * of stepping with the network responses.
 */

import {
  BillboardCollection, Cartesian3, Color, DirectionalLight, Matrix3, Matrix4,
  PointPrimitiveCollection, Quaternion, Transforms, type Ellipsoid, type Viewer,
} from 'cesium'
import { starColorCss } from '../sky/bodyColor'
import { starDotAlpha, starDotRadius } from '../sky/backgroundStars'
import { eclipticDir } from '../sky/frameFit'
import { eclipticRotation } from '../sky/skyGrids'
import type { SkyBackground, SkyEphemerisResult } from '../sky/types'

export interface ExploreSkyPayload {
  result: SkyEphemerisResult
  background: SkyBackground | null
  /** Catalog star ids, to tell the parent star from planets/moons. */
  starIds: readonly string[]
  starTemperatureK?: number | null
}

const SKY_RADIUS_FACTOR = 12
const BODY_RADIUS_FACTOR = 11.4

let glowCanvas: HTMLCanvasElement | null = null
function skyGlow(): HTMLCanvasElement {
  if (glowCanvas) return glowCanvas
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  // A compact bright core (the visible disk) with a faint halo; billboard
  // dimensions are enlarged so the core matches the angular diameter.
  g.addColorStop(0, 'rgba(255,255,255,1)')
  g.addColorStop(0.34, 'rgba(255,255,255,0.98)')
  g.addColorStop(0.42, 'rgba(255,255,255,0.45)')
  g.addColorStop(0.7, 'rgba(255,255,255,0.08)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, size, size)
  glowCanvas = canvas
  return canvas
}

/** Ecliptic inertial frame → planet-fixed world frame at the result's time.
 *  The engine rows carry the observer's ENU basis in ecliptic axes, so the
 *  rotation is ecliptic→ENU, lifted into the planet-fixed world axes by the
 *  observer's ENU frame (the product is independent of the observer). */
function eclipticToFixed(result: SkyEphemerisResult, ellipsoid: Ellipsoid): Matrix3 | null {
  const rotation = eclipticRotation(result)
  if (!rotation) return null
  const eclipticToEnu = Matrix3.fromRowMajorArray([
    rotation[0].e, rotation[0].n, rotation[0].u,
    rotation[1].e, rotation[1].n, rotation[1].u,
    rotation[2].e, rotation[2].n, rotation[2].u,
  ])
  const origin = Cartesian3.fromDegrees(result.lon_deg, result.lat_deg, 0, ellipsoid)
  const enuToFixed = Matrix4.getMatrix3(
    Transforms.eastNorthUpToFixedFrame(origin, ellipsoid),
    new Matrix3(),
  )
  return Matrix3.multiply(enuToFixed, eclipticToEnu, new Matrix3())
}

function bodyColor(target: { body_id: string }, starIds: readonly string[], starTempK: number | null | undefined): Color {
  if (starIds.includes(target.body_id)) return Color.fromCssColorString(starColorCss(starTempK))
  return Color.fromCssColorString('#c6d2e6')
}

function bodyBrightness(magnitude: number, illuminated: number | null | undefined, isStar: boolean): number {
  if (isStar) return 1
  const magAlpha = magnitude < -2 ? 1 : Math.max(0.18, Math.min(1, (6 - magnitude) / 8))
  const phaseAlpha = illuminated === null || illuminated === undefined ? 1 : 0.35 + 0.65 * illuminated
  return Math.max(0.12, magAlpha * phaseAlpha)
}

interface BodyItem {
  billboard: import('cesium').Billboard
  angularDiameterDeg: number
  isStar: boolean
}

interface RotationSample {
  atDays: number
  quat: Quaternion
}

export class ExploreSkyRenderer {
  private viewer: Viewer
  private ellipsoid: Ellipsoid
  private stars: PointPrimitiveCollection | null = null
  private bodies: BillboardCollection | null = null
  private starSource: SkyBackground | null = null
  private bodyItems: BodyItem[] = []
  private active = false
  private savedSkyBoxShow = true
  private savedEnableLighting = false
  private savedDynamicAtmosphereLighting = true
  private savedDynamicAtmosphereLightingFromSun = false
  private savedLightingFadeOut = 0
  private savedLightingFadeIn = 0
  private savedShadowMapEnabled = false
  private savedLight: Viewer['scene']['light'] | undefined
  private savedBackgroundColor = Color.BLACK.clone()
  private savedColorsCaptured = false

  private light: DirectionalLight | null = null
  private sunEcliptic: Cartesian3 | null = null
  private samplePrev: RotationSample | null = null
  private sampleCur: RotationSample | null = null
  private displayQuat: Quaternion | null = null
  // Scratch values reused every frame.
  private readonly rotM3 = new Matrix3()
  private readonly rotM4 = new Matrix4()
  private readonly sunScratch = new Cartesian3()
  private readonly qA = new Quaternion()
  private readonly qB = new Quaternion()
  private readonly qC = new Quaternion()
  private readonly qD = new Quaternion()
  private readonly axisScratch = new Cartesian3()

  constructor(viewer: Viewer, ellipsoid: Ellipsoid) {
    this.viewer = viewer
    this.ellipsoid = ellipsoid
  }

  private radius(): number {
    return this.ellipsoid.maximumRadius
  }

  private captureDefaults(): void {
    if (this.savedColorsCaptured) return
    this.savedColorsCaptured = true
    const scene = this.viewer.scene
    this.savedSkyBoxShow = scene.skyBox?.show ?? false
    this.savedEnableLighting = scene.globe.enableLighting
    this.savedDynamicAtmosphereLighting = scene.globe.dynamicAtmosphereLighting
    this.savedDynamicAtmosphereLightingFromSun = scene.globe.dynamicAtmosphereLightingFromSun
    this.savedLightingFadeOut = scene.globe.lightingFadeOutDistance
    this.savedLightingFadeIn = scene.globe.lightingFadeInDistance
    this.savedShadowMapEnabled = scene.shadowMap.enabled
    this.savedLight = scene.light
    this.savedBackgroundColor = Color.clone(scene.backgroundColor)
  }

  private clearSky(): void {
    this.stars?.removeAll()
    this.bodies?.removeAll()
    this.bodyItems = []
    this.starSource = null
    this.samplePrev = null
    this.sampleCur = null
    this.displayQuat = null
    this.sunEcliptic = null
    this.light = null
    if (!this.active) return
    this.active = false
    const scene = this.viewer.scene
    if (scene.skyBox) scene.skyBox.show = this.savedSkyBoxShow
    scene.globe.enableLighting = this.savedEnableLighting
    scene.globe.dynamicAtmosphereLighting = this.savedDynamicAtmosphereLighting
    scene.globe.dynamicAtmosphereLightingFromSun = this.savedDynamicAtmosphereLightingFromSun
    scene.globe.lightingFadeOutDistance = this.savedLightingFadeOut
    scene.globe.lightingFadeInDistance = this.savedLightingFadeIn
    scene.shadowMap.enabled = this.savedShadowMapEnabled
    if (this.savedLight) scene.light = this.savedLight
    scene.backgroundColor = Color.clone(this.savedBackgroundColor)
  }

  private applyOrientation(quat: Quaternion): void {
    const m3 = Matrix3.fromQuaternion(quat, this.rotM3)
    const m4 = Matrix4.fromRotationTranslation(m3, Cartesian3.ZERO, this.rotM4)
    if (this.stars) this.stars.modelMatrix = m4
    if (this.bodies) this.bodies.modelMatrix = m4
    if (this.light && this.sunEcliptic) {
      const sunWorld = Matrix3.multiplyByVector(m3, this.sunEcliptic, this.sunScratch)
      Cartesian3.normalize(sunWorld, sunWorld)
      // DirectionalLight.direction is the direction light travels, opposite
      // to the star's direction from the planet.
      Cartesian3.negate(sunWorld, this.light.direction)
    }
  }

  /** Rotation at `atDays`, extrapolated from the last two ephemeris samples
   *  (the planet spins at a constant rate between them). Jumps outside the
   *  linear window (scrubbing) fall back to the latest sample. */
  private predictQuat(atDays: number | null): Quaternion {
    const cur = this.sampleCur!
    const prev = this.samplePrev
    if (!prev || atDays === null || !Number.isFinite(atDays)) return cur.quat
    const span = cur.atDays - prev.atDays
    if (!(Math.abs(span) > 1e-9)) return cur.quat
    let s = (atDays - cur.atDays) / span
    if (s > 2 || s < -1) s = Math.max(0, Math.min(1, s))
    if (Math.abs(s) < 1e-9) return cur.quat
    // Δ = cur · prev⁻¹ is the rotation in the planet-fixed frame; the
    // rotation at offset s is Δ^(s-1) · cur.
    const invPrev = Quaternion.conjugate(prev.quat, this.qA)
    const delta = Quaternion.multiply(cur.quat, invPrev, this.qB)
    Quaternion.normalize(delta, delta)
    const half = Math.acos(Math.max(-1, Math.min(1, delta.w)))
    const sinHalf = Math.sin(half)
    if (sinHalf < 1e-7) return cur.quat
    const axis = this.axisScratch
    axis.x = delta.x / sinHalf
    axis.y = delta.y / sinHalf
    axis.z = delta.z / sinHalf
    const qPow = Quaternion.fromAxisAngle(axis, 2 * half * (s - 1), this.qC)
    return Quaternion.multiply(qPow, cur.quat, this.qD)
  }

  setSky(payload: ExploreSkyPayload | null): void {
    this.captureDefaults()
    if (!payload) {
      this.clearSky()
      return
    }
    const { result, background, starIds, starTemperatureK } = payload
    const toFixed = eclipticToFixed(result, this.ellipsoid)
    if (!toFixed) {
      this.clearSky()
      return
    }
    const scene = this.viewer.scene
    if (!this.active) {
      this.active = true
      if (scene.skyBox) scene.skyBox.show = false
      scene.backgroundColor = Color.fromCssColorString('#02030a')
      scene.globe.enableLighting = true
      scene.globe.dynamicAtmosphereLighting = true
      scene.globe.dynamicAtmosphereLightingFromSun = false
      // Cesium fades its day/night shading out near the surface (by default
      // below ~π/2 planet radii from the centre, i.e. almost all orbit, flight
      // and ground views) so local scenes stay evenly lit. Real sky lighting
      // must hold at every altitude, so keep the lighting fade fully applied.
      scene.globe.lightingFadeOutDistance = 0
      scene.globe.lightingFadeInDistance = 1
      // Terrain self-shadowing is only meaningful with the real sun light.
      scene.shadowMap.enabled = true
    }

    // Background starfield: rebuild only when the catalogue itself changes.
    if (background !== this.starSource) {
      this.starSource = background
      if (!this.stars) {
        this.stars = scene.primitives.add(new PointPrimitiveCollection())
      }
      this.stars.removeAll()
      if (background) {
        const radius = this.radius() * SKY_RADIUS_FACTOR
        const limit = background.starfield.magnitude_limit
        for (const star of background.stars) {
          if (star.magnitude > limit) continue
          const color = Color.fromCssColorString(starColorCss(star.temperature_k))
          this.stars.add({
            position: new Cartesian3(star.unit[0] * radius, star.unit[1] * radius, star.unit[2] * radius),
            color: color.withAlpha(starDotAlpha(star.magnitude, limit)),
            pixelSize: Math.max(1, starDotRadius(star.magnitude, limit) * 1.5),
          })
        }
        for (const dso of background.deep_sky) {
          this.stars.add({
            position: new Cartesian3(dso.unit[0] * radius, dso.unit[1] * radius, dso.unit[2] * radius),
            color: Color.fromCssColorString('#9fb8ff').withAlpha(0.35),
            pixelSize: Math.max(2, Math.min(9, dso.angular_size_deg * 0.5)),
          })
        }
      }
    }
    const starTarget = result.targets.find(t => starIds.includes(t.body_id))
      ?? [...result.targets].sort((a, b) => b.illuminance_w_m2 - a.illuminance_w_m2)[0]
    if (this.stars) {
      // Background stars fade out once the parent star is above the horizon
      // (daylight; a few degrees of twilight allowance).
      this.stars.show = !starTarget || starTarget.altitude_deg < -3
    }
    if (this.bodies) this.bodies.show = true

    // Solar-system bodies: few enough to rebuild per ephemeris update.
    if (!this.bodies) {
      this.bodies = scene.primitives.add(new BillboardCollection())
    }
    this.bodies.removeAll()
    this.bodyItems = []
    const bodyRadius = this.radius() * BODY_RADIUS_FACTOR
    const image = skyGlow()
    for (const target of result.targets) {
      if (!Number.isFinite(target.ecliptic_lon_deg) || !Number.isFinite(target.ecliptic_lat_deg)) continue
      const dir = eclipticDir(target.ecliptic_lon_deg, target.ecliptic_lat_deg)
      const isStar = starIds.includes(target.body_id)
      const color = bodyColor(target, starIds, starTemperatureK)
        .withAlpha(bodyBrightness(target.apparent_magnitude, target.illuminated_fraction, isStar))
      const billboard = this.bodies.add({
        position: new Cartesian3(dir.e * bodyRadius, dir.n * bodyRadius, dir.u * bodyRadius),
        image,
        color,
        width: 8,
        height: 8,
      })
      this.bodyItems.push({
        billboard,
        angularDiameterDeg: target.angular_diameter_deg,
        isStar,
      })
    }

    // Ecliptic→fixed orientation sample for smooth per-frame extrapolation.
    const quat = Quaternion.fromRotationMatrix(toFixed)
    if (!this.sampleCur) {
      this.sampleCur = { atDays: result.at_days, quat }
      this.displayQuat = Quaternion.clone(quat)
    } else if (result.at_days !== this.sampleCur.atDays) {
      this.samplePrev = this.sampleCur
      this.sampleCur = { atDays: result.at_days, quat }
    } else {
      this.sampleCur = { atDays: result.at_days, quat }
    }

    // The parent star lights the globe and the atmosphere (SCENE_LIGHT).
    if (starTarget) {
      const dir = eclipticDir(starTarget.ecliptic_lon_deg, starTarget.ecliptic_lat_deg)
      this.sunEcliptic = new Cartesian3(dir.e, dir.n, dir.u)
      if (!this.light) {
        this.light = new DirectionalLight({
          direction: new Cartesian3(0, 0, -1),
          color: Color.WHITE,
          intensity: 2.0,
        })
      }
      scene.light = this.light
    } else {
      this.sunEcliptic = null
    }
    this.applyOrientation(this.displayQuat ?? quat)
  }

  /** Unit direction from the planet toward the parent star in ECEF, or null
   *  when the real sky (with a star target) is not active. */
  getSunDirection(result: Cartesian3): Cartesian3 | null {
    if (!this.active || !this.light || !this.sunEcliptic) return null
    return Cartesian3.negate(this.light.direction, result)
  }

  /** Per-frame orientation/light interpolation and body disc sizing.
   *  `liveAtDays` is the clock's current instant; omitted means "latest
   *  ephemeris sample". */
  updateFrame(liveAtDays?: number): void {
    if (!this.active || !this.sampleCur) return
    const live = liveAtDays !== undefined && Number.isFinite(liveAtDays) ? liveAtDays : null
    const q = this.predictQuat(live)
    if (!this.displayQuat) this.displayQuat = new Quaternion()
    Quaternion.clone(q, this.displayQuat)
    this.applyOrientation(this.displayQuat)
    if (!this.bodyItems.length) return
    const camera = this.viewer.camera
    const frustum = camera.frustum
    const fov = 'fov' in frustum ? (frustum as { fov: number }).fov : Math.PI / 3
    const height = this.viewer.canvas.clientHeight || 900
    const focalPx = height / (2 * Math.tan(fov / 2))
    for (const item of this.bodyItems) {
      const angle = Math.max(0, item.angularDiameterDeg) * Math.PI / 180
      const diskPx = 2 * Math.tan(angle / 2) * focalPx
      // Canvas core occupies ~34% of its radius; enlarge so the visible disc
      // matches the real angular diameter, but keep small bodies at least a
      // couple of pixels and clamp extreme near passes.
      const size = Math.max(item.isStar ? 4 : 2.5, Math.min(420, diskPx * 2.6))
      item.billboard.width = size
      item.billboard.height = size
    }
  }

  dispose(): void {
    const scene = this.viewer.scene
    this.clearSky()
    if (this.stars) {
      scene.primitives.remove(this.stars)
      this.stars = null
    }
    if (this.bodies) {
      scene.primitives.remove(this.bodies)
      this.bodies = null
    }
  }
}
