import type { RotationHeatPhases, RotationLinearHeat } from './rotationPeriodicHeat.ts'
import type { RotationColumnTemperature } from './rotationTemperaturePrototype.ts'

interface HeatHistory {
  value: Float64Array
  residual: Float64Array
}

/** Solve the small regularized Gram system for the history coefficients. */
function solveHistorySystem(matrix: number[][], rhs: number[]) {
  for (let column = 0; column < rhs.length; column++) {
    const diagonal = matrix[column][column]
    if (!Number.isFinite(diagonal) || diagonal <= 0) return
    for (let row = column + 1; row < rhs.length; row++) {
      const factor = matrix[row][column] / diagonal
      for (let index = column + 1; index < rhs.length; index++) matrix[row][index] -= factor * matrix[column][index]
      rhs[row] -= factor * rhs[column]
    }
  }
  for (let row = rhs.length - 1; row >= 0; row--) {
    for (let index = row + 1; index < rhs.length; index++) rhs[row] -= matrix[row][index] * rhs[index]
    rhs[row] /= matrix[row][row]
  }
  return rhs
}

/** Extrapolate heat predictors in the settled part of a coupled periodic solve. */
export function createRotationHeatAcceleration(model: RotationLinearHeat, phases: number) {
  const points = model.area.length
  const fieldSize = phases * points
  const weights = Float64Array.from({ length: 4 * fieldSize }, (_, index) => {
    const point = index % points
    const field = Math.floor(index / fieldSize)
    // Express the two temperature corrections as fluxes for the area-weighted fit.
    const scale = field === 2 ? model.surfaceLossWm2K[point] : field === 3 ? model.airLossWm2K[point] : 1
    return model.area[point] * scale ** 2
  })
  const history: HeatHistory[] = []
  let previousNorm = Infinity

  function fields(forcing: RotationHeatPhases, temperatures?: RotationHeatPhases) {
    return temperatures ? [forcing.surface, forcing.air, temperatures.surface, temperatures.air]
      : [forcing.surface, forcing.air]
  }

  function capture(forcing: RotationHeatPhases, temperatures?: RotationHeatPhases) {
    const state = new Float64Array(weights.length)
    for (const [field, rows] of fields(forcing, temperatures).entries()) {
      for (const [phase, row] of rows.entries()) state.set(row, field * fieldSize + phase * points)
    }
    return state
  }

  function apply(previous: Float64Array, forcing: RotationHeatPhases, temperatures?: RotationHeatPhases) {
    const value = capture(forcing, temperatures)
    const residual = value.map((item, index) => item - previous[index])
    const dot = (left: Float64Array, right: Float64Array) =>
      left.reduce((sum, item, index) => sum + item * right[index] * weights[index], 0)
    const norm = dot(residual, residual)
    if (norm > 2 * previousNorm) history.length = 0
    previousNorm = norm
    history.push({ value, residual })
    if (history.length < 2) return
    if (history.length > 5) history.shift()

    const changes = history.slice(1).map((item, index) => ({
      residual: item.residual.map((component, point) => component - history[index].residual[point]),
      value: item.value.map((component, point) => component - history[index].value[point]),
    }))
    const gram = changes.map((a, i) => changes.map((b, j) => dot(a.residual, b.residual) + (i === j ? norm * 1e-8 : 0)))
    const coefficients = solveHistorySystem(gram, changes.map(change => dot(change.residual, residual)))
    if (!coefficients) return
    const magnitude = coefficients.reduce((sum, coefficient) => sum + Math.abs(coefficient), 0)
    if (!(magnitude > 0 && Number.isFinite(magnitude))) return
    const fraction = Math.min(1, 12 / magnitude)
    const correction = new Float64Array(value.length)
    changes.forEach((change, j) => change.value.forEach((component, i) => { correction[i] -= coefficients[j] * component }))
    const accelerated = value.map((component, index) => component + fraction * correction[index])
    if (accelerated.some(component => !Number.isFinite(component))) return
    for (const [field, rows] of fields(forcing, temperatures).entries()) {
      for (const [phase, row] of rows.entries()) {
        const first = field * fieldSize + phase * points
        row.set(accelerated.subarray(first, first + points))
      }
    }
  }

  return { capture, apply }
}

/** Relax the steady surface and air update together using its last two residuals. */
export function createRotationSteadyRelaxation(area: Float64Array) {
  let previous: Float64Array | undefined
  let relaxation = .25
  return (guess: RotationColumnTemperature, next: RotationColumnTemperature, iteration: number) => {
    const residual = new Float64Array(2 * area.length)
    let product = 0
    let differenceNorm = 0
    let maxStepK = 0
    for (let i = 0; i < area.length; i++) {
      const airIndex = area.length + i
      residual[i] = next.surfaceK[i] - guess.surfaceK[i]
      residual[airIndex] = next.airK[i] - guess.airK[i]
      maxStepK = Math.max(maxStepK, Math.abs(residual[i]), Math.abs(residual[airIndex]))
      if (!previous) continue
      const skin = residual[i] - previous[i]
      const air = residual[airIndex] - previous[airIndex]
      product += area[i] * (skin * previous[i] + air * previous[airIndex])
      differenceNorm += area[i] * (skin ** 2 + air ** 2)
    }
    if (iteration > 30 && differenceNorm > 0) {
      const estimate = -relaxation * product / differenceNorm
      relaxation = Number.isFinite(estimate) && estimate > 0 ? Math.max(.125, Math.min(.65, estimate)) : .25
    }
    previous = residual
    next.surfaceK = next.surfaceK.map((value, i) => guess.surfaceK[i] + relaxation * (value - guess.surfaceK[i]))
    next.airK = next.airK.map((value, i) => guess.airK[i] + relaxation * (value - guess.airK[i]))
    return maxStepK
  }
}
