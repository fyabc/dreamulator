import { expect, it, vi } from 'vitest'
import { createT21DryCore, type DryCoreState, type DryTransformBatch } from './dryCore'
import { createGravityWaves, GRAVITY_FIELD_COUNT, gravityFields } from './gravityWaves'
import { HELD_SUAREZ_CONFIG as config, HELD_SUAREZ_DECAY_S, heldSuarezInitialState } from './heldSuarez'
import { T21_TRUNCATION, t21ModeIndex } from './spectralTransform'

it.each([225, 450])('prepares FP64 modal matrices equivalent to the implicit gravity increment at %s s', durationS => {
  const waves = createGravityWaves(config.radiusM, config.gasConstantJPerKgK,
    config.gasConstantJPerKgK / config.specificHeatJPerKgK, config.referenceTemperatureK, config.referencePressurePa)
  const core = createT21DryCore(config)
  const state = core.restState()
  const reference = core.restState()
  const matrices = waves.propagationMatrices(durationS)
  const input = gravityFields(state)
  const expected = gravityFields(reference)
  for (let degree = 0; degree <= T21_TRUNCATION; degree++) {
    for (let order = 0; order <= degree; order++) {
      const mode = t21ModeIndex(degree, order)
      for (const [field, spectrum] of input.entries()) {
        const scale = field === 0 ? 50 : field <= state.layers.length ? 1e-6 : 0.5
        spectrum.real[mode] = expected[field].real[mode] = Math.sin(field + mode) * scale
        if (order > 0) spectrum.imaginary[mode] = expected[field].imaginary[mode] = Math.cos(field - mode) * scale
      }
    }
  }
  waves.advance(state, reference, durationS)
  for (let degree = 1; degree <= T21_TRUNCATION; degree++) {
    for (let order = 0; order <= degree; order++) {
      const mode = t21ModeIndex(degree, order)
      for (const component of ['real', 'imaginary'] as const) {
        for (let row = 0; row < GRAVITY_FIELD_COUNT; row++) {
          const first = ((degree - 1) * GRAVITY_FIELD_COUNT + row) * GRAVITY_FIELD_COUNT
          const result = input.reduce((sum, field, column) => sum + matrices[first + column] * field[component][mode], 0)
          const target = expected[row][component][mode]
          expect(Math.abs(result - target)).toBeLessThan(5e-13 * Math.max(1, Math.abs(target)))
        }
      }
    }
  }
  expect(reference.surfacePressureAnomalyPa.real[0]).toBe(state.surfacePressureAnomalyPa.real[0])
})

it.each([false, true])('reproduces the synchronous FP64 step with batched transforms and terrain: %s', async terrain => {
  const { grid } = createT21DryCore(config).transform
  const surfaceGeopotentialM2PerS2 = terrain ? Float64Array.from(grid.latitudesRad.flatMap(latitude =>
    grid.longitudesRad.map(longitude => 2400 * Math.cos(latitude) * Math.cos(longitude)))) : undefined
  const core = createT21DryCore(config, { heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S, surfaceGeopotentialM2PerS2 })
  const state = heldSuarezInitialState(core)
  state.surfacePressureAnomalyPa.real[t21ModeIndex(3, 2)] = 80
  state.layers[0].divergence.imaginary[t21ModeIndex(4, 3)] = 1e-6
  state.layers[1].vorticity.real[t21ModeIndex(8, 4)] = -3e-7
  const initial = structuredClone(state)
  const stepS = 900
  const waves = createGravityWaves(config.radiusM, config.gasConstantJPerKgK,
    config.gasConstantJPerKgK / config.specificHeatJPerKgK, config.referenceTemperatureK, config.referencePressurePa)
  const advanceHalf = vi.fn(async (before: DryCoreState) => {
    const next = structuredClone(before)
    waves.advance(before, next, stepS / 2)
    return next
  })
  /** Wrap a reference operator in an asynchronous spy to verify its usage. */
  function asynchronous<Args extends unknown[], Result>(apply: (...args: Args) => Result) {
    return vi.fn(async (...args: Args) => apply(...args))
  }
  const spectral = {
    analyze: asynchronous(core.transform.analyze), synthesize: asynchronous(core.transform.synthesize),
    gradient: asynchronous(core.transform.gradient), analyzeVector: asynchronous(core.transform.analyzeVector),
    windFromVorticityDivergence: asynchronous(core.transform.windFromVorticityDivergence),
  }
  const expected = core.stepSemiImplicit(state, stepS)
  const actual = await core.stepSemiImplicitWithGravity(state, stepS, advanceHalf, spectral)
  const layers = state.layers.length
  expect(actual).toEqual(expected)
  expect(state).toEqual(initial)
  expect(advanceHalf).toHaveBeenCalledTimes(2)
  expect(spectral.analyze).toHaveBeenCalledTimes(3 * 2 * layers)
  expect(spectral.synthesize).toHaveBeenCalledTimes(3 * (1 + 3 * layers) + 2)
  expect(spectral.gradient).toHaveBeenCalledTimes(3 * (1 + layers))
  expect(spectral.analyzeVector).toHaveBeenCalledTimes(3 * 2 * layers)
  expect(spectral.windFromVorticityDivergence).toHaveBeenCalledTimes(3 * layers)

  const batch = vi.fn(async (groups: DryTransformBatch) => ({
    analyze: (groups.analyze ?? []).map(([input]) => core.transform.analyze(input)),
    synthesize: (groups.synthesize ?? []).map(([input]) => core.transform.synthesize(input)),
    gradient: (groups.gradient ?? []).map(([input]) => core.transform.gradient(input)),
    analyzeVector: (groups.analyzeVector ?? []).map(([input]) => core.transform.analyzeVector(input)),
    windFromVorticityDivergence: (groups.windFromVorticityDivergence ?? [])
      .map(([vorticity, divergence]) => core.transform.windFromVorticityDivergence(vorticity, divergence)),
  }))
  spectral.synthesize.mockClear()
  const batched = await core.stepSemiImplicitWithGravity(state, stepS, advanceHalf, { ...spectral, batch })
  expect(batched).toEqual(expected)
  expect(state).toEqual(initial)
  expect(spectral.synthesize).toHaveBeenCalledTimes(2)
  const jobsPerBatch = batch.mock.calls.map(([groups]) => Object.values(groups).reduce((sum, inputs) => sum + inputs.length, 0))
  expect(jobsPerBatch).toEqual(Array.from({ length: 3 }, () => [2 + 4 * layers, layers, layers, 3 * layers]).flat())

  const mass = core.stepWithMassTransfers(state, stepS, 'semi-implicit')
  const asynchronousMass = await core.stepWithMassTransfersAndGravity(state, stepS, advanceHalf, { ...spectral, batch })
  expect(asynchronousMass).toEqual(mass)
  expect(asynchronousMass.state).toEqual(batched)
  expect(asynchronousMass.transfers.downKg.some(value => value !== 0)).toBe(true)
  expect(state).toEqual(initial)
})
