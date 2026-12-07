export const TRIPLE_POINT_K = 273.16
export const TRIPLE_POINT_VAPOR_PRESSURE_PA = 610.78
export const TETENS_TEMPERATURE_OFFSET_K = 35.86
export const TETENS_SLOPE = 17.2693882
export const WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K = 461.5
export const WATER_VAPOR_HEAT_CAPACITY_J_PER_KG_K = 1850
const WATER_TO_DRY_AIR_MOLECULAR_MASS_RATIO = 0.622
export const LATENT_HEAT_J_PER_KG = 2.5e6
const SURFACE_MOISTURE_TRANSFER_COEFFICIENT = 0.0044

export interface MoistColumnLayer {
  readonly pressurePa: number
  readonly temperatureK: number
  readonly mixingRatioKgPerKg: number
  readonly dryAirMassKgPerM2: number
}

export interface MoistSurfaceBoundary {
  readonly seaSurfaceTemperatureK: number
  readonly surfacePressurePa: number
  readonly windSpeedMPerS: number
}

export interface SurfaceScalarTransfer {
  readonly massConductanceKgPerM2PerS: number
  readonly potentialTemperatureFactor: number
  readonly surfaceSpecificHumidity: number
}

/** Reject an invalid quantity that must be finite and strictly positive. */
function requirePositiveFinite(value: number, quantity: string) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`Expected positive, finite ${quantity}`)
}

/** Reject an invalid quantity that must be finite and nonnegative. */
function requireNonnegativeFinite(value: number, quantity: string) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`Expected nonnegative, finite ${quantity}`)
}

/** Compute saturation vapor pressure from temperature using the constant-latent-heat relation. */
function saturationVaporPressurePa(temperatureK: number) {
  return TRIPLE_POINT_VAPOR_PRESSURE_PA * Math.exp(
    LATENT_HEAT_J_PER_KG / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K * (1 / TRIPLE_POINT_K - 1 / temperatureK),
  )
}

/** Convert vapor and total pressure to a saturated vapor-to-dry-air mass ratio. */
function mixingRatioAtSaturation(vaporPressurePa: number, pressurePa: number, molecularMassRatio = WATER_TO_DRY_AIR_MOLECULAR_MASS_RATIO) {
  return molecularMassRatio * vaporPressurePa / (pressurePa - vaporPressurePa)
}

/** Compute the saturated mixing ratio and validate that the vapor pressure is below total pressure. */
export function saturationMixingRatioKgPerKg(temperatureK: number, pressurePa: number) {
  requirePositiveFinite(temperatureK, 'temperature')
  requirePositiveFinite(pressurePa, 'pressure')
  const vaporPressurePa = saturationVaporPressurePa(temperatureK)
  if (vaporPressurePa >= pressurePa) throw new RangeError('Saturation vapor pressure must be below layer pressure')
  return mixingRatioAtSaturation(vaporPressurePa, pressurePa)
}

/** Evaluate the temperature derivative of the saturated mixing ratio. */
export function saturationMixingRatioSlopePerK(saturationRatioKgPerKg: number, temperatureK: number) {
  return saturationRatioKgPerKg * (1 + saturationRatioKgPerKg / WATER_TO_DRY_AIR_MOLECULAR_MASS_RATIO)
    * LATENT_HEAT_J_PER_KG / (WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K * temperatureK ** 2)
}

/** Evaluate the temperature-dependent exponent used in the Tetens saturation relation. */
function tetensExponent(temperatureK: number) {
  const offsetK = temperatureK - TETENS_TEMPERATURE_OFFSET_K
  if (!(offsetK > 0 && Number.isFinite(temperatureK))) throw new RangeError('Temperature outside the Tetens formula domain')
  return TETENS_SLOPE * (temperatureK - TRIPLE_POINT_K) / offsetK
}

/** Compute the Tetens saturation vapor pressure in pascals. */
function tetensVaporPressurePa(temperatureK: number) {
  return TRIPLE_POINT_VAPOR_PRESSURE_PA * Math.exp(tetensExponent(temperatureK))
}

/** Apply the dimensionless stock saturation correction in the caller's native order. */
export function stockTetensSaturation(temperatureK: number, pressurePa: number, gasRatio: number,
  form: 'multiply' | 'divide', derivativeCorrection?: number) {
  const capped = Math.min(gasRatio * TRIPLE_POINT_VAPOR_PRESSURE_PA * Math.exp(tetensExponent(temperatureK)) / pressurePa, gasRatio)
  const denominator = 1 - (1 / gasRatio - 1) * capped
  const correction = 1 / denominator
  const specificHumidity = form === 'multiply' ? capped * correction : capped / denominator
  const offsetK = temperatureK - TETENS_TEMPERATURE_OFFSET_K
  const derivativePerK = TETENS_SLOPE * (TRIPLE_POINT_K - TETENS_TEMPERATURE_OFFSET_K) * specificHumidity
    * (derivativeCorrection ?? correction) / (offsetK * offsetK)
  return { specificHumidity, derivativePerK, correction }
}

/** Return Tetens saturation pressure and humidity with the requested pressure limiting. */
export function tetensSaturation(temperatureK: number, pressurePa: number, dryToVaporGasConstantRatio: number, limitVaporPressure = false) {
  const unconstrainedPressurePa = tetensVaporPressurePa(temperatureK)
  if (!limitVaporPressure && unconstrainedPressurePa >= pressurePa) return { specificHumidity: Infinity, derivativePerK: 0 }
  const vaporPressurePa = Math.min(unconstrainedPressurePa, pressurePa)
  const denominatorPa = pressurePa - (1 - dryToVaporGasConstantRatio) * vaporPressurePa
  const specificHumidity = dryToVaporGasConstantRatio * vaporPressurePa / denominatorPa
  const vaporPressureLogDerivativePerK = TETENS_SLOPE * (TRIPLE_POINT_K - TETENS_TEMPERATURE_OFFSET_K)
    / (temperatureK - TETENS_TEMPERATURE_OFFSET_K) ** 2
  const derivativePerK = pressurePa / denominatorPa * specificHumidity * vaporPressureLogDerivativePerK
  return { specificHumidity, derivativePerK }
}

/** Exchange water with the lowest layer using the surface humidity and available reservoir. */
export function exchangeSurfaceMoisture(
  lowestLayer: MoistColumnLayer,
  surface: MoistSurfaceBoundary,
  stepS: number,
  dryAirGasConstantJPerKgK: number,
  iceWaterAvailableKgPerM2?: number,
  transfer?: SurfaceScalarTransfer,
) {
  const { pressurePa, temperatureK, mixingRatioKgPerKg, dryAirMassKgPerM2 } = lowestLayer
  requirePositiveFinite(pressurePa, 'layer pressure')
  requirePositiveFinite(temperatureK, 'layer temperature')
  requirePositiveFinite(dryAirMassKgPerM2, 'dry air mass per area')
  requirePositiveFinite(dryAirGasConstantJPerKgK, 'dry air gas constant')
  requireNonnegativeFinite(mixingRatioKgPerKg, 'mixing ratio')
  requireNonnegativeFinite(surface.windSpeedMPerS, 'wind speed')
  requireNonnegativeFinite(stepS, 'time step')
  if (iceWaterAvailableKgPerM2 !== undefined) requireNonnegativeFinite(iceWaterAvailableKgPerM2, 'ice water available per area')
  let surfaceSaturation: number
  if (transfer) {
    const { surfaceSpecificHumidity, massConductanceKgPerM2PerS } = transfer
    requireNonnegativeFinite(massConductanceKgPerM2PerS, 'surface mass conductance')
    if (!(surfaceSpecificHumidity >= 0 && surfaceSpecificHumidity < 1)) throw new RangeError('Invalid surface specific humidity')
    surfaceSaturation = surfaceSpecificHumidity / (1 - surfaceSpecificHumidity)
  } else if (iceWaterAvailableKgPerM2 === undefined) {
    surfaceSaturation = saturationMixingRatioKgPerKg(surface.seaSurfaceTemperatureK, surface.surfacePressurePa)
  } else {
    requirePositiveFinite(surface.surfacePressurePa, 'surface pressure')
    const { specificHumidity } = tetensSaturation(surface.seaSurfaceTemperatureK, surface.surfacePressurePa,
      dryAirGasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
    if (!Number.isFinite(specificHumidity)) throw new RangeError('Saturation vapor pressure must be below surface pressure')
    surfaceSaturation = specificHumidity / (1 - specificHumidity)
  }
  const conductanceKgPerM2PerS = transfer
    ? transfer.massConductanceKgPerM2PerS / ((1 + surfaceSaturation) * (1 + mixingRatioKgPerKg))
    : pressurePa / (dryAirGasConstantJPerKgK * temperatureK) * SURFACE_MOISTURE_TRANSFER_COEFFICIENT * surface.windSpeedMPerS
  if (conductanceKgPerM2PerS === 0 || stepS === 0 || mixingRatioKgPerKg === surfaceSaturation) {
    return { layer: lowestLayer, netWaterToAtmosphereKgPerM2: 0 }
  }

  const exchangeRatePerS = conductanceKgPerM2PerS / dryAirMassKgPerM2
  const exchangeExposure = exchangeRatePerS * stepS
  const deficit = surfaceSaturation - mixingRatioKgPerKg
  const nextMixingRatio = exchangeExposure < Math.LN2
    ? mixingRatioKgPerKg - deficit * Math.expm1(-exchangeExposure)
    : surfaceSaturation - deficit * Math.exp(-exchangeExposure)
  const exchangedWater = dryAirMassKgPerM2 * (nextMixingRatio - mixingRatioKgPerKg)
  if (iceWaterAvailableKgPerM2 !== undefined && exchangedWater > iceWaterAvailableKgPerM2) {
    return { layer: { ...lowestLayer, mixingRatioKgPerKg: mixingRatioKgPerKg + iceWaterAvailableKgPerM2 / dryAirMassKgPerM2 },
      netWaterToAtmosphereKgPerM2: iceWaterAvailableKgPerM2 }
  }
  return {
    layer: { ...lowestLayer, mixingRatioKgPerKg: nextMixingRatio },
    netWaterToAtmosphereKgPerM2: exchangedWater,
  }
}

/** Condense supersaturated vapor and account for the associated layer heating. */
export function adjustColumnSaturation(layers: readonly MoistColumnLayer[], specificHeatJPerKgK: number,
  tetensGasConstantRatio?: number) {
  requirePositiveFinite(specificHeatJPerKgK, 'specific heat')
  if (tetensGasConstantRatio !== undefined) requirePositiveFinite(tetensGasConstantRatio, 'dry-to-vapor gas constant ratio')
  const vaporPressureAt = tetensGasConstantRatio === undefined ? saturationVaporPressurePa : tetensVaporPressurePa
  const warmingPerCondensedMixingRatio = LATENT_HEAT_J_PER_KG / specificHeatJPerKgK
  const warmingK = new Float64Array(layers.length)
  const condensateKgPerM2 = new Float64Array(layers.length)
  let precipitationKgPerM2 = 0
  const adjusted = layers.map((layer, index) => {
    const { dryAirMassKgPerM2, mixingRatioKgPerKg, pressurePa, temperatureK } = layer
    requirePositiveFinite(dryAirMassKgPerM2, 'dry air mass per area')
    requireNonnegativeFinite(mixingRatioKgPerKg, 'mixing ratio')
    requirePositiveFinite(temperatureK, 'temperature')
    requirePositiveFinite(pressurePa, 'pressure')
    const vaporPressurePa = vaporPressureAt(temperatureK)
    if (vaporPressurePa >= pressurePa) throw new RangeError('Saturation vapor pressure must be below layer pressure')
    const initialSaturation = mixingRatioAtSaturation(vaporPressurePa, pressurePa, tetensGasConstantRatio)
    if (mixingRatioKgPerKg <= initialSaturation) return layer

    let lowerCondensate = 0
    let upperCondensate = mixingRatioKgPerKg - initialSaturation
    for (let iteration = 0; iteration < 64; iteration++) {
      const trialCondensate = lowerCondensate + (upperCondensate - lowerCondensate) / 2
      if (trialCondensate === lowerCondensate || trialCondensate === upperCondensate) break
      const trialVaporPressure = vaporPressureAt(temperatureK + warmingPerCondensedMixingRatio * trialCondensate)
      const remainingMixingRatio = mixingRatioKgPerKg - trialCondensate
      if (trialVaporPressure < pressurePa && remainingMixingRatio > mixingRatioAtSaturation(trialVaporPressure, pressurePa, tetensGasConstantRatio)) {
        lowerCondensate = trialCondensate
      } else {
        upperCondensate = trialCondensate
      }
    }
    condensateKgPerM2[index] = dryAirMassKgPerM2 * upperCondensate
    precipitationKgPerM2 += condensateKgPerM2[index]
    warmingK[index] = warmingPerCondensedMixingRatio * upperCondensate
    return {
      ...layer,
      temperatureK: temperatureK + warmingK[index],
      mixingRatioKgPerKg: mixingRatioKgPerKg - upperCondensate,
    }
  })
  return { layers: adjusted, warmingK, condensateKgPerM2, precipitationKgPerM2, latentHeatingJPerM2: LATENT_HEAT_J_PER_KG * precipitationKgPerM2 }
}
