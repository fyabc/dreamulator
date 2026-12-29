import { cityPlanBounds } from '../city/cityMapRenderer'
import type { CityPlan } from '../../api/city'
import { VEGETATION_STRIDE, type ExploreRectangle } from './exploreTileProtocol'

export interface CityOccupancy {
  rectangle: ExploreRectangle
  size: number
  occupancy: Uint8Array
}

/** Longitude measured from a local origin, including across the date line. */
export function localLongitude(lon: number, west: number) {
  const dx = lon - west
  return dx - Math.round(dx / (2 * Math.PI)) * 2 * Math.PI
}

/** Worker responses are transferred exclusively to this viewer. Compact before
 *  thinning so rejected records never spend the tree, cover or shadow budget. */
export function filterCityScatter(records: Float32Array, ground?: CityOccupancy) {
  if (!ground || !records.length) return records
  const { rectangle: { west, east, north, south }, size, occupancy } = ground
  const rad = Math.PI / 180
  const scaleX = size / localLongitude(east, west)
  const scaleY = size / (north - south)
  let write = 0
  for (let i = 0; i < records.length; i += VEGETATION_STRIDE) {
    const col = Math.floor(localLongitude(records[i] * rad, west) * scaleX)
    const row = Math.floor((north - records[i + 1] * rad) * scaleY)
    if (row >= 0 && row < size && col >= 0 && col < size && occupancy[row * size + col] >= 128) continue
    if (write !== i) records.copyWithin(write, i, i + VEGETATION_STRIDE)
    write += VEGETATION_STRIDE
  }
  return write === records.length ? records : records.subarray(0, write)
}

/** Keep the plan height at the centre. Extend the foundation down to the
 *  lowest corner to close the downhill gap without moving the roof. */
export function buildingFoundation(samples: Float32Array, index: number, height: number) {
  const offset = index * 5
  const centre = samples[offset]
  let base = centre
  for (let i = 1; i <= 4; i++) base = Math.min(base, samples[offset + i])
  return { base, height: height + centre - base }
}

// Keep the eye on the planned intersection. Prefer a main street lined on
// both sides up to its first bend. A long road out of town can be empty.
export function cityWalkHeading(plan: CityPlan): number {
  let heading = 0
  let longest = 0
  let bestFrontage = 0
  for (const { points, class: kind, width_m: width } of plan.streets.lines) {
    if (kind !== 'main' || points.length < 2 || points[0][0] !== 0 || points[0][1] !== 0) continue
    const [x, y] = points[1]
    const length = Math.hypot(x, y)
    if (!length) continue
    const east = x / length
    const north = y / length
    let end = 0
    for (const [px, py] of points) {
      if (Math.abs(px * north - py * east) > width / 2) break
      end = px * east + py * north
    }
    let left = 0
    let right = 0
    for (const { footprint } of plan.buildings ?? []) {
      for (const [px, py] of footprint) {
        const along = px * east + py * north
        const across = px * north - py * east
        // Count each building once within one street width of either curb.
        if (along <= 0 || along > end || Math.abs(across) > width * 1.5) continue
        if (across < 0) left++
        else right++
        break
      }
    }
    const frontage = Math.min(left, right)
    if (frontage > bestFrontage || (frontage === bestFrontage && length > longest)) {
      bestFrontage = frontage
      longest = length
      heading = Math.atan2(x, y)
    }
  }
  return heading
}

/** Local apparent solar time as a fraction of a day, from the body-fixed sun.
 * With a polar sun the hour angle is undefined, so use noon. */
export function solarDayFraction(longitudeDeg: number, sunX: number, sunY: number): number {
  if (Math.hypot(sunX, sunY) < 1e-10) return 0.5
  const day = 0.5 + longitudeDeg / 360 - Math.atan2(sunY, sunX) / (2 * Math.PI)
  return day - Math.floor(day)
}

/** Fit the padded town blocks, excluding satellite villages. At a downward
 * pitch, the southern edge is closer to the camera by halfDepth * cos(pitch).
 * Cesium's perspective FOV is specified on the longer axis. */
export function cityOrbit(plan: CityPlan, aspect: number, fov: number, depression: number) {
  const b = cityPlanBounds({ ...plan, villages: [] })
  const halfWidth = (b.maxX - b.minX) / 2
  const halfDepth = (b.maxY - b.minY) / 2
  const tan = Math.tan(fov / 2)
  const tanX = tan * Math.min(1, aspect)
  const tanY = tan / Math.max(1, aspect)
  const range = Math.max(halfWidth / tanX, halfDepth * Math.sin(depression) / tanY) +
    halfDepth * Math.cos(depression)
  // Aim slightly towards the near edge so both edges have equal projected
  // heights despite foreshortening. Solve shift * range = (h² - shift²) cos.
  const depth = halfDepth * Math.cos(depression)
  const shift = 2 * halfDepth * depth / (range + Math.hypot(range, 2 * depth))
  return {
    east: (b.minX + b.maxX) / 2,
    north: (b.minY + b.maxY) / 2 - shift - range * Math.cos(depression),
    aboveGround: range * Math.sin(depression),
  }
}
