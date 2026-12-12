import type { DryCoreConfig } from './dryCore'
import { SIGMA_CENTERS, SIGMA_LAYER_COUNT } from './sigmaColumn'
import type { createT21SpectralTransform, RealSpectrum } from './spectralTransform'

const lapseRateKPerM = 0.0065
const bottomSigma = SIGMA_CENTERS[SIGMA_LAYER_COUNT - 1]

/** Use the same stock height correction for instantaneous and period pressure fields. */
export function stockSeaLevelPressureReduction(config: DryCoreConfig, terrainM2PerS2: Float64Array) {
  const { gasConstantJPerKgK: gas, gravityMPerS2 } = config
  const lapse = lapseRateKPerM / gravityMPerS2
  const bottomToSurface = 1 + gas * lapse * (1 / bottomSigma - 1)
  return (surfaceHpa: number, bottomK: number, point: number) => {
    const height = terrainM2PerS2[point]
    if (Math.abs(height) < 1e-4) return surfaceHpa
    const extrapolatedK = bottomK * bottomToSurface
    const surfaceTemperatureK = extrapolatedK < 255 ? (255 + extrapolatedK) / 2 : extrapolatedK
    const heightRatio = height / (gas * surfaceTemperatureK)
    const lapseChangeK = lapse * height
    const relativeChange = Math.abs(lapseChangeK) < 1e-6 ? 0 : lapseChangeK / surfaceTemperatureK
    // Integrate inverse temperature to second order in the fractional lapse change.
    return surfaceHpa * Math.exp(heightRatio * (1 - relativeChange / 2 + relativeChange ** 2 / 3))
  }
}

/** Reduce the reported mean surface pressure to sea level using the stock archive convention. */
export function createStockSeaLevelPressure(config: DryCoreConfig,
  transform: Pick<ReturnType<typeof createT21SpectralTransform>, 'synthesize'>, terrainM2PerS2: Float64Array) {
  const { referencePressurePa, referenceTemperatureK } = config
  const reduce = stockSeaLevelPressureReduction(config, terrainM2PerS2)
  /** Reconstruct the mean spectra before exponentiating pressure and applying the height correction. */
  return (logSurfacePressureMean: RealSpectrum, bottomTemperatureMean: RealSpectrum) => {
    const logRatio = transform.synthesize(logSurfacePressureMean)
    const temperature = transform.synthesize(bottomTemperatureMean)
    return terrainM2PerS2.map((_, point) => reduce(referencePressurePa / 100 * Math.exp(logRatio[point]),
      referenceTemperatureK + temperature[point], point))
  }
}
