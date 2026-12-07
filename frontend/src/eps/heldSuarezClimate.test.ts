import { describe, expect, it } from 'vitest'
import { createT21DryCore } from './dryCore'
import { BENCHMARK_DAY_S, HELD_SUAREZ_CONFIG } from './heldSuarez'
import { createHeldSuarezClimateRun, heldSuarezZonalSample } from './heldSuarezClimate'

const plan = { days: 1, spinupDays: 0, windowDays: 1, stepS: 1800 }

describe('Held–Suarez climate statistics and restart', () => {
  it('uses instantaneous zonal departures rather than raw products', () => {
    const core = createT21DryCore(HELD_SUAREZ_CONFIG)
    const { grid } = core.transform
    const snapshot = core.readGrid(core.restState())
    for (const [level, { temperatureK, windMPerS: { east, north } }] of snapshot.layers.entries()) {
      for (let point = 0; point < grid.points; point++) {
        const latitude = Math.floor(point / grid.longitudesRad.length)
        const perturbation = point % 2 === 0 ? 1 : -1
        temperatureK[point] = 250 + latitude + level + 2 * perturbation
        east[point] = 10 + 3 * perturbation
        north[point] = 5 - 4 * perturbation
      }
    }
    const profiles = heldSuarezZonalSample(grid, snapshot)
    const latitude = 3
    const layer = 2
    const cell = layer * grid.latitudesRad.length + latitude
    expect(profiles.temperatureK[cell]).toBe(255)
    expect(profiles.eastWindMPerS[cell]).toBe(10)
    expect(profiles.eddyTemperatureVarianceK2[cell]).toBe(4)
    expect(profiles.northwardEddyHeatFluxKMPerS[cell]).toBe(-8)
    expect(profiles.northwardEddyMomentumFluxM2PerS2[cell]).toBe(-12)
  })

  it('resumes a partial sample window with identical spectra, counts and energy accounting', () => {
    const continuous = createHeldSuarezClimateRun(plan)
    continuous.advanceTo(BENCHMARK_DAY_S / 4)
    expect(continuous.report().sampleCount).toBe(2)
    const resumed = createHeldSuarezClimateRun(plan, continuous.saveCheckpoint())
    continuous.advanceTo(BENCHMARK_DAY_S)
    resumed.advanceTo(BENCHMARK_DAY_S)
    const report = resumed.report()
    expect(report).toEqual(continuous.report())
    expect(resumed.saveCheckpoint()).toEqual(continuous.saveCheckpoint())
    expect(report.complete).toBe(true)
    expect(report.sampleCount).toBe(4)
    expect(report.windows[0].complete).toBe(true)
    expect(report.windowStdDev).toBeNull()
    expect(report.budget.massPassed).toBe(true)
    const meanTemperature = report.profiles?.temperatureK.slice(0, report.latitudeWeights.length)
      .reduce((sum, temperature, latitude) => sum + temperature * report.latitudeWeights[latitude] / 2, 0)
    expect(report.globalProfiles?.temperatureK[0]).toBe(meanTemperature)
  }, 30_000)

  it('does not count spinup and rejects a changed clock, step or sample count', () => {
    const spinup = { ...plan, days: 2, spinupDays: 1 }
    const run = createHeldSuarezClimateRun(spinup)
    const saved = run.saveCheckpoint()
    expect(run.report().sampleCount).toBe(0)
    expect(() => run.advanceTo(1800)).toThrow('whole model hours')
    expect(() => createHeldSuarezClimateRun({ ...spinup, stepS: 900 }, saved)).toThrow('plan or model clock')
    expect(() => createHeldSuarezClimateRun(spinup, { ...saved, elapsedS: 1800 })).toThrow('plan or model clock')
    expect(() => createHeldSuarezClimateRun(spinup, { ...saved, elapsedS: BENCHMARK_DAY_S })).toThrow('statistics')
  })
})
