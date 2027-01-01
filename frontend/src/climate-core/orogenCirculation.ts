// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { averageClimateGrid, latitudeCentersDeg, refineClimateGrid } from './climateGrid.ts'
import { smoothTemperatureField } from './orogenLocalTemperature.ts'
import type { TemperatureBelts } from './orogenMoisture.ts'
import { resolveOrogenPlanet, type OrogenPlanet } from './orogenPlanet.ts'

export interface OrogenCirculationInput {
  columns: number
  landFraction: Float64Array
  meanLandHeightKm: Float64Array
  monthlyNearSurfaceC: Float64Array
  monthlyInversionC?: Float64Array
  iceDomeHeightKm?: Float64Array
  lapseRateCPerKm?: number
  planet?: Partial<OrogenPlanet>
}

interface CirculationBelts extends TemperatureBelts {
  northLowDeg: number
  southLowDeg: number
  northMidlatitudeDropHpa: number
  southMidlatitudeDropHpa: number
}

interface ThermalProfile {
  freeAirC: Float64Array
  surfaceC: Float64Array
  rowMeanC: Float64Array
  globalC: number
  itczDeg: number
  northContrastC: number
  southContrastC: number
}

const deg = Math.PI / 180
const months = 12
const airDensityKgM3 = 1.2
const marineSurfaceShare = 0.75
const landSurfaceShare = 0.55

/** Evaluate the bounded cubic envelope used for land pressure responses. */
function ramp(value: number): number {
  const x = Math.max(0, Math.min(1, value))
  return x * x * (3 - 2 * x)
}

/** Evaluate a row-centred profile at any latitude. */
function rowValue(values: Float64Array, latitude: number, spacing: number): number {
  const index = Math.max(0, Math.min(values.length - 1, (90 - latitude) / spacing - 0.5))
  const lower = Math.floor(index)
  const fraction = index - lower
  return values[lower] + fraction * (values[Math.min(values.length - 1, lower + 1)] - values[lower])
}

/** Smooth a latitude profile with a five-degree Gaussian, clipped at the poles. */
function smoothLatitude(values: Float64Array, stepDeg: number): Float64Array {
  const radius = Math.ceil(12.5 / stepDeg)
  const weights = Float64Array.from({ length: radius + 1 }, (_, i) => Math.exp(-0.5 * (i * stepDeg / 5) ** 2))
  return values.map((_, row) => {
    let weighted = 0
    let total = 0
    for (let j = Math.max(0, row - radius); j <= Math.min(values.length - 1, row + radius); j++) {
      const weight = weights[Math.abs(j - row)]
      weighted += weight * values[j]
      total += weight
    }
    return weighted / total
  })
}

/** Diagnose the ocean-weighted tropical maximum and the two polar contrasts. */
function thermalProfile(
  surfaceC: Float64Array, freeAirC: Float64Array, land: Float64Array,
  latitudes: Float64Array, area: Float64Array, columns: number,
): ThermalProfile {
  const rowMeanC = new Float64Array(latitudes.length)
  const seaMean = new Float64Array(latitudes.length)
  let global = 0
  let globalWeight = 0
  for (let row = 0; row < latitudes.length; row++) {
    let total = 0
    let sea = 0
    let water = 0
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      const weight = 1.02 - land[point]
      total += freeAirC[point]
      sea += freeAirC[point] * weight
      water += weight
    }
    rowMeanC[row] = total / columns
    seaMean[row] = sea / water
    global += area[row] * rowMeanC[row]
    globalWeight += area[row]
  }
  const step = 180 / latitudes.length
  const smooth = smoothLatitude(seaMean, step)
  let peak = -1
  for (let row = 0; row < latitudes.length; row++) {
    if (Math.abs(latitudes[row]) <= 30 && (peak < 0 || smooth[row] > smooth[peak])) peak = row
  }
  let itczDeg = latitudes[peak]
  if (peak > 0 && peak + 1 < latitudes.length) {
    const curvature = smooth[peak - 1] + smooth[peak + 1] - 2 * smooth[peak]
    if (curvature < 0) itczDeg += step * (smooth[peak + 1] - smooth[peak - 1]) / (2 * curvature)
  }
  const tropicalC = rowValue(rowMeanC, itczDeg, step)
  let north = 0
  let south = 0
  for (let latitude = 60; latitude <= 80; latitude += 2) {
    north += rowValue(rowMeanC, latitude, step) / 11
    south += rowValue(rowMeanC, -latitude, step) / 11
  }
  return { freeAirC, surfaceC, rowMeanC, globalC: global / globalWeight,
    itczDeg, northContrastC: tropicalC - north, southContrastC: tropicalC - south }
}

/** Find the Hadley and Ferrel pressure-band limits from the diagnosed monthly temperatures. */
function pressureBelts(
  profile: ThermalProfile, annualNorth: number, annualSouth: number, seaShare: Float64Array,
  latitudes: Float64Array, area: Float64Array, planet: OrogenPlanet,
): CirculationBelts {
  const { itczDeg, globalC, northContrastC, southContrastC, rowMeanC } = profile
  const heightScale = Math.sqrt(5 * planet.gravityMs2 * 15_000 / 3)
    / (planet.rotationRadPerS * planet.radiusM * deg)
  const width = (contrast: number) => 1.5 * heightScale * Math.sqrt(Math.max(0.02, contrast / (globalC + 273.15)))
  const northHighDeg = Math.min(60, itczDeg + width((northContrastC + annualNorth) / 2))
  const southHighDeg = Math.max(-60, itczDeg - width((southContrastC + annualSouth) / 2))
  const northLowDeg = Math.min(82, northHighDeg + 35)
  const southLowDeg = Math.max(-82, southHighDeg - 35)
  const step = 180 / latitudes.length
  const drop = (high: number, low: number) => {
    let sea = 0
    let total = 0
    for (let row = 0; row < latitudes.length; row++) {
      if (latitudes[row] < Math.min(high, low) || latitudes[row] > Math.max(high, low)) continue
      sea += area[row] * seaShare[row]
      total += area[row]
    }
    const share = total > 0 ? sea / total : 0.5
    const contrast = rowValue(rowMeanC, high, step) - rowValue(rowMeanC, low, step)
    return 35 * share ** 1.36 * Math.sqrt(Math.max(0, contrast) / 25)
  }
  return { itczDeg, northHighDeg, southHighDeg, northLowDeg, southLowDeg,
    northMidlatitudeDropHpa: drop(northHighDeg, northLowDeg),
    southMidlatitudeDropHpa: drop(southHighDeg, southLowDeg) }
}

/** Resolve each longitude's warmest tropical row after smoothing along and across it. */
function diagnoseTrough(field: Float64Array, latitude: Float64Array, columns: number): Float64Array {
  const step = 180 / latitude.length
  const radius = Math.ceil(20 / step)
  const weights = Float64Array.from({ length: radius * 2 + 1 }, (_, index) =>
    Math.exp(-0.5 * ((index - radius) * step / 10) ** 2))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const trough = new Float64Array(columns)
  for (let column = 0; column < columns; column++) {
    const smoothed = Float64Array.from(latitude, (_, row) => {
      let value = 0
      for (let tap = 0; tap < weights.length; tap++) {
        value += weights[tap] * field[row * columns + ((column + tap - radius + columns) % columns)]
      }
      return value / total
    })
    const profile = smoothLatitude(smoothed, step)
    let best = -1
    for (let row = 0; row < latitude.length; row++) {
      if (Math.abs(latitude[row]) <= 35 && (best < 0 || profile[row] > profile[best])) best = row
    }
    trough[column] = latitude[best]
  }
  return trough.map((_, column) => {
    let mean = 0
    for (let offset = -3; offset <= 3; offset++) mean += trough[(column + offset + columns) % columns]
    return mean / 7
  })
}

/** Blend pressure knots with zero slope at the centres of the circulation belts. */
function beltPressure(lat: number, knots: readonly (readonly [number, number])[]): number {
  for (let index = 1; index < knots.length; index++) {
    const [north, target] = knots[index]
    if (lat > north) continue
    const [south, source] = knots[index - 1]
    const fraction = Math.max(0, Math.min(1, (lat - south) / (north - south)))
    return source + (target - source) * Math.sin(Math.PI * fraction / 2) ** 2
  }
  return knots[knots.length - 1][1]
}

/** Combine zonal pressure, regional thermal anomalies and oceanic ridges at the reference mean pressure. */
function surfacePressure(
  profile: ThermalProfile, bands: CirculationBelts, land: Float64Array, seaDeparture: Float64Array,
  latitudes: Float64Array, area: Float64Array, columns: number, planet: OrogenPlanet,
): Float64Array {
  const anomaly = profile.freeAirC.map((temperature, point) => {
    const row = Math.floor(point / columns)
    const departure = temperature - profile.rowMeanC[row]
    const dry = 1 - Math.exp(-(((latitudes[row] - bands.itczDeg) / 10) ** 2))
    const surface = profile.surfaceC[point]
    const hot = dry * ramp((surface - 15) / 20)
    const weight = departure > 0
      ? 1 + land[point] * (hot - (1 - 0.963) * (1 - hot))
      : 1 + 0.685 * land[point] * ramp(-surface / 25)
    return departure * weight
  })
  const smooth = smoothTemperatureField(anomaly, latitudes.length, columns, 812, planet.radiusM)
  const trough = diagnoseTrough(profile.freeAirC, latitudes, columns)
  const pressure = new Float64Array(land.length)
  const step = 180 / latitudes.length
  const highEnvelope = (latitude: number, high: number) => {
    const normalized = (latitude - high) / 15
    return Math.abs(normalized) < 1 ? Math.cos(normalized * Math.PI / 2) ** 2 : 0
  }
  const ridges = latitudes.map(latitude =>
    highEnvelope(latitude, bands.northHighDeg) + highEnvelope(latitude, bands.southHighDeg))
  let sum = 0
  let totalArea = 0
  for (let column = 0; column < columns; column++) {
    const northHigh = Math.min(60, Math.max(bands.northHighDeg, trough[column] + 6))
    const southHigh = Math.max(-60, Math.min(bands.southHighDeg, trough[column] - 6))
    const nearest = Math.max(0, Math.min(latitudes.length - 1, Math.round((90 - trough[column]) / step - 0.5)))
    const thermalLow = Math.max(0, smooth[nearest * columns + column])
      * ramp(Math.abs(trough[column] - bands.itczDeg) / 10)
    const knots = [
      [-90, 4.75 - bands.southMidlatitudeDropHpa],
      [Math.min(bands.southLowDeg, southHigh - 10), -bands.southMidlatitudeDropHpa],
      [southHigh, 0], [trough[column], -10.13 - thermalLow], [northHigh, 0],
      [Math.max(bands.northLowDeg, northHigh + 10), -bands.northMidlatitudeDropHpa],
      [90, 4.75 - bands.northMidlatitudeDropHpa],
    ] as const
    for (let row = 0; row < latitudes.length; row++) {
      const point = row * columns + column
      pressure[point] = beltPressure(latitudes[row], knots) - smooth[point] + 2 * seaDeparture[point] * ridges[row]
      sum += pressure[point] * area[row]
      totalArea += area[row]
    }
  }
  const correction = planet.meanSeaLevelPressureHpa - sum / totalArea
  return pressure.map(value => value + correction)
}

/** Solve the frictional horizontal momentum balance and its spherical convergence. */
function windFromPressure(
  pressure: Float64Array, land: Float64Array, latitudes: Float64Array, columns: number, planet: OrogenPlanet,
) {
  const rows = latitudes.length
  const east = new Float64Array(pressure.length)
  const north = new Float64Array(pressure.length)
  const convergence = new Float64Array(pressure.length)
  const cos = latitudes.map(latitude => Math.cos(latitude * deg))
  const twoStepsM = 2 * planet.radiusM * Math.PI / rows
  const referenceCoriolis = 2 * planet.rotationRadPerS * Math.sin(Math.PI / 4)
  const seaTurn = Math.tan(12.5 * deg)
  const landTurn = Math.tan(30 * deg)
  for (let row = 0; row < rows; row++) {
    const f = 2 * planet.rotationRadPerS * Math.sin(latitudes[row] * deg)
    const top = Math.max(0, row - 1) * columns
    const bottom = Math.min(rows - 1, row + 1) * columns
    const scaleY = (row === 0 || row === rows - 1 ? 200 : 100) / twoStepsM
    const scaleX = 100 / (twoStepsM * Math.max(0.05, cos[row]))
    for (let column = 0; column < columns; column++) {
      const base = row * columns
      const point = base + column
      const dx = (pressure[base + (column + 1) % columns]
        - pressure[base + (column + columns - 1) % columns]) * scaleX
      const dy = (pressure[top + column] - pressure[bottom + column]) * scaleY
      const drag = referenceCoriolis * (seaTurn + land[point] * (landTurn - seaTurn))
      const share = marineSurfaceShare + land[point] * (landSurfaceShare - marineSurfaceShare)
      const scale = -share / (airDensityKgM3 * (drag ** 2 + f ** 2))
      east[point] = scale * (drag * dx + f * dy)
      north[point] = scale * (drag * dy - f * dx)
    }
  }
  for (let row = 0; row < rows; row++) {
    const scale = -1 / (twoStepsM * Math.max(0.05, cos[row]))
    for (let column = 0; column < columns; column++) {
      const base = row * columns
      const point = base + column
      const dx = east[base + (column + 1) % columns] - east[base + (column + columns - 1) % columns]
      const top = row > 0 ? north[point - columns] * cos[row - 1] : 0
      const bottom = row < rows - 1 ? north[point + columns] * cos[row + 1] : 0
      convergence[point] = scale * (dx + top - bottom)
    }
  }
  return { east, north, convergence }
}

/** Select the strongest smoothed tropical convergence at each longitude. */
function convergenceAxis(convergence: Float64Array, latitude: Float64Array, columns: number): Float64Array {
  return Float64Array.from({ length: columns }, (_, column) => {
    let maximum = -Infinity
    let best = 0
    for (let row = 0; row < latitude.length; row++) {
      if (Math.abs(latitude[row]) > 30) continue
      let sum = 0
      let count = 0
      for (let dx = -5; dx <= 5; dx++) {
        for (let y = Math.max(0, row - 1); y <= Math.min(latitude.length - 1, row + 1); y++) {
          sum += convergence[y * columns + ((column + dx + columns) % columns)]
          count++
        }
      }
      if (sum / count > maximum) {
        maximum = sum / count
        best = latitude[row]
      }
    }
    return best
  })
}

/** Diagnose monthly sea-level pressure and winds from temperature on Orogen's circulation grid. */
export function solveOrogenCirculation(input: OrogenCirculationInput) {
  const { columns: fineColumns, landFraction, monthlyNearSurfaceC, meanLandHeightKm,
    monthlyInversionC, iceDomeHeightKm, lapseRateCPerKm = 6.5 } = input
  const points = landFraction.length
  const fineRows = points / fineColumns
  const ratio = Math.max(1, Math.round(fineRows / 60))
  if (!Number.isInteger(fineRows) || fineColumns !== 2 * fineRows || fineRows < 3 || fineRows % ratio !== 0
      || meanLandHeightKm.length !== points || monthlyNearSurfaceC.length !== points * months
      || (monthlyInversionC && monthlyInversionC.length !== points * months)
      || (iceDomeHeightKm && iceDomeHeightKm.length !== points)
      || !Number.isFinite(lapseRateCPerKm) || lapseRateCPerKm < 0
      || landFraction.some(value => !(value >= 0 && value <= 1))
      || monthlyNearSurfaceC.some(value => !Number.isFinite(value))) {
    throw new RangeError('Invalid circulation grid or temperature')
  }
  const rows = fineRows / ratio
  const columns = fineColumns / ratio
  const planet = resolveOrogenPlanet(input.planet)
  const latitude = latitudeCentersDeg(rows)
  const area = latitude.map(value => Math.cos(value * deg))
  const land = averageClimateGrid(landFraction, fineColumns, ratio)
  const sea = land.map(value => 1 - value)
  const seaMean = Float64Array.from(latitude, (_, row) => {
    let sum = 0
    for (let column = 0; column < columns; column++) sum += sea[row * columns + column]
    return sum / columns
  })
  const seaAround = smoothTemperatureField(sea, rows, columns, 812, planet.radiusM)
  const seaDeparture = new Float64Array(land.length)
  for (let row = 0; row < rows; row++) {
    let mean = 0
    for (let i = 0; i < columns; i++) mean += seaAround[row * columns + i] / columns
    for (let i = row * columns; i < (row + 1) * columns; i++) seaDeparture[i] = seaAround[i] - mean
  }
  const heightCorrection = meanLandHeightKm.map((height, point) => lapseRateCPerKm
    * Math.max(0, Number.isFinite(height) ? height : 0, iceDomeHeightKm?.[point] ?? 0))
  const profiles = Array.from({ length: months }, (_, month) => {
    const offset = month * points
    const surface = monthlyNearSurfaceC.subarray(offset, offset + points)
    const freeAir = heightCorrection.map((height, point) =>
      surface[point] + height - (monthlyInversionC?.[offset + point] ?? 0))
    return thermalProfile(averageClimateGrid(surface, fineColumns, ratio),
      averageClimateGrid(freeAir, fineColumns, ratio), land, latitude, area, columns)
  })
  const annualNorth = profiles.reduce((sum, field) => sum + field.northContrastC / months, 0)
  const annualSouth = profiles.reduce((sum, field) => sum + field.southContrastC / months, 0)
  const eastMs = new Float64Array(months * points)
  const northMs = new Float64Array(months * points)
  const pressureHpa = new Float64Array(months * points)
  const convergencePerS = new Float64Array(months * points)
  const itczByLongitudeDeg = new Float64Array(months * fineColumns)
  const belts: CirculationBelts[] = []
  for (let month = 0; month < months; month++) {
    const profile = profiles[month]
    const monthBelts = pressureBelts(profile, annualNorth, annualSouth, seaMean, latitude, area, planet)
    const pressure = surfacePressure(profile, monthBelts, land, seaDeparture, latitude, area, columns, planet)
    const wind = windFromPressure(pressure, land, latitude, columns, planet)
    const offset = month * points
    refineClimateGrid(pressure, columns, ratio, pressureHpa, offset)
    refineClimateGrid(wind.east, columns, ratio, eastMs, offset)
    refineClimateGrid(wind.north, columns, ratio, northMs, offset)
    refineClimateGrid(wind.convergence, columns, ratio, convergencePerS, offset)
    const axis = convergenceAxis(wind.convergence, latitude, columns)
    for (let column = 0; column < fineColumns; column++) {
      itczByLongitudeDeg[month * fineColumns + column] = axis[Math.floor(column / ratio)]
    }
    belts.push(monthBelts)
  }
  return { eastMs, northMs, pressureHpa, convergencePerS, itczByLongitudeDeg, belts,
    surfaceShare: marineSurfaceShare, surfaceShareLand: landSurfaceShare }
}
