import { solveOrogenClimate, type OrogenClimateInput, type OrogenClimateStage } from './orogenClimate.ts'
import { orogenEquinoxMonth } from './orogenPlanet.ts'
import { rainMonthSeconds } from './orogenRainBudget.ts'
import type { ClimateInput } from './climateInput.ts'

export type OrogenGridForcing = Omit<OrogenClimateInput, 'landFraction' | 'meanLandHeightKm' | 'meanHeightKm'>
export type FastClimateGridRequest = Pick<OrogenGridForcing, 'columns' | 'seed'> & { climateInput: ClimateInput }

/** Convert shared physical input to the fast core's native units. */
export function fastGridForcing({ columns, seed, climateInput: input }: FastClimateGridRequest): OrogenGridForcing {
  if (input.version !== 1) throw new RangeError('Unsupported climate input version')
  const meanSeaLevelPressureHpa = input.seaLevelPressurePa / 100
  return {
    columns, seed, obliquityDeg: input.obliquityDeg,
    planet: {
      orbitalPeriodS: input.orbitalPeriodS,
      fluxAtSemimajorAxisWm2: input.stellarFluxWPerM2,
      stellarTemperatureK: input.stellarTemperatureK,
      rotationRadPerS: 2 * Math.PI / input.rotationPeriodS,
      radiusM: input.radiusM,
      gravityMs2: input.gravityMPerS2,
      meanSeaLevelPressureHpa,
      eccentricity: input.eccentricity,
      periapsisSolarLongitudeDeg: input.periapsisSolarLongitudeDeg,
    },
    ...(input.co2MoleFraction !== null && { pco2Bar: input.co2MoleFraction * meanSeaLevelPressureHpa / 1000 }),
  }
}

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
