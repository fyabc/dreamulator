import type { ElevationRaster } from './elevationRaster'
import { kmToLonLat, lonLatToKm, type PackWindow } from './packCoords'
import { cellToLatlon, type CellOrigin, type RefinementChart } from './refinementGrid'
import { lapseRate } from '../../td-core/tdConditioning.ts'
import { conditionSide } from '../../td-core/tdWindow.ts'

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
  /** North-south side; omitted by older square snapshots (defaults to size). */
  sizeY?: number
  elevation_m: number[]
  climate?: Record<typeof terrainClimateFields[number], number[]>
}

export const terrainLapseRate = (annualPrecipitationMm: number) => lapseRate(annualPrecipitationMm)

export function snapshotTerrainConditions(grid: TerrainConditionGrid): TerrainConditionSnapshot {
  const climate = grid.climate
  return { version: grid.version, size: grid.elevation.width, sizeY: grid.elevation.height, elevation_m: Array.from(grid.elevation.values),
    ...(climate && { climate: Object.fromEntries(terrainClimateFields.map(field => [field, Array.from(climate[field])])) as TerrainConditionSnapshot['climate'] }) }
}

export function validTerrainConditionSnapshot(value: unknown, spanKm: number, coarse = coarseKm, spanKmY = spanKm): value is TerrainConditionSnapshot {
  if (!value || typeof value !== 'object') return false
  const { version, size, sizeY, elevation_m, climate } = value as Partial<TerrainConditionSnapshot>
  const sideX = terrainConditionSide(spanKm, coarse)
  const sideY = terrainConditionSide(spanKmY, coarse)
  const plane = (values: unknown, nonnegative = false) => Array.isArray(values) && values.length === sideX * sideY &&
    values.every(sample => typeof sample === 'number' && Number.isFinite(Math.fround(sample)) && (!nonnegative || sample >= 0))
  return version === terrainConditionVersion && size === sideX && (sizeY ?? size) === sideY && plane(elevation_m) &&
    (climate === undefined || (!!climate && terrainClimateFields.every(field => plane(climate[field], field !== 'temperature_mean_c'))))
}

export function terrainConditionSide(spanKm: number, coarse = coarseKm) {
  return conditionSide(spanKm, coarse)
}

function resample(rows: number, columns: number, sizeX: number, sizeY: number, read: (index: number) => number) {
  return Float32Array.from({ length: sizeX * sizeY }, (_, index) => {
    const row = Math.floor(index / sizeX) * (rows - 1) / (sizeY - 1)
    const col = (index % sizeX) * (columns - 1) / (sizeX - 1)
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

export function prepareTerrainConditions(elevation: ElevationRaster, spanKm: number, climate?: TerrainClimateConditions, coarse = coarseKm, spanKmY = spanKm): TerrainConditionGrid {
  const { width, height, values } = elevation
  const sizeX = terrainConditionSide(spanKm, coarse)
  const sizeY = terrainConditionSide(spanKmY, coarse)
  if (width < 1 || height < 1 || width * height !== values.length || !values.every(Number.isFinite)) {
    throw new Error('Invalid TD source elevation')
  }
  const sample = (source: Float32Array) => resample(height, width, sizeX, sizeY, index => source[index])
  const grid = { version: terrainConditionVersion, elevation: { width: sizeX, height: sizeY, values: sample(values) } } as const
  if (!climate) return grid
  const { temperature_mean_c, temperature_std_c, precipitation_total_mm, precipitation_cv_pct } = climate
  if (width < 2 || height < 2 || [temperature_mean_c, temperature_std_c, precipitation_total_mm, precipitation_cv_pct]
    .some(field => field?.length !== values.length || !field.every(Number.isFinite)) ||
    [temperature_std_c, precipitation_total_mm, precipitation_cv_pct].some(field => field.some(value => value < 0))) {
    throw new Error('Invalid TD source climate')
  }
  return { ...grid, climate: {
    temperature_mean_c: resample(height, width, sizeX, sizeY, index => {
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
  const sizeX = grid.elevation.width
  const sizeY = grid.elevation.height
  const { width, height, values } = raster
  const out = Float32Array.from(grid.elevation.values)
  for (let index = 0; index < sizeX * sizeY; index++) {
    const row = Math.floor(index / sizeX)
    const col = index % sizeX
    const gx = ((col + 0.5) / sizeX - 0.5) * gridWindow.extentKmX
    const gy = (0.5 - (row + 0.5) / sizeY) * gridWindow.extentKmY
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
  return { ...grid, elevation: { width: sizeX, height: sizeY, values: out } }
}

/**
 * The conditioning grid of a world selection. The climate comes from the
 * world's source; the elevation is the selection's own picture, the terrain
 * the map shows and the one a local run cuts. The world's mesh cells average
 * land and sea over tens of kilometres, so where they disagree with the
 * picture the model would be told to draw terrain that is not there.
 */
export function withPictureElevation(grid: TerrainConditionGrid, raster: ElevationRaster, spanKm: number,
  coarse = coarseKm, origin?: CellOrigin, window?: PackWindow, chart?: RefinementChart, spanKmY = spanKm): TerrainConditionGrid {
  const sizeX = terrainConditionSide(spanKm, coarse)
  const sizeY = terrainConditionSide(spanKmY, coarse)
  if (grid.elevation.width !== sizeX || grid.elevation.height !== sizeY) throw new Error('Invalid TD conditioning grid')
  const { width, height, values } = raster
  if (width < 1 || height < 1 || width * height !== values.length || !values.every(Number.isFinite)) {
    throw new Error('Invalid TD source elevation')
  }
  if (!origin || !window || !chart) {
    return { ...grid, elevation: { width: sizeX, height: sizeY, values: resample(height, width, sizeX, sizeY, index => values[index]) } }
  }
  // Global-aligned grid: read the picture at each global cell centre's window position.
  const sampled = Float32Array.from({ length: sizeX * sizeY }, (_, index) => {
    const row = origin.row + Math.floor(index / sizeX)
    const col = origin.col + index % sizeX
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
  return { ...grid, elevation: { width: sizeX, height: sizeY, values: sampled } }
}