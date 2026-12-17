import { saturationMixingRatioKgPerKg } from '../eps/moistColumn.ts'

const dryGas = 287.05
const vaporGas = 461.5
const specificHeat = 1004
const latentHeat = 2.5e6
export const referenceSurfaceRh = .77

// These interfaces resolve both the atmospheric window and the air next
// to the ground. The relative pressure grid is fixed across worlds.
export const interfaces = [0, 0.1616, 0.3736, 0.6336, 0.8816, 1]
export const layerMassFraction = interfaces.slice(1).map((value, i) => value - interfaces[i])
export const sigma = interfaces.slice(1).map((value, i) => (value + interfaces[i]) / 2)

const last = sigma.length - 1
// Interpolate in hydrostatic height between the free troposphere and skin.
const surfaceWeight = 1 - Math.log(sigma[last]) / Math.log(sigma[last - 1])

/** Construct a pressure-mass-normalized moist adiabat and surface inversion. */
export function createTemperatureProfile(pressurePa: number) {
  const profile = new Float64Array(sigma.length)
  const shape = new Float64Array(sigma.length)
  let previousBulkK: number | undefined
  let meanShape = 0
  return (skinK: number, bulkK: number) => {
    // Surface-only perturbations reuse the same moist adiabatic shape.
    if (bulkK !== previousBulkK) {
      const mix = saturationMixingRatioKgPerKg(bulkK, pressurePa / 2)
      const exponent = (dryGas / specificHeat) * (1 + latentHeat * mix / (dryGas * bulkK))
        / (1 + latentHeat ** 2 * mix / (specificHeat * vaporGas * bulkK ** 2))
      for (let i = 0; i < last; i++) shape[i] = sigma[i] ** exponent
      // Limit the uppermost layer to the thin-grey radiative equilibrium
      // with the layer below. It emits upward and downward.
      shape[0] = Math.max(shape[0], shape[1] / 2 ** 0.25)
      shape[last] = (1 - surfaceWeight) * shape[last - 1]
      meanShape = layerMassFraction.reduce((total, mass, i) => total + mass * shape[i], 0)
      previousBulkK = bulkK
    }
    const scale = (bulkK - layerMassFraction[last] * surfaceWeight * skinK) / meanShape
    for (let i = 0; i < sigma.length; i++) profile[i] = shape[i] * scale
    profile[last] += surfaceWeight * skinK
    return profile
  }
}

/** Manabe and Wetherald's prescribed relative humidity with a linear pressure dependence. */
export function relativeHumidityProfile(temperature: Float64Array, pressurePa: number) {
  return Float64Array.from(temperature, (value, i) => {
    const relative = referenceSurfaceRh * Math.max(0, (sigma[i] - 0.02) / 0.98)
    const mixing = relative * saturationMixingRatioKgPerKg(value, sigma[i] * pressurePa)
    return mixing / (1 + mixing)
  })
}
