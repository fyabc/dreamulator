import { describe, expect, it } from 'vitest'
import { createT21DryCore } from './dryCore'
import {
  BENCHMARK_DAY_S, fourthOrderDecayPerS, HELD_SUAREZ_CONFIG, HELD_SUAREZ_DECAY_S,
  heldSuarezEquilibriumK, heldSuarezInitialState, heldSuarezRates,
} from './heldSuarez'
import { SIGMA_CENTERS } from './sigmaColumn'
import { t21ModeIndex } from './spectralTransform'

const dry = createT21DryCore(HELD_SUAREZ_CONFIG)
const cooled = createT21DryCore(HELD_SUAREZ_CONFIG, { heldSuarez: true })
const damped = createT21DryCore(HELD_SUAREZ_CONFIG, { diffusionEfoldingS: HELD_SUAREZ_DECAY_S })

describe('Held–Suarez moist aquaplanet equilibrium', () => {
  it('matches the reference-pressure profile and the shared upper-air temperature floor', () => {
    const kappa = 287 / 1004
    expect(heldSuarezEquilibriumK(1, 0, kappa, 'moist-aquaplanet')).toBe(294)
    expect(heldSuarezEquilibriumK(1, 1, kappa, 'moist-aquaplanet')).toBe(229)
    expect(heldSuarezEquilibriumK(1, 0.5, kappa, 'moist-aquaplanet')).toBe(261.5)
    expect(heldSuarezEquilibriumK(0.05, 0, kappa, 'moist-aquaplanet')).toBe(200)
  })

  it('changes the diagnosed heat input by the prescribed amount without directly changing pressure or wind tendencies', () => {
    const wet = createT21DryCore(HELD_SUAREZ_CONFIG, { heldSuarez: 'moist-aquaplanet' })
    const state = heldSuarezInitialState(cooled)
    state.surfacePressureAnomalyPa.real[0] = 20_000 * Math.sqrt(4 * Math.PI)
    state.layers[8].vorticity.real[t21ModeIndex(2, 1)] = 1e-6
    const dryRate = cooled.tendency(state)
    const wetRate = wet.tendency(state)
    expect(wetRate.surfacePressureAnomalyPa).toEqual(dryRate.surfacePressureAnomalyPa)
    expect(wetRate.layers.map(layer => [layer.vorticity, layer.divergence]))
      .toEqual(dryRate.layers.map(layer => [layer.vorticity, layer.divergence]))

    const { areaMean, grid } = wet.transform
    const { surfacePressurePa } = wet.readGrid(state)
    const expectedDifferenceWPerM2 = areaMean(surfacePressurePa.map((pressurePa, point) => {
      const sine = grid.latitudeSines[Math.floor(point / grid.longitudesRad.length)]
      let columnDifferenceWPerM2 = 0
      for (const sigma of SIGMA_CENTERS) {
        const pressureRatio = sigma * pressurePa / 100_000
        const verticalTerm = -10 * Math.log(pressureRatio) * (1 - sine ** 2)
        const exner = pressureRatio ** (287 / 1004)
        const differenceK = Math.max(200, (294 - 65 * sine ** 2 + verticalTerm) * exner)
          - Math.max(200, (315 - 60 * sine ** 2 + verticalTerm) * exner)
        const relaxationPerDay = 1 / 40 + (1 / 4 - 1 / 40) * Math.max(0, (sigma - 0.7) / 0.3) * (1 - sine ** 2) ** 2
        columnDifferenceWPerM2 += pressurePa / (10 * 9.80665) * 1004 * relaxationPerDay / 86_400 * differenceK
      }
      return columnDifferenceWPerM2
    }))
    const dryWork = cooled.energyRates(state)
    const wetWork = wet.energyRates(state)
    expect(expectedDifferenceWPerM2).toBeLessThan(0)
    expect(wetWork.relaxationWPerM2 - dryWork.relaxationWPerM2).toBeCloseTo(expectedDifferenceWPerM2, 10)
    expect(wetWork.dragWPerM2).toBe(dryWork.dragWPerM2)
    expect(wetWork.remainderWPerM2).toBeCloseTo(dryWork.remainderWPerM2, 10)
    expect(wetWork.diffusionWPerM2).toBe(dryWork.diffusionWPerM2)
  })
})

describe('Held–Suarez dry benchmark', () => {
  it('uses the prescribed equilibrium floor, surface profiles and boundary-layer rates', () => {
    const kappa = 287 / 1004
    expect(heldSuarezEquilibriumK(1, 0, kappa)).toBe(315)
    expect(heldSuarezEquilibriumK(1, 1, kappa)).toBe(255)
    expect(heldSuarezEquilibriumK(0.05, 0, kappa)).toBe(200)
    expect(heldSuarezRates(0.7, 0)).toEqual({ relaxationPerS: 1 / (40 * BENCHMARK_DAY_S), dragPerS: 0 })
    expect(heldSuarezRates(1, 0).relaxationPerS * BENCHMARK_DAY_S).toBeCloseTo(1 / 4, 14)
    expect(heldSuarezRates(1, 1).relaxationPerS * BENCHMARK_DAY_S).toBeCloseTo(1 / 40, 14)
    expect(heldSuarezRates(1, 1).dragPerS * BENCHMARK_DAY_S).toBeCloseTo(1, 14)
  })

  it('uses actual pressure for relaxation when a column starts above the reference pressure', () => {
    const initial = cooled.restState()
    initial.surfacePressureAnomalyPa.real[0] = 20_000 * Math.sqrt(4 * Math.PI)
    const rate = cooled.tendency(initial)
    const index = SIGMA_CENTERS.length - 1
    const sigma = SIGMA_CENTERS[index]
    const ratios = [sigma, sigma * 1.2]
    /** Project the analytically expected relaxation tendency for the benchmark layer. */
    const expected = (pressureRatio: number) => cooled.transform.analyze(Float64Array.from(
      cooled.transform.grid.latitudeSines.flatMap(sine => cooled.transform.grid.longitudesRad.map(() => {
        const cosSquared = 1 - sine ** 2
        const temperature = (315 - 60 * sine ** 2 - 10 * Math.log(pressureRatio) * cosSquared) * pressureRatio ** (287 / 1004)
        const rate = (1 / 40 + (1 / 4 - 1 / 40) * ((sigma - 0.7) / 0.3) * cosSquared ** 2) / 86_400
        return rate * (temperature - 288)
      })),
    ))
    const observed = rate.layers[index].temperatureAnomalyK.real[0]
    expect(observed).toBeCloseTo(expected(ratios[1]).real[0], 14)
    expect(Math.abs(observed - expected(ratios[0]).real[0])).toBeGreaterThan(1e-5)
    expect(rate.surfacePressureAnomalyPa.real.every(value => value === 0)).toBe(true)
  })

  it('preserves the mean and applies the fourth-order decay only to the intended tendencies', () => {
    const mode = t21ModeIndex(21, 5)
    const rates = fourthOrderDecayPerS(HELD_SUAREZ_DECAY_S)
    expect(rates[0]).toBe(0)
    expect(rates[mode]).toBe(1 / HELD_SUAREZ_DECAY_S)
    expect(rates[t21ModeIndex(3, 2)] / rates[mode]).toBeCloseTo((3 * 4 / (21 * 22)) ** 2, 15)
    expect(() => fourthOrderDecayPerS(0)).toThrow(RangeError)
    const state = dry.restState()
    state.surfacePressureAnomalyPa.real[mode] = 100
    state.layers[5].temperatureAnomalyK.real[0] = 2
    state.layers[5].temperatureAnomalyK.real[mode] = 1
    state.layers[5].vorticity.imaginary[mode] = 1e-6
    state.layers[5].divergence.real[mode] = 1e-6
    const baseline = dry.tendency(state)
    const result = damped.tendency(state)
    expect(result.surfacePressureAnomalyPa).toEqual(baseline.surfacePressureAnomalyPa)
    const delta = result.layers[5].temperatureAnomalyK.real[mode] - baseline.layers[5].temperatureAnomalyK.real[mode]
    expect(delta).toBeCloseTo(-rates[mode], 17)
    expect(result.layers[5].temperatureAnomalyK.real[0]).toBe(baseline.layers[5].temperatureAnomalyK.real[0])
    expect(result.layers[5].vorticity.imaginary[mode] - baseline.layers[5].vorticity.imaginary[mode])
      .toBeCloseTo(-1e-6 * rates[mode], 21)
    expect(result.layers[5].divergence.real[mode] - baseline.layers[5].divergence.real[mode])
      .toBeCloseTo(-1e-6 * rates[mode], 21)
  })

  it('applies drag only near the surface and accounts separately for cooling, drag and diffusion', () => {
    const state = heldSuarezInitialState(cooled)
    const mode = t21ModeIndex(4, 2)
    for (const layer of state.layers) layer.vorticity.real[mode] = 1e-6
    const baseline = dry.tendency(state)
    const result = cooled.tendency(state)
    for (const [index, sigma] of SIGMA_CENTERS.entries()) {
      const dragPerS = Math.max(0, (sigma - 0.7) / 0.3) / 86_400
      expect(result.layers[index].vorticity.real[mode] - baseline.layers[index].vorticity.real[mode])
        .toBeCloseTo(-1e-6 * dragPerS, 22)
    }
    const forced = createT21DryCore(HELD_SUAREZ_CONFIG, { heldSuarez: true, diffusionEfoldingS: HELD_SUAREZ_DECAY_S })
    const ledger = forced.energyRates(state)
    const dryLedger = dry.energyRates(state)
    expect(ledger.relaxationWPerM2).toBeLessThan(0)
    expect(ledger.dragWPerM2).toBeLessThan(0)
    expect(ledger.diffusionWPerM2).toBeLessThan(0)
    expect(ledger.remainderWPerM2).toBeCloseTo(dryLedger.remainderWPerM2, 9)
    expect(ledger.totalWPerM2 - dryLedger.totalWPerM2)
      .toBeCloseTo(ledger.relaxationWPerM2 + ledger.dragWPerM2 + ledger.diffusionWPerM2, 9)
  })

  it('starts the dry benchmark from reproducible perturbations and advances the forced state', () => {
    const first = heldSuarezInitialState(cooled)
    const second = heldSuarezInitialState(cooled)
    expect(first).toEqual(second)
    expect(first.layers[0].temperatureAnomalyK.real[t21ModeIndex(3, 3)]).not.toBe(0)
    expect(first.layers[0].temperatureAnomalyK.imaginary[t21ModeIndex(5, 4)]).not.toBe(0)
    const next = cooled.stepSemiImplicit(first, 900)
    expect(cooled.budgets(next).dryEnergyJPerM2).toBeLessThan(cooled.budgets(first).dryEnergyJPerM2)
    expect(next.surfacePressureAnomalyPa.real[0]).toBe(0)
    expect(first).toEqual(second)
  })
})
