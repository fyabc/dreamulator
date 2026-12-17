import { snowFusionHeatJPerKg } from './precipitationPhase.ts'
import { seaIceDensityKgPerM3, seaIceThicknessLimitM } from '../climate-core/seaIcePhysics.ts'

export { seaIceDensityKgPerM3 }

export const seawaterFreezingTemperatureK = 271.25
export const minimumCoveredIceThicknessM = 0.1
const iceSurfaceMeltingTemperatureK = 273.16
const insulatingIceThicknessM = seaIceThicknessLimitM
const iceSpreadThicknessM = 0.5

const fusionHeatJPerKg = 328_000
const iceConductivityWPerMK = 2.03
const snowConductivityWPerMK = 0.31
const snowDensityKgPerM3 = 330
const seawaterDensityKgPerM3 = 1030
const skinHeatCapacityJPerM2K = minimumCoveredIceThicknessM * seaIceDensityKgPerM3 * 2070
const iceLatentHeatJPerM3 = seaIceDensityKgPerM3 * fusionHeatJPerKg

export interface SeaIceColumn {
  readonly temperatureK: number
  readonly thicknessM: number
  readonly skinTemperatureK: number
  readonly snowWaterKgPerM2?: number
  readonly concentration?: number
}

export interface SeaIceShortwaveAlbedo {
  readonly at273K: number
  readonly maximum: number
}

const defaultSeaIceAlbedo = { at273K: 0.5, maximum: 0.7 }

/** Check whether ice is thick enough to use the covered-surface thermodynamics. */
export function seaIceCovered(thicknessM: number) {
  return thicknessM >= minimumCoveredIceThicknessM
}

/** Apply the concentration threshold for the atmosphere's binary ice mask. */
export function seaIceAtmosphereCovered(concentration: number) {
  return concentration >= 0.5
}

/** Update continuous ice concentration from the thickness change. */
export function advanceSeaIceConcentration(concentration: number, previousThicknessM: number, nextThicknessM: number) {
  if (nextThicknessM <= 0) return 0
  const changeM = nextThicknessM - previousThicknessM
  if (changeM >= 0) return concentration + (1 - concentration) * Math.min(1, changeM / iceSpreadThicknessM)
  return concentration * (1 + 0.5 * changeM / previousThicknessM)
}

/** Redistribute the heat used to cap excess ice thickness across the receiving ocean cells. */
export function seaIceCapExchange(thicknessM: Float64Array, landMask: Uint8Array | undefined,
  areaMean: (field: Float64Array) => number) {
  if (!thicknessM.some((depth, point) => !landMask?.[point] && depth > insulatingIceThicknessM)) return undefined
  const overflowM = thicknessM.map((depth, point) => landMask?.[point] ? 0 : Math.max(0, depth - insulatingIceThicknessM))
  const capacityM = thicknessM.map((depth, point) => landMask?.[point] ? 0 : Math.max(0, insulatingIceThicknessM - depth))
  const meanOverflowM = areaMean(overflowM)
  const meanCapacityM = areaMean(capacityM)
  if (meanCapacityM === 0) return undefined
  const meltFraction = Math.min(1, meanCapacityM / meanOverflowM)
  const coolingFraction = Math.min(1, meanOverflowM / meanCapacityM)
  const remainingThicknessM = thicknessM.map((depth, point) => !overflowM[point] ? depth
    : meltFraction === 1 ? insulatingIceThicknessM : depth - meltFraction * overflowM[point])
  return { thicknessM: remainingThicknessM,
    meltJPerM2: thicknessM.map((depth, point) => (depth - remainingThicknessM[point]) * iceLatentHeatJPerM3),
    coolingJPerM2: capacityM.map(depth => depth * coolingFraction * iceLatentHeatJPerM3) }
}

/** Evaluate the temperature-dependent ice albedo up to its optical cap. */
export function seaIceAlbedo(skinTemperatureK: number, optical: SeaIceShortwaveAlbedo = defaultSeaIceAlbedo) {
  return Math.min(optical.maximum, optical.at273K + 0.025 * (273 - skinTemperatureK))
}

/** Check the mixed-layer temperature and ice and snow inventories before stepping. */
export function validateSeaIceColumn({ temperatureK, thicknessM, skinTemperatureK, snowWaterKgPerM2 = 0,
  concentration = Number(seaIceCovered(thicknessM)) }: SeaIceColumn) {
  const freezingK = seawaterFreezingTemperatureK
  if (!(Number.isFinite(temperatureK) && temperatureK >= freezingK
    && Number.isFinite(thicknessM) && thicknessM >= 0 && (thicknessM === 0 || temperatureK === freezingK)
    && Number.isFinite(snowWaterKgPerM2) && snowWaterKgPerM2 >= 0 && (snowWaterKgPerM2 === 0 || thicknessM > 0)
    && concentration >= 0 && concentration <= 1 && (thicknessM > 0 || concentration === 0)
    && (seaIceCovered(thicknessM) ? skinTemperatureK > 0 && skinTemperatureK <= iceSurfaceMeltingTemperatureK
      : skinTemperatureK === temperatureK))) {
    throw new RangeError('Inconsistent liquid temperature, ice thickness, or ice skin temperature')
  }
}

/** Advance ice, snow and slab heat together and report the transfers across their boundaries. */
export function stepSeaIce(column: SeaIceColumn, netHeatJPerM2: number, stepS: number, oceanHeatCapacityJPerM2K: number,
  iceWaterToAtmosphereKgPerM2 = 0, snowfallKgPerM2 = 0, basalCoolingJPerM2 = 0) {
  validateSeaIceColumn(column)
  if (!(stepS > 0 && Number.isFinite(stepS) && Number.isFinite(netHeatJPerM2)
    && oceanHeatCapacityJPerM2K > 0 && Number.isFinite(oceanHeatCapacityJPerM2K)
    && snowfallKgPerM2 >= 0 && Number.isFinite(snowfallKgPerM2) && basalCoolingJPerM2 >= 0 && Number.isFinite(basalCoolingJPerM2))) {
    throw new RangeError('Sea ice requires a finite heat input, heat capacity, and positive time step')
  }
  const freezingK = seawaterFreezingTemperatureK
  const covered = seaIceCovered(column.thicknessM)
  const atmosphereCovered = column.concentration === undefined ? covered : seaIceAtmosphereCovered(column.concentration)
  const iceWaterBefore = column.thicknessM * seaIceDensityKgPerM3
  const snowBefore = column.snowWaterKgPerM2 ?? 0
  if (!(Number.isFinite(iceWaterToAtmosphereKgPerM2) && iceWaterToAtmosphereKgPerM2 <= iceWaterBefore + snowBefore
    && (atmosphereCovered || iceWaterToAtmosphereKgPerM2 === 0))) throw new RangeError('Invalid sea ice vapor exchange')
  const snowVapor = snowBefore > 0 ? Math.min(snowBefore, iceWaterToAtmosphereKgPerM2) : 0
  const iceVapor = iceWaterToAtmosphereKgPerM2 - snowVapor
  const iceWaterAfterVapor = Math.max(0, iceWaterBefore - iceVapor)
  const thicknessAfterVapor = iceVapor === 0 ? column.thicknessM : iceWaterAfterVapor / seaIceDensityKgPerM3
  const retainedSnow = atmosphereCovered && thicknessAfterVapor > 0 ? snowfallKgPerM2 : 0
  let snowWaterKgPerM2 = snowBefore - snowVapor + retainedSnow
  const oldIceSkinAnomalyK = covered ? column.skinTemperatureK - freezingK : 0
  const thermalHeatJPerM2 = netHeatJPerM2 - fusionHeatJPerKg * iceVapor - snowFusionHeatJPerKg * snowVapor
    - snowFusionHeatJPerKg * (snowfallKgPerM2 - retainedSnow)
  const skinEnergyJPerM2 = skinHeatCapacityJPerM2K * oldIceSkinAnomalyK + thermalHeatJPerM2
  let skinAnomalyK = 0
  let surfaceMeltJPerM2 = Math.max(0, skinEnergyJPerM2)
  if (seaIceCovered(thicknessAfterVapor)) {
    const snowDepthM = snowWaterKgPerM2 / snowDensityKgPerM3
    const columnDepthM = thicknessAfterVapor + snowDepthM
    const integratedConductanceJPerM2K = thicknessAfterVapor >= insulatingIceThicknessM ? 0 : stepS
      * (iceConductivityWPerMK * thicknessAfterVapor + snowConductivityWPerMK * snowDepthM) / columnDepthM ** 2
    const coupledHeatCapacityJPerM2K = skinHeatCapacityJPerM2K + integratedConductanceJPerM2K
    const meltAnomalyK = iceSurfaceMeltingTemperatureK - freezingK
    skinAnomalyK = Math.min(meltAnomalyK, skinEnergyJPerM2 / coupledHeatCapacityJPerM2K)
    surfaceMeltJPerM2 = Math.max(0, skinEnergyJPerM2 - meltAnomalyK * coupledHeatCapacityJPerM2K)
  }
  let meltedSnowKgPerM2 = Math.min(snowWaterKgPerM2, surfaceMeltJPerM2 / snowFusionHeatJPerKg)
  snowWaterKgPerM2 -= meltedSnowKgPerM2
  const snowLoadLimit = (seawaterDensityKgPerM3 - seaIceDensityKgPerM3) * thicknessAfterVapor
  const floodedSnowKgPerM2 = Math.max(0, snowWaterKgPerM2 - snowLoadLimit) * seaIceDensityKgPerM3 / seawaterDensityKgPerM3
  snowWaterKgPerM2 -= floodedSnowKgPerM2
  const iceWaterBeforePhase = iceWaterAfterVapor + floodedSnowKgPerM2
  let phaseHeatJPerM2 = skinEnergyJPerM2 - skinHeatCapacityJPerM2K * skinAnomalyK
    - snowFusionHeatJPerKg * meltedSnowKgPerM2 - (snowFusionHeatJPerKg - fusionHeatJPerKg) * floodedSnowKgPerM2
    + oceanHeatCapacityJPerM2K * (column.temperatureK - freezingK) - basalCoolingJPerM2
  if (!seaIceCovered((iceWaterBeforePhase - phaseHeatJPerM2 / fusionHeatJPerKg) / seaIceDensityKgPerM3)) {
    phaseHeatJPerM2 += skinHeatCapacityJPerM2K * skinAnomalyK
    skinAnomalyK = 0
  }
  if (phaseHeatJPerM2 >= iceWaterBeforePhase * fusionHeatJPerKg) {
    phaseHeatJPerM2 -= snowFusionHeatJPerKg * snowWaterKgPerM2
    meltedSnowKgPerM2 += snowWaterKgPerM2
    snowWaterKgPerM2 = 0
  }
  const frozenWaterKgPerM2 = Math.max(-iceWaterBeforePhase, 0 - phaseHeatJPerM2 / fusionHeatJPerKg)
  const thicknessM = (iceWaterBeforePhase + frozenWaterKgPerM2) / seaIceDensityKgPerM3
  const temperatureK = freezingK + (phaseHeatJPerM2 > iceWaterBeforePhase * fusionHeatJPerKg
    ? (phaseHeatJPerM2 - iceWaterBeforePhase * fusionHeatJPerKg) / oceanHeatCapacityJPerM2K : 0)
  const skinTemperatureK = seaIceCovered(thicknessM) ? freezingK + skinAnomalyK : temperatureK
  const state = { temperatureK, thicknessM, skinTemperatureK, snowWaterKgPerM2 }
  validateSeaIceColumn(state)
  const newIceSkinAnomalyK = seaIceCovered(thicknessM) ? skinTemperatureK - freezingK : 0
  const latentHeatJPerM2 = -(thicknessM - column.thicknessM) * seaIceDensityKgPerM3 * fusionHeatJPerKg
    - (snowWaterKgPerM2 - snowBefore) * snowFusionHeatJPerKg
  const netHeatWithSnowfallJPerM2 = netHeatJPerM2 - snowfallKgPerM2 * snowFusionHeatJPerKg - basalCoolingJPerM2
  const storedHeatJPerM2 = (temperatureK - column.temperatureK) * oceanHeatCapacityJPerM2K
    + latentHeatJPerM2 + (newIceSkinAnomalyK - oldIceSkinAnomalyK) * skinHeatCapacityJPerM2K
  const storageRoundoffBoundJPerM2 = 8 * Number.EPSILON * (oceanHeatCapacityJPerM2K * Math.max(temperatureK, column.temperatureK)
    + seaIceDensityKgPerM3 * fusionHeatJPerKg * Math.max(thicknessM, column.thicknessM)
    + snowFusionHeatJPerKg * (snowBefore + snowWaterKgPerM2 + snowfallKgPerM2)
    + skinHeatCapacityJPerM2K * freezingK + Math.abs(netHeatJPerM2) + basalCoolingJPerM2)
  const iceWaterAfter = thicknessM * seaIceDensityKgPerM3
  const iceWaterResidualKgPerM2 = Math.abs(iceWaterAfter - iceWaterBefore - frozenWaterKgPerM2 - floodedSnowKgPerM2 + iceVapor)
  const iceWaterRoundoffBoundKgPerM2 = 8 * Number.EPSILON * (iceWaterAfter + iceWaterBefore
    + Math.abs(frozenWaterKgPerM2) + floodedSnowKgPerM2 + Math.abs(iceVapor))
  const snowResidualKgPerM2 = Math.abs(snowWaterKgPerM2 - snowBefore + snowVapor - retainedSnow + meltedSnowKgPerM2 + floodedSnowKgPerM2)
  const snowRoundoffBoundKgPerM2 = 8 * Number.EPSILON * (snowWaterKgPerM2 + snowBefore + Math.abs(snowVapor)
    + retainedSnow + meltedSnowKgPerM2 + floodedSnowKgPerM2)
  return { ...state, netHeatJPerM2: netHeatWithSnowfallJPerM2, storedHeatJPerM2, storageRoundoffBoundJPerM2, frozenWaterKgPerM2,
    iceWaterResidualKgPerM2, iceWaterRoundoffBoundKgPerM2, snowResidualKgPerM2, snowRoundoffBoundKgPerM2,
    meltedSnowKgPerM2, floodedSnowKgPerM2, snowVapor, retainedSnow }
}
