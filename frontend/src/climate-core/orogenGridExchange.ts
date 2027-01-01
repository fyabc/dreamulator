// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { solveOrogenClimate, type OrogenClimateCoupling, type OrogenClimateInput, type OrogenClimateStage } from './orogenClimate.ts'
import { orogenEquinoxMonth } from './orogenPlanet.ts'
import { rainMonthSeconds } from './orogenRainBudget.ts'
import type { ClimateInput } from './climateInput.ts'

export type OrogenGridForcing = Omit<OrogenClimateInput, 'landFraction' | 'meanLandHeightKm' | 'meanHeightKm'>
export type FastClimateGridRequest = Pick<OrogenGridForcing, 'columns' | 'seed'> & { climateInput: ClimateInput }

function meanSeasonalAnchors(anchors: Float64Array, points: number, unitScale = 1) {
  const count = anchors.length / points
  const mean = new Float64Array(points)
  for (let index = 0; index < anchors.length; index++) mean[index % points] += anchors[index] * unitScale / count
  return mean
}

/** Share the field layout between the seasonal and explicit-daylight solvers. */
export function packOrogenClimatology(fields: readonly Float64Array[], carriedC: Float64Array, points: number,
  elevationReferenceKm?: Float64Array) {
  const monthlySize = 12 * points
  const packed = new Float32Array(fields.length * monthlySize + (elevationReferenceKm ? 2 : 1) * points)
  for (const [index, field] of fields.entries()) {
    if (field.length !== monthlySize) throw new Error('Invalid quick climate monthly grid')
    packed.set(field, index * monthlySize)
  }
  if (carriedC.length !== points || (elevationReferenceKm && elevationReferenceKm.length !== points)) {
    throw new Error('Invalid quick climate annual grid')
  }
  packed.set(carriedC, fields.length * monthlySize)
  if (elevationReferenceKm) packed.set(elevationReferenceKm, fields.length * monthlySize + points)
  return packed
}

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
  coupling?: OrogenClimateCoupling,
) {
  const points = forcing.columns * forcing.columns / 2
  if (surface.length !== 3 * points) throw new Error('Invalid quick climate surface grid')

  const start = performance.now()
  const climate = solveOrogenClimate({
    ...forcing,
    landFraction: surface.subarray(0, points),
    meanLandHeightKm: surface.subarray(points, 2 * points),
    meanHeightKm: surface.subarray(2 * points),
  }, onStage, coupling)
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
  const packed = packOrogenClimatology(fields, climate.ocean.carriedC, points)
  const annualMoisture = coupling?.measureSeasonalHeatLedger ? {
    columnWaterKgM2: meanSeasonalAnchors(climate.precipitation.anchorWater, points),
    evaporationMmDay: meanSeasonalAnchors(climate.precipitation.anchorEvaporationMm, points, 86_400 / rainMonthSeconds),
  } : undefined
  return { packed, diagnostics: { seasonalWaterBalance: climate.precipitation.waterBalance,
    seasonalHeatLedger: climate.temperature.state.cycle.heatLedger, annualHeatLedger: climate.temperature.annualHeatLedger,
    annualEnergy: climate.temperature.annualEnergy, annualMoisture },
    metadata: { seconds, orogenEquinoxMonth, rainMonthSeconds, rainConvergence: climate.precipitation.convergence,
    ...(coupling?.absorbedShortwaveAdjustmentWm2 && {
      appliedShortwaveAdjustmentMeanWm2: climate.temperature.appliedShortwaveAdjustmentMeanWm2,
      waterBalance: climate.precipitation.waterBalance,
    }),
  } }
}
