import { decodeCheckpointArrays, encodeCheckpointArrays } from './checkpointArrays'
import { landThermalLayerCount } from './landColumn'
import type { RadiativeAquaplanetState } from './radiativeAquaplanet'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { T21_MODE_COUNT, type RealSpectrum } from './spectralTransform'
import type { SpectralVaporState } from './spectralVaporStep'

export interface AquaplanetCheckpoint {
  readonly stepS: number
  readonly day: number
  readonly state: RadiativeAquaplanetState
  readonly vaporHistory?: SpectralVaporState
  readonly initialWaterKgPerM2: number
  readonly finalWaterKgPerM2: number
  readonly cumulativeEvaporationKgPerM2: number
  readonly cumulativeAbsoluteSeaExchangeKgPerM2: number
  readonly cumulativeRainKgPerM2: number
}

/** Serialize the aquaplanet restart and preserve the bytes of its double-precision arrays. */
export function encodeAquaplanetCheckpoint(checkpoint: AquaplanetCheckpoint) {
  return encodeCheckpointArrays(checkpoint)
}

/** Restore an aquaplanet restart and validate its grid, solver options and clock. */
export function decodeAquaplanetCheckpoint(text: string, stepS: number, pointCount: number, seaIce: boolean,
  hasLand = false, spectralVapor = false, stockRadiationOrder = false): AquaplanetCheckpoint {
  const checkpoint = decodeCheckpointArrays(text) as AquaplanetCheckpoint | null
  /** Check that a float64 array has the expected size and contains only values within the allowed bounds. */
  const buffer = (values: unknown, length: number, minimum = -Infinity) => values instanceof Float64Array
    && values.length === length && values.every(value => Number.isFinite(value) && value >= minimum)
  /** Check both components of a T21 spectrum against the expected mode count. */
  const spectrum = (value?: RealSpectrum) => buffer(value?.real, T21_MODE_COUNT) && buffer(value?.imaginary, T21_MODE_COUNT)
  /** Check that the restart contains a valid spectrum for every sigma layer. */
  const layers = (values: unknown) => Array.isArray(values) && values.length === SIGMA_LAYER_COUNT
    && Array.from(values).every(spectrum)
  if (!checkpoint || checkpoint.stepS !== stepS || !Number.isSafeInteger(checkpoint.day) || checkpoint.day <= 0
    || !Number.isSafeInteger(checkpoint.day * 86_400) || checkpoint.state?.elapsedS !== checkpoint.day * 86_400) {
    throw new TypeError('Checkpoint time or time step does not match the aquaplanet run')
  }
  const { atmosphere, slabTemperatureK, seaIce: ice, land, radiationCloudHistory } = checkpoint.state
  const { dry, moisture, previousSurfaceStressPa } = atmosphere ?? {}
  const { vaporHistory } = checkpoint
  if ((vaporHistory !== undefined) !== spectralVapor
    || (spectralVapor && (!layers(vaporHistory?.current) || !layers(vaporHistory?.previousFiltered)))) {
    throw new TypeError('Invalid or mismatched spectral vapor checkpoint history')
  }
  /** Check the per-layer radiation history against the horizontal grid and physical bounds. */
  const cloudLayers = (values: readonly Float64Array[] | undefined, maximum: number) => Array.isArray(values)
    && values.length === SIGMA_LAYER_COUNT && Array.from(values).every(field => buffer(field, pointCount, 0)
      && field.every((value: number) => value <= maximum))
  if ((radiationCloudHistory !== undefined) !== stockRadiationOrder || (stockRadiationOrder
    && (!cloudLayers(radiationCloudHistory?.layerFraction, 1) || !cloudLayers(radiationCloudHistory?.liquidMassFraction, 1)))) {
    throw new TypeError('Invalid or mismatched radiation cloud checkpoint history')
  }
  if (!spectrum(dry?.surfacePressureAnomalyPa) || !Array.isArray(dry?.layers) || dry.layers.length !== SIGMA_LAYER_COUNT
    || !dry.layers.every(layer => spectrum(layer?.vorticity) && spectrum(layer?.divergence) && spectrum(layer?.temperatureAnomalyK))
    || !buffer(moisture?.dryAirMassKgPerM2, pointCount * SIGMA_LAYER_COUNT, Number.MIN_VALUE)
    || !buffer(moisture?.mixingRatioKgPerKg, pointCount * SIGMA_LAYER_COUNT, 0)
    || !buffer(previousSurfaceStressPa, pointCount, 0) || !buffer(slabTemperatureK, pointCount, Number.MIN_VALUE)
    || (ice !== undefined) !== seaIce || (ice !== undefined && (!buffer(ice?.thicknessM, pointCount, 0)
      || !buffer(ice?.skinTemperatureK, pointCount, Number.MIN_VALUE) || !buffer(ice?.snowWaterKgPerM2, pointCount, 0)
      || !buffer(ice?.pendingBasalCoolingJPerM2, pointCount, 0) || !buffer(ice?.concentration, pointCount, 0)
      || ice.concentration.some((fraction, point) => fraction > 1 || (fraction > 0 && ice.thicknessM[point] === 0))))
    || (land !== undefined) !== hasLand || (land !== undefined && (!Array.isArray(land?.temperatureK)
      || land.temperatureK.length !== landThermalLayerCount || !land.temperatureK.every(layer => buffer(layer, pointCount, Number.MIN_VALUE))
      || !buffer(land.soilWaterKgPerM2, pointCount, 0) || !buffer(land.snowWaterKgPerM2, pointCount, 0)))
    || ![checkpoint.initialWaterKgPerM2, checkpoint.finalWaterKgPerM2, checkpoint.cumulativeAbsoluteSeaExchangeKgPerM2,
      checkpoint.cumulativeRainKgPerM2].every(value => Number.isFinite(value) && value >= 0)
    || !Number.isFinite(checkpoint.cumulativeEvaporationKgPerM2)) {
    throw new TypeError('Invalid aquaplanet checkpoint state or water ledger')
  }
  return checkpoint
}
