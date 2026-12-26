/**
 * Real sky for the seamless explorer, driven by the shared sky ephemeris.
 *
 * The sky-page chart is a 2D planetarium; here the same ephemeris result and
 * ecliptic-frame background are turned into Cesium primitives: background
 * stars as one rotated PointPrimitiveCollection (ecliptic frame), solar-system
 * bodies as projected discs sized from their angular diameters, and
 * the star direction becomes the scene's directional light so the globe
 * atmosphere day/night terminator follows the engine's own astronomy instead
 * of Cesium's Earth-only sun.
 *
 * Small unresolved bodies use phase-disc sprites: the illuminated fraction
 * shapes the lit limb and the billboard is rotated each frame so that the lit
 * side faces the parent star on screen.  Ephemeris results arrive at the
 * polling rate (~10 Hz); between results both the planet's rotation and each
 * target's ecliptic direction are extrapolated per frame from the last two
 * samples, so the starfield, body positions, phases and terminator move at
 * display rate instead of stepping with the network responses.
 */

import {
  BillboardCollection, BoundingSphere, Cartesian3, Cartesian4, Color, ComponentDatatype,
  DirectionalLight, Geometry, GeometryAttribute, GeometryInstance, Material,
  MaterialAppearance, Matrix3, Matrix4, PointPrimitiveCollection, Primitive,
  PrimitiveType, Quaternion, Transforms, type Billboard, type Ellipsoid,
  type Viewer,
} from 'cesium'
import { starColorCss } from '../sky/bodyColor'
import { createCelestialDisc } from './celestialDisc'
import { SCATTER_FULL_M } from './exploreAtmosphere'
import { skyGlow, stellarGlowSize, stellarRadiance } from '../celestial/glow'
import { resolveDisc, type BodyStyle } from '../celestial/surface'
import { starDotAlpha, starDotRadius } from '../sky/backgroundStars'
import { eclipticDir } from '../sky/frameFit'
import type { Vec3 } from '../sky/panProjector'
import { eclipticRotation } from '../sky/skyGrids'
import type { SkyBackground, SkyEphemerisResult } from '../sky/types'
import {
  bodyMagnitudeAlpha, bodyStyleColor, extrapolateDirection, extrapolationFactor,
  PHASE_DISC_FILL, PHASE_DISC_MAX_PX, PHASE_DISC_MIN_PX, PHASE_DISC_SIZE,
  phaseDiscRGBA, predictQuaternion, quantizeIlluminated, SKY_BACKGROUND_DEPTH_M,
  apparentSphere, skyBodyDepthM, starBodyColor, type SkyQuat,
} from './skyBodies'
import {
  buildGalacticBandRibbon, galacticBandColorAt, GALACTIC_BAND_RADIUS_FACTOR,
} from './exploreGalacticBand'

export interface ExploreSkyBodyStyle extends BodyStyle {
  id: string
}

export interface ExploreSkyPayload {
  result: SkyEphemerisResult
  background: SkyBackground | null
  stars: readonly { id: string; temperature_k?: number | null }[]
  /** Authored planet rows (planets.yaml) joined by id for body colors/types. */
  bodyStyles?: readonly ExploreSkyBodyStyle[] | null
}

/** Ecliptic inertial frame → planet-fixed world frame at the result's time.
 *  The engine rows carry the observer's ENU basis in ecliptic axes, so the
 *  rotation is ecliptic→ENU, lifted into the planet-fixed world axes by the
 *  observer's ENU frame (the product is independent of the observer). */
function eclipticToFixed(
  result: SkyEphemerisResult,
  ellipsoid: Ellipsoid,
): { fixed: Matrix3; origin: Cartesian3 } | null {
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
  return {
    fixed: Matrix3.multiply(enuToFixed, eclipticToEnu, new Matrix3()),
    origin,
  }
}

function quatFromMatrix3(m: Matrix3): SkyQuat {
  const q = Quaternion.fromRotationMatrix(m)
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function bodyGlowBrightness(
  magnitude: number,
  illuminated: number | null | undefined,
  isStar: boolean,
): number {
  if (isStar) return 1
  const magAlpha = bodyMagnitudeAlpha(magnitude)
  const phaseAlpha = illuminated === null || illuminated === undefined ? 1 : 0.35 + 0.65 * illuminated
  return Math.max(0.12, magAlpha * phaseAlpha)
}

/** Opaque tint: brightness in RGB, alpha kept at 1 so the disc takes part in
 *  the opaque depth pass and occludes whatever lies behind it. */
function opaqueBodyColor(base: Color, brightness: number): Color {
  return new Color(base.red * brightness, base.green * brightness, base.blue * brightness, 1)
}

interface BodyItem {
  disc?: ReturnType<typeof createCelestialDisc>
  surfaceStyle?: BodyStyle
  billboard: Billboard
  bodyId: string
  isStar: boolean
  usePhaseDisc: boolean
  imageKey: string
  /** Angular diameter as seen from the camera (surface ephemeris corrected
   *  for the observer's offset when the camera is high above the surface). */
  angularDiameterDeg: number
  rawAngularDiameterDeg: number
  /** Observer->target distance from the ephemeris result, km. */
  distanceKm: number
  apparentMagnitude: number
  baseColor: Color
  /** Camera-relative sky-dome depth, monotonic in observer distance. */
  depthM: number
  /** Ecliptic unit directions at the previous and current ephemeris samples. */
  prevDir: Vec3 | null
  curDir: Vec3
  /** Extrapolated ecliptic unit direction in the collection's local frame. */
  dirE: number
  dirN: number
  dirU: number
}

interface RotationSample {
  atDays: number
  quat: SkyQuat
}

export class ExploreSkyRenderer {
  private viewer: Viewer
  private ellipsoid: Ellipsoid
  private stars: PointPrimitiveCollection | null = null
  private bodies: BillboardCollection | null = null
  private galacticBand: Primitive | null = null
  private starSource: SkyBackground | null = null
  private bodyItems: BodyItem[] = []
  private bodyById = new Map<string, BodyItem>()
  private phaseCanvases = new Map<number, HTMLCanvasElement>()
  private active = false
  private savedSkyBoxShow = true
  private savedEnableLighting = false
  private savedDynamicAtmosphereLighting = true
  private savedDynamicAtmosphereLightingFromSun = false
  private savedShadowMapEnabled = false
  private savedLight: Viewer['scene']['light'] | undefined
  private savedBackgroundColor = Color.BLACK.clone()
  private savedColorsCaptured = false

  private light: DirectionalLight | null = null
  private lightItem: BodyItem | null = null
  /** Camera-relative occulting sphere in planet radii, for the cloud pass. */
  readonly foreground = new Cartesian4()
  private readonly offset = new Cartesian3()
  private readonly inverse = new Matrix3()
  private night = false
  private origin: Cartesian3 | null = null
  /** Unit direction from the planet toward the light source, ecliptic frame. */
  private lightDirLocal: { e: number; n: number; u: number } | null = null
  /** Actual sun direction in ECEF; kept independent of any twilight override
   *  applied to the Cesium scene light. */
  private actualSunWorld: Cartesian3 | null = null
  private samplePrev: RotationSample | null = null
  private sampleCur: RotationSample | null = null
  // Scratch values reused every frame.
  private readonly rotM3 = new Matrix3()
  private readonly rotM4 = new Matrix4()
  private readonly lightScratch = new Cartesian3()
  private readonly bodyLocalScratch = new Cartesian3()
  private readonly bodyWorldScratch = new Cartesian3()
  private readonly starWorldScratch = new Cartesian3()
  private readonly tangentScratch = new Cartesian3()

  constructor(viewer: Viewer, ellipsoid: Ellipsoid) {
    this.viewer = viewer
    this.ellipsoid = ellipsoid
  }

  private captureDefaults(): void {
    if (this.savedColorsCaptured) return
    this.savedColorsCaptured = true
    const scene = this.viewer.scene
    this.savedSkyBoxShow = scene.skyBox?.show ?? false
    this.savedEnableLighting = scene.globe.enableLighting
    this.savedDynamicAtmosphereLighting = scene.globe.dynamicAtmosphereLighting
    this.savedDynamicAtmosphereLightingFromSun = scene.globe.dynamicAtmosphereLightingFromSun
    this.savedShadowMapEnabled = scene.shadowMap.enabled
    this.savedLight = scene.light
    this.savedBackgroundColor = Color.clone(scene.backgroundColor)
  }

  /** Use the lit terrain programs on hidden frames while the ephemeris
   * loads. If it fails or is still pending at reveal, keep the normal
   * unlit fallback. A real sky that arrived meanwhile owns the lighting. */
  warmTerrainLighting(): (() => void) | undefined {
    if (this.active) return
    this.captureDefaults()
    const scene = this.viewer.scene
    scene.globe.enableLighting = true
    scene.shadowMap.enabled = true
    return () => {
      if (this.active) return
      scene.globe.enableLighting = this.savedEnableLighting
      scene.shadowMap.enabled = this.savedShadowMapEnabled
    }
  }

  private clearSky(): void {
    this.stars?.removeAll()
    this.bodies?.removeAll()
    for (const item of this.bodyItems) item.disc?.dispose()
    this.removeGalacticBand()
    this.bodyItems = []
    this.bodyById.clear()
    this.lightItem = null
    this.origin = null
    this.foreground.w = 0
    this.lightDirLocal = null
    this.actualSunWorld = null
    this.starSource = null
    this.samplePrev = null
    this.sampleCur = null
    this.light = null
    if (!this.active) return
    this.active = false
    const scene = this.viewer.scene
    if (scene.skyBox) scene.skyBox.show = this.savedSkyBoxShow
    scene.globe.enableLighting = this.savedEnableLighting
    scene.globe.dynamicAtmosphereLighting = this.savedDynamicAtmosphereLighting
    scene.globe.dynamicAtmosphereLightingFromSun = this.savedDynamicAtmosphereLightingFromSun
    scene.shadowMap.enabled = this.savedShadowMapEnabled
    if (this.savedLight) scene.light = this.savedLight
    scene.backgroundColor = Color.clone(this.savedBackgroundColor)
  }

  private removeGalacticBand(): void {
    if (!this.galacticBand) return
    this.viewer.scene.primitives.remove(this.galacticBand)
    this.galacticBand = null
  }

  /** Camera-relative ribbon on the background dome for the catalogue's soft
   *  galactic band. It sits just behind the starfield so stars and planets
   *  stay in front, and shares the starfield's daylight visibility. */
  private rebuildGalacticBand(background: SkyBackground | null): void {
    this.removeGalacticBand()
    const band = background?.galactic_band
    if (!band) return
    const radius = SKY_BACKGROUND_DEPTH_M * GALACTIC_BAND_RADIUS_FACTOR
    const ribbon = buildGalacticBandRibbon(band.pole_unit, band.width_deg, radius)
    const geometry = new Geometry({
      attributes: {
        position: new GeometryAttribute({
          componentDatatype: ComponentDatatype.DOUBLE,
          componentsPerAttribute: 3,
          values: ribbon.positions,
        }),
        normal: new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 3,
          values: ribbon.normals,
        }),
        st: new GeometryAttribute({
          componentDatatype: ComponentDatatype.FLOAT,
          componentsPerAttribute: 2,
          values: ribbon.st,
        }),
      } as unknown as Geometry['attributes'],
      indices: ribbon.indices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: new BoundingSphere(Cartesian3.ZERO, radius * 1.01),
    })
    const canvas = document.createElement('canvas')
    canvas.width = 4
    canvas.height = 256
    const ctx = canvas.getContext('2d')
    if (ctx) {
      const image = ctx.createImageData(canvas.width, canvas.height)
      for (let py = 0; py < canvas.height; py++) {
        const across = ((py + 0.5) / canvas.height) * 2 - 1
        const [red, green, blue, alpha] = galacticBandColorAt(across, band.width_deg, band.brightness)
        for (let px = 0; px < canvas.width; px++) {
          const offset = (py * canvas.width + px) * 4
          image.data[offset] = red
          image.data[offset + 1] = green
          image.data[offset + 2] = blue
          image.data[offset + 3] = alpha
        }
      }
      ctx.putImageData(image, 0, 0)
    }
    const material = Material.fromType('Image', {
      image: canvas.toDataURL(),
      color: Color.WHITE,
    })
    const appearance = new MaterialAppearance({
      material,
      materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
      flat: true,
    })
    appearance.isTranslucent = () => true
    const primitive = new Primitive({
      geometryInstances: new GeometryInstance({ geometry }),
      appearance,
      asynchronous: false,
      allowPicking: false,
    })
    this.galacticBand = this.viewer.scene.primitives.add(primitive)
  }

  private phaseCanvas(step: number): HTMLCanvasElement {
    const cached = this.phaseCanvases.get(step)
    if (cached) return cached
    const canvas = document.createElement('canvas')
    canvas.width = PHASE_DISC_SIZE
    canvas.height = PHASE_DISC_SIZE
    const ctx = canvas.getContext('2d')
    if (ctx) {
      const image = ctx.createImageData(PHASE_DISC_SIZE, PHASE_DISC_SIZE)
      image.data.set(phaseDiscRGBA(step, PHASE_DISC_SIZE))
      ctx.putImageData(image, 0, 0)
    }
    this.phaseCanvases.set(step, canvas)
    return canvas
  }

  private applyOrientation(m3: Matrix3): void {
    // The sky dome is camera-relative: directions are exact from the camera and
    // each body keeps its depth along the view ray for occlusion ordering.
    const m4 = Matrix4.fromRotationTranslation(m3, this.viewer.camera.positionWC, this.rotM4)
    if (this.stars) this.stars.modelMatrix = m4
    if (this.bodies) this.bodies.modelMatrix = m4
    if (this.galacticBand) this.galacticBand.modelMatrix = m4
    if (this.light && this.lightDirLocal) {
      const sun = this.lightScratch
      sun.x = this.lightDirLocal.e
      sun.y = this.lightDirLocal.n
      sun.z = this.lightDirLocal.u
      Matrix3.multiplyByVector(m3, sun, sun)
      Cartesian3.normalize(sun, sun)
      if (!this.actualSunWorld) this.actualSunWorld = new Cartesian3()
      Cartesian3.clone(sun, this.actualSunWorld)
      // DirectionalLight.direction is the direction light travels, opposite
      // to the star's direction from the planet.
      Cartesian3.negate(sun, this.light.direction)
    }
  }

  /** Move every body to its extrapolated ecliptic direction for the frame and
   *  apply the rotation + light direction built from the same factor. */
  private updateExtrapolated(quat: SkyQuat, factor: number): void {
    this.lightDirLocal = null
    const fixed = Matrix3.fromQuaternion(new Quaternion(quat.x, quat.y, quat.z, quat.w), this.rotM3)
    const camera = this.viewer.camera
    // A flight can cover many degrees between samples, even at fixed time.
    if (!this.origin) return
    const delta = Cartesian3.subtract(camera.positionWC, this.origin, this.offset)
    Matrix3.multiplyByVector(Matrix3.transpose(fixed, this.inverse), delta, delta)
    Cartesian3.divideByScalar(delta, 1000, delta)
    const radiusKm = this.ellipsoid.maximumRadius / 1000
    const eyeKm = Cartesian3.magnitude(camera.positionWC) / 1000
    const visible = this.night || camera.positionCartographic.height > SCATTER_FULL_M
    if (this.stars) this.stars.show = visible
    if (this.galacticBand) this.galacticBand.show = visible
    const sphere = this.foreground
    sphere.w = 0
    let largest = 0
    for (const item of this.bodyItems) {
      const raw = extrapolateDirection(item.prevDir, item.curDir, factor)
      let dir = raw
      let distanceKm = item.distanceKm
      item.angularDiameterDeg = item.rawAngularDiameterDeg
      if (Number.isFinite(distanceKm) && distanceKm > 0) {
        const x = raw.e * distanceKm - delta.x
        const y = raw.n * distanceKm - delta.y
        const z = raw.u * distanceKm - delta.z
        distanceKm = Math.max(1e-6, Math.hypot(x, y, z))
        dir = { e: x / distanceKm, n: y / distanceKm, u: z / distanceKm }
        const body = apparentSphere(item.rawAngularDiameterDeg, item.distanceKm, distanceKm)
        item.angularDiameterDeg = body.halfAngle * 360 / Math.PI
        // The far frustum's depth may be absent from the cloud postprocess.
        // Retain the largest foreground disc overlapping the globe.
        if (distanceKm - body.radiusKm < eyeKm && body.halfAngle > largest) {
          const vector = Cartesian3.fromElements(x, y, z, this.bodyLocalScratch)
          Matrix3.multiplyByVector(fixed, vector, vector)
          const centerCos = -Cartesian3.dot(vector, camera.positionWC) / (distanceKm * eyeKm * 1000)
          const limb = Math.asin(Math.min(1, (radiusKm + SCATTER_FULL_M / 1000) / eyeKm))
          if (centerCos >= Math.cos(limb + body.halfAngle)) {
            Cartesian4.fromElements(vector.x, vector.y, vector.z, body.radiusKm, sphere)
            Cartesian4.divideByScalar(sphere, radiusKm, sphere)
            largest = body.halfAngle
          }
        }
      }
      item.depthM = skyBodyDepthM(distanceKm)
      item.dirE = dir.e
      item.dirN = dir.n
      item.dirU = dir.u
      // A screen-aligned glow and a ray-facing photosphere intersect when
      // the star is off-axis. Put the glow behind the whole projected disc.
      const depth = item.isStar
        ? Math.min(SKY_BACKGROUND_DEPTH_M * .99, item.depthM * (1.005 + Math.tan(item.angularDiameterDeg * Math.PI / 360)))
        : item.depthM
      item.billboard.position = new Cartesian3(dir.e * depth, dir.n * depth, dir.u * depth)
      if (item === this.lightItem) this.lightDirLocal = dir
    }
    this.applyOrientation(fixed)
  }

  setSky(payload: ExploreSkyPayload | null): void {
    this.captureDefaults()
    if (!payload) {
      this.clearSky()
      return
    }
    const { result, background, stars, bodyStyles } = payload
    const frame = eclipticToFixed(result, this.ellipsoid)
    if (!frame) {
      this.clearSky()
      return
    }
    const toFixed = frame.fixed
    this.origin = frame.origin
    const scene = this.viewer.scene
    const frustum = this.viewer.camera.frustum
    frustum.far = Math.max(frustum.far, SKY_BACKGROUND_DEPTH_M * 2)
    if (!this.active) {
      this.active = true
      if (scene.skyBox) scene.skyBox.show = false
      scene.backgroundColor = Color.fromCssColorString('#02030a')
      scene.globe.enableLighting = true
      scene.globe.dynamicAtmosphereLighting = true
      scene.globe.dynamicAtmosphereLightingFromSun = false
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
        const radius = SKY_BACKGROUND_DEPTH_M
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
      this.rebuildGalacticBand(background)
    }
    const starColors = new Map(stars.map(star => [star.id, starBodyColor(star.temperature_k)]))
    const starTarget = result.targets.find(t => starColors.has(t.body_id))
      ?? [...result.targets].sort((a, b) => b.illuminance_w_m2 - a.illuminance_w_m2)[0]
    this.night = !starTarget || starTarget.altitude_deg < -3
    if (this.bodies) this.bodies.show = true

    // Rotation sample history: safe to shift after reading the old sample.
    const quat = quatFromMatrix3(toFixed)
    let advanced = false
    if (!this.sampleCur) {
      this.sampleCur = { atDays: result.at_days, quat }
    } else if (result.at_days !== this.sampleCur.atDays) {
      this.samplePrev = this.sampleCur
      this.sampleCur = { atDays: result.at_days, quat }
      advanced = true
    } else {
      this.sampleCur = { atDays: result.at_days, quat }
    }

    if (!this.bodies) {
      this.bodies = scene.primitives.add(new BillboardCollection({
        scene,
        // Sky bodies sit tens of thousands of km away; Cesium's default
        // coarse ellipsoid approximation would treat a billboard whose centre
        // ray misses the planet as fully in front of it, letting a large disc
        // overlap the globe limb. Use the full globe depth buffer instead.
        coarseDepthTestDistance: Number.POSITIVE_INFINITY,
      }))
    }
    const stylesById = new Map((bodyStyles ?? []).map(style => [style.id, style]))
    const image = skyGlow()
    const seen = new Set<string>()
    const liveItems: BodyItem[] = []
    const lightId = starTarget?.body_id ?? null
    for (const target of result.targets) {
      if (!Number.isFinite(target.ecliptic_lon_deg) || !Number.isFinite(target.ecliptic_lat_deg)) continue
      if (seen.has(target.body_id)) continue
      seen.add(target.body_id)
      const isStar = starColors.has(target.body_id)
      const baseColor = Color.fromCssColorString(
        starColors.get(target.body_id) ?? bodyStyleColor(stylesById.get(target.body_id)),
      )
      const curDir = eclipticDir(target.ecliptic_lon_deg, target.ecliptic_lat_deg)
      const usePhaseDisc = !isStar
        && target.illuminated_fraction !== null
        && target.illuminated_fraction !== undefined
        && Number.isFinite(target.angular_diameter_deg)
      let item = this.bodyById.get(target.body_id)
      if (item) {
        if (advanced) item.prevDir = item.curDir
        item.curDir = curDir
        item.isStar = isStar
        item.usePhaseDisc = usePhaseDisc
        item.rawAngularDiameterDeg = target.angular_diameter_deg
        item.angularDiameterDeg = target.angular_diameter_deg
        item.distanceKm = target.distance_km
        item.apparentMagnitude = target.apparent_magnitude
        item.baseColor = baseColor
        item.depthM = skyBodyDepthM(target.distance_km)
      } else {
        const depth = skyBodyDepthM(target.distance_km)
        const billboard = this.bodies.add({
          position: new Cartesian3(curDir.e * depth, curDir.n * depth, curDir.u * depth),
          image,
          color: Color.WHITE,
          width: 8,
          height: 8,
        })
        item = {
          billboard,
          bodyId: target.body_id,
          isStar,
          usePhaseDisc,
          imageKey: '',
          angularDiameterDeg: target.angular_diameter_deg,
          rawAngularDiameterDeg: target.angular_diameter_deg,
          distanceKm: target.distance_km,
          apparentMagnitude: target.apparent_magnitude,
          baseColor,
          depthM: depth,
          prevDir: null,
          curDir,
          dirE: curDir.e,
          dirN: curDir.n,
          dirU: curDir.u,
        }
        this.bodyById.set(target.body_id, item)
      }
      const style = stylesById.get(target.body_id)
      item.surfaceStyle = isStar ? { body_type: 'star' } : usePhaseDisc ? style : undefined
      if (item.usePhaseDisc) {
        const step = quantizeIlluminated(target.illuminated_fraction)
        const imageKey = `phase:${step}`
        if (item.imageKey !== imageKey) {
          item.imageKey = imageKey
          item.billboard.setImage(imageKey, this.phaseCanvas(step))
        }
        item.billboard.color = opaqueBodyColor(baseColor, bodyMagnitudeAlpha(item.apparentMagnitude))
      } else {
        const brightness = bodyGlowBrightness(target.apparent_magnitude, target.illuminated_fraction, isStar)
        item.billboard.color = baseColor.withAlpha(brightness)
      }
      liveItems.push(item)
    }
    // Remove billboards for targets that left the result.
    for (const [id, item] of this.bodyById) {
      if (!seen.has(id)) {
        item.disc?.dispose()
        this.bodies.remove(item.billboard)
        this.bodyById.delete(id)
      }
    }
    this.bodyItems = liveItems
    this.lightItem = lightId ? (this.bodyById.get(lightId) ?? null) : null
    if (this.lightItem) {
      if (!this.light) {
        this.light = new DirectionalLight({
          direction: new Cartesian3(0, 0, -1),
          color: Color.WHITE,
          intensity: 2.0,
        })
      }
      scene.light = this.light
    } else {
      this.lightDirLocal = null
    }
    const factor = this.samplePrev && this.sampleCur
      ? extrapolationFactor(this.samplePrev.atDays, this.sampleCur.atDays, result.at_days)
      : 0
    const q = predictQuaternion(this.samplePrev?.quat ?? null, this.sampleCur.quat, factor)
    this.updateExtrapolated(q, factor)
    this.updateBodySizing(result.at_days)
  }

  /** Unit direction from the planet toward the parent star in ECEF, or null
   *  when the real sky (with a star target) is not active.  This is the true
   *  geometric sun direction even when the atmosphere uses a twilight-adjusted
   *  scene light direction. */
  getSunDirection(result: Cartesian3): Cartesian3 | null {
    if (!this.active || !this.light || !this.lightDirLocal || !this.actualSunWorld) return null
    return Cartesian3.clone(this.actualSunWorld, result)
  }

  /** Override the Cesium scene-light direction for atmosphere lighting only.
   *  Pass null to restore the true sun direction on the next call. */
  setAtmosphereSunDirection(sunWorld: Cartesian3 | null): void {
    if (!this.light) return
    const source = sunWorld ?? this.actualSunWorld
    if (!source) return
    Cartesian3.negate(source, this.light.direction)
  }

  /** Per-frame extrapolation, body sizing and phase-limb orientation.
   *  `liveAtDays` is the clock's current instant; omitted means "latest
   *  ephemeris sample". */
  updateFrame(liveAtDays?: number, elapsed?: number): void {
    if (!this.active || !this.sampleCur) return
    const live = liveAtDays !== undefined && Number.isFinite(liveAtDays) ? liveAtDays : null
    const factor = extrapolationFactor(
      this.samplePrev?.atDays ?? null,
      this.sampleCur.atDays,
      live,
    )
    const q = predictQuaternion(this.samplePrev?.quat ?? null, this.sampleCur.quat, factor)
    this.updateExtrapolated(q, factor)
    this.updateBodySizing(live ?? this.sampleCur.atDays, elapsed)
  }

  private updateBodySizing(time: number, elapsed = performance.now() / 1000): void {
    if (!this.bodyItems.length) return
    const camera = this.viewer.camera
    const frustum = camera.frustum
    const fov = 'fov' in frustum ? (frustum as { fov: number }).fov : Math.PI / 3
    // Cesium applies `fov` along the larger canvas dimension (horizontal on
    // landscape viewports, vertical on portrait ones).
    const canvasWidth = this.viewer.canvas.clientWidth || 1440
    const canvasHeight = this.viewer.canvas.clientHeight || 900
    const fovAxis = Math.max(canvasWidth, canvasHeight)
    const focalPx = fovAxis / (2 * Math.tan(fov / 2))
    let starWorld: Cartesian3 | null = null
    if (this.lightDirLocal) {
      const local = this.bodyLocalScratch
      local.x = this.lightDirLocal.e
      local.y = this.lightDirLocal.n
      local.z = this.lightDirLocal.u
      starWorld = Matrix3.multiplyByVector(this.rotM3, local, this.starWorldScratch)
      Cartesian3.normalize(starWorld, starWorld)
    }
    const right = camera.rightWC
    const up = camera.upWC
    for (const item of this.bodyItems) {
      const angle = Math.max(0, item.angularDiameterDeg) * Math.PI / 180
      const diskPx = 2 * Math.tan(angle / 2) * focalPx
      // Keep sub-pixel bodies on the cheap point/phase path. Hysteresis
      // avoids rebuilding the draw command when zooming near the cutoff.
      if (item.surfaceStyle && this.lightItem && resolveDisc(diskPx, !!item.disc)) {
        item.disc ??= createCelestialDisc(this.viewer)
        item.billboard.show = item.isStar
        item.disc.update({
          direction: new Cartesian3(item.dirE, item.dirN, item.dirU),
          sun: new Cartesian3(this.lightItem.dirE, this.lightItem.dirN, this.lightItem.dirU),
          diameterPx: diskPx * this.viewer.scene.drawingBufferWidth / canvasWidth,
          fixed: this.rotM3, depth: item.depthM, diameter: 2 * item.depthM * Math.tan(angle / 2),
          glow: item.isStar ? stellarRadiance(diskPx / stellarGlowSize(diskPx)) : 0,
          time, elapsed, style: item.surfaceStyle, tint: item.baseColor,
        })
        if (!item.isStar) continue
      } else if (item.disc) {
        item.disc.dispose()
        item.disc = undefined
        item.billboard.show = true
      }
      if (item.usePhaseDisc) {
        const size = Math.max(
          PHASE_DISC_MIN_PX,
          Math.min(PHASE_DISC_MAX_PX, diskPx / PHASE_DISC_FILL),
        )
        item.billboard.width = size
        item.billboard.height = size
        if (starWorld && item !== this.lightItem) {
          const local = this.bodyLocalScratch
          local.x = item.dirE
          local.y = item.dirN
          local.z = item.dirU
          const bodyWorld = Matrix3.multiplyByVector(this.rotM3, local, this.bodyWorldScratch)
          Cartesian3.normalize(bodyWorld, bodyWorld)
          const dot = Cartesian3.dot(starWorld, bodyWorld)
          const tangent = Cartesian3.subtract(starWorld, Cartesian3.multiplyByScalar(bodyWorld, dot, this.tangentScratch), this.tangentScratch)
          const len = Cartesian3.magnitude(tangent)
          if (len > 1e-9) {
            Cartesian3.divideByScalar(tangent, len, tangent)
            const x = Cartesian3.dot(tangent, right)
            const y = Cartesian3.dot(tangent, up)
            item.billboard.rotation = Math.atan2(y, x) - Math.PI / 2
          } else {
            item.billboard.rotation = 0
          }
        } else {
          item.billboard.rotation = 0
        }
      } else {
        const key = item.isStar ? 'stellar' : 'glow'
        if (item.imageKey !== key) {
          item.imageKey = key
          item.billboard.setImage(key, skyGlow(item.isStar))
        }
        const size = item.isStar ? stellarGlowSize(diskPx) : Math.max(2.5, diskPx * 2.6)
        item.billboard.width = size
        item.billboard.height = size
        item.billboard.rotation = 0
      }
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
    this.phaseCanvases.clear()
  }
}
