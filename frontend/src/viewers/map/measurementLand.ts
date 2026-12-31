import { Quaternion, Vector3 } from 'three'
import type { measurePath } from './measurement'

type Boundary = NonNullable<ReturnType<typeof measurePath>['boundary']>
type Strip = { lon: number; low: number; high: number; weight: number }
const TAU = 2 * Math.PI
const sampleLimit = 65536

// On the unit sphere dA = d(longitude) d(sin latitude). Intersect meridians
// with the actual great circles, splitting at vertex longitudes so small
// polygons, holes between concave arms and the antimeridian aren't skipped.
function stripsFor({ edges, orientation }: Boundary) {
  // Keep the sampling poles off the boundary, even for a vertex at a pole.
  const north = new Vector3(0, 0, 1)
  let pole = north
  // Any edge plane can intersect the curve (1,t,t²) at most twice.
  for (let i = 0; i <= 2 * edges.length && edges.some(({ normal }) => Math.abs(normal.dot(pole)) < 1e-12); i++) {
    const t = (i + 1) / (2 * edges.length + 1)
    pole = new Vector3(1, t, t * t).normalize()
  }
  const tilt = pole === north ? null : new Quaternion().setFromUnitVectors(pole, north)
  const rotate = (v: Vector3) => tilt ? v.clone().applyQuaternion(tilt) : v
  const angles = edges.map(({ a }) => {
    const p = rotate(a)
    return Math.atan2(p.y, p.x)
  })
  const arcs = edges.map(({ normal }, i) => {
    const n = rotate(normal)
    const a = angles[i], b = angles[(i + 1) % angles.length]
    const start = n.z > 0 ? a : b
    const span = ((n.z > 0 ? b - a : a - b) + TAU) % TAU
    return { n, start, span, south: n.z * orientation < 0 }
  })
  function crossings(lon: number) {
    const cos = Math.cos(lon), sin = Math.sin(lon)
    const cuts = []
    for (const { n, start, span, south } of arcs) {
      if ((lon - start + TAU) % TAU >= span) continue
      const h = n.x * cos + n.y * sin
      const z = -Math.sign(n.z) * h / Math.hypot(h, n.z)
      cuts.push({ z, south })
    }
    return cuts.sort((a, b) => a.z - b.z)
  }

  const bounds = [-Math.PI, ...angles.sort((a, b) => a - b), Math.PI]
  const bands = bounds.slice(1).map((end, i) => ({
    start: bounds[i], width: end - bounds[i], first: crossings((bounds[i] + end) / 2)[0],
  })).filter(band => band.width > 1e-13)
  // The first crossing's direction tells whether the south pole is inside.
  const south = bands.find(band => band.first)?.first?.south
  const active = bands.filter(band => band.first || south)
  const span = active.reduce((sum, band) => sum + band.width, 0)
  const strips: Strip[] = []
  for (const band of active) {
    const columns = Math.ceil(384 * band.width / span)
    const step = band.width / columns
    for (let i = 0; i < columns; i++) {
      const lon = band.start + (i + .5) * step
      const cuts = crossings(lon).map(c => c.z)
      if (south) cuts.unshift(-1)
      if (cuts.length % 2) cuts.push(1)
      for (let j = 0; j < cuts.length; j += 2) {
        const low = cuts[j], high = cuts[j + 1]
        if (high > low) strips.push({ lon, low, high, weight: (high - low) * step })
      }
    }
  }
  return { strips, inverse: tilt?.invert() }
}

/** Stratify samples by spherical area. The exact area remains independent
 * of the resolution of the land mask and the number of samples. */
export function landFraction(boundary: Boundary, nonOcean: (lon: number, lat: number) => boolean) {
  const { strips, inverse } = stripsFor(boundary)
  const total = strips.reduce((sum, s) => sum + s.weight, 0)
  if (!(total > 0)) return null
  const point = new Vector3()
  let cumulative = 0, samples = 0, hits = 0
  for (const { lon, low, high, weight } of strips) {
    cumulative += weight
    const n = Math.round(sampleLimit * cumulative / total) - samples
    samples += n
    const x = Math.cos(lon), y = Math.sin(lon)
    for (let j = 0; j < n; j++) {
      const z = low + (j + .5) * (high - low) / n
      if (!inverse) {
        if (nonOcean(lon * 360 / TAU, Math.asin(z) * 360 / TAU)) hits++
        continue
      }
      const r = Math.sqrt(1 - z * z)
      point.set(x * r, y * r, z).applyQuaternion(inverse)
      if (nonOcean(Math.atan2(point.y, point.x) * 360 / TAU,
        Math.atan2(point.z, Math.hypot(point.x, point.y)) * 360 / TAU)) hits++
    }
  }
  return hits / samples
}
