import { tetensSaturation } from './moistColumn'
import type { StockSurface } from './stockBoundaryLayer'
import { stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'

export interface StockSurfaceSnapshot extends Omit<StockSurface, 'pressurePa'> {
  readonly albedo: readonly [visible: number, nearInfrared: number]
}

/** Field-major GPU surface data shared with the next column update. */
export interface StockGpuSurfaceView {
  readonly buffer: GPUBuffer
  readonly offsetBytes: number
}

type SurfaceAirConstants = {
  readonly gravityMPerS2: number
  readonly gasConstantJPerKgK: number
}

interface StockOceanOptics {
  readonly openWater: StockSurfaceSnapshot['albedo']
  readonly iceAt273K: StockSurfaceSnapshot['albedo']
  readonly maximumIce: StockSurfaceSnapshot['albedo']
}

/** Compute boundary saturation specific humidity from skin temperature and surface pressure. */
export function stockSurfaceSaturation(temperatureK: number, surfacePressurePa: number, gasConstantJPerKgK: number) {
  return tetensSaturation(temperatureK, surfacePressurePa, gasConstantJPerKgK / stockWaterVaporGasConstantJPerKgK).specificHumidity
}

/** Build the ocean or ice boundary properties for the atmospheric surface exchange. */
export function stockOceanExchange(atmosphereIceFraction: number, skinTemperatureK: number, surfacePressurePa: number, stressPa: number,
  optics: StockOceanOptics, constants: SurfaceAirConstants): StockSurfaceSnapshot {
  /** Evaluate the temperature-dependent ice albedo for one optical band. */
  const iceAlbedo = (band: 0 | 1) => Math.min(optics.maximumIce[band], optics.iceAt273K[band] + 0.025 * (273 - skinTemperatureK))
  /** Blend the open-ocean and ice properties by the atmospheric ice fraction. */
  const mix = (open: number, ice: number) => (1 - atmosphereIceFraction) * open + atmosphereIceFraction * ice
  const openWaterRoughnessM = Math.max(1.5e-5, 0.018 * stressPa * constants.gasConstantJPerKgK * skinTemperatureK
    / (constants.gravityMPerS2 * surfacePressurePa))
  return { land: false, skinTemperatureK, wetness: 1, roughnessM: mix(openWaterRoughnessM, 0.001),
    saturationSpecificHumidityKgPerKg: stockSurfaceSaturation(skinTemperatureK, surfacePressurePa, constants.gasConstantJPerKgK),
    albedo: [mix(optics.openWater[0], iceAlbedo(0)), mix(optics.openWater[1], iceAlbedo(1))] }
}
