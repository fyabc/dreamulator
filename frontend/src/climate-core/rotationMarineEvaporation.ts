import { LATENT_HEAT_J_PER_KG, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from '../eps/moistColumn.ts'
import { stockUnstableOceanScalarSpeed } from '../eps/stockBoundaryLayer.ts'

const dryAirGasConstant = 287
const airHeatCapacity = 1004
const neutralVaporTransfer = 0.0013
const referenceMarineWindMs = 7
const referenceMarineRh = 0.8
const seawaterFreezingK = 271.35
const freshwaterFreezingK = 273.15
const thawRangeK = freshwaterFreezingK - seawaterFreezingK
// Sensible and latent fractions in the terrestrial surface exchange prior.
const referenceLatentShare = 80 / (17 + 80)
// Wild et al. estimate 38 W/m² of latent and 32 W/m² of sensible heat over land.
const referenceLandLatentShare = 38 / (38 + 32)

function waterThawPosition(surfaceK: number) {
  return Math.max(0, Math.min(1, (surfaceK - seawaterFreezingK) / thawRangeK))
}

function openWaterArea(oceanFraction: number, thaw: number) {
  return oceanFraction * thaw ** 2 * (3 - 2 * thaw)
}

/** Temperature derivative of the open-area factor in the current marine latent flux. */
export function rotationMarineThawLatentSlopeWm2K(surfaceK: number, latentWm2: number) {
  const thaw = waterThawPosition(surfaceK)
  if (thaw <= 0 || thaw >= 1) return 0
  return latentWm2 * 6 * (1 - thaw) / (thawRangeK * thaw * (3 - 2 * thaw))
}

/** Diagnose stationary ice coverage using the same freeze transition as marine evaporation. */
export function rotationSteadyIceArea(landFraction: Float64Array, surfaceK: Float64Array) {
  return landFraction.map((land, i) => (1 - land) * (1 - openWaterArea(1, waterThawPosition(surfaceK[i]))))
}

/** Additional sensible heat transferred from unfrozen water by unstable buoyancy. */
export function rotationOpenWaterFreeConvectionWm2(surfaceK: number, nearSurfaceAirK: number,
  pressurePa: number, liquidAreaFraction: number) {
  const unstableK = surfaceK - nearSurfaceAirK
  if (unstableK <= 0 || liquidAreaFraction === 0) return 0
  const neutralSpeed = neutralVaporTransfer * referenceMarineWindMs
  const speedIncrease = stockUnstableOceanScalarSpeed(neutralSpeed, unstableK) - neutralSpeed
  return liquidAreaFraction * (pressurePa / (dryAirGasConstant * surfaceK)) * airHeatCapacity * unstableK * speedIncrease
}

/** Keep a Newton step from skipping the change in flux as marine water thaws. */
export function limitMarineThawStep(surfaceK: number, nextK: number) {
  if (Math.max(surfaceK, nextK) <= seawaterFreezingK || Math.min(surfaceK, nextK) >= freshwaterFreezingK
    || surfaceK === nextK) return 1
  const freeDistanceK = nextK > surfaceK
    ? Math.max(0, seawaterFreezingK - surfaceK) : Math.max(0, surfaceK - freshwaterFreezingK)
  return Math.min(1, (freeDistanceK + thawRangeK / 2) / Math.abs(nextK - surfaceK))
}

/** Replace the marine part of the aggregate exchange with buoyancy-neutral bulk evaporation. */
export function createRotationMarineEvaporation(surfacePressurePa: number, referenceSkinK: number,
  combinedExchangeWm2K: number, separateLandSensibleHeat = false) {
  const density = surfacePressurePa / (dryAirGasConstant * referenceSkinK)
  const massConductance = density * neutralVaporTransfer * referenceMarineWindMs
  const sensibleExchange = (1 - referenceLatentShare) * combinedExchangeWm2K
  // Transfer the sensible temperature drop to a near-surface proxy before
  // calculating humidity. The model's column temperature is an emission state.
  const surfaceAirCoupling = sensibleExchange / (massConductance * airHeatCapacity)
  const gasRatio = dryAirGasConstant / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K
  const saturation = (kelvin: number) => tetensSaturation(kelvin, surfacePressurePa, gasRatio)

  return (surfaceK: number, columnK: number, oceanFraction: number, relativeHumidity = referenceMarineRh) => {
    const differenceK = surfaceK - columnK
    const landLatentShare = separateLandSensibleHeat ? (1 - oceanFraction) * referenceLandLatentShare : 0
    const exchangeWm2K = combinedExchangeWm2K * (1 - oceanFraction * referenceLatentShare - landLatentShare)
    const nearSurfaceK = surfaceK - surfaceAirCoupling * differenceK
    if (oceanFraction <= 0 || surfaceK <= seawaterFreezingK) {
      return { upwardWm2: exchangeWm2K * differenceK, latentWm2: 0, humidityLossWm2: 0,
        surfaceSlope: exchangeWm2K, airSlope: -exchangeWm2K, nearSurfaceK, sensibleWm2K: exchangeWm2K }
    }
    const thaw = waterThawPosition(surfaceK)
    const openWater = openWaterArea(oceanFraction, thaw)
    const openWaterSlope = oceanFraction * 6 * thaw * (1 - thaw) / thawRangeK
    const skin = saturation(surfaceK)
    const air = saturation(nearSurfaceK)
    const deficit = skin.specificHumidity - relativeHumidity * air.specificHumidity
    const latentScale = massConductance * LATENT_HEAT_J_PER_KG
    const latentWm2 = latentScale * Math.max(0, deficit)
    const latentSurfaceSlope = deficit > 0 ? latentScale * (skin.derivativePerK
      - relativeHumidity * air.derivativePerK * (1 - surfaceAirCoupling)) : 0
    const latentAirSlope = deficit > 0
      ? -latentScale * relativeHumidity * air.derivativePerK * surfaceAirCoupling : 0
    return {
      upwardWm2: exchangeWm2K * differenceK + openWater * latentWm2,
      latentWm2: openWater * latentWm2,
      humidityLossWm2: openWater * latentScale * air.specificHumidity,
      surfaceSlope: exchangeWm2K + openWater * latentSurfaceSlope + openWaterSlope * latentWm2,
      airSlope: -exchangeWm2K + openWater * latentAirSlope,
      nearSurfaceK,
      sensibleWm2K: exchangeWm2K,
    }
  }
}
