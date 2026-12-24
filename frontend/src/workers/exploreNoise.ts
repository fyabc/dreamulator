export const KM_PER_DEG_LAT = 110.57
export const KM_PER_DEG_LON = 111.32

/** Deterministic world-space value noise in [-1, 1] for surface material grain.
 *  Sampled from absolute lon/lat (converted to km) so neighbouring tiles join
 *  without seams; the hash is a fixed integer mix, independent of session. */
export function hash2(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263)
  n = Math.imul(n ^ (n >>> 13), 1274126177)
  n ^= n >>> 16
  return (n >>> 0) / 2147483647 - 1
}
export function valueNoise(xKm: number, yKm: number): number {
  const ix = Math.floor(xKm)
  const iy = Math.floor(yKm)
  const fx = xKm - ix
  const fy = yKm - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2(ix, iy)
  const b = hash2(ix + 1, iy)
  const c = hash2(ix, iy + 1)
  const d = hash2(ix + 1, iy + 1)
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy
}
export function fbm2(xKm: number, yKm: number): number {
  return (valueNoise(xKm, yKm) * 0.57 + valueNoise(xKm * 2.13 + 17.3, yKm * 2.13 - 9.1) * 0.29
    + valueNoise(xKm * 4.37 - 5.7, yKm * 4.37 + 3.9) * 0.14)
}

export function smoothstepRange(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/** Forest density at a geographic point: bilinear biome tree density times a
 *  world-space patchiness field (3.4 km clearings plus 1.15 km gaps). Scatter
 *  acceptance and imagery canopy shading both read this same field, so the
 *  visible canopy patches and the actually planted trees agree. */
export function forestPatchKm(lonKm: number, latKm: number): number {
  const n1 = valueNoise(lonKm / 3.4 + 31.7, latKm / 3.4 - 12.9)
  const n2 = valueNoise(lonKm / 1.15 - 7.3, latKm / 1.15 + 22.1)
  const v = 0.68 * n1 + 0.32 * n2
  return 0.32 + 0.68 * smoothstepRange(-0.35, 0.35, v)
}
