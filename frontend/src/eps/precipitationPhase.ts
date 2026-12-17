import { LATENT_HEAT_J_PER_KG, tetensSaturation, TRIPLE_POINT_K, type MoistColumnLayer,
  WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K, WATER_VAPOR_HEAT_CAPACITY_J_PER_KG_K } from './moistColumn.ts'

export const snowFusionHeatJPerKg = 333_700
const t21PlaSimEvaporationGamma = 0.01
export const t21PrecipitationEvaporationFraction = t21PlaSimEvaporationGamma / 2

interface FalloutOptions {
  readonly phaseChanges?: boolean
  readonly surfaceTemperatureK?: number
  readonly evaporationFraction?: number
  readonly convectiveCondensateKgPerM2?: Float64Array
  readonly dryAirGasConstantJPerKgK?: number
}

/** Follow condensate through the column and account for phase changes, evaporation and surface fallout. */
export function descendPrecipitation(layers: readonly MoistColumnLayer[], condensateKgPerM2: Float64Array, drySpecificHeatJPerKgK: number,
  { phaseChanges = true, surfaceTemperatureK, evaporationFraction = 0, convectiveCondensateKgPerM2,
    dryAirGasConstantJPerKgK = 287 }: FalloutOptions = {}) {
  if (layers.length !== condensateKgPerM2.length || (convectiveCondensateKgPerM2 && layers.length !== convectiveCondensateKgPerM2.length)
    || (surfaceTemperatureK !== undefined && !(Number.isFinite(surfaceTemperatureK) && surfaceTemperatureK > 0))
    || !(dryAirGasConstantJPerKgK > 0 && Number.isFinite(dryAirGasConstantJPerKgK))
    || !(drySpecificHeatJPerKgK > 0 && Number.isFinite(drySpecificHeatJPerKgK) && evaporationFraction >= 0 && evaporationFraction <= 1)) {
    throw new RangeError('Invalid precipitation column dimensions, heat capacity, or evaporation fraction')
  }
  const warmingK = new Float64Array(layers.length)
  const vaporAddedKgPerM2 = new Float64Array(layers.length)
  const convective = { liquid: 0, solid: 0 }
  const stratiform = { liquid: 0, solid: 0 }
  const streams = [convective, stratiform]
  const gasRatio = dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  let evaporatedKgPerM2 = 0
  for (const [level, layer] of layers.entries()) {
    const produced = condensateKgPerM2[level]
    const convectiveSource = convectiveCondensateKgPerM2?.[level] ?? 0
    const capacityJPerM2K = layer.dryAirMassKgPerM2 * drySpecificHeatJPerKgK
    if (!(produced >= 0 && Number.isFinite(produced) && capacityJPerM2K > 0 && Number.isFinite(capacityJPerM2K)
      && convectiveSource >= 0 && convectiveSource <= produced && layer.temperatureK > 0 && Number.isFinite(layer.temperatureK)
      && layer.mixingRatioKgPerKg >= 0 && Number.isFinite(layer.mixingRatioKgPerKg))) throw new RangeError('Invalid precipitation layer')
    convective.liquid += convectiveSource
    stratiform.liquid += produced - convectiveSource
    const rainKgPerM2 = convective.liquid + stratiform.liquid
    const snowKgPerM2 = convective.solid + stratiform.solid
    const fallingKgPerM2 = rainKgPerM2 + snowKgPerM2
    if (fallingKgPerM2 === 0) continue
    if (phaseChanges) {
      const freezeCapacityKgPerM2 = (TRIPLE_POINT_K - layer.temperatureK) * capacityJPerM2K / snowFusionHeatJPerKg
      const frozen = Math.max(-snowKgPerM2, Math.min(rainKgPerM2, freezeCapacityKgPerM2))
      if (frozen !== 0) {
        for (const stream of streams) {
          const transfer = frozen > 0 ? stream.liquid * (frozen / rainKgPerM2) : stream.solid * (frozen / snowKgPerM2)
          stream.solid += transfer
          stream.liquid -= transfer
        }
      }
      warmingK[level] = frozen * snowFusionHeatJPerKg / capacityJPerM2K
      if (level === layers.length - 1 && surfaceTemperatureK !== undefined) {
        const frozenSurface = surfaceTemperatureK <= TRIPLE_POINT_K
        for (const stream of streams) {
          const transfer = frozenSurface ? stream.liquid : -stream.solid
          stream.liquid -= transfer
          stream.solid += transfer
          warmingK[level] += transfer * snowFusionHeatJPerKg / capacityJPerM2K
        }
      }
    }
    if (evaporationFraction === 0) continue
    const humidity = layer.mixingRatioKgPerKg / (1 + layer.mixingRatioKgPerKg)
    const saturation = tetensSaturation(layer.temperatureK, layer.pressurePa, gasRatio)
    const saturationDeficit = saturation.specificHumidity - humidity
    if (saturationDeficit <= 0) continue
    const moistHeatCapacity = drySpecificHeatJPerKgK * (1 - humidity) + WATER_VAPOR_HEAT_CAPACITY_J_PER_KG_K * humidity
    const bothStreams = convective.liquid + convective.solid > 0 && stratiform.liquid + stratiform.solid > 0
    const fractionPerStream = Math.min(bothStreams ? 0.5 : 1, evaporationFraction)
    for (const stream of streams) {
      const supply = stream.liquid + stream.solid
      if (supply === 0) continue
      const latentHeatJPerKg = LATENT_HEAT_J_PER_KG + snowFusionHeatJPerKg * stream.solid / supply
      const vaporCapacityKgPerM2 = layer.dryAirMassKgPerM2 * saturationDeficit
        / (1 + latentHeatJPerKg * saturation.derivativePerK / moistHeatCapacity)
      const evaporated = Math.min(supply, fractionPerStream * vaporCapacityKgPerM2)
      const survivor = 1 - evaporated / supply
      stream.liquid *= survivor
      stream.solid *= survivor
      evaporatedKgPerM2 += evaporated
      vaporAddedKgPerM2[level] += evaporated
      warmingK[level] -= evaporated * latentHeatJPerKg / capacityJPerM2K
    }
  }
  const rainKgPerM2 = convective.liquid + stratiform.liquid
  const snowKgPerM2 = convective.solid + stratiform.solid
  const convectiveFalloutKgPerM2 = convective.liquid + convective.solid
  const phaseHeatJPerM2 = snowKgPerM2 * snowFusionHeatJPerKg
  return { rainKgPerM2, snowKgPerM2, convectiveFalloutKgPerM2, evaporatedKgPerM2, vaporAddedKgPerM2, warmingK,
    phaseHeatJPerM2, netHeatJPerM2: phaseHeatJPerM2 - evaporatedKgPerM2 * LATENT_HEAT_J_PER_KG }
}
