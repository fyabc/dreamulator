import { SIGMA_LAYER_WIDTH } from './sigmaColumn.ts'

export const stockVaporHeatCapacityJPerKgK = 1870
export const stockWaterVaporGasConstantJPerKgK = 461.51
export const stockVaporizationHeatJPerKg = 2_500_800
export const stockSublimationHeatJPerKg = 2_834_500

/** Compute the moist-air specific heat by weighting dry air and vapor by mass fraction. */
export function stockMoistHeatCapacityJPerKgK(dryAirHeatCapacityJPerKgK: number, specificHumidityKgPerKg: number) {
  return dryAirHeatCapacityJPerKgK + (stockVaporHeatCapacityJPerKgK - dryAirHeatCapacityJPerKgK) * specificHumidityKgPerKg
}

/** Convert moist-air specific heat to areal heat capacity using the sigma-layer mass. */
export function stockLayerHeatCapacityJPerM2K(surfacePressurePa: number, gravityMPerS2: number,
  dryAirHeatCapacityJPerKgK: number, specificHumidityKgPerKg: number) {
  return surfacePressurePa * SIGMA_LAYER_WIDTH / gravityMPerS2
    * stockMoistHeatCapacityJPerKgK(dryAirHeatCapacityJPerKgK, specificHumidityKgPerKg)
}
