export const SIGMA_LAYER_COUNT = 10
export const SIGMA_LAYER_WIDTH = 1 / SIGMA_LAYER_COUNT
export const SIGMA_CENTERS = Object.freeze(Array.from(
  { length: SIGMA_LAYER_COUNT }, (_, layer) => (layer + 0.5) * SIGMA_LAYER_WIDTH,
))

const logThickness = SIGMA_CENTERS.map((_, layer) => layer === 0 ? 0 : Math.log1p(1 / layer))
const hydrostaticMeanFactor = logThickness.map((thickness, layer) => 1 - layer * thickness)
const upperWorkWeight = logThickness.map((thickness, layer) => layer === 0 ? 0 : thickness - hydrostaticMeanFactor[layer])

/** Integrate layer geopotential from the surface upward on the sigma grid. */
export function hydrostaticColumn(
  temperatureK: Float64Array, gasConstant: number, layerGeopotential: Float64Array,
): void {
  let lowerGeopotential = 0
  for (let layer = SIGMA_LAYER_COUNT - 1; layer >= 0; layer--) {
    const gasTemperature = gasConstant * temperatureK[layer]
    layerGeopotential[layer] = lowerGeopotential + gasTemperature * hydrostaticMeanFactor[layer]
    lowerGeopotential += gasTemperature * logThickness[layer]
  }
}

/** Close column mass to obtain the surface pressure tendency and interior interface fluxes. */
export function closeColumnMass(fluxDivergencePaPerS: Float64Array, interfaceFluxPaPerS: Float64Array): number {
  let pressureTendencyPaPerS = 0
  for (const divergence of fluxDivergencePaPerS) pressureTendencyPaPerS -= SIGMA_LAYER_WIDTH * divergence
  interfaceFluxPaPerS[0] = 0
  for (let layer = 0; layer < SIGMA_LAYER_COUNT - 1; layer++) {
    interfaceFluxPaPerS[layer + 1] = interfaceFluxPaPerS[layer]
      - SIGMA_LAYER_WIDTH * (pressureTendencyPaPerS + fluxDivergencePaPerS[layer])
  }
  interfaceFluxPaPerS[SIGMA_LAYER_COUNT] = 0
  return pressureTendencyPaPerS
}

/** Evaluate the pressure work at the specified layer using adjacent sigma-interface fluxes. */
export function sigmaPressureWorkFlux(layer: number, interfaceFluxPaPerS: Float64Array): number {
  return (upperWorkWeight[layer] * interfaceFluxPaPerS[layer]
    + hydrostaticMeanFactor[layer] * interfaceFluxPaPerS[layer + 1]) / SIGMA_LAYER_WIDTH
}
