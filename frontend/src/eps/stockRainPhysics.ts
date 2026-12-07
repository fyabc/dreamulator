import type { DryCoreConfig } from './dryCore'
import { stockTetensSaturation, TRIPLE_POINT_K } from './moistColumn'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import { stockMoistHeatCapacityJPerKgK, stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg,
  stockWaterVaporGasConstantJPerKgK } from './stockThermodynamics'

const vaporization = stockVaporizationHeatJPerKg
const sublimation = stockSublimationHeatJPerKg
const fusion = sublimation - vaporization
const evaporationEfficiency = 0.01
const adjustmentInterfaces = Array.from({ length: SIGMA_LAYER_COUNT + 1 }, (_, face) => face / SIGMA_LAYER_COUNT)
const adjustmentCenters = adjustmentInterfaces.slice(1).map((lower, layer) => (lower + adjustmentInterfaces[layer]) / 2)
const adjustmentWidths = adjustmentInterfaces.slice(1).map((lower, layer) => lower - adjustmentInterfaces[layer])

type ColumnConstants = Pick<DryCoreConfig, 'gasConstantJPerKgK' | 'gravityMPerS2' | 'specificHeatJPerKgK'>

export interface StockThermalColumn {
  readonly temperatureK: Float64Array
  readonly specificHumidityKgPerKg: Float64Array
}

export interface StockCondensate {
  readonly liquidKgPerM2: Float64Array
  readonly snowKgPerM2: Float64Array
}

interface RainEnvironment {
  readonly base: StockThermalColumn
  readonly pressurePa: number
  readonly constants: ColumnConstants
}

/** Copy the thermal and moisture profiles before applying in-place adjustments. */
function copyColumn({ temperatureK, specificHumidityKgPerKg }: StockThermalColumn) {
  return { temperatureK: temperatureK.slice(), specificHumidityKgPerKg: specificHumidityKgPerKg.slice() }
}

/** Compute the Exner and heat weights used by the stock dry adjustment. */
function stockAdjustmentWeights(kappa: number) {
  const pressureFactors = adjustmentCenters.map(sigma => sigma ** kappa)
  const heatWeights = pressureFactors.map((factor, level) => factor * adjustmentWidths[level])
  return { pressureFactors, heatWeights }
}

/** Mix statically unstable layers and report failure to converge within the iteration limit. */
function tryStockDryConvection(input: StockThermalColumn,
  { pressureFactors, heatWeights }: ReturnType<typeof stockAdjustmentWeights>): StockThermalColumn | undefined {
  const potential = input.temperatureK.map((temperature, level) => temperature / pressureFactors[level])
  const temperatureK = input.temperatureK.slice()
  const humidity = input.specificHumidityKgPerKg.slice()
  for (let pass = 0; pass <= 2 * SIGMA_LAYER_COUNT; pass++) {
    let bottom = SIGMA_LAYER_COUNT - 1
    while (bottom > 0 && potential[bottom - 1] >= potential[bottom]) bottom--
    if (bottom === 0) return { temperatureK, specificHumidityKgPerKg: humidity }
    let top = bottom - 1
    let weight = heatWeights[bottom] + heatWeights[top]
    let heat = heatWeights[bottom] * potential[bottom] + heatWeights[top] * potential[top]
    let mass = adjustmentWidths[bottom] + adjustmentWidths[top]
    let vapor = adjustmentWidths[bottom] * humidity[bottom] + adjustmentWidths[top] * humidity[top]
    while (top > 0 && potential[top - 1] < heat / weight) {
      top--
      weight += heatWeights[top]
      heat += heatWeights[top] * potential[top]
      mass += adjustmentWidths[top]
      vapor += adjustmentWidths[top] * humidity[top]
    }
    const mixedPotentialK = heat / weight
    const mixedHumidity = vapor / mass
    // Only layers that were mixed need to convert back from potential temperature.
    for (let level = top; level <= bottom; level++) {
      potential[level] = mixedPotentialK
      temperatureK[level] = mixedPotentialK * pressureFactors[level]
      humidity[level] = mixedHumidity
    }
  }
  return undefined
}

/** Adjust a single unstable column and retain its input if the solve fails to converge. */
export function adjustStockDryConvection(input: StockThermalColumn, kappa: number): StockThermalColumn {
  return tryStockDryConvection(input, stockAdjustmentWeights(kappa)) ?? input
}

/** Apply dry adjustment to the grid only when every column converges. */
export function adjustStockDryConvectionColumns(columns: readonly StockThermalColumn[], kappa: number): readonly StockThermalColumn[] {
  const weights = stockAdjustmentWeights(kappa)
  const adjusted: StockThermalColumn[] = []
  for (const column of columns) {
    const result = tryStockDryConvection(column, weights)
    if (!result) return columns
    adjusted.push(result)
  }
  return adjusted
}

/** Prepare one fallout layer's air mass, heat capacity and saturation calculation. */
function rainLayer(environment: RainEnvironment, level: number) {
  const { base, constants, pressurePa } = environment
  const specificHeat = stockMoistHeatCapacityJPerKgK(constants.specificHeatJPerKgK, base.specificHumidityKgPerKg[level])
  const pressureAtCenterPa = pressurePa * SIGMA_CENTERS[level]
  const gasRatio = constants.gasConstantJPerKgK / stockWaterVaporGasConstantJPerKgK
  const mass = pressurePa * SIGMA_LAYER_WIDTH / constants.gravityMPerS2
  /** Compute saturation for the fallout layer with the stock multiply form. */
  const saturationAt = (temperatureK: number) => stockTetensSaturation(temperatureK, pressureAtCenterPa, gasRatio, 'multiply')
  return { specificHeat, mass, saturationAt }
}

/** Convert supersaturated vapor into condensate and latent heat at each layer. */
export function condenseStockColumn(input: StockThermalColumn, environment: RainEnvironment) {
  const column = copyColumn(input)
  const liquidKgPerM2 = new Float64Array(SIGMA_LAYER_COUNT)
  for (const [level, initialTemperature] of input.temperatureK.entries()) {
    const { specificHeat, mass, saturationAt } = rainLayer(environment, level)
    let temperature = initialTemperature
    const initialHumidity = input.specificHumidityKgPerKg[level]
    let humidity = initialHumidity
    let saturation = saturationAt(temperature)
    if (humidity <= saturation.specificHumidity) continue
    const warmingPerCondensedFraction = vaporization / specificHeat
    for (let iteration = 0; iteration < 2; iteration++) {
      const condensedFraction = (humidity - saturation.specificHumidity) / (1 + warmingPerCondensedFraction * saturation.derivativePerK)
      humidity -= condensedFraction
      temperature += condensedFraction * warmingPerCondensedFraction
      if (iteration === 0) saturation = saturationAt(temperature)
    }
    column.temperatureK[level] = temperature
    column.specificHumidityKgPerKg[level] = humidity
    liquidKgPerM2[level] = mass * Math.max(0, initialHumidity - humidity)
  }
  return { column, condensate: { liquidKgPerM2, snowKgPerM2: new Float64Array(SIGMA_LAYER_COUNT) } }
}

interface PrecipitationFalloutOptions extends RainEnvironment {
  readonly skinTemperatureK: number
  readonly evaporation?: boolean
}

interface FallingPrecipitation {
  rain: number
  snow: number
}

/** Transfer falling precipitation between rain and snow in proportion to stream mass. */
function convertFallingPhase(streams: readonly FallingPrecipitation[], frozen: boolean) {
  const source = frozen ? 'rain' : 'snow'
  const target = frozen ? 'snow' : 'rain'
  const amount = streams[0][source] + streams[1][source]
  if (amount <= 0) return 0
  for (const stream of streams) {
    stream[target] += stream[source]
    stream[source] = 0
  }
  return (frozen ? amount : -amount) * fusion
}

/** Propagate stratiform and convective fallout downward and update the interacting air column. */
export function fallStockPrecipitation(input: StockThermalColumn, convective: StockCondensate, stratiform: StockCondensate,
  environment: PrecipitationFalloutOptions) {
  const column = copyColumn(input)
  const streams = [{ source: stratiform, rain: 0, snow: 0 }, { source: convective, rain: 0, snow: 0 }]
  for (const [level, temperatureK] of input.temperatureK.entries()) {
    for (const stream of streams) {
      stream.rain += stream.source.liquidKgPerM2[level]
      stream.snow += stream.source.snowKgPerM2[level]
    }
    if (streams.every(stream => stream.rain === 0 && stream.snow === 0)) continue
    const { specificHeat, mass, saturationAt } = rainLayer(environment, level)
    const heatCapacity = mass * specificHeat
    let heat = convertFallingPhase(streams, environment.base.temperatureK[level] <= TRIPLE_POINT_K)
    if (level === SIGMA_LAYER_COUNT - 1) {
      heat += convertFallingPhase(streams, environment.skinTemperatureK <= TRIPLE_POINT_K)
    }
    if (environment.evaporation !== false) {
      const saturation = saturationAt(temperatureK)
      const deficit = saturation.specificHumidity - input.specificHumidityKgPerKg[level]
      if (deficit > 0) {
        for (const [phase, latentHeat] of [['rain', vaporization], ['snow', sublimation]] as const) {
          const capacity = mass * evaporationEfficiency * deficit / (1 + latentHeat / specificHeat * saturation.derivativePerK)
          for (const stream of streams) {
            if (stream[phase] <= 0) continue
            const evaporated = Math.min(stream[phase], capacity)
            stream[phase] -= evaporated
            column.specificHumidityKgPerKg[level] += evaporated / mass
            heat -= evaporated * latentHeat
          }
        }
      }
    }
    column.temperatureK[level] += heat / heatCapacity
  }
  const [largeScale, convection] = streams
  return { column, convectivePrecipitationKgPerM2: convection.rain + convection.snow,
    stratiformPrecipitationKgPerM2: largeScale.rain + largeScale.snow, snowfallKgPerM2: largeScale.snow + convection.snow }
}
