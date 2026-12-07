import type { DryCoreConfig, DryLayerState } from './dryCore'
import { saturationMixingRatioKgPerKg, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K,
  type MoistColumnLayer, type MoistSurfaceBoundary, type SurfaceScalarTransfer } from './moistColumn'
import type { HorizontalVector } from './spectralTransform'
import { addWindIncrement, multiplyWind, solveProjectedMomentum, type WindTransform } from './spectralWindProjection'

type DragConstants = Pick<DryCoreConfig, 'gravityMPerS2' | 'gasConstantJPerKgK' | 'specificHeatJPerKgK'>

const vonKarman = 0.4
const minimumSeaRoughnessM = 1.5e-5
const charnock = 0.018
const louisB = 5
const louisC = 5
const louisD = 5

/** Diagnose near-surface virtual temperature, stability and geometry for the bulk exchange laws. */
function surfaceLayer(layer: MoistColumnLayer, surface: MoistSurfaceBoundary, previousStressPa: number,
  { gravityMPerS2, gasConstantJPerKgK, specificHeatJPerKgK }: DragConstants, coveredByIce: boolean, surfaceMixingRatio: number,
  landRoughnessM?: number) {
  /** Convert a vapor-to-dry-air mixing ratio to its virtual temperature factor. */
  const virtualFactor = (dryBasisRatio: number) => 1 + (WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K / gasConstantJPerKgK - 1)
    * dryBasisRatio / (1 + dryBasisRatio)
  const logPressureRatio = Math.log(surface.surfacePressurePa / layer.pressurePa)
  const virtualTemperatureK = layer.temperatureK * virtualFactor(layer.mixingRatioKgPerKg)
  const potentialTemperatureFactor = Math.exp(logPressureRatio * gasConstantJPerKgK / specificHeatJPerKgK)
  const virtualPotentialTemperatureK = virtualTemperatureK * potentialTemperatureFactor
  const seaVirtualTemperatureK = surface.seaSurfaceTemperatureK * virtualFactor(surfaceMixingRatio)
  const densityKgPerM3 = layer.pressurePa / (gasConstantJPerKgK * virtualTemperatureK)
  const heightM = gasConstantJPerKgK * virtualTemperatureK * logPressureRatio / gravityMPerS2
  const roughnessM = landRoughnessM ?? (coveredByIce ? 0.001 : Math.max(minimumSeaRoughnessM, charnock * previousStressPa / (densityKgPerM3 * gravityMPerS2)))
  const windMPerS = Math.max(1, surface.windSpeedMPerS)
  if (!(previousStressPa >= 0 && Number.isFinite(previousStressPa) && roughnessM > 0 && heightM > roughnessM && Number.isFinite(heightM)
    && surface.windSpeedMPerS >= 0 && Number.isFinite(windMPerS) && layer.mixingRatioKgPerKg >= 0
    && Number.isFinite(layer.mixingRatioKgPerKg))) {
    throw new RangeError('Invalid surface wind stress inputs')
  }
  const virtualTemperatureContrastK = seaVirtualTemperatureK - virtualPotentialTemperatureK
  const richardson = -gravityMPerS2 * heightM * virtualTemperatureContrastK
    / (virtualPotentialTemperatureK * windMPerS ** 2)
  const roughnessRatio = heightM / roughnessM
  const neutralCoefficient = (vonKarman / Math.log(roughnessRatio)) ** 2
  return { densityKgPerM3, windMPerS, richardson, roughnessM, roughnessRatio, neutralCoefficient,
    potentialTemperatureFactor, virtualTemperatureContrastK }
}

/** Evaluate the Louis correction for an unstable surface layer. */
function louisUnstableStability(richardson: number, roughnessRatio: number, multiplier: number) {
  return 1 - multiplier * louisB * richardson / (1 + 3 * louisB * louisC * (vonKarman / Math.log1p(roughnessRatio)) ** 2
    * Math.sqrt(-richardson * (roughnessRatio + 1)))
}

/** Compute the ocean-to-air momentum exchange coefficient from the surface state and lowest wind. */
export function seaMomentumExchange(layer: MoistColumnLayer, surface: MoistSurfaceBoundary, previousStressPa: number,
  constants: DragConstants, coveredByIce = false, landRoughnessM?: number) {
  const surfaceMixingRatio = saturationMixingRatioKgPerKg(surface.seaSurfaceTemperatureK, surface.surfacePressurePa)
  const { densityKgPerM3, windMPerS, richardson, roughnessM, roughnessRatio, neutralCoefficient } =
    surfaceLayer(layer, surface, previousStressPa, constants, coveredByIce, surfaceMixingRatio, landRoughnessM)
  const stability = richardson >= 0 ? 1 / (1 + 2 * louisB * richardson / Math.sqrt(1 + louisD * richardson))
    : louisUnstableStability(richardson, roughnessRatio, 2)
  const coefficient = neutralCoefficient * stability
  return { kgPerM2PerS: densityKgPerM3 * coefficient * windMPerS, richardson, roughnessM, coefficient }
}

/** Compute the bulk transfer speed for heat and moisture above the ocean. */
export function seaScalarTransfer(layer: MoistColumnLayer, surface: MoistSurfaceBoundary, previousStressPa: number,
  constants: DragConstants, coveredByIce = false, landRoughnessM?: number): SurfaceScalarTransfer {
  const { specificHumidity: surfaceSpecificHumidity } = tetensSaturation(surface.seaSurfaceTemperatureK, surface.surfacePressurePa,
    constants.gasConstantJPerKgK / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
  if (!(surfaceSpecificHumidity >= 0 && surfaceSpecificHumidity < 1)) throw new RangeError('Invalid surface saturation for scalar transfer')
  const { densityKgPerM3, windMPerS, richardson, roughnessRatio, neutralCoefficient, potentialTemperatureFactor, virtualTemperatureContrastK } =
    surfaceLayer(layer, surface, previousStressPa, constants, coveredByIce, surfaceSpecificHumidity / (1 - surfaceSpecificHumidity), landRoughnessM)
  const neutralSpeedMPerS = neutralCoefficient * windMPerS
  const millerExponent = 1.25
  const freeConvectionSpeedMPerS = 0.0016 * Math.cbrt(Math.max(0, virtualTemperatureContrastK))
  const exchangeSpeedMPerS = richardson >= 0
    ? neutralSpeedMPerS / (1 + 3 * louisB * richardson * Math.sqrt(1 + louisD * richardson))
    : coveredByIce || landRoughnessM !== undefined ? neutralSpeedMPerS * louisUnstableStability(richardson, roughnessRatio, 3)
      : (neutralSpeedMPerS ** millerExponent + freeConvectionSpeedMPerS ** millerExponent) ** (1 / millerExponent)
  return { massConductanceKgPerM2PerS: densityKgPerM3 * exchangeSpeedMPerS, potentialTemperatureFactor, surfaceSpecificHumidity }
}

/** Apply the bulk surface drag in spectral space and diagnose its work and heating. */
export function applySurfaceWindStress(transform: WindTransform, layer: DryLayerState, wind: HorizontalVector,
  massKgPerM2: Float64Array, exchangeKgPerM2PerS: Float64Array, stepS: number) {
  const { grid, areaMean, windFromVorticityDivergence } = transform
  if (!(stepS > 0 && Number.isFinite(stepS)) || [massKgPerM2, exchangeKgPerM2PerS, wind.east, wind.north]
    .some(field => field.length !== grid.points) || massKgPerM2.some(value => !(value > 0 && Number.isFinite(value)))
    || exchangeKgPerM2PerS.some(value => !(value >= 0 && Number.isFinite(value)))) {
    throw new RangeError('Invalid T21 surface stress step')
  }
  const exchange = exchangeKgPerM2PerS.map(value => stepS * value)
  const inertia = massKgPerM2.map((mass, point) => mass + exchange[point])
  const { delta, iterations, relativeSolverResidual } = solveProjectedMomentum(transform, multiplyWind(wind, exchange.map(value => -value)), inertia)
  const nextLayer = addWindIncrement(layer, delta)
  const nextWind = windFromVorticityDivergence(nextLayer.vorticity, nextLayer.divergence)
  const physicalHeat = new Float64Array(grid.points)
  const timeDiscretizationHeat = new Float64Array(grid.points)
  const kineticLoss = new Float64Array(grid.points)
  const stressPa = new Float64Array(grid.points)
  for (let point = 0; point < grid.points; point++) {
    const deltaEast = nextWind.east[point] - wind.east[point]
    const deltaNorth = nextWind.north[point] - wind.north[point]
    const speedSquared = nextWind.east[point] ** 2 + nextWind.north[point] ** 2
    physicalHeat[point] = exchange[point] * speedSquared
    timeDiscretizationHeat[point] = massKgPerM2[point] * (deltaEast ** 2 + deltaNorth ** 2) / 2
    kineticLoss[point] = -massKgPerM2[point]
      * (deltaEast * (wind.east[point] + deltaEast / 2) + deltaNorth * (wind.north[point] + deltaNorth / 2))
    stressPa[point] = exchangeKgPerM2PerS[point] * Math.sqrt(speedSquared)
  }
  const heatedJPerM2 = physicalHeat.map((value, point) => value + timeDiscretizationHeat[point])
  return { layer: nextLayer, stressPa, heatedJPerM2, budget: {
    kineticLossJPerM2: areaMean(kineticLoss), workHeatJPerM2: areaMean(heatedJPerM2),
    physicalHeatJPerM2: areaMean(physicalHeat), timeDiscretizationHeatJPerM2: areaMean(timeDiscretizationHeat),
    maximumStressPa: stressPa.reduce((maximum, value) => Math.max(maximum, value), 0), iterations,
    relativeSolverResidual,
  } }
}
