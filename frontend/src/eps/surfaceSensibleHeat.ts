import type { MoistColumnLayer, MoistSurfaceBoundary, SurfaceScalarTransfer } from './moistColumn'

export const SURFACE_SENSIBLE_HEAT_TRANSFER_COEFFICIENT = 0.0044

/** Compute the implicit sensible heat exchange between the sea surface and the lowest air layer. */
export function exchangeSurfaceSensibleHeat(
  lowestLayer: Pick<MoistColumnLayer, 'pressurePa' | 'temperatureK' | 'dryAirMassKgPerM2'>,
  surface: Pick<MoistSurfaceBoundary, 'seaSurfaceTemperatureK' | 'windSpeedMPerS'>,
  stepS: number,
  dryAirGasConstantJPerKgK: number,
  specificHeatJPerKgK: number,
  transfer?: SurfaceScalarTransfer,
) {
  const { pressurePa, temperatureK, dryAirMassKgPerM2 } = lowestLayer
  const { seaSurfaceTemperatureK, windSpeedMPerS } = surface
  for (const value of [pressurePa, temperatureK, dryAirMassKgPerM2, seaSurfaceTemperatureK,
    dryAirGasConstantJPerKgK, specificHeatJPerKgK]) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError('Invalid thermodynamic input for surface sensible heat')
  }
  if (!Number.isFinite(stepS) || stepS < 0 || !Number.isFinite(windSpeedMPerS) || windSpeedMPerS < 0) {
    throw new RangeError('Invalid time step or wind speed for surface sensible heat')
  }

  const potentialFactor = transfer?.potentialTemperatureFactor ?? 1
  const conductanceKgPerM2PerS = transfer?.massConductanceKgPerM2PerS
    ?? pressurePa / (dryAirGasConstantJPerKgK * temperatureK) * SURFACE_SENSIBLE_HEAT_TRANSFER_COEFFICIENT * windSpeedMPerS
  if (!(potentialFactor > 0 && Number.isFinite(potentialFactor) && conductanceKgPerM2PerS >= 0 && Number.isFinite(conductanceKgPerM2PerS))) {
    throw new RangeError('Invalid scalar transfer for surface sensible heat')
  }
  const equilibriumTemperatureK = seaSurfaceTemperatureK / potentialFactor
  if (conductanceKgPerM2PerS === 0 || stepS === 0 || equilibriumTemperatureK === temperatureK) {
    return { temperatureK, warmingK: 0, heatToAtmosphereJPerM2: 0 }
  }
  const exposure = conductanceKgPerM2PerS * potentialFactor * stepS / dryAirMassKgPerM2
  const contrastK = equilibriumTemperatureK - temperatureK
  const nextTemperatureK = exposure < Math.LN2
    ? temperatureK - contrastK * Math.expm1(-exposure)
    : equilibriumTemperatureK - contrastK * Math.exp(-exposure)
  const warmingK = nextTemperatureK - temperatureK
  return { temperatureK: nextTemperatureK, warmingK, heatToAtmosphereJPerM2: dryAirMassKgPerM2 * specificHeatJPerKgK * warmingK }
}
