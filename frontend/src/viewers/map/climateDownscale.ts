import { aboveSea, coastalSource, inlandLake, rasterHeightAboveSea as climateRasterSurface, type ClimateRasterTerrain } from './rasterDomain.ts'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { VoronoiCell } from './types'
import { isLandOnlyScalar, isOceanCell, scalarColor, scalarMonthValues, scalarScale, scalarValue, type ScalarLayer } from './scalarLayers.ts'
import { sphericalClimateGrid, type ClimateGrid } from './sphericalClimateGrid.ts'

export { climateRasterSurface, type ClimateRasterTerrain }
export { isOceanCell, isScalarLayer as canDownscale } from './scalarLayers.ts'

export function climateSourceDimensions(cellCount: number, meshWidth: number, meshHeight: number) {
  const gridHeight = Math.min(meshHeight, Math.max(16, Math.ceil(Math.sqrt(cellCount * 2))))
  return { gridWidth: Math.min(meshWidth, gridHeight * 2), gridHeight }
}

export function temperatureLapseCPerM(annualPrecipitationMm: number) {
  return Math.max(-9.8, Math.min(-4, -6.5 + 0.0015 * annualPrecipitationMm)) / 1000
}

function blend(topLeft: number, topRight: number, bottomLeft: number, bottomRight: number, east: number, south: number) {
  if (Number.isFinite(topLeft) && Number.isFinite(topRight) && Number.isFinite(bottomLeft) && Number.isFinite(bottomRight)) {
    return (topLeft * (1 - east) + topRight * east) * (1 - south) + (bottomLeft * (1 - east) + bottomRight * east) * south
  }
  const nw = Number.isFinite(topLeft) ? (1 - east) * (1 - south) : 0
  const ne = Number.isFinite(topRight) ? east * (1 - south) : 0
  const sw = Number.isFinite(bottomLeft) ? (1 - east) * south : 0
  const se = Number.isFinite(bottomRight) ? east * south : 0
  const weight = nw + ne + sw + se
  return weight > 0 ? ((nw ? nw * topLeft : 0) + (ne ? ne * topRight : 0) +
    (sw ? sw * bottomLeft : 0) + (se ? se * bottomRight : 0)) / weight : NaN
}

function sample(grid: Float32Array, nw: number, ne: number, sw: number, se: number, east: number, south: number) {
  return blend(grid[nw], grid[ne], grid[sw], grid[se], east, south)
}

export function climateRasterPixels(grid: ClimateGrid, width: number, height: number,
  color: (value: number) => readonly number[], surface?: (column: number, row: number) => number,
  fallback?: (column: number, row: number, height: number) => number) {
  const pixels = new Uint8Array(width * height * 4)
  const columns = Array.from({ length: width }, (_, column) => {
    const position = (column + 0.5) * grid.width / width - 0.5
    const west = Math.floor(position)
    return { west: (west + grid.width) % grid.width, east: (west + 1) % grid.width, fraction: position - west }
  })
  for (let row = 0; row < height; row++) {
    const position = Math.max(0, Math.min(grid.height - 1, (row + 0.5) * grid.height / height - 0.5))
    const north = Math.floor(position)
    const south = Math.min(north + 1, grid.height - 1)
    for (let column = 0; column < width; column++) {
      const fineHeight = surface ? surface(column, row) : 0
      if (!Number.isFinite(fineHeight)) continue
      const { west, east, fraction } = columns[column]
      const nw = north * grid.width + west, ne = north * grid.width + east
      const sw = south * grid.width + west, se = south * grid.width + east
      let value = sample(grid.values, nw, ne, sw, se, fraction, position - north)
      if (!Number.isFinite(value)) {
        value = fallback?.(column, row, fineHeight) ?? NaN
        if (!Number.isFinite(value)) continue
      } else if (fineHeight > 0 && grid.modelHeight && grid.lapse) {
        const modelHeight = sample(grid.modelHeight, nw, ne, sw, se, fraction, position - north)
        const lapse = sample(grid.lapse, nw, ne, sw, se, fraction, position - north)
        if (Number.isFinite(lapse) && Number.isFinite(modelHeight)) value += lapse * (fineHeight - modelHeight)
      }
      const offset = ((height - 1 - row) * width + column) * 4
      const rgb = color(value)
      pixels[offset] = rgb[0]
      pixels[offset + 1] = rgb[1]
      pixels[offset + 2] = rgb[2]
      pixels[offset + 3] = 255
    }
  }
  return pixels
}

// Pack just the selected field and positions. The worker never receives the
// polygon mesh, unrelated climate columns or a full monthly time series.
export function prepareClimateRaster(
  field: ScalarLayer, cells: readonly VoronoiCell[], cellIds: Uint32Array, meshWidth: number, meshHeight: number,
  width: number, height: number, seaLevelM: number, native: ClimateRasterTerrain | null,
  data: MonthlyClimateData | null, month: number | null, seasonalValues?: Float32Array,
) {
  const monthly = month != null ? scalarMonthValues(field, data) : undefined
  const landOnly = isLandOnlyScalar(field)
  const terrain = field === 'temperature' || landOnly ? native : null
  const domain = landOnly && terrain ? new Uint8Array(cells.length) : null
  const correction = field === 'temperature' && terrain
    ? { heightM: new Float32Array(cells.length), lapse: new Float32Array(cells.length) } : null
  const values = new Float64Array(cells.length)
  const ids = new Uint32Array(cells.length)
  const lon = new Float64Array(cells.length), lat = new Float64Array(cells.length)
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    ids[i] = cell.id
    lon[i] = cell.lon
    lat[i] = cell.lat
    if (domain) domain[i] = inlandLake(cell) ? LAKE : isOceanCell(cell, seaLevelM) ? SEA : LAND
    values[i] = domain && domain[i] !== LAND ? NaN : seasonalValues ? seasonalValues[i]
      : scalarValue(field, cell, seaLevelM, monthly, i * (data?.months ?? 0) + (month ?? 0), month ?? 0)
    if (!correction) continue
    correction.heightM[i] = isOceanCell(cell, seaLevelM) ? 0 : Math.max(0, cell.elevation - seaLevelM)
    correction.lapse[i] = cellTemperatureLapse(cell, data, i, cells.length)
  }
  if (!values.some(Number.isFinite)) return null
  const scale = scalarScale(field, Boolean(monthly), cells, seaLevelM)
  return { samples: { lon, lat, values, correction }, domain, terrain, scale, ids, cellIds, meshWidth, meshHeight, width, height }
}

export function cellTemperatureLapse(cell: VoronoiCell, data: MonthlyClimateData | null, i: number, count: number) {
  let precipitation = cell.precipitation_mm ?? NaN
  if (data && data.pMonthly.length === count * data.months) {
    let sum = 0
    for (let period = 0; period < data.months; period++) sum += data.pMonthly[i * data.months + period]
    if (Number.isFinite(sum)) precipitation = sum
  }
  return Number.isFinite(precipitation) ? temperatureLapseCPerM(precipitation) : NaN
}

const SEA = 0, LAND = 1, LAKE = 2
export type ClimateRasterJob = NonNullable<ReturnType<typeof prepareClimateRaster>>

export function downscaledClimatePixels(...args: Parameters<typeof prepareClimateRaster>) {
  const job = prepareClimateRaster(...args)
  return job ? renderClimateRaster(job) : null
}

export function renderClimateRaster(job: ClimateRasterJob) {
  const { samples, domain, terrain, scale, ids, cellIds, meshWidth, meshHeight, width, height } = job
  const { values, correction } = samples
  const { gridWidth, gridHeight } = climateSourceDimensions(ids.length, meshWidth, meshHeight)
  const grid = sphericalClimateGrid(samples, gridWidth, gridHeight)
  const nativeHeight = terrain && climateRasterSurface(terrain, width, height)
  // Resolve the model mask on demand, without another 4K index buffer.
  const maxId = ids.reduce((highest, id) => Math.max(highest, id), 0)
  const dense = maxId <= ids.length * 4 ? new Int32Array(maxId + 1).fill(-1) : null
  const sparse = new Map<number, number>()
  for (let i = 0; i < ids.length; i++) {
    if (dense) dense[ids[i]] = i
    else sparse.set(ids[i], i)
  }
  const columns = Int32Array.from({ length: width }, (_, x) => Math.floor((x + 0.5) * meshWidth / width))
  const rows = Int32Array.from({ length: height }, (_, y) => Math.floor((y + 0.5) * meshHeight / height) * meshWidth)
  const cellAt = (x: number, y: number) => {
    const id = cellIds[rows[y] + columns[x]]
    return (dense ? dense[id] : sparse.get(id)) ?? -1
  }
  const nearby = domain && coastalSource(width, height, ids.length, cellAt,
    i => domain[i] === LAND && Number.isFinite(values[i]))
  const surface = (column: number, row: number) => {
    const index = cellAt(column, row)
    if (index < 0) return NaN
    const heightAboveSea = nativeHeight?.(column, row) ?? 0
    if (domain) {
      if (!aboveSea(heightAboveSea) || domain[index] === LAKE) return NaN
      if (domain[index] === SEA) return heightAboveSea
    }
    return Number.isFinite(values[index]) ? heightAboveSea : NaN
  }
  return climateRasterPixels(grid, width, height, value => scalarColor(scale, value), surface,
    (column, row, fineHeight) => {
      const index = cellAt(column, row)
      if (nearby && domain?.[index] === SEA) return values[nearby(column, row)]
      if (fineHeight > 0 && correction && Number.isFinite(correction.lapse[index])) {
        return values[index] + correction.lapse[index] * (fineHeight - correction.heightM[index])
      }
      return values[index]
    })
}
