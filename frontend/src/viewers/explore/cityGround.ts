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

/** Heading clockwise from north along the longest first stretch of main
 *  street leaving the anchor. Never snap the observer to a different point. */
export function cityWalkHeading(plan: CityPlan): number {
  let heading = 0
  let longest = 0
  for (const { points, class: kind } of plan.streets.lines) {
    if (kind !== 'main' || points.length < 2 || points[0][0] !== 0 || points[0][1] !== 0) continue
    const [x, y] = points[1]
    const length = Math.hypot(x, y)
    if (length > longest) {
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
