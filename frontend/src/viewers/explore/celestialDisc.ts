import {
  Cartesian3, GeometryInstance, Material, MaterialAppearance, Matrix3, Matrix4,
  PlaneGeometry, Primitive, type Color, type Viewer,
} from 'cesium'
import shader from '../celestial/surface.glsl?raw'
import { bodyAtmosphere, bodySpin, surfaceKind, Surface, type BodyStyle } from '../celestial/surface'

/** A tangent plane in the same depth order as the other sky bodies. Its basis
 * follows ecliptic north, independently of the projected sun and camera roll. */
const source = `
  ${shader}
  czm_material czm_getMaterial(czm_materialInput inputData) {
    vec2 uv = 2. * inputData.st - 1.;
    float r2 = dot(uv,uv);
    vec3 n = vec3(uv, sqrt(max(0., 1. - r2)));
    vec3 body = mapX * n.x + mapY * n.y + mapZ * n.z;
    vec3 rgb = bodySurface(body, n.z, dot(n, sourceDir), bodyKind, baseTint, rimStrength);
    if (r2 > 1.) discard;
    czm_material m = czm_getDefaultMaterial(inputData);
    m.diffuse = mix(rgb, vec3(.36,.58,.83), airMix * (1. - .45 * rgb.r));
    m.alpha = 1.;
    return m;
  }
`

export interface DiscFrame {
  direction: Cartesian3
  sun: Cartesian3
  fixed: Matrix3
  depth: number
  diameter: number
  time: number
  illuminated: number
  style: BodyStyle
  tint: Color
}

/** The daytime veil approximates the foreground air column in display space.
 * It fades over a scale height, and vanishes in vacuum and at night. */
export function daylightVeil(altitudeM: number, sunUp: number, bodyUp: number) {
  const column = Math.exp(-Math.max(0, altitudeM) / 8000) / Math.max(.18, bodyUp)
  return (1 - Math.exp(-.48 * column)) * Math.min(1, Math.max(0, sunUp * 5))
}

export function createCelestialDisc(viewer: Viewer) {
  const material = new Material({
    translucent: false,
    fabric: {
      type: 'ExploreCelestialDisc',
      uniforms: {
        mapX: new Cartesian3(), mapY: new Cartesian3(), mapZ: new Cartesian3(),
        bodyKind: 0, rimStrength: 0, baseTint: new Cartesian3(),
        sourceDir: new Cartesian3(), airMix: 0,
      },
      source,
    },
  })
  const support = MaterialAppearance.MaterialSupport.TEXTURED
  const primitive = new Primitive({
    geometryInstances: new GeometryInstance({
      geometry: new PlaneGeometry({ vertexFormat: support.vertexFormat }),
    }),
    appearance: new MaterialAppearance({ materialSupport: support, material, flat: true, translucent: false }),
    asynchronous: false, allowPicking: false, compressVertices: false,
  })
  viewer.scene.primitives.add(primitive)
  const basis = new Matrix3()
  const x = new Cartesian3(), y = new Cartesian3(), z = new Cartesian3()
  const pole = new Cartesian3(), center = new Cartesian3()
  const up = new Cartesian3(), sunFixed = new Cartesian3()
  const model = new Matrix4()
  const uniforms = material.uniforms
  return {
    dispose() { viewer.scene.primitives.remove(primitive) },
    update({ direction, sun, fixed, depth, diameter, time, illuminated, style, tint }: DiscFrame) {
      uniforms.bodyKind = surfaceKind(style)
      uniforms.rimStrength = bodyAtmosphere(style)
      Cartesian3.fromElements(tint.red, tint.green, tint.blue, uniforms.baseTint)
      const tilt = (style.axial_tilt_deg ?? 0) * Math.PI / 180
      const c = Math.cos(tilt), s = Math.sin(tilt)
      Cartesian3.fromElements(0, s, c, pole)
      Cartesian3.negate(direction, z)
      Cartesian3.cross(pole, z, x)
      if (Cartesian3.magnitudeSquared(x) < 1e-12) Cartesian3.cross(Cartesian3.UNIT_X, z, x)
      Cartesian3.normalize(x, x)
      Cartesian3.cross(z, x, y)
      Matrix3.setColumn(basis, 0, x, basis)
      Matrix3.setColumn(basis, 1, y, basis)
      Matrix3.setColumn(basis, 2, z, basis)
      Matrix3.multiply(fixed, basis, basis)
      Matrix3.multiplyByVector(fixed, direction, center)
      Cartesian3.normalize(viewer.camera.positionWC, up)
      Matrix3.multiplyByVector(fixed, sun, sunFixed)
      uniforms.airMix = uniforms.bodyKind !== Surface.star && viewer.scene.skyAtmosphere?.show
        ? daylightVeil(viewer.camera.positionCartographic.height, Cartesian3.dot(sunFixed, up), Cartesian3.dot(center, up))
        : 0
      Cartesian3.multiplyByScalar(center, depth, center)
      Cartesian3.add(center, viewer.camera.positionWC, center)
      Matrix4.fromRotationTranslation(basis, center, model)
      Matrix4.multiplyByUniformScale(model, diameter, primitive.modelMatrix)

      // Project the light onto the disc, preserving the ephemeris phase.
      const a = Cartesian3.dot(sun, x), b = Cartesian3.dot(sun, y)
      const phase = Math.max(-1, Math.min(1, 2 * illuminated - 1))
      const scale = Math.sqrt(1 - phase * phase) / Math.max(1e-9, Math.hypot(a, b))
      Cartesian3.fromElements(a * scale, b * scale, phase, uniforms.sourceDir)
      // Same X, north, in-plane convention and X-tilt as PlanetMesh.
      const spin = bodySpin(time, style.rotation_period_days)
      const cs = Math.cos(spin), sn = Math.sin(spin)
      function toBody(d: Cartesian3, out: Cartesian3) {
        const along = c * d.y - s * d.z
        Cartesian3.fromElements(cs * d.x - sn * along, Cartesian3.dot(d, pole), sn * d.x + cs * along, out)
      }
      toBody(x, uniforms.mapX)
      toBody(y, uniforms.mapY)
      toBody(z, uniforms.mapZ)
    },
  }
}
