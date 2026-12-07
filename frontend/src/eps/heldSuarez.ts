import type { DryCoreConfig, DryCoreState } from './dryCore'
import { T21_MODE_COUNT, T21_TRUNCATION, t21ModeIndex } from './spectralTransform'

export const BENCHMARK_DAY_S = 86_400
export const HELD_SUAREZ_DECAY_S = BENCHMARK_DAY_S / 2
export const HELD_SUAREZ_INITIAL_CONDITION = 'isothermal-288k-zonal-wave-3-4'

export const HELD_SUAREZ_CONFIG: DryCoreConfig = Object.freeze({
  radiusM: 6_371_220, gravityMPerS2: 9.80665, rotationRadPerS: 7.292115e-5,
  gasConstantJPerKgK: 287, specificHeatJPerKgK: 1004, referencePressurePa: 100_000, referenceTemperatureK: 288,
})

/** Return the height-dependent thermal relaxation and near-surface drag rates. */
export function heldSuarezRates(sigma: number, sinSquared: number) {
  const boundaryWeight = Math.max(0, (sigma - 0.7) / 0.3)
  const freeCooling = 1 / (40 * BENCHMARK_DAY_S)
  return {
    relaxationPerS: freeCooling + (1 / (4 * BENCHMARK_DAY_S) - freeCooling) * boundaryWeight * (1 - sinSquared) ** 2,
    dragPerS: boundaryWeight / BENCHMARK_DAY_S,
  }
}

export type HeldSuarezTemperatureProfile = 'dry' | 'moist-aquaplanet'

const equilibriumProfiles = {
  dry: { equatorK: 315, equatorToPoleK: 60 },
  'moist-aquaplanet': { equatorK: 294, equatorToPoleK: 65 },
} as const

/** Compute the prescribed equilibrium temperature for a benchmark latitude and sigma level. */
export function heldSuarezEquilibriumK(
  pressureRatio: number, sinSquared: number, kappa: number, profile: HeldSuarezTemperatureProfile = 'dry',
) {
  const { equatorK, equatorToPoleK } = equilibriumProfiles[profile]
  return Math.max(200, (equatorK - equatorToPoleK * sinSquared - 10 * Math.log(pressureRatio) * (1 - sinSquared)) * pressureRatio ** kappa)
}

/** Convert the truncation-scale e-folding time to a degree-dependent fourth-order damping rate. */
export function fourthOrderDecayPerS(efoldingS: number) {
  if (!Number.isFinite(efoldingS) || efoldingS <= 0) throw new RangeError('Expected a positive, finite diffusion timescale')
  const rates = new Float64Array(T21_MODE_COUNT)
  const cutoff = T21_TRUNCATION * (T21_TRUNCATION + 1)
  for (let degree = 1; degree <= T21_TRUNCATION; degree++) {
    const rate = ((degree * (degree + 1)) / cutoff) ** 2 / efoldingS
    rates.fill(rate, t21ModeIndex(degree, 0), t21ModeIndex(degree, degree) + 1)
  }
  return rates
}

/** Seed the dry benchmark with its reproducible spectral perturbation. */
export function heldSuarezInitialState(core: ReturnType<typeof import('./dryCore').createT21DryCore>): DryCoreState {
  const { grid, analyze } = core.transform
  const perturbation = Float64Array.from(grid.latitudeSines.flatMap(sine => grid.longitudesRad.map(longitude => {
    const cosineSquared = 1 - sine ** 2
    return 0.1 * (cosineSquared ** 1.5 * Math.cos(3 * longitude) + sine * cosineSquared ** 2 * Math.sin(4 * longitude))
  })))
  const temperature = analyze(perturbation)
  const rest = core.restState()
  return {
    surfacePressureAnomalyPa: rest.surfacePressureAnomalyPa,
    layers: rest.layers.map(layer => ({
      ...layer, temperatureAnomalyK: { real: temperature.real.slice(), imaginary: temperature.imaginary.slice() },
    })),
  }
}
