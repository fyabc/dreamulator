import { TRIPLE_POINT_K } from './moistColumn'
import { snowFusionHeatJPerKg } from './precipitationPhase'

const layerThicknessM = [0.2, 0.4, 0.8, 1.6, 3.2, 6.4]
const soilVolumetricHeatCapacityJPerM3K = 2.4e6
const soilConductivityWPerMK = 7
const snowConductivityWPerMK = 0.31
const snowDensityKgPerM3 = 330
const snowCoverHalfSaturationKgPerM2 = 10
const capacityJPerM2K = layerThicknessM.map(thickness => thickness * soilVolumetricHeatCapacityJPerM3K)
const soilInterfaceResistanceM2KPerW = layerThicknessM.slice(1).map((thickness, layer) =>
  (thickness + layerThicknessM[layer]) / (2 * soilConductivityWPerMK))

export const landThermalLayerCount = layerThicknessM.length
export const defaultSoilWaterCapacityKgPerM2 = 500

export interface LandColumn {
  readonly temperatureK: Float64Array
  readonly soilWaterKgPerM2: number
  readonly snowWaterKgPerM2: number
}

interface LandFluxes {
  readonly stepS: number
  readonly netHeatJPerM2: number
  readonly waterToAtmosphereKgPerM2: number
  readonly rainfallKgPerM2: number
  readonly snowfallKgPerM2: number
}

/** Scale soil evaporation by the stored water relative to the available capacity. */
export function soilEvaporationEfficiency(soilWaterKgPerM2: number, capacityKgPerM2: number) {
  return Math.min(1, soilWaterKgPerM2 / (0.25 * capacityKgPerM2))
}

/** Blend bare-ground and snow albedo using snow mass and surface temperature. */
export function landSnowAlbedo(bareAlbedo: number, snowWaterKgPerM2: number, skinTemperatureK: number,
  warmSnowAlbedo: number, coldSnowAlbedo: number) {
  const snowFraction = snowWaterKgPerM2 / (snowCoverHalfSaturationKgPerM2 + snowWaterKgPerM2)
  const relativeWarmth = Math.max(0, Math.min(1, (skinTemperatureK - (TRIPLE_POINT_K - 10)) / 10))
  const snowAlbedo = coldSnowAlbedo + relativeWarmth * (warmSnowAlbedo - coldSnowAlbedo)
  return bareAlbedo + snowFraction * (snowAlbedo - bareAlbedo)
}

/** Advance the land heat, soil-water and snow stores and diagnose the resulting runoff. */
export function stepLandColumn(column: LandColumn, capacityKgPerM2: number, fluxes: LandFluxes) {
  const { temperatureK, soilWaterKgPerM2, snowWaterKgPerM2 } = column
  const { stepS, netHeatJPerM2, waterToAtmosphereKgPerM2, rainfallKgPerM2, snowfallKgPerM2 } = fluxes
  const snowSurface = snowWaterKgPerM2 > 0
  const availableWaterKgPerM2 = snowSurface ? snowWaterKgPerM2 : soilWaterKgPerM2
  if (!(capacityKgPerM2 > 0 && Number.isFinite(capacityKgPerM2) && stepS > 0 && Number.isFinite(stepS)
    && Number.isFinite(netHeatJPerM2) && Number.isFinite(waterToAtmosphereKgPerM2)
    && soilWaterKgPerM2 <= capacityKgPerM2 && waterToAtmosphereKgPerM2 <= availableWaterKgPerM2)
    || [soilWaterKgPerM2, snowWaterKgPerM2, rainfallKgPerM2, snowfallKgPerM2].some(value => !(value >= 0 && Number.isFinite(value)))
    || temperatureK.length !== landThermalLayerCount || temperatureK.some(value => !(value > 0 && Number.isFinite(value)))) {
    throw new RangeError('Invalid land column, surface flux, or reservoir')
  }

  let nextSnowKgPerM2 = snowWaterKgPerM2 + snowfallKgPerM2 - (snowSurface ? waterToAtmosphereKgPerM2 : 0)
  const snowResistanceM2KPerW = nextSnowKgPerM2 / (snowDensityKgPerM3 * snowConductivityWPerMK)
  const interfaceExchangeJPerM2K = soilInterfaceResistanceM2KPerW.map((resistance, layer) =>
    stepS / (resistance + (layer === 0 ? snowResistanceM2KPerW : 0)))
  const diagonal = capacityJPerM2K.map((capacity, layer) => capacity
    + (interfaceExchangeJPerM2K[layer - 1] ?? 0) + (interfaceExchangeJPerM2K[layer] ?? 0))
  const thermalHeatJPerM2 = netHeatJPerM2 - (snowSurface ? snowFusionHeatJPerKg * waterToAtmosphereKgPerM2 : 0)
  const rhs = temperatureK.map((temperature, layer) => (temperature - TRIPLE_POINT_K) * capacityJPerM2K[layer])
  rhs[0] += thermalHeatJPerM2
  for (let layer = landThermalLayerCount - 2; layer >= 0; layer--) {
    const exchange = interfaceExchangeJPerM2K[layer]
    const elimination = exchange / diagonal[layer + 1]
    diagonal[layer] -= elimination * exchange
    rhs[layer] += elimination * rhs[layer + 1]
  }
  const meltedSnowKgPerM2 = Math.min(nextSnowKgPerM2, Math.max(0, rhs[0] / snowFusionHeatJPerKg))
  nextSnowKgPerM2 -= meltedSnowKgPerM2
  const anomalyK = new Float64Array(landThermalLayerCount)
  anomalyK[0] = nextSnowKgPerM2 > 0 && rhs[0] > 0 ? 0 : (rhs[0] - meltedSnowKgPerM2 * snowFusionHeatJPerKg) / diagonal[0]
  for (let layer = 1; layer < landThermalLayerCount; layer++) {
    anomalyK[layer] = (rhs[layer] + interfaceExchangeJPerM2K[layer - 1] * anomalyK[layer - 1]) / diagonal[layer]
  }
  const nextTemperatureK = anomalyK.map(value => value + TRIPLE_POINT_K)
  if (nextTemperatureK.some(value => !(value > 0 && Number.isFinite(value)))) throw new RangeError('Invalid land temperature after heat exchange')

  const uncappedSoilWaterKgPerM2 = soilWaterKgPerM2 + rainfallKgPerM2 + meltedSnowKgPerM2 - (snowSurface ? 0 : waterToAtmosphereKgPerM2)
  const nextSoilWaterKgPerM2 = Math.min(uncappedSoilWaterKgPerM2, capacityKgPerM2)
  const runoffKgPerM2 = uncappedSoilWaterKgPerM2 - nextSoilWaterKgPerM2
  const storedWaterKgPerM2 = (nextSoilWaterKgPerM2 - soilWaterKgPerM2) + (nextSnowKgPerM2 - snowWaterKgPerM2)
  const netWaterKgPerM2 = rainfallKgPerM2 + snowfallKgPerM2 - waterToAtmosphereKgPerM2 - runoffKgPerM2
  const storedHeatJPerM2 = nextTemperatureK.reduce((total, temperature, layer) =>
    total + capacityJPerM2K[layer] * (temperature - temperatureK[layer]), 0) - snowFusionHeatJPerKg * (nextSnowKgPerM2 - snowWaterKgPerM2)
  const netHeatWithSnowJPerM2 = netHeatJPerM2 - snowFusionHeatJPerKg * snowfallKgPerM2
  const heatRoundoffBoundJPerM2 = 16 * Number.EPSILON * (nextTemperatureK.reduce((total, temperature, layer) =>
    total + capacityJPerM2K[layer] * Math.max(temperature, temperatureK[layer]), 0) + Math.abs(netHeatWithSnowJPerM2)
    + snowFusionHeatJPerKg * (snowWaterKgPerM2 + nextSnowKgPerM2 + Math.abs(waterToAtmosphereKgPerM2)))
  return { state: { temperatureK: nextTemperatureK, soilWaterKgPerM2: nextSoilWaterKgPerM2, snowWaterKgPerM2: nextSnowKgPerM2 },
    runoffKgPerM2, meltedSnowKgPerM2, storedWaterKgPerM2, netWaterKgPerM2, storedHeatJPerM2, netHeatWithSnowJPerM2,
    heatRoundoffBoundJPerM2 }
}
