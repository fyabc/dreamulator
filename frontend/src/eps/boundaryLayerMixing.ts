import { diffuseColumn, diffuseColumnScalars } from './columnDiffusion'
import { WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K, type MoistColumnLayer, type MoistSurfaceBoundary } from './moistColumn'

const MIXING_COEFFICIENT = 0.0044
const BOUNDARY_LAYER_TOP_PA = 85_000
const MIXING_DECAY_PRESSURE_PA = 10_000
const vonKarman = 0.4
const louisB = 5
const louisC = 5
const louisD = 5
const minimumMomentumCoefficientShearMPerS = 1
const momentumAsymptoticMixingLengthM = 160
const scalarAsymptoticMixingLengthM = momentumAsymptoticMixingLengthM * Math.sqrt(3 * louisD / 2)

interface MixingConstants {
  readonly gravityMPerS2: number
  readonly gasConstantJPerKgK: number
  readonly specificHeatJPerKgK: number
  readonly referencePressurePa: number
}

interface LayerWind {
  readonly eastMPerS: number
  readonly northMPerS: number
}

/** Evaluate the stability-limited turbulent exchange coefficient at one layer interface. */
function turbulentDiffusivityM2PerS(lowerHeightM: number, spacingM: number,
  windContrastMPerS: number, buoyancyContrastM2PerS2: number, asymptoticMixingLengthM: number, kind: 'scalar' | 'momentum') {
  const midHeightM = lowerHeightM + spacingM / 2
  const mixingLengthM = 1 / (1 / (vonKarman * midHeightM) + 1 / asymptoticMixingLengthM)
  const mixingLengthSquaredM2 = mixingLengthM ** 2
  const stabilityMultiplier = kind === 'scalar' ? 3 : 2
  let effectiveWindMPerS = windContrastMPerS
  if (buoyancyContrastM2PerS2 > 0) {
    const stabilitySpeedMPerS = Math.sqrt(windContrastMPerS ** 2 + louisD * buoyancyContrastM2PerS2)
    const shearTerm = kind === 'scalar' ? windContrastMPerS ** 3 : windContrastMPerS * stabilitySpeedMPerS
    const buoyancyTerm = stabilityMultiplier * louisB * buoyancyContrastM2PerS2 * (kind === 'scalar' ? stabilitySpeedMPerS : 1)
    effectiveWindMPerS *= shearTerm / (shearTerm + buoyancyTerm)
  } else if (buoyancyContrastM2PerS2 < 0) {
    const similarity = mixingLengthSquaredM2 / (spacingM ** 1.5 * Math.sqrt(lowerHeightM))
      * Math.expm1(Math.log1p(spacingM / lowerHeightM) / 3) ** 1.5
    const buoyantWindMPerS = Math.sqrt(-buoyancyContrastM2PerS2)
    effectiveWindMPerS += stabilityMultiplier * louisB * buoyantWindMPerS ** 2 / (windContrastMPerS + 3 * louisB * louisC * similarity * buoyantWindMPerS)
  }
  return mixingLengthSquaredM2 * effectiveWindMPerS / spacingM
}

/** Compute turbulent diffusivity for moisture and heat using the scalar mixing length. */
export function turbulentScalarDiffusivityM2PerS(lowerHeightM: number, spacingM: number,
  windContrastMPerS: number, buoyancyContrastM2PerS2: number) {
  return turbulentDiffusivityM2PerS(lowerHeightM, spacingM, windContrastMPerS, buoyancyContrastM2PerS2, scalarAsymptoticMixingLengthM, 'scalar')
}

/** Compute turbulent diffusivity for wind using the momentum mixing length and coefficient shear floor. */
export function turbulentMomentumDiffusivityM2PerS(lowerHeightM: number, spacingM: number,
  windContrastMPerS: number, buoyancyContrastM2PerS2: number) {
  const coefficientShearMPerS = Math.max(minimumMomentumCoefficientShearMPerS, windContrastMPerS)
  return turbulentDiffusivityM2PerS(lowerHeightM, spacingM, coefficientShearMPerS,
    buoyancyContrastM2PerS2, momentumAsymptoticMixingLengthM, 'momentum')
}

/** Diffuse horizontal momentum and track its kinetic-energy redistribution by layer. */
function mixMomentum(winds: readonly LayerWind[], mass: Float64Array, exchange: Float64Array) {
  const eastMPerS = diffuseColumn(Float64Array.from(winds, wind => wind.eastMPerS), mass, exchange)
  const northMPerS = diffuseColumn(Float64Array.from(winds, wind => wind.northMPerS), mass, exchange)
  const layerHeatJPerM2 = new Float64Array(winds.length)
  let kineticLossJPerM2 = 0
  let timeDiscretizationHeatJPerM2 = 0
  let shearHeatJPerM2 = 0
  for (const [index, wind] of winds.entries()) {
    const eastChange = eastMPerS[index] - wind.eastMPerS
    const northChange = northMPerS[index] - wind.northMPerS
    const deltaHeat = mass[index] * (eastChange ** 2 + northChange ** 2) / 2
    layerHeatJPerM2[index] = deltaHeat
    timeDiscretizationHeatJPerM2 += deltaHeat
    kineticLossJPerM2 -= mass[index] * (eastChange * (wind.eastMPerS + eastChange / 2)
      + northChange * (wind.northMPerS + northChange / 2))
  }
  for (const [upper, coupling] of exchange.entries()) {
    const lower = upper + 1
    const heat = coupling * ((eastMPerS[upper] - eastMPerS[lower]) ** 2 + (northMPerS[upper] - northMPerS[lower]) ** 2)
    shearHeatJPerM2 += heat
    layerHeatJPerM2[upper] += heat / 2
    layerHeatJPerM2[lower] += heat / 2
  }
  return { eastMPerS, northMPerS, layerHeatJPerM2, kineticLossJPerM2, shearHeatJPerM2, timeDiscretizationHeatJPerM2 }
}

/** Apply vertical turbulent mixing to a column's winds, moisture and temperature. */
export function mixBoundaryLayerColumn(
  layers: readonly MoistColumnLayer[],
  { surfacePressurePa, windSpeedMPerS }: Pick<MoistSurfaceBoundary, 'surfacePressurePa' | 'windSpeedMPerS'>,
  stepS: number,
  { gravityMPerS2, gasConstantJPerKgK, specificHeatJPerKgK, referencePressurePa }: MixingConstants,
  winds?: readonly LayerWind[],
  mode: 'scalars' | 'scalars-and-momentum' = 'scalars',
): { layers: readonly MoistColumnLayer[]; warmingK: Float64Array; momentum?: ReturnType<typeof mixMomentum> } {
  /** Check that a physical input is finite and strictly positive. */
  const positiveFinite = (value: number) => Number.isFinite(value) && value > 0
  if (!layers.length || ![surfacePressurePa, gravityMPerS2, gasConstantJPerKgK, specificHeatJPerKgK,
    referencePressurePa].every(positiveFinite) || ![windSpeedMPerS, stepS].every(value => Number.isFinite(value) && value >= 0)
    || (winds && (winds.length !== layers.length || winds.some(wind => ![wind.eastMPerS, wind.northMPerS].every(Number.isFinite))))) {
    throw new RangeError('Invalid boundary-layer mixing parameters')
  }
  for (const [index, layer] of layers.entries()) {
    if (!positiveFinite(layer.pressurePa) || layer.pressurePa >= (layers[index + 1]?.pressurePa ?? surfacePressurePa)
      || !positiveFinite(layer.temperatureK) || !positiveFinite(layer.dryAirMassKgPerM2)
      || !Number.isFinite(layer.mixingRatioKgPerKg) || layer.mixingRatioKgPerKg < 0) {
      throw new RangeError('Expected valid layers ordered from top to bottom')
    }
  }

  const warmingK = new Float64Array(layers.length)
  const momentumEnabled = mode === 'scalars-and-momentum'
  if (momentumEnabled && !winds) throw new RangeError('Momentum mixing requires the wind in every layer')
  if (!momentumEnabled && (layers.length === 1 || (!winds && windSpeedMPerS === 0) || stepS === 0)) return { layers, warmingK }

  const bottom = layers[layers.length - 1]
  const vaporGasRatio = WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K / gasConstantJPerKgK
  /** Convert the layer temperature to virtual temperature using the dry-air mixing ratio. */
  const virtualTemperatureK = (layer: MoistColumnLayer) => layer.temperatureK
    * (1 + vaporGasRatio * layer.mixingRatioKgPerKg) / (1 + layer.mixingRatioKgPerKg)
  const bottomHeightM = gasConstantJPerKgK * (winds ? virtualTemperatureK(bottom) : bottom.temperatureK) / gravityMPerS2
    * Math.log(surfacePressurePa / bottom.pressurePa)
  const nearSurfaceDiffusivityM2PerS = MIXING_COEFFICIENT * windSpeedMPerS * bottomHeightM
  /** Convert absolute pressure to the dimensionless Exner function used for potential temperature. */
  const exner = (pressurePa: number) => (pressurePa / referencePressurePa) ** (gasConstantJPerKgK / specificHeatJPerKgK)
  const layerExner = Float64Array.from(layers, layer => exner(layer.pressurePa))
  const mass = Float64Array.from(layers, layer => layer.dryAirMassKgPerM2)
  const exchange = new Float64Array(layers.length - 1)
  const heatExchange = new Float64Array(exchange.length)
  const momentumExchange = momentumEnabled ? new Float64Array(exchange.length) : undefined
  let lowerHeightM = bottomHeightM
  for (let upper = exchange.length - 1; upper >= 0; upper--) {
    const above = layers[upper]
    const below = layers[upper + 1]
    const interfacePressurePa = (above.pressurePa + below.pressurePa) / 2
    const aboveTempK = winds ? virtualTemperatureK(above) : above.temperatureK
    const belowTempK = winds ? virtualTemperatureK(below) : below.temperatureK
    const meanTemperatureK = (aboveTempK + belowTempK) / 2
    const spacingM = gasConstantJPerKgK * meanTemperatureK / gravityMPerS2 * Math.log(below.pressurePa / above.pressurePa)
    const densityKgPerM3 = interfacePressurePa / (gasConstantJPerKgK * meanTemperatureK)
    let diffusivityM2PerS: number
    if (winds) {
      const windContrastMPerS = Math.hypot(winds[upper].eastMPerS - winds[upper + 1].eastMPerS,
        winds[upper].northMPerS - winds[upper + 1].northMPerS)
      const potentialContrastK = aboveTempK / layerExner[upper] - belowTempK / layerExner[upper + 1]
      const dryPotentialMidK = (above.temperatureK / layerExner[upper] + below.temperatureK / layerExner[upper + 1]) / 2
      const buoyancyContrastM2PerS2 = gravityMPerS2 * spacingM * potentialContrastK / dryPotentialMidK
      diffusivityM2PerS = turbulentScalarDiffusivityM2PerS(lowerHeightM, spacingM, windContrastMPerS, buoyancyContrastM2PerS2)
      if (momentumExchange) {
        const dryDensityKgPerM3 = densityKgPerM3 * (1 / (1 + above.mixingRatioKgPerKg) + 1 / (1 + below.mixingRatioKgPerKg)) / 2
        momentumExchange[upper] = dryDensityKgPerM3 * stepS / spacingM
          * turbulentMomentumDiffusivityM2PerS(lowerHeightM, spacingM, windContrastMPerS, buoyancyContrastM2PerS2)
      }
    } else {
      const aboveBoundaryLayer = Math.max(0, BOUNDARY_LAYER_TOP_PA - interfacePressurePa) / MIXING_DECAY_PRESSURE_PA
      diffusivityM2PerS = nearSurfaceDiffusivityM2PerS * Math.exp(-(aboveBoundaryLayer ** 2))
    }
    exchange[upper] = densityKgPerM3 * diffusivityM2PerS / spacingM * stepS
    heatExchange[upper] = exchange[upper] * exner(interfacePressurePa)
    lowerHeightM += spacingM
  }

  return { ...diffuseColumnScalars(layers, mass, layerExner, exchange, heatExchange),
    ...(momentumExchange && winds ? { momentum: mixMomentum(winds, mass, momentumExchange) } : {}) }
}
