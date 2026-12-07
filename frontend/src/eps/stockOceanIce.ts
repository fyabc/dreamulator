import { TRIPLE_POINT_K } from './moistColumn'
import { snowFusionHeatJPerKg } from './precipitationPhase'
import { minimumCoveredIceThicknessM, seaIceDensityKgPerM3, seawaterFreezingTemperatureK } from './seaIce'
import { slabHeatCapacityJPerM2K } from './slabOcean'

const seawaterDensityKgPerM3 = 1030
const densityContrastKgPerM3 = seawaterDensityKgPerM3 - seaIceDensityKgPerM3
const iceConductivityWPerMK = 2.03
const snowConductivityWPerMK = 0.31
const snowDensityKgPerM3 = 330
const iceFusionHeatJPerM3 = 328_000 * seaIceDensityKgPerM3
const skinHeatCapacityJPerM2K = minimumCoveredIceThicknessM * seaIceDensityKgPerM3 * 2070
const maximumIceThicknessM = 9
const smallestIceThicknessM = 1e-9
const exposedIceFraction = 0.5
const spreadIceThicknessM = 0.5

export const stockOceanIcePhysics = {
  densityContrastKgPerM3, seawaterDensityKgPerM3, seaIceDensityKgPerM3, snowDensityKgPerM3, snowFusionHeatJPerKg,
  iceConductivityWPerMK, snowConductivityWPerMK, iceFusionHeatJPerM3, skinHeatCapacityJPerM2K,
  maximumIceThicknessM, smallestIceThicknessM, exposedIceFraction, spreadIceThicknessM, minimumCoveredIceThicknessM,
  seawaterFreezingTemperatureK, snowMeltOffsetK: TRIPLE_POINT_K - seawaterFreezingTemperatureK,
}

export interface StockOceanIceState {
  readonly skinTemperatureK: Float64Array
  readonly mixedLayerTemperatureK: Float64Array
  readonly thicknessM: Float64Array
  readonly compactness: Float64Array
  readonly atmosphereIceFraction: Float64Array
  readonly snowWaterKgPerM2: Float64Array
  readonly pendingHeatToIceWPerM2: Float64Array
}

export interface StockOceanIceConfig {
  readonly landMask: Uint8Array
  readonly weights: Float64Array
  readonly mixedLayerDepthM: Float64Array
  readonly iceStepS: number
  readonly oceanStepS: number
}

export interface StockOceanIceForcing {
  readonly netSurfaceHeatWPerM2: Float64Array
  readonly snowfallKgPerM2PerS: Float64Array
}

/** Update continuous ice compactness from the change in ice thickness. */
function advanceCompactness(before: number, oldThicknessM: number, thicknessM: number) {
  if (thicknessM === 0) return 0
  const changeM = thicknessM - oldThicknessM
  return changeM >= 0 ? Math.min(1, before + (1 - before) * changeM / spreadIceThicknessM)
    : Math.max(0, before + before * changeM / (2 * oldThicknessM))
}

/** Update one ice column's thickness, surface temperature and snow and return its ocean heat flux. */
function advanceIceColumn(state: StockOceanIceState, forcing: StockOceanIceForcing, point: number, stepS: number) {
  const freezingK = seawaterFreezingTemperatureK
  const oceanK = state.mixedLayerTemperatureK[point]
  const oldThicknessM = state.thicknessM[point]
  const airHeatWPerM2 = forcing.netSurfaceHeatWPerM2[point]
  const snowOntoIce = state.atmosphereIceFraction[point] >= exposedIceFraction
  const snowfallRate = forcing.snowfallKgPerM2PerS[point]
  const snowfallKgPerM2 = (snowOntoIce ? snowfallRate : Math.max(0, snowfallRate)) * stepS
  let snowKgPerM2 = state.snowWaterKgPerM2[point] + (snowOntoIce ? snowfallKgPerM2 : 0)
  let skinTemperatureK = oceanK
  let skinHeatStorageWPerM2 = 0
  let conductiveHeatWPerM2 = airHeatWPerM2
  let conductiveCorrectionWPerM2 = 0
  let surfaceMeltWPerM2 = oldThicknessM > 0 ? airHeatWPerM2 : 0
  if (oldThicknessM >= minimumCoveredIceThicknessM) {
    const snowDepthM = snowKgPerM2 / snowDensityKgPerM3
    const resistanceInverse = oldThicknessM >= maximumIceThicknessM ? 0
      : (iceConductivityWPerMK * oldThicknessM + snowConductivityWPerMK * snowDepthM) / (oldThicknessM + snowDepthM) ** 2
    const oldSkinK = Math.min(TRIPLE_POINT_K, state.skinTemperatureK[point])
    const inertiaWPerM2K = skinHeatCapacityJPerM2K / stepS
    const implicitSkinK = (inertiaWPerM2K * oldSkinK + airHeatWPerM2 + resistanceInverse * oceanK)
      / (inertiaWPerM2K + resistanceInverse)
    skinTemperatureK = Math.min(implicitSkinK, TRIPLE_POINT_K)
    skinHeatStorageWPerM2 = inertiaWPerM2K * (skinTemperatureK - oldSkinK)
    conductiveHeatWPerM2 = resistanceInverse * (skinTemperatureK - oceanK)
    conductiveCorrectionWPerM2 = resistanceInverse * (freezingK - oceanK)
    surfaceMeltWPerM2 = implicitSkinK > TRIPLE_POINT_K ? airHeatWPerM2 - conductiveHeatWPerM2 - skinHeatStorageWPerM2 : 0
  }

  let snowMeltKgPerM2 = snowOntoIce ? 0 : snowfallKgPerM2
  conductiveHeatWPerM2 -= snowMeltKgPerM2 * snowFusionHeatJPerKg / stepS
  if (oldThicknessM > 0) {
    const snowMeltDemandWPerM2 = snowKgPerM2 * snowFusionHeatJPerKg / stepS
    let residualMeltWPerM2 = surfaceMeltWPerM2
    if (surfaceMeltWPerM2 > snowMeltDemandWPerM2) {
      snowMeltKgPerM2 += snowKgPerM2
      snowKgPerM2 = 0
      residualMeltWPerM2 -= snowMeltDemandWPerM2
    } else if (surfaceMeltWPerM2 > 0 && snowKgPerM2 > 0) {
      const meltedSnowKgPerM2 = surfaceMeltWPerM2 * stepS / snowFusionHeatJPerKg
      snowMeltKgPerM2 += meltedSnowKgPerM2
      snowKgPerM2 -= meltedSnowKgPerM2
      residualMeltWPerM2 = 0
    }
    conductiveHeatWPerM2 += residualMeltWPerM2
  } else {
    conductiveHeatWPerM2 -= snowKgPerM2 * snowFusionHeatJPerKg / stepS
    snowMeltKgPerM2 += snowKgPerM2
    snowKgPerM2 = 0
  }

  const floodedSnowKgPerM2 = Math.max(0, snowKgPerM2 - densityContrastKgPerM3 * oldThicknessM)
    * seaIceDensityKgPerM3 / seawaterDensityKgPerM3
  const floodedSnowHeatWPerM2 = floodedSnowKgPerM2 * snowFusionHeatJPerKg / stepS
  snowKgPerM2 -= floodedSnowKgPerM2
  snowMeltKgPerM2 += floodedSnowKgPerM2
  let heatToOceanWPerM2 = conductiveHeatWPerM2 + state.pendingHeatToIceWPerM2[point]
  let thicknessM = oldThicknessM
  if (oceanK <= freezingK || oldThicknessM > 0) {
    thicknessM -= (heatToOceanWPerM2 - floodedSnowHeatWPerM2 - conductiveCorrectionWPerM2) * stepS / iceFusionHeatJPerM3
    heatToOceanWPerM2 = conductiveCorrectionWPerM2
  }
  if (thicknessM <= 0) heatToOceanWPerM2 -= thicknessM * iceFusionHeatJPerM3 / stepS
  const cutoffIceHeatJPerM2 = Math.max(0, thicknessM < smallestIceThicknessM ? thicknessM : 0) * iceFusionHeatJPerM3
  if (thicknessM < smallestIceThicknessM) thicknessM = 0
  const compactness = advanceCompactness(state.compactness[point], oldThicknessM, thicknessM)
  const excessIceHeatWPerM2 = Math.max(0, thicknessM - maximumIceThicknessM) * iceFusionHeatJPerM3 / stepS
  return { skinTemperatureK, thicknessM: Math.min(thicknessM, maximumIceThicknessM), compactness,
    atmosphereIceFraction: Number(compactness >= exposedIceFraction), snowKgPerM2, heatToOceanWPerM2, excessIceHeatWPerM2,
    snowfallKgPerM2, snowMeltKgPerM2, floodedSnowKgPerM2, skinHeatStorageWPerM2, cutoffIceHeatJPerM2,
    thinIceAdditionalHeatJPerM2: oldThicknessM > 0 && oldThicknessM < minimumCoveredIceThicknessM ? airHeatWPerM2 * stepS : 0 }
}

/** Update one mixed ocean layer and retain the freezing or melting residual for the next ice step. */
function advanceOceanColumn(previousK: number, thicknessM: number, surfaceHeatWPerM2: number, capacityJPerM2K: number, stepS: number) {
  const freezingK = seawaterFreezingTemperatureK
  const stepCapacity = capacityJPerM2K / stepS
  if (thicknessM > 0 || previousK < freezingK) {
    return { temperatureK: freezingK, pendingHeatToIceWPerM2: surfaceHeatWPerM2 + (previousK - freezingK) * stepCapacity }
  }
  return { temperatureK: previousK + surfaceHeatWPerM2 / stepCapacity, pendingHeatToIceWPerM2: 0 }
}

/** Build the reference mixed-layer thermodynamics for the specified ocean cells. */
export function createStockOceanIce(config: StockOceanIceConfig) {
  const { landMask, weights, mixedLayerDepthM, iceStepS, oceanStepS } = config
  const points = landMask.length
  const ocean = Array.from(landMask.keys()).filter(point => landMask[point] === 0)
  if (!(iceStepS > 0 && oceanStepS > 0 && Number.isFinite(iceStepS) && Number.isFinite(oceanStepS))
    || weights.length !== points || mixedLayerDepthM.length !== points || landMask.some(value => value !== 0 && value !== 1)
    || ocean.some(point => !(weights[point] > 0 && Number.isFinite(weights[point])
      && mixedLayerDepthM[point] > 0 && Number.isFinite(mixedLayerDepthM[point])))) {
    throw new RangeError('Invalid stock mixed-layer geometry or component clock')
  }
  const capacity = mixedLayerDepthM.map(slabHeatCapacityJPerM2K)

  /** Advance ice and ocean columns, redistribute ice-cap heat and diagnose the coupled budgets. */
  function advance(before: StockOceanIceState, forcing: StockOceanIceForcing) {
    if ([...Object.values(before), ...Object.values(forcing)].some(values => values.length !== points)) {
      throw new RangeError('Stock ocean and ice fields must cover the surface grid')
    }
    const state = { skinTemperatureK: before.skinTemperatureK.slice(), mixedLayerTemperatureK: before.mixedLayerTemperatureK.slice(),
      thicknessM: before.thicknessM.slice(), compactness: before.compactness.slice(), atmosphereIceFraction: before.atmosphereIceFraction.slice(),
      snowWaterKgPerM2: before.snowWaterKgPerM2.slice(), pendingHeatToIceWPerM2: before.pendingHeatToIceWPerM2.slice() }
    /** Allocate one zeroed grid buffer for an ice or ocean diagnostic. */
    const field = () => new Float64Array(points)
    const oceanHeatWPerM2 = field(), limitedIceHeatWPerM2 = field(), snowMeltKgPerM2 = field(), floodedSnowKgPerM2 = field(), skinHeatStorageWPerM2 = field()
    const cutoffIceHeatJPerM2 = field(), thinIceAdditionalHeatJPerM2 = field(), snowfallKgPerM2 = field()
    let totalExcessHeat = 0
    let totalReceivingCapacity = 0
    for (const point of ocean) {
      const ice = advanceIceColumn(before, forcing, point, iceStepS)
      state.skinTemperatureK[point] = ice.skinTemperatureK
      state.thicknessM[point] = ice.thicknessM
      state.compactness[point] = ice.compactness
      state.atmosphereIceFraction[point] = ice.atmosphereIceFraction
      state.snowWaterKgPerM2[point] = ice.snowKgPerM2
      oceanHeatWPerM2[point] = ice.heatToOceanWPerM2
      snowfallKgPerM2[point] = ice.snowfallKgPerM2
      snowMeltKgPerM2[point] = ice.snowMeltKgPerM2
      floodedSnowKgPerM2[point] = ice.floodedSnowKgPerM2
      skinHeatStorageWPerM2[point] = ice.skinHeatStorageWPerM2
      limitedIceHeatWPerM2[point] = ice.excessIceHeatWPerM2
      cutoffIceHeatJPerM2[point] = ice.cutoffIceHeatJPerM2
      thinIceAdditionalHeatJPerM2[point] = ice.thinIceAdditionalHeatJPerM2
      totalExcessHeat += weights[point] * ice.excessIceHeatWPerM2
      totalReceivingCapacity += weights[point] * (maximumIceThicknessM - ice.thicknessM) * iceFusionHeatJPerM3 / iceStepS
    }
    const redistributedFraction = totalReceivingCapacity > 0 ? Math.min(1, totalExcessHeat / totalReceivingCapacity) : 0
    let maximumMixedLayerHeatResidualJPerM2 = 0
    let maximumIceHeatResidualJPerM2 = 0
    let maximumIceSnowResidualKgPerM2 = 0
    for (const point of ocean) {
      const transferredHeatWPerM2 = redistributedFraction * (maximumIceThicknessM - state.thicknessM[point]) * iceFusionHeatJPerM3 / iceStepS
      limitedIceHeatWPerM2[point] -= transferredHeatWPerM2
      oceanHeatWPerM2[point] -= transferredHeatWPerM2
      if (state.thicknessM[point] === 0 && state.snowWaterKgPerM2[point] > 0) {
        const meltedSnowKgPerM2 = state.snowWaterKgPerM2[point]
        snowMeltKgPerM2[point] += meltedSnowKgPerM2
        oceanHeatWPerM2[point] -= meltedSnowKgPerM2 * snowFusionHeatJPerKg / iceStepS
        state.snowWaterKgPerM2[point] = 0
      }
      const snowResidual = state.snowWaterKgPerM2[point] - before.snowWaterKgPerM2[point] + snowMeltKgPerM2[point] - snowfallKgPerM2[point]
      const iceHeatResidual = (skinHeatStorageWPerM2[point] + oceanHeatWPerM2[point] - limitedIceHeatWPerM2[point]
        - forcing.netSurfaceHeatWPerM2[point] - before.pendingHeatToIceWPerM2[point]) * iceStepS
        + snowMeltKgPerM2[point] * snowFusionHeatJPerKg - (state.thicknessM[point] - before.thicknessM[point]) * iceFusionHeatJPerM3
        - thinIceAdditionalHeatJPerM2[point] - cutoffIceHeatJPerM2[point]
      maximumIceHeatResidualJPerM2 = Math.max(maximumIceHeatResidualJPerM2, Math.abs(iceHeatResidual))
      maximumIceSnowResidualKgPerM2 = Math.max(maximumIceSnowResidualKgPerM2, Math.abs(snowResidual))
      const mixed = advanceOceanColumn(before.mixedLayerTemperatureK[point], state.thicknessM[point], oceanHeatWPerM2[point], capacity[point], oceanStepS)
      state.mixedLayerTemperatureK[point] = mixed.temperatureK
      state.pendingHeatToIceWPerM2[point] = mixed.pendingHeatToIceWPerM2
      const heatResidualJPerM2 = capacity[point] * (mixed.temperatureK - before.mixedLayerTemperatureK[point])
        + oceanStepS * (mixed.pendingHeatToIceWPerM2 - oceanHeatWPerM2[point])
      maximumMixedLayerHeatResidualJPerM2 = Math.max(maximumMixedLayerHeatResidualJPerM2, Math.abs(heatResidualJPerM2))
    }
    return { state, oceanHeatWPerM2, limitedIceHeatWPerM2, snowMeltKgPerM2, floodedSnowKgPerM2, skinHeatStorageWPerM2,
      maximumMixedLayerHeatResidualJPerM2, maximumIceHeatResidualJPerM2, maximumIceSnowResidualKgPerM2,
      cutoffIceHeatJPerM2, thinIceAdditionalHeatJPerM2 }
  }

  return { advance }
}
