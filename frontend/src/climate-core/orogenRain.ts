// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { averageClimateGrid, latitudeCentersDeg, refineClimateGrid } from './climateGrid.ts'
import { rainMonthSeconds, solveRainBudget } from './orogenRainBudget.ts'
import { prepareRainAnchor, rainGeometry } from './orogenRainForcing.ts'
import { applyRainTerrain } from './orogenRainTerrain.ts'
import type { TemperatureBelts } from './orogenMoisture.ts'
import { earthOrogenPlanet, resolveOrogenPlanet, type OrogenPlanet } from './orogenPlanet.ts'

interface RainBelts extends TemperatureBelts {
  northLowDeg: number
  southLowDeg: number
}

export interface OrogenRainInput {
  columns: number
  landFraction: Float64Array
  meanLandHeightKm: Float64Array
  meanHeightKm: Float64Array
  monthlyNearSurfaceC: Float64Array
  monthlySeaLevelC: Float64Array
  monthlySeaIceFraction: Float64Array
  eastMs: Float64Array
  northMs: Float64Array
  pressureHpa: Float64Array
  belts: readonly RainBelts[]
  obliquityDeg: number
  precipitationScale?: number
  planet?: Partial<OrogenPlanet>
}

const seasonMonths = [0, 2, 4, 6, 8, 10]

/** Reconstruct monthly values from six seasonal anchors. Rain uses an interpolant of its square roots. */
export function interpolateClimateMonths(anchors: Float64Array, squareRoot: boolean): Float64Array {
  const count = seasonMonths.length
  const points = anchors.length / count
  const rain = new Float64Array(12 * points)
  const samples = squareRoot ? anchors.map(value => Math.sqrt(Math.max(0, value))) : anchors
  for (let month = 0; month < 12; month++) {
    const weights = seasonMonths.map(anchor => {
      const angle = (month - anchor) * Math.PI / 6
      return (1 + 2 * Math.cos(angle) + 2 * Math.cos(2 * angle) + Math.cos(3 * angle)) / count
    })
    for (let point = 0; point < points; point++) {
      let root = 0
      for (let index = 0; index < count; index++) root += weights[index] * samples[index * points + point]
      rain[month * points + point] = squareRoot ? Math.max(0, root) ** 2 : root
    }
  }
  return rain
}

/** Add the reference model's diagnostic frontal precipitation over land. */
function frontalRain(
  rain: Float64Array, beforeTerrain: Float64Array, columns: number, latitude: Float64Array,
  land: Float64Array, pressureHpa: Float64Array, belts: readonly RainBelts[],
) {
  const orographicFactor = new Float64Array(land.length)
  for (let point = 0; point < land.length; point++) {
    let total = 0
    for (let i = 0; i < seasonMonths.length; i++) total += rain[i * land.length + point]
    orographicFactor[point] = beforeTerrain[point] > 0 ? total / beforeTerrain[point] : 1
  }
  for (const [anchor, month] of seasonMonths.entries()) {
    const belt = belts[month]
    const north = (belt.northHighDeg + belt.northLowDeg) / 2
    const south = (belt.southHighDeg + belt.southLowDeg) / 2
    for (let row = 0; row < latitude.length; row++) {
      const front = Math.exp(-(((latitude[row] - north) / 10) ** 2))
        + Math.exp(-(((latitude[row] - south) / 10) ** 2))
      if (front < 1e-3) continue
      const start = row * columns
      let mean = 0
      for (let point = start; point < start + columns; point++) mean += pressureHpa[month * land.length + point] / columns
      for (let point = start; point < start + columns; point++) {
        const excess = Math.max(0, pressureHpa[month * land.length + point] - mean)
        rain[anchor * land.length + point] += 10 * land[point] * front
          * Math.exp(-excess / 4) * Math.min(1, orographicFactor[point])
      }
    }
  }
  return orographicFactor
}

/** Diagnose six column water budgets and reconstruct the twelve monthly precipitation fields. */
export function solveOrogenRain(input: OrogenRainInput) {
  const { columns, landFraction, monthlyNearSurfaceC, monthlySeaLevelC, monthlySeaIceFraction,
    eastMs, northMs, pressureHpa, belts, obliquityDeg } = input
  const points = landFraction.length
  const rows = points / columns
  const ratio = Math.max(1, Math.round(rows / 60))
  const scale = Math.max(0, input.precipitationScale ?? 1)
  if (!Number.isInteger(rows) || rows < 3 || columns !== 2 * rows || rows % ratio !== 0
      || input.meanHeightKm.length !== points || input.meanLandHeightKm.length !== points
      || [monthlyNearSurfaceC, monthlySeaLevelC, monthlySeaIceFraction, eastMs, northMs, pressureHpa]
        .some(field => field.length !== points * 12 || field.some(value => !Number.isFinite(value)))
      || belts.length !== 12 || !Number.isFinite(obliquityDeg) || !Number.isFinite(scale)) {
    throw new RangeError('Invalid rain grid or seasonal forcing')
  }
  const planet = resolveOrogenPlanet(input.planet)
  const grid = rainGeometry(rows / ratio, columns / ratio, planet)
  const land = averageClimateGrid(landFraction, columns, ratio)
  const heightKm = averageClimateGrid(input.meanHeightKm.map(value => Number.isFinite(value) ? Math.max(0, value) : 0),
    columns, ratio)
  const windShare = land.map(fraction => 0.75 - 0.20 * fraction)
  const previousPotential = new Float64Array(land.length)
  const slice = (field: Float64Array, month: number) => field.subarray(month * points, (month + 1) * points)
  const inputs = seasonMonths.map(month => {
    const refine = (field: Float64Array) => averageClimateGrid(slice(field, month), columns, ratio)
    return prepareRainAnchor(grid, { eastMs: refine(eastMs), northMs: refine(northMs),
      airC: refine(monthlyNearSurfaceC), seaLevelC: refine(monthlySeaLevelC), ice: refine(monthlySeaIceFraction),
      pressureHpa: refine(pressureHpa) }, land, heightKm, windShare, previousPotential,
    belts[month], month, obliquityDeg, scale)
  })
  // Keep the original two reference months per rain anchor for the default orbit.
  const storageYearS = planet.orbitalPeriodS === earthOrogenPlanet.orbitalPeriodS
    ? 12 * rainMonthSeconds : planet.orbitalPeriodS
  const { second: result, convergence } = solveRainBudget(inputs.map(input => input.anchor),
    land, grid.rows, grid.columns, grid.area, storageYearS, planet.radiusM)
  const annualBeforeTerrain = new Float64Array(points)
  const anchorRainMm = new Float64Array(points * seasonMonths.length)
  const anchorWater = new Float64Array(anchorRainMm.length)
  const anchorEvaporationMm = new Float64Array(anchorRainMm.length)
  const latitude = latitudeCentersDeg(rows)
  for (const [index, month] of seasonMonths.entries()) {
    const solved = result[index]
    const offset = index * points
    refineClimateGrid(solved.rain.map(value => rainMonthSeconds * value),
      grid.columns, ratio, anchorRainMm, offset)
    refineClimateGrid(solved.evaporation.map(value => rainMonthSeconds * value),
      grid.columns, ratio, anchorEvaporationMm, offset)
    refineClimateGrid(solved.water, grid.columns, ratio, anchorWater, offset)
    const rain = anchorRainMm.subarray(offset, offset + points)
    for (let point = 0; point < points; point++) annualBeforeTerrain[point] += Math.max(0, rain[point])
    applyRainTerrain(rain, landFraction, input.meanLandHeightKm, slice(monthlyNearSurfaceC, month),
      slice(eastMs, month), slice(northMs, month), windShare, inputs[index].growth, latitude, columns, ratio,
      planet.radiusM)
  }
  const orographicFactor = frontalRain(anchorRainMm, annualBeforeTerrain, columns, latitude, landFraction, pressureHpa, belts)
  return { anchorRainMm, anchorWater, anchorEvaporationMm, orographicFactor, convergence,
    monthlyRainMm: interpolateClimateMonths(anchorRainMm, true), waterBalance: result.map(value => value.balance),
    stormGrowthPerDay: inputs.map(input => input.growth) }
}
