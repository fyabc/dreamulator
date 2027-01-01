// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { climateKmPerDegree } from './orogenPlanet.ts'

const degree = Math.PI / 180

/** Sum the local rectangular rain neighbourhood with wrapped longitude. */
function rainNeighbourhood(field: Float64Array, columns: number, latitude: Float64Array, radius: number) {
  const rows = latitude.length
  const horizontal = new Float64Array(field.length)
  for (let row = 0; row < rows; row++) {
    const span = Math.min(Math.floor(columns / 2), Math.max(1,
      Math.round(radius / Math.max(0.05, Math.cos(latitude[row] * degree)))))
    const offset = row * columns
    if (2 * span + 1 >= columns) {
      horizontal.fill(field.subarray(offset, offset + columns).reduce((sum, value) => sum + value, 0),
        offset, offset + columns)
      continue
    }
    let sum = 0
    for (let dx = -span; dx <= span; dx++) sum += field[offset + (dx + columns) % columns]
    for (let column = 0; column < columns; column++) {
      horizontal[offset + column] = sum
      sum += field[offset + (column + span + 1) % columns]
        - field[offset + (column + columns - span) % columns]
    }
  }
  const total = new Float64Array(field.length)
  for (let column = 0; column < columns; column++) {
    let sum = 0
    for (let row = 0; row <= Math.min(rows - 1, radius); row++) sum += horizontal[row * columns + column]
    for (let row = 0; row < rows; row++) {
      total[row * columns + column] = sum
      if (row >= radius) sum -= horizontal[(row - radius) * columns + column]
      if (row + radius + 1 < rows) sum += horizontal[(row + radius + 1) * columns + column]
    }
  }
  return total
}

/** Redistribute fine-grid rainfall according to the slope, upstream relief and maritime exposure. */
export function applyRainTerrain(
  rain: Float64Array, land: Float64Array, elevationKm: Float64Array, airC: Float64Array,
  eastMs: Float64Array, northMs: Float64Array, share: Float64Array, growth: Float64Array,
  latitude: Float64Array, columns: number, ratio: number, radiusM: number,
) {
  const rows = latitude.length
  const stepDeg = 180 / rows
  const stepKm = stepDeg * climateKmPerDegree(radiusM)
  const dy = radiusM * stepDeg * degree
  const height = elevationKm.map((value, point) => land[point] >= 0.25 && Number.isFinite(value) ? Math.max(0, value) : 0)
  const steps = Math.max(1, Math.min(16, Math.ceil(1000 / stepKm)))
  const factor = new Float64Array(land.length).fill(1)
  for (let row = 0; row < rows; row++) {
    const dx = dy * Math.max(0.02, Math.cos(latitude[row] * degree))
    const coarseRow = Math.floor(row / ratio)
    const gust = growth[coarseRow] / 86400 * 1_100_000
    for (let column = 0; column < columns; column++) {
      const point = row * columns + column
      if (land[point] <= 0) continue
      let sea = 0
      let count = 0
      for (let y = Math.max(0, row - 1); y <= Math.min(rows - 1, row + 1); y++) {
        for (let x = -1; x <= 1; x++) {
          sea += 1 - land[y * columns + ((column + x + columns) % columns)]
          count++
        }
      }
      const warmth = Math.max(0, Math.min(1, (airC[point] - 12) / 12))
      const island = 1 + 2 * sea / count * warmth ** 2 * (3 - 2 * warmth)
      const coarsePoint = coarseRow * (columns / ratio) + Math.floor(column / ratio)
      const u = eastMs[point] / share[coarsePoint]
      const v = northMs[point] / share[coarsePoint]
      const meanWind = Math.hypot(u, v)
      if (meanWind <= 0.1) { factor[point] = island; continue }
      const west = row * columns + (column + columns - 1) % columns
      const east = row * columns + (column + 1) % columns
      const north = Math.max(0, row - 1) * columns + column
      const south = Math.min(rows - 1, row + 1) * columns + column
      const uphill = 1000 * (u * (height[east] - height[west]) / (2 * dx)
        + v * (height[north] - height[south]) / ((north === point || south === point ? 1 : 2) * dy))
        * Math.hypot(meanWind, gust) / meanWind
      let drop = 0
      let rise = 0
      let y = row + 0.5
      let x = column + 0.5
      for (let step = 1; step <= steps; step++) {
        const cosine = Math.max(0.05, Math.sin(Math.PI * y / rows))
        y += v / meanWind
        x -= u / (meanWind * cosine)
        if (y < 0 || y >= rows) break
        const previous = Math.floor(y) * columns + ((Math.floor(x) % columns + columns) % columns)
        const difference = (height[previous] - height[point]) * Math.exp(-step * stepKm / 400)
        drop = Math.max(drop, difference)
        rise = Math.max(rise, -difference)
      }
      factor[point] = island * Math.exp(1.2 * Math.max(-2, Math.min(2, uphill / 0.1))
        + 1.25 * -Math.expm1(-rise / 2.5) - 2.5 * -Math.expm1(-drop / 2.5))
    }
  }
  const radius = Math.max(1, Math.round(600 / stepKm))
  const redistributed = rainNeighbourhood(rain.map((value, point) => value * factor[point]), columns, latitude, radius)
  const original = rainNeighbourhood(rain, columns, latitude, radius)
  for (let point = 0; point < land.length; point++) {
    if (original[point] > 0 && redistributed[point] > 0) {
      rain[point] = Math.max(0, rain[point] * factor[point] * original[point] / redistributed[point])
    }
  }
}
