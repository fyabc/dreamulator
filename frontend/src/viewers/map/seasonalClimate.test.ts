import { describe, expect, it } from 'vitest'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { EpsKoppenYear, EpsMeanFrame } from '../../playground/epsLiveClimate'
import { epsSeasonalSource } from './epsScalarLayers'
import { formalSeasonalSource } from './seasonalClimate'

describe('whole-orbit climate layers', () => {
  it('uses all months for the range and daily rain minimum in mesh cell order', () => {
    const data: MonthlyClimateData = {
      numCells: 2, months: 12, binDays: 30,
      tMonthly: Float32Array.from([...Array.from({ length: 12 }, (_, month) => month * 2 - 10),
        ...new Array(11).fill(20), NaN]),
      pMonthly: Float32Array.from([...new Array(11).fill(60), 15, ...new Array(12).fill(0)]),
      temperatureRangeC: [-10, 20], precipitationRangeMm: [0, 60],
    }
    const temperatures = formalSeasonalSource('temperatureRange', data)
    expect(temperatures?.valueAt(0)).toBe(22)
    expect(temperatures?.valueAt(1)).toBeNaN()
    expect(formalSeasonalSource('driestMonthPrecipitation', data)?.valueAt(0)).toBe(0.5)
    expect(formalSeasonalSource('driestMonthPrecipitation', data)?.valueAt(1)).toBe(0)
    expect(formalSeasonalSource('driestMonthPrecipitation', { ...data, months: 11 })).toBeNull()
  })

  it('compares EPS month rates using their actual duration and needs a complete run', () => {
    const months: EpsKoppenYear['months'] = Array.from({ length: 12 }, (_, index) => ({
      durationDays: index === 0 ? 10 : 20,
      airTemperature2mK: Float32Array.of(260 + index),
      lowestLayerTemperatureK: Float32Array.of(280),
      precipitationMm: Float32Array.of(index === 0 ? 5 : index === 1 ? 6 : 20),
    }))
    const year: EpsKoppenYear = { year: 1, months }
    const means = Object.fromEntries(months.map((surfaceClimate, index) => [index + 1, {
      frame: {
        kind: 'mean', runId: 'example', month: index + 1, step: (index + 1) * 20,
        sampleSteps: 20, periods: 1, lowestLayerWindEastMs: Float32Array.of(0), lowestLayerWindNorthMs: Float32Array.of(0),
        lowestLayerTemperatureK: surfaceClimate.lowestLayerTemperatureK, surfaceClimate,
      } satisfies EpsMeanFrame,
    }]))
    expect(epsSeasonalSource('driestMonthPrecipitation', means, year)?.valueAt(0)).toBeCloseTo(0.3)
    expect(epsSeasonalSource('temperatureRange', means, year)?.valueAt(0)).toBe(11)
    expect(epsSeasonalSource('temperatureRange', { ...means, 12: undefined }, year)).toBeNull()
    expect(epsSeasonalSource('temperatureRange', means, null)).toBeNull()
  })
})
