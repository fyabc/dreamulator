import type { ElevationRaster } from './elevationRaster'
import { kmToLonLat, lonLatToKm, type PackWindow } from './packCoords'
import { cellToLatlon, type CellOrigin, type RefinementChart } from './refinementGrid'

export const terrainConditionVersion = 'region-td-grid-v1'
const coarseKm = 23

export type TerrainClimateConditions = {
  temperature_mean_c: Float32Array
  temperature_std_c: Float32Array
  precipitation_total_mm: Float32Array
  precipitation_cv_pct: Float32Array
}

export type TerrainConditionGrid = {
  version: typeof terrainConditionVersion
  elevation: ElevationRaster
  climate?: TerrainClimateConditions
}

export const terrainClimateFields = ['temperature_mean_c', 'temperature_std_c', 'precipitation_total_mm', 'precipitation_cv_pct'] as const

export type TerrainConditionSnapshot = {
  version: typeof terrainConditionVersion
  size: number
  elevation_m: number[]
  climate?: Record<typeof terrainClimateFields[number], number[]>
}

export const terrainLapseRate = (annualPrecipitationMm: number) => Math.max(-9.8, Math.min(-4, -6.5 + 0.0015 * annualPrecipitationMm)) / 1000

export function snapshotTerrainConditions(grid: TerrainConditionGrid): TerrainConditionSnapshot {
  const climate = grid.climate
  return { version: grid.version, size: grid.elevation.width, elevation_m: Array.from(grid.elevation.values),
    ...(climate && { climate: Object.fromEntries(terrainClimateFields.map(field => [field, Array.from(climate[field])])) as TerrainConditionSnapshot['climate'] }) }
}

export function validTerrainConditionSnapshot(value: unknown, spanKm: number, coarse = coarseKm): value is TerrainConditionSnapshot {
  if (!value || typeof value !== 'object') return false
  const { version, size, elevation_m, climate } = value as Partial<TerrainConditionSnapshot>
  const side = terrainConditionSide(spanKm, coarse)
  const plane = (values: unknown, nonnegative = false) => Array.isArray(values) && values.length === side ** 2 &&
    values.every(sample => typeof sample === 'number' && Number.isFinite(Math.fround(sample)) && (!nonnegative || sample >= 0))
  return version === terrainConditionVersion && size === side && plane(elevation_m) &&
    (climate === undefined || (!!climate && terrainClimateFields.every(field => plane(climate[field], field !== 'temperature_mean_c'))))
}

export function terrainConditionSide(spanKm: number, coarse = coarseKm) {
  if (!Number.isFinite(spanKm) || spanKm <= 0) throw new Error('Invalid TD conditioning span')
  const cells = spanKm / coarse
  const lower = Math.floor(cells)
  const nearest = cells - lower === 0.5 ? lower + lower % 2 : Math.round(cells)
  return Math.max(2, nearest)
}

function resample(rows: number, columns: number, size: number, read: (index: number) => number) {
  return Float32Array.from({ length: size * size }, (_, index) => {
    const row = Math.floor(index / size) * (rows - 1) / (size - 1)
    const col = (index % size) * (columns - 1) / (size - 1)
    const top = Math.floor(row)
    const left = Math.floor(col)
    const bottom = Math.min(rows - 1, top + 1)
    const right = Math.min(columns - 1, left + 1)
    const east = col - left
    const south = row - top
    return read(top * columns + left) * (1 - east) * (1 - south) +
      read(top * columns + right) * east * (1 - south) +
      read(bottom * columns + left) * (1 - east) * south +
      read(bottom * columns + right) * east * south
  })
}

export function prepareTerrainConditions(elevation: ElevationRaster, spanKm: number, climate?: TerrainClimateConditions, coarse = coarseKm): TerrainConditionGrid {
  const { width, height, values } = elevation
  const size = terrainConditionSide(spanKm, coarse)
  if (width < 1 || height < 1 || width * height !== values.length || !values.every(Number.isFinite)) {
    throw new Error('Invalid TD source elevation')
  }
  const sample = (source: Float32Array) => resample(height, width, size, index => source[index])
  const grid = { version: terrainConditionVersion, elevation: { width: size, height: size, values: sample(values) } } as const
  if (!climate) return grid
  const { temperature_mean_c, temperature_std_c, precipitation_total_mm, precipitation_cv_pct } = climate
  if (width !== height || width < 2 || [temperature_mean_c, temperature_std_c, precipitation_total_mm, precipitation_cv_pct]
    .some(field => field?.length !== values.length || !field.every(Number.isFinite)) ||
    [temperature_std_c, precipitation_total_mm, precipitation_cv_pct].some(field => field.some(value => value < 0))) {
    throw new Error('Invalid TD source climate')
  }
  return { ...grid, climate: {
    temperature_mean_c: resample(height, width, size, index => {
      const lapse = terrainLapseRate(precipitation_total_mm[index])
      return temperature_mean_c[index] - lapse * Math.max(0, values[index])
    }),
    temperature_std_c: sample(temperature_std_c),
    precipitation_total_mm: sample(precipitation_total_mm),
    precipitation_cv_pct: sample(precipitation_cv_pct),
  } }
}

/**
 * Display-only override: inside the picture window the elevation cells take
 * the picture's values; outside they keep the world source values, so a
 * context-wide grid degrades gracefully instead of inventing data.
 */
export function overlayPictureInWindow(grid: TerrainConditionGrid, raster: ElevationRaster,
  gridWindow: PackWindow, pictureWindow: PackWindow): TerrainConditionGrid {
  const size = grid.elevation.width
  const { width, height, values } = raster
  const out = Float32Array.from(grid.elevation.values)
  for (let index = 0; index < size * size; index++) {
    const row = Math.floor(index / size)
    const col = index % size
    const gx = ((col + 0.5) / size - 0.5) * gridWindow.extentKmX
    const gy = (0.5 - (row + 0.5) / size) * gridWindow.extentKmY
    const { lat, lon } = kmToLonLat(gx, gy, gridWindow)
    const { x, y } = lonLatToKm({ lat, lon }, pictureWindow)
    if (Math.abs(x) > pictureWindow.extentKmX / 2 || Math.abs(y) > pictureWindow.extentKmY / 2) continue
    const px = Math.max(0, Math.min(width - 1, (x / pictureWindow.extentKmX + 0.5) * width - 0.5))
    const py = Math.max(0, Math.min(height - 1, (0.5 - y / pictureWindow.extentKmY) * height - 0.5))
    const left = Math.floor(px)
    const top = Math.floor(py)
    const right = Math.min(width - 1, left + 1)
    const bottom = Math.min(height - 1, top + 1)
    const east = px - left
    const south = py - top
    out[index] = values[top * width + left] * (1 - east) * (1 - south) +
      values[top * width + right] * east * (1 - south) +
      values[bottom * width + left] * (1 - east) * south +
      values[bottom * width + right] * east * south
  }
  return { ...grid, elevation: { width: size, height: size, values: out } }
}

/**
 * The conditioning grid of a world selection. The climate comes from the
 * world's source; the elevation is the selection's own picture, the terrain
 * the map shows and the one a local run cuts. The world's mesh cells average
 * land and sea over tens of kilometres, so where they disagree with the
 * picture the model would be told to draw terrain that is not there.
 */
export function withPictureElevation(grid: TerrainConditionGrid, raster: ElevationRaster, spanKm: number,
  coarse = coarseKm, origin?: CellOrigin, window?: PackWindow, chart?: RefinementChart): TerrainConditionGrid {
  const size = terrainConditionSide(spanKm, coarse)
  if (grid.elevation.width !== size || grid.elevation.height !== size) throw new Error('Invalid TD conditioning grid')
  const { width, height, values } = raster
  if (width < 1 || height < 1 || width * height !== values.length || !values.every(Number.isFinite)) {
    throw new Error('Invalid TD source elevation')
  }
  if (!origin || !window || !chart) {
    return { ...grid, elevation: { width: size, height: size, values: resample(height, width, size, index => values[index]) } }
  }
  // Global-aligned grid: read the picture at each global cell centre's window position.
  const sampled = Float32Array.from({ length: size * size }, (_, index) => {
    const row = origin.row + Math.floor(index / size)
    const col = origin.col + index % size
    const { lat, lon } = cellToLatlon(chart, row, col)
    const { x, y } = lonLatToKm({ lat, lon }, window)
    const px = (x / window.extentKmX + 0.5) * width - 0.5
    const py = (0.5 - y / window.extentKmY) * height - 0.5
    const left = Math.max(0, Math.min(width - 1, Math.floor(px)))
    const top = Math.max(0, Math.min(height - 1, Math.floor(py)))
    const right = Math.min(width - 1, left + 1)
    const bottom = Math.min(height - 1, top + 1)
    const east = Math.max(0, Math.min(1, px - left))
    const south = Math.max(0, Math.min(1, py - top))
    return values[top * width + left] * (1 - east) * (1 - south) +
      values[top * width + right] * east * (1 - south) +
      values[bottom * width + left] * (1 - east) * south +
      values[bottom * width + right] * east * south
  })
  return { ...grid, elevation: { width: size, height: size, values: sampled } }
}
