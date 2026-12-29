import { describe, expect, it } from 'vitest'
import { continuous, pauseAtYear, validRunPlan, nextRunPlan } from './runControl'
import { assessEpsBalance, minimumYears } from './stockMapBalance'
import { validGcmInitialization, validStartTemperature } from './mapInitialization'

const steady = Array.from({ length: minimumYears }, (_, i) => ({
  year: i + 1, toaWPerM2: 0.001, surfaceWPerM2: -0.001,
}))
const balanced = assessEpsBalance(steady)
const collecting = assessEpsBalance(steady.slice(1))

describe('EPS automatic pause', () => {
  it('only pauses at whole years and honors a scheduled year even when balance arrives earlier', () => {
    const plan = { mode: 'year', untilYear: 15 } as const
    expect(pauseAtYear(continuous, 15, balanced)).toBeNull()
    expect(pauseAtYear(plan, null, balanced)).toBeNull()
    expect(pauseAtYear(plan, 14, balanced)).toBeNull()
    expect(pauseAtYear(plan, 15, balanced)).toEqual({ reason: 'year', year: 15 })
  })

  it('uses the existing energy criterion and distinguishes balance from the safety cap', () => {
    const plan = { mode: 'balance', untilYear: minimumYears } as const
    expect(pauseAtYear(plan, minimumYears - 1, collecting)).toBeNull()
    expect(pauseAtYear(plan, minimumYears, balanced)?.reason).toBe('balanced')
    expect(pauseAtYear({ ...plan, untilYear: 50 }, minimumYears, balanced)?.reason).toBe('balanced')
    for (const status of [collecting, { status: 'unavailable' } as const,
      { status: 'drifting', driftWPerM2PerYear: 0.01 } as const]) {
      expect(pauseAtYear(plan, minimumYears, status)?.reason).toBe('limit')
    }
  })

  it('keeps the absolute target on manual pause and offers another year only at the deadline', () => {
    const plan = { mode: 'balance', untilYear: 27 } as const
    expect(nextRunPlan(plan, null)).toEqual(plan)
    expect(nextRunPlan(plan, { reason: 'balanced', year: 19 })).toEqual(plan)
    expect(nextRunPlan(plan, { reason: 'limit', year: 27 })).toEqual({ ...plan, untilYear: 28 })
    expect(validRunPlan(plan, 28)).toBe(false)
    expect(validRunPlan(continuous, 28)).toBe(true)
    for (const untilYear of [NaN, Infinity, 1.5, 0, -1, 2 ** 53]) expect(validRunPlan({ ...plan, untilYear })).toBe(false)
  })
})

it('limits only the manual thermal seed and keeps the existing CO₂ fallback', () => {
  for (const value of [220, 260, 288.15, 300, 330]) expect(validStartTemperature(value)).toBe(true)
  for (const value of [NaN, -1, 219.9, 330.1]) expect(validStartTemperature(value)).toBe(false)
  expect(validGcmInitialization({ strategy: 'fast', temperatureK: 210 })).toBe(true)
  expect(validGcmInitialization({ strategy: 'custom', temperatureK: 210 })).toBe(false)
  expect(validGcmInitialization({ strategy: 'fixed288', temperatureK: 288, fallback: 'zeroCo2' })).toBe(true)
})
