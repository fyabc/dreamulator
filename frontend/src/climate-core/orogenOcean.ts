// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { oceanForcing, oceanGeometry, solveOceanGyres, type OceanSurfaceInput } from './orogenOceanDynamics.ts'
import { carriedOceanTemperature, monthlyOceanHeating, prepareOceanHeating } from './orogenOceanHeat.ts'
import { resolveOrogenPlanet } from './orogenPlanet.ts'

/** Diagnose currents and monthly mixed-layer heat from prescribed 1° winds and sea temperatures. */
export function solveOrogenOcean(input: OceanSurfaceInput) {
  const { columns, eastMs, northMs, landFraction, monthlySeaLevelC, monthlySeaIceFraction } = input
  const rows = landFraction.length / columns
  if (!Number.isInteger(rows) || rows < 3 || columns !== 2 * rows
      || landFraction.some(value => !(value >= 0 && value <= 1))
      || (monthlySeaIceFraction && (monthlySeaIceFraction.length !== 12 * landFraction.length
        || monthlySeaIceFraction.some(value => !(value >= 0 && value <= 1))))
      || [eastMs, northMs, monthlySeaLevelC].some(field =>
        field.length !== 12 * landFraction.length || field.some(value => !Number.isFinite(value)))) {
    throw new RangeError('Invalid ocean grid or monthly forcings')
  }
  const grid = oceanGeometry(columns, landFraction, resolveOrogenPlanet(input.planet))
  const forcing = oceanForcing(input)
  const [mean, cosine, sine] = forcing.modes.map(mode => solveOceanGyres(grid, mode))
  const annual = prepareOceanHeating(grid, forcing.modes[0].east, forcing.modes[0].north, mean.channels)
  const size = grid.points
  const monthlyWm2 = new Float64Array(12 * size)
  const monthlyEastMs = new Float64Array(12 * size)
  const monthlyNorthMs = new Float64Array(12 * size)
  const monthlyUpwellingMPerDay = new Float64Array(12 * size)
  const annualWm2 = new Float64Array(size)
  const meanAdvectionWm2 = new Float64Array(size)
  const meanOverturningWm2 = new Float64Array(size)
  const meanUpwellingWm2 = new Float64Array(size)
  const seasonalTaper = grid.latitude.map(latitude => {
    const fraction = Math.max(0, Math.min(1, (Math.abs(latitude) - 10) / 50))
    return 1 - fraction ** 2 * (3 - 2 * fraction)
  })
  const east = new Float64Array(size)
  const north = new Float64Array(size)
  for (let month = 0; month < 12; month++) {
    const phase = Math.PI * (month + 0.5) / 6
    for (let row = 0; row < rows; row++) {
      const cosWeight = Math.cos(phase) * seasonalTaper[row]
      const sinWeight = Math.sin(phase) * seasonalTaper[row]
      for (let point = row * columns; point < (row + 1) * columns; point++) {
        east[point] = mean.east[point] + cosine.east[point] * cosWeight + sine.east[point] * sinWeight
        north[point] = mean.north[point] + cosine.north[point] * cosWeight + sine.north[point] * sinWeight
      }
    }
    const first = month * size
    const last = first + size
    const iceFraction = monthlySeaIceFraction?.subarray(first, last)
    // This prescribed heat enters directly through the open-water fraction.
    const overturningWm2 = iceFraction
      ? annual.overturningWm2.map((heat, point) => heat * (1 - iceFraction[point]))
      : annual.overturningWm2
    const heat = monthlyOceanHeating(grid, { ...annual, overturningWm2 },
      forcing.monthlyStress.east.subarray(first, last), forcing.monthlyStress.north.subarray(first, last),
      east, north, forcing.seaTemperature.subarray(first, last), iceFraction)
    monthlyWm2.set(heat.fluxWm2, first)
    for (let point = 0; point < size; point++) {
      annualWm2[point] += heat.fluxWm2[point] / 12
      meanAdvectionWm2[point] += (heat.advection[point] + overturningWm2[point]) / 12
      meanOverturningWm2[point] += overturningWm2[point] / 12
      meanUpwellingWm2[point] += heat.upwellingWm2[point] / 12
      monthlyEastMs[first + point] = east[point] / 200
      monthlyNorthMs[first + point] = north[point] / 200
      monthlyUpwellingMPerDay[first + point] = heat.upwellingMs[point] * 86_400
    }
  }
  return {
    annualWm2, monthlyWm2, monthlyEastMs, monthlyNorthMs, monthlyUpwellingMPerDay,
    carriedC: carriedOceanTemperature(grid, forcing.meanTemperatureC, mean.east, mean.north),
    streamfunctionSv: mean.psiM3S.map(value => value * 1e-6),
    diffusiveColdBelowC: annual.coldBelowC, meanAdvectionWm2, meanUpwellingWm2, overturningWm2: meanOverturningWm2,
    thermoclineDepthM: annual.depthM, channels: mean.channels, seaMask: grid.water,
  }
}
