import { describe, expect, it } from 'vitest'
import { createEpsLiveClimate, type EpsLiveFrame, type EpsLiveRun, type EpsMonthlyFrame } from './epsLiveClimate'

const run: EpsLiveRun = {
  format: 1, runId: 'run-1', solver: 'eps', solverVersion: 'fixture', secondsPerStep: 2700,
  grid: { latitudeCentersDeg: new Float64Array([61.6, 20.7, -20.7, -61.6]), longitudeCount: 8, firstLongitudeDeg: 0 },
}

const field = (base: number) => Float32Array.from({ length: 32 }, (_, index) => base + index)
const frame: EpsLiveFrame = {
  kind: 'instantaneous', runId: run.runId, step: 0,
  modelDate: { year: 2, month: 1, day: 1, hour: 0, minute: 0 },
  airTemperature2mK: field(273.15), lowestLayerWindEastMs: field(0), lowestLayerWindNorthMs: field(-50),
}

describe('EPS live climate on a native Gaussian grid', () => {
  it('uses explicit latitude centers and preserves signed wind components', () => {
    const live = createEpsLiveClimate(run)
    expect(live.sample(43, 0)).toBeNull()
    expect(live.cellIndex(43, -45)).toBe(7)
    expect(live.cellIndex(-43, 315)).toBe(31)
    expect(live.accept(frame)).toBe(true)
    const sample = live.sample(43, -45)
    expect(sample).toMatchObject({ index: 7, windEastMs: 7, windNorthMs: -43 })
    expect(sample?.temperatureC).toBeCloseTo(7)
    expect(live.sample(39, 0)?.index).toBe(8)
    expect(live.sample(-90, 0)?.index).toBe(24)
    expect(live.sample(91, 0)).toBeNull()
  })

  it('wraps longitudes and handles an offset first column', () => {
    const live = createEpsLiveClimate({ ...run, grid: { ...run.grid, firstLongitudeDeg: 22.5 } })
    live.accept(frame)
    expect(live.sample(-21, 23)?.index).toBe(16)
    expect(live.sample(-21, 383)).toEqual(live.sample(-21, 23))
    expect(live.sample(-21, 1)?.index).toBe(16)
    expect(live.sample(-21, -22.5)?.index).toBe(23)
    expect(live.sample(0, NaN)).toBeNull()
  })

  it('samples the lowest-layer temperature supplied by the independent solver', () => {
    const live = createEpsLiveClimate(run)
    const { airTemperature2mK: _, ...base } = frame
    const lowestLayerTemperatureK = field(283.15)
    expect(live.accept({ ...base, lowestLayerTemperatureK })).toBe(true)
    expect(live.sample(43, -45)?.temperatureC).toBeCloseTo(17)
  })

  it('uses the run-relative model clock and drops old or foreign frames', () => {
    const live = createEpsLiveClimate(run)
    const later = { ...frame, step: 4, modelDate: { ...frame.modelDate, hour: 3 } }
    expect(live.accept(later)).toBe(true)
    expect(live.latest).toMatchObject({ ...later, modelElapsedSeconds: 10800 })
    expect(live.accept(frame)).toBe(false)
    expect(live.accept(later)).toBe(false)
    expect(live.accept({ ...later, step: 8, runId: 'run-2' })).toBe(false)
    expect(live.latest?.step).toBe(4)
  })

  it('keeps a completed month separate from the current snapshot and samples the chosen frame', () => {
    const live = createEpsLiveClimate(run)
    const month: EpsMonthlyFrame = { ...frame, kind: 'monthly', fromStep: 0, step: 20, airTemperature2mK: field(283.15) }
    live.accept({ ...frame, step: 32 })
    expect(live.acceptMonth(month)).toBe(true)
    expect(live.acceptMonth(month)).toBe(false)
    expect(live.acceptMonth({ ...month, runId: 'previous-run', fromStep: 20, step: 40 })).toBe(false)
    expect(() => live.acceptMonth({ ...month, fromStep: 19, step: 40 })).toThrow(RangeError)
    expect(live.latest?.step).toBe(32)
    expect(live.sample(43, -45)?.temperatureC).toBeCloseTo(7)
    expect(live.sample(43, -45, month)?.temperatureC).toBeCloseTo(17)
  })

  it('rejects malformed grid definitions and frames without replacing the last good frame', () => {
    expect(() => createEpsLiveClimate({ ...run, secondsPerStep: 0 })).toThrow(RangeError)
    expect(() => createEpsLiveClimate({ ...run, grid: { ...run.grid, latitudeCentersDeg: new Float64Array([20, 20]) } })).toThrow(RangeError)
    const live = createEpsLiveClimate(run)
    live.accept(frame)
    const invalid = field(0)
    invalid[10] = Infinity
    expect(() => live.accept({ ...frame, step: 1, lowestLayerWindNorthMs: invalid })).toThrow(RangeError)
    expect(() => live.accept({ ...frame, step: 1, airTemperature2mK: new Float32Array(16) })).toThrow(RangeError)
    expect(() => live.accept({ ...frame, step: 1, modelDate: { ...frame.modelDate, minute: 60 } })).toThrow(RangeError)
    expect(live.latest?.step).toBe(0)
  })

  it('checks monthly surface diagnostics while accepting older display-only months', () => {
    const live = createEpsLiveClimate(run)
    const firstMonth: EpsMonthlyFrame = { ...frame, kind: 'monthly', fromStep: 0, step: 20 }
    const nextMonth = { ...firstMonth, fromStep: 20, step: 40, modelDate: { ...frame.modelDate, month: 2 } }
    const surfaceClimate = { airTemperature2mK: field(280), precipitationMm: field(0) }
    expect(live.acceptMonth(firstMonth)).toBe(true)
    expect(() => live.acceptMonth({ ...nextMonth, surfaceClimate: { ...surfaceClimate, precipitationMm: field(-1) } })).toThrow(RangeError)
    expect(() => live.acceptMonth({ ...nextMonth, surfaceClimate: { ...surfaceClimate, airTemperature2mK: new Float32Array(16) } })).toThrow(RangeError)
    expect(live.acceptMonth({ ...nextMonth, surfaceClimate })).toBe(true)
  })
})
