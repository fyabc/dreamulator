import { Color, DataTexture, FloatType, RGBAFormat, Vector3 } from 'three'
import type { PlateRotation } from './plateMotion'
import { PLATE_COLORS } from './utils/colorScales'

// Cartesian bins only accelerate point location. Both renderers and picking test
// the actual spherical triangles, including across the date line and cube seams.
const N = 32
const width = 1024
const axis = (x: number) => Math.max(0, Math.min(N - 1, Math.floor((x + 1) * N / 2)))
const bin = (x: number, y: number, z: number) => (z * N + y) * N + x
const bytes = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0)).buffer

export function nativePlates(rows: PlateRotation[], grid: string, palette: ReadonlyMap<string, string>) {
  if (!rows.length || rows.some(row => !row.surface || row.surface.grid !== grid)) return null
  const bins: number[][] = Array.from({ length: N ** 3 }, () => [])
  const planes: number[] = [], owners: string[] = []
  // A record holds three inward great-circle normals, with linear RGB in their w lanes.
  for (const [i, row] of rows.entries()) {
    const surface = row.surface!
    let xyz: Float32Array, faces: Uint16Array
    try {
      xyz = new Float32Array(bytes(surface.xyz_f32le))
      faces = new Uint16Array(bytes(surface.triangles_u16le))
    } catch {
      // A damaged optional payload must not hide the grid or the motion arrows.
      return null
    }
    if (!faces.length || faces.length % 3 || xyz.length % 3) return null
    const vertices: Vector3[] = []
    for (let j = 0; j < xyz.length; j += 3) vertices.push(new Vector3().fromArray(xyz, j).normalize())
    const color = new Color(palette.get(row.id) ?? PLATE_COLORS[i % PLATE_COLORS.length])
    for (let j = 0; j < faces.length; j += 3) {
      const a = vertices[faces[j]], b = vertices[faces[j + 1]], c = vertices[faces[j + 2]]
      if (!a || !b || !c) return null
      const ab = new Vector3().crossVectors(a, b).normalize()
      const bc = new Vector3().crossVectors(b, c).normalize()
      const ca = new Vector3().crossVectors(c, a).normalize()
      if (!(ab.dot(c) > 0)) return null
      const ref = N ** 3 + planes.length / 4
      planes.push(ab.x, ab.y, ab.z, color.r, bc.x, bc.y, bc.z, color.g, ca.x, ca.y, ca.z, color.b)
      owners.push(row.id)
      // Any point is a normalized convex combination. Bound the denominator
      // below by its projection onto the triangle centre before normalizing.
      const mid = a.clone().add(b).add(c).normalize()
      const lower = Math.min(mid.dot(a), mid.dot(b), mid.dot(c))
      if (!(lower > 0)) return null
      const lo = a.clone().min(b).min(c), hi = a.clone().max(b).max(c)
      lo.min(lo.clone().divideScalar(lower)).addScalar(-1e-6)
      hi.max(hi.clone().divideScalar(lower)).addScalar(1e-6)
      for (let z = axis(lo.z); z <= axis(hi.z); z++)
        for (let y = axis(lo.y); y <= axis(hi.y); y++)
          for (let x = axis(lo.x); x <= axis(hi.x); x++) {
            // Reject boxes whose most favourable corner fails any edge test.
            const outside = (n: Vector3) => n.x * (2*x+1-N) + n.y * (2*y+1-N) + n.z * (2*z+1-N)
              + Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z) < -1e-4
            if (!outside(ab) && !outside(bc) && !outside(ca)) bins[bin(x,y,z)].push(ref)
          }
    }
  }
  const start = N ** 3 + planes.length / 4
  const height = Math.ceil((start + bins.reduce((n, b) => n + Math.ceil(b.length / 4), 0)) / width)
  const data = new Float32Array(width * height * 4)
  data.set(planes, N ** 3 * 4)
  const owner = (ref: number) => owners[(ref - N ** 3) / 3]
  let next = start
  bins.forEach((list, i) => {
    if (!list.length) return
    if (list.every(ref => owner(ref) === owner(list[0]))) data[4*i+2] = list[0]
    else {
      data[4*i] = next
      data[4*i+1] = list.length
      data.set(list, 4*next)
      next += Math.ceil(list.length / 4)
    }
  })
  const tex = new DataTexture(data, width, height, RGBAFormat, FloatType)
  tex.needsUpdate = true
  function pick(lon: number, lat: number) {
    const l = lon * Math.PI / 180, b = lat * Math.PI / 180
    const x = Math.cos(b)*Math.cos(l), y = Math.sin(b), z = Math.cos(b)*Math.sin(l)
    const index = 4 * bin(axis(x), axis(y), axis(z))
    if (data[index+2]) return owner(data[index+2])
    const side = (j: number) => data[j]*x + data[j+1]*y + data[j+2]*z
    for (let k = 0; k < data[index+1]; k++) {
      const ref = data[data[index]*4+k]
      if (Math.min(side(4*ref), side(4*ref+4), side(4*ref+8)) >= -1e-7) return owner(ref)
    }
  }
  return { tex, pick }
}

export type NativePlates = ReturnType<typeof nativePlates>

export const nativePlateGLSL = `
uniform highp sampler2D uPlateGeometry;
uniform int uPlateSlice;
vec4 plateRecord(int i) {
  return texelFetch(uPlateGeometry, ivec2(i % ${width}, i / ${width}), 0);
}
vec3 plateAt(vec3 d, vec3 fallback) {
  ivec3 b = clamp(ivec3((d+1.)*${N/2}.),ivec3(0),ivec3(${N-1}));
  ivec3 h = ivec3(plateRecord((b.z*${N}+b.y)*${N}+b.x).xyz);
  if (h.z > 0) return vec3(plateRecord(h.z).w,plateRecord(h.z+1).w,plateRecord(h.z+2).w);
  vec4 refs;
  for (int k=0; k<h.y; ++k) {
    if ((k&3)==0) refs = plateRecord(h.x + k/4);
    int ref = int(refs[k&3]);
    vec4 a=plateRecord(ref), b1=plateRecord(ref+1), c=plateRecord(ref+2);
    if (min(dot(d,a.xyz),min(dot(d,b1.xyz),dot(d,c.xyz))) >= -1.e-7) return vec3(a.w,b1.w,c.w);
  }
  return fallback;
}
vec3 plateColor(vec2 p, vec3 fallback) {
  vec3 d = vec3(cos(p.y)*cos(p.x),sin(p.y),cos(p.y)*sin(p.x));
  vec3 x = dFdx(d)*.25, y = dFdy(d)*.25;
  return .25*(plateAt(normalize(d+x+y),fallback)+plateAt(normalize(d-x+y),fallback)
             +plateAt(normalize(d+x-y),fallback)+plateAt(normalize(d-x-y),fallback));
}
`
