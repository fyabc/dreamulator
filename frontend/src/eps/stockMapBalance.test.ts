import { expect, it } from 'vitest'
import { annualEpsEnergy, assessEpsBalance, epsEnergyYearLimit } from './stockMapBalance'

it('weights each complete model month by its actual number of steps', () => {
  const months = Array.from({ length: 12 }, (_, i) => ({
    modelDate: { year: 1, month: i + 1 }, fromStep: i * 2, step: i * 2 + (i === 11 ? 3 : 2),
    energy: { toaWPerM2: i === 11 ? 25 : 0, surfaceWPerM2: -1 },
  }))
  expect(annualEpsEnergy(months, 1)).toEqual({ year: 1, toaWPerM2: 3, surfaceWPerM2: -1 })
  expect(annualEpsEnergy(months.slice(1), 1)).toBeUndefined()
  expect(annualEpsEnergy([...months.slice(0, 11), { ...months[11], energy: undefined }], 1)).toBeUndefined()
})

it('waits for fourteen years, then uses the larger of the two energy drifts', () => {
  const years = Array.from({ length: 14 }, (_, i) => ({
    year: i + 1, toaWPerM2: 1 + i * 0.0001, surfaceWPerM2: -5 - i * 0.002,
  }))
  expect(assessEpsBalance(years.slice(0, 13))).toEqual({ status: 'collecting', yearsNeeded: 1 })
  const result = assessEpsBalance(years)
  expect(result.status).toBe('drifting')
  if (result.status === 'drifting') expect(result.driftWPerM2PerYear).toBeCloseTo(0.002, 10)
})

it('uses the most recent thirty slopes and accepts stationary fluxes', () => {
  const years = Array.from({ length: epsEnergyYearLimit + 1 }, (_, i) => ({
    year: i + 1, toaWPerM2: i ? 2 : 600, surfaceWPerM2: -3,
  }))
  expect(assessEpsBalance(years)).toEqual({ status: 'balanced', driftWPerM2PerYear: 0 })
})
