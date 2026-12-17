import { solveSphericalHeat } from './sphericalHeat.ts'

export const rainMonthSeconds = 30.44 * 86_400

export interface RainAnchor {
  rotationalEastMs: Float64Array
  rotationalNorthMs: Float64Array
  divergentEastMs: Float64Array
  divergentNorthMs: Float64Array
  rowDiffusivity: Float64Array
  rowMeridionalDiffusivity: Float64Array
  rate: Float64Array
  liftPerS: Float64Array
  saturationKgM2: Float64Array
  oceanEvaporation: Float64Array
  potentialLandEvaporation: Float64Array
  snowShare: Float64Array
  airTemperatureC: Float64Array
  columnFraction: Float64Array
  openFaces: { east: Float64Array; north: Float64Array }
}

interface LandSupply {
  melt: Float64Array
  soil: Float64Array
}

/** Smooth the transition between water-limited and energy-limited land evaporation. */
function limitedEvaporation(water: number, potential: number): number {
  return water / Math.hypot(1, water / Math.max(1e-12, potential))
}

/** Advance the bounded rain-out exponential, continuing its tangent past high humidity. */
export function excessRain(relativeHumidity: number, shape: number): number {
  return relativeHumidity < 1.5 ? Math.exp(shape * (relativeHumidity - 1))
    : Math.exp(shape * 0.5) * (1 + shape * (relativeHumidity - 1.5))
}

/** Evaluate the condensation from the column and from its orographic lift. */
function precipitation(anchor: RainAnchor, water: number, point: number): number {
  const saturation = anchor.saturationKgM2[point]
  const rh = water / saturation
  return saturation / (1.86 * 3600) * anchor.rate[point] * excessRain(rh, 12.4)
    + anchor.liftPerS[point] * water * excessRain(rh, 6.2)
}

/** Repartition the column's convergent wind as it deepens with humidity. */
export function rainCarrierWind(anchor: Pick<RainAnchor,
  'rotationalEastMs' | 'rotationalNorthMs' | 'divergentEastMs' | 'divergentNorthMs' | 'saturationKgM2'>,
water: Float64Array, east: Float64Array, north: Float64Array) {
  for (let point = 0; point < water.length; point++) {
    const fraction = Math.max(0, Math.min(1, (water[point] / anchor.saturationKgM2[point] - 0.6) / 0.3))
    const depth = 0.3 + 0.3 * fraction ** 2 * (3 - 2 * fraction)
    east[point] = anchor.rotationalEastMs[point] + depth * anchor.divergentEastMs[point]
    north[point] = anchor.rotationalNorthMs[point] + depth * anchor.divergentNorthMs[point]
  }
}

/** Balance one seasonal column by successive finite-volume linearizations. */
function solveRainAnchor(
  anchor: RainAnchor, water: Float64Array, land: Float64Array, rows: number, columns: number,
  rowWeights: Float64Array, radiusM: number, supply?: LandSupply,
) {
  const size = land.length
  const rain = water.map((value, point) => precipitation(anchor, value, point))
  const evaporation = new Float64Array(size)
  const reaction = new Float64Array(size)
  const source = new Float64Array(size)
  const zero = new Float64Array(size)
  const guess = new Float64Array(size)
  const east = new Float64Array(size)
  const north = new Float64Array(size)
  let balance = 1
  for (let iteration = 0; iteration < 30; iteration++) {
    for (let point = 0; point < size; point++) {
      const available = supply
        ? rain[point] * (1 - anchor.snowShare[point]) + supply.melt[point] + supply.soil[point]
        : rain[point]
      evaporation[point] = anchor.oceanEvaporation[point]
        + land[point] * limitedEvaporation(available, anchor.potentialLandEvaporation[point])
      const rh = Math.min(1.5, water[point] / anchor.saturationKgM2[point])
      const derivative = 12.4 * anchor.rate[point] / (1.86 * 3600) * Math.exp(12.4 * (rh - 1))
        + anchor.liftPerS[point] * Math.exp(6.2 * (rh - 1)) * (1 + 6.2 * rh)
      reaction[point] = derivative * anchor.columnFraction[point]
      source[point] = evaporation[point] + derivative * water[point] - rain[point]
      guess[point] = water[point] / anchor.columnFraction[point]
    }
    rainCarrierWind(anchor, water, east, north)
    solveSphericalHeat({ real: source, imag: zero }, rows, columns, zero, reaction,
      anchor.rowMeridionalDiffusivity, anchor.rowDiffusivity, 0, {
        relativeTolerance: 1e-4, cycleBudget: 4, initial: { real: guess, imag: zero },
        conservative: true, openFaces: anchor.openFaces,
        advection: { eastMs: east, northMs: north, velocityScale: 1, radiusM },
      })
    let change = 0
    let waterSum = 0
    let evaporated = 0
    let precipitated = 0
    for (let point = 0; point < size; point++) {
      const value = Math.max(0, Math.min(water[point] + 2 * anchor.saturationKgM2[point] / 12.4,
        source[point] * anchor.columnFraction[point]))
      const weight = rowWeights[Math.floor(point / columns)]
      rain[point] = precipitation(anchor, value, point)
      change += Math.abs(value - water[point]) * weight
      water[point] = value
      waterSum += weight * value
      precipitated += weight * rain[point]
      evaporated += weight * evaporation[point]
    }
    balance = evaporated > 0 ? precipitated / evaporated : precipitated
    if (change < 0.002 * waterSum && Math.abs(balance - 1) < 0.02) break
  }
  return { rain, evaporation, water, balance }
}

/** Advance the seasonal snowpack and shallow water store through two years of the first rain pass. */
function seasonalLandSupply(
  land: Float64Array, anchors: RainAnchor[], first: ReturnType<typeof solveRainAnchor>[], orbitalPeriodS: number,
) {
  // Column fluxes are unchanged; snow and soil accumulate them over the actual interval in reference-month units.
  const monthsPerAnchor = orbitalPeriodS / (rainMonthSeconds * anchors.length)
  const supply = anchors.map(() => ({ melt: new Float64Array(land.length), soil: new Float64Array(land.length) }))
  for (let point = 0; point < land.length; point++) {
    if (land[point] === 0) continue
    let snow = 0
    let soil = 43.75
    for (let year = 0; year < 2; year++) for (let index = 0; index < anchors.length; index++) {
      const anchor = anchors[index]
      const monthlyRain = first[index].rain[point] * rainMonthSeconds
      const potential = anchor.potentialLandEvaporation[point] * rainMonthSeconds
      snow += monthlyRain * anchor.snowShare[point] * monthsPerAnchor
      const melt = Math.min(snow, 120 * Math.max(0, anchor.airTemperatureC[point]) * monthsPerAnchor)
      snow -= melt
      const liquid = monthlyRain * (1 - anchor.snowShare[point]) + melt / monthsPerAnchor
      if (year === 1) {
        supply[index].melt[point] = melt / monthsPerAnchor / rainMonthSeconds
        supply[index].soil[point] = soil / monthsPerAnchor / rainMonthSeconds
      }
      const evaporation = limitedEvaporation(liquid + soil / monthsPerAnchor, potential)
      soil = Math.max(0, Math.min(87.5, soil + monthsPerAnchor * (liquid - evaporation)))
    }
  }
  return supply
}

/** Solve seasonal water with a first precipitation pass and a second pass that recycles soil water and melt. */
export function solveRainBudget(
  anchors: RainAnchor[], land: Float64Array, rows: number, columns: number, area: Float64Array,
  orbitalPeriodS: number, radiusM: number,
) {
  let water = anchors[0].saturationKgM2.map(value => 0.7 * value)
  const first = anchors.map((anchor, index) => {
    if (index > 0) water = water.map((value, point) => Math.min(value, 1.2 * anchor.saturationKgM2[point]))
    return solveRainAnchor(anchor, water, land, rows, columns, area, radiusM)
  })
  const supply = seasonalLandSupply(land, anchors, first, orbitalPeriodS)
  return anchors.map((anchor, index) =>
    solveRainAnchor(anchor, first[index].water, land, rows, columns, area, radiusM, supply[index]))
}
