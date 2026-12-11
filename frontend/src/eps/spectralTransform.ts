import { initializeStockSpectralGrid } from './stockSpectralGrid'

const { truncation, latitudes: LATITUDES, longitudes: LONGITUDES } = initializeStockSpectralGrid()
// Existing probe APIs keep their names. All operators use this Worker’s selected grid.
export const T21_TRUNCATION = truncation
export const T21_MODE_COUNT = (T21_TRUNCATION + 1) * (T21_TRUNCATION + 2) / 2

const ORDERS = T21_TRUNCATION + 1
const POINTS = LATITUDES * LONGITUDES

export interface RealSpectrum {
  readonly real: Float64Array
  readonly imaginary: Float64Array
}

export interface HorizontalVector {
  readonly east: Float64Array
  readonly north: Float64Array
}

/** Index a degree and order in the degree-major spectral coefficient array. */
export function t21ModeIndex(degree: number, order: number): number {
  return degree * (degree + 1) / 2 + order
}

/** Allocate separate zero-filled real and imaginary arrays. */
function complexBuffer(length: number): RealSpectrum {
  return { real: new Float64Array(length), imaginary: new Float64Array(length) }
}

/** Plan an unnormalised double-precision forward FFT for one longitude row. */
export function createLongitudeFft(size: number) {
  // T42 uses 128 longitudes. T63 splits its 192 longitudes into three 64-point transforms.
  const radix = size % 3 === 0 ? 3 : 1
  const blockSize = size / radix
  if (blockSize < 2 || !Number.isInteger(Math.log2(blockSize))) return undefined
  const reverse = new Uint32Array(blockSize)
  for (let index = 1; index < blockSize; index++) {
    reverse[index] = (reverse[index >> 1] >> 1) + (index % 2) * (blockSize >> 1)
  }
  const cosine = new Float64Array(size)
  const sine = new Float64Array(size)
  for (let order = 0; order < size; order++) {
    const angle = -2 * Math.PI * order / size
    cosine[order] = Math.cos(angle)
    sine[order] = Math.sin(angle)
  }
  const work = complexBuffer(size)

  /** Transform the complex row in place, reusing the same scratch arrays for each latitude. */
  return ({ real, imaginary }: RealSpectrum) => {
    for (let lane = 0; lane < radix; lane++) {
      const start = lane * blockSize
      for (let index = 0; index < blockSize; index++) {
        const source = radix * index + lane
        const target = start + reverse[index]
        work.real[target] = real[source]
        work.imaginary[target] = imaginary[source]
      }
      for (let width = 2; width <= blockSize; width *= 2) {
        const half = width / 2
        const stride = size / width
        for (let first = start; first < start + blockSize; first += width) {
          for (let offset = 0; offset < half; offset++) {
            const lower = first + offset
            const upper = lower + half
            const phase = offset * stride
            const upperReal = work.real[upper] * cosine[phase] - work.imaginary[upper] * sine[phase]
            const upperImaginary = work.real[upper] * sine[phase] + work.imaginary[upper] * cosine[phase]
            work.real[upper] = work.real[lower] - upperReal
            work.imaginary[upper] = work.imaginary[lower] - upperImaginary
            work.real[lower] += upperReal
            work.imaginary[lower] += upperImaginary
          }
        }
      }
    }
    if (radix === 1) {
      real.set(work.real)
      imaginary.set(work.imaginary)
      return
    }
    for (let order = 0; order < size; order++) {
      const index = order % blockSize
      let sumReal = work.real[index]
      let sumImaginary = work.imaginary[index]
      for (let lane = 1; lane < radix; lane++) {
        const phase = (lane * order) % size
        const value = lane * blockSize + index
        sumReal += work.real[value] * cosine[phase] - work.imaginary[value] * sine[phase]
        sumImaginary += work.real[value] * sine[phase] + work.imaginary[value] * cosine[phase]
      }
      real[order] = sumReal
      imaginary[order] = sumImaginary
    }
  }
}

/** Evaluate a Legendre polynomial and its derivative at a latitude sine. */
function legendre(degree: number, sine: number) {
  let previous = 0
  let polynomial = 1
  for (let rank = 1; rank <= degree; rank++) {
    const next = ((2 * rank - 1) * sine * polynomial - (rank - 1) * previous) / rank
    previous = polynomial
    polynomial = next
  }
  return { polynomial, derivative: degree * (previous - sine * polynomial) / (1 - sine * sine) }
}

/** Compute Gaussian latitude roots and the corresponding quadrature weights. */
function gaussianLatitudes() {
  const sines = Array<number>(LATITUDES)
  const weights = Array<number>(LATITUDES)
  for (let latitude = 0; latitude < LATITUDES / 2; latitude++) {
    let sine = Math.cos(Math.PI * (latitude + 0.75) / (LATITUDES + 0.5))
    for (let iteration = 0; ; iteration++) {
      const { polynomial, derivative } = legendre(LATITUDES, sine)
      const correction = polynomial / derivative
      sine -= correction
      if (Math.abs(correction) <= Number.EPSILON) break
      if (iteration === 19) throw new Error('EPS Gaussian latitude did not converge')
    }
    const { derivative } = legendre(LATITUDES, sine)
    const weight = 2 / ((1 - sine * sine) * derivative ** 2)
    const mirror = LATITUDES - 1 - latitude
    sines[latitude] = sine
    sines[mirror] = -sine
    weights[latitude] = weight
    weights[mirror] = weight
  }
  return { sines: Object.freeze(sines), weights: Object.freeze(weights) }
}

/** Tabulate normalized scalar spherical harmonics and their latitude and longitude derivatives. */
function latitudeBasis(sines: readonly number[], radiusM: number) {
  const scalar = new Float64Array(LATITUDES * T21_MODE_COUNT)
  const north = new Float64Array(scalar.length)
  const east = new Float64Array(scalar.length)
  for (const [latitude, sine] of sines.entries()) {
    const cosine = Math.sqrt(1 - sine * sine)
    const offset = latitude * T21_MODE_COUNT
    scalar[offset] = 1 / Math.sqrt(4 * Math.PI)
    for (let order = 0; order < ORDERS; order++) {
      const diagonal = offset + t21ModeIndex(order, order)
      if (order > 0) {
        const previous = offset + t21ModeIndex(order - 1, order - 1)
        const factor = -Math.sqrt((2 * order + 1) / (2 * order))
        scalar[diagonal] = factor * cosine * scalar[previous]
        north[diagonal] = factor * (cosine * north[previous] - sine * scalar[previous])
      }
      if (order === T21_TRUNCATION) break
      const adjacent = offset + t21ModeIndex(order + 1, order)
      const factor = Math.sqrt(2 * order + 3)
      scalar[adjacent] = factor * sine * scalar[diagonal]
      north[adjacent] = factor * (cosine * scalar[diagonal] + sine * north[diagonal])
      for (let degree = order + 2; degree <= T21_TRUNCATION; degree++) {
        const index = offset + t21ModeIndex(degree, order)
        const previous = offset + t21ModeIndex(degree - 1, order)
        const prior = offset + t21ModeIndex(degree - 2, order)
        const first = Math.sqrt((4 * degree ** 2 - 1) / (degree ** 2 - order ** 2))
        const second = Math.sqrt((2 * degree + 1) * ((degree - 1) ** 2 - order ** 2)
          / ((2 * degree - 3) * (degree ** 2 - order ** 2)))
        scalar[index] = first * sine * scalar[previous] - second * scalar[prior]
        north[index] = first * (cosine * scalar[previous] + sine * north[previous]) - second * north[prior]
      }
    }
    for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
      for (let order = 0; order <= degree; order++) {
        const index = offset + t21ModeIndex(degree, order)
        east[index] = order * scalar[index] / (radiusM * cosine)
        north[index] /= radiusM
      }
    }
  }
  return { scalar, east, north }
}

/** Validate the shape of a complex spectrum. */
export function requireSpectrum(spectrum: RealSpectrum) {
  if (spectrum.real.length !== T21_MODE_COUNT || spectrum.imaginary.length !== T21_MODE_COUNT) {
    throw new RangeError(`Expected ${T21_MODE_COUNT} spectral coefficients`)
  }
  for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
    if (spectrum.imaginary[t21ModeIndex(degree, 0)] !== 0) {
      throw new RangeError('Zonal coefficients of a real field must be real')
    }
  }
}

/** Require a field with one value at every Gaussian grid point. */
export function requireGridField(field: ArrayLike<number>) {
  if (field.length !== POINTS) throw new RangeError(`Expected ${POINTS} Gaussian grid points`)
}

/** Build the Gaussian grid, harmonic basis and longitude phases for a sphere radius. */
export function createT21SpectralTables(radiusM: number) {
  if (!Number.isFinite(radiusM) || radiusM <= 0) throw new RangeError('Expected a positive finite sphere radius')
  const { sines, weights } = gaussianLatitudes()
  const longitudeStep = 2 * Math.PI / LONGITUDES
  const longitudesRad = Object.freeze(Array.from({ length: LONGITUDES }, (_, longitude) => longitude * longitudeStep))
  const latitudesRad = Object.freeze(sines.map(sine => Math.asin(sine)))
  const basis = latitudeBasis(sines, radiusM)
  const cosine = new Float64Array(ORDERS * LONGITUDES)
  const sine = new Float64Array(cosine.length)
  for (let order = 0; order < ORDERS; order++) {
    for (let longitude = 0; longitude < LONGITUDES; longitude++) {
      const index = order * LONGITUDES + longitude
      const phase = order * longitudesRad[longitude]
      cosine[index] = Math.cos(phase)
      sine[index] = Math.sin(phase)
    }
  }

  const grid = Object.freeze({
    points: POINTS, longitudesRad, latitudesRad, latitudeSines: sines, latitudeWeights: weights,
  })
  return { grid, basis, cosine, sine, longitudeStep }
}

/** Construct the double-precision scalar and vector transforms on the selected Gaussian grid. */
export function createT21SpectralTransform(radiusM: number) {
  const { grid, basis, cosine, sine, longitudeStep } = createT21SpectralTables(radiusM)
  const weights = grid.latitudeWeights
  // Keep the direct summation order on the T21 reference grid.
  const fft = LONGITUDES >= 128 ? createLongitudeFft(LONGITUDES) : undefined
  /** Pack the quadrature weights and basis for a contiguous latitude dot product. */
  function packLatitudeProjection(coefficients: Float64Array) {
    const packed = new Float64Array(coefficients.length)
    for (let latitude = 0; latitude < LATITUDES; latitude++) {
      const start = latitude * T21_MODE_COUNT
      const weight = weights[latitude]
      for (let mode = 0; mode < T21_MODE_COUNT; mode++) {
        packed[mode * LATITUDES + latitude] = weight * coefficients[start + mode]
      }
    }
    return packed
  }
  const projection = {
    scalar: packLatitudeProjection(basis.scalar),
    east: packLatitudeProjection(basis.east),
    north: packLatitudeProjection(basis.north),
  }
  const orderStarts = new Uint32Array(ORDERS + 1)
  const orderModes = new Uint32Array(T21_MODE_COUNT)
  for (let order = 0; order < ORDERS; order++) {
    orderStarts[order + 1] = orderStarts[order] + ORDERS - order
    for (let degree = order; degree < ORDERS; degree++) {
      orderModes[orderStarts[order] + degree - order] = t21ModeIndex(degree, order)
    }
  }
  /** Group the synthesis basis by longitude order, preserving ascending degree in each sum. */
  function packLatitudeSynthesis(coefficients: Float64Array) {
    const packed = new Float64Array(coefficients.length)
    for (let latitude = 0; latitude < LATITUDES; latitude++) {
      const start = latitude * T21_MODE_COUNT
      for (let mode = 0; mode < T21_MODE_COUNT; mode++) {
        packed[start + mode] = coefficients[start + orderModes[mode]]
      }
    }
    return packed
  }
  const synthesis = fft && {
    scalar: packLatitudeSynthesis(basis.scalar),
    east: packLatitudeSynthesis(basis.east),
    north: packLatitudeSynthesis(basis.north),
  }

  /** Transform each Gaussian latitude row into the retained Fourier orders. */
  function longitudeAnalysis(field: Float64Array): RealSpectrum {
    requireGridField(field)
    const series = complexBuffer(LATITUDES * ORDERS)
    const row = fft && complexBuffer(LONGITUDES)
    for (let latitude = 0; latitude < LATITUDES; latitude++) {
      if (fft && row) {
        const start = latitude * LONGITUDES
        row.real.set(field.subarray(start, start + LONGITUDES))
        row.imaginary.fill(0)
        fft(row)
        for (let order = 0; order < ORDERS; order++) {
          const index = order * LATITUDES + latitude
          series.real[index] = row.real[order] * longitudeStep
          series.imaginary[index] = order === 0 ? 0 : row.imaginary[order] * longitudeStep
        }
        continue
      }
      for (let order = 0; order < ORDERS; order++) {
        let real = 0
        let imaginary = 0
        for (let longitude = 0; longitude < LONGITUDES; longitude++) {
          const value = field[latitude * LONGITUDES + longitude]
          const phase = order * LONGITUDES + longitude
          real += value * cosine[phase]
          imaginary -= value * sine[phase]
        }
        const index = order * LATITUDES + latitude
        series.real[index] = real * longitudeStep
        series.imaginary[index] = imaginary * longitudeStep
      }
    }
    return series
  }

  /** Project a real grid field into spectral coefficients. */
  function analyze(field: Float64Array): RealSpectrum {
    const series = longitudeAnalysis(field)
    const spectrum = complexBuffer(T21_MODE_COUNT)
    for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
      for (let order = 0; order <= degree; order++) {
        const index = t21ModeIndex(degree, order)
        const row = order * LATITUDES
        const start = index * LATITUDES
        let real = 0
        let imaginary = 0
        for (let latitude = 0; latitude < LATITUDES; latitude++) {
          const coefficient = projection.scalar[start + latitude]
          real += coefficient * series.real[row + latitude]
          imaginary += coefficient * series.imaginary[row + latitude]
        }
        spectrum.real[index] = real
        spectrum.imaginary[index] = imaginary
      }
    }
    return spectrum
  }

  /** Synthesize a real grid field using the selected latitude basis and longitude phase. */
  function render(spectrum: RealSpectrum, latitudeCoefficients: Float64Array, multiplyByI = false): Float64Array {
    const field = new Float64Array(POINTS)
    const series = complexBuffer(ORDERS)
    const row = fft && complexBuffer(LONGITUDES)
    const byOrder = fft && complexBuffer(T21_MODE_COUNT)
    if (byOrder) {
      for (let mode = 0; mode < T21_MODE_COUNT; mode++) {
        byOrder.real[mode] = spectrum.real[orderModes[mode]]
        byOrder.imaginary[mode] = spectrum.imaginary[orderModes[mode]]
      }
    }
    for (let latitude = 0; latitude < LATITUDES; latitude++) {
      const start = latitude * T21_MODE_COUNT
      if (fft && row && byOrder) {
        for (let order = 0; order < ORDERS; order++) {
          let real = 0
          let imaginary = 0
          for (let mode = orderStarts[order]; mode < orderStarts[order + 1]; mode++) {
            const factor = latitudeCoefficients[start + mode]
            real += byOrder.real[mode] * factor
            imaginary += byOrder.imaginary[mode] * factor
          }
          series.real[order] = real
          series.imaginary[order] = imaginary
        }
        // Conjugate the Hermitian spectrum so the forward FFT yields the unscaled real synthesis.
        row.real.fill(0)
        row.imaginary.fill(0)
        row.real[0] = multiplyByI ? 0 : series.real[0]
        for (let order = 1; order < ORDERS; order++) {
          const real = multiplyByI ? -series.imaginary[order] : series.real[order]
          const imaginary = multiplyByI ? series.real[order] : series.imaginary[order]
          row.real[order] = row.real[LONGITUDES - order] = real
          row.imaginary[order] = -imaginary
          row.imaginary[LONGITUDES - order] = imaginary
        }
        fft(row)
        field.set(row.real, latitude * LONGITUDES)
        continue
      }
      series.real.fill(0)
      series.imaginary.fill(0)
      for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
        for (let order = 0; order <= degree; order++) {
          const index = t21ModeIndex(degree, order)
          const factor = latitudeCoefficients[start + index]
          series.real[order] += spectrum.real[index] * factor
          series.imaginary[order] += spectrum.imaginary[index] * factor
        }
      }
      for (let longitude = 0; longitude < LONGITUDES; longitude++) {
        let value = multiplyByI ? 0 : series.real[0]
        for (let order = 1; order < ORDERS; order++) {
          const phase = order * LONGITUDES + longitude
          const real = multiplyByI ? -series.imaginary[order] : series.real[order]
          const imaginary = multiplyByI ? series.real[order] : series.imaginary[order]
          value += 2 * (real * cosine[phase] - imaginary * sine[phase])
        }
        field[latitude * LONGITUDES + longitude] = value
      }
    }
    return field
  }

  /** Reconstruct a scalar grid field from the spectrum. */
  function synthesize(spectrum: RealSpectrum): Float64Array {
    requireSpectrum(spectrum)
    return render(spectrum, synthesis ? synthesis.scalar : basis.scalar)
  }

  /** Reconstruct the physical eastward and northward gradient of a spectral field. */
  function gradient(spectrum: RealSpectrum): HorizontalVector {
    requireSpectrum(spectrum)
    const coefficients = synthesis || basis
    return { east: render(spectrum, coefficients.east, true), north: render(spectrum, coefficients.north) }
  }

  /** Apply the spherical Laplacian eigenvalues or their inverse, omitting the mean mode. */
  function scaleLaplacian(spectrum: RealSpectrum, inverse: boolean): RealSpectrum {
    requireSpectrum(spectrum)
    const result = complexBuffer(T21_MODE_COUNT)
    for (let degree = 1; degree <= T21_TRUNCATION; degree++) {
      const eigenvalue = -degree * (degree + 1) / radiusM ** 2
      const factor = inverse ? 1 / eigenvalue : eigenvalue
      for (let order = 0; order <= degree; order++) {
        const index = t21ModeIndex(degree, order)
        result.real[index] = factor * spectrum.real[index]
        result.imaginary[index] = order === 0 ? 0 : factor * spectrum.imaginary[index]
      }
    }
    return result
  }

  /** Project a grid wind onto its spectral vorticity and divergence. */
  function analyzeVector(vector: HorizontalVector): { vorticity: RealSpectrum; divergence: RealSpectrum } {
    const east = longitudeAnalysis(vector.east)
    const north = longitudeAnalysis(vector.north)
    const vorticity = complexBuffer(T21_MODE_COUNT)
    const divergence = complexBuffer(T21_MODE_COUNT)
    for (let degree = 1; degree <= T21_TRUNCATION; degree++) {
      for (let order = 0; order <= degree; order++) {
        const index = t21ModeIndex(degree, order)
        const start = index * LATITUDES
        const row = order * LATITUDES
        let divReal = 0
        let divImaginary = 0
        let vortReal = 0
        let vortImaginary = 0
        for (let latitude = 0; latitude < LATITUDES; latitude++) {
          const eastWeight = projection.east[start + latitude]
          const northWeight = projection.north[start + latitude]
          const location = row + latitude
          divReal -= eastWeight * east.imaginary[location] + northWeight * north.real[location]
          divImaginary += eastWeight * east.real[location] - northWeight * north.imaginary[location]
          vortReal += northWeight * east.real[location] - eastWeight * north.imaginary[location]
          vortImaginary += northWeight * east.imaginary[location] + eastWeight * north.real[location]
        }
        divergence.real[index] = divReal
        divergence.imaginary[index] = divImaginary
        vorticity.real[index] = vortReal
        vorticity.imaginary[index] = vortImaginary
      }
    }
    return { vorticity, divergence }
  }

  /** Reconstruct horizontal wind from spectral vorticity and divergence. */
  function windFromVorticityDivergence(vorticity: RealSpectrum, divergence: RealSpectrum): HorizontalVector {
    const rotational = gradient(scaleLaplacian(vorticity, true))
    const divergent = gradient(scaleLaplacian(divergence, true))
    for (let index = 0; index < POINTS; index++) {
      divergent.east[index] -= rotational.north[index]
      divergent.north[index] += rotational.east[index]
    }
    return divergent
  }

  /** Reconstruct the longitude means of a scalar and the eastward wind using only order-zero harmonics. */
  function zonalScalarAndWind(scalar: RealSpectrum, relativeVorticity: RealSpectrum) {
    requireSpectrum(scalar)
    requireSpectrum(relativeVorticity)
    const values = new Float64Array(LATITUDES)
    const eastWindMPerS = new Float64Array(LATITUDES)
    for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
      const mode = t21ModeIndex(degree, 0)
      const streamfunction = degree === 0 ? 0 : relativeVorticity.real[mode] * (1 / (-degree * (degree + 1) / radiusM ** 2))
      const amplitude = scalar.real[mode]
      for (let latitude = 0; latitude < LATITUDES; latitude++) {
        const index = latitude * T21_MODE_COUNT + mode
        values[latitude] += amplitude * basis.scalar[index]
        eastWindMPerS[latitude] -= streamfunction * basis.north[index]
      }
    }
    return { values, eastWindMPerS }
  }

  /** Compute a sphere-wide mean with Gaussian latitude weights and equal longitude weights. */
  function areaMean(field: ArrayLike<number>): number {
    requireGridField(field)
    let mean = 0
    for (let latitude = 0; latitude < LATITUDES; latitude++) {
      let rowSum = 0
      for (let longitude = 0; longitude < LONGITUDES; longitude++) rowSum += field[latitude * LONGITUDES + longitude]
      mean += weights[latitude] * rowSum / (2 * LONGITUDES)
    }
    return mean
  }

  return {
    grid, analyze, synthesize, gradient, analyzeVector, windFromVorticityDivergence, zonalScalarAndWind, areaMean,
    /** Apply the spherical Laplacian to the supplied spectrum. */
    laplacian: (spectrum: RealSpectrum) => scaleLaplacian(spectrum, false),
  }
}
