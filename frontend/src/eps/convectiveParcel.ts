import { LATENT_HEAT_J_PER_KG, tetensSaturation, TRIPLE_POINT_K, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K,
  WATER_VAPOR_HEAT_CAPACITY_J_PER_KG_K } from './moistColumn'

const LATENT_HEAT_OF_FUSION_J_PER_KG = 334_000

export interface ConvectiveParcel {
  readonly temperatureK: number
  readonly pressurePa: number
  readonly specificHumidity: number
}

/** Lift a parcel to a lower pressure and account for condensation and latent warming. */
export function liftConvectiveParcel(parcel: ConvectiveParcel, pressurePa: number, dryAirGasConstantJPerKgK: number,
  dryAirHeatCapacityJPerKgK: number) {
  if (!(pressurePa > 0 && parcel.pressurePa >= pressurePa && Number.isFinite(parcel.pressurePa)
    && parcel.specificHumidity >= 0 && parcel.specificHumidity < 1)) throw new RangeError('Invalid convective parcel ascent')
  const dryExponent = dryAirGasConstantJPerKgK / dryAirHeatCapacityJPerKgK
  let temperatureK = parcel.temperatureK * (pressurePa / parcel.pressurePa) ** dryExponent
  let specificHumidity = parcel.specificHumidity
  for (let iteration = 0; iteration < 2; iteration++) {
    const saturation = tetensSaturation(temperatureK, pressurePa, dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
    if (iteration === 0 && specificHumidity <= saturation.specificHumidity) break
    const heatCapacity = dryAirHeatCapacityJPerKgK * (1 - specificHumidity) + WATER_VAPOR_HEAT_CAPACITY_J_PER_KG_K * specificHumidity
    const latentHeat = LATENT_HEAT_J_PER_KG + (temperatureK < TRIPLE_POINT_K ? LATENT_HEAT_OF_FUSION_J_PER_KG : 0)
    const warmingPerCondensate = latentHeat / heatCapacity
    const correction = (specificHumidity - saturation.specificHumidity) / (1 + warmingPerCondensate * saturation.derivativePerK)
    const condensed = Math.max(specificHumidity - parcel.specificHumidity, correction)
    specificHumidity -= condensed
    temperatureK += warmingPerCondensate * condensed
  }
  return { pressurePa, temperatureK, specificHumidity, condensed: specificHumidity < parcel.specificHumidity }
}
