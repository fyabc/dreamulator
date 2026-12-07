import { describe, expect, it } from 'vitest'
import { createLongitudeFft, createT21SpectralTransform, T21_MODE_COUNT, T21_TRUNCATION, t21ModeIndex } from './spectralTransform'

const radiusM = 6_371_220
const ROUND_OFF = 1e-12
const transform = createT21SpectralTransform(radiusM)
const { grid } = transform

/** Construct an isolated spherical harmonic with specified real and imaginary coefficients. */
function mode(degree: number, order: number, real: number, imaginary = 0) {
  const spectrum = { real: new Float64Array(T21_MODE_COUNT), imaginary: new Float64Array(T21_MODE_COUNT) }
  spectrum.real[t21ModeIndex(degree, order)] = real
  spectrum.imaginary[t21ModeIndex(degree, order)] = imaginary
  return spectrum
}

/** Sample a reference function at each grid latitude and longitude. */
function field(sample: (latitude: number, longitude: number) => number): Float64Array {
  return Float64Array.from(grid.latitudesRad.flatMap(latitude => grid.longitudesRad.map(longitude => sample(latitude, longitude))))
}

/** Scale every value in a reference field. */
function scaled(field: Float64Array, scale: number): Float64Array {
  return field.map(value => value * scale)
}

/** Measure the largest absolute element error with zero as the default reference. */
function maxError(actual: Float64Array, expected?: Float64Array): number {
  return Math.max(...actual.map((value, index) => Math.abs(value - (expected?.[index] ?? 0))))
}

/** Evaluate the reference Legendre polynomial with a three-term recurrence. */
function legendreValue(degree: number, sine: number): number {
  if (degree === 0) return 1
  let prior = 1
  let previous = sine
  for (let rank = 2; rank <= degree; rank++) {
    const next = ((2 * rank - 1) * sine * previous - (rank - 1) * prior) / rank
    prior = previous
    previous = next
  }
  return previous
}

describe('high-resolution longitude FFT', () => {
  it.each([128, 192])('matches the direct complex sum and its inverse at %i longitudes', (size) => {
    const fft = createLongitudeFft(size)
    if (!fft) throw new Error('Expected a longitude FFT plan')
    const real = Float64Array.from({ length: size }, (_, point) => Math.cos(point ** 2 / 51) + point / size)
    const imaginary = Float64Array.from({ length: size }, (_, point) => Math.sin(point ** 2 / 87))
    const row = { real: real.slice(), imaginary: imaginary.slice() }
    fft(row)
    for (let order = 0; order < size; order++) {
      let expectedReal = 0
      let expectedImaginary = 0
      for (let point = 0; point < size; point++) {
        const angle = -2 * Math.PI * ((order * point) % size) / size
        expectedReal += real[point] * Math.cos(angle) - imaginary[point] * Math.sin(angle)
        expectedImaginary += real[point] * Math.sin(angle) + imaginary[point] * Math.cos(angle)
      }
      expect(Math.abs(row.real[order] - expectedReal)).toBeLessThan(size * ROUND_OFF)
      expect(Math.abs(row.imaginary[order] - expectedImaginary)).toBeLessThan(size * ROUND_OFF)
      row.imaginary[order] *= -1
    }
    fft(row)
    expect(maxError(scaled(row.real, 1 / size), real)).toBeLessThan(ROUND_OFF)
    expect(maxError(scaled(row.imaginary, -1 / size), imaginary)).toBeLessThan(ROUND_OFF)
  })
})

describe('independent T21 spherical transforms', () => {
  it('uses 32 Gaussian latitudes from north to south and 64 non-overlapping longitudes', () => {
    expect(grid.points).toBe(2048)
    expect(grid.longitudesRad).toHaveLength(64)
    expect(grid.latitudesRad).toHaveLength(32)
    expect(grid.longitudesRad[0]).toBe(0)
    expect(grid.longitudesRad[63]).toBe(63 * Math.PI / 32)
    expect(grid.latitudeWeights.every(weight => weight > 0)).toBe(true)
    expect(grid.latitudesRad.every((value, index) => index === 0 || value < grid.latitudesRad[index - 1])).toBe(true)
    for (let power = 0; power <= 63; power++) {
      const integral = grid.latitudeWeights.reduce((sum, weight, index) => sum + weight * grid.latitudeSines[index] ** power, 0)
      expect(Math.abs(integral - (power % 2 === 0 ? 2 / (power + 1) : 0))).toBeLessThan(ROUND_OFF)
    }
    expect(Math.abs(transform.areaMean(field(() => 1)) - 1)).toBeLessThan(ROUND_OFF)
    expect(Math.abs(transform.areaMean(field(latitude => Math.sin(latitude) ** 2)) - 1 / 3)).toBeLessThan(ROUND_OFF)
  })

  it('matches analytic normalization, Condon–Shortley phase and real-field conjugacy', () => {
    expect(maxError(transform.synthesize(mode(0, 0, Math.sqrt(4 * Math.PI))), field(() => 1))).toBeLessThan(ROUND_OFF)
    const norm = Math.sqrt(3 / (8 * Math.PI))
    const cosineMode = field((latitude, longitude) => -2 * norm * Math.cos(latitude) * Math.cos(longitude))
    const sineMode = field((latitude, longitude) => 2 * norm * Math.cos(latitude) * Math.sin(longitude))
    expect(maxError(transform.synthesize(mode(1, 1, 1)), cosineMode)).toBeLessThan(ROUND_OFF)
    expect(maxError(transform.synthesize(mode(1, 1, 0, 1)), sineMode)).toBeLessThan(ROUND_OFF)
    const projected = transform.analyze(sineMode)
    expect(maxError(projected.real)).toBeLessThan(ROUND_OFF)
    expect(maxError(projected.imaginary, mode(1, 1, 0, 1).imaginary)).toBeLessThan(ROUND_OFF)
    const quadrupole = field(latitude => Math.sqrt(5 / (4 * Math.PI)) * (3 * Math.sin(latitude) ** 2 - 1) / 2)
    expect(maxError(transform.synthesize(mode(2, 0, 1)), quadrupole)).toBeLessThan(ROUND_OFF)
  })

  it('recovers every band-limited unit mode and drops both excess degree and excess order', () => {
    let worst = 0
    for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
      for (let order = 0; order <= degree; order++) {
        const cases = order === 0 ? [mode(degree, order, 1)] : [mode(degree, order, 1), mode(degree, order, 0, 1)]
        for (const expected of cases) {
          const actual = transform.analyze(transform.synthesize(expected))
          worst = Math.max(worst, maxError(actual.real, expected.real), maxError(actual.imaginary, expected.imaginary))
        }
      }
    }
    expect(worst).toBeLessThan(ROUND_OFF)
    const mixed = field((latitude, longitude) => 1 + legendreValue(22, Math.sin(latitude))
      + Math.cos(latitude) ** 22 * Math.cos(22 * longitude))
    expect(maxError(transform.synthesize(transform.analyze(mixed)), field(() => 1))).toBeLessThan(ROUND_OFF)
  })

  it('differentiates a Cartesian coordinate on the sphere in the correct directions and units', () => {
    const coordinate = field((latitude, longitude) => Math.cos(latitude) * Math.cos(longitude))
    const spectrum = transform.analyze(coordinate)
    const gradient = transform.gradient(spectrum)
    const laplacian = transform.synthesize(transform.laplacian(spectrum))
    expect(maxError(scaled(gradient.east, radiusM), field((_, longitude) => -Math.sin(longitude)))).toBeLessThan(ROUND_OFF)
    expect(maxError(scaled(gradient.north, radiusM), field((latitude, longitude) => -Math.sin(latitude) * Math.cos(longitude)))).toBeLessThan(ROUND_OFF)
    expect(maxError(scaled(laplacian, radiusM ** 2 / 2), scaled(coordinate, -1))).toBeLessThan(ROUND_OFF)
  })

  it('recovers solid-body rotation with positive northern vorticity and no divergence', () => {
    const speedMs = 7
    const wind = { east: field(latitude => speedMs * Math.cos(latitude)), north: field(() => 0) }
    const { vorticity, divergence } = transform.analyzeVector(wind)
    expect(maxError(scaled(transform.synthesize(vorticity), radiusM / speedMs), field(latitude => 2 * Math.sin(latitude)))).toBeLessThan(ROUND_OFF)
    expect(maxError(scaled(transform.synthesize(divergence), radiusM / speedMs))).toBeLessThan(ROUND_OFF)
    const reconstructed = transform.windFromVorticityDivergence(vorticity, divergence)
    expect(maxError(reconstructed.east, wind.east)).toBeLessThan(speedMs * ROUND_OFF)
    expect(maxError(reconstructed.north)).toBeLessThan(speedMs * ROUND_OFF)
    expect(vorticity.real[0]).toBe(0)
    expect(divergence.real[0]).toBe(0)
  })

  it('separates non-zonal rotational and divergent modes, including the truncation edge', () => {
    const expectedVorticity = mode(21, 19, 2 / radiusM, -0.5 / radiusM)
    const expectedDivergence = mode(17, 5, -1 / radiusM, 0.25 / radiusM)
    const wind = transform.windFromVorticityDivergence(expectedVorticity, expectedDivergence)
    const { vorticity, divergence } = transform.analyzeVector(wind)
    for (const component of ['real', 'imaginary'] as const) {
      expect(maxError(scaled(vorticity[component], radiusM), scaled(expectedVorticity[component], radiusM))).toBeLessThan(ROUND_OFF)
      expect(maxError(scaled(divergence[component], radiusM), scaled(expectedDivergence[component], radiusM))).toBeLessThan(ROUND_OFF)
    }
    const coordinates = transform.analyze(field((latitude, longitude) => Math.cos(latitude) * Math.sin(longitude)))
    const irrotational = transform.analyzeVector(transform.gradient(coordinates))
    const expected = transform.laplacian(coordinates)
    for (const component of ['real', 'imaginary'] as const) {
      expect(maxError(scaled(irrotational.vorticity[component], radiusM ** 2))).toBeLessThan(ROUND_OFF)
      expect(maxError(scaled(irrotational.divergence[component], radiusM ** 2), scaled(expected[component], radiusM ** 2))).toBeLessThan(ROUND_OFF)
    }
  })

  it('rejects incompatible dimensions, non-real zonal coefficients and invalid sphere radii', () => {
    expect(() => transform.analyze(new Float64Array(32))).toThrow(RangeError)
    expect(() => transform.synthesize(mode(2, 0, 1, 1))).toThrow(RangeError)
    expect(() => createT21SpectralTransform(0)).toThrow(RangeError)
    expect(() => createT21SpectralTransform(NaN)).toThrow(RangeError)
  })
})
