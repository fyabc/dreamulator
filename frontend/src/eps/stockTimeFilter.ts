import type { RealSpectrum } from './spectralTransform'

/** Update the leapfrog middle time level with the stock filter's sum order. */
export function filterStockSpectrum(current: RealSpectrum, previous: RealSpectrum, advanced: RealSpectrum, weight: number): RealSpectrum {
  const retained = 1 - 2 * weight
  /** Apply the weighted three-level update separately to one spectral component. */
  const filter = (component: keyof RealSpectrum) => current[component].map((value, mode) =>
    (retained * value + weight * previous[component][mode]) + weight * advanced[component][mode])
  return { real: filter('real'), imaginary: filter('imaginary') }
}
