import type { DryLayerState } from './dryCore'
import type { createT21SpectralTransform, HorizontalVector, RealSpectrum } from './spectralTransform'

export type WindTransform = ReturnType<typeof createT21SpectralTransform>

const solveTolerance = 2e-12

/** Scale both horizontal wind components by the same grid field. */
export function multiplyWind(vector: HorizontalVector, weight: Float64Array): HorizontalVector {
  return {
    east: vector.east.map((value, point) => value * weight[point]),
    north: vector.north.map((value, point) => value * weight[point]),
  }
}

/** Solve the pressure-weighted momentum constraint in the resolved spectral subspace. */
export function solveProjectedMomentum(transform: WindTransform, momentum: HorizontalVector, inertia: Float64Array) {
  const { grid, areaMean, analyzeVector, windFromVorticityDivergence } = transform
  /** Remove unresolved wind components through vector analysis and reconstruction. */
  const project = (vector: HorizontalVector) => {
    const { vorticity, divergence } = analyzeVector(vector)
    return windFromVorticityDivergence(vorticity, divergence)
  }
  /** Compute the Gaussian area-mean inner product of two horizontal wind fields. */
  const dot = (left: HorizontalVector, right: HorizontalVector) =>
    areaMean(left.east.map((value, point) => value * right.east[point] + left.north[point] * right.north[point]))

  const increment = { east: new Float64Array(grid.points), north: new Float64Array(grid.points) }
  const residual = project(momentum)
  const direction = { east: residual.east.slice(), north: residual.north.slice() }
  let residualSquared = dot(residual, residual)
  const initialResidualSquared = residualSquared
  const toleranceSquared = initialResidualSquared * solveTolerance ** 2
  let iterations = 0
  while (residualSquared > toleranceSquared && iterations < 100) {
    const applied = project(multiplyWind(direction, inertia))
    const scale = residualSquared / dot(direction, applied)
    if (!(scale > 0 && Number.isFinite(scale))) throw new Error('Projected wind system lost positive inertia')
    for (let point = 0; point < grid.points; point++) {
      increment.east[point] += scale * direction.east[point]
      increment.north[point] += scale * direction.north[point]
      residual.east[point] -= scale * applied.east[point]
      residual.north[point] -= scale * applied.north[point]
    }
    const nextResidualSquared = dot(residual, residual)
    const ratio = nextResidualSquared / residualSquared
    for (let point = 0; point < grid.points; point++) {
      direction.east[point] = residual.east[point] + ratio * direction.east[point]
      direction.north[point] = residual.north[point] + ratio * direction.north[point]
    }
    residualSquared = nextResidualSquared
    iterations++
  }
  if (!(residualSquared <= toleranceSquared)) throw new Error('Projected wind solve did not converge')
  return { delta: analyzeVector(increment), iterations,
    relativeSolverResidual: initialResidualSquared > 0 ? Math.sqrt(residualSquared / initialResidualSquared) : 0 }
}

/** Add a spectral increment to both components of the base spectrum. */
function addSpectrum(base: RealSpectrum, change: RealSpectrum) {
  return { real: base.real.map((value, mode) => value + change.real[mode]),
    imaginary: base.imaginary.map((value, mode) => value + change.imaginary[mode]) }
}

/** Apply the projected vorticity and divergence increments to an atmospheric layer. */
export function addWindIncrement(layer: DryLayerState, delta: Pick<DryLayerState, 'vorticity' | 'divergence'>): DryLayerState {
  return { ...layer, vorticity: addSpectrum(layer.vorticity, delta.vorticity),
    divergence: addSpectrum(layer.divergence, delta.divergence) }
}
