// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { solveOrogenTemperature, type OrogenTemperatureInput } from './orogenTemperature.ts'
import { solveOrogenCirculation } from './orogenCirculation.ts'
import { solveOrogenOcean } from './orogenOcean.ts'
import { interpolateClimateMonths, solveOrogenRain } from './orogenRain.ts'

export interface OrogenClimateInput extends Pick<OrogenTemperatureInput,
  'columns' | 'landFraction' | 'meanLandHeightKm' | 'obliquityDeg' | 'greenhouseWm2' | 'pco2Bar' | 'seed' | 'planet'> {
  meanHeightKm: Float64Array
  precipitationScale?: number
}

export type OrogenClimateStage = 'initialTemperature' | 'initialCirculation' | 'coupledTemperature'
  | 'circulation' | 'precipitation' | 'finalTemperature'

export interface OrogenClimateCoupling {
  /** Apply the same monthly shortwave perturbation before circulation and in the final heat solve. */
  absorbedShortwaveAdjustmentWm2?: Float64Array
  measureSeasonalHeatLedger?: boolean
}

/** Run the reference coupling order on a prepared latitude-longitude surface. */
export function solveOrogenClimate(
  input: OrogenClimateInput,
  onStage?: (stage: OrogenClimateStage) => void,
  coupling?: OrogenClimateCoupling,
) {
  const absorbedShortwaveAdjustmentWm2 = coupling?.absorbedShortwaveAdjustmentWm2
  onStage?.('initialTemperature')
  const dry = solveOrogenTemperature(input)
  onStage?.('initialCirculation')
  const firstWind = solveOrogenCirculation({ ...input, monthlyNearSurfaceC: dry.monthlyNearSurfaceC,
    monthlyInversionC: dry.monthlyInversionC, iceDomeHeightKm: dry.iceDomeHeightKm })
  const firstOcean = solveOrogenOcean({ ...input, monthlySeaLevelC: dry.monthlySeaLevelC,
    monthlySeaIceFraction: dry.monthlySeaIceFraction, ...firstWind })
  onStage?.('coupledTemperature')
  const warm = solveOrogenTemperature({ ...input, initial: dry.state, wind: firstWind,
    windBelts: firstWind.belts, oceanHeat: firstOcean, absorbedShortwaveAdjustmentWm2 })
  onStage?.('circulation')
  const circulation = solveOrogenCirculation({ ...input, monthlyNearSurfaceC: warm.monthlyNearSurfaceC,
    monthlyInversionC: warm.monthlyInversionC, iceDomeHeightKm: warm.iceDomeHeightKm })
  const ocean = solveOrogenOcean({ ...input, monthlySeaLevelC: warm.monthlySeaLevelC,
    monthlySeaIceFraction: warm.monthlySeaIceFraction, ...circulation })
  onStage?.('precipitation')
  const precipitation = solveOrogenRain({ ...input, ...circulation,
    monthlyNearSurfaceC: warm.monthlyNearSurfaceC, monthlySeaLevelC: warm.monthlySeaLevelC,
    monthlySeaIceFraction: warm.monthlySeaIceFraction })
  onStage?.('finalTemperature')
  // Resolve the shallow inversion after the bulk atmospheric and moisture budgets.
  const temperature = solveOrogenTemperature({ ...input, initial: warm.state, wind: circulation,
    windBelts: circulation.belts, oceanHeat: ocean, rainMmPerMonth: precipitation.monthlyRainMm,
    diagnoseSnowInversion: true, absorbedShortwaveAdjustmentWm2, measureSeasonalHeatLedger: coupling?.measureSeasonalHeatLedger })
  const points = input.landFraction.length
  const anchors = new Float64Array(6 * points)
  for (let index = 0; index < 6; index++) {
    anchors.set(temperature.monthlyNearSurfaceC.subarray(2 * index * points, (2 * index + 1) * points), index * points)
  }
  return { temperature, circulation, ocean, precipitation, monthlyAirC: interpolateClimateMonths(anchors, false) }
}
