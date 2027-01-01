// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { latitudeCentersDeg } from './climateGrid.ts'
import { dailySolarWm2, seasonSolarPosition, type OrogenPlanet } from './orogenPlanet.ts'
import { smoothTemperatureField } from './orogenLocalTemperature.ts'
import { rainCarrierWind, type RainAnchor } from './orogenRainBudget.ts'
import type { TemperatureBelts } from './orogenMoisture.ts'
import { solveSphericalHeat } from './sphericalHeat.ts'

const deg = Math.PI / 180
const vapourScaleHeightM = 2500
const mixingLengthM = 1_100_000
const backgroundMoistureDiffusivityM2PerS = 600_000

export interface RainWeatherFields {
  eastMs: Float64Array
  northMs: Float64Array
  airC: Float64Array
  seaLevelC: Float64Array
  pressureHpa: Float64Array
  ice: Float64Array
}

/** Prepare a coarse geometry shared by the rain anchors. */
export function rainGeometry(rows: number, columns: number, planet: OrogenPlanet) {
  const latitude = latitudeCentersDeg(rows)
  const area = latitude.map(value => Math.cos(value * deg))
  return { rows, columns, latitude, area, dyM: planet.radiusM * Math.PI / rows, planet }
}

type RainGeometry = ReturnType<typeof rainGeometry>

/** Enumerate neighbours around a cell with a wrapped longitude axis. */
function neighbours(point: number, size: number, columns: number) {
  return { east: point % columns < columns - 1 ? point + 1 : point - columns + 1,
    west: point % columns > 0 ? point - 1 : point + columns - 1,
    north: point >= columns ? point - columns : point,
    south: point < size - columns ? point + columns : point }
}

/** Obtain the divergent wind from a slightly damped spherical Poisson equation. */
function divergentWind(grid: RainGeometry, east: Float64Array, north: Float64Array, previous: Float64Array) {
  const { columns, rows, area, dyM, planet: { radiusM } } = grid
  const source = new Float64Array(east.length)
  const zero = new Float64Array(east.length)
  let sum = 0
  let weight = 0
  for (let point = 0; point < source.length; point++) {
    const row = Math.floor(point / columns)
    const adjacent = neighbours(point, source.length, columns)
    const n = adjacent.north === point ? 0 : (north[point] + north[adjacent.north]) * (area[row] + area[row - 1]) / 4
    const s = adjacent.south === point ? 0 : (north[point] + north[adjacent.south]) * (area[row] + area[row + 1]) / 4
    source[point] = ((east[adjacent.east] - east[adjacent.west]) / 2 + n - s) * radiusM / (area[row] * dyM)
    sum += source[point] * area[row]
    weight += area[row]
  }
  const mean = sum / weight
  for (let index = 0; index < source.length; index++) source[index] = -radiusM * (source[index] - mean)
  solveSphericalHeat({ real: source, imag: zero }, rows, columns, zero, 1e-4, 1, 1, 0,
    { initial: { real: previous, imag: zero }, relativeTolerance: 1e-4, cycleBudget: 6 })
  previous.set(source)
  const u = new Float64Array(source.length)
  const v = new Float64Array(source.length)
  for (let point = 0; point < source.length; point++) {
    const row = Math.floor(point / columns)
    const adjacent = neighbours(point, source.length, columns)
    u[point] = (source[adjacent.east] - source[adjacent.west]) / (2 * dyM * Math.max(0.02, area[row]))
    v[point] = (source[adjacent.north] - source[adjacent.south])
      / ((adjacent.north === point || adjacent.south === point ? 1 : 2) * dyM)
  }
  return { u, v }
}

/** Estimate midlatitude growth rates from the temperature profile and a capped jet shear. */
function growthProfile(grid: RainGeometry, temperature: Float64Array) {
  const { columns, rows, latitude, dyM, planet } = grid
  const rowAverage = Float64Array.from(latitude, (_, row) => {
    let sum = 0
    for (let point = row * columns; point < (row + 1) * columns; point++) sum += temperature[point]
    return sum / columns
  })
  const span = Math.max(1, Math.round(8 / (180 / rows)))
  const smooth = rowAverage.map((_, row) => {
    const first = Math.max(0, row - span)
    const last = Math.min(rows - 1, row + span)
    let sum = 0
    for (let y = first; y <= last; y++) sum += rowAverage[y]
    return sum / (last - first + 1)
  })
  const growth = smooth.map((temperatureC, row) => {
    const first = Math.max(0, row - 1)
    const last = Math.min(rows - 1, row + 1)
    const gradient = Math.abs(smooth[first] - smooth[last]) / ((last - first) * dyM)
    const coriolis = 2 * planet.rotationRadPerS * Math.abs(Math.sin(latitude[row] * deg))
    const shear = Math.min(0.004, planet.gravityMs2 * gradient
      / (Math.max(1e-9, coriolis) * (temperatureC + 273.15)))
    return 0.31 * coriolis * shear / 0.01
  })
  return { smooth, growth }
}

/** Limit meridional storm mixing by the Rhines scale in the regime of local geostrophic flow. */
function meridionalStormDiffusivity(grid: RainGeometry, growth: Float64Array): Float64Array {
  const { planet: { radiusM, rotationRadPerS }, latitude } = grid
  const lengthSquared = mixingLengthM ** 2
  return growth.map((rate, row) => {
    const phi = latitude[row] * Math.PI / 180
    const sine = Math.sin(phi)
    const cosine = Math.cos(phi)
    const beta = 2 * rotationRadPerS * cosine / radiusM
    const rhinesSquared = rate === 0 ? 0 : Math.min(lengthSquared, rate * mixingLengthM / beta)
    // Near the equator f changes substantially across an eddy. Fade the local beta-plane limit there.
    const variation = cosine * mixingLengthM / radiusM
    const geostrophicWeight = sine ** 2 / (sine ** 2 + variation ** 2)
    const effectiveLengthSquared = lengthSquared + geostrophicWeight * (rhinesSquared - lengthSquared)
    return (backgroundMoistureDiffusivityM2PerS + rate * effectiveLengthSquared) / radiusM ** 2
  })
}

/** Carry the regional thermal stability and subsidence downwind. */
export function stabilityField(grid: RainGeometry, fields: RainWeatherFields, land: Float64Array, belt: TemperatureBelts) {
  const { rows, columns, latitude, planet } = grid
  const thermal = smoothTemperatureField(fields.seaLevelC, rows, columns, 1500, planet.radiusM)
  const local = new Float64Array(land.length)
  const zero = new Float64Array(land.length)
  for (let row = 0; row < rows; row++) {
    const latitudeDeg = latitude[row]
    const high = latitudeDeg >= 0 ? belt.northHighDeg : -belt.southHighDeg
    const damping = Math.max(0, Math.min(1, (high + 15 - Math.abs(latitudeDeg)) / 10))
    let average = 0
    for (let point = row * columns; point < (row + 1) * columns; point++) average += fields.pressureHpa[point] / columns
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      const stability = thermal[point] - fields.seaLevelC[point]
        + 0.6 * damping * Math.max(0, fields.pressureHpa[point] - average)
      local[point] = Math.max(-8, Math.min(10, stability < 0 ? stability * (1 - land[point]) : stability))
    }
  }
  const result = local.slice()
  function transport(lineRelaxationAfter: number) {
    solveSphericalHeat({ real: result, imag: zero }, rows, columns, zero, 1, 0, 0, 0,
      { initial: { real: local, imag: zero }, relativeTolerance: 1e-3, lineRelaxationAfter,
        advection: { eastMs: fields.eastMs, northMs: fields.northMs, velocityScale: 86400, radiusM: planet.radiusM } })
  }
  transport(4)
  // With unit damping and upwind transport the solution lies in the source
  // interval. An L2 stopping test alone can miss a local coarse-grid overshoot.
  const minimum = local.reduce((a, b) => Math.min(a, b))
  const maximum = local.reduce((a, b) => Math.max(a, b))
  if (result.some(value => value < minimum - 1e-12 || value > maximum + 1e-12)) {
    result.set(local)
    transport(0)
  }
  return result
}

/** Estimate the humidity variability from cyclonic vorticity in the tropics. */
function tropicalStorms(grid: RainGeometry, fields: RainWeatherFields, size: number) {
  const { rows, columns, latitude, area, dyM } = grid
  const vorticity = new Float64Array(size)
  for (let point = columns; point < size - columns; point++) {
    const row = Math.floor(point / columns)
    const adjacent = neighbours(point, size, columns)
    const spin = (fields.northMs[adjacent.east] - fields.northMs[adjacent.west]
      - (fields.eastMs[adjacent.north] * area[row - 1] - fields.eastMs[adjacent.south] * area[row + 1]))
      / (2 * dyM * Math.max(0.05, area[row]))
    vorticity[point] = Math.max(0, (latitude[row] < 0 ? -1 : 1) * spin)
  }
  return smoothTemperatureField(vorticity, rows, columns, 600, grid.planet.radiusM).map((value, point) => {
    const distance = (Math.abs(latitude[Math.floor(point / columns)]) - 25) / 15
    const x = Math.max(0, Math.min(1, distance))
    return 0.2 * -Math.expm1(-0.3 * value * 86400 * (1 - x ** 2 * (3 - 2 * x)) / 0.2)
  })
}

/** Saturation specific humidity for the Earth-like pressure used by the reference. */
function saturationHumidity(temperatureC: number): number {
  const clamped = Math.max(-60, Math.min(50, temperatureC))
  return 0.622 * 6.112 / 1013 * Math.exp(17.67 * clamped / (clamped + 243.5))
}

/** Build rain-out, lift, storage, wind and evaporation from one seasonal climate state. */
export function prepareRainAnchor(
  grid: RainGeometry, weather: RainWeatherFields, land: Float64Array, heightKm: Float64Array,
  sharedWind: Float64Array, previousPotential: Float64Array, belt: TemperatureBelts,
  anchorMonth: number, tiltDeg: number, evaporationScale: number,
) {
  const { rows, columns, latitude, area, dyM, planet } = grid
  const size = land.length
  const { u, v } = divergentWind(grid, weather.eastMs, weather.northMs, previousPotential)
  const { smooth, growth } = growthProfile(grid, weather.seaLevelC)
  const stability = stabilityField(grid, weather, land, belt)
  const tropical = tropicalStorms(grid, weather, size)
  const solar = seasonSolarPosition(planet, tiltDeg * deg, anchorMonth + 0.5)
  const insolation = latitude.map(lat => dailySolarWm2(lat * deg, solar))
  const columnFraction = land.map((_, point) => {
    const anomaly = Math.max(0, Math.min(1, (weather.seaLevelC[point] - smooth[Math.floor(point / columns)]) / 6))
    return Math.exp(-1000 * heightKm[point] / (vapourScaleHeightM + 1500 * anomaly ** 2 * (3 - 2 * anomaly)))
  })
  const anchor: RainAnchor = {
    rotationalEastMs: u.map((value, point) => 0.757 * (weather.eastMs[point] - value) / sharedWind[point]),
    rotationalNorthMs: v.map((value, point) => 0.757 * (weather.northMs[point] - value) / sharedWind[point]),
    divergentEastMs: u, divergentNorthMs: v,
    rowDiffusivity: growth.map(value =>
      (backgroundMoistureDiffusivityM2PerS + value * mixingLengthM ** 2) / planet.radiusM ** 2),
    rowMeridionalDiffusivity: meridionalStormDiffusivity(grid, growth),
    rate: new Float64Array(size), liftPerS: new Float64Array(size), saturationKgM2: new Float64Array(size),
    oceanEvaporation: new Float64Array(size), potentialLandEvaporation: new Float64Array(size),
    snowShare: weather.airC.map(temperature => Math.max(0, Math.min(1, (2 - temperature) / 4))),
    airTemperatureC: weather.airC, columnFraction,
    openFaces: { east: new Float64Array(size), north: new Float64Array(size) },
  }
  for (let point = 0; point < size; point++) {
    const row = Math.floor(point / columns)
    anchor.saturationKgM2[point] = 1.2 * vapourScaleHeightM * saturationHumidity(
      weather.airC[point] + 0.8 * (smooth[row] - weather.seaLevelC[point]))
  }
  const dryEast = new Float64Array(size)
  const dryNorth = new Float64Array(size)
  rainCarrierWind(anchor, new Float64Array(size), dryEast, dryNorth)
  const convectionSunScale = Math.max(Number.EPSILON, planet.fluxAtSemimajorAxisWm2 / 8)
  for (let row = 0; row < rows; row++) {
    const daySun = insolation[row]
    const conv = Math.max(0, Math.min(1, daySun / convectionSunScale - 1))
    const landConvection = 12.4 * 0.065 * conv ** 2 * (3 - 2 * conv)
    const storm = 0.2 * -Math.expm1(-0.263 * growth[row] * 86400 / 0.2)
    const stormSpeed = growth[row] * mixingLengthM
    for (let point = row * columns; point < (row + 1) * columns; point++) {
      const adjacent = neighbours(point, size, columns)
      const stable = Math.exp(-12.4 * stability[point] * (stability[point] >= 0 ? 0.0225 : 0.0187))
      anchor.rate[point] = stable * Math.exp(0.5 * (12.4 ** 2 * (storm ** 2 + tropical[point] ** 2)
        + (landConvection * land[point]) ** 2))
      const heightSlopeX = (heightKm[adjacent.east] - heightKm[adjacent.west]) * 1000
        / (2 * dyM * Math.max(0.02, area[row]))
      const heightSlopeY = (heightKm[adjacent.north] - heightKm[adjacent.south]) * 1000 / (2 * dyM)
      const localWind = Math.hypot(dryEast[point], dryNorth[point])
      const speed = Math.hypot(localWind, stormSpeed)
      const barrier = Math.max(heightKm[point], ...Object.values(adjacent).map(index => heightKm[index]))
      const lift = barrier === 0 ? 1 : Math.min(1, speed / (10 * barrier))
      anchor.liftPerS[point] = localWind > 0.1 ? stable * lift * 0.6 * speed / localWind
        * Math.max(0, dryEast[point] * heightSlopeX + dryNorth[point] * heightSlopeY) / vapourScaleHeightM : 0
      const gustyWind = Math.hypot(weather.eastMs[point], weather.northMs[point], 4.26, stormSpeed)
      anchor.oceanEvaporation[point] = evaporationScale * (1 - land[point]) * 1.2 * 0.0013 * gustyWind * 0.2
        * saturationHumidity(weather.seaLevelC[point]) * (1 - Math.min(1, weather.ice[point]))
      const air = Math.max(-40, Math.min(45, weather.airC[point]))
      const esSlope = 6.112 * Math.exp(17.67 * air / (air + 243.5)) * 17.67 * 243.5 / (air + 243.5) ** 2
      const net = Math.max(0, 0.55 * (0.85 - 0.45 * anchor.snowShare[point]) * daySun - 50)
      anchor.potentialLandEvaporation[point] = evaporationScale * 1.26 * esSlope / (esSlope + 0.66) * net / 2.5e6
      anchor.openFaces.east[point] = Math.min(columnFraction[point], columnFraction[adjacent.east])
      anchor.openFaces.north[point] = Math.min(columnFraction[point], columnFraction[adjacent.north])
    }
  }
  return { anchor, growth: growth.map(value => value * 86400) }
}
