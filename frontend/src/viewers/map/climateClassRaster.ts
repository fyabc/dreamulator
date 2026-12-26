import { aboveSea, coastalSource, inlandLake } from './rasterDomain'
import { climateRasterSurface, climateSourceDimensions, isOceanCell, type ClimateRasterTerrain } from './climateDownscale'
import type { VoronoiCell } from './types'

export const CLIMATE_CLASS_MONTHS = 12
const MONTHS = CLIMATE_CLASS_MONTHS

export interface ClimateClassRasterInput {
  cells: Pick<VoronoiCell, 'id' | 'elevation' | 'water_class' | 'is_lake'>[]
  cellIds: Uint32Array
  meshWidth: number
  meshHeight: number
  width: number
  height: number
  seaLevelM: number
  native: ClimateRasterTerrain | null
  tMonthly: Float32Array
  pMonthly: Float32Array
}

interface ClimateClassColors {
  landLapseCPerM: (annualRainMm: number) => number
  classify: (temperature: Float64Array, rain: Float64Array, land: boolean) => number | undefined
  fallback: (index: number, land: boolean) => number | undefined
}

/** Interpolate monthly fields within the same surface regime, then classify the fine samples. */
export function climateClassRasterPixels({
  cells, cellIds, meshWidth, meshHeight, width, height, seaLevelM, native, tMonthly, pMonthly,
}: ClimateClassRasterInput, { landLapseCPerM, classify, fallback }: ClimateClassColors) {
  const byId = new Map(cells.map((cell, index) => [cell.id, index]))
  const isLand = cells.map(cell => inlandLake(cell) || !isOceanCell(cell, seaLevelM))
  const hasTemperature = cells.map((_, index) => {
    const start = index * MONTHS
    for (let month = 0; month < MONTHS; month++) {
      if (!Number.isFinite(tMonthly[start + month])) return false
    }
    return true
  })
  const lapse = cells.map((_, index) => {
    if (!isLand[index] || !hasTemperature[index]) return NaN
    let rain = 0
    for (let month = index * MONTHS; month < (index + 1) * MONTHS; month++) {
      if (!Number.isFinite(pMonthly[month])) return NaN
      rain += Math.max(0, pMonthly[month])
    }
    return landLapseCPerM(rain)
  })
  if (!lapse.some(Number.isFinite) && !hasTemperature.some((valid, index) => valid && !isLand[index])) return null

  const sourceCell = (x: number, y: number) => byId.get(cellIds[y * meshWidth + x]) ?? -1
  const nearestLand = coastalSource(meshWidth, meshHeight, cells.length, sourceCell,
    i => isLand[i] && Number.isFinite(lapse[i]))
  const nearestSea = coastalSource(meshWidth, meshHeight, cells.length, sourceCell,
    i => !isLand[i] && hasTemperature[i])
  const { gridWidth, gridHeight } = climateSourceDimensions(cells.length, meshWidth, meshHeight)
  const grid = new Int32Array(gridWidth * gridHeight)
  for (let row = 0; row < gridHeight; row++) {
    for (let column = 0; column < gridWidth; column++) {
      const index = sourceCell(Math.round((column + 0.5) * (meshWidth - 1) / gridWidth),
        Math.round((row + 0.5) * (meshHeight - 1) / gridHeight))
      grid[row * gridWidth + column] = index
    }
  }

  const pixels = new Uint8Array(width * height * 4)
  const surface = native ? climateRasterSurface(native, width, height) : null
  const modelHeight = cells.map(cell => Math.max(0, cell.elevation - seaLevelM))
  const signedElev = cells.map(cell => cell.elevation - seaLevelM)
  const temperature = new Float64Array(MONTHS), rain = new Float64Array(MONTHS)
  const neighbors = new Int32Array(4), weights = new Float64Array(4)
  const columns = Array.from({ length: width }, (_, column) => {
    const position = (column + 0.5) * gridWidth / width - 0.5
    const west = Math.floor(position)
    return { west: (west + gridWidth) % gridWidth, east: (west + 1) % gridWidth, fraction: position - west,
      meshX: Math.floor((column + 0.5) * meshWidth / width) }
  })
  for (let row = 0; row < height; row++) {
    const position = Math.max(0, Math.min(gridHeight - 1, (row + 0.5) * gridHeight / height - 0.5))
    const north = Math.floor(position), south = Math.min(north + 1, gridHeight - 1), fraction = position - north
    const meshY = Math.floor((row + 0.5) * meshHeight / height)
    for (let column = 0; column < width; column++) {
      const { west, east, fraction: eastWeight, meshX } = columns[column]
      const index = sourceCell(meshX, meshY)
      if (!surface && index < 0) continue
      const fineHeight = surface?.(column, row)
      if (fineHeight != null && !Number.isFinite(fineHeight)) continue
      neighbors[0] = grid[north * gridWidth + west]
      neighbors[1] = grid[north * gridWidth + east]
      neighbors[2] = grid[south * gridWidth + west]
      neighbors[3] = grid[south * gridWidth + east]
      weights[0] = (1 - eastWeight) * (1 - fraction)
      weights[1] = eastWeight * (1 - fraction)
      weights[2] = (1 - eastWeight) * fraction
      weights[3] = eastWeight * fraction
      let land: boolean
      if (fineHeight != null) {
        land = aboveSea(fineHeight) || (index >= 0 && inlandLake(cells[index]))
      } else {
        // Bilinearly interpolate signed elevation so the smoothed
        // coastline is smooth instead of jagged 200K cell blocks.
        let elevSum = 0, elevWeight = 0
        for (let corner = 0; corner < 4; corner++) {
          const neighbor = neighbors[corner], weight = weights[corner]
          if (neighbor >= 0 && weight > 0) {
            elevSum += weight * signedElev[neighbor]
            elevWeight += weight
          }
        }
        land = elevWeight > 0 ? elevSum / elevWeight >= 0 : isLand[index]
      }
      let weightSum = 0, heightSum = 0, lapseSum = 0
      temperature.fill(0)
      rain.fill(0)
      for (let corner = 0; corner < neighbors.length; corner++) {
        const neighbor = neighbors[corner], weight = weights[corner]
        if (neighbor < 0 || weight === 0 || isLand[neighbor] !== land ||
          (land ? !Number.isFinite(lapse[neighbor]) : !hasTemperature[neighbor])) continue
        weightSum += weight
        if (land) {
          heightSum += weight * modelHeight[neighbor]
          lapseSum += weight * lapse[neighbor]
        }
        const start = neighbor * MONTHS
        for (let month = 0; month < MONTHS; month++) {
          temperature[month] += weight * tMonthly[start + month]
          if (land) rain[month] += weight * Math.max(0, pMonthly[start + month])
        }
      }
      if (!weightSum && surface && index >= 0 && isLand[index] !== land) {
        const i = (land ? nearestLand : nearestSea)(meshX, meshY)
        if (i >= 0) {
          weightSum = 1
          heightSum = modelHeight[i]
          lapseSum = lapse[i]
          for (let month = 0; month < MONTHS; month++) {
            temperature[month] = tMonthly[i * MONTHS + month]
            if (land) rain[month] = Math.max(0, pMonthly[i * MONTHS + month])
          }
        }
      }
      let color: number | undefined
      if (weightSum > 0) {
        const correction = land && fineHeight != null ? lapseSum / weightSum * (fineHeight - heightSum / weightSum) : 0
        for (let month = 0; month < MONTHS; month++) {
          temperature[month] = temperature[month] / weightSum + correction
          if (land) rain[month] /= weightSum
        }
        color = classify(temperature, rain, land)
      } else {
        color = fallback(isLand[index] === land ? index : -1, land)
      }
      if (color == null) continue
      const offset = ((height - 1 - row) * width + column) * 4
      pixels[offset] = color >> 16
      pixels[offset + 1] = color >> 8
      pixels[offset + 2] = color
      pixels[offset + 3] = 255
    }
  }
  return pixels
}
