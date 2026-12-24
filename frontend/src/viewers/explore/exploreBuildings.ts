/** Pack the visible shells by neighbourhood. Cesium receives one indexed
 *  mesh per chunk rather than one GeometryInstance per building. */
import {
  Appearance, BoundingSphere, Cartesian3, ComponentDatatype, Geometry,
  GeometryAttribute, GeometryInstance, Material, Matrix4, Transforms, type Ellipsoid,
} from 'cesium'
import { BUILDING_SHELLS, type CityBuildingPose } from '../city/cityBuildings'
import { CITY_SURFACE_GLSL, createCityAtlas } from '../city/cityFacades'
import { buildingFoundation } from './cityGround'

export function createBuildingAppearance() {
  const material = new Material({
    translucent: false,
    fabric: {
      type: 'CityFacades',
      uniforms: { citySheet: Material.DefaultImageId },
      source: `
        uniform sampler2D citySheet;
        ${CITY_SURFACE_GLSL}
        vec3 buildingColor(vec4 face, vec4 dims, vec3 tint, float night) {
          return citySurface(citySheet, face.xyz, dims, tint, night, face.w);
        }
      `,
    },
  })
  material.uniforms.citySheet = createCityAtlas() as unknown as string
  return new Appearance({
    material, translucent: false, closed: true,
    renderState: { depthTest: { enabled: true }, cull: { enabled: true } },
    vertexShaderSource: `
      in vec3 position3DHigh;
      in vec3 position3DLow;
      in vec4 aCityFace;
      in vec4 aCityDims;
      in vec3 aTint;
      in float batchId;
      out vec4 vCityFace;
      out vec4 vCityDims;
      out vec3 vCityTint;
      out vec3 vEye;
      out float vDay;
      void main() {
        vec4 p = czm_computePosition();
        vEye = (czm_modelViewRelativeToEye * p).xyz;
        vCityFace = aCityFace;
        vCityDims = aCityDims;
        vCityTint = aTint;
        float sunUp = dot(normalize(position3DHigh + position3DLow), czm_lightDirectionWC);
        vDay = smoothstep(-.05, .18, sunUp);
        gl_Position = czm_modelViewProjectionRelativeToEye * p;
      }
    `,
    fragmentShaderSource: `
      in vec4 vCityFace;
      in vec4 vCityDims;
      in vec3 vCityTint;
      in vec3 vEye;
      in float vDay;
      void main() {
        vec3 n = normalize(cross(dFdx(vEye), dFdy(vEye)));
        float sun = max(0., dot(n, czm_lightDirectionEC));
        vec3 paint = buildingColor(vCityFace, vCityDims, vCityTint, 1. - vDay);
        float light = mix(.18, .60 + .49 * sun, vDay);
        out_FragColor = vec4(paint * light, 1.);
      }
    `,
  })
}

export function makeBuildingChunk(
  group: number[], poses: CityBuildingPose[], points: Float64Array,
  samples: Float32Array | undefined, ellipsoid: Ellipsoid,
) {
  let vertices = 0, elements = 0
  for (const i of group) {
    const shell = BUILDING_SHELLS[poses[i].roof]
    vertices += shell.positions.length
    elements += shell.indices.length
  }
  const positions = new Float64Array(vertices * 3)
  const faces = new Float32Array(vertices * 4)
  const dims = new Float32Array(vertices * 4)
  const tints = new Uint8Array(vertices * 3)
  const indices = vertices > 65535 ? new Uint32Array(elements) : new Uint16Array(elements)
  const centre = new Cartesian3(), local = new Cartesian3(), world = new Cartesian3()
  const enu = new Matrix4()
  let v = 0, k = 0
  for (const i of group) {
    const pose = poses[i]
    const shell = BUILDING_SHELLS[pose.roof]
    const { base, height } = samples ? buildingFoundation(samples, i, pose.height)
      : { base: pose.baseElevation, height: pose.height }
    Cartesian3.fromDegrees(points[i * 10], points[i * 10 + 1], base, ellipsoid, centre)
    Transforms.eastNorthUpToFixedFrame(centre, ellipsoid, enu)
    const ca = Math.cos(pose.angle), sa = Math.sin(pose.angle)
    for (const index of shell.indices) indices[k++] = v + index
    const drop = height - pose.height
    for (let j = 0; j < shell.positions.length; j++, v++) {
      const [u, w, z] = shell.positions[j]
      const x = u * pose.length, y = w * pose.width
      local.x = ca * x - sa * y
      local.y = sa * x + ca * y
      local.z = z === 0 ? 0 : drop + z * pose.height
      Matrix4.multiplyByPoint(enu, local, world)
      positions[3 * v] = world.x
      positions[3 * v + 1] = world.y
      positions[3 * v + 2] = world.z
      const face = shell.faces[j]
      faces.set(face, v * 4)
      // A sloping foundation extends below floor zero. Do not stretch the
      // first row of windows to fill it or lower the roof on the uphill side.
      if (z === 0) faces[v * 4 + 1] = -drop / pose.height
      if (samples && face[2] < 4) {
        const corner = (u > 0 ? 1 : 0) + (w > 0 ? 2 : 0)
        const grade = samples[i * 5 + 1 + corner] - samples[i * 5]
        faces[v * 4 + 3] = grade * pose.layout[2] / pose.height
      }
      dims.set(pose.layout, v * 4)
      tints.set(face[2] >= 4 ? pose.roofColor : pose.wallColor, v * 3)
    }
  }
  const geometry = new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions,
      }),
      aCityFace: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 4, values: faces,
      }),
      aCityDims: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 4, values: dims,
      }),
      aTint: new GeometryAttribute({
        componentDatatype: ComponentDatatype.UNSIGNED_BYTE, componentsPerAttribute: 3, values: tints, normalize: true,
      }),
    } as unknown as Geometry['attributes'],
    indices,
    boundingSphere: BoundingSphere.fromVertices(positions),
  })
  return new GeometryInstance({ geometry })
}
