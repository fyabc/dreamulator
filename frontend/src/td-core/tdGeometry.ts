/**
 * Single-source TD geometry: the azimuthal-equidistant tangent projection and the
 * five-chart global refinement grid, rectangle-native.
 *
 * This module is the canonical implementation consumed three ways: the browser
 * imports it directly, the Node bridge (`tdExchange.ts`) exposes it to Python, and
 * the numpy adapter in `refinement_store.py` mirrors `tangentGridPoint` per pixel
 * (pinned by `test_td_core_parity.py`). It absorbs the former hand-copies in
 * `packCoords.kmToLonLat` (AEQ branch), `refinementGrid.ts` (chart port) and
 * `refinement_store.tangent_plane_latlon`.
 *
 * Self-contained: imports nothing outside `td-core/` so it ships as-is in the wheel.
 */

import { recipe } from './tdRecipe.ts'

export interface LonLat {
  lat: number
  lon: number
}

export interface RefinementChart {
  chartId: string
  kind: 'belt' | 'polar_cap'
  radiusKm: number
  coarseKm: number
  paddedLatMinDeg: number
  paddedLatMaxDeg: number
  height: number
  width: number
  periodicX: boolean
  hemisphere: 1 | -1
}

export interface CellOrigin {
  row: number
  col: number
}

const RAD = Math.PI / 180

/** Wrap a longitude into [-180, 180]. */
export function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180
}

/**
 * Azimuthal-equidistant inverse: centre-origin km offsets (x east, y north) to
 * geographic degrees. Matches `refinement_store.tangent_plane_latlon` and the
 * projection branch of `packCoords.kmToLonLat` bit-for-bit in the scalar limit.
 */
export function aeqInverse(
  centerLat: number,
  centerLon: number,
  radiusKm: number,
  xKm: number,
  yKm: number,
): LonLat {
  const distance = Math.hypot(xKm, yKm)
  if (distance === 0) return { lat: centerLat, lon: centerLon }
  const lat0 = centerLat * RAD
  const angle = distance / radiusKm
  const sinC = Math.sin(angle)
  const cosC = Math.cos(angle)
  const scale = sinC / distance
  const sinLat = cosC * Math.sin(lat0) + yKm * scale * Math.cos(lat0)
  const lonDelta = Math.atan2(
    xKm * sinC,
    distance * Math.cos(lat0) * cosC - yKm * Math.sin(lat0) * sinC,
  )
  return {
    lat: Math.asin(Math.max(-1, Math.min(1, sinLat))) / RAD,
    lon: wrapLon(centerLon + lonDelta / RAD),
  }
}

/** Azimuthal-equidistant forward: geographic degrees to centre-origin km (x east, y north). */
export function aeqForward(
  ll: LonLat,
  centerLat: number,
  centerLon: number,
  radiusKm: number,
): { x: number; y: number } {
  const lat = ll.lat * RAD
  const center = centerLat * RAD
  const delta = wrapLon(ll.lon - centerLon) * RAD
  return aeqOffset(Math.sin(lat), Math.cos(lat), Math.sin(center), Math.cos(center),
    Math.sin(delta), Math.cos(delta), radiusKm)
}

/** Reuse the latitude and longitude terms of the exact projection on a grid.
 *  Coordinates are in degrees, in the caller's sampling order. */
export function aeqForwardGrid(
  longitudes: Float64Array, latitudes: Float64Array, centerLat: number, centerLon: number, radiusKm: number,
) {
  const sinCenter = Math.sin(centerLat * RAD), cosCenter = Math.cos(centerLat * RAD)
  const delta = longitudes.map(lon => wrapLon(lon - centerLon) * RAD)
  const sinDelta = delta.map(Math.sin), cosDelta = delta.map(Math.cos)
  const sinLat = latitudes.map(lat => Math.sin(lat * RAD))
  const cosLat = latitudes.map(lat => Math.cos(lat * RAD))
  return (col: number, row: number) => aeqOffset(sinLat[row], cosLat[row], sinCenter, cosCenter,
    sinDelta[col], cosDelta[col], radiusKm)
}

function aeqOffset(
  sinLat: number, cosLat: number, sinCenter: number, cosCenter: number,
  sinDelta: number, cosDelta: number, radiusKm: number,
) {
  const east = cosLat * sinDelta
  const north = cosCenter * sinLat - sinCenter * cosLat * cosDelta
  const dot = sinCenter * sinLat + cosCenter * cosLat * cosDelta
  const sinAngle = Math.hypot(east, north)
  const scale = (radiusKm * Math.atan2(sinAngle, dot)) / (sinAngle || 1)
  return { x: east * scale, y: north * scale }
}

function alignBeltWidth(rawCells: number, stride: number): number {
  return Math.max(stride, Math.round(rawCells / stride) * stride)
}

/** Five-chart multi-band + two-polar-cap grid (port of `refinement_grid.make_global_grid`). */
export function makeGlobalGrid(radiusKm: number, coarseKm: number): RefinementChart[] {
  const [low, high] = recipe.bandEdgesDeg
  const overlap = recipe.overlapDeg
  const stride = recipe.tileStrideCells
  const kmPerDeg = (Math.PI * radiusKm) / 180
  const belt = (chartId: string, latMin: number, latMax: number, stdLat: number): RefinementChart => {
    const pMin = Math.max(-85, latMin - overlap)
    const pMax = Math.min(85, latMax + overlap)
    const height = Math.max(4, Math.round(((pMax - pMin) * kmPerDeg) / coarseKm))
    const circumference = 2 * Math.PI * radiusKm * Math.cos(stdLat * RAD)
    return {
      chartId,
      kind: 'belt',
      radiusKm,
      coarseKm,
      paddedLatMinDeg: pMin,
      paddedLatMaxDeg: pMax,
      height,
      width: alignBeltWidth(circumference / coarseKm, stride),
      periodicX: true,
      hemisphere: 1,
    }
  }
  const cap = (chartId: string, hemisphere: 1 | -1): RefinementChart => {
    const pEdge = Math.max(5, high - overlap)
    const maxColatKm = ((90 - pEdge) * Math.PI * radiusKm) / 180
    const half = Math.max(4, Math.ceil(maxColatKm / coarseKm))
    return {
      chartId,
      kind: 'polar_cap',
      radiusKm,
      coarseKm,
      paddedLatMinDeg: hemisphere > 0 ? pEdge : -90,
      paddedLatMaxDeg: hemisphere > 0 ? 90 : -pEdge,
      height: 2 * half,
      width: 2 * half,
      periodicX: false,
      hemisphere,
    }
  }
  const midStd =
    (Math.acos(Math.sqrt(Math.cos(low * RAD) * Math.cos(high * RAD))) * 180) / Math.PI
  return [
    belt('eq', -low, low, 0),
    belt('mid_n', low, high, midStd),
    belt('mid_s', -high, -low, -midStd),
    cap('pole_n', 1),
    cap('pole_s', -1),
  ]
}

export function selectChart(charts: RefinementChart[], latDeg: number): RefinementChart {
  const [low, high] = recipe.bandEdgesDeg
  const id =
    latDeg >= high ? 'pole_n'
    : latDeg <= -high ? 'pole_s'
    : latDeg >= low ? 'mid_n'
    : latDeg <= -low ? 'mid_s'
    : 'eq'
  return charts.find((chart) => chart.chartId === id)!
}

export function latlonToCell(chart: RefinementChart, latDeg: number, lonDeg: number): CellOrigin {
  if (chart.kind === 'belt') {
    const span = chart.paddedLatMaxDeg - chart.paddedLatMinDeg
    return {
      row: ((chart.paddedLatMaxDeg - latDeg) / span) * chart.height - 0.5,
      col: ((((lonDeg + 180) % 360) + 360) % 360) / 360 * chart.width - 0.5,
    }
  }
  const colatRad = (90 - chart.hemisphere * latDeg) * RAD
  const rCells = (colatRad * chart.radiusKm) / chart.coarseKm
  const lonRad = lonDeg * RAD
  const half = chart.width / 2
  return {
    row: half + chart.hemisphere * rCells * Math.cos(lonRad) - 0.5,
    col: half + rCells * Math.sin(lonRad) - 0.5,
  }
}

export function cellToLatlon(chart: RefinementChart, row: number, col: number): LonLat {
  if (chart.kind === 'belt') {
    const span = chart.paddedLatMaxDeg - chart.paddedLatMinDeg
    return {
      lat: chart.paddedLatMaxDeg - ((row + 0.5) / chart.height) * span,
      lon: ((((col + 0.5) % chart.width) + chart.width) % chart.width) / chart.width * 360 - 180,
    }
  }
  const half = chart.width / 2
  const dx = col + 0.5 - half
  const dy = chart.hemisphere * (row + 0.5 - half)
  const rCells = Math.hypot(dx, dy)
  const colatDeg = ((rCells * chart.coarseKm) / chart.radiusKm) * 180 / Math.PI
  return {
    lat: chart.hemisphere * Math.min(90, Math.max(-90, 90 - colatDeg)),
    lon: (Math.atan2(dx, dy) * 180) / Math.PI,
  }
}

/**
 * Scalar variance-preserving latitude blend weight for one chart at `latDeg`
 * (smoothstep ramp over the boundary band, L2-normalised across the five charts).
 * Mirrors `refinement_grid.boundary_weights` elementwise.
 */
export function boundaryWeights(
  latDeg: number,
  radiusKm: number,
  bandKm = recipe.boundaryBandKm,
): Record<string, number> {
  const halfDeg = (0.5 * bandKm / radiusKm) * 180 / Math.PI
  const [low, high] = recipe.bandEdgesDeg
  const ramp = (edge: number): number => {
    const u = Math.max(0, Math.min(1, (latDeg - (edge - halfDeg)) / Math.max(2 * halfDeg, 1e-9)))
    return u * u * (3 - 2 * u)
  }
  const rSn = ramp(-high)
  const rSe = ramp(-low)
  const rEn = ramp(low)
  const rNp = ramp(high)
  const raw: Record<string, number> = {
    pole_s: 1 - rSn,
    mid_s: rSn * (1 - rSe),
    eq: rSe * (1 - rEn),
    mid_n: rEn * (1 - rNp),
    pole_n: rNp,
  }
  const norm = Math.sqrt(Object.values(raw).reduce((sum, w) => sum + w * w, 0)) || 1
  return Object.fromEntries(Object.entries(raw).map(([id, w]) => [id, w / norm]))
}

/**
 * Scalar reference for one pixel of a rectangular tangent-plane grid. Row 0 is
 * north, col 0 is west; pixel pitch is isotropic (spanX/nX == spanY/nY). The numpy
 * adapter `tangent_plane_latlon` vectorises exactly this formula.
 */
export function tangentGridPoint(
  lat0: number,
  lon0: number,
  radiusKm: number,
  spanXKm: number,
  spanYKm: number,
  nX: number,
  nY: number,
  ix: number,
  iy: number,
): LonLat {
  const pxKm = spanXKm / nX
  if (Math.abs(spanYKm - nY * pxKm) > pxKm / 2 + 1e-6) {
    throw new Error('Rectangular window must keep isotropic pixel pitch (spanY snaps to nY whole pixels)')
  }
  const ex = (ix - (nX - 1) / 2) * pxKm
  const ny = ((nY - 1) / 2 - iy) * pxKm
  return aeqInverse(lat0, lon0, radiusKm, ex, ny)
}