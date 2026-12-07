import { liftConvectiveParcel, type ConvectiveParcel } from './convectiveParcel'
import { LATENT_HEAT_J_PER_KG, saturationMixingRatioKgPerKg, tetensSaturation,
  WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K, type MoistColumnLayer } from './moistColumn'

export interface ConvectiveRain {
  readonly baseLayer: number
  readonly topLayer: number
  readonly rainfallKgPerM2: number
}

export type KuoSupplyPartition = 'positive-only' | 'signed'

/** Lift a source parcel to find the buoyant cloud layers and their buoyancy profile. */
function findBuoyantCloud(layers: readonly MoistColumnLayer[], parcel: ConvectiveParcel, firstLevel: number,
  dryAirGasConstantJPerKgK: number, specificHeatJPerKgK: number) {
  let baseLayer = -1
  let topLayer = -1
  const buoyancyInKelvin = new Float64Array(layers.length)
  let current = parcel
  for (let level = firstLevel; level >= 0; level--) {
    const environment = layers[level]
    const lifted = liftConvectiveParcel(current, environment.pressurePa, dryAirGasConstantJPerKgK, specificHeatJPerKgK)
    current = lifted
    if (level === firstLevel && !lifted.condensed) return undefined
    if (lifted.temperatureK <= environment.temperatureK) break
    if (baseLayer < 0) baseLayer = level
    topLayer = level
    buoyancyInKelvin[level] = lifted.temperatureK - environment.temperatureK
  }
  return topLayer < 0 ? undefined : { baseLayer, topLayer, buoyancyInKelvin }
}

/** Apply the column moisture-supply closure and return its updated layer fields. */
export function applyKuoConvection(layers: readonly MoistColumnLayer[], layerVaporSupplyKgPerM2: Float64Array,
  dryAirGasConstantJPerKgK: number, specificHeatJPerKgK: number, surface?: ConvectiveParcel, partition?: KuoSupplyPartition) {
  return diagnoseKuoConvection(layers, layerVaporSupplyKgPerM2, dryAirGasConstantJPerKgK, specificHeatJPerKgK, surface, partition).convection
}

/** Compute the Kuo column adjustment and its cloud, heating and rainfall diagnostics. */
export function diagnoseKuoConvection(layers: readonly MoistColumnLayer[], layerVaporSupplyKgPerM2: Float64Array,
  dryAirGasConstantJPerKgK: number, specificHeatJPerKgK: number, surface?: ConvectiveParcel, partition: KuoSupplyPartition = 'positive-only'):
    { convection: Exclude<ReturnType<typeof distributeConvectiveSupply>, 'insufficient-supply' | undefined>; shallowSourceLayer?: never }
    | { convection?: never; shallowSourceLayer?: number } {
  if (layers.length === 0 || layers.length !== layerVaporSupplyKgPerM2.length
    || !Number.isFinite(dryAirGasConstantJPerKgK) || dryAirGasConstantJPerKgK <= 0
    || !Number.isFinite(specificHeatJPerKgK) || specificHeatJPerKgK <= 0
    || layerVaporSupplyKgPerM2.some(value => !Number.isFinite(value))
    || surface && !(surface.specificHumidity >= 0 && surface.specificHumidity < 1)) throw new RangeError('Invalid Kuo column input')
  const dryExponent = dryAirGasConstantJPerKgK / specificHeatJPerKgK
  const molecularMassRatio = dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  const sourceWeights = new Float64Array(layers.length)
  for (let liftLayer = layers.length - 1; liftLayer >= 0; liftLayer--) {
    if (layerVaporSupplyKgPerM2[liftLayer] <= 0) continue
    const { temperatureK, pressurePa, mixingRatioKgPerKg } = layers[liftLayer]
    const parcel = { temperatureK, pressurePa, specificHumidity: mixingRatioKgPerKg / (1 + mixingRatioKgPerKg) }
    const sourceSaturation = tetensSaturation(temperatureK, pressurePa, molecularMassRatio).specificHumidity
    if (surface && liftLayer === layers.length - 1
      && surface.temperatureK * (parcel.pressurePa / surface.pressurePa) ** dryExponent > parcel.temperatureK) {
      const lowestRelativeHumidity = parcel.specificHumidity === 0 ? 0 : Math.min(1, parcel.specificHumidity / sourceSaturation)
      const surfaceParcel = { ...surface, specificHumidity: surface.specificHumidity * lowestRelativeHumidity }
      const surfaceCloud = findBuoyantCloud(layers, surfaceParcel, liftLayer, dryAirGasConstantJPerKgK, specificHeatJPerKgK)
      if (surfaceCloud) {
        const result = distributeConvectiveSupply(layers, layerVaporSupplyKgPerM2, sourceWeights, specificHeatJPerKgK,
          liftLayer, surfaceCloud, partition)
        if (result === 'insufficient-supply') return { shallowSourceLayer: liftLayer }
        if (result) return { convection: result }
      }
    }
    const firstLevel = parcel.specificHumidity > sourceSaturation ? liftLayer : liftLayer - 1
    const atmosphericCloud = findBuoyantCloud(layers, parcel, firstLevel, dryAirGasConstantJPerKgK, specificHeatJPerKgK)
    if (atmosphericCloud && atmosphericCloud.topLayer < liftLayer) {
      const result = distributeConvectiveSupply(layers, layerVaporSupplyKgPerM2, sourceWeights, specificHeatJPerKgK,
        liftLayer, atmosphericCloud, partition)
      if (result === 'insufficient-supply') return { shallowSourceLayer: liftLayer }
      if (result) return { convection: result }
    }
  }
  return {}
}

/** Use the diagnosed cloud buoyancy to partition vapor supply between storage and rain. */
function distributeConvectiveSupply(layers: readonly MoistColumnLayer[], layerVaporSupplyKgPerM2: Float64Array,
  sourceWeights: Float64Array, specificHeatJPerKgK: number, liftLayer: number,
  { baseLayer, topLayer, buoyancyInKelvin }: NonNullable<ReturnType<typeof findBuoyantCloud>>, partition: KuoSupplyPartition) {
  let netSupplyKgPerM2 = 0
  let removableKgPerM2 = 0
  let negativeSupplyKgPerM2 = 0
  for (let level = topLayer; level <= liftLayer; level++) {
    const layer = layers[level]
    const supply = layerVaporSupplyKgPerM2[level]
    netSupplyKgPerM2 += supply
    negativeSupplyKgPerM2 += Math.max(0, -supply)
    sourceWeights[level] = Math.min(Math.max(0, supply), layer.dryAirMassKgPerM2 * layer.mixingRatioKgPerKg)
    removableKgPerM2 += sourceWeights[level]
  }
  if (netSupplyKgPerM2 <= 0) return 'insufficient-supply' as const
  const moistureSupplyKgPerM2 = Math.min(netSupplyKgPerM2, removableKgPerM2)
  if (moistureSupplyKgPerM2 <= 0) return undefined
  const compensationKgPerM2 = partition === 'signed' ? Math.min(negativeSupplyKgPerM2, removableKgPerM2 - moistureSupplyKgPerM2) : 0
  const compensationFraction = compensationKgPerM2 > 0 ? compensationKgPerM2 / negativeSupplyKgPerM2 : 0
  const withdrawalFraction = Math.min(1, (moistureSupplyKgPerM2 + compensationKgPerM2) / removableKgPerM2)

  const deficitWeights = new Float64Array(layers.length)
  const heatWeights = new Float64Array(layers.length)
  let moistAirKgPerM2 = 0
  let relativeHumidityWeightedByMass = 0
  let availableDeficitKgPerM2 = 0
  let totalHeatWeight = 0
  for (let level = topLayer; level <= baseLayer; level++) {
    const layer = layers[level]
    const saturatedMixingRatio = saturationMixingRatioKgPerKg(layer.temperatureK, layer.pressurePa)
    const airKgPerM2 = layer.dryAirMassKgPerM2 * (1 + layer.mixingRatioKgPerKg)
    const specificHumidity = layer.mixingRatioKgPerKg / (1 + layer.mixingRatioKgPerKg)
    const saturatedSpecificHumidity = saturatedMixingRatio / (1 + saturatedMixingRatio)
    moistAirKgPerM2 += airKgPerM2
    relativeHumidityWeightedByMass += airKgPerM2 * (specificHumidity / saturatedSpecificHumidity)
    deficitWeights[level] = layer.dryAirMassKgPerM2 * Math.max(0, saturatedMixingRatio - layer.mixingRatioKgPerKg)
    availableDeficitKgPerM2 += deficitWeights[level]
    heatWeights[level] = layer.dryAirMassKgPerM2 * buoyancyInKelvin[level]
    totalHeatWeight += heatWeights[level]
  }
  const retainedFraction = Math.max(0, 1 - relativeHumidityWeightedByMass / moistAirKgPerM2) ** 3
  const retainedVaporKgPerM2 = Math.min(availableDeficitKgPerM2, moistureSupplyKgPerM2 * retainedFraction)
  const rainfallKgPerM2 = moistureSupplyKgPerM2 - retainedVaporKgPerM2
  const latentHeatingJPerM2 = LATENT_HEAT_J_PER_KG * rainfallKgPerM2
  const warmingK = new Float64Array(layers.length)
  const updated = layers.map((layer, level) => {
    const inSupplyRange = level >= topLayer && level <= liftLayer
    const removedKgPerM2 = inSupplyRange ? sourceWeights[level] * withdrawalFraction : 0
    const compensatedKgPerM2 = inSupplyRange ? Math.max(0, -layerVaporSupplyKgPerM2[level]) * compensationFraction : 0
    const addedKgPerM2 = retainedVaporKgPerM2 > 0 ? retainedVaporKgPerM2 * (deficitWeights[level] / availableDeficitKgPerM2) : 0
    warmingK[level] = latentHeatingJPerM2 * (heatWeights[level] / totalHeatWeight) / (layer.dryAirMassKgPerM2 * specificHeatJPerKgK)
    const mixingRatioKgPerKg = Math.max(0, layer.mixingRatioKgPerKg - removedKgPerM2 / layer.dryAirMassKgPerM2)
      + (addedKgPerM2 + compensatedKgPerM2) / layer.dryAirMassKgPerM2
    return { ...layer, temperatureK: layer.temperatureK + warmingK[level], mixingRatioKgPerKg }
  })
  return { layers: updated, warmingK, baseLayer, topLayer, rainfallKgPerM2, moistureSupplyKgPerM2, retainedVaporKgPerM2, latentHeatingJPerM2 }
}
