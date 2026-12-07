import {
  createT21SpectralTransform, T21_MODE_COUNT, T21_TRUNCATION, t21ModeIndex, type HorizontalVector, type RealSpectrum,
} from './spectralTransform'
import { createT21WebGpuTransform } from './spectralWebGpu'

const limits = { spectral: 5e-6, grid: 1e-5, areaMean: 2e-6 }
const vectorLimits = { gradientPerM: 8e-12, derivativesPerS: 1e-10, windMPerS: 5e-5 }
const radiusM = 6_371_000

/** Allocate a zeroed T21 spectrum for a test input. */
function spectrum(): RealSpectrum {
  return { real: new Float64Array(T21_MODE_COUNT), imaginary: new Float64Array(T21_MODE_COUNT) }
}

/** Seed a test spectrum with one specified complex harmonic. */
function mode(degree: number, order: number, real: number, imaginary = 0) {
  const result = spectrum()
  const index = t21ModeIndex(degree, order)
  result.real[index] = real
  result.imaginary[index] = imaginary
  return result
}

/** Seed a deterministic set of harmonics across the T21 truncation. */
function mixedSpectrum() {
  const result = spectrum()
  for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
    for (let order = 0; order <= degree; order++) {
      const index = t21ModeIndex(degree, order)
      result.real[index] = 0.08 * Math.cos(2.3 * index)
      if (order !== 0) result.imaginary[index] = 0.08 * Math.sin(0.9 * index)
    }
  }
  return result
}

/** Require identical coefficients or grid values when the same GPU operation is replayed. */
function requireReplay(label: string, actual: Float64Array, replay: Float64Array) {
  if (!actual.every((value, index) => Object.is(value, replay[index]))) {
    throw new Error(`${label}: WebGPU replay changed the output`)
  }
}

/** Check the measured error against the selected tolerance and expose its value. */
function requireError(label: string, error: number, limit: number) {
  if (!(error <= limit)) throw new Error(`${label}: error ${error} exceeds ${limit}`)
  return error
}

/** Verify that the asynchronous operation throws the expected diagnostic. */
async function requireRejection(action: Promise<unknown>, message: RegExp) {
  try {
    await action
  } catch (error) {
    if (!message.test(String(error))) throw error
    return
  }
  throw new Error(`Expected rejection: ${message}`)
}

type CpuTransform = ReturnType<typeof createT21SpectralTransform>
type SpectralProfile = NonNullable<Parameters<typeof createT21WebGpuTransform>[2]>

/** Evaluate a probe function at every latitude and longitude of the Gaussian grid. */
function gridField({ grid }: CpuTransform, valueAt: (latitude: number, longitude: number) => number) {
  const { points, latitudesRad, longitudesRad } = grid
  return Float64Array.from(
    { length: points }, (_, index) => valueAt(
      latitudesRad[Math.floor(index / longitudesRad.length)], longitudesRad[index % longitudesRad.length],
    ),
  )
}

/** Measure differences between paired complex spectral coefficient arrays. */
function compareSpectrum(label: string, expected: RealSpectrum, actual: RealSpectrum, limit: number) {
  let maxAbsolute = 0
  for (const component of ['real', 'imaginary'] as const) {
    for (const [index, value] of expected[component].entries()) {
      maxAbsolute = Math.max(maxAbsolute, Math.abs(value - actual[component][index]))
    }
  }
  for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
    if (actual.imaginary[t21ModeIndex(degree, 0)] !== 0) throw new Error(`${label}: non-real zonal coefficient`)
  }
  return requireError(label, maxAbsolute, limit)
}

/** Check accuracy and repeatability of accelerated scalar analysis and reconstruction. */
export async function exerciseScalarSpectralTransform(device: GPUDevice, profile: SpectralProfile = 'standard') {
  const cpu = createT21SpectralTransform(radiusM)
  const gpu = await createT21WebGpuTransform(device, radiusM, profile)
  const { points } = cpu.grid

  /** Measure absolute and root mean square grid errors against the CPU reference. */
  function compareGrid(label: string, expected: Float64Array, actual: Float64Array) {
    const difference = expected.map((value, index) => actual[index] - value)
    const maxAbsolute = difference.reduce((max, value) => Math.max(max, Math.abs(value)), 0)
    return {
      maxAbsolute: requireError(label, maxAbsolute, limits.grid),
      areaWeightedRms: Math.sqrt(cpu.areaMean(difference.map(value => value ** 2))),
      areaMeanError: requireError(label, Math.abs(cpu.areaMean(difference)), limits.areaMean),
    }
  }

  /** Verify the scalar forward and inverse transforms and repeat both operations for reproducibility. */
  async function check(label: string, coefficients: RealSpectrum, input = cpu.synthesize(coefficients)) {
    const analyzed = await gpu.analyze(input)
    const synthesized = await gpu.synthesize(coefficients)
    const replay = await gpu.analyze(input)
    requireReplay(label, analyzed.real, replay.real)
    requireReplay(label, analyzed.imaginary, replay.imaginary)
    requireReplay(label, synthesized, await gpu.synthesize(coefficients))
    return {
      label,
      analysisVsCpuMaxAbsolute: compareSpectrum(label, cpu.analyze(input), analyzed, limits.spectral),
      analysisVsExpectedMaxAbsolute: compareSpectrum(label, coefficients, analyzed, limits.spectral),
      synthesisVsExpected: compareGrid(label, input, synthesized),
      gridRoundTrip: compareGrid(label, input, await gpu.synthesize(analyzed)),
      spectrumRoundTripMaxAbsolute: compareSpectrum(label, coefficients, await gpu.analyze(synthesized), limits.spectral),
    }
  }

  /** Check the effect of a large constant background on the scalar analysis. */
  async function checkUniformOffset(mixed: RealSpectrum) {
    const offset = 80_000
    const shifted = { real: mixed.real.slice(), imaginary: mixed.imaginary }
    shifted.real[0] += offset * Math.sqrt(4 * Math.PI)
    const shiftedGrid = cpu.synthesize(mixed).map(value => value + offset)
    const shiftedAnalysis = await gpu.analyze(shiftedGrid)
    const additiveConstantLeakageMaxAbsolute = requireError('large uniform offset leaked into nonconstant modes',
      Math.max(...shiftedAnalysis.real.slice(1).map((value, index) => Math.abs(value - shifted.real[index + 1])),
        ...shiftedAnalysis.imaginary.map((value, index) => Math.abs(value - shifted.imaginary[index]))), limits.spectral)
    const additiveConstantAnalysisMaxAbsolute = compareSpectrum('large uniform offset', shifted, shiftedAnalysis, limits.spectral)
    const constantAnalysis = await gpu.analyze(new Float64Array(points).fill(offset))
    const constantLeakageMaxAbsolute = compareSpectrum('large constant', mode(0, 0, offset * Math.sqrt(4 * Math.PI)),
      constantAnalysis, limits.spectral)
    return { additiveConstantAnalysisMaxAbsolute, additiveConstantLeakageMaxAbsolute, constantLeakageMaxAbsolute }
  }

  try {
    await requireRejection(gpu.analyze(new Float64Array(points - 1)), /grid points/)
    await requireRejection(gpu.synthesize(mode(2, 0, 1, 1)), /must be real/)
    const constant = new Float64Array(points).fill(1.25)
    const active = gpu.analyze(constant)
    await Promise.all([active, requireRejection(gpu.analyze(constant), /already running/)])
    const mixed = mixedSpectrum()
    const offsetCheck = profile === 'standard' ? await checkUniformOffset(mixed) : undefined
    const cases = [
      await check('constant', mode(0, 0, 1.25 * Math.sqrt(4 * Math.PI)), constant),
      await check('analytic zonal sine latitude', mode(1, 0, Math.sqrt(4 * Math.PI / 3)), gridField(cpu, Math.sin)),
      await check('analytic imaginary order one', mode(1, 1, 0, Math.sqrt(2 * Math.PI / 3)),
        gridField(cpu, (latitude, longitude) => Math.cos(latitude) * Math.sin(longitude))),
      await check('highest degree zonal mode', mode(21, 0, -1)),
      await check('highest degree and order, real', mode(21, 21, 1)),
      await check('highest degree and order, imaginary', mode(21, 21, 0, -1)),
      await check('mixed spectrum', mixed),
    ]
    const inBand = cpu.synthesize(mixed)
    const outOfBand = gridField(cpu, (_, longitude) => Math.cos((T21_TRUNCATION + 1) * longitude))
    const input = inBand.map((value, index) => value + outOfBand[index])
    const projected = await gpu.analyze(input)
    const projection = {
      discardedOrderMaxAbsolute: compareSpectrum('discarded order', spectrum(), await gpu.analyze(outOfBand), limits.spectral),
      analysisVsCpuMaxAbsolute: compareSpectrum('filtered mixed spectrum', cpu.analyze(input), projected, limits.spectral),
      gridRoundTrip: compareGrid('filtered mixed grid', inBand, await gpu.synthesize(projected)),
    }
    gpu.destroy()
    await requireRejection(gpu.analyze(constant), /destroyed/)
    return { limits, cases, projection, ...offsetCheck,
      repeatExact: true, inputAndLifecycleChecks: true }
  } finally {
    gpu.destroy()
  }
}

/** Compare both grid vector components with the reference. */
function compareVector(cpu: CpuTransform, label: string, expected: HorizontalVector, actual: HorizontalVector, limit: number) {
  /** Measure the grid error of one named horizontal component. */
  function compare(component: keyof HorizontalVector) {
    const absolute = expected[component].map((value, index) => Math.abs(value - actual[component][index]))
    const maxAbsolute = absolute.reduce((max, value) => Math.max(max, value), 0)
    return {
      maxAbsolute: requireError(`${label} (${component})`, maxAbsolute, limit),
      areaWeightedRms: Math.sqrt(cpu.areaMean(absolute.map(value => value ** 2))),
    }
  }
  return { east: compare('east'), north: compare('north') }
}

type WindDerivatives = ReturnType<CpuTransform['analyzeVector']>

/** Compare spectral vorticity and divergence and check that both global means are zero. */
function compareDerivatives(label: string, expected: WindDerivatives, actual: WindDerivatives) {
  if (actual.vorticity.real[0] !== 0 || actual.divergence.real[0] !== 0) {
    throw new Error(`${label}: nonzero global vorticity or divergence`)
  }
  return {
    vorticity: compareSpectrum(`${label} vorticity`, expected.vorticity, actual.vorticity, vectorLimits.derivativesPerS),
    divergence: compareSpectrum(`${label} divergence`, expected.divergence, actual.divergence, vectorLimits.derivativesPerS),
  }
}

/** Verify the fused stock tendency projection against separate CPU operators. */
async function checkStockTendencies(cpu: CpuTransform, gpu: Awaited<ReturnType<typeof createT21WebGpuTransform>>,
  scalar: Float64Array, vector: HorizontalVector, radius: number) {
  if (!gpu.projectStockTendencies) throw new Error('The stock profile must expose the joint tendency projection')
  const heat = scalar.map(value => (1 + value) / radius)
  const potential = scalar.map(value => value * radius)
  const request = { scalar: [scalar], transport: [{ scalar: heat, vector }], momentum: [{ scalar: potential, vector }] }
  const before = gpu.readbackCount
  const actual = await gpu.projectStockTendencies(request)
  if (gpu.readbackCount !== before + 1) throw new Error('Expected a single readback for the stock tendency batch')
  const repeated = await gpu.projectStockTendencies(request)
  const differential = cpu.analyzeVector(vector)
  const heatSource = cpu.analyze(heat)
  const potentialLaplacian = cpu.laplacian(cpu.analyze(potential))
  /** Subtract the reference spectral coefficients component by component. */
  const difference = (left: RealSpectrum, right: RealSpectrum): RealSpectrum => ({
    real: left.real.map((value, mode) => value - right.real[mode]),
    imaginary: left.imaginary.map((value, mode) => value - right.imaginary[mode]),
  })
  const cases = [
    { label: 'pressure tendency', expected: cpu.analyze(scalar), actual: actual.scalar[0],
      repeated: repeated.scalar[0], limit: limits.spectral },
    { label: 'scalar transport tendency', expected: difference(heatSource, differential.divergence),
      actual: actual.transport[0], repeated: repeated.transport[0], limit: vectorLimits.derivativesPerS },
    { label: 'vorticity tendency', expected: differential.vorticity,
      actual: actual.momentum[0].vorticity, repeated: repeated.momentum[0].vorticity, limit: vectorLimits.derivativesPerS },
    { label: 'divergence tendency', expected: difference(differential.divergence, potentialLaplacian),
      actual: actual.momentum[0].divergence, repeated: repeated.momentum[0].divergence, limit: vectorLimits.derivativesPerS },
  ]
  return cases.map(({ label, expected, actual, repeated, limit }) => {
    requireReplay(label, actual.real, repeated.real)
    requireReplay(label, actual.imaginary, repeated.imaginary)
    return { label, maxAbsolute: compareSpectrum(label, expected, actual, limit) }
  })
}

/** Verify vector and gradient transforms at one sphere radius and release the GPU resources. */
async function checkVectorRadius(device: GPUDevice, sphereRadiusM: number, profile: SpectralProfile) {
  const cpu = createT21SpectralTransform(sphereRadiusM)
  const gpu = await createT21WebGpuTransform(device, sphereRadiusM, profile)
  const radius = sphereRadiusM
  const coordinate = mode(1, 1, 0, Math.sqrt(2 * Math.PI / 3))
  const analyticGradient = {
    east: gridField(cpu, (_, longitude) => Math.cos(longitude) / radius),
    north: gridField(cpu, (latitude, longitude) => -Math.sin(latitude) * Math.sin(longitude) / radius),
  }
  const axisymmetricWind = {
    east: gridField(cpu, latitude => 30 * Math.cos(latitude)),
    north: gridField(cpu, latitude => 15 * Math.cos(latitude)),
  }
  const zonalNormalization = Math.sqrt(4 * Math.PI / 3)
  const analyticDerivatives = {
    vorticity: mode(1, 0, 60 * zonalNormalization / radius),
    divergence: mode(1, 0, -30 * zonalNormalization / radius),
  }
  const mixed = mixedSpectrum()
  const mixedVorticity = spectrum()
  const mixedDivergence = spectrum()
  for (let index = 1; index < T21_MODE_COUNT; index++) {
    mixedVorticity.real[index] = 3e-5 * mixed.real[index]
    mixedVorticity.imaginary[index] = 3e-5 * mixed.imaginary[index]
    mixedDivergence.real[index] = 2e-5 * mixed.imaginary[index]
    mixedDivergence.imaginary[index] = -2e-5 * mixed.imaginary[index]
  }
  mixedDivergence.real[t21ModeIndex(3, 0)] = 2e-6
  mixedVorticity.real[0] = 0.001
  mixedDivergence.real[0] = -0.002

  try {
    const constantGradient = await gpu.gradient(mode(0, 0, 5))
    if ([constantGradient.east, constantGradient.north].some(field => field.some(value => value !== 0))) {
      throw new Error('Constant scalar has nonzero gradient')
    }
    const actualGradient = await gpu.gradient(coordinate)
    const mixedGradient = await gpu.gradient(mixed)
    const actualDerivatives = await gpu.analyzeVector(axisymmetricWind)
    const analyticWind = await gpu.windFromVorticityDivergence(analyticDerivatives.vorticity, analyticDerivatives.divergence)
    const expectedWind = cpu.windFromVorticityDivergence(mixedVorticity, mixedDivergence)
    const mixedWind = await gpu.windFromVorticityDivergence(mixedVorticity, mixedDivergence)
    const mixedDerivatives = await gpu.analyzeVector(expectedWind)
    const roundTrip = await gpu.analyzeVector(mixedWind)
    const spectralInput = {
      vorticity: { ...mixedVorticity, real: mixedVorticity.real.slice() },
      divergence: { ...mixedDivergence, real: mixedDivergence.real.slice() },
    }
    spectralInput.vorticity.real[0] = 0
    spectralInput.divergence.real[0] = 0

    const replayGradient = await gpu.gradient(mixed)
    const replayWind = await gpu.windFromVorticityDivergence(spectralInput.vorticity, spectralInput.divergence)
    const replayDerivatives = await gpu.analyzeVector(expectedWind)
    for (const component of ['east', 'north'] as const) {
      requireReplay('gradient', mixedGradient[component], replayGradient[component])
      requireReplay('wind (with and without degree zero)', mixedWind[component], replayWind[component])
    }
    for (const derivative of ['vorticity', 'divergence'] as const) {
      requireReplay(derivative, mixedDerivatives[derivative].real, replayDerivatives[derivative].real)
      requireReplay(derivative, mixedDerivatives[derivative].imaginary, replayDerivatives[derivative].imaginary)
    }
    await requireRejection(gpu.analyzeVector({ east: axisymmetricWind.east, north: new Float64Array(1) }), /grid points/)
    await requireRejection(gpu.windFromVorticityDivergence(mixedVorticity, mode(2, 0, 0, 1)), /must be real/)
    const scalar = await gpu.synthesize(mode(0, 0, Math.sqrt(4 * Math.PI)))
    requireError('scalar synthesis after vector', Math.abs(cpu.areaMean(scalar) - 1), limits.areaMean)
    const stockTendencies = profile === 'stock' ? await checkStockTendencies(cpu, gpu, cpu.synthesize(mixed), expectedWind, radius) : undefined

    return {
      radiusM: radius,
      gradientAnalytic: compareVector(cpu, 'analytic gradient', analyticGradient, actualGradient, vectorLimits.gradientPerM),
      gradientVsCpu: compareVector(cpu, 'mixed gradient', cpu.gradient(mixed), mixedGradient, vectorLimits.gradientPerM),
      derivativesAnalytic: compareDerivatives('axisymmetric wind', analyticDerivatives, actualDerivatives),
      derivativesVsCpu: compareDerivatives('mixed wind', cpu.analyzeVector(expectedWind), mixedDerivatives),
      windAnalytic: compareVector(cpu, 'analytic wind', axisymmetricWind, analyticWind, vectorLimits.windMPerS),
      windVsCpu: compareVector(cpu, 'mixed wind', expectedWind, mixedWind, vectorLimits.windMPerS),
      spectralRoundTrip: compareDerivatives('wind round trip', spectralInput, roundTrip),
      ...(stockTendencies ? { stockTendencies } : {}),
    }
  } finally {
    gpu.destroy()
  }
}

/** Run vector transform verification at both the benchmark and alternate sphere radii. */
export async function exerciseVectorSpectralTransform(device: GPUDevice, profile: SpectralProfile = 'standard') {
  const cases = [await checkVectorRadius(device, radiusM, profile), await checkVectorRadius(device, 4_100_000, profile)]
  return { limits: vectorLimits, cases, repeatExact: true, zeroModesChecked: true }
}
