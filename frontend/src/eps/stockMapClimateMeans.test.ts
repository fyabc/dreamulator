import { describe, expect, it } from 'vitest'
import type { EpsMonthlyFrame } from '../playground/epsLiveClimate'
import { createEpsClimateMeans } from './stockMapClimateMeans'
import { epsMapDiagnosticPlanes, epsMapDiagnosticValues } from './mapDiagnostics'

const stepsPerOrbit = 13
const settings = { runId: 'run', points: 1, stepsPerOrbit, secondsPerStep: 86_400, areaMean: (values: Float32Array) => values[0] }

function modelMonth(year: number, month: number, includeSurface = true): EpsMonthlyFrame {
  const first = (year - 1) * stepsPerOrbit
  const field = (value: number) => Float32Array.of(value)
  return {
    kind: 'monthly', runId: settings.runId, modelDate: { year, month, day: 1, hour: 0, minute: 0 },
    fromStep: first + Math.floor((month - 1) * stepsPerOrbit / 12), step: first + Math.floor(month * stepsPerOrbit / 12),
    lowestLayerTemperatureK: field(270 + year * 10 + month),
    lowestLayerWindEastMs: field(year * month), lowestLayerWindNorthMs: field(-year),
    surfaceClimate: includeSurface ? {
      airTemperature2mK: field(280 + year), precipitationMm: field(year + month), seaLevelPressureHpa: field(1000 + year),
    } : undefined,
  }
}

function record(average: ReturnType<typeof createEpsClimateMeans>, year: number, count = 12, noSurfaceMonth?: number) {
  const months: EpsMonthlyFrame[] = []
  for (let slot = 1; slot <= count; slot++) {
    const month = modelMonth(year, slot, slot !== noSurfaceMonth)
    months.push(month)
    average.add(month, months)
  }
}

describe('EPS map climatology', () => {
  it('uses only complete diagnostic periods and weights months by sampled steps', () => {
    const legacy = createEpsClimateMeans(settings)
    record(legacy, 1)
    const means = createEpsClimateMeans(settings, { step: 13, means: structuredClone(legacy.checkpoint()) })
    expect(means.view(null)?.diagnostics).toBeUndefined()
    const months: EpsMonthlyFrame[] = []
    for (let slot = 1; slot <= 12; slot++) {
      const diagnostics = new Float32Array(epsMapDiagnosticPlanes.length).fill(slot)
      epsMapDiagnosticValues(diagnostics, 'layerTemperature', 10)![0] = -20
      const month = { ...modelMonth(2, slot), diagnostics }
      months.push(month)
      means.add(month, months)
    }
    const annual = means.view(null)
    expect(annual).toMatchObject({ periods: 2, diagnosticPeriods: 1, diagnosticSampleSteps: 13 })
    expect(epsMapDiagnosticValues(annual?.diagnostics, 'cloudCover', 1)?.[0]).toBeCloseTo(90 / 13)
    expect(epsMapDiagnosticValues(annual?.diagnosticGlobalMeans, 'layerTemperature', 10)?.[0]).toBe(-20)
  })

  it('averages wind speed independently when the wind reverses', () => {
    const mean = createEpsClimateMeans(settings)
    const east = { ...modelMonth(1, 1), lowestLayerWindEastMs: Float32Array.of(10), windSpeedMs: Float32Array.of(10) }
    const west = { ...modelMonth(2, 1), lowestLayerWindEastMs: Float32Array.of(-10), windSpeedMs: Float32Array.of(10) }
    mean.add(east, [east])
    mean.add(west, [west])
    expect(mean.view(1)).toMatchObject({
      windSpeedMs: Float32Array.of(10), windSpeedPeriods: 2, lowestLayerWindEastMs: Float32Array.of(0),
      mapGlobalMeans: { windSpeedMs: 10 },
    })
  })

  it('merges like months across years and keeps the partial year out of the annual mean', () => {
    const mean = createEpsClimateMeans(settings)
    record(mean, 1)
    record(mean, 2, 1)
    expect(mean.view(1)).toMatchObject({
      month: 1, periods: 2, sampleSteps: 2,
      lowestLayerTemperatureK: Float32Array.of(286), lowestLayerWindEastMs: Float32Array.of(1.5),
    })
    expect(mean.view(2)?.periods).toBe(1)
    expect(mean.view(null)).toMatchObject({ month: null, periods: 1, sampleSteps: 13 })
  })

  it('weights unequal month durations and preserves average annual rain depth', () => {
    const mean = createEpsClimateMeans(settings)
    record(mean, 1)
    record(mean, 2)
    const year = mean.view(null)!
    expect(year.sampleSteps).toBe(26)
    expect(year.lowestLayerTemperatureK?.[0]).toBeCloseTo(285 + 90 / 13, 4)
    expect(year.surfaceClimate?.precipitationMm[0]).toBe(96)
    expect(year.globalMeans?.precipitationMmPerDay).toBeCloseTo(96 / 13, 6)
  })

  it('extends restored means and averages surface diagnostics over complete samples', () => {
    const mean = createEpsClimateMeans(settings)
    record(mean, 1, 12, 6)
    const restored = createEpsClimateMeans(settings, { step: 13, means: structuredClone(mean.checkpoint()) })
    record(restored, 2)
    expect(restored.view(null)).toMatchObject({ periods: 2, sampleSteps: 26 })
    expect(restored.view(null)?.surfaceClimate?.precipitationMm[0]).toBe(102)
    expect(restored.view(6)?.surfaceClimate?.airTemperature2mK[0]).toBe(282)
  })

  it('starts a separate skin temperature mean when an old checkpoint has only 2 m data', () => {
    const legacy = createEpsClimateMeans(settings)
    record(legacy, 1)
    const restored = createEpsClimateMeans(settings, { step: 13, means: structuredClone(legacy.checkpoint()) })
    expect(restored.view(null)?.surfaceClimate?.surfaceTemperatureK).toBeUndefined()
    const months: EpsMonthlyFrame[] = []
    for (let slot = 1; slot <= 12; slot++) {
      const month = modelMonth(2, slot)
      const withSkin = { ...month, surfaceClimate: { ...month.surfaceClimate!, surfaceTemperatureK: Float32Array.of(305) } }
      months.push(withSkin)
      restored.add(withSkin, months)
    }
    expect(restored.view(6)?.surfaceClimate?.airTemperature2mK[0]).toBeCloseTo(281.5)
    expect(restored.view(6)?.surfaceClimate?.surfaceTemperatureK?.[0]).toBe(305)
    expect(restored.view(null)?.surfaceClimate?.surfaceTemperatureK?.[0]).toBe(305)
    expect(restored.view(null)?.mapGlobalMeans?.surfaceTemperatureC).toBeCloseTo(31.85)
  })
})
