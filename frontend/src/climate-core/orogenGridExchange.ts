import { solveOrogenClimate, type OrogenClimateInput, type OrogenClimateStage } from './orogenClimate.ts'
import { orogenEquinoxMonth } from './orogenPlanet.ts'
import { rainMonthSeconds } from './orogenRainBudget.ts'

export type OrogenGridForcing = Omit<OrogenClimateInput, 'landFraction' | 'meanLandHeightKm' | 'meanHeightKm'>

/** Read the three surface columns and pack the result for the shared Python CVT projection. */
export function solveOrogenGrid(
  forcing: OrogenGridForcing,
  surface: Float64Array,
  onStage: (stage: OrogenClimateStage) => void,
) {
  const points = forcing.columns * forcing.columns / 2
  if (surface.length !== 3 * points) throw new Error('Invalid quick climate surface grid')

  const start = performance.now()
  const climate = solveOrogenClimate({
    ...forcing,
    landFraction: surface.subarray(0, points),
    meanLandHeightKm: surface.subarray(points, 2 * points),
    meanHeightKm: surface.subarray(2 * points),
  }, onStage)
  const seconds = (performance.now() - start) / 1000
  const fields = [
    climate.monthlyAirC,
    climate.precipitation.monthlyRainMm,
    climate.circulation.pressureHpa,
    climate.circulation.eastMs,
    climate.circulation.northMs,
    climate.ocean.monthlyEastMs,
    climate.ocean.monthlyNorthMs,
  ]
  const monthlySize = 12 * points
  const packed = new Float32Array(fields.length * monthlySize + points)
  for (const [index, field] of fields.entries()) {
    if (field.length !== monthlySize) throw new Error('Invalid quick climate monthly grid')
    packed.set(field, index * monthlySize)
  }
  if (climate.ocean.carriedC.length !== points) throw new Error('Invalid quick climate annual grid')
  packed.set(climate.ocean.carriedC, fields.length * monthlySize)
  return { packed, metadata: { seconds, orogenEquinoxMonth, rainMonthSeconds } }
}
