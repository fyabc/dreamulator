import type { EpsDisplayTerrain, EpsLiveGrid } from '../../playground/epsLiveClimate'
import type { ClimateRasterTerrain } from './climateDownscale'

export const epsSmoothWidth = 2048
export const epsSmoothHeight = epsSmoothWidth / 2

/** Locate an EPS texture pixel. Its first row is the southern edge. */
export function epsRasterPixel(lat: number, lon: number, width: number, height: number) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90) return null
  const x = Math.floor((((lon + 180) % 360 + 360) % 360) * width / 360)
  const y = Math.min(height - 1, Math.floor((lat + 90) * height / 180))
  return { x, y }
}

/** Fractional rows on the north-to-south Gaussian grid, in texture order. */
export function epsGaussianRows(grid: EpsLiveGrid, height: number) {
  const latitudes = grid.latitudeCentersDeg
  let north = latitudes.length - 2
  return Float32Array.from({ length: height }, (_, y) => {
    const latitude = -90 + (y + 0.5) * 180 / height
    while (north > 0 && latitude > latitudes[north]) north--
    const fraction = (latitudes[north] - latitude) / (latitudes[north] - latitudes[north + 1])
    return north + Math.max(0, Math.min(1, fraction))
  })
}

/** Fractional columns wrap at the first Gaussian meridian. */
export function epsGaussianColumns(grid: EpsLiveGrid, width: number) {
  return Float32Array.from({ length: width }, (_, x) => {
    const turns = (x + 0.5) / width - 0.5 - grid.firstLongitudeDeg / 360
    return ((turns - Math.floor(turns)) * grid.longitudeCount) % grid.longitudeCount
  })
}

/** Interpolate in the angular coordinates of the model grid. */
export function epsGridValue(values: Float32Array | ((index: number) => number), columns: number, rows: number, column: number, row: number) {
  const west = Math.floor(column) % columns
  const east = (west + 1) % columns
  const north = Math.floor(row)
  const south = Math.min(north + 1, rows - 1)
  const u = column - Math.floor(column)
  const v = row - north
  const nw = north * columns + west, ne = north * columns + east
  const sw = south * columns + west, se = south * columns + east
  if (typeof values === 'function') return (values(nw) * (1 - u) + values(ne) * u) * (1 - v)
    + (values(sw) * (1 - u) + values(se) * u) * v
  return (values[nw] * (1 - u) + values[ne] * u) * (1 - v)
    + (values[sw] * (1 - u) + values[se] * u) * v
}

/** Save fixed regression weights so a temperature snapshot only needs a dot product per cell. */
export function prepareEpsLapse(grid: EpsLiveGrid, terrain: EpsDisplayTerrain) {
  const columns = grid.longitudeCount
  const rows = grid.latitudeCentersDeg.length
  const { elevationM } = terrain
  const neighbors = new Int32Array(elevationM.length * 9).fill(-1)
  const coefficients = new Float32Array(neighbors.length)
  const fitted = new Uint8Array(elevationM.length)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const cell = y * columns + x
      const start = cell * 9
      let count = 0, sum = 0, min = Infinity, max = -Infinity
      for (let row = Math.max(0, y - 1); row <= Math.min(rows - 1, y + 1); row++) {
        for (let dx = -1; dx <= 1; dx++) {
          const index = row * columns + (x + dx + columns) % columns
          neighbors[start + count++] = index
          const elevation = elevationM[index]
          sum += elevation
          min = Math.min(min, elevation)
          max = Math.max(max, elevation)
        }
      }
      if (max - min < 100) continue
      const mean = sum / count
      let variance = 0
      for (let i = start; i < start + count; i++) {
        const centered = elevationM[neighbors[i]] - mean
        coefficients[i] = centered
        variance += centered * centered
      }
      if (variance <= 0) continue
      fitted[cell] = 1
      for (let i = start; i < start + count; i++) coefficients[i] /= variance
    }
  }
  return { neighbors, coefficients, fitted }
}

/** Positive temperature drop per metre. The fallback is the standard 6.5 K/km. */
export function epsLapseRate(temperatureK: Float32Array, { neighbors, coefficients, fitted }: ReturnType<typeof prepareEpsLapse>,
  cell: number) {
  if (!fitted[cell]) return 0.0065
  let rate = 0
  for (let i = cell * 9; i < cell * 9 + 9 && neighbors[i] >= 0; i++) rate -= coefficients[i] * temperatureK[neighbors[i]]
  return Math.min(0.0098, Math.max(0, rate))
}

/** Calculate all lapse rates for the texture or annual climate raster. */
export function epsLapseRates(temperatureK: Float32Array, regression: ReturnType<typeof prepareEpsLapse>) {
  return Float32Array.from(temperatureK, (_, cell) => epsLapseRate(temperatureK, regression, cell))
}

/** Resample the terrain once and cache the difference from the actual model boundary height. */
export function prepareEpsFineTerrain(grid: EpsLiveGrid, model: EpsDisplayTerrain, raster: ClimateRasterTerrain) {
  const rows = epsGaussianRows(grid, epsSmoothHeight)
  const columns = epsGaussianColumns(grid, epsSmoothWidth)
  const deltaM = new Float32Array(epsSmoothWidth * epsSmoothHeight)
  const land = new Uint8Array(deltaM.length)
  for (let y = 0; y < epsSmoothHeight; y++) {
    const sourceY = Math.floor((1 - (y + 0.5) / epsSmoothHeight) * raster.height)
    for (let x = 0; x < epsSmoothWidth; x++) {
      const sourceX = Math.floor((x + 0.5) * raster.width / epsSmoothWidth)
      const z = raster.minM + raster.elevation[sourceY * raster.width + sourceX] * (raster.maxM - raster.minM) - raster.seaLevelM
      if (z < 0) continue
      const pixel = y * epsSmoothWidth + x
      land[pixel] = 1
      deltaM[pixel] = z - epsGridValue(model.elevationM, grid.longitudeCount, grid.latitudeCentersDeg.length, columns[x], rows[y])
    }
  }
  return { rows, columns, deltaM, land }
}
