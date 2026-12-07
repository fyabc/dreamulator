import { seasonalForcingMode, seasonalTemperatureAt, type SeasonalTemperature } from './seasonalEnergyBalance.ts'
import type { SphericalAdvection } from './sphericalHeat.ts'
import { climateKmPerDegree, earthOrogenPlanet, type OrogenPlanet } from './orogenPlanet.ts'

/** Apply a separable Gaussian with wrapped longitude and a renormalized polar boundary. */
export function smoothTemperatureField(
  field: Float64Array, rows: number, columns: number, sigmaKm: number, radiusM = earthOrogenPlanet.radiusM,
) {
  const sigmaDegrees = sigmaKm / climateKmPerDegree(radiusM)
  const zonal = new Float64Array(field.length)
  for (let row = 0; row < rows; row++) {
    const latitudeCosine = Math.sin(Math.PI * (row + 0.5) / rows)
    const sigma = Math.min(180, sigmaDegrees / Math.max(0.02, latitudeCosine)) / (360 / columns)
    const radius = Math.min(Math.floor(columns / 2), Math.ceil(2.5 * sigma))
    const weights = Float64Array.from({ length: radius + 1 }, (_, offset) => Math.exp(-0.5 * (offset / sigma) ** 2))
    const norm = 2 * weights.reduce((sum, value) => sum + value, 0) - 1
    const offset = row * columns
    for (let column = 0; column < columns; column++) {
      let sum = field[offset + column]
      for (let delta = 1; delta <= radius; delta++) {
        const left = (column - delta + columns) % columns
        const right = (column + delta) % columns
        sum += weights[delta] * (field[offset + left] + field[offset + right])
      }
      zonal[offset + column] = sum / norm
    }
  }
  const result = new Float64Array(field.length)
  const sigma = sigmaDegrees / (180 / rows)
  const radius = Math.ceil(2.5 * sigma)
  const weights = Float64Array.from({ length: radius + 1 }, (_, offset) => Math.exp(-0.5 * (offset / sigma) ** 2))
  for (let row = 0; row < rows; row++) {
    const first = Math.max(row - radius, 0)
    const last = Math.min(row + radius, rows - 1)
    let norm = 0
    for (let other = first; other <= last; other++) {
      const weight = weights[Math.abs(row - other)]
      norm += weight
      for (let column = 0; column < columns; column++) {
        result[row * columns + column] += weight * zonal[other * columns + column]
      }
    }
    for (let column = 0; column < columns; column++) result[row * columns + column] /= norm
  }
  return result
}

/** Retain the ocean's carried anomaly relative to the local latitude bands, then sample the upwind coast. */
export function applyCoastalTemperature(
  meanC: Float64Array, land: Float64Array, seaIce: Float64Array, columns: number,
  wind: SphericalAdvection | undefined, oceanCarriedC: Float64Array | undefined, radiusM: number,
) {
  const rows = land.length / columns
  const inland = new Float64Array(land.length).fill(1)
  const anomaly = new Float64Array(land.length)
  if (oceanCarriedC) {
    const rowHeat = new Float64Array(rows)
    const rowWater = new Float64Array(rows)
    for (let point = 0; point < land.length; point++) {
      const water = (1 - land[point]) * (1 - seaIce[point])
      if (water <= 0) continue
      const row = Math.floor(point / columns)
      anomaly[point] = 0.6 * oceanCarriedC[point]
      rowHeat[row] += water * anomaly[point]
      rowWater[row] += water
    }
    const span = Math.round(6 / (180 / rows))
    for (let row = 0; row < rows; row++) {
      let heat = 0
      let water = 0
      for (let nearby = Math.max(0, row - span); nearby <= Math.min(rows - 1, row + span); nearby++) {
        heat += rowHeat[nearby]
        water += rowWater[nearby]
      }
      const mean = water > 0 ? heat / water : 0
      for (let point = row * columns; point < (row + 1) * columns; point++) {
        if (anomaly[point] !== 0) anomaly[point] -= mean
      }
    }
  }
  const weights = Float64Array.from({ length: 4 }, (_, index) =>
    Math.exp(-(index + 1) * (180 / rows) * climateKmPerDegree(radiusM) / 700))
  for (let point = 0; point < land.length; point++) {
    let oceanExposure = 0
    let coastC = 0
    if (wind && land[point] > 0) {
      const speed = Math.hypot(wind.eastMs[point], wind.northMs[point])
      if (speed > 0.3) {
        let row = Math.floor(point / columns) + 0.5
        let column = point % columns + 0.5
        let total = 0
        for (const weight of weights) {
          const cosine = Math.max(0.1, Math.sin(Math.PI * row / rows))
          row += wind.northMs[point] / speed
          column -= wind.eastMs[point] / (speed * cosine)
          if (row < 0 || row >= rows) break
          const upstream = Math.floor(row) * columns + ((Math.floor(column) % columns + columns) % columns)
          const seaWeight = weight * (1 - land[upstream])
          total += weight
          oceanExposure += seaWeight
          coastC += seaWeight * anomaly[upstream]
        }
        if (total > 0) {
          const strength = Math.min(1, speed) / total
          inland[point] -= strength * oceanExposure
          coastC *= 0.6 * strength
        }
      }
    }
    meanC[point] += (1 - land[point]) * (1 - seaIce[point]) * anomaly[point] + land[point] * coastC
  }
  return inland
}

/** Add the local seasonal response left unresolved by the large-scale transport solution. */
export function applyLocalSeasonalTemperature(
  cycle: SeasonalTemperature, forcing: Float64Array, capacity: Float64Array, slope: Float64Array | undefined,
  defaultSlope: number, inland: Float64Array, land: Float64Array, ice: Float64Array, columns: number,
  periodS: number, radiusM: number,
) {
  const rows = land.length / columns
  for (const [mode, output] of [[1, cycle.annual], [2, cycle.semiannual]] as const) {
    const { real, imag } = seasonalForcingMode(forcing, mode)
    for (let point = 0; point < land.length; point++) {
      const damping = (slope?.[point] ?? defaultSlope) + 11
      const storage = capacity[point] * mode * 2 * Math.PI / periodS
      const norm = damping ** 2 + storage ** 2
      const localRe = (real[point] * damping + imag[point] * storage) / norm
      imag[point] = (imag[point] * damping - real[point] * storage) / norm
      real[point] = localRe
    }
    const averageRe = smoothTemperatureField(real, rows, columns, 1925, radiusM)
    const averageIm = smoothTemperatureField(imag, rows, columns, 1925, radiusM)
    for (let point = 0; point < land.length; point++) {
      const weight = land[point] * inland[point] * (1 - ice[point])
      output.cosineC[point] += weight * (real[point] - averageRe[point])
      output.sineC[point] -= weight * (imag[point] - averageIm[point])
    }
  }
}

/** Diagnose monthly persistent sea ice used to mask evaporation along the coupled rainfall path. */
export function monthlyOceanIce(
  cycle: SeasonalTemperature, monthlySeaLevelC: Float64Array, land: Float64Array, columns: number,
  frozenFraction: (temperatureC: number) => number, planet: OrogenPlanet,
) {
  const rows = land.length / columns
  const size = land.length
  const seaWeight = smoothTemperatureField(land.map(fraction => 1 - fraction), rows, columns, 700, planet.radiusM)
  // The Orogen reference uses a 365-day ice clock beside its thermal orbital period.
  const iceYearDays = planet.orbitalPeriodS === earthOrogenPlanet.orbitalPeriodS ? 365 : planet.orbitalPeriodS / 86400
  const temperatures = Array.from({ length: 12 }, (_, month) => {
    const field = seasonalTemperatureAt(cycle, (month + 0.5) / 12)
    const sum = smoothTemperatureField(field.map((temperature, point) => temperature * (1 - land[point])),
      rows, columns, 700, planet.radiusM)
    return sum.map((temperature, point) => seaWeight[point] > 1e-3 ? temperature / seaWeight[point] : 0)
  })
  const ice = new Float64Array(12 * size)
  for (let point = 0; point < size; point++) {
    if (land[point] >= 0.5) continue
    let thicknessM = 0
    for (let step = 0; step < 36; step++) {
      const month = step % 12
      const temperature = temperatures[month][point]
      const growth = temperature < 0
        ? -0.002 * temperature * Math.min(1, 0.2 / Math.max(thicknessM, 1e-3))
        : -0.003 * temperature
      thicknessM = Math.min(3, Math.max(0, thicknessM + growth * iceYearDays / 12))
      if (step >= 24) {
        const fraction = Math.min(1, 2 * thicknessM)
        ice[month * size + point] = fraction ** 2 * (3 - 2 * fraction)
      }
    }
    const winter = temperatures[0][point] <= temperatures[6][point] ? 0 : 6
    const winterLimit = Math.max(ice[winter * size + point], frozenFraction(temperatures[winter][point]))
    for (let month = 0; month < 12; month++) {
      const index = month * size + point
      ice[index] = Math.max(Math.min(ice[index], winterLimit), frozenFraction(monthlySeaLevelC[index]))
    }
  }
  return ice
}
