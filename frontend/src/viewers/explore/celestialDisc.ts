import {
  BlendingState, Cartesian3, GeometryInstance, Material, MaterialAppearance, Matrix3, Matrix4,
  PlaneGeometry, Primitive, type Color, type Viewer,
} from 'cesium'
import shader from '../celestial/surface.glsl?raw'
import { bodyAtmosphere, bodySpin, stellarConvection, surfaceKind, Surface, type BodyStyle } from '../celestial/surface'

/** A tangent plane in the same depth order as the other sky bodies. Its basis
 * follows ecliptic north, independently of the projected sun and camera roll. */
const source = `
  ${shader}
  czm_material czm_getMaterial(czm_materialInput inputData) {
    vec2 uv = (2. * inputData.st - 1.) * planeScale;
    float r2 = dot(uv,uv);
    // Intersect the viewing ray with a unit sphere. Express the normal
    // relative to closest approach to avoid subtracting large distances.
    float k = raySlope;
    float d = 1. + k*k*r2;
    vec3 ray = vec3(k*uv, -1.) * inversesqrt(d);
    float chord = sqrt(max(0., (1. - r2) / d));
    vec3 n = vec3(uv, k*r2) * (sqrt(1. + k*k) / d) - chord * ray;
    vec3 body = mapX * n.x + mapY * n.y + mapZ * n.z;
    vec3 rgb = bodySurface(body, chord, dot(n, sourceDir), bodyKind, baseTint, rimStrength, convection);
    // Convert the implicit limb to signed pixel distance before discard.
    // Only the silhouette blends. Keep the core in the opaque depth pass.
    float pixel = max(length(vec2(dFdx(r2), dFdy(r2))), 1.e-8);
    float coverage = smoothstep(-.65, .65, (1. - r2) / pixel);
    if (coverage <= 0.) discard;
    czm_material m = czm_getDefaultMaterial(inputData);
    m.diffuse = mix(rgb, vec3(.36,.58,.83), airMix * (1. - .45 * rgb.r));
    if (bodyKind == 3.) {
      m.diffuse = mix(baseTint * rimStrength, rgb, coverage);
      coverage = 1.;
    }
    m.alpha = coverage;
    return m;
  }
`

export interface DiscFrame {
  direction: Cartesian3
  sun: Cartesian3
  fixed: Matrix3
  depth: number
  diameter: number
  diameterPx: number
  glow: number
  elapsed: number
  time: number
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
        planeScale: 1, raySlope: 0, bodyKind: 0, rimStrength: 0, baseTint: new Cartesian3(),
        sourceDir: new Cartesian3(), airMix: 0, convection: new Cartesian3(),
      },
      source,
    },
  })
  const support = MaterialAppearance.MaterialSupport.TEXTURED
  const primitive = new Primitive({
    geometryInstances: new GeometryInstance({
      geometry: new PlaneGeometry({ vertexFormat: support.vertexFormat }),
    }),
    appearance: new MaterialAppearance({
      materialSupport: support, material, flat: true, translucent: false,
      renderState: { blending: BlendingState.ALPHA_BLEND },
    }),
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
    update({ direction, sun, fixed, depth, diameter, diameterPx, glow, elapsed, time, style, tint }: DiscFrame) {
      // Extend the square by one pixel per side so the four tangencies
      // have room for the outer half of the filter. Keep the physical radius.
      uniforms.planeScale = 1 + 2 / Math.max(1, diameterPx)
      uniforms.raySlope = diameter / (2 * depth)
      uniforms.bodyKind = surfaceKind(style)
      if (uniforms.bodyKind === Surface.star) {
        Cartesian3.fromElements(...stellarConvection(elapsed), uniforms.convection)
      }
      uniforms.rimStrength = glow || bodyAtmosphere(style)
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
      Matrix4.multiplyByUniformScale(model, diameter * uniforms.planeScale, primitive.modelMatrix)

      // The surface observer's illuminated fraction no longer describes a fly-by.
      Cartesian3.fromElements(
        Cartesian3.dot(sun, x), Cartesian3.dot(sun, y), Cartesian3.dot(sun, z), uniforms.sourceDir,
      )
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
