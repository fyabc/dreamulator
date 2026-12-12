import { secondsPerClimateDay } from '../climate-core/climateInput'
import { fastGridForcing } from '../climate-core/orogenGridExchange'
import { earthOrogenPlanet } from '../climate-core/orogenPlanet'
import { solveOrogenTemperature } from '../climate-core/orogenTemperature'
import type { EpsMapEnvironment } from './mapSurface'
import type { createT21SpectralTables } from './spectralTransform'

type GaussianGrid = ReturnType<typeof createT21SpectralTables>['grid']

const columns = 32
const rows = columns / 2
const areaEdges = Float64Array.from({ length: rows + 1 }, (_, row) => Math.cos(row * Math.PI / rows))

/** Aggregate the existing Gaussian boundary by cell area onto a small regular grid. */
function quickTemperatureSurface(grid: GaussianGrid, mask: Uint8Array, elevationM: Float64Array) {
  const landFraction = new Float64Array(columns * rows)
  const meanLandHeightKm = new Float64Array(landFraction.length)
  const sourceColumns = grid.longitudesRad.length
  const stride = sourceColumns / columns
  let north = 1
  for (const [sourceRow, weight] of grid.latitudeWeights.entries()) {
    const south = north - weight
    for (let y = 0; y < rows; y++) {
      const overlap = Math.min(north, areaEdges[y]) - Math.max(south, areaEdges[y + 1])
      if (overlap <= 0) continue
      const area = overlap / (areaEdges[y] - areaEdges[y + 1]) / stride
      for (let x = 0; x < sourceColumns; x++) {
        const source = sourceRow * sourceColumns + x
        if (!mask[source]) continue
        const target = y * columns + Math.floor(x / stride)
        landFraction[target] += area
        meanLandHeightKm[target] += area * elevationM[source] / 1000
      }
    }
    north = south
  }
  for (let i = 0; i < landFraction.length; i++) {
    if (landFraction[i] > 0) meanLandHeightKm[i] /= landFraction[i]
    // Gaussian weights sum to two to within floating-point tolerance.
    landFraction[i] = Math.min(1, landFraction[i])
  }
  return { landFraction, meanLandHeightKm }
}

/** Seed EPS with an annual area mean from the first fast-climate temperature solve. */
export function estimateEpsInitialTemperatureK({ radiusM, gravityMPerS2, stellarTemperatureK, forcing }: EpsMapEnvironment,
  grid: GaussianGrid, mask: Uint8Array, elevationM: Float64Array) {
  const input = fastGridForcing({ columns, climateInput: {
    version: 1, radiusM, gravityMPerS2, rotationPeriodS: forcing.rotationPeriodDays * secondsPerClimateDay,
    orbitalPeriodS: forcing.orbitalPeriodDays * secondsPerClimateDay, stellarFluxWPerM2: forcing.stellarFluxWPerM2,
    stellarTemperatureK: stellarTemperatureK ?? earthOrogenPlanet.stellarTemperatureK,
    obliquityDeg: forcing.obliquityDeg, eccentricity: forcing.eccentricity, seaLevelPressurePa: forcing.seaLevelPressurePa,
    co2MoleFraction: forcing.co2AssumedZero ? null : forcing.co2MoleFraction,
    periapsisSolarLongitudeDeg: forcing.periapsisSolarLongitudeDeg, epochMeanAnomalyDeg: forcing.epochMeanAnomalyDeg,
    legacySubPlanetWarmingK: 0,
  } })
  const { landFraction, meanLandHeightKm } = quickTemperatureSurface(grid, mask, elevationM)
  const { monthlyNearSurfaceC } = solveOrogenTemperature({ ...input, landFraction, meanLandHeightKm, localLandSeasons: false })
  let meanC = 0
  for (let point = 0; point < monthlyNearSurfaceC.length; point++) {
    const row = Math.floor((point % landFraction.length) / columns)
    meanC += monthlyNearSurfaceC[point] * (areaEdges[row] - areaEdges[row + 1])
  }
  const temperatureK = 273.15 + meanC / (2 * columns * (monthlyNearSurfaceC.length / landFraction.length))
  if (!Number.isFinite(temperatureK) || temperatureK <= 0) throw new RangeError('Invalid quick climate initial temperature')
  return temperatureK
}
