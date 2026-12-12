import type { DryCoreConfig } from './dryCore'
import { SIGMA_CENTERS } from './sigmaColumn'
import { createT21SpectralTransform, T21_MODE_COUNT } from './spectralTransform'
import type { StockAtmosphereHistory } from './stockAtmosphereStep'

type ColdDynamics = Pick<DryCoreConfig, 'radiusM' | 'rotationRadPerS' | 'gravityMPerS2' | 'gasConstantJPerKgK'
  | 'specificHeatJPerKgK' | 'referencePressurePa'>

const standardGroundTemperatureK = 288
const referenceTemperatureK = 250
const tropopauseHeightM = 12_000
const tropopauseSmoothingK = 2
const lapseRateKPerM = 0.0065

/** Build the reference cold-start spectra and adjust the mean pressure to the prescribed terrain. */
export function createStockRestAtmosphere(seaLevelConfig: ColdDynamics, surfaceGeopotentialM2PerS2: Float64Array,
  groundTemperatureK = standardGroundTemperatureK) {
  const { gasConstantJPerKgK, gravityMPerS2, referencePressurePa: seaLevelPressurePa, radiusM } = seaLevelConfig
  const transform = createT21SpectralTransform(radiusM)
  if (surfaceGeopotentialM2PerS2.length !== transform.grid.points || surfaceGeopotentialM2PerS2.some(value => !Number.isFinite(value))
    || ![gasConstantJPerKgK, gravityMPerS2, seaLevelPressurePa, groundTemperatureK].every(value => value > 0 && Number.isFinite(value))) {
    throw new RangeError('Invalid stock rest pressure, air properties or Gaussian geopotential')
  }
  const referencePressurePa = Math.exp(Math.log(seaLevelPressurePa)
    - transform.areaMean(surfaceGeopotentialM2PerS2) / gasConstantJPerKgK / groundTemperatureK)
  const parameters = { ...seaLevelConfig, referenceTemperatureK, referencePressurePa }

  /** Evaluate the reference lapse-rate profile with a smooth tropopause transition. */
  const temperatureAtHeight = (heightM: number) => {
    const offsetK = 0.5 * lapseRateKPerM * (heightM - tropopauseHeightM)
    return groundTemperatureK - lapseRateKPerM * tropopauseHeightM + Math.sqrt(offsetK ** 2 + tropopauseSmoothingK ** 2) - offsetK
  }
  const temperatureK = new Float64Array(SIGMA_CENTERS.length)
  let previousSigma = 1
  let previousTemperatureK = groundTemperatureK
  let previousHeightM = 0
  for (let layer = SIGMA_CENTERS.length - 1; layer >= 0; layer--) {
    const sigma = SIGMA_CENTERS[layer]
    const thicknessMPerK = gasConstantJPerKgK / gravityMPerS2 * Math.log(previousSigma / sigma)
    const firstTemperatureK = temperatureAtHeight(previousHeightM + previousTemperatureK * thicknessMPerK)
    const secondTemperatureK = temperatureAtHeight(previousHeightM + 0.5 * (previousTemperatureK + firstTemperatureK) * thicknessMPerK)
    temperatureK[layer] = secondTemperatureK
    previousHeightM += 0.5 * (previousTemperatureK + secondTemperatureK) * thicknessMPerK
    previousTemperatureK = secondTemperatureK
    previousSigma = sigma
  }

  /** Encode a globally uniform value in the spherical harmonic mean mode. */
  const spectrum = (mean = 0) => {
    const real = new Float64Array(T21_MODE_COUNT)
    real[0] = mean * Math.sqrt(4 * Math.PI)
    return { real, imaginary: new Float64Array(T21_MODE_COUNT) }
  }
  const dry = { logSurfacePressureRatio: spectrum(), layers: Array.from(temperatureK, temperature => ({
    vorticity: spectrum(), divergence: spectrum(), temperatureAnomalyK: spectrum(temperature - referenceTemperatureK),
  })) }
  const vapor = Array.from(temperatureK, () => spectrum())
  const atmosphere: StockAtmosphereHistory = { dry: { current: dry, previousFiltered: dry }, vapor: { current: vapor, previousFiltered: vapor } }
  return { parameters, atmosphere, temperatureK, seaLevelPressurePa }
}
