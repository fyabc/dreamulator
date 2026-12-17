import type { LiquidCloudProfile } from './cloudShortwave.ts'
import type { ConvectiveRain } from './kuoConvection.ts'
import { stockTetensSaturation, TETENS_TEMPERATURE_OFFSET_K, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from './moistColumn.ts'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn.ts'
import type { StockThermalColumn } from './stockRainPhysics.ts'
import { stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics.ts'

const referenceLiquidWaterDensityKgPerM3 = 0.21e-3
const cloudWaterScaleHeightM = 700
const referencePrecipitableWaterKgPerM2 = 1
const secondsPerReferenceDay = 86_400

export interface StockCloudSettings {
  readonly criticalRelativeHumidity: Float64Array
  readonly solarDayS: number
}

interface StockCloudColumn extends StockCloudSettings {
  readonly base: StockThermalColumn
  readonly predicted: StockThermalColumn
  readonly pressurePa: number
  readonly gravityMPerS2: number
  readonly gasConstantJPerKgK: number
  readonly convectiveLayerFlags: Uint8Array
  readonly convectivePrecipitationKgPerM2PerS: number
}

/** Diagnose cloud cover and liquid mass fraction for the next stock radiation step. */
export function diagnoseStockCloud({ base, predicted, pressurePa, gravityMPerS2, gasConstantJPerKgK,
  criticalRelativeHumidity, convectiveLayerFlags, convectivePrecipitationKgPerM2PerS, solarDayS }: StockCloudColumn) {
  if (criticalRelativeHumidity.length !== SIGMA_LAYER_COUNT || criticalRelativeHumidity.some(value => !(value >= 0 && value < 1))
    || convectiveLayerFlags.length !== SIGMA_LAYER_COUNT || convectiveLayerFlags.some(value => value > 2)
    || !(solarDayS > 0 && Number.isFinite(solarDayS))) throw new RangeError('Invalid stock cloud settings')
  const precipitableWaterKgPerM2 = base.specificHumidityKgPerKg.reduceRight((sum, humidity) => sum + humidity * SIGMA_LAYER_WIDTH, 0)
    * pressurePa / gravityMPerS2
  const scaleHeightM = cloudWaterScaleHeightM * Math.log(1 + precipitableWaterKgPerM2 / referencePrecipitableWaterKgPerM2)
  const dailyPrecipitation = convectivePrecipitationKgPerM2PerS * solarDayS
  const convectiveCount = convectiveLayerFlags.reduce((count, flag) => count + Number(flag > 0), 0)
  const columnConvectiveCover = dailyPrecipitation > 0 ? Math.min(0.8, Math.max(0.05, 0.245 + 0.125 * Math.log(dailyPrecipitation))) : 0.05
  const localConvectiveCover = dailyPrecipitation > 0 && convectiveCount > 0 ? 1 - (1 - columnConvectiveCover) ** (1 / convectiveCount) : 0.05
  const layerCloudFraction = new Float64Array(SIGMA_LAYER_COUNT)
  const liquidWaterMassFraction = new Float64Array(SIGMA_LAYER_COUNT)
  const gasRatio = gasConstantJPerKgK / stockWaterVaporGasConstantJPerKgK
  let bottomHeightM = 0
  for (let level = SIGMA_LAYER_COUNT - 1; level >= 0; level--) {
    const sigma = SIGMA_CENTERS[level]
    const pressureAtCenterPa = pressurePa * sigma
    const saturation = stockTetensSaturation(predicted.temperatureK[level], pressureAtCenterPa, gasRatio, 'divide').specificHumidity
    const anvil = convectiveLayerFlags[level] === 2 ? 2 * Math.max(0, columnConvectiveCover - 0.3) : 0
    const convectiveCover = convectiveLayerFlags[level] > 0 ? Math.min(1, localConvectiveCover + anvil) : 0
    const relativeHumidity = predicted.specificHumidityKgPerKg[level] / saturation * (1 - convectiveCover)
    const critical = criticalRelativeHumidity[level]
    const stratiformCover = Math.max(0, (relativeHumidity - critical) / (1 - critical)) ** 2
    const cover = Math.min(1, convectiveCover + stratiformCover)
    layerCloudFraction[level] = cover
    const gasTemperature = gasConstantJPerKgK * base.temperatureK[level]
    const lowerSigma = (level + 1) * SIGMA_LAYER_WIDTH
    const upperSigma = level === 0 ? sigma : level * SIGMA_LAYER_WIDTH
    const layerHeightM = gasTemperature / gravityMPerS2 * Math.log(lowerSigma / upperSigma)
    const centerHeightM = bottomHeightM + 0.5 * layerHeightM
    if (cover > 0 && scaleHeightM > 0) liquidWaterMassFraction[level] = Math.max(1e-9,
      referenceLiquidWaterDensityKgPerM3 * Math.exp(-centerHeightM / scaleHeightM) * gasTemperature / pressureAtCenterPa)
    bottomHeightM += layerHeightM
  }
  return { layerCloudFraction, liquidWaterMassFraction }
}

interface StratiformCloudColumn {
  readonly interfacePressurePa: Float64Array
  readonly layerTemperatureK: Float64Array
  readonly waterVaporMassFraction: Float64Array
  readonly criticalRelativeHumidity: Float64Array
  readonly gravityMPerS2: number
  readonly dryAirGasConstantJPerKgK: number
  readonly stockLiquidWater?: { readonly layerTemperatureK: Float64Array; readonly waterVaporMassFraction: Float64Array }
  readonly convection?: Pick<ConvectiveRain, 'topLayer' | 'baseLayer'> & {
    readonly surfaceRainfallKgPerM2: number
    readonly stepS: number
    readonly rainfallDayS?: number
  }
}

/** Diagnose cloud fractions and liquid water paths from the supplied column humidity and temperature. */
export function diagnoseStratiformCloud({ interfacePressurePa, layerTemperatureK, waterVaporMassFraction,
  criticalRelativeHumidity, gravityMPerS2, dryAirGasConstantJPerKgK, convection, stockLiquidWater }: StratiformCloudColumn): LiquidCloudProfile {
  const count = layerTemperatureK.length
  if (count === 0 || interfacePressurePa.length !== count + 1 || waterVaporMassFraction.length !== count
    || criticalRelativeHumidity.length !== count || !Number.isFinite(interfacePressurePa[0]) || interfacePressurePa[0] < 0
    || !(gravityMPerS2 > 0 && Number.isFinite(gravityMPerS2))
    || !(dryAirGasConstantJPerKgK > 0 && Number.isFinite(dryAirGasConstantJPerKgK))
    || (stockLiquidWater && (stockLiquidWater.layerTemperatureK.length !== count || stockLiquidWater.waterVaporMassFraction.length !== count))) {
    throw new RangeError('Invalid stratiform cloud column')
  }
  let precipitableWaterKgPerM2 = 0
  const layerCloudFraction = new Float64Array(count)
  const inCloudLiquidWaterPathKgPerM2 = new Float64Array(count)
  for (let level = 0; level < count; level++) {
    const pressurePa = interfacePressurePa[level + 1]
    const temperatureK = layerTemperatureK[level]
    const humidity = waterVaporMassFraction[level]
    const critical = criticalRelativeHumidity[level]
    const thicknessPa = pressurePa - interfacePressurePa[level]
    if (!(thicknessPa > 0 && Number.isFinite(pressurePa) && temperatureK > TETENS_TEMPERATURE_OFFSET_K && Number.isFinite(temperatureK)
      && humidity >= 0 && humidity < 1 && critical >= 0 && critical < 1)) {
      throw new RangeError(`Invalid stratiform cloud input in layer ${level}`)
    }
    const liquidTemperature = stockLiquidWater?.layerTemperatureK[level] ?? temperatureK
    const liquidHumidity = stockLiquidWater?.waterVaporMassFraction[level] ?? humidity
    if (!(liquidTemperature > 0 && Number.isFinite(liquidTemperature) && liquidHumidity >= 0 && liquidHumidity < 1)) {
      throw new RangeError(`Invalid cloud liquid water input in layer ${level}`)
    }
    precipitableWaterKgPerM2 += liquidHumidity * thicknessPa / gravityMPerS2
  }
  const scaleHeightM = cloudWaterScaleHeightM * Math.log1p(precipitableWaterKgPerM2 / referencePrecipitableWaterKgPerM2)
  const gasConstantRatio = dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  let convectiveCover = 0
  let columnConvectiveCover = 0
  if (convection) {
    const { topLayer, baseLayer, surfaceRainfallKgPerM2, stepS, rainfallDayS = secondsPerReferenceDay } = convection
    if (!(Number.isInteger(topLayer) && Number.isInteger(baseLayer) && topLayer >= 0 && topLayer <= baseLayer && baseLayer < count
      && stepS > 0 && Number.isFinite(stepS) && rainfallDayS > 0 && Number.isFinite(rainfallDayS)
      && surfaceRainfallKgPerM2 >= 0 && Number.isFinite(surfaceRainfallKgPerM2))) {
      throw new RangeError('Invalid convective cloud input')
    }
    if (surfaceRainfallKgPerM2 === 0) {
      convectiveCover = 0.05
    } else {
      const dailyRainRate = rainfallDayS * surfaceRainfallKgPerM2 / stepS
      columnConvectiveCover = Math.min(0.8, Math.max(0.05, 0.245 + 0.125 * Math.log(dailyRainRate)))
      convectiveCover = -Math.expm1(Math.log1p(-columnConvectiveCover) / (baseLayer - topLayer + 1))
    }
  }
  let bottomHeightM = 0
  for (let level = count - 1; level >= 0; level--) {
    const upperPressurePa = interfacePressurePa[level]
    const lowerPressurePa = interfacePressurePa[level + 1]
    const layerPressurePa = upperPressurePa + (lowerPressurePa - upperPressurePa) / 2
    const temperatureK = layerTemperatureK[level]
    const humidity = waterVaporMassFraction[level]
    const gasConstant = stockLiquidWater ? dryAirGasConstantJPerKgK
      : dryAirGasConstantJPerKgK * (1 - humidity) + WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K * humidity
    const liquidTemperature = stockLiquidWater?.layerTemperatureK[level] ?? temperatureK
    const heightPerLogPressureM = gasConstant * liquidTemperature / gravityMPerS2
    const heightToCenter = stockLiquidWater
      ? 0.5 * (level === 0 ? Math.log(lowerPressurePa / layerPressurePa) : Math.log(lowerPressurePa / upperPressurePa))
      : Math.log(lowerPressurePa / layerPressurePa)
    const layerHeightM = bottomHeightM + heightPerLogPressureM * heightToCenter
    const { specificHumidity: saturationMassFraction } = tetensSaturation(temperatureK, layerPressurePa, gasConstantRatio)
    const relativeHumidity = humidity === 0 ? 0 : Math.min(1, humidity / saturationMassFraction)
    const critical = criticalRelativeHumidity[level]
    const localConvectiveCover = convection && level >= convection.topLayer && level <= convection.baseLayer ? convectiveCover : 0
    const anvilCover = convection && level === convection.topLayer && layerPressurePa < 0.4 * interfacePressurePa[count]
      ? Math.max(0, 2 * (columnConvectiveCover - 0.3)) : 0
    const occupiedCover = Math.min(1, localConvectiveCover + anvilCover)
    const excess = Math.max(0, (relativeHumidity * (1 - occupiedCover) - critical) / (1 - critical))
    layerCloudFraction[level] = Math.min(1, occupiedCover + excess ** 2)
    if (layerCloudFraction[level] > 0 && scaleHeightM > 0) {
      const airDensityKgPerM3 = layerPressurePa / (gasConstant * liquidTemperature)
      const liquidWaterMassFraction = referenceLiquidWaterDensityKgPerM3 * Math.exp(-layerHeightM / scaleHeightM) / airDensityKgPerM3
      const retainedMassFraction = stockLiquidWater ? Math.max(1e-9, liquidWaterMassFraction) : liquidWaterMassFraction
      inCloudLiquidWaterPathKgPerM2[level] = retainedMassFraction * (lowerPressurePa - upperPressurePa) / gravityMPerS2
    }
    if (level > 0) bottomHeightM += heightPerLogPressureM * Math.log(lowerPressurePa / upperPressurePa)
  }
  return { layerCloudFraction, inCloudLiquidWaterPathKgPerM2 }
}
