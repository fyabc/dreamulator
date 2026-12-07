import type { DryCoreConfig } from './dryCore'
import { SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import type { HorizontalVector } from './spectralTransform'
import type { StockAtmospherePrediction } from './stockAtmosphereStep'
import { exchangeStockSurface, mixStockBoundaryColumn, type StockSurface } from './stockBoundaryLayer'
import { convectStockColumn } from './stockConvection'
import { adjustStockDryConvectionColumns, condenseStockColumn, fallStockPrecipitation } from './stockRainPhysics'
import { diagnoseStockCloud, type StockCloudSettings } from './stratiformCloud'
import { TRIPLE_POINT_K } from './moistColumn'
import { stockSublimationHeatJPerKg, stockVaporizationHeatJPerKg } from './stockThermodynamics'

/** Column buffers retained through writeback on the same GPU device. */
export interface StockGpuColumnWriteback {
  readonly rates: GPUBuffer
  readonly dryRatesOffsetBytes: number
  readonly updatedHumidityOffsetBytes: number
  readonly surfaceForcingOffsetBytes: number
  readonly geometry: GPUBuffer
  readonly pressureOffsetBytes: number
  readonly humidityOffsetBytes: number
}

export interface StockColumnGrid {
  readonly temperatureK: readonly Float64Array[]
  readonly specificHumidityKgPerKg: readonly Float64Array[]
  readonly windMPerS: readonly HorizontalVector[]
}

export type StockAdvancedColumn = StockColumnGrid | (Pick<StockColumnGrid, 'specificHumidityKgPerKg'>
  & { readonly gpuColumnWriteback: StockGpuColumnWriteback })

/** Apply surface exchange and mixing to the forecast column and assemble its convective moisture supply. */
export function prepareStockColumnBoundary(prediction: StockAtmospherePrediction, config: DryCoreConfig,
  surfaces: readonly Omit<StockSurface, 'pressurePa'>[], surfaceStepS: number) {
  const { adiabaticGrid, clock, specificHumidityKgPerKg } = prediction
  const { physicalSpanS } = clock
  const pointCount = adiabaticGrid.surfacePressurePa.length
  if (surfaces.length !== pointCount) throw new RangeError('Stock column boundary must cover the Gaussian grid')
  /** Allocate a zeroed scalar field for the column stage. */
  const field = () => new Float64Array(pointCount)
  /** Build a field or vector for each model layer. */
  const layersOf = <Value>(make: () => Value) => Array.from({ length: SIGMA_LAYER_COUNT }, make)
  const input = { temperatureK: layersOf(field), specificHumidityKgPerKg: layersOf(field),
    windMPerS: layersOf(() => ({ east: field(), north: field() })) }
  const sensibleHeatToAirWPerM2 = field()
  const airTemperature2MK = field()
  const latentHeatToAirWPerM2 = field()
  const evaporationKgPerM2PerS = field()
  const stressPa = field()
  const convectiveWaterSupplyKgPerM2 = layersOf(field)
  const bottom = SIGMA_LAYER_COUNT - 1
  for (const [point, pressurePa] of adiabaticGrid.surfacePressurePa.entries()) {
    const baseHumidity = Float64Array.from(specificHumidityKgPerKg, field => field[point])
    const temperature = Float64Array.from(adiabaticGrid.layers, layer => layer.temperatureK[point])
    const east = Float64Array.from(adiabaticGrid.layers, layer => layer.windMPerS.east[point])
    const north = Float64Array.from(adiabaticGrid.layers, layer => layer.windMPerS.north[point])
    const humidity = baseHumidity.slice()
    const exchange = exchangeStockSurface({ temperatureK: temperature[bottom], specificHumidityKgPerKg: humidity[bottom],
      eastMPerS: east[bottom], northMPerS: north[bottom] }, { ...surfaces[point], pressurePa }, config, physicalSpanS, surfaceStepS)
    temperature[bottom] = exchange.air.temperatureK
    humidity[bottom] = exchange.air.specificHumidityKgPerKg
    east[bottom] = exchange.air.eastMPerS
    north[bottom] = exchange.air.northMPerS
    sensibleHeatToAirWPerM2[point] = exchange.sensibleHeatToAirWPerM2
    airTemperature2MK[point] = exchange.airTemperature2MK
    evaporationKgPerM2PerS[point] = exchange.evaporationKgPerM2PerS
    const { land, skinTemperatureK } = surfaces[point]
    latentHeatToAirWPerM2[point] = exchange.evaporationKgPerM2PerS * (land && skinTemperatureK <= TRIPLE_POINT_K
      ? stockSublimationHeatJPerKg : stockVaporizationHeatJPerKg)
    stressPa[point] = exchange.stressPa
    const mixed = mixStockBoundaryColumn({ temperatureK: temperature, specificHumidityKgPerKg: humidity,
      eastMPerS: east, northMPerS: north }, baseHumidity, config, physicalSpanS)
    for (const [level, layer] of input.temperatureK.entries()) {
      layer[point] = mixed.temperatureK[level]
      input.specificHumidityKgPerKg[level][point] = mixed.specificHumidityKgPerKg[level]
      convectiveWaterSupplyKgPerM2[level][point] = prediction.convectiveTransportSupplyKgPerM2[level][point]
        + (mixed.specificHumidityKgPerKg[level] - baseHumidity[level]) * pressurePa * SIGMA_LAYER_WIDTH / config.gravityMPerS2
      input.windMPerS[level].east[point] = mixed.eastMPerS[level]
      input.windMPerS[level].north[point] = mixed.northMPerS[level]
    }
  }
  return { input, convectiveWaterSupplyKgPerM2, surfaces,
    surface: { sensibleHeatToAirWPerM2, latentHeatToAirWPerM2, evaporationKgPerM2PerS, stressPa, airTemperature2MK } }
}

/** Advance convection, dry adjustment, condensation and fallout, then diagnose cloud for the next step. */
export function advanceStockRainColumns(prediction: StockAtmospherePrediction, config: DryCoreConfig,
  prepared: ReturnType<typeof prepareStockColumnBoundary>, radiativeWarmingK: readonly Float64Array[], cloudSettings: StockCloudSettings) {
  const { adiabaticGrid, specificHumidityKgPerKg, clock } = prediction
  const pointCount = adiabaticGrid.surfacePressurePa.length
  const { input, convectiveWaterSupplyKgPerM2, surfaces } = prepared
  if (radiativeWarmingK.length !== SIGMA_LAYER_COUNT
    || radiativeWarmingK.some(field => field.length !== pointCount || field.some(value => !Number.isFinite(value)))) {
    throw new RangeError('Stock radiative heating must cover the Gaussian grid')
  }
  const column: StockColumnGrid = { windMPerS: input.windMPerS,
    temperatureK: input.temperatureK.map((field, level) => field.map((value, point) => value + radiativeWarmingK[level][point])),
    specificHumidityKgPerKg: input.specificHumidityKgPerKg.map(field => field.slice()) }
  const precipitation = { convectiveKgPerM2PerS: new Float64Array(pointCount),
    stratiformKgPerM2PerS: new Float64Array(pointCount), snowfallKgPerM2PerS: new Float64Array(pointCount) }
  const radiationCloudHistory = { layerFraction: input.temperatureK.map(() => new Float64Array(pointCount)),
    liquidMassFraction: input.temperatureK.map(() => new Float64Array(pointCount)) }
  const convected = Array.from(adiabaticGrid.surfacePressurePa, (pressurePa, point) => {
    const base = { temperatureK: Float64Array.from(adiabaticGrid.layers, layer => layer.temperatureK[point]),
      specificHumidityKgPerKg: Float64Array.from(specificHumidityKgPerKg, field => field[point]) }
    const predicted = { temperatureK: Float64Array.from(column.temperatureK, field => field[point]),
      specificHumidityKgPerKg: Float64Array.from(input.specificHumidityKgPerKg, field => field[point]) }
    const surface = surfaces[point]
    const lift = convectStockColumn({ base, predicted, pressurePa, surface, physicalSpanS: clock.physicalSpanS,
      waterSupplyKgPerM2: Float64Array.from(convectiveWaterSupplyKgPerM2, field => field[point]),
      transportSupplyKgPerM2: Float64Array.from(prediction.convectiveTransportSupplyKgPerM2, field => field[point]) }, config)
    const environment = { base, pressurePa, constants: config, skinTemperatureK: surface.skinTemperatureK }
    return { lift, environment }
  })
  const adjusted = adjustStockDryConvectionColumns(convected.map(({ lift }) => lift.column), config.gasConstantJPerKgK / config.specificHeatJPerKgK)
  for (const [point, { lift, environment }] of convected.entries()) {
    const { base, pressurePa } = environment
    const stratiform = condenseStockColumn(adjusted[point], environment)
    const fallout = fallStockPrecipitation(stratiform.column, lift.condensate, stratiform.condensate, environment)
    for (const [level, layer] of column.temperatureK.entries()) {
      layer[point] = fallout.column.temperatureK[level]
      column.specificHumidityKgPerKg[level][point] = fallout.column.specificHumidityKgPerKg[level]
    }
    precipitation.convectiveKgPerM2PerS[point] = fallout.convectivePrecipitationKgPerM2 / clock.physicalSpanS
    precipitation.stratiformKgPerM2PerS[point] = fallout.stratiformPrecipitationKgPerM2 / clock.physicalSpanS
    precipitation.snowfallKgPerM2PerS[point] = fallout.snowfallKgPerM2 / clock.physicalSpanS
    const diagnosed = diagnoseStockCloud({ ...cloudSettings, base, predicted: fallout.column, pressurePa,
      gasConstantJPerKgK: config.gasConstantJPerKgK, gravityMPerS2: config.gravityMPerS2,
      convectiveLayerFlags: lift.cloudLayerFlags, convectivePrecipitationKgPerM2PerS: precipitation.convectiveKgPerM2PerS[point] })
    for (const [level, layer] of radiationCloudHistory.layerFraction.entries()) {
      layer[point] = diagnosed.layerCloudFraction[level]
      radiationCloudHistory.liquidMassFraction[level][point] = diagnosed.liquidWaterMassFraction[level]
    }
  }
  return { column, precipitation, radiationCloudHistory }
}

/** Convert one column field's forecast increment to a rate per second. */
function columnTendency(field: Float64Array, baseline: Float64Array, pointCount: number, physicalSpanS: number) {
  if (field.length !== pointCount) throw new RangeError('Invalid stock column field')
  const tendency = new Float64Array(pointCount)
  for (let point = 0; point < pointCount; point++) {
    const value = field[point]
    if (!Number.isFinite(value)) throw new RangeError('Invalid stock column field')
    tendency[point] = (value - baseline[point]) / physicalSpanS
  }
  return tendency
}

/** Recover double-precision moisture rates for the global water inventory and spectral source. */
export function stockVaporColumnTendencies(prediction: StockAtmospherePrediction, advanced: StockAdvancedColumn) {
  const { adiabaticGrid, specificHumidityKgPerKg, clock } = prediction
  if (advanced.specificHumidityKgPerKg.length !== SIGMA_LAYER_COUNT) throw new RangeError('Stock column output must cover every sigma layer')
  return advanced.specificHumidityKgPerKg.map((field, level) =>
    columnTendency(field, specificHumidityKgPerKg[level], adiabaticGrid.surfacePressurePa.length, clock.physicalSpanS))
}

/** Convert the column changes relative to the adiabatic forecast into rates for spectrum writeback. */
export function stockColumnTendencies(prediction: StockAtmospherePrediction, advanced: StockColumnGrid) {
  const { adiabaticGrid, clock } = prediction
  const pointCount = adiabaticGrid.surfacePressurePa.length
  const { physicalSpanS } = clock
  if ([advanced.temperatureK, advanced.specificHumidityKgPerKg, advanced.windMPerS].some(layers => layers.length !== SIGMA_LAYER_COUNT)) {
    throw new RangeError('Stock column output must cover every sigma layer')
  }
  /** Validate the advanced grid field and divide its increment by the physical step span. */
  const tendency = (field: Float64Array, baseline: Float64Array) => {
    return columnTendency(field, baseline, pointCount, physicalSpanS)
  }
  return {
    dryRates: adiabaticGrid.layers.map((base, level) => ({ temperatureKPerS: tendency(advanced.temperatureK[level], base.temperatureK),
      windMPerS2: { east: tendency(advanced.windMPerS[level].east, base.windMPerS.east),
        north: tendency(advanced.windMPerS[level].north, base.windMPerS.north) } })),
    specificHumidityRatesKgPerKgPerS: stockVaporColumnTendencies(prediction, advanced),
  }
}
