import { diffuseColumn } from './columnDiffusion'
import { TRIPLE_POINT_K } from './moistColumn'
import { stockSurfaceSaturation, type StockSurfaceSnapshot } from './stockSurfaceExchange'
import { stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg } from './stockThermodynamics'

const soilDepthM = Float64Array.of(0.4, 0.8, 1.6, 3.2, 6.4)
export const stockSoilLayerCount = soilDepthM.length
const skinDepthM = 0.2
const snowDensityKgPerM3 = 330
const snowHeatCapacityJPerM3K = 689_700
const snowConductivityWPerMK = 0.31
const snowDepthLimitM = 1
export const stockLandSnowWaterLimitKgPerM2 = 5000
const fusionHeatJPerKg = stockSublimationHeatJPerKg - stockVaporizationHeatJPerKg

export const stockLandPhysics = { soilDepthM, skinDepthM, snowDensityKgPerM3, snowHeatCapacityJPerM3K,
  snowConductivityWPerMK, snowDepthLimitM, stockLandSnowWaterLimitKgPerM2, fusionHeatJPerKg }

export interface StockLandColumn {
  readonly skinTemperatureK: number
  readonly soilTemperatureK: Float64Array
  readonly snowWaterKgPerM2: number
  readonly soilWaterKgPerM2: number
}

interface StockLandForcing {
  readonly stepS: number
  readonly netHeatWPerM2: number
  readonly evaporationKgPerM2S: number
  readonly totalPrecipitationKgPerM2S: number
  readonly snowfallKgPerM2S: number
}

/** Estimate the effective heat capacity and thermal resistance of snow and near-surface soil. */
function snowSoilProperties(snowWaterKgPerM2: number, soilCapacity: number, soilConductivity: number) {
  const snowDepthM = snowWaterKgPerM2 / snowDensityKgPerM3
  const skinSnowM = Math.min(skinDepthM, snowDepthM)
  const remainingSnowM = Math.min(snowDepthM, snowDepthLimitM) - skinSnowM
  const skinCapacity = skinDepthM ** 2 / (skinSnowM / snowHeatCapacityJPerM3K + (skinDepthM - skinSnowM) / soilCapacity)
  const topSoilResistance = soilDepthM[0] / soilConductivity + remainingSnowM / snowConductivityWPerMK
  const topSoilCapacity = (soilDepthM[0] + remainingSnowM) ** 2
    / (soilDepthM[0] / soilCapacity + remainingSnowM / snowHeatCapacityJPerM3K)
  return { skinCapacity, topSoilResistance, topSoilCapacity }
}

/** Update the land skin, soil temperatures and water stores and close their step budgets. */
export function advanceStockLandColumn(before: StockLandColumn, forcing: StockLandForcing,
  soilWaterCapacityKgPerM2: number, glacierFraction = 0) {
  const { stepS, netHeatWPerM2, evaporationKgPerM2S, totalPrecipitationKgPerM2S, snowfallKgPerM2S } = forcing
  if (!(stepS > 0 && Number.isFinite(stepS)) || before.soilTemperatureK.length !== soilDepthM.length) {
    throw new RangeError('Stock land requires a positive nominal step and five soil temperatures')
  }

  const soilCapacity = 2.4e6 * (1 - glacierFraction) + 2.07e6 * glacierFraction
  const soilConductivity = 1.8 * (1 - glacierFraction) + 2.03 * glacierFraction
  const snowSource = Math.max(0, snowfallKgPerM2S) - (before.snowWaterKgPerM2 > 0 ? evaporationKgPerM2S : 0)
  let snowWaterKgPerM2 = Math.max(0, before.snowWaterKgPerM2 + stepS * snowSource)
  let properties = snowSoilProperties(snowWaterKgPerM2, soilCapacity, soilConductivity)
  let skinSolveCapacity = properties.skinCapacity
  const previousSoilK = before.soilTemperatureK[0]
  /** Solve the skin temperature from heat storage, soil conduction and incident net heat. */
  const skinTemperature = (heatWPerM2: number) => {
    const skinCapacityPerS = properties.skinCapacity / stepS
    const conductance = 2 / properties.topSoilResistance
    return (skinCapacityPerS * before.skinTemperatureK + heatWPerM2 + conductance * previousSoilK)
      / (skinCapacityPerS + conductance)
  }
  let skinTemperatureK = skinTemperature(netHeatWPerM2)
  let soilHeatWPerM2 = 2 * (skinTemperatureK - previousSoilK) / properties.topSoilResistance
  let meltKgPerM2 = 0
  if (snowWaterKgPerM2 > 0 && skinTemperatureK > TRIPLE_POINT_K) {
    skinTemperatureK = TRIPLE_POINT_K
    soilHeatWPerM2 = 2 * (skinTemperatureK - previousSoilK) / properties.topSoilResistance
    const meltHeatWPerM2 = Math.max(0, netHeatWPerM2 - soilHeatWPerM2
      - properties.skinCapacity * (skinTemperatureK - before.skinTemperatureK) / stepS)
    meltKgPerM2 = Math.min(snowWaterKgPerM2, meltHeatWPerM2 * stepS / fusionHeatJPerKg)
    snowWaterKgPerM2 -= meltKgPerM2
    properties = snowSoilProperties(snowWaterKgPerM2, soilCapacity, soilConductivity)
    if (snowWaterKgPerM2 === 0 && meltKgPerM2 > 0) {
      skinSolveCapacity = properties.skinCapacity
      skinTemperatureK = skinTemperature(netHeatWPerM2 - meltKgPerM2 * fusionHeatJPerKg / stepS)
      soilHeatWPerM2 = 2 * (skinTemperatureK - previousSoilK) / properties.topSoilResistance
    }
  }

  const soilCapacityJPerM2K = soilDepthM.map(depthM => depthM * soilCapacity)
  soilCapacityJPerM2K[0] = properties.topSoilCapacity
  const exchange = soilDepthM.slice(1).map((depthM, upper) => 2 * stepS / (depthM / soilConductivity
    + (upper === 0 ? properties.topSoilResistance : soilDepthM[upper] / soilConductivity)))
  const forcedSoilK = before.soilTemperatureK.slice()
  forcedSoilK[0] += stepS * soilHeatWPerM2 / soilCapacityJPerM2K[0]
  const soilTemperatureK = diffuseColumn(forcedSoilK, soilCapacityJPerM2K, exchange)
  let glacierHeatRemovedJPerM2 = 0
  if (glacierFraction > 0.5) soilTemperatureK.forEach((value, layer) => {
    soilTemperatureK[layer] = Math.min(value, TRIPLE_POINT_K)
    glacierHeatRemovedJPerM2 += soilCapacityJPerM2K[layer] * (value - soilTemperatureK[layer])
  })
  const skinAfterSolveK = skinTemperatureK

  if (snowWaterKgPerM2 > stockLandSnowWaterLimitKgPerM2) {
    const excessSnowKgPerM2 = snowWaterKgPerM2 - stockLandSnowWaterLimitKgPerM2
    snowWaterKgPerM2 = stockLandSnowWaterLimitKgPerM2
    meltKgPerM2 += excessSnowKgPerM2
    skinTemperatureK -= excessSnowKgPerM2 * fusionHeatJPerKg / properties.skinCapacity
  }

  const unclampedSoilWater = before.soilWaterKgPerM2 + stepS * (totalPrecipitationKgPerM2S - evaporationKgPerM2S)
    - (snowWaterKgPerM2 - before.snowWaterKgPerM2)
  const runoffKgPerM2 = Math.max(0, unclampedSoilWater - soilWaterCapacityKgPerM2)
  const soilHeatStoredJPerM2 = soilTemperatureK.reduce((sum, value, layer) =>
    sum + soilCapacityJPerM2K[layer] * (value - before.soilTemperatureK[layer]), 0)
  const skinHeatStoredJPerM2 = skinSolveCapacity * (skinAfterSolveK - before.skinTemperatureK)
    + properties.skinCapacity * (skinTemperatureK - skinAfterSolveK)
  const heatResidualJPerM2 = skinHeatStoredJPerM2 + soilHeatStoredJPerM2 + meltKgPerM2 * fusionHeatJPerKg
    + glacierHeatRemovedJPerM2 - netHeatWPerM2 * stepS
  return { column: { skinTemperatureK, soilTemperatureK, snowWaterKgPerM2,
    soilWaterKgPerM2: Math.max(0, Math.min(soilWaterCapacityKgPerM2, unclampedSoilWater)) }, meltKgPerM2, runoffKgPerM2,
  heatResidualJPerM2, glacierHeatRemovedJPerM2 }
}

interface StockLandOptics {
  readonly bare: StockSurfaceSnapshot['albedo']
  readonly coldSnow: StockSurfaceSnapshot['albedo']
  readonly meltingSnow: StockSurfaceSnapshot['albedo']
  readonly meltingGlacier?: StockSurfaceSnapshot['albedo']
}

/** Form the atmospheric land boundary with roughness, humidity, available water and albedo. */
export function stockLandExchange(column: StockLandColumn, surfacePressurePa: number, gasConstantJPerKgK: number,
  soilWaterCapacityKgPerM2: number, roughnessM: number, optics: StockLandOptics,
  { forestFraction = 0, permanentGlacier = false, previousWetness = 0 } = {}): StockSurfaceSnapshot {
  const { bare, coldSnow, meltingSnow, meltingGlacier } = optics
  if (permanentGlacier && !meltingGlacier) throw new RangeError('Stock glaciers require native two-band albedo')
  const snowFraction = column.snowWaterKgPerM2 / (column.snowWaterKgPerM2 + 10)
  const warmth = (column.skinTemperatureK - 263.16) / (TRIPLE_POINT_K - 263.16)
  /** Interpolate between the cold and melting albedos for the current skin temperature. */
  const albedoAtTemperature = (minimum: number, maximum: number) =>
    Math.max(minimum, Math.min(maximum, maximum - (maximum - minimum) * warmth))
  /** Combine snow and solid-ground albedo for one spectral band, with a separate glacier path. */
  const blend = (band: 0 | 1) => {
    if (permanentGlacier && meltingGlacier) return albedoAtTemperature(meltingGlacier[band], coldSnow[band])
    const maximum = (1 - forestFraction) * coldSnow[band] + forestFraction * 0.5 * coldSnow[band]
    const minimum = (1 - forestFraction) * meltingSnow[band] + forestFraction * 0.375 * coldSnow[band]
    return bare[band] + snowFraction * (albedoAtTemperature(minimum, maximum) - bare[band])
  }
  const wetness = permanentGlacier || column.snowWaterKgPerM2 > 0 ? 1
    : soilWaterCapacityKgPerM2 > 0 ? Math.min(1, column.soilWaterKgPerM2 / (0.4 * soilWaterCapacityKgPerM2)) : previousWetness
  const saturationSpecificHumidityKgPerKg = stockSurfaceSaturation(column.skinTemperatureK, surfacePressurePa, gasConstantJPerKgK)
  return { land: true, skinTemperatureK: column.skinTemperatureK, saturationSpecificHumidityKgPerKg, roughnessM, wetness,
    albedo: [blend(0), blend(1)], availableWaterKgPerM2: column.soilWaterKgPerM2 }
}
