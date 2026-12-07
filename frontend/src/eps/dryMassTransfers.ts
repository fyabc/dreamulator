import type { ClosedAirMassTransfers } from './moistTransport'
import { closeColumnMass, SIGMA_LAYER_COUNT, SIGMA_LAYER_WIDTH } from './sigmaColumn'
import type { createT21SpectralTransform, RealSpectrum } from './spectralTransform'

export interface IntegratedPressureFlux {
  readonly vorticity: RealSpectrum
  readonly divergence: RealSpectrum
}

/** Build the conservative face-transfer diagnostics on the T21 Gaussian grid. */
export function createT21DryMassTransfers(
  transform: ReturnType<typeof createT21SpectralTransform>, radiusM: number, gravityMPerS2: number,
) {
  const { grid } = transform
  const longitudeCount = grid.longitudesRad.length
  const longitudeWidthRad = 2 * Math.PI / longitudeCount
  const rowAreaM2 = grid.latitudeWeights.map(weight => radiusM ** 2 * longitudeWidthRad * weight)
  const southWidthM = new Float64Array(grid.latitudeWeights.length)
  let southSine = 1
  for (const [row, weight] of grid.latitudeWeights.entries()) {
    southSine -= weight
    if (row + 1 < southWidthM.length) southWidthM[row] = radiusM * longitudeWidthRad * Math.sqrt(1 - southSine ** 2)
  }
  const centerCosines = grid.latitudeSines.map(sine => Math.sqrt(1 - sine ** 2))
  const pressureToLayerMass = SIGMA_LAYER_WIDTH / gravityMPerS2
  const fieldSize = grid.points * SIGMA_LAYER_COUNT

  /** Recover eastward, southward and downward air transfers from the integrated horizontal mass flux. */
  function fromIntegratedFlux(fluxes: readonly IntegratedPressureFlux[]): ClosedAirMassTransfers {
    const eastKg = new Float64Array(fieldSize)
    const southKg = new Float64Array(fieldSize)
    const downKg = new Float64Array(fieldSize)
    const divergencePa = fluxes.map(flux => transform.synthesize(flux.divergence))
    const mismatchKg = new Float64Array(grid.points)
    for (const [layer, flux] of fluxes.entries()) {
      const offset = layer * grid.points
      const vector = transform.windFromVorticityDivergence(flux.vorticity, flux.divergence)
      for (const [row, areaM2] of rowAreaM2.entries()) {
        const rowStart = row * longitudeCount
        const eastFactor = pressureToLayerMass * areaM2 / (2 * radiusM * longitudeWidthRad * centerCosines[row])
        const southFactor = -pressureToLayerMass * southWidthM[row] / 2
        for (let column = 0; column < longitudeCount; column++) {
          const point = rowStart + column
          const eastPoint = rowStart + (column + 1) % longitudeCount
          eastKg[offset + point] = (vector.east[point] + vector.east[eastPoint]) * eastFactor
          if (southFactor !== 0) {
            southKg[offset + point] = (vector.north[point] + vector.north[point + longitudeCount]) * southFactor
          }
        }
      }

      for (const [row, areaM2] of rowAreaM2.entries()) {
        const rowStart = row * longitudeCount
        let rowTotalKg = 0
        for (let column = 0; column < longitudeCount; column++) {
          const point = rowStart + column
          const index = offset + point
          const west = offset + rowStart + (column + longitudeCount - 1) % longitudeCount
          const northKg = row === 0 ? 0 : southKg[index - longitudeCount]
          const netOutKg = eastKg[index] - eastKg[west] + southKg[index] - northKg
          const mismatch = divergencePa[layer][point] * pressureToLayerMass * areaM2 - netOutKg
          mismatchKg[point] = mismatch
          rowTotalKg += mismatch
        }
        const meanMismatchKg = rowTotalKg / longitudeCount
        const southCorrectionKg = row + 1 === rowAreaM2.length ? 0 : meanMismatchKg
        let zonalCorrectionKg = 0
        let zonalSumKg = 0
        for (let column = 0; column < longitudeCount; column++) {
          const point = rowStart + column
          zonalCorrectionKg += mismatchKg[point] - meanMismatchKg
          mismatchKg[point] = zonalCorrectionKg
          zonalSumKg += zonalCorrectionKg
        }
        const zonalMeanKg = zonalSumKg / longitudeCount
        for (let column = 0; column < longitudeCount; column++) {
          const point = rowStart + column
          eastKg[offset + point] += mismatchKg[point] - zonalMeanKg
          southKg[offset + point] += southCorrectionKg
        }
      }
    }

    const column = new Float64Array(SIGMA_LAYER_COUNT)
    const interfaces = new Float64Array(SIGMA_LAYER_COUNT + 1)
    for (let point = 0; point < grid.points; point++) {
      for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) column[layer] = divergencePa[layer][point]
      closeColumnMass(column, interfaces)
      const areaOverGravity = rowAreaM2[Math.floor(point / longitudeCount)] / gravityMPerS2
      for (let layer = 0; layer < SIGMA_LAYER_COUNT - 1; layer++) {
        downKg[layer * grid.points + point] = interfaces[layer + 1] * areaOverGravity
      }
    }
    return { eastKg, southKg, downKg }
  }

  /** Convert surface pressure to the dry mass per unit area of each sigma layer. */
  function layerMassKgPerM2(surfacePressurePa: Float64Array) {
    const mass = new Float64Array(fieldSize)
    const column = surfacePressurePa.map(pressure => pressure * pressureToLayerMass)
    for (let layer = 0; layer < SIGMA_LAYER_COUNT; layer++) mass.set(column, layer * grid.points)
    return mass
  }

  return { fromIntegratedFlux, layerMassKgPerM2 }
}
