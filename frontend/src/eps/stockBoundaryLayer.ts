import { diffuseColumn } from './columnDiffusion.ts'
import type { DryCoreConfig } from './dryCore.ts'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn.ts'
import { stockMoistHeatCapacityJPerKgK, stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics.ts'

const vonKarman = 0.4
const louisB = 5
const louisC = 5
const louisD = 5
const minimumShearMPerS = 1
const momentumMixingLengthM = 160
const referenceTemperatureK = 250

/** Combine neutral shear and free convection for an unstable ocean surface. */
export function stockUnstableOceanScalarSpeed(neutralSpeedMPerS: number, unstableVirtualContrastK: number) {
  const freeSpeedMPerS = 0.0016 * Math.cbrt(Math.max(0, unstableVirtualContrastK))
  return (neutralSpeedMPerS ** 1.25 + freeSpeedMPerS ** 1.25) ** 0.8
}

type BoundaryConstants = Pick<DryCoreConfig, 'gravityMPerS2' | 'gasConstantJPerKgK' | 'specificHeatJPerKgK'>

interface StockAirLayer {
  readonly temperatureK: number
  readonly specificHumidityKgPerKg: number
  readonly eastMPerS: number
  readonly northMPerS: number
}

export interface StockSurface {
  readonly skinTemperatureK: number
  readonly saturationSpecificHumidityKgPerKg: number
  readonly pressurePa: number
  readonly roughnessM: number
  readonly wetness: number
  readonly land: boolean
  readonly availableWaterKgPerM2?: number
}

export interface StockColumnProfile {
  readonly temperatureK: Float64Array
  readonly specificHumidityKgPerKg: Float64Array
  readonly eastMPerS: Float64Array
  readonly northMPerS: Float64Array
}

/** Evaluate the stable or unstable Louis exchange correction for momentum or scalars. */
function stability(richardson: number, unstableDenominator: number, momentum: boolean) {
  if (richardson <= 0) return 1 - (momentum ? 2 : 3) * louisB * richardson / unstableDenominator
  const root = Math.sqrt(1 + louisD * richardson)
  return 1 / (1 + louisB * richardson * (momentum ? 2 / root : 3 * root))
}

/** Compute the kinetic energy lost from the two wind components in joules per kilogram. */
function windWorkJPerKg(east: number, north: number, nextEast: number, nextNorth: number) {
  return ((east - nextEast) * (east + nextEast) + (north - nextNorth) * (north + nextNorth)) / 2
}

/** Compute the two temperature contrasts that control surface heating and stability. */
export function stockSurfaceTemperatureContrasts(air: Pick<StockAirLayer, 'temperatureK' | 'specificHumidityKgPerKg'>,
  surface: Pick<StockSurface, 'skinTemperatureK' | 'saturationSpecificHumidityKgPerKg'>, constants: BoundaryConstants) {
  const gas = constants.gasConstantJPerKgK
  const potentialFactor = SIGMA_CENTERS[SIGMA_LAYER_COUNT - 1] ** (-gas / constants.specificHeatJPerKgK)
  const vaporContrast = stockWaterVaporGasConstantJPerKgK / gas - 1
  const virtualAirK = air.temperatureK * potentialFactor * (1 + vaporContrast * air.specificHumidityKgPerKg)
  const virtualSurfaceK = surface.skinTemperatureK * (1 + vaporContrast * surface.saturationSpecificHumidityKgPerKg)
  return { potentialFactor, virtualAirK, virtualDifferenceK: virtualAirK - virtualSurfaceK,
    sensibleDifferenceK: surface.skinTemperatureK - air.temperatureK * potentialFactor }
}

/** Apply implicit surface drag, sensible heating and evaporation to the lowest layer. */
export function exchangeStockSurface(air: StockAirLayer, surface: StockSurface, constants: BoundaryConstants,
  physicalSpanS: number, surfaceStepS: number) {
  const { gravityMPerS2: gravity, gasConstantJPerKgK: gas, specificHeatJPerKgK: heatCapacity } = constants
  const { skinTemperatureK: skin, saturationSpecificHumidityKgPerKg: surfaceHumidity, pressurePa, roughnessM, wetness } = surface
  const { temperatureK, specificHumidityKgPerKg: humidity, eastMPerS, northMPerS } = air
  if (![physicalSpanS, surfaceStepS, skin, pressurePa, roughnessM, temperatureK].every(value => Number.isFinite(value) && value > 0)
    || !(humidity >= 0 && humidity < 1 && surfaceHumidity >= 0 && surfaceHumidity < 1 && Number.isFinite(wetness) && wetness >= 0)
    || ![eastMPerS, northMPerS].every(Number.isFinite)
    || (surface.availableWaterKgPerM2 !== undefined && !(Number.isFinite(surface.availableWaterKgPerM2) && surface.availableWaterKgPerM2 >= 0))) {
    throw new RangeError('Invalid stock surface exchange inputs')
  }
  const bottomSigma = SIGMA_CENTERS[SIGMA_LAYER_COUNT - 1]
  const { potentialFactor, virtualAirK, virtualDifferenceK, sensibleDifferenceK } = stockSurfaceTemperatureContrasts(air, surface, constants)
  const heightM = -gas * (temperatureK + virtualAirK) * Math.log(bottomSigma) / (2 * gravity)
  const wind = Math.max(minimumShearMPerS, Math.hypot(eastMPerS, northMPerS))
  const roughnessRatio = heightM / roughnessM
  const neutral = (vonKarman / Math.log1p(roughnessRatio)) ** 2
  const richardson = gravity * heightM * virtualDifferenceK / (wind ** 2 * virtualAirK)
  const denominator = 1 + 3 * louisB * louisC * neutral * Math.sqrt(Math.max(0, -richardson) * (1 + roughnessRatio))
  const momentumSpeedMPerS = wind * neutral * stability(richardson, denominator, true)
  const scalarSpeedMPerS = richardson <= 0 && !surface.land
    ? stockUnstableOceanScalarSpeed(wind * neutral, -virtualDifferenceK)
    : wind * neutral * stability(richardson, denominator, false)
  const airMassKgPerM2 = pressurePa * SIGMA_LAYER_WIDTH / gravity
  const exposureScale = physicalSpanS * gravity / (gas * skin * SIGMA_LAYER_WIDTH)
  const momentumExposure = momentumSpeedMPerS * exposureScale
  const momentumDenominator = 1 + momentumExposure
  const nextEast = eastMPerS / momentumDenominator
  const nextNorth = northMPerS / momentumDenominator
  // Evaluate the wind loss directly before rounding can hide it in the damped wind.
  const lossFraction = momentumExposure === Infinity ? 1 : momentumExposure / momentumDenominator
  const frictionWorkJPerKg = ((eastMPerS * lossFraction) * (eastMPerS + nextEast)
    + (northMPerS * lossFraction) * (northMPerS + nextNorth)) / 2
  const moistHeatCapacity = stockMoistHeatCapacityJPerKgK(heatCapacity, humidity)
  const frictionWarmingK = frictionWorkJPerKg / moistHeatCapacity
  const scalarExposure = scalarSpeedMPerS * exposureScale
  const sensibleWarmingK = scalarExposure * sensibleDifferenceK / (1 + scalarExposure * potentialFactor)
  const vaporExposure = wetness * scalarExposure
  const maxWaterIncrease = surface.availableWaterKgPerM2 === undefined ? Infinity
    : surface.availableWaterKgPerM2 / airMassKgPerM2 * physicalSpanS / surfaceStepS
  const vaporIncrement = Math.min(maxWaterIncrease, Math.max(0, surfaceHumidity - humidity) * vaporExposure / (1 + vaporExposure))
  return {
    air: { temperatureK: temperatureK + sensibleWarmingK + frictionWarmingK,
      specificHumidityKgPerKg: humidity + vaporIncrement, eastMPerS: nextEast, northMPerS: nextNorth },
    frictionWarmingK, sensibleWarmingK, scalarSpeedMPerS, momentumSpeedMPerS,
    // PlaSim code 167 extrapolates the heat-exchange temperature before friction and mixing.
    airTemperature2MK: (temperatureK + sensibleWarmingK) * potentialFactor,
    sensibleHeatToAirWPerM2: sensibleWarmingK * airMassKgPerM2 * moistHeatCapacity / physicalSpanS,
    evaporationKgPerM2PerS: vaporIncrement * airMassKgPerM2 / physicalSpanS,
    stressPa: Math.hypot(nextEast, nextNorth) * airMassKgPerM2 * momentumExposure / physicalSpanS,
  }
}

/** Apply vertical momentum, heat and moisture diffusion using the diagnosed layer stability. */
export function mixStockBoundaryColumn(input: StockColumnProfile, baseHumidity: Float64Array, constants: BoundaryConstants, physicalSpanS: number) {
  if (!(Number.isFinite(physicalSpanS) && physicalSpanS > 0) || [input.temperatureK, input.specificHumidityKgPerKg,
    input.eastMPerS, input.northMPerS, baseHumidity].some(field => field.length !== SIGMA_LAYER_COUNT)) {
    throw new RangeError('Invalid stock vertical diffusion inputs')
  }
  const { gravityMPerS2: gravity, gasConstantJPerKgK: gas, specificHeatJPerKgK: heatCapacity } = constants
  const heightScaleM = gas * referenceTemperatureK / gravity
  const exponent = gas / heatCapacity
  const layerExner = Float64Array.from(SIGMA_CENTERS, sigma => sigma ** exponent)
  const widths = new Float64Array(SIGMA_LAYER_COUNT).fill(SIGMA_LAYER_WIDTH)
  const speed = input.eastMPerS.map((value, layer) => Math.hypot(value, input.northMPerS[layer]))
  const virtualTheta = input.temperatureK.map((value, layer) => value / layerExner[layer]
    * (1 + (stockWaterVaporGasConstantJPerKgK / gas - 1) * input.specificHumidityKgPerKg[layer]))
  const scalarExchange = new Float64Array(SIGMA_LAYER_COUNT - 1)
  const momentumExchange = new Float64Array(SIGMA_LAYER_COUNT - 1)
  const thetaExchange = new Float64Array(SIGMA_LAYER_COUNT - 1)
  for (const [upper, sigma] of SIGMA_CENTERS.slice(0, -1).entries()) {
    const lower = upper + 1
    const lowerSigma = SIGMA_CENTERS[lower]
    const face = (upper + 1) * SIGMA_LAYER_WIDTH
    const faceExner = face ** exponent
    const heightM = -heightScaleM * Math.log(face)
    const spacingM = heightScaleM * Math.log(lowerSigma / sigma)
    const similarity = Math.sqrt((Math.expm1(Math.log1p(spacingM / heightM) / 3) / spacingM) ** 3 / heightM)
    const shear = Math.max(minimumShearMPerS, Math.abs(speed[lower] - speed[upper])) / (lowerSigma - sigma)
    const meanTemperatureK = (input.temperatureK[upper] + input.temperatureK[lower]) / 2
    const richardson = faceExner * gas * (virtualTheta[upper] - virtualTheta[lower]) / (face * shear ** 2 * (lowerSigma - sigma))
    const scale = physicalSpanS * (gravity * face / (gas * meanTemperatureK)) ** 3 * shear / (lowerSigma - sigma)
    /** Compute the time-integrated diffusivity of one interface for the selected mixing length. */
    const exchange = (limitM: number, momentum: boolean) => {
      const lengthSquared = (1 / (1 / limitM + 1 / (vonKarman * heightM))) ** 2
      const denominator = 1 + 3 * louisB * louisC * similarity * lengthSquared * Math.sqrt(Math.max(0, -richardson))
      return scale * lengthSquared * stability(richardson, denominator, momentum)
    }
    scalarExchange[upper] = exchange(momentumMixingLengthM * Math.sqrt(1.5 * louisD), false)
    momentumExchange[upper] = exchange(momentumMixingLengthM, true)
    thetaExchange[upper] = scalarExchange[upper] * faceExner
  }
  const eastMPerS = diffuseColumn(input.eastMPerS, widths, momentumExchange)
  const northMPerS = diffuseColumn(input.northMPerS, widths, momentumExchange)
  const specificHumidityKgPerKg = diffuseColumn(input.specificHumidityKgPerKg, widths, scalarExchange)
  const potentialTemperatureK = diffuseColumn(input.temperatureK.map((value, layer) => value / layerExner[layer]),
    widths.map((value, layer) => value * layerExner[layer]), thetaExchange)
  const kineticJPerKg = speed.map(value => value ** 2 / 2)
  const diffusedKineticJPerKg = diffuseColumn(kineticJPerKg, widths, momentumExchange)
  const frictionWarmingK = eastMPerS.map((east, layer) => {
    const localLoss = windWorkJPerKg(input.eastMPerS[layer], input.northMPerS[layer], east, northMPerS[layer])
    return (localLoss + (diffusedKineticJPerKg[layer] - kineticJPerKg[layer]) / 2)
      / stockMoistHeatCapacityJPerKgK(heatCapacity, baseHumidity[layer])
  })
  return { eastMPerS, northMPerS, specificHumidityKgPerKg, frictionWarmingK,
    temperatureK: potentialTemperatureK.map((value, layer) => value * layerExner[layer] + frictionWarmingK[layer]) }
}
