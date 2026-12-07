import { decodeCheckpointArrays, encodeCheckpointArrays } from './checkpointArrays'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { T21_MODE_COUNT, type RealSpectrum } from './spectralTransform'
import { stockCoupledStepClock, type StockCoupledClock } from './stockCoupledClock'
import type { StockCoupledState } from './stockCoupledStep'
import type { StockDryState } from './stockDryStep'
import { stockSoilLayerCount } from './stockLandColumn'

const format = 'dreamulator-ourwebeps-stock-coupled-v1'

export interface StockCoupledRunInputs {
  readonly comparisonSha256: string
  readonly surfaceSha256: string
  readonly warmStartSha256?: string
  readonly clock: StockCoupledClock
}

const clockKeys = ['startStep', 'nominalStepS', 'spectralStepS', 'landStepS', 'iceStepS', 'oceanStepS'] as const
/** Check the lowercase hexadecimal format of an input SHA-256 digest. */
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
/** Check for a finite numeric value within the inclusive bounds. */
const inRange = (value: unknown, minimum: number, maximum = Infinity) => typeof value === 'number'
  && Number.isFinite(value) && value >= minimum && value <= maximum
/** Validate the length and physical range of a decoded float64 reservoir. */
const buffer = (values: unknown, length: number, minimum = -Infinity, maximum = Infinity) => values instanceof Float64Array
  && values.length === length && values.every(value => inRange(value, minimum, maximum))
/** Validate the real and imaginary T21 coefficient arrays. */
const spectrum = (value?: RealSpectrum) => buffer(value?.real, T21_MODE_COUNT) && buffer(value?.imaginary, T21_MODE_COUNT)
/** Check the sigma-layer count and apply the supplied validator to each layer. */
const layers = <Layer>(values: readonly Layer[] | undefined, valid: (layer: Layer) => boolean) => Array.isArray(values)
  && values.length === SIGMA_LAYER_COUNT && Array.from(values).every(valid)
/** Check the pressure and all atmospheric spectra in a dry time level. */
const dryState = (state?: StockDryState) => spectrum(state?.logSurfacePressureRatio) && layers(state?.layers,
  layer => spectrum(layer?.vorticity) && spectrum(layer?.divergence) && spectrum(layer?.temperatureAnomalyK))

/** Require identical model, surface, restart and clock data before accepting a checkpoint. */
function matchesInputs(stored: StockCoupledRunInputs | undefined, expected: StockCoupledRunInputs) {
  return stored?.clock && digest(expected.comparisonSha256) && digest(expected.surfaceSha256)
    && (expected.warmStartSha256 === undefined || digest(expected.warmStartSha256))
    && stored.comparisonSha256 === expected.comparisonSha256 && stored.surfaceSha256 === expected.surfaceSha256
    && stored.warmStartSha256 === expected.warmStartSha256 && clockKeys.every(key => stored.clock[key] === expected.clock[key])
}

/** Serialize the two time levels and coupled reservoirs with their input signatures and next model step. */
export function encodeStockCoupledCheckpoint(state: StockCoupledState, inputs: StockCoupledRunInputs) {
  const { nextStep } = stockCoupledStepClock(inputs.clock, state.elapsedS)
  return encodeCheckpointArrays({ format, inputs, nextStep, state })
}

/** Restore a stock restart and validate its chronology, atmospheric fields and land-ocean reservoirs. */
export function decodeStockCoupledCheckpoint(text: string, expected: StockCoupledRunInputs, landMask: Uint8Array): StockCoupledState {
  const checkpoint = decodeCheckpointArrays(text) as {
    format?: string; inputs?: StockCoupledRunInputs; nextStep?: number; state?: StockCoupledState
  } | null
  if (checkpoint?.format !== format || !matchesInputs(checkpoint.inputs, expected) || !checkpoint.state) {
    throw new TypeError('Stock coupled checkpoint version or run inputs do not match')
  }
  const { state } = checkpoint
  if (stockCoupledStepClock(expected.clock, state.elapsedS).nextStep !== checkpoint.nextStep) {
    throw new TypeError('Stock coupled checkpoint has a mismatched calendar step')
  }
  const points = landMask.length
  const { dry, vapor } = state.atmosphere ?? {}
  const { radiationCloudHistory: clouds, surface } = state
  const { land, ocean, exchange, riverWaterKgPerM2, gpuThermalState } = surface ?? {}
  const { skinTemperatureK, mixedLayerTemperatureK, thicknessM, compactness, atmosphereIceFraction, snowWaterKgPerM2,
    pendingHeatToIceWPerM2 } = ocean ?? {}
  const positive = Number.MIN_VALUE
  if (!dryState(dry?.current) || !dryState(dry?.previousFiltered) || !layers(vapor?.current, spectrum)
    || !layers(vapor?.previousFiltered, spectrum) || !layers(clouds?.layerFraction, field => buffer(field, points, 0, 1))
    || !layers(clouds?.liquidMassFraction, field => buffer(field, points, 0, 1))
    || !buffer(skinTemperatureK, points, positive) || !buffer(mixedLayerTemperatureK, points, positive)
    || !buffer(thicknessM, points, 0) || !buffer(compactness, points, 0, 1) || !buffer(atmosphereIceFraction, points, 0, 1)
    || !buffer(snowWaterKgPerM2, points, 0) || !buffer(pendingHeatToIceWPerM2, points)
    || !buffer(riverWaterKgPerM2, points, 0) || !Array.isArray(land) || land.length !== points
    || !Array.isArray(exchange) || exchange.length !== points) {
    throw new TypeError('Stock coupled checkpoint is missing a spectrum, cloud field or surface reservoir')
  }
  if (gpuThermalState !== undefined && (!buffer(gpuThermalState?.landFractionK, (1 + stockSoilLayerCount) * points)
    || !buffer(gpuThermalState?.oceanMixedFractionK, points))) throw new TypeError('Invalid stock GPU temperature fraction fields')
  for (let point = 0; point < points; point++) {
    const column = land[point]
    const boundary = exchange[point]
    const isLand = landMask[point] === 1
    if (isLand !== Boolean(column) || boundary?.land !== isLand
      || (column && (!inRange(column.skinTemperatureK, positive) || !buffer(column.soilTemperatureK, stockSoilLayerCount, positive)
        || !inRange(column.soilWaterKgPerM2, 0) || !inRange(column.snowWaterKgPerM2, 0)))
      || !inRange(boundary.skinTemperatureK, positive) || !inRange(boundary.saturationSpecificHumidityKgPerKg, 0, 1)
      || !inRange(boundary.wetness, 0) || !inRange(boundary.roughnessM, positive)
      || !Array.isArray(boundary.albedo) || boundary.albedo.length !== 2 || !boundary.albedo.every((value: unknown) => inRange(value, 0, 1))
      || (isLand ? !inRange(boundary.availableWaterKgPerM2, 0) : boundary.availableWaterKgPerM2 !== undefined)) {
      throw new TypeError(`Invalid stock coupled land or exchange state at point ${point}`)
    }
  }
  return { ...state, surface: { ...state.surface, land: land.map(column => column ?? undefined) } }
}
