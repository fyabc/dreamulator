import { iceFusionHeatJPerM3, referenceMixedLayerHeatCapacityJm2K, seaIceSpreadThicknessM,
  seaIceThicknessLimitM } from './seaIcePhysics.ts'
import { minimumCoveredIceThicknessM, seaIceAlbedo, seawaterFreezingTemperatureK } from '../eps/seaIce.ts'

export const rotationMixedLayerHeatCapacityJm2K = referenceMixedLayerHeatCapacityJm2K

const iceSurfaceCapacityJm2K = minimumCoveredIceThicknessM * 920 * 2070
const iceConductivityWmK = 2.03
const freezeK = seawaterFreezingTemperatureK
const seaIceOptics = { at273K: .45, maximum: .75 }

export interface RotationSeaIceState {
  liquidK: number
  skinK: number
  thicknessM: number
}

export function rotationIceSurfaceAlbedo(skinK: number) {
  return seaIceAlbedo(skinK, seaIceOptics)
}

export function rotationIceAlbedoOffset(state: RotationSeaIceState) {
  const coverage = Math.min(1, state.thicknessM / seaIceSpreadThicknessM)
  return coverage * (rotationIceSurfaceAlbedo(state.skinK) - .1)
}

/** Temperature seen by the bulk heat exchange when both ocean surfaces are exposed. */
export function rotationMosaicSkinK(state: RotationSeaIceState) {
  const cover = Math.min(1, state.thicknessM / seaIceSpreadThicknessM)
  return state.liquidK + cover * (state.skinK - state.liquidK)
}

/** Linearize the area-weighted skin temperature, including the change in ice area. */
export function rotationMosaicSkinSlope(state: RotationSeaIceState, iceSkinSlopeKPerWm2: number, seconds: number) {
  if (state.thicknessM === 0 || state.thicknessM >= seaIceSpreadThicknessM) return iceSkinSlopeKPerWm2
  const cover = state.thicknessM / seaIceSpreadThicknessM
  const thicknessSlope = (iceSurfaceCapacityJm2K * iceSkinSlopeKPerWm2 - seconds) / iceFusionHeatJPerM3
  return cover * iceSkinSlopeKPerWm2 + thicknessSlope * (state.skinK - state.liquidK) / seaIceSpreadThicknessM
}

export function rotationOceanEnthalpy(state: RotationSeaIceState) {
  return rotationMixedLayerHeatCapacityJm2K * (state.liquidK - freezeK)
    - iceFusionHeatJPerM3 * state.thicknessM
    + (state.thicknessM > 0 ? iceSurfaceCapacityJm2K * (state.skinK - freezeK) : 0)
}

export function rotationIceFromEnthalpy(energyJm2: number, iceSkinK = freezeK): RotationSeaIceState {
  if (energyJm2 >= 0) {
    const liquidK = freezeK + energyJm2 / rotationMixedLayerHeatCapacityJm2K
    return { liquidK, skinK: liquidK, thicknessM: 0 }
  }
  // A cold skin stores part of the deficit. The remaining energy is fusion heat.
  const skinK = Math.min(freezeK, Math.max(iceSkinK, freezeK + energyJm2 / (2 * iceSurfaceCapacityJm2K)))
  return { liquidK: freezeK, skinK,
    thicknessM: (-energyJm2 + iceSurfaceCapacityJm2K * (skinK - freezeK)) / iceFusionHeatJPerM3 }
}

/** Implicit skin and fusion response to a prescribed net downward ocean heat flux. */
export function createRotationIceResponse(previous: RotationSeaIceState, seconds: number) {
  const previousEnthalpy = rotationOceanEnthalpy(previous)
  const covered = previous.thicknessM > 0
  // Use EPS's thin-ice and insulated-thick-ice limits. Let the basal exchange
  // approach zero continuously as the ice reaches the insulating thickness.
  const conductance = iceConductivityWmK * Math.max(0,
    1 / Math.max(previous.thicknessM, minimumCoveredIceThicknessM) - 1 / seaIceThicknessLimitM)
  const inertia = iceSurfaceCapacityJm2K + seconds * conductance
  const skinEnergy = covered ? iceSurfaceCapacityJm2K * (previous.skinK - freezeK) : previousEnthalpy

  return (fluxWm2: number) => {
    const energy = previousEnthalpy + seconds * fluxWm2
    const open = energy >= 0
    const coldSkinEnergy = skinEnergy + seconds * fluxWm2
    const state = rotationIceFromEnthalpy(energy, freezeK + Math.min(0, coldSkinEnergy) / inertia)
    const skinSlopeKPerWm2 = open ? seconds / rotationMixedLayerHeatCapacityJm2K
      : coldSkinEnergy >= 0 ? 0 : state.skinK === freezeK + coldSkinEnergy / inertia
        ? seconds / inertia : seconds / (2 * iceSurfaceCapacityJm2K)
    return { state, skinSlopeKPerWm2, residualWm2: (rotationOceanEnthalpy(state) - energy) / seconds }
  }
}
