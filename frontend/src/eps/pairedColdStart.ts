import type { createT21DryCore, DryCoreConfig } from './dryCore'
import { SIGMA_CENTERS } from './sigmaColumn'

type InitialStateCore = Pick<ReturnType<typeof createT21DryCore>, 'restState' | 'transform' | 'readLayerMassKgPerM2'>

/** Build the prescribed cold spectral rest state used for pairing with the reference solver. */
export function createPairedColdStart(core: InitialStateCore, config: DryCoreConfig, surfaceGeopotentialM2PerS2?: Float64Array) {
  const { gasConstantJPerKgK, gravityMPerS2, referencePressurePa, referenceTemperatureK } = config
  const { analyze, areaMean, grid } = core.transform
  if (surfaceGeopotentialM2PerS2 && (surfaceGeopotentialM2PerS2.length !== grid.points
    || surfaceGeopotentialM2PerS2.some(value => !Number.isFinite(value)))) {
    throw new RangeError('Cold-start geopotential must cover the Gaussian grid')
  }
  const meanGeopotentialM2PerS2 = surfaceGeopotentialM2PerS2 ? areaMean(surfaceGeopotentialM2PerS2) : 0
  const exponent = gasConstantJPerKgK * 0.0065 / gravityMPerS2
  const pressureAnomalyPa = meanGeopotentialM2PerS2 === 0 ? 0
    : referencePressurePa * Math.expm1(-meanGeopotentialM2PerS2 / (gasConstantJPerKgK * referenceTemperatureK))
  const rest = core.restState()
  rest.surfacePressureAnomalyPa.real[0] = pressureAnomalyPa * Math.sqrt(4 * Math.PI)
  const dry = { ...rest, layers: rest.layers.map((layer, index) => {
    const temperatureK = Math.max(210, referenceTemperatureK * SIGMA_CENTERS[index] ** exponent)
    const temperatureAnomalyK = analyze(new Float64Array(grid.points).fill(temperatureK - referenceTemperatureK))
    return { ...layer, temperatureAnomalyK }
  }) }
  return { dry, moisture: {
    dryAirMassKgPerM2: core.readLayerMassKgPerM2(dry), mixingRatioKgPerKg: new Float64Array(grid.points * SIGMA_CENTERS.length),
  } }
}
