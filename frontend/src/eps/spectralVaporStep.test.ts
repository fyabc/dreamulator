import { describe, expect, it } from 'vitest'
import { createCoupledSpectralVapor } from './coupledSpectralVapor'
import { HELD_SUAREZ_CONFIG } from './heldSuarez'
import { createT21MoistAquaplanet, type AsyncMoistDynamics } from './moistAquaplanet'
import { SIGMA_LAYER_COUNT } from './sigmaColumn'
import { createT21SpectralTransform, t21ModeIndex, T21_MODE_COUNT } from './spectralTransform'
import type { RealSpectrum } from './spectralTransform'
import { createT21SpectralVaporStep } from './spectralVaporStep'

const radiusM = 6_371_220
const gravityMPerS2 = 9.80665
const referencePressurePa = 100_000
const rotationRadPerS = 2 * Math.PI / 86_400
const transform = createT21SpectralTransform(radiusM)
const { points } = transform.grid
const stepper = createT21SpectralVaporStep(radiusM, gravityMPerS2, referencePressurePa, rotationRadPerS)
/** Build a uniform Gaussian-grid field for the transport test. */
const gridField = (value = 0) => new Float64Array(points).fill(value)
/** Build one test value for each sigma layer. */
const layersOf = <Value>(make: (layer: number) => Value) => Array.from({ length: SIGMA_LAYER_COUNT }, (_, layer) => make(layer))
/** Encode an exact uniform test field in the spherical harmonic mean mode. */
const spectrum = (mean: number) => ({
  real: Float64Array.from({ length: T21_MODE_COUNT }, (_, index) => index === 0 ? mean * Math.sqrt(4 * Math.PI) : 0),
  imaginary: new Float64Array(T21_MODE_COUNT),
})
/** Construct zero-motion vapor forcing at the reference surface pressure. */
const forcing = () => ({
  windsMPerS: layersOf(() => ({ east: gridField(), north: gridField() })),
  downwardSigmaVelocityPerS: layersOf(() => gridField()).slice(1),
  predictedSurfacePressurePa: gridField(1.2 * referencePressurePa),
  predictorSpanS: 1_800,
  timeFilter: 0.1,
})

describe('T21 two-time-level vapor step', () => {
  it('keeps stock pressure and vapor reconstruction, transport and writeback in double precision', async () => {
    const syntheses: number[] = []
    const analyzed: Float64Array[] = []
    const raw = createT21SpectralVaporStep(radiusM, gravityMPerS2, referencePressurePa, rotationRadPerS, {
      /** Execute fixture transforms and record the requested synthesis batch sizes. */
      batch: async operations => {
        if (operations.synthesize) syntheses.push(operations.synthesize.length)
        return {
          synthesize: operations.synthesize?.map(([value]) => transform.synthesize(value).map(Math.fround)) ?? [],
          analyze: operations.analyze?.map(([value]) => {
            analyzed.push(value)
            return transform.analyze(value)
          }) ?? [],
          analyzeVector: operations.analyzeVector?.map(([value]) => transform.analyzeVector(value)) ?? [],
          windFromVorticityDivergence: [], gradient: [],
        }
      },
    }, 'stock')
    const current = layersOf(layer => spectrum(layer === 0 ? -0.0002 : 0.004))
    const previousFiltered = layersOf(() => spectrum(0.004))
    const logPressure = spectrum(Math.log(1.25))
    const reconstructed = await raw.readStockDynamics(logPressure, current)
    expect(syntheses).toEqual([])
    expect(reconstructed.signedScaledHumidity[0][0]).toBe(transform.synthesize(current[0])[0])
    expect(reconstructed.specificHumidity[0][0]).toBe(reconstructed.signedScaledHumidity[0][0]
      / Math.exp(transform.synthesize(logPressure)[0]))
    expect(reconstructed.specificHumidity[0][0]).toBeLessThan(0)
    const input = forcing()
    input.downwardSigmaVelocityPerS[0].fill(1e-6)
    const stockForcing = { ...input, stock: {
      physicalSpanS: input.predictorSpanS, filterHistory: true, signedScaledHumidity: reconstructed.signedScaledHumidity,
    } }
    const prediction = await raw.predict({ current, previousFiltered }, stockForcing)
    const doublePrecision = createT21SpectralVaporStep(radiusM, gravityMPerS2, referencePressurePa, rotationRadPerS, undefined, 'stock')
    const reference = await doublePrecision.predict({ current, previousFiltered }, stockForcing)
    expect(syntheses).toEqual([])
    expect(analyzed).toHaveLength(0)
    expect(prediction.predictor).toEqual(reference.predictor)
    expect(prediction.specificHumidityKgPerKg).toEqual(reference.specificHumidityKgPerKg)
    const wetRate = 4e-8
    const wetRates = layersOf(() => gridField(wetRate))
    const updated = await raw.finish(prediction, wetRates)
    const expectedRate = wetRate * input.predictedSurfacePressurePa[0] / referencePressurePa
    expect(analyzed).toHaveLength(0)
    expect(updated).toEqual(await doublePrecision.finish(reference, wetRates))
    expect(updated.current[0].real[0]).toBeCloseTo(prediction.predictor[0].real[0]
      + input.predictorSpanS * expectedRate * Math.sqrt(4 * Math.PI), 16)
    expect(updated.previousFiltered[0].real[0]).toBe((0.8 * current[0].real[0] + 0.1 * previousFiltered[0].real[0])
      + 0.1 * updated.current[0].real[0])
  })

  it('includes negative-humidity repair in the stock rate before spectral projection and applies implicit damping afterward', async () => {
    const stock = createT21SpectralVaporStep(radiusM, gravityMPerS2, referencePressurePa, rotationRadPerS, undefined, 'stock')
    const peak = t21ModeIndex(21, 2)
    const current = layersOf(level => spectrum(level === 0 ? -0.001 : 0.01))
    current[1].real[peak] = 0.001
    const input = forcing()
    const prediction = await stock.predict({ current, previousFiltered: current }, { ...input,
      stock: { physicalSpanS: 1700, filterHistory: false } })
    const wetRate = 4e-8
    const updated = await stock.finish(prediction, layersOf(() => gridField(wetRate)))
    const repairRate = prediction.repairScaled[0][0] / input.predictorSpanS
    expect(repairRate).toBeGreaterThan(0)
    /** Build the expected pressure-weighted wet tendency including vapor repair. */
    const correctedRate = (level: number) => prediction.pressureRatio.map((ratio, point) =>
      wetRate * ratio + prediction.repairScaled[level][point] / input.predictorSpanS)
    expect(updated.current[0].real[0]).toBe(prediction.predictor[0].real[0]
      + input.predictorSpanS * transform.analyze(correctedRate(0)).real[0])
    const afterPhysics = prediction.predictor[1].real[peak] + input.predictorSpanS * transform.analyze(correctedRate(1)).real[peak]
    const peakDecayRate = rotationRadPerS / (2 * Math.PI * 0.1)
    expect(updated.current[1].real[peak]).toBe(afterPhysics
      - input.predictorSpanS * (peakDecayRate * afterPhysics / (1 + input.predictorSpanS * peakDecayRate)))
    expect(updated.previousFiltered).toBe(current)
  })

  it('preserves the spectral layer means when GPU synthesis rounds to single precision', async () => {
    const rounded = createT21SpectralVaporStep(radiusM, gravityMPerS2, referencePressurePa, rotationRadPerS, {
      /** Simulate a float32 transform readback with CPU results rounded to float32. */
      batch: async operations => ({
        synthesize: operations.synthesize?.map(([value]) => transform.synthesize(value).map(Math.fround)) ?? [],
        analyze: operations.analyze?.map(([value]) => transform.analyze(value)) ?? [],
        analyzeVector: operations.analyzeVector?.map(([value]) => transform.analyzeVector(value)) ?? [],
        windFromVorticityDivergence: [], gradient: [],
      }),
    })
    const mean = 0.01
    const current = layersOf(() => spectrum(mean))
    current[0].real[t21ModeIndex(2, 0)] = 0.0005
    const input = { ...forcing(), physicalStepS: 900 }
    const predicted = await rounded.predict({ previousFiltered: current, current }, input)
    for (const humidity of predicted.specificHumidityKgPerKg) expect(transform.areaMean(humidity)).toBeCloseTo(mean / 1.2, 15)
    const unchanged = await rounded.finish(predicted, layersOf(() => gridField()))
    expect(unchanged.current.map(layer => layer.real[0])).toEqual(current.map(layer => layer.real[0]))
  })

  it('damps only the high modes after applying wet increments and filters the stored history', async () => {
    const previousFiltered = layersOf(() => spectrum(0.009))
    const current = layersOf(() => spectrum(0.01))
    const undamped = t21ModeIndex(15, 1)
    const truncated = t21ModeIndex(21, 0)
    previousFiltered[0].imaginary[undamped] = 0.00005
    previousFiltered[0].real[truncated] = 0.0001
    const input = forcing()
    const prediction = await stepper.predict({ previousFiltered, current }, input)
    const wetRate = 1e-7
    const updated = await stepper.finish(prediction, layersOf(() => gridField(wetRate)))
    const expectedMean = 0.009 + input.predictorSpanS * 1.2 * wetRate
    const decay = 1 + input.predictorSpanS / 8_640
    expect(updated.current[0].real[0]).toBeCloseTo(spectrum(expectedMean).real[0], 15)
    expect(updated.current[0].imaginary[undamped]).toBeCloseTo(0.00005, 15)
    expect(updated.current[0].real[truncated]).toBeCloseTo(0.0001 / decay, 15)
    expect(updated.previousFiltered[0].real[truncated]).toBeCloseTo(0.1 * (0.0001 + 0.0001 / decay), 15)
  })

  it('repairs the wet input and writes the same water back to the spectrum without creating water', async () => {
    const current = layersOf(layer => spectrum(layer === 0 ? -0.002 : 0.004))
    const input = forcing()
    const prediction = await stepper.predict({ previousFiltered: current, current }, input)
    const expected = (0.004 - 0.002 / 9) / 1.2
    expect(prediction.specificHumidityKgPerKg[0].every(value => value === 0)).toBe(true)
    expect(prediction.specificHumidityKgPerKg[1][0]).toBeCloseTo(expected, 15)
    expect(Math.abs(prediction.repairResidualKgPerM2)).toBeLessThan(1e-13)
    const updated = await stepper.finish(prediction, layersOf(() => gridField()))
    expect(transform.areaMean(transform.synthesize(updated.current[0]))).toBeCloseTo(0, 15)
    expect(transform.areaMean(transform.synthesize(updated.current[1]))).toBeCloseTo(1.2 * expected, 15)
    expect(current[0].real[0]).toBe(spectrum(-0.002).real[0])
  })

  it('conserves the column inventory with nonzero interlayer flux and rejects an impossible deficit', async () => {
    const current = layersOf(layer => spectrum(0.008 + layer * 0.0001))
    const input = forcing()
    input.downwardSigmaVelocityPerS[0].fill(2e-5)
    const prediction = await stepper.predict({ previousFiltered: current, current }, input)
    const updated = await stepper.finish(prediction, layersOf(() => gridField()))
    expect(updated.current[0].real[0]).toBeLessThan(current[0].real[0])
    expect(updated.current[1].real[0]).toBeGreaterThan(current[1].real[0])
    /** Sum the mean-mode vapor coefficients over all layers. */
    const inventory = (spectra: readonly RealSpectrum[]) => spectra.reduce((total, layer) => total + layer.real[0], 0)
    expect(inventory(updated.current)).toBeCloseTo(inventory(current), 15)
    await expect(stepper.predict({ current, previousFiltered: layersOf(() => spectrum(-0.001)) }, forcing()))
      .rejects.toThrow('Not enough vapor')
  })

  it('records the stock global humidity correction when a dry history has a tiny net deficit', async () => {
    const history = layersOf(layer => spectrum(layer === 0 ? -2e-15 : layer === 1 ? 1e-15 : 0))
    const prediction = await stepper.predict({ current: history, previousFiltered: history }, {
      ...forcing(), stock: { physicalSpanS: 1_800, filterHistory: false },
    })
    expect(prediction.specificHumidityKgPerKg[0][0] / 1e-15).toBeCloseTo(2 / 1.2, 12)
    expect(prediction.specificHumidityKgPerKg[1][0]).toBe(0)
    expect(prediction.repairResidualKgPerM2 / 3e-15).toBeCloseTo(referencePressurePa / (gravityMPerS2 * SIGMA_LAYER_COUNT), 10)
    const advanced = await stepper.finish(prediction, layersOf(() => gridField()))
    expect(advanced.previousFiltered).toBe(history)
  })

  it.each([1_800, 1_787.0827722772278, 893.5413861386139])('uses a %s s spectral span independently of the 900 s wet step', async predictorSpanS => {
    const current = layersOf(() => spectrum(0.01))
    const previousFiltered = layersOf(() => spectrum(0.009))
    const input = { ...forcing(), physicalStepS: 900, predictorSpanS }
    const mode = t21ModeIndex(3, 0)
    const field = spectrum(1e-7)
    field.real[mode] = 2e-7
    const prediction = await stepper.predict({ previousFiltered, current }, input)
    const next = await stepper.finish(prediction, layersOf(() => transform.synthesize(field)))
    expect(prediction.specificHumidityKgPerKg[0][0]).toBeCloseTo(0.01 / 1.2, 14)
    expect(next.current[0].real[0]).toBeCloseTo(spectrum(0.01 + 900 * 1.2e-7).real[0], 14)
    expect(next.current[0].real[mode]).toBeCloseTo(predictorSpanS * 1.2 * field.real[mode], 14)
    expect(prediction.transportSupplyKgPerM2?.every(layer => layer.every(value => value === 0))).toBe(true)
  })

  it('feeds back the actual moist step and tracks water through consecutive coupled steps', async () => {
    const model = createT21MoistAquaplanet()
    const { core } = model
    const stepS = 900
    const coupling = createCoupledSpectralVapor(core, HELD_SUAREZ_CONFIG)
    const dynamics: AsyncMoistDynamics = { stepS,
      /** Advance synchronous dry dynamics in the spectral moisture coupling fixture. */
      step: async (state, vapor) => core.stepSemiImplicit(state, stepS, vapor),
      /** Advance the reference dry step and return its transfers for the host. */
      stepWithMassTransfers: async (state, vapor) => core.stepWithMassTransfers(state, stepS, 'semi-implicit', vapor) }
    const initial = model.initialState()
    let state = initial
    expect(model.waterBudget(state).minimumMixingRatioKgPerKg).toBeGreaterThanOrEqual(0)
    let initialAndNetInput = model.waterBudget(state).waterKgPerM2
    for (let step = 0; step < 3; step++) {
      const result = await model.stepWithDynamics(state, dynamics, undefined, undefined, undefined, coupling.advance)
      expect(await coupling.finish(result.state.moisture)).toBeLessThan(1e-12)
      initialAndNetInput += result.budget.netSeaInputKgPerM2 - result.budget.rainfallKgPerM2
      expect(model.waterBudget(result.state).waterKgPerM2).toBeCloseTo(initialAndNetInput, 11)
      state = result.state
    }
    expect(initialAndNetInput).not.toBe(model.waterBudget(initial).waterKgPerM2)
    await expect(model.stepWithDynamics(initial, dynamics, undefined, undefined, undefined, coupling.advance))
      .rejects.toThrow('one continuous fixed-step trajectory')
  })
})
