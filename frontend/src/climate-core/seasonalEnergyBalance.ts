import { meridionalTransport, solveSphericalHeat, type SphericalAdvection } from './sphericalHeat.ts'

/** Inputs on equally spaced latitude bands, ordered from north to south and west to east. */
export interface SeasonalEnergyBalanceInput {
  /** Twelve equally spaced phase samples, stored month-major. Subtract the longwave intercept before passing these. */
  netForcingWm2: Float64Array
  heatCapacityJm2K: Float64Array
  longwaveSlopeWm2K: number
  /** Optional local damping of the two seasonal modes. The annual mean uses the longwave slope. */
  seasonalSlopeWm2K?: Float64Array
  diffusivityWm2K: number
  orbitalPeriodS: number
  /** Provide longitude columns for a two-dimensional grid. Latitude-only inputs have one value per band. */
  longitude?: { columns: number; diffusivityWm2K: number }
  advection?: SphericalAdvection
  /** Continue the nonlinear seasonal calculation from a previously solved temperature cycle. */
  iteration?: { initial: SeasonalTemperature; relativeTolerance: number }
  /** Report the retained harmonics and the discarded forcing separately. */
  measureHeatLedger?: boolean
}

export interface SeasonalHeatLedger {
  /** Signed retained annual forcing minus the annual linear operator. */
  globalMeanResidualWm2: number
  maxGlobalResidualWm2: number
  maxLocalResidualWm2: number
  omittedForcingRmsWm2: number
  maxGlobalOmittedForcingWm2: number
  /** Signed global mean loss from the horizontal part of the solved linear operator. */
  globalMeanHorizontalHeatSinkWm2: number
}

/** Real temperature amplitudes evaluated as mean + cosine × cos(phase) + sine × sin(phase). */
export interface SeasonalTemperature {
  meanC: Float64Array
  annual: { cosineC: Float64Array; sineC: Float64Array }
  semiannual: { cosineC: Float64Array; sineC: Float64Array }
  heatLedger?: SeasonalHeatLedger
}

const samples = 12

/** Fourier projection of month-start forcing, stored as a complex amplitude. */
export function seasonalForcingMode(netForcingWm2: Float64Array, order: number): { real: Float64Array; imag: Float64Array } {
  const size = netForcingWm2.length / samples
  const real = new Float64Array(size)
  const imag = new Float64Array(size)
  const scale = (order === 0 ? 1 : 2) / samples
  for (let month = 0; month < samples; month++) {
    const phase = 2 * Math.PI * order * month / samples
    const cosine = scale * Math.cos(phase)
    const sine = -scale * Math.sin(phase)
    for (let point = 0; point < size; point++) {
      const forcing = netForcingWm2[month * size + point]
      real[point] += cosine * forcing
      imag[point] += sine * forcing
    }
  }
  return { real, imag }
}

/** Keep the first two harmonics of the forcing and solve the periodic spherical energy balance. */
export function solveSeasonalEnergyBalance(input: SeasonalEnergyBalanceInput): SeasonalTemperature {
  const { netForcingWm2, heatCapacityJm2K, longwaveSlopeWm2K, seasonalSlopeWm2K,
    diffusivityWm2K, orbitalPeriodS, longitude, iteration, advection, measureHeatLedger } = input
  const size = heatCapacityJm2K.length
  const columns = longitude?.columns ?? 1
  const rows = size / columns
  if (!Number.isInteger(rows) || rows < 1 || netForcingWm2.length !== samples * size
      || (measureHeatLedger && !longitude)
      || (longitude && (!Number.isInteger(columns) || columns < 3
        || !Number.isFinite(longitude.diffusivityWm2K) || longitude.diffusivityWm2K < 0))
      || !Number.isFinite(longwaveSlopeWm2K) || longwaveSlopeWm2K <= 0
      || (seasonalSlopeWm2K && (!longitude || seasonalSlopeWm2K.length !== size
        || seasonalSlopeWm2K.some(value => !Number.isFinite(value) || value <= 0)))
      || !Number.isFinite(diffusivityWm2K) || diffusivityWm2K < 0
      || !Number.isFinite(orbitalPeriodS) || orbitalPeriodS <= 0
      || (advection && (!longitude || !Number.isFinite(advection.velocityScale)
        || advection.velocityScale < 0 || (advection.radiusM !== undefined
          && (!Number.isFinite(advection.radiusM) || advection.radiusM <= 0))
        || [advection.eastMs, advection.northMs]
          .some(field => field.length !== size || field.some(value => !Number.isFinite(value)))))
      || (iteration !== undefined && (!longitude || !(iteration.relativeTolerance > 0)
        || !Number.isFinite(iteration.relativeTolerance)
        || [iteration.initial.meanC, iteration.initial.annual.cosineC, iteration.initial.annual.sineC,
          iteration.initial.semiannual.cosineC, iteration.initial.semiannual.sineC].some(field => field.length !== size)))
      || heatCapacityJm2K.some(value => !Number.isFinite(value) || value < 0)
      || netForcingWm2.some(value => !Number.isFinite(value))) {
    throw new RangeError('Invalid seasonal energy-balance input')
  }

  const band = meridionalTransport(rows, diffusivityWm2K)
  const annualFrequency = 2 * Math.PI / orbitalPeriodS
  const modes = []
  const residuals: ReturnType<typeof seasonalForcingMode>[] = []
  const forcingModes: ReturnType<typeof seasonalForcingMode>[] = []
  for (let order = 0; order <= 2; order++) {
    const { real, imag } = seasonalForcingMode(netForcingWm2, order)
    if (measureHeatLedger) forcingModes.push({ real: real.slice(), imag: imag.slice() })
    const frequency = order * annualFrequency
    if (longitude) {
      const previous = iteration?.initial
      const initialMode = order === 1 ? previous?.annual : order === 2 ? previous?.semiannual : undefined
      const damping = order > 0 && seasonalSlopeWm2K ? seasonalSlopeWm2K : longwaveSlopeWm2K
      solveSphericalHeat({ real, imag }, rows, columns, heatCapacityJm2K,
        damping, diffusivityWm2K, longitude.diffusivityWm2K, frequency, {
          advection,
          ...(measureHeatLedger && { onResidual: field => { residuals[order] = field } }),
          ...(iteration && previous && {
            relativeTolerance: iteration.relativeTolerance,
            referenceRelaxation: true,
            cycleBudget: 30,
            initial: {
              real: initialMode?.cosineC ?? previous.meanC,
              imag: initialMode ? initialMode.sineC.map(value => -value) : new Float64Array(size),
            },
          }),
        })
    } else {
      solveMode(real, imag, band.north, band.south, heatCapacityJm2K, longwaveSlopeWm2K, frequency)
    }
    modes.push({ cosineC: real, sineC: imag.map(value => -value) })
  }
  return { meanC: modes[0].cosineC, annual: modes[1], semiannual: modes[2],
    ...(measureHeatLedger && { heatLedger: measureSeasonalHeat(
      netForcingWm2, residuals, forcingModes, band.area, columns, modes[0].cosineC, longwaveSlopeWm2K,
    ) }),
  }
}

/** Reconstruct the three retained harmonics at the twelve input phases. */
function measureSeasonalHeat(netForcingWm2: Float64Array, residuals: ReturnType<typeof seasonalForcingMode>[],
  forcingModes: ReturnType<typeof seasonalForcingMode>[], latitudeArea: Float64Array, columns: number,
  meanTemperatureC: Float64Array, longwaveSlopeWm2K: number): SeasonalHeatLedger {
  const points = columns * latitudeArea.length
  // Annual storage vanishes. The remainder of the measured operator, after
  // subtracting longwave and the linear residual, is horizontal transport.
  let globalMeanHorizontalHeatSinkWm2 = 0
  let globalMeanResidualWm2 = 0
  for (let i = 0; i < points; i++) {
    const weight = latitudeArea[Math.floor(i / columns)] / (2 * columns)
    const transport = forcingModes[0].real[i] - residuals[0].real[i] - longwaveSlopeWm2K * meanTemperatureC[i]
    globalMeanHorizontalHeatSinkWm2 += weight * transport
    globalMeanResidualWm2 += weight * residuals[0].real[i]
  }
  let maxGlobalResidualWm2 = 0
  let maxLocalResidualWm2 = 0
  let omittedSquares = 0
  let maxGlobalOmittedForcingWm2 = 0
  for (let month = 0; month < samples; month++) {
    const phase = 2 * Math.PI * month / samples
    const c1 = Math.cos(phase)
    const s1 = Math.sin(phase)
    const c2 = Math.cos(2 * phase)
    const s2 = Math.sin(2 * phase)
    const sample = (series: ReturnType<typeof seasonalForcingMode>[], i: number) => series[0].real[i]
      + c1 * series[1].real[i] - s1 * series[1].imag[i] + c2 * series[2].real[i] - s2 * series[2].imag[i]
    let globalResidualWm2 = 0
    let globalOmittedWm2 = 0
    for (let i = 0; i < points; i++) {
      const weight = latitudeArea[Math.floor(i / columns)] / (2 * columns)
      const residual = sample(residuals, i)
      const omitted = netForcingWm2[month * points + i] - sample(forcingModes, i)
      globalResidualWm2 += weight * residual
      globalOmittedWm2 += weight * omitted
      omittedSquares += weight * omitted * omitted / samples
      maxLocalResidualWm2 = Math.max(maxLocalResidualWm2, Math.abs(residual))
    }
    maxGlobalResidualWm2 = Math.max(maxGlobalResidualWm2, Math.abs(globalResidualWm2))
    maxGlobalOmittedForcingWm2 = Math.max(maxGlobalOmittedForcingWm2, Math.abs(globalOmittedWm2))
  }
  return { globalMeanResidualWm2, maxGlobalResidualWm2, maxLocalResidualWm2, omittedForcingRmsWm2: Math.sqrt(omittedSquares),
    maxGlobalOmittedForcingWm2, globalMeanHorizontalHeatSinkWm2 }
}

/** Eliminate neighbouring latitude bands in a complex tridiagonal solve, overwriting the forcing with temperature. */
function solveMode(
  real: Float64Array, imag: Float64Array, north: Float64Array, south: Float64Array,
  capacity: Float64Array, slope: number, frequency: number,
): void {
  const upperReal = new Float64Array(real.length)
  const upperImag = new Float64Array(real.length)
  for (let row = 0; row < real.length; row++) {
    let diagonalReal = slope + north[row] + south[row]
    let diagonalImag = frequency * capacity[row]
    if (row > 0) {
      diagonalReal += north[row] * upperReal[row - 1]
      diagonalImag += north[row] * upperImag[row - 1]
      real[row] += north[row] * real[row - 1]
      imag[row] += north[row] * imag[row - 1]
    }
    const norm = diagonalReal ** 2 + diagonalImag ** 2
    const inverseReal = diagonalReal / norm
    const inverseImag = -diagonalImag / norm
    upperReal[row] = -south[row] * inverseReal
    upperImag[row] = -south[row] * inverseImag
    const nextReal = real[row] * inverseReal - imag[row] * inverseImag
    imag[row] = imag[row] * inverseReal + real[row] * inverseImag
    real[row] = nextReal
  }
  for (let row = real.length - 2; row >= 0; row--) {
    real[row] -= upperReal[row] * real[row + 1] - upperImag[row] * imag[row + 1]
    imag[row] -= upperImag[row] * real[row + 1] + upperReal[row] * imag[row + 1]
  }
}

/** Evaluate temperature at a fractional orbit measured from the first forcing sample. */
export function seasonalTemperatureAt(cycle: SeasonalTemperature, fractionOfOrbit: number): Float64Array {
  const phase = 2 * Math.PI * fractionOfOrbit
  const annualCosine = Math.cos(phase)
  const annualSine = Math.sin(phase)
  const semiannualCosine = Math.cos(2 * phase)
  const semiannualSine = Math.sin(2 * phase)
  return cycle.meanC.map((mean, row) => mean
    + cycle.annual.cosineC[row] * annualCosine + cycle.annual.sineC[row] * annualSine
    + cycle.semiannual.cosineC[row] * semiannualCosine + cycle.semiannual.sineC[row] * semiannualSine)
}
