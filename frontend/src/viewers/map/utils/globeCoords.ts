import { ShaderChunk, Sphere, Vector2, Vector3 } from 'three'
import type { Intersection, Mesh, Raycaster, WebGLProgramParametersWithUniforms } from 'three'
import type { LonLat } from './mapCoords'

export function lonLatToGlobePosition({ lon, lat }: LonLat, radius: number): [number, number, number] {
  const longitude = lon * Math.PI / 180
  const latitude = lat * Math.PI / 180
  const radial = radius * Math.cos(latitude)
  return [radial * Math.cos(longitude), radius * Math.sin(latitude), -radial * Math.sin(longitude)]
}

// The globe and the projected overlays share an untransformed sphere at the origin.
// Triangle UVs can miss a one-cell lake by several pixels at the closest zoom.
export const globeSurface = new Sphere(new Vector3(), 1)

export function raycastGlobe(this: Mesh, caster: Raycaster, hits: Intersection[]) {
  const point = caster.ray.intersectSphere(globeSurface, new Vector3())
  if (!point) return
  const distance = point.distanceTo(caster.ray.origin)
  if (distance < caster.near || distance > caster.far) return
  const uv = new Vector2(
    .5 + Math.atan2(-point.z, point.x) / (2 * Math.PI),
    .5 + Math.atan2(point.y, Math.hypot(point.x, point.z)) / Math.PI,
  )
  hits.push({ object: this, point, distance, uv })
}

/** Install after all thematic tints so the base texture and every overlay
 * sample the same ray hit as the picker. Solve relative to the mesh fragment
 * (already near the surface) to avoid cancellation on distant views. */
export function projectGlobeSurface(shader: WebGLProgramParametersWithUniforms) {
  const varying = 'varying vec3 vGlobePoint;\n'
  shader.vertexShader = varying + shader.vertexShader.replace('#include <begin_vertex>',
    '#include <begin_vertex>\n vGlobePoint = position;')
  shader.fragmentShader = varying + shader.fragmentShader
    .replace('#include <map_fragment>', `
      vec3 ray = normalize(vGlobePoint - cameraPosition);
      float along = dot(vGlobePoint, ray);
      float gap = ${(globeSurface.radius ** 2).toFixed(8)} - dot(vGlobePoint, vGlobePoint);
      vec3 hit = vGlobePoint - ray * (along + sqrt(max(0., along * along + gap)));
      float radial = length(hit.xz);
      float longitude = radial > 1e-7 ? atan(-hit.z, hit.x) : 0.;
      vec2 globeUV = .5 + vec2(longitude / 6.28318530718, atan(hit.y, radial) / 3.14159265359);
      ${ShaderChunk.map_fragment}
    `)
    .replace(/\bvMapUv\b/g, 'globeUV')
}
