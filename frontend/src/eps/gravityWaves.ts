import type { RealSpectrum } from './spectralTransform'
import { T21_TRUNCATION, t21ModeIndex } from './spectralTransform'
import { closeColumnMass, hydrostaticColumn, sigmaPressureWorkFlux, SIGMA_LAYER_COUNT } from './sigmaColumn'

const DIVERGENCE_START = 1
const TEMPERATURE_START = DIVERGENCE_START + SIGMA_LAYER_COUNT
const SIZE = TEMPERATURE_START + SIGMA_LAYER_COUNT
export { SIZE as GRAVITY_FIELD_COUNT }

type SplitState = {
  surfacePressureAnomalyPa: RealSpectrum
  layers: readonly { divergence: RealSpectrum; temperatureAnomalyK: RealSpectrum }[]
}

/** Build the vertical-column operator for coupled pressure, divergence and temperature waves. */
function gravityOperator(gasConstant: number, kappa: number, referenceTemperature: number, pressure: number) {
  const matrix = new Float64Array(SIZE * SIZE)
  const basis = new Float64Array(SIGMA_LAYER_COUNT)
  const geopotential = new Float64Array(SIGMA_LAYER_COUNT)
  const interfaceFlux = new Float64Array(SIGMA_LAYER_COUNT + 1)
  for (let source = 0; source < SIGMA_LAYER_COUNT; source++) {
    basis[source] = 1
    hydrostaticColumn(basis, gasConstant, geopotential)
    basis[source] = pressure
    const pressureTendency = closeColumnMass(basis, interfaceFlux)
    matrix[DIVERGENCE_START + source] = pressureTendency
    for (let target = 0; target < SIGMA_LAYER_COUNT; target++) {
      matrix[(DIVERGENCE_START + target) * SIZE] = gasConstant * referenceTemperature / pressure
      matrix[(DIVERGENCE_START + target) * SIZE + TEMPERATURE_START + source] = geopotential[target]
      const compression = pressureTendency + sigmaPressureWorkFlux(target, interfaceFlux)
      matrix[(TEMPERATURE_START + target) * SIZE + DIVERGENCE_START + source] =
        kappa * referenceTemperature * compression / pressure
    }
    basis[source] = 0
  }
  return matrix
}

/** Factor a dense wave-system matrix in place with row pivoting. */
function factor(matrix: Float64Array) {
  const swaps = new Int32Array(SIZE)
  for (let column = 0; column < SIZE; column++) {
    let pivot = column
    for (let row = column + 1; row < SIZE; row++) {
      if (Math.abs(matrix[row * SIZE + column]) > Math.abs(matrix[pivot * SIZE + column])) pivot = row
    }
    swaps[column] = pivot
    for (let entry = 0; pivot !== column && entry < SIZE; entry++) {
      const value = matrix[column * SIZE + entry]
      matrix[column * SIZE + entry] = matrix[pivot * SIZE + entry]
      matrix[pivot * SIZE + entry] = value
    }
    const diagonal = matrix[column * SIZE + column]
    if (!Number.isFinite(diagonal) || diagonal === 0) throw new RangeError('Singular gravity-wave solve')
    for (let row = column + 1; row < SIZE; row++) {
      const multiplier = matrix[row * SIZE + column] / diagonal
      matrix[row * SIZE + column] = multiplier
      for (let entry = column + 1; entry < SIZE; entry++) {
        matrix[row * SIZE + entry] -= multiplier * matrix[column * SIZE + entry]
      }
    }
  }
  return { matrix, swaps }
}

/** Apply the saved pivots and triangular solves to the right-hand side in place. */
function solve({ matrix, swaps }: ReturnType<typeof factor>, values: Float64Array) {
  for (let row = 0; row < SIZE; row++) {
    const pivot = swaps[row]
    const value = values[row]
    values[row] = values[pivot]
    values[pivot] = value
  }
  for (let row = 0; row < SIZE; row++) {
    for (let column = 0; column < row; column++) values[row] -= matrix[row * SIZE + column] * values[column]
  }
  for (let row = SIZE - 1; row >= 0; row--) {
    for (let column = row + 1; column < SIZE; column++) values[row] -= matrix[row * SIZE + column] * values[column]
    values[row] /= matrix[row * SIZE + row]
  }
}

/** List the pressure, divergence and temperature spectra in gravity-system order. */
export function gravityFields(state: SplitState): RealSpectrum[] {
  return [state.surfacePressureAnomalyPa, ...state.layers.map(layer => layer.divergence),
    ...state.layers.map(layer => layer.temperatureAnomalyK)]
}

/** Build degree-specific linear gravity-wave operators and their semi-implicit solvers. */
export function createGravityWaves(
  radiusM: number, gasConstant: number, kappa: number, referenceTemperatureK: number, referencePressurePa: number,
) {
  const operator = gravityOperator(gasConstant, kappa, referenceTemperatureK, referencePressurePa)
  const operators = Array.from({ length: T21_TRUNCATION }, (_, index) => {
    const degree = index + 1
    const waveNumberSquared = degree * (degree + 1) / radiusM ** 2
    return operator.map((value, entry) => {
      const row = Math.floor(entry / SIZE)
      return row >= DIVERGENCE_START && row < TEMPERATURE_START ? value * waveNumberSquared : value
    })
  })
  let cachedHalfFactorS = NaN
  let factors: ReturnType<typeof factor>[] = []

  /** Add the linear wave contribution to a target spectrum and apply the implicit solve when supplied. */
  function apply(state: SplitState, target: SplitState, scale: number, halfFactorS?: number) {
    const input = gravityFields(state)
    const output = gravityFields(target)
    const values = new Float64Array(SIZE)
    for (let degree = 1; degree <= T21_TRUNCATION; degree++) {
      const matrix = operators[degree - 1]
      for (let order = 0; order <= degree; order++) {
        const index = t21ModeIndex(degree, order)
        for (const component of order === 0 ? ['real'] as const : ['real', 'imaginary'] as const) {
          for (let row = 0; row < SIZE; row++) {
            let value = 0
            for (let column = 0; column < SIZE; column++) {
              value += matrix[row * SIZE + column] * input[column][component][index]
            }
            values[row] = value
          }
          if (halfFactorS !== undefined) solve(factors[degree - 1], values)
          for (let row = 0; row < SIZE; row++) output[row][component][index] += scale * values[row]
        }
      }
    }
  }

  /** Refresh the cached implicit matrix factorizations when the half-step factor changes. */
  function prepareFactors(halfFactorS: number) {
    if (halfFactorS !== cachedHalfFactorS) {
      factors = operators.map(matrix => factor(matrix.map((value, entry) =>
        (entry % (SIZE + 1) === 0 ? 1 : 0) - halfFactorS * value,
      )))
      cachedHalfFactorS = halfFactorS
    }
  }

  return {
    /** Remove the linear gravity-wave terms from the supplied tendency in place. */
    subtract(state: SplitState, tendency: SplitState) { apply(state, tendency, -1) },
    /** Add and solve the implicit linear-wave update in the supplied result state. */
    advance(state: SplitState, result: SplitState, durationS: number) {
      const halfFactorS = durationS / 2
      prepareFactors(halfFactorS)
      apply(state, result, durationS, halfFactorS)
    },
    /** Materialize the degree-wise wave-step matrices used by GPU callers. */
    propagationMatrices(durationS: number) {
      if (!Number.isFinite(durationS) || durationS <= 0) throw new RangeError('Invalid gravity-wave duration')
      prepareFactors(durationS / 2)
      const result = new Float64Array(T21_TRUNCATION * SIZE * SIZE)
      const values = new Float64Array(SIZE)
      for (const [degreeIndex, operator] of operators.entries()) {
        for (let source = 0; source < SIZE; source++) {
          for (let target = 0; target < SIZE; target++) values[target] = operator[target * SIZE + source]
          solve(factors[degreeIndex], values)
          for (let target = 0; target < SIZE; target++) {
            result[(degreeIndex * SIZE + target) * SIZE + source] =
              Number(source === target) + durationS * values[target]
          }
        }
      }
      return result
    },
  }
}
