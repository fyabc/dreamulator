import geometry from '../../../../src/dreamulator/map/cube_geometry.json' with { type: 'json' }

/** Continuous EAC face coordinates in [0,1]. Row zero is along -down. */
export function cubeUV(frames: number[][][], lon: number, lat: number, snapFaces = false) {
  const rad = Math.PI / 180, c = Math.cos(lat * rad)
  const x = c * Math.cos(lon * rad), y = c * Math.sin(lon * rad), z = Math.sin(lat * rad)
  const dot = (v: number[]) => v[0]*x + v[1]*y + v[2]*z
  let face = 0, normal = -Infinity
  for (let i = 0; i < 6; i++) {
    const d = dot(frames[i][0])
    if (d > normal) { face = i; normal = d }
  }
  if (snapFaces) {
    for (let i = 0; i < face; i++) {
      const d = dot(frames[i][0])
      if (normal - d <= normal * roundoff) { face = i; normal = d; break }
    }
  }
  const axis = (v: number[]) => .5 + 2 * Math.atan(dot(v) / normal) / Math.PI
  return { face, u: axis(frames[face][1]), v: axis(frames[face][2]) }
}

// Match the float64 round-trip budget in cube_grid.cell_index.
const roundoff = geometry.roundoff_ulps * Number.EPSILON

export function validCubeGridSize(id: unknown, size: number, count: number) {
  return Number.isSafeInteger(size) && size >= 2 && Number.isSafeInteger(count) &&
    6 * size ** 2 === count && id === `${geometry.simulation}:${size}`
}

export interface CubeSimulationGrid {
  id: string
  face_size: number
  radius_km: number
  frames: number[][][]
}

function cellAxis(uv: number, size: number) {
  const scaled = uv * size, line = Math.round(scaled)
  const index = Math.abs(scaled - line) <= roundoff * size ? line : Math.floor(scaled)
  return Math.max(0, Math.min(index, size - 1))
}

export function cubeCellId(grid: CubeSimulationGrid, lon: number, lat: number) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90) return -1
  const { face, u, v } = cubeUV(grid.frames, lon, lat, true)
  const n = grid.face_size
  return (face * n + cellAxis(v, n)) * n + cellAxis(u, n)
}

// The two overlays may be compiled separately or into a single fragment program.
export const cubeProjectionGLSL = `
#ifndef EAC_FACE_DEFINED
#define EAC_FACE_DEFINED
vec2 cubeUV(vec2 p, vec3 axes[18], out int face) {
  vec3 d = vec3(cos(p.y)*cos(p.x), cos(p.y)*sin(p.x), sin(p.y));
  float n = -1.;
  face = 0;
  for (int i = 0; i < 6; i++) {
    float q = dot(axes[3*i], d);
    if (q > n) { face = i; n = q; }
  }
  vec2 plane = vec2(dot(d, axes[3*face+1]), dot(d, axes[3*face+2]));
  return clamp(.5 + atan(plane / n) * .63661977237, 0., 1.);
}
#endif
`
