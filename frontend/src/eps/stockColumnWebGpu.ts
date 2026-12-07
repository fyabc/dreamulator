import { TRIPLE_POINT_K } from './moistColumn'
import { SIGMA_LAYER_COUNT as levels } from './sigmaColumn'
import type { DryCoreConfig } from './dryCore'
import { stockSurfaceTemperatureContrasts } from './stockBoundaryLayer'
import type { StockAtmospherePrediction } from './stockAtmosphereStep'
import type { StockAdvancedColumn, StockGpuColumnWriteback } from './stockColumnStep'
import type { StockRadiationColumn, StockRadiationFluxes } from './stockRadiation'
import type { StockGpuSurfaceView, StockSurfaceSnapshot } from './stockSurfaceExchange'
import type { StockCloudSettings } from './stratiformCloud'
import { columnParameterCount, type StockColumnLayout } from './stockColumnWebGpuLayout'

export interface StockGpuRadiationGrid {
  readonly ozoneMassFraction: Float64Array
  readonly layerCloudFraction: readonly Float64Array[]
  readonly liquidWaterMassFraction: readonly Float64Array[]
  readonly incomingShortwaveWPerM2: Float64Array
  readonly zenithCosine: Float64Array
  readonly carbonDioxideMoleFraction: number
  readonly waterContinuumPerGPerCm2: number
  readonly visibleIrradianceFraction: number
  readonly rayleighSpectralScale: number
  readonly landSurfaceEmissivity: number
  readonly oceanSurfaceEmissivity: number
}

export type StockGpuLighting = Pick<StockGpuRadiationGrid, 'incomingShortwaveWPerM2' | 'zenithCosine'>
export type StockGpuCloudHistory = Pick<StockGpuRadiationGrid, 'layerCloudFraction' | 'liquidWaterMassFraction'>
export type StockGpuRadiationConstants = Omit<StockGpuRadiationGrid, keyof StockGpuLighting | keyof StockGpuCloudHistory>
export const stockGpuMaxBatchSteps = 32

export interface StockGpuColumnInput {
  readonly radiationGrid: StockGpuRadiationGrid
  /** Read the radiation input for one point. Its scratch fields are valid until the next call. */
  readonly radiationAt: (point: number) => StockRadiationColumn
  readonly prediction: StockAtmospherePrediction
  readonly surfaces: readonly StockSurfaceSnapshot[]
  readonly surfaceStepS: number
  readonly cloudSettings: StockCloudSettings
  readonly captureHeating?: boolean
  readonly surfaceView?: StockGpuSurfaceView
}

export interface StockSurfaceRadiation {
  readonly longwave: Pick<StockRadiationFluxes['longwave'], 'surfaceHeatingWPerM2' | 'outgoingAtTopWPerM2'>
  readonly shortwave: Pick<StockRadiationFluxes['shortwave'], 'surfaceHeatingWPerM2' | 'absorbedAtTopWPerM2'>
}

export type StockGpuColumnBatch = (input: StockGpuColumnInput) => Promise<ReturnType<typeof readGpuColumnFields>
  & { readonly radiation: readonly StockSurfaceRadiation[]; readonly heatingWPerM2?: readonly Float64Array[] }>

/** Pack step-dependent clocks and the configured cloud thresholds. */
export function stockGpuColumnParameters(span: number, surfaceStepS: number, cloudSettings: StockCloudSettings, keepDryRates = false) {
  const { solarDayS, criticalRelativeHumidity } = cloudSettings
  if (![span, surfaceStepS, solarDayS].every(value => Number.isFinite(value) && value > 0)
    || criticalRelativeHumidity.length !== levels || criticalRelativeHumidity.some(value => !(value >= 0 && value < 1))) {
    throw new RangeError('Invalid stock GPU column clock or cloud thresholds')
  }
  const parameters = new Float32Array(columnParameterCount)
  parameters.set([span, surfaceStepS, solarDayS])
  parameters.set(criticalRelativeHumidity, 3)
  parameters[3 + levels] = Number(keepDryRates)
  return parameters
}

/** Pack one column's wind, transport moisture and surface state beside its radiation fields. */
export function packGpuColumn(packed: Float32Array, layout: StockColumnLayout, points: number, point: number,
  { prediction, surfaces }: StockGpuColumnInput, config: DryCoreConfig, resident?: StockAtmospherePrediction['gpuDryGrid']) {
  const { adiabaticGrid, convectiveTransportSupplyKgPerM2 } = prediction
  const surface = surfaces[point]
  const { skinTemperatureK, saturationSpecificHumidityKgPerKg, wetness, roughnessM, availableWaterKgPerM2 } = surface
  if (!(Number.isFinite(skinTemperatureK) && skinTemperatureK > 0 && Number.isFinite(roughnessM) && roughnessM > 0
    && saturationSpecificHumidityKgPerKg >= 0 && saturationSpecificHumidityKgPerKg < 1
    && Number.isFinite(wetness) && wetness >= 0)
    || (availableWaterKgPerM2 !== undefined && !(Number.isFinite(availableWaterKgPerM2) && availableWaterKgPerM2 >= 0))) {
    throw new RangeError('Invalid stock GPU surface exchange inputs')
  }

  let frozenLayers = 0
  const { east, north, transport, surface: offset } = layout.input
  for (let layer = 0; layer < levels; layer++) {
    const { windMPerS, temperatureK } = adiabaticGrid.layers[layer]
    if (!resident) {
      const eastward = windMPerS.east[point]
      const northward = windMPerS.north[point]
      if (!Number.isFinite(eastward) || !Number.isFinite(northward)) throw new RangeError('Nonfinite stock GPU wind')
      packed[(east + layer) * points + point] = eastward
      packed[(north + layer) * points + point] = northward
    }
    if (!resident?.vapor) {
      const supply = convectiveTransportSupplyKgPerM2[layer][point]
      if (!Number.isFinite(supply)) throw new RangeError('Nonfinite stock GPU moisture supply')
      packed[(transport + layer) * points + point] = supply
    }
    if (temperatureK[point] <= TRIPLE_POINT_K) frozenLayers |= 1 << layer
  }
  const frozen = skinTemperatureK <= TRIPLE_POINT_K
  packed[offset * points + point] = skinTemperatureK
  packed[(offset + 1) * points + point] = saturationSpecificHumidityKgPerKg
  packed[(offset + 2) * points + point] = roughnessM
  packed[(offset + 3) * points + point] = wetness
  packed[(offset + 4) * points + point] = availableWaterKgPerM2 ?? -1
  packed[(offset + 5) * points + point] = Number(surface.land) + 2 * Number(frozen)
  packed[(offset + 6) * points + point] = frozenLayers
  const contrasts = stockSurfaceTemperatureContrasts({ temperatureK: adiabaticGrid.layers[levels - 1].temperatureK[point],
    specificHumidityKgPerKg: prediction.specificHumidityKgPerKg[levels - 1][point] }, surface, config)
  packed[(offset + 7) * points + point] = contrasts.virtualDifferenceK
  packed[(offset + 8) * points + point] = contrasts.sensibleDifferenceK
}

/** Decode the column reservoir handoff in the existing CPU grid layout. */
export function readGpuColumnFields(values: Float32Array, layout: StockColumnLayout, prediction: StockAtmospherePrediction,
  gpuColumnWriteback?: StockGpuColumnWriteback) {
  const points = prediction.adiabaticGrid.surfacePressurePa.length
  const { temperature, humidity, eastOut, northOut, cloud, liquid, exchange, rain, status } = layout.output
  /** Add the GPU increment to the original base field so an unchanged value survives the precision boundary. */
  function field(offset: number, base?: Float64Array) {
    const result = new Float64Array(points)
    for (let point = 0; point < points; point++) {
      const value = values[offset * points + point]
      if (!Number.isFinite(value)) throw new RangeError('Nonfinite stock GPU column result')
      result[point] = base ? base[point] + (value - Math.fround(base[point])) : value
    }
    return result
  }
  const specificHumidityKgPerKg = prediction.specificHumidityKgPerKg.map((base, level) => field(humidity + level, base))
  const column: StockAdvancedColumn = gpuColumnWriteback ? { specificHumidityKgPerKg, gpuColumnWriteback } : {
    specificHumidityKgPerKg,
    temperatureK: prediction.adiabaticGrid.layers.map((layer, level) => field(temperature + level, layer.temperatureK)),
    windMPerS: prediction.adiabaticGrid.layers.map(({ windMPerS }, level) =>
      ({ east: field(eastOut + level, windMPerS.east), north: field(northOut + level, windMPerS.north) })),
  }
  return {
    column,
    surface: { sensibleHeatToAirWPerM2: field(exchange), latentHeatToAirWPerM2: field(exchange + 1),
      evaporationKgPerM2PerS: field(exchange + 2), stressPa: field(exchange + 3), airTemperature2MK: field(exchange + 4) },
    precipitation: { convectiveKgPerM2PerS: field(rain), stratiformKgPerM2PerS: field(rain + 1), snowfallKgPerM2PerS: field(rain + 2) },
    radiationCloudHistory: {
      layerFraction: Array.from({ length: levels }, (_, layer) => field(cloud + layer)),
      liquidMassFraction: Array.from({ length: levels }, (_, layer) => field(liquid + layer)),
    },
    dryAdjustmentAborted: values[status * points] === 1,
  }
}
