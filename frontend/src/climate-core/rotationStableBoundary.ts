const sigma = 5.670374419e-8
const gasConstant = 287
const dryHeatCapacity = 1004
const neutralScalarCoefficient = 0.0013
const referenceWindMs = 7
const lowerLayerMassFraction = 0.1
// The dry longwave coefficient used by the existing cold-surface inversion model.
const dryAbsorptionM2Kg = 9.3e-5

/** Resolve a zero-storage, grey lower layer between the surface and free column. */
export function createRotationStableBoundary(pressurePa: number, gravityMs2: number, surfaceWindow = 0) {
  const layerEmissivity = -Math.expm1(-dryAbsorptionM2Kg * lowerLayerMassFraction * pressurePa / gravityMs2)
  const neutralWm2K = pressurePa / (gasConstant * 289)
    * dryHeatCapacity * neutralScalarCoefficient * referenceWindMs

  return (surfaceK: number, columnK: number, freeDownwardWm2: number,
    priorSensibleWm2K: number, weight: number) => {
    const surfaceUp = sigma * surfaceK ** 4
    const freeDownwardK = (freeDownwardWm2 / sigma) ** .25
    // Retain the neutral series resistance of the original aggregate exchange.
    const mixing = priorSensibleWm2K * neutralWm2K / Math.max(priorSensibleWm2K, neutralWm2K - priorSensibleWm2K)
    const layerHeightM = -gasConstant * columnK * Math.log(1 - lowerLayerMassFraction / 2) / gravityMs2
    const richardson = gravityMs2 * layerHeightM * Math.max(0, columnK - surfaceK)
      / (columnK * referenceWindMs ** 2)
    const surfaceExchange = neutralWm2K / (1 + 15 * richardson * Math.sqrt(1 + 5 * richardson))
    const source = layerEmissivity * (surfaceUp + freeDownwardWm2)
      + surfaceExchange * surfaceK + mixing * columnK
    const linear = surfaceExchange + mixing
    // Positive monotone scalar balance, bracketed by the temperatures of its sources.
    let lower = Math.min(surfaceK, freeDownwardK, columnK)
    let upper = Math.max(surfaceK, freeDownwardK, columnK)
    let boundaryAirK = (source / (linear + 2 * layerEmissivity * sigma * columnK ** 3))
    for (let iteration = 0; iteration < 12; iteration++) {
      boundaryAirK = Math.max(lower, Math.min(upper, boundaryAirK))
      const thermal = 2 * layerEmissivity * sigma * boundaryAirK ** 4
      const residual = thermal + linear * boundaryAirK - source
      if (Math.abs(residual) < 1e-9) break
      if (residual > 0) upper = boundaryAirK
      else lower = boundaryAirK
      boundaryAirK -= residual / (4 * thermal / boundaryAirK + linear)
    }
    const boundaryEmission = sigma * boundaryAirK ** 4
    const upwardChange = layerEmissivity * (boundaryEmission - surfaceUp)
    const downwardChange = layerEmissivity * (boundaryEmission - freeDownwardWm2)
    const priorSurfaceExchange = priorSensibleWm2K * (surfaceK - columnK)
    const surfaceHeatChangeWm2 = weight * (downwardChange
      - (surfaceExchange * (surfaceK - boundaryAirK) - priorSurfaceExchange))
    const airHeatChangeWm2 = weight * ((1 - surfaceWindow) * upwardChange
      + mixing * (boundaryAirK - columnK) - priorSurfaceExchange)
    return {
      boundaryAirK, surfaceHeatChangeWm2, airHeatChangeWm2,
      outgoingChangeWm2: weight * surfaceWindow * upwardChange,
      downwardChangeWm2: weight * downwardChange,
    }
  }
}
